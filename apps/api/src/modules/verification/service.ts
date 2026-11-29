import type { FastifyBaseLogger } from "fastify";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  ONLINE_TESTIMONY_MAX,
  editedText,
  personInfoIssue,
  personNameIssue,
  sanitizeLine,
  type Database,
  type TablesUpdate,
} from "@ac/shared";
import { logAudit } from "../../lib/audit";
import { auditionGone } from "../auditions/service";
import { invalidatePublicCaches } from "../../lib/publicCache";

// Public testimony verification by emailed token. No authentication — the
// token IS the credential. Sends no emails. Every read and write goes through
// the service-role client (the routes answer 503 without one): the times the
// link's rules are counted from are not readable with the public key.

type Client = SupabaseClient<Database>;

/** « Valider » works this many days after the link was sent. */
export const EXPIRY_DAYS = 14;
/** « Supprimer » works this many days after the testimony was validated (and
 *  at any age before that). */
export const DELETE_AFTER_VALIDATION_DAYS = 14;

const DAY_MS = 24 * 60 * 60 * 1000;

async function fetchByToken(client: Client, token: string) {
  return client
    .from("testimonies")
    .select(
      "id, audition_id, person_name, person_info, content, verification_status, created_at, verification_issued_at, verified_at, audition:auditions(title, location, date, audition_en_ligne)",
    )
    .eq("verification_token", token)
    .maybeSingle();
}

type TokenRow = NonNullable<Awaited<ReturnType<typeof fetchByToken>>["data"]>;

/** What the link may still do with its testimony, now. */
export interface LinkRights {
  /** « Valider » (with or without corrections): pending, and the link is at most 14 days old. */
  can_validate: boolean;
  /** « Supprimer »: pending, at any age; validated, for 14 days. */
  can_delete: boolean;
  /** For a validated testimony that can still be deleted: until when. */
  delete_until: string | null;
}

/**
 * The link's rules. Its age is counted from the last link sent
 * (verification_issued_at; the creation time for a row from before that
 * column), so a link sent again after an edit is valid on arrival. A
 * validated row without a validation time cannot tell its window: no
 * deletion through the link.
 */
export function linkRights(
  row: Pick<
    TokenRow,
    "verification_status" | "created_at" | "verification_issued_at" | "verified_at"
  >,
  now = Date.now(),
): LinkRights {
  if (row.verification_status === "pending") {
    const issued = row.verification_issued_at ?? row.created_at;
    const fresh = !issued || now - new Date(issued).getTime() <= EXPIRY_DAYS * DAY_MS;
    return { can_validate: fresh, can_delete: true, delete_until: null };
  }
  if (row.verification_status === "verified" && row.verified_at) {
    const until = new Date(row.verified_at).getTime() + DELETE_AFTER_VALIDATION_DAYS * DAY_MS;
    if (now <= until) {
      return { can_validate: false, can_delete: true, delete_until: new Date(until).toISOString() };
    }
  }
  return { can_validate: false, can_delete: false, delete_until: null };
}

/** A read that failed, or a write the database refused: its message. */
export interface FetchFailed {
  kind: "fetchFailed";
  message: string;
}
export interface DbError {
  kind: "dbError";
  message: string;
}

// ---- Lookup ---------------------------------------------------------------

/** What the verification page shows: the testimony behind a token. */
export interface LinkTestimony extends LinkRights {
  id: string;
  person_name: string;
  person_info: string | null;
  content: string;
  verification_status: string | null;
  audition: TokenRow["audition"];
}

export type TokenLookupResult =
  { kind: "ok"; testimony: LinkTestimony } | { kind: "notFound" } | FetchFailed;

export async function fetchTestimonyByToken(
  client: Client,
  token: string,
): Promise<TokenLookupResult> {
  const { data, error } = await fetchByToken(client, token);
  if (error) return { kind: "fetchFailed", message: error.message };
  if (!data) return { kind: "notFound" };
  // Named columns: the times and the audition's id stay on the server.
  return {
    kind: "ok",
    testimony: {
      id: data.id,
      person_name: data.person_name,
      person_info: data.person_info,
      content: data.content,
      verification_status: data.verification_status,
      audition: data.audition,
      ...linkRights(data),
    },
  };
}

// ---- Decision -------------------------------------------------------------

/** The witness's corrections, cleaned and bounded by the route's schema. */
export interface VerificationEdits {
  person_name: string;
  person_info: string | null;
  content: string;
}

export type EditedField = keyof VerificationEdits;

export interface Decision {
  action: "verify" | "reject";
  edits?: VerificationEdits;
}

export type DecisionResult =
  | { kind: "rejected" }
  | { kind: "verified" }
  | { kind: "notFound" }
  /** Not pending any more: `status` says what it became. */
  | { kind: "alreadyProcessed"; status: string | null }
  /** « Valider » past its 14 days. */
  | { kind: "expired" }
  /** « Supprimer » on a testimony validated more than 14 days ago. */
  | { kind: "deleteExpired" }
  /** Sent from the site's form: edited beyond that form's own limits. */
  | { kind: "editsTooLong"; field: EditedField }
  /** A changed name or information line the text policy refuses: its sentence. */
  | { kind: "refused"; message: string }
  /** The text sent is not the one that would be published (it was not sent
   *  as sanitizeText() leaves it): the fields concerned. */
  | { kind: "textChanged"; fields: EditedField[] }
  /** A concurrent request processed the testimony first. */
  | { kind: "raced" }
  | FetchFailed
  | DbError;

// The embedded audition comes back as an object or a one-item array,
// depending on how the relationship is typed.
type Embedded = {
  title?: string;
  date?: string;
  location?: string;
  audition_en_ligne?: boolean;
};

/**
 * What a validation with `edits` stores, field by field: a field sent as it
 * is stored keeps its stored text (a row from before the text policy is not
 * rewritten), any other is stored as sanitised. The page sends the sanitised
 * text it showed; `changed` lists the fields whose text sent is not that.
 */
function storedEdits(edits: VerificationEdits, row: TokenRow) {
  const next: VerificationEdits = {
    person_name: editedText(edits.person_name, row.person_name, sanitizeLine),
    person_info: edits.person_info
      ? editedText(edits.person_info, row.person_info, sanitizeLine)
      : null,
    content: editedText(edits.content, row.content),
  };
  const changed = (Object.keys(next) as EditedField[]).filter((field) => {
    const stored = next[field] ?? "";
    return stored !== (row[field] ?? "") && stored !== (edits[field] ?? "");
  });
  return { next, changed };
}

/** Apply the citizen's decision: verify (with optional edits) or reject. */
export async function decideTestimony(
  client: Client,
  log: FastifyBaseLogger,
  token: string,
  { action, edits }: Decision,
): Promise<DecisionResult> {
  // The witness's decision goes in the audit log with NO actor (nobody is
  // signed in) and no personal data: the audition's title says which one.
  const logDecision = (
    action: "testimony_verified" | "testimony_rejected",
    testimony: { id: string; audition_id: string | null },
    auditionTitle: string | undefined,
    extra: { edited?: boolean; after_validation?: boolean } = {},
  ) =>
    logAudit(client, log, {
      actorId: null,
      action,
      targetType: "testimony",
      targetId: testimony.id,
      metadata: {
        audition_id: testimony.audition_id,
        audition_title: auditionTitle,
        ...extra,
      },
    });

  const { data: existing, error: fetchError } = await fetchByToken(client, token);
  if (fetchError) return { kind: "fetchFailed", message: fetchError.message };
  if (!existing) return { kind: "notFound" };
  const rights = linkRights(existing);

  const embedded = existing.audition as Embedded | Embedded[] | null;
  const audition = Array.isArray(embedded) ? embedded[0] : embedded;
  const auditionTitle = audition?.title;

  if (action === "reject") {
    if (!rights.can_delete) {
      return existing.verification_status === "verified" && existing.verified_at
        ? { kind: "deleteExpired" }
        : { kind: "alreadyProcessed", status: existing.verification_status };
    }
    // Under the state it was read in: a validation, an edit by an admin or the
    // end of the window between the read and this statement deletes nothing.
    let deletion = client
      .from("testimonies")
      .delete({ count: "exact" })
      .eq("verification_token", token);
    deletion =
      existing.verification_status === "pending"
        ? deletion.eq("verification_status", "pending")
        : deletion
            .eq("verification_status", "verified")
            .gte(
              "verified_at",
              new Date(Date.now() - DELETE_AFTER_VALIDATION_DAYS * DAY_MS).toISOString(),
            );
    const { count, error } = await deletion;
    if (error) return { kind: "dbError", message: error.message };
    if (!count) return { kind: "raced" };
    // The public site counted it (an audition's pending testimonies are
    // shown, an online one's are not), or showed it: what it shows changed.
    invalidatePublicCaches();
    await logDecision(
      "testimony_rejected",
      existing,
      auditionTitle,
      existing.verification_status === "verified" ? { after_validation: true } : {},
    );
    // Its audition's last testimony: the audition went with it (the
    // database never leaves one empty) — logged too, with no actor either.
    if (audition && existing.audition_id) {
      if (await auditionGone(client, existing.audition_id)) {
        await logAudit(client, log, {
          actorId: null,
          action: "audition_deleted",
          targetType: "audition",
          targetId: existing.audition_id,
          metadata: {
            title: audition.title,
            date: audition.date,
            location: audition.location,
            emptied: true,
            by_witness: true,
          },
        });
      }
    }
    return { kind: "rejected" };
  }

  if (existing.verification_status !== "pending") {
    return { kind: "alreadyProcessed", status: existing.verification_status };
  }
  if (!rights.can_validate) return { kind: "expired" };

  // Sent from the site's form: edited within that form's limits.
  if (edits && audition?.audition_en_ligne) {
    if (edits.person_name.length > 80) return { kind: "editsTooLong", field: "person_name" };
    if ((edits.person_info ?? "").length > 300) {
      return { kind: "editsTooLong", field: "person_info" };
    }
    if (edits.content.length > ONLINE_TESTIMONY_MAX) {
      return { kind: "editsTooLong", field: "content" };
    }
  }

  // Verify, applying the corrections as they will be published.
  const payload: TablesUpdate<"testimonies"> = { verification_status: "verified" };
  let edited = false;
  if (edits) {
    const { next, changed } = storedEdits(edits, existing);
    if (changed.length > 0) return { kind: "textChanged", fields: changed };
    // The name and the information line are judged only when they change: a
    // stored one the text policy would refuse today still validates.
    const refused =
      (next.person_name !== existing.person_name ? personNameIssue(next.person_name) : null) ??
      (next.person_info && next.person_info !== existing.person_info
        ? personInfoIssue(next.person_info)
        : null);
    if (refused) return { kind: "refused", message: refused };
    Object.assign(payload, next);
    // For the log, "edited" means the witness changed something — not merely
    // that the form was opened and saved as it was.
    edited =
      next.person_name !== existing.person_name ||
      (next.person_info ?? "") !== (existing.person_info ?? "") ||
      next.content !== existing.content;
  }

  const { count, error } = await client
    .from("testimonies")
    .update(payload, { count: "exact" })
    .eq("verification_token", token)
    .eq("verification_status", "pending");
  if (error) return { kind: "dbError", message: error.message };
  if (!count) return { kind: "raced" };
  // Now verified — and, if it was sent from the site, now public: the public
  // reads must not wait out their cache for it.
  invalidatePublicCaches();
  await logDecision("testimony_verified", existing, auditionTitle, { edited });
  return { kind: "verified" };
}

import type { FastifyBaseLogger } from "fastify";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { z } from "zod";
import { randomUUID } from "node:crypto";
import {
  editedText,
  personInfoIssue,
  personNameIssue,
  sanitizeLine,
  sanitizeText,
  type createTestimonySchema,
  type Database,
  type ManagedTestimony,
  type PublicTestimony,
  type RecentOnlineTestimony,
  type UpdateTestimonyInput,
} from "@ac/shared";
import { PAGE, quoted, selectAll } from "../../lib/paging";
import { invalidatePublicCaches } from "../../lib/publicCache";
import { logAudit } from "../../lib/audit";
import { frDate } from "../../lib/dates";
import { EmailsDisabledError } from "../../lib/email/resend";
import { sendOnlineVerificationEmail, sendVerificationEmails } from "../../lib/email/verification";
import {
  auditionGone,
  createdTestimonyOf,
  holdOnlineSubmissions,
  markVerificationEmailed,
  ownedAuditionIds,
  publicReader,
  type CreatedTestimony,
} from "../auditions/service";
import { analyzeContent } from "./analysis";

type Client = SupabaseClient<Database>;
type CreateTestimonyInput = z.infer<typeof createTestimonySchema>;

/** A write the database refused: its message, for the route to send back. */
export interface DbError {
  kind: "dbError";
  message: string;
}

/** A read that failed before anything was decided. */
export interface FetchFailed {
  kind: "fetchFailed";
  message: string;
}

// What the admin screens read of a testimony: its email included, never its
// verification token (only the witness's link carries it).
const ADMIN_COLUMNS =
  "id, audition_id, person_name, person_info, content, topics, email, verification_status, created_by, created_at";
// Where its link stands: the token itself and its times, for the server only.
const LINK_COLUMNS = "verification_token, verification_issued_at, verification_emailed_at";

/** A link is not issued again within a minute of the last (a double click, a retry). */
export const LINK_REISSUE_GAP_MS = 60_000;
/** How long a link is valid, from its issue (the database's verification functions say the same). */
const LINK_LIFE_MS = 14 * 24 * 60 * 60_000;

/** A testimony as the admin screens read it, with where its link stands. */
type StoredTestimony = Omit<ManagedTestimony, "email_unsent"> & {
  verification_token: string | null;
  verification_issued_at: string | null;
  verification_emailed_at: string | null;
};

/**
 * What the admin list says of a testimony: no token, no times, and whether
 * it waits for its witness without an email accepted for its current address.
 */
function managedOf(t: StoredTestimony): ManagedTestimony {
  return {
    id: t.id,
    audition_id: t.audition_id,
    person_name: t.person_name,
    person_info: t.person_info,
    content: t.content,
    topics: t.topics,
    email: t.email,
    verification_status: t.verification_status,
    created_by: t.created_by,
    created_at: t.created_at,
    email_unsent:
      t.verification_status === "pending" && t.email !== null && !t.verification_emailed_at,
  };
}

// ---- Reads ----------------------------------------------------------------

/**
 * The public corpus with audition context, newest first: the testimonies of
 * published auditions, of an online one only those its witness validated.
 * Paginated past PostgREST's 1000-row cap so older testimonies aren't
 * silently dropped.
 */
export async function fetchPublicTestimonies(): Promise<PublicTestimony[]> {
  const client = publicReader();
  // The published auditions, as each testimony shows its own.
  const { data: published, error: aerr } = await selectAll(
    (last?: { id: string; title: string; location: string; date: string }) => {
      const q = client
        .from("auditions")
        .select("id, title, location, date, audition_en_ligne")
        .eq("status", "published")
        .order("id");
      return (last ? q.gt("id", last.id) : q).limit(PAGE);
    },
  );
  if (aerr) throw new Error(aerr.message);
  const auditions = new Map(published.map((a) => [a.id, a]));

  const all: PublicTestimony[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await client
      .from("testimonies")
      .select(
        "id, audition_id, person_name, person_info, content, topics, verification_status, created_at",
      )
      // Secondary sort on id: created_at ties (batch inserts) would
      // otherwise make page windows skip/duplicate rows.
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .range(from, from + PAGE - 1);
    if (error) throw new Error(error.message);
    if (!data || data.length === 0) break;
    for (const t of data) {
      const a = t.audition_id ? auditions.get(t.audition_id) : undefined;
      if (!a || (a.audition_en_ligne && t.verification_status !== "verified")) continue;
      all.push({
        id: t.id,
        person_name: t.person_name,
        person_info: t.person_info,
        content: t.content,
        topics: t.topics,
        verification_status: t.verification_status,
        created_at: t.created_at,
        audition: { id: a.id, title: a.title, location: a.location, date: a.date },
      });
    }
    if (data.length < PAGE) break;
  }
  return all;
}

/**
 * The testimonies the admin list's filters judge, cut down to what they judge
 * (themes, verified, free text) and the audition each belongs to — never the
 * emails or the verification tokens: every testimony, or those of the
 * auditions `owner` manages.
 */
export async function fetchFilterableTestimonies(
  client: Client,
  owner?: string,
): Promise<{ kind: "ok"; testimonies: unknown[] } | FetchFailed> {
  let mine: Set<string> | null = null;
  if (owner !== undefined) {
    const owned = await ownedAuditionIds(client, owner);
    if (owned.kind !== "ok") return { kind: "fetchFailed", message: owned.message };
    mine = owned.ids;
    if (mine.size === 0) return { kind: "ok", testimonies: [] };
  }
  const all: unknown[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await client
      .from("testimonies")
      .select("audition_id, person_name, person_info, content, topics, verification_status")
      // Stable pages: created_at ties (batch inserts) broken by id.
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) return { kind: "fetchFailed", message: error.message };
    for (const t of data ?? []) {
      if (!mine || (t.audition_id !== null && mine.has(t.audition_id))) all.push(t);
    }
    if (!data || data.length < PAGE) break;
  }
  return { kind: "ok", testimonies: all };
}

/** The testimonies after `last` in `created_at, id` order, nulls last: a PostgREST `or` filter. */
const afterOldestFirst = (last: { created_at: string | null; id: string }) =>
  last.created_at === null
    ? `and(created_at.is.null,id.gt.${last.id})`
    : `created_at.gt.${quoted(last.created_at)},and(created_at.eq.${quoted(last.created_at)},id.gt.${last.id}),created_at.is.null`;

/**
 * All testimonies of one audition, oldest first (admin management view), the
 * undated last; one audition may hold more than a page. The route decided
 * the caller manages the audition.
 */
export async function fetchTestimoniesForAudition(
  client: Client,
  auditionId: string,
): Promise<{ kind: "ok"; testimonies: ManagedTestimony[] } | FetchFailed> {
  const { data, error } = await selectAll((last?: StoredTestimony) => {
    const q = client
      .from("testimonies")
      .select(`${ADMIN_COLUMNS}, ${LINK_COLUMNS}`)
      .eq("audition_id", auditionId)
      .order("created_at")
      .order("id");
    return (last ? q.or(afterOldestFirst(last)) : q).limit(PAGE);
  });
  if (error) return { kind: "fetchFailed", message: error.message };
  return { kind: "ok", testimonies: data.map(managedOf) };
}

/** What the admin rules (ownership.ts) read of a testimony. */
export interface TestimonyForRules {
  id: string;
  audition_id: string | null;
  created_by: string | null;
  verification_status: string | null;
}

/** The testimony the rules judge, null when there is none. */
export async function testimonyForRules(
  client: Client,
  id: string,
): Promise<{ kind: "ok"; testimony: TestimonyForRules | null } | FetchFailed> {
  const { data, error } = await client
    .from("testimonies")
    .select("id, audition_id, created_by, verification_status")
    .eq("id", id)
    .maybeSingle();
  if (error) return { kind: "fetchFailed", message: error.message };
  return { kind: "ok", testimony: data };
}

/** The online testimonies a super admin reviews: validated by their witness in the last 14 days. */
const RECENT_ONLINE_MS = 14 * 24 * 60 * 60_000;

/**
 * The online testimonies validated in the last 14 days (by when their witness
 * validated them), the latest first, with their audition: what a super admin
 * looks over, and removes several at a time when needed.
 */
export async function fetchRecentOnlineTestimonies(
  client: Client,
): Promise<{ kind: "ok"; testimonies: RecentOnlineTestimony[] } | FetchFailed> {
  const since = new Date(Date.now() - RECENT_ONLINE_MS).toISOString();
  type Row = Omit<RecentOnlineTestimony, "audition" | "verified_at"> & {
    audition_id: string | null;
    verified_at: string | null;
  };
  const { data: rows, error } = await selectAll((last?: Row) => {
    const q = client
      .from("testimonies")
      .select("id, audition_id, person_name, person_info, content, verified_at")
      .eq("verification_status", "verified")
      .gte("verified_at", since)
      .order("verified_at", { ascending: false })
      .order("id");
    return (
      last
        ? q.or(
            `verified_at.lt.${quoted(String(last.verified_at))},and(verified_at.eq.${quoted(String(last.verified_at))},id.gt.${last.id})`,
          )
        : q
    ).limit(PAGE);
  });
  if (error) return { kind: "fetchFailed", message: error.message };
  const ids = [...new Set(rows.flatMap((t) => (t.audition_id ? [t.audition_id] : [])))];
  const online = new Map<string, RecentOnlineTestimony["audition"]>();
  for (let i = 0; i < ids.length; i += 100) {
    const { data, error: aerr } = await client
      .from("auditions")
      .select("id, title, location, date")
      .in("id", ids.slice(i, i + 100))
      .eq("audition_en_ligne", true);
    if (aerr) return { kind: "fetchFailed", message: aerr.message };
    for (const a of data) online.set(a.id, a);
  }
  return {
    kind: "ok",
    testimonies: rows.flatMap((t) => {
      const audition = t.audition_id ? online.get(t.audition_id) : undefined;
      if (!audition || !t.verified_at) return [];
      return [
        {
          id: t.id,
          person_name: t.person_name,
          person_info: t.person_info,
          content: t.content,
          verified_at: t.verified_at,
          audition,
        },
      ];
    }),
  };
}

// ---- Links ----------------------------------------------------------------

/** The audition a verification email names: an online one's says its town hall's. */
interface EmailContext {
  title: string;
  location: string;
  date: string;
  audition_en_ligne: boolean | null;
}

/** What the reads of a testimony's audition select, for its emails. */
const EMAIL_CONTEXT = "title, location, date, audition_en_ligne";

/** Why a link was not sent: the provider refused or did not answer, or one left less than a minute ago. */
export type LinkOutcome =
  | { sent: true }
  | { sent: false; reason: "failed"; error: string }
  | { sent: false; reason: "recent" };

/** What an admin is told when the provider did not take a verification email (its answer goes to the log). */
const EMAIL_NOT_SENT = "L'email de vérification n'a pas pu être envoyé";

/**
 * One verification email; whether the provider accepted it. A testimony sent
 * from the online form gets the form's email (its town hall, its 14 days),
 * any other the one of an audition met in person.
 */
async function mailLink(
  log: FastifyBaseLogger,
  to: { email: string; personName: string },
  token: string,
  audition: EmailContext | null,
): Promise<LinkOutcome> {
  try {
    if (audition?.audition_en_ligne) {
      await sendOnlineVerificationEmail(to.email, token, audition.location, audition.title);
      return { sent: true };
    }
    const report = await sendVerificationEmails(
      [{ email: to.email, personName: to.personName, verificationToken: token }],
      audition?.location ?? "",
      audition ? frDate(audition.date) : "",
    );
    if (report.results[0]?.success === true) return { sent: true };
    log.warn({ err: report.results[0]?.error }, "verification email refused");
    return { sent: false, reason: "failed", error: EMAIL_NOT_SENT };
  } catch (e) {
    if (e instanceof EmailsDisabledError)
      return { sent: false, reason: "failed", error: e.message };
    log.warn({ err: e }, "verification email failed");
    return { sent: false, reason: "failed", error: EMAIL_NOT_SENT };
  }
}

/** Sends a testimony's first link, just written: nobody holds an older one. */
async function mailFirstLink(
  client: Client,
  log: FastifyBaseLogger,
  t: { id: string; email: string; person_name: string; verification_token: string },
  audition: EmailContext | null,
): Promise<LinkOutcome> {
  const outcome = await mailLink(
    log,
    { email: t.email, personName: t.person_name },
    t.verification_token,
    audition,
  );
  if (outcome.sent) {
    await markVerificationEmailed(client, log, [{ id: t.id, token: t.verification_token }]);
  }
  return outcome;
}

/**
 * Sends a pending testimony's link to its address: the link it holds
 * (`rotate` false), or a new one (`rotate` true) that replaces it only once
 * its email was accepted — until then, and when it is refused, the link sent
 * before keeps working. At most once a minute per testimony: the link's
 * issue time is taken first, in one conditional write, so that of two sends
 * at once one goes, and given back when the email did not leave. A
 * testimony without a link gets one, written before its email: nobody holds
 * an older one.
 */
export async function sendLink(
  client: Client,
  log: FastifyBaseLogger,
  t: Pick<
    StoredTestimony,
    "id" | "email" | "person_name" | "verification_token" | "verification_issued_at"
  >,
  audition: EmailContext | null,
  rotate: boolean,
): Promise<LinkOutcome> {
  if (!t.email) return { sent: false, reason: "failed", error: "Aucune adresse email" };
  const to = { email: t.email, personName: t.person_name };

  if (!t.verification_token) {
    const token = randomUUID();
    const { data: issued, error } = await client
      .from("testimonies")
      .update({ verification_token: token })
      .eq("id", t.id)
      .eq("verification_status", "pending")
      .is("verification_token", null)
      .select("id");
    if (error) return { sent: false, reason: "failed", error: "Le lien n'a pas pu être créé" };
    // Another request issued it a moment ago.
    if (!issued?.length) return { sent: false, reason: "recent" };
    return mailFirstLink(
      client,
      log,
      { id: t.id, email: to.email, person_name: t.person_name, verification_token: token },
      audition,
    );
  }

  const current = t.verification_token;
  const claimedAt = new Date();
  const claim = claimedAt.toISOString();
  const cutoff = new Date(claimedAt.getTime() - LINK_REISSUE_GAP_MS).toISOString();
  const claiming = client
    .from("testimonies")
    .update({ verification_issued_at: claim })
    .eq("id", t.id)
    .eq("verification_status", "pending")
    .eq("verification_token", current);
  const { data: claimed, error } = await (
    !t.verification_issued_at
      ? claiming.is("verification_issued_at", null)
      : claiming.lt("verification_issued_at", cutoff)
  ).select("id");
  if (error) return { sent: false, reason: "failed", error: "Le lien n'a pas pu être envoyé" };
  if (!claimed?.length) return { sent: false, reason: "recent" };
  return mailClaimed(
    client,
    log,
    t.id,
    to,
    current,
    rotate,
    claim,
    t.verification_issued_at,
    audition,
  );
}

/**
 * The email of a link whose minute was taken at `claim` (its issue time
 * before: `issuedBefore`): `current`, the link the row holds, or a new one
 * (`rotate`) that replaces it once its email was accepted. Each write after
 * the email holds only while the row still has the link and the address it
 * was sent with: an address changed meanwhile has a new link, which waits.
 */
async function mailClaimed(
  client: Client,
  log: FastifyBaseLogger,
  id: string,
  to: { email: string; personName: string },
  current: string,
  rotate: boolean,
  claim: string,
  issuedBefore: string | null,
  audition: EmailContext | null,
): Promise<LinkOutcome> {
  const token = rotate ? randomUUID() : current;
  const outcome = await mailLink(log, to, token, audition);
  if (outcome.sent) {
    // The new link replaces the old one (its issue time is stamped now), or
    // the same link was sent again: its 14 days run from now.
    const { error: werr } = await client
      .from("testimonies")
      .update({
        verification_emailed_at: new Date().toISOString(),
        ...(rotate ? { verification_token: token } : {}),
      })
      .eq("id", id)
      .eq("verification_token", current)
      .eq("email", to.email);
    if (werr) log.warn({ err: werr, testimony: id }, "sent link not stored");
    return outcome;
  }
  // Not sent: the link it held keeps its issue time.
  const { error: rerr } = await client
    .from("testimonies")
    .update({ verification_issued_at: issuedBefore })
    .eq("id", id)
    .eq("verification_token", current)
    .eq("verification_issued_at", claim);
  if (rerr) log.warn({ err: rerr, testimony: id }, "link issue time not given back");
  return outcome;
}

/** Whether a link issued at `issuedAt` (else at the testimony's creation) is past its 14 days. */
const expired = (issuedAt: string | null, createdAt: string | null) => {
  const from = issuedAt ?? createdAt;
  return from !== null && Date.now() - Date.parse(from) > LINK_LIFE_MS;
};

// ---- Create ---------------------------------------------------------------

export interface NewTestimony {
  id: string;
  audition_id: string;
  person_name: string;
  person_info: string | null;
  content: string;
  email: string | null;
  topics: string[] | null;
  created_by: string;
  verification_status: string | null;
  verification_token: string | null;
  /** The volunteer who certified that the witness agreed to publication, and when. */
  consent_certified_by: string;
  consent_certified_at: string;
}

export type CreateTestimonyResult =
  | { kind: "ok"; testimony: CreatedTestimony; emailSent: boolean; emailError: string | null }
  | { kind: "onlineNeedsEmail" }
  /** The id asked for is taken: the same creation, sent before. */
  | { kind: "duplicate" }
  | DbError;

/**
 * Add a testimony to an audition (the route decided the caller manages it);
 * sends a verification email when an email address is provided. The
 * testimony takes `id` when given (from the creation's Idempotency-Key): a second
 * creation with it answers "duplicate" and writes nothing.
 */
export async function createTestimony(
  client: Client,
  log: FastifyBaseLogger,
  actorId: string,
  input: CreateTestimonyInput,
  id: string = randomUUID(),
): Promise<CreateTestimonyResult> {
  const email = input.email || null;
  const verificationToken = email ? randomUUID() : null;

  // The audition, read once: the online rule below, then the verification
  // email's context and the audit entry (best effort for those two).
  // An online audition's testimonies are public only once validated by
  // email: without one, it would never be shown.
  const { data: audition } = await client
    .from("auditions")
    .select(EMAIL_CONTEXT)
    .eq("id", input.audition_id)
    .maybeSingle();
  if (audition?.audition_en_ligne && !email) return { kind: "onlineNeedsEmail" };

  const testimony: NewTestimony = {
    id,
    audition_id: input.audition_id,
    person_name: sanitizeText(input.person_name),
    person_info: input.person_info ? sanitizeText(input.person_info) : null,
    content: sanitizeText(input.content),
    email,
    topics: input.topics && input.topics.length > 0 ? input.topics.map(sanitizeText) : null,
    created_by: actorId,
    verification_status: email ? "pending" : null,
    // Explicit NULL when no email — the column default (gen_random_uuid)
    // would otherwise make the row publicly updatable via the legacy
    // by-token RLS policies.
    verification_token: verificationToken,
    // The route took the volunteer's certification (createTestimonySchema).
    consent_certified_by: actorId,
    consent_certified_at: new Date().toISOString(),
  };

  const { error } = await client.from("testimonies").insert(testimony);
  if (error?.code === "23505") return { kind: "duplicate" };
  if (error) return { kind: "dbError", message: error.message };
  invalidatePublicCaches();

  // Best-effort verification email — the testimony is kept even if it fails,
  // and offered again in the admin list.
  let emailSent = false;
  let emailError: string | null = null;
  if (email && verificationToken) {
    const outcome = await mailFirstLink(
      client,
      log,
      {
        id: testimony.id,
        email,
        person_name: testimony.person_name,
        verification_token: verificationToken,
      },
      audition,
    );
    emailSent = outcome.sent;
    if (!outcome.sent && outcome.reason === "failed") emailError = outcome.error;
  }

  await logAudit(client, log, {
    actorId,
    action: "testimony_created",
    targetType: "testimony",
    targetId: testimony.id,
    metadata: {
      audition_id: input.audition_id,
      audition_title: audition?.title,
      // Whether the witness was asked to confirm, and whether the email left.
      verification: email ? (emailSent ? "sent" : "failed") : "none",
    },
  });

  return { kind: "ok", testimony: createdTestimonyOf(testimony), emailSent, emailError };
}

// ---- Update ---------------------------------------------------------------

export type UpdateTestimonyResult =
  | {
      kind: "ok";
      testimony: ManagedTestimony;
      reverificationSent: boolean;
      needsReverification: boolean;
    }
  | { kind: "notFound" }
  /** Its witness verified it: nobody — super admins included — may change it. */
  | { kind: "locked" }
  /** A name or an information line changed into one the text policy refuses. */
  | { kind: "refused"; message: string }
  | FetchFailed
  | DbError;

/**
 * Update a testimony (the route decided the caller may). If the email is set
 * and any displayed field changed, the testimony goes back to pending and its
 * witness gets a new link (sendLink: the one sent before stays valid until the
 * new one's email is accepted). A changed address gets a new link in the same
 * write, so the one sent to the old address stops working at once; it is
 * emailed unless a link was issued less than a minute ago, and until it
 * reaches the new address the admin list offers to send it.
 * Without an address, the testimony has no link and waits for nobody.
 *
 * Not once its witness has VERIFIED it: from then on the name, the
 * information, the email and the text are the witness's own validated words,
 * and nobody — super admins included — may change them. (Themes are not the
 * witness's words: the analysis may still tag a verified testimony.)
 */
export async function updateTestimony(
  client: Client,
  log: FastifyBaseLogger,
  actorId: string,
  id: string,
  input: UpdateTestimonyInput,
): Promise<UpdateTestimonyResult> {
  const { data: existing, error: fetchError } = await client
    .from("testimonies")
    .select(`${ADMIN_COLUMNS}, ${LINK_COLUMNS}`)
    .eq("id", id)
    .maybeSingle();
  if (fetchError) return { kind: "fetchFailed", message: fetchError.message };
  if (!existing) return { kind: "notFound" };
  const { data: audition } = existing.audition_id
    ? await client
        .from("auditions")
        .select(EMAIL_CONTEXT)
        .eq("id", existing.audition_id)
        .maybeSingle()
    : { data: null };

  // A field sent as it is stored keeps its stored text (editedText): a row
  // from before the text policy is not seen as changed by an edit of the rest.
  const next = {
    person_name:
      input.person_name !== undefined
        ? editedText(input.person_name, existing.person_name, sanitizeLine)
        : existing.person_name,
    person_info:
      input.person_info !== undefined
        ? input.person_info
          ? editedText(input.person_info, existing.person_info, sanitizeLine)
          : null
        : existing.person_info,
    content:
      input.content !== undefined ? editedText(input.content, existing.content) : existing.content,
    email: input.email !== undefined ? input.email || null : existing.email,
    topics:
      input.topics !== undefined
        ? input.topics && input.topics.length > 0
          ? input.topics.map(sanitizeText)
          : null
        : existing.topics,
  };

  const changed =
    next.email !== existing.email ||
    next.content !== existing.content ||
    next.person_name !== existing.person_name ||
    (next.person_info ?? "") !== (existing.person_info ?? "");
  if (changed && existing.verification_status === "verified") return { kind: "locked" };
  // The name and the information line are judged only when they change: a
  // stored one the text policy would refuse today stays, and its row editable.
  const refused =
    (next.person_name !== existing.person_name ? personNameIssue(next.person_name) : null) ??
    (next.person_info && next.person_info !== existing.person_info
      ? personInfoIssue(next.person_info)
      : null);
  if (refused) return { kind: "refused", message: refused };
  const needsReverification = Boolean(next.email) && changed;
  const addressChanged = Boolean(next.email) && next.email !== existing.email;
  const issuedAt = new Date();
  const issued = issuedAt.toISOString();

  // The witness's fields are written only when they really change — and
  // then under the lock again, in the statement itself: the witness may
  // verify (and correct the text) between the read above and this write.
  // Otherwise the themes alone: a statement without that condition must
  // never put a name or a text read a moment ago back on the row.
  const link = !next.email
    ? // No address: no link, nobody to wait for.
      { verification_status: null, verification_token: null, verification_emailed_at: null }
    : addressChanged
      ? // The link sent so far went to another address: a new one, issued now.
        {
          verification_status: "pending",
          verification_token: randomUUID(),
          verification_issued_at: issued,
          verification_emailed_at: null,
        }
      : needsReverification
        ? {
            verification_status: "pending",
            // A first link: nobody holds an older one.
            ...(existing.verification_token ? {} : { verification_token: randomUUID() }),
          }
        : {};
  // With `pastTheMinute`, only while the last link is over a minute old:
  // the write that takes the minute for the new address's email.
  const write = (pastTheMinute: boolean) => {
    let update = client
      .from("testimonies")
      .update(changed ? { ...next, ...link } : { topics: next.topics })
      .eq("id", id);
    if (changed) {
      // (`neq` alone would also skip the rows that have no status at all.)
      update = update.or("verification_status.is.null,verification_status.neq.verified");
    }
    if (pastTheMinute) {
      update = existing.verification_issued_at
        ? update.lt(
            "verification_issued_at",
            new Date(issuedAt.getTime() - LINK_REISSUE_GAP_MS).toISOString(),
          )
        : update.is("verification_issued_at", null);
    }
    return update.select(`${ADMIN_COLUMNS}, ${LINK_COLUMNS}`).maybeSingle();
  };
  let { data: updated, error } = await write(addressChanged);
  const claimed = addressChanged && !error && updated !== null;
  // A link was issued less than a minute ago (or the row changed meanwhile):
  // saved all the same, its email waits.
  if (addressChanged && !error && !updated) ({ data: updated, error } = await write(false));
  if (error) return { kind: "dbError", message: error.message };
  if (!updated) {
    // Nothing written: verified in the meantime, or gone.
    const { data: now } = await client
      .from("testimonies")
      .select("verification_status")
      .eq("id", id)
      .maybeSingle();
    return now?.verification_status === "verified" ? { kind: "locked" } : { kind: "notFound" };
  }
  invalidatePublicCaches();
  // Field NAMES only — never the values (see AuditEntry.metadata). Nothing
  // is logged for a save that changed nothing.
  const sameTopics = JSON.stringify(next.topics ?? []) === JSON.stringify(existing.topics ?? []);
  const fields = [
    ...(next.person_name !== existing.person_name ? ["person_name"] : []),
    ...((next.person_info ?? "") !== (existing.person_info ?? "") ? ["person_info"] : []),
    ...(next.content !== existing.content ? ["content"] : []),
    ...(next.email !== existing.email ? ["email"] : []),
    ...(sameTopics ? [] : ["topics"]),
  ];

  // A new address's link, written above, is sent once its minute was taken.
  // Otherwise a new link for what changed: the one it held is replaced once
  // the new one's email is accepted; a first link is sent as it is.
  let emailSent = false;
  let row: StoredTestimony = updated;
  const mailNow = needsReverification && (!addressChanged || claimed);
  if (mailNow && updated.email && updated.verification_token) {
    const outcome = addressChanged
      ? await mailClaimed(
          client,
          log,
          id,
          { email: updated.email, personName: updated.person_name },
          updated.verification_token,
          false,
          issued,
          existing.verification_issued_at,
          audition,
        )
      : existing.verification_token
        ? await sendLink(client, log, updated, audition, true)
        : await mailFirstLink(
            client,
            log,
            { ...updated, email: updated.email, verification_token: updated.verification_token },
            audition,
          );
    emailSent = outcome.sent;
    const { data: after } = await client
      .from("testimonies")
      .select(`${ADMIN_COLUMNS}, ${LINK_COLUMNS}`)
      .eq("id", id)
      .maybeSingle();
    if (after) row = after;
  }

  // After the email, so the entry can say whether it left.
  if (fields.length > 0) {
    await logAudit(client, log, {
      actorId,
      action: "testimony_updated",
      targetType: "testimony",
      targetId: id,
      metadata: {
        audition_id: existing.audition_id,
        audition_title: audition?.title,
        fields,
        // Only when the witness has to confirm again.
        ...(needsReverification ? { verification: emailSent ? "sent" : "failed" } : {}),
      },
    });
  }

  return {
    kind: "ok",
    testimony: managedOf(row),
    reverificationSent: emailSent,
    needsReverification,
  };
}

// ---- Verification email, again ----------------------------------------------

export type ResendResult =
  | { kind: "ok" }
  /** It waits for nobody: validated already, or without an address. */
  | { kind: "notPending" }
  /** A link left less than a minute ago. */
  | { kind: "recent" }
  | { kind: "failed"; message: string }
  | FetchFailed;

/**
 * Sends a pending testimony's verification email again (the route decided the
 * caller may): the same link while it is valid and has reached this address,
 * a new one otherwise (sendLink).
 */
export async function resendVerification(
  client: Client,
  log: FastifyBaseLogger,
  id: string,
): Promise<ResendResult> {
  const { data: t, error } = await client
    .from("testimonies")
    .select(`${ADMIN_COLUMNS}, ${LINK_COLUMNS}`)
    .eq("id", id)
    .maybeSingle();
  if (error) return { kind: "fetchFailed", message: error.message };
  if (!t || t.verification_status !== "pending" || !t.email) return { kind: "notPending" };
  const { data: audition } = t.audition_id
    ? await client.from("auditions").select(EMAIL_CONTEXT).eq("id", t.audition_id).maybeSingle()
    : { data: null };
  // A new link unless the one it holds reached this address and is still valid;
  // always for a testimony from the online form, whose email Resend sends once per link.
  const rotate =
    !t.verification_emailed_at ||
    expired(t.verification_issued_at, t.created_at) ||
    audition?.audition_en_ligne === true;
  const outcome = await sendLink(client, log, t, audition, rotate);
  if (outcome.sent) return { kind: "ok" };
  return outcome.reason === "recent"
    ? { kind: "recent" }
    : { kind: "failed", message: outcome.error };
}

// ---- Delete ---------------------------------------------------------------

/** Delete a testimony (the route decided the caller may); says whether its audition went with it. */
export async function deleteTestimony(
  client: Client,
  log: FastifyBaseLogger,
  actorId: string,
  id: string,
): Promise<{ kind: "ok"; auditionDeleted: boolean } | DbError> {
  const result = await deleteTestimonies(client, log, actorId, [id]);
  if (result.kind !== "ok") return result;
  return { kind: "ok", auditionDeleted: result.auditionsDeleted.length > 0 };
}

/** The most testimonies one request removes. */
export const DELETE_MANY_MAX = 100;

/**
 * Delete testimonies (the route decided the caller may), one journal line
 * each, and one for each audition that went with its last testimony. Those
 * sent from the online form keep their address's week (holdOnlineSubmissions).
 * Ids that match nothing are left out.
 */
export async function deleteTestimonies(
  client: Client,
  log: FastifyBaseLogger,
  actorId: string,
  ids: string[],
): Promise<{ kind: "ok"; deleted: string[]; auditionsDeleted: string[] } | DbError> {
  // Which exist, and their auditions: for the journal, and the online ones.
  const { data: found, error: ferr } = await client
    .from("testimonies")
    .select("id, audition_id")
    .in("id", ids);
  if (ferr) return { kind: "dbError", message: ferr.message };
  if (found.length === 0) return { kind: "ok", deleted: [], auditionsDeleted: [] };
  const auditionIds = [...new Set(found.flatMap((t) => (t.audition_id ? [t.audition_id] : [])))];
  const { data: auditions, error: aerr } = auditionIds.length
    ? await client
        .from("auditions")
        .select("id, title, date, location, audition_en_ligne")
        .in("id", auditionIds)
    : { data: [], error: null };
  if (aerr) return { kind: "dbError", message: aerr.message };
  const auditionOf = new Map(auditions.map((a) => [a.id, a]));

  const online = found.filter(
    (t) => t.audition_id && auditionOf.get(t.audition_id)?.audition_en_ligne,
  );
  if (online.length > 0) {
    const held = await holdOnlineSubmissions(
      client,
      online.map((t) => t.id),
    );
    if (held.kind !== "ok") return held;
  }

  // One at a time: each journal line says what this request removed. A
  // refusal stops there; what went before it is logged all the same.
  const deleted: typeof found = [];
  let refused: string | null = null;
  for (const t of found) {
    const { error, count } = await client
      .from("testimonies")
      .delete({ count: "exact" })
      .eq("id", t.id);
    if (error) {
      refused = error.message;
      break;
    }
    if (count !== 0) deleted.push(t);
  }
  if (deleted.length > 0) invalidatePublicCaches();

  for (const t of deleted) {
    await logAudit(client, log, {
      actorId,
      action: "testimony_deleted",
      targetType: "testimony",
      targetId: t.id,
      metadata: {
        audition_id: t.audition_id,
        audition_title: t.audition_id ? auditionOf.get(t.audition_id)?.title : undefined,
      },
    });
  }
  // An audition whose last testimony went is gone with it (the database
  // never leaves one empty): said to the page, which drops it from its list,
  // and logged.
  const auditionsDeleted: string[] = [];
  const touched = new Set(deleted.map((t) => t.audition_id));
  for (const a of auditions) {
    if (!touched.has(a.id) || !(await auditionGone(client, a.id))) continue;
    auditionsDeleted.push(a.id);
    await logAudit(client, log, {
      actorId,
      action: "audition_deleted",
      targetType: "audition",
      targetId: a.id,
      metadata: { title: a.title, date: a.date, location: a.location, emptied: true },
    });
  }
  if (refused !== null) return { kind: "dbError", message: refused };
  return { kind: "ok", deleted: deleted.map((t) => t.id), auditionsDeleted };
}

// ---- Analysis -------------------------------------------------------------

export type AnalyzeTestimonyResult =
  | { kind: "ok"; topics: string[] }
  | { kind: "notFound" }
  | FetchFailed
  /** The themes were found but could not be written. */
  | { kind: "updateFailed"; message: string };

/**
 * AI thematic analysis of one testimony, its themes written back. The
 * analysis's own failures (no key, rate limit, upstream error) are thrown
 * as analysis.ts's typed errors for the route to map.
 */
export async function analyzeTestimony(
  client: Client,
  id: string,
): Promise<AnalyzeTestimonyResult> {
  const { data: testimony, error: fetchError } = await client
    .from("testimonies")
    .select("id, content")
    .eq("id", id)
    .maybeSingle();
  if (fetchError) return { kind: "fetchFailed", message: fetchError.message };
  if (!testimony) return { kind: "notFound" };

  const topics = await analyzeContent(testimony.content);
  if (topics.length > 0) {
    const { error } = await client.from("testimonies").update({ topics }).eq("id", testimony.id);
    if (error) return { kind: "updateFailed", message: error.message };
    invalidatePublicCaches();
  }
  return { kind: "ok", topics };
}

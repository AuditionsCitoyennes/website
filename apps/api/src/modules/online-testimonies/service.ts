import type { FastifyBaseLogger } from "fastify";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createHmac, hkdfSync, randomUUID } from "node:crypto";
import {
  composeAnswers,
  onlineCommuneOf,
  sanitizeText,
  type Database,
  type Json,
  type OnlineFormRefusal,
  type OnlineSubmitResult,
  type OnlineTestimonyInput,
} from "@ac/shared";
import { config, emailMode, hasEmail, hasServiceRole, isDev, rateLimitFactor } from "../../config";
import { logAudit } from "../../lib/audit";
import { sendOnlineNoticeEmail } from "../../lib/email/onlineNotice";
import { EmailRejectedError, EmailRetryableError } from "../../lib/email/resend";
import { sendOnlineVerificationEmail } from "../../lib/email/verification";
import { clientKey, clientNetworkKey } from "../../lib/rateLimit";
import { FR_GEO_RELEASE } from "../places/fr";
import { upsertGeoUnits } from "../places/geoUnits";
import { PlaceError, resolveTownHall, type OnlineTownHall } from "./townHall";

// "Témoigner": a visitor — nobody signed in — sends a testimony from the site.
//
// It joins the online audition of the month of their commune's town hall
// (created by the month's first testimony), and stays unpublished until the
// link emailed to them is clicked (/verifier/:token, modules/verification).
// One testimony per email per week. Everything that must not race — the
// limits, the weekly rule, the month's audition — happens in one database
// call (submit_online_testimony, service role only), which also counts the
// form's limits: a restart of the API resets none of them.
//
// The answer never depends on the address typed: a first testimony and a
// repeat within the week get the same 201 and the same body as soon as the
// database answered. The emails leave after the answer (followUp): the
// verification link for a stored testimony; for a repeat, one notice to the
// address the first time, nothing after. A testimony whose email never left
// is removed with its per-address row by releaseUnsent(), on a timer.
//
// Nothing public changes here — a pending testimony is not shown anywhere —
// so the public caches are NOT invalidated: an anonymous form must not be a
// way to flush them on every request.

type Client = SupabaseClient<Database>;

export const HOUR = 60 * 60 * 1000;

/**
 * Local development, emails only logged: the link the email would have
 * carried goes back to the page (and to the log) instead, so the form can be
 * tried end to end. Never anywhere else (APP_ENV fails closed).
 */
export const devLink = isDev && emailMode === "log";

/**
 * Without the service role nothing can be written, and without emails nothing
 * could ever be validated: refuse before writing anything.
 */
export const available = hasServiceRole && hasEmail;

const MONTHS = [
  "janvier",
  "février",
  "mars",
  "avril",
  "mai",
  "juin",
  "juillet",
  "août",
  "septembre",
  "octobre",
  "novembre",
  "décembre",
];

/** This month in Paris: its first day, and its name. */
function currentMonth(): { first: string; name: string; year: string } {
  const parts = new Intl.DateTimeFormat("fr-FR", {
    timeZone: "Europe/Paris",
    year: "numeric",
    month: "2-digit",
  }).formatToParts(new Date());
  const year = parts.find((p) => p.type === "year")!.value;
  const month = parts.find((p) => p.type === "month")!.value;
  return { first: `${year}-${month}-01`, name: MONTHS[Number(month) - 1], year };
}

/** "Audition en ligne de mai", "d'avril", "d'août", "d'octobre". */
function auditionTitle(monthName: string): string {
  return `Audition en ligne ${/^[aeiou]/.test(monthName) ? "d'" : "de "}${monthName}`;
}

/** The form's limits, as submit_online_testimony counts them (RATE_LIMITS
 *  relaxed: a hundred times more). Every call it accepts counts, a repeat of
 *  an address's week like a stored testimony; a refused one counts nothing.
 *  No ceiling on new auditions for the whole site: on the 1st of a month,
 *  every commune's first testimony makes one. */
export const FORM_LIMITS = {
  /** Calls per visitor (an IPv4 address, an IPv6 /64) in an hour. */
  visitorHourly: 5 * rateLimitFactor,
  /** Calls per IPv6 /48 in an hour. */
  networkHourly: 20 * rateLimitFactor,
  /** Calls of every visitor in 24 hours. */
  siteDaily: 300 * rateLimitFactor,
  /** Town halls one visitor's calls go to in 24 hours. */
  visitorTownHallsDaily: 3 * rateLimitFactor,
  /** Town halls the calls of one IPv6 /48 go to in 24 hours, its visitors
   *  together (FORM_NETWORK_TOWN_HALLS_DAILY, 10 by default). */
  networkTownHallsDaily: config.FORM_NETWORK_TOWN_HALLS_DAILY * rateLimitFactor,
};

/** A key of its own for each use, derived from the service role's key: the
 *  fingerprints below mean nothing without it (and change with it). */
function derivedKey(label: string): Buffer {
  return Buffer.from(hkdfSync("sha256", config.SUPABASE_SERVICE_ROLE_KEY, "", label, 32));
}

let keys: { quota: Buffer; visitor: Buffer } | null = null;
const keyed = (use: "quota" | "visitor", value: string): string => {
  keys ??= {
    quota: derivedKey("online-testimony-quota"),
    visitor: derivedKey("online-form-visitor"),
  };
  return createHmac("sha256", keys[use]).update(value).digest("hex");
};

/**
 * What the weekly quota knows of an address: a keyed fingerprint of the
 * mailbox it reaches — lowercased, without "+tag" (name+1@, name+2@… are one
 * mailbox), and for Gmail without dots (j.doe@ and jdoe@ are one mailbox
 * there).
 */
export function emailFingerprint(email: string): string {
  const at = email.lastIndexOf("@");
  let local = email.slice(0, at).trim().toLowerCase();
  let domain = email
    .slice(at + 1)
    .trim()
    .toLowerCase();
  const plus = local.indexOf("+");
  if (plus > 0) local = local.slice(0, plus);
  if (domain === "gmail.com" || domain === "googlemail.com") {
    local = local.replace(/\./g, "");
    domain = "gmail.com";
  }
  return keyed("quota", `${local}@${domain}`);
}

/** Who the limits count: the visitor's key (lib/rateLimit), and for IPv6 its
 *  /48 too, as keyed fingerprints (no address is stored). */
export function visitorKeys(ip: string): { visitor: string; network: string | null } {
  const network = clientNetworkKey(ip);
  return {
    visitor: keyed("visitor", clientKey(ip)),
    network: network === null ? null : keyed("visitor", network),
  };
}

/**
 * Where the month's audition of this town hall is filed (map phase 1), as
 * submit_online_testimony takes it: its units written first. Without them —
 * geo.api left the commune's département out, or the units could not be
 * written — the bucket is filed stale, and the placement job places it.
 */
async function bucketPlace(
  townHall: OnlineTownHall,
  log: FastifyBaseLogger,
): Promise<
  Pick<
    Database["public"]["Functions"]["submit_online_testimony"]["Args"],
    | "p_place_unit"
    | "p_place_path"
    | "p_locality_id"
    | "p_lat"
    | "p_lng"
    | "p_place_precision"
    | "p_geo_release"
  >
> {
  const { chain, place, pointKind } = townHall;
  if (!chain) return {};
  try {
    await upsertGeoUnits(chain.units);
  } catch (e) {
    log.warn(
      { err: e, unit: chain.unit },
      "online testimony: units not written, bucket left stale",
    );
    return {};
  }
  return {
    p_place_unit: chain.unit,
    p_place_path: chain.path,
    p_locality_id: chain.localityId ?? undefined,
    p_lat: place.lat,
    p_lng: place.lng,
    // The town hall itself, or only the commune's centre.
    p_place_precision: pointKind === "mairie" ? "address" : "commune",
    p_geo_release: FR_GEO_RELEASE,
  };
}

export type SubmitResult =
  /** Taken — stored, or a repeat of the address's week: answered alike, with
   *  this. `followUp` sends what the address is owed, after the answer. */
  | {
      kind: "accepted";
      townHall: string;
      title: string;
      devVerificationUrl?: string;
      followUp: () => Promise<void>;
    }
  /** A robot: dropped, but answered as if it had worked. */
  | { kind: "robot" }
  /** The commune could not be resolved (400) or its API is down (503). */
  | { kind: "placeRejected"; status: 400 | 503; message: string }
  /** A limit of the visitor, of its network, or of the town halls it wrote to. */
  | { kind: "limited"; retryAfterSeconds: number | null }
  /** The site's limit for the day is reached. */
  | { kind: "saturated"; retryAfterSeconds: number | null }
  /** The database call failed for another reason. */
  | { kind: "notSaved" };

/** How the emails leave: the senders, and the wait between two tries. */
export interface Delivery {
  verification: typeof sendOnlineVerificationEmail;
  notice: typeof sendOnlineNoticeEmail;
  wait: (ms: number) => Promise<void>;
}

const delivery: Delivery = {
  verification: sendOnlineVerificationEmail,
  notice: sendOnlineNoticeEmail,
  // Not holding the process open when it stops: what was left unsent is
  // released after its 30 minutes, by the next process if need be.
  wait: (ms) => new Promise((done) => setTimeout(done, ms).unref()),
};

/** An email is tried this many times, this long apart (same Idempotency-Key). */
export const EMAIL_TRIES = 3;
export const EMAIL_RETRY_MS = 60_000;

/** How long a testimony whose email never left is kept, and how often they are looked for. */
const UNSENT_KEPT = "30 minutes";
export const RELEASE_EVERY_MS = 5 * 60 * 1000;

type Delivered = "sent" | "refused" | "unsent";

/** One email, tried while the provider may still take it. */
async function deliver(
  log: FastifyBaseLogger,
  what: string,
  send: () => Promise<void>,
  wait: Delivery["wait"],
): Promise<Delivered> {
  for (let i = 0; i < EMAIL_TRIES; i++) {
    if (i > 0) await wait(EMAIL_RETRY_MS);
    try {
      await send();
      return "sent";
    } catch (e) {
      if (e instanceof EmailRejectedError) {
        log.error({ err: e }, `online testimony: ${what} email refused`);
        return "refused";
      }
      if (!(e instanceof EmailRetryableError)) {
        log.error({ err: e }, `online testimony: ${what} email not sent`);
        return "unsent";
      }
      log.warn({ err: e, try: i + 1 }, `online testimony: ${what} email not sent yet`);
    }
  }
  return "unsent";
}

/** Seconds until the time a refusal names (its window frees a place), within a day. */
function secondsUntil(at: string | undefined): number | null {
  const ms = Date.parse(at ?? "");
  if (!Number.isFinite(ms)) return null;
  return Math.min(86_400, Math.max(1, Math.ceil((ms - Date.now()) / 1000)));
}

/**
 * A visitor's testimony, from a well-formed form, past the in-memory first
 * line. `ip` is the visitor's address (lib/visitor).
 */
export async function submitOnlineTestimony(
  client: Client,
  log: FastifyBaseLogger,
  input: OnlineTestimonyInput,
  ip: string,
  send: Delivery = delivery,
): Promise<SubmitResult> {
  // A robot: the field no person sees is filled in, or the form was sent
  // faster than anyone could write. Answered as if it had worked.
  if (input.website || (input.elapsed_ms !== undefined && input.elapsed_ms < 3000)) {
    log.info(
      { honeypot: Boolean(input.website), elapsedMs: input.elapsed_ms },
      "online testimony dropped as a robot",
    );
    return { kind: "robot" };
  }

  let townHall;
  try {
    townHall = await resolveTownHall(onlineCommuneOf(input));
  } catch (e) {
    if (e instanceof PlaceError) {
      if (e.status === 503) log.warn({ err: e.cause }, "geo.api.gouv.fr unavailable");
      return { kind: "placeRejected", status: e.status, message: e.message };
    }
    throw e;
  }

  const month = currentMonth();
  const title = auditionTitle(month.name);
  const token = randomUUID();
  const place = await bucketPlace(townHall, log);
  const who = visitorKeys(ip);
  const args = {
    p_email_hash: emailFingerprint(input.email),
    p_person_name: sanitizeText(input.person_name) || "Anonyme",
    // The function takes NULL for no info; the generated type does not say so.
    p_person_info: (input.person_info ? sanitizeText(input.person_info) : null) as string,
    // Each answer under its question, in one text (see AUDITION_QUESTIONS).
    p_content: composeAnswers(input.answers.map(sanitizeText)),
    p_citycode: townHall.key,
    p_location: townHall.location,
    p_place: townHall.place as unknown as Json,
    p_month: month.first,
    p_title: title,
    p_audition_content: `Témoignages déposés en ligne sur le site en ${month.name} ${month.year}, rattachés à la ${townHall.location}.`,
    p_token: token,
    // A repeat of the address's week is reported, not refused: the answer
    // stays the same whatever the address.
    p_quota_mode: "report",
    p_visitor_key: who.visitor,
    ...(who.network === null ? {} : { p_network_key: who.network }),
    p_visitor_hourly_max: FORM_LIMITS.visitorHourly,
    p_network_hourly_max: FORM_LIMITS.networkHourly,
    p_site_daily_max: FORM_LIMITS.siteDaily,
    p_visitor_bucket_daily_max: FORM_LIMITS.visitorTownHallsDaily,
  };
  const networkTownHalls =
    who.network === null ? {} : { p_network_bucket_daily_max: FORM_LIMITS.networkTownHallsDaily };
  let { data, error } = await client.rpc("submit_online_testimony", {
    ...args,
    ...networkTownHalls,
    ...place,
  });
  // A database whose function does not take the newest arguments yet (deploy
  // order): each retry leaves out what an older function lacks, newest first,
  // and the testimony is filed all the same.
  if (error?.code === "PGRST202" && Object.keys(networkTownHalls).length > 0) {
    log.warn(
      { err: error },
      "online testimony: no network town-hall limit in this database, the visitor's only",
    );
    ({ data, error } = await client.rpc("submit_online_testimony", { ...args, ...place }));
  }
  if (error?.code === "PGRST202" && Object.keys(place).length > 0) {
    // Its bucket stale for the job.
    log.warn({ err: error }, "online testimony: no place arguments in this database, bucket stale");
    ({ data, error } = await client.rpc("submit_online_testimony", args));
  }
  if (error) {
    // PT429: one of the limits, none of which looks at the address.
    if (error.code === "PT429") {
      const retryAfterSeconds = secondsUntil(error.details);
      return (error.message as OnlineFormRefusal) === "site_limit"
        ? { kind: "saturated", retryAfterSeconds }
        : { kind: "limited", retryAfterSeconds };
    }
    log.error({ err: error }, "submit_online_testimony failed");
    return { kind: "notSaved" };
  }
  const result = data as OnlineSubmitResult;
  const answer = { kind: "accepted" as const, townHall: townHall.location, title };

  if (result.duplicate) {
    // The address is told once, by email; the visitor's page is not.
    const notice = `online-notice-${randomUUID()}`;
    return {
      ...answer,
      followUp: async () => {
        if (!result.notify) return;
        await deliver(log, "notice", () => send.notice(input.email, notice), send.wait);
      },
    };
  }

  const stored: Stored = { ...result, title, townHall: townHall.location };
  // Development without an email key: no email; the link the email would
  // have carried goes back to the page (and to the log) instead.
  if (devLink) {
    const devVerificationUrl = `${config.PUBLIC_APP_URL}/verifier/${token}`;
    log.warn({ devVerificationUrl }, "online testimony: dev mode, email NOT sent");
    return { ...answer, devVerificationUrl, followUp: () => emailed(client, log, stored) };
  }
  return {
    ...answer,
    followUp: async () => {
      const sent = await deliver(
        log,
        "verification",
        () => send.verification(input.email, token, townHall.location, title),
        send.wait,
      );
      if (sent === "sent") return emailed(client, log, stored);
      if (sent === "refused") return rollBack(client, log, result.testimony_id);
      log.error(
        { testimonyId: result.testimony_id },
        `online testimony: verification email never left, released after ${UNSENT_KEPT}`,
      );
    },
  };
}

/** A stored testimony, as the journal names it. */
type Stored = Extract<OnlineSubmitResult, { duplicate: false }> & {
  title: string;
  townHall: string;
};

/** The provider took the verification email: the testimony is kept, and logged. */
async function emailed(client: Client, log: FastifyBaseLogger, stored: Stored): Promise<void> {
  const { data, error } = await client
    .from("testimonies")
    .update({ verification_emailed_at: new Date().toISOString() })
    .eq("id", stored.testimony_id)
    .is("verification_emailed_at", null)
    .select("id");
  if (error) {
    log.error(
      { err: error, testimonyId: stored.testimony_id },
      "online testimony: email not recorded",
    );
    return;
  }
  if (data.length === 0) {
    log.warn(
      { testimonyId: stored.testimony_id },
      "online testimony released before its email left",
    );
    return;
  }
  await logAudit(client, log, {
    actorId: null,
    action: "testimony_submitted",
    targetType: "testimony",
    targetId: stored.testimony_id,
    metadata: {
      audition_id: stored.audition_id,
      audition_title: stored.title,
      town_hall: stored.townHall,
      audition_created: stored.audition_created,
    },
  });
}

/**
 * Refused for good — the address, most likely. Without its link the testimony
 * could never be published: it goes, and so does its per-address row (an
 * address mistyped must not be locked out for a week). The month's audition
 * goes with it if nobody else has joined it meanwhile (the database never
 * leaves an audition empty).
 */
async function rollBack(
  client: Client,
  log: FastifyBaseLogger,
  testimonyId: string,
): Promise<void> {
  const quota = await client
    .from("online_testimony_submissions")
    .delete()
    .eq("testimony_id", testimonyId);
  const row = await client.from("testimonies").delete().eq("id", testimonyId);
  if (quota.error || row.error) {
    log.error(
      { quota: quota.error, row: row.error, testimonyId },
      `online testimony: removal after a refused email incomplete, released after ${UNSENT_KEPT}`,
    );
  }
}

/** The testimonies whose verification email never left, once their time is
 *  up, go with their per-address rows: the address may send again. */
export async function releaseUnsent(client: Client, log: FastifyBaseLogger): Promise<void> {
  const { data, error } = await client.rpc("release_unsent_online_testimonies", {
    p_min_age: UNSENT_KEPT,
  });
  if (error) log.error({ err: error }, "online testimonies: unsent ones not released");
  else if (data > 0)
    log.info({ released: data }, "online testimonies released: their email never left");
}

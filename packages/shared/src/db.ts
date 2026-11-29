import type { Tables, TablesInsert, TablesUpdate, Enums } from "./database.types";

// ---- Row aliases -----------------------------------------------------------

export type Audition = Tables<"auditions">;
/** Where an audition is filed (map phase 1): written by the API, the backfill
 *  and the seed, never by the old app. */
export type AuditionPlaceColumn =
  | "place_unit"
  | "place_path"
  | "locality_id"
  | "lieu_key"
  | "lat"
  | "lng"
  | "place_precision"
  | "place_candidates"
  | "placed_location"
  | "placed_rules"
  | "geo_release";
/** Generated from the place columns. The generated Insert and Update types
 *  list them, but the database refuses any value (428C9). */
export type AuditionGeneratedColumn = "place_stale" | "lieu_id";
/** An audition's place as read. */
export type AuditionPlace = Pick<Audition, AuditionPlaceColumn | AuditionGeneratedColumn>;
/** A write type that refuses the generated columns, from a spread as well. */
type WithoutGenerated<T> = Omit<T, AuditionGeneratedColumn> & {
  [K in AuditionGeneratedColumn]?: never;
};
/** An audition's place as written. */
export type AuditionPlaceWrite = WithoutGenerated<
  Pick<TablesInsert<"auditions">, AuditionPlaceColumn>
>;
/** An audition insert or update, as an app may send it. */
export type AuditionInsert = WithoutGenerated<TablesInsert<"auditions">>;
export type AuditionUpdate = WithoutGenerated<TablesUpdate<"auditions">>;
/** A unit auditions are filed under (geo_units: server only). */
export type GeoUnit = Tables<"geo_units">;
/** The columns the database derives from a testimony (trigger
 *  testimonies_derive) for its own counts and search: no app reads or writes them. */
export type TestimonyDerivedColumn =
  "search_text" | "theme_mask" | "themes_approx" | "untagged" | "derive_version";
/** Who certified that the witness agreed to publication, and when: written by
 *  the API when a volunteer sends testimonies, read by no screen (neither the
 *  public key nor admin_testimonies() reads them). */
export type TestimonyConsentColumn = "consent_certified_by" | "consent_certified_at";
/** When a testimony's link was issued, when the email provider last accepted
 *  a verification email for it, and when the witness validated. The database
 *  stamps the first and the last where the writer does not (a link that is set
 *  or changes is issued now, a status that becomes 'verified' is stamped now);
 *  whoever sends the email writes verification_emailed_at. Server only:
 *  neither the public key nor a signed-in account reads or sets them. */
export type TestimonyTimeColumn =
  "verification_issued_at" | "verification_emailed_at" | "verified_at";
/** A testimony's times, as the server reads them. */
export type TestimonyTimes = Pick<Tables<"testimonies">, TestimonyTimeColumn>;
export type Testimony = Omit<
  Tables<"testimonies">,
  TestimonyDerivedColumn | TestimonyConsentColumn | TestimonyTimeColumn
>;
/**
 * A testimony as the admin screens get it: email included, never the
 * verification token (only the witness's link carries it).
 */
export type AdminTestimony = Omit<Testimony, "verification_token">;
export type UserRole = Tables<"user_roles">;
export type AuditLogEntry = Tables<"audit_log">;

export type AppRole = Enums<"app_role">;
export type AuditionStatus = Enums<"audition_status">;

// ---- Server-only functions --------------------------------------------------
//
// What the service role's functions answer where the generated types cannot
// say it: a jsonb answer is typed Json there. (They also mark every column of
// a returned table non-null. Those that can be null: `username`, `bio` and
// `last_sign_in_at` of registration_candidates; `email`, `username` and
// `created_at` of role_holders; every column of audit_entries but `id` and
// `action`.)

export type ApproveRegistrationOutcome =
  /** The admin role was given and the account's sessions ended. */
  | "approved"
  /** A dry run: it would be approved. */
  | "approvable"
  | "not_found"
  /** Its address was never confirmed, or it has none. */
  | "not_confirmed"
  /** It already holds a role. */
  | "not_pending"
  /** One of its sign-in providers did not vouch for the address. */
  | "unverified_identity";

/** approve_registration(p_user_id, p_dry_run): the outcome, and the account as
 *  the database has it (null when not found). `sessions_ended` is false in a
 *  dry run, and when the database could not end them. */
export interface ApproveRegistrationResult {
  outcome: ApproveRegistrationOutcome;
  email: string | null;
  username: string | null;
  has_password: boolean | null;
  sessions_ended: boolean;
}

/** submit_online_testimony's refusals: the message of its PT429 errors.
 *  `weekly_limit` is raised in the 'raise' quota mode only. The others count
 *  every accepted call, whether it stored a testimony or repeated an
 *  address's week; `bucket_limit`: the calls of the last 24 hours of the
 *  visitor, or of its network, already went to as many town halls as
 *  allowed. */
export type OnlineFormRefusal =
  "weekly_limit" | "visitor_limit" | "network_limit" | "site_limit" | "bucket_limit";

/** What submit_online_testimony answers: a stored testimony, or, in the
 *  'report' quota mode, an address that already sent one this week (`notify`:
 *  the address has not been told yet for that testimony; the call did the
 *  work of a stored one and undid it, so both take as long). A testimony stored
 *  in 'report' mode is not emailed yet: the caller sets its
 *  verification_emailed_at once the provider accepted the email, and
 *  release_unsent_online_testimonies() removes those left without it. */
export type OnlineSubmitResult =
  | { duplicate: false; testimony_id: string; audition_id: string; audition_created: boolean }
  | { duplicate: true; notify: boolean };

/** purge_expired(p_dry_run): what it removed, or would remove. `accounts` and
 *  `auth_audit_entries` (the sign-in journal Auth keeps) are -1 where the
 *  database does not let it delete them. */
export interface PurgeCounts {
  dry_run: boolean;
  unsent_online_testimonies: number;
  pending_online_testimonies: number;
  quota_rows: number;
  form_hits: number;
  audit_entries: number;
  auth_audit_entries: number;
  tokens: number;
  accounts: number;
}

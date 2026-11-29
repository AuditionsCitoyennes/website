import "dotenv/config";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

/** A host on this machine (`supabase start`, a test), not a hosted one. */
function isLocalHost(hostname: string): boolean {
  return (
    ["localhost", "127.0.0.1", "[::1]", "host.docker.internal"].includes(hostname) ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".test")
  );
}

/** The host of a URL, without the dot a fully qualified name may end with; "" when it is not one. */
function hostOf(url: string | undefined): string {
  try {
    return new URL(url ?? "").hostname.replace(/\.$/, "");
  } catch {
    return "";
  }
}

// What the live site runs on: its Supabase project (the address is in the
// site's own bundle) and its public hosts. An API pointed at either never
// runs with the options made for testing, whatever APP_ENV says.
const PRODUCTION_DATABASE_HOST = "nnnhefcdanzxsgnaletc.supabase.co";
const PRODUCTION_SITE_HOSTS = ["auditionscitoyennes.com", "www.auditionscitoyennes.com"];

// The Send Email hook secret of the local stack (supabase/config.toml), by
// its SHA-256: a value everyone can read, accepted only beside a database on
// this machine.
const LOCAL_HOOK_SECRET_SHA256 = "dc1a9cbafc687eb8dbc5c6c0f7315bd23512d22fdd2c69f8ac336a39d09554b9";
/** A Standard Webhooks secret as Supabase makes them: at least 24 bytes of key, in base64. */
const HOOK_SECRET_SHAPE = /^v1,whsec_[A-Za-z0-9+/]{32,}={0,2}$/;

const HOOK_SECRET_PROBLEM =
  "SEND_EMAIL_HOOK_SECRET must be `v1,whsec_` followed by at least 32 base64 characters";

/** Why a production WEB_ORIGIN or PUBLIC_APP_URL is refused, null when it is fine. */
function publicUrlProblem(value: string | undefined): string | null {
  if (!value) return "is required in production";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "must be a URL";
  }
  // A prod-like API on a developer's machine has no certificate.
  const secure =
    url.protocol === "https:" || (url.protocol === "http:" && isLocalHost(url.hostname));
  if (!secure) return "must be https";
  if (url.origin !== value) return "must be the site's origin alone: no path, no trailing slash";
  return null;
}

/** The token algorithms the API can check. */
const JWT_ALG_NAMES = ["ES256", "RS256", "HS256"] as const;
export type JwtAlg = (typeof JWT_ALG_NAMES)[number];

/** A variable left empty (a deploy passes every name, set or not) counts as unset. */
const emptyAsUnset = (v: unknown) => (typeof v === "string" && v.trim() === "" ? undefined : v);

const schema = z
  .object({
    // Where the API runs. Anything but "local" behaves as production: a server
    // whose environment was forgotten fails closed (no development shortcut).
    APP_ENV: z.enum(["local", "staging", "production"]).default("production"),
    // How emails leave: "live" to their recipients; "redirect" to
    // EMAIL_REDIRECT_TO but for EMAIL_ALLOWLIST's; "outbox" not at all, kept in the database for the
    // site's test outbox (staging: testers read what their actions sent, and
    // never email real people); "log" not at all, only written to the log.
    // Default: live in production, log elsewhere. Production takes neither
    // outbox nor log; the live site's database or address never outbox.
    EMAIL_MODE: z.enum(["live", "redirect", "outbox", "log"]).optional(),
    EMAIL_REDIRECT_TO: z.string().email().optional(),
    // Redirect mode only: recipients still reached directly — the testers' own
    // addresses, so each gets their own links. Comma-separated addresses or
    // "@domain" entries; every other recipient is redirected.
    EMAIL_ALLOWLIST: z
      .string()
      .default("")
      .transform((s) =>
        s
          .split(",")
          .map((entry) => entry.trim().toLowerCase())
          .filter(Boolean),
      ),
    LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),
    // The version running: the commit its image was built from (the Dockerfile
    // sets it), "dev" otherwise. /health shows it, so a deploy can wait for it.
    APP_VERSION: z.string().default("dev"),
    PORT: z.coerce.number().default(3000),
    // The site's origin (CORS) and the address its emails link to. Required
    // in production: https, nothing after the host (see the rules below).
    // Elsewhere they default to the local dev server's.
    WEB_ORIGIN: z.string().optional(),
    PUBLIC_APP_URL: z.string().optional(),
    SUPABASE_URL: z.string().url(),
    SUPABASE_ANON_KEY: z.string().min(1),
    SUPABASE_SERVICE_ROLE_KEY: z.string().optional().default(""),
    ANTHROPIC_API_KEY: z.string().optional().default(""),
    // Supabase Auth's Send Email hook ("v1,whsec_…", from the project's Auth
    // Hooks page): set, the API takes Auth's emails (sign-up confirmation,
    // password reset…) at /api/hooks/send-email and sends them like its own —
    // into the outbox on staging. Production refuses a value of another
    // shape; the local stack's own is accepted only beside a local database.
    SEND_EMAIL_HOOK_SECRET: z.string().optional().default(""),
    RESEND_API_KEY: z.string().optional().default(""),
    // The reverse proxies the API sits behind, as a comma-separated list of IP
    // addresses or CIDR ranges (in production: the proxy's addresses, e.g.
    // Cloudflare's published ranges or the private network between the proxy
    // and the container). Only X-Forwarded-* headers written by one of them are
    // believed when reading the visitor's address (rate limits of the public
    // "Témoigner" form), so a client can't spoof it. Empty when the API is
    // reached directly; "0", the old hop-count spelling, also means no proxy.
    TRUST_PROXY: z
      .string()
      .default("")
      .transform((s) => (s.trim() === "0" ? "" : s.trim())),
    // Shared with the site's own proxy (the Cloudflare Worker in front of the
    // web app, apps/web/worker): requests through it come from Cloudflare, so
    // it passes the visitor's address in X-Visitor-IP, believed only with this
    // secret (see lib/visitor). At least 32 characters, the spaces around it
    // not counted (a header never carries them); empty: no such proxy.
    // Required in production.
    PROXY_SECRET: z
      .string()
      .default("")
      .transform((s) => s.trim())
      .refine((s) => s === "" || s.length >= 32, "PROXY_SECRET: 32 characters at least"),
    // "true": the API answers only requests that come through the site's
    // proxy (with PROXY_SECRET), so that nothing in front of the site
    // (Cloudflare, staging's Access gate) can be walked around by calling the
    // API's own address. Still open: /health, /api/health, and the Supabase
    // Auth hook (signed with its own secret). Default: true in production,
    // false elsewhere.
    REQUIRE_PROXY: z
      .enum(["true", "false"])
      .optional()
      .transform((v) => (v === undefined ? undefined : v === "true")),
    // Where the geocode cache lives on disk (a volume, in a
    // container). Empty: the apps/api directory, as always for a developer.
    CACHE_DIR: z.string().optional().default(""),
    // The Base Adresse Nationale the geocoder asks (its /search/ and
    // /reverse/ live under it): api-adresse.data.gouv.fr, or its successor
    // https://data.geopf.fr/geocodage.
    BAN_BASE_URL: z
      .string()
      .url()
      .default("https://api-adresse.data.gouv.fr")
      .transform((s) => s.replace(/\/+$/, "")),
    // Where /api/map and the admin list read where each audition is: "db",
    // the place columns the API stores when an audition is written (map phase
    // 1); "geocoder", the geocode cache, at read time, as before (the
    // default, until a database has been placed). Without the service role,
    // or when the stored places cannot be read, "db" falls back to
    // "geocoder" (geo_units is server only).
    MAP_SOURCE: z.enum(["db", "geocoder"]).default("geocoder"),
    // "true": the placement job runs (modules/places/placementJob.ts): it
    // places, through the service role, every audition the old app wrote or
    // moved, and re-places the lieux a LOCATION_RULES change moves. Off by
    // default: a database is placed for the first time by its reviewed
    // backfill or the super admin's sweep (dry run first), never by whichever
    // API happens to boot against it. Needs MAP_SOURCE=db.
    PLACEMENT_JOB: z
      .enum(["true", "false"])
      .default("false")
      .transform((v) => v === "true"),
    // "true": the testing tools (staging, local), such as ?source=geocoder on
    // /api/map and the admin list, which serves the other build. Refused in
    // production and on the live site's database or address.
    TEST_TOOLS: z
      .enum(["true", "false"])
      .default("false")
      .transform((v) => v === "true"),
    // The shortest free text the place reads apply (/api/places…): 1, any,
    // as the Témoignages page always searched; 3 if the load test shows 1-2
    // letter searches too slow at scale (shorter texts are then ignored, and
    // the answer says textIgnored).
    SEARCH_MIN_CHARS: z.coerce.number().int().min(1).max(10).default(1),
    // "relaxed": the place reads' miss and search limits, the online form's
    // limits and the per-visitor limits of server.ts, ×100 — for a load
    // campaign on staging only (refused anywhere else), with emails kept
    // (EMAIL_MODE outbox or log): the form would otherwise send up to 30,000
    // real emails a day to typed addresses.
    RATE_LIMITS: z.enum(["normal", "relaxed"]).default("normal"),
    // The town halls the public form's calls from one network (an IPv6 /48,
    // its visitors together) may go to in 24 hours: 10. A value the
    // maintainer may change; RATE_LIMITS=relaxed multiplies it like the
    // form's other limits. An IPv4 address is a visitor of its own, with no
    // wider network: its own limit is 3 town halls.
    FORM_NETWORK_TOWN_HALLS_DAILY: z.preprocess(
      emptyAsUnset,
      z.coerce.number().int().min(1).max(1000).default(10),
    ),
    // "required": an account that holds a role is answered only when its
    // session passed a second factor (aal2), GET /api/me apart; otherwise it
    // is told `mfa_required`. Off until every admin has enrolled one.
    ADMIN_MFA: z.preprocess(emptyAsUnset, z.enum(["off", "required"]).default("off")),
    // Cloudflare Turnstile's secret key: set, the public « Témoigner » form
    // is accepted only with a captcha token (lib/captcha.ts). Empty: no captcha.
    TURNSTILE_SECRET_KEY: z.preprocess(emptyAsUnset, z.string().default("")),
    // The algorithms a session token may be signed with, comma-separated.
    // HS256 (the project's legacy secret) is checked by asking Auth, the two
    // others here, against the project's public keys.
    JWT_ALGS: z.preprocess(
      emptyAsUnset,
      z
        .string()
        .default(JWT_ALG_NAMES.join(","))
        .transform((s) => s.split(",").map((alg) => alg.trim()))
        .pipe(z.array(z.enum(JWT_ALG_NAMES)).min(1)),
    ),
    // The `iss` a session token must carry. Default: <SUPABASE_URL>/auth/v1,
    // what Supabase Auth writes; to set when the API reaches Auth under
    // another address than the one Auth knows itself by.
    JWT_ISSUER: z.preprocess(emptyAsUnset, z.string().url().optional()),
  })
  .refine((c) => c.EMAIL_MODE !== "redirect" || c.EMAIL_REDIRECT_TO, {
    message: "EMAIL_MODE=redirect needs EMAIL_REDIRECT_TO",
    path: ["EMAIL_REDIRECT_TO"],
  })
  .refine((c) => !(c.REQUIRE_PROXY ?? c.APP_ENV === "production") || c.PROXY_SECRET, {
    message: "REQUIRE_PROXY=true (the default in production) needs PROXY_SECRET",
    path: ["PROXY_SECRET"],
  })
  // The outbox shows every email to whoever opens the site: real people's
  // emails must never land there.
  .refine((c) => !(c.EMAIL_MODE === "outbox" && c.APP_ENV === "production"), {
    message: "EMAIL_MODE=outbox is refused in production",
    path: ["EMAIL_MODE"],
  })
  .refine((c) => !(c.TEST_TOOLS && c.APP_ENV === "production"), {
    message: "TEST_TOOLS=true is refused in production",
    path: ["TEST_TOOLS"],
  })
  // Production says where it is and who may call it: nothing is left to a
  // development default.
  .superRefine((c, ctx) => {
    if (c.APP_ENV !== "production") return;
    for (const name of ["WEB_ORIGIN", "PUBLIC_APP_URL"] as const) {
      const problem = publicUrlProblem(c[name]);
      if (problem) ctx.addIssue({ code: "custom", message: `${name} ${problem}`, path: [name] });
    }
    if (!c.PROXY_SECRET) {
      ctx.addIssue({
        code: "custom",
        message: "PROXY_SECRET is required in production",
        path: ["PROXY_SECRET"],
      });
    }
    // Logged emails reach nobody, and write each recipient to the log.
    if (c.EMAIL_MODE === "log") {
      ctx.addIssue({
        code: "custom",
        message: "EMAIL_MODE=log is refused in production",
        path: ["EMAIL_MODE"],
      });
    }
    if (c.SEND_EMAIL_HOOK_SECRET && !HOOK_SECRET_SHAPE.test(c.SEND_EMAIL_HOOK_SECRET)) {
      ctx.addIssue({
        code: "custom",
        message: HOOK_SECRET_PROBLEM,
        path: ["SEND_EMAIL_HOOK_SECRET"],
      });
    }
  })
  // The live site's database or address: never with the options made for
  // testing, whatever APP_ENV says.
  .superRefine((c, ctx) => {
    const live =
      hostOf(c.SUPABASE_URL) === PRODUCTION_DATABASE_HOST ||
      [c.WEB_ORIGIN, c.PUBLIC_APP_URL].some((url) => PRODUCTION_SITE_HOSTS.includes(hostOf(url)));
    if (!live) return;
    const refuse = (name: "EMAIL_MODE" | "TEST_TOOLS" | "RATE_LIMITS", what: string) =>
      ctx.addIssue({
        code: "custom",
        message: `${what} is refused on the live site's database or address`,
        path: [name],
      });
    if (c.EMAIL_MODE === "outbox") refuse("EMAIL_MODE", "EMAIL_MODE=outbox");
    if (c.TEST_TOOLS) refuse("TEST_TOOLS", "TEST_TOOLS=true");
    if (c.RATE_LIMITS === "relaxed") refuse("RATE_LIMITS", "RATE_LIMITS=relaxed");
  })
  .refine(
    (c) =>
      isLocalHost(hostOf(c.SUPABASE_URL)) ||
      createHash("sha256").update(c.SEND_EMAIL_HOOK_SECRET).digest("hex") !==
        LOCAL_HOOK_SECRET_SHA256,
    {
      message:
        "SEND_EMAIL_HOOK_SECRET is the local stack's: accepted only with a local SUPABASE_URL",
      path: ["SEND_EMAIL_HOOK_SECRET"],
    },
  )
  .refine((c) => c.RATE_LIMITS !== "relaxed" || c.APP_ENV === "staging", {
    message: "RATE_LIMITS=relaxed is refused outside staging",
    path: ["RATE_LIMITS"],
  })
  // Staging's default email mode is log (see emailMode below).
  .refine((c) => c.RATE_LIMITS !== "relaxed" || ["outbox", "log"].includes(c.EMAIL_MODE ?? "log"), {
    message: "RATE_LIMITS=relaxed needs EMAIL_MODE outbox or log",
    path: ["RATE_LIMITS"],
  });

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error("Configuration invalide:", z.flattenError(parsed.error).fieldErrors);
  process.exit(1);
}

/** The apps/api directory: src/.. for tsx, dist/.. once bundled. */
const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");

/** The local dev server's address: what WEB_ORIGIN and PUBLIC_APP_URL are outside production when unset. */
const LOCAL_SITE = "http://localhost:5173";

export const config = {
  ...parsed.data,
  WEB_ORIGIN: parsed.data.WEB_ORIGIN ?? LOCAL_SITE,
  PUBLIC_APP_URL: parsed.data.PUBLIC_APP_URL ?? LOCAL_SITE,
  REQUIRE_PROXY: parsed.data.REQUIRE_PROXY ?? parsed.data.APP_ENV === "production",
  /** The directory the geocode cache is kept in (CACHE_DIR, else apps/api). */
  CACHE_DIR: parsed.data.CACHE_DIR ? resolve(parsed.data.CACHE_DIR) : APP_DIR,
};

/** What the start-up log says is off about the configuration without refusing it. */
export const configWarnings: string[] = [];
if (config.SEND_EMAIL_HOOK_SECRET && !HOOK_SECRET_SHAPE.test(config.SEND_EMAIL_HOOK_SECRET)) {
  // Refused in production (above); staging's deploy must not fail on it.
  configWarnings.push(HOOK_SECRET_PROBLEM);
}

/** Whether privileged operations (analysis, emails, role mgmt) are available. */
export const hasServiceRole = config.SUPABASE_SERVICE_ROLE_KEY.length > 0;

/**
 * Where /api/map and the admin list read places from: MAP_SOURCE, but the
 * geocode cache without the service role (geo_units is server only). The
 * stored build also falls back to the geocoder's, per request, when the
 * place columns or geo_units cannot be read (a database without them yet).
 */
export const mapSource: "db" | "geocoder" =
  config.MAP_SOURCE === "db" && hasServiceRole ? "db" : "geocoder";

/** What the rate limits are multiplied by: 100 under RATE_LIMITS=relaxed (staging load tests). */
export const rateLimitFactor = config.RATE_LIMITS === "relaxed" ? 100 : 1;

/** Local development, and nothing else: the only place shortcuts are allowed. */
export const isDev = config.APP_ENV === "local";

/** Whether SUPABASE_URL is a stack on this machine (`supabase start`, tests), not a hosted project. */
export const localDatabase = isLocalHost(new URL(config.SUPABASE_URL).hostname);

/** The `iss` of a session token of this project (JWT_ISSUER, else Supabase Auth's own address). */
export const jwtIssuer = config.JWT_ISSUER ?? `${config.SUPABASE_URL.replace(/\/+$/, "")}/auth/v1`;

/** How emails leave (see EMAIL_MODE above). */
export const emailMode = config.EMAIL_MODE ?? (config.APP_ENV === "production" ? "live" : "log");

/** Whether emails go out (or, in log and outbox modes, are accounted for without a Resend key). */
export const hasEmail =
  emailMode === "log" ||
  (emailMode === "outbox" ? hasServiceRole : config.RESEND_API_KEY.length > 0);

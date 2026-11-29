import type { FastifyReply, FastifyRequest } from "fastify";
import fp from "fastify-plugin";
import type { JWK, SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@ac/shared";
import {
  config,
  hasServiceRole,
  jwtIssuer,
  localDatabase,
  rateLimitFactor,
  type JwtAlg,
} from "../config";
import { cappedFetch } from "./cappedFetch";
import { clientKey, refundHits, takeHits, type HitRule } from "./rateLimit";
import { adminClient, clientForToken } from "./supabase";
import { timedFetch } from "./timedFetch";
import { visitorIp } from "./visitor";

/** One way the session was authenticated, and when (seconds since the epoch). */
export interface AuthMethod {
  method: string;
  timestamp: number;
}

/** The caller, as the JWT says: the only fields the routes read. */
export interface AuthUser {
  id: string;
  email?: string;
  user_metadata: Record<string, unknown>;
  /** The Auth session the token belongs to, when the token names one. */
  sessionId: string | null;
  /** How strongly the session was authenticated: "aal2" once a second factor passed. */
  aal: string | null;
  /** The session's sign-ins (password, oauth, totp…), each with its time. */
  amr: AuthMethod[];
}

declare module "fastify" {
  interface FastifyInstance {
    /** preHandler that requires a valid Supabase JWT. */
    authenticate: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }
  interface FastifyContextConfig {
    /**
     * With ADMIN_MFA=required, the route still answers a role holder whose
     * session has not passed a second factor: what the site reads to learn
     * who is signed in, before it asks for the factor.
     */
    beforeSecondFactor?: boolean;
  }
  interface FastifyRequest {
    user: AuthUser;
    token: string;
    /** RLS-scoped Supabase client for the authenticated caller (data only: see clientForToken). */
    supabase: SupabaseClient<Database>;
  }
}

// ---- Refusals ---------------------------------------------------------------

// Every refusal says why in `code`, beside the text shown to the person.

const refuse = (reply: FastifyReply, status: number, error: string, code: string) =>
  reply.code(status).send({ error, code });

const notSignedIn = (reply: FastifyReply) => refuse(reply, 401, "Non authentifié", "not_signed_in");
const invalidSession = (reply: FastifyReply) =>
  refuse(reply, 401, "Session invalide", "invalid_session");
const tooManyAttempts = (reply: FastifyReply, waitMs: number) =>
  refuse(
    reply.header("Retry-After", String(Math.ceil(waitMs / 1000))),
    429,
    "Trop de tentatives. Réessayez dans une minute.",
    "too_many_attempts",
  );
const authUnavailable = (reply: FastifyReply) =>
  refuse(
    reply.header("Retry-After", "5"),
    503,
    "La session n'a pas pu être vérifiée. Réessayez dans un instant.",
    "auth_unavailable",
  );

function forbidden(reply: FastifyReply, message: string, code: string): false {
  reply.code(403).send({ statusCode: 403, error: "Forbidden", message, code });
  return false;
}

// ---- Tokens -----------------------------------------------------------------

/** A session token is a few hundred characters; nothing longer is looked at. */
const TOKEN_MAX = 4096;
const TOKEN_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Claims = Record<string, unknown>;

interface Decoded {
  alg: JwtAlg;
  kid: string | null;
  claims: Claims;
}

function jsonObject(part: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** `localhost` and `127.0.0.1` name the same local stack. */
const localAlias = (url: string) => url.replace("//localhost", "//127.0.0.1");

/**
 * What a bearer says of itself, read without any call, or null when it cannot
 * be one of this project's session tokens: not three base64url parts of JSON
 * within TOKEN_MAX, an algorithm outside JWT_ALGS, an asymmetric one without
 * a key id, another issuer or audience, no account id, or past its expiry.
 * Nothing here is trusted before the signature is checked.
 */
export function decodeToken(token: string, now = Date.now()): Decoded | null {
  if (token.length > TOKEN_MAX || !TOKEN_SHAPE.test(token)) return null;
  const [head, body] = token.split(".");
  const header = jsonObject(head);
  const claims = jsonObject(body);
  if (!header || !claims) return null;
  const alg = config.JWT_ALGS.find((a) => a === header.alg);
  if (!alg) return null;
  const kid = typeof header.kid === "string" && header.kid.length <= 128 ? header.kid : null;
  if (alg !== "HS256" && !kid) return null;
  if (typeof claims.sub !== "string" || !UUID.test(claims.sub)) return null;
  if (typeof claims.exp !== "number" || claims.exp * 1000 <= now) return null;
  const iss = typeof claims.iss === "string" ? claims.iss : "";
  if (iss !== jwtIssuer && !(localDatabase && localAlias(iss) === localAlias(jwtIssuer))) {
    return null;
  }
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes("authenticated")) return null;
  return { alg, kid, claims };
}

function userOf(claims: Claims): AuthUser {
  const amr = Array.isArray(claims.amr) ? claims.amr : [];
  return {
    id: claims.sub as string,
    email: typeof claims.email === "string" ? claims.email : undefined,
    user_metadata: (claims.user_metadata as Record<string, unknown> | undefined) ?? {},
    sessionId: typeof claims.session_id === "string" ? claims.session_id : null,
    aal: typeof claims.aal === "string" ? claims.aal : null,
    amr: amr.filter(
      (m): m is AuthMethod =>
        !!m &&
        typeof (m as AuthMethod).method === "string" &&
        typeof (m as AuthMethod).timestamp === "number",
    ),
  };
}

// ---- Checks that cost a call to Auth ----------------------------------------

// A token signed with a published key is checked here, at no cost. Two checks
// need Supabase Auth: a token signed with the project's shared secret (HS256,
// Auth is asked), and a key id not seen yet (the key set is read again). A
// visitor's failed ones are counted, and past the limit such tokens are
// refused unasked for the rest of the minute; a token checked here passes
// whatever its sender's neighbours did.

const COSTLY_FAILURES_PER_MINUTE = 20;

function costlyRule(req: FastifyRequest): HitRule {
  return {
    key: `auth-fail:${clientKey(visitorIp(req))}`,
    n: 1,
    max: COSTLY_FAILURES_PER_MINUTE * rateLimitFactor,
    windowMs: 60_000,
  };
}

/** Counts one costly check for the visitor: how long to wait when refused, else the function that uncounts it (the check passed). */
function takeCostlyCheck(req: FastifyRequest): { waitMs: number } | { passed: () => void } {
  const rule = costlyRule(req);
  const takenAt = Date.now();
  const waitMs = takeHits([rule]);
  return waitMs > 0 ? { waitMs } : { passed: () => refundHits([rule], takenAt) };
}

// ---- The project's signing keys ---------------------------------------------

type Jwk = JWK & { kid: string };

/** How long a fetched key set is used before it is read again. */
const JWKS_TTL_MS = 10 * 60_000;
/** The least time between two reads of the key set; shorter while none is held (Auth out of reach at boot). */
const JWKS_RETRY_MS = 10_000;
const JWKS_FIRST_RETRY_MS = 2000;
/** How long a key id the key set does not hold is refused without asking again. */
const UNKNOWN_KID_MS = 60_000;
const UNKNOWN_KIDS_MAX = 1000;
const JWKS_KEYS_MAX = 16;

const jwksUrl = `${config.SUPABASE_URL.replace(/\/+$/, "")}/auth/v1/.well-known/jwks.json`;
const jwksFetch = cappedFetch(64 * 1024, timedFetch(undefined, { readMs: 5000 }));

let jwks: { keys: Jwk[]; at: number } | null = null;
let jwksAskedAt = 0;
let jwksInFlight: Promise<void> | null = null;
const unknownKids = new Map<string, number>();

/** Reads the project's key set again, one read at a time; the set held stays when Auth does not answer. */
function refreshJwks(): Promise<void> {
  jwksInFlight ??= (async () => {
    jwksAskedAt = Date.now();
    try {
      const res = await jwksFetch(jwksUrl, {
        headers: { apikey: config.SUPABASE_ANON_KEY },
        redirect: "error",
      });
      if (!res.ok) return;
      const body = (await res.json()) as { keys?: unknown } | null;
      if (!body || !Array.isArray(body.keys)) return;
      const keys = body.keys.filter(
        (k): k is Jwk => !!k && typeof k === "object" && typeof (k as Jwk).kid === "string",
      );
      jwks = { keys: keys.slice(0, JWKS_KEYS_MAX), at: Date.now() };
    } catch {
      // Kept as it was.
    } finally {
      jwksInFlight = null;
    }
  })();
  return jwksInFlight;
}

/** Whether the key set held was read at `time` or later. */
const readSince = (time: number) => jwks !== null && jwks.at >= time;

type KeyAnswer = { key: Jwk } | { refused: "unknown" | "unavailable" } | { waitMs: number };

/**
 * The published key a token names. The key set is read again when it is
 * past its time or lacks the id, at most once per JWKS_RETRY_MS; a read asked
 * for by an id it turns out not to hold counts against the visitor, and the
 * id is then refused unasked for UNKNOWN_KID_MS.
 */
async function signingKey(kid: string, req: FastifyRequest): Promise<KeyAnswer> {
  const find = () => jwks?.keys.find((k) => k.kid === kid);
  const now = Date.now();
  const held = find();
  if (held && jwks && jwks.at + JWKS_TTL_MS > now) return { key: held };
  if (!held && (unknownKids.get(kid) ?? 0) > now) return { refused: "unknown" };

  if (jwksInFlight) {
    // A read under way answers everyone waiting on it.
    await jwksInFlight;
  } else if (now - jwksAskedAt >= (jwks ? JWKS_RETRY_MS : JWKS_FIRST_RETRY_MS)) {
    // A known key past its time is not the visitor's doing: only an unknown id counts.
    const check = held ? null : takeCostlyCheck(req);
    if (check && "waitMs" in check) return check;
    await refreshJwks();
    // Neither is a set Auth did not give.
    if (check && (find() || !readSince(now))) check.passed();
  }
  const key = find();
  if (key) return { key };
  if (!jwks) return { refused: "unavailable" };
  if (readSince(now)) {
    unknownKids.delete(kid);
    unknownKids.set(kid, now + UNKNOWN_KID_MS);
    while (unknownKids.size > UNKNOWN_KIDS_MAX) {
      unknownKids.delete(unknownKids.keys().next().value!);
    }
  }
  return { refused: "unknown" };
}

/** An error of Auth's that says nothing of the token: no answer, a failure of its own, or its rate limit. */
const authFailed = (error: { status?: number }) =>
  !error.status || error.status >= 500 || error.status === 429;

/**
 * Whether supabase-js vouches for the token: its signature against `keys`,
 * or Auth's word when there are none ("unavailable" when Auth did not say).
 */
async function vouchedFor(token: string, keys?: Jwk[]): Promise<boolean | "unavailable"> {
  try {
    const { data, error } = await adminClient.auth.getClaims(token, keys ? { jwks: { keys } } : {});
    if (error && !keys && authFailed(error)) return "unavailable";
    return !error && !!data;
  } catch {
    // A key of another kind than the header says, a part that is not what it claims.
    return false;
  }
}

// ---- Sessions ---------------------------------------------------------------

// A token says nothing of a session ended since it was issued (sign-out,
// password change, a ban). For an account that holds a role, Auth is asked
// whether the session still stands, once a minute per session.

const SESSION_TTL_MS = 60_000;
const SESSIONS_MAX = 2000;
const sessions = new Map<string, { until: number; ended: boolean }>();

function rememberSession(key: string, ended: boolean): void {
  sessions.delete(key);
  sessions.set(key, { until: Date.now() + SESSION_TTL_MS, ended });
  while (sessions.size > SESSIONS_MAX) sessions.delete(sessions.keys().next().value!);
}

/** The session a token belongs to, or the token's own issue when it names none. */
const sessionKey = (user: AuthUser, claims: Claims) =>
  user.sessionId ?? `${user.id}:${String(claims.iat)}`;

/** The questions under way, by session: requests arriving together share one. */
const sessionChecks = new Map<string, Promise<boolean | "unavailable">>();

async function askAuth(key: string, token: string): Promise<boolean | "unavailable"> {
  try {
    const { data, error } = await adminClient.auth.getUser(token);
    if (data.user && !error) {
      // A banned account keeps its tokens until they expire: its sessions count as ended.
      const banned = Date.parse(data.user.banned_until ?? "") > Date.now();
      rememberSession(key, banned);
      return !banned;
    }
    if (!error || authFailed(error)) return "unavailable";
    rememberSession(key, true);
    return false;
  } catch {
    return "unavailable";
  }
}

/** Whether the session still stands for Auth: "unavailable" when Auth did not say. */
function sessionStands(key: string, token: string): Promise<boolean | "unavailable"> {
  const known = sessions.get(key);
  if (known && known.until > Date.now()) return Promise.resolve(!known.ended);
  let asking = sessionChecks.get(key);
  if (!asking) {
    asking = askAuth(key, token).finally(() => sessionChecks.delete(key));
    sessionChecks.set(key, asking);
  }
  return asking;
}

/** The session key of each authenticated request. */
const sessionKeys = new WeakMap<FastifyRequest, string>();

/**
 * Asks Auth now whether the caller's session still stands, for the few acts
 * a token alone must not carry (deleting the account): what was remembered
 * of a standing session is not relied on; a session Auth said ended within
 * the minute is refused without asking again. Answers the request when it
 * does not stand (false): 401 once the session ended, 503 when Auth did not
 * say.
 */
export async function requireStandingSession(
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<boolean> {
  const key = sessionKeys.get(req) ?? "";
  if (!sessions.get(key)?.ended) sessions.delete(key);
  const stands = await sessionStands(key, req.token);
  if (stands === true) return true;
  if (stands === "unavailable") authUnavailable(reply);
  else invalidSession(reply);
  return false;
}

export default fp(async (app) => {
  app.decorateRequest("user", null as unknown as AuthUser);
  app.decorateRequest("token", "");
  app.decorateRequest("supabase", null as unknown as SupabaseClient<Database>);

  app.decorate("authenticate", async (req: FastifyRequest, reply: FastifyReply) => {
    // Already done for this request (a write is authenticated before its body is read).
    if (req.token) return;
    const header = req.headers.authorization;
    if (!header || !header.startsWith("Bearer ")) return notSignedIn(reply);
    const token = header.slice(7);
    const decoded = decodeToken(token);
    if (!decoded) return invalidSession(reply);

    // The signature. Published keys are kept (JWKS_TTL_MS): no round trip to
    // Auth per request. A token signed with the legacy shared secret is
    // vouched for by Auth itself, one call each.
    if (decoded.alg === "HS256") {
      const check = takeCostlyCheck(req);
      if ("waitMs" in check) return tooManyAttempts(reply, check.waitMs);
      const vouched = await vouchedFor(token);
      // Auth's own failure is not the visitor's.
      if (vouched !== false) check.passed();
      if (vouched === "unavailable") return authUnavailable(reply);
      if (!vouched) return invalidSession(reply);
    } else {
      const answer = await signingKey(decoded.kid!, req);
      if ("waitMs" in answer) return tooManyAttempts(reply, answer.waitMs);
      if ("refused" in answer) {
        return answer.refused === "unavailable" ? authUnavailable(reply) : invalidSession(reply);
      }
      if ((await vouchedFor(token, [answer.key])) !== true) return invalidSession(reply);
    }

    const user = userOf(decoded.claims);
    req.user = user;
    req.supabase = clientForToken(token);

    // A role holder's session must still stand (see Sessions above) and,
    // with ADMIN_MFA=required, have passed a second factor: on every route
    // but the ones that say they answer before it.
    const key = sessionKey(user, decoded.claims);
    sessionKeys.set(req, key);
    const { isAdmin, isSuperAdmin } = await getRoles(req);
    if (isAdmin || isSuperAdmin) {
      const stands = await sessionStands(key, token);
      if (stands === "unavailable") return authUnavailable(reply);
      if (!stands) return invalidSession(reply);
      if (
        config.ADMIN_MFA === "required" &&
        user.aal !== "aal2" &&
        !req.routeOptions.config.beforeSecondFactor
      ) {
        forbidden(
          reply,
          "Une double authentification est requise pour accéder à l'administration.",
          "mfa_required",
        );
        return;
      }
    }
    req.token = token;
  });
});

// ---- Roles ------------------------------------------------------------------

export interface Roles {
  isAdmin: boolean;
  isSuperAdmin: boolean;
}

// One roles read per user per ROLES_TTL_MS, not two RPCs per request: an
// admin mutation spent ~340 ms in the pair before its query. Bounded, so a
// flood of callers cannot grow it; the two role-writing routes and the
// account deletion drop the entry they touch, so a change made through the
// API shows at once. One made elsewhere (the old app) shows within
// ROLES_TTL_MS.
const ROLES_TTL_MS = 10_000;
const ROLES_MAX = 1000;
const roles = new Map<string, { until: number; value: Roles }>();

async function fetchRoles(req: FastifyRequest): Promise<Roles> {
  if (hasServiceRole) {
    // One read, past RLS (a plain admin may not read user_roles at all).
    const { data, error } = await adminClient
      .from("user_roles")
      .select("role")
      .eq("user_id", req.user.id);
    if (error) throw new Error(error.message);
    const set = new Set((data ?? []).map((r) => r.role));
    return { isAdmin: set.has("admin"), isSuperAdmin: set.has("super_admin") };
  }
  // Without the service key: the SECURITY DEFINER pair, as the caller.
  const [admin, superAdmin] = await Promise.all([
    req.supabase.rpc("is_admin"),
    req.supabase.rpc("is_super_admin"),
  ]);
  return { isAdmin: !!admin.data, isSuperAdmin: !!superAdmin.data };
}

/** The caller's admin / super-admin flags, memoised per user id for ROLES_TTL_MS. */
export async function getRoles(req: FastifyRequest): Promise<Roles> {
  const id = req.user.id;
  const now = Date.now();
  const hit = roles.get(id);
  if (hit && hit.until > now) return hit.value;
  const value = await fetchRoles(req);
  roles.delete(id);
  roles.set(id, { until: now + ROLES_TTL_MS, value });
  // Insertion order: the oldest entry goes first.
  while (roles.size > ROLES_MAX) roles.delete(roles.keys().next().value!);
  return value;
}

/** Forget a user's memoised roles — after writing them, or deleting the user. */
export function invalidateRoles(userId: string): void {
  roles.delete(userId);
}

/**
 * 403 unless the caller has the admin or super_admin role. Required on every
 * mutation route: the legacy `auditions` RLS policies allow ANY authenticated
 * user to write, so the API is the enforcement point until the tightening
 * migration is applied.
 */
export async function requireAdmin(req: FastifyRequest, reply: FastifyReply): Promise<boolean> {
  const { isAdmin, isSuperAdmin } = await getRoles(req);
  if (!isAdmin && !isSuperAdmin) return forbidden(reply, "Accès non autorisé", "forbidden");
  return true;
}

/** 403 unless the caller is a super admin. */
export async function requireSuperAdmin(
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<boolean> {
  const { isSuperAdmin } = await getRoles(req);
  if (!isSuperAdmin) return forbidden(reply, "Accès non autorisé", "forbidden");
  return true;
}

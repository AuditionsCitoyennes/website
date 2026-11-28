import { strict as assert } from "node:assert";
import { createSign, generateKeyPairSync, randomUUID, type KeyObject } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, mock, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { FakeDb, SUPABASE_URL, fakeEnv, fakeToken, installFakes } from "../testing/fakes";

// Which bearer tokens the API takes, and what checking one costs: a token
// that cannot be this project's is refused without any call; one signed with
// a published key is checked here; the two checks that need Supabase Auth
// (the legacy shared secret, a key id not seen yet) are counted per visitor
// when they fail; a role holder's session is confirmed with Auth once a
// minute; and, with ADMIN_MFA=required, a role holder needs a second factor.

const cacheDir = await mkdtemp(join(tmpdir(), "ac-auth-tokens-"));
fakeEnv(cacheDir, { ADMIN_MFA: "required" });
// The clock is the test's: the memos' lifetimes are walked through, not waited for.
mock.timers.enable({ apis: ["Date"], now: Date.now() });
const pass = (seconds: number) => mock.timers.tick(seconds * 1000);

const db = new FakeDb();
const restoreFakes = installFakes({ db });

const SUPER = "00000000-0000-4000-8000-0000000000aa";
const ADMIN = "00000000-0000-4000-8000-0000000000bb";
const PENDING = "00000000-0000-4000-8000-0000000000cc";
const everyone = () => ({
  [SUPER]: { email: "root@example.test" },
  [ADMIN]: { email: "admin@example.test" },
  [PENDING]: { email: "pending@example.test" },
});
const roles = () => [
  { user_id: SUPER, role: "super_admin" },
  { user_id: ADMIN, role: "admin" },
];
db.rpcs.get_pending_registrations = () => [];
db.rpcs.get_user_roles_with_details = () => [];

// ---- Supabase Auth's published keys, and what is asked of Auth ---------------

function keyPair(kid: string) {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return { kid, privateKey, jwk: { ...publicKey.export({ format: "jwk" }), kid, alg: "ES256" } };
}
const current = keyPair("key-current");
const other = keyPair("key-other");
/** The key set Auth publishes, the calls to it, and whether Auth answers at all. */
const auth = {
  keys: [current.jwk] as object[],
  jwksCalls: 0,
  userCalls: 0,
  down: false,
  /** What Auth answers while down: a failure of its own, or its rate limit (429). */
  downStatus: 503,
};

const fakesFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.origin === SUPABASE_URL && url.pathname.startsWith("/auth/v1/")) {
    if (url.pathname === "/auth/v1/user") auth.userCalls++;
    else auth.jwksCalls++;
    if (auth.down) return new Response("down", { status: auth.downStatus });
    if (url.pathname === "/auth/v1/.well-known/jwks.json") {
      return Response.json({ keys: auth.keys });
    }
  }
  return fakesFetch(input, init);
}) as typeof fetch;

const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
const now = () => Math.floor(Date.now() / 1000);
const claimsOf = (sub: string, extra: object = {}) => ({
  iss: `${SUPABASE_URL}/auth/v1`,
  aud: "authenticated",
  sub,
  role: "authenticated",
  iat: now(),
  exp: now() + 3600,
  session_id: randomUUID(),
  aal: "aal1",
  amr: [{ method: "password", timestamp: now() }],
  ...extra,
});
/** A token signed as Supabase Auth signs with an asymmetric key. */
function signed(
  sub: string,
  extra: object = {},
  key: { kid: string; privateKey: KeyObject } = current,
  header: object = {},
): string {
  const head = b64({ alg: "ES256", typ: "JWT", kid: key.kid, ...header });
  const body = b64(claimsOf(sub, extra));
  const signature = createSign("SHA256")
    .update(`${head}.${body}`)
    .sign({ key: key.privateKey, dsaEncoding: "ieee-p1363" });
  return `${head}.${body}.${signature.toString("base64url")}`;
}

let app: FastifyInstance;
before(async () => {
  const { buildServer } = await import("../server");
  app = buildServer();
  await app.ready();
});
after(async () => {
  await app.close();
  globalThis.fetch = fakesFetch;
  restoreFakes();
  mock.timers.reset();
  await rm(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});
beforeEach(() => {
  // Every memo of the test before is past: roles, sessions, unknown key ids, counted failures.
  pass(3600);
  db.users = everyone();
  db.tables.user_roles = roles();
  db.requests = [];
  Object.assign(auth, {
    keys: [current.jwk],
    jwksCalls: 0,
    userCalls: 0,
    down: false,
    downStatus: 503,
  });
});

let visitor = 0;
/** GET `url` with this bearer, from an address of its own unless one is given. */
const ask = (bearer: string | null, url = "/api/me", remoteAddress = `10.7.0.${++visitor}`) =>
  app.inject({
    url,
    remoteAddress,
    headers: bearer === null ? {} : { authorization: `Bearer ${bearer}` },
  });
const upstream = () => auth.jwksCalls + auth.userCalls + db.requests.length;

// ---- Refused from the token alone -------------------------------------------------

test("no bearer, or one that cannot be a session token of this project: 401 without any call", async () => {
  const none = await ask(null);
  assert.equal(none.statusCode, 401);
  assert.deepEqual(none.json(), { error: "Non authentifié", code: "not_signed_in" });

  const part = (o: object) => b64(o);
  const hs = (header: object, claims: object) => `${part(header)}.${part(claims)}.c2ln`;
  const good = claimsOf(PENDING);
  const HS = { alg: "HS256", typ: "JWT" };
  const refused: Record<string, string> = {
    "three words": "aaa.bbb.ccc",
    "two dots only": "..",
    "two parts": `${part(HS)}.${part(good)}`,
    "four parts": `${hs(HS, good)}.extra`,
    "not base64url": `${part(HS)}.${part(good)}.si+g/`,
    "longer than 4,096 characters": hs(HS, { ...good, padding: "x".repeat(4000) }),
    "a header that is not JSON": `bm90LWpzb24.${part(good)}.c2ln`,
    "a header that is a list": `${Buffer.from("[]").toString("base64url")}.${part(good)}.c2ln`,
    "claims that are not an object": `${part(HS)}.${Buffer.from('"x"').toString("base64url")}.c2ln`,
    "alg none": hs({ alg: "none", kid: current.kid }, good),
    "alg None": hs({ alg: "None", kid: current.kid }, good),
    "another HMAC": hs({ alg: "HS512" }, good),
    "an algorithm outside the list": hs({ alg: "EdDSA", kid: current.kid }, good),
    "no alg": hs({ typ: "JWT" }, good),
    "an asymmetric alg without a key id": hs({ alg: "ES256" }, good),
    "a key id that is not text": hs({ alg: "ES256", kid: 7 }, good),
    "no account id": hs(HS, { ...good, sub: undefined }),
    "an account id that is no UUID": hs(HS, { ...good, sub: "admin" }),
    "past its expiry": hs(HS, { ...good, exp: now() - 1 }),
    "no expiry": hs(HS, { ...good, exp: undefined }),
    "another issuer": hs(HS, { ...good, iss: "https://elsewhere.invalid/auth/v1" }),
    "no issuer": hs(HS, { ...good, iss: undefined }),
    "another audience": hs(HS, { ...good, aud: "anon" }),
    "no audience": hs(HS, { ...good, aud: undefined }),
    "another issuer, signed with a published key": signed(PENDING, { iss: "https://x.invalid" }),
    "another audience, signed with a published key": signed(PENDING, { aud: ["service"] }),
  };
  for (const [what, bearer] of Object.entries(refused)) {
    const res = await ask(bearer);
    assert.equal(res.statusCode, 401, what);
    assert.deepEqual(res.json(), { error: "Session invalide", code: "invalid_session" }, what);
  }
  assert.equal(upstream(), 0, "nothing was asked of Auth or of the database");
});

// ---- Checked here, against the published keys ---------------------------------------

test("a token signed with a published key is checked here: the key set is read once", async () => {
  const token = signed(PENDING, { email: "pending@example.test" });
  for (let i = 0; i < 25; i++) {
    const res = await ask(token);
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().user.id, PENDING);
    assert.equal(res.json().isAdmin, false);
  }
  assert.equal(auth.jwksCalls, 1);
  // An account without a role: Auth is not asked about its session.
  assert.equal(auth.userCalls, 0);
  // The audience may be a list.
  assert.equal((await ask(signed(PENDING, { aud: ["authenticated"] }))).statusCode, 200);
});

test("a wrong signature, or a key of another kind than the header says: 401, no call", async () => {
  await ask(signed(PENDING));
  const calls = upstream();
  // Another key under the published key's id.
  const forged = signed(PENDING, {}, { kid: current.kid, privateKey: other.privateKey });
  // The published key is an elliptic one: an RSA header cannot use it.
  const confused = signed(PENDING, {}, current, { alg: "RS256" });
  const [head, body, signature] = signed(SUPER).split(".");
  const retargeted = `${head}.${b64(claimsOf(SUPER, { email: "x@example.test" }))}.${signature}`;
  for (const bearer of [forged, confused, retargeted, `${head}.${body}.AAAA`]) {
    const res = await ask(bearer);
    assert.equal(res.statusCode, 401);
    assert.equal(res.json().code, "invalid_session");
  }
  assert.equal(upstream(), calls);
});

test("an unknown key id: the key set is read once, then the id is refused unasked for a minute", async () => {
  const stranger = signed(PENDING, {}, other);
  assert.equal((await ask(stranger)).statusCode, 401);
  assert.equal(auth.jwksCalls, 1);
  assert.equal(auth.userCalls, 0, "Auth is not asked to vouch for it");
  for (let i = 0; i < 10; i++) assert.equal((await ask(stranger)).statusCode, 401);
  // Other unknown ids right after: the set was just read, it is not read again.
  for (let i = 0; i < 10; i++) {
    const res = await ask(
      signed(PENDING, {}, { kid: `made-up-${i}`, privateKey: other.privateKey }),
    );
    assert.equal(res.statusCode, 401);
  }
  assert.equal(auth.jwksCalls, 1);
  // The set read again at most every 10 s, whoever asks.
  pass(11);
  await ask(signed(PENDING, {}, { kid: "made-up-later", privateKey: other.privateKey }));
  assert.equal(auth.jwksCalls, 2);
  // A minute on, the first id is looked up again: published since, it is taken.
  pass(61);
  auth.keys = [current.jwk, other.jwk];
  assert.equal((await ask(stranger)).statusCode, 200);
  assert.equal(auth.jwksCalls, 3);
});

test("a key published after the set was read is found at the token's first use", async () => {
  await ask(signed(PENDING));
  assert.equal(auth.jwksCalls, 1);
  pass(30);
  auth.keys = [current.jwk, other.jwk];
  assert.equal((await ask(signed(PENDING, {}, other))).statusCode, 200);
  assert.equal(auth.jwksCalls, 2);
});

test("Auth unreachable: the keys held are kept past their time, and asked for again every 10 s at most", async () => {
  const token = signed(PENDING);
  assert.equal((await ask(token)).statusCode, 200);
  assert.equal(auth.jwksCalls, 1);
  // The set is past its ten minutes and Auth does not answer.
  pass(700);
  auth.down = true;
  for (let i = 0; i < 5; i++) assert.equal((await ask(token)).statusCode, 200);
  assert.equal(auth.jwksCalls, 2);
  pass(11);
  assert.equal((await ask(token)).statusCode, 200);
  assert.equal(auth.jwksCalls, 3);
  // Auth back: the set is read, and held again for its ten minutes.
  auth.down = false;
  pass(11);
  for (let i = 0; i < 5; i++) assert.equal((await ask(token)).statusCode, 200);
  assert.equal(auth.jwksCalls, 4);
});

test("an unknown key id while Auth does not answer is neither remembered nor counted", async () => {
  await ask(signed(PENDING));
  const from = "10.7.4.1";
  const stranger = signed(PENDING, {}, other);
  auth.down = true;
  for (let i = 0; i < 25; i++) {
    pass(11);
    assert.equal((await ask(stranger, "/api/me", from)).statusCode, 401);
  }
  // Auth back, the key published: taken at the next read, and the visitor was not limited.
  auth.down = false;
  auth.keys = [current.jwk, other.jwk];
  pass(11);
  assert.equal((await ask(stranger, "/api/me", from)).statusCode, 200);
  assert.equal((await ask(fakeToken(PENDING), "/api/me", from)).statusCode, 200);
});

// ---- The checks that ask Auth, counted per visitor ----------------------------------

test("a token signed with the shared secret is vouched for by Auth, one call each", async () => {
  const token = fakeToken(PENDING);
  for (let i = 0; i < 30; i++)
    assert.equal((await ask(token, "/api/me", "10.7.1.1")).statusCode, 200);
  assert.equal(auth.userCalls, 30);
  // Thirty that passed: none counted against the visitor.
  assert.equal((await ask(fakeToken(PENDING), "/api/me", "10.7.1.1")).statusCode, 200);
});

test("Auth not answering about a token signed with the shared secret: 503, and nothing counted", async () => {
  const from = "10.7.6.1";
  auth.down = true;
  for (let i = 0; i < 25; i++) {
    const res = await ask(fakeToken(PENDING), "/api/me", from);
    assert.equal(res.statusCode, 503);
    assert.equal(res.json().code, "auth_unavailable");
  }
  auth.down = false;
  assert.equal((await ask(fakeToken(PENDING), "/api/me", from)).statusCode, 200);
});

test("20 failed checks that asked Auth, then 429 for such tokens only; a token checked here still passes", async () => {
  const from = "10.7.2.1";
  const unknown = () => fakeToken(randomUUID());
  for (let i = 0; i < 20; i++) {
    const res = await ask(unknown(), "/api/me", from);
    assert.equal(res.statusCode, 401, `failure ${i + 1}`);
  }
  assert.equal(auth.userCalls, 20);
  const refused = await ask(unknown(), "/api/me", from);
  assert.equal(refused.statusCode, 429);
  assert.equal(refused.json().code, "too_many_attempts");
  const wait = Number(refused.headers["retry-after"]);
  assert.ok(wait >= 1 && wait <= 60, `Retry-After ${wait}`);
  // Not even a valid one of that kind is asked about for the rest of the minute.
  assert.equal((await ask(fakeToken(PENDING), "/api/me", from)).statusCode, 429);
  assert.equal(auth.userCalls, 20, "Auth was not asked again");
  // An unknown key id from the same address: refused the same way, the key set not read.
  pass(11);
  const jwksCalls = auth.jwksCalls;
  const strange = signed(PENDING, {}, { kid: "made-up-429", privateKey: other.privateKey });
  assert.equal((await ask(strange, "/api/me", from)).statusCode, 429);
  assert.equal(auth.jwksCalls, jwksCalls);
  // A token checked here passes, from the same address.
  await ask(signed(PENDING), "/api/me", "10.7.2.9");
  assert.equal((await ask(signed(PENDING), "/api/me", from)).statusCode, 200);
  // Another visitor is not concerned; and a minute later neither is the first.
  assert.equal((await ask(fakeToken(PENDING), "/api/me", "10.7.2.2")).statusCode, 200);
  pass(61);
  assert.equal((await ask(fakeToken(PENDING), "/api/me", from)).statusCode, 200);
});

test("a burst is counted as it starts: 300 made-up tokens at once ask Auth 20 times", async () => {
  const from = "10.7.3.1";
  const answers = await Promise.all(
    Array.from({ length: 300 }, () => ask(fakeToken(randomUUID()), "/api/me", from)),
  );
  assert.equal(auth.userCalls, 20);
  assert.equal(answers.filter((r) => r.statusCode === 401).length, 20);
  assert.equal(answers.filter((r) => r.statusCode === 429).length, 280);
});

// ---- Sessions and roles -------------------------------------------------------------

test("a role holder's session is confirmed with Auth once a minute, and refused once it ended", async () => {
  const token = signed(ADMIN, { email: "admin@example.test" });
  for (let i = 0; i < 5; i++) {
    const res = await ask(token);
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().isAdmin, true);
  }
  assert.equal(auth.userCalls, 1);
  pass(61);
  assert.equal((await ask(token)).statusCode, 200);
  assert.equal(auth.userCalls, 2);

  // The session ends (sign-out, password change): Auth no longer knows the token.
  db.users = { ...everyone(), [ADMIN]: undefined as never };
  // Within the minute already confirmed it still passes; after it, no more.
  assert.equal((await ask(token)).statusCode, 200);
  pass(61);
  const ended = await ask(token);
  assert.equal(ended.statusCode, 401);
  assert.equal(ended.json().code, "invalid_session");
  assert.equal(auth.userCalls, 3);
  // Refused without asking again within the minute, on every route.
  assert.equal((await ask(token, "/api/auditions/admin/list")).statusCode, 401);
  assert.equal(auth.userCalls, 3);
  // Another session of the same account is its own matter.
  db.users = everyone();
  assert.equal((await ask(signed(ADMIN))).statusCode, 200);
});

test("a role holder banned in Auth is refused within the minute, whatever signed the token", async () => {
  for (const token of [signed(SUPER), fakeToken(SUPER)]) {
    assert.equal((await ask(token)).statusCode, 200);
    db.users = {
      ...everyone(),
      [SUPER]: { banned_until: new Date(Date.now() + 86_400_000).toISOString() },
    };
    pass(61);
    const res = await ask(token);
    assert.equal(res.statusCode, 401);
    assert.equal(res.json().code, "invalid_session");
    // A ban that ended is no ban.
    db.users = {
      ...everyone(),
      [SUPER]: { banned_until: new Date(Date.now() - 1000).toISOString() },
    };
    pass(61);
    assert.equal((await ask(token)).statusCode, 200);
    pass(61);
  }
});

test("requests of one session arriving together ask Auth once", async () => {
  const token = signed(ADMIN);
  await ask(signed(PENDING));
  const answers = await Promise.all(Array.from({ length: 12 }, () => ask(token)));
  assert.deepEqual([...new Set(answers.map((r) => r.statusCode))], [200]);
  assert.equal(auth.userCalls, 1);
});

test("Auth not answering about a role holder's session, or limiting the API: 503, nothing remembered", async () => {
  await ask(signed(PENDING));
  for (const downStatus of [503, 429]) {
    const token = signed(SUPER);
    Object.assign(auth, { down: true, downStatus });
    const res = await ask(token);
    assert.equal(res.statusCode, 503, String(downStatus));
    assert.equal(res.json().code, "auth_unavailable");
    assert.equal(res.headers["retry-after"], "5");
    auth.down = false;
    assert.equal((await ask(token)).statusCode, 200);
  }
});

test("a role removed past the API is honoured for 10 seconds at most", async () => {
  const token = signed(SUPER, { aal: "aal2" });
  assert.equal((await ask(token, "/api/admin/registrations")).statusCode, 200);
  db.tables.user_roles = roles().filter((r) => r.user_id !== SUPER);
  pass(9);
  assert.equal((await ask(token, "/api/admin/registrations")).statusCode, 200);
  pass(2);
  const res = await ask(token, "/api/admin/registrations");
  assert.equal(res.statusCode, 403);
  assert.equal(res.json().code, "forbidden");
  assert.equal((await ask(token)).json().isSuperAdmin, false);
});

test("deleting one's account asks Auth about the session there and then, role or not", async () => {
  const remove = (token: string) =>
    app.inject({
      method: "DELETE",
      url: "/api/me",
      headers: { authorization: `Bearer ${token}` },
      remoteAddress: `10.7.5.${++visitor}`,
    });
  const token = signed(PENDING);
  // An account without a role: its reads do not ask Auth.
  assert.equal((await ask(token)).statusCode, 200);
  assert.equal(auth.userCalls, 0);
  // Its session ended since: the deletion is refused, the account kept.
  db.users = { ...everyone(), [PENDING]: undefined as never };
  const ended = await remove(token);
  assert.equal(ended.statusCode, 401);
  assert.equal(ended.json().code, "invalid_session");
  assert.equal(auth.userCalls, 1);
  // Auth not answering: 503, never a deletion on the token's word alone.
  db.users = everyone();
  auth.down = true;
  const unsure = await remove(signed(PENDING));
  assert.equal(unsure.statusCode, 503);
  assert.equal(unsure.json().code, "auth_unavailable");
  assert.ok(!db.requests.some((r) => r.url.pathname.startsWith("/auth/v1/admin/")));
});

test("deleting one's account: an ended session is asked about once a minute, an old sign-in never", async () => {
  const remove = (token: string) =>
    app.inject({
      method: "DELETE",
      url: "/api/me",
      headers: { authorization: `Bearer ${token}` },
      remoteAddress: `10.7.6.${++visitor}`,
    });
  const token = signed(PENDING);
  db.users = { ...everyone(), [PENDING]: undefined as never };
  for (let i = 0; i < 6; i++) {
    const res = await remove(token);
    assert.equal(res.statusCode, 401);
    assert.equal(res.json().code, "invalid_session");
  }
  assert.equal(auth.userCalls, 1);
  pass(61);
  assert.equal((await remove(token)).statusCode, 401);
  assert.equal(auth.userCalls, 2);

  // Signed in an hour ago: refused from the token, whatever became of the session.
  const old = signed(PENDING, { amr: [{ method: "password", timestamp: now() - 3600 }] });
  for (let i = 0; i < 6; i++) {
    assert.equal((await remove(old)).json().code, "recent_sign_in_required");
  }
  assert.equal(auth.userCalls, 2);

  // What was remembered of a standing session is not relied on.
  db.users = everyone();
  const admin = signed(ADMIN, { aal: "aal2" });
  assert.equal((await ask(admin)).statusCode, 200);
  db.users = { ...everyone(), [ADMIN]: undefined as never };
  assert.equal((await ask(admin)).statusCode, 200);
  assert.equal(auth.userCalls, 3);
  assert.equal((await remove(admin)).json().code, "invalid_session");
  assert.equal(auth.userCalls, 4);
});

// ---- ADMIN_MFA=required ---------------------------------------------------------------

test("ADMIN_MFA=required: a role holder needs a session that passed a second factor, on every route but GET /api/me", async () => {
  for (const [who, url] of [
    [ADMIN, "/api/auditions/admin/list"],
    [SUPER, "/api/admin/registrations"],
    // A route that leaves its answer to the database's own rules.
    [ADMIN, "/api/admin/roles"],
    [SUPER, "/api/admin/roles"],
  ] as const) {
    for (const token of [signed(who), fakeToken(who)]) {
      const res = await ask(token, url);
      assert.equal(res.statusCode, 403, url);
      assert.equal(res.json().code, "mfa_required", url);
    }
    for (const token of [signed(who, { aal: "aal2" }), fakeToken(who, { aal: "aal2" })]) {
      assert.equal((await ask(token, url)).statusCode, 200, url);
    }
  }
  // An account without a role is told so, whatever its factors.
  const stranger = await ask(signed(PENDING, { aal: "aal2" }), "/api/auditions/admin/list");
  assert.equal(stranger.json().code, "forbidden");
  // Who is signed in stays readable to a password-only session, as a HEAD too.
  assert.equal((await ask(signed(ADMIN))).statusCode, 200);
  const head = await app.inject({
    method: "HEAD",
    url: "/api/me",
    remoteAddress: `10.7.0.${++visitor}`,
    headers: { authorization: `Bearer ${signed(SUPER)}` },
  });
  assert.equal(head.statusCode, 200);
  // Deleting the account is not: 403 before anything is asked of Auth's admin API.
  for (const who of [ADMIN, SUPER]) {
    const res = await app.inject({
      method: "DELETE",
      url: "/api/me",
      remoteAddress: `10.7.0.${++visitor}`,
      headers: { authorization: `Bearer ${signed(who)}` },
    });
    assert.equal(res.statusCode, 403, who);
    assert.equal(res.json().code, "mfa_required", who);
  }
  assert.ok(!db.requests.some((r) => r.url.pathname.startsWith("/auth/v1/admin/")));
  // An account without a role deletes its own with its password alone.
  const mine = await app.inject({
    method: "DELETE",
    url: "/api/me",
    remoteAddress: `10.7.0.${++visitor}`,
    headers: { authorization: `Bearer ${signed(PENDING)}` },
  });
  assert.notEqual(mine.statusCode, 403);
});

import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import type { FastifyInstance } from "fastify";
import {
  FakeDb,
  SUPABASE_URL,
  fakeEnv,
  fakeToken,
  installFakes,
  type Row,
} from "../../testing/fakes";

// Deleting one's own account: only within minutes of a sign-in — a session
// token alone, however valid, is not enough — and never for the site's only
// super admin.

const cacheDir = await mkdtemp(join(tmpdir(), "ac-account-"));
fakeEnv(cacheDir);
const db = new FakeDb();
const restoreFakes = installFakes({ db });

const SUPER = "00000000-0000-4000-8000-0000000000aa";
const OTHER_SUPER = "00000000-0000-4000-8000-0000000000ab";
const ADMIN = "00000000-0000-4000-8000-0000000000bb";
const PENDING = "00000000-0000-4000-8000-0000000000cc";

/** The accounts Auth was asked to delete, and the audit entries written. */
let deleted: string[] = [];
let audit: Row[] = [];
db.rpcs.insert_audit_log = (args) => {
  audit.push(args);
  return null;
};

const fakesFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const req = input instanceof Request ? input : new Request(input, init);
  const url = new URL(req.url);
  const account = /^\/auth\/v1\/admin\/users\/([^/]+)$/.exec(url.pathname);
  if (url.origin === SUPABASE_URL && account && req.method === "DELETE") {
    deleted.push(account[1]);
    return Response.json({});
  }
  return fakesFetch(input, init);
}) as typeof fetch;

let app: FastifyInstance;
before(async () => {
  const { buildServer } = await import("../../server");
  app = buildServer();
  await app.ready();
});
after(async () => {
  await app.close();
  globalThis.fetch = fakesFetch;
  restoreFakes();
  await rm(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});
beforeEach(async () => {
  deleted = [];
  audit = [];
  db.users = Object.fromEntries(
    [SUPER, OTHER_SUPER, ADMIN, PENDING].map((id) => [
      id,
      { email: `${id.slice(-2)}@example.test` },
    ]),
  );
  db.tables.user_roles = [
    { user_id: SUPER, role: "super_admin" },
    { user_id: ADMIN, role: "admin" },
  ];
  // The roles memo of the test before does not speak for this one.
  const { invalidateRoles } = await import("../../lib/auth");
  for (const id of [SUPER, OTHER_SUPER, ADMIN, PENDING]) invalidateRoles(id);
});

const now = () => Math.floor(Date.now() / 1000);
const minutesAgo = (minutes: number) => now() - minutes * 60;
let visitor = 0;
/** DELETE /api/me with this token, from an address of its own unless one is given. */
const remove = (token: string, remoteAddress = `10.8.0.${++visitor}`) =>
  app.inject({
    method: "DELETE",
    url: "/api/me",
    remoteAddress,
    headers: { authorization: `Bearer ${token}` },
  });

test("the newest sign-in counts; a renewed token or a second factor is none", async () => {
  const { signedInRecently } = await import("./routes");
  const user = (amr: { method: string; timestamp: number }[]) =>
    ({ id: PENDING, user_metadata: {}, sessionId: null, aal: "aal1", amr }) as never;
  assert.equal(signedInRecently(user([{ method: "password", timestamp: minutesAgo(14) }])), true);
  assert.equal(signedInRecently(user([{ method: "password", timestamp: minutesAgo(16) }])), false);
  for (const method of ["oauth", "sso/saml", "otp", "magiclink", "recovery", "invite"]) {
    assert.equal(signedInRecently(user([{ method, timestamp: minutesAgo(1) }])), true, method);
  }
  // A second factor passed just now, on a session opened an hour ago: the
  // session may have enrolled that factor itself.
  for (const method of ["totp", "mfa/phone", "mfa/webauthn", "email_change", "anonymous", "x"]) {
    const amr = [
      { method, timestamp: minutesAgo(0) },
      { method: "password", timestamp: minutesAgo(60) },
    ];
    assert.equal(signedInRecently(user(amr)), false, method);
  }
  // With a sign-in of the last minutes beside it, the sign-in counts.
  assert.equal(
    signedInRecently(
      user([
        { method: "totp", timestamp: minutesAgo(1) },
        { method: "password", timestamp: minutesAgo(2) },
      ]),
    ),
    true,
  );
  assert.equal(
    signedInRecently(
      user([
        { method: "token_refresh", timestamp: minutesAgo(1) },
        { method: "password", timestamp: minutesAgo(60) },
      ]),
    ),
    false,
  );
  // A token that names no sign-in proves none.
  assert.equal(signedInRecently(user([])), false);
});

test("a session signed in more than 15 minutes ago: 401 recent_sign_in_required, nothing deleted", async () => {
  for (const amr of [
    [{ method: "password", timestamp: minutesAgo(16) }],
    [{ method: "password", timestamp: minutesAgo(600) }],
    [
      { method: "totp", timestamp: minutesAgo(0) },
      { method: "password", timestamp: minutesAgo(20) },
    ],
    [],
    undefined,
  ]) {
    const res = await remove(fakeToken(PENDING, { amr }));
    assert.equal(res.statusCode, 401);
    assert.equal(res.json().code, "recent_sign_in_required");
    assert.match(res.json().error, /^Reconnectez-vous/);
  }
  assert.deepEqual(deleted, []);
  assert.deepEqual(audit, []);
});

test("10 deletions a minute per visitor, then 429 with Retry-After, whoever asks", async () => {
  const old = fakeToken(PENDING, { amr: [{ method: "password", timestamp: minutesAgo(60) }] });
  for (let i = 0; i < 10; i++) {
    assert.equal((await remove(old, "10.8.1.1")).statusCode, 401, `request ${i + 1}`);
  }
  const refused = await remove(fakeToken(PENDING), "10.8.1.1");
  assert.equal(refused.statusCode, 429);
  assert.equal(refused.json().code, "too_many_requests");
  assert.ok(Number(refused.headers["retry-after"]) >= 1);
  assert.equal(
    (await app.inject({ method: "DELETE", url: "/api/me", remoteAddress: "10.8.1.1" })).statusCode,
    429,
  );
  assert.deepEqual(deleted, []);
  // Another visitor is not counted with the first.
  assert.equal((await remove(old, "10.8.1.2")).statusCode, 401);
});

test("right after a sign-in the account is deleted, and the entry written without an actor", async () => {
  const res = await remove(fakeToken(PENDING, { email: "pending@example.test" }));
  assert.equal(res.statusCode, 204, res.body);
  assert.deepEqual(deleted, [PENDING]);
  assert.equal(audit.length, 1);
  assert.equal(audit[0].p_user_id, null);
  assert.equal(audit[0].p_action, "account_deleted");
  assert.equal(audit[0].p_target_id, PENDING);
  assert.deepEqual(audit[0].p_metadata, { target_email: "pending@example.test" });
});

test("an admin deletes their own account the same way", async () => {
  const res = await remove(fakeToken(ADMIN));
  assert.equal(res.statusCode, 204, res.body);
  assert.deepEqual(deleted, [ADMIN]);
});

test("the only super admin cannot leave: 409, nothing deleted", async () => {
  const res = await remove(fakeToken(SUPER));
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().code, "last_super_admin");
  assert.deepEqual(deleted, []);
  assert.deepEqual(audit, []);
});

test("one of two super admins may", async () => {
  db.tables.user_roles.push({ user_id: OTHER_SUPER, role: "super_admin" });
  const res = await remove(fakeToken(SUPER));
  assert.equal(res.statusCode, 204, res.body);
  assert.deepEqual(deleted, [SUPER]);
});

test("without a session: 401, before anything is read", async () => {
  const res = await app.inject({ method: "DELETE", url: "/api/me" });
  assert.equal(res.statusCode, 401);
  assert.equal(res.json().code, "not_signed_in");
});

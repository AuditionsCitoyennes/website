import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, mock, test } from "node:test";
import timers from "node:timers/promises";
import type { FastifyInstance } from "fastify";
import { FakeDb, fakeEnv, fakeToken, installFakes } from "../../testing/fakes";
import {
  FakeAccounts,
  installRegistrationFakes,
  type FakeAccount,
} from "../../testing/registrationFakes";

// A registration decision acts on the account the database has: the address
// and the name of its email and of its journal line are the database's; the
// account must be a registration (address confirmed, no role); approving
// closes the account (banned, its password replaced twice, each time after a
// wait for Auth's requests under way) before the role is given, then emails a
// link to choose a password; declining deletes it before the email leaves.

const cacheDir = await mkdtemp(join(tmpdir(), "ac-registrations-"));
fakeEnv(cacheDir, {
  EMAIL_MODE: "live",
  RESEND_API_KEY: "test-resend-key",
  PUBLIC_APP_URL: "https://site.test",
});
const db = new FakeDb();
const restoreFakes = installFakes({ db });
const accounts = new FakeAccounts(db);
const restoreRegistrations = installRegistrationFakes(accounts);
// The approval's waits for Auth's requests under way: those requests land at once.
mock.method(timers, "setTimeout", async () => accounts.settle());

let app: FastifyInstance;
before(async () => {
  const { buildServer } = await import("../../server");
  app = buildServer();
  await app.ready();
});
after(async () => {
  await app.close();
  restoreRegistrations();
  restoreFakes();
  await rm(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

let superAdmin: FakeAccount;
let admin: FakeAccount;
beforeEach(async () => {
  accounts.reset();
  db.requests = [];
  superAdmin = accounts.add({ username: "Super" });
  accounts.grant(superAdmin.id, "super_admin");
  accounts.grant(superAdmin.id, "admin");
  admin = accounts.add({ username: "Admin" });
  accounts.grant(admin.id, "admin");
  const { invalidateRoles } = await import("../../lib/auth");
  for (const id of Object.keys(db.users)) invalidateRoles(id);
});

let visitor = 0;
const as = (who: FakeAccount) => ({
  authorization: `Bearer ${fakeToken(who.id)}`,
});
const decide = (userId: string, body: object, who: FakeAccount = superAdmin) =>
  app.inject({
    method: "POST",
    url: `/api/admin/registrations/${userId}`,
    remoteAddress: `10.9.0.${++visitor % 250}`,
    headers: as(who),
    payload: body,
  });
const get = (url: string, who: FakeAccount = superAdmin) =>
  app.inject({ method: "GET", url, remoteAddress: "10.9.1.1", headers: as(who) });

/** Calls of a server function, and whether they carried the service role's key. */
const rpcCalls = (name: string) =>
  db.requests
    .filter((r) => r.url.pathname === `/rest/v1/rpc/${name}`)
    .map((r) => r.apikey === db.serviceKey);

test("approving a password account: closed, password replaced twice, the role and the sessions, reopened, the journal, the link", async () => {
  const person = accounts.add({ username: "Camille", email: "camille@example.test" });
  const res = await decide(person.id, {
    action: "approve",
    email: "someone-else@example.test",
    username: "Pas Camille",
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(res.json(), { success: true, action: "approved", emailSent: true });

  assert.deepEqual(accounts.events, [
    `ban ${person.id}`,
    "settle",
    `password ${person.id}`,
    "settle",
    `password ${person.id}`,
    `approve ${person.id}`,
    `unban ${person.id}`,
    "audit registration_approved",
    "link camille@example.test",
    "email camille@example.test",
  ]);
  assert.equal(person.bannedUntil, null);
  assert.notEqual(person.password, "chosen-at-sign-up");
  assert.ok(person.password!.length >= 40);
  assert.equal(person.sessions, 0);
  assert.deepEqual(accounts.rolesOf(person.id), ["admin"]);

  const [email] = accounts.emails;
  assert.deepEqual(email.to, ["camille@example.test"]);
  assert.equal(email.subject, "Votre compte est validé : choisissez votre mot de passe");
  assert.match(email.text, /^Bonjour Camille,/);
  assert.match(email.text, /redirect_to=https%3A%2F%2Fsite\.test%2Freset-password/);
  assert.match(email.text, /« Mot de passe oublié »/);
  assert.match(email.html, /Choisir mon mot de passe/);
  assert.doesNotMatch(email.text + email.html, /someone-else|Pas Camille/);

  assert.deepEqual(accounts.audit[0].p_metadata, {
    target_email: "camille@example.test",
    target_username: "Camille",
  });
  assert.equal(accounts.audit[0].p_user_id, superAdmin.id);
  assert.ok(rpcCalls("approve_registration").every(Boolean));
});

test("approving a Google account: no password, a plain email", async () => {
  const person = accounts.add({ password: null, providers: ["google"] });
  const res = await decide(person.id, { action: "approve" });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(accounts.events, [
    `approve ${person.id}`,
    "audit registration_approved",
    `email ${person.email}`,
  ]);
  assert.equal(person.password, null);
  const [email] = accounts.emails;
  assert.equal(email.subject, "Votre compte est validé");
  assert.match(email.text, /Connectez-vous avec Google/);
  assert.match(email.text, /https:\/\/site\.test\/auth/);
  // Greeted by its address when it has no name.
  assert.match(email.text, new RegExp(`^Bonjour ${person.email},`));
});

test("approving an account that signs in with another provider: a plain email without Google", async () => {
  const person = accounts.add({ password: null, providers: ["keycloak"] });
  const res = await decide(person.id, { action: "approve" });
  assert.equal(res.statusCode, 200, res.body);
  const [email] = accounts.emails;
  assert.equal(email.subject, "Votre compte est validé");
  assert.match(email.text, /Connectez-vous pour accéder/);
  assert.doesNotMatch(email.text + email.html, /Google/);
});

test("a sign-in and a password change under way while the account is closed land before its last replacement", async () => {
  const person = accounts.add();
  const known = "set-from-a-session";
  // A sign-in accepted just before the ban lands after it, with a session;
  // from that session, a password change accepted just before the first
  // replacement lands after it.
  accounts.underWay.push(() => {
    person.sessions += 1;
    accounts.events.push(`session ${person.id}`);
    accounts.underWay.push(() => {
      person.password = known;
      accounts.events.push(`late password ${person.id}`);
    });
  });
  const res = await decide(person.id, { action: "approve" });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(accounts.events.slice(0, 9), [
    `ban ${person.id}`,
    "settle",
    `session ${person.id}`,
    `password ${person.id}`,
    "settle",
    `late password ${person.id}`,
    `password ${person.id}`,
    `approve ${person.id}`,
    `unban ${person.id}`,
  ]);
  assert.notEqual(person.password, known);
  assert.notEqual(person.password, "chosen-at-sign-up");
  assert.equal(person.sessions, 0);
  assert.deepEqual(accounts.rolesOf(person.id), ["admin"]);
});

test("the ban is lifted when the approval does not go through; an account banned before stays banned", async () => {
  const person = accounts.add();
  // Another decision gives it a role while it is closed.
  accounts.underWay.push(() => accounts.grant(person.id, "admin"));
  const res = await decide(person.id, { action: "approve" });
  assert.equal(res.statusCode, 409, res.body);
  assert.equal(res.json().code, "not_pending");
  assert.equal(accounts.events.at(-1), `unban ${person.id}`);
  assert.equal(person.bannedUntil, null);
  assert.deepEqual(accounts.emails, []);

  const banned = accounts.add();
  const until = new Date(Date.now() + 86_400_000).toISOString();
  banned.bannedUntil = until;
  accounts.events = [];
  const approved = await decide(banned.id, { action: "approve" });
  assert.equal(approved.statusCode, 200, approved.body);
  assert.equal(banned.bannedUntil, until);
  assert.ok(!accounts.events.some((e) => /^(un)?ban /.test(e)), accounts.events.join("\n"));
  assert.equal(accounts.events.filter((e) => e === `password ${banned.id}`).length, 2);
});

test("an id in capitals is the same account: one decision at a time, the own account recognised", async () => {
  const person = accounts.add();
  // Four at once: a super admin's share of the admin writes in flight.
  const spellings = [
    person.id,
    person.id.toUpperCase(),
    ...[1, 2].map((k) =>
      [...person.id].map((c, i) => ((i * 7 + k) % 3 === 0 ? c.toUpperCase() : c)).join(""),
    ),
  ];
  const answers = await Promise.all(spellings.map((id) => decide(id, { action: "approve" })));
  const codes = answers.map((r) => r.statusCode).sort();
  assert.deepEqual(codes, [200, 409, 409, 409], answers.map((r) => r.body).join("\n"));
  // The others waited for the first, then found a role: none closed the account again.
  assert.deepEqual(
    accounts.events.filter((e) => e.startsWith("ban ")),
    [`ban ${person.id}`],
  );
  assert.equal(accounts.emails.length, 1);
  assert.equal(accounts.audit.length, 1);

  const own = await decide(superAdmin.id.toUpperCase(), { action: "decline" });
  assert.equal(own.statusCode, 409);
  assert.equal(own.json().code, "own_account");
});

test("an account that is not a registration is neither approved nor declined: 409, nothing sent, nothing logged", async () => {
  const unconfirmed = accounts.add({ confirmed: false });
  const unverified = accounts.add({ providers: ["email", "keycloak"], unverifiedIdentity: true });
  const cases: [string, string, string[]][] = [
    [crypto.randomUUID(), "not_found", ["approve", "decline"]],
    [unconfirmed.id, "not_confirmed", ["approve", "decline"]],
    [admin.id, "not_pending", ["approve", "decline"]],
    [superAdmin.id, "own_account", ["decline"]],
    [unverified.id, "unverified_identity", ["approve"]],
  ];
  const other = accounts.add();
  accounts.grant(other.id, "super_admin");
  cases.push([other.id, "not_pending", ["approve", "decline"]]);
  for (const [id, code, actions] of cases) {
    for (const action of actions) {
      const res = await decide(id, { action, email: "x@example.test", username: "x" });
      assert.equal(res.statusCode, 409, `${action} ${code}: ${res.body}`);
      assert.equal(res.json().code, code, `${action} ${code}`);
    }
  }
  assert.deepEqual(accounts.events, []);
  assert.equal(unconfirmed.password, "chosen-at-sign-up");
  assert.ok(accounts.accounts.has(admin.id) && accounts.accounts.has(other.id));
  assert.deepEqual(accounts.rolesOf(unconfirmed.id), []);
});

test("declining: the account is deleted, then the journal line and the email with the database's address", async () => {
  const person = accounts.add({ username: "Dominique", email: "dominique@example.test" });
  const res = await decide(person.id, {
    action: "decline",
    email: "anyone@example.test",
    username: "x".repeat(10_000),
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(res.json(), { success: true, action: "declined", emailSent: true });
  assert.deepEqual(accounts.events, [
    `delete ${person.id}`,
    "audit registration_declined",
    "email dominique@example.test",
  ]);
  assert.deepEqual(accounts.audit[0].p_metadata, {
    target_email: "dominique@example.test",
    target_username: "Dominique",
  });
  const [email] = accounts.emails;
  assert.equal(email.subject, "Inscription non retenue");
  assert.match(email.text, /^Bonjour Dominique,/);
  assert.doesNotMatch(email.text, /anyone|xxx/);

  // A second decision finds nothing.
  const again = await decide(person.id, { action: "decline" });
  assert.equal(again.statusCode, 409);
  assert.equal(accounts.emails.length, 1);
});

test("an account whose provider did not vouch for its address is declined, never approved", async () => {
  const person = accounts.add({
    providers: ["keycloak"],
    password: null,
    unverifiedIdentity: true,
  });
  const res = await decide(person.id, { action: "decline" });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(accounts.accounts.has(person.id), false);
});

test("twenty decisions at once on one account: one is taken, one email, one journal line", async () => {
  for (const actions of [
    Array(20).fill("approve"),
    Array(20).fill("decline"),
    Array.from({ length: 20 }, (_, i) => (i % 2 ? "approve" : "decline")),
  ]) {
    accounts.events = [];
    accounts.emails = [];
    accounts.audit = [];
    const person = accounts.add();
    // Five super admins at four decisions each: an account's share of the admin writes in flight.
    const deciders = Array.from({ length: 5 }, () => {
      const decider = accounts.add();
      accounts.grant(decider.id, "super_admin");
      return decider;
    });
    const answers = await Promise.all(
      actions.map((action, i) => decide(person.id, { action }, deciders[i % 5])),
    );
    const codes = answers.map((r) => r.statusCode).sort();
    assert.deepEqual(codes, [200, ...Array(19).fill(409)], answers.map((r) => r.body).join("\n"));
    assert.equal(accounts.emails.length, 1);
    assert.equal(accounts.audit.length, 1);
    assert.ok(accounts.rolesOf(person.id).length <= 1);
  }
});

test("the decision stands when its email cannot leave: emailSent false", async () => {
  const person = accounts.add();
  accounts.linkFails = true;
  const linkless = await decide(person.id, { action: "approve" });
  assert.equal(linkless.statusCode, 200);
  assert.equal(linkless.json().emailSent, false);
  assert.deepEqual(accounts.rolesOf(person.id), ["admin"]);

  accounts.resendStatus = 422;
  const declined = accounts.add();
  const res = await decide(declined.id, { action: "decline" });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().emailSent, false);
  assert.equal(accounts.accounts.has(declined.id), false);
});

test("the greeting is one line of at most 80 characters", async () => {
  const person = accounts.add({ username: `Ligne\nSuivante\u202E ${"é".repeat(200)}` });
  await decide(person.id, { action: "approve" });
  const first = accounts.emails[0].text.split("\n")[0];
  assert.match(first, /^Bonjour Ligne Suivante é+,$/);
  assert.equal(first.length, "Bonjour ".length + 80 + 1);
});

test("only a super admin decides, lists registrations and roles; a bad action or id is a 400", async () => {
  const person = accounts.add();
  for (const url of ["/api/admin/registrations", "/api/admin/roles", "/api/admin/audit-log"]) {
    assert.equal((await get(url, admin)).statusCode, 403, url);
  }
  assert.equal((await decide(person.id, { action: "approve" }, admin)).statusCode, 403);
  const unknown = await decide(person.id, { action: ["approve"] });
  assert.equal(unknown.statusCode, 400);
  assert.equal(unknown.json().message, "Action inconnue (approve ou decline).");
  assert.equal((await decide("not-a-uuid", { action: "approve" })).statusCode, 400);
  assert.deepEqual(accounts.events, []);
});

test("the lists: what the account cannot write beside what it wrote, read with the service role", async () => {
  const person = accounts.add({ username: "Sam", bio: "Bénévole", providers: ["email", "google"] });
  const list = (await get("/api/admin/registrations")).json();
  assert.deepEqual(list, [
    {
      user_id: person.id,
      email: person.email,
      username: "Sam",
      bio: "Bénévole",
      created_at: person.createdAt,
      email_confirmed_at: person.createdAt,
      providers: ["email", "google"],
    },
  ]);
  const roles = (await get("/api/admin/roles")).json() as {
    user_id: string;
    providers: string[];
  }[];
  assert.deepEqual(
    roles.map((r) => [r.user_id, r.providers]),
    [
      [superAdmin.id, ["email"]],
      [superAdmin.id, ["email"]],
      [admin.id, ["email"]],
    ],
  );
  assert.deepEqual(rpcCalls("registration_candidates"), [true]);
  assert.deepEqual(rpcCalls("role_holders"), [true]);
});

test("the journal's page: integers within bounds, anything else a 400 that reaches no database", async () => {
  for (const [query, args] of [
    ["", { p_limit: 10, p_offset: 0 }],
    ["?limit=11&offset=20", { p_limit: 11, p_offset: 20 }],
    ["?limit=50&offset=100000", { p_limit: 50, p_offset: 100000 }],
  ] as const) {
    accounts.auditPages = [];
    const res = await get(`/api/admin/audit-log${query}`);
    assert.equal(res.statusCode, 200, query);
    assert.deepEqual(accounts.auditPages, [args], query);
  }
  accounts.auditPages = [];
  for (const query of [
    "limit=0",
    "limit=51",
    "limit=1.5",
    "limit=abc",
    "limit=1e2",
    "limit=-1",
    "limit=",
    "offset=1e99",
    "offset=1.5",
    "offset=2147483648",
    "offset=100001",
    "offset=-1",
    "limit=5&limit=6",
  ]) {
    const res = await get(`/api/admin/audit-log?${query}`);
    assert.equal(res.statusCode, 400, query);
  }
  assert.deepEqual(accounts.auditPages, []);
  assert.deepEqual(rpcCalls("audit_entries").every(Boolean), true);
});

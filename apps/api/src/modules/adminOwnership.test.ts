import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import type { FastifyInstance } from "fastify";
import {
  as,
  dropEmptiedAuditions,
  PEOPLE,
  seedPeople,
  type AuditCall,
  type Person,
} from "../testing/adminFakes";
import { FakeBan, FakeDb, FakeGeoApi, fakeEnv, installFakes, type Row } from "../testing/fakes";
import { FakeUpstreams, installUpstreams } from "../testing/upstreamFakes";

// Who may do what in the admin routes of auditions and testimonies: a super
// admin everything; a plain admin their own auditions and, inside them, the
// testimonies they created (deleted only while not validated); online
// auditions are a super admin's. What is not theirs answers 404, and
// nothing is written. Creation answers carry no email and no token, an
// Idempotency-Key makes one row of the same creation sent twice, and each
// testimony records whether its verification email left.

const cacheDir = await mkdtemp(join(tmpdir(), "ac-admin-ownership-"));
fakeEnv(cacheDir, { EMAIL_MODE: "live", RESEND_API_KEY: "re_test" });
const db = new FakeDb();
const restoreFakes = installFakes({ db, ban: new FakeBan(), geo: new FakeGeoApi() });
const up = new FakeUpstreams();
const restoreUpstreams = installUpstreams(up);
const journal: AuditCall[] = seedPeople(db);
dropEmptiedAuditions(db);

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const A_DRAFT = id(1);
const B_PUBLISHED = id(2);
const ONLINE = id(3);
const T_A = id(11);
const T_A_VERIFIED = id(12);
const T_BY_SUPER = id(13);
const T_B = id(21);
const T_ONLINE = id(31);
const LONG_AGO = "2026-01-01T00:00:00.000Z";

const accept = () => Response.json({ data: [{ id: "sent" }] });
const refuseEmail = () => new Response("daily quota", { status: 429 });

let app: FastifyInstance;
before(async () => {
  const { buildServer } = await import("../server");
  app = buildServer();
  await app.ready();
});
after(async () => {
  await app.close();
  restoreUpstreams();
  restoreFakes();
  await rm(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const audition = (row: Row): Row => ({
  date: "2026-11-01",
  location: "Villeurbanne",
  content: "",
  status: "published",
  audition_en_ligne: false,
  ...row,
});
const testimony = (row: Row): Row => ({
  person_name: "Camille",
  person_info: null,
  content: "Ce que j'ai dit.",
  topics: null,
  email: null,
  verification_status: null,
  verification_token: null,
  verification_issued_at: null,
  verification_emailed_at: null,
  created_at: LONG_AGO,
  ...row,
});
const pending = (email: string): Row => ({
  email,
  verification_status: "pending",
  verification_token: randomUUID(),
  verification_issued_at: LONG_AGO,
  verification_emailed_at: LONG_AGO,
});

beforeEach(() => {
  db.tables.auditions = [];
  db.insert("auditions", [
    audition({ id: A_DRAFT, title: "A draft", status: "draft", created_by: PEOPLE.adminA }),
    audition({ id: B_PUBLISHED, title: "B", created_by: PEOPLE.adminB }),
    audition({
      id: ONLINE,
      title: "Audition en ligne",
      location: "Mairie de Bron (69)",
      audition_en_ligne: true,
      created_by: null,
    }),
  ]);
  db.tables.testimonies = [
    testimony({
      id: T_A,
      audition_id: A_DRAFT,
      created_by: PEOPLE.adminA,
      ...pending("a@example.test"),
    }),
    testimony({
      id: T_A_VERIFIED,
      audition_id: A_DRAFT,
      created_by: PEOPLE.adminA,
      ...pending("v@example.test"),
      verification_status: "verified",
    }),
    testimony({ id: T_BY_SUPER, audition_id: A_DRAFT, created_by: PEOPLE.superAdmin }),
    testimony({
      id: T_B,
      audition_id: B_PUBLISHED,
      created_by: PEOPLE.adminB,
      ...pending("b@example.test"),
    }),
    testimony({
      id: T_ONLINE,
      audition_id: ONLINE,
      created_by: null,
      ...pending("o@example.test"),
      verification_status: "verified",
      verified_at: new Date().toISOString(),
    }),
  ];
  db.tables.online_testimony_submissions = [
    { id: 1, email_hash: "h", testimony_id: T_ONLINE, held: false },
  ];
  journal.length = 0;
  up.reset();
  up.answers.resend = accept;
});

const call = (
  who: Person,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  url: string,
  payload?: object,
  headers: Record<string, string> = {},
) => app.inject({ method, url, payload, headers: { ...as(who), ...headers } });

const row = (table: string, rowId: string) => db.tables[table].find((r) => r.id === rowId);
/** A mark of what was written so far: nothingWritten(mark) says nothing was since. */
const mark = () => ({ requests: db.requests.length, journal: journal.length });
/** Nothing but reads, and no journal line, since `since`. */
function nothingWritten(since: ReturnType<typeof mark>) {
  const writes = db.requests
    .slice(since.requests)
    .filter((r) => r.method !== "GET" && r.method !== "HEAD" && !r.url.pathname.includes("/rpc/"));
  assert.deepEqual(
    writes.map((r) => `${r.method} ${r.url.pathname}`),
    [],
  );
  assert.equal(journal.length, since.journal);
}
/** Every key of a JSON answer, however deep. */
const keysOf = (v: unknown): string[] =>
  Array.isArray(v)
    ? v.flatMap(keysOf)
    : v && typeof v === "object"
      ? Object.entries(v).flatMap(([k, x]) => [k, ...keysOf(x)])
      : [];

// ---- Reads ------------------------------------------------------------------

test("the admin list: everything for a super admin, one's own for a plain admin, 403 without a role", async () => {
  const ids = async (who: Person) =>
    (await call(who, "GET", "/api/auditions/admin/list")).json().map((a: Row) => a.id);
  assert.deepEqual(new Set(await ids("superAdmin")), new Set([A_DRAFT, B_PUBLISHED, ONLINE]));
  assert.deepEqual(await ids("adminA"), [A_DRAFT]);
  assert.deepEqual(await ids("adminB"), [B_PUBLISHED]);
  assert.equal((await call("member", "GET", "/api/auditions/admin/list")).statusCode, 403);
});

test("one audition's testimonies: its owner and super admins, 404 for another admin", async () => {
  const url = `/api/testimonies/for-audition/${A_DRAFT}`;
  for (const who of ["superAdmin", "adminA"] as const) {
    const res = await call(who, "GET", url);
    assert.equal(res.statusCode, 200, who);
    const list = res.json();
    assert.deepEqual(new Set(list.map((t: Row) => t.id)), new Set([T_A, T_A_VERIFIED, T_BY_SUPER]));
    // The emails, never a token or a link's times.
    assert.equal(list.find((t: Row) => t.id === T_A).email, "a@example.test");
    assert.ok(
      !keysOf(list).some((k) => k.startsWith("verification_") && k !== "verification_status"),
    );
  }
  const other = await call("adminB", "GET", url);
  assert.equal(other.statusCode, 404);
  assert.ok(!other.body.includes("@example.test"));
  assert.equal(
    (await call("adminA", "GET", `/api/testimonies/for-audition/${ONLINE}`)).statusCode,
    404,
  );
  assert.equal((await call("adminA", "GET", "/api/testimonies/for-audition/nope")).statusCode, 404);
  assert.equal((await call("member", "GET", url)).statusCode, 403);
});

test("what the filters judge: a plain admin's own auditions only", async () => {
  const of = async (who: Person) =>
    new Set(
      (await call(who, "GET", "/api/testimonies/admin/filterable"))
        .json()
        .map((t: Row) => t.audition_id),
    );
  assert.deepEqual(await of("adminA"), new Set([A_DRAFT]));
  assert.deepEqual(await of("adminB"), new Set([B_PUBLISHED]));
  assert.deepEqual(await of("superAdmin"), new Set([A_DRAFT, B_PUBLISHED, ONLINE]));
});

test("the admin filter's matches: a plain admin is told of their own auditions only", async () => {
  db.rpcs.admin_audition_filter = () => ({
    matches: { [A_DRAFT]: [1, 1], [B_PUBLISHED]: [2, 2], [ONLINE]: [1, 1] },
    themes: [],
  });
  const matches = async (who: Person) =>
    Object.keys((await call(who, "GET", "/api/auditions/admin/filter?q=mot")).json().matches);
  assert.deepEqual(await matches("adminA"), [A_DRAFT]);
  assert.deepEqual(await matches("adminB"), [B_PUBLISHED]);
  assert.deepEqual((await matches("superAdmin")).sort(), [A_DRAFT, B_PUBLISHED, ONLINE].sort());
});

// ---- Auditions ---------------------------------------------------------------

test("an audition is edited and deleted by its author and super admins: 404 and untouched for anyone else", async () => {
  let since = mark();
  assert.equal(
    (await call("adminB", "PATCH", `/api/auditions/${A_DRAFT}`, { status: "published" }))
      .statusCode,
    404,
  );
  assert.equal((await call("adminB", "DELETE", `/api/auditions/${A_DRAFT}`)).statusCode, 404);
  assert.equal(row("auditions", A_DRAFT)?.status, "draft");
  nothingWritten(since);

  assert.equal(
    (await call("adminA", "PATCH", `/api/auditions/${A_DRAFT}`, { status: "published" }))
      .statusCode,
    200,
  );
  assert.equal(row("auditions", A_DRAFT)?.status, "published");
  assert.equal(
    (await call("superAdmin", "PATCH", `/api/auditions/${B_PUBLISHED}`, { title: "Renamed" }))
      .statusCode,
    200,
  );
  assert.equal(row("auditions", B_PUBLISHED)?.title, "Renamed");

  since = mark();
  assert.equal(
    (await call("adminA", "PATCH", `/api/auditions/${ONLINE}`, { status: "draft" })).statusCode,
    404,
    "an online audition is a super admin's",
  );
  assert.equal((await call("adminA", "DELETE", `/api/auditions/${ONLINE}`)).statusCode, 404);
  nothingWritten(since);
  assert.equal(
    (await call("adminA", "PATCH", "/api/auditions/nope", { title: "x" })).statusCode,
    404,
  );

  // One's own, with a validated testimony and another's: all of it goes.
  assert.equal((await call("adminA", "DELETE", `/api/auditions/${A_DRAFT}`)).statusCode, 204);
  assert.equal(row("auditions", A_DRAFT), undefined);
  assert.equal(db.tables.testimonies.filter((t) => t.audition_id === A_DRAFT).length, 0);
});

test("a super admin deletes an online audition: its addresses keep their week", async () => {
  assert.equal((await call("superAdmin", "DELETE", `/api/auditions/${ONLINE}`)).statusCode, 204);
  assert.equal(row("auditions", ONLINE), undefined);
  assert.equal(db.tables.online_testimony_submissions[0].held, true);
});

// ---- Testimonies -------------------------------------------------------------

const newTestimony = (auditionId: string, extra: object = {}) => ({
  audition_id: auditionId,
  person_name: "Dominique",
  content: "Un témoignage.",
  consent_certified: true,
  ...extra,
});

test("a testimony is added to one's own audition only", async () => {
  const since = mark();
  assert.equal(
    (await call("adminA", "POST", "/api/testimonies", newTestimony(B_PUBLISHED))).statusCode,
    404,
  );
  assert.equal(
    (await call("adminA", "POST", "/api/testimonies", newTestimony(ONLINE))).statusCode,
    404,
  );
  nothingWritten(since);
  assert.equal(
    (await call("adminA", "POST", "/api/testimonies", newTestimony(A_DRAFT))).statusCode,
    201,
  );
  assert.equal(
    (await call("superAdmin", "POST", "/api/testimonies", newTestimony(B_PUBLISHED))).statusCode,
    201,
  );
});

test("a testimony is edited by its author or a super admin; a validated one by nobody", async () => {
  const edit = (who: Person, tid: string) =>
    call(who, "PATCH", `/api/testimonies/${tid}`, { content: `Corrigé par ${who}` });
  assert.equal((await edit("adminB", T_A)).statusCode, 404);
  assert.equal((await edit("adminA", T_B)).statusCode, 404);
  assert.equal((await edit("adminA", T_ONLINE)).statusCode, 404);
  assert.equal((await edit("adminA", T_BY_SUPER)).statusCode, 403, "in one's audition, another's");
  assert.equal(row("testimonies", T_A)?.content, "Ce que j'ai dit.");
  assert.equal((await edit("adminA", T_A)).statusCode, 200);
  assert.equal(row("testimonies", T_A)?.content, "Corrigé par adminA");
  assert.equal((await edit("superAdmin", T_B)).statusCode, 200);
  for (const who of ["adminA", "superAdmin"] as const) {
    assert.equal((await edit(who, T_A_VERIFIED)).statusCode, 409, who);
  }
  assert.equal(row("testimonies", T_A_VERIFIED)?.content, "Ce que j'ai dit.");
});

test("a testimony is deleted by a super admin, or by its author while not validated", async () => {
  const del = (who: Person, tid: string) => call(who, "DELETE", `/api/testimonies/${tid}`);
  assert.equal((await del("adminB", T_A)).statusCode, 404);
  assert.equal((await del("adminA", T_BY_SUPER)).statusCode, 403);
  assert.equal((await del("adminA", T_A_VERIFIED)).statusCode, 403);
  assert.equal((await del("adminA", T_ONLINE)).statusCode, 404);
  assert.equal(db.tables.testimonies.length, 5);
  assert.equal((await del("adminA", T_A)).statusCode, 200);
  assert.equal((await del("superAdmin", T_A_VERIFIED)).statusCode, 200);
  assert.deepEqual(
    journal.map((l) => [l.p_action, l.p_target_id]),
    [
      ["testimony_deleted", T_A],
      ["testimony_deleted", T_A_VERIFIED],
    ],
  );
});

test("a super admin removes an online testimony: its address keeps its week", async () => {
  assert.equal(
    (await call("superAdmin", "DELETE", `/api/testimonies/${T_ONLINE}`)).statusCode,
    200,
  );
  assert.equal(db.tables.online_testimony_submissions[0].held, true);
});

test("the super-admin routes refuse plain admins", async () => {
  for (const [method, url, payload] of [
    ["GET", "/api/testimonies/admin/online-recent", undefined],
    ["POST", "/api/testimonies/admin/delete-many", { ids: [T_A] }],
    ["POST", `/api/testimonies/${T_A}/analyze`, undefined],
  ] as const) {
    assert.equal((await call("adminA", method, url, payload)).statusCode, 403, url);
  }
  assert.equal(db.tables.testimonies.length, 5);
});

// ---- Moderation ----------------------------------------------------------------

test("the online testimonies validated in the last 14 days, for super admins", async () => {
  row("testimonies", T_B)!.verification_status = "verified";
  row("testimonies", T_B)!.verified_at = new Date().toISOString();
  const res = await call("superAdmin", "GET", "/api/testimonies/admin/online-recent");
  assert.equal(res.statusCode, 200);
  assert.deepEqual(
    res.json().map((t: Row) => [t.id, (t.audition as Row).id]),
    [[T_ONLINE, ONLINE]],
    "an in-person one is not listed",
  );
  assert.ok(!res.body.includes("@example.test"));
  row("testimonies", T_ONLINE)!.verified_at = "2026-01-01T00:00:00.000Z";
  assert.deepEqual(
    (await call("superAdmin", "GET", "/api/testimonies/admin/online-recent")).json(),
    [],
  );
});

test("several testimonies removed at once: one journal line each, the online ones' week kept", async () => {
  const res = await call("superAdmin", "POST", "/api/testimonies/admin/delete-many", {
    ids: [T_ONLINE, T_B, id(999)],
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().deleted, 2);
  // T_B was B's last: its audition went with it.
  assert.deepEqual(res.json().auditionsDeleted.sort(), [B_PUBLISHED, ONLINE].sort());
  assert.equal(row("testimonies", T_ONLINE), undefined);
  assert.equal(row("testimonies", T_B), undefined);
  assert.equal(db.tables.online_testimony_submissions[0].held, true);
  assert.deepEqual(
    journal
      .filter((l) => l.p_action === "testimony_deleted")
      .map((l) => l.p_target_id)
      .sort(),
    [T_B, T_ONLINE].sort(),
  );
  const tooMany = Array.from({ length: 101 }, (_, i) => id(1000 + i));
  assert.equal(
    (await call("superAdmin", "POST", "/api/testimonies/admin/delete-many", { ids: tooMany }))
      .statusCode,
    400,
  );
  assert.equal(
    (await call("superAdmin", "POST", "/api/testimonies/admin/delete-many", { ids: ["x"] }))
      .statusCode,
    400,
  );
});

// ---- Creation answers and idempotency ------------------------------------------

const newAudition = (extra: object = {}) => ({
  title: "Audition de la place",
  date: "2026-11-01",
  location: "Rue Racine, Villeurbanne",
  place: { kind: "ban", citycode: "69266", lat: 45.769, lng: 4.88, type: "street" },
  content: "",
  consent_certified: true,
  testimonies: [
    { person_name: "Camille", content: "Premier.", email: "c@example.test" },
    { person_name: "Anonyme", content: "Second." },
  ],
  ...extra,
});

test("creation answers carry neither an email nor a token", async () => {
  const created = await call("adminA", "POST", "/api/auditions", newAudition());
  assert.equal(created.statusCode, 201, created.body);
  const one = await call(
    "adminA",
    "POST",
    "/api/testimonies",
    newTestimony(A_DRAFT, { email: "d@example.test" }),
  );
  assert.equal(one.statusCode, 201, one.body);
  for (const res of [created, one]) {
    assert.ok(!res.body.includes("@example.test"), res.body);
    for (const t of db.tables.testimonies) {
      if (t.verification_token) assert.ok(!res.body.includes(String(t.verification_token)));
    }
    assert.ok(!keysOf(res.json()).includes("verification_token"));
    assert.ok(!keysOf(res.json()).includes("email"));
  }
  assert.deepEqual(created.json().emailReport, { success: true, sent: 1, failed: 0 });
});

// Four: as many writes as one account has in flight at once (lib/writeGate.ts).
test("an Idempotency-Key: the same creation sent four times at once makes one audition", async () => {
  const key = randomUUID();
  const before = db.tables.auditions.length;
  const answers = await Promise.all(
    Array.from({ length: 4 }, () =>
      call("adminA", "POST", "/api/auditions", newAudition(), { "idempotency-key": key }),
    ),
  );
  assert.deepEqual(answers.map((r) => r.statusCode).sort(), [201, 409, 409, 409]);
  assert.equal(answers.find((r) => r.statusCode === 409)?.json().code, "already_created");
  assert.equal(db.tables.auditions.length, before + 1);
  assert.equal(row("auditions", key)?.created_by, PEOPLE.adminA);
  assert.equal(up.of("resend").length, 1, "one email to the witness");

  const t = randomUUID();
  const first = await call("adminA", "POST", "/api/testimonies", newTestimony(A_DRAFT), {
    "idempotency-key": t,
  });
  const again = await call("adminA", "POST", "/api/testimonies", newTestimony(A_DRAFT), {
    "idempotency-key": t,
  });
  assert.deepEqual([first.statusCode, again.statusCode], [201, 409]);
  assert.equal(db.tables.testimonies.filter((x) => x.id === t).length, 1);

  const bad = await call("adminA", "POST", "/api/auditions", newAudition(), {
    "idempotency-key": "same-key",
  });
  assert.equal(bad.statusCode, 400);
});

// ---- Verification emails ---------------------------------------------------------

test("an email refused at creation: recorded, offered again, sent again once", async () => {
  up.answers.resend = refuseEmail;
  const created = await call("adminA", "POST", "/api/auditions", newAudition());
  assert.equal(created.statusCode, 201);
  assert.deepEqual(created.json().emailReport, { success: false, sent: 0, failed: 1 });
  const aid = created.json().id;
  const list = (await call("adminA", "GET", `/api/testimonies/for-audition/${aid}`)).json();
  const camille = list.find((t: Row) => t.person_name === "Camille");
  assert.equal(camille.email_unsent, true);
  assert.equal(list.find((t: Row) => t.person_name === "Anonyme").email_unsent, false);
  const token = row("testimonies", camille.id)?.verification_token;
  // Its link was issued with the row (the database stamps it so).
  row("testimonies", camille.id)!.verification_issued_at = new Date().toISOString();

  // Too soon after its link was issued: refused, nothing sent.
  up.reset();
  up.answers.resend = accept;
  const soon = await call("adminA", "POST", `/api/testimonies/${camille.id}/resend-verification`);
  assert.equal(soon.statusCode, 429);
  assert.equal(up.of("resend").length, 0);

  row("testimonies", camille.id)!.verification_issued_at = new Date(
    Date.now() - 5 * 60_000,
  ).toISOString();
  const other = await call("adminB", "POST", `/api/testimonies/${camille.id}/resend-verification`);
  assert.equal(other.statusCode, 404);
  const sent = await call("adminA", "POST", `/api/testimonies/${camille.id}/resend-verification`);
  assert.equal(sent.statusCode, 200, sent.body);
  assert.equal(up.of("resend").length, 1);
  // Never emailed to this address: a new link, the one that left.
  const now = row("testimonies", camille.id)!;
  assert.notEqual(now.verification_token, token);
  assert.ok(up.of("resend")[0].body.includes(String(now.verification_token)));
  assert.ok(now.verification_emailed_at);
  const again = await call("adminA", "POST", `/api/testimonies/${camille.id}/resend-verification`);
  assert.equal(again.statusCode, 429, "at most once a minute");
  assert.equal(
    (await call("adminA", "POST", `/api/testimonies/${T_A_VERIFIED}/resend-verification`))
      .statusCode,
    409,
  );
});

test("an edit while emails fail: the link sent before keeps working", async () => {
  const before = row("testimonies", T_A)!.verification_token;
  up.answers.resend = refuseEmail;
  const res = await call("adminA", "PATCH", `/api/testimonies/${T_A}`, {
    email: "nouvelle@example.test",
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().reverificationSent, false);
  const t = row("testimonies", T_A)!;
  assert.equal(t.verification_token, before, "the link sent before is still the link");
  assert.equal(t.verification_issued_at, LONG_AGO, "and keeps its issue time");
  assert.equal(t.verification_emailed_at, null, "nothing reached the new address");
  assert.equal(res.json().testimony.email_unsent, true);

  // Back: a new link to the new address replaces it.
  up.answers.resend = accept;
  const ok = await call("adminA", "PATCH", `/api/testimonies/${T_A}`, { content: "Autre." });
  assert.equal(ok.json().reverificationSent, true);
  assert.notEqual(row("testimonies", T_A)!.verification_token, before);
  assert.equal(ok.json().testimony.email_unsent, false);
});

test("edits sent at once: one new link, one email", async () => {
  const answers = await Promise.all(
    Array.from({ length: 4 }, (_, i) =>
      call("adminA", "PATCH", `/api/testimonies/${T_A}`, { content: `Version ${i}` }),
    ),
  );
  assert.ok(answers.every((r) => r.statusCode === 200));
  assert.equal(up.of("resend").length, 1);
  assert.ok(up.of("resend")[0].body.includes(String(row("testimonies", T_A)!.verification_token)));
});

test("removing the address takes the link and the wait with it", async () => {
  const res = await call("adminA", "PATCH", `/api/testimonies/${T_A}`, { email: null });
  assert.equal(res.statusCode, 200);
  const t = row("testimonies", T_A)!;
  assert.deepEqual(
    [t.email, t.verification_status, t.verification_token, t.verification_emailed_at],
    [null, null, null, null],
  );
});

test("a deletion sent twice at once: one removal, one journal line", async () => {
  const answers = await Promise.all([
    call("adminA", "DELETE", `/api/testimonies/${T_A}`),
    call("adminA", "DELETE", `/api/testimonies/${T_A}`),
  ]);
  assert.ok(answers.every((r) => r.statusCode === 200 || r.statusCode === 404));
  assert.equal(row("testimonies", T_A), undefined);
  assert.equal(journal.filter((l) => l.p_target_id === T_A).length, 1);
});

test("an online testimony's email sent again (super admins): the form's email, with a new link", async () => {
  const tid = id(32);
  db.tables.testimonies.push(
    testimony({
      id: tid,
      audition_id: ONLINE,
      created_by: null,
      ...pending("p@example.test"),
      verification_emailed_at: null,
    }),
  );
  const before = row("testimonies", tid)!.verification_token;
  assert.equal(
    (await call("adminA", "POST", `/api/testimonies/${tid}/resend-verification`)).statusCode,
    404,
  );
  const res = await call("superAdmin", "POST", `/api/testimonies/${tid}/resend-verification`);
  assert.equal(res.statusCode, 200, res.body);
  const [sent] = up.of("resend");
  assert.equal(sent.url.pathname, "/emails", "the form's single email, not the batch");
  assert.match(sent.body, /Validez votre témoignage/);
  const now = row("testimonies", tid)!;
  assert.notEqual(now.verification_token, before);
  assert.ok(sent.body.includes(String(now.verification_token)));
});

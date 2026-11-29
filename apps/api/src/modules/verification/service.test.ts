import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { TEXT_NOT_STORABLE, personInfoIssue, personNameIssue } from "@ac/shared";
import { FakeDb, fakeEnv, installFakes, type Row } from "../../testing/fakes";

// The emailed link (/api/verify/:token): what it may still do with its
// testimony and when, what a validation stores, and that it reads and writes
// with the service role only. The fake answers a read with the stored row as
// it is: each testimony carries its audition as the embedded read returns it.

const cacheDir = await mkdtemp(join(tmpdir(), "ac-verify-"));
fakeEnv(cacheDir);
const db = new FakeDb();
const restore = installFakes({ db });
const journal: Row[] = [];
db.rpcs.insert_audit_log = (args) => {
  journal.push(args);
  return null;
};

let app: FastifyInstance;
before(async () => {
  const { buildServer } = await import("../../server");
  app = buildServer();
  await app.ready();
});
after(async () => {
  await app.close();
  restore();
  await rm(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
/** The UTC day of an instant, as an online testimony's creation time is stored. */
const dayOf = (iso: string) => `${iso.slice(0, 10)}T00:00:00.000Z`;

const TOKEN = "11111111-2222-4333-8444-555555555555";
const IN_PERSON = { title: "Audition", location: "Mairie de Lyon", date: "2026-05-01" };
const ONLINE = { ...IN_PERSON, audition_en_ligne: true };

function plant(fields: Row = {}): Row {
  const issued = ago(HOUR);
  const row: Row = {
    id: "aaaaaaaa-0000-4000-8000-000000000001",
    audition_id: "bbbbbbbb-0000-4000-8000-000000000001",
    person_name: "Camille",
    person_info: null,
    content: "Mon témoignage.",
    email: "camille@example.test",
    verification_status: "pending",
    verification_token: TOKEN,
    created_at: issued,
    verification_issued_at: issued,
    verified_at: null,
    audition: IN_PERSON,
    ...fields,
  };
  db.tables.testimonies = [row];
  return row;
}

beforeEach(() => {
  db.tables.testimonies = [];
  db.tables.auditions = [{ id: "bbbbbbbb-0000-4000-8000-000000000001" }];
  db.requests = [];
  db.beforeAnswer = () => {};
  journal.length = 0;
});

// One visitor address per request: the link's own limit of 30 a minute is server.test.ts's.
let visitor = 0;
const nextAddress = () => `10.77.${Math.floor(++visitor / 250)}.${visitor % 250}`;
const look = () =>
  app.inject({ method: "GET", url: `/api/verify/${TOKEN}`, remoteAddress: nextAddress() });
const decide = (payload: object) =>
  app.inject({
    method: "POST",
    url: `/api/verify/${TOKEN}`,
    payload,
    remoteAddress: nextAddress(),
  });
const edits = (fields: Partial<Record<"person_name" | "person_info" | "content", unknown>>) => ({
  action: "verify",
  edits: { person_name: "Camille", person_info: null, content: "Mon témoignage.", ...fields },
});
const stored = () => db.tables.testimonies[0];

test("a pending link shows its testimony and what it may do, nothing of the server's", async () => {
  plant();
  const res = await look();
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), {
    id: "aaaaaaaa-0000-4000-8000-000000000001",
    person_name: "Camille",
    person_info: null,
    content: "Mon témoignage.",
    verification_status: "pending",
    audition: IN_PERSON,
    can_validate: true,
    can_delete: true,
    delete_until: null,
  });
});

test("every read and write goes through the service role", async () => {
  plant();
  await look();
  await decide({ action: "verify" });
  assert.ok(db.requests.length > 0);
  for (const r of db.requests) assert.equal(r.apikey, "service", r.url.pathname);
});

test("« Valider » counts its 14 days from the last link sent: a link sent again after an edit is valid", async () => {
  plant({ created_at: ago(20 * DAY), verification_issued_at: ago(HOUR) });
  assert.equal((await look()).json().can_validate, true);
  const res = await decide({ action: "verify" });
  assert.equal(res.statusCode, 200);
  assert.equal(stored().verification_status, "verified");
  assert.equal(journal[0].p_action, "testimony_verified");
});

test("an online link validates 13 days 23 hours after it was sent, whatever its day; not 14 days 1 hour", async () => {
  const sent = ago(13 * DAY + 23 * HOUR);
  plant({ created_at: dayOf(sent), verification_issued_at: sent, audition: ONLINE });
  assert.equal((await decide({ action: "verify" })).statusCode, 200);

  const late = ago(14 * DAY + HOUR);
  plant({ created_at: dayOf(late), verification_issued_at: late, audition: ONLINE });
  const view = (await look()).json();
  assert.equal(view.can_validate, false);
  assert.equal(view.can_delete, true);
  const res = await decide({ action: "verify" });
  assert.equal(res.statusCode, 410);
  assert.match(res.json().error, /a expiré\. Le délai de 14 jours pour valider/);
  assert.equal(stored().verification_status, "pending");
});

test("a row from before the link's issue time counts from its creation", async () => {
  plant({ created_at: ago(15 * DAY), verification_issued_at: null });
  assert.equal((await decide({ action: "verify" })).statusCode, 410);
});

test("« Supprimer » works at any age while pending", async () => {
  plant({ created_at: ago(40 * DAY), verification_issued_at: ago(40 * DAY) });
  const res = await decide({ action: "reject" });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { status: "rejected" });
  assert.equal(db.tables.testimonies.length, 0);
  assert.equal(journal[0].p_action, "testimony_rejected");
  assert.equal(journal[0].p_user_id, null);
});

test("a validated testimony: deleted through the link for 14 days, its line saying so", async () => {
  const verified = ago(DAY);
  plant({ verification_status: "verified", verified_at: verified, audition: ONLINE });
  const view = (await look()).json();
  assert.equal(view.can_validate, false);
  assert.equal(view.can_delete, true);
  assert.equal(view.delete_until, new Date(Date.parse(verified) + 14 * DAY).toISOString());
  const res = await decide({ action: "reject" });
  assert.equal(res.statusCode, 200);
  assert.equal(db.tables.testimonies.length, 0);
  assert.equal(journal[0].p_action, "testimony_rejected");
  assert.deepEqual(journal[0].p_metadata, {
    audition_id: "bbbbbbbb-0000-4000-8000-000000000001",
    audition_title: "Audition",
    after_validation: true,
  });
});

test("a validated testimony: past 14 days the link deletes nothing; it never edits", async () => {
  plant({ verification_status: "verified", verified_at: ago(14 * DAY + HOUR) });
  assert.equal((await look()).json().can_delete, false);
  const late = await decide({ action: "reject" });
  assert.equal(late.statusCode, 410);
  assert.match(late.json().error, /supprimer ce témoignage avec ce lien est dépassé/);
  assert.equal(db.tables.testimonies.length, 1);

  plant({ verification_status: "verified", verified_at: ago(HOUR) });
  const edit = await decide(edits({ content: "Autre chose." }));
  assert.equal(edit.statusCode, 409);
  assert.equal(edit.json().error, "Ce témoignage a déjà été validé.");
  assert.equal(stored().content, "Mon témoignage.");
  // Without a validation time, its window cannot be told: nothing is deleted.
  plant({ verification_status: "verified", verified_at: null });
  assert.equal((await decide({ action: "reject" })).statusCode, 409);
  assert.equal(journal.length, 0);
});

test("a deletion that meets a validation or a new link in between deletes nothing", async () => {
  plant();
  db.beforeAnswer = (method) => {
    if (method === "DELETE") stored().verification_status = "verified";
  };
  const res = await decide({ action: "reject" });
  assert.equal(res.statusCode, 409);
  assert.equal(db.tables.testimonies.length, 1);
  assert.equal(journal.length, 0);
});

test("what is validated is what was shown: a text sent unmasked is refused, naming its field", async () => {
  plant();
  const raw = await decide(edits({ content: "Appelez le 06 12 34 56 78." }));
  assert.equal(raw.statusCode, 409);
  assert.match(raw.json().error, /\(le témoignage\)\. Rechargez la page/);
  assert.equal(stored().verification_status, "pending");

  const both = await decide(
    edits({ person_name: "Camille 0612345678", content: "06 12 34 56 78" }),
  );
  assert.match(both.json().error, /\(le nom et le témoignage\)/);

  // The text as the page shows it: stored as sent. Dates, years and amounts are not numbers to mask.
  const shown = "En 2023-2024 le loyer, le 12.10.2025 la mairie : 3 500 000 euros. Appelez le ***.";
  const res = await decide(edits({ content: shown }));
  assert.equal(res.statusCode, 200);
  assert.equal(stored().content, shown);
  assert.equal(stored().verification_status, "verified");
});

test("a stored name the text policy refuses today validates unchanged; a changed one is judged", async () => {
  plant({ person_name: "Camille ✓" });
  const changed = await decide(edits({ person_name: "Camille ✓✓" }));
  assert.equal(changed.statusCode, 400);
  assert.equal(changed.json().message, personNameIssue("Camille ✓✓"));
  const info = await decide(edits({ person_name: "Camille ✓", person_info: "✅ Vérifié" }));
  assert.equal(info.statusCode, 400);
  assert.equal(info.json().message, personInfoIssue("✅ Vérifié"));

  const res = await decide(edits({ person_name: "Camille ✓", content: "Corrigé." }));
  assert.equal(res.statusCode, 200);
  assert.equal(stored().person_name, "Camille ✓");
  assert.equal(stored().content, "Corrigé.");
  assert.equal(journal.at(-1)?.p_action, "testimony_verified");
  assert.deepEqual((journal.at(-1)?.p_metadata as Row).edited, true);
});

test("the edits follow the text policy: one line for a name, nothing the database cannot hold, nothing empty", async () => {
  plant();
  const nul = await decide(edits({ content: "a\u0000b" }));
  assert.equal(nul.statusCode, 400);
  assert.equal(nul.json().message, TEXT_NOT_STORABLE);
  const blank = await decide(edits({ person_name: "‍‍" }));
  assert.equal(blank.statusCode, 400);
  assert.equal(blank.json().message, "Le nom est requis");
  const folded = await decide(edits({ person_name: "Camille\nR." }));
  assert.equal(folded.statusCode, 200);
  assert.equal(stored().person_name, "Camille R.");
});

test("an unknown or malformed token: 404", async () => {
  plant();
  for (const url of [
    "/api/verify/not-a-token",
    "/api/verify/11111111-2222-4333-8444-000000000000",
  ]) {
    const res = await app.inject({ method: "GET", url, remoteAddress: nextAddress() });
    assert.equal(res.statusCode, 404, url);
  }
});

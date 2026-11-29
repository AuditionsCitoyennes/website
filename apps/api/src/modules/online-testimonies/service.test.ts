import { strict as assert } from "node:assert";
import { createHash, createHmac, hkdfSync, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { FastifyInstance } from "fastify";
import { AUDITION_QUESTIONS, onlineTestimonySchema } from "@ac/shared";
import { FakeDb, FakeGeoApi, fakeEnv, installFakes, type Row } from "../../testing/fakes";
import { FakeUpstreams, installUpstreams } from "../../testing/upstreamFakes";

// The online form: whatever the address typed, a first testimony and a
// repeat of its week get the same answer, byte for byte, as soon as the
// database answered; the emails leave after it (the link, or one notice of
// the repeat). The limits are the database's, given keyed fingerprints of the
// address and of the visitor, never either itself. An email is tried three
// times over two minutes; one that never left is released.

const cacheDir = await mkdtemp(join(tmpdir(), "ac-online-form-"));
fakeEnv(cacheDir, { EMAIL_MODE: "live", RESEND_API_KEY: "re_test" });
const db = new FakeDb();
const geo = new FakeGeoApi();
geo.communes["05166"] = {
  nom: "Serres",
  code: "05166",
  departement: { code: "05", nom: "Hautes-Alpes" },
  region: { code: "93", nom: "Provence-Alpes-Côte d'Azur" },
  mairie: [44.4283, 5.7146],
  centre: [44.4224, 5.7142],
};
const restoreFakes = installFakes({ db });
const up = new FakeUpstreams();
const restoreUpstreams = installUpstreams(up);

const { EmailRejectedError, EmailRetryableError } = await import("../../lib/email/resend");
const { adminClient } = await import("../../lib/supabase");
const { clientNetworkKey } = await import("../../lib/rateLimit");
const service = await import("./service");

/** What the fake submit_online_testimony was given, and the journal's lines. */
let calls: Row[] = [];
let journal: Row[] = [];
let releases: Row[] = [];

/** submit_online_testimony in 'report' mode, as far as the API sees it. */
db.rpcs.submit_online_testimony = (a) => {
  calls.push(a);
  const prior = db.tables.online_testimony_submissions.find((s) => s.email_hash === a.p_email_hash);
  if (prior) {
    const notify = prior.notified_at === null;
    prior.notified_at ??= new Date().toISOString();
    return { duplicate: true, notify };
  }
  const id = randomUUID();
  db.tables.testimonies.push({
    id,
    verification_status: "pending",
    verification_token: a.p_token,
    verification_emailed_at: null,
  });
  db.tables.online_testimony_submissions.push({
    id: db.tables.online_testimony_submissions.length + 1,
    testimony_id: id,
    email_hash: a.p_email_hash,
    notified_at: null,
  });
  return { duplicate: false, testimony_id: id, audition_id: randomUUID(), audition_created: true };
};
db.rpcs.insert_audit_log = (a) => {
  journal.push(a);
  return null;
};
db.rpcs.release_unsent_online_testimonies = (a) => {
  releases.push(a);
  return 2;
};

let app: FastifyInstance;
before(async () => {
  const { buildServer } = await import("../../server");
  app = buildServer();
  await app.ready();
});
after(async () => {
  await app.close();
  restoreUpstreams();
  restoreFakes();
  await rm(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});
beforeEach(() => {
  up.reset();
  up.answers.geo = (call) => geo.answer(call.url);
  up.answers.resend = () => Response.json({ id: "email-1" });
  db.tables = { auditions: [], geo_units: [], testimonies: [], online_testimony_submissions: [] };
  db.refuse = () => null;
  calls = [];
  journal = [];
  releases = [];
});

const TOO_MANY = "Trop de tentatives. Réessayez un peu plus tard.";
const SATURATED = "Le dépôt de témoignages est momentanément saturé. Réessayez plus tard.";

const form = (email: string, extra: Record<string, unknown> = {}) => ({
  commune_code: "05166",
  email,
  person_name: "Marie Martin",
  person_info: "",
  answers: AUDITION_QUESTIONS.map((_, i) => (i === 0 ? "Les transports manquent ici." : "")),
  consent: true,
  website: "",
  elapsed_ms: 20_000,
  ...extra,
});

let visitor = 0;
/** A new visitor each time, unless one is named. */
const submit = (payload: object, remoteAddress = `10.9.0.${++visitor}`) =>
  app.inject({ method: "POST", url: "/api/online-testimonies", payload, remoteAddress });

/** Waits for what the follow-up of an answer does. */
async function until(done: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (done()) return;
    await sleep(5);
  }
  assert.fail(`never: ${what}`);
}

const SERVICE_KEY = "service";
const fingerprint = (label: string, value: string) =>
  createHmac("sha256", Buffer.from(hkdfSync("sha256", SERVICE_KEY, "", label, 32)))
    .update(value)
    .digest("hex");

const emailsTo = (address: string) =>
  up.of("resend").filter((c) => (JSON.parse(c.body) as { to: string[] }).to.includes(address));

test("a first testimony and a repeat of its week: the same 201, byte for byte; the address hears once of the repeat", async () => {
  const first = await submit(form("marie@exemple.fr"));
  assert.equal(first.statusCode, 201);
  await until(() => journal.length === 1, "the first testimony is journaled");
  const [link] = emailsTo("marie@exemple.fr");
  // The subject's wording and how the Idempotency-Key is made from the token
  // belong to the verification email (lib/email/verification.ts and its tests).
  assert.match(JSON.parse(link.body).subject, /^Validez votre témoignage/);
  const [stored] = db.tables.testimonies;
  assert.ok(link.headers.get("idempotency-key"), "the link's email has an Idempotency-Key");
  assert.ok(stored.verification_emailed_at, "the email the provider took is recorded");
  assert.equal(journal[0].p_action, "testimony_submitted");

  // The same address — spelled otherwise — from someone else.
  const repeat = await submit(form("Marie+bis@Exemple.fr"));
  assert.equal(repeat.statusCode, first.statusCode);
  assert.equal(repeat.body, first.body);
  assert.equal(repeat.headers["content-type"], first.headers["content-type"]);
  await until(() => emailsTo("marie+bis@exemple.fr").length === 1, "the notice leaves");
  const notice = JSON.parse(emailsTo("marie+bis@exemple.fr")[0].body) as Record<string, string>;
  assert.equal(notice.subject, "Votre témoignage n'a pas été enregistré");
  // Nothing of what the form held: its sender may not be the address's owner.
  for (const typed of ["Marie Martin", "transports", "Serres"]) {
    assert.ok(!notice.text.includes(typed) && !notice.html.includes(typed), typed);
  }
  assert.equal(db.tables.testimonies.length, 1, "nothing more stored");
  assert.equal(journal.length, 1);

  // Again: the same answer, and no more email.
  const third = await submit(form("marie@exemple.fr"));
  assert.equal(third.body, first.body);
  await sleep(50);
  assert.equal(up.of("resend").length, 2);
});

test("the answer does not wait for the email", async () => {
  let answer: (res: Response) => void = () => {};
  up.answers.resend = () => new Promise<Response>((r) => (answer = r));
  const res = await submit(form("lent@exemple.fr"));
  assert.equal(res.statusCode, 201);
  await until(() => up.of("resend").length === 1, "the email is asked for");
  assert.equal(db.tables.testimonies[0].verification_emailed_at, null);
  answer(Response.json({ id: "email-2" }));
  await until(() => db.tables.testimonies[0].verification_emailed_at !== null, "recorded");
});

test("an email the provider refuses: the same answer, then the testimony and its row go", async () => {
  const kept = await submit(form("ok@exemple.fr"));
  await until(() => journal.length === 1, "journaled");
  up.answers.resend = () => Response.json({ message: "invalid to" }, { status: 422 });
  const refused = await submit(form("faute@exemple.fr"));
  assert.equal(refused.body, kept.body);
  await until(() => db.tables.testimonies.length === 1, "the refused one removed");
  assert.equal(db.tables.online_testimony_submissions.length, 1);
  assert.equal(journal.length, 1);
});

test("what the database is given: the report mode, the limits, keyed fingerprints only", async () => {
  await submit(form("Jean.Dupont+temoin@Exemple.fr"), "10.9.1.1");
  const [a] = calls;
  assert.equal(a.p_quota_mode, "report");
  assert.equal(a.p_visitor_hourly_max, 5);
  assert.equal(a.p_network_hourly_max, 20);
  assert.equal(a.p_site_daily_max, 300);
  assert.equal(a.p_visitor_bucket_daily_max, 3);
  // The address: not its plain hash, an HMAC under a key of its own.
  const mailbox = "jean.dupont@exemple.fr";
  assert.notEqual(a.p_email_hash, createHash("sha256").update(mailbox).digest("hex"));
  assert.equal(a.p_email_hash, fingerprint("online-testimony-quota", mailbox));
  assert.equal(a.p_email_hash, service.emailFingerprint("jean.dupont@EXEMPLE.fr"));
  assert.notEqual(a.p_email_hash, service.emailFingerprint("jean.dupont2@exemple.fr"));
  // The visitor: keyed too; an IPv4 address has no wider network.
  assert.equal(a.p_visitor_key, fingerprint("online-form-visitor", "10.9.1.1"));
  assert.ok(!("p_network_key" in a));
  assert.ok(!("p_network_bucket_daily_max" in a));
  assert.notEqual(a.p_visitor_key, fingerprint("online-testimony-quota", "10.9.1.1"));
});

test("an IPv6 visitor: its /48 is given, with the town halls its visitors may reach together", async () => {
  await submit(form("ipv6@exemple.fr"), "2001:db8:a:1::5");
  const [a] = calls;
  assert.equal(a.p_visitor_key, service.visitorKeys("2001:db8:a:1::5").visitor);
  assert.equal(a.p_network_key, service.visitorKeys("2001:db8:a:2::9").network);
  assert.equal(a.p_visitor_bucket_daily_max, 3);
  // FORM_NETWORK_TOWN_HALLS_DAILY, unset here: 10.
  assert.equal(service.FORM_LIMITS.networkTownHallsDaily, 10);
  assert.equal(a.p_network_bucket_daily_max, 10);
});

/** The bodies the API sent to submit_online_testimony, refused or not. */
const submitBodies = () =>
  db.requests
    .filter((r) => r.url.pathname.endsWith("/rpc/submit_online_testimony"))
    .map((r) => r.body as Row);

test("a database whose function takes no network limit yet: the testimony is filed without it", async () => {
  db.refuse = (_method, url, body) =>
    url.pathname.endsWith("/rpc/submit_online_testimony") &&
    "p_network_bucket_daily_max" in (body as Row)
      ? { status: 404, code: "PGRST202", message: "Could not find the function" }
      : null;
  const before = submitBodies().length;
  const res = await submit(form("ancienne@exemple.fr"), "2001:db8:c:1::5");
  assert.equal(res.statusCode, 201);
  const [first, retry] = submitBodies().slice(before);
  assert.equal(first.p_network_bucket_daily_max, 10);
  const rest = { ...first };
  delete rest.p_network_bucket_daily_max;
  // Everything else as asked, the network's own key and hourly limit kept.
  assert.deepEqual(retry, rest);
  assert.equal(retry.p_network_key, service.visitorKeys("2001:db8:c:1::5").network);
  assert.equal(calls.length, 1);
  assert.equal(db.tables.testimonies.length, 1);
});

test("an IPv4 visitor on such a database: one call, as it never carries the network limit", async () => {
  db.refuse = (_method, url, body) =>
    url.pathname.endsWith("/rpc/submit_online_testimony") &&
    "p_network_bucket_daily_max" in (body as Row)
      ? { status: 404, code: "PGRST202", message: "Could not find the function" }
      : null;
  const before = submitBodies().length;
  const res = await submit(form("ipv4@exemple.fr"), "10.9.5.1");
  assert.equal(res.statusCode, 201);
  assert.equal(submitBodies().length - before, 1);
});

test("IPv6: each /64 a visitor, each /48 a network that holds them", () => {
  assert.equal(clientNetworkKey("10.0.0.1"), null);
  assert.equal(clientNetworkKey("::ffff:10.0.0.1"), null);
  assert.equal(clientNetworkKey("2001:DB8:0a:1::5"), "2001:db8:a::/48");
  assert.equal(clientNetworkKey("2001:db8::1"), "2001:db8:0::/48");
  const one = service.visitorKeys("2001:db8:a:1::5");
  const sameSlash64 = service.visitorKeys("2001:db8:a:1:ffff::9");
  const otherSlash64 = service.visitorKeys("2001:db8:a:2::5");
  const otherSlash48 = service.visitorKeys("2001:db8:b:1::5");
  assert.deepEqual(sameSlash64, one);
  assert.notEqual(otherSlash64.visitor, one.visitor);
  assert.equal(otherSlash64.network, one.network);
  assert.notEqual(otherSlash48.network, one.network);
  assert.match(one.visitor, /^[0-9a-f]{64}$/);
  assert.match(one.network!, /^[0-9a-f]{64}$/);
});

test("the database's limits: a 429 with their message and when to come back, no email", async () => {
  const at = new Date(Date.now() + 30 * 60_000).toISOString();
  for (const [refusal, message] of [
    ["visitor_limit", TOO_MANY],
    ["network_limit", TOO_MANY],
    ["bucket_limit", TOO_MANY],
    ["site_limit", SATURATED],
  ]) {
    db.refuse = (_method, url) =>
      url.pathname.endsWith("/rpc/submit_online_testimony")
        ? { status: 429, code: "PT429", message: refusal, details: at }
        : null;
    const res = await submit(form("limite@exemple.fr"));
    assert.equal(res.statusCode, 429, refusal);
    assert.equal(res.json().message, message, refusal);
    const wait = Number(res.headers["retry-after"]);
    assert.ok(wait > 1790 && wait <= 1800, `${refusal}: ${wait}`);
  }
  await sleep(20);
  assert.equal(up.of("resend").length, 0);
});

test("the first line in memory counts well-formed forms only, five an hour", async () => {
  const ip = "10.9.2.1";
  for (let i = 0; i < 8; i++) assert.equal((await submit({}, ip)).statusCode, 400);
  for (let i = 0; i < 5; i++) {
    assert.equal((await submit(form(`essai${"abcde"[i]}@exemple.fr`), ip)).statusCode, 201);
  }
  const asked = calls.length;
  const sixth = await submit(form("essaif@exemple.fr"), ip);
  assert.equal(sixth.statusCode, 429);
  assert.equal(sixth.json().message, TOO_MANY);
  assert.equal(calls.length, asked, "the database is not asked");
});

test("a robot is answered as if it had worked; nothing is stored", async () => {
  const res = await submit(form("robot@exemple.fr", { website: "https://spam.test" }));
  assert.equal(res.statusCode, 201);
  assert.equal(calls.length, 0);
});

// ---- The follow-up, run by hand: tries, waits and outcomes ------------------

const input = (email: string) => onlineTestimonySchema.parse(form(email));

function delivery(outcomes: { verification?: unknown[]; notice?: unknown[] }) {
  const sent = { verification: [] as string[], notice: [] as string[], waits: [] as number[] };
  const next = (list: unknown[] | undefined) => {
    const outcome = list?.shift();
    if (outcome instanceof Error) throw outcome;
  };
  return {
    sent,
    send: {
      verification: async (_email: string, token: string) => {
        sent.verification.push(token);
        next(outcomes.verification);
      },
      notice: async (_email: string, key: string) => {
        sent.notice.push(key);
        next(outcomes.notice);
      },
      wait: async (ms: number) => void sent.waits.push(ms),
    },
  };
}

async function run(email: string, d: ReturnType<typeof delivery>) {
  const result = await service.submitOnlineTestimony(
    adminClient,
    app.log,
    input(email),
    "10.9.3.1",
    d.send,
  );
  assert.equal(result.kind, "accepted");
  if (result.kind === "accepted") await result.followUp();
}

const retryable = () => new EmailRetryableError("Resend 503");

test("the verification email: three tries over two minutes, then recorded", async () => {
  const d = delivery({ verification: [retryable(), retryable()] });
  await run("trois@exemple.fr", d);
  assert.equal(d.sent.verification.length, 3);
  assert.equal(new Set(d.sent.verification).size, 1, "one link, one Idempotency-Key");
  assert.deepEqual(d.sent.waits, [60_000, 60_000]);
  assert.ok(db.tables.testimonies[0].verification_emailed_at);
  assert.equal(journal.length, 1);
});

test("never taken in three tries: left unrecorded, for the release", async () => {
  const d = delivery({ verification: [retryable(), retryable(), retryable()] });
  await run("jamais@exemple.fr", d);
  assert.equal(d.sent.verification.length, 3);
  assert.equal(db.tables.testimonies.length, 1);
  assert.equal(db.tables.testimonies[0].verification_emailed_at, null);
  assert.equal(journal.length, 0);
});

test("refused for good: one try, the testimony and its row go", async () => {
  const d = delivery({ verification: [new EmailRejectedError("Resend 422", 422)] });
  await run("refus@exemple.fr", d);
  assert.equal(d.sent.verification.length, 1);
  assert.deepEqual(db.tables.testimonies, []);
  assert.deepEqual(db.tables.online_testimony_submissions, []);
});

test("the notice of a repeat: retried with one key, sent once per testimony", async () => {
  await run("deux@exemple.fr", delivery({}));
  const d = delivery({ notice: [retryable()] });
  await run("deux@exemple.fr", d);
  assert.equal(d.sent.notice.length, 2);
  assert.equal(new Set(d.sent.notice).size, 1);
  const later = delivery({});
  await run("deux@exemple.fr", later);
  assert.deepEqual(later.sent.notice, []);
  assert.deepEqual(later.sent.verification, []);
});

test("the release: what never left, after its 30 minutes", async () => {
  await service.releaseUnsent(adminClient, app.log);
  assert.deepEqual(releases, [{ p_min_age: "30 minutes" }]);
  assert.equal(service.RELEASE_EVERY_MS, 5 * 60_000);
});

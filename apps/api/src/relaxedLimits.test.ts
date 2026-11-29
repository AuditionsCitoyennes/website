import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { AUDITION_QUESTIONS } from "@ac/shared";
import { FakeDb, FakeGeoApi, fakeEnv, installFakes, type Row } from "./testing/fakes";

// A load campaign's staging API (RATE_LIMITS=relaxed, emails logged): the
// online form's limit per visitor and the place reads' miss limit are 100
// times the usual; and /api/health?details=1 answers, staging being staging.
// The network's town halls are set here (FORM_NETWORK_TOWN_HALLS_DAILY), and
// multiplied too.

const cacheDir = await mkdtemp(join(tmpdir(), "ac-relaxed-"));
fakeEnv(cacheDir, {
  APP_ENV: "staging",
  RATE_LIMITS: "relaxed",
  FORM_NETWORK_TOWN_HALLS_DAILY: "7",
});
const db = new FakeDb();
db.rpcs.place_counts_many = (a) =>
  (a.p_units as string[]).map((unit) => ({ unit, units: [], lieux: [] }));
const formCalls: Row[] = [];
db.rpcs.submit_online_testimony = (a) => {
  formCalls.push(a);
  return { duplicate: true, notify: false };
};
const geo = new FakeGeoApi();
geo.communes["05166"] = {
  nom: "Serres",
  code: "05166",
  departement: { code: "05", nom: "Hautes-Alpes" },
  region: { code: "93", nom: "Provence-Alpes-Côte d'Azur" },
  mairie: [44.4283, 5.7146],
  centre: [44.4224, 5.7142],
};
const restore = installFakes({ db, geo });

let app: FastifyInstance;
before(async () => {
  const { buildServer } = await import("./server");
  app = buildServer();
  await app.ready();
});
after(async () => {
  await app.close();
  restore();
  await rm(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const sendForm = (email: string, remoteAddress: string) =>
  app.inject({
    method: "POST",
    url: "/api/online-testimonies",
    payload: {
      commune_code: "05166",
      email,
      person_name: "Marie Martin",
      person_info: "",
      answers: AUDITION_QUESTIONS.map((_, q) => (q === 0 ? "Les transports manquent." : "")),
      consent: true,
      website: "",
      elapsed_ms: 20_000,
    },
    remoteAddress,
  });

test("the online form: more than its usual 5 tries an hour per visitor", async () => {
  for (let i = 0; i < 8; i++) {
    const res = await sendForm(`essai${i}@exemple.fr`, "10.1.0.1");
    assert.equal(res.statusCode, 201, `try ${i + 1}: ${res.body}`);
  }
  assert.equal(formCalls.length, 8);
  assert.equal(formCalls[0].p_visitor_hourly_max, 500);
});

test("the online form: the network's town halls, as set, times 100", async () => {
  const res = await sendForm("reseau@exemple.fr", "2001:db8:d:1::5");
  assert.equal(res.statusCode, 201, res.body);
  assert.equal(formCalls.at(-1)?.p_network_bucket_daily_max, 700);
});

test("the place reads: more than 30 misses per 10 s per visitor", async () => {
  for (let i = 0; i < 40; i++) {
    const res = await app.inject({
      url: `/api/places?unit=fr:com:${10000 + i}`,
      remoteAddress: "10.2.0.1",
    });
    assert.equal(res.statusCode, 200, `miss ${i + 1}: ${res.body}`);
  }
});

test("/api/health?details=1 on staging", async () => {
  const res = await app.inject({ url: "/api/health?details=1" });
  assert.ok(res.json().details.memoryMb.rss > 0);
});

import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { installSelecting } from "../testing/adminFakes";
import { FakeDb, fakeEnv, installFakes, SUPABASE_URL, type Row } from "../testing/fakes";

// The public reads go through the service role and say themselves what the
// public key's policies say: a published audition, an online one only once
// its witness validated a testimony and with its validated testimonies only,
// never a draft's. They send named columns: no author, edit time or
// placement bookkeeping, and never an email or a token.

const cacheDir = await mkdtemp(join(tmpdir(), "ac-public-audition-"));
fakeEnv(cacheDir);
const db = new FakeDb();
const restoreFakes = installFakes({ db });
const restoreSelecting = installSelecting(db, SUPABASE_URL);

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const AUTHOR = "00000000-0000-4000-8000-0000000000a1";
const IN_PERSON = id(1);
const DRAFT = id(2);
const ONLINE_PENDING = id(3);
const ONLINE_VALIDATED = id(4);

const bookkeeping = {
  created_by: AUTHOR,
  updated_at: "2026-11-02T10:00:00+00:00",
  place_unit: "fr:com:69266",
  place_path: ["FR", "fr:reg:84", "fr:dep:69", "fr:com:69266"],
  locality_id: null,
  lieu_key: "Rue Racine, Villeurbanne",
  place_precision: "address",
  place_candidates: null,
  placed_location: "Rue Racine, Villeurbanne",
  placed_rules: "r1",
  geo_release: "g1",
  place_stale: false,
  lieu_id: "l:0123456789abcdef",
};
const audition = (rowId: string, extra: Row): Row => ({
  id: rowId,
  title: `Audition ${rowId.slice(-1)}`,
  date: "2026-11-01",
  location: "Rue Racine, Villeurbanne",
  content: "",
  status: "published",
  audition_en_ligne: false,
  citycode: "69266",
  place: null,
  lat: 45.769,
  lng: 4.88,
  created_at: "2026-11-01T09:00:00+00:00",
  ...bookkeeping,
  ...extra,
});
let n = 100;
const testimony = (auditionId: string | null, status: string | null): Row => ({
  id: id(n++),
  audition_id: auditionId,
  person_name: "Camille",
  person_info: null,
  content: "Ce que j'ai dit.",
  topics: null,
  email: status ? "temoin@example.test" : null,
  verification_status: status,
  verification_token: status ? "11111111-1111-4111-8111-111111111111" : null,
  verification_issued_at: status ? "2026-11-01T09:00:00+00:00" : null,
  verification_emailed_at: status ? "2026-11-01T09:00:00+00:00" : null,
  verified_at: status === "verified" ? "2026-11-02T09:00:00+00:00" : null,
  created_by: AUTHOR,
  consent_certified_by: AUTHOR,
  consent_certified_at: "2026-11-01T09:00:00+00:00",
  created_at: `2026-11-01T09:0${n % 10}:00+00:00`,
});

db.tables.auditions = [
  audition(IN_PERSON, {}),
  audition(DRAFT, { status: "draft" }),
  audition(ONLINE_PENDING, { audition_en_ligne: true, location: "Mairie de Bron (69)" }),
  audition(ONLINE_VALIDATED, { audition_en_ligne: true, location: "Mairie de Lyon (69)" }),
];
db.tables.testimonies = [
  testimony(IN_PERSON, null),
  testimony(IN_PERSON, "pending"),
  testimony(IN_PERSON, "verified"),
  testimony(DRAFT, null),
  testimony(ONLINE_PENDING, "pending"),
  testimony(ONLINE_VALIDATED, "verified"),
  testimony(ONLINE_VALIDATED, "pending"),
  testimony(null, "verified"),
];
// The counts view, as the database keeps it: published auditions only.
db.tables.audition_testimony_counts = db.tables.auditions
  .filter((a) => a.status === "published")
  .map((a) => {
    const of = db.tables.testimonies.filter((t) => t.audition_id === a.id);
    return {
      audition_id: a.id,
      total_count: of.length,
      verified_count: of.filter((t) => t.verification_status === "verified").length,
    };
  });

/** What the public key's policies let a visitor read: the answer the API must match. */
const visibleTestimony = (t: Row) => {
  const a = db.tables.auditions.find((x) => x.id === t.audition_id);
  return (
    !!a &&
    a.status === "published" &&
    (!a.audition_en_ligne || t.verification_status === "verified")
  );
};
const visibleAudition = (a: Row) =>
  a.status === "published" &&
  (!a.audition_en_ligne ||
    db.tables.testimonies.some(
      (t) => t.audition_id === a.id && t.verification_status === "verified",
    ));

const PUBLIC_AUDITION = [
  "audition_en_ligne",
  "citycode",
  "content",
  "created_at",
  "date",
  "id",
  "lat",
  "lng",
  "location",
  "place",
  "status",
  "title",
];
const PUBLIC_TESTIMONY = [
  "content",
  "created_at",
  "id",
  "person_info",
  "person_name",
  "topics",
  "verification_status",
];

let app: FastifyInstance;
before(async () => {
  const { buildServer } = await import("../server");
  app = buildServer();
  await app.ready();
});
after(async () => {
  await app.close();
  restoreSelecting();
  restoreFakes();
  await rm(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const get = (url: string) => app.inject({ method: "GET", url });
const sortedKeys = (o: object) => Object.keys(o).sort();

test("each audition's public page: what the public key reads, in named columns", async () => {
  for (const a of db.tables.auditions) {
    const res = await get(`/api/auditions/${a.id}`);
    if (!visibleAudition(a)) {
      assert.equal(res.statusCode, 404, String(a.id));
      continue;
    }
    assert.equal(res.statusCode, 200, String(a.id));
    const body = res.json();
    const { testimonies, ...rest } = body;
    assert.deepEqual(sortedKeys(rest), PUBLIC_AUDITION);
    for (const k of PUBLIC_AUDITION) assert.deepEqual(rest[k], a[k], k);
    const expected = db.tables.testimonies.filter(
      (t) => t.audition_id === a.id && visibleTestimony(t),
    );
    assert.deepEqual(testimonies.map((t: Row) => t.id).sort(), expected.map((t) => t.id).sort());
    for (const t of testimonies) assert.deepEqual(sortedKeys(t), PUBLIC_TESTIMONY);
    assert.ok(!res.body.includes("@example.test"));
    assert.ok(!res.body.includes(AUTHOR));
  }
});

test("the published list: the visible auditions, each in named columns with its count", async () => {
  const res = await get("/api/auditions");
  assert.equal(res.statusCode, 200);
  const list = res.json();
  assert.deepEqual(
    list.map((a: Row) => a.id).sort(),
    db.tables.auditions
      .filter(visibleAudition)
      .map((a) => a.id)
      .sort(),
  );
  for (const a of list) {
    assert.deepEqual(sortedKeys(a), [...PUBLIC_AUDITION, "testimony_count"].sort());
    assert.equal(
      a.testimony_count,
      db.tables.testimonies.filter((t) => t.audition_id === a.id && visibleTestimony(t)).length,
    );
  }
  assert.ok(!res.body.includes(AUTHOR));
  // The map still reads where each is stored (its own answer carries none of it).
  const map = await get("/api/map");
  assert.equal(map.statusCode, 200);
  assert.ok(!map.body.includes(AUTHOR));
});

test("the corpus: the visible testimonies only, with their audition", async () => {
  const res = await get("/api/testimonies");
  assert.equal(res.statusCode, 200);
  const list = res.json();
  assert.deepEqual(
    list.map((t: Row) => t.id).sort(),
    db.tables.testimonies
      .filter(visibleTestimony)
      .map((t) => t.id)
      .sort(),
  );
  for (const t of list) {
    assert.deepEqual(sortedKeys(t), [...PUBLIC_TESTIMONY, "audition"].sort());
    assert.deepEqual(sortedKeys(t.audition), ["date", "id", "location", "title"]);
  }
  assert.ok(!res.body.includes("@example.test"));
  assert.ok(!res.body.includes(AUTHOR));
});

test("the public reads are the service role's", async () => {
  db.requests = [];
  const { invalidatePublicCaches } = await import("../lib/publicCache");
  invalidatePublicCaches();
  await get(`/api/auditions/${IN_PERSON}`);
  await get("/api/auditions");
  await get("/api/testimonies");
  const reads = db.requests.filter((r) => /\/(auditions|testimonies)$/.test(r.url.pathname));
  assert.ok(reads.length > 0);
  assert.ok(reads.every((r) => r.apikey === "service"));
});

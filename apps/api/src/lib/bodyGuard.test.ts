import { strict as assert } from "node:assert";
import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { AUDITION_TESTIMONIES_MAX, TESTIMONY_CONTENT_MAX } from "@ac/shared";
import { FakeBan, FakeDb, FakeGeoApi, fakeEnv, fakeToken, installFakes } from "../testing/fakes";
import {
  DEFAULT_BODY_LIMIT,
  JSON_MAX_DEPTH,
  JSON_MAX_TOKENS,
  ROUTE_BODY_LIMITS,
  jsonShapeProblem,
} from "./bodyGuard";

// What a request body may weigh and how its JSON may be shaped: each route's
// limit lets the largest body its schema accepts through and refuses the
// next size up with a 413; a body nested or fragmented past the bounds is a
// 400 before it is parsed.

const HOOK_KEY = Buffer.from("k".repeat(32));
const cacheDir = await mkdtemp(join(tmpdir(), "ac-body-guard-"));
fakeEnv(cacheDir, { SEND_EMAIL_HOOK_SECRET: `v1,whsec_${HOOK_KEY.toString("base64")}` });
const db = new FakeDb();
const ban = new FakeBan();
const geo = new FakeGeoApi();
const restore = installFakes({ db, ban, geo });

geo.communes = {
  "69266": {
    code: "69266",
    nom: "Villeurbanne",
    departement: { code: "69", nom: "Rhône" },
    region: { code: "84", nom: "Auvergne-Rhône-Alpes" },
    centre: [45.7707, 4.8846],
    mairie: [45.7667, 4.8796],
  },
};
const PLACE = { kind: "ban", citycode: "69266", lat: 45.769, lng: 4.88, type: "street" };

const ADMIN = "00000000-0000-4000-8000-0000000000bb";
db.users = { [ADMIN]: { email: "admin@example.test" } };
db.tables.user_roles = [{ user_id: ADMIN, role: "admin" }];
db.tables.testimonies = [];
db.rpcs.insert_audit_log = () => null;
// The edit's read of one testimony by its id: none is known.
db.rpcs.admin_testimonies = () => null;

let app: FastifyInstance;
before(async () => {
  const { buildServer } = await import("../server");
  app = buildServer();
  await app.ready();
});
after(async () => {
  await app.close();
  restore();
  await rm(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const asAdmin = { authorization: `Bearer ${fakeToken(ADMIN)}` };
const json = { "content-type": "application/json" };
/** A JSON body of exactly `bytes` bytes: `fields` and a filler string. */
function sized(bytes: number, fields: object = {}): string {
  const empty = JSON.stringify({ ...fields, filler: "" });
  return JSON.stringify({ ...fields, filler: "x".repeat(bytes - Buffer.byteLength(empty)) });
}
const send = (method: "POST" | "PATCH", url: string, payload: string, headers: object = {}) =>
  app.inject({ method, url, payload, headers: { ...json, ...headers } });

// ---- The shape of a JSON body ---------------------------------------------------

const bytes = (text: string) => Buffer.from(text);

test("nesting: 32 levels pass, the 33rd is refused", () => {
  const nested = (depth: number) => "[".repeat(depth) + "]".repeat(depth);
  assert.equal(jsonShapeProblem(bytes(nested(JSON_MAX_DEPTH))), null);
  assert.match(jsonShapeProblem(bytes(nested(JSON_MAX_DEPTH + 1))) ?? "", /imbriqué/);
  // Objects and arrays count alike.
  const mixed = '{"a":['.repeat(17) + "]}".repeat(17);
  assert.match(jsonShapeProblem(bytes(mixed)) ?? "", /imbriqué/);
  // Never closed: refused at the same depth, without reading the megabyte.
  assert.match(jsonShapeProblem(bytes("[".repeat(1024 * 1024))) ?? "", /imbriqué/);
});

test("fragmenting: 20,000 structural characters pass, one more is refused", () => {
  // "[" + n × "0," … "]": two brackets and the commas.
  const list = (items: number) => `[${Array(items).fill("0").join(",")}]`;
  assert.equal(jsonShapeProblem(bytes(list(JSON_MAX_TOKENS - 1))), null);
  assert.match(jsonShapeProblem(bytes(list(JSON_MAX_TOKENS))) ?? "", /fragmenté/);
  const empties = `[${Array(8000).fill("[]").join(",")}]`;
  assert.match(jsonShapeProblem(bytes(empties)) ?? "", /fragmenté/);
});

test("what a string holds is not structure", () => {
  const text = "[{,:}]".repeat(10_000);
  assert.equal(jsonShapeProblem(bytes(JSON.stringify({ content: text }))), null);
  // An escaped quote does not end the string; an escaped backslash before the quote does not hide its end.
  assert.equal(jsonShapeProblem(bytes(JSON.stringify({ a: `"${"[".repeat(100)}` }))), null);
  const deep = JSON.stringify({ a: "\\" }) + "[".repeat(JSON_MAX_DEPTH + 1);
  assert.match(jsonShapeProblem(bytes(deep)) ?? "", /imbriqué/);
  // Multi-byte text is read as bytes: no part of a character is a bracket.
  assert.equal(jsonShapeProblem(bytes(JSON.stringify({ a: "é€😀「」".repeat(1000) }))), null);
});

test("a nested or fragmented body is a 400 on every route, before it is parsed", async () => {
  const token = "11111111-2222-4333-8444-555555555555";
  const deep = `{"action":"reject","x":${"[".repeat(30_000)}${"]".repeat(30_000)}}`;
  const wide = `{"action":"reject","x":[${Array(7000).fill("[]").join(",")}]}`;
  for (const [name, body] of [
    ["deep", deep],
    ["wide", wide],
  ] as const) {
    const open = await send("POST", `/api/verify/${token}`, body);
    assert.equal(open.statusCode, 400, name);
    assert.match(open.json().message, /^Corps de requête refusé/, name);
    const admin = await send("POST", "/api/auditions", body, asAdmin);
    assert.equal(admin.statusCode, 400, name);
    assert.match(admin.json().message, /^Corps de requête refusé/, name);
  }
  // A body within the bounds that is not JSON is the parser's 400, as before.
  const broken = await send("POST", `/api/verify/${token}`, '{"action":');
  assert.equal(broken.statusCode, 400);
  assert.equal(broken.json().code, "FST_ERR_CTP_INVALID_JSON_BODY");
});

// ---- Each route's limit ----------------------------------------------------------

test("the default: 16 KiB, and a 413 past it", async () => {
  const url = `/api/admin/registrations/${ADMIN}`;
  const within = await send("POST", url, sized(DEFAULT_BODY_LIMIT), asAdmin);
  // Read, then refused for what it asks (an admin is no super admin).
  assert.equal(within.statusCode, 403);
  const over = await send("POST", url, sized(DEFAULT_BODY_LIMIT + 1), asAdmin);
  assert.equal(over.statusCode, 413);
});

test("an audition with 200 testimonies of 5,000 characters is created; past 1.5 MiB is a 413", async () => {
  const testimonies = Array.from({ length: AUDITION_TESTIMONIES_MAX }, (_, i) => ({
    person_name: `Témoin ${i + 1}`,
    person_info: "Habitante du quartier, 42 ans",
    content: "é".repeat(2000) + "a".repeat(3000),
    email: "",
    topics: ["Logement", "Transports", "Santé", "Éducation", "Emploi", "Sécurité"],
  }));
  const body = JSON.stringify({
    title: "Audition",
    date: "2026-05-01",
    location: "12 rue de la Paix, Villeurbanne",
    place: PLACE,
    content: "é".repeat(20_000),
    testimonies,
    consent_certified: true,
  });
  const limit = ROUTE_BODY_LIMITS["POST /api/auditions"];
  assert.ok(Buffer.byteLength(body) > 1024 * 1024 && Buffer.byteLength(body) < limit);
  assert.equal(jsonShapeProblem(bytes(body)), null);
  const res = await send("POST", "/api/auditions", body, asAdmin);
  assert.equal(res.statusCode, 201, res.body.slice(0, 300));
  assert.equal(db.tables.testimonies.length, AUDITION_TESTIMONIES_MAX);

  const over = await send("POST", "/api/auditions", sized(limit + 1), asAdmin);
  assert.equal(over.statusCode, 413);
});

test("an audition's edit: 100,000 three-byte characters of text pass; past 512 KiB is a 413", async () => {
  const id = String(db.tables.auditions[0].id);
  const content = "€".repeat(100_000);
  const res = await send("PATCH", `/api/auditions/${id}`, JSON.stringify({ content }), asAdmin);
  assert.equal(res.statusCode, 200, res.body.slice(0, 300));
  assert.equal(db.tables.auditions[0].content, content);
  const limit = ROUTE_BODY_LIMITS["PATCH /api/auditions/:id"];
  const over = await send("PATCH", `/api/auditions/${id}`, sized(limit + 1), asAdmin);
  assert.equal(over.statusCode, 413);
});

test("a testimony: the longest text, in three-byte characters, is read on creation and edit; past 128 KiB is a 413", async () => {
  const audition_id = String(db.tables.auditions[0].id);
  const longest = {
    person_name: "é".repeat(200),
    person_info: "é".repeat(500),
    content: "€".repeat(TESTIMONY_CONTENT_MAX),
    topics: Array(16).fill("Démocratie locale"),
  };
  const created = await send(
    "POST",
    "/api/testimonies",
    JSON.stringify({ ...longest, audition_id, consent_certified: true }),
    asAdmin,
  );
  assert.equal(created.statusCode, 201, created.body.slice(0, 300));
  // An edit of that size is read and accepted by its schema: it gets as far as looking its testimony up.
  const id = "99999999-2222-4333-8444-555555555555";
  const edited = await send("PATCH", `/api/testimonies/${id}`, JSON.stringify(longest), asAdmin);
  assert.equal(edited.statusCode, 404, edited.body.slice(0, 300));
  assert.equal(edited.json().message, "Témoignage introuvable ou accès refusé");
  for (const [method, url, route] of [
    ["POST", "/api/testimonies", "/api/testimonies"],
    ["PATCH", `/api/testimonies/${id}`, "/api/testimonies/:id"],
  ] as const) {
    const limit = ROUTE_BODY_LIMITS[`${method} ${route}`];
    assert.equal((await send(method, url, sized(limit + 1), asAdmin)).statusCode, 413, method);
  }
});

test("the two public writes keep their own limits: 32 KiB for the form, 64 KiB for a witness's link", async () => {
  const form = (size: number) =>
    send("POST", "/api/online-testimonies", sized(size), { "x-forwarded-for": "10.8.0.1" });
  assert.notEqual((await form(32 * 1024)).statusCode, 413);
  assert.equal((await form(32 * 1024 + 1)).statusCode, 413);
  const link = (size: number) =>
    send("POST", "/api/verify/11111111-2222-4333-8444-555555555555", sized(size));
  assert.equal((await link(64 * 1024)).statusCode, 400);
  assert.equal((await link(64 * 1024 + 1)).statusCode, 413);
});

test("Supabase Auth's hook: a profile of 16 kB is taken, read as sent; past 64 KiB is a 413", async () => {
  const hook = (body: string) => {
    const id = "msg_1";
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = createHmac("sha256", HOOK_KEY).update(`${id}.${timestamp}.${body}`).digest();
    return send("POST", "/api/hooks/send-email", body, {
      "webhook-id": id,
      "webhook-timestamp": timestamp,
      "webhook-signature": `v1,${signature.toString("base64")}`,
    });
  };
  // Signed and read whole; it names no email to send: refused for that alone.
  const profile = { user: { id: ADMIN, user_metadata: { bio: "b".repeat(16_000) } } };
  const taken = await hook(JSON.stringify(profile));
  assert.equal(taken.statusCode, 400);
  assert.equal(taken.json().error.message, "Requête invalide");
  // The hook's text is not parsed here: the bounds on JSON shapes are not its concern.
  const nested = await hook(`{"x":${"[".repeat(100)}${"]".repeat(100)}}`);
  assert.equal(nested.json().error.message, "Requête invalide");
  const over = await hook(sized(ROUTE_BODY_LIMITS["POST /api/hooks/send-email"] + 1));
  assert.equal(over.statusCode, 413);
});

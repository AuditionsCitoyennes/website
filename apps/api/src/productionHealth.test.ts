import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import { FakeDb, PROXY_SECRET, fakeEnv, installFakes } from "./testing/fakes";

// In production: /api/health tells a visitor that it is up and nothing more
// (the version is for a deploy check, which carries the proxy's secret), and
// the whole-table reads of before the place reads are not served.

const cacheDir = await mkdtemp(join(tmpdir(), "ac-production-health-"));
fakeEnv(cacheDir, { APP_ENV: "production", APP_VERSION: "0123abc" });
const db = new FakeDb();
const restore = installFakes({ db });

const AUDITION = "11111111-2222-4333-8444-555555555555";
db.rpcs.place_counts_many = (args) =>
  (args.p_units as string[]).map((unit) => ({ unit, complete: true, units: [], lieux: [] }));
db.rpcs.place_facets = () => ({ themes: [], dates: null });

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

/** As the site's proxy forwards a visitor's request. */
const viaSite = { "x-proxy-secret": PROXY_SECRET, "x-visitor-ip": "203.0.113.7" };

test("/api/health in production: a visitor is told it is up, nothing else", async () => {
  for (const url of ["/api/health", "/health", "/api/health?details=1", "/health?details=1"]) {
    for (const headers of [{}, viaSite, { "x-proxy-secret": "not-the-secret" }]) {
      const res = await app.inject({ url, headers });
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.json(), { status: "ok" }, url);
    }
  }
});

test("a deploy check, with the proxy's secret and no visitor address, reads the version", async () => {
  const res = await app.inject({ url: "/health", headers: { "x-proxy-secret": PROXY_SECRET } });
  assert.deepEqual(res.json(), { status: "ok", serviceRole: true, version: "0123abc" });
});

test("the whole-table reads answer 404 in production, to the site's proxy too", async () => {
  for (const path of ["/api/auditions", "/api/testimonies", "/api/map"]) {
    for (const url of [path, `${path}/`, `${path}?source=geocoder`]) {
      for (const method of ["GET", "HEAD"] as const) {
        const res = await app.inject({ method, url, headers: viaSite });
        assert.equal(res.statusCode, 404, `${method} ${url}`);
      }
    }
    // The API's own address answers nobody but the proxy, as for every route.
    assert.equal((await app.inject({ url: path })).statusCode, 403, path);
  }
  assert.deepEqual(
    db.requests.filter((r) => !r.url.pathname.startsWith("/rest/v1/rpc/")),
    [],
    "no table was read",
  );
});

test("what the site reads is still served: the places, an audition by its id", async () => {
  for (const url of ["/api/places?unit=world&depth=2", "/api/places/facets"]) {
    const res = await app.inject({ url, headers: viaSite });
    assert.equal(res.statusCode, 200, `${url}: ${res.body.slice(0, 200)}`);
  }
  // An audition by its id is its own route's to answer: here, that it knows none.
  const detail = await app.inject({ url: `/api/auditions/${AUDITION}`, headers: viaSite });
  assert.equal(detail.json().message, "Audition introuvable");
  // The writes on the same paths are the admin's, as everywhere.
  const write = await app.inject({ method: "POST", url: "/api/auditions", headers: viaSite });
  assert.equal(write.statusCode, 401);
});

test("the boot prewarm reads no whole table in production", async () => {
  db.requests = [];
  const { prewarmPublicCaches } = await import("./prewarm");
  const warnings: unknown[] = [];
  await prewarmPublicCaches({
    warn: (...args: unknown[]) => warnings.push(args),
  } as unknown as FastifyBaseLogger);
  assert.deepEqual(warnings, []);
  assert.ok(db.requests.every((r) => r.url.pathname.startsWith("/rest/v1/rpc/place_")));
});

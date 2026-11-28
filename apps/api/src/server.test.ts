import { strict as assert } from "node:assert";
import { connect, type Socket } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { gzipSync } from "node:zlib";
import { after, before, test } from "node:test";
import type { FastifyInstance, FastifyRequest } from "fastify";

// What the server does around every route: what a failing request answers (a
// 4xx and a deliberate 503 keep their wording; a plain 500 — an upstream's
// raw error text, an unmapped exception — is answered with a generic line
// and the request's id, the detail staying in the log), the headers of every
// answer, what the log says of a route, and what is refused from a request's
// first line: an overlong URL, a visitor's requests past the limit.

Object.assign(process.env, {
  APP_ENV: "local",
  EMAIL_MODE: "log",
  SUPABASE_URL: "http://supabase.test",
  SUPABASE_ANON_KEY: "anon",
  LOG_LEVEL: "fatal",
});

const realFetch = globalThis.fetch;
globalThis.fetch = (async () => Response.json([])) as typeof fetch;

const PG_TEXT = 'new row violates row-level security policy for table "testimonies"';

/** What the handler of /t/slow waits for. */
let answerSlow: (value: { ok: boolean }) => void = () => {};
const slow = new Promise<{ ok: boolean }>((resolve) => (answerSlow = resolve));

let app: FastifyInstance;
before(async () => {
  const { buildServer } = await import("./server");
  app = buildServer();
  app.get("/t/throws", async () => {
    throw new Error(PG_TEXT);
  });
  app.get("/t/pg", async (_req, reply) => reply.internalServerError(PG_TEXT));
  app.get("/t/gone", async (_req, reply) => reply.notFound("Témoignage introuvable"));
  app.get("/t/closed", async (_req, reply) =>
    reply.serviceUnavailable("Le dépôt de témoignages en ligne n'est pas disponible."),
  );
  // Registered as the API's own routes are: after the plugins, compression among them.
  app.register(async (routes) => {
    routes.get("/t/big", async () => ({ padding: "x".repeat(4096) }));
  });
  app.get("/t/slow", () => slow);
  app.get("/t/kept", async (_req, reply) =>
    reply.header("Cache-Control", "public, max-age=60").send({ ok: true }),
  );
  await app.ready();
});
after(async () => {
  await app.close();
  globalThis.fetch = realFetch;
});

test("an unmapped exception: 500, generic message with the request id, no detail", async () => {
  const res = await app.inject({ method: "GET", url: "/t/throws" });
  assert.equal(res.statusCode, 500);
  const body = res.json();
  assert.equal(body.statusCode, 500);
  assert.match(body.message, /^Une erreur est survenue \(référence : .+\)\.$/);
  assert.ok(!res.body.includes("row-level"), "the upstream text must not reach the client");
});

test("internalServerError(upstream text): the text stays server-side", async () => {
  const res = await app.inject({ method: "GET", url: "/t/pg" });
  assert.equal(res.statusCode, 500);
  assert.ok(!res.body.includes("row-level"));
  assert.match(res.json().message, /référence/);
});

test("a 4xx keeps its wording and shape", async () => {
  const res = await app.inject({ method: "GET", url: "/t/gone" });
  assert.equal(res.statusCode, 404);
  assert.deepEqual(res.json(), {
    statusCode: 404,
    error: "Not Found",
    message: "Témoignage introuvable",
  });
});

test("a deliberate 503 keeps its wording", async () => {
  const res = await app.inject({ method: "GET", url: "/t/closed" });
  assert.equal(res.statusCode, 503);
  assert.equal(res.json().message, "Le dépôt de témoignages en ligne n'est pas disponible.");
});

test("a cross-origin page can read Retry-After (the map's tree waits as told)", async () => {
  const res = await app.inject({
    method: "GET",
    url: "/t/gone",
    headers: { origin: "http://localhost:5173" },
  });
  assert.equal(res.headers["access-control-allow-origin"], "http://localhost:5173");
  assert.match(String(res.headers["access-control-expose-headers"]), /\bRetry-After\b/);
});

test("an unknown route is a plain 404", async () => {
  const res = await app.inject({ method: "GET", url: "/t/nowhere" });
  assert.equal(res.statusCode, 404);
  assert.equal(res.json().error, "Not Found");
});

test("the plateau relief is the page's: /api/dem answers 404", async () => {
  for (const [method, url] of [
    ["POST", "/api/dem"],
    ["GET", "/api/dem/x/1/0/0"],
  ] as const) {
    const res = await app.inject({ method, url });
    assert.equal(res.statusCode, 404, `${method} ${url}`);
  }
});

const TOKEN = "11111111-2222-4333-8444-555555555555";

test("a body past its route's limit is a 413, not a 500", async () => {
  const res = await app.inject({
    method: "POST",
    url: `/api/verify/${TOKEN}`,
    headers: { "content-type": "application/json" },
    payload: JSON.stringify({ action: "reject", padding: "x".repeat(64 * 1024) }),
    remoteAddress: "10.9.0.1",
  });
  assert.equal(res.statusCode, 413);
});

test("a request's id is the server's own: an X-Request-Id header is not taken", async () => {
  const res = await app.inject({
    method: "GET",
    url: "/t/throws",
    headers: { "x-request-id": "chosen-by-the-client" },
  });
  assert.equal(res.statusCode, 500);
  assert.match(res.json().message, /^Une erreur est survenue \(référence : req-[a-z0-9]+\)\.$/);
  assert.ok(!res.body.includes("chosen-by-the-client"));
});

test("every answer says nosniff, and no-store unless its route set a rule", async () => {
  for (const url of ["/t/gone", "/t/throws", "/t/nowhere", "/api/health", `/api/verify/${TOKEN}`]) {
    const res = await app.inject({ method: "GET", url, remoteAddress: "10.9.0.2" });
    assert.equal(res.headers["x-content-type-options"], "nosniff", url);
    assert.equal(res.headers["cache-control"], "no-store", url);
  }
  const kept = await app.inject({ method: "GET", url: "/t/kept" });
  assert.equal(kept.headers["cache-control"], "public, max-age=60");
  assert.equal(kept.headers["x-content-type-options"], "nosniff");
});

test("answers are gzipped or sent as they are: no other encoding is computed", async () => {
  const gzip = await app.inject({ url: "/t/big", headers: { "accept-encoding": "gzip, br" } });
  assert.equal(gzip.headers["content-encoding"], "gzip");
  for (const encoding of ["br", "deflate", "zstd", "br, deflate, zstd"]) {
    const res = await app.inject({ url: "/t/big", headers: { "accept-encoding": encoding } });
    assert.equal(res.statusCode, 200, encoding);
    assert.equal(res.headers["content-encoding"], undefined, encoding);
    assert.equal(res.json().padding.length, 4096, encoding);
  }
});

test("a compressed request body is not inflated: it is not JSON", async () => {
  const res = await app.inject({
    method: "POST",
    url: `/api/verify/${TOKEN}`,
    headers: { "content-type": "application/json", "content-encoding": "gzip" },
    payload: gzipSync(JSON.stringify({ action: "reject" })),
    remoteAddress: "10.9.0.3",
  });
  assert.equal(res.statusCode, 400);
});

test("a URL over 8,192 characters is a 414; a place read's 7,000 are not", async () => {
  const long = await app.inject({ url: `/api/places?q=${"a".repeat(8192)}` });
  assert.equal(long.statusCode, 414);
  assert.equal(long.json().code, "uri_too_long");
  const read = await app.inject({ url: `/api/health?x=${"a".repeat(7000)}` });
  assert.equal(read.statusCode, 200);
});

test("the log names a route by its pattern; an unmatched path loses its query and its long segments", async () => {
  const { loggedRoute } = await import("./server");
  const req = (url: string, pattern?: string) =>
    ({ is404: !pattern, url, routeOptions: { url: pattern } }) as unknown as FastifyRequest;
  assert.equal(
    loggedRoute(req(`/api/verify/${TOKEN}?utm=x`, "/api/verify/:token")),
    "/api/verify/:token",
  );
  assert.equal(loggedRoute(req(`/api/verify/${TOKEN}/`)), "(no route) /api/verify/…/");
  assert.equal(loggedRoute(req(`/api/Verify/${TOKEN}/x`)), "(no route) /api/Verify/…/x");
  assert.equal(loggedRoute(req("/api/nope?token=secret&email=a%40b.fr")), "(no route) /api/nope");
  assert.equal(loggedRoute(req("/api/nope%0a%7B%22level%22%3A50%7D")), "(no route) /api/…");
  const long = loggedRoute(req(`/${"a/".repeat(4000)}`));
  assert.equal(long.length, "(no route) ".length + 120);
});

test("a witness's link: 30 requests a minute per visitor, then 429 with Retry-After", async () => {
  const ask = (remoteAddress: string, method: "GET" | "POST" = "GET") =>
    app.inject({ method, url: `/api/verify/${TOKEN}`, remoteAddress, payload: undefined });
  for (let i = 0; i < 30; i++) {
    const res = await ask("10.9.1.1", i % 2 ? "POST" : "GET");
    assert.notEqual(res.statusCode, 429, `request ${i + 1}`);
  }
  const refused = await ask("10.9.1.1");
  assert.equal(refused.statusCode, 429);
  assert.equal(refused.json().code, "too_many_requests");
  const wait = Number(refused.headers["retry-after"]);
  assert.ok(wait >= 1 && wait <= 60, `Retry-After ${wait}`);
  // Another visitor is not counted with the first.
  assert.notEqual((await ask("10.9.1.2")).statusCode, 429);
});

test("an audition by its id: 120 requests a minute per visitor; its testimony pages are not counted with it", async () => {
  const url = "/api/auditions/11111111-2222-4333-8444-555555555555";
  for (let i = 0; i < 120; i++) {
    const res = await app.inject({ url, remoteAddress: "10.9.2.1" });
    assert.notEqual(res.statusCode, 429, `request ${i + 1}`);
  }
  assert.equal((await app.inject({ url, remoteAddress: "10.9.2.1" })).statusCode, 429);
  assert.equal(
    (await app.inject({ method: "HEAD", url, remoteAddress: "10.9.2.1" })).statusCode,
    429,
  );
  const pages = await app.inject({ url: `${url}/testimonies`, remoteAddress: "10.9.2.1" });
  assert.notEqual(pages.statusCode, 429);
});

test("a socket's time running out: a request still being worked on is kept, an idle or answered one is closed", async () => {
  await app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.address() as { port: number };
  const accepted: Socket[] = [];
  app.server.on("connection", (socket) => accepted.push(socket));
  const client = connect(port, "127.0.0.1");
  let received = "";
  let closed = false;
  client.on("data", (chunk) => (received += chunk));
  client.on("close", () => (closed = true));
  client.write("GET /t/slow HTTP/1.1\r\nHost: api.test\r\n\r\n");
  await sleep(100);

  // Nothing sent yet, the handler at work: the socket's time running out changes nothing.
  app.server.emit("timeout", accepted[0]);
  await sleep(50);
  assert.equal(closed, false);
  answerSlow({ ok: true });
  await sleep(100);
  assert.match(received, /^HTTP\/1\.1 200/);
  assert.match(received, /\{"ok":true\}$/);

  // Answered: the same socket, with nothing more to do, is closed when its time runs out.
  app.server.emit("timeout", accepted[0]);
  await sleep(100);
  assert.equal(closed, true);
});

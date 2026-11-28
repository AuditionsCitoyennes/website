import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { after, afterEach, before, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { FakeDb, PROXY_SECRET, fakeEnv, fakeToken, installFakes } from "../testing/fakes";

// The write gate, over real sockets: a write is answered from its headers
// alone unless it is open to everyone or carries the session of an account
// that may write, and the writes in flight are bounded per visitor and in
// all, the open routes apart from the signed-in ones.

const cacheDir = await mkdtemp(join(tmpdir(), "ac-write-gate-"));
// With the proxy's secret, a request says which visitor it comes from.
fakeEnv(cacheDir, { PROXY_SECRET });
const db = new FakeDb();
const restore = installFakes({ db });
// After the environment is set: the module reads the configuration.
const { OPEN_WRITES_MAX, VISITOR_WRITES_MAX, WritePool } = await import("./writeGate");

const ADMIN = "00000000-0000-4000-8000-0000000000bb";
const PENDING = "00000000-0000-4000-8000-0000000000cc";
db.users = { [ADMIN]: { email: "admin@example.test" }, [PENDING]: { email: "p@example.test" } };
db.tables.user_roles = [{ user_id: ADMIN, role: "admin" }];
db.tables.testimonies = [];

let app: FastifyInstance;
let port = 0;
before(async () => {
  const { buildServer } = await import("../server");
  app = buildServer();
  await app.listen({ port: 0, host: "127.0.0.1" });
  port = (app.server.address() as { port: number }).port;
});
after(async () => {
  await app.close();
  restore();
  await rm(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const MIB = 1024 * 1024;
const LINK = "/api/verify/11111111-2222-4333-8444-555555555555";
const sockets: Socket[] = [];
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  // The server sees the sockets close and gives their places back.
  await sleep(50);
});

interface Answer {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/**
 * Sends a request's head announcing `announced` bytes of body and only
 * `sent` of them: the answer, if one comes while the rest is withheld.
 */
function write(
  method: string,
  path: string,
  opts: { visitor?: string; bearer?: string; announced?: number; sent?: string } = {},
): Promise<Answer> {
  const { visitor = "10.6.0.1", bearer, announced = MIB, sent = "" } = opts;
  const socket = connect(port, "127.0.0.1");
  sockets.push(socket);
  const head = [
    `${method} ${path} HTTP/1.1`,
    "Host: api.test",
    ...(announced > 0 ? ["Content-Type: application/json"] : []),
    `Content-Length: ${announced}`,
    `X-Proxy-Secret: ${PROXY_SECRET}`,
    `X-Visitor-IP: ${visitor}`,
    ...(bearer ? [`Authorization: Bearer ${bearer}`] : []),
  ];
  socket.write(`${head.join("\r\n")}\r\n\r\n${sent}`);
  return new Promise((resolve, reject) => {
    let text = "";
    socket.on("data", (chunk) => {
      text += chunk.toString("utf8");
      const end = text.indexOf("\r\n\r\n");
      if (end < 0) return;
      const [status, ...lines] = text.slice(0, end).split("\r\n");
      const headers = Object.fromEntries(
        lines.map((l) => [l.slice(0, l.indexOf(":")).toLowerCase(), l.slice(l.indexOf(":") + 2)]),
      );
      resolve({ status: Number(status.split(" ")[1]), headers, body: text.slice(end + 4) });
    });
    socket.on("error", reject);
  });
}

/** A write whose body never finishes: it holds its place. Resolves once the server has it. */
async function hold(path: string, opts: { visitor?: string; bearer?: string } = {}) {
  void write("POST", path, { ...opts, announced: 1000, sent: '{"action":' }).catch(() => {});
  await sleep(30);
}

/** Whether nothing came back within `ms`: the request is being read. */
const pending = (answer: Promise<Answer>, ms = 150) =>
  Promise.race([answer.then(() => false), sleep(ms).then(() => true)]);

// ---- Places ---------------------------------------------------------------------

test("a pool gives places up to its size and up to each visitor's share, and takes them back once", () => {
  const pool = new WritePool(3, 2);
  const a1 = pool.take("a");
  const a2 = pool.take("a");
  assert.ok(a1 && a2);
  assert.equal(pool.take("a"), null, "the visitor's share");
  const b1 = pool.take("b");
  assert.ok(b1);
  assert.equal(pool.take("c"), null, "the pool's size");
  a1();
  a1();
  assert.equal(pool.size, 2, "given back once, however often it is said");
  assert.ok(pool.take("c"));
  assert.ok(!pool.take("b"));
});

// ---- Answered from the headers ------------------------------------------------------

test("a write nobody may send is answered before a byte of its megabyte is sent", async () => {
  const cases: [string, string, { bearer?: string }, number, string | undefined][] = [
    ["no session", "/api/auditions", {}, 401, "not_signed_in"],
    ["a made-up bearer", "/api/auditions", { bearer: "aaa.bbb.ccc" }, 401, "invalid_session"],
    [
      "an account without a role",
      "/api/auditions",
      { bearer: fakeToken(PENDING) },
      403,
      "forbidden",
    ],
    ["no session, an admin's route", "/api/admin/registrations/x", {}, 401, "not_signed_in"],
    ["no session, a testimony", "/api/testimonies", {}, 401, "not_signed_in"],
    ["no such route", "/api/dem", {}, 404, undefined],
    ["no such route, signed in", "/api/nowhere", { bearer: fakeToken(ADMIN) }, 404, undefined],
  ];
  for (const [what, path, opts, status, code] of cases) {
    const res = await write("POST", path, opts);
    assert.equal(res.status, status, what);
    assert.equal(JSON.parse(res.body).code, code, what);
  }
  for (const method of ["PUT", "PATCH", "DELETE"]) {
    const res = await write(method, "/api/auditions/11111111-2222-4333-8444-555555555555");
    assert.equal(res.status, method === "PUT" ? 404 : 401, method);
  }
});

test("an admin's write and the three open ones are read", async () => {
  assert.ok(await pending(write("POST", "/api/auditions", { bearer: fakeToken(ADMIN) })));
  assert.ok(await pending(write("POST", LINK, { visitor: "10.6.1.1", announced: 1000 })));
  assert.ok(
    await pending(
      write("POST", "/api/online-testimonies", { visitor: "10.6.1.2", announced: 1000 }),
    ),
  );
  // Sent whole, each is answered by its own route.
  const body = JSON.stringify({ action: "reject" });
  const link = await write("POST", LINK, {
    visitor: "10.6.1.3",
    announced: body.length,
    sent: body,
  });
  assert.equal(link.status, 404);
  const form = await write("POST", "/api/online-testimonies", {
    visitor: "10.6.1.4",
    announced: 2,
    sent: "{}",
  });
  assert.equal(form.status, 400);
});

test("its own account: any signed-in session, role or not", async () => {
  // Signed in an hour ago: let through by the gate, then asked to sign in again by the route.
  const old = Math.floor(Date.now() / 1000) - 3600;
  const bearer = fakeToken(PENDING, { amr: [{ method: "password", timestamp: old }] });
  const res = await write("DELETE", "/api/me", { bearer, announced: 0 });
  assert.equal(res.status, 401);
  assert.equal(JSON.parse(res.body).code, "recent_sign_in_required");
  assert.equal((await write("DELETE", "/api/me", { announced: 0 })).status, 401);
});

// ---- Writes in flight -----------------------------------------------------------------

test("one visitor holds 4 writes at most: the next is a 503 with Retry-After, other visitors are served", async () => {
  for (let i = 0; i < VISITOR_WRITES_MAX; i++) await hold(LINK, { visitor: "10.6.2.1" });
  const refused = await write("POST", LINK, { visitor: "10.6.2.1" });
  assert.equal(refused.status, 503);
  assert.equal(refused.headers["retry-after"], "1");
  assert.equal(JSON.parse(refused.body).code, "busy");
  // The form shares the visitor's places with the link.
  assert.equal(
    (await write("POST", "/api/online-testimonies", { visitor: "10.6.2.1" })).status,
    503,
  );
  const body = JSON.stringify({ action: "reject" });
  const other = await write("POST", LINK, {
    visitor: "10.6.2.2",
    announced: body.length,
    sent: body,
  });
  assert.equal(other.status, 404);
  // A read is no write.
  const read = await write("GET", LINK, { visitor: "10.6.2.1", announced: 0 });
  assert.equal(read.status, 404);
});

test("places come back when a held write's connection ends", async () => {
  for (let i = 0; i < VISITOR_WRITES_MAX; i++) await hold(LINK, { visitor: "10.6.3.1" });
  assert.equal((await write("POST", LINK, { visitor: "10.6.3.1" })).status, 503);
  for (const socket of sockets.splice(0)) socket.destroy();
  await sleep(50);
  const body = JSON.stringify({ action: "reject" });
  const again = await write("POST", LINK, {
    visitor: "10.6.3.1",
    announced: body.length,
    sent: body,
  });
  assert.equal(again.status, 404);
});

test("16 open writes held by several visitors fill the open routes; an admin's write is still served", async () => {
  for (let i = 0; i < OPEN_WRITES_MAX; i++) {
    await hold(LINK, { visitor: `10.6.4.${1 + Math.floor(i / VISITOR_WRITES_MAX)}` });
  }
  const refused = await write("POST", LINK, { visitor: "10.6.4.99" });
  assert.equal(refused.status, 503);
  assert.equal(
    (await write("POST", "/api/online-testimonies", { visitor: "10.6.4.98" })).status,
    503,
  );

  // Signed-in writes have their own places: read, and answered by the route.
  const body = JSON.stringify({ person_name: "" });
  const admin = await write("POST", "/api/testimonies", {
    visitor: "10.6.4.1",
    bearer: fakeToken(ADMIN),
    announced: body.length,
    sent: body,
  });
  assert.equal(admin.status, 400);
  assert.match(JSON.parse(admin.body).message, /requis|invalid/i);
});

test("a signed-in visitor holds 4 writes at most too", async () => {
  const bearer = fakeToken(ADMIN);
  for (let i = 0; i < VISITOR_WRITES_MAX; i++) {
    await hold("/api/testimonies", { visitor: "10.6.5.1", bearer });
  }
  const refused = await write("POST", "/api/testimonies", { visitor: "10.6.5.1", bearer });
  assert.equal(refused.status, 503);
  // Refused without a session all the same: the places are not asked for.
  assert.equal((await write("POST", "/api/testimonies", { visitor: "10.6.5.1" })).status, 401);
});

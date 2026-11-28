import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { after, afterEach, before, test } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";
import { FakeDb, PROXY_SECRET, fakeEnv, fakeToken, installFakes } from "../testing/fakes";

// The write gate, over real sockets: a write is answered from its headers
// alone unless it is open to everyone or carries the session of an account
// that may write; the writes in flight are bounded per holder and in all,
// each family of routes apart from the others; a small body that does not
// arrive in time is not waited for, and keeps no place from a newer write.

const cacheDir = await mkdtemp(join(tmpdir(), "ac-write-gate-"));
// With the proxy's secret, a request says which visitor it comes from; with
// the hook's, Supabase Auth's hook is a route.
fakeEnv(cacheDir, {
  PROXY_SECRET,
  SEND_EMAIL_HOOK_SECRET: `v1,whsec_${Buffer.from("a test's hook key, 32 bytes long").toString("base64")}`,
});
const db = new FakeDb();
const restore = installFakes({ db });
// After the environment is set: the module reads the configuration.
const { default: writeGate, WRITE_POOLS, WritePool } = await import("./writeGate");

const ADMIN = "00000000-0000-4000-8000-0000000000bb";
const OTHER_ADMIN = "00000000-0000-4000-8000-0000000000bd";
const PENDING = "00000000-0000-4000-8000-0000000000cc";
db.users = {
  [ADMIN]: { email: "admin@example.test" },
  [OTHER_ADMIN]: { email: "other@example.test" },
  [PENDING]: { email: "p@example.test" },
};
db.tables.user_roles = [
  { user_id: ADMIN, role: "admin" },
  { user_id: OTHER_ADMIN, role: "admin" },
];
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
const HOOK = "/api/hooks/send-email";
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
  opts: { visitor?: string; bearer?: string; announced?: number; sent?: string; to?: number } = {},
): Promise<Answer> {
  const { visitor = "10.6.0.1", bearer, announced = MIB, sent = "", to = port } = opts;
  const socket = connect(to, "127.0.0.1");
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

/**
 * A write whose body never finishes: it holds its place. Resolves once the
 * server has it, with the answer it gets if it is ended.
 */
async function hold(path: string, opts: { visitor?: string; bearer?: string; to?: number } = {}) {
  const answer = write("POST", path, { ...opts, announced: 1000, sent: '{"action":' });
  answer.catch(() => {});
  await sleep(30);
  return { answer };
}

/** The n-th of as many visitor addresses as a test needs. */
const visitorNo = (n: number) => `10.7.${Math.floor(n / 250)}.${1 + (n % 250)}`;

/** Holds `count` writes on `path`, `share` per visitor from the n-th on, a few at a time. */
async function holdMany(path: string, count: number, share: number, from = 0) {
  for (let i = 0; i < count; i += 64) {
    await Promise.all(
      Array.from({ length: Math.min(64, count - i) }, (_, j) =>
        hold(path, { visitor: visitorNo(from + Math.floor((i + j) / share)) }),
      ),
    );
  }
}

/** A whole body, sent at once. */
const whole = (body: object) => {
  const sent = JSON.stringify(body);
  return { announced: Buffer.byteLength(sent), sent };
};

/** Whether nothing came back within `ms`: the request is being read. */
const pending = (answer: Promise<Answer>, ms = 150) =>
  Promise.race([answer.then(() => false), sleep(ms).then(() => true)]);

// ---- Places ---------------------------------------------------------------------

test("a pool gives places up to its size and up to each holder's share, and takes them back once", () => {
  const pool = new WritePool(3, 2);
  const a1 = pool.take("a");
  const a2 = pool.take("a");
  assert.ok(a1 && a2);
  assert.equal(pool.take("a"), null, "the holder's share");
  assert.ok(!pool.hasShare("a") && !pool.hasShare("b", "a") && pool.hasShare("b", "c"));
  assert.ok(!pool.full);
  const b1 = pool.take("b");
  assert.ok(b1);
  assert.equal(pool.take("c"), null, "the pool's size");
  assert.ok(pool.full && pool.hasShare("c"), "full, though the newcomer holds nothing");
  a1();
  a1();
  assert.equal(pool.size, 2, "given back once, however often it is said");
  assert.ok(pool.take("c"));
  assert.ok(!pool.take("b"));
});

test("a place held by a visitor and an account counts for both, and is refused when either's share is full", () => {
  const pool = new WritePool(10, 2);
  const first = pool.take("address 1", "account");
  assert.ok(first && pool.take("address 2", "account"));
  assert.equal(
    pool.take("address 3", "account"),
    null,
    "the account's share, from a third address",
  );
  assert.equal(pool.size, 2, "a refused write holds nothing, for its address either");
  assert.ok(pool.take("address 3", "another account"));
  first();
  assert.ok(pool.take("address 3", "account"));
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

test("an admin's write and the open ones are read", async () => {
  assert.ok(await pending(write("POST", "/api/auditions", { bearer: fakeToken(ADMIN) })));
  assert.ok(await pending(write("POST", LINK, { visitor: "10.6.1.1", announced: 1000 })));
  assert.ok(
    await pending(
      write("POST", "/api/online-testimonies", { visitor: "10.6.1.2", announced: 1000 }),
    ),
  );
  assert.ok(await pending(write("POST", HOOK, { visitor: "10.6.1.5", announced: 1000 })));
  // Sent whole, each is answered by its own route.
  const link = await write("POST", LINK, { visitor: "10.6.1.3", ...whole({ action: "reject" }) });
  assert.equal(link.status, 404);
  const form = await write("POST", "/api/online-testimonies", {
    visitor: "10.6.1.4",
    ...whole({}),
  });
  assert.equal(form.status, 400);
  // Unsigned: refused by the hook itself, once read.
  assert.equal((await write("POST", HOOK, { visitor: "10.6.1.6", ...whole({}) })).status, 401);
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

test("a DELETE that announces a body is answered 400 without waiting for it; who may not write is told so first", async () => {
  const id = "11111111-2222-4333-8444-555555555555";
  for (const [path, bearer] of [
    ["/api/me", fakeToken(PENDING)],
    [`/api/auditions/${id}`, fakeToken(ADMIN)],
    [`/api/testimonies/${id}`, fakeToken(ADMIN)],
  ]) {
    const res = await write("DELETE", path, { bearer, announced: 64, sent: "{" });
    assert.equal(res.status, 400, path);
    assert.equal(JSON.parse(res.body).code, "body_not_expected", path);
  }
  assert.equal((await write("DELETE", "/api/me", { announced: 64, sent: "{" })).status, 401);
  const stranger = { bearer: fakeToken(PENDING), announced: 64, sent: "{" };
  assert.equal((await write("DELETE", `/api/auditions/${id}`, stranger)).status, 403);
});

// ---- Writes in flight -----------------------------------------------------------------

const OPEN = WRITE_POOLS.open;
const ADMINS = WRITE_POOLS.admin;

test("one visitor holds 2 open writes at most: the next is a 503 with Retry-After, other visitors are served", async () => {
  for (let i = 0; i < OPEN.share; i++) await hold(LINK, { visitor: "10.6.2.1" });
  const refused = await write("POST", LINK, { visitor: "10.6.2.1" });
  assert.equal(refused.status, 503);
  assert.equal(refused.headers["retry-after"], "1");
  assert.equal(JSON.parse(refused.body).code, "busy");
  // The form shares the visitor's places with the link.
  assert.equal(
    (await write("POST", "/api/online-testimonies", { visitor: "10.6.2.1" })).status,
    503,
  );
  const other = await write("POST", LINK, { visitor: "10.6.2.2", ...whole({ action: "reject" }) });
  assert.equal(other.status, 404);
  // A read is no write.
  const read = await write("GET", LINK, { visitor: "10.6.2.1", announced: 0 });
  assert.equal(read.status, 404);
});

test("places come back when a held write's connection ends", async () => {
  for (let i = 0; i < OPEN.share; i++) await hold(LINK, { visitor: "10.6.3.1" });
  assert.equal((await write("POST", LINK, { visitor: "10.6.3.1" })).status, 503);
  for (const socket of sockets.splice(0)) socket.destroy();
  await sleep(50);
  const again = await write("POST", LINK, { visitor: "10.6.3.1", ...whole({ action: "reject" }) });
  assert.equal(again.status, 404);
});

test("every open place held by a body that does not come: the next visitor is served, and the write that waited longest gives its place up", async () => {
  const first = await hold(LINK, { visitor: "10.6.4.1" });
  await holdMany(LINK, OPEN.max - 1, OPEN.share);
  assert.ok(await pending(first.answer, 50), "held until its place is wanted");

  const link = await write("POST", LINK, { visitor: "10.6.4.99", ...whole({ action: "reject" }) });
  assert.equal(link.status, 404, "read, and answered by its route");
  const displaced = await first.answer;
  assert.equal(displaced.status, 503);
  assert.equal(displaced.headers["retry-after"], "1");
  assert.equal(displaced.headers.connection, "close");
  assert.equal(JSON.parse(displaced.body).code, "busy");

  // And the next, and the form, which shares the link's places.
  const form = await write("POST", "/api/online-testimonies", {
    visitor: "10.6.4.98",
    ...whole({}),
  });
  assert.equal(form.status, 400);
  // The hook has its own places: read, and answered by the route (unsigned).
  assert.equal((await write("POST", HOOK, { visitor: "10.6.4.1", ...whole({}) })).status, 401);
  // So have signed-in writes: read, and answered by the route.
  const admin = await write("POST", "/api/testimonies", {
    visitor: "10.6.4.1",
    bearer: fakeToken(ADMIN),
    ...whole({ person_name: "" }),
  });
  assert.equal(admin.status, 400);
  assert.match(JSON.parse(admin.body).message, /requis|invalid/i);
});

test("every place of the hook held by a body that does not come: Auth's call is served, and so is the link", async () => {
  const HOOKS = WRITE_POOLS.hook;
  await holdMany(HOOK, HOOKS.max, HOOKS.share);
  // Unsigned: refused by the hook itself, once read.
  assert.equal((await write("POST", HOOK, { visitor: "10.6.7.99", ...whole({}) })).status, 401);
  const link = await write("POST", LINK, { visitor: "10.6.7.1", ...whole({ action: "reject" }) });
  assert.equal(link.status, 404);
});

test("a signed-in visitor holds 4 writes at most, and so does one account from several addresses", async () => {
  const bearer = fakeToken(ADMIN);
  for (let i = 0; i < ADMINS.share; i++) {
    await hold("/api/testimonies", { visitor: "10.6.5.1", bearer });
  }
  const refused = await write("POST", "/api/testimonies", { visitor: "10.6.5.1", bearer });
  assert.equal(refused.status, 503);
  // Refused without a session all the same: the places are not asked for.
  assert.equal((await write("POST", "/api/testimonies", { visitor: "10.6.5.1" })).status, 401);
  // The account's share is full wherever it writes from; another admin's is not.
  const elsewhere = { visitor: "10.6.5.2", ...whole({ person_name: "" }) };
  assert.equal((await write("POST", "/api/testimonies", { ...elsewhere, bearer })).status, 503);
  const other = await write("POST", "/api/testimonies", {
    ...elsewhere,
    bearer: fakeToken(OTHER_ADMIN),
  });
  assert.equal(other.status, 400);
});

test("an account without a role holds no place: 32 deletions announcing a body from 8 addresses, and an admin's write is served", async () => {
  const bearer = fakeToken(PENDING, { amr: [] });
  const answers = await Promise.all(
    Array.from({ length: 32 }, (_, i) =>
      write("DELETE", "/api/me", {
        visitor: `10.6.6.${1 + (i % 8)}`,
        bearer,
        announced: 64,
        sent: "{",
      }),
    ),
  );
  assert.deepEqual([...new Set(answers.map((a) => a.status))], [400]);
  const admin = await write("POST", "/api/testimonies", {
    visitor: "10.6.6.1",
    bearer: fakeToken(ADMIN),
    ...whole({ person_name: "" }),
  });
  assert.equal(admin.status, 400);
  assert.match(JSON.parse(admin.body).message, /requis|invalid/i);
});

// ---- A body that does not arrive ------------------------------------------------------

/** The gate alone in front of a form and a hook, with the figures a test names. */
async function gateAlone(figures: Partial<typeof WRITE_POOLS>) {
  const small = Fastify();
  small.register(writeGate, { pools: { ...WRITE_POOLS, ...figures } });
  const route = async (req: { body: unknown }) => {
    // A handler slower than any deadline here: its request arrived whole, it is not cut.
    if ((req.body as { slow?: boolean }).slow) await sleep(300);
    return { read: true };
  };
  small.post("/api/online-testimonies", route);
  small.post(HOOK, route);
  await small.listen({ port: 0, host: "127.0.0.1" });
  return {
    to: (small.server.address() as { port: number }).port,
    close: async () => {
      for (const socket of sockets.splice(0)) socket.destroy();
      await small.close();
    },
  };
}

const FORM = "/api/online-testimonies";

test("a small body has its time to arrive: past it the write is answered 408, its connection closed and its place given back", async () => {
  const { to, close } = await gateAlone({ open: { ...OPEN, bodyMs: 150 } });
  try {
    const started = Date.now();
    const late = await write("POST", FORM, { to, announced: 1000, sent: '{"slow":' });
    assert.equal(late.status, 408);
    assert.equal(late.headers.connection, "close");
    assert.equal(JSON.parse(late.body).code, "body_timeout");
    assert.ok(Date.now() - started >= 140, "not before its time");
    await new Promise((closed) => sockets.at(-1)!.once("close", closed));

    // Every place of the visitor held, then freed by the deadline alone.
    const held = Array.from({ length: OPEN.share }, () =>
      write("POST", FORM, { to, announced: 1000, sent: "{" }),
    );
    await sleep(30);
    assert.equal((await write("POST", FORM, { to, ...whole({}) })).status, 503);
    assert.deepEqual(
      (await Promise.all(held)).map((a) => a.status),
      held.map(() => 408),
    );
    await sleep(30);
    assert.equal((await write("POST", FORM, { to, ...whole({}) })).status, 200);

    const slow = await write("POST", FORM, { to, ...whole({ slow: true }) });
    assert.equal(slow.status, 200);
  } finally {
    await close();
  }
});

test("each family has its own time: the hook's body is given up while the form's is still awaited", async () => {
  const { to, close } = await gateAlone({
    open: { ...OPEN, bodyMs: 2000 },
    hook: { ...WRITE_POOLS.hook, bodyMs: 100 },
  });
  try {
    const form = await hold(FORM, { to });
    const hook = await hold(HOOK, { to });
    assert.equal((await hook.answer).status, 408);
    assert.ok(await pending(form.answer, 100));
  } finally {
    await close();
  }
});

test("a full family takes a place back from an awaited body only: never from a write that arrived whole, never for a visitor whose share is full", async () => {
  const { to, close } = await gateAlone({ open: { max: 2, share: 1, bodyMs: 5000 } });
  try {
    const a = await hold(FORM, { to, visitor: "10.6.8.1" });
    const b = await hold(FORM, { to, visitor: "10.6.8.2" });
    // The first visitor again: its own share is full, nobody gives a place up for it.
    assert.equal(
      (await write("POST", FORM, { to, visitor: "10.6.8.1", ...whole({}) })).status,
      503,
    );
    assert.ok(await pending(a.answer, 50));
    assert.ok(await pending(b.answer, 50));

    // Two others, one after the other: each is read, in the place of the one that waited longest.
    const c = write("POST", FORM, { to, visitor: "10.6.8.3", ...whole({ slow: true }) });
    assert.equal((await a.answer).status, 503);
    assert.ok(await pending(b.answer, 50));
    const d = write("POST", FORM, { to, visitor: "10.6.8.4", ...whole({ slow: true }) });
    assert.equal((await b.answer).status, 503);

    // Both places now hold writes being worked on: a fifth visitor waits its turn.
    const e = await write("POST", FORM, { to, visitor: "10.6.8.5", ...whole({}) });
    assert.equal(e.status, 503);
    assert.equal(e.headers["retry-after"], "1");
    assert.deepEqual([(await c).status, (await d).status], [200, 200]);
    await sleep(30);
    assert.equal(
      (await write("POST", FORM, { to, visitor: "10.6.8.5", ...whole({}) })).status,
      200,
    );
  } finally {
    await close();
  }
});

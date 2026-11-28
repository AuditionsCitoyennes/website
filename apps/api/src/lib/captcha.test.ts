import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { FakeDb, fakeEnv, installFakes } from "../testing/fakes";

// With TURNSTILE_SECRET_KEY set, the public form is read only with a captcha
// token Cloudflare accepts; a visitor has ten checks an hour; and when
// Cloudflare cannot be asked the form says so instead of letting through.

const SECRET = "turnstile-test-secret";
const cacheDir = await mkdtemp(join(tmpdir(), "ac-captcha-"));
fakeEnv(cacheDir, { TURNSTILE_SECRET_KEY: SECRET });
const restoreFakes = installFakes({ db: new FakeDb() });

/** What Cloudflare was asked, and what it answers next. */
let asked: { body: unknown; redirect: RequestInit["redirect"] }[] = [];
let answer: () => Response = () => Response.json({ success: true });

const fakesFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  if (String(input) === "https://challenges.cloudflare.com/turnstile/v0/siteverify") {
    asked.push({ body: JSON.parse(String(init?.body)), redirect: init?.redirect });
    return answer();
  }
  return fakesFetch(input, init);
}) as typeof fetch;

let app: FastifyInstance;
before(async () => {
  const { buildServer } = await import("../server");
  app = buildServer();
  await app.ready();
});
after(async () => {
  await app.close();
  globalThis.fetch = fakesFetch;
  restoreFakes();
  await rm(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});
beforeEach(() => {
  asked = [];
  answer = () => Response.json({ success: true });
});

let visitor = 0;
const submit = (token?: string, remoteAddress = `10.5.0.${++visitor}`) =>
  app.inject({
    method: "POST",
    url: "/api/online-testimonies",
    payload: {},
    remoteAddress,
    headers: token === undefined ? {} : { "x-captcha-token": token },
  });

test("without a token, or with one too long to be one: 403, Cloudflare is not asked", async () => {
  for (const token of [undefined, "", "x".repeat(2049)]) {
    const res = await submit(token);
    assert.equal(res.statusCode, 403);
    assert.equal(res.json().code, "captcha_required");
  }
  assert.deepEqual(asked, []);
});

test("a token Cloudflare accepts: the form is read (and refused here for being empty)", async () => {
  const res = await submit("token-from-the-widget");
  assert.equal(res.statusCode, 400);
  // The secret and the token, nothing about the visitor; a redirect is not followed.
  assert.deepEqual(asked, [
    { body: { secret: SECRET, response: "token-from-the-widget" }, redirect: "error" },
  ]);
});

test("a token Cloudflare refuses: 403", async () => {
  answer = () => Response.json({ success: false, "error-codes": ["timeout-or-duplicate"] });
  const res = await submit("used-twice");
  assert.equal(res.statusCode, 403);
  assert.equal(res.json().code, "captcha_failed");
});

test("Cloudflare not answering, or not saying: 503 with Retry-After, never let through", async () => {
  const outages: (() => Response)[] = [
    () => {
      throw new TypeError("fetch failed");
    },
    () => new Response("upstream error", { status: 500 }),
    () => new Response("<html>", { status: 200 }),
    () => Response.json({ success: "yes" }),
    () => Response.json({ success: false, "error-codes": ["internal-error"] }),
    () => Response.json(null),
  ];
  for (const outage of outages) {
    answer = outage;
    const res = await submit("token");
    assert.equal(res.statusCode, 503);
    assert.equal(res.json().code, "captcha_unavailable");
    assert.equal(res.headers["retry-after"], "30");
  }
});

test("ten checks an hour per visitor, then 429 without asking Cloudflare", async () => {
  const from = "10.5.9.1";
  answer = () => Response.json({ success: false, "error-codes": ["invalid-input-response"] });
  for (let i = 0; i < 10; i++) assert.equal((await submit(`made-up-${i}`, from)).statusCode, 403);
  assert.equal(asked.length, 10);
  const res = await submit("made-up-11", from);
  assert.equal(res.statusCode, 429);
  assert.equal(res.json().code, "too_many_requests");
  assert.ok(Number(res.headers["retry-after"]) > 0);
  assert.equal(asked.length, 10);
  // Requests without a token are refused before they count; another visitor is asked about.
  assert.equal((await submit(undefined, from)).statusCode, 403);
  assert.equal((await submit("made-up", "10.5.9.2")).statusCode, 403);
  assert.equal(asked.length, 11);
});

test("only the public form asks for a captcha", async () => {
  const link = await app.inject({
    method: "POST",
    url: "/api/verify/11111111-2222-4333-8444-555555555555",
    payload: { action: "reject" },
  });
  assert.notEqual(link.statusCode, 403);
  assert.equal((await app.inject({ url: "/api/health" })).statusCode, 200);
  assert.deepEqual(asked, []);
});

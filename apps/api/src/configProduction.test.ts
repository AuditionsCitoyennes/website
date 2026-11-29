import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// What the configuration refuses, and what it settles by default: production
// says where it is and who may call it; the options made for testing never
// meet the live site's database or address; the options that ship off stay
// off until set.

const apiDir = fileURLToPath(new URL("..", import.meta.url));
const LIVE_DATABASE = "https://nnnhefcdanzxsgnaletc.supabase.co";
const HOOK_SECRET = `v1,whsec_${Buffer.from("k".repeat(32)).toString("base64")}`;
/** The local stack's hook secret, as the repository holds it. */
const LOCAL_HOOK_SECRET =
  /\[auth\.hook\.send_email\][^[]*?secrets = "([^"]+)"/.exec(
    readFileSync(new URL("../../../supabase/config.toml", import.meta.url), "utf8"),
  )?.[1] ?? "";

/** A fresh process's view of this environment: what config.ts settles, or its refusal. */
function boot(env: Record<string, string>) {
  const r = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      `const c = await import("./src/config.ts");
       const { REQUIRE_PROXY, WEB_ORIGIN, PUBLIC_APP_URL, ADMIN_MFA, JWT_ALGS } = c.config;
       console.log(JSON.stringify({ REQUIRE_PROXY, WEB_ORIGIN, PUBLIC_APP_URL, ADMIN_MFA, JWT_ALGS,
         captcha: c.config.TURNSTILE_SECRET_KEY.length > 0, emailMode: c.emailMode,
         jwtIssuer: c.jwtIssuer, warnings: c.configWarnings }));`,
    ],
    {
      cwd: apiDir,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "",
        // A local apps/api/.env must not decide.
        DOTENV_CONFIG_PATH: "/nonexistent",
        SUPABASE_URL: "http://supabase.test",
        SUPABASE_ANON_KEY: "anon",
        ...env,
      },
    },
  );
  return {
    status: r.status,
    stderr: r.stderr,
    settled: r.status === 0 ? JSON.parse(r.stdout) : null,
  };
}

const PRODUCTION = {
  APP_ENV: "production",
  WEB_ORIGIN: "https://site.example",
  PUBLIC_APP_URL: "https://site.example",
  PROXY_SECRET: "p".repeat(32),
};

function refused(env: Record<string, string>, why: RegExp) {
  const r = boot(env);
  // Names only: a value may be a secret.
  assert.equal(r.status, 1, `started with ${Object.keys(env).join(", ")}`);
  assert.match(r.stderr, why);
}

test("production with only its database: refused, each missing variable named", () => {
  const bare: Record<string, string>[] = [{}, { APP_ENV: "production" }];
  for (const env of bare) {
    const r = boot(env);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /WEB_ORIGIN is required in production/);
    assert.match(r.stderr, /PUBLIC_APP_URL is required in production/);
    assert.match(r.stderr, /PROXY_SECRET is required in production/);
  }
});

test("production, complete: only the site's proxy is answered and emails leave, by default", () => {
  const { settled, stderr } = boot(PRODUCTION);
  assert.ok(settled, stderr);
  assert.equal(settled.REQUIRE_PROXY, true);
  assert.equal(settled.emailMode, "live");
  assert.equal(settled.WEB_ORIGIN, "https://site.example");
  assert.deepEqual(settled.warnings, []);
  // Said in so many words, the API's own address answers everyone.
  assert.equal(boot({ ...PRODUCTION, REQUIRE_PROXY: "false" }).settled.REQUIRE_PROXY, false);
});

test("outside production the site's address defaults to the local dev server's and the proxy is not required", () => {
  for (const APP_ENV of ["local", "staging"]) {
    const { settled, stderr } = boot({ APP_ENV });
    assert.ok(settled, stderr);
    assert.equal(settled.WEB_ORIGIN, "http://localhost:5173");
    assert.equal(settled.PUBLIC_APP_URL, "http://localhost:5173");
    assert.equal(settled.REQUIRE_PROXY, false);
    assert.equal(settled.emailMode, "log");
  }
  refused({ APP_ENV: "staging", REQUIRE_PROXY: "true" }, /needs PROXY_SECRET/);
});

test("production's site address: https and nothing after the host; http only on this machine", () => {
  for (const name of ["WEB_ORIGIN", "PUBLIC_APP_URL"]) {
    refused({ ...PRODUCTION, [name]: "" }, new RegExp(`${name} is required in production`));
    refused({ ...PRODUCTION, [name]: "http://site.example" }, new RegExp(`${name} must be https`));
    refused({ ...PRODUCTION, [name]: "site.example" }, new RegExp(`${name} must be`));
    for (const value of [
      "https://site.example/",
      "https://site.example/app",
      "https://site.example?x=1",
    ]) {
      refused(
        { ...PRODUCTION, [name]: value },
        new RegExp(`${name} must be the site's origin alone`),
      );
    }
  }
  for (const local of ["http://127.0.0.1:5792", "http://localhost:5173"]) {
    const r = boot({ ...PRODUCTION, WEB_ORIGIN: local, PUBLIC_APP_URL: local });
    assert.ok(r.settled, r.stderr);
  }
});

test("production's emails leave: log and outbox are refused, redirect needs its address", () => {
  refused({ ...PRODUCTION, EMAIL_MODE: "log" }, /EMAIL_MODE=log is refused in production/);
  refused({ ...PRODUCTION, EMAIL_MODE: "outbox" }, /EMAIL_MODE=outbox is refused in production/);
  refused({ ...PRODUCTION, EMAIL_MODE: "redirect" }, /EMAIL_MODE=redirect needs EMAIL_REDIRECT_TO/);
  refused({ ...PRODUCTION, TEST_TOOLS: "true" }, /TEST_TOOLS=true is refused in production/);
  refused({ ...PRODUCTION, PROXY_SECRET: "short" }, /32 characters at least/);
  // The spaces around a secret are not part of it.
  refused(
    { ...PRODUCTION, PROXY_SECRET: " ".repeat(32) },
    /PROXY_SECRET is required in production/,
  );
  refused({ ...PRODUCTION, PROXY_SECRET: ` ${"p".repeat(31)} ` }, /32 characters at least/);
});

test("the options made for testing never meet the live site's database or address, whatever APP_ENV says", () => {
  const live: Record<string, string>[] = [
    { SUPABASE_URL: LIVE_DATABASE },
    { WEB_ORIGIN: "https://auditionscitoyennes.com" },
    { PUBLIC_APP_URL: "https://www.auditionscitoyennes.com" },
    // The same hosts, written as fully qualified names.
    { SUPABASE_URL: `${LIVE_DATABASE}.` },
    { PUBLIC_APP_URL: "https://auditionscitoyennes.com." },
  ];
  for (const where of live) {
    for (const APP_ENV of ["staging", "local"]) {
      const env = { APP_ENV, ...where };
      refused({ ...env, EMAIL_MODE: "outbox" }, /EMAIL_MODE=outbox is refused on the live site/);
      refused({ ...env, TEST_TOOLS: "true" }, /TEST_TOOLS=true is refused on the live site/);
    }
    refused(
      { APP_ENV: "staging", EMAIL_MODE: "log", RATE_LIMITS: "relaxed", ...where },
      /RATE_LIMITS=relaxed is refused on the live site/,
    );
  }
  // Staging's own address and database keep staging's options.
  const staging = boot({
    APP_ENV: "staging",
    EMAIL_MODE: "outbox",
    TEST_TOOLS: "true",
    SUPABASE_SERVICE_ROLE_KEY: "service",
    WEB_ORIGIN: "https://staging.auditionscitoyennes.com",
    PUBLIC_APP_URL: "https://staging.auditionscitoyennes.com",
    SUPABASE_URL: "https://papnqtvugzqtllcwigfi.supabase.co",
  });
  assert.ok(staging.settled, staging.stderr);
});

test("the Send Email hook secret: production takes Supabase's shape only; elsewhere another shape is a warning", () => {
  for (const secret of [
    "v1,whsec_",
    "v1,whsec_c2hvcnQ=",
    "a-plain-string-of-more-than-32-characters",
  ]) {
    refused({ ...PRODUCTION, SEND_EMAIL_HOOK_SECRET: secret }, /SEND_EMAIL_HOOK_SECRET must be/);
    const staging = boot({ APP_ENV: "staging", SEND_EMAIL_HOOK_SECRET: secret });
    assert.ok(staging.settled, staging.stderr);
    assert.equal(staging.settled.warnings.length, 1);
    assert.match(staging.settled.warnings[0], /SEND_EMAIL_HOOK_SECRET must be/);
  }
  const fine = boot({ ...PRODUCTION, SEND_EMAIL_HOOK_SECRET: HOOK_SECRET });
  assert.ok(fine.settled, fine.stderr);
  assert.deepEqual(fine.settled.warnings, []);
});

test("the local stack's hook secret is taken only beside a database on this machine", () => {
  assert.match(LOCAL_HOOK_SECRET, /^v1,whsec_/);
  const hosted = "https://papnqtvugzqtllcwigfi.supabase.co";
  for (const env of [
    { ...PRODUCTION, SUPABASE_URL: hosted },
    { APP_ENV: "staging", SUPABASE_URL: hosted },
    { APP_ENV: "local", SUPABASE_URL: hosted },
  ]) {
    refused(
      { ...env, SEND_EMAIL_HOOK_SECRET: LOCAL_HOOK_SECRET },
      /SEND_EMAIL_HOOK_SECRET is the local stack's/,
    );
  }
  for (const SUPABASE_URL of ["http://127.0.0.1:54321", "http://localhost:54321"]) {
    const local = boot({
      APP_ENV: "local",
      SUPABASE_URL,
      SEND_EMAIL_HOOK_SECRET: LOCAL_HOOK_SECRET,
    });
    assert.ok(local.settled, local.stderr);
    const prodLike = boot({
      ...PRODUCTION,
      SUPABASE_URL,
      SEND_EMAIL_HOOK_SECRET: LOCAL_HOOK_SECRET,
    });
    assert.ok(prodLike.settled, prodLike.stderr);
  }
});

test("the options that ship off: second factor, captcha, token algorithms and issuer", () => {
  const defaults = boot({ APP_ENV: "local" }).settled;
  assert.equal(defaults.ADMIN_MFA, "off");
  assert.equal(defaults.captcha, false);
  assert.deepEqual(defaults.JWT_ALGS, ["ES256", "RS256", "HS256"]);
  assert.equal(defaults.jwtIssuer, "http://supabase.test/auth/v1");

  // A deploy passes every name, set or not: an empty or blank one is the default.
  for (const unset of ["", " "]) {
    const empty = boot({
      APP_ENV: "local",
      ADMIN_MFA: unset,
      JWT_ALGS: unset,
      JWT_ISSUER: unset,
      TURNSTILE_SECRET_KEY: unset,
    });
    assert.deepEqual(empty.settled, defaults);
  }

  const set = boot({
    APP_ENV: "local",
    ADMIN_MFA: "required",
    JWT_ALGS: "ES256, RS256",
    JWT_ISSUER: "https://auth.example/auth/v1",
    TURNSTILE_SECRET_KEY: "turnstile-test-key",
  }).settled;
  assert.equal(set.ADMIN_MFA, "required");
  assert.equal(set.captcha, true);
  assert.deepEqual(set.JWT_ALGS, ["ES256", "RS256"]);
  assert.equal(set.jwtIssuer, "https://auth.example/auth/v1");

  refused({ APP_ENV: "local", ADMIN_MFA: "yes" }, /ADMIN_MFA/);
  refused({ APP_ENV: "local", JWT_ALGS: "none" }, /JWT_ALGS/);
  refused({ APP_ENV: "local", JWT_ALGS: "ES256,HS512" }, /JWT_ALGS/);
  refused({ APP_ENV: "local", JWT_ISSUER: "not a url" }, /JWT_ISSUER/);
});

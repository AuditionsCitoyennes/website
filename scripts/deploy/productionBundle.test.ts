import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { bundleProblems, TOOL_CHUNKS, type BuiltFile } from "./productionBundle";

const SUPABASE = "https://made-up-project.supabase.co";
const STYLE = "mapbox://styles/made-up/style";

/** A production build in small: the page, a script, the headers and robots.txt. */
function build(changes: Record<string, string> = {}): BuiltFile[] {
  const files: Record<string, string> = {
    "index.html": '<!doctype html><div id="app"></div><script src="/assets/index-Ab12Cd34.js">',
    "assets/index-Ab12Cd34.js": `const u="${SUPABASE}",s="${STYLE}",d="http://localhost:9999";`,
    "assets/index-Ef56Gh78.css": "body{margin:0}",
    _headers: [
      "/assets/*",
      "  Cache-Control: public, max-age=31536000, immutable",
      "/*",
      "  X-Content-Type-Options: nosniff",
      "/verifier/*",
      "  X-Robots-Tag: noindex",
      "/admin",
      "  X-Robots-Tag: noindex",
    ].join("\n"),
    "robots.txt": "User-agent: *\nDisallow: /admin\nDisallow: /api/\n",
    ...changes,
  };
  return Object.entries(files).map(([path, text]) => ({ path, text }));
}

const expected = [
  { name: "VITE_SUPABASE_URL", value: SUPABASE },
  { name: "VITE_MAPBOX_STYLE", value: STYLE },
];

test("a production build: nothing found, the library's own local default included", () => {
  assert.deepEqual(bundleProblems(build(), expected), []);
});

test("the testing tools' text, wherever it is", () => {
  for (const marker of ["Emails de test", "Options de test", "/api/outbox", "__acPerf"]) {
    const problems = bundleProblems(build({ "assets/Map-Zz99Yy88.js": `x("${marker}")` }));
    assert.deepEqual(problems, [`assets/Map-Zz99Yy88.js: testing-tool text "${marker}"`]);
  }
});

test("a chunk only the testing tools or the Analyses emit, by its name", () => {
  for (const chunk of [
    "OutboxLauncher",
    "DevOptionsMenu",
    "ScopeAnalysisOverlay",
    "outlinesProbe",
  ]) {
    for (const file of [`assets/${chunk}-Q1w2E3r4.js`, `assets/${chunk}-Q1w2E3r4.css`]) {
      const problems = bundleProblems(build({ [file]: "a{}" }));
      assert.equal(problems.length, 1, file);
      assert.match(problems[0], new RegExp(`^${file}: a chunk of the testing tools`));
    }
  }
  // A name that only begins the same way is another component.
  assert.deepEqual(bundleProblems(build({ "assets/OutboxLauncherless-Q1w2E3r4.js": "" })), []);
});

test("staging's and the previews' addresses, and an API container's own", () => {
  for (const host of [
    "https://staging.auditionscitoyennes.com",
    "https://papnqtvugzqtllcwigfi.supabase.co",
    "https://pr-12-auditions-staging.someone.workers.dev",
    "https://production1a2b-auditions-api.functions.fnc.fr-par.scw.cloud",
  ]) {
    const problems = bundleProblems(build({ "assets/api-Aa11Bb22.js": `fetch("${host}/x")` }));
    assert.equal(problems.length, 1, host);
    assert.match(problems[0], /^assets\/api-Aa11Bb22\.js: another site's address/);
  }
});

test("a developer's machine: the API's and Supabase's local addresses", () => {
  const problems = bundleProblems(
    build({
      "assets/client-Cc33Dd44.js":
        'a="http://localhost:3000";b="http://127.0.0.1:54321";c="//[::1]:5173";d="http://localhost:3000"',
    }),
  );
  assert.deepEqual(problems, [
    "assets/client-Cc33Dd44.js: a local address (http://localhost:3000)",
    "assets/client-Cc33Dd44.js: a local address (http://127.0.0.1:54321)",
    "assets/client-Cc33Dd44.js: a local address (//[::1]:5173)",
  ]);
});

test("the whole site kept out of search engines: a page's noindex, a site-wide header, robots.txt", () => {
  assert.deepEqual(
    bundleProblems(build({ "index.html": '<meta name="robots" content="noindex">' })),
    ['index.html: "noindex", which keeps pages out of search engines'],
  );
  const siteWide = ["/*", "  X-Content-Type-Options: nosniff", "  X-Robots-Tag: noindex, nofollow"];
  for (const headers of [siteWide, ["/", "  x-robots-tag: none"]]) {
    assert.deepEqual(bundleProblems(build({ _headers: headers.join("\n") })), [
      "_headers: an X-Robots-Tag on every page, which keeps the site out of search engines",
    ]);
  }
  for (const meta of [
    '<meta name="robots" content="none">',
    "<meta content=none name=googlebot>",
  ]) {
    assert.deepEqual(bundleProblems(build({ "index.html": meta })), [
      'index.html: a robots meta tag "none", which keeps pages out of search engines',
    ]);
  }
  assert.deepEqual(
    bundleProblems(build({ "index.html": '<meta name="robots" content="index, follow">' })),
    [],
  );
  assert.deepEqual(bundleProblems(build({ "robots.txt": "User-agent: *\nDisallow: /\n" })), [
    "robots.txt: `Disallow: /`, which turns every search engine away",
  ]);
  // A comment that says the word is no header.
  assert.deepEqual(bundleProblems(build({ _headers: "# noindex on staging\n/*\n  A: b" })), []);
});

test("every tool chunk the check knows is a file apps/web loads on demand, under that name", () => {
  const src = fileURLToPath(new URL("../../apps/web/src", import.meta.url));
  const sources = readdirSync(src, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(?:ts|vue)$/.test(entry.name))
    .map((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8"))
    .join("\n");
  for (const chunk of TOOL_CHUNKS) {
    // A chunk is named after the file a dynamic import() loads: renamed or
    // imported statically, it no longer comes out under this name.
    assert.match(
      sources,
      new RegExp(`import\\(\\s*["'][^"']*/${chunk}(?:\\.vue|\\.ts)?["']\\s*\\)`),
      chunk,
    );
  }
});

test("a secret key: Supabase's, or a legacy token of the service role, in a file or a setting", () => {
  const secret = `sb_secret_${"Q".repeat(31)}`;
  const token = (role: string) =>
    [
      Buffer.from('{"alg":"HS256","typ":"JWT"}').toString("base64url"),
      Buffer.from(JSON.stringify({ iss: "supabase", role })).toString("base64url"),
      "c2lnbmF0dXJl",
    ].join(".");
  for (const key of [secret, token("service_role")]) {
    const problems = bundleProblems(build({ "assets/env-Aa11Bb22.js": `k="${key}"` }));
    assert.equal(problems.length, 1, key);
    assert.match(
      problems[0],
      /^assets\/env-Aa11Bb22\.js: a secret key \((sb_secret_…|a service_role token)\)$/,
    );
    assert.ok(!problems[0].includes(key));
    const named = bundleProblems(build({ "index.html": `<div id="app"></div>${key}` }), [
      { name: "VITE_SUPABASE_PUBLISHABLE_KEY", value: key },
    ]);
    assert.ok(
      named.includes(
        "VITE_SUPABASE_PUBLISHABLE_KEY is a secret key: a build holds public values only",
      ),
    );
    assert.ok(!named.join("\n").includes(key));
  }
  // supabase-js holds the prefix itself, to tell keys apart; the public key's token is no secret.
  assert.deepEqual(
    bundleProblems(
      build({ "assets/supabase-Cc33Dd44.js": `e.startsWith("sb_secret_");a="${token("anon")}"` }),
    ),
    [],
  );
});

test("a setting the build should hold: named when it is empty or absent, its value never shown", () => {
  const problems = bundleProblems(build(), [
    { name: "VITE_SUPABASE_URL", value: SUPABASE },
    { name: "VITE_MAPBOX_TOKEN", value: "" },
    { name: "VITE_SUPABASE_PUBLISHABLE_KEY", value: "sb_publishable_not-in-the-build" },
  ]);
  assert.deepEqual(problems, [
    "VITE_MAPBOX_TOKEN is empty: the build has no value for it",
    "VITE_SUPABASE_PUBLISHABLE_KEY: its value is in no script and no page of the build",
  ]);
});

test("a build without its page", () => {
  const files = build().filter((f) => f.path !== "index.html");
  assert.deepEqual(bundleProblems(files), ["no index.html"]);
});

test("the command: reads a directory's text files, one error line each, exit 1", () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-bundle-test-"));
  try {
    mkdirSync(join(dir, "assets"));
    writeFileSync(join(dir, "index.html"), '<div id="app"></div>');
    writeFileSync(join(dir, "assets", "index-Aa11Bb22.js"), `u="${SUPABASE}"`);
    // Not text: not read, whatever bytes it holds.
    writeFileSync(join(dir, "assets", "font-Cc33Dd44.woff2"), "Emails de test");
    const script = fileURLToPath(new URL("./productionBundle.ts", import.meta.url));
    const run = (env: Record<string, string>) =>
      spawnSync(
        process.execPath,
        ["--import", "tsx", script, dir, "--expect", "VITE_SUPABASE_URL"],
        { encoding: "utf8", env: { ...process.env, ...env } },
      );
    const clean = run({ VITE_SUPABASE_URL: SUPABASE });
    assert.equal(clean.status, 0, clean.stdout + clean.stderr);
    assert.match(clean.stdout, /2 text files read/);

    writeFileSync(join(dir, "assets", "OutboxLauncher-Ee55Ff66.js"), 'x("Emails de test")');
    const tools = run({ VITE_SUPABASE_URL: "https://elsewhere.supabase.co" });
    assert.equal(tools.status, 1);
    assert.deepEqual(tools.stdout.trim().split("\n"), [
      "::error::production build: assets/OutboxLauncher-Ee55Ff66.js: a chunk of the testing tools or the Analyses (OutboxLauncher)",
      '::error::production build: assets/OutboxLauncher-Ee55Ff66.js: testing-tool text "Emails de test"',
      "::error::production build: VITE_SUPABASE_URL: its value is in no script and no page of the build",
    ]);
    assert.ok(!tools.stdout.includes("elsewhere"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// scripts/deploy/checkStagingSite.sh against a stand-in `curl` on PATH, which
// answers from a list of paths: a good site passes, a bad one fails with a line
// that says why, and what a site answers never reaches the log or the summary
// but as the plain value it is asked for. No network.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./checkStagingSite.sh", import.meta.url));
const BUILD = "o20261101-2";
const URL_ = "https://pr-12-auditions-staging.example.workers.dev";

const tmp = mkdtempSync(join(tmpdir(), "ac-check-site-test-"));
after(() => rmSync(tmp, { recursive: true, force: true }));
let cases = 0;

interface Answer {
  status?: number;
  headers?: Record<string, string>;
  body?: string;
}
type Site = Record<string, Answer>;

const app = '<!doctype html><div id="app"></div>';
const outlines = `/map-data/outlines/${BUILD}`;
const json = {
  "Content-Type": "application/json",
  "Cache-Control": "public, max-age=31536000, immutable",
};
const health = (change: object = {}) => ({
  body: JSON.stringify({
    ip: "203.0.113.7",
    version: "c".repeat(40),
    serviceRole: true,
    ...change,
  }),
});

// What a good site answers to the pass. "anonymous /…": asked without it.
const good = (): Site => ({
  "/": { body: app },
  "/temoignages": { body: app },
  "/cdn-cgi/trace": { body: "fl=1\nip=203.0.113.7\nts=1\n" },
  "/api/health": health(),
  "/api/places/facets": { body: '{"themes":[]}' },
  [`${outlines}/root.json`]: {
    headers: { ...json, "Content-Encoding": "br" },
    body: JSON.stringify({ v: 1, build: BUILD }),
  },
  [`${outlines}/k/fr_dep_69.json`]: { headers: json, body: "{}" },
  [`${outlines}/k/fr_dep_62.json`]: { headers: json, body: "{  }" },
  [`${outlines}/k/fr_dep_zz.json`]: { headers: { "Content-Type": "text/html" }, body: app },
  "anonymous /": { status: 302 },
  "anonymous /api/health": { status: 302 },
});

const CURL = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const of = (flag) => { const i = args.indexOf(flag); return i < 0 ? undefined : args[i + 1]; };
const url = args[args.length - 1];
const pass = args.some((a) => a.startsWith("@") && fs.readFileSync(a.slice(1), "utf8").includes("CF-Access"));
fs.appendFileSync(process.env.CURL_LOG, (pass ? "pass " : "none ") + args.join(" ") + "\\n");
const site = JSON.parse(fs.readFileSync(process.env.SITE, "utf8"));
const path = url.slice(process.env.URL.length);
const a = site[(pass ? "" : "anonymous ") + path] ?? (pass ? { status: 404 } : { status: 302 });
const status = a.status ?? 200;
const body = a.body ?? "";
const head = "HTTP/2 " + status + " \\r\\n" +
  Object.entries(a.headers ?? {}).map(([k, v]) => k + ": " + v + "\\r\\n").join("") + "\\r\\n";
let out = "";
const dump = of("-D");
if (dump === "-") out += head; else if (dump) fs.writeFileSync(dump, head);
const failed = args.some((x) => /^-s?Sf$|^-sSf$/.test(x)) && status >= 400;
if (!failed) {
  const file = of("-o");
  if (file) fs.writeFileSync(file, body); else out += body;
}
const w = of("-w");
if (w) out += w.replace("%{http_code}", String(status)).replace("%{size_download}", String(body.length)).replace("\\\\n", "\\n");
fs.writeSync(1, out);
if (failed) { console.error("curl: (22) The requested URL returned error: " + status); process.exit(22); }
`;

function check(site: Site, env: Record<string, string> = {}) {
  const dir = join(tmp, `case-${++cases}`);
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const shim = (name: string, text: string) => {
    writeFileSync(join(bin, name), text);
    chmodSync(join(bin, name), 0o755);
  };
  shim("curl", CURL);
  shim("sleep", "#!/bin/sh\n");
  writeFileSync(join(dir, "site.json"), JSON.stringify(site));
  const r = spawnSync("bash", [SCRIPT], {
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      SITE: join(dir, "site.json"),
      CURL_LOG: join(dir, "curl.log"),
      RUNNER_TEMP: dir,
      GITHUB_STEP_SUMMARY: join(dir, "summary"),
      GITHUB_OUTPUT: join(dir, "output"),
      TITLE: "Preview deployed",
      URL: URL_,
      COMMIT: "d".repeat(40),
      BUILD,
      LARGEST: "k/fr_dep_62.json",
      ACCESS_ID: "an-id",
      ACCESS_SECRET: "the-pass",
      ...env,
    },
    encoding: "utf8",
  });
  const read = (name: string) =>
    existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : "";
  return { status: r.status, log: r.stdout, stderr: r.stderr, summary: read("summary"), read };
}

function fails(site: Site, why: string, env: Record<string, string> = {}) {
  const r = check(site, env);
  assert.notEqual(r.status, 0, `expected a failure: ${r.log}`);
  assert.ok(r.log.includes("::error::"), r.log + r.stderr);
  assert.ok(r.log.includes(why), `"${why}" not in: ${r.log}`);
}

test("a good site: the summary says what it serves", () => {
  const r = check(good());
  assert.equal(r.status, 0, r.log + r.stderr);
  for (const line of [
    "### Preview deployed",
    `| URL | ${URL_} |`,
    `| Commit | \`${"d".repeat(40)}\` |`,
    `| API version | \`${"c".repeat(40)}\` |`,
    "| Visitor's address, as Cloudflare and the API see it | `203.0.113.7` |",
    `### Outline build \`${BUILD}\` on the site`,
    "| `root.json` | 200 | application/json | public, max-age=31536000, immutable | br | 29 | 29 | 1.00x |",
    "| `k/fr_dep_62.json` | 200 | application/json | public, max-age=31536000, immutable |  | 4 | 4 | 1.00x |",
    "| navigate | 200 | text/html |  |",
  ]) {
    assert.ok(r.summary.split("\n").includes(line), `"${line}" not in: ${r.summary}`);
  }
  assert.equal(r.read("output"), "");
});

test("the pass is on no command line, and no redirect is followed", () => {
  const log = check(good()).read("curl.log");
  assert.ok(!log.includes("the-pass") && !log.includes("an-id"), log);
  assert.ok(!/ (-L|--location)/.test(log), log);
  assert.equal(log.split("\n").filter((line) => line.startsWith("none ")).length, 2, log);
});

test("no pass: the gate's sign-in page stops the check", () => {
  fails({ ...good(), "anonymous /": { status: 302 } }, "behind the gate", { ACCESS_ID: "" });
  fails({ ...good(), "/": { status: 403 } }, "behind the gate");
});

test("the gate does not cover the page, or the API", () => {
  fails({ ...good(), "anonymous /": { body: app } }, "answers 200 without the gate's pass");
  fails({ ...good(), "anonymous /api/health": health() }, "/api/health answers 200 without");
});

test("not the app's page, not the API's answers", () => {
  fails({ ...good(), "/temoignages": { body: "<p>" } }, "/temoignages is not the app's page");
  fails({ ...good(), "/api/health": { body: app } }, "/api/health is not the API's answer");
  fails({ ...good(), "/api/health": health({ serviceRole: false }) }, "no service role key");
  fails({ ...good(), "/api/places/facets": { body: "[]" } }, "/api/places/facets is not");
});

test("the visitor's address lost on the way", () => {
  fails({ ...good(), "/api/health": health({ ip: "10.0.0.1" }) }, "the API sees 10.0.0.1");
  fails({ ...good(), "/cdn-cgi/trace": { body: app }, "/api/health": health({ ip: "" }) }, "lost");
});

test("the outline build not served, or not that one", () => {
  const root = `${outlines}/root.json`;
  fails({ ...good(), [root]: { body: app } }, "not served");
  fails({ ...good(), [root]: { status: 404 } }, "not served");
  fails({ ...good(), [root]: { headers: json, body: '{"v":1,"build":"o1"}' } }, "not served");
});

test("settings that are not what they should be", () => {
  fails(good(), "URL is not", { URL: "https://x.example/$(id)" });
  fails(good(), "BUILD is not", { BUILD: "o1`id`" });
  for (const LARGEST of ["", "/x", "a b", "../x", "k/../../x", "k/[1-9].json", "k/x|y"]) {
    fails(good(), "LARGEST is not", { LARGEST });
  }
});

test("what a site answers is shown as the plain value it is asked for", () => {
  const hostile = "\n::error::x\n::add-mask::a\n##[add-path]x | `x` <img src=x> [a](b) $(id)\n";
  const value = `text/html | x\` <img src=x> [a](b) ##[error]x ${"y".repeat(5000)}`;
  const headers = { "Content-Type": value, "Content-Encoding": value, size_download: "9" };
  const root = `${outlines}/root.json`;
  const sites: Site[] = [
    { ...good(), "/": { body: app + hostile.repeat(500) } },
    { ...good(), "/api/health": health({ version: hostile, extra: hostile, details: {} }) },
    { ...good(), "/api/health": health({ ip: hostile }) },
    { ...good(), "/api/health": health({ serviceRole: hostile }) },
    { ...good(), "/api/health": health({ ip: { a: hostile }, version: [hostile] }) },
    { ...good(), "/api/health": { body: JSON.stringify(hostile) } },
    { ...good(), "/api/health": { body: hostile } },
    { ...good(), "/cdn-cgi/trace": { body: `ip=${hostile}ip=${hostile}` } },
    { ...good(), "/api/places/facets": { body: hostile } },
    { ...good(), [root]: { headers: { ...json, "X-Name": value }, body: hostile } },
    { ...good(), [`${outlines}/k/fr_dep_69.json`]: { headers, body: hostile } },
    { ...good(), [`${outlines}/k/fr_dep_62.json`]: { headers, body: hostile } },
    { ...good(), [`${outlines}/k/fr_dep_zz.json`]: { headers, body: hostile } },
  ];
  for (const site of sites) {
    const r = check(site);
    const all = `${r.log}\n${r.stderr}\n${r.summary}`;
    for (const part of ["##[", "<img", "](b)", "$(id)", "add-mask::"]) {
      assert.ok(!all.includes(part), `"${part}" in: ${all}`);
    }
    // The script's own error line, and no other command.
    assert.ok(r.log.split("\n").filter((line) => /^\s*::/.test(line)).length <= 1, r.log);
    assert.ok(
      all.split("\n").every((line) => line.length < 800),
      "a very long line",
    );
    assert.equal(r.read("output"), "");
    // A table's cells are the script's own.
    for (const row of r.summary.split("\n").filter((line) => line.startsWith("| `"))) {
      assert.equal(row.split("|").length, 10, row);
    }
  }
});

// scripts/deploy/checkProductionSite.sh against a stand-in `curl` on PATH: a
// zone whose records are proxied or DNS only, the previous site (200 and its
// page on every path) behind the grey ones, this Worker behind the proxied
// ones that have a route. Each phase is told as it is: prepared, live, undone.
// No network.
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

const SCRIPT = fileURLToPath(new URL("./checkProductionSite.sh", import.meta.url));
const BUILD = "o20261101-2";
const COMMIT = "c".repeat(40);
const OLDER = "d".repeat(40);
const NEXT = "next.example.org";
const WWW = "www.example.org";
const BARE = "example.org";
const EDGE = "staging.example.org";
const EDGE_IP = "192.0.2.1";

const tmp = mkdtempSync(join(tmpdir(), "ac-check-production-test-"));
after(() => rmSync(tmp, { recursive: true, force: true }));
let cases = 0;

interface Answer {
  status?: number;
  headers?: Record<string, string>;
  body?: string;
  location?: string;
}
/** A host's answers by path; "*" for any other; `null` for no answer (a TLS failure). */
type Host = Record<string, Answer> | null;

interface Zone {
  /** What visitors reach, by host: the record as it is. */
  dns: Record<string, Host>;
  /** What Cloudflare's edge answers for a host, asked at its address. */
  edge: Record<string, Host>;
}

const page = '<!doctype html><div id="app"></div>';
const previousPage = '<!doctype html><div id="root"></div>';
const json = { "Content-Type": "application/json" };

/** This Worker, at `origin`, serving `commit`. */
const worker = (origin: string, commit = COMMIT): Record<string, Answer> => ({
  "*": { body: page },
  "/version.json": { headers: json, body: JSON.stringify({ commit }) },
  "/cdn-cgi/trace": { body: `fl=1\nh=${origin.slice(8)}\nip=203.0.113.7\n` },
  "/robots.txt": { headers: { "Content-Type": "text/plain" }, body: "User-agent: *\nAllow: /\n" },
  "/api/health": { headers: json, body: '{"status":"ok"}' },
  "/api/places/facets": {
    headers: { ...json, "access-control-allow-origin": origin },
    body: '{"themes":[]}',
  },
  "/api/outbox": { status: 404, body: "{}" },
  [`/map-data/outlines/${BUILD}/root.json`]: {
    headers: json,
    body: JSON.stringify({ v: 1, build: BUILD }),
  },
  "http:/": { status: 301, location: `${origin}/` },
});
/** The previous site: its page, 200, on every path. */
const previous = (): Record<string, Answer> => ({
  "*": { headers: { "x-vercel-id": "cdg1::x" }, body: previousPage },
});
/** The previous site through Cloudflare's proxy: a record turned with no route behind it. */
const proxiedPrevious = (host: string): Record<string, Answer> => ({
  ...previous(),
  "/cdn-cgi/trace": { body: `h=${host}\n` },
});
const redirect = (status = 301, headers: Record<string, string> = {}): Record<string, Answer> => ({
  "*": { status, headers, location: `https://${WWW}/temoignages?from=deploy` },
});

/** The rehearsal: `next` proxied and routed, the public names grey. */
const rehearsal = (): Zone => ({
  dns: {
    [NEXT]: worker(`https://${NEXT}`),
    [WWW]: previous(),
    [BARE]: redirect(307, { "x-vercel-id": "cdg1::x" }),
    [EDGE]: { "*": { status: 302 } },
  },
  edge: { [WWW]: worker(`https://${NEXT}`), [BARE]: redirect() },
});
/** Before it: `next` grey too. A name the previous host does not know gets no certificate. */
const prepared = (): Zone => {
  const zone = rehearsal();
  zone.edge[NEXT] = zone.dns[NEXT];
  zone.dns[NEXT] = null;
  return zone;
};
/** After the switch: the public names orange. */
const live = (): Zone => {
  const zone = rehearsal();
  zone.dns[WWW] = worker(`https://${WWW}`);
  zone.dns[BARE] = redirect();
  return zone;
};
const PUBLIC = { PUBLIC: "true", ORIGIN: `https://${WWW}` };

const CURL = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const of = (flag) => { const i = args.indexOf(flag); return i < 0 ? undefined : args[i + 1]; };
const url = new URL(args[args.length - 1]);
fs.appendFileSync(process.env.CURL_LOG, args.join(" ") + "\\n");
const zone = JSON.parse(fs.readFileSync(process.env.ZONE, "utf8"));
const resolve = of("--resolve");
let host;
if (resolve) {
  if (resolve !== url.host + ":443:${EDGE_IP}") { console.error("unexpected --resolve " + resolve); process.exit(6); }
  host = zone.edge[url.host];
} else host = zone.dns[url.host];
const w = of("-w") ?? "";
const write = (status, location) => fs.writeSync(1, w
  .replace("%{http_code}", status).replace("%{redirect_url}", location).replace("%{remote_ip}", host ? "${EDGE_IP}" : ""));
if (!host) { write("000", ""); process.exit(35); }
const key = (url.protocol === "http:" ? "http:" : "") + url.pathname;
const a = host[key] ?? host["*"] ?? { status: 404 };
const status = a.status ?? 200;
const body = a.body ?? "";
const dump = of("-D");
if (dump) fs.writeFileSync(dump, "HTTP/2 " + status + " \\r\\n" +
  Object.entries(a.headers ?? {}).map(([k, v]) => k + ": " + v + "\\r\\n").join("") + "\\r\\n");
const failed = args.some((x) => /^-s?S?f$/.test(x)) && status >= 400;
if (!failed && body) {
  const file = of("-o");
  if (file) fs.writeFileSync(file, body); else fs.writeSync(1, body);
}
write(String(status), a.location ?? "");
if (failed) process.exit(22);
`;

function run(command: string, zone: Zone, env: Record<string, string> = {}) {
  const dir = join(tmp, `case-${++cases}`);
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const shim = (name: string, text: string) => {
    writeFileSync(join(bin, name), text);
    chmodSync(join(bin, name), 0o755);
  };
  shim("curl", CURL);
  shim("sleep", "#!/bin/sh\n");
  writeFileSync(join(dir, "zone.json"), JSON.stringify(zone));
  writeFileSync(join(dir, "index.html"), page);
  const r = spawnSync("bash", [SCRIPT, command], {
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      ZONE: join(dir, "zone.json"),
      CURL_LOG: join(dir, "curl.log"),
      RUNNER_TEMP: dir,
      GITHUB_STEP_SUMMARY: join(dir, "summary"),
      ORIGIN: `https://${NEXT}`,
      PUBLIC: "",
      PUBLIC_HOST: WWW,
      ALIAS: BARE,
      EDGE_HOST: EDGE,
      COMMIT,
      INDEX: join(dir, "index.html"),
      BUILD,
      PREPARED_OK: "",
      TRIES: "2",
      TITLE: "Production site deployed",
      WORKER: "11111111-1111-1111-1111-111111111111",
      ROUTES: `${WWW} ${NEXT}`,
      ...env,
    },
    encoding: "utf8",
  });
  const read = (name: string) =>
    existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : "";
  return { status: r.status, log: r.stdout, stderr: r.stderr, summary: read("summary"), read };
}

function passes(zone: Zone, env: Record<string, string> = {}) {
  const r = run("site", zone, env);
  assert.equal(r.status, 0, r.log + r.stderr);
  assert.ok(!r.log.includes("::error::"), r.log);
  return r;
}
function fails(zone: Zone, why: string, env: Record<string, string> = {}, command = "site") {
  const r = run(command, zone, env);
  assert.equal(r.status, 1, `expected a failure: ${r.log}${r.stderr}`);
  assert.equal(r.log.split("\n").filter((line) => line.startsWith("::error::")).length, 1, r.log);
  assert.ok(r.log.includes(why), `"${why}" not in: ${r.log}`);
  // A failed check is never told as deployed, prepared or live.
  assert.equal(r.summary, "");
}
function has(summary: string, ...lines: string[]) {
  for (const line of lines) {
    assert.ok(summary.split("\n").includes(line), `"${line}" not in: ${summary}`);
  }
}

test("prepared: the rehearsal host still grey is a warning, said as not live", () => {
  const r = passes(prepared(), { PREPARED_OK: "true" });
  assert.match(r.log, /::warning::next\.example\.org is prepared, not live/);
  has(
    r.summary,
    "### Production site prepared, not live",
    `| URL | https://${NEXT} (**not served by this Worker yet**) |`,
    `| Commit deployed | \`${COMMIT}\` |`,
    `| \`${NEXT}\` at Cloudflare's edge | this Worker, \`${COMMIT}\` |`,
    `| \`${WWW}\` at Cloudflare's edge | this Worker, \`${COMMIT}\` |`,
  );
  // A grey record whose target does answer for the name.
  const answered = prepared();
  answered.dns[NEXT] = previous();
  assert.match(passes(answered, { PREPARED_OK: "true" }).log, /prepared, not live/);
});

test("prepared: an edge that runs no route for a grey name is a warning too", () => {
  const zone = prepared();
  zone.edge = { [NEXT]: previous(), [WWW]: previous(), [BARE]: redirect(307) };
  const r = passes(zone, { PREPARED_OK: "true" });
  assert.match(r.log, /::warning::next\.example\.org at Cloudflare's edge is not served/);
  has(r.summary, `| \`${WWW}\` at Cloudflare's edge | **not this Worker** |`);
  zone.dns[EDGE] = null;
  assert.match(passes(zone, { PREPARED_OK: "true" }).log, /the edge is not asked/);
});

test("only a deploy may be prepared: the check of a grey host fails", () => {
  fails(prepared(), `https://${NEXT}/ gives no answer`);
  const answered = prepared();
  answered.dns[NEXT] = previous();
  fails(answered, "the previous site answers");
});

test("a proxied host with no route behind it fails, prepared allowed or not", () => {
  const zone = rehearsal();
  zone.dns[NEXT] = proxiedPrevious(NEXT);
  for (const PREPARED_OK of ["", "true"]) {
    fails(zone, "the previous site answers", { PREPARED_OK });
  }
});

test("the rehearsal live: every check, and what the edge has for the public names", () => {
  for (const PREPARED_OK of ["", "true"]) {
    const r = passes(rehearsal(), { PREPARED_OK });
    assert.ok(!r.log.includes("::warning::"), r.log);
    has(
      r.summary,
      "### Production site deployed: rehearsal host live",
      `| URL | https://${NEXT} |`,
      `| Commit served | \`${COMMIT}\` |`,
      "| Worker version made current (a site rollback's worker_version) | `11111111-1111-1111-1111-111111111111` |",
      `| Routes | ${WWW} ${NEXT} |`,
      `| Public host | \`${WWW}\`: not this site |`,
      `| \`${WWW}\` at Cloudflare's edge | this Worker, \`${COMMIT}\` |`,
      `| \`${BARE}\` at Cloudflare's edge | \`301 https://${WWW}/temoignages?from=deploy\` (the redirect rule: 301) |`,
    );
  }
});

test("live: the public host, its version, and the other name's redirect", () => {
  const r = passes(live(), PUBLIC);
  has(
    r.summary,
    "### Production site deployed: public",
    `| URL | https://${WWW} |`,
    `| Commit served | \`${COMMIT}\` |`,
    `| Redirected to it | \`${BARE}\` |`,
  );
});

test("public: the previous site still answering fails, grey or proxied, and is never prepared", () => {
  fails(rehearsal(), "the previous site answers", PUBLIC);
  const proxied = live();
  proxied.dns[WWW] = proxiedPrevious(WWW);
  fails(proxied, "the previous site answers", PUBLIC);
  fails(rehearsal(), "never only prepared", { ...PUBLIC, PREPARED_OK: "true" });
  const silent = live();
  silent.dns[WWW] = null;
  fails(silent, `https://${WWW}/ gives no answer`, PUBLIC);
});

test("not yet, then live: the check waits for a record just turned", () => {
  const dir = join(tmp, "turning");
  mkdirSync(dir);
  // The stand-in sleep turns the record.
  const before = rehearsal();
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const zoneFile = join(dir, "zone.json");
  writeFileSync(join(dir, "after.json"), JSON.stringify(live()));
  writeFileSync(zoneFile, JSON.stringify(before));
  writeFileSync(join(dir, "index.html"), page);
  writeFileSync(join(bin, "curl"), CURL);
  writeFileSync(join(bin, "sleep"), `#!/bin/sh\ncp "${join(dir, "after.json")}" "${zoneFile}"\n`);
  for (const name of ["curl", "sleep"]) chmodSync(join(bin, name), 0o755);
  const r = spawnSync("bash", [SCRIPT, "site"], {
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      ZONE: zoneFile,
      CURL_LOG: join(dir, "curl.log"),
      RUNNER_TEMP: dir,
      GITHUB_STEP_SUMMARY: join(dir, "summary"),
      ...PUBLIC,
      PUBLIC_HOST: WWW,
      ALIAS: BARE,
      EDGE_HOST: EDGE,
      COMMIT: COMMIT.slice(0, 7),
      TRIES: "3",
    },
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test("the version: another commit fails, a short commit is a prefix, none takes any", () => {
  const older = live();
  older.dns[WWW] = worker(`https://${WWW}`, OLDER);
  fails(older, `serves the commit ${OLDER}, not ${COMMIT}`, PUBLIC);
  passes(live(), { ...PUBLIC, COMMIT: COMMIT.slice(0, 7), INDEX: "" });
  const inside = live();
  inside.dns[WWW] = worker(`https://${WWW}`, `${"d".repeat(33)}${"c".repeat(7)}`);
  fails(inside, "serves the commit", { ...PUBLIC, COMMIT: "c".repeat(7), INDEX: "" });
  has(
    passes(older, { ...PUBLIC, COMMIT: "", INDEX: "" }).summary,
    `| Commit served | \`${OLDER}\` |`,
  );
});

test("a version from before /version.json: refused for a deploy, taken for a rollback with a warning", () => {
  const zone = live();
  zone.dns[WWW] = { ...worker(`https://${WWW}`), "/version.json": { body: page } };
  fails(zone, "names no commit", PUBLIC);
  const r = passes(zone, { ...PUBLIC, COMMIT: "", INDEX: "", BUILD: "" });
  assert.match(r.log, /::warning::the version served names no commit/);
  has(r.summary, "| Commit served | `?` |");
  // The app's page alone does not make it this Worker.
  zone.dns[WWW] = { ...zone.dns[WWW], "/api/health": { body: page } };
  fails(zone, "not this Worker", { ...PUBLIC, COMMIT: "", INDEX: "", BUILD: "" });
});

test("a rollback: the version it names, not the one it leaves", () => {
  const back = { ...PUBLIC, INDEX: "", BUILD: "", UNNAMED_OK: "true" };
  fails(live(), `serves the commit ${COMMIT}, not ${OLDER}`, { ...back, COMMIT: OLDER });
  const older = live();
  older.dns[WWW] = worker(`https://${WWW}`, OLDER);
  const r = passes(older, { ...back, COMMIT: OLDER });
  assert.ok(!r.log.includes("::warning::"), r.log);
  has(r.summary, `| Commit served | \`${OLDER}\` |`);
  // One from before /version.json, whose commit is known all the same.
  older.dns[WWW] = { ...worker(`https://${WWW}`), "/version.json": { body: page } };
  assert.match(
    passes(older, { ...back, COMMIT: OLDER }).log,
    /::warning::the version served names no commit/,
  );
  older.dns[WWW] = { ...older.dns[WWW], "/api/health": { body: page } };
  fails(older, "not this Worker", { ...back, COMMIT: OLDER });
  // One whose commit Cloudflare does not hold: nothing to compare, and said.
  assert.match(passes(live(), { ...back, COMMIT: "" }).log, /::warning::.* no commit to compare/);
});

test("a page rewritten on its way is not the built one", () => {
  const zone = live();
  zone.dns[WWW] = {
    ...worker(`https://${WWW}`),
    "/": { body: `${page}<script src="/cdn-cgi/x.js"></script>` },
  };
  fails(zone, "not the built index.html", PUBLIC);
  passes(zone, { ...PUBLIC, INDEX: "" });
});

test("the other name: only a permanent redirect made here, path and query kept", () => {
  const site = (bare: Host) => {
    const zone = live();
    zone.dns[BARE] = bare;
    return zone;
  };
  passes(site(redirect(308)), PUBLIC);
  for (const bare of [
    redirect(307, { "x-vercel-id": "cdg1::x" }),
    redirect(302),
    worker(`https://${BARE}`),
    { "*": { status: 301, location: `https://${WWW}/` } },
    null,
  ]) {
    fails(site(bare), `${WWW} is live, but https://${BARE} answers`, PUBLIC);
  }
  fails(
    site(redirect(308, { "X-Vercel-Id": "cdg1::x" })),
    "redirected by the previous site",
    PUBLIC,
  );
  // Before the switch it is nobody's failure.
  passes({ ...rehearsal(), edge: { [WWW]: previous(), [BARE]: null } });
});

test("undone, or unset by mistake: a proxied public host without PROD_PUBLIC fails", () => {
  for (const www of [worker(`https://${WWW}`), proxiedPrevious(WWW)]) {
    const zone = rehearsal();
    zone.dns[WWW] = www;
    fails(zone, "PROD_PUBLIC is not set", {}, "guard");
    fails(zone, "PROD_PUBLIC is not set");
  }
  const undone = run("guard", rehearsal());
  assert.equal(undone.status, 0, undone.log);
  assert.match(undone.log, /^www\.example\.org is DNS only/);
  const silent = rehearsal();
  silent.dns[WWW] = null;
  const told = run("guard", silent);
  assert.equal(told.status, 0);
  assert.match(told.log, /::warning::www\.example\.org gives no clear answer/);
});

test("undone by half: the other name still proxied is told, its rule answering or not", () => {
  for (const bare of [redirect(), { ...previous(), "/cdn-cgi/trace": { body: `h=${BARE}\n` } }]) {
    for (const zone of [rehearsal(), prepared()]) {
      zone.dns[BARE] = bare;
      const r = passes(zone, { PREPARED_OK: "true" });
      assert.match(r.log, /::warning::example\.org is proxied by Cloudflare/);
      has(r.summary, `| Its other name | \`${BARE}\`: **still proxied** |`);
    }
  }
  // Its record grey: the previous site's own redirect, whatever its status.
  const grey = rehearsal();
  grey.dns[BARE] = redirect(308, { "X-Vercel-Id": "cdg1::x" });
  assert.ok(!passes(grey).log.includes("::warning::"));
});

test("not public: a public host this Worker serves fails, whatever its trace answers", () => {
  for (const trace of [{ status: 403 }, { body: page }, { status: 429 }]) {
    const zone = rehearsal();
    zone.dns[WWW] = { ...worker(`https://${WWW}`), "/cdn-cgi/trace": trace };
    fails(zone, "PROD_PUBLIC is not set", {}, "guard");
  }
  // An error or a refusal is no proof that the record is grey.
  for (const status of [403, 429, 502]) {
    const zone = rehearsal();
    zone.dns[WWW] = { ...previous(), "/cdn-cgi/trace": { status } };
    const r = run("guard", zone);
    assert.equal(r.status, 0, r.log);
    assert.match(r.log, /::warning::www\.example\.org gives no clear answer/);
  }
  // A trace that names another host is not this one's.
  const other = rehearsal();
  other.dns[WWW] = { ...previous(), "/cdn-cgi/trace": { body: `h=x.${WWW}\nhh=${WWW}\n` } };
  assert.match(run("guard", other).log, /^www\.example\.org is DNS only/);
});

test("a run planned before the switch never ends prepared over the public site", () => {
  for (const next of [null, previous()]) {
    const zone = live();
    zone.dns[NEXT] = next;
    fails(zone, "PROD_PUBLIC is not set", { PREPARED_OK: "true" });
  }
});

test("still: what was planned is deployed, or nothing", () => {
  const still = (zone: Zone, env: Record<string, string>) => run("still", zone, env);
  assert.equal(still(rehearsal(), { PUBLIC: "", PUBLIC_NOW: "" }).status, 0);
  // Public, its record still grey: the switch deploys the API first.
  assert.equal(still(rehearsal(), { PUBLIC: "true", PUBLIC_NOW: "true" }).status, 0);
  assert.equal(still(live(), { PUBLIC: "true", PUBLIC_NOW: "true" }).status, 0);
  for (const [PUBLIC, PUBLIC_NOW] of [
    ["", "true"],
    ["true", ""],
  ]) {
    fails(rehearsal(), "changed since this run was planned", { PUBLIC, PUBLIC_NOW }, "still");
  }
  fails(live(), "PROD_PUBLIC is not set", { PUBLIC: "", PUBLIC_NOW: "" }, "still");
});

test("the pages, the API and the outlines, as any visitor", () => {
  const change = (answers: Record<string, Answer>): Zone => {
    const zone = live();
    zone.dns[WWW] = { ...worker(`https://${WWW}`), ...answers };
    return zone;
  };
  const no = (answers: Record<string, Answer>, why: string) => fails(change(answers), why, PUBLIC);
  for (const status of [302, 401, 403]) no({ "/": { status } }, "something stands in front of it");
  no({ "/temoignages": { body: previousPage } }, "/temoignages is not the app's page");
  for (const path of ["/", "/temoignages"]) {
    no({ [path]: { headers: { "X-Robots-Tag": "noindex" }, body: page } }, "X-Robots-Tag");
  }
  no(
    {
      "/robots.txt": {
        headers: { "Content-Type": "text/plain; charset=utf-8" },
        body: "User-agent: *\nDisallow: /\n",
      },
    },
    "turns every search engine away",
  );
  no({ "http:/": { body: page } }, "Always Use HTTPS");
  no({ "http:/": { status: 302, location: `https://${WWW}/` } }, "Always Use HTTPS");
  no({ "/api/health": { body: page } }, "/api/health is not the API's answer");
  no({ "/api/health": { status: 502 } }, "/api/health does not answer");
  no({ "/api/places/facets": { status: 403 } }, "PROD_PROXY_SECRET");
  no({ "/api/places/facets": { body: page } }, "/api/places/facets is not the API's answer");
  no(
    {
      "/api/places/facets": {
        headers: { "Access-Control-Allow-Origin": `https://${NEXT}` },
        body: '{"themes":[]}',
      },
    },
    `the API's WEB_ORIGIN is https://${NEXT}, not https://${WWW}`,
  );
  no({ "/api/outbox": { body: "[]" } }, "/api/outbox answers 200");
  no({ [`/map-data/outlines/${BUILD}/root.json`]: { body: page } }, "not served");
});

test("settings that are not what they should be", () => {
  fails(live(), "ORIGIN is not", { ORIGIN: "http://www.example.org" });
  fails(live(), "PUBLIC_HOST is not", { PUBLIC_HOST: "" });
  fails(live(), "ALIAS is not", { ALIAS: "$(id)" });
  fails(live(), "EDGE_HOST is not", { EDGE_HOST: "" });
  fails(live(), "PUBLIC is", { PUBLIC: "yes" });
  fails(live(), "commit is a commit SHA", { COMMIT: "main" });
  fails(live(), "BUILD is not", { BUILD: "o1`id`" });
  fails(live(), "is not there", { INDEX: "/nowhere/index.html" });
  assert.equal(run("", live()).status, 2);
});

test("no redirect is followed, and no answer reaches the log but as a plain value", () => {
  const odd = "\n::error::x\n##[add-path]x | `x` <img src=x> $(id)\n";
  const zone = live();
  zone.dns[WWW] = {
    ...worker(`https://${WWW}`),
    "/version.json": { body: JSON.stringify({ commit: `${COMMIT}${odd}` }) },
    "/api/places/facets": {
      headers: { "access-control-allow-origin": `x<img>|\`${"y".repeat(5000)}` },
      body: '{"themes":[]}',
    },
  };
  const r = run("site", zone, { ...PUBLIC, COMMIT: "", INDEX: "" });
  assert.equal(r.status, 1);
  const all = `${r.log}\n${r.stderr}\n${r.summary}`;
  for (const part of ["##[", "<img", "$(id)", "::error::x"]) assert.ok(!all.includes(part), all);
  assert.ok(all.split("\n").every((line) => line.length < 800));
  assert.ok(!/ (-L|--location)/.test(r.read("curl.log")));
});

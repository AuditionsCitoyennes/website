import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { aliasOf, jsonc, siteHosts, stagingApiOrigin, stagingHosts } from "./productionSite";

const SCRIPT = fileURLToPath(new URL("./productionSite.ts", import.meta.url));
const WRANGLER = fileURLToPath(new URL("../../apps/web/wrangler.jsonc", import.meta.url));

test("before the switch: the rehearsal host alone, the public names left to the previous site", () => {
  assert.deepEqual(
    siteHosts({ PROD_SITE_HOST: "www.example.org", PROD_REHEARSAL_HOST: "next.example.org" }),
    {
      host: "next.example.org",
      origin: "https://next.example.org",
      domains: ["next.example.org"],
      alias: null,
    },
  );
});

test("from switch day on: the public host and its other name, which redirects to it", () => {
  assert.deepEqual(
    siteHosts({
      PROD_SITE_HOST: "www.example.org",
      PROD_REHEARSAL_HOST: "next.example.org",
      PROD_ATTACH_DOMAINS: "true",
    }),
    {
      host: "www.example.org",
      origin: "https://www.example.org",
      domains: ["www.example.org", "example.org"],
      alias: "example.org",
    },
  );
  // The bare domain as the public host: www is the other name. No rehearsal
  // host is needed any more.
  assert.deepEqual(siteHosts({ PROD_SITE_HOST: "example.org", PROD_ATTACH_DOMAINS: "true" }), {
    host: "example.org",
    origin: "https://example.org",
    domains: ["example.org", "www.example.org"],
    alias: "www.example.org",
  });
  assert.equal(aliasOf("www.example.org"), "example.org");
});

test('the switch takes "true" or nothing: any other word is refused, not read as off', () => {
  for (const word of ["yes", "TRUE", "1", "false"]) {
    assert.throws(
      () =>
        siteHosts({
          PROD_SITE_HOST: "www.example.org",
          PROD_REHEARSAL_HOST: "next.example.org",
          PROD_ATTACH_DOMAINS: word,
        }),
      /PROD_ATTACH_DOMAINS is "true" from switch day on/,
    );
  }
});

test("a host is a lowercase name alone, and the rehearsal never takes a public one", () => {
  for (const host of [
    "https://www.example.org",
    "www.example.org/",
    "WWW.example.org",
    "example",
    "www.example.org:443",
    "-x.example.org",
    "",
  ]) {
    assert.throws(
      () => siteHosts({ PROD_SITE_HOST: host, PROD_ATTACH_DOMAINS: "true" }),
      /PROD_SITE_HOST (must be a host name alone|is not set)/,
      host,
    );
  }
  assert.throws(
    () => siteHosts({ PROD_SITE_HOST: "www.org", PROD_ATTACH_DOMAINS: "true" }),
    /must be a domain or its www host/,
  );
  assert.throws(
    () => siteHosts({ PROD_SITE_HOST: "www.example.org" }),
    /PROD_REHEARSAL_HOST is not set/,
  );
  for (const rehearsal of ["www.example.org", "example.org"]) {
    assert.throws(
      () => siteHosts({ PROD_SITE_HOST: "www.example.org", PROD_REHEARSAL_HOST: rehearsal }),
      /another host than the public ones/,
    );
  }
});

test("never a host the staging Worker holds, whether rehearsal or public", () => {
  const taken = stagingHosts(readFileSync(WRANGLER, "utf8"));
  assert.deepEqual(taken, ["staging.auditionscitoyennes.com"]);
  assert.throws(
    () =>
      siteHosts(
        { PROD_SITE_HOST: "www.auditionscitoyennes.com", PROD_REHEARSAL_HOST: taken[0] },
        taken,
      ),
    /staging\.auditionscitoyennes\.com is the staging Worker's/,
  );
  assert.throws(
    () =>
      siteHosts({ PROD_SITE_HOST: "www.example.org", PROD_ATTACH_DOMAINS: "true" }, [
        "example.org",
      ]),
    /example\.org is the staging Worker's/,
  );
  assert.deepEqual(
    stagingHosts('{ "routes": ["a.example.org/*", { "pattern": "b.example.org" }] }'),
    ["a.example.org", "b.example.org"],
  );
});

test("jsonc: comments and trailing commas go, text inside strings stays", () => {
  assert.deepEqual(
    jsonc(`// head
{
  "url": "https://a.example/b//c", /* inline */
  "quote": "say \\"//\\" here",
  "list": [1, 2,], // tail
}`),
    { url: "https://a.example/b//c", quote: 'say "//" here', list: [1, 2] },
  );
});

test("staging's API address: the top-level API_ORIGIN of the repository's wrangler.jsonc", () => {
  assert.match(stagingApiOrigin(readFileSync(WRANGLER, "utf8")), /^https:\/\/staging[a-z0-9-]*\./);
  assert.throws(
    () => stagingApiOrigin('{ "vars": { "API_ORIGIN": "http://x.example" } }'),
    /not an https origin/,
  );
});

test("the command: key=value lines for GITHUB_OUTPUT, or one error line and exit 1", () => {
  const run = (env: Record<string, string>) =>
    spawnSync(process.execPath, ["--import", "tsx", SCRIPT, "hosts", WRANGLER], {
      encoding: "utf8",
      env: { ...process.env, PROD_ATTACH_DOMAINS: "", PROD_REHEARSAL_HOST: "", ...env },
    });
  const ok = run({ PROD_SITE_HOST: "www.example.org", PROD_ATTACH_DOMAINS: "true" });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.equal(
    ok.stdout,
    "host=www.example.org\norigin=https://www.example.org\ndomains=www.example.org example.org\nalias=example.org\n",
  );
  const refused = run({ PROD_SITE_HOST: "www.example.org" });
  assert.equal(refused.status, 1);
  assert.equal(refused.stdout, "::error::PROD_REHEARSAL_HOST is not set (docs/production.md)\n");
});

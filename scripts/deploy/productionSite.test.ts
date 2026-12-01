import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  aliasOf,
  checkProductionWorker,
  jsonc,
  routedConfig,
  siteHosts,
  stagingApiOrigin,
  stagingHosts,
} from "./productionSite";

const SCRIPT = fileURLToPath(new URL("./productionSite.ts", import.meta.url));
const WRANGLER = fileURLToPath(new URL("../../apps/web/wrangler.jsonc", import.meta.url));

const ZONE = "0123456789abcdef0123456789abcdef";
const REHEARSAL = { PROD_SITE_HOST: "www.example.org", PROD_REHEARSAL_HOST: "next.example.org" };

test("before the switch: the site is checked at the rehearsal host, the public host only routed", () => {
  assert.deepEqual(siteHosts(REHEARSAL), {
    host: "next.example.org",
    origin: "https://next.example.org",
    public: false,
    publicHost: "www.example.org",
    alias: "example.org",
    routes: ["www.example.org", "next.example.org"],
  });
});

test("from switch day on: the public host, and the same routes", () => {
  const hosts = siteHosts({ ...REHEARSAL, PROD_PUBLIC: "true" });
  assert.deepEqual(hosts, {
    host: "www.example.org",
    origin: "https://www.example.org",
    public: true,
    publicHost: "www.example.org",
    alias: "example.org",
    routes: ["www.example.org", "next.example.org"],
  });
  // Setting or losing PROD_PUBLIC changes no route.
  assert.deepEqual(hosts.routes, siteHosts(REHEARSAL).routes);
  // The bare domain as the public host: www is the other name. No rehearsal
  // host is needed any more.
  assert.deepEqual(siteHosts({ PROD_SITE_HOST: "example.org", PROD_PUBLIC: "true" }), {
    host: "example.org",
    origin: "https://example.org",
    public: true,
    publicHost: "example.org",
    alias: "www.example.org",
    routes: ["example.org"],
  });
  assert.equal(aliasOf("www.example.org"), "example.org");
});

test("the other name is never routed: the redirect rule answers it", () => {
  for (const site of ["www.example.org", "example.org"]) {
    for (const PROD_PUBLIC of ["", "true"]) {
      const hosts = siteHosts({ ...REHEARSAL, PROD_SITE_HOST: site, PROD_PUBLIC });
      assert.ok(!hosts.routes.includes(hosts.alias));
      assert.ok(hosts.routes.includes(site));
    }
  }
});

test('PROD_PUBLIC takes "true" or nothing: any other word is refused, not read as off', () => {
  for (const word of ["yes", "TRUE", "1", "false"]) {
    assert.throws(
      () => siteHosts({ ...REHEARSAL, PROD_PUBLIC: word }),
      /PROD_PUBLIC is "true" from switch day on/,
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
      () => siteHosts({ PROD_SITE_HOST: host, PROD_PUBLIC: "true" }),
      /PROD_SITE_HOST (must be a host name alone|is not set)/,
      host,
    );
  }
  assert.throws(
    () => siteHosts({ PROD_SITE_HOST: "www.org", PROD_PUBLIC: "true" }),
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
  for (const rehearsal of ["next.example.com", "nextexample.org"]) {
    assert.throws(
      () => siteHosts({ PROD_SITE_HOST: "www.example.org", PROD_REHEARSAL_HOST: rehearsal }),
      /PROD_REHEARSAL_HOST must be in example\.org/,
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
    () => siteHosts({ PROD_SITE_HOST: "www.example.org", PROD_PUBLIC: "true" }, ["example.org"]),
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

test("the production Worker's settings: the repository's pass, a file without them is refused", () => {
  const text = readFileSync(WRANGLER, "utf8");
  checkProductionWorker(text);
  const config = jsonc(text) as Record<string, unknown> & {
    env: { production: Record<string, unknown> };
  };
  const without = (change: (c: typeof config) => void) => {
    const copy = structuredClone(config);
    change(copy);
    return JSON.stringify(copy);
  };
  // The file as it was before production had settings of its own: the top
  // level alone, staging's host and preview addresses with it.
  assert.throws(
    () => checkProductionWorker(without((c) => delete (c as { env?: unknown }).env)),
    /no production Worker settings/,
  );
  assert.throws(
    () => checkProductionWorker(without((c) => (c.env.production.name = "auditions-staging"))),
    /env\.production\.name is not auditions-production/,
  );
  for (const change of [
    (c: typeof config) => delete c.env.production.routes,
    (c: typeof config) =>
      (c.env.production.routes = [{ pattern: "x.example.org", custom_domain: true }]),
    (c: typeof config) => (c.env.production.route = "x.example.org/*"),
    (c: typeof config) => (c.route = "x.example.org/*"),
  ]) {
    assert.throws(() => checkProductionWorker(without(change)), /routes: \[\]` and no `route`/);
  }
  for (const change of [
    (c: typeof config) => delete c.env.production.workers_dev,
    (c: typeof config) => (c.env.production.preview_urls = true),
  ]) {
    assert.throws(() => checkProductionWorker(without(change)), /workers_dev and preview_urls/);
  }
});

test("the deploy's config: the commit's settings, with a route per host and nothing else", () => {
  const text = readFileSync(WRANGLER, "utf8");
  const before = jsonc(text) as { env: { production: Record<string, unknown> } };
  const hosts = ["www.example.org", "next.example.org"];
  const after = JSON.parse(routedConfig(text, hosts, ZONE)) as typeof before;
  assert.deepEqual(after.env.production.routes, [
    { pattern: "www.example.org/*", zone_id: ZONE },
    { pattern: "next.example.org/*", zone_id: ZONE },
  ]);
  after.env.production.routes = [];
  assert.deepEqual(after, before);

  for (const zone of ["", "0123", "0123456789ABCDEF0123456789ABCDEF", `${ZONE}0`]) {
    assert.throws(() => routedConfig(text, hosts, zone), /PROD_CLOUDFLARE_ZONE_ID is not set/);
  }
  assert.throws(() => routedConfig(text, [], ZONE), /no host to route/);
  assert.throws(() => routedConfig(text, ["*"], ZONE), /each host of ROUTES must be a host name/);
  assert.throws(() => routedConfig("{}", hosts, ZONE), /no production Worker settings/);
});

test("production takes no custom domain: wrangler replaces or removes nothing for a route", () => {
  const workflow = readFileSync(
    fileURLToPath(new URL("../../.github/workflows/deploy-production.yml", import.meta.url)),
    "utf8",
  );
  for (const word of ["--domain", "--route", "custom_domain"]) {
    assert.ok(!workflow.includes(word), word);
  }
  const routed = JSON.parse(
    routedConfig(readFileSync(WRANGLER, "utf8"), ["www.example.org"], ZONE),
  ) as { env: { production: unknown } };
  assert.ok(!JSON.stringify(routed.env.production).includes("custom_domain"));
});

test("the hosts command: key=value lines for GITHUB_OUTPUT, or one error line and exit 1", () => {
  const run = (env: Record<string, string>) =>
    spawnSync(process.execPath, ["--import", "tsx", SCRIPT, "hosts", WRANGLER], {
      encoding: "utf8",
      env: { ...process.env, PROD_PUBLIC: "", PROD_REHEARSAL_HOST: "", ...env },
    });
  const ok = run(REHEARSAL);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.equal(
    ok.stdout,
    [
      "host=next.example.org",
      "origin=https://next.example.org",
      "public=",
      "public_host=www.example.org",
      "alias=example.org",
      "routes=www.example.org next.example.org",
      "edge=staging.auditionscitoyennes.com",
      "",
    ].join("\n"),
  );
  const refused = run({ PROD_SITE_HOST: "www.example.org" });
  assert.equal(refused.status, 1);
  assert.equal(refused.stdout, "::error::PROD_REHEARSAL_HOST is not set (docs/production.md)\n");
});

test("the config command: writes the file, or one error line, exit 1 and no file", () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-site-test-"));
  try {
    const out = join(dir, "wrangler.production.json");
    const run = (zone: string) =>
      spawnSync(process.execPath, ["--import", "tsx", SCRIPT, "config", WRANGLER, out], {
        encoding: "utf8",
        env: {
          ...process.env,
          ROUTES: "www.example.org next.example.org",
          PROD_CLOUDFLARE_ZONE_ID: zone,
        },
      });
    const refused = run("");
    assert.equal(refused.status, 1);
    assert.match(refused.stdout, /^::error::PROD_CLOUDFLARE_ZONE_ID is not set[^\n]*\n$/);
    assert.ok(!existsSync(out));
    const ok = run(ZONE);
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.equal(
      readFileSync(out, "utf8"),
      routedConfig(readFileSync(WRANGLER, "utf8"), ["www.example.org", "next.example.org"], ZONE),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the worker command: one line and exit 0, or one error line and exit 1", () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-site-test-"));
  try {
    const run = (file: string) =>
      spawnSync(process.execPath, ["--import", "tsx", SCRIPT, "worker", file], {
        encoding: "utf8",
      });
    const ok = run(WRANGLER);
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    const old = join(dir, "wrangler.jsonc");
    writeFileSync(
      old,
      '{ "name": "auditions-staging", "routes": [{ "pattern": "a.example.org", "custom_domain": true }] }',
    );
    const refused = run(old);
    assert.equal(refused.status, 1);
    assert.equal(
      refused.stdout,
      "::error::no production Worker settings (env.production of apps/web/wrangler.jsonc) (docs/production.md)\n",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

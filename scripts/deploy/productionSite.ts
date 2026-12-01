// Where the production site answers, for .github/workflows/deploy-production.yml
// (docs/production.md). Four commands, run by node as they are (no dependency):
//
//   node scripts/deploy/productionSite.ts hosts <wrangler.jsonc>
//       From PROD_SITE_HOST (the site's public host: the bare domain or its
//       www name), PROD_REHEARSAL_HOST (a host of the same zone, never public)
//       and PROD_PUBLIC ("true" from switch day on, else not set), prints one
//       per line: `host=` and `origin=` (where the site is checked, and what
//       the API takes as the site's address), `public=` ("true" or empty),
//       `public_host=`, `alias=` (its other name, which redirects to it),
//       `routes=` (space-separated, the hosts of the Worker's routes) and
//       `edge=` (a host of the zone that Cloudflare always proxies: staging's).
//       A host the file gives the staging Worker is refused.
//   node scripts/deploy/productionSite.ts staging-api <wrangler.jsonc>
//       Prints the staging API's own address: the API_ORIGIN of the file's
//       top-level vars (the staging Worker's).
//   node scripts/deploy/productionSite.ts worker <wrangler.jsonc>
//       Fails unless the file holds the production Worker's settings, as the
//       commit to deploy has them: `wrangler deploy --env production` with a
//       file that has none deploys the top level's, staging's host included.
//   node scripts/deploy/productionSite.ts config <wrangler.jsonc> <output>
//       Writes the file the deploy gives wrangler: the same settings, with a
//       route <host>/* for each host of ROUTES, on the zone PROD_CLOUDFLARE_ZONE_ID.
//
// Production is served by routes only. A route runs the Worker for a host whose
// DNS record Cloudflare proxies (orange cloud) and does nothing while the
// record is DNS only (grey): the deploy prepares the routes, and the record's
// cloud, turned by hand, is the switch and its way back. The routes are the
// same before and after the switch, since publishing them may remove one that
// is no longer named. With the zone's id on each route, wrangler does not look
// the zone up (a permission the token lacks); with no custom domain, it calls
// nothing that writes a DNS record.

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export interface SiteHosts {
  /** The host the site is checked at: the rehearsal's until the switch, then the public one. */
  host: string;
  /** https://<host>: the API's WEB_ORIGIN and PUBLIC_APP_URL. */
  origin: string;
  /** Whether the public host must be served by this Worker (from switch day on). */
  public: boolean;
  publicHost: string;
  /** The public host's other name (bare or www), redirected to it. */
  alias: string;
  /** The hosts of the Worker's routes, the same before and after the switch. */
  routes: string[];
}

/** A DNS name of two labels at least, lowercase, as a route names it. */
const HOST = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

function checkedHost(name: string, value: string | undefined): string {
  if (!value) throw new Error(`${name} is not set`);
  if (!HOST.test(value)) {
    throw new Error(`${name} must be a host name alone, in lowercase (no https://, no path)`);
  }
  return value;
}

/** The other name of a bare domain or of its www host. */
export function aliasOf(host: string): string {
  return host.startsWith("www.") ? host.slice(4) : `www.${host}`;
}

export function siteHosts(
  env: { PROD_SITE_HOST?: string; PROD_REHEARSAL_HOST?: string; PROD_PUBLIC?: string },
  /** Hosts another Worker holds (staging's), never given to this one. */
  taken: string[] = [],
): SiteHosts {
  const word = env.PROD_PUBLIC ?? "";
  if (word !== "true" && word !== "") {
    throw new Error('PROD_PUBLIC is "true" from switch day on, else not set');
  }
  const isPublic = word === "true";
  const site = checkedHost("PROD_SITE_HOST", env.PROD_SITE_HOST);
  const alias = aliasOf(site);
  if (!HOST.test(alias)) throw new Error("PROD_SITE_HOST must be a domain or its www host");
  const routes = [site];
  let host = site;
  // Once the site is public, the rehearsal host may go (docs/production.md).
  if (!isPublic || env.PROD_REHEARSAL_HOST) {
    const rehearsal = checkedHost("PROD_REHEARSAL_HOST", env.PROD_REHEARSAL_HOST);
    if (rehearsal === site || rehearsal === alias) {
      throw new Error("PROD_REHEARSAL_HOST must be another host than the public ones");
    }
    const bare = site.startsWith("www.") ? alias : site;
    if (!rehearsal.endsWith(`.${bare}`)) throw new Error(`PROD_REHEARSAL_HOST must be in ${bare}`);
    routes.push(rehearsal);
    if (!isPublic) host = rehearsal;
  }
  const clash = [...routes, alias].find((name) => taken.includes(name));
  if (clash) throw new Error(`${clash} is the staging Worker's: production never takes it`);
  return {
    host,
    origin: `https://${host}`,
    public: isPublic,
    publicHost: site,
    alias,
    routes,
  };
}

/** JSON with comments and trailing commas (wrangler.jsonc), as JSON. */
export function jsonc(text: string): unknown {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      const start = i;
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
      out += text.slice(start, i + 1);
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 1;
    } else {
      out += c;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

/** The hosts of the staging Worker's routes (the top level of wrangler.jsonc). */
export function stagingHosts(wranglerJsonc: string): string[] {
  const config = jsonc(wranglerJsonc) as { routes?: ({ pattern?: unknown } | string)[] };
  return (config.routes ?? []).flatMap((route) => {
    const pattern = typeof route === "string" ? route : route.pattern;
    return typeof pattern === "string" ? [pattern.split("/")[0]] : [];
  });
}

/** The staging API's own address, from the Worker settings of wrangler.jsonc. */
export function stagingApiOrigin(wranglerJsonc: string): string {
  const config = jsonc(wranglerJsonc) as { vars?: { API_ORIGIN?: unknown } };
  const origin = config.vars?.API_ORIGIN;
  if (typeof origin !== "string" || !/^https:\/\/[a-z0-9.-]+$/.test(origin)) {
    throw new Error("wrangler.jsonc: the top-level vars.API_ORIGIN is not an https origin");
  }
  return origin;
}

/** The production Worker's name (env.production of wrangler.jsonc). */
export const PRODUCTION_WORKER = "auditions-production";

/** Refuses a wrangler.jsonc whose production Worker would deploy under another name, take a
 *  host of its own file (a route, or the top level's when it names none), or answer on a
 *  workers.dev or preview address. */
export function checkProductionWorker(wranglerJsonc: string): void {
  const config = jsonc(wranglerJsonc) as {
    route?: unknown;
    env?: { production?: Record<string, unknown> };
  };
  const production = config.env?.production;
  if (!production) {
    throw new Error("no production Worker settings (env.production of apps/web/wrangler.jsonc)");
  }
  if (production.name !== PRODUCTION_WORKER) {
    throw new Error(`env.production.name is not ${PRODUCTION_WORKER}`);
  }
  const routes = production.routes;
  if (!Array.isArray(routes) || routes.length > 0 || "route" in production || "route" in config) {
    throw new Error(
      "env.production must say `routes: []` and no `route`: the deploy names its hosts",
    );
  }
  if (production.workers_dev !== false || production.preview_urls !== false) {
    throw new Error("env.production must set workers_dev and preview_urls to false");
  }
}

/** The wrangler.jsonc the deploy uses: the production Worker's settings, with its routes. */
export function routedConfig(wranglerJsonc: string, hosts: string[], zoneId: string): string {
  checkProductionWorker(wranglerJsonc);
  if (!/^[0-9a-f]{32}$/.test(zoneId)) {
    throw new Error(
      "PROD_CLOUDFLARE_ZONE_ID is not set to the zone's id (32 hexadecimal characters)",
    );
  }
  if (hosts.length === 0) throw new Error("no host to route to the production Worker");
  for (const host of hosts) checkedHost("each host of ROUTES", host);
  const config = jsonc(wranglerJsonc) as { env: { production: Record<string, unknown> } };
  config.env.production.routes = hosts.map((host) => ({ pattern: `${host}/*`, zone_id: zoneId }));
  return `${JSON.stringify(config, null, 2)}\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [command, file, output] = process.argv.slice(2);
  try {
    if (command === "hosts" && file) {
      const staging = stagingHosts(readFileSync(file, "utf8"));
      const hosts = siteHosts(process.env, staging);
      console.log(`host=${hosts.host}`);
      console.log(`origin=${hosts.origin}`);
      console.log(`public=${hosts.public ? "true" : ""}`);
      console.log(`public_host=${hosts.publicHost}`);
      console.log(`alias=${hosts.alias}`);
      console.log(`routes=${hosts.routes.join(" ")}`);
      console.log(`edge=${staging[0] ?? ""}`);
    } else if (command === "staging-api" && file) {
      console.log(stagingApiOrigin(readFileSync(file, "utf8")));
    } else if (command === "worker" && file) {
      checkProductionWorker(readFileSync(file, "utf8"));
      console.log(
        `the production Worker's settings: ${PRODUCTION_WORKER}, its hosts given by the deploy`,
      );
    } else if (command === "config" && file && output) {
      const hosts = (process.env.ROUTES ?? "").split(" ").filter(Boolean);
      const zoneId = process.env.PROD_CLOUDFLARE_ZONE_ID ?? "";
      writeFileSync(output, routedConfig(readFileSync(file, "utf8"), hosts, zoneId));
      console.log(`the production Worker's routes: ${hosts.map((host) => `${host}/*`).join(", ")}`);
    } else {
      console.error(
        "usage: productionSite.ts hosts|staging-api|worker <wrangler.jsonc>, or config <wrangler.jsonc> <output>",
      );
      process.exit(2);
    }
  } catch (error) {
    console.log(`::error::${(error as Error).message} (docs/production.md)`);
    process.exit(1);
  }
}

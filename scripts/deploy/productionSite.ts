// Where the production site answers, for .github/workflows/deploy-production.yml
// (docs/production.md). Three commands, run by node as they are (no dependency):
//
//   node scripts/deploy/productionSite.ts hosts <wrangler.jsonc>
//       From PROD_SITE_HOST (the site's public host: the bare domain or its
//       www name), PROD_REHEARSAL_HOST (a host of the same zone that is not
//       public yet) and PROD_ATTACH_DOMAINS ("true" from switch day on, else
//       not set), prints `host=`, `origin=`, `domains=` (space-separated, the
//       Worker's custom domains) and `alias=` (the public host's other name,
//       which redirects to it; empty before the switch), one per line. A host
//       the file gives the staging Worker is refused.
//   node scripts/deploy/productionSite.ts staging-api <wrangler.jsonc>
//       Prints the staging API's own address: the API_ORIGIN of the file's
//       top-level vars (the staging Worker's).
//   node scripts/deploy/productionSite.ts worker <wrangler.jsonc>
//       Fails unless the file holds the production Worker's settings, as the
//       commit to deploy has them: `wrangler deploy --env production` with a
//       file that has none deploys the top level's, staging's host included.
//
// Before the switch the Worker takes the rehearsal host only, and the public
// names keep pointing at the previous site. What the Worker is given, it
// takes: a deploy that runs without a terminal replaces a DNS record of the
// same name, moves a custom domain away from another Worker, and detaches the
// domains it is no longer given.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export interface SiteHosts {
  /** The host the site is served at, in this deploy. */
  host: string;
  /** https://<host>: the API's WEB_ORIGIN and PUBLIC_APP_URL. */
  origin: string;
  /** The Worker's custom domains. */
  domains: string[];
  /** The public host's other name (bare or www), redirected to it; null before the switch. */
  alias: string | null;
}

/** A DNS name of two labels at least, lowercase, as Cloudflare takes it for a custom domain. */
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
  env: { PROD_SITE_HOST?: string; PROD_REHEARSAL_HOST?: string; PROD_ATTACH_DOMAINS?: string },
  /** Hosts another Worker holds (staging's), never given to this one. */
  taken: string[] = [],
): SiteHosts {
  const attach = env.PROD_ATTACH_DOMAINS ?? "";
  if (attach !== "true" && attach !== "") {
    throw new Error('PROD_ATTACH_DOMAINS is "true" from switch day on, else not set');
  }
  const site = checkedHost("PROD_SITE_HOST", env.PROD_SITE_HOST);
  const alias = aliasOf(site);
  if (!HOST.test(alias)) throw new Error("PROD_SITE_HOST must be a domain or its www host");
  let hosts: SiteHosts;
  if (attach === "true") {
    hosts = { host: site, origin: `https://${site}`, domains: [site, alias], alias };
  } else {
    const rehearsal = checkedHost("PROD_REHEARSAL_HOST", env.PROD_REHEARSAL_HOST);
    if (rehearsal === site || rehearsal === alias) {
      throw new Error("PROD_REHEARSAL_HOST must be another host than the public ones");
    }
    hosts = { host: rehearsal, origin: `https://${rehearsal}`, domains: [rehearsal], alias: null };
  }
  const clash = hosts.domains.find((domain) => taken.includes(domain));
  if (clash) throw new Error(`${clash} is the staging Worker's: production never takes it`);
  return hosts;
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

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [command, file] = process.argv.slice(2);
  try {
    if (command === "hosts" && file) {
      const hosts = siteHosts(process.env, stagingHosts(readFileSync(file, "utf8")));
      console.log(`host=${hosts.host}`);
      console.log(`origin=${hosts.origin}`);
      console.log(`domains=${hosts.domains.join(" ")}`);
      console.log(`alias=${hosts.alias ?? ""}`);
    } else if (command === "staging-api" && file) {
      console.log(stagingApiOrigin(readFileSync(file, "utf8")));
    } else if (command === "worker" && file) {
      checkProductionWorker(readFileSync(file, "utf8"));
      console.log(
        `the production Worker's settings: ${PRODUCTION_WORKER}, its hosts given by the deploy`,
      );
    } else {
      console.error("usage: productionSite.ts hosts|staging-api|worker <wrangler.jsonc>");
      process.exit(2);
    }
  } catch (error) {
    console.log(`::error::${(error as Error).message} (docs/production.md)`);
    process.exit(1);
  }
}

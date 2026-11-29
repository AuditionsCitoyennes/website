// The production site's build, read before it is deployed: it holds nothing
// of the testing tools, of the Analyses, of staging or of a developer's
// machine, and no secret key; search engines may index its pages; and the
// settings it was given are baked in. .github/workflows/deploy-production.yml runs it on
// apps/web/dist, before the outline files are added:
//
//   node scripts/deploy/productionBundle.ts <dist> [--expect <VARIABLE>]...
//
// Each --expect names an environment variable whose value (a public build
// setting: the Supabase URL, the Mapbox style…) must be in a script or the
// page, and must not be a secret key; an error names the variable, never its
// value. Exits 1 with one
// `::error::` line per problem. No dependency: node runs it as it is.

import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** A built file: its path inside dist/ ("/"-separated) and its text. */
export interface BuiltFile {
  path: string;
  text: string;
}

/** Text only the testing tools hold: the outbox, the testing options, the perf probes. */
const TEST_TOOL_TEXT = ["Emails de test", "Options de test", "/api/outbox", "__acPerf"];

/** Chunks only a build with the testing tools or the Analyses emits, by their name before the
 *  hash: the files apps/web loads them from on demand. */
export const TOOL_CHUNKS = [
  "OutboxLauncher",
  "DevOptionsMenu",
  "DevHomeMapSwitch",
  "outlinesProbe",
  "ScopeAnalysisOverlay",
];

/** Staging's site and database, the previews' domain, and an API container's own address. */
const OTHER_HOSTS = [
  "staging.auditionscitoyennes.com",
  "papnqtvugzqtllcwigfi",
  "workers.dev",
  ".functions.fnc.fr-par.scw.cloud",
];

/** An address on the machine that runs the code. */
const LOCAL_ADDRESS = /(?:https?:)?\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?/g;

/** Local addresses a library holds as its own default, never used once the build gives one:
 *  Supabase Auth's client, whose URL the build sets (VITE_SUPABASE_URL). */
const LIBRARY_LOCAL_DEFAULTS = new Set(["http://localhost:9999"]);

/** A Supabase secret key (the prefix alone is in supabase-js, which tells keys apart by it), or a
 *  legacy key whose token says it is the service role's. */
const SECRET_KEY = /sb_secret_[A-Za-z0-9_-]{16,}/;
const JWT = /eyJ[A-Za-z0-9_-]+\.(eyJ[A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+/g;

function secretKeysIn(text: string): string[] {
  const found = SECRET_KEY.test(text) ? ["sb_secret_…"] : [];
  for (const [, payload] of text.matchAll(JWT)) {
    try {
      const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
        role?: unknown;
      } | null;
      if (claims?.role === "service_role") {
        found.push("a service_role token");
        break;
      }
    } catch {
      // Not a token after all.
    }
  }
  return found;
}

/** A robots meta tag of the page that keeps it out of search engines with the word "none". */
const ROBOTS_NONE =
  /<meta\b(?=[^>]*\bname\s*=\s*["']?(?:robots|googlebot)\b)(?=[^>]*\bcontent\s*=\s*["']?[^"'>]*\bnone\b)[^>]*>/i;

/** Files read as text; images and fonts are not. */
const TEXT_FILE =
  /(?:\.(?:js|mjs|css|html|txt|json|webmanifest|svg|map)|(?:^|\/)_headers|(?:^|\/)_redirects)$/;

const isCode = (path: string) => /\.(?:js|mjs|html)$/.test(path);

/** The header lines of the _headers blocks every page gets (`/*`, `/`). */
function siteWideHeaderLines(headers: string): string[] {
  const lines: string[] = [];
  let siteWide = false;
  for (const line of headers.split("\n")) {
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    if (!/^\s/.test(line)) siteWide = line.trim() === "/*" || line.trim() === "/";
    else if (siteWide) lines.push(line.trim());
  }
  return lines;
}

/** What is wrong with a production build, one sentence each; empty when nothing is. */
export function bundleProblems(
  files: BuiltFile[],
  expected: { name: string; value: string | undefined }[] = [],
): string[] {
  const problems: string[] = [];
  for (const { path, text } of files) {
    const name = path.split("/").pop() ?? path;
    const chunk = TOOL_CHUNKS.find((c) => name.startsWith(`${c}-`) || name.startsWith(`${c}.`));
    if (chunk) problems.push(`${path}: a chunk of the testing tools or the Analyses (${chunk})`);
    for (const marker of TEST_TOOL_TEXT) {
      if (text.includes(marker)) problems.push(`${path}: testing-tool text "${marker}"`);
    }
    for (const host of OTHER_HOSTS) {
      if (text.includes(host)) problems.push(`${path}: another site's address (${host})`);
    }
    const local = new Set(
      [...text.matchAll(LOCAL_ADDRESS)]
        .map((m) => m[0])
        .filter((address) => !LIBRARY_LOCAL_DEFAULTS.has(address)),
    );
    for (const address of local) problems.push(`${path}: a local address (${address})`);
    for (const key of secretKeysIn(text)) problems.push(`${path}: a secret key (${key})`);
    if (isCode(path) && /noindex/i.test(text)) {
      problems.push(`${path}: "noindex", which keeps pages out of search engines`);
    }
    if (path.endsWith(".html") && ROBOTS_NONE.test(text)) {
      problems.push(`${path}: a robots meta tag "none", which keeps pages out of search engines`);
    }
    if (
      path === "_headers" &&
      siteWideHeaderLines(text).some((l) => /^x-robots-tag\s*:/i.test(l))
    ) {
      problems.push(
        "_headers: an X-Robots-Tag on every page, which keeps the site out of search engines",
      );
    }
    if (
      path === "robots.txt" &&
      text.split("\n").some((l) => /^\s*disallow\s*:\s*\/\s*$/i.test(l))
    ) {
      problems.push("robots.txt: `Disallow: /`, which turns every search engine away");
    }
  }
  if (!files.some((f) => f.path === "index.html")) problems.push("no index.html");
  const code = files.filter((f) => isCode(f.path));
  for (const { name, value } of expected) {
    if (!value) problems.push(`${name} is empty: the build has no value for it`);
    else if (secretKeysIn(value).length > 0) {
      problems.push(`${name} is a secret key: a build holds public values only`);
    } else if (!code.some((f) => f.text.includes(value))) {
      problems.push(`${name}: its value is in no script and no page of the build`);
    }
  }
  return problems;
}

/** Every text file under a directory, with its path relative to it. */
function readBuild(dir: string): BuiltFile[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)).split(sep).join("/"))
    .filter((path) => TEXT_FILE.test(path))
    .map((path) => ({ path, text: readFileSync(join(dir, path), "utf8") }));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [dir, ...rest] = process.argv.slice(2);
  const names: string[] = [];
  for (let i = 0; i < rest.length; i += 2) {
    if (rest[i] !== "--expect" || !rest[i + 1]) {
      console.error("usage: productionBundle.ts <dist> [--expect <VARIABLE>]...");
      process.exit(2);
    }
    names.push(rest[i + 1]);
  }
  if (!dir) {
    console.error("usage: productionBundle.ts <dist> [--expect <VARIABLE>]...");
    process.exit(2);
  }
  const files = readBuild(dir);
  const problems = bundleProblems(
    files,
    names.map((name) => ({ name, value: process.env[name] })),
  );
  for (const problem of problems) console.log(`::error::production build: ${problem}`);
  if (problems.length > 0) process.exit(1);
  console.log(`production build: ${files.length} text files read, nothing found against it`);
}

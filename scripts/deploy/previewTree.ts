// The built files of a pull request, for .github/workflows/deploy-preview.yml
// (docs/staging.md, Previews): a tree of plain files, named as the build names
// them, of a size a build may have, with none of the files wrangler reads
// instead of serving. Run by node as it is (no dependency):
//
//   node scripts/deploy/previewTree.ts <dist>
//
// Writes to $GITHUB_OUTPUT `files=` and `bytes=` (what was read), `build=` (the
// outline build the tree holds) and `largest=` (that build's largest file, by
// its path in it), for the check of the deployed site. Nothing in the tree is
// run, or read beyond the names and sizes. A name it refuses is shown with
// everything but letters, digits and ._/-@ replaced.

import { appendFileSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export interface Limits {
  /** Cloudflare's own, on the Free plan (docs/map-outlines.md, Limits): a build holds about 900. */
  files: number;
  /** A build holds about 100 MB, nearly all of it outlines. */
  bytes: number;
  /** Cloudflare's own: 25 MiB a file. */
  fileBytes: number;
  directories: number;
  /** The longest path of a build has about 60 characters. */
  path: number;
  depth: number;
  headersBytes: number;
}

export const LIMITS: Limits = {
  files: 20_000,
  bytes: 500 * 1024 * 1024,
  fileBytes: 25 * 1024 * 1024,
  directories: 1_000,
  path: 200,
  depth: 8,
  headersBytes: 64 * 1024,
};

// One part of a path. No dot first: no .assetsignore (what wrangler leaves
// out of the upload), no .env or .dev.vars, no .wrangler/deploy/config.json
// (the configuration wrangler would take instead of wrangler.jsonc), no .git
// or .npmrc. ASCII, with no space, quote, bracket, colon, backslash, backtick
// or line break: a name can go into a URL, a log line or a table as it is.
const PART = /^[A-Za-z0-9_-][A-Za-z0-9._@-]*$/;

// What wrangler, npm or node gives a meaning to, at any level, in any case.
// _headers is read by wrangler too, and is the site's own: allowed once, at
// the root. The build emits no _redirects.
const REFUSED = new Set([
  "_headers",
  "_redirects",
  "_routes.json",
  "node_modules",
  "package.json",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "tsconfig.json",
  "jsconfig.json",
]);
const REFUSED_PREFIX = /^(_worker\.|wrangler\.)/;

const OUTLINES = "map-data/outlines/";
const OUTLINE_FILE = /^map-data\/outlines\/(o[0-9]{8}-[0-9]{1,4})\/(.+)$/;

export interface Tree {
  files: number;
  bytes: number;
  build: string;
  largest: string;
}

const shown = (path: string) => path.slice(0, 120).replace(/[^A-Za-z0-9._/@-]/g, "?");

export function checkTree(root: string, limits: Limits = LIMITS): Tree {
  const top = lstatSync(root);
  if (!top.isDirectory()) throw new Error("the site is not a directory");
  let files = 0;
  let bytes = 0;
  let directories = 0;
  let build = "";
  let largest = { path: "", size: -1 };

  // Parts of the path from the root; a directory is listed once its own name
  // and place were checked.
  const walk = (parts: string[]) => {
    for (const name of readdirSync(join(root, ...parts)).sort()) {
      const here = [...parts, name];
      const path = here.join("/");
      const refuse = (why: string): never => {
        throw new Error(`${shown(path)}: ${why}`);
      };
      if (!PART.test(name)) refuse("not a name the build gives a file");
      if (path.length > limits.path || here.length > limits.depth) refuse("too long or too deep");
      const lower = name.toLowerCase();
      const headers = path === "_headers";
      if (!headers && (REFUSED.has(lower) || REFUSED_PREFIX.test(lower))) {
        refuse("a name wrangler or node gives a meaning to");
      }
      const stat = lstatSync(join(root, ...here));
      if (stat.isDirectory()) {
        if (headers) refuse("not a file");
        if (++directories > limits.directories) {
          throw new Error(`more than ${limits.directories} directories`);
        }
        walk(here);
        continue;
      }
      if (!stat.isFile()) refuse("not a plain file");
      if (stat.nlink !== 1) refuse("a file with another name (hard link)");
      if (stat.size > limits.fileBytes) refuse(`more than ${limits.fileBytes} bytes`);
      if (headers && stat.size > limits.headersBytes) {
        refuse(`more than ${limits.headersBytes} bytes`);
      }
      files += 1;
      bytes += stat.size;
      if (files > limits.files) throw new Error(`more than ${limits.files} files`);
      if (bytes > limits.bytes) throw new Error(`more than ${limits.bytes} bytes`);

      if (path.startsWith(OUTLINES)) {
        const match = OUTLINE_FILE.exec(path);
        if (!match) refuse("not a file of an outline build");
        else {
          if (build && match[1] !== build) refuse("a second outline build");
          build = match[1];
          if (stat.size > largest.size) largest = { path: match[2], size: stat.size };
        }
      }
    }
  };
  walk([]);
  if (!build) throw new Error(`no outline build under ${OUTLINES}`);
  return { files, bytes, build, largest: largest.path };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [root] = process.argv.slice(2);
  if (!root) {
    console.error("usage: previewTree.ts <dist>");
    process.exit(2);
  }
  try {
    const tree = checkTree(root);
    const lines = Object.entries(tree).map(([name, value]) => `${name}=${value}`);
    console.log(`the pull request's site: ${lines.join(", ")}`);
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
    }
  } catch (error) {
    console.log(`::error::the pull request's site: ${(error as Error).message}`);
    process.exit(1);
  }
}

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkTree, LIMITS } from "./previewTree";

const SCRIPT = fileURLToPath(new URL("./previewTree.ts", import.meta.url));
const BUILD = "o20261101-2";

const tmp = mkdtempSync(join(tmpdir(), "ac-preview-tree-test-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

/** What a build holds, and the files given on top of it. */
function site(extra: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmp, "site-"));
  const files: Record<string, string> = {
    _headers: "/*\n  X-Robots-Tag: noindex\n",
    "index.html": '<div id="app"></div>',
    "robots.txt": "User-agent: *\nDisallow: /\n",
    "assets/_plugin-vue_export-helper-BfEDZySW.js": "x",
    "assets/reactivity.esm-bundler-D2_7LVaU.js": "x",
    "assets/source-sans-3-latin-wght-normal-C8iNium2.woff2": "x",
    [`map-data/outlines/${BUILD}/root.json`]: "{}",
    [`map-data/outlines/${BUILD}/k/fr_dep_62.json`]: "{    }",
    [`map-data/outlines/${BUILD}/NOTICE.txt`]: "ODbL",
    ...extra,
  };
  for (const [path, data] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), data);
  }
  return root;
}

test("a build: what it holds", () => {
  const tree = checkTree(site());
  assert.equal(tree.files, 9);
  assert.equal(tree.build, BUILD);
  assert.equal(tree.largest, "k/fr_dep_62.json");
});

test("the names wrangler, npm or node reads, at any level and in any case", () => {
  for (const path of [
    ".assetsignore",
    ".env",
    ".dev.vars",
    ".dev.vars.staging",
    ".npmrc",
    ".git/config",
    ".wrangler/deploy/config.json",
    "assets/.hidden",
    "_worker.js",
    "_worker.js/index.js",
    "_WORKER.js",
    "_worker.ts",
    "_routes.json",
    "_redirects",
    "assets/_redirects",
    "assets/_headers",
    "_HEADERS/x",
    "_headers/x",
    "wrangler.json",
    "wrangler.jsonc",
    "Wrangler.toml",
    "package.json",
    "package-lock.json",
    "tsconfig.json",
    "assets/package.json",
    "node_modules/wrangler/index.js",
  ]) {
    if (path.toLowerCase().startsWith("_headers")) {
      const root = site();
      rmSync(join(root, "_headers"));
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), "x");
      assert.throws(() => checkTree(root), /meaning|not a file/, path);
    } else {
      assert.throws(() => checkTree(site({ [path]: "x" })), /meaning|not a name/, path);
    }
  }
});

test("names a build does not give, shown without what they hold", () => {
  for (const name of [
    "a\nb.js",
    "a\n::error::b",
    "a\r##[add-mask]b",
    "a b.js",
    "a|b`c.md",
    "<img src=x>",
    "a:b",
    "a\\b",
    "$(id).js",
    "[x](y).md",
    "é.js",
    "‮gpj.js",
    "%2e%2e",
    "x?y",
    "{a,b}.js",
  ]) {
    try {
      checkTree(site({ [`assets/${name}`]: "x" }));
      assert.fail(`taken: ${JSON.stringify(name)}`);
    } catch (error) {
      assert.match((error as Error).message, /^[A-Za-z0-9._/@?-]+: not a name/);
    }
  }
});

test("links and special files", () => {
  const file = site();
  symlinkSync("/etc/passwd", join(file, "assets", "x.txt"));
  assert.throws(() => checkTree(file), /x\.txt: not a plain file/);

  const directory = site();
  symlinkSync("/", join(directory, "assets", "all"));
  assert.throws(() => checkTree(directory), /all: not a plain file/);

  const headers = site();
  rmSync(join(headers, "_headers"));
  symlinkSync("index.html", join(headers, "_headers"));
  assert.throws(() => checkTree(headers), /_headers: not a plain file/);

  const hard = site();
  linkSync(join(hard, "index.html"), join(hard, "assets", "x.html"));
  assert.throws(() => checkTree(hard), /hard link/);

  const fifo = site();
  assert.equal(spawnSync("mkfifo", [join(fifo, "assets", "x.js")]).status, 0);
  assert.throws(() => checkTree(fifo), /not a plain file/);

  const top = join(tmp, "link");
  symlinkSync(site(), top);
  assert.throws(() => checkTree(top), /not a directory/);
});

test("sizes and counts", () => {
  const many = site();
  for (let i = 0; i < 30; i += 1) writeFileSync(join(many, "assets", `f${i}.js`), "x");
  assert.throws(() => checkTree(many, { ...LIMITS, files: 30 }), /more than 30 files/);
  assert.equal(checkTree(many).files, 39);

  const dirs = site();
  for (let i = 0; i < 12; i += 1) mkdirSync(join(dirs, "assets", `d${i}`));
  assert.throws(() => checkTree(dirs, { ...LIMITS, directories: 10 }), /more than 10 directories/);

  // Sparse files: their size, not their place on the disk.
  const large = site({ "assets/x.js": "" });
  truncateSync(join(large, "assets", "x.js"), LIMITS.fileBytes + 1);
  assert.throws(() => checkTree(large), /x\.js: more than \d+ bytes/);

  const total = site();
  for (let i = 0; i < 21; i += 1) {
    writeFileSync(join(total, "assets", `f${i}.js`), "");
    truncateSync(join(total, "assets", `f${i}.js`), LIMITS.fileBytes);
  }
  assert.throws(() => checkTree(total), /^Error: more than \d+ bytes/);

  assert.throws(
    () => checkTree(site({ _headers: "#".repeat(LIMITS.headersBytes + 1) })),
    /_headers: more than/,
  );
  assert.throws(() => checkTree(site({ "a/b/c/d/e/f/g/h/i.js": "x" })), /too deep/);
  assert.throws(() => checkTree(site({ [`${"a".repeat(201)}.js`]: "x" })), /too long/);
});

test("one outline build, and only its files where it lives", () => {
  const none = site();
  rmSync(join(none, "map-data"), { recursive: true });
  assert.throws(() => checkTree(none), /no outline build/);
  assert.throws(
    () => checkTree(site({ "map-data/outlines/o20261101-1/root.json": "{}" })),
    /second outline build/,
  );
  for (const path of ["x.json", "o2026-1/root.json", "o20261101-2x/root.json"]) {
    assert.throws(() => checkTree(site({ [`map-data/outlines/${path}`]: "{}" })), /outline build/);
  }
});

test("as the workflow calls it: outputs, or an error and none", () => {
  const call = (root: string) => {
    const output = join(tmp, "output");
    rmSync(output, { force: true });
    const r = spawnSync(process.execPath, ["--import", "tsx", SCRIPT, root], {
      env: { ...process.env, GITHUB_OUTPUT: output },
      encoding: "utf8",
    });
    return { r, output: existsSync(output) ? readFileSync(output, "utf8") : "" };
  };
  const good = call(site());
  assert.equal(good.r.status, 0, good.r.stderr);
  assert.match(
    good.output,
    /^files=9\nbytes=\d+\nbuild=o20261101-2\nlargest=k\/fr_dep_62\.json\n$/,
  );
  const bad = call(site({ "a\n::set-output name=x::y.js": "x" }));
  assert.equal(bad.r.status, 1);
  assert.equal(bad.output, "");
  assert.equal(
    bad.r.stdout,
    "::error::the pull request's site: a???set-output?name?x??y.js: not a name the build gives a file\n",
  );
});

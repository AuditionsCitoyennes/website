import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { pullOf } from "./previewPull";

const SCRIPT = fileURLToPath(new URL("./previewPull.ts", import.meta.url));
const REPO = "AuditionsCitoyennes/website";
const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);

const tmp = mkdtempSync(join(tmpdir(), "ac-preview-pull-test-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

const run = {
  event: "pull_request",
  conclusion: "success",
  path: ".github/workflows/preview-build.yml",
  head_branch: "feat/map",
  head_sha: SHA,
  head_repository: { full_name: REPO },
  // Not read: GitHub leaves it empty, or fills it with other pull requests.
  pull_requests: [{ number: 999 }],
};
const pull = {
  number: 12,
  state: "open",
  user: { login: "someone" },
  head: { ref: "feat/map", sha: SHA, repo: { full_name: REPO } },
};
const of = (r: object | undefined, pulls: object[]) =>
  pullOf({ workflow_run: r } as Parameters<typeof pullOf>[0], pulls, REPO);

function skipped(found: ReturnType<typeof pullOf>, why: RegExp) {
  assert.ok("skip" in found, JSON.stringify(found));
  assert.match(found.skip, why);
}

test("the one pull request whose head is the commit built", () => {
  assert.deepEqual(of(run, [pull]), { number: 12, sha: SHA });
  const others = [
    { ...pull, number: 13, head: { ...pull.head, ref: "other" } },
    { ...pull, number: 14, head: { ...pull.head, sha: OTHER } },
    { ...pull, number: 15, state: "closed", head: { ...pull.head, sha: OTHER } },
    { ...pull, number: 16, head: { ...pull.head, repo: { full_name: "fork/website" } } },
    { ...pull, number: 17, head: { ...pull.head, repo: null } },
    { number: 18 },
  ];
  assert.deepEqual(of(run, [...others, pull]), { number: 12, sha: SHA });
  skipped(of(run, others), /no pull request/);
});

test("no pull request, or two of the same branch and commit, open or closed", () => {
  const second = { ...pull, number: 13 };
  skipped(of(run, []), /no pull request/);
  skipped(of(run, [pull, second]), /2 pull requests/);
  skipped(of(run, [pull, { ...second, state: "closed" }]), /2 pull requests/);
  skipped(of(run, [{ ...second, state: "closed" }, pull]), /2 pull requests/);
});

test("the head moved on, or the pull request was closed", () => {
  skipped(of(run, [{ ...pull, head: { ...pull.head, sha: OTHER } }]), /moved on/);
  skipped(of(run, [{ ...pull, state: "closed" }]), /is closed/);
});

test("a fork's, or a deleted repository's", () => {
  skipped(of({ ...run, head_repository: { full_name: "fork/website" } }, [pull]), /another repo/);
  skipped(of({ ...run, head_repository: null }, [pull]), /another repo/);
  skipped(pullOf({ workflow_run: { ...run, head_repository: {} } }, [pull], ""), /another repo/);
});

test("one Dependabot opened, whoever pushed to it last or ran it again", () => {
  const bot = { ...pull, user: { login: "dependabot[bot]" } };
  skipped(of({ ...run, triggering_actor: { login: "someone" } }, [bot]), /Dependabot/);
  skipped(of(run, [{ ...pull, user: null }]), /Dependabot/);
});

test("another event, conclusion or workflow file of the same name", () => {
  skipped(of(undefined, [pull]), /not a workflow_run/);
  skipped(of({ ...run, event: "push" }, [pull]), /not for a pull request/);
  skipped(of({ ...run, conclusion: "cancelled" }, [pull]), /did not end well/);
  skipped(of({ ...run, conclusion: null }, [pull]), /did not end well/);
  skipped(of({ ...run, path: ".github/workflows/x.yml" }, [pull]), /preview-build\.yml/);
  skipped(of({ ...run, head_sha: `${SHA}\n` }, [pull]), /no commit/);
});

test("the number is a number", () => {
  for (const number of ["12", 12.5, -1, 0, undefined, "12\nsha=x"]) {
    skipped(of(run, [{ ...pull, number }]), /no number/);
  }
});

test("as the workflow calls it: outputs, or none", () => {
  const call = (pulls: unknown) => {
    const output = join(tmp, "output");
    rmSync(output, { force: true });
    writeFileSync(join(tmp, "event.json"), JSON.stringify({ workflow_run: run }));
    writeFileSync(join(tmp, "pulls.json"), JSON.stringify(pulls));
    const r = spawnSync(
      process.execPath,
      ["--import", "tsx", SCRIPT, join(tmp, "event.json"), join(tmp, "pulls.json")],
      {
        env: { ...process.env, GITHUB_REPOSITORY: REPO, GITHUB_OUTPUT: output },
        encoding: "utf8",
      },
    );
    return { r, output: existsSync(output) ? readFileSync(output, "utf8") : "" };
  };
  const found = call([[pull]]);
  assert.equal(found.r.status, 0, found.r.stderr);
  assert.equal(found.output, `number=12\nsha=${SHA}\n`);
  for (const pages of [[], [[]], [[pull], [{ ...pull, number: 13, state: "closed" }]]]) {
    const none = call(pages);
    assert.equal(none.r.status, 0, none.r.stderr);
    assert.equal(none.output, "");
    assert.match(none.r.stdout, /^nothing to deploy: /);
  }
  for (const answer of [{ message: "Not Found" }, [{ message: "Not Found" }]]) {
    const error = call(answer);
    assert.equal(error.r.status, 1);
    assert.equal(error.output, "");
  }
});

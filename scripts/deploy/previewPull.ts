// Which pull request a run of "Build preview" was for, for
// .github/workflows/deploy-preview.yml (docs/staging.md, Previews). Run by node
// as it is (no dependency):
//
//   node scripts/deploy/previewPull.ts <event.json> <pulls.json>
//
// <event.json> is the workflow_run event, <pulls.json> GitHub's answer for the
// pull requests of the run's branch, open and closed, as pages (`gh api
// --paginate --slurp`). Writes `number=` and `sha=` to $GITHUB_OUTPUT when
// there is exactly one pull request to deploy; otherwise says why and writes
// nothing: the preview is skipped, the run is not failed.
//
// The pull request is the only one, of this repository's own branch, whose
// head is the commit that was built, and it is open. A closed one keeps the
// head it had, so it counts: the run does not say which of two it was for.
// Once the head has moved on there is none: the newer commit has a run of its
// own. Who started the run, or started it again, is not looked at: it changes
// neither the pull request, nor its author, nor the commit, and only someone
// who can write here may do it.

import { appendFileSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** The file of the workflow this one follows: a name alone could be another's. */
const BUILD_WORKFLOW = ".github/workflows/preview-build.yml";

interface WorkflowRunEvent {
  workflow_run?: {
    event?: string;
    conclusion?: string | null;
    path?: string;
    head_branch?: string | null;
    head_sha?: string;
    head_repository?: { full_name?: string } | null;
  };
}

interface Pull {
  number?: number;
  state?: string;
  user?: { login?: string } | null;
  head?: { ref?: string; sha?: string; repo?: { full_name?: string } | null };
}

export type Found = { number: number; sha: string } | { skip: string };

export function pullOf(event: WorkflowRunEvent, pulls: Pull[], repository: string): Found {
  const run = event.workflow_run;
  if (!run) return { skip: "not a workflow_run event" };
  if (run.event !== "pull_request") return { skip: "the build was not for a pull request" };
  if (run.conclusion !== "success") return { skip: "the build did not end well" };
  if (run.path !== BUILD_WORKFLOW) return { skip: `the run is not ${BUILD_WORKFLOW}'s` };
  if (!repository || run.head_repository?.full_name !== repository) {
    return { skip: "the build is of another repository's branch" };
  }
  const sha = run.head_sha ?? "";
  if (!/^[0-9a-f]{40}$/.test(sha)) return { skip: "the event names no commit" };

  const found = pulls.filter(
    (pull) =>
      pull.head?.sha === sha &&
      pull.head.ref === run.head_branch &&
      pull.head.repo?.full_name === repository,
  );
  if (found.length === 0) {
    return { skip: `no pull request has ${sha} as its head: it moved on` };
  }
  if (found.length > 1) {
    return { skip: `${found.length} pull requests, open or closed, have ${sha} as head` };
  }
  const [{ number, state, user }] = found;
  if (state !== "open") return { skip: "the pull request is closed" };
  if (!user?.login || user.login === "dependabot[bot]") {
    return { skip: "no preview for a pull request Dependabot opened" };
  }
  if (!Number.isSafeInteger(number) || Number(number) <= 0) {
    return { skip: "the pull request has no number" };
  }
  return { number: Number(number), sha };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [eventFile, pullsFile] = process.argv.slice(2);
  if (!eventFile || !pullsFile) {
    console.error("usage: previewPull.ts <event.json> <pulls.json>");
    process.exit(2);
  }
  const pages = JSON.parse(readFileSync(pullsFile, "utf8")) as Pull[][];
  if (!Array.isArray(pages) || !pages.every(Array.isArray)) {
    console.log("::error::GitHub gave no list of pull requests");
    process.exit(1);
  }
  const event = JSON.parse(readFileSync(eventFile, "utf8")) as WorkflowRunEvent;
  const found = pullOf(event, pages.flat(), process.env.GITHUB_REPOSITORY ?? "");
  if ("skip" in found) {
    console.log(`nothing to deploy: ${found.skip}`);
  } else {
    console.log(`pull request #${found.number}, ${found.sha}`);
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(process.env.GITHUB_OUTPUT, `number=${found.number}\nsha=${found.sha}\n`);
    }
  }
}

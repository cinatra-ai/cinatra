// A git fetch that gets no answer never fails by itself: it holds its job until
// the job's own time limit cancels it, and a cancelled required check takes the
// candidate out of the merge queue. actions/checkout tries a FAILED fetch three
// times (10 to 20 seconds apart), so git has to end the dead transfer first.
//
// GIT_HTTP_LOW_SPEED_LIMIT / GIT_HTTP_LOW_SPEED_TIME do that for every git
// command of a job when they stand in the workflow's top-level `env:`.
//   - 1 byte per second: while the server prepares a pack it sends only a
//     5-byte keep-alive packet every 5 seconds. A higher limit would end a
//     healthy fetch in that phase.
//   - 60 seconds: longer than a whole normal fetch, and short enough that three
//     tries fit into the shortest job limit (5 minutes).
//
// Stated limit: a called workflow does not get the caller's `env:`. A workflow
// of THIS repository is followed and checked; one of another repository has to
// carry the values itself and is not read here.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const REPO_ROOT = path.resolve(fileURLToPath(import.meta.url), "..", "..", "..", "..");
const DIR = path.join(REPO_ROOT, ".github", "workflows");
const LOCAL = "./.github/workflows/";
const WANTED = { GIT_HTTP_LOW_SPEED_LIMIT: "1", GIT_HTTP_LOW_SPEED_TIME: "60" };

const workflows = new Map(
  readdirSync(DIR)
    .filter((file) => /\.ya?ml$/.test(file))
    .map((file) => [file, parse(readFileSync(path.join(DIR, file), "utf8"))]),
);

const jobsOf = (workflow) => Object.values(workflow.jobs ?? {});

function triggers(workflow) {
  const on = workflow.on;
  if (typeof on === "string") return [on];
  return Array.isArray(on) ? on : Object.keys(on ?? {});
}

/** Every workflow file whose own steps run for a merge group. */
function mergeGroupFiles() {
  const files = new Set(
    [...workflows].filter(([, workflow]) => triggers(workflow).includes("merge_group")).map(([file]) => file),
  );
  // A Set also visits the entries added while it is walked.
  for (const file of files) {
    for (const job of jobsOf(workflows.get(file))) {
      if (job.uses?.startsWith(LOCAL)) files.add(job.uses.slice(LOCAL.length));
    }
  }
  return [...files].filter((file) => jobsOf(workflows.get(file)).some((job) => job.steps)).sort();
}

describe("a dead git fetch ends before its job does", () => {
  const files = mergeGroupFiles();

  it("finds the merge-group workflows, called ones included", () => {
    expect(files).toContain("gates.yml");
    expect(files).toContain("merge-readiness-reusable.yml");
    expect(files.every((file) => existsSync(path.join(DIR, file)))).toBe(true);
  });

  it.each(files)("%s sets the git low-speed limit for all its jobs", (file) => {
    const workflow = workflows.get(file);
    expect(workflow.env ?? {}).toMatchObject(WANTED);
    for (const job of jobsOf(workflow)) {
      for (const env of [job.env, ...(job.steps ?? []).map((step) => step.env)]) {
        for (const name of Object.keys(WANTED)) {
          expect(env ?? {}, "a job or step must not override the limit").not.toHaveProperty(name);
        }
      }
    }
  });
});

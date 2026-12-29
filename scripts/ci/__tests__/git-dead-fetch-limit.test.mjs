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
//     tries fit into the shortest limit of a `merge_group` job (5 minutes).
//
// A `pull_request` job that checks out code with 3 minutes or less is read too:
// it has no `merge_group` run, but one dead fetch takes its whole limit and a
// person has to start it again. 60 seconds, a pause of at most 20 seconds and a
// second try fit into 3 minutes; a third try after two dead ones does not.
//
// Stated limit: this test reads the workflows of this repository that have one
// of these two forms themselves. A called workflow is not read, although it
// does not get the caller's `env:` and has to carry the values itself. An `env:`
// that is written as one expression, and a value that a step writes to
// GITHUB_ENV, are not read either.
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const REPO_ROOT = path.resolve(fileURLToPath(import.meta.url), "..", "..", "..", "..");
const DIR = path.join(REPO_ROOT, ".github", "workflows");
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

/** Every workflow file with a merge_group trigger and steps of its own. */
const mergeGroupFiles = [...workflows]
  .filter(([, workflow]) => triggers(workflow).includes("merge_group") && jobsOf(workflow).some((job) => job.steps))
  .map(([file]) => file)
  .sort();

const checksOut = (job) =>
  (job.steps ?? []).some((step) => String(step.uses ?? "").startsWith("actions/checkout@"));

/** Every pull_request workflow with a checkout in a job of 3 minutes or less. */
const shortCheckoutFiles = [...workflows]
  .filter(
    ([, workflow]) =>
      triggers(workflow).includes("pull_request") &&
      jobsOf(workflow).some((job) => checksOut(job) && job["timeout-minutes"] <= 3),
  )
  .map(([file]) => file)
  .sort();

const checkedFiles = [...new Set([...mergeGroupFiles, ...shortCheckoutFiles])].sort();

describe("a dead git fetch ends before its job does", () => {
  it("reads at least one workflow", () => {
    expect(mergeGroupFiles).not.toEqual([]);
    expect(shortCheckoutFiles).not.toEqual([]);
  });

  it.each(checkedFiles)("%s sets the git low-speed limit for all its jobs", (file) => {
    const workflow = workflows.get(file);
    for (const [name, value] of Object.entries(WANTED)) {
      // YAML reads an unquoted 1 as a number; the runner hands out the same text.
      expect(String(workflow.env?.[name]), name).toBe(value);
    }
    for (const job of jobsOf(workflow)) {
      for (const env of [job.env, ...(job.steps ?? []).map((step) => step.env)]) {
        for (const name of Object.keys(WANTED)) {
          expect(env ?? {}, "a job or step must not override the limit").not.toHaveProperty(name);
        }
      }
    }
  });
});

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
// carry the values itself and is not read here. A call of this repository in its
// full form with a commit runs the text of that commit; the file of this checkout
// is read for it. An `env:` that is written as one
// expression, and a value that a step writes to GITHUB_ENV, are not read either.
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const REPO_ROOT = path.resolve(fileURLToPath(import.meta.url), "..", "..", "..", "..");
const DIR = path.join(REPO_ROOT, ".github", "workflows");
const OWN_CALL = /^(?:\.|cinatra-ai\/cinatra)\/\.github\/workflows\/([^@]+)/i;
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

/** The file of this repository that a job calls, in the relative or the full form. */
const calledFile = (uses) => OWN_CALL.exec(uses ?? "")?.[1];

/** Every workflow file whose own steps run for a merge group. */
function mergeGroupFiles() {
  const files = new Set(
    [...workflows].filter(([, workflow]) => triggers(workflow).includes("merge_group")).map(([file]) => file),
  );
  // A Set also visits the entries added while it is walked.
  for (const file of files) {
    for (const job of jobsOf(workflows.get(file))) {
      const called = calledFile(job.uses);
      if (workflows.has(called)) files.add(called);
    }
  }
  return [...files].filter((file) => jobsOf(workflows.get(file)).some((job) => job.steps)).sort();
}

describe("a dead git fetch ends before its job does", () => {
  const files = mergeGroupFiles();

  it("reads at least one workflow", () => {
    expect(files).not.toEqual([]);
  });

  it("follows a call of this repository in both forms, and no other call", () => {
    expect(calledFile("./.github/workflows/a.yml")).toBe("a.yml");
    expect(calledFile("cinatra-ai/cinatra/.github/workflows/a.yml@0123abc")).toBe("a.yml");
    expect(calledFile("cinatra-ai/ci/.github/workflows/a.yml@0123abc")).toBeUndefined();
    expect(calledFile(undefined)).toBeUndefined();
  });

  it.each(files)("%s sets the git low-speed limit for all its jobs", (file) => {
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

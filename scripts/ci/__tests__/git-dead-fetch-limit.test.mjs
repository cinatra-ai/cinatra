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
// Stated limit: this test reads the workflows of this repository that have a
// `merge_group` trigger themselves. A called workflow is not read, although it
// does not get the caller's `env:` and has to carry the values itself. An `env:`
// that is written as one expression, and a value that a step writes to
// GITHUB_ENV, are not read either.
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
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

describe("a dead git fetch ends before its job does", () => {
  it("reads at least one workflow", () => {
    expect(mergeGroupFiles).not.toEqual([]);
  });

  it.each(mergeGroupFiles)("%s sets the git low-speed limit for all its jobs", (file) => {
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

// The low-speed limit ends only a transfer that goes below it, and a queue job
// stood silent in its checkout for 45 minutes with the values set. So every
// checkout of a job the queue runs also has a limit of its own on the step, and
// one repeat:
//
//   - id: checkout
//     uses: actions/checkout@...
//     timeout-minutes: 2
//     continue-on-error: true
//   - if: steps.checkout.outcome != 'success'   # and the first try's own condition
//     uses: actions/checkout@...   # the same action and the same `with:`
//     timeout-minutes: 4
//
// A job that is split off from another one must not lose the pair. The workflows
// read are those with a `merge_group` trigger and the local workflows they call.
//
// Jobs of these workflows that the queue never runs, each with its reason. The
// whole `if:` of such a job is recorded here: a changed condition is read again.
// Conditions are compared in the form normal() gives them.
const RELEASE_TAG =
  "${{ github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v') && github.repository == 'cinatra-ai/cinatra' }}";
const NOT_IN_THE_QUEUE = {
  // runs on a push that is not a release tag and on a manual run
  "build-image.yml:publish-nonrelease-image":
    "${{ !cancelled() && needs.build.result == 'success' && ((github.event_name == 'push' && !startsWith(github.ref, 'refs/tags/v')) || github.event_name == 'workflow_dispatch') }}",
  // run on a release tag push
  "build-image.yml:upgrade-proof": RELEASE_TAG,
  "build-image.yml:publish-release-image": RELEASE_TAG,
  // runs on a manual run only
  "e2e-app-suites.yml:render-smoke-e2e": "${{ github.event_name == 'workflow_dispatch' }}",
};

const LOCAL = "./.github/workflows/";

/** The merge_group workflows and, however deep, the local workflows they call. */
const queueFiles = (() => {
  const found = new Set(
    [...workflows].filter(([, workflow]) => triggers(workflow).includes("merge_group")).map(([file]) => file),
  );
  for (const file of found) {
    for (const job of jobsOf(workflows.get(file))) {
      if (job.uses?.startsWith(LOCAL)) found.add(job.uses.slice(LOCAL.length));
    }
  }
  return [...found].sort();
})();

const isCheckout = (step) => String(step?.uses ?? "").startsWith("actions/checkout@");

/** A condition without its outer blanks and its `${{ }}` wrapper. */
const bare = (condition) => String(condition ?? "").trim().replace(/^\$\{\{([\s\S]*)\}\}$/, "$1").trim();

/**
 * A condition in a form that a harmless rewriting keeps. Terms that are only joined by `&&` may stand in any
 * order, with or without brackets. With `||` or `!(` brackets carry meaning, so the whole text is compared.
 */
function normal(condition) {
  const text = bare(condition).replace(/\s+/g, " ");
  if (/\|\||! ?\(/.test(text)) return text;
  return text
    .split("&&")
    .map((term) => term.replace(/[() ]/g, ""))
    .sort()
    .join(" && ");
}

/** True when `again` runs only after a failed first try, and otherwise under the condition of the first. */
function repeats(first, again) {
  return ["!= 'success'", "== 'failure'"].some((test) => {
    const failed = `steps.${first.id}.outcome ${test}`;
    const wanted = first.if === undefined ? failed : `(${bare(first.if)}) && ${failed}`;
    return normal(again.if) === normal(wanted);
  });
}

/** The inputs of a step as the action gets them: every value as text, in no order. */
const inputs = (step) => Object.fromEntries(Object.entries(step.with ?? {}).map(([name, value]) => [name, String(value)]));

/** The positions (from 1) of the checkout steps that are not one half of a full pair. */
function unguardedCheckouts(steps) {
  const guarded = new Set();
  steps.forEach((first, at) => {
    const again = steps[at + 1];
    if (
      isCheckout(first) &&
      first.id &&
      first["timeout-minutes"] === 2 &&
      first["continue-on-error"] === true &&
      isCheckout(again) &&
      repeats(first, again) &&
      again.uses === first.uses &&
      isDeepStrictEqual(inputs(again), inputs(first)) &&
      again["timeout-minutes"] === 4 &&
      [undefined, false].includes(again["continue-on-error"])
    ) {
      guarded.add(at).add(at + 1);
    }
  });
  return steps.flatMap((step, at) => (isCheckout(step) && !guarded.has(at) ? [at + 1] : []));
}

describe("a checkout that goes silent ends long before its job does", () => {
  it.each(queueFiles)("%s gives every checkout a step limit and one repeat", (file) => {
    const unguarded = Object.entries(workflows.get(file).jobs ?? {})
      .filter(([job]) => !(`${file}:${job}` in NOT_IN_THE_QUEUE))
      .flatMap(([job, body]) => unguardedCheckouts(body.steps ?? []).map((at) => `${job}, step ${at}`));
    expect(unguarded).toEqual([]);
  });

  it.each(Object.entries(NOT_IN_THE_QUEUE))("%s is still a job the queue never runs", (name, condition) => {
    const [file, job] = name.split(":");
    expect(queueFiles).toContain(file);
    expect(normal(workflows.get(file).jobs[job]?.if)).toBe(normal(condition));
  });
});

// A test run that goes silent is ended by the limit of its own step, well before
// the 45 minutes of the job. The numbers come from the measured passing runs.
// The step is found by the command it runs, not by its name.
const SUITE_SCRIPT = "scripts/ci/required-only-root-suite.mjs";

/** "<suite> <shard>" of every `--run` call of the suite script in a `run`, the options read by name as it does. */
function suiteRuns(run) {
  const words = String(run ?? "").replace(/\\\r?\n/g, " ").replace(/["']/g, "").split(/\s+/);
  return words.flatMap((word, at) => {
    if (!word.endsWith(SUITE_SCRIPT) || words[at + 1] !== "--run") return [];
    const options = {};
    for (let i = at + 2; words[i]?.startsWith("--"); i += 2) options[words[i]] = words[i + 1];
    return [`${options["--suite"] ?? "root"} ${options["--shard"]}`];
  });
}

describe("a silent test run of a presence-degraded shard ends before its job does", () => {
  it.each([
    ["presence-degraded-root-suite-1", "root 1/2", 25],
    ["presence-degraded-root-suite-2", "root 2/2", 25],
    ["presence-degraded-agents-suite-1", "agents 1/2", 20],
    ["presence-degraded-agents-suite-2", "agents 2/2", 20],
  ])("%s limits the step that runs its tests", (job, call, minutes) => {
    const body = workflows.get("build-image.yml").jobs[job];
    const tests = body.steps.filter((s) => suiteRuns(s.run).includes(call));
    expect(tests).toHaveLength(1);
    expect(tests[0]["timeout-minutes"]).toBe(minutes);
    expect(minutes).toBeLessThan(body["timeout-minutes"]);
  });
});

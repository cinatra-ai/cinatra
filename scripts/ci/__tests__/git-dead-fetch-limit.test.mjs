// A git fetch that gets no answer never fails by itself: it holds its job until
// the job's own time limit cancels it, and a cancelled required check takes the
// candidate out of the merge queue. actions/checkout tries a FAILED fetch three
// times (10 to 20 seconds apart), so git has to end the dead transfer first.
//
// GIT_HTTP_LOW_SPEED_LIMIT / GIT_HTTP_LOW_SPEED_TIME do that for every git
// command of a job when they stand in the workflow's top-level `env:`.
//   - 1000 bytes per second, not 1: while the server prepares a pack it sends
//     only a 5-byte keep-alive packet every few seconds (git's
//     uploadpack.keepAlive, 5 by default), about 1 byte per second. That is not
//     reliably BELOW a limit of 1. Measured with a server that sends nothing
//     else, curl 8.18, 60 seconds: at limit 1 git gave up after 101 to 156
//     seconds with a packet every 5 seconds and not within 300 seconds with one
//     every 4; at limit 1000 it gave up after 60.
//   - The other side of that limit: a server that needs more than 60 seconds to
//     prepare a pack is ended too, and the fetch is tried again.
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
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const REPO_ROOT = path.resolve(fileURLToPath(import.meta.url), "..", "..", "..", "..");
const DIR = path.join(REPO_ROOT, ".github", "workflows");
const WANTED = { GIT_HTTP_LOW_SPEED_LIMIT: "1000", GIT_HTTP_LOW_SPEED_TIME: "60" };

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

/**
 * A matrix written in place, or the one `fromJSON(needs.<job>.outputs.<name>)`
 * names: that output's step is run, if it is one script of this repository.
 * Null for every other matrix.
 */
function matrixOf(workflow, job) {
  const matrix = job.strategy?.matrix;
  if (typeof matrix !== "string") return matrix ?? {};
  const [, needed, name] = /^\$\{\{\s*fromJSON\(needs\.([\w-]+)\.outputs\.([\w-]+)\)\s*\}\}$/.exec(matrix) ?? [];
  const source = workflow.jobs?.[needed];
  const [, id, key] = /^\$\{\{\s*steps\.([\w-]+)\.outputs\.([\w-]+)\s*\}\}$/.exec(source?.outputs?.[name]) ?? [];
  const run = source?.steps?.find((step) => id && step.id === id)?.run;
  const script = /^node (scripts\/[\w./-]+\.mjs)$/.exec(String(run).trim())?.[1];
  if (!script) return null;
  const dir = mkdtempSync(path.join(tmpdir(), "matrix-"));
  const out = path.join(dir, "output");
  try {
    execFileSync(process.execPath, [script], { cwd: REPO_ROOT, stdio: "ignore", env: { ...process.env, GITHUB_OUTPUT: out } });
    const line = readFileSync(out, "utf8").split("\n").find((text) => text.startsWith(`${key}=`));
    return line ? JSON.parse(line.slice(key.length + 1)) : null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Every time limit a job can have, in minutes, or null when it cannot be read. */
function limitsOf(workflow, job) {
  const limit = job["timeout-minutes"];
  if (limit === undefined) return [360];
  if (typeof limit === "number") return [limit];
  const key = /^\$\{\{\s*matrix\.([\w-]+)\s*\}\}$/.exec(String(limit))?.[1];
  if (!key) return null;
  const matrix = matrixOf(workflow, job);
  if (!matrix) return null;
  // A row without the key has a limit this cannot read.
  const rows = (matrix.include ?? []).map((row) => row[key]);
  const values = [...(Array.isArray(matrix[key]) ? matrix[key] : []), ...rows];
  return values.length && values.every((value) => typeof value === "number") ? values : null;
}

const checkoutJobs = [...workflows]
  .filter(([, workflow]) => triggers(workflow).some((name) => name === "pull_request" || name === "merge_group"))
  .flatMap(([file, workflow]) =>
    Object.entries(workflow.jobs ?? {})
      .filter(([, job]) => checksOut(job))
      .map(([name, job]) => ({ file, name, workflow, limits: limitsOf(workflow, job) })),
  );

/** Every pull_request workflow with a checkout in a job of 3 minutes or less. */
const shortCheckoutFiles = [
  ...new Set(
    checkoutJobs
      .filter((job) => triggers(job.workflow).includes("pull_request") && job.limits?.some((minutes) => minutes <= 3))
      .map((job) => job.file),
  ),
].sort();

const checkedFiles = [...new Set([...mergeGroupFiles, ...shortCheckoutFiles])].sort();

describe("a dead git fetch ends before its job does", () => {
  it("reads at least one workflow", () => {
    expect(mergeGroupFiles).not.toEqual([]);
    expect(shortCheckoutFiles).not.toEqual([]);
  });

  it("reads the time limit of every job that checks out code", () => {
    expect(checkoutJobs).not.toEqual([]);
    const unread = checkoutJobs.filter((job) => job.limits === null).map((job) => `${job.file}: ${job.name}`);
    expect(unread, "jobs whose time limit, or the matrix that gives it, this test cannot read").toEqual([]);
  });

  it("cannot read a matrix with a row that gives no time limit", () => {
    const include = [{ timeout: 5 }, { name: "no-limit" }];
    const job = { "timeout-minutes": "${{ matrix.timeout }}", strategy: { matrix: { include } } };
    expect(limitsOf({}, job)).toBeNull();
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

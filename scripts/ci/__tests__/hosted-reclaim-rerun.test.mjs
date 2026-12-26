// Hosted-runner reclaim re-run watcher (cinatra#3316, items 1 and 2): unit
// tests over the decision core and checked-out workflows.
//
// The watcher itself cannot be exercised end to end before it sits on the
// default branch — a `workflow_run` workflow only ever runs from there — so
// this suite IS the acceptance surface for the guard list: the positive case
// re-runs exactly one job, and every negative case the issue names returns a
// specific reason code and NO re-run.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";

import {
  ALLOWLIST,
  LEDGER_NAME_PREFIX,
  MAIN_HANG,
  MAIN_HANG_REASON,
  RECLAIM_MARKER,
  RERUN_REASON,
  SKIP_REASONS,
  decide,
  decideMainHang,
  ledgerArtifactName,
  ledgerRecord,
  parseLedgerArtifactName,
  parseWorkflowJobs,
  run as runWatcher,
} from "../hosted-reclaim-rerun.mjs";

const FIXTURES = path.resolve(
  fileURLToPath(import.meta.url),
  "..",
  "__fixtures__",
  "hosted-reclaim",
);

const readJson = (f) =>
  JSON.parse(fs.readFileSync(path.join(FIXTURES, f), "utf8"));
const readText = (f) => fs.readFileSync(path.join(FIXTURES, f), "utf8");

const RUN = readJson("run-failure.json");
const PULL = readJson("pull-3310.json");
const JOBS_DVV = readJson("jobs-design-visual-verify.json");
const JOBS_DLV = readJson("jobs-dashboard-live-verify.json");
const JOBS_IMG = readJson("jobs-build-image.json");
const LOG_SHUTDOWN = readText("log-shutdown.txt");
const LOG_NO_MARKER = readText("log-no-marker.txt");
const LOG_BUILD_FAILED = readText("log-build-failed.txt");

const clone = (v) => structuredClone(v);

/** The canonical reclaim input: design-visual-verify's pixel-diff job. */
const base = (over = {}) => ({
  run: clone(RUN),
  jobs: clone(JOBS_DVV),
  logByJobId: { 8800000002: LOG_SHUTDOWN },
  pullHead: PULL.head.sha,
  allowlist: ALLOWLIST,
  ...over,
});

const failedJob = (jobs) => jobs.find((j) => j.conclusion === "failure");
const stepOf = (job, name) => job.steps.find((s) => s.name === name);

function designReclaim(index) {
  const input = base();
  input.run.path = ".github/workflows/design-visual-verify.yml";
  const [, first, second] = input.jobs;
  if (index === 2) {
    [first.steps, second.steps] = [second.steps, first.steps];
    first.conclusion = "success";
    second.conclusion = "failure";
    input.logByJobId = { [second.id]: LOG_SHUTDOWN };
  }
  input.jobs.push(
    { id: 8800000004, name: "/design-fixtures pixel-diff + axe", conclusion: "failure" },
    { id: 8800000005, name: "design suite verdict", conclusion: "failure" },
  );
  return input;
}

function imageReclaim() {
  const file = ".github/workflows/build-image.yml";
  const workflow = parseYaml(fs.readFileSync(path.resolve(FIXTURES, "../../../../..", file), "utf8"));
  const image = clone(failedJob(JOBS_IMG));
  const jobs = Object.entries(workflow.jobs).map(([key, job], i) => {
    if (key === "image") return image;
    const publish = job.if?.includes("github.event_name == 'push'") && !job.if.includes("pull_request");
    return {
      id: 8800000100 + i,
      name: job.name ?? key,
      conclusion: key === "build" ? "failure" : publish ? "skipped" : "success",
    };
  });
  return base({
    run: { ...RUN, id: image.run_id, name: workflow.name, path: file },
    jobs,
    logByJobId: { [image.id]: LOG_SHUTDOWN },
  });
}

describe("workflow job definitions", () => {
  it.each(["design-visual-verify", "build-image", "dashboard-live-verify"])(
    "agrees with yaml for %s", (workflow) => {
      const file = `.github/workflows/${workflow}.yml`;
      const text = fs.readFileSync(path.resolve(FIXTURES, "../../../../..", file), "utf8");
      const expected = new Map(Object.entries(parseYaml(text).jobs).map(([key, job]) => [
        key, { name: job.name ?? key, needs: [job.needs ?? []].flat(), strategy: !!job.strategy },
      ]));
      expect(parseWorkflowJobs(text, file)).toEqual(expected);
    },
  );

  it.each([
    [" build", " Build # comment", "Build", ["build"]],
    [" 'build' # comment", " 'Build #1' # comment", "Build #1", ["build"]],
    ['\n         "build"', '\n         "Build #2" # comment', "Build #2", ["build"]],
    [" [build, 'test',]", " 'It''s done'", "It's done", ["build", "test"]],
    [' [\n         "build", # first\n\n         test,\n       ]', " Done", "Done", ["build", "test"]],
    ["\n         [build,\n          test]", " Done", "Done", ["build", "test"]],
    ["\n       - build\n       # comment\n\n       - test", " Done", "Done", ["build", "test"]],
    ["\n         - 'build' # first\n         - test", " Done", "Done", ["build", "test"]],
  ])("reads needs%s and name%s", (needs, name, display, ids) => {
    const text = 'jobs:\n   "gate":\n       needs:' + needs + "\n       name:" + name;
    expect(parseWorkflowJobs(text).get("gate")).toEqual({ name: display, needs: ids, strategy: false });
  });

  it("ignores keys in block scalar contents", () => {
    const text = "description: >\n  jobs:\n    fake:\njobs:\n  'real':\n    steps:\n      - run: |\n          name: fake\n          needs: fake";
    expect([...parseWorkflowJobs(text)]).toEqual([["real", { name: "real", needs: [], strategy: false }]]);
  });

  it("reports the source line of an invalid dependency", () => {
    const text = "jobs:\n  gate:\n    needs: [build,\n      # comment\n      bad id]";
    expect(() => parseWorkflowJobs(text, "ci.yml")).toThrow("ci.yml:5: cannot read needs item");
  });

  it.each([
    "name: &label Build", "name: *label", "name: |\n      Build", "name: >\n      Build",
    "name: Build\n      continued", 'name: "Build\\njob"', "name: 'unfinished",
    "needs: &deps [a]", "needs: *deps", "needs: [a, *b]", "needs: [a, b",
    "needs: [a,,b]", "needs: [a, 2bad]", "needs:\n      - bad id", "needs: |",
    "needs: a\n    needs: b", "name: a\n    'name': b", "<<: *defaults",
  ])("throws for %s", (field) => {
    expect(() => parseWorkflowJobs("jobs:\n  gate:\n    " + field, "ci.yml"))
      .toThrow(/ci\.yml:\d+: cannot read .+/);
  });

  it.each([
    "on: push", "jobs:", "jobs: &all\n  a:\n    name: A", "jobs:\n  bad line",
    "jobs:\n  a: *job", "jobs:\n  a: &job\n    name: A", "jobs:\n  <<: *jobs",
    "jobs:\n  a:\n    name: A\n  'a':\n    name: B",
    "jobs:\n  a:\n    name: A\njobs:\n  b:\n    name: B",
  ])("rejects an unreadable job mapping in %s", (text) => {
    expect(() => parseWorkflowJobs(text, "ci.yml")).toThrow(/ci\.yml:\d+: cannot read .+/);
  });
});

describe("hosted-reclaim-rerun: the allowlist is grounded in the live workflows", () => {
  it("carries exactly the four build jobs and their build steps", () => {
    expect(ALLOWLIST).toEqual([
      {
        workflow: "design-visual-verify",
        job: "/design-fixtures pixel-diff + axe, shard 1 of 2",
        buildStep: "Build (standalone production server)",
      },
      {
        workflow: "design-visual-verify",
        job: "/design-fixtures pixel-diff + axe, shard 2 of 2",
        buildStep: "Build (standalone production server)",
      },
      {
        workflow: "dashboard-live-verify",
        job: "/agents Playwright smoke",
        buildStep: "Build app (production)",
      },
      {
        workflow: "Build and publish image",
        job: "image",
        buildStep: "Build image (load for prod-boot e2e)",
      },
    ]);
  });

  it("uses the exact reclaim marker the runner writes", () => {
    expect(RECLAIM_MARKER).toBe("The runner has received a shutdown signal");
  });
});

describe("hosted-reclaim-rerun: the positive case", () => {
  it("makes the same decision with multiline needs on both design gates", () => {
    const input = designReclaim(1);
    const expected = decide(input);
    const text = fs.readFileSync(path.resolve(FIXTURES, "../../../../..", input.run.path), "utf8");
    input.run.path += "@refs/heads/main";
    const read = vi.spyOn(fs, "readFileSync");
    try {
      read.mockReturnValueOnce(text.replaceAll("needs: [select, pixel-diff]", "needs:\n      - select\n      - pixel-diff"));
      expect(decide(input)).toEqual(expected);
      read.mockReturnValueOnce("jobs:\n  bad: *alias");
      expect(() => decide(input)).toThrow(/design-visual-verify\.yml:2: cannot read job key/);
    } finally {
      read.mockRestore();
    }
  });

  it("matches matrix values appended to a static job name only with strategy", () => {
    const input = designReclaim(1);
    input.jobs[4].name += " (linux, 1)";
    expect(decide(input).reason).toBe(SKIP_REASONS.MULTIPLE_FAILED_JOBS);
    const text = fs.readFileSync(path.resolve(FIXTURES, "../../../../..", input.run.path), "utf8");
    const read = vi.spyOn(fs, "readFileSync");
    try {
      read.mockReturnValueOnce(text.replace("  verdict:", "  verdict:\n    strategy:\n      matrix: { shard: [1, 2] }"));
      expect(decide(input).rerun).toBe(8800000002);
    } finally {
      read.mockRestore();
    }
  });

  it.each([1, 2])("re-runs design shard %i when both gates also fail", (index) => {
    const input = designReclaim(index);
    const name = `/design-fixtures pixel-diff + axe, shard ${index} of 2`;
    const out = decide(input);
    expect(out).toEqual({
      rerun: input.jobs[index].id,
      reason: RERUN_REASON,
      workflow: "design-visual-verify",
      job: name,
      step: "Build (standalone production server)",
    });
    expect(out.skip).toBeUndefined();
  });

  it("re-runs the reclaimed smoke job (skipped conditional steps before the build are not a failure)", () => {
    const run = clone(RUN);
    run.name = "dashboard-live-verify";
    run.id = 9910000002;
    const out = decide(
      base({
        run,
        jobs: clone(JOBS_DLV),
        logByJobId: { 8800000011: LOG_SHUTDOWN },
      }),
    );
    expect(out.rerun).toBe(8800000011);
    expect(out.job).toBe("/agents Playwright smoke");
    expect(out.step).toBe("Build app (production)");
  });

  it("re-runs image when build also fails", () => {
    const input = imageReclaim();
    expect(input.jobs.filter((job) => job.conclusion === "failure").map((job) => job.name))
      .toEqual(["image", "build"]);
    const out = decide(input);
    expect(out.rerun).toBe(8800000021);
    expect(out.job).toBe("image");
    expect(out.step).toBe("Build image (load for prod-boot e2e)");
  });
});

describe("hosted-reclaim-rerun: every guard the issue names refuses the re-run", () => {
  const refuses = (input, reason) => {
    const out = decide(input);
    expect(out.rerun).toBeUndefined();
    expect(out.skip).toBe(true);
    expect(out.reason).toBe(reason);
    expect(Object.values(SKIP_REASONS)).toContain(out.reason);
    return out;
  };

  it("a job that failed for another reason (the build step FAILED, not cancelled)", () => {
    const jobs = clone(JOBS_DVV);
    const job = failedJob(jobs);
    stepOf(job, "Build (standalone production server)").conclusion = "failure";
    refuses(
      base({ jobs, logByJobId: { 8800000002: LOG_BUILD_FAILED } }),
      SKIP_REASONS.BUILD_STEP_NOT_CANCELLED,
    );
  });

  it("a cancelled run", () => {
    const run = clone(RUN);
    run.conclusion = "cancelled";
    refuses(base({ run }), SKIP_REASONS.RUN_CANCELLED);
  });

  it("a timed-out run", () => {
    const run = clone(RUN);
    run.conclusion = "timed_out";
    refuses(base({ run }), SKIP_REASONS.RUN_TIMED_OUT);
  });

  it("a successful run (nothing to re-run)", () => {
    const run = clone(RUN);
    run.conclusion = "success";
    refuses(base({ run }), SKIP_REASONS.RUN_NOT_FAILURE);
  });

  it("a head that moved on after the run started", () => {
    refuses(
      base({ pullHead: "2222222222222222222222222222222222222222" }),
      SKIP_REASONS.HEAD_MOVED,
    );
  });

  it("a second attempt (run_attempt 2 on the fresh read)", () => {
    const run = clone(RUN);
    run.run_attempt = 2;
    refuses(base({ run }), SKIP_REASONS.SECOND_ATTEMPT);
  });

  it("does not treat the design gathering check as a build job", () => {
    const input = base();
    failedJob(input.jobs).name = "/design-fixtures pixel-diff + axe";
    refuses(input, SKIP_REASONS.JOB_NOT_ALLOWLISTED);
  });

  it("a failed job outside the allowlist", () => {
    const jobs = clone(JOBS_DVV);
    failedJob(jobs).name = "conformance coverage ratchet (shrink-only)";
    refuses(base({ jobs }), SKIP_REASONS.JOB_NOT_ALLOWLISTED);
  });

  it("an allowlisted job name under the WRONG workflow", () => {
    const run = clone(RUN);
    run.name = "dashboard-live-verify";
    refuses(base({ run }), SKIP_REASONS.JOB_NOT_ALLOWLISTED);
  });

  it("an earlier step that failed", () => {
    const jobs = clone(JOBS_DVV);
    stepOf(failedJob(jobs), "install deps").conclusion = "failure";
    refuses(base({ jobs }), SKIP_REASONS.EARLIER_STEP_NOT_GREEN);
  });

  it("an earlier step that was cancelled (the reclaim landed before the build)", () => {
    const jobs = clone(JOBS_DVV);
    stepOf(failedJob(jobs), "install deps").conclusion = "cancelled";
    refuses(base({ jobs }), SKIP_REASONS.EARLIER_STEP_NOT_GREEN);
  });

  it("the shutdown marker absent from the job log", () => {
    refuses(
      base({ logByJobId: { 8800000002: LOG_NO_MARKER } }),
      SKIP_REASONS.MARKER_ABSENT,
    );
  });

  it("no log at all for the candidate job", () => {
    refuses(base({ logByJobId: {} }), SKIP_REASONS.MARKER_ABSENT);
  });

  it("a fork pull request (pull_requests[] is empty)", () => {
    const run = clone(RUN);
    run.pull_requests = [];
    refuses(base({ run }), SKIP_REASONS.NO_PULL_REQUEST_ATTACHED);
  });

  it("refuses when both design shards fail", () => {
    const input = designReclaim(1);
    input.jobs[2].conclusion = "failure";
    refuses(input, SKIP_REASONS.MULTIPLE_FAILED_JOBS);
  });

  it("refuses when image and an unrelated job fail", () => {
    const input = imageReclaim();
    input.jobs.find((job) => job.name === "Actions SHA-pin gate").conclusion = "failure";
    refuses(input, SKIP_REASONS.MULTIPLE_FAILED_JOBS);
  });

  it("counts a failed gathering job when both shards succeeded", () => {
    const input = designReclaim(1);
    for (const job of input.jobs) {
      if (job.name !== "/design-fixtures pixel-diff + axe") job.conclusion = "success";
    }
    refuses(input, SKIP_REASONS.JOB_NOT_ALLOWLISTED);
  });

  it("counts a failed unit test gate with green prerequisites alongside image", () => {
    const input = imageReclaim();
    input.jobs.find((job) => job.name === "Typecheck and unit tests").conclusion = "failure";
    refuses(input, SKIP_REASONS.MULTIPLE_FAILED_JOBS);
  });

  it("follows indirect needs only when names and dependencies resolve", () => {
    const input = designReclaim(1);
    input.jobs[3].conclusion = "success";
    const indirect = `jobs:
  shard:
    name: ${input.jobs[1].name}
  gather:
    name: ${input.jobs[3].name}
    needs: shard
  verdict:
    name: design suite verdict
    needs: gather
`;
    const read = vi.spyOn(fs, "readFileSync");
    try {
      read.mockReturnValueOnce(indirect);
      expect(decide(input).rerun).toBe(8800000002);
      read.mockReturnValueOnce(indirect.replace("needs: gather", "needs: [gather, missing]"));
      refuses(input, SKIP_REASONS.MULTIPLE_FAILED_JOBS);
      read.mockReturnValueOnce(indirect + "\n  duplicate:\n    name: design suite verdict\n");
      refuses(input, SKIP_REASONS.MULTIPLE_FAILED_JOBS);
      input.jobs[4].name = "unknown";
      refuses(input, SKIP_REASONS.MULTIPLE_FAILED_JOBS);
    } finally {
      read.mockRestore();
    }
  });

  it("counts every failure when the workflow cannot be read", () => {
    const input = designReclaim(1);
    input.run.path = ".github/workflows/missing.yml";
    refuses(input, SKIP_REASONS.MULTIPLE_FAILED_JOBS);
    input.jobs = clone(JOBS_DVV);
    expect(decide(input).rerun).toBe(8800000002);
  });

  it("two failed jobs in the same run", () => {
    const jobs = clone(JOBS_DVV);
    jobs[0].conclusion = "failure";
    jobs[0].steps = clone(failedJob(jobs).steps);
    refuses(
      base({ jobs, logByJobId: { 8800000001: LOG_SHUTDOWN, 8800000002: LOG_SHUTDOWN } }),
      SKIP_REASONS.MULTIPLE_FAILED_JOBS,
    );
  });

  it("no failed job at all", () => {
    const jobs = clone(JOBS_DVV);
    failedJob(jobs).conclusion = "cancelled";
    refuses(base({ jobs }), SKIP_REASONS.NO_FAILED_JOB);
  });

  it("a run that is not a pull_request event (push / merge_group)", () => {
    const run = clone(RUN);
    run.event = "merge_group";
    refuses(base({ run }), SKIP_REASONS.NOT_A_PULL_REQUEST_EVENT);
  });

  it("a run belonging to another repository (a fork's own Actions)", () => {
    const run = clone(RUN);
    run.repository = { full_name: "someone-else/cinatra" };
    refuses(base({ run }), SKIP_REASONS.NOT_THIS_REPOSITORY);
  });

  it("a pull-request head that could not be read", () => {
    refuses(base({ pullHead: null }), SKIP_REASONS.PULL_HEAD_UNREADABLE);
  });

  it("the build step missing from the job altogether", () => {
    const jobs = clone(JOBS_DVV);
    const job = failedJob(jobs);
    job.steps = job.steps.filter(
      (s) => s.name !== "Build (standalone production server)",
    );
    refuses(base({ jobs }), SKIP_REASONS.BUILD_STEP_MISSING);
  });
});

describe("hosted-reclaim-rerun: guard order is fail-closed", () => {
  it("refuses a second attempt even when every other guard would hold", () => {
    const run = clone(RUN);
    run.run_attempt = 2;
    const out = decide(base({ run }));
    expect(out.skip).toBe(true);
  });

  it("checks the repository before anything else", () => {
    const run = clone(RUN);
    run.repository = { full_name: "someone-else/cinatra" };
    run.event = "merge_group";
    run.conclusion = "cancelled";
    expect(decide(base({ run })).reason).toBe(SKIP_REASONS.NOT_THIS_REPOSITORY);
  });

  it("never returns both a re-run and a skip", () => {
    for (const input of [base(), base({ pullHead: null })]) {
      const out = decide(input);
      expect(Boolean(out.rerun) && Boolean(out.skip)).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// The ledger (item 3): what a re-run leaves behind, so the weekly count can be
// computed from this watcher's OWN records instead of a scrape of run logs.
// ---------------------------------------------------------------------------

describe("hosted-reclaim-rerun: the record a re-run leaves behind", () => {
  const reclaimed = () => {
    const job = clone(failedJob(JOBS_DVV));
    job.labels = ["ubuntu-latest"];
    return job;
  };

  it("records the workflow, the job id, the attempt and the runner label", () => {
    const record = ledgerRecord({
      outcome: {
        workflow: "design-visual-verify",
        job: "/design-fixtures pixel-diff + axe, shard 1 of 2",
      },
      run: clone(RUN),
      job: reclaimed(),
      at: "2026-09-03T11:00:00.000Z",
    });
    expect(record).toEqual({
      workflow: "design-visual-verify",
      jobId: "8800000002",
      attempt: 1,
      runner: "ubuntu-latest",
      at: "2026-09-03T11:00:00.000Z",
      runId: RUN.id,
    });
  });

  it("says so rather than guessing when the job carries no runner label", () => {
    const job = reclaimed();
    delete job.labels;
    const record = ledgerRecord({
      outcome: { workflow: "design-visual-verify", job: "x" },
      run: clone(RUN),
      job,
      at: "2026-09-03T11:00:00.000Z",
    });
    expect(record.runner).toBe("unknown");
  });

  it("names the artifact so the name alone IS the record, and parses back", () => {
    const record = ledgerRecord({
      outcome: { workflow: "Build and publish image", job: "image" },
      run: { ...clone(RUN), run_attempt: 2 },
      job: { id: 8800000031, labels: ["ubuntu-latest-8-cores"] },
      at: "2026-09-06T21:45:00.000Z",
    });
    const name = ledgerArtifactName(record);
    expect(name).toBe(
      "reclaim-record.build-and-publish-image.8800000031.2.ubuntu-latest-8-cores",
    );
    expect(name.startsWith(LEDGER_NAME_PREFIX)).toBe(true);
    expect(parseLedgerArtifactName(name)).toEqual({
      workflow: "Build and publish image",
      jobId: "8800000031",
      attempt: 2,
      runner: "ubuntu-latest-8-cores",
    });
  });

  it("round-trips every allowlisted workflow name", () => {
    for (const entry of ALLOWLIST) {
      const name = ledgerArtifactName({
        workflow: entry.workflow,
        jobId: "1",
        attempt: 1,
        runner: "ubuntu-latest",
      });
      expect(parseLedgerArtifactName(name).workflow).toBe(entry.workflow);
    }
  });

  it("ignores an artifact that is not one of its records", () => {
    expect(parseLedgerArtifactName("pixel-diff-report-3310")).toBeNull();
    expect(parseLedgerArtifactName("reclaim-record.design-visual-verify.1.1")).toBeNull();
    expect(
      parseLedgerArtifactName("reclaim-record.design-visual-verify.abc.1.ubuntu-latest"),
    ).toBeNull();
    expect(parseLedgerArtifactName(undefined)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// A hung build on the default branch (cinatra#6011). The fixture is the
// platform's own answer for a hung run of 2026-12-15: every name, state and time
// as reported, the ids replaced. No name here is taken from the script.
// ---------------------------------------------------------------------------

describe("hosted-reclaim-rerun: a hung required-only build on main", () => {
  const HEAD = "1".repeat(40);
  const ANSWER = readJson("hung-main-build.json");
  const hung = () => ({
    run: {
      ...clone(ANSWER.run),
      id: 9920000001,
      head_sha: HEAD,
      repository: { full_name: "cinatra-ai/cinatra" },
      html_url: "https://example.org/run",
    },
    jobs: clone(ANSWER.jobs),
    mainHead: HEAD,
  });
  const hungJob = (i) =>
    i.jobs.find((j) => j.name === "Presence-degraded build (required-only universe)");
  const buildStep = (i) => stepOf(hungJob(i), "Build against the shrunk maps (the");
  const otherJob = (i) => i.jobs.find((j) => j.name === "image");
  const HUNG_ID = hungJob(hung()).id;

  it("re-runs the one hung job", () => {
    expect(decideMainHang(hung())).toEqual({ rerun: HUNG_ID, reason: MAIN_HANG_REASON });
  });

  it.each([
    ["another repository", (i) => (i.run.repository.full_name = "someone-else/cinatra")],
    ["a pull request run", (i) => (i.run.event = "pull_request")],
    ["a push to another branch", (i) => (i.run.head_branch = "v1")],
    ["another workflow", (i) => (i.run.name = "dashboard-live-verify")],
    ["a run that failed", (i) => (i.run.conclusion = "failure")],
    ["a second attempt", (i) => (i.run.run_attempt = 2)],
    ["a newer commit on main", (i) => (i.mainHead = "2".repeat(40))],
    ["a head of main that cannot be read", (i) => (i.mainHead = null)],
    ["no jobs", (i) => (i.jobs = [])],
    ["another job that failed too", (i) => (otherJob(i).conclusion = "failure")],
    ["another job that was cancelled too", (i) => (otherJob(i).conclusion = "cancelled")],
    ["another job that did not conclude", (i) => (otherJob(i).conclusion = null)],
    ["another job cancelled alone", (i) => (hungJob(i).name = "another job")],
    ["a hung job that concluded failure", (i) => (hungJob(i).conclusion = "failure")],
    ["a build step that a cancel ended", (i) => Object.assign(buildStep(i), { status: "completed", conclusion: "cancelled" })],
    ["a build step that never started", (i) => (buildStep(i).status = "pending")],
    ["a job without a step list", (i) => (hungJob(i).steps = [])],
    ["no build step", (i) => (buildStep(i).name = "another step")],
    ["an earlier step that failed", (i) => (hungJob(i).steps[0].conclusion = "failure")],
    ["a cancel before the job's limit", (i) => (hungJob(i).completed_at = "2026-12-15T23:00:00Z")],
    ["a job without times", (i) => (hungJob(i).completed_at = null)],
  ])("does not re-run for %s", (_why, change) => {
    const input = hung();
    change(input);
    const out = decideMainHang(input);
    expect(out.rerun).toBeUndefined();
    expect(out.skip).toBe(true);
  });

  it("names the workflow, the job, the step and the limit as YAML reads build-image.yml", () => {
    const workflow = parseYaml(
      fs.readFileSync(
        path.resolve(FIXTURES, "../../../../../.github/workflows/build-image.yml"),
        "utf8",
      ),
    );
    const job = workflow.jobs["presence-degraded-build"];
    expect(workflow.name).toBe(MAIN_HANG.workflow);
    expect(job.name).toBe(MAIN_HANG.job);
    expect(job["timeout-minutes"]).toBe(MAIN_HANG.limitMinutes);
    expect(job.steps.filter((s) => s.name === MAIN_HANG.buildStep)).toHaveLength(1);
  });

  describe("the watcher itself", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "main-hang-"));
    afterEach(() => {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    });

    const watch = async (total) => {
      const { run, jobs, mainHead } = hung();
      const posts = [];
      fs.writeFileSync(path.join(dir, "event.json"), JSON.stringify({ workflow_run: run }));
      fs.writeFileSync(path.join(dir, "output"), "");
      vi.stubEnv("GITHUB_TOKEN", "fixture");
      vi.stubEnv("GITHUB_EVENT_PATH", path.join(dir, "event.json"));
      vi.stubEnv("GITHUB_OUTPUT", path.join(dir, "output"));
      vi.stubEnv("GITHUB_STEP_SUMMARY", "");
      vi.stubGlobal("fetch", async (url, options = {}) => {
        if (options.method === "POST") {
          posts.push(new URL(url).pathname);
          return new Response("{}", { status: 201 });
        }
        if (url.includes("/jobs?")) return Response.json({ total_count: total, jobs });
        if (url.endsWith("/branches/main")) return Response.json({ commit: { sha: mainHead } });
        return Response.json(run);
      });
      await runWatcher();
      return posts;
    };

    it("asks for one re-run of that job and leaves no reclaim record", async () => {
      expect(await watch(ANSWER.total_count)).toEqual([
        `/repos/cinatra-ai/cinatra/actions/jobs/${HUNG_ID}/rerun`,
      ]);
      expect(fs.readFileSync(path.join(dir, "output"), "utf8")).toBe("");
    });

    it("asks for nothing when the job listing is not whole", async () => {
      expect(await watch(101)).toEqual([]);
    });
  });
});

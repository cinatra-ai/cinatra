#!/usr/bin/env node
// Hosted-runner reclaim — one guarded automatic re-run (cinatra#3316, items 1
// and 2).
//
// WHY: GitHub's hosted runners occasionally take the machine away in the
// middle of a production build. The job's build step is then reported as
// `cancelled`, the job concludes `failure`, and the log carries the literal
// line "The runner has received a shutdown signal". Nothing about the change
// under test caused it, and a manual re-run of that ONE job passes the build.
// Until then a green pull request sits red waiting for a person to notice.
//
// WHAT THIS DOES: on the completion of one of the three build-carrying
// workflows, it requests a re-run of ONE job through the job-specific re-run
// endpoint, and only when every guard below holds. It never calls the
// run-level re-run-all-failed-jobs endpoint, never re-runs a second attempt,
// and writes nothing anywhere except its own step summary and ONE ledger
// artifact per re-run (see THE LEDGER below) — the record the weekly count is
// computed from.
//
// THE GUARDS (all of them, in this order — the first that does not hold ends
// the run with a reason code and no re-run):
//   1. the run belongs to THIS repository;
//   2. the run's event is `pull_request`;
//   3. the run's conclusion is `failure` — not cancelled, not timed out, not
//      success;
//   4. `run_attempt` reads 1 on a FRESH read of the run (attempt 2 fires the
//      watcher again; this is what stops it);
//   5. the run carries a pull request (a fork run carries none);
//   6. the run's head is still the pull request's CURRENT head (fresh read);
//   7. exactly one failed job has no failed prerequisite, and it is allowlisted.
//      GitHub also re-runs the jobs that depend on it, directly or indirectly;
//   8. that job's own build step — by its exact name — concluded `cancelled`,
//      and every step before it is green;
//   9. the job's log carries the exact reclaim marker.
//
// STATED RISK (from the issue): a log-line classification can coincide with a
// genuine failure in the same job. Guards 7-9 narrow it — the failure must be
// the build step, cancelled, with nothing broken before it — and a second
// attempt is NEVER excused: if the re-run fails, the pull request stays red.
//
// A SECOND CASE, a HUNG BUILD ON THE DEFAULT BRANCH (cinatra#6011): decideMainHang
// below holds its own guards. There the machine stops answering in the build step,
// the job runs into its own time limit, and the push run ends `cancelled` with no
// log, so the guards above can never hold. It leaves no ledger record: the weekly
// count counts reclaims, and this is not one.
//
// A step that was SKIPPED before the build step counts as green. This is not
// laxity: all four jobs carry conditional pre-build steps that skip on the
// normal path (dashboard-live-verify's "Skip stub (no dashboard-surface
// changes)" skips precisely WHEN the real build runs, and the swap steps skip
// whenever CI_BUILD_RUNNER moves the job to a larger runner). Requiring a
// literal `success` from every earlier step would mean this watcher could
// never fire. A `failure`, `cancelled` or `timed_out` earlier step still
// refuses the re-run.
//
// Pre-install-safe: node builtins only. Guard 7 reads workflow definitions
// from the watcher's default-branch checkout. For guard tests see
// scripts/ci/__tests__/hosted-reclaim-rerun.test.mjs. The watcher itself can
// only run from the default branch (that is how `workflow_run` works), so the
// unit tier is the acceptance surface until it is merged.

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

/** The only repository this watcher will ever act on. */
export const REPOSITORY = "cinatra-ai/cinatra";

/** The literal line the runner writes when it reclaims the machine. */
export const RECLAIM_MARKER = "The runner has received a shutdown signal";

/** The single reason a re-run is ever issued. */
export const RERUN_REASON = "hosted-runner-reclaim";

// The two design shards share a build step. The image job uses its id
// as its check name.
export const ALLOWLIST = Object.freeze([
  Object.freeze({
    workflow: "design-visual-verify",
    job: "/design-fixtures pixel-diff + axe, shard 1 of 2",
    buildStep: "Build (standalone production server)",
  }),
  Object.freeze({
    workflow: "design-visual-verify",
    job: "/design-fixtures pixel-diff + axe, shard 2 of 2",
    buildStep: "Build (standalone production server)",
  }),
  Object.freeze({
    workflow: "dashboard-live-verify",
    job: "/agents Playwright smoke",
    buildStep: "Build app (production)",
  }),
  Object.freeze({
    workflow: "Build and publish image",
    job: "image",
    buildStep: "Build image (load for prod-boot e2e)",
  }),
]);

/** The closed set of reasons a re-run is refused. */
export const SKIP_REASONS = Object.freeze({
  NOT_THIS_REPOSITORY: "not-this-repository",
  NOT_A_PULL_REQUEST_EVENT: "not-a-pull-request-event",
  RUN_CANCELLED: "run-cancelled",
  RUN_TIMED_OUT: "run-timed-out",
  RUN_NOT_FAILURE: "run-not-failure",
  SECOND_ATTEMPT: "second-attempt",
  NO_PULL_REQUEST_ATTACHED: "no-pull-request-attached",
  PULL_HEAD_UNREADABLE: "pull-head-unreadable",
  HEAD_MOVED: "head-moved",
  NO_FAILED_JOB: "no-failed-job",
  MULTIPLE_FAILED_JOBS: "multiple-failed-jobs",
  JOB_NOT_ALLOWLISTED: "job-not-allowlisted",
  BUILD_STEP_MISSING: "build-step-missing",
  BUILD_STEP_NOT_CANCELLED: "build-step-not-cancelled",
  EARLIER_STEP_NOT_GREEN: "earlier-step-not-green",
  MARKER_ABSENT: "marker-absent",
});

const EARLIER_STEP_OK = new Set(["success", "skipped"]);
const SHA_RE = /^[0-9a-f]{40}$/;

function workflowJobs(pathname) {
  const file = typeof pathname === "string" ? pathname.split("@", 1)[0] : null;
  if (!/^\.github\/workflows\/[\w.-]+\.ya?ml$/.test(file)) return null;
  let text;
  try {
    text = fs.readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");
  } catch {
    return null;
  }
  return parseWorkflowJobs(text, file);
}

// The actions: write watcher runs bare Node without installing dependencies.
// Keep this block YAML reader on builtins and reject unfamiliar job syntax.
export function parseWorkflowJobs(text, file = "workflow") {
  const lines = text.split(/\r?\n/).map((raw, i) => ({
    number: i + 1, indent: raw.search(/\S/), text: raw.trim(),
  })).filter((line) => line.text && !line.text.startsWith("#"));
  function fail(line, what) {
    throw new Error(`${file}:${line?.number ?? 1}: cannot read ${what}`);
  }
  function scalar(value, line, field) {
    const quoted = /^(?:'((?:[^']|'')*)'|"([^"\\]*)")(?:\s+#.*)?$/.exec(value);
    if (quoted) return quoted[1]?.replaceAll("''", "'") ?? quoted[2];
    const plain = value.replace(/\s+#.*$/, "");
    if (!plain || /^["'&*!|>[\]{}#%@\x60,]|^[-?:](?:\s|$)|:(?:\s|$)/.test(plain)) fail(line, field);
    return plain;
  }
  function id(value, line, field) {
    const key = scalar(value, line, field);
    if (!/^[A-Za-z_][\w-]*$/.test(key)) fail(line, field);
    return key;
  }
  function needs(values, line) {
    if (!values.length) fail(line, "needs");
    if (values[0].text.startsWith("[")) {
      const list = values.map((v) => v.text.replace(/\s+#.*$/, "")).join("\n");
      if (!list.endsWith("]")) fail(line, "needs list");
      const body = list.slice(1, -1).trimEnd();
      if (!body) return [];
      let row = 0;
      return body.replace(/,$/, "").split(",").map((item) => {
        row += item.split("\n").length - 1;
        return id(item.trim(), values[row], "needs item");
      });
    }
    if (/^-\s/.test(values[0].text)) {
      if (values[0].number === line.number) fail(line, "needs list");
      return values.map((item) => {
        if (item.indent !== values[0].indent || !/^-\s/.test(item.text)) fail(item, "needs list");
        return id(item.text.slice(1).trim(), item, "needs item");
      });
    }
    if (values.length > 1) fail(values[1], "needs continuation");
    return [id(values[0].text, values[0], "needs")];
  }

  const definitions = new Map();
  const root = lines[0]?.indent;
  let section;
  let i = 0;
  while (i < lines.length) {
    const header = lines[i++];
    if (header.indent !== root) continue;
    if (/^<<:/.test(header.text)) fail(header, "merge key");
    if (!/^(?:jobs|'jobs'|"jobs"):/.test(header.text)) continue;
    if (section) fail(header, "duplicate jobs key");
    section = header;
    if (!/^(?:jobs|'jobs'|"jobs"):(?:\s+#.*)?$/.test(header.text)) fail(header, "jobs mapping");
    const jobIndent = lines[i]?.indent;
    while (lines[i]?.indent > root) {
      const job = lines[i++];
      const match = /^(\S+?):(?:\s+#.*)?$/.exec(job.text);
      if (job.indent !== jobIndent || !match) fail(job, "job key");
      const key = id(match[1], job, "job key");
      if (definitions.has(key)) fail(job, `duplicate job key ${key}`);
      const definition = { name: key, needs: [], strategy: false };
      definitions.set(key, definition);
      const fields = new Set();
      const indent = lines[i]?.indent;
      while (lines[i]?.indent > jobIndent) {
        const line = lines[i++];
        const field = /^(\S+?):(?:\s+(.*))?$/.exec(line.text);
        if (line.indent !== indent || !field) fail(line, `field of job ${key}`);
        const name = id(field[1], line, `field of job ${key}`);
        if (fields.has(name)) fail(line, `duplicate ${name} key`);
        fields.add(name);
        const value = field[2] ?? "";
        const values = value && !value.startsWith("#") ? [{ ...line, text: value }] : [];
        // Consume nested steps and block scalar contents with their owning field.
        while (lines[i]?.indent > indent || (lines[i]?.indent === indent && /^-(?:\s|$)/.test(lines[i].text))) {
          values.push(lines[i++]);
        }
        if (name === "needs" && values[0]?.text.startsWith("[") &&
            lines[i]?.indent === indent && lines[i].text.startsWith("]")) {
          values.push(lines[i++]);
        }
        if (name === "strategy") definition.strategy = true;
        if (name === "name") {
          if (!values.length) fail(line, "name");
          definition.name = scalar(values[0].text, values[0], "name");
          if (values.length > 1) fail(values[1], "name continuation");
        }
        if (name === "needs") definition.needs = needs(values, line);
      }
      if (!fields.size) fail(job, `fields of job ${key}`);
    }
  }
  if (!definitions.size) fail(section ?? lines[0], "jobs mapping with at least one job");
  return definitions;
}

function independentFailures(run, jobs) {
  const failed = (Array.isArray(jobs) ? jobs : []).filter((j) => j?.conclusion === "failure");
  if (failed.length < 2) return failed;
  const definitions = workflowJobs(run?.path);
  if (!definitions) return failed;

  const patterns = [...definitions].map(([key, { name, strategy }]) => {
    const parts = name.split(/\$\{\{.*?\}\}/)
      .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    const suffix = strategy && parts.length === 1 ? String.raw`(?: \(.+\))?` : "";
    return [key, new RegExp(`^${parts.join(".+")}${suffix}$`)];
  });
  const keys = failed.map(({ name }) => {
    const matches = patterns.filter(([, pattern]) => pattern.test(name));
    return matches.length === 1 ? matches[0][0] : null;
  });
  const failedKeys = new Set(keys);
  return failed.filter((_, i) => {
    if (!keys[i]) return true;
    // Resolve every branch before discounting a failure, even after a match.
    const ancestors = new Set(definitions.get(keys[i]).needs);
    for (const key of ancestors) {
      const job = definitions.get(key);
      if (!job || key === keys[i]) return true;
      for (const need of job.needs) ancestors.add(need);
    }
    return ![...ancestors].some((key) => failedKeys.has(key));
  });
}

/**
 * Apply the reclaim guards to the run and its independent failures.
 *
 * @param {object} input
 * @param {object} input.run          a FRESH read of the triggering run.
 * @param {object[]} input.jobs       the run's jobs (`?filter=latest`).
 * @param {Record<string, string>} input.logByJobId  job id -> job log text.
 * @param {string|null} input.pullHead the pull request's CURRENT head sha.
 * @param {object[]} [input.allowlist]
 * @param {string} [input.repository]
 * @returns {{rerun: number, reason: string, workflow: string, job: string, step: string}
 *          | {skip: true, reason: string, detail: string}}
 */
export function decide(input) {
  return decideFailures(input, independentFailures(input.run, input.jobs));
}

function decideFailures({
  run,
  logByJobId,
  pullHead,
  allowlist = ALLOWLIST,
  repository = REPOSITORY,
}, failed) {
  const skip = (reason, detail) => ({ skip: true, reason, detail });

  // 1. This repository, and no other.
  const fullName = run && run.repository ? run.repository.full_name : undefined;
  if (fullName !== repository) {
    return skip(
      SKIP_REASONS.NOT_THIS_REPOSITORY,
      `the run belongs to ${fullName ?? "an unreadable repository"}, not ${repository}`,
    );
  }

  // 2. A pull request run. Push and merge_group runs share heads with open
  //    pull requests, so this is checked on its own and not inferred.
  if (run.event !== "pull_request") {
    return skip(
      SKIP_REASONS.NOT_A_PULL_REQUEST_EVENT,
      `the run's event is ${run.event ?? "unreadable"}`,
    );
  }

  // 3. Failure, and only failure.
  if (run.conclusion === "cancelled") {
    return skip(SKIP_REASONS.RUN_CANCELLED, "the run was cancelled");
  }
  if (run.conclusion === "timed_out") {
    return skip(SKIP_REASONS.RUN_TIMED_OUT, "the run timed out");
  }
  if (run.conclusion !== "failure") {
    return skip(
      SKIP_REASONS.RUN_NOT_FAILURE,
      `the run concluded ${run.conclusion ?? "unreadable"}`,
    );
  }

  // 4. First attempt only. This is what makes the re-run happen at most once.
  if (run.run_attempt !== 1) {
    return skip(
      SKIP_REASONS.SECOND_ATTEMPT,
      `run_attempt reads ${run.run_attempt} on a fresh read — a second attempt is never excused`,
    );
  }

  // 5. A pull request must be attached (a fork run carries none).
  const pulls = Array.isArray(run.pull_requests) ? run.pull_requests : [];
  if (pulls.length === 0) {
    return skip(
      SKIP_REASONS.NO_PULL_REQUEST_ATTACHED,
      "the run carries no pull request (a fork run, or a run outside the pull-request flow)",
    );
  }

  // 6. The head must still be the pull request's current head.
  if (typeof pullHead !== "string" || !SHA_RE.test(pullHead)) {
    return skip(
      SKIP_REASONS.PULL_HEAD_UNREADABLE,
      "the pull request's current head could not be read — refusing rather than guessing",
    );
  }
  if (run.head_sha !== pullHead) {
    return skip(
      SKIP_REASONS.HEAD_MOVED,
      `the run tested ${run.head_sha} but the pull request now points at ${pullHead}`,
    );
  }

  // 7. Exactly one independent failure, and it is allowlisted.
  if (failed.length === 0) {
    return skip(SKIP_REASONS.NO_FAILED_JOB, "no job in the run concluded failure");
  }
  if (failed.length > 1) {
    return skip(
      SKIP_REASONS.MULTIPLE_FAILED_JOBS,
      `${failed.length} jobs failed independently (${failed.map((j) => j.name).join(", ")})`,
    );
  }
  const job = failed[0];
  const entry = allowlist.find(
    (e) => e.workflow === run.name && e.job === job.name,
  );
  if (!entry) {
    return skip(
      SKIP_REASONS.JOB_NOT_ALLOWLISTED,
      `${run.name ?? "an unnamed workflow"} / ${job.name ?? "an unnamed job"} is not a build-carrying job this watcher may re-run`,
    );
  }

  // 8. The build step is the cancelled one, and nothing broke before it.
  const steps = [...(Array.isArray(job.steps) ? job.steps : [])].sort(
    (a, b) => (a.number ?? 0) - (b.number ?? 0),
  );
  const at = steps.findIndex((s) => s.name === entry.buildStep);
  if (at === -1) {
    return skip(
      SKIP_REASONS.BUILD_STEP_MISSING,
      `the job ran no step named '${entry.buildStep}' — the workflow changed and this allowlist is stale`,
    );
  }
  if (steps[at].conclusion !== "cancelled") {
    return skip(
      SKIP_REASONS.BUILD_STEP_NOT_CANCELLED,
      `'${entry.buildStep}' concluded ${steps[at].conclusion ?? "unreadable"} — the job failed on its own merits`,
    );
  }
  const broken = steps
    .slice(0, at)
    .find((s) => !EARLIER_STEP_OK.has(s.conclusion));
  if (broken) {
    return skip(
      SKIP_REASONS.EARLIER_STEP_NOT_GREEN,
      `'${broken.name}' concluded ${broken.conclusion ?? "unreadable"} before the build step`,
    );
  }

  // 9. The reclaim marker, verbatim, in that job's own log.
  const logs = logByJobId ?? {};
  const log = logs[job.id];
  if (typeof log !== "string" || !log.includes(RECLAIM_MARKER)) {
    return skip(
      SKIP_REASONS.MARKER_ABSENT,
      "the job log does not carry the reclaim marker",
    );
  }

  return {
    rerun: job.id,
    reason: RERUN_REASON,
    workflow: entry.workflow,
    job: entry.job,
    step: entry.buildStep,
  };
}

// ---------------------------------------------------------------------------
// A HUNG BUILD ON THE DEFAULT BRANCH (cinatra#6011).
//
// The machine of the required-only build job sometimes stops answering in the
// build step. Nothing the runner itself has to do happens then: the step's own
// time limit does not end the step, the cancel at the job's limit is not
// acknowledged, and no log is uploaded. The platform closes the job as
// `cancelled`, and the build of the default branch stays cancelled until a
// person re-runs it. This re-runs that ONE job, once.
// ---------------------------------------------------------------------------

/**
 * The job, its build step, and the job's own limit in build-image.yml. The step
 * is named as the platform reports it: its `name:` there is not quoted, and YAML
 * ends such a value at " #", so the rest of that line is a comment.
 */
export const MAIN_HANG = Object.freeze({
  workflow: "Build and publish image",
  job: "Presence-degraded build (required-only universe)",
  buildStep: "Build against the shrunk maps (the",
  limitMinutes: 25,
});

/** The reason code of that re-run. */
export const MAIN_HANG_REASON = "hung-build-on-main";

/**
 * Every condition must hold; the first that does not is returned as `detail`.
 *
 * @param {object} input
 * @param {object} input.run           a FRESH read of the triggering run.
 * @param {object[]} input.jobs        ALL of the run's latest jobs.
 * @param {string|null} input.mainHead the default branch's CURRENT head sha.
 */
export function decideMainHang({ run, jobs, mainHead }) {
  const skip = (detail) => ({ skip: true, reason: "not-a-hung-main-build", detail });
  if (run?.repository?.full_name !== REPOSITORY) return skip("the run belongs to another repository");
  if (run.event !== "push" || run.head_branch !== "main") return skip("the run is not a push to main");
  if (run.name !== MAIN_HANG.workflow) return skip("the run is of another workflow");
  if (run.conclusion !== "cancelled") return skip(`the run concluded ${run.conclusion ?? "unreadable"}`);
  if (run.run_attempt !== 1) return skip("a second attempt is never re-run");
  // A newer commit on main cancels this run by design, and its own run decides.
  if (!SHA_RE.test(mainHead ?? "") || run.head_sha !== mainHead) {
    return skip("the run's commit is not the current head of main");
  }

  const open = (Array.isArray(jobs) ? jobs : []).filter((j) => !EARLIER_STEP_OK.has(j.conclusion));
  const job = open[0];
  if (open.length !== 1 || job.name !== MAIN_HANG.job || job.conclusion !== "cancelled") {
    return skip("the hung build job is not the one job that did not pass");
  }
  const steps = [...(job.steps ?? [])].sort((a, b) => a.number - b.number);
  const at = steps.findIndex((s) => s.name === MAIN_HANG.buildStep);
  // A step that a cancel really ended carries a conclusion; a hung one never gets one.
  if (at === -1 || steps[at].status !== "in_progress" || steps[at].conclusion) {
    return skip("the build step is not the step that never ended");
  }
  if (steps.slice(0, at).some((s) => !EARLIER_STEP_OK.has(s.conclusion))) {
    return skip("a step before the build step is not green");
  }
  // A person's cancel ends the job before its limit.
  const minutes = (Date.parse(job.completed_at) - Date.parse(job.started_at)) / 60000;
  if (!(minutes >= MAIN_HANG.limitMinutes)) return skip("the job did not run into its own time limit");
  return { rerun: job.id, reason: MAIN_HANG_REASON };
}

// ---------------------------------------------------------------------------
// THE LEDGER (cinatra#3316, item 3).
//
// The weekly count must come from this watcher's OWN records, never from a
// scrape of run logs. Every re-run this watcher issues therefore uploads one
// artifact whose NAME carries the whole record:
//
//   reclaim-record.<workflow slug>.<job id>.<attempt>.<runner label slug>
//
// The name is the ledger. A count then needs the artifacts LISTING alone — no
// download, no unzip, and no dependence on the artifact's bytes still being
// retained. The uploaded file carries the same record in readable form for a
// person who opens it.
//
// Slugs hold `[a-z0-9-]` only, so the dot separator can never appear inside a
// field and the name parses back unambiguously.
// ---------------------------------------------------------------------------

/** Every ledger artifact name starts with this. */
export const LEDGER_NAME_PREFIX = "reclaim-record.";

/** The file the watcher writes next to the name, for a human reader. */
export const LEDGER_FILE = "reclaim-record.json";

/** `Build and publish image` -> `build-and-publish-image`. */
export function slug(value) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * The record a re-run leaves behind.
 *
 * @param {object} input
 * @param {{workflow: string, job: string}} input.outcome the decide() result.
 * @param {object} input.run   the fresh read of the triggering run.
 * @param {object} input.job   the reclaimed job, as the jobs API returned it.
 * @param {string} [input.at]  the instant, ISO-8601 (defaults to now).
 * @returns {{workflow: string, jobId: string, attempt: number, runner: string,
 *            at: string, runId: number}}
 */
export function ledgerRecord({ outcome, run, job, at }) {
  const labels = Array.isArray(job && job.labels) ? job.labels : [];
  return {
    workflow: outcome.workflow,
    jobId: String(job.id),
    // The attempt the RECLAIM happened on. A second attempt that is reclaimed
    // again is a record of its own, which is what "counted separately" means.
    attempt: Number(run.run_attempt) || 1,
    runner: labels.length > 0 ? String(labels[0]) : "unknown",
    at: at ?? new Date().toISOString(),
    runId: Number(run.id),
  };
}

/** The artifact name that IS the record. */
export function ledgerArtifactName(record) {
  return [
    "reclaim-record",
    slug(record.workflow),
    slug(record.jobId),
    slug(String(record.attempt)),
    slug(record.runner),
  ].join(".");
}

/**
 * The inverse. Returns null for any artifact that is not a ledger record, so a
 * listing of the whole repository's artifacts can be handed in as-is.
 *
 * @param {string} name
 * @returns {{workflow: string, jobId: string, attempt: number, runner: string} | null}
 */
export function parseLedgerArtifactName(name) {
  if (typeof name !== "string" || !name.startsWith(LEDGER_NAME_PREFIX)) return null;
  const parts = name.split(".");
  if (parts.length !== 5) return null;
  const [, workflowSlug, jobId, attempt, runner] = parts;
  if (!/^[0-9]+$/.test(jobId) || !/^[0-9]+$/.test(attempt)) return null;
  if (workflowSlug.length === 0 || runner.length === 0) return null;
  // Report the workflow under its real name where the allowlist knows the slug;
  // an unknown slug is reported as itself rather than dropped, so a stale
  // allowlist can never make a real reclaim disappear from the count.
  const known = ALLOWLIST.find((e) => slug(e.workflow) === workflowSlug);
  return {
    workflow: known ? known.workflow : workflowSlug,
    jobId,
    attempt: Number(attempt),
    runner,
  };
}

// ---------------------------------------------------------------------------
// The thin runner. Reads the event, performs the fresh reads, calls decide,
// and records the outcome in this run's OWN step summary. It posts nothing on
// the pull request and opens nothing.
// ---------------------------------------------------------------------------

const API = process.env.GITHUB_API_URL || "https://api.github.com";

const headers = (token) => ({
  accept: "application/vnd.github+json",
  authorization: `Bearer ${token}`,
  "x-github-api-version": "2022-11-28",
  "user-agent": "cinatra-hosted-reclaim-rerun",
});

async function readJson(url, token) {
  const res = await fetch(url, { headers: headers(token) });
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status}`);
  return res.json();
}

/**
 * The job-log endpoint answers with a redirect to a SIGNED storage URL. The
 * signed URL must be fetched WITHOUT the API authorization header (storage
 * rejects two authentication mechanisms), so the redirect is followed by hand.
 * An unreadable log is an empty string: the marker guard then refuses.
 */
export async function readJobLog(url, token, doFetch = fetch) {
  const res = await doFetch(url, { headers: headers(token), redirect: "manual" });
  if (res.status >= 300 && res.status < 400) {
    const location = res.headers.get("location");
    if (!location) return "";
    const signed = await doFetch(location);
    return signed.ok ? signed.text() : "";
  }
  return res.ok ? res.text() : "";
}

/** The job-specific re-run endpoint; a refused request fails the watcher. */
async function rerunJob(base, jobId, token) {
  const res = await fetch(`${base}/actions/jobs/${jobId}/rerun`, {
    method: "POST",
    headers: { ...headers(token), "content-type": "application/json" },
    body: "{}",
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(
      `POST ${base}/actions/jobs/${jobId}/rerun -> ${res.status} ${body.slice(0, 400)}`,
    );
  }
}

function record(lines) {
  const text = `${lines.join("\n")}\n`;
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (file) fs.appendFileSync(file, text);
  process.stdout.write(text);
}

export async function run() {
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!token) throw new Error("GITHUB_TOKEN is not set");
  if (!eventPath) throw new Error("GITHUB_EVENT_PATH is not set");

  const event = JSON.parse(fs.readFileSync(eventPath, "utf8"));
  const trigger = event.workflow_run;
  if (!trigger) throw new Error("the event payload carries no workflow_run");

  // Guard 1 before ANY request: never build a URL out of a foreign repository.
  const triggerRepo = trigger.repository ? trigger.repository.full_name : undefined;
  if (triggerRepo !== REPOSITORY) {
    record([
      "## Hosted-runner reclaim: no re-run",
      "",
      `- decision: \`${SKIP_REASONS.NOT_THIS_REPOSITORY}\``,
      `- detail: the triggering run belongs to ${triggerRepo ?? "an unreadable repository"}`,
    ]);
    return;
  }
  const runId = Number(trigger.id);
  if (!Number.isSafeInteger(runId) || runId <= 0) {
    throw new Error(`the event payload carries an unusable run id: ${trigger.id}`);
  }

  const base = `${API}/repos/${REPOSITORY}`;
  // FRESH reads: run_attempt and the conclusion may both have moved on since
  // the event was queued.
  const runNow = await readJson(`${base}/actions/runs/${runId}`, token);
  const listing = await readJson(
    `${base}/actions/runs/${runId}/jobs?filter=latest&per_page=100`,
    token,
  );
  const jobs = listing.jobs ?? [];

  if (runNow.event === "push") {
    const mainHead = (await readJson(`${base}/branches/main`, token)).commit?.sha ?? null;
    // A listing that is not whole could hide another job that did not pass.
    const whole = listing.total_count === jobs.length ? jobs : [];
    const hang = decideMainHang({ run: runNow, jobs: whole, mainHead });
    if (!hang.skip) await rerunJob(base, hang.rerun, token);
    record([
      `## Hung build on main: ${hang.skip ? "no re-run" : "one job re-run"}`,
      "",
      `- decision: \`${hang.reason}\``,
      `- detail: ${hang.detail ?? `${MAIN_HANG.job} never ended its build step`}`,
      `- source run: ${runNow.html_url}`,
    ]);
    return;
  }

  let pullHead = null;
  const pulls = Array.isArray(runNow.pull_requests) ? runNow.pull_requests : [];
  const number = pulls.length > 0 ? Number(pulls[0].number) : NaN;
  if (Number.isSafeInteger(number) && number > 0) {
    try {
      const pull = await readJson(`${base}/pulls/${number}`, token);
      pullHead = pull && pull.head ? pull.head.sha : null;
    } catch {
      pullHead = null;
    }
  }

  // Fetch the log for the ONE candidate job only — never for the whole run.
  const logByJobId = {};
  const failed = independentFailures(runNow, jobs);
  if (failed.length === 1) {
    const candidate = failed[0];
    const allowlisted = ALLOWLIST.some(
      (e) => e.workflow === runNow.name && e.job === candidate.name,
    );
    if (allowlisted) {
      logByJobId[candidate.id] = await readJobLog(
        `${base}/actions/jobs/${candidate.id}/logs`,
        token,
      );
    }
  }

  const outcome = decideFailures({ run: runNow, logByJobId, pullHead }, failed);
  const runUrl =
    runNow.html_url ||
    `https://github.com/${REPOSITORY}/actions/runs/${runId}`;

  if (outcome.skip) {
    record([
      "## Hosted-runner reclaim: no re-run",
      "",
      `- decision: \`${outcome.reason}\``,
      `- detail: ${outcome.detail}`,
      `- source run: ${runUrl}`,
    ]);
    return;
  }

  await rerunJob(base, outcome.rerun, token);

  // The record this re-run leaves behind. The artifact NAME is the ledger
  // entry; the file carries the same record in readable form. Written only
  // here — a refusal leaves no record, because nothing was reclaimed.
  const ledger = ledgerRecord({
    outcome,
    run: runNow,
    job: jobs.find((j) => j.id === outcome.rerun),
  });
  const ledgerName = ledgerArtifactName(ledger);
  fs.writeFileSync(
    path.join(process.env.GITHUB_WORKSPACE || process.cwd(), LEDGER_FILE),
    `${JSON.stringify({ ...ledger, runUrl }, null, 2)}\n`,
  );
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `ledger_name=${ledgerName}\n`);
  }

  record([
    "## Hosted-runner reclaim: one job re-run",
    "",
    `- job: \`${outcome.job}\` (${outcome.workflow})`,
    `- reason: \`${outcome.reason}\` — '${outcome.step}' concluded cancelled with the reclaim marker in its log, every earlier step green`,
    `- source run: ${runUrl}`,
    "",
    `- record: \`${ledgerName}\` (the weekly count reads these records, never the run logs)`,
    "",
    "Only this one job was re-run, and only once: attempt 2 fires this watcher again and the attempt guard stops it. If the second attempt fails, the pull request stays red.",
  ]);
}

const invoked =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invoked) {
  run().catch((error) => {
    // Fail VISIBLY: a watcher that cannot evaluate its own inputs must never
    // read as "nothing to do".
    console.error(`::error::hosted-reclaim-rerun: ${error && error.message ? error.message : error}`);
    process.exit(1);
  });
}

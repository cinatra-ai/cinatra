#!/usr/bin/env node
/** Conservative CI impact selection. Unknown inputs retain the full gate set. */
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/**
 * What the step tests in a real browser read: anything under tests/e2e/steps/
 * but its Markdown, and the workflow file that runs them, so that editing the
 * job runs it. A pull request that changes none of these skips the job.
 */
export const STEPS_BROWSER_WORKFLOW = ".github/workflows/build-image.yml";
export const readsStepsBrowser = (path) =>
  (path.startsWith("tests/e2e/steps/") && !path.endsWith(".md")) || path === STEPS_BROWSER_WORKFLOW;

export function selectCiImpact({ event, draft = false, files }) {
  const all = { unit: true, runtime: true, notifications: true, agents: true };
  const none = { unit: false, runtime: false, notifications: false, agents: false };
  let selected = { ...all };
  let reason = "non-PR events have no path-based skips";
  // The step tests in a real browser follow their own inputs, never the
  // full-gates fallback below: most pull requests select every other gate.
  let stepsBrowser = true;
  let stepsBrowserReason = reason;
  if (event === "pull_request" && Array.isArray(files) && files.length > 0 && files.every((p) => typeof p === "string" && p.length > 0)) {
    selected = { ...none };
    reason = "only documented test or documentation paths changed";
    const stepsInput = files.find(readsStepsBrowser);
    stepsBrowser = stepsInput !== undefined;
    stepsBrowserReason = stepsBrowser
      ? `${stepsInput} changed`
      : `no change under tests/e2e/steps/ (Markdown aside) or to ${STEPS_BROWSER_WORKFLOW}`;
    for (const path of files) {
      if (path.startsWith("docs/") || path.endsWith(".md")) continue;
      // These suites are independently wired, and are absent from the runtime
      // image's production build inputs. Configs/helpers outside these exact
      // roots deliberately fall through to all gates.
      if (/^tests\/e2e\/design\//.test(path)) continue;
      if (/^tests\/e2e\/notifications\//.test(path)) { selected.notifications = true; continue; }
      if (/^scripts\/(?:audit|ci)\/__tests__\/.*\.test\.mjs$/.test(path)) { selected.unit = true; continue; }
      selected = { ...all };
      reason = `full gates: runtime, shared, or unclassified input ${path}`;
      break;
    }
  } else if (event === "pull_request") {
    reason = "changed-file inventory missing or malformed; full gates";
    stepsBrowserReason = reason;
  }
  return {
    skip: event === "pull_request" && (draft || !Object.values(selected).some(Boolean)),
    skip_unit: event === "pull_request" && (draft || !selected.unit),
    skip_feedback: !selected.unit,
    skip_runtime: event === "pull_request" && (draft || !selected.runtime),
    skip_notifications: event === "pull_request" && (draft || !selected.notifications),
    skip_agents: !selected.agents,
    skip_steps_browser: event === "pull_request" && (draft || !stepsBrowser),
    reason,
    // Names why the step tests in a real browser run or skip. Like `reason`,
    // it stays out of the job outputs: it can carry a changed file's name.
    steps_browser_reason: event === "pull_request" && draft
      ? "a draft pull request; the job runs once it is ready for review"
      : stepsBrowserReason,
  };
}

/** Read all changed paths at the event's frozen head, including rename sources.
 * GitHub caps this endpoint at 3000 files. Missing/truncated/stale inventories
 * deliberately return undefined, which selects every gate.
 */
export async function changedPrPaths({ event, repository, request }) {
  const pr = event?.pull_request;
  if (!pr || !Number.isInteger(pr.number) || !pr.head?.sha || !pr.base?.sha || !/^[^/]+\/[^/]+$/.test(repository ?? "")) return undefined;
  const url = `/repos/${repository}/pulls/${pr.number}`;
  const before = await request(url);
  if (before.head?.sha !== pr.head.sha || before.base?.sha !== pr.base.sha || !Number.isInteger(before.changed_files) || before.changed_files < 1 || before.changed_files > 3000) return undefined;
  const paths = [];
  let seen = 0;
  for (let page = 1; seen < before.changed_files; page += 1) {
    const rows = await request(`${url}/files?per_page=100&page=${page}`);
    if (!Array.isArray(rows) || rows.length === 0 || rows.length > 100) return undefined;
    for (const row of rows) {
      if (typeof row.filename !== "string" || !row.filename || !["added", "modified", "removed", "renamed", "copied", "changed", "unchanged"].includes(row.status)) return undefined;
      paths.push(row.filename);
      if (row.status === "renamed") {
        if (typeof row.previous_filename !== "string" || !row.previous_filename) return undefined;
        paths.push(row.previous_filename);
      }
    }
    seen += rows.length;
  }
  const after = await request(url);
  if (seen !== before.changed_files || after.head?.sha !== pr.head.sha || after.base?.sha !== pr.base.sha || after.changed_files !== before.changed_files) return undefined;
  return [...new Set(paths)];
}

// Reject partial dates and impossible days that Date.parse would normalize.
function runTimestamp(value) {
  if (typeof value !== "string") return NaN;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return NaN;
  const iso = new Date(time).toISOString();
  return value === iso || value === iso.replace(".000Z", "Z") ? time : NaN;
}

const QUEUE_BRANCH = /^gh-readonly-queue\/main\/pr-\d+-([a-f0-9]{40})$/;

/** Only the newest run can attest to the landed commit. Never search past a
 * failed run or trust a partial page that could hide a newer result. */
export async function groupTestResult({ event, ref, repository, sha, before, request, workflowRef }) {
  const no = (group_reason) => ({ tested_in_group: false, group_run: "", group_reason });
  if (event !== "push" || ref !== "refs/heads/main") return no("Only pushes to main can reuse queue tests.");
  // e2e-app-suites also calls this CLI, but runs its own tests.
  if (workflowRef && !workflowRef.startsWith(`${repository}/${STEPS_BROWSER_WORKFLOW}@`)) {
    return no("Only build-image can reuse its queue tests.");
  }
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? "") || !/^[a-f0-9]{40}$/.test(sha ?? "")) {
    return no("Missing or invalid repository or commit.");
  }
  if (!/^[a-f0-9]{40}$/.test(before ?? "") || /^0+$/.test(before)) return no("Missing or invalid previous commit.");
  try {
    const response = await request(`/repos/${repository}/actions/workflows/build-image.yml/runs?head_sha=${sha}&event=merge_group&per_page=100`);
    if (!response.ok) return no(`Queue lookup failed (HTTP ${response.status}).`);
    const { total_count, workflow_runs: runs } = await response.json();
    if (!Array.isArray(runs) || runs.length !== total_count || runs.length > 100) {
      return no("Incomplete queue run listing.");
    }
    if (!runs.length) return no("No merge group run for this commit.");
    let newest;
    let newestTime;
    const ids = new Set();
    for (const run of runs) {
      const created = runTimestamp(run?.created_at);
      if (!Number.isSafeInteger(run?.id) || run.id <= 0 || ids.has(run.id) ||
          !Number.isFinite(created) || run.head_sha !== sha || run.event !== "merge_group" ||
          typeof run.path !== "string" || run.path.replace(/@[^@\s]+$/, "") !== STEPS_BROWSER_WORKFLOW ||
          run.head_repository?.full_name !== repository ||
          typeof run.head_branch !== "string" || !QUEUE_BRANCH.test(run.head_branch) ||
          typeof run.status !== "string" || !run.status || !(run.conclusion === null || typeof run.conclusion === "string")) {
        return no("Malformed or mismatched merge group run.");
      }
      ids.add(run.id);
      if (!newest || created > newestTime || (created === newestTime && run.id > newest.id)) {
        newest = run;
        newestTime = created;
      }
    }
    if (newest.status !== "completed" || newest.conclusion !== "success") {
      return no(`Newest merge group run ${newest.id} did not complete successfully.`);
    }
    // Several gates compare with a base. The group's is the commit its branch
    // is named after, a push's is `before`; reuse only when they are the same.
    if (QUEUE_BRANCH.exec(newest.head_branch)[1] !== before) {
      return no(`Merge group run ${newest.id} compared with another base than this push.`);
    }
    return { tested_in_group: true, group_run: String(newest.id),
      group_reason: `Reusing tests from successful merge group run ${newest.id} for ${sha}.` };
  } catch (error) {
    return no(error?.name === "TimeoutError" ? "Queue lookup timed out." : "Queue lookup unavailable or malformed.");
  }
}

/**
 * The one place where the queue's result switches work off. Every job that tests
 * already follows a skip output (a job that must start on every candidate has
 * its steps follow one), so no job condition names the queue's answer. The image
 * has its own output: it is built as the path selection says, whatever the queue
 * ran.
 */
export function withQueueReuse(plan, evidence) {
  const result = { ...plan, skip_image: plan.skip_runtime, ...evidence };
  if (evidence.tested_in_group === true) {
    for (const key of Object.keys(plan)) if (key === "skip" || key.startsWith("skip_")) result[key] = true;
  }
  return result;
}

function githubRequest(path) {
  return fetch(`${process.env.GITHUB_API_URL ?? "https://api.github.com"}${path}`, {
    headers: { authorization: `Bearer ${process.env.GITHUB_TOKEN}`, accept: "application/vnd.github+json" },
    signal: AbortSignal.timeout(20_000),
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let files;
  if (process.env.GITHUB_EVENT_NAME === "pull_request") {
    try {
      const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
      files = await changedPrPaths({ event, repository: process.env.GITHUB_REPOSITORY, request: async (path) => {
        const response = await githubRequest(path);
        if (!response.ok) throw new Error(`changed-file request failed (${response.status})`);
        return response.json();
      } });
    } catch { console.warn("Changed-file inventory unavailable; selecting full verification."); }
  }
  const plan = selectCiImpact({ event: process.env.GITHUB_EVENT_NAME, draft: process.env.CI_PR_DRAFT === "true", files });
  const outputs = withQueueReuse(plan, await groupTestResult({
    event: process.env.GITHUB_EVENT_NAME, ref: process.env.GITHUB_REF, workflowRef: process.env.GITHUB_WORKFLOW_REF,
    repository: process.env.GITHUB_REPOSITORY, sha: process.env.GITHUB_SHA, before: process.env.CI_PUSH_BEFORE,
    request: githubRequest,
  }));
  for (const [key, value] of Object.entries(outputs)) {
    if (!key.endsWith("reason") && process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
  }
  console.log(JSON.stringify(outputs));
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `CI selection: ${JSON.stringify(outputs)}\n`);
}

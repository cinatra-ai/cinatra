// Unit tests for scripts/ci/merge-readiness.mjs (engineering#658 item 3).
//
// The fixture matrix the card asks for: all expected green -> PASS; one
// missing -> FAIL; one failed -> FAIL; a duplicate source -> FAIL; an unknown
// check -> PASS with a report line; the queue event with a moved head -> FAIL.

import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parse as parseYaml } from "yaml";

import {
  DEADLINE_MINUTES,
  DEFAULT_JOB_TIMEOUT_MINUTES,
  EXIT_PENDING,
  MAX_WAIT_MINUTES,
  QUEUE_TIMEOUT_MINUTES,
  WAIT_MARGIN_MINUTES,
  evaluateReadiness,
  exitCodeFor,
  isSettled,
  pathsApply,
  resolveCandidateSha,
  validateInventory,
  waitBudgetMinutes,
} from "../merge-readiness.mjs";
// Namespace import for the sha-splitting road, so a missing export shows up as
// a failing case here instead of a module-load error across the whole file.
import * as readiness from "../merge-readiness.mjs";

const HEAD = "1066982" + "0d282ab57c466cfa8d2c5ab35324d4fd2";

const inventory = () => ({
  version: 1,
  selfContext: "merge-readiness / merge-readiness",
  deadlineMinutes: DEADLINE_MINUTES,
  expected: [
    { context: "build", app: "github-actions", workflow: ".github/workflows/gates.yml", paths: ["**"] },
    { context: "source-leak-gate / source-leak-gate", app: "github-actions", workflow: ".github/workflows/source-leak-gate.yml", paths: ["**"] },
    { context: "design-visual-verify", app: "github-actions", workflow: ".github/workflows/design-visual-verify.yml", paths: ["src/**"] },
  ],
});

const ok = (name, workflow = "wf") => ({ name, status: "completed", conclusion: "success", app: "github-actions", workflow });

const greenChecks = () => [
  ok("build", "gates.yml"),
  ok("source-leak-gate / source-leak-gate", "source-leak-gate.yml"),
  ok("design-visual-verify", "design-visual-verify.yml"),
];

const evalPr = (checks, changedPaths = ["src/app/page.tsx"]) =>
  evaluateReadiness({ inventory: inventory(), checks, changedPaths, eventName: "pull_request" });

describe("merge-readiness fixture matrix", () => {
  it("PASSes when every applicable expected context is green", () => {
    const r = evalPr(greenChecks());
    expect(r.failures).toEqual([]);
    expect(r.verdict).toBe("PASS");
    expect(r.waitedOn).toHaveLength(3);
  });

  it("FAILs when one expected context is missing", () => {
    const r = evalPr(greenChecks().filter((c) => c.name !== "build"));
    expect(r.verdict).toBe("FAIL");
    expect(r.failures.join("\n")).toMatch(/^missing: no check run named 'build'/m);
  });

  it("FAILs when one expected context failed", () => {
    const checks = greenChecks();
    checks[0] = { ...checks[0], conclusion: "failure" };
    const r = evalPr(checks);
    expect(r.verdict).toBe("FAIL");
    expect(r.failures.join("\n")).toMatch(/failed: 'build'/);
  });

  it("FAILs on a skipped conclusion for a context that is not marked skippable", () => {
    const checks = greenChecks();
    checks[0] = { ...checks[0], conclusion: "skipped" };
    const r = evalPr(checks);
    expect(r.verdict).toBe("FAIL");
    expect(r.failures.join("\n")).toMatch(/was skipped: 'build'/);
  });

  it("PASSes on a skipped conclusion for a guarded (skippable) context, with a report line", () => {
    const inv = inventory();
    inv.expected[0] = { ...inv.expected[0], skippable: true };
    const checks = greenChecks();
    checks[0] = { ...checks[0], conclusion: "skipped" };
    const r = evaluateReadiness({ inventory: inv, checks, changedPaths: ["src/a.ts"], eventName: "pull_request" });
    expect(r.verdict).toBe("PASS");
    expect(r.reports.join("\n")).toMatch(/skipped \(guarded job, accepted\): 'build'/);
  });

  it("FAILs on a cancelled and on a timed-out conclusion", () => {
    for (const [conclusion, label] of [["cancelled", "cancelled"], ["timed_out", "timed out"]]) {
      const checks = greenChecks();
      checks[0] = { ...checks[0], conclusion };
      const r = evalPr(checks);
      expect(r.verdict).toBe("FAIL");
      expect(r.failures.join("\n")).toContain(`${label}: 'build'`);
    }
  });

  // A deadline is never a readiness verdict (cinatra#3391): a required run that
  // is still queued or in progress when the wait runs out is PENDING — the
  // candidate is not red, and a re-run picks up where this one left off.
  const running = (status) => {
    const checks = greenChecks();
    checks[0] = { name: "build", status, conclusion: null, app: "github-actions", workflow: "gates.yml" };
    return checks;
  };

  it("reports PENDING, never a failure, when an expected context is still in progress at the deadline", () => {
    const r = evalPr(running("in_progress"));
    expect(r.verdict).toBe("PENDING");
    expect(r.ok).toBe(false);
    expect(r.failures).toEqual([]);
    expect(r.pending.join("\n")).toMatch(
      /^pending: 'build' is still 'in_progress' after 90 minutes — not a failure$/m,
    );
  });

  it("reports PENDING when an expected context is still queued at the deadline", () => {
    const r = evalPr(running("queued"));
    expect(r.verdict).toBe("PENDING");
    expect(r.failures).toEqual([]);
    expect(r.pending.join("\n")).toMatch(
      /^pending: 'build' is still 'queued' after 90 minutes — not a failure$/m,
    );
  });

  it("names the minutes actually waited in the pending text", () => {
    const r = evaluateReadiness({
      inventory: inventory(),
      checks: running("queued"),
      changedPaths: ["src/app/page.tsx"],
      eventName: "pull_request",
      waitedMinutes: 105,
    });
    expect(r.pending.join("\n")).toContain("after 105 minutes");
  });

  it("stays a FAIL when a real red sits beside a still-queued context", () => {
    const checks = running("queued");
    checks[1] = { ...checks[1], conclusion: "failure" };
    const r = evalPr(checks);
    expect(r.verdict).toBe("FAIL");
    expect(r.failures.join("\n")).toMatch(/failed: 'source-leak-gate/);
  });

  it("FAILs on a duplicate source for one expected context", () => {
    const r = evalPr([...greenChecks(), ok("build", "gates-copy.yml")]);
    expect(r.verdict).toBe("FAIL");
    expect(r.failures.join("\n")).toMatch(/duplicate-source: 'build' was reported 2 times from 2 source/);
  });

  it("PASSes when a re-run left two runs of one name from ONE source and the latest succeeded", () => {
    const first = { id: 101, name: "build", status: "completed", conclusion: "failure", completedAt: "2026-09-10T09:00:00Z", app: "github-actions", workflow: "gates.yml" };
    const latest = { ...first, id: 102, conclusion: "success", completedAt: "2026-09-10T10:00:00Z" };
    const r = evalPr([...greenChecks().filter((c) => c.name !== "build"), first, latest]);
    expect(r.failures).toEqual([]);
    expect(r.verdict).toBe("PASS");
    expect(r.reports.join("\n")).toMatch(/re-run \(the latest of 2 runs from one source decides\): 'build'/);
  });

  it("FAILs when the latest of two same-source runs of one name is the failed one", () => {
    const first = { id: 101, name: "build", status: "completed", conclusion: "success", completedAt: "2026-09-10T09:00:00Z", app: "github-actions", workflow: "gates.yml" };
    const latest = { ...first, id: 102, conclusion: "failure", completedAt: "2026-09-10T10:00:00Z" };
    const r = evalPr([...greenChecks().filter((c) => c.name !== "build"), latest, first]);
    expect(r.verdict).toBe("FAIL");
    expect(r.failures.join("\n")).toMatch(/failed: 'build'/);
  });

  it("falls back to completedAt when two same-source runs of one name carry no id", () => {
    const first = { name: "build", status: "completed", conclusion: "failure", completedAt: "2026-09-10T09:00:00Z", app: "github-actions", workflow: "gates.yml" };
    const latest = { ...first, conclusion: "success", completedAt: "2026-09-10T10:00:00Z" };
    const r = evalPr([...greenChecks().filter((c) => c.name !== "build"), latest, first]);
    expect(r.verdict).toBe("PASS");
    expect(r.failures).toEqual([]);
  });

  it("keeps duplicate-source for two runs of one name from DIFFERENT sources, whatever their ids", () => {
    const a = { id: 201, name: "build", status: "completed", conclusion: "failure", completedAt: "2026-09-10T09:00:00Z", app: "github-actions", workflow: "gates.yml" };
    const b = { ...a, id: 202, conclusion: "success", completedAt: "2026-09-10T10:00:00Z", workflow: "gates-copy.yml" };
    const r = evalPr([...greenChecks().filter((c) => c.name !== "build"), a, b]);
    expect(r.verdict).toBe("FAIL");
    expect(r.failures.join("\n")).toMatch(/duplicate-source: 'build' was reported 2 times from 2 source/);
  });

  it("FAILs when an expected context comes from an untrusted app", () => {
    const checks = greenChecks();
    checks[0] = { ...checks[0], app: "some-other-app" };
    const r = evalPr(checks);
    expect(r.verdict).toBe("FAIL");
    expect(r.failures.join("\n")).toMatch(/untrusted-source: 'build' was reported by app 'some-other-app'/);
  });

  it("PASSes with a report line for an unknown check, and never waits on it", () => {
    const r = evalPr([...greenChecks(), ok("some-new-experiment", "experiment.yml")]);
    expect(r.verdict).toBe("PASS");
    expect(r.reports.join("\n")).toMatch(/unknown check .*reported, not waited on\): some-new-experiment/);
    expect(r.waitedOn).not.toContain("some-new-experiment");
  });

  it("excludes itself: its own context is never waited on, even when reported", () => {
    const r = evalPr([...greenChecks(), { name: "merge-readiness / merge-readiness", status: "in_progress", conclusion: null, app: "github-actions", workflow: "merge-readiness.yml" }]);
    expect(r.verdict).toBe("PASS");
    expect(r.waitedOn).not.toContain("merge-readiness / merge-readiness");
    expect(r.reports.join("\n")).not.toContain("merge-readiness / merge-readiness");
  });

  it("skips a path-inapplicable expected context and records why", () => {
    const r = evalPr(greenChecks().filter((c) => c.name !== "design-visual-verify"), ["README.md"]);
    expect(r.verdict).toBe("PASS");
    expect(r.waitedOn).not.toContain("design-visual-verify");
    expect(r.reports.join("\n")).toMatch(/not applicable to this candidate .*: design-visual-verify/);
  });
});

const GROUP = "b".repeat(40), BASE = "c".repeat(40), TREE = "d".repeat(40), REPO = "cinatra-ai/cinatra";
const queueBinding = () => ({ schema: "cinatra.queue-binding/v1", repository: REPO, repositoryId: 10, pullRequest: 7,
  headSha: HEAD, headRepositoryId: 10, baseRef: "main", baseSha: BASE, groupHeadSha: GROUP, parents: [BASE, HEAD], groupTree: TREE, authority: "delegated-v1" });
const boundaryBinding = () => ({ schema: "cinatra.verification-boundary-current/v1", repository: REPO, repositoryId: 10,
  pullRequest: 7, headSha: HEAD, state: "candidate", commentId: 100, digest: "e".repeat(64) });
const queueSnapshot = () => ({ binding: queueBinding(), boundary: boundaryBinding(), identity: [7], files: [], changedPaths: ["src/a.ts"] });
const queuePair = () => { const before = queueSnapshot(); return { before, after: structuredClone(before) }; };

describe("authenticated merge-readiness queue arm", () => {
  const queueEval = (queue, checks = greenChecks()) => evaluateReadiness({ inventory: inventory(), checks,
    changedPaths: ["src/a.ts"], eventName: "merge_group", queue });
  it("accepts unchanged authenticated queue and boundary snapshots while retaining real CI verdicts", () => {
    expect(queueEval(queuePair()).verdict).toBe("PASS");
    const checks = greenChecks(); checks[0].conclusion = "failure";
    expect(queueEval(queuePair(), checks).verdict).toBe("FAIL");
    checks[0].status = "in_progress"; checks[0].conclusion = null;
    expect(queueEval(queuePair(), checks).verdict).toBe("PENDING");
  });
  it("rejects editable-body, prefix-head and missing before/after authority", () => {
    for (const value of [undefined, { approvedHead: HEAD, pullRequestHead: HEAD, recordText: `Verification boundary: candidate at ${HEAD}` },
      { before: queueSnapshot() }]) expect(queueEval(value).verdict).toBe("FAIL");
    const value = queuePair(); value.after.boundary.headSha = HEAD.slice(0, 7);
    expect(queueEval(value).verdict).toBe("FAIL");
  });
  it("rejects any final authority, receipt, identity or file change, including another positive receipt", () => {
    for (const change of [s => { s.binding.groupTree = "f".repeat(40); }, s => { s.binding.authority = "review"; },
      s => { s.boundary.commentId++; }, s => { s.boundary.digest = "f".repeat(64); }, s => { s.boundary.state = "promoted"; },
      s => { s.identity.push("changed"); }, s => { s.files.push({ filename: "other" }); }, s => { s.changedPaths = []; }]) {
      const value = queuePair(); change(value.after); expect(queueEval(value).verdict).toBe("FAIL");
    }
  });
  it("keeps ordinary PR readiness independent of boundary publication", () => {
    expect(evalPr(greenChecks()).verdict).toBe("PASS");
  });
});

describe("strict engine report binding", () => {
  const expected = { repository: REPO, groupHeadSha: GROUP, baseSha: BASE, baseRef: "main" };
  const report = () => ({ arm: "merge-group", mode: "enforce", repo: REPO, apiSkippedReason: null, findingCount: 0, findings: [], queueBinding: queueBinding() });
  it("accepts both engine authority paths and only exact boundary scope", () => {
    const value = report(); expect(readiness.validateQueueBinding(value, expected)).toEqual(queueBinding());
    value.queueBinding.authority = "review"; value.queueBinding.headRepositoryId = 11;
    expect(readiness.validateQueueBinding(value, expected).headRepositoryId).toBe(11);
    expect(readiness.validateBoundaryBinding(boundaryBinding(), queueBinding())).toEqual(boundaryBinding());
  });
  it("accepts a squash-shaped group whose only parent is the base, and no other parent list", () => {
    const value = report(); value.queueBinding.parents = [BASE];
    expect(readiness.validateQueueBinding(value, expected).parents).toEqual([BASE]);
    for (const parents of [[], [HEAD], [GROUP], [HEAD, BASE], [BASE, GROUP], [BASE, HEAD, HEAD], "BASE"]) {
      const bad = report(); bad.queueBinding.parents = parents; expect(() => readiness.validateQueueBinding(bad, expected)).toThrow();
    }
  });
  it("accepts warnings and notices beside the binding, as the engine's own verdict does", () => {
    const finding = severity => ({ severity, code: "gate-suite-audit-stale", message: "the audit is older than 35 days" });
    for (const findings of [[finding("warning")], [finding("notice")], [finding("warning"), finding("notice")]]) {
      const value = report(); value.findings = findings; value.findingCount = findings.length;
      expect(readiness.validateQueueBinding(value, expected)).toEqual(queueBinding());
    }
  });
  it("refuses a blocking or unknown severity, a malformed finding and a count that differs from the list", () => {
    const warning = { severity: "warning", code: "gate-suite-audit-stale", message: "stale" };
    for (const findings of [[{ ...warning, severity: "error" }], [warning, { ...warning, severity: "error" }], [{ ...warning, severity: "fatal" }],
      [{ ...warning, severity: "Warning" }], [{ code: "no-severity" }], [{ severity: "warning" }],
      [{ ...warning, code: undefined }], [{ ...warning, message: undefined }], [{ ...warning, code: "" }], [{ ...warning, message: 1 }], [null], ["warning"], [["warning"]]]) {
      const value = report(); value.findings = findings; value.findingCount = findings.length;
      expect(() => readiness.validateQueueBinding(value, expected)).toThrow(/authenticated enforce result/);
    }
    for (const [findings, findingCount] of [[[warning], 0], [[warning], 2], [[], 1], [[warning], "1"], [[warning], undefined], [undefined, undefined], [undefined, 0], [{ length: 0 }, 0]]) {
      const value = report(); value.findings = findings; value.findingCount = findingCount;
      expect(() => readiness.validateQueueBinding(value, expected)).toThrow(/authenticated enforce result/);
    }
  });
  it("accepts the gate-suite authority and refuses every authority it does not know", () => {
    const value = report(); value.queueBinding.authority = "gate-suite";
    expect(readiness.validateQueueBinding(value, expected).authority).toBe("gate-suite");
    for (const authority of ["", "none", "Gate-suite", "gate-suite-v1", "delegated-v2", null, undefined, ["review"]]) {
      const bad = report(); bad.queueBinding.authority = authority;
      expect(() => readiness.validateQueueBinding(bad, expected)).toThrow(/exact candidate/);
    }
  });
  it("refuses warn, offline, failed, malformed and mismatched engine reports", () => {
    for (const change of [r => { r.mode = "warn"; }, r => { r.apiSkippedReason = "offline"; }, r => { r.findings = [{}]; },
      r => { r.findingCount = 1; }, r => { r.arm = "pre-merge"; }, r => { r.repo = "cinatra-ai/ci"; },
      r => { r.queueBinding.extra = true; }, r => { r.queueBinding.pullRequest = "7"; }, r => { r.queueBinding.headSha = HEAD.slice(0, 12); },
      r => { r.queueBinding.repositoryId = 0; }, r => { r.queueBinding.headRepositoryId = 11; },
      r => { r.queueBinding.baseSha = GROUP; }, r => { r.queueBinding.baseRef = "release"; },
      r => { r.queueBinding.groupHeadSha = BASE; }, r => { r.queueBinding.parents.reverse(); }]) {
      const value = report(); change(value); expect(() => readiness.validateQueueBinding(value, expected)).toThrow();
    }
    for (const field of Object.keys(queueBinding())) {
      const value = report(); delete value.queueBinding[field]; expect(() => readiness.validateQueueBinding(value, expected)).toThrow();
    }
  });
  it("requires full authenticated boundary identity and eligible state without a body fallback", () => {
    for (const change of [b => { b.schema = "other/v1"; }, b => { b.repository = "cinatra-ai/ci"; }, b => { b.repositoryId++; },
      b => { b.pullRequest++; }, b => { b.headSha = GROUP; }, b => { b.state = "not-a-lane"; }, b => { b.state = "proof-failed"; },
      b => { b.state = "candidate-pending-ci"; }, b => { b.commentId = "100"; }, b => { b.digest = "e".repeat(63); },
      b => { b.recordText = `Verification boundary: candidate at ${HEAD}`; }]) {
      const value = boundaryBinding(); change(value); expect(() => readiness.validateBoundaryBinding(value, queueBinding())).toThrow();
    }
  });
});

function queueTransport() {
  const calls = [], engineCalls = [];
  const pull = { number: 7, state: "open", merged: false, draft: false, changed_files: 1,
    head: { sha: HEAD, ref: "feature/change", repo: { id: 10, full_name: REPO } },
    base: { ref: "main", sha: "f".repeat(40), repo: { id: 10, full_name: REPO } } };
  const file = { filename: "docs/new.md", previous_filename: "src/old.ts", status: "renamed", sha: HEAD, additions: 0, deletions: 0, changes: 0 };
  const state = { pull, pages: [[file]], final: null };
  const get = async endpoint => {
    calls.push(endpoint);
    if (endpoint.endsWith("/pulls/7")) return structuredClone(calls.filter(c => c === endpoint).length > 1 && state.final ? state.final : state.pull);
    const page = /\/files\?per_page=100&page=(\d+)$/.exec(endpoint);
    if (page) return structuredClone(state.pages[Number(page[1]) - 1] ?? []);
    throw new Error("unexpected test endpoint");
  };
  const engine = (kind, args, group) => {
    engineCalls.push({ kind, args, group });
    return kind === "attribution" ? { arm: "merge-group", mode: "enforce", repo: REPO, apiSkippedReason: null, findingCount: 0, findings: [], queueBinding: queueBinding() } : boundaryBinding();
  };
  const args = { repo: REPO, payload: { merge_group: { head_sha: GROUP, base_sha: BASE, base_ref: "refs/heads/main", head_ref: "untrusted/pr-999-ref" } }, lookupSha: GROUP, recordedSha: GROUP, get, engine };
  return { state, calls, engineCalls, get, args, file };
}

describe("queue collector uses verified identity and complete file inventory", () => {
  it("emits exact engine argv and uses its PR identity rather than the ref or a review-list guess", async () => {
    const f = queueTransport(), value = await readiness.readQueueEvidence(f.args);
    expect(f.engineCalls).toEqual([
      { kind: "attribution", group: GROUP, args: ["--arm", "merge-group", "--mode", "enforce", "--format", "json", "--repo", REPO, "--merge-group-head", GROUP, "--merge-group-base", BASE, "--gate-arm-wait-ms", "0"] },
      { kind: "boundary", group: GROUP, args: ["--repo", REPO, "--pr", "7", "--head", HEAD] },
    ]);
    expect(value.changedPaths).toEqual(["docs/new.md", "src/old.ts"]);
    expect(readiness.pathsApply(["src/**"], value.changedPaths)).toBe(true);
    expect(f.calls.some(c => c.includes("999") || c.includes("reviews"))).toBe(false);
  });
  it("finishes terminal pagination and matches the exact live count", async () => {
    const f = queueTransport(); f.state.pages = [Array.from({ length: 100 }, (_, i) => ({ ...f.file, filename: `src/${i}.ts` })), [{ ...f.file, filename: "src/last.ts" }]];
    f.state.pull.changed_files = 101;
    expect((await readiness.readQueuedFiles(f.get, queueBinding())).files).toHaveLength(101);
    expect(f.calls.at(-2)).toMatch(/page=2$/);
  });
  it("refuses truncated, duplicate, malformed and over-limit file responses", async () => {
    for (const change of [f => { f.state.pull.changed_files = 2; }, f => { f.state.pages = [[f.file, f.file]]; },
      f => { f.state.pages = [[]]; }, f => { f.state.pages = [{}]; }, f => { f.state.pages[0][0].sha = "short"; },
      f => { delete f.state.pages[0][0].previous_filename; }, f => { f.state.pages[0][0].filename = "../escape"; },
      f => { f.state.pull.changed_files = 3001; }]) {
      const f = queueTransport(); change(f); await expect(readiness.readQueuedFiles(f.get, queueBinding())).rejects.toThrow();
    }
  });
  it("binds initial and final PR identity independently of valid helper reports", async () => {
    for (const change of [p => { p.head.sha = GROUP; }, p => { p.head.repo.id++; }, p => { p.base.repo.id++; },
      p => { p.head.ref = "retargeted"; }, p => { p.head.repo.full_name = "cinatra-ai/ci"; }, p => { p.base.ref = "release"; },
      p => { p.state = "closed"; }, p => { p.merged = true; }, p => { p.draft = true; }, p => { p.changed_files++; }]) {
      const f = queueTransport(); f.state.final = structuredClone(f.state.pull); change(f.state.final);
      await expect(readiness.readQueueEvidence(f.args)).rejects.toThrow();
    }
    const f = queueTransport(); f.state.pull.head.repo.id++;
    await expect(readiness.readQueueEvidence(f.args)).rejects.toThrow();
  });
  it("refuses malformed event identity before invoking either helper", async () => {
    for (const change of [a => { a.recordedSha = HEAD; }, a => { a.lookupSha = HEAD; }, a => { a.payload.merge_group.base_sha = "short"; },
      a => { a.payload.merge_group.base_ref = "main"; }, a => { a.repo = "foreign/../repo"; }]) {
      const f = queueTransport(); change(f.args); await expect(readiness.readQueueEvidence(f.args)).rejects.toThrow(); expect(f.engineCalls).toEqual([]);
    }
  });
});

describe("the check runs are read from the sha that carries them", () => {
  // The pull request's ephemeral TEST MERGE commit: GitHub reports no check
  // runs on it, which is exactly why the evaluator may not look there.
  const MERGE_SHA = "e".repeat(40);
  const PR_HEAD = "f".repeat(40);
  const QUEUE_SHA = "b".repeat(40);

  const runsOnPullRequest = { [PR_HEAD]: greenChecks(), [MERGE_SHA]: [] };
  const runsOnQueue = { [QUEUE_SHA]: greenChecks(), [PR_HEAD]: [], [MERGE_SHA]: [] };

  it("reads a pull_request candidate's runs from the head sha and still records the test-merge sha", () => {
    const { lookupSha, recordedSha } = readiness.resolveCandidateShas({
      eventName: "pull_request",
      githubSha: MERGE_SHA,
      headSha: PR_HEAD,
      payload: {},
    });
    expect(lookupSha).toBe(PR_HEAD);
    expect(recordedSha).toBe(MERGE_SHA);

    const r = evaluateReadiness({
      inventory: inventory(),
      checks: runsOnPullRequest[lookupSha],
      changedPaths: ["src/a.ts"],
      eventName: "pull_request",
    });
    expect(r.failures).toEqual([]);
    expect(r.verdict).toBe("PASS");

    // The converse: looking the runs up on the test-merge sha reports every
    // applicable expected context as missing — the measured failure shape.
    const onMerge = evaluateReadiness({
      inventory: inventory(),
      checks: runsOnPullRequest[recordedSha],
      changedPaths: ["src/a.ts"],
      eventName: "pull_request",
    });
    expect(onMerge.verdict).toBe("FAIL");
    expect(onMerge.failures).toHaveLength(3);
    expect(onMerge.failures.every((f) => f.startsWith("missing:"))).toBe(true);
  });

  it("keeps the merge_group road on the queue's own commit, which carries its runs", () => {
    const { lookupSha, recordedSha } = readiness.resolveCandidateShas({
      eventName: "merge_group",
      githubSha: MERGE_SHA,
      headSha: PR_HEAD,
      payload: { merge_group: { head_sha: QUEUE_SHA } },
    });
    expect(lookupSha).toBe(QUEUE_SHA);
    expect(recordedSha).toBe(QUEUE_SHA);

    const r = evaluateReadiness({
      inventory: inventory(),
      checks: runsOnQueue[lookupSha],
      changedPaths: ["src/a.ts"],
      eventName: "merge_group",
      queue: queuePair(),
    });
    expect(r.failures).toEqual([]);
    expect(r.verdict).toBe("PASS");
  });

  it("fails closed on a pull_request event whose head sha the workflow did not pass", () => {
    expect(() =>
      readiness.resolveCandidateShas({ eventName: "pull_request", githubSha: MERGE_SHA, headSha: "", payload: {} }),
    ).toThrow(/without the pull request's head sha/);
    expect(() =>
      readiness.resolveCandidateShas({ eventName: "pull_request", githubSha: MERGE_SHA, payload: {} }),
    ).toThrow(/without the pull request's head sha/);
  });

  it("names both shas in the summary: the recorded candidate and the sha the runs were read from", () => {
    const summary = readiness.renderSummary({
      candidateSha: MERGE_SHA,
      lookupSha: PR_HEAD,
      eventName: "pull_request",
      result: evalPr(greenChecks()),
    });
    expect(summary).toContain(`candidate: ${MERGE_SHA}`);
    expect(summary).toContain(`checks read from: ${PR_HEAD}`);

    // On the queue road the two are one sha and no second line is rendered.
    const queued = readiness.renderSummary({
      candidateSha: QUEUE_SHA,
      lookupSha: QUEUE_SHA,
      eventName: "merge_group",
      result: evalPr(greenChecks()),
    });
    expect(queued).not.toContain("checks read from:");
  });
});

describe("candidate sha resolution", () => {
  it("uses github.sha for the pull-request test merge", () => {
    expect(resolveCandidateSha({ eventName: "pull_request", githubSha: HEAD, payload: {} })).toBe(HEAD);
  });

  it("uses merge_group.head_sha for the queue candidate", () => {
    const queued = "b".repeat(40);
    expect(
      resolveCandidateSha({ eventName: "merge_group", githubSha: HEAD, payload: { merge_group: { head_sha: queued } } }),
    ).toBe(queued);
  });

  it("fails closed on an unsupported event and on a missing payload field", () => {
    expect(() => resolveCandidateSha({ eventName: "push", githubSha: HEAD, payload: {} })).toThrow(/unsupported event 'push'/);
    expect(() => resolveCandidateSha({ eventName: "merge_group", githubSha: HEAD, payload: {} })).toThrow(/merge_group.head_sha/);
  });

});

describe("the deadline is shorter than the queue timeout", () => {
  it("keeps DEADLINE_MINUTES under the queue's 120-minute check_response_timeout_minutes", () => {
    expect(QUEUE_TIMEOUT_MINUTES).toBe(120);
    expect(DEADLINE_MINUTES).toBeLessThan(QUEUE_TIMEOUT_MINUTES);
  });
});

describe("the wait follows the longest job budget of the evaluated workflows", () => {
  // Each expected entry carries the `timeout-minutes` of the job that reports
  // it, derived into the inventory by scripts/ci/merge-readiness-inventory.mjs.
  const withBudgets = (budgets) => {
    const inv = inventory();
    inv.expected = inv.expected.map((e, i) => ({ ...e, timeoutMinutes: budgets[i] }));
    return inv;
  };

  it("reads the bound from the inventory: the longest applicable job budget plus the margin", () => {
    const inv = withBudgets([25, 45, 70]);
    expect(waitBudgetMinutes({ inventory: inv, changedPaths: ["src/a.ts"] })).toBe(70 + WAIT_MARGIN_MINUTES);
  });

  it("ignores the budget of a context this candidate's paths do not apply to", () => {
    const inv = withBudgets([25, 45, 70]);
    expect(waitBudgetMinutes({ inventory: inv, changedPaths: ["README.md"] })).toBe(45 + WAIT_MARGIN_MINUTES);
  });

  it("treats a job with no declared timeout-minutes as GitHub's own default budget", () => {
    const inv = withBudgets([25, null, 45]);
    expect(DEFAULT_JOB_TIMEOUT_MINUTES).toBe(360);
    expect(waitBudgetMinutes({ inventory: inv, changedPaths: ["README.md"] })).toBe(MAX_WAIT_MINUTES);
  });

  it("never waits past the upper bound the evaluator's own job timeout allows", () => {
    const inv = withBudgets([600, 600, 600]);
    expect(waitBudgetMinutes({ inventory: inv, changedPaths: ["src/a.ts"] })).toBe(MAX_WAIT_MINUTES);
    expect(MAX_WAIT_MINUTES).toBeLessThan(QUEUE_TIMEOUT_MINUTES);
    expect(MAX_WAIT_MINUTES).toBeGreaterThan(DEADLINE_MINUTES);
  });

  it("falls back to the inventory's deadlineMinutes when no expected context applies", () => {
    const inv = withBudgets([25, 45, 70]);
    inv.expected = inv.expected.map((e) => ({ ...e, paths: ["src/**"] }));
    expect(waitBudgetMinutes({ inventory: inv, changedPaths: ["README.md"] })).toBe(inv.deadlineMinutes);
  });
});

describe("a pending outcome exits non-zero, and distinctly from a failure", () => {
  it("gives PASS, PENDING and FAIL three different exit codes", () => {
    expect(exitCodeFor({ verdict: "PASS" })).toBe(0);
    expect(exitCodeFor({ verdict: "PENDING" })).toBe(EXIT_PENDING);
    expect(exitCodeFor({ verdict: "FAIL" })).toBe(1);
    expect(EXIT_PENDING).not.toBe(0);
    expect(EXIT_PENDING).not.toBe(1);
  });

  it("renders the pending lines in the job summary", () => {
    const checks = greenChecks();
    checks[0] = { name: "build", status: "queued", conclusion: null, app: "github-actions", workflow: "gates.yml" };
    const summary = readiness.renderSummary({
      candidateSha: HEAD,
      lookupSha: HEAD,
      eventName: "pull_request",
      result: evalPr(checks),
    });
    expect(summary).toContain("merge-readiness: PENDING");
    expect(summary).toContain("pending: 'build' is still 'queued' after 90 minutes — not a failure");
  });
});

describe("path applicability", () => {
  it("treats ['**'] as always-on and matches nested globs", () => {
    expect(pathsApply(["**"], ["anything"])).toBe(true);
    expect(pathsApply(["src/**"], ["src/a/b.ts"])).toBe(true);
    expect(pathsApply(["src/**"], ["docs/a.md"])).toBe(false);
    expect(pathsApply(["packages/*/src/**"], ["packages/cli/src/x.ts"])).toBe(true);
  });

  it("treats an unknown diff as applicable (fails closed onto waiting)", () => {
    expect(pathsApply(["src/**"], null)).toBe(true);
  });
});

describe("settling predicate", () => {
  it("is unsettled while an applicable context is missing or running", () => {
    const inv = inventory();
    const paths = ["src/a.ts"];
    expect(isSettled({ inventory: inv, checks: greenChecks(), changedPaths: paths })).toBe(true);
    expect(isSettled({ inventory: inv, checks: greenChecks().slice(1), changedPaths: paths })).toBe(false);
    const running = greenChecks();
    running[0] = { ...running[0], status: "in_progress", conclusion: null };
    expect(isSettled({ inventory: inv, checks: running, changedPaths: paths })).toBe(false);
  });
});

describe("inventory validation fails closed", () => {
  it("accepts the fixture inventory", () => {
    expect(validateInventory(inventory()).ok).toBe(true);
  });

  it("rejects a deadline at or beyond the queue timeout", () => {
    const inv = { ...inventory(), deadlineMinutes: QUEUE_TIMEOUT_MINUTES };
    expect(validateInventory(inv).problems.join("\n")).toMatch(/must be shorter than the queue timeout/);
  });

  it("rejects an entry without a trusted app, a duplicate context, and a self-listing", () => {
    const noApp = inventory();
    noApp.expected[0] = { ...noApp.expected[0], app: "" };
    expect(validateInventory(noApp).problems.join("\n")).toMatch(/names no trusted GitHub App/);

    const dup = inventory();
    dup.expected.push({ ...dup.expected[0] });
    expect(validateInventory(dup).problems.join("\n")).toMatch(/is listed twice/);

    const self = inventory();
    self.expected.push({ context: self.selfContext, app: "github-actions", workflow: "w", paths: ["**"] });
    expect(validateInventory(self).problems.join("\n")).toMatch(/would wait on itself/);
  });

  it("rejects a non-object and a malformed paths applicability", () => {
    expect(validateInventory(null).ok).toBe(false);
    const bad = inventory();
    bad.expected[0] = { ...bad.expected[0], paths: [] };
    expect(validateInventory(bad).problems.join("\n")).toMatch(/malformed 'paths' applicability/);
    const badFlag = inventory();
    badFlag.expected[0] = { ...badFlag.expected[0], skippable: "yes" };
    expect(validateInventory(badFlag).problems.join("\n")).toMatch(/non-boolean 'skippable' flag/);
  });

  it("accepts a per-entry job budget and rejects a malformed one", () => {
    const good = inventory();
    good.expected[0] = { ...good.expected[0], timeoutMinutes: 30 };
    good.expected[1] = { ...good.expected[1], timeoutMinutes: null };
    expect(validateInventory(good).ok).toBe(true);

    const bad = inventory();
    bad.expected[0] = { ...bad.expected[0], timeoutMinutes: 0 };
    expect(validateInventory(bad).problems.join("\n")).toMatch(/malformed 'timeoutMinutes'/);
  });
});

describe("a check run's source is the workflow that produced it, not its check suite", () => {
  // A draft-to-ready flip runs every `ready_for_review` workflow a second time
  // at ONE head: two check suites, one workflow, one context. Keying the source
  // on the check-suite id read that as two sources (cinatra#3391).
  const suiteIndex = () =>
    readiness.workflowPathsBySuite([
      { check_suite_id: 93602180530, path: ".github/workflows/gates.yml" },
      { check_suite_id: 93601966667, path: ".github/workflows/gates.yml" },
      { check_suite_id: 93601966999, path: ".github/workflows/source-leak-gate.yml" },
    ]);

  const suiteRun = (id, suiteId, over = {}) => ({
    id,
    name: "build",
    status: "completed",
    conclusion: "success",
    completedAt: "2026-09-11T01:55:00Z",
    app: "github-actions",
    checkSuiteId: suiteId,
    workflow: `check_suite:${suiteId}`,
    ...over,
  });

  it("indexes the head's workflow runs by check-suite id", () => {
    const index = readiness.workflowPathsBySuite([
      { check_suite_id: 93602180530, path: ".github/workflows/gates.yml" },
      { check_suite_id: 93601966667, path: ".github/workflows/gates.yml" },
      { check_suite_id: null, path: ".github/workflows/gates.yml" },
      { check_suite_id: 7, path: "" },
    ]);
    expect(index.get(93602180530)).toBe(".github/workflows/gates.yml");
    expect(index.get(93601966667)).toBe(".github/workflows/gates.yml");
    expect(index.get(7)).toBeUndefined();
    expect(index.size).toBe(2);
  });

  it("resolves a check run to its workflow path, and keeps the check-suite id when no run maps", () => {
    const [resolved, unmapped] = readiness.resolveCheckWorkflows(
      [suiteRun(1, 93602180530), suiteRun(2, 4242)],
      suiteIndex(),
    );
    expect(readiness.sourceOf(resolved)).toBe("github-actions:.github/workflows/gates.yml");
    expect(readiness.sourceOf(unmapped)).toBe("github-actions:check_suite:4242");
  });

  it("reads two check suites of ONE workflow at one head as one source, the latest run deciding", () => {
    const draftStub = suiteRun(103124792060, 93602180530, { conclusion: "failure", completedAt: "2026-09-11T01:49:00Z" });
    const ready = suiteRun(103124792061, 93601966667);
    const checks = readiness.resolveCheckWorkflows([draftStub, ready], suiteIndex());
    const r = evalPr([...greenChecks().filter((c) => c.name !== "build"), ...checks]);
    expect(r.failures).toEqual([]);
    expect(r.verdict).toBe("PASS");
    expect(r.reports.join("\n")).toMatch(/re-run \(the latest of 2 runs from one source decides\): 'build'/);
  });

  it("keeps duplicate-source when two DIFFERENT workflow paths report one context", () => {
    const checks = readiness.resolveCheckWorkflows(
      [suiteRun(1, 93602180530), suiteRun(2, 93601966999)],
      suiteIndex(),
    );
    const r = evalPr([...greenChecks().filter((c) => c.name !== "build"), ...checks]);
    expect(r.verdict).toBe("FAIL");
    expect(r.failures.join("\n")).toMatch(/duplicate-source: 'build' was reported 2 times from 2 source/);
  });

  it("reports untrusted-source when the resolved workflow path is not the inventory's for that context", () => {
    const [run] = readiness.resolveCheckWorkflows([suiteRun(1, 93601966999)], suiteIndex());
    const r = evalPr([...greenChecks().filter((c) => c.name !== "build"), run]);
    expect(r.verdict).toBe("FAIL");
    expect(r.failures.join("\n")).toMatch(
      /untrusted-source: 'build' was reported by workflow '\.github\/workflows\/source-leak-gate\.yml', but the inventory expects '\.github\/workflows\/gates\.yml'/,
    );
  });

  it("leaves an unresolved check run judged exactly as before", () => {
    const [run] = readiness.resolveCheckWorkflows([suiteRun(1, 4242)], new Map());
    const r = evalPr([...greenChecks().filter((c) => c.name !== "build"), run]);
    expect(r.failures).toEqual([]);
    expect(r.verdict).toBe("PASS");
  });
});

describe("fixed engine source and subprocess boundary", () => {
  function fixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "readiness-source-"));
    const engine = path.join(root, readiness.QUEUE_ENGINE_DIRECTORY); fs.mkdirSync(engine);
    const calls = [], state = { pin: readiness.QUEUE_ENGINE_PIN, dirty: "", candidate: GROUP, output: JSON.stringify({ fixture: true }), afterPin: null };
    let sourceReads = 0;
    const execute = (command, args, options) => {
      calls.push({ command, args, options });
      if (command !== "git") { if (state.error) throw state.error; return state.output; }
      const cwd = args[args.indexOf("-C") + 1], op = args.slice(args.indexOf("-C") + 2);
      if (op.join(" ") === "rev-parse --show-toplevel") return engine + "\n";
      if (op.join(" ") === "rev-parse HEAD") {
        if (cwd === engine) { sourceReads++; return (sourceReads > 1 && state.afterPin ? state.afterPin : state.pin) + "\n"; }
        return state.candidate + "\n";
      }
      if (op[0] === "status") return state.dirty;
      throw new Error("unexpected fixture command");
    };
    return { root, engine, calls, state, reader: readiness.createQueueEngineReader(root, "fixture-token", execute),
      dispose: () => fs.rmSync(root, { recursive: true, force: true }) };
  }
  it("uses only fixed engine entrypoints and bounded clean environment with no shell", () => {
    const f = fixture();
    try {
      expect(f.reader("boundary", ["--repo", REPO, "--pr", "7", "--head", HEAD], GROUP)).toEqual({ fixture: true });
      const call = f.calls.find(c => c.command !== "git");
      expect(call.command).toBe("python3");
      expect(call.args).toEqual([path.join(f.engine, "scripts/verification-boundary.py"), "--repo", REPO, "--pr", "7", "--head", HEAD]);
      expect(call.options).toMatchObject({ cwd: f.root, timeout: 90_000, maxBuffer: 4 * 1024 * 1024,
        env: { GH_HOST: "github.com", GH_TOKEN: "fixture-token", GIT_NO_REPLACE_OBJECTS: "1", PYTHONDONTWRITEBYTECODE: "1" } });
      expect(call.options.shell).toBeUndefined();
      expect(call.options.env.GIT_DIR).toBeUndefined();
      expect(call.options.env.PYTHONPATH).toBeUndefined();
      expect(call.options.env.NODE_OPTIONS).toBeUndefined();
      expect(f.calls.filter(c => c.command === "git" && c.args.at(-1) === "HEAD")).toHaveLength(4);
    } finally { f.dispose(); }
  });
  it("refuses wrong or dirty source, wrong candidate, and a source change during execution", () => {
    for (const changes of [{ pin: "f".repeat(40) }, { dirty: "?? untrusted.py\n" }, { candidate: HEAD }, { afterPin: "f".repeat(40) }]) {
      const f = fixture();
      try { Object.assign(f.state, changes); expect(() => f.reader("boundary", [], GROUP)).toThrow(); }
      finally { f.dispose(); }
    }
    const f = fixture();
    try {
      fs.rmdirSync(f.engine); fs.symlinkSync(f.root, f.engine);
      expect(() => f.reader("boundary", [], GROUP)).toThrow(/fixed checkout/);
      expect(f.calls).toEqual([]);
    } finally { f.dispose(); }
  });
  it("rejects incomplete output and subprocess failure without exposing captured credentials", () => {
    const f = fixture();
    try {
      f.state.output = '{}\n::notice::annotation'; expect(() => f.reader("boundary", [], GROUP)).toThrow(/one JSON document/);
      f.state.error = new Error("fixture-token in captured process output");
      expect(() => f.reader("boundary", [], GROUP)).toThrow(/engine refused or could not complete/);
      expect(() => f.reader("boundary", [], GROUP)).not.toThrow(/fixture-token/);
    } finally { f.dispose(); }
  });
});

// The engine pins are read as YAML values, so a quoted and an unquoted SHA are the same pin.
const ENGINE_CALLER = "cinatra-ai/ci/.github/workflows/truthful-attribution-gate.yml@";
const engineSteps = text => Object.values(parseYaml(text)?.jobs ?? {})
  .flatMap(job => (Array.isArray(job?.steps) ? job.steps : [])).filter(step => step?.with?.repository === "cinatra-ai/ci");
const engineCallers = text => Object.values(parseYaml(text)?.jobs ?? {})
  .filter(job => typeof job?.uses === "string" && job.uses.startsWith(ENGINE_CALLER));

describe("coordinated immutable queue engine pins", () => {
  it("reads a quoted and an unquoted engine SHA as the same pin", () => {
    const pin = readiness.QUEUE_ENGINE_PIN;
    for (const q of ["", '"', "'"]) {
      const steps = `jobs:\n  m:\n    steps:\n      - uses: actions/checkout@v1\n        with:\n          repository: cinatra-ai/ci\n          ref: ${q}${pin}${q}\n          path: ${readiness.QUEUE_ENGINE_DIRECTORY}\n`;
      expect(engineSteps(steps).map(step => [step.with.ref, step.with.path])).toEqual([[pin, readiness.QUEUE_ENGINE_DIRECTORY]]);
      const caller = `jobs:\n  g:\n    uses: ${q}${ENGINE_CALLER}${pin}${q}\n    with:\n      ref: ${q}${pin}${q}\n`;
      expect(engineCallers(caller).map(job => [job.uses.slice(ENGINE_CALLER.length), job.with?.ref])).toEqual([[pin, pin]]);
    }
  });
  it("binds all consumer selections to the same full source SHA without widening events or grants", () => {
    const root = path.resolve(import.meta.dirname, "../../..");
    const read = name => fs.readFileSync(path.join(root, name), "utf8");
    const pin = readiness.QUEUE_ENGINE_PIN;
    expect(pin).toMatch(/^[0-9a-f]{40}$/);
    const suite = JSON.parse(read(".github/gate-suite.json"));
    const attribution = suite.requiredContexts.filter(c => c.context === "truthful-attribution-gate / truthful-attribution-gate");
    expect(attribution).toHaveLength(1); expect(attribution[0].pinned).toBe(pin);
    expect(attribution[0].allowedEvents).toEqual(["pull_request", "push", "merge_group"]);
    const callers = engineCallers(read(".github/workflows/truthful-attribution-gate.yml"));
    expect(callers.map(job => [job.uses.slice(ENGINE_CALLER.length), job.with?.ref])).toEqual([[pin, pin]]);
    expect(engineSteps(read(".github/workflows/attribution-record-reverify.yml")).map(step => step.with.ref)).toEqual([pin]);
    const workflow = read(".github/workflows/merge-readiness-reusable.yml");
    expect(engineSteps(workflow).map(step => [step.with.ref, step.with.path])).toEqual([[pin, readiness.QUEUE_ENGINE_DIRECTORY]]);
    expect(workflow).toContain("fetch-depth: ${{ github.event_name == 'merge_group' && '0' || '1' }}");
    expect(workflow).not.toMatch(/(?:contents|checks|actions|pull-requests): write/);
    expect(workflow).toContain("timeout-minutes: 115");
  });
});

describe("the expected set follows the pull request's base branch (#3653)", () => {
  // The heavy workflows trigger only for pull requests into the default
  // branch. A stacked pull request into a feature branch runs the light gates
  // alone, so only those can be expected on it.
  const HEAVY = ".github/workflows/build-image.yml";
  const CRM = ".github/workflows/crm-migration-gate.yml";
  const STACKED = "feat/stacked-base";
  const everyBase = () => ({ pull_request: { branches: null, "branches-ignore": null } });
  const stackedInventory = () => {
    const inv = inventory();
    inv.expected.push(
      { context: "image", app: "github-actions", workflow: HEAVY, paths: ["**"] },
      { context: "CRM migration gates", app: "github-actions", workflow: CRM, paths: ["**"] },
    );
    inv.triggers = {
      ".github/workflows/design-visual-verify.yml": everyBase(),
      ".github/workflows/gates.yml": everyBase(),
      ".github/workflows/source-leak-gate.yml": everyBase(),
      [HEAVY]: { pull_request: { branches: ["main"], "branches-ignore": null } },
      [CRM]: { pull_request: { branches: ["main"], "branches-ignore": null } },
    };
    return inv;
  };
  const heavyChecks = () => [ok("image", "build-image.yml"), ok("CRM migration gates", "crm-migration-gate.yml")];
  const evalBase = (baseRef, checks, inv = stackedInventory()) =>
    evaluateReadiness({ inventory: inv, checks, changedPaths: ["src/a.ts"], eventName: "pull_request", baseRef });

  it("expects only the workflows whose pull_request trigger includes a feature-branch base", () => {
    const r = evalBase(STACKED, greenChecks());
    expect(r.failures).toEqual([]);
    expect(r.verdict).toBe("PASS");
    expect(r.waitedOn).toEqual(["build", "source-leak-gate / source-leak-gate", "design-visual-verify"]);
    expect(r.notExpected).toEqual([
      `not expected: ${HEAVY} (trigger excludes base '${STACKED}')`,
      `not expected: ${CRM} (trigger excludes base '${STACKED}')`,
    ]);
  });

  it("keeps the full set for a pull request into the default branch", () => {
    const light = evalBase("main", greenChecks());
    expect(light.verdict).toBe("FAIL");
    expect(light.failures).toEqual([
      `missing: no check run named 'image' reported on the candidate (expected from ${HEAVY})`,
      `missing: no check run named 'CRM migration gates' reported on the candidate (expected from ${CRM})`,
    ]);
    const full = evalBase("main", [...greenChecks(), ...heavyChecks()]);
    expect(full.verdict).toBe("PASS");
    expect(full.waitedOn).toHaveLength(5);
    expect(full.notExpected).toEqual([]);
  });

  it("still judges every gate that runs for a feature-branch base", () => {
    const red = greenChecks();
    red[0] = { ...red[0], conclusion: "failure" };
    expect(evalBase(STACKED, red).failures).toEqual(["failed: 'build'"]);
    expect(evalBase(STACKED, greenChecks().slice(1)).failures.join("\n")).toMatch(/^missing: no check run named 'build'/m);
  });

  it("excludes a workflow whose branches-ignore names the base, and prints the reason", () => {
    const inv = inventory();
    inv.triggers = {
      ".github/workflows/source-leak-gate.yml": { pull_request: { branches: null, "branches-ignore": ["release/**"] } },
    };
    const light = greenChecks().filter((c) => c.name !== "source-leak-gate / source-leak-gate");
    const r = evalBase("release/2026-09", light, inv);
    expect(r.verdict).toBe("PASS");
    expect(r.notExpected).toEqual([
      "not expected: .github/workflows/source-leak-gate.yml (trigger excludes base 'release/2026-09')",
    ]);
    const summary = readiness.renderSummary({ candidateSha: HEAD, lookupSha: HEAD, eventName: "pull_request", result: r });
    expect(summary.split("\n")).toContain(
      "  not expected: .github/workflows/source-leak-gate.yml (trigger excludes base 'release/2026-09')",
    );
    // A base the ignore list does not name keeps the workflow expected, and a
    // workflow with no recorded trigger is expected for every base, as before.
    const other = evalBase("main", light, inv);
    expect(other.failures).toEqual([
      "missing: no check run named 'source-leak-gate / source-leak-gate' reported on the candidate (expected from .github/workflows/source-leak-gate.yml)",
    ]);
    expect(r.waitedOn).toEqual(["build", "design-visual-verify"]);
  });

  it("prints the base, the derived set and every excluded workflow in the job summary", () => {
    const summary = readiness.renderSummary({
      candidateSha: HEAD,
      lookupSha: HEAD,
      eventName: "pull_request",
      result: evalBase(STACKED, greenChecks()),
    });
    const lines = summary.split("\n");
    expect(lines).toContain(`  base: ${STACKED}`);
    expect(lines).toContain(`  expected set for base '${STACKED}': 3 context(s) from 3 workflow(s)`);
    expect(lines).toContain("    expected: build (from .github/workflows/gates.yml)");
    expect(lines).toContain(`  not expected: ${HEAVY} (trigger excludes base '${STACKED}')`);
    expect(lines).toContain(`  not expected: ${CRM} (trigger excludes base '${STACKED}')`);
    expect(summary).not.toContain("expected: image");
  });

  it("settles and budgets the wait on the workflows that run for the base", () => {
    const inv = stackedInventory();
    inv.expected = inv.expected.map((e) => ({ ...e, timeoutMinutes: e.workflow === HEAVY ? 90 : 20 }));
    const paths = ["src/a.ts"];
    expect(isSettled({ inventory: inv, checks: greenChecks(), changedPaths: paths, baseRef: STACKED })).toBe(true);
    expect(isSettled({ inventory: inv, checks: greenChecks(), changedPaths: paths, baseRef: "main" })).toBe(false);
    expect(waitBudgetMinutes({ inventory: inv, changedPaths: paths, baseRef: STACKED })).toBe(20 + WAIT_MARGIN_MINUTES);
    expect(waitBudgetMinutes({ inventory: inv, changedPaths: paths, baseRef: "main" })).toBe(90 + WAIT_MARGIN_MINUTES);
  });

  it("reads the base from the pull_request payload and fails closed without it", () => {
    const payload = { pull_request: { number: 7, base: { ref: STACKED } } };
    expect(readiness.resolveBaseRef({ eventName: "pull_request", payload })).toBe(STACKED);
    expect(() => readiness.resolveBaseRef({ eventName: "pull_request", payload: {} })).toThrow(
      /without the pull request's base branch/,
    );
    expect(() =>
      readiness.resolveBaseRef({ eventName: "pull_request", payload: { pull_request: { base: { ref: "" } } } }),
    ).toThrow(/failing closed/);
  });

  it("keeps the full set on the queue event, which reads no pull request base", () => {
    const payload = { merge_group: { head_sha: "b".repeat(40), base_ref: "refs/heads/main" } };
    expect(readiness.resolveBaseRef({ eventName: "merge_group", payload })).toBeNull();
    const r = evaluateReadiness({
      inventory: stackedInventory(),
      checks: greenChecks(),
      changedPaths: ["src/a.ts"],
      eventName: "merge_group",
      queue: queuePair(),
      baseRef: null,
    });
    expect(r.verdict).toBe("FAIL");
    expect(r.failures.filter((f) => f.startsWith("missing:"))).toHaveLength(2);
    expect(r.notExpected).toEqual([]);
  });
});

describe("branch filters match the base as GitHub matches them (#3653)", () => {
  const match = (patterns, branch) => readiness.matchesBranchFilter(patterns, branch);

  it("keeps '*' inside one segment and lets '**' cross '/'", () => {
    expect(match(["feature/*"], "feature/my-branch")).toBe(true);
    expect(match(["feature/*"], "feature/beta/my-branch")).toBe(false);
    expect(match(["feature/**"], "feature/beta/my-branch")).toBe(true);
    expect(match(["*"], "main")).toBe(true);
    expect(match(["*"], "releases/10")).toBe(false);
    expect(match(["**"], "all/the/branches")).toBe(true);
    expect(match(["**/hotfix"], "hotfix")).toBe(true);
    expect(match(["**/hotfix"], "team/a/hotfix")).toBe(true);
    expect(match(["main"], "main")).toBe(true);
    expect(match(["main"], "main-next")).toBe(false);
    expect(match(["main"], "feat/main")).toBe(false);
  });

  it("lets the last matching pattern decide: '!' excludes, a later positive match includes again", () => {
    const filter = ["releases/**", "!releases/**-alpha"];
    expect(match(filter, "releases/10")).toBe(true);
    expect(match(filter, "releases/10-alpha")).toBe(false);
    expect(match([...filter, "releases/beta-alpha"], "releases/beta-alpha")).toBe(true);
    expect(match(["!main"], "main")).toBe(false);
  });

  it("reads '?', '+', a character class and '\\' as the filter syntax defines them", () => {
    const stack = ["stack-[ab12].[0-9]+"];
    expect(match(stack, "stack-a.10")).toBe(true);
    expect(match(stack, "stack-2.7")).toBe(true);
    expect(match(stack, "stack-c.7")).toBe(false);
    expect(match(stack, "stack-a.")).toBe(false);
    expect(match(stack, "stack-ax10")).toBe(false);
    expect(match(["team-[a-c]"], "team-b")).toBe(true);
    expect(match(["team-[a-c]"], "team-d")).toBe(false);
    expect(match(["feat?"], "fea")).toBe(true);
    expect(match(["feat?"], "feat")).toBe(true);
    expect(match(["feat?"], "feats")).toBe(false);
    expect(match(["hot\\*fix"], "hot*fix")).toBe(true);
    expect(match(["hot\\*fix"], "hotxfix")).toBe(false);
  });

  it("accepts recorded triggers and rejects a malformed one instead of guessing", () => {
    const withTriggers = (pull_request) => {
      const inv = inventory();
      inv.triggers = { ".github/workflows/gates.yml": { pull_request } };
      return inv;
    };
    expect(validateInventory(withTriggers({ branches: ["main", "releases/**"], "branches-ignore": null })).ok).toBe(true);
    expect(validateInventory(withTriggers({ branches: null, "branches-ignore": ["release/**"] })).ok).toBe(true);
    expect(validateInventory(withTriggers(null)).ok).toBe(true);
    for (const bad of [
      { branches: "main", "branches-ignore": null },
      { branches: [], "branches-ignore": null },
      { branches: ["main", ""], "branches-ignore": null },
      { branches: ["main"], "branches-ignore": ["release/**"] },
      { branches: ["release-[x"], "branches-ignore": null },
      { branches: ["release-[._]"], "branches-ignore": null },
      { branches: ["trailing\\"], "branches-ignore": null },
      "main",
    ]) {
      expect(validateInventory(withTriggers(bad)).problems.join("\n")).toMatch(/\.github\/workflows\/gates\.yml/);
    }
    const notAMap = inventory();
    notAMap.triggers = [];
    expect(validateInventory(notAMap).problems.join("\n")).toMatch(/'triggers'/);
  });
});

/* ------------------------------------------------------------------ *
 * cinatra#3673: each workflow is read from its latest run at the head
 * ------------------------------------------------------------------ */

// A draft pull request marked ready seconds after it was opened runs a
// workflow twice at one head. Concurrency cancels the first run: its jobs end
// cancelled, or failed when killed mid-way, while the second run has not yet
// created every job. The fixtures are API-shaped listings of one head: its
// check runs and its workflow runs.
const GATES = ".github/workflows/gates.yml";
const LEAK = ".github/workflows/source-leak-gate.yml";
const DESIGN = ".github/workflows/design-visual-verify.yml";
const TEST_MERGE = "e".repeat(40);

/** One entry of the head's workflow runs listing. */
const workflowRun = (id, suite, workflowPath, status = "completed", conclusion = status === "completed" ? "success" : null) =>
  ({ id, check_suite_id: suite, path: workflowPath, head_sha: HEAD, event: "pull_request", status, conclusion, run_attempt: 1 });

/** One entry of the head's check-runs listing, as the API returns it. */
const checkRun = (id, suite, runId, name, status = "completed", conclusion = status === "completed" ? "success" : null) => ({
  id,
  name,
  status,
  conclusion,
  completed_at: status === "completed" ? "2026-09-25T10:00:00Z" : null,
  app: { slug: "github-actions" },
  check_suite: { id: suite },
  html_url: `https://github.com/octo-org/octo-repo/actions/runs/${runId}/job/${id}`,
});

const listing = (runs) => ({ total_count: runs.length, workflow_runs: runs });

/** The leak and design gates: one green run each, on every head below. */
const otherRuns = () => [workflowRun(300, 3000, LEAK), workflowRun(400, 4000, DESIGN)];
const otherChecks = () => [
  checkRun(3001, 3000, 300, "source-leak-gate / source-leak-gate"),
  checkRun(4001, 4000, 400, "design-visual-verify"),
];

/** Heads with ONE run per workflow: the cases cinatra#3673 leaves unchanged. */
const singleBatch = () => [
  {
    name: "every context green",
    checkRuns: [checkRun(1001, 1000, 100, "build"), ...otherChecks()],
    runs: [workflowRun(100, 1000, GATES), ...otherRuns()],
  },
  {
    name: "one context failed",
    checkRuns: [checkRun(1001, 1000, 100, "build", "completed", "failure"), ...otherChecks()],
    runs: [workflowRun(100, 1000, GATES, "completed", "failure"), ...otherRuns()],
  },
  {
    name: "the only run cancelled",
    checkRuns: [checkRun(1001, 1000, 100, "build", "completed", "cancelled"), ...otherChecks()],
    runs: [workflowRun(100, 1000, GATES, "completed", "cancelled"), ...otherRuns()],
  },
  {
    name: "one context still queued",
    checkRuns: [checkRun(1001, 1000, 100, "build", "queued"), ...otherChecks()],
    runs: [workflowRun(100, 1000, GATES, "in_progress"), ...otherRuns()],
    waitedMinutes: 12,
  },
  {
    name: "one context missing",
    checkRuns: otherChecks(),
    runs: [workflowRun(100, 1000, GATES), ...otherRuns()],
  },
  {
    name: "a re-run inside one run",
    checkRuns: [
      checkRun(1002, 1000, 100, "build"),
      checkRun(1001, 1000, 100, "build", "completed", "failure"),
      ...otherChecks(),
    ],
    runs: [workflowRun(100, 1000, GATES), ...otherRuns()],
  },
  {
    name: "unknown checks beside the expected set",
    checkRuns: [
      checkRun(1001, 1000, 100, "build"),
      checkRun(1003, 1000, 100, "Detect CI impact"),
      checkRun(5001, 5000, 500, "merge-readiness / merge-readiness", "in_progress"),
      { ...checkRun(9001, 9000, 0, "CodeQL"), app: { slug: "code-scanning" }, html_url: "https://github.com/octo-org/octo-repo/runs/9001" },
      ...otherChecks(),
    ],
    runs: [
      workflowRun(100, 1000, GATES),
      workflowRun(500, 5000, ".github/workflows/merge-readiness.yml", "in_progress"),
      ...otherRuns(),
    ],
  },
  {
    name: "two workflows report one context",
    checkRuns: [checkRun(6001, 6000, 600, "build"), checkRun(1001, 1000, 100, "build"), ...otherChecks()],
    runs: [workflowRun(100, 1000, GATES), workflowRun(600, 6000, ".github/workflows/gates-copy.yml"), ...otherRuns()],
  },
];

/** What the CLI does with one poll's two listings. */
const judgeListings = (checkRuns, runs, { waitedMinutes, baseRef = null, latestJobs } = {}) => {
  const checks = readiness.resolveLatestRuns(
    checkRuns.map(readiness.checkRunFromApi),
    readiness.readWorkflowRuns(listing(runs), HEAD),
    latestJobs,
  );
  const args = { inventory: inventory(), checks, changedPaths: ["src/app/page.tsx"], baseRef };
  const result = evaluateReadiness({ ...args, eventName: "pull_request", waitedMinutes });
  return { result, settled: isSettled(args), readFrom: readiness.renderReadFrom(result).split("\n") };
};

// Run 100 (check suite 1000) is the first run of gates.yml at the head; run
// 200 (check suite 2000) is the second.
const cancelledFirstRun = () => workflowRun(100, 1000, GATES, "completed", "cancelled");
const killedBuild = () => checkRun(1001, 1000, 100, "build", "completed", "failure");
const SUPERSEDED = `superseded run ignored: run 100 of ${GATES} — run 200 is the latest of that workflow at the head`;

describe("each workflow is read from its latest run at the head (cinatra#3673)", () => {
  it("reads ready when the older run was cancelled with a failed job and the newer run is green", () => {
    const { result, settled, readFrom } = judgeListings(
      [checkRun(2001, 2000, 200, "build"), killedBuild(), ...otherChecks()],
      [cancelledFirstRun(), workflowRun(200, 2000, GATES), ...otherRuns()],
    );
    expect(result.failures).toEqual([]);
    expect(result.pending).toEqual([]);
    expect(result.verdict).toBe("PASS");
    expect(settled).toBe(true);
    expect(result.reports).toEqual([SUPERSEDED]);
    expect(readFrom).toContain(`  read 'build' from run 200 of ${GATES}`);
  });

  it("is pending, not failed, while the newer run still runs the job", () => {
    const { result, settled } = judgeListings(
      [checkRun(2001, 2000, 200, "build", "in_progress"), killedBuild(), ...otherChecks()],
      [cancelledFirstRun(), workflowRun(200, 2000, GATES, "in_progress"), ...otherRuns()],
    );
    expect(result.failures).toEqual([]);
    expect(result.verdict).toBe("PENDING");
    expect(result.pending).toEqual(["pending: 'build' is still 'in_progress' after 90 minutes — not a failure"]);
    expect(settled).toBe(false);
  });

  it("keeps a cancelled run a failure when it is the latest run of its workflow", () => {
    const only = judgeListings(
      [checkRun(1001, 1000, 100, "build", "completed", "cancelled"), ...otherChecks()],
      [cancelledFirstRun(), ...otherRuns()],
    );
    expect(only.result.verdict).toBe("FAIL");
    expect(only.result.failures).toEqual(["cancelled: 'build'"]);
    expect(only.result.reports).toEqual([]);
    expect(only.readFrom).toContain(`  read 'build' from run 100 of ${GATES}`);

    // A newer run cancelled in its turn is read; the older green run does not stand in for it.
    const newerCancelled = judgeListings(
      [checkRun(2001, 2000, 200, "build", "completed", "cancelled"), checkRun(1001, 1000, 100, "build"), ...otherChecks()],
      [workflowRun(100, 1000, GATES), workflowRun(200, 2000, GATES, "completed", "cancelled"), ...otherRuns()],
    );
    expect(newerCancelled.result.verdict).toBe("FAIL");
    expect(newerCancelled.result.failures).toEqual(["cancelled: 'build'"]);

    // A newer run cancelled before it created the job leaves that job missing.
    const cancelledEarly = judgeListings(
      [checkRun(1001, 1000, 100, "build"), ...otherChecks()],
      [workflowRun(100, 1000, GATES), workflowRun(200, 2000, GATES, "completed", "cancelled"), ...otherRuns()],
    );
    expect(cancelledEarly.result.verdict).toBe("FAIL");
    expect(cancelledEarly.result.failures).toEqual([
      `missing: no check run named 'build' in the latest run 200 of ${GATES}, which concluded 'cancelled' (a superseded run's check run is ignored)`,
    ]);
  });

  it("keeps a job only the older run reported pending until the newer run ends, then reads it from the newer run", () => {
    // The measured shape: the newer run is running and has not created 'build' yet.
    const during = judgeListings(
      [killedBuild(), ...otherChecks()],
      [cancelledFirstRun(), workflowRun(200, 2000, GATES, "in_progress"), ...otherRuns()],
      { waitedMinutes: 3 },
    );
    expect(during.result.failures).toEqual([]);
    expect(during.result.verdict).toBe("PENDING");
    expect(during.result.pending).toEqual([
      `pending: 'build' is not yet reported by the latest run 200 of ${GATES} (still 'in_progress') after 3 minutes — not a failure`,
    ]);
    expect(during.result.reports).toEqual([SUPERSEDED]);
    expect(during.settled).toBe(false);
    expect(during.readFrom.join("\n")).not.toContain("'build'");

    const after = judgeListings(
      [checkRun(2001, 2000, 200, "build"), killedBuild(), ...otherChecks()],
      [cancelledFirstRun(), workflowRun(200, 2000, GATES), ...otherRuns()],
    );
    expect(after.result.verdict).toBe("PASS");
    expect(after.settled).toBe(true);
    expect(after.readFrom).toContain(`  read 'build' from run 200 of ${GATES}`);

    // A newer run that ended without the job leaves it missing, never passed on the older run's word.
    const ended = judgeListings(
      [killedBuild(), ...otherChecks()],
      [cancelledFirstRun(), workflowRun(200, 2000, GATES, "completed", "failure"), ...otherRuns()],
    );
    expect(ended.result.verdict).toBe("FAIL");
    expect(ended.result.failures).toEqual([
      `missing: no check run named 'build' in the latest run 200 of ${GATES}, which concluded 'failure' (a superseded run's check run is ignored)`,
    ]);
  });

  it("refuses a runs listing it cannot read, and names the reason", () => {
    const run = cancelledFirstRun;
    const other = "f".repeat(40);
    for (const [value, reason] of [
      [null, "the listing is not an object"],
      [{ total_count: 1 }, "'workflow_runs' is not an array"],
      [{ total_count: "1", workflow_runs: [run()] }, "'total_count' is not a count"],
      [{ total_count: 3, workflow_runs: [run()] }, "the listing holds 1 of 3 runs"],
      [listing([{ ...run(), id: "100" }]), "run #1 has no run id"],
      [listing([run(), run()]), "run 100 is listed twice"],
      [listing([{ ...run(), check_suite_id: null }]), "run 100 has no check suite id"],
      [listing([run(), { ...run(), id: 101 }]), "run 101 shares check suite 1000 with another run"],
      [listing([{ ...run(), path: "" }]), "run 100 names no workflow path"],
      [listing([{ ...run(), status: null }]), "run 100 has no status"],
      [listing([{ ...run(), conclusion: 1 }]), "run 100 has a malformed conclusion"],
      [listing([{ ...run(), head_sha: other }]), `run 100 belongs to head ${other}`],
    ]) {
      expect(() => readiness.readWorkflowRuns(value, HEAD)).toThrow(
        `cannot read the workflow runs of ${HEAD} (${reason}) — refusing`,
      );
    }
  });

  it("renders a head with one run per workflow byte-identically to the evaluator before cinatra#3673", () => {
    // Captured from the unchanged evaluator on the same listings (its own
    // check-run mapping, suite index and summary).
    const head = (verdict) => [
      `merge-readiness: ${verdict}`,
      "  event: pull_request",
      `  candidate: ${TEST_MERGE}`,
      `  checks read from: ${HEAD} (the head that carries the runs; the candidate above is the tree under evaluation)`,
      "  base: main",
      "  expected set for base 'main': 3 context(s) from 3 workflow(s)",
      "    expected: build (from .github/workflows/gates.yml)",
      "    expected: source-leak-gate / source-leak-gate (from .github/workflows/source-leak-gate.yml)",
      "    expected: design-visual-verify (from .github/workflows/design-visual-verify.yml)",
      "  waited on 3 expected context(s)",
    ];
    const unknown = "  report: unknown check (not in .github/merge-readiness.json; reported, not waited on):";
    const golden = {
      "every context green": head("PASS"),
      "one context failed": [...head("FAIL"), "  FAIL: failed: 'build'"],
      "the only run cancelled": [...head("FAIL"), "  FAIL: cancelled: 'build'"],
      "one context still queued": [...head("PENDING"), "  pending: 'build' is still 'queued' after 12 minutes — not a failure"],
      "one context missing": [
        ...head("FAIL"),
        "  FAIL: missing: no check run named 'build' reported on the candidate (expected from .github/workflows/gates.yml)",
      ],
      "a re-run inside one run": [...head("PASS"), "  report: re-run (the latest of 2 runs from one source decides): 'build'"],
      "unknown checks beside the expected set": [...head("PASS"), `${unknown} Detect CI impact`, `${unknown} CodeQL`],
      "two workflows report one context": [
        ...head("FAIL"),
        "  FAIL: duplicate-source: 'build' was reported 2 times from 2 source(s) [github-actions:.github/workflows/gates-copy.yml, github-actions:.github/workflows/gates.yml] — which run branch protection would match is ambiguous",
      ],
    };
    const cases = singleBatch();
    expect(cases.map((s) => s.name)).toEqual(Object.keys(golden));
    for (const s of cases) {
      const { result } = judgeListings(s.checkRuns, s.runs, { waitedMinutes: s.waitedMinutes, baseRef: "main" });
      const summary = readiness.renderSummary({ candidateSha: TEST_MERGE, lookupSha: HEAD, eventName: "pull_request", result });
      expect(summary, s.name).toBe(golden[s.name].join("\n"));
    }
  });
});

describe("the evaluator reads a pull request once and waits on the queue event (cinatra#3673, cinatra#6863)", () => {
  const SCRIPT = path.resolve(import.meta.dirname, "../merge-readiness.mjs");
  // Stands in for fetch in the evaluator's own process: every read of the
  // check runs starts the next poll of the fixture, and the runs listing
  // answers from that same poll. Every sleep is recorded and ends at once; an
  // evaluator that keeps sleeping is stopped with exit code 99.
  const FETCH_STANDIN = `
import fs from "node:fs";
const fixture = JSON.parse(fs.readFileSync(process.env.READINESS_FIXTURE, "utf8"));
let poll = 0;
let sleeps = 0;
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms) => {
  fs.appendFileSync(process.env.READINESS_SLEEPS, ms + "\\n");
  if (++sleeps > 20) process.exit(99);
  return realSetTimeout(fn, 0);
};
const current = () => fixture.polls[Math.min(Math.max(poll, 1), fixture.polls.length) - 1];
const reply = (status, body, date) =>
  ({ ok: status === 200, status, statusText: { 200: "OK", 403: "Forbidden" }[status] ?? "Not Found", json: async () => body,
    headers: { get: (name) => (name === "date" ? date ?? null : null) } });
globalThis.fetch = async (url) => {
  const { pathname, searchParams } = new URL(url);
  if (pathname.endsWith("/check-runs")) {
    if (searchParams.get("page") === "1") poll += 1;
    return reply(200, { total_count: current().checkRuns.length, check_runs: current().checkRuns }, current().date);
  }
  if (pathname.endsWith("/actions/runs")) return current().runsStatus ? reply(current().runsStatus, { message: "refused" }) : reply(200, current().runs, current().date);
  if (pathname.endsWith("/jobs")) {
    const of = current().jobs?.[pathname.split("/").at(-2)];
    if (!of) return reply(404, { message: "no jobs in the fixture" });
    // As the API: only filter=latest leaves the earlier attempts out.
    const ids = searchParams.get("filter") === "latest" ? of.latest : [...of.latest, ...of.earlier];
    const page = Number(searchParams.get("page"));
    const jobs = ids.slice((page - 1) * 100, page * 100)
      .map((id) => ({ id, check_run_url: "https://api.github.com/repos/octo-org/octo-repo/check-runs/" + id }));
    return reply(200, { total_count: ids.length, jobs }, current().date);
  }
  if (pathname.endsWith("/files")) {
    const listed = current().filePages?.[Number(searchParams.get("page")) - 1];
    return listed ? reply(200, listed.rows, listed.date) : reply(200, [fixture.file]);
  }
  if (pathname.endsWith("/pulls/7")) return reply(200, fixture.pull);
  return reply(404, { message: "not in the fixture" });
};
`;
  const cliInventory = () => {
    const inv = inventory();
    inv.expected.push({ context: "Create GitHub Release", app: "github-actions", workflow: GATES, paths: ["**"] });
    return inv;
  };

  /**
   * The queue event's authority: stand-ins for the pinned engine checkout, for
   * git (which names both checkouts' commits) and for python3.
   */
  function writeQueueAuthority(dir) {
    const engine = path.join(dir, readiness.QUEUE_ENGINE_DIRECTORY);
    const bin = path.join(dir, "bin");
    fs.mkdirSync(path.join(engine, "scripts"), { recursive: true });
    fs.mkdirSync(bin);
    const report = { arm: "merge-group", mode: "enforce", repo: REPO, apiSkippedReason: null, findingCount: 0, findings: [], queueBinding: queueBinding() };
    fs.writeFileSync(path.join(engine, "scripts", "truthful-attribution-gate.mjs"), `console.log(${JSON.stringify(JSON.stringify(report))});\n`);
    fs.writeFileSync(
      path.join(bin, "git"),
      `#!/bin/sh
# called as: git -c <x> -c <y> -C <checkout> <command>
case "$*" in
  *--show-toplevel) echo "$6" ;;
  *"rev-parse HEAD") case "$6" in *${readiness.QUEUE_ENGINE_DIRECTORY}) echo ${readiness.QUEUE_ENGINE_PIN} ;; *) echo ${GROUP} ;; esac ;;
esac
`,
      { mode: 0o755 },
    );
    fs.writeFileSync(path.join(bin, "python3"), `#!/bin/sh\necho '${JSON.stringify(boundaryBinding())}'\n`, { mode: 0o755 });
    return { PATH: `${bin}:/usr/bin:/bin` };
  }

  function runEvaluator(polls, eventName = "pull_request", row = null) {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "readiness-cli-")));
    const queued = eventName === "merge_group";
    try {
      fs.mkdirSync(path.join(dir, ".github"));
      fs.writeFileSync(path.join(dir, ".github", "merge-readiness.json"), JSON.stringify(cliInventory()));
      fs.writeFileSync(path.join(dir, "event.json"), JSON.stringify(queued
        ? { merge_group: { head_sha: GROUP, base_sha: BASE, base_ref: "refs/heads/main" } }
        : { pull_request: { number: 7, base: { ref: "main" } } }));
      const { state } = queueTransport();
      const file = row ?? { filename: "src/app/page.tsx", status: "modified", sha: HEAD, additions: 1, deletions: 0, changes: 1 };
      fs.writeFileSync(path.join(dir, "fixture.json"), JSON.stringify({ polls, pull: state.pull, file }));
      fs.writeFileSync(path.join(dir, "sleeps"), "");
      fs.writeFileSync(path.join(dir, "fetch-standin.mjs"), FETCH_STANDIN);
      const run = spawnSync(process.execPath, ["--import", pathToFileURL(path.join(dir, "fetch-standin.mjs")).href, SCRIPT], {
        encoding: "utf8",
        timeout: 60_000,
        env: {
          ...(queued ? writeQueueAuthority(dir) : {}),
          GITHUB_REPOSITORY: queued ? REPO : "octo-org/octo-repo",
          GITHUB_TOKEN: "fixture-token",
          GITHUB_EVENT_NAME: eventName,
          GITHUB_EVENT_PATH: path.join(dir, "event.json"),
          GITHUB_WORKSPACE: dir,
          MERGE_READINESS_CANDIDATE_SHA: TEST_MERGE,
          MERGE_READINESS_HEAD_SHA: HEAD,
          MERGE_READINESS_POLL_MS: "30000",
          READINESS_SLEEPS: path.join(dir, "sleeps"),
          READINESS_FIXTURE: path.join(dir, "fixture.json"),
        },
      });
      const sleeps = fs.readFileSync(path.join(dir, "sleeps"), "utf8").split("\n").filter(Boolean).map(Number);
      return { status: run.status, stdout: run.stdout, stderr: run.stderr, sleeps };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  const releaseCancelled = () => checkRun(1002, 1000, 100, "Create GitHub Release", "completed", "cancelled");

  /** The last line of the log: the sentence the merge tool re-runs the job on. */
  const PENDING_SENTENCE =
    /^::error::merge-readiness: pending after 1 of 105 allowed minutes — not a failure of this candidate; re-run this job to continue the wait\.$/;
  const lastLine = (stderr) => stderr.trimEnd().split("\n").at(-1);
  const SELF_RUN = workflowRun(500, 5000, ".github/workflows/merge-readiness.yml", "in_progress");
  const release = () => checkRun(1002, 1000, 100, "Create GitHub Release");
  const poll = (checkRuns, gatesStatus = "completed", conclusion) => ({
    checkRuns,
    runs: listing([workflowRun(100, 1000, GATES, gatesStatus, conclusion), SELF_RUN, ...otherRuns()]),
  });
  const allGreen = () => poll([checkRun(1001, 1000, 100, "build"), release(), ...otherChecks()]);
  const buildRunning = () => poll([checkRun(1001, 1000, 100, "build", "in_progress"), release(), ...otherChecks()], "in_progress");

  it("on a pull request: passes at once when every expected check is green", () => {
    const { status, stdout, stderr, sleeps } = runEvaluator([allGreen()]);
    expect(stdout).toContain("merge-readiness: PASS");
    expect(stderr).not.toContain("::error::");
    expect(sleeps).toEqual([]);
    expect(status).toBe(0);
  });

  it("on a pull request: fails at once, naming the check, when every check finished and one failed", () => {
    const { status, stdout, stderr, sleeps } = runEvaluator([
      poll([checkRun(1001, 1000, 100, "build", "completed", "failure"), release(), ...otherChecks()], "completed", "failure"),
    ]);
    expect(stdout).toContain("merge-readiness: FAIL");
    expect(stderr).toContain("::error::merge-readiness: failed: 'build'");
    expect(stderr).not.toContain("re-run this job");
    expect(sleeps).toEqual([]);
    expect(status).toBe(1);
  });

  it("on a pull request: ends at once as pending while one check still runs", () => {
    const { status, stdout, stderr, sleeps } = runEvaluator([buildRunning(), allGreen()]);
    expect(sleeps, "slept on a pull request").toEqual([]);
    expect(stdout).toContain("merge-readiness: PENDING");
    expect(stderr).toContain("pending: 'build' is still 'in_progress'");
    expect(lastLine(stderr)).toMatch(PENDING_SENTENCE);
    expect(status).toBe(EXIT_PENDING);
  });

  it("on a pull request: an expected check that is not registered yet is pending, not missing", () => {
    const { status, stdout, stderr, sleeps } = runEvaluator([poll([release(), ...otherChecks()], "in_progress"), allGreen()]);
    expect(sleeps, "slept on a pull request").toEqual([]);
    expect(stdout).toContain("merge-readiness: PENDING");
    expect(stdout).not.toContain("FAIL");
    expect(stderr).toContain("not judged yet: missing: no check run named 'build'");
    expect(lastLine(stderr)).toMatch(PENDING_SENTENCE);
    expect(status).toBe(EXIT_PENDING);
  });

  it("on a pull request: a failed check beside a running one is named, and judged only on the re-run", () => {
    const { status, stderr, sleeps } = runEvaluator([
      poll([checkRun(1001, 1000, 100, "build", "completed", "failure"), checkRun(1002, 1000, 100, "Create GitHub Release", "queued"), ...otherChecks()], "in_progress"),
    ]);
    expect(sleeps, "slept on a pull request").toEqual([]);
    expect(stderr).toContain("not judged yet: failed: 'build'");
    expect(lastLine(stderr)).toMatch(PENDING_SENTENCE);
    expect(status).toBe(EXIT_PENDING);
  });

  it("on a pull request: a check that never registers stays pending and named, never green", () => {
    for (const p of [poll([release(), ...otherChecks()]), { checkRuns: [], runs: listing([SELF_RUN]) }]) {
      const { status, stdout, stderr, sleeps } = runEvaluator([p]);
      expect(sleeps, "slept on a pull request").toEqual([]);
      expect(stdout).toContain("merge-readiness: PENDING");
      expect(stderr).toContain("not judged yet: missing: no check run named 'build'");
      expect(lastLine(stderr)).toMatch(PENDING_SENTENCE);
      expect(status).toBe(EXIT_PENDING);
    }
  });

  it("on the queue event: still waits until every expected check has finished", () => {
    const onGroup = (p) => ({ ...p, runs: listing(p.runs.workflow_runs.map((r) => ({ ...r, head_sha: GROUP }))) });
    const unregistered = poll([release(), ...otherChecks()], "in_progress");
    const { status, stdout, stderr, sleeps } = runEvaluator([unregistered, buildRunning(), allGreen()].map(onGroup), "merge_group");
    expect(stderr).toBe("");
    expect(stdout).toContain("merge-readiness: PASS");
    expect(sleeps).toEqual([30_000, 30_000]);
    expect(status).toBe(0);
  });

  it("passes a draft pull request made ready seconds later on the re-run after the newer run is green", () => {
    const [first, second] = [
      // The first read: the first run of gates.yml was cancelled, its build killed;
      // the second run has not created either job yet.
      {
        checkRuns: [releaseCancelled(), killedBuild(), ...otherChecks()],
        runs: listing([cancelledFirstRun(), workflowRun(200, 2000, GATES, "in_progress"), ...otherRuns()]),
      },
      // The re-run of this job: the second run is green.
      {
        checkRuns: [
          checkRun(2002, 2000, 200, "Create GitHub Release"),
          checkRun(2001, 2000, 200, "build"),
          releaseCancelled(),
          killedBuild(),
          ...otherChecks(),
        ],
        runs: listing([cancelledFirstRun(), workflowRun(200, 2000, GATES), ...otherRuns()]),
      },
    ];
    const early = runEvaluator([first, second]);
    expect(early.sleeps, "slept on a pull request").toEqual([]);
    expect(lastLine(early.stderr)).toMatch(PENDING_SENTENCE);
    expect(early.status).toBe(EXIT_PENDING);
    const { status, stdout, stderr } = runEvaluator([second]);
    expect(stdout).toContain("merge-readiness: PASS");
    expect(stdout).not.toContain("FAIL:");
    expect(stdout).toContain(`  report: ${SUPERSEDED}`);
    expect(stdout).toContain(`  read 'build' from run 200 of ${GATES}`);
    expect(stdout).toContain(`  read 'Create GitHub Release' from run 200 of ${GATES}`);
    expect(stderr).not.toContain("::error::");
    expect(status).toBe(0);
  });

  it("refuses, non-zero and with the reason, when the runs listing cannot be read", () => {
    const green = {
      checkRuns: [checkRun(1002, 1000, 100, "Create GitHub Release"), checkRun(1001, 1000, 100, "build"), ...otherChecks()],
    };
    const page = `/repos/octo-org/octo-repo/actions/runs?head_sha=${HEAD}&per_page=100&page=1`;
    for (const [poll, reason] of [
      [{ ...green, runs: { message: "Server Error" } }, "a page carries no 'workflow_runs' array"],
      [{ ...green, runsStatus: 403 }, `GET ${page} -> 403 Forbidden`],
    ]) {
      const { status, stdout, stderr } = runEvaluator([poll]);
      expect(stderr).toContain(`cannot read the workflow runs of ${HEAD} (${reason}) — refusing`);
      expect(stderr).toContain("::error::");
      expect(stdout).not.toContain("merge-readiness: PASS");
      expect(status).toBe(1);
    }
  });

  // A renamed file is listed under its new name, with the old one beside it
  // (cinatra#6863). `design-visual-verify` is expected for `src/**` only.
  const renamed = (from, to) => ({ filename: to, previous_filename: from, status: "renamed", sha: HEAD, additions: 0, deletions: 0, changes: 0 });
  const movedOut = () => renamed("src/app/page.tsx", "docs/page.tsx");
  const withoutDesign = () => ({
    checkRuns: [checkRun(1001, 1000, 100, "build"), release(), otherChecks()[0]],
    runs: listing([workflowRun(100, 1000, GATES), SELF_RUN, otherRuns()[0]]),
  });
  const withDesign = (status, conclusion) => ({
    checkRuns: [...withoutDesign().checkRuns, checkRun(4001, 4000, 400, "design-visual-verify", status, conclusion)],
    runs: listing([...withoutDesign().runs.workflow_runs, workflowRun(400, 4000, DESIGN, status, conclusion)]),
  });

  it("on a pull request: a file moved out of a check's paths keeps that check, and its failure fails the job", () => {
    const { status, stderr } = runEvaluator([withDesign("completed", "failure")], "pull_request", movedOut());
    expect(status, "the old name of a renamed file was not counted").toBe(1);
    expect(stderr).toContain("::error::merge-readiness: failed: 'design-visual-verify'");
  });

  it("on a pull request: a file moved out of a check's paths keeps that check, and is pending while it runs", () => {
    const { status, stderr } = runEvaluator([withDesign("in_progress")], "pull_request", movedOut());
    expect(status, "the old name of a renamed file was not counted").toBe(EXIT_PENDING);
    expect(stderr).toContain("pending: 'design-visual-verify' is still 'in_progress'");
    expect(lastLine(stderr)).toMatch(PENDING_SENTENCE);
  });

  it("on a pull request: a file moved out of the paths of a workflow with no run at the head expects nothing from it", () => {
    const { status, stdout, stderr } = runEvaluator([withoutDesign()], "pull_request", movedOut());
    expect(stdout).toContain("merge-readiness: PASS");
    expect(stdout).toContain('not applicable to this candidate (paths ["src/**"]): design-visual-verify');
    expect(stderr).not.toContain("::error::");
    expect(status).toBe(0);
  });

  it("on a pull request: a new name in a check's paths expects the check, with a run of its workflow or without one", () => {
    const movedIn = renamed("docs/page.tsx", "src/app/page.tsx");
    const failed = runEvaluator([withDesign("completed", "failure")], "pull_request", movedIn);
    expect(failed.stderr).toContain("::error::merge-readiness: failed: 'design-visual-verify'");
    expect(failed.status).toBe(1);
    const absent = runEvaluator([withoutDesign()], "pull_request", movedIn);
    expect(absent.stderr).toContain("not judged yet: missing: no check run named 'design-visual-verify'");
    expect(absent.status).toBe(EXIT_PENDING);
  });

  it("on a pull request: a row without an old name is read by its name alone", () => {
    const row = { filename: "docs/page.tsx", status: "modified", sha: HEAD, additions: 1, deletions: 0, changes: 1 };
    const { status, stdout } = runEvaluator([withDesign("completed", "failure")], "pull_request", row);
    expect(stdout).toContain("merge-readiness: PASS");
    expect(status).toBe(0);
  });

  // A restarted run keeps its id and check suite and counts its attempts
  // (cinatra#6863). Every attempt has check runs of its own, also for a job it
  // carries over; the jobs of the latest attempt name the ones that are results.
  const restarted = (status, conclusion) => ({ ...workflowRun(100, 1000, GATES, status, conclusion), run_attempt: 2 });
  const older = (conclusion) => checkRun(1001, 1000, 100, "build", "completed", conclusion);
  const newer = (status, conclusion) => checkRun(1003, 1000, 100, "build", status, conclusion);
  const named = (...ids) => new Map([[100, new Set(ids)]]);
  const judgeBuild = (builds, run, latestJobs) =>
    judgeListings([...builds, ...otherChecks()], [run, ...otherRuns()], { latestJobs });
  const notYet = `pending: 'build' is not yet reported by the latest attempt of run 100 of ${GATES}`;
  const expectPending = ({ result, settled }, label) => {
    expect(result.verdict, label).toBe("PENDING");
    expect(result.failures, label).toEqual([]);
    expect(settled, label).toBe(false);
  };

  it("an earlier attempt's green is pending while the latest attempt does not name it", () => {
    for (const status of ["queued", "in_progress", "completed"]) {
      const judged = judgeBuild([older("success")], restarted(status), named(1003));
      expectPending(judged, status);
      expect(judged.result.pending.join("\n")).toContain(`${notYet} (attempt 2, run '${status}')`);
    }
  });

  it("an earlier attempt's red is pending, not failed, while the latest attempt does not name it", () => {
    for (const status of ["queued", "in_progress", "completed"]) {
      expectPending(judgeBuild([older("failure")], restarted(status), named(1003)), status);
    }
  });

  it("a queued or running newer attempt is pending beside the older green", () => {
    for (const status of ["queued", "in_progress"]) {
      const judged = judgeBuild([older("success"), newer(status)], restarted("in_progress"), named(1003));
      expectPending(judged, status);
      expect(judged.result.pending.join("\n")).toContain(`pending: 'build' is still '${status}'`);
    }
  });

  it("the newer attempt decides once it has reported: green over an older red, red over an older green", () => {
    for (const run of [restarted("in_progress"), restarted("completed")]) {
      const green = judgeBuild([newer("completed", "success"), older("failure")], run, named(1003));
      expect(green.result.verdict).toBe("PASS");
      expect(green.settled).toBe(true);
      const red = judgeBuild([older("success"), newer("completed", "failure")], run, named(1003));
      expect(red.result.failures).toEqual(["failed: 'build'"]);
    }
  });

  // A job that a partial re-run does not repeat has a check run of its own in
  // the new attempt, listed from the restart on.
  it("a result carried into a partial re-run is read as soon as the latest attempt names it", () => {
    for (const run of [restarted("in_progress"), restarted("completed")]) {
      expect(judgeBuild([newer("completed", "success")], run, named(1003)).result.verdict).toBe("PASS");
      expect(judgeBuild([newer("completed", "failure")], run, named(1003)).result.failures).toEqual(["failed: 'build'"]);
    }
  });

  it("a restarted run whose jobs were not read, or a check run without an id, vouches for nothing", () => {
    for (const latestJobs of [undefined, new Map(), new Map([[300, new Set([1003])]])]) {
      const judged = judgeBuild([newer("completed", "success")], restarted("completed"), latestJobs);
      expectPending(judged);
      expect(judged.result.pending.join("\n")).toContain("its jobs could not be read");
    }
    expectPending(judgeBuild([{ ...newer("completed", "success"), id: undefined }], restarted("completed"), named(1003)));
    for (const [check, run, jobs, answer] of [
      [{ id: 1003 }, { run_attempt: 2 }, new Set([1003]), "vouches"],
      [{ id: 1001 }, { run_attempt: 2 }, new Set([1003]), "does-not-vouch"],
      [{ id: 1001 }, { run_attempt: 1 }, undefined, "vouches"],
      [{ id: 1001 }, { run_attempt: 2 }, undefined, "unknown"],
      [{ id: null }, { run_attempt: 2 }, new Set([null]), "unknown"],
    ]) expect(readiness.latestAttemptVouches(check, run, jobs)).toBe(answer);
  });

  it("a first attempt that still runs reads its finished check as before, with no jobs listing", () => {
    const { result, settled } = judgeBuild([older("success")], workflowRun(100, 1000, GATES, "in_progress"));
    expect(result.verdict).toBe("PASS");
    expect(settled).toBe(true);
  });

  it("an attempt number that cannot be read is not a first attempt", () => {
    for (const run_attempt of [undefined, null, "", "1", 0]) {
      const run = { ...workflowRun(100, 1000, GATES), run_attempt };
      expectPending(judgeBuild([older("success")], run), String(run_attempt));
      expect(judgeBuild([older("success")], run, named(1001)).result.verdict).toBe("PASS");
    }
  });

  // No time decides which attempt a result is of.
  it("no time field of a check run or a run, readable or not, changes which attempt decides", () => {
    const forms = [undefined, null, "", "not a date", "2999-01-01T00:00:00Z"];
    for (const value of forms) {
      for (const status of ["in_progress", "completed"]) {
        const checkTimes = { started_at: value, completed_at: value, created_at: value };
        for (const times of [...Object.keys(checkTimes).map((k) => ({ [k]: value })), checkTimes]) {
          for (const key of ["run_started_at", "updated_at", "created_at", "started_at"]) {
            const run = { ...restarted(status), [key]: value };
            const label = `${key} and ${Object.keys(times)} as ${JSON.stringify(value)}, run ${status}`;
            for (const conclusion of ["success", "failure"]) {
              expectPending(judgeBuild([{ ...older(conclusion), ...times }], run, named(1003)), label);
            }
            const latest = judgeBuild([{ ...older("failure"), ...times }, { ...newer("completed", "success"), ...times }], run, named(1003));
            expect(latest.result.verdict, label).toBe("PASS");
          }
        }
      }
    }
  });

  // Two restarted workflows. Each completes before the check runs are read,
  // between that read and the runs listing, or after both. The check runs hold
  // the new result only for a run that had completed by then; the jobs are read
  // last and name the new check runs.
  it("two restarted workflows: in every order of completions and reads, only the latest attempt's result counts", () => {
    const LEAK_CONTEXT = "source-leak-gate / source-leak-gate";
    const jobs = [
      { context: "build", run: workflowRun(100, 1000, GATES), older, latest: (c) => newer("completed", c) },
      {
        context: LEAK_CONTEXT,
        run: workflowRun(300, 3000, LEAK),
        older: (c) => checkRun(3001, 3000, 300, LEAK_CONTEXT, "completed", c),
        latest: (c) => checkRun(3003, 3000, 300, LEAK_CONTEXT, "completed", c),
      },
    ];
    const latestJobs = new Map([[100, new Set([1003])], [300, new Set([3003])]]);
    const whens = ["before", "between", "after"];
    for (const [was, now] of [["success", "failure"], ["failure", "success"]]) {
      for (const when of whens.flatMap((a) => whens.map((b) => [a, b]))) {
        const builds = jobs.map((job, i) => (when[i] === "before" ? job.latest(now) : job.older(was)));
        const runs = jobs.map((job, i) => ({
          ...job.run,
          run_attempt: 2,
          ...(when[i] === "after" ? { status: "in_progress", conclusion: null } : { status: "completed", conclusion: now }),
        }));
        const { result } = judgeListings([...builds, otherChecks()[1]], [...runs, otherRuns()[1]], { latestJobs });
        jobs.forEach((job, i) => {
          const label = `${was} then ${now}, A completes ${when[0]}, B completes ${when[1]}: ${job.context}`;
          expect(result.pending.some((p) => p.startsWith(`pending: '${job.context}'`)), label).toBe(when[i] !== "before");
          expect(result.failures.some((f) => f.includes(`'${job.context}'`)), label).toBe(when[i] === "before" && now === "failure");
        });
      }
    }
  });

  // Run 100 on its second attempt: 1002 (Create GitHub Release) and 1003
  // (build) are its latest jobs, 1001 (build) is of the first attempt.
  const latestOf100 = { latest: [1002, 1003], earlier: [1001] };
  const restartPoll = (build, run, extra = {}) => ({
    checkRuns: [build, release(), ...otherChecks()],
    runs: listing([run, SELF_RUN, ...otherRuns()]),
    jobs: { 100: latestOf100 },
    ...extra,
  });
  const expectPendingRun = (run, label) => {
    expect(run.status, label).toBe(EXIT_PENDING);
    expect(run.stdout, label).not.toContain("merge-readiness: PASS");
    expect(run.stderr, label).not.toContain("::error::merge-readiness: failed:");
    expect(lastLine(run.stderr), label).toMatch(PENDING_SENTENCE);
  };

  it("on a pull request: ends as pending on an earlier attempt's green while the restarted run runs", () => {
    const run = runEvaluator([restartPoll(older("success"), restarted("in_progress"))]);
    expectPendingRun(run);
    expect(run.stderr).toContain(`${notYet} (attempt 2, run 'in_progress')`);
    expect(run.sleeps).toEqual([]);
  });

  it("on a pull request: reads a result the latest attempt names, carried or new, green or red", () => {
    const green = runEvaluator([restartPoll(newer("completed", "success"), restarted("completed"))]);
    expect(green.stdout).toContain("merge-readiness: PASS");
    expect(green.status).toBe(0);
    const red = runEvaluator([restartPoll(newer("completed", "failure"), restarted("completed", "failure"))]);
    expect(red.stderr).toContain("::error::merge-readiness: failed: 'build'");
    expect(red.status).toBe(1);
  });

  // Workflow A (leak) has completed its restart. Workflow B (gates) completes
  // its restart while the job reads, with its earlier result still listed.
  it("on a pull request: an earlier result does not decide when a second restarted run completes during the reads", () => {
    const leakRun = { ...otherRuns()[0], run_attempt: 2 };
    for (const [was, now] of [["success", "failure"], ["failure", "success"]]) {
      const read = (bRun) => ({
        checkRuns: [older(was), release(), otherChecks()[0], otherChecks()[1]],
        runs: listing([bRun, SELF_RUN, leakRun, otherRuns()[1]]),
        jobs: { 100: latestOf100, 300: { latest: [3001], earlier: [] } },
      });
      for (const polls of [[read(restarted("in_progress")), read(restarted("completed", now))], [read(restarted("completed", now))]]) {
        expectPendingRun(runEvaluator(polls), `${was} then ${now}, ${polls.length} read(s)`);
      }
    }
  });

  const AFTER = "Fri, 25 Sep 2026 11:30:01 GMT";
  const DONE = "2026-09-25T11:30:00Z";

  it("on a pull request: a completed restart with an unreadable start stays pending, however late the reads are", () => {
    for (const value of [undefined, null, "", "not a date"]) {
      for (const [field, build, run] of [
        ["started_at", { ...older("success"), started_at: value }, { ...restarted("completed"), run_started_at: DONE, updated_at: DONE }],
        ["run_started_at", older("success"), { ...restarted("completed"), run_started_at: value, updated_at: DONE }],
      ]) {
        const poll = restartPoll(build, run, { date: AFTER, filePages: [{ rows: [{ filename: "src/app/page.tsx" }], date: AFTER }] });
        expectPendingRun(runEvaluator([poll]), `${field} ${JSON.stringify(value)}`);
      }
    }
  });

  it("on a pull request: the date of an answer, on any page or none, changes no verdict", () => {
    const rows = Array.from({ length: 100 }, (_, i) => ({ filename: `src/f${i}.ts` }));
    const dates = [AFTER, undefined, "", "not a date", "Sat, 01 Jan 2999 00:00:00 GMT"];
    for (const [first, second] of [[AFTER, undefined], [undefined, AFTER], ...dates.map((d) => [d, d])]) {
      const extra = { date: second, filePages: [{ rows, date: first }, { rows: [{ filename: "src/last.ts" }], date: second }] };
      const run = { ...restarted("completed"), updated_at: DONE };
      expectPendingRun(runEvaluator([restartPoll(older("success"), run, extra)]), `${first} then ${second}`);
      expect(runEvaluator([restartPoll(newer("completed", "success"), run, extra)]).status, `${first} then ${second}`).toBe(0);
    }
  });

  it("on a pull request: finds a job on the second page of the jobs listing", () => {
    const filler = Array.from({ length: 100 }, (_, i) => 9000 + i);
    const poll = restartPoll(newer("completed", "success"), restarted("completed"),
      { jobs: { 100: { latest: [...filler, 1002, 1003], earlier: [1001] } } });
    expect(runEvaluator([poll]).status).toBe(0);
  });

  it("on a pull request: a jobs listing that cannot be read leaves its run pending", () => {
    const run = runEvaluator([restartPoll(newer("completed", "success"), restarted("completed"), { jobs: {} })]);
    expectPendingRun(run);
    expect(run.stderr).toContain("::warning::merge-readiness: cannot read the jobs of run 100: GET ");
    expect(run.stderr).toContain("its jobs could not be read");
  });

  it("on the queue event: waits for the latest attempt to report the check", () => {
    const onGroup = (p) => ({ ...p, runs: listing(p.runs.workflow_runs.map((r) => ({ ...r, head_sha: GROUP }))) });
    const { status, stdout, sleeps } = runEvaluator(
      [restartPoll(older("success"), restarted("in_progress")), restartPoll(newer("completed", "success"), restarted("in_progress"))].map(onGroup),
      "merge_group",
    );
    expect(sleeps).toEqual([30_000]);
    expect(stdout).toContain("merge-readiness: PASS");
    expect(status).toBe(0);
  });
});

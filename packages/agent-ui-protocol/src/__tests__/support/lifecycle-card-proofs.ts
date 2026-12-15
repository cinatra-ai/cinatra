/**
 * The runner decides whether each lifecycle card's proof ran (cinatra#5941).
 *
 * TEST SUPPORT ONLY. No product file imports this module: it lives under
 * `__tests__` and imports vitest. The declarations it holds true are core's
 * (`LIFECYCLE_PROOF_UNITS`, `LIFECYCLE_PROOF_UNITS_OF` in
 * `../../renderable-views/lifecycle-cards.ts`).
 *
 * HOW IT HOLDS. Each proof unit is one test file. Each proof test calls
 * `provedLifecycleCard(subject, road)` at its end, after its assertions passed.
 * The file calls `expectEveryLifecycleCardProved(unit)` once, at the END of the
 * file, at its top level. That registers:
 *   - a CLOSING TEST of its own, a plain top-level test named
 *     `LIFECYCLE_PROOF_CLOSING_TEST` plus the unit. Tests of a file run in the
 *     order they are registered, so it runs after the proofs, and it asserts
 *     that every proof this module lists for the unit was recorded in this run
 *     of this file. It is the file's own runnable task: no modifier on the
 *     proofs (`describe.skip`, `skipIf`, `it.skip`, `it.todo`, a false `if`)
 *     can take it away, so a file whose proofs are all skipped still fails. A
 *     call placed before the proofs fails at once, because nothing is
 *     recorded yet; its message says to move the call to the end;
 *   - the same check in an `afterAll`, which runs whenever any task of the
 *     file ran, so it also fails when `.only` elsewhere skips the closing test;
 *   - a `beforeEach` that refuses a test name filter under CI.
 * The runner decides what ran; no test file is parsed.
 *
 * STRICTNESS. Under CI (any non-empty `CI`) a test name filter (`-t`) is
 * refused outright and the closing check is always strict. Locally the check
 * is strict unless the run was given a test name filter, which leaves the
 * file's other proofs out on purpose.
 */
import { afterAll, beforeEach, expect, test } from "vitest";
import type {
  LifecycleCardKind,
  LifecycleProofUnit,
  LifecycleScreenWithoutCardKind,
} from "../../renderable-views/lifecycle-cards";

export type LifecycleProofSubject = LifecycleCardKind | LifecycleScreenWithoutCardKind;
export type LifecycleProof = { subject: LifecycleProofSubject; road: string };

/** This module's own path, named in every failure so the fix is one place. */
export const LIFECYCLE_PROOFS_MODULE = "packages/agent-ui-protocol/src/__tests__/support/lifecycle-card-proofs.ts";

const AGENTS_TESTS = "packages/agents/src/__tests__/";

/**
 * Each proof unit's file (from the repository root) and the proofs it must
 * record in every run. A kind's units are core's (`LIFECYCLE_PROOF_UNITS_OF`);
 * the proofs of a unit must cover exactly the subjects core maps to it.
 */
export const LIFECYCLE_PROOF_FILES: Record<LifecycleProofUnit, { path: string; proofs: readonly LifecycleProof[] }> = {
  "agents:wayflow-pause": {
    path: `${AGENTS_TESTS}execution-raises-lifecycle-moments-5941.test.ts`,
    proofs: [
      { subject: "artifact_review_gate", road: "a first review pause states the review moment" },
      { subject: "artifact_review_gate", road: "a review pause seen again states the review moment" },
      { subject: "agent_hitl_screen", road: "a first context ask states the hitl moment" },
      { subject: "agent_hitl_screen", road: "a context ask seen again states the hitl moment" },
      { subject: "context_step", road: "a context ask pauses on core's context selector" },
    ],
  },
  "agents:run-start": {
    path: `${AGENTS_TESTS}execution-setup-raises-hitl-moment-5941.test.ts`,
    proofs: [
      { subject: "agent_hitl_screen", road: "a per-field setup question states the hitl moment" },
      { subject: "agent_hitl_screen", road: "the grouped setup form states the hitl moment" },
      { subject: "trigger_schedule_proposal", road: "the executor states the schedule moment" },
    ],
  },
  "agents:coordinator": {
    path: `${AGENTS_TESTS}lifecycle-coordinator-raises-cards-5941.test.ts`,
    proofs: [
      { subject: "recommendation_hold", road: "a held launch writes core's recommendation card onto the run" },
      { subject: "artifact_review_gate", road: "the review moment writes core's review card onto the run" },
      { subject: "agent_hitl_screen", road: "the hitl moment writes core's agent input card onto the run" },
      { subject: "trigger_schedule_proposal", road: "the schedule moment writes core's schedule card onto the run" },
    ],
  },
  "agents:run-panel-publish": {
    path: `${AGENTS_TESTS}agentic-run-panel-publish-card-proof-5941.test.tsx`,
    proofs: [{ subject: "publish_decision", road: "the run panel reads the parked decision and mounts core's publish card" }],
  },
  "app:review-page": {
    path: "src/app/agents/[vendor]/[packageName]/[instanceId]/review/[reviewTaskId]/__tests__/review-page-verification-card-proof-5941.test.tsx",
    proofs: [{ subject: "verification_summary", road: "the review page reads the audit record and mounts core's verification card" }],
  },
};

const proofKey = (subject: string, road: string) => `${subject}\u0000${road}`;

// Per test file: the proofs recorded in this run, keyed by the file's path so a
// record of another file never counts, even where modules are shared.
const recorded = new Map<string, Set<string>>();

function currentTestPath(): string {
  return String(expect.getState().testPath ?? "").split("\\").join("/");
}

/** Called by a proof test at its end, after its assertions passed. */
export function provedLifecycleCard(subject: LifecycleProofSubject, road: string): void {
  const path = currentTestPath();
  let set = recorded.get(path);
  if (!set) {
    set = new Set();
    recorded.set(path, set);
  }
  set.add(proofKey(subject, road));
}

/** The proofs recorded in this run of the test file at `testPath`. */
export function recordedLifecycleProofs(testPath: string): ReadonlySet<string> {
  return recorded.get(testPath.split("\\").join("/")) ?? new Set();
}

/** The key a proof is recorded under. */
export function lifecycleProofKey(proof: LifecycleProof): string {
  return proofKey(proof.subject, proof.road);
}

/**
 * Whether the closing check is strict. CI is always strict (any non-empty
 * `CI`). Locally it is strict unless a test name filter was given.
 */
export function lifecycleProofIsStrict(input: { ci: string | undefined; nameFilter: unknown }): boolean {
  if (typeof input.ci === "string" && input.ci !== "") return true;
  if (input.nameFilter === undefined || input.nameFilter === null) return true;
  if (typeof input.nameFilter === "string") return input.nameFilter === "";
  return false;
}

/** The test name filter of this run, as vitest's worker holds it, or undefined. */
export function currentTestNameFilter(): unknown {
  const worker = (globalThis as { __vitest_worker__?: { config?: { testNamePattern?: unknown } } }).__vitest_worker__;
  return worker?.config?.testNamePattern ?? undefined;
}

/**
 * The plain failures of one unit's closing check: the file it runs in, and
 * each proof of the unit that was not recorded in this run of that file.
 */
export function lifecycleProofGaps(unit: LifecycleProofUnit, testPath: string, proved: ReadonlySet<string>): string[] {
  const file = LIFECYCLE_PROOF_FILES[unit];
  const gaps: string[] = [];
  const path = testPath.split("\\").join("/");
  if (!path.endsWith(`/${file.path}`) && path !== file.path) {
    gaps.push(
      `The closing check of lifecycle proof unit ${unit} ran in ${path || "(no test file)"}, but its file is declared as ${file.path}. ` +
        `Keep the unit's proofs and its closing check in that file, or update ${unit} in ${LIFECYCLE_PROOFS_MODULE}.`,
    );
  }
  for (const proof of file.proofs) {
    if (!proved.has(proofKey(proof.subject, proof.road))) {
      gaps.push(
        `Lifecycle card proof missing: ${proof.subject} (${proof.road}) was not proved in this run of unit ${unit} (${file.path}). ` +
          `The test that proves it was skipped, filtered out, removed, put under a condition, or ended before it called ` +
          `provedLifecycleCard("${proof.subject}", "${proof.road}"). Restore that test, or move the proof together with its ` +
          `unit in ${LIFECYCLE_PROOFS_MODULE}.`,
      );
    }
  }
  return gaps;
}

/** The name of every proof unit's closing test (followed by the unit). */
export const LIFECYCLE_PROOF_CLOSING_TEST = "every proof of this lifecycle proof unit ran in this run";

/** Whether this run has a test name filter. */
export function hasTestNameFilter(nameFilter: unknown): boolean {
  if (nameFilter === undefined || nameFilter === null) return false;
  return typeof nameFilter === "string" ? nameFilter !== "" : true;
}

/**
 * The refusal of a test name filter under CI, or null. Under CI the proofs
 * run whole or not at all: a filter would leave proofs out on purpose.
 */
export function lifecycleProofFilterRefusal(input: { ci: string | undefined; nameFilter: unknown }, where: string): string | null {
  if (!(typeof input.ci === "string" && input.ci !== "") || !hasTestNameFilter(input.nameFilter)) return null;
  return (
    `${where}: a test name filter (-t) is refused under CI, because it would leave lifecycle card proofs out. ` +
    `Run the whole file under CI, or run the filtered tests locally without CI.`
  );
}

/** Throws the refusal of a test name filter under CI, if there is one. */
export function refuseTestNameFilterUnderCi(where: string): void {
  const refusal = lifecycleProofFilterRefusal({ ci: process.env.CI, nameFilter: currentTestNameFilter() }, where);
  if (refusal !== null) throw new Error(refusal);
}

/** The closing check: a filter refused under CI, then every proof of the unit recorded in this run of this file. */
function closeUnit(unit: LifecycleProofUnit, where: string): void {
  refuseTestNameFilterUnderCi(`${where} of lifecycle proof unit ${unit}`);
  if (!lifecycleProofIsStrict({ ci: process.env.CI, nameFilter: currentTestNameFilter() })) return;
  const path = currentTestPath();
  const proved = recorded.get(path) ?? new Set();
  const gaps = lifecycleProofGaps(unit, path, proved);
  if (gaps.length === 0) return;
  if (proved.size === 0) {
    gaps.push(
      `No proof of unit ${unit} ran before this check. If the proofs are in this file, the call ` +
        `expectEveryLifecycleCardProved("${unit}") must stand at the END of the file, after its proofs.`,
    );
  }
  throw new Error(`${where} of lifecycle proof unit ${unit} failed:\n${gaps.join("\n")}`);
}

/**
 * Registers the unit's closing check. Call once, at the END of the unit's test
 * file, at its top level: it registers the closing test (which runs after the
 * proofs registered before it), the same check in an `afterAll`, and a
 * `beforeEach` that refuses a test name filter under CI.
 */
export function expectEveryLifecycleCardProved(unit: LifecycleProofUnit): void {
  beforeEach(() => refuseTestNameFilterUnderCi(`a test of lifecycle proof unit ${unit}`));
  test(`${LIFECYCLE_PROOF_CLOSING_TEST} (${unit})`, () => closeUnit(unit, "the closing test"));
  afterAll(() => closeUnit(unit, "the closing afterAll"));
}

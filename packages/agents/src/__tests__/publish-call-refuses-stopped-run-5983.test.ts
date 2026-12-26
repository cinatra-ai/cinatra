// cinatra#5983: a publishing call is served only while its run is `running`, read under the run row's lock in the same
// transaction that claims the call. A run stopped before the claim publishes nothing, and no claim is taken; a stop that
// commits between the call's admission read (the source-bound proof, which also reads the status) and the claim is
// seen under the lock. The model bridge and the passthrough road both ask publishCallAllowed; their route suites pin
// that they refuse when it says no.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const storeMock = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readAgentTemplateById: vi.fn(),
  readRunCoOwners: vi.fn(async () => []),
  transitionRunStatus: vi.fn(async () => undefined),
}));
vi.mock("../store", () => storeMock);

const TX = "the run-row lock's transaction";
// The run row as the lock reads it: `status` is what the run reads at the moment of the claim.
const locked = vi.hoisted(() => ({ status: "running" }));
const decisions = vi.hoisted(() => ({
  insertParkedDecision: vi.fn(),
  withRunRowLock: vi.fn(async (_runId: string, fn: (tx: unknown, run: unknown) => Promise<unknown>) =>
    fn("the run-row lock's transaction", { orgId: "org-1", resetGeneration: 0, status: locked.status })),
  decide: vi.fn(),
  claimPublishCall: vi.fn(async () => true),
  endPublishCall: vi.fn(async () => undefined),
  readDecisionForRunNode: vi.fn(),
  readLatestDecisionForRun: vi.fn(),
  readOpenDecisionForRun: vi.fn(),
  readRunBoundGraph: vi.fn(async (): Promise<string | null> => null),
  listDueParked: vi.fn(async () => []),
  listSettledWithWaitingRun: vi.fn(async () => []),
}));
vi.mock("../publish-decision-store", () => decisions);

import { publishCallAllowed } from "../publish-decision-actions";

const RUN = { id: "run-1", templateId: "tmpl-1" };
const ENDED = (release: () => Promise<void>) => { void release(); };
const RELEASED = { id: "d1", orgId: "org-1", runId: "run-1", nodeId: "publish", status: "released", declaredRows: [], runGeneration: 0 };
const APPROVED_REVIEW = { id: "gate-1", status: "resolved", disposition: "approve", createdAt: new Date("2026-11-01T00:00:00Z"),
  runGeneration: 0, fingerprint: "e".repeat(64), resolvedBy: "user-reviewer", successorGateId: null };
const reviewSeam = { listReviews: vi.fn(), hasPendingProducedReview: vi.fn() };
const seamSlot = globalThis as { __cinatraArtifactReviewGateSeam?: unknown };
const previousSeam = seamSlot.__cinatraArtifactReviewGateSeam;
beforeAll(() => { seamSlot.__cinatraArtifactReviewGateSeam = reviewSeam; });
afterAll(() => { seamSlot.__cinatraArtifactReviewGateSeam = previousSeam; });

beforeEach(() => {
  locked.status = "running";
  storeMock.readAgentTemplateById.mockReset().mockResolvedValue({ id: "tmpl-1", publishingSteps: ["publish"] });
  decisions.readDecisionForRunNode.mockReset().mockResolvedValue(RELEASED);
  decisions.readRunBoundGraph.mockReset().mockResolvedValue(null);
  decisions.withRunRowLock.mockClear();
  decisions.claimPublishCall.mockReset().mockResolvedValue(true);
  decisions.endPublishCall.mockReset().mockResolvedValue(undefined);
  reviewSeam.listReviews.mockReset().mockResolvedValue([APPROVED_REVIEW]);
  reviewSeam.hasPendingProducedReview.mockReset().mockResolvedValue(false);
});

describe("cinatra#5983 — a publishing call of a run that is no longer running", () => {
  // red-first-expect: a stopped run's call was served
  it("a stopped run's call under a released decision is refused, and no claim is taken", async () => {
    locked.status = "stopped";
    expect(await publishCallAllowed(RUN, "publish", ENDED), "a stopped run's call was served").toBe(false);
    expect(decisions.claimPublishCall).not.toHaveBeenCalled();
  });

  // red-first-expect: a call was served after a stop that committed before its claim
  it("a stop that commits after the call's admission read and before its claim is seen under the lock: refused, nothing claimed", async () => {
    // The call's admission read the run as running (its source-bound proof); the stop then commits, and the lock reads
    // the row the stop wrote.
    decisions.withRunRowLock.mockImplementationOnce(async (_runId: string, fn: (tx: unknown, run: unknown) => Promise<unknown>) =>
      fn(TX, { orgId: "org-1", resetGeneration: 0, status: "stopped" }));
    expect(await publishCallAllowed(RUN, "publish", ENDED), "a call was served after a stop that committed before its claim").toBe(false);
    expect(decisions.claimPublishCall).not.toHaveBeenCalled();
    expect(decisions.withRunRowLock).toHaveBeenCalledTimes(1);
  });

  // red-first-pin: a running run's call under a released decision is still served, and claims it in the locked transaction
  it("a running run's call under a released decision is still served, and claims it in the locked transaction", async () => {
    expect(await publishCallAllowed(RUN, "publish", ENDED)).toBe(true);
    expect(decisions.claimPublishCall).toHaveBeenCalledWith("d1", TX);
  });
});

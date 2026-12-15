/**
 * cinatra#5983 — the publish card's Allow keeps a SHORT send lease alive, so a dead or hung sender frees the pause.
 *
 * Publish's fence writes the short lease (PAUSE_SEND_KEEPALIVE_SECONDS) and starts, in its compare-and-set, the keeper
 * that renews it every third of that length while the runtime answers. A sender whose process ends at any point after
 * the fence frees the pause within that length, and a stop then lands. Read here on Publish with the real keeper and
 * the real kept-alive send; the claim writers, the status seam and the runtime are doubles, and the renewal's
 * compare-and-set is read through a fake transaction (the claim's own rules are proven against a real database in
 * run-pause-claim.integration.test.ts). The status seam's double calls `onFenced` as the real compare-and-set does
 * (run-pause-claim-seam-4245.test.ts pins that it calls it only when it wins).
 *
 * Run: cd packages/agents && pnpm exec vitest run src/__tests__/publish-send-lease-kept-alive-5983.test.ts
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const DAY_MS = 24 * 60 * 60 * 1000;
const RENEW_EVERY_MS = 100_000; // a third of the 300-second short lease

// The `sending` lease as the renewal's compare-and-set sees it: `holds` is false once a status change cleared the
// claim, `faults` makes the next renewals throw. Every renewal is stamped with the fake clock.
const lease = vi.hoisted(() => ({ holds: true, faults: 0, renewals: [] as number[] }));
vi.mock("../org-write-run-seam", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  guardedRunWrite: vi.fn(async (_authority: unknown, _opts: unknown, fn: (tx: unknown) => Promise<unknown>) =>
    fn({
      update: () => ({
        set: (values: Record<string, unknown>) => ({
          where: () => ({
            returning: async () => {
              if (!("pauseClaimExpiresAt" in values) || "pauseClaimToken" in values) {
                throw new Error("this fake reads only the send lease's renewal");
              }
              lease.renewals.push(Date.now());
              if (lease.faults > 0) {
                lease.faults -= 1;
                throw new Error("the database is unreachable");
              }
              return lease.holds ? [{ id: "run-1" }] : [];
            },
          }),
        }),
      }),
    }),
  ),
}));

const storeMock = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readAgentTemplateById: vi.fn(),
  readRunCoOwners: vi.fn(async () => [] as Array<{ userId: string }>),
  transitionRunStatus: vi.fn(),
}));
vi.mock("../store", () => storeMock);

const decisions = vi.hoisted(() => ({
  withRunRowLock: vi.fn(async (_runId: string, fn: (tx: unknown, run: unknown) => Promise<unknown>) =>
    fn("the run-row lock's transaction", { orgId: "org-1", resetGeneration: 0 })),
  decide: vi.fn(),
  readLatestDecisionForRun: vi.fn(),
  readOpenDecisionForRun: vi.fn(),
  readRunBoundGraph: vi.fn(async (_runId: string): Promise<string | null> => null),
}));
vi.mock("../publish-decision-store", async (importOriginal) => ({ ...(await importOriginal<object>()), ...decisions }));

// The graph the run is bound to execute, every publishing call to a checked host route (as publish-decision-approve).
const CHECKED_GRAPH = JSON.stringify({
  component_type: "Flow", id: "pack", name: "pack", start_node: { $component_ref: "start" },
  nodes: ["start", "cinatra_publish_gate__publish", "publish", "end"].map((id) => ({ $component_ref: id })),
  control_flow_connections: [], data_flow_connections: [],
  $referenced_components: {
    start: { component_type: "StartNode", id: "start", name: "start" },
    cinatra_publish_gate__publish: { component_type: "InputMessageNode", id: "cinatra_publish_gate__publish", name: "gate" },
    publish: { component_type: "ParallelFlowNode", id: "publish", name: "publish", metadata: { cinatra: { publishes: true } },
      subflows: [{ component_type: "Flow", id: "b0", name: "b0", start_node: { $component_ref: "s" },
        nodes: [{ $component_ref: "s" }, { $component_ref: "call_0" }],
        $referenced_components: { s: { component_type: "StartNode", id: "s", name: "s" },
          call_0: { component_type: "ApiNode", id: "call_0", name: "call_0", url: "{{CINATRA_BASE_URL}}/api/llm-bridge", http_method: "POST", data: {} } } }] },
    end: { component_type: "EndNode", id: "end", name: "end" },
  },
});

vi.mock("../auth-policy", () => ({ enforceRunAccess: vi.fn(async () => undefined), resolveEffectivePolicy: () => "owner-only" }));
vi.mock("@/lib/auth-session", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  resolveOrgRoleForUser: vi.fn(async () => "member"),
}));
vi.mock("../agent-run-serde", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  assertAgentRunDispatchAuthorized: vi.fn(async () => undefined),
}));
vi.mock("../wayflow-url", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  resolveWayflowUrl: (pkg: string) => `http://wayflow.test/${pkg}`,
}));

// The runtime: the send answers after `sendMs` (or fails then); a reply names the run's context and is settled.
const runtime = vi.hoisted(() => ({ sendMs: 0, fail: null as Error | null }));
const sendTask = vi.hoisted(() => vi.fn());
const getTask = vi.hoisted(() => vi.fn());
const PREPARED = { client: { sendTask, getTask }, metadata: { token: "t" }, messageId: "m-1" };
vi.mock("../review-task-actions", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  prepareWayflowResume: vi.fn(async () => PREPARED),
}));
vi.mock("@cinatra-ai/a2a", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  resolveLatestWayflowGateTaskId: vi.fn(async () => "task-1"),
}));
const handleWayflowTaskState = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../execution", () => ({ handleWayflowTaskState }));

// The claim writers are doubles (their rules are run-pause-claim's own suites); the keeper is the real one.
const claims = vi.hoisted(() => ({ claimPause: vi.fn(), releasePauseClaim: vi.fn(), settlePauseSend: vi.fn() }));
vi.mock("../run-pause-claim", async (orig) => ({ ...(await orig<Record<string, unknown>>()), ...claims }));
const CLAIMED = { kind: "claimed" as const, token: "tok-1", generation: 4, expiresAt: new Date("2026-11-01T00:01:00Z") };

import { approvePublishDecision } from "../publish-decision-actions";

const reviewSeam = { listReviews: vi.fn(), hasPendingProducedReview: vi.fn() };
const APPROVED_REVIEW = { id: "gate-1", status: "resolved", disposition: "approve", createdAt: new Date("2026-11-01T00:00:00Z"),
  runGeneration: 0, fingerprint: "e".repeat(64), resolvedBy: "user-reviewer", successorGateId: null };
const seamSlot = globalThis as { __cinatraArtifactReviewGateSeam?: unknown };
const previousSeam = seamSlot.__cinatraArtifactReviewGateSeam;
beforeAll(() => { seamSlot.__cinatraArtifactReviewGateSeam = reviewSeam; });
// Publish reaches these modules through DYNAMIC imports; they are loaded here, with real timers, so that no test's
// fake clock holds up their first load.
beforeAll(async () => {
  await Promise.all([
    import("../agent-run-serde"),
    import("../oas-compiler"),
    import("../review-task-actions"),
    import("../execution"),
    import("@cinatra-ai/a2a"),
  ]);
}, 120_000);
afterAll(() => { seamSlot.__cinatraArtifactReviewGateSeam = previousSeam; });

const ACTOR = { actorType: "human" as const, source: "ui" as const, userId: "user-a" };
const run = (overrides: Record<string, unknown> = {}) => ({
  id: "run-1", templateId: "tmpl-1", orgId: "org-1", runBy: "user-a", authPolicy: null,
  status: "pending_approval", a2aContextId: "ctx-1", a2aTaskId: "task-1", pauseGeneration: 3, ...overrides,
});
const decision = (overrides: Record<string, unknown> = {}) => ({
  id: "d1", orgId: "org-1", runId: "run-1", nodeId: "publish", gateTaskId: "task-1", a2aContextId: "ctx-1",
  status: "parked", surfacedValues: { what: "the post" }, decidedBy: null, decidedAt: null, decisionNote: null,
  createdAt: new Date("2026-11-01T00:00:00Z"), expiresAt: new Date("2026-11-02T00:00:00Z"), ...overrides,
});
const moves = () => storeMock.transitionRunStatus.mock.calls.map((c) => (c as unknown[]).slice(0, 3));
/** The status seam's double: the fence calls `onFenced` as the real compare-and-set that won does, then the fence
 *  call returns after `fenceMs` (its post-commit steps), or throws `fenceError` after its compare-and-set. */
const seam = vi.hoisted(() => ({ fenceMs: 0, fenceError: null as Error | null }));
const allow = () => approvePublishDecision({ runId: "run-1", actorContext: ACTOR });

beforeEach(() => {
  vi.clearAllMocks();
  lease.holds = true;
  lease.faults = 0;
  lease.renewals = [];
  runtime.sendMs = 0;
  runtime.fail = null;
  seam.fenceMs = 0;
  seam.fenceError = null;
  reviewSeam.listReviews.mockResolvedValue([APPROVED_REVIEW]);
  reviewSeam.hasPendingProducedReview.mockResolvedValue(false);
  decisions.readRunBoundGraph.mockResolvedValue(CHECKED_GRAPH);
  storeMock.readAgentRunById.mockResolvedValue(run());
  storeMock.readAgentTemplateById.mockResolvedValue({ id: "tmpl-1", packageName: "@acme/poster", sourceType: "internal", agentAuthPolicy: null });
  storeMock.transitionRunStatus.mockImplementation(async (_runId: string, _from: string, to: string, meta?: { pauseFence?: { keptAlive?: { onFenced: () => void } } }) => {
    if (to !== "running") return undefined;
    meta?.pauseFence?.keptAlive?.onFenced();
    if (seam.fenceError) throw seam.fenceError;
    if (seam.fenceMs > 0) await new Promise((resolve) => setTimeout(resolve, seam.fenceMs));
    return undefined;
  });
  decisions.readOpenDecisionForRun.mockResolvedValue(decision());
  decisions.readLatestDecisionForRun.mockResolvedValue(null);
  decisions.decide.mockImplementation(async (id: string, change: { to: string }) => ({ outcome: "won", decision: decision({ id, status: change.to }) }));
  sendTask.mockImplementation(() => new Promise((resolve, reject) => setTimeout(() => (
    runtime.fail ? reject(runtime.fail) : resolve({ id: "task-2", contextId: "ctx-1", status: { state: "completed" } })
  ), runtime.sendMs)));
  claims.claimPause.mockResolvedValue(CLAIMED);
  claims.releasePauseClaim.mockResolvedValue("released");
  claims.settlePauseSend.mockResolvedValue("settled");
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("cinatra#5983 — Publish keeps its short send lease alive", () => {
  // red-first-expect: a renewal at least every third of the short lease
  it("a send the runtime answers after a day keeps the lease renewed the whole time, and the renewals stop at the settle", async () => {
    runtime.sendMs = DAY_MS;
    const start = Date.now();
    const answer = allow();
    await vi.advanceTimersByTimeAsync(DAY_MS);
    expect(await answer).toEqual({ ok: true, resumed: true });
    const stamps = [start, ...lease.renewals, start + DAY_MS];
    const longestGap = Math.max(...stamps.slice(1).map((t, i) => t - stamps[i]!));
    expect(longestGap <= RENEW_EVERY_MS, "a renewal at least every third of the short lease").toBe(true);
    expect(handleWayflowTaskState).toHaveBeenCalledTimes(1);
    expect(claims.settlePauseSend).toHaveBeenCalledTimes(1);
    const renewalsAtSettle = lease.renewals.length;
    await vi.advanceTimersByTimeAsync(DAY_MS);
    expect(lease.renewals).toHaveLength(renewalsAtSettle);
  });

  // red-first-expect: renewed while the fence's post-commit step hung
  it("the keeper runs from the compare-and-set: a fence whose post-commit step hangs for ten minutes keeps its lease renewed, and nothing is sent before it returns", async () => {
    seam.fenceMs = 10 * 60 * 1000;
    const answer = allow();
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000 - 1);
    expect(lease.renewals.length >= 5, "renewed while the fence's post-commit step hung").toBe(true);
    expect(sendTask).not.toHaveBeenCalled();
    // The fence returns, then the send (answered at once on the fake clock).
    await vi.advanceTimersByTimeAsync(1000);
    expect(await answer).toEqual({ ok: true, resumed: true });
    expect(sendTask).toHaveBeenCalledTimes(1);
  });

  // red-first-expect: the reply of a lost lease reached the handler
  it("a lease lost while the runtime answers: the reply reaches no handler, and the person is answered as before", async () => {
    runtime.sendMs = 2 * 60 * 60 * 1000;
    const answer = allow();
    // A status change clears the claim after an hour (a stop once the lease had lapsed, say).
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    lease.holds = false;
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(await answer).toEqual({ ok: true, resumed: true });
    expect(handleWayflowTaskState.mock.calls.length, "the reply of a lost lease reached the handler").toBe(0);
    expect(claims.settlePauseSend).toHaveBeenCalledTimes(1);
  });

  // red-first-expect: renewed again after the failed renewal
  it("a renewal that throws during the send is tried again on the next tick and never read as a lost lease", async () => {
    runtime.sendMs = 10 * 60 * 1000;
    lease.faults = 2;
    const answer = allow();
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(await answer).toEqual({ ok: true, resumed: true });
    expect(lease.renewals.length > 2, "renewed again after the failed renewal").toBe(true);
    expect(handleWayflowTaskState).toHaveBeenCalledTimes(1);
  });
});

describe("cinatra#5983 — Publish's exits that send nothing or fail, as on main", () => {
  // red-first-pin: a fence whose transaction fails after its compare-and-set stops the keeper it started and sends nothing
  it("a fence whose transaction fails after its compare-and-set stops the keeper it started and sends nothing", async () => {
    seam.fenceError = new Error("the commit failed");
    await expect(allow()).rejects.toMatchObject({ code: "publish_resume_failed" });
    expect(sendTask).not.toHaveBeenCalled();
    const renewalsAtExit = lease.renewals.length;
    await vi.advanceTimersByTimeAsync(DAY_MS);
    expect(lease.renewals).toHaveLength(renewalsAtExit);
  });

  // red-first-pin: a send that fails leaves the decision released and the run running with its lease settled, and an Allow again sends nothing, as on main
  it("a send that fails leaves the decision released and the run running with its lease settled, and an Allow again sends nothing, as on main", async () => {
    runtime.sendMs = 60 * 60 * 1000;
    runtime.fail = new Error("the runtime went away");
    const answer = allow();
    const failed = expect(answer).rejects.toMatchObject({ code: "publish_resume_failed" });
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    await failed;
    // The state: one release of the decision, the run moved to running by the fence and nowhere else, the send's
    // lease settled (so a stop lands at once), nothing given back.
    expect(decisions.decide).toHaveBeenCalledTimes(1);
    expect(decisions.decide.mock.calls[0]![1]).toMatchObject({ from: "parked", to: "released" });
    expect(moves()).toEqual([["run-1", "pending_approval", "running"]]);
    expect(claims.settlePauseSend).toHaveBeenCalledTimes(1);
    expect(claims.releasePauseClaim).not.toHaveBeenCalled();
    expect(handleWayflowTaskState).not.toHaveBeenCalled();
    const renewalsAtSettle = lease.renewals.length;
    await vi.advanceTimersByTimeAsync(DAY_MS);
    expect(lease.renewals).toHaveLength(renewalsAtSettle);
    // An Allow again: the run is running, so the pause cannot be claimed; the newest decision is released.
    storeMock.readAgentRunById.mockResolvedValue(run({ status: "running", pauseGeneration: 5 }));
    decisions.readOpenDecisionForRun.mockResolvedValue(null);
    decisions.readLatestDecisionForRun.mockResolvedValue(decision({ status: "released", releasedPauseGeneration: 4 }));
    claims.claimPause.mockResolvedValue({ kind: "refused", reason: "not-pending", status: "running", generation: 5 });
    expect(await allow()).toEqual({ ok: true, resumed: false });
    expect(sendTask).toHaveBeenCalledTimes(1);
  });
});

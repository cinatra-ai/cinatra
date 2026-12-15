/**
 * cinatra#5983 — the `sending` lease is kept alive while the sender waits for the runtime.
 *
 * The fence gives a send the whole-send lease (PAUSE_SEND_LEASE_SECONDS, a day and five
 * minutes). A sender that keeps it alive renews it to PAUSE_SEND_KEEPALIVE_SECONDS every
 * third of that length, so after the sender's process ended the lease lapses within five
 * minutes instead of a day. Read here on the MCP resume (run-resume-under-claim.ts) and on
 * the shared WayFlow resume of Continue and Publish (review-task-actions.ts):
 *   - a long send keeps the lease alive the whole time;
 *   - a settled send stops the renewals and settles the lease as before;
 *   - a refused renewal: the sender hands the answer to no handler, as the resume
 *     delivery does with its intent lease, and answers the caller as before;
 *   - a thrown send stops the renewals.
 * The renewal's compare-and-set is read through a fake transaction (the claim's own
 * rules are proven against a real database in run-pause-claim.integration.test.ts).
 *
 * Run: cd packages/agents && pnpm exec vitest run src/__tests__/send-lease-kept-alive-5983.test.ts
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";

import { PAUSE_SEND_KEEPALIVE_SECONDS, RunTransitionError } from "../run-status";

const DAY_MS = 24 * 60 * 60 * 1000;
const INTERVAL_MS = (PAUSE_SEND_KEEPALIVE_SECONDS * 1000) / 3;

const row = vi.hoisted(() => ({ status: "pending_approval" as string }));
// The `sending` lease as the renewal's compare-and-set sees it: `holds` is false once a
// status change cleared the claim. Every renewal is stamped with the fake clock.
const lease = vi.hoisted(() => ({ holds: true, renewals: [] as number[] }));
vi.mock("../org-write-run-seam", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  guardedRunWrite: vi.fn(async (_authority: unknown, _opts: unknown, fn: (tx: unknown) => Promise<unknown>) =>
    fn({
      update: () => ({
        set: (values: Record<string, unknown>) => ({
          where: () => ({
            returning: async () => {
              if (!("pauseClaimExpiresAt" in values) || values.pauseClaimToken !== undefined) {
                throw new Error("this fake reads only the send lease's renewal");
              }
              lease.renewals.push(Date.now());
              return lease.holds ? [{ id: "run" }] : [];
            },
          }),
        }),
      }),
    }),
  ),
}));
const storeMock = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readAgentRunByTaskId: vi.fn(),
  readAgentTemplateById: vi.fn(),
  readRunCoOwners: vi.fn(async () => []),
  writeHitlPrompt: vi.fn(async () => undefined),
  transitionRunStatus: vi.fn(),
}));
vi.mock("../run-pause-claim", async (orig) => ({
  ...(await orig<typeof import("../run-pause-claim")>()),
  ...(await import("./pause-claim-test-fake")).pauseClaimFake,
  // The real keeper: this suite is about it.
  keepPauseSendAlive: (await orig<typeof import("../run-pause-claim")>()).keepPauseSendAlive,
}));
vi.mock("../store", () => storeMock);
vi.mock("../publish-decision-store", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  readLatestDecisionForRun: async () => null,
}));
vi.mock("../agent-run-hitl-prompts", () => ({
  captureHitlPromptForContinue: async () => "captured-prompt",
  readDurableHitlGateForContinue: async () => null,
  recordSuccessfulContinue: async () => {},
  continueBindingDigest: () => "",
  continueGateDigest: () => "",
}));
vi.mock("../db", () => {
  const query: Record<string, unknown> = {};
  query.from = () => query;
  query.where = () => query;
  query.limit = async () => [];
  return {
    db: { select: () => query },
    agentBuilderPool: { on: () => {}, listenerCount: () => 1 },
  };
});
vi.mock("../resume-run-from-setup-approval", () => ({
  resumeRunFromSetupApproval: vi.fn(async () => undefined),
}));
vi.mock("@/lib/background-jobs", () => ({
  enqueueBackgroundJob: vi.fn(async () => undefined),
  BACKGROUND_JOB_NAMES: { AGENT_BUILDER_EXECUTION: "agent-builder-execution" },
}));
vi.mock("../wayflow-url", async (orig) => ({
  ...(await orig<typeof import("../wayflow-url")>()),
  resolveWayflowUrl: vi.fn(() => "http://wayflow.test"),
  createWayflowFetch: vi.fn(() => globalThis.fetch),
}));
vi.mock("@/lib/auth-session", async (orig) => ({
  ...(await orig<typeof import("@/lib/auth-session")>()),
  resolveOrgRoleForUser: vi.fn(async () => "member"),
}));
vi.mock("../wayflow-run-token-carrier", () => ({
  mintResumeRunTokenMetadata: vi.fn(async () => ({ token: "t" })),
}));
const sendTask = vi.hoisted(() => vi.fn());
vi.mock("@cinatra-ai/a2a", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  createExternalA2AClient: vi.fn(async () => ({ sendTask })),
  resolveRunIdByWayflowTaskId: vi.fn(async () => null),
  resolveLatestWayflowGateTaskId: vi.fn(async () => null),
}));
const handleWayflowTaskState = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../execution", () => ({ handleWayflowTaskState }));

import { approveReviewTaskInternal } from "../review-task-actions";
import { resumeWayflowUnderPauseClaim } from "../run-resume-under-claim";
import * as claimModule from "../run-pause-claim";

const RUN = {
  id: "run-lease-5983",
  templateId: "tpl-lease-5983",
  orgId: "org-1",
  runBy: "reader-lease",
  authPolicy: null,
  a2aContextId: "ctx-lease-5983",
  a2aTaskId: "task-lease-5983",
  pauseGeneration: 1,
};
const liveRun = () => ({ ...RUN, status: row.status });
const NEXT_GATE = { id: "task-next", contextId: RUN.a2aContextId, status: { state: "input-required" } };
const settlePauseSend = (claimModule as unknown as Record<"settlePauseSend", ReturnType<typeof vi.fn>>).settlePauseSend;

function arrange() {
  row.status = "pending_approval";
  lease.holds = true;
  lease.renewals = [];
  storeMock.readAgentRunByTaskId.mockImplementation(async () => liveRun());
  storeMock.readAgentRunById.mockImplementation(async () => liveRun());
  storeMock.readAgentTemplateById.mockResolvedValue({
    id: RUN.templateId,
    packageName: "@cinatra-ai/blog-idea-generator",
    sourceType: "internal",
    agentAuthPolicy: null,
  });
  storeMock.transitionRunStatus.mockImplementation(async (runId: string, from: string, to: string) => {
    if (row.status !== from) {
      throw new RunTransitionError({ code: "stale_from_status", runId, from: from as never, to: to as never });
    }
    row.status = to;
  });
  sendTask.mockImplementation(async () => NEXT_GATE);
}

/** A send the runtime answers after `ms` (or fails after `ms` with `error`). */
function sendAnsweringAfter(ms: number, error?: Error) {
  sendTask.mockImplementation(
    () => new Promise((resolve, reject) => setTimeout(() => (error ? reject(error) : resolve(NEXT_GATE)), ms)),
  );
}

const resume = () =>
  resumeWayflowUnderPauseClaim({
    run: { ...RUN, status: "pending_approval" } as never,
    client: { sendTask } as never,
    resumeText: "go on",
    prompt: { agentId: "@cinatra-ai/blog-idea-generator", message: "go on", submittedValues: null },
    authority: { orgId: RUN.orgId } as never,
    readRun: async () => liveRun(),
  });

// Continue reaches its collaborators through DYNAMIC imports: one answer is driven
// through the whole road first, so the module registry is warm before any reading.
beforeAll(async () => {
  arrange();
  await approveReviewTaskInternal("wayflow-gate-lease-5983", RUN.runBy).catch(() => undefined);
}, 60_000);

beforeEach(() => {
  vi.clearAllMocks();
  arrange();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("cinatra#5983 — the MCP resume keeps its send lease alive", () => {
  // red-first-expect: a renewal at least every third of the lease
  it("a send the runtime answers after a day keeps the lease renewed the whole time", async () => {
    sendAnsweringAfter(DAY_MS);
    const start = Date.now();
    const answer = resume();
    await vi.advanceTimersByTimeAsync(DAY_MS);
    const out = await answer;
    expect(out.error).toBeUndefined();
    const stamps = [start, ...lease.renewals, start + DAY_MS];
    const longestGap = Math.max(...stamps.slice(1).map((t, i) => t - stamps[i]));
    expect(longestGap <= INTERVAL_MS, "a renewal at least every third of the lease").toBe(true);
    expect(handleWayflowTaskState).toHaveBeenCalledTimes(1);
  });

  // red-first-expect: the lease was renewed while the send waited
  it("a settled send stops the renewals and settles the lease as before", async () => {
    sendAnsweringAfter(10 * 60 * 1000);
    const answer = resume();
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    const out = await answer;
    expect(out).toMatchObject({ status: "pending_approval", message: "WayFlow task paused at next gate." });
    expect(lease.renewals.length > 0, "the lease was renewed while the send waited").toBe(true);
    expect(settlePauseSend).toHaveBeenCalledTimes(1);
    const renewalsAtSettle = lease.renewals.length;
    await vi.advanceTimersByTimeAsync(DAY_MS);
    expect(lease.renewals).toHaveLength(renewalsAtSettle);
  });

  // red-first-expect: the answer of a lost lease reached the handler
  it("a refused renewal: the answer reaches no handler, the renewals stop and the caller is answered as before", async () => {
    sendAnsweringAfter(DAY_MS);
    const answer = resume();
    // A status change clears the claim after an hour (a stop once the lease had lapsed, say).
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    lease.holds = false;
    await vi.advanceTimersByTimeAsync(DAY_MS - 60 * 60 * 1000);
    const out = await answer;
    expect(handleWayflowTaskState.mock.calls.length, "the answer of a lost lease reached the handler").toBe(0);
    expect(out).toMatchObject({ status: "pending_approval", message: "WayFlow task paused at next gate." });
    expect(out.error).toBeUndefined();
    // The first refused tick stopped the timer; only the fence after the answer read the lease once more.
    const refused = lease.renewals.filter((t) => t > Date.now() - DAY_MS + 60 * 60 * 1000);
    expect(refused.length).toBeLessThanOrEqual(1);
    expect(settlePauseSend).toHaveBeenCalledTimes(1);
  });

  // red-first-expect: renewed before the send failed
  it("a thrown send stops the renewals and settles the lease", async () => {
    sendAnsweringAfter(60 * 60 * 1000, new Error("the runtime went away"));
    const answer = resume();
    const failed = expect(answer).rejects.toThrow("the runtime went away");
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    await failed;
    expect(lease.renewals.length > 0, "renewed before the send failed").toBe(true);
    expect(settlePauseSend).toHaveBeenCalledTimes(1);
    const renewalsAtSettle = lease.renewals.length;
    await vi.advanceTimersByTimeAsync(DAY_MS);
    expect(lease.renewals).toHaveLength(renewalsAtSettle);
    expect(handleWayflowTaskState).not.toHaveBeenCalled();
  });
});

describe("cinatra#5983 — the shared WayFlow resume (Continue, Publish) keeps its send lease alive", () => {
  // red-first-expect: Continue renewed the lease while the send waited
  it("Continue: the lease is renewed during the send, and the renewals stop at the settle", async () => {
    sendAnsweringAfter(60 * 60 * 1000);
    const done = approveReviewTaskInternal("wayflow-gate-lease-5983", RUN.runBy);
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    await done;
    expect(lease.renewals.length >= 36, "Continue renewed the lease while the send waited").toBe(true);
    expect(handleWayflowTaskState).toHaveBeenCalledTimes(1);
    expect(settlePauseSend).toHaveBeenCalledTimes(1);
    const renewalsAtSettle = lease.renewals.length;
    await vi.advanceTimersByTimeAsync(DAY_MS);
    expect(lease.renewals).toHaveLength(renewalsAtSettle);
  });

  // red-first-expect: Continue handed the answer of a lost lease to the handler
  it("Continue: a refused renewal hands the answer to no handler, and Continue answers as before", async () => {
    lease.holds = false;
    await expect(approveReviewTaskInternal("wayflow-gate-lease-5983", RUN.runBy)).resolves.toBeUndefined();
    expect(handleWayflowTaskState.mock.calls.length, "Continue handed the answer of a lost lease to the handler").toBe(0);
    expect(sendTask).toHaveBeenCalledTimes(1);
    expect(settlePauseSend).toHaveBeenCalledTimes(1);
  });
});

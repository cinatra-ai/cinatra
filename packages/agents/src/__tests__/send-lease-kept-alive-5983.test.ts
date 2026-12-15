/**
 * cinatra#5983 — the `sending` lease is short from the fence on and kept alive while the sender waits for the runtime.
 *
 * A road that keeps its send lease alive fences through `fenceKeepingSendAlive`: the fence itself writes the short
 * lease (PAUSE_SEND_KEEPALIVE_SECONDS) and the keeper that renews it every third of that length starts as the fence
 * returns, so a sender whose process ends at any point after the fence frees the pause within five minutes. Read here
 * on the MCP resume (run-resume-under-claim.ts) and on Continue, which sends through the shared WayFlow resume
 * (review-task-actions.ts) as Publish does:
 *   - the fence names the short lease, and a long send keeps it alive the whole time;
 *   - a settled send stops the renewals and settles the lease as before;
 *   - a refused renewal: the answer reaches no handler and nothing records it as an answer (Continue's receipt is
 *     read through the real recording, with a durable gate and a reply that names the next gate), and the person
 *     is answered as before;
 *   - a thrown send, and an exit before the send, stop the renewals.
 * The renewal's compare-and-set is read through a fake transaction (the claim's own rules are proven against a real
 * database in run-pause-claim.integration.test.ts); the receipt's statement through a fake pool that records it.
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
// The prompt rows and the Continue receipt go through the REAL module (agent-run-hitl-prompts.ts): its insert reaches
// this fake `db`, and its gate read and receipt statement this fake pool, which answers the durable gate and records
// every receipt it is asked to write.
const GATE_ID = "wayflow-gate-lease-5983";
const pool = vi.hoisted(() => ({
  gate: null as Record<string, unknown> | null,
  receipts: [] as unknown[][],
  // A prompt row's insert that takes this long (fake time); 0 answers at once.
  insertMs: 0,
}));
vi.mock("../db", () => {
  const query: Record<string, unknown> = {};
  query.from = () => query;
  query.where = () => query;
  query.limit = async () => [];
  return {
    db: {
      select: () => query,
      insert: () => ({
        values: () =>
          pool.insertMs > 0 ? new Promise<void>((resolve) => setTimeout(resolve, pool.insertMs)) : Promise.resolve(),
      }),
    },
    agentBuilderPool: {
      on: () => {},
      listenerCount: () => 1,
      query: async (text: string, values: unknown[]) => {
        if (text.includes("SET dispatch_receipt")) {
          pool.receipts.push(values);
          return { rows: [] };
        }
        if (text.includes("FROM") && text.includes("agent_run_hitl_gates") && pool.gate) return { rows: [pool.gate] };
        return { rows: [] };
      },
    },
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
const answeredGate = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("@cinatra-ai/a2a", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  createExternalA2AClient: vi.fn(async () => ({ sendTask })),
  resolveRunIdByWayflowTaskId: vi.fn(async () => null),
  resolveLatestWayflowGateTaskId: vi.fn(async () => null),
  rememberLatestWayflowGateTask: vi.fn(async () => undefined),
  rememberAnsweredGateSubmission: answeredGate,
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
// A structured answer: Continue records its receipt only for one (and only for a durable gate).
const STRUCTURED = { userResponse: JSON.stringify({ choice: "yes" }) };
const fences = () =>
  storeMock.transitionRunStatus.mock.calls.filter((c) => c[1] === "pending_approval" && c[2] === "running");

function arrange() {
  row.status = "pending_approval";
  lease.holds = true;
  lease.renewals = [];
  pool.gate = null;
  pool.receipts = [];
  pool.insertMs = 0;
  answeredGate.mockImplementation(async () => undefined);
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

/** The gate Continue answers, materialized durably before the answer. */
function durableGate() {
  pool.gate = {
    run_id: RUN.id,
    review_task_id: GATE_ID,
    x_renderer: "form",
    input_schema: { type: "object" },
    gate_values: {},
    field_name: null,
    materialized_at: "2026-12-01T00:00:00.000Z",
  };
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
  await approveReviewTaskInternal(GATE_ID, RUN.runBy).catch(() => undefined);
}, 60_000);

beforeEach(() => {
  vi.clearAllMocks();
  arrange();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("cinatra#5983 — the MCP resume: the lease is short from its fence on and kept alive", () => {
  // red-first-expect: a renewal at least every third of the lease
  it("the fence writes the short lease, and a send the runtime answers after a day keeps it renewed the whole time", async () => {
    sendAnsweringAfter(DAY_MS);
    const start = Date.now();
    const answer = resume();
    await vi.advanceTimersByTimeAsync(DAY_MS);
    const out = await answer;
    expect(out.error).toBeUndefined();
    const stamps = [start, ...lease.renewals, start + DAY_MS];
    const longestGap = Math.max(...stamps.slice(1).map((t, i) => t - stamps[i]));
    expect(longestGap <= INTERVAL_MS, "a renewal at least every third of the lease").toBe(true);
    // The fence itself named the short lease: no renewal at start was needed. The one
    // read at the start is the lease's check immediately before the send; the timer's
    // first renewal follows a third of the lease later.
    expect(fences()).toHaveLength(1);
    expect((fences()[0]![3] as { pauseFence: unknown }).pauseFence).toMatchObject({ sendLease: "kept-alive" });
    expect(lease.renewals[0]! - start).toBe(0);
    expect(lease.renewals[1]! - start).toBe(INTERVAL_MS);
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
    // The first refused tick stopped the timer; only the check after the answer read the lease once more.
    const refused = lease.renewals.filter((t) => t > Date.now() - DAY_MS + 60 * 60 * 1000);
    expect(refused.length).toBeLessThanOrEqual(1);
    expect(settlePauseSend).toHaveBeenCalledTimes(1);
  });

  // red-first-expect: the answer was sent after the lease was lost
  it("a lease lost while the prompt row was written, which then succeeds, sends nothing", async () => {
    // The prompt row's insert stalls for ten minutes; meanwhile a status change clears the claim.
    pool.insertMs = 10 * 60 * 1000;
    const answer = resume();
    await vi.advanceTimersByTimeAsync(60 * 1000);
    lease.holds = false;
    row.status = "stopped";
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    const out = await answer;
    expect(sendTask.mock.calls.length, "the answer was sent after the lease was lost").toBe(0);
    expect(handleWayflowTaskState).not.toHaveBeenCalled();
    expect(out).toEqual({ error: "Run was stopped before the answer was sent; nothing was sent." });
    expect(settlePauseSend).toHaveBeenCalledTimes(1);
    const renewalsAtSettle = lease.renewals.length;
    await vi.advanceTimersByTimeAsync(DAY_MS);
    expect(lease.renewals).toHaveLength(renewalsAtSettle);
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

describe("cinatra#5983 — Continue (the shared WayFlow resume, as Publish): short from the fence, never recorded when lost", () => {
  // red-first-expect: Continue renewed the lease while the send waited
  it("Continue: the fence writes the short lease, it is renewed during the send, and the renewals stop at the settle", async () => {
    sendAnsweringAfter(60 * 60 * 1000);
    const done = approveReviewTaskInternal(GATE_ID, RUN.runBy);
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    await done;
    expect(lease.renewals.length >= 36, "Continue renewed the lease while the send waited").toBe(true);
    expect((fences()[0]![3] as { pauseFence: unknown }).pauseFence).toMatchObject({ sendLease: "kept-alive" });
    expect(handleWayflowTaskState).toHaveBeenCalledTimes(1);
    expect(settlePauseSend).toHaveBeenCalledTimes(1);
    const renewalsAtSettle = lease.renewals.length;
    await vi.advanceTimersByTimeAsync(DAY_MS);
    expect(lease.renewals).toHaveLength(renewalsAtSettle);
  });

  // red-first-pin: Continue (guard): a structured answer to a durable gate whose reply names the next gate records its receipt
  it("Continue (guard): a structured answer to a durable gate whose reply names the next gate records its receipt", async () => {
    durableGate();
    await approveReviewTaskInternal(GATE_ID, RUN.runBy, STRUCTURED);
    expect(handleWayflowTaskState).toHaveBeenCalledTimes(1);
    expect(pool.receipts).toHaveLength(1);
  });

  // red-first-expect: a lost lease was recorded as an answer
  it("Continue: a refused renewal hands the answer to no handler, records no receipt, and Continue answers as before", async () => {
    durableGate();
    sendAnsweringAfter(60 * 60 * 1000);
    const done = approveReviewTaskInternal(GATE_ID, RUN.runBy, STRUCTURED);
    // The claim is cleared during the send (another writer moved the run).
    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    lease.holds = false;
    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    await expect(done).resolves.toBeUndefined();
    expect(pool.receipts.length, "a lost lease was recorded as an answer").toBe(0);
    expect(handleWayflowTaskState).not.toHaveBeenCalled();
    expect(sendTask).toHaveBeenCalledTimes(1);
    expect(settlePauseSend).toHaveBeenCalledTimes(1);
  });

  // red-first-expect: Continue sent the answer after the lease was lost
  it("Continue: a lease lost while the answered-gate record ran, which then succeeds, sends nothing and records nothing", async () => {
    durableGate();
    // The answered-gate record succeeds after ten minutes; meanwhile a status change clears the claim.
    answeredGate.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(undefined), 10 * 60 * 1000)));
    const done = approveReviewTaskInternal(GATE_ID, RUN.runBy, STRUCTURED);
    await vi.advanceTimersByTimeAsync(60 * 1000);
    lease.holds = false;
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    await expect(done).resolves.toBeUndefined();
    expect(sendTask.mock.calls.length, "Continue sent the answer after the lease was lost").toBe(0);
    expect(pool.receipts).toHaveLength(0);
    expect(handleWayflowTaskState).not.toHaveBeenCalled();
    expect(settlePauseSend).toHaveBeenCalledTimes(1);
    const renewalsAtSettle = lease.renewals.length;
    await vi.advanceTimersByTimeAsync(DAY_MS);
    expect(lease.renewals).toHaveLength(renewalsAtSettle);
  });

  // red-first-expect: renewed while the record hung
  it("Continue: an exit between the fence and the send (the answered-gate record fails) stops the renewals", async () => {
    answeredGate.mockImplementation(() => new Promise((_, reject) => setTimeout(() => reject(new Error("redis is down")), 10 * 60 * 1000)));
    const done = approveReviewTaskInternal(GATE_ID, RUN.runBy, STRUCTURED);
    const failed = expect(done).rejects.toThrow("redis is down");
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    await failed;
    // The lease was kept alive while the record hung, from the fence on.
    expect(lease.renewals.length > 0, "renewed while the record hung").toBe(true);
    expect(sendTask).not.toHaveBeenCalled();
    const renewalsAtExit = lease.renewals.length;
    await vi.advanceTimersByTimeAsync(DAY_MS);
    expect(lease.renewals.length, "the exit before the send stopped the renewals").toBe(renewalsAtExit);
  });
});

describe("cinatra#5983 — the shared WayFlow resume (Continue and Publish) checks the lease immediately before the send", () => {
  // red-first-expect: the shared send sent after the lease was lost
  it("a keeper whose lease is lost sends nothing and returns the lost lease, never a task", async () => {
    const { sendWayflowResume } = await import("../review-task-actions");
    const dispatched = vi.fn();
    const outcome = await sendWayflowResume({
      run: liveRun() as never,
      contextId: RUN.a2aContextId,
      text: "go on",
      authority: { orgId: RUN.orgId } as never,
      prepared: { client: { sendTask, getTask: vi.fn() }, metadata: {}, messageId: "m-1" } as never,
      pauseClaimToken: "tok-fake",
      onDispatch: dispatched,
      sendLease: { fence: async () => false, stop: async () => undefined },
    });
    expect(sendTask.mock.calls.length, "the shared send sent after the lease was lost").toBe(0);
    expect(outcome).toEqual({ kind: "lease-lost" });
    expect(handleWayflowTaskState).not.toHaveBeenCalled();
  });
});

describe("cinatra#5983 — only the one call that also starts the keeper writes the short lease", () => {
  // red-first-expect: the short lease is written only where its keeper starts
  it("no product module but run-resume-under-claim.ts names the kept-alive fence", async () => {
    vi.useRealTimers();
    const { execFileSync } = await import("node:child_process");
    const { join } = await import("node:path");
    let found = "";
    try {
      found = execFileSync(
        "git",
        ["grep", "-l", "-F", 'sendLease: "kept-alive"', "--", "src", "packages",
          ":(exclude)**/__tests__/**", ":(exclude)**/*.test.*", ":(exclude)**/tests/**"],
        { cwd: join(__dirname, "..", "..", "..", ".."), encoding: "utf8" },
      );
    } catch {
      // git grep exits 1 when no file matches: none names it.
    }
    const out = found.trim().split("\n").filter(Boolean);
    expect(out, "the short lease is written only where its keeper starts").toEqual(["packages/agents/src/run-resume-under-claim.ts"]);
  });
});

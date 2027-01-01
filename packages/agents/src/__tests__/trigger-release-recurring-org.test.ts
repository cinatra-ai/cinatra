/**
 * Regression coverage for recurring trigger ticks cloning `sourceRun.orgId` into
 * the new run created by `createAgentRunPendingInput`.
 *
 * When `runAgentRunTriggerReleaseJob({ runId })` reads
 * `sourceRun = { ..., orgId: "org-source" }`, the subsequent
 * `createAgentRunPendingInput` call MUST receive `orgId: "org-source"`.
 *
 * NO BACKWARD COMPATIBILITY. When `sourceRun.orgId` is null/undefined the
 * recurring tick MUST refuse to clone. There is no fallback NULL write, because
 * a recurring run must stay attached to its source organization.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const TEST_ORG_ID = "org-source";
const TEST_PROJECT_ID = "proj-source";

// vi.hoisted spies for every dep that runAgentRunTriggerReleaseJob touches.
const trigger = vi.hoisted(() => ({
  readRunTriggerByRunId: vi.fn(),
  createOrUpdateRunTrigger: vi.fn(async () => undefined),
  deleteRunTriggerByRunId: vi.fn(async () => undefined),
  // cinatra#2972 — the tick stamps the schedule as having fired.
  markTriggerFiredInDb: vi.fn(async () => undefined),
}));
const gate = vi.hoisted(() => ({
  markTriggerReleased: vi.fn(async () => undefined),
}));
const store = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readAgentTemplateById: vi.fn(async () => null),
  createAgentRunPendingInput: vi.fn(),
  transitionRunStatus: vi.fn(async () => undefined),
  RunTransitionError: class RunTransitionError extends Error {
    code: string;
    constructor(code: string) {
      super(code);
      this.code = code;
    }
  },
}));
const bg = vi.hoisted(() => ({
  enqueueBackgroundJob: vi.fn(async () => undefined),
  ensureBackgroundJobRuntime: vi.fn(async () => ({
    queue: { removeJobScheduler: vi.fn(async () => undefined) },
  })),
  BACKGROUND_JOB_NAMES: {
    AGENT_BUILDER_EXECUTION: "agent-builder-execution",
    AGENT_RUN_TRIGGER_RELEASE: "agent-run-trigger-release",
  },
}));
// cinatra#319 deps the release job now touches: the host PM bridge (pre-exec
// read), the pm-link teardown, the schedule (cancel/refresh) and the enqueue.
// The discriminated PM pre-exec result the bridge returns; typed loosely here so
// each test can resolve any kind (incl. the carried fields on rescheduled/
// unreachable) without fighting the inferred narrow `{ kind: "no-provider" }`.
type PmPreExecResult = { kind: string; [k: string]: unknown };
const pmBridge = vi.hoisted(() => ({
  // Default: nothing PM-decisive → fire normally (no provider/link).
  readRunTriggerPmState: vi.fn<() => Promise<PmPreExecResult>>(async () => ({
    kind: "no-provider",
  })),
}));
const pmLink = vi.hoisted(() => ({
  deletePmLinkByRunId: vi.fn(async () => undefined),
}));
const schedule = vi.hoisted(() => ({
  scheduleTrigger: vi.fn(async () => ({ jobSchedulerId: "sched_new" })),
  cancelTriggerSchedule: vi.fn(async () => undefined),
}));
const enqueue = vi.hoisted(() => ({
  enqueueAgentRun: vi.fn(async () => undefined),
}));

// cinatra#2981 — the trigger claim reaches Postgres for its advisory lock, and
// this tier has no database. The pass-through preserves the CONTRACT the claim
// gives its callers — the body decides on the row as read at claim time — while
// the row itself keeps coming from this file's own mocked store.
vi.mock("../trigger-claim", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../trigger-claim")>();
  const { readRunTriggerByRunId } = await import("../trigger-store");
  return {
    ...actual,
    withTriggerClaim: async (
      runId: string,
      body: (
        live: Awaited<ReturnType<typeof readRunTriggerByRunId>>,
      ) => Promise<unknown>,
    ) => body(await readRunTriggerByRunId(runId)),
  };
});

vi.mock("../trigger-store", () => trigger);
vi.mock("../trigger-gate", () => gate);
vi.mock("../store", () => store);
vi.mock("../pm-link-store", () => pmLink);
vi.mock("../trigger-schedule", () => schedule);
vi.mock("@/lib/background-jobs", () => bg);
vi.mock("@/lib/pm-integration-providers", () => pmBridge);
vi.mock("@/lib/agent-run-enqueue", () => enqueue);

beforeEach(() => {
  vi.clearAllMocks();
  // Re-establish the fail-open default after clearAllMocks resets impls.
  pmBridge.readRunTriggerPmState.mockResolvedValue({ kind: "no-provider" });
  schedule.scheduleTrigger.mockResolvedValue({ jobSchedulerId: "sched_new" });
  // cinatra#1939 wave 2: the fire + teardown paths read the run row to scope
  // the per-fire system authority mint to its org — a present row is the
  // default; tests exercising a vanished row override with a Once(undefined).
  store.readAgentRunById.mockResolvedValue(makeSourceRun());
});

function makeRecurringTrigger() {
  return {
    runId: "run-source",
    triggerType: "recurring" as const,
    enabled: true,
    timezone: "UTC",
    jobSchedulerId: "sched_1",
    // cinatra#2972 — the tick re-reads the row just before it clones and
    // refuses a schedule that was stopped meanwhile.
    stoppedAt: null,
    // cinatra#2981 — the PM handler compares this stamp across its remote read
    // to notice a schedule somebody changed underneath it. A FIXED instant, so
    // the two reads of one unchanged row agree.
    updatedAt: new Date("2026-06-24T09:00:00.000Z"),
  };
}

function makeSourceRun(
  overrides: Partial<{ orgId: string | null; projectId: string | null }> = {},
) {
  return {
    id: "run-source",
    templateId: "tpl-1",
    runBy: "user-1",
    inputParams: { foo: "bar" },
    orgId: TEST_ORG_ID,
    // project refinement carried by the schedule-defining run; the recurring
    // clone MUST copy it so the run stays project-scoped and re-derives the same
    // OBO scope-ceiling chain.
    projectId: TEST_PROJECT_ID,
    ...overrides,
  };
}

describe("runAgentRunTriggerReleaseJob - recurring clones orgId", () => {
  it("createAgentRunPendingInput receives sourceRun.orgId", async () => {
    trigger.readRunTriggerByRunId.mockResolvedValue(makeRecurringTrigger());
    store.readAgentRunById.mockResolvedValueOnce(makeSourceRun());
    store.createAgentRunPendingInput.mockResolvedValueOnce({
      id: "run-clone-1",
      templateId: "tpl-1",
      runBy: "user-1",
      orgId: TEST_ORG_ID,
    });

    const { runAgentRunTriggerReleaseJob } = await import("../trigger-release-job");
    await runAgentRunTriggerReleaseJob({ runId: "run-source" }, "job-1");

    expect(store.createAgentRunPendingInput).toHaveBeenCalledTimes(1);
    const call = store.createAgentRunPendingInput.mock.calls[0][0];
    // The new run inherits the source's org AND its project refinement. Copying
    // projectId keeps the clone project-scoped and makes createAgentRunPendingInput
    // re-derive the identical OBO scope-ceiling chain (locked template anchor +
    // copied projectId + orgId).
    expect(call).toMatchObject({
      templateId: "tpl-1",
      runBy: "user-1",
      orgId: TEST_ORG_ID,
      projectId: TEST_PROJECT_ID,
    });
  });

  it("refuses to clone when sourceRun.orgId is null (no NULL writes)", async () => {
    trigger.readRunTriggerByRunId.mockResolvedValue(makeRecurringTrigger());
    store.readAgentRunById.mockResolvedValueOnce(makeSourceRun({ orgId: null }));

    const { runAgentRunTriggerReleaseJob } = await import("../trigger-release-job");

    let thrown: unknown = null;
    try {
      await runAgentRunTriggerReleaseJob({ runId: "run-source" }, "job-2");
    } catch (err) {
      thrown = err;
    }
    // Either the function throws OR it skips with no insert. Both honor the
    // "no NULL writes" rule. What it MUST NOT do is call
    // createAgentRunPendingInput with orgId omitted/null/undefined.
    if (store.createAgentRunPendingInput.mock.calls.length > 0) {
      const call = store.createAgentRunPendingInput.mock.calls[0][0];
      expect(call.orgId).toBeTruthy();
      expect(typeof call.orgId).toBe("string");
    } else {
      // Either threw or returned silently; the required behavior is that no
      // recurring clone is inserted without an org.
      expect(store.createAgentRunPendingInput).not.toHaveBeenCalled();
    }
    // Suppress unused-variable warning when the implementation throws.
    void thrown;
  });
});

// ---------------------------------------------------------------------------
// cinatra#319 — pre-execution PM check
// ---------------------------------------------------------------------------
function makeScheduledTrigger(
  overrides: Partial<{
    scheduledAt: Date | null;
    cronExpression: string | null;
    jobSchedulerId: string | null;
    enabled: boolean;
  }> = {},
) {
  return {
    runId: "run-source",
    triggerType: "scheduled" as const,
    enabled: overrides.enabled ?? true,
    timezone: "UTC",
    scheduledAt: overrides.scheduledAt ?? new Date("2026-06-25T09:00:00.000Z"),
    cronExpression: overrides.cronExpression ?? null,
    jobSchedulerId: overrides.jobSchedulerId ?? "trigger-release-run-source",
    // cinatra#2981 — see makeRecurringTrigger.
    updatedAt: new Date("2026-06-24T09:00:00.000Z"),
  };
}

async function run() {
  const { runAgentRunTriggerReleaseJob } = await import("../trigger-release-job");
  await runAgentRunTriggerReleaseJob({ runId: "run-source" }, "job-319");
}

describe("runAgentRunTriggerReleaseJob — pre-execution PM check (#319)", () => {
  it("local !enabled short-circuits BEFORE the PM read (PM never consulted)", async () => {
    trigger.readRunTriggerByRunId.mockResolvedValueOnce({
      ...makeRecurringTrigger(),
      enabled: false,
    });
    await run();
    expect(pmBridge.readRunTriggerPmState).not.toHaveBeenCalled();
    expect(enqueue.enqueueAgentRun).not.toHaveBeenCalled();
  });

  it("no-provider → fires normally (recurring clone proceeds)", async () => {
    trigger.readRunTriggerByRunId.mockResolvedValue(makeRecurringTrigger());
    store.readAgentRunById.mockResolvedValueOnce(makeSourceRun());
    store.createAgentRunPendingInput.mockResolvedValueOnce({
      id: "run-clone-x",
      templateId: "tpl-1",
      runBy: "user-1",
      orgId: TEST_ORG_ID,
    });
    pmBridge.readRunTriggerPmState.mockResolvedValueOnce({ kind: "no-provider" });
    await run();
    expect(store.createAgentRunPendingInput).toHaveBeenCalledTimes(1);
  });

  it("unreachable → fail-open fire (scheduled release proceeds)", async () => {
    // cinatra#2981 — the job now reads this row TWICE: once to choose its branch
    // and once under the claim, at the moment it decides. The row does not change
    // between them in this scenario, so it answers the same both times.
    trigger.readRunTriggerByRunId.mockResolvedValue(makeScheduledTrigger());
    pmBridge.readRunTriggerPmState.mockResolvedValueOnce({
      kind: "unreachable",
      reason: "plane down",
    });
    await run();
    // Scheduled branch: gate released + execution enqueued.
    expect(gate.markTriggerReleased).toHaveBeenCalledWith("run-source");
    expect(enqueue.enqueueAgentRun).toHaveBeenCalledWith(
      { runId: "run-source" },
      { jobId: "agent-builder-run-source", overwriteIfStale: true },
    );
  });

  it("deleted (recurring) → tears down scheduler + local trigger + pm-link, skips fire", async () => {
    trigger.readRunTriggerByRunId.mockResolvedValue(makeRecurringTrigger());
    pmBridge.readRunTriggerPmState.mockResolvedValueOnce({ kind: "deleted" });
    await run();
    expect(schedule.cancelTriggerSchedule).toHaveBeenCalledWith({
      jobSchedulerId: "sched_1",
      triggerType: "recurring",
    });
    expect(trigger.deleteRunTriggerByRunId).toHaveBeenCalledWith("run-source");
    expect(pmLink.deletePmLinkByRunId).toHaveBeenCalledWith("run-source");
    // The run must not be stranded armed with no trigger — move armed → stopped.
    expect(store.transitionRunStatus).toHaveBeenCalledWith(
      "run-source",
      "armed",
      "stopped",
      undefined,
      expect.objectContaining({ orgId: TEST_ORG_ID }),
    );
    // Skip the fire — no clone, no enqueue.
    expect(store.createAgentRunPendingInput).not.toHaveBeenCalled();
    expect(enqueue.enqueueAgentRun).not.toHaveBeenCalled();
  });

  it("deleted (scheduled) → tears down rows WITHOUT cancelling the in-flight one-shot, skips fire", async () => {
    // cinatra#2981 — the job now reads this row TWICE: once to choose its branch
    // and once under the claim, at the moment it decides. The row does not change
    // between them in this scenario, so it answers the same both times.
    trigger.readRunTriggerByRunId.mockResolvedValue(makeScheduledTrigger());
    pmBridge.readRunTriggerPmState.mockResolvedValueOnce({ kind: "deleted" });
    await run();
    // The scheduled one-shot is THIS active job — never self-cancel (removal of
    // an active job throws). Only the local rows are torn down.
    expect(schedule.cancelTriggerSchedule).not.toHaveBeenCalled();
    expect(trigger.deleteRunTriggerByRunId).toHaveBeenCalledWith("run-source");
    expect(pmLink.deletePmLinkByRunId).toHaveBeenCalledWith("run-source");
    expect(gate.markTriggerReleased).not.toHaveBeenCalled();
    expect(enqueue.enqueueAgentRun).not.toHaveBeenCalled();
  });

  it("deleted but teardown throws → fails open and FIRES (never strands the run)", async () => {
    // cinatra#2981 — the job now reads this row TWICE: once to choose its branch
    // and once under the claim, at the moment it decides. The row does not change
    // between them in this scenario, so it answers the same both times.
    trigger.readRunTriggerByRunId.mockResolvedValue(makeScheduledTrigger());
    pmBridge.readRunTriggerPmState.mockResolvedValueOnce({ kind: "deleted" });
    // The scheduled path does not cancel; force a row-teardown failure instead.
    trigger.deleteRunTriggerByRunId.mockRejectedValueOnce(new Error("db down"));
    await run();
    // Fell through to the scheduled release path.
    expect(gate.markTriggerReleased).toHaveBeenCalledWith("run-source");
    expect(enqueue.enqueueAgentRun).toHaveBeenCalled();
  });

  it("paused → skips THIS fire, leaves the schedule, does NOT mutate enabled", async () => {
    trigger.readRunTriggerByRunId.mockResolvedValue(makeRecurringTrigger());
    pmBridge.readRunTriggerPmState.mockResolvedValueOnce({ kind: "paused" });
    await run();
    // No teardown, no refresh, no enqueue, no enabled mutation.
    expect(schedule.cancelTriggerSchedule).not.toHaveBeenCalled();
    expect(schedule.scheduleTrigger).not.toHaveBeenCalled();
    expect(trigger.createOrUpdateRunTrigger).not.toHaveBeenCalled();
    expect(trigger.deleteRunTriggerByRunId).not.toHaveBeenCalled();
    expect(enqueue.enqueueAgentRun).not.toHaveBeenCalled();
  });

  it("rescheduled (recurring) → refreshes via scheduleTrigger with PM cron + persists, skips this tick", async () => {
    trigger.readRunTriggerByRunId.mockResolvedValue(makeRecurringTrigger());
    pmBridge.readRunTriggerPmState.mockResolvedValueOnce({
      kind: "rescheduled",
      cronExpression: "0 12 * * *",
      scheduledAt: null,
    });
    await run();
    expect(schedule.scheduleTrigger).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "run-source",
        triggerType: "recurring",
        cronExpression: "0 12 * * *",
      }),
    );
    expect(trigger.createOrUpdateRunTrigger).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "run-source",
        triggerType: "recurring",
        cronExpression: "0 12 * * *",
        jobSchedulerId: "sched_new",
      }),
    );
    // Refresh-then-skip — no clone this tick.
    expect(store.createAgentRunPendingInput).not.toHaveBeenCalled();
    expect(enqueue.enqueueAgentRun).not.toHaveBeenCalled();
  });

  it("rescheduled (scheduled, FUTURE instant) → a job with an id of its own waits for the new instant, the row names it, and the old tick never fires", async () => {
    const newMs = Date.now() + 60 * 60 * 1000;
    const future = new Date(newMs).toISOString();
    // cinatra#2981 — the job now reads this row TWICE: once to choose its branch
    // and once under the claim, at the moment it decides. The row does not change
    // between them in this scenario, so it answers the same both times.
    trigger.readRunTriggerByRunId.mockResolvedValue(makeScheduledTrigger());
    pmBridge.readRunTriggerPmState.mockResolvedValueOnce({
      kind: "rescheduled",
      cronExpression: null,
      scheduledAt: future,
    });
    await run();
    // Never self-cancel the active one-shot, and never reuse its id: the queue
    // keeps a finished job and drops a second one of the same id (cinatra#7649).
    expect(schedule.cancelTriggerSchedule).not.toHaveBeenCalled();
    expect(schedule.scheduleTrigger).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        runId: "run-source",
        triggerType: "scheduled",
        scheduledAt: new Date(newMs),
        jobSchedulerId: expect.stringMatching(/^trigger-release-run-source-./),
      }),
    );
    // Persist the corrected instant + clear releasedAt; the row names the new job.
    expect(trigger.createOrUpdateRunTrigger).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "run-source",
        triggerType: "scheduled",
        scheduledAt: new Date(newMs),
        jobSchedulerId: "sched_new",
        releasedAt: null,
      }),
    );
    // Skip — never fire the old tick.
    expect(gate.markTriggerReleased).not.toHaveBeenCalled();
    expect(enqueue.enqueueAgentRun).not.toHaveBeenCalled();
  });

  it("rescheduled (scheduled, NOW/PAST instant) → fires this tick", async () => {
    const past = new Date(Date.now() - 60 * 1000).toISOString();
    // cinatra#2981 — the job now reads this row TWICE: once to choose its branch
    // and once under the claim, at the moment it decides. The row does not change
    // between them in this scenario, so it answers the same both times.
    trigger.readRunTriggerByRunId.mockResolvedValue(makeScheduledTrigger());
    pmBridge.readRunTriggerPmState.mockResolvedValueOnce({
      kind: "rescheduled",
      cronExpression: null,
      scheduledAt: past,
    });
    await run();
    // Past instant → fire normally (no re-arm).
    expect(schedule.scheduleTrigger).not.toHaveBeenCalled();
    expect(gate.markTriggerReleased).toHaveBeenCalledWith("run-source");
    expect(enqueue.enqueueAgentRun).toHaveBeenCalled();
  });

  it("present → fires normally (scheduled release)", async () => {
    // cinatra#2981 — the job now reads this row TWICE: once to choose its branch
    // and once under the claim, at the moment it decides. The row does not change
    // between them in this scenario, so it answers the same both times.
    trigger.readRunTriggerByRunId.mockResolvedValue(makeScheduledTrigger());
    pmBridge.readRunTriggerPmState.mockResolvedValueOnce({ kind: "present" });
    await run();
    expect(gate.markTriggerReleased).toHaveBeenCalledWith("run-source");
    expect(enqueue.enqueueAgentRun).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// cinatra#2972 — A RECURRING TICK STAMPS THE SCHEDULE AS HAVING FIRED
//
// Plan (A) §7.2 as amended 2026-08-25 keys two readings to "has fired once" —
// the scheduler stays editable, and **Cancel schedule** is "shown only for a
// recurring schedule that has fired once". A recurring tick opens the COPY's
// gate, never this run's, so `releasedAt` can never answer that question; the
// tick's own stamp is the only honest signal for it.
// ---------------------------------------------------------------------------

describe("a recurring tick records that the schedule has fired", () => {
  it("stamps the SCHEDULE-DEFINING run, not the copy — and never releases its gate", async () => {
    trigger.readRunTriggerByRunId.mockResolvedValue(makeRecurringTrigger());
    store.createAgentRunPendingInput.mockResolvedValue({
      id: "run-copy",
      orgId: TEST_ORG_ID,
      status: "pending_input",
    });

    const { runAgentRunTriggerReleaseJob } = await import("../trigger-release-job");
    await runAgentRunTriggerReleaseJob({ runId: "run-source" }, "job-1");

    expect(trigger.markTriggerFiredInDb).toHaveBeenCalledWith("run-source");
    // The defining run's own gate stays shut: only the COPY is released.
    expect(gate.markTriggerReleased).not.toHaveBeenCalledWith("run-source");
  });

  it("a failed stamp does not fail the tick — the copy is already running", async () => {
    trigger.readRunTriggerByRunId.mockResolvedValue(makeRecurringTrigger());
    store.createAgentRunPendingInput.mockResolvedValue({
      id: "run-copy",
      orgId: TEST_ORG_ID,
      status: "pending_input",
    });
    trigger.markTriggerFiredInDb.mockRejectedValueOnce(new Error("db is down"));

    const { runAgentRunTriggerReleaseJob } = await import("../trigger-release-job");
    await expect(
      runAgentRunTriggerReleaseJob({ runId: "run-source" }, "job-1"),
    ).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// cinatra#2972 — A STOP LANDING DURING THE TICK IS HONOURED
// ---------------------------------------------------------------------------

describe("a tick refuses to clone a schedule that was stopped meanwhile", () => {
  it("re-reads the trigger immediately before the clone, and skips when it is stopped", async () => {
    // Read 1 is the job's own opening read: the schedule is live, so the tick
    // works through its pre-flight checks. **Cancel schedule** lands in that
    // window, and the re-read before the clone is what sees it.
    let reads = 0;
    trigger.readRunTriggerByRunId.mockImplementation(async () => {
      reads += 1;
      return reads === 1
        ? makeRecurringTrigger()
        : { ...makeRecurringTrigger(), stoppedAt: new Date(), enabled: false };
    });

    const { runAgentRunTriggerReleaseJob } = await import("../trigger-release-job");
    await runAgentRunTriggerReleaseJob({ runId: "run-source" }, "job-1");

    expect(reads).toBeGreaterThan(1);
    // No copy was created, and the schedule was not stamped as having fired.
    expect(store.createAgentRunPendingInput).not.toHaveBeenCalled();
    expect(trigger.markTriggerFiredInDb).not.toHaveBeenCalled();
  });

  it("and tears down the orphan scheduler a failed cancel (or an interleaved save) left behind", async () => {
    const removeJobScheduler = vi.fn(async () => undefined);
    bg.ensureBackgroundJobRuntime.mockResolvedValue({
      queue: { removeJobScheduler },
    } as never);
    let reads = 0;
    trigger.readRunTriggerByRunId.mockImplementation(async () => {
      reads += 1;
      return reads === 1
        ? makeRecurringTrigger()
        : { ...makeRecurringTrigger(), stoppedAt: new Date(), jobSchedulerId: "sched_orphan" };
    });

    const { runAgentRunTriggerReleaseJob } = await import("../trigger-release-job");
    await runAgentRunTriggerReleaseJob({ runId: "run-source" }, "job-1");

    expect(removeJobScheduler).toHaveBeenCalledWith("sched_orphan");
    expect(store.createAgentRunPendingInput).not.toHaveBeenCalled();
  });

  it("a teardown that itself fails does not turn a correct refusal into a throw", async () => {
    bg.ensureBackgroundJobRuntime.mockRejectedValueOnce(new Error("redis is down"));
    let reads = 0;
    trigger.readRunTriggerByRunId.mockImplementation(async () => {
      reads += 1;
      return reads === 1
        ? makeRecurringTrigger()
        : { ...makeRecurringTrigger(), stoppedAt: new Date(), jobSchedulerId: "sched_orphan" };
    });

    const { runAgentRunTriggerReleaseJob } = await import("../trigger-release-job");
    await expect(
      runAgentRunTriggerReleaseJob({ runId: "run-source" }, "job-1"),
    ).resolves.toBeUndefined();
    expect(store.createAgentRunPendingInput).not.toHaveBeenCalled();
  });
});

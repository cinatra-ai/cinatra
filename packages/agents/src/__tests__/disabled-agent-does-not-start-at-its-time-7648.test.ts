/**
 * A DISABLED OR UNINSTALLED AGENT DOES NOT START AT ITS TIME (cinatra#7648).
 *
 * The Run button and `agent_run` ask whether the agent may run. The job that
 * starts a run at its set time did not ask, so a schedule went on starting an
 * agent that somebody had taken away.
 *
 * REAL CODE: the save of a schedule, its registration in the queue, the release
 * job, the install gate and the audit function. DOUBLES: the stores, the install
 * records, the queue, the trigger claim and the audit's database pool, in memory.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const RUN = "run-7648";
const AGENT = "@example/made-up-agent";
const NEEDED = "@example/made-up-connector";

const state = vi.hoisted(() => ({
  run: {} as Record<string, unknown>,
  trigger: null as null | Record<string, unknown>,
  jobs: [] as Array<{ id: string; dueAt: number }>,
  schedulers: new Set<string>(),
  starts: [] as string[],
  copies: 0,
  installed: new Map<string, "active" | "archived">(),
  statusFails: false,
  /** Thrown once each, by the hand-over to the queue and by the move to `queued`. */
  enqueueFails: 0,
  releaseFails: 0,
  notConnected: false,
  audits: [] as Array<Record<string, unknown>>,
  auditRows: 0,
}));

vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readEffectiveStatusByPackageNames: async () => {
    if (state.statusFails) throw new Error("the install records cannot be read (test)");
    return new Map(state.installed);
  },
}));
vi.mock("@/lib/generated/extensions.server", () => ({
  STATIC_EXTENSION_MANIFEST: {
    "@example/made-up-agent": {
      packageName: "@example/made-up-agent", kind: "agent", version: "1.0.0", resolution: "guardedOptional",
      dependencies: [{ packageName: "@example/made-up-connector", kind: "connector", requirement: "required", edgeType: "runtime" }],
    },
    "@example/made-up-connector": {
      packageName: "@example/made-up-connector", kind: "connector", version: "1.0.0", resolution: "guardedOptional", dependencies: [],
    },
  },
}));
vi.mock("../store", async () => {
  const { RunTransitionError } = await import("../run-status");
  return {
    RunTransitionError,
    readAgentRunById: async () => ({ ...state.run }),
    readAgentTemplateById: async () => ({
      id: "template-1", orgId: "org-1", name: "Made-up agent", packageName: "@example/made-up-agent", packageVersion: "1.0.0", triggerMode: "full", gatedSteps: [],
    }),
    // As the store: a run that does not stand on `from` is not moved, and the caller is told so.
    transitionRunStatus: async (runId: string, from: AgentRunStatus, to: AgentRunStatus) => {
      if (runId !== state.run.id) return;
      if (state.run.status !== from) throw new RunTransitionError({ code: "stale_from_status", runId, from, to });
      if (to === "queued" && state.releaseFails > 0) {
        state.releaseFails -= 1;
        throw new Error("the database did not answer (test)");
      }
      state.run.status = to;
    },
    recordRunLifecycleMoment: async () => undefined,
    createAgentRunPendingInput: async (input: object) => ({ ...input, id: `copy-${++state.copies}`, status: "pending_input" }),
  };
});
vi.mock("../trigger-store", () => ({
  readRunTriggerByRunId: async () => (state.trigger ? { ...state.trigger } : null),
  createOrUpdateRunTrigger: async (input: { runId: string }) => {
    if (input.runId !== state.run.id) return;
    state.trigger = { releasedAt: null, stoppedAt: null, lastFiredAt: null, scheduledAt: null, cronExpression: null, ...state.trigger, ...input, updatedAt: new Date() };
  },
  deleteRunTriggerByRunId: async () => void (state.trigger = null),
  markTriggerReleasedInDb: async (runId: string) => {
    if (runId === state.run.id) Object.assign(state.trigger!, { releasedAt: new Date(), updatedAt: new Date() });
  },
  markTriggerFiredInDb: async () => undefined,
  stopRunTriggerInDb: async () => undefined,
}));
vi.mock("../trigger-claim", async (orig) => ({
  ...(await orig<typeof import("../trigger-claim")>()),
  withTriggerClaim: async (_runId: string, body: (live: unknown) => Promise<unknown>) => body(state.trigger ? { ...state.trigger } : null),
}));
vi.mock("@/lib/background-jobs", () => ({
  BACKGROUND_JOB_NAMES: { AGENT_RUN_TRIGGER_RELEASE: "release" },
  enqueueBackgroundJob: async (_name: string, _data: unknown, options: { delay?: number; jobId: string }) =>
    void state.jobs.push({ id: options.jobId, dueAt: Date.now() + (options.delay ?? 0) }),
  ensureBackgroundJobRuntime: async () => ({
    queue: {
      upsertJobScheduler: async (id: string) => void state.schedulers.add(id),
      removeJobScheduler: async (id: string) => state.schedulers.delete(id),
      getJob: async () => null,
    },
  }),
  getRedisConnection: async () => ({ set: async () => undefined, del: async () => undefined, exists: async () => 0 }),
}));
vi.mock("@/lib/agent-run-enqueue", () => ({
  enqueueAgentRun: async ({ runId }: { runId: string }) => {
    if (state.enqueueFails > 0) {
      state.enqueueFails -= 1;
      throw new Error("the queue did not answer (test)");
    }
    state.starts.push(runId === state.run.id ? "the run" : "a copy");
  },
  enqueueDepsForTemplate: () => ({}),
}));
vi.mock("@/lib/pm-integration-providers", () => ({
  readRunTriggerPmState: async () => ({ kind: "no-provider" }),
  syncRunTriggerPmTask: async () => undefined,
  deleteRunTriggerPmTask: async () => undefined,
}));
vi.mock("@/lib/agent-run-readiness", () => ({ 
  assertAgentRunReadyByPackage: async () => state.notConnected
    ? { code: "agent_run_needs_configuration", unconfiguredConnectors: [{ packageName: "@example/made-up-connector", displayName: "Made-up connector" }] }
    : null,
}));
vi.mock("@/lib/authz", async (orig) => {
  const real = await orig<typeof import("@/lib/authz")>();
  return {
    ...real,
    logAuditEvent: async (event: Parameters<typeof real.logAuditEvent>[0]) => {
      state.audits.push(event);
      await real.logAuditEvent(event);
    },
  };
});
vi.mock("@/lib/org-write/authority", async (orig) => ({
  ...(await orig<typeof import("@/lib/org-write/authority")>()),
  verifySessionAuthority: async () => ({}),
}));
vi.mock("@/lib/org-write/agent-run-authority-mint", () => ({ mintTriggerReleaseAuthority: () => ({}) }));
vi.mock("@/lib/org-write/dispatch-freeze", () => ({ readOrgArchivedAtForDispatch: async () => false }));
vi.mock("../recommendation-hold", () => ({ maybeHoldRunForRecommendation: async () => ({ held: false }) }));

import type { AgentRunStatus } from "../run-status";
import { runAgentRunTriggerReleaseJob } from "../trigger-release-job";
import { setRunTriggerForActor } from "../trigger-service";

type Change = Omit<Parameters<typeof setRunTriggerForActor>[1], "runId">;
const save = (change: Change) => setRunTriggerForActor({ userId: "user-1", source: "ui" }, { runId: RUN, ...change });
const daily: Change = { triggerType: "recurring", cronExpression: "0 10 * * *", timezone: "UTC" };
const once = (time: string): Change => ({ triggerType: "scheduled", scheduledAt: time, timezone: "UTC" });

/** The queue delivers the start of the daily schedule on this day. */
async function theDailyTimeComes(day: string): Promise<void> {
  const at = Date.parse(`${day}T10:00:00.000Z`);
  vi.setSystemTime(at);
  expect(state.schedulers.size).toBe(1);
  await runAgentRunTriggerReleaseJob({ runId: RUN }, `repeat:${[...state.schedulers][0]}:${at}`);
}
/** The queue delivers the one job that waits for a set time. */
async function theSetTimeComes(): Promise<void> {
  expect(state.jobs).toHaveLength(1);
  const job = state.jobs.pop()!;
  vi.setSystemTime(job.dueAt);
  await runAgentRunTriggerReleaseJob({ runId: RUN }, job.id);
}

/** The pool the real audit function writes to. */
const auditPool = {
  query: async (query: { text: string }) => {
    if (/insert into .*audit_events/.test(query.text)) state.auditRows += 1;
    return { rows: [], rowCount: 0 };
  },
};

beforeEach(() => {
  (globalThis as { __cinatraAuditPool?: unknown }).__cinatraAuditPool = auditPool;
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-12T08:00:00.000Z") });
  for (const level of ["log", "info", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
  Object.assign(state, {
    run: { id: RUN, templateId: "template-1", status: "pending_trigger", lifecycleMoment: "schedule", startedAt: null, runBy: "user-1", orgId: "org-1", inputParams: {} },
    trigger: null, jobs: [], schedulers: new Set(), starts: [], copies: 0, statusFails: false, enqueueFails: 0, releaseFails: 0, notConnected: false, audits: [], auditRows: 0,
    installed: new Map([[AGENT, "active"], [NEEDED, "active"]]),
  });
});
afterEach(() => {
  delete (globalThis as { __cinatraAuditPool?: unknown }).__cinatraAuditPool;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const TAKEN_AWAY: Array<[string, () => void]> = [
  ["disabled or uninstalled", () => void state.installed.set(AGENT, "archived")],
  ["not installed", () => void state.installed.delete(AGENT)],
  ["without an extension it needs", () => void state.installed.set(NEEDED, "archived")],
];

describe.each(TAKEN_AWAY)("the agent is %s when the time comes", (_what, takeAway) => {
  it("a repeated schedule starts no copy, and starts one again once the agent can run -7648", async () => {
    expect(await save(daily)).toMatchObject({ ok: true });
    takeAway();
    await theDailyTimeComes("2027-01-12");
    expect([state.starts, state.copies]).toEqual([[], 0]);
    expect(state.audits).toEqual([
      expect.objectContaining({ decision: "denied", runId: RUN, metadata: expect.objectContaining({ reason: "agent-not-runnable" }) }),
    ]);

    state.installed.set(AGENT, "active").set(NEEDED, "active");
    await theDailyTimeComes("2027-01-13");
    expect(state.starts).toEqual(["a copy"]);
  });

  it("a one-off does not start, keeps waiting, and takes a new time -7648", async () => {
    expect(await save(once("2027-01-12T10:00"))).toMatchObject({ ok: true });
    takeAway();
    await theSetTimeComes();
    expect([state.starts, state.run.status, state.trigger!.releasedAt]).toEqual([[], "armed", null]);

    state.installed.set(AGENT, "active").set(NEEDED, "active");
    expect(await save(once("2027-01-12T12:00"))).toMatchObject({ ok: true });
    await theSetTimeComes();
    expect([state.starts, state.run.status]).toEqual([["the run"], "queued"]);
  });
});

it("each of two refused starts of one owner within a minute is written to the audit log -7648", async () => {
  expect(await save(daily)).toMatchObject({ ok: true });
  state.installed.set(AGENT, "archived");
  await theDailyTimeComes("2027-01-12");
  const again = Date.now() + 30_000;
  vi.setSystemTime(again);
  await runAgentRunTriggerReleaseJob({ runId: RUN }, `repeat:${[...state.schedulers][0]}:${again}`);
  await new Promise((done) => setTimeout(done, 20));
  expect([state.audits.length, state.auditRows]).toEqual([2, 2]);
});

// The first attempt opened the gate of the one-off and then failed. From there its time takes no change any more, so a
// retry that refused the start would leave the run waiting for good.
describe.each([
  ["the hand-over to the queue", () => void (state.enqueueFails = 1)],
  ["the move to queued", () => void (state.releaseFails = 1)],
])("a one-off whose first attempt failed at %s", (_what, failOnce) => {
  it.each(TAKEN_AWAY)("is started by its retry, also when the agent is %s and a connection is gone in between -7648", async (_what, takeAway) => {
    expect(await save(once("2027-01-12T10:00"))).toMatchObject({ ok: true });
    failOnce();
    const job = state.jobs[0]!;
    vi.setSystemTime(job.dueAt);
    await expect(runAgentRunTriggerReleaseJob({ runId: RUN }, job.id)).rejects.toThrow("did not answer");
    expect(state.starts).toEqual([]);
    expect(await save(once("2027-01-12T12:00"))).toMatchObject({ ok: false });

    takeAway();
    state.notConnected = true;
    await runAgentRunTriggerReleaseJob({ runId: RUN }, job.id);
    expect([state.starts, state.run.status, state.audits]).toEqual([["the run"], "queued", []]);
  });
});

/** Both kinds of schedule start. */
async function bothStart(): Promise<void> {
  expect(await save(daily)).toMatchObject({ ok: true });
  await theDailyTimeComes("2027-01-12");
  expect(state.starts).toEqual(["a copy"]);

  Object.assign(state, { trigger: null, starts: [] });
  state.run.status = "pending_trigger";
  expect(await save(once("2027-01-12T12:00"))).toMatchObject({ ok: true });
  await theSetTimeComes();
  expect(state.starts).toEqual(["the run"]);
}

describe("the start goes on", () => {
  // red-first-pin: the start goes on when the install records cannot be read -7648
  it("when the install records cannot be read -7648", async () => {
    state.statusFails = true;
    await bothStart();
  });

  // red-first-pin: the start goes on when the agent is not in the catalog and has no install record -7648
  it("when the agent is not in the catalog and has no install record -7648", async () => {
    const { STATIC_EXTENSION_MANIFEST } = await import("@/lib/generated/extensions.server");
    const catalog = STATIC_EXTENSION_MANIFEST as unknown as Record<string, unknown>;
    const entry = catalog[AGENT];
    delete catalog[AGENT];
    state.installed.delete(AGENT);
    try {
      await bothStart();
    } finally {
      catalog[AGENT] = entry;
    }
  });
});

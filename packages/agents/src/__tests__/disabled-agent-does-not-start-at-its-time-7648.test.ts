/**
 * A DISABLED OR UNINSTALLED AGENT DOES NOT START AT ITS TIME (cinatra#7648).
 *
 * REAL CODE: the save of a schedule, its registration in the queue, the release
 * job, the start of a copy, the install gate and the audit function. DOUBLES: the
 * stores, the install records, the queue, the trigger claim and the audit's
 * database pool, in memory.
 *
 * Every run and every schedule of the store stands under its own id, a copy too.
 * An id the store does not hold is refused, and so is a move from another status.
 * The queue takes a run only when the store holds it as `queued`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
const RUN = "run-7648";
const AGENT = "@example/made-up-agent";
const NEEDED = "@example/made-up-connector";

const state = vi.hoisted(() => ({
  runs: new Map<string, Record<string, unknown>>(),
  triggers: new Map<string, Record<string, unknown>>(),
  jobs: [] as Array<{ id: string; dueAt: number }>,
  schedulers: new Set<string>(),
  /** The runs handed to the queue, by id. */
  starts: [] as string[],
  installed: new Map<string, "active" | "archived">(),
  recordsFail: false,
  /** Each named step fails once. */
  failOnce: new Set<string>(),
  notConnected: false,
  audits: [] as Array<Record<string, unknown>>,
  auditRows: 0,
}));
const held = vi.hoisted(() => (rows: Map<string, Record<string, unknown>>, id: string) => {
  const row = rows.get(id);
  if (!row) throw new Error(`the store holds nothing under "${id}" (test)`);
  return row;
});
const step = vi.hoisted(() => (name: string) => {
  if (state.failOnce.delete(name)) throw new Error(`"${name}" did not answer (test)`);
});

vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readEffectiveStatusByPackageNames: async () => {
    if (state.recordsFail) throw new Error("the install records cannot be read (test)");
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
    readAgentRunById: async (runId: string) => (state.runs.has(runId) ? { ...state.runs.get(runId) } : null),
    readAgentTemplateById: async (id: string) => {
      step("the read of the agent");
      if (id !== "template-1") throw new Error(`the store holds no agent under "${id}" (test)`);
      return { id: "template-1", orgId: "org-1", name: "Made-up agent", packageName: "@example/made-up-agent", packageVersion: "1.0.0", triggerMode: "full", gatedSteps: [] };
    },
    transitionRunStatus: async (runId: string, from: AgentRunStatus, to: AgentRunStatus) => {
      const run = held(state.runs, runId);
      if (run.status !== from) throw new RunTransitionError({ code: "stale_from_status", runId, from, to });
      if (to === "queued") step("the move to queued");
      run.status = to;
    },
    recordRunLifecycleMoment: async () => undefined,
    createAgentRunPendingInput: async (input: object) => {
      const copy = { ...input, id: `copy-${state.runs.size}`, status: "pending_input" };
      state.runs.set(copy.id, copy);
      return { ...copy };
    },
  };
});
vi.mock("../trigger-store", () => ({
  readRunTriggerByRunId: async (runId: string) => (state.triggers.has(runId) ? { ...state.triggers.get(runId) } : null),
  createOrUpdateRunTrigger: async (input: { runId: string }) => {
    held(state.runs, input.runId);
    state.triggers.set(input.runId, { releasedAt: null, stoppedAt: null, lastFiredAt: null, scheduledAt: null, cronExpression: null, ...state.triggers.get(input.runId), ...input, updatedAt: new Date() });
  },
  deleteRunTriggerByRunId: async (runId: string) => void state.triggers.delete(runId),
  markTriggerReleasedInDb: async (runId: string) => void Object.assign(held(state.triggers, runId), { releasedAt: new Date(), updatedAt: new Date() }),
  markTriggerFiredInDb: async (runId: string) => void Object.assign(held(state.triggers, runId), { lastFiredAt: new Date() }),
  stopRunTriggerInDb: async () => undefined,
}));
vi.mock("../trigger-claim", async (orig) => ({
  ...(await orig<typeof import("../trigger-claim")>()),
  withTriggerClaim: async (runId: string, body: (live: unknown) => Promise<unknown>) => body(state.triggers.has(runId) ? { ...state.triggers.get(runId) } : null),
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
    step("the queue");
    if (held(state.runs, runId).status !== "queued") throw new Error(`"${runId}" is not queued (test)`);
    state.starts.push(runId);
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
const DAILY: Change = { triggerType: "recurring", cronExpression: "0 10 * * *", timezone: "UTC" };
const once = (time: string): Change => ({ triggerType: "scheduled", scheduledAt: time, timezone: "UTC" });
const ONCE = once("2027-01-12T10:00");
const TEN = "2027-01-12T10:00:00.000Z";

/** The queue delivers the job of the saved schedule at this time. Every attempt of one job has the same id. */
async function theTimeComes(time: string): Promise<void> {
  const now = Date.parse(time);
  vi.setSystemTime(now);
  const [scheduler] = state.schedulers;
  const id = scheduler ? `repeat:${scheduler}:${now}` : state.jobs.find((job) => job.dueAt === now)!.id;
  await runAgentRunTriggerReleaseJob({ runId: RUN }, id);
}
/** What stands: each run with its status, and the runs handed to the queue. */
const outcome = () => ({ runs: Object.fromEntries([...state.runs].map(([id, run]) => [id, run.status])), starts: [...state.starts] });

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
  const run: Row = { id: RUN, templateId: "template-1", status: "pending_trigger", lifecycleMoment: "schedule", startedAt: null, runBy: "user-1", orgId: "org-1", inputParams: {} };
  Object.assign(state, {
    runs: new Map([[RUN, run]]), triggers: new Map(), jobs: [], schedulers: new Set(), starts: [], failOnce: new Set(),
    recordsFail: false, notConnected: false, audits: [], auditRows: 0,
    installed: new Map([[AGENT, "active"], [NEEDED, "active"]]),
  });
});
afterEach(() => {
  delete (globalThis as { __cinatraAuditPool?: unknown }).__cinatraAuditPool;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const REFUSED = expect.objectContaining({ decision: "denied", runId: RUN, metadata: expect.objectContaining({ reason: "agent-not-runnable" }) });
const SCHEDULES: Array<[string, Change, string]> = [["repeated schedule", DAILY, "copy-1"], ["one-off", ONCE, RUN]];

describe.each<[string, () => void]>([
  ["disabled or uninstalled", () => void state.installed.set(AGENT, "archived")],
  ["not installed", () => void state.installed.delete(AGENT)],
  ["without an extension it needs", () => void state.installed.set(NEEDED, "archived")],
])("the agent is %s when the time comes", (_what, takeAway) => {
  it("a repeated schedule starts no copy, and starts one again once the agent can run -7648", async () => {
    expect(await save(DAILY)).toMatchObject({ ok: true });
    const before = outcome();
    takeAway();
    await theTimeComes(TEN);
    expect(outcome()).toEqual(before);
    expect(state.audits).toEqual([REFUSED]);

    state.installed.set(AGENT, "active").set(NEEDED, "active");
    await theTimeComes("2027-01-13T10:00:00.000Z");
    expect(outcome()).toEqual({ runs: { ...before.runs, "copy-1": "queued" }, starts: ["copy-1"] });
  });

  it("a one-off does not start, keeps waiting, and takes a new time -7648", async () => {
    expect(await save(ONCE)).toMatchObject({ ok: true });
    takeAway();
    await theTimeComes(TEN);
    expect(outcome()).toEqual({ runs: { [RUN]: "armed" }, starts: [] });
    expect(state.triggers.get(RUN)!.releasedAt).toBeNull();
    expect(state.audits).toEqual([REFUSED]);

    state.installed.set(AGENT, "active").set(NEEDED, "active");
    expect(await save(once("2027-01-12T12:00"))).toMatchObject({ ok: true });
    await theTimeComes("2027-01-12T12:00:00.000Z");
    expect(outcome()).toEqual({ runs: { [RUN]: "queued" }, starts: [RUN] });
  });
});

describe.each(SCHEDULES)("the agent of a %s cannot be read at its time", (_kind, schedule, started) => {
  it("the attempt fails and starts nothing, and the retry refuses a disabled agent -7648", async () => {
    expect(await save(schedule)).toMatchObject({ ok: true });
    const before = outcome();
    state.installed.set(AGENT, "archived");
    state.failOnce.add("the read of the agent");
    await expect(theTimeComes(TEN)).rejects.toThrow("did not answer");
    await theTimeComes(TEN);
    expect(outcome()).toEqual(before);
    expect(state.audits).toEqual([REFUSED]);
  });

  it("the attempt fails and starts nothing, and the retry starts an agent that can run -7648", async () => {
    expect(await save(schedule)).toMatchObject({ ok: true });
    const before = outcome();
    state.failOnce.add("the read of the agent");
    await expect(theTimeComes(TEN)).rejects.toThrow("did not answer");
    expect(outcome()).toEqual(before);
    await theTimeComes(TEN);
    expect(outcome()).toEqual({ runs: { ...before.runs, [started]: "queued" }, starts: [started] });
  });
});

it("each of two refused starts of one owner within a minute is written to the audit log -7648", async () => {
  expect(await save(DAILY)).toMatchObject({ ok: true });
  state.installed.set(AGENT, "archived");
  await theTimeComes(TEN);
  await theTimeComes("2027-01-12T10:00:30.000Z");
  await vi.waitFor(() => expect(state.auditRows).toBe(2));
});

// The first attempt opened the gate of the one-off and then failed. From there its time takes no change any more, so a
// retry that refused the start would leave the run waiting for good.
it.each(["the queue", "the move to queued"])("a one-off whose first attempt failed at %s is started by its retry, also when the agent and a connection are gone in between -7648", async (point) => {
  expect(await save(ONCE)).toMatchObject({ ok: true });
  state.failOnce.add(point);
  await expect(theTimeComes(TEN)).rejects.toThrow("did not answer");
  expect(state.starts).toEqual([]);
  expect(await save(once("2027-01-12T12:00"))).toMatchObject({ ok: false });

  state.installed.set(AGENT, "archived");
  state.notConnected = true;
  await theTimeComes(TEN);
  expect(outcome()).toEqual({ runs: { [RUN]: "queued" }, starts: [RUN] });
  expect(state.audits).toEqual([]);
});

// red-first-pin: a repeated schedule starts nothing while a connection of its agent is missing -7648
// red-first-pin: a one-off starts nothing while a connection of its agent is missing -7648
it.each(SCHEDULES)("a %s starts nothing while a connection of its agent is missing -7648", async (_kind, schedule) => {
  expect(await save(schedule)).toMatchObject({ ok: true });
  const before = outcome();
  state.notConnected = true;
  await theTimeComes(TEN);
  expect(outcome()).toEqual(before);
  expect(state.audits).toEqual([
    expect.objectContaining({ decision: "denied", runId: RUN, metadata: { via: "trigger-fire", reason: "agent_run_needs_configuration", connectors: [NEEDED] } }),
  ]);
});

describe.each(SCHEDULES)("a %s starts", (_kind, schedule, started) => {
  const starts = async () => {
    expect(await save(schedule)).toMatchObject({ ok: true });
    const before = outcome();
    await theTimeComes(TEN);
    expect(outcome()).toEqual({ runs: { ...before.runs, [started]: "queued" }, starts: [started] });
  };

  // red-first-pin: a repeated schedule starts when the install records cannot be read -7648
  // red-first-pin: a one-off starts when the install records cannot be read -7648
  it("when the install records cannot be read -7648", async () => {
    state.recordsFail = true;
    await starts();
  });

  // red-first-pin: a repeated schedule starts when the agent is not in the catalog and has no install record -7648
  // red-first-pin: a one-off starts when the agent is not in the catalog and has no install record -7648
  it("when the agent is not in the catalog and has no install record -7648", async () => {
    const { STATIC_EXTENSION_MANIFEST } = await import("@/lib/generated/extensions.server");
    const catalog = STATIC_EXTENSION_MANIFEST as unknown as Record<string, unknown>;
    const entry = catalog[AGENT];
    delete catalog[AGENT];
    state.installed.delete(AGENT);
    try {
      await starts();
    } finally {
      catalog[AGENT] = entry;
    }
  });
});

/**
 * A ONE-OFF MOVED IN THE PROJECT TOOL STARTS AT ITS NEW TIME (cinatra#7649).
 *
 * The release job stored the new time and made no job for it, so the run waited
 * for a start that never came.
 *
 * REAL CODE: the save of a schedule, its registration in the queue and the
 * release job. DOUBLES: the stores, the project tool, the queue and the trigger
 * claim, in memory. The queue keeps a finished job, and drops a second one of an
 * id it holds, as the real one does.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const RUN = "run-7649";

const state = vi.hoisted(() => ({
  run: {} as Record<string, unknown>,
  trigger: null as null | Record<string, unknown>,
  jobs: [] as Array<{ id: string; dueAt: number; done?: true }>,
  starts: [] as string[],
  /** What the project tool answers about the task. */
  task: (() => ({ kind: "present" })) as () => unknown,
  queueFails: false,
  /** The next write of the row fails: before it lands, or after. */
  writeFails: null as null | "before" | "after",
}));

vi.mock("../store", async () => {
  const { RunTransitionError } = await import("../run-status");
  return {
    RunTransitionError,
    readAgentRunById: async () => ({ ...state.run }),
    readAgentTemplateById: async () => ({
      id: "template-1", orgId: "org-1", name: "Made-up agent", packageName: "@example/made-up-agent", packageVersion: "1.0.0", triggerMode: "full", gatedSteps: [],
    }),
    transitionRunStatus: async (runId: string, from: string, to: string) => {
      // As the real one refuses a run that is under way already.
      if (runId === state.run.id && state.run.status === "running") {
        throw new RunTransitionError({ code: "stale_from_status", runId, from: from as never, to: to as never });
      }
      if (runId === state.run.id) state.run.status = to;
    },
    recordRunLifecycleMoment: async () => undefined,
  };
});
vi.mock("../trigger-store", () => ({
  readRunTriggerByRunId: async () => (state.trigger ? { ...state.trigger } : null),
  createOrUpdateRunTrigger: async (input: { runId: string }) => {
    const fails = state.writeFails;
    state.writeFails = null;
    if (fails === "before") throw new Error("the row was not written (test)");
    state.trigger = { releasedAt: null, stoppedAt: null, lastFiredAt: null, scheduledAt: null, cronExpression: null, ...state.trigger, ...input, updatedAt: new Date() };
    if (fails === "after") throw new Error("the row was written and the answer was lost (test)");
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
  enqueueBackgroundJob: async (_name: string, _data: unknown, options: { delay?: number; jobId: string }) => {
    if (state.queueFails) throw new Error("the queue does not answer (test)");
    if (!state.jobs.some((job) => job.id === options.jobId)) state.jobs.push({ id: options.jobId, dueAt: Date.now() + (options.delay ?? 0) });
  },
  ensureBackgroundJobRuntime: async () => ({
    queue: {
      getJob: async (id: string) => {
        const job = state.jobs.find((held) => held.id === id);
        return job ? { remove: async () => void state.jobs.splice(state.jobs.indexOf(job), 1) } : null;
      },
    },
  }),
  getRedisConnection: async () => ({ set: async () => undefined, del: async () => undefined, exists: async () => 0 }),
}));
vi.mock("@/lib/agent-run-enqueue", () => ({
  enqueueAgentRun: async ({ runId }: { runId: string }) => void state.starts.push(`${runId} ${new Date().toISOString()}`),
  enqueueDepsForTemplate: () => ({}),
}));
vi.mock("@/lib/pm-integration-providers", () => ({
  readRunTriggerPmState: async () => state.task(),
  syncRunTriggerPmTask: async () => undefined,
  deleteRunTriggerPmTask: async () => undefined,
}));
vi.mock("@/lib/agent-run-readiness", () => ({ assertAgentRunReadyByPackage: async () => null }));
vi.mock("@/lib/authz", async (orig) => ({ ...(await orig<typeof import("@/lib/authz")>()), logAuditEvent: async () => undefined }));
vi.mock("@/lib/org-write/authority", async (orig) => ({
  ...(await orig<typeof import("@/lib/org-write/authority")>()),
  verifySessionAuthority: async () => ({}),
}));
vi.mock("@/lib/org-write/agent-run-authority-mint", () => ({ mintTriggerReleaseAuthority: () => ({}) }));
vi.mock("@/lib/org-write/dispatch-freeze", () => ({ readOrgArchivedAtForDispatch: async () => false }));
vi.mock("../recommendation-hold", () => ({ maybeHoldRunForRecommendation: async () => ({ held: false }) }));

import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server/request-context";
import { runAgentRunTriggerReleaseJob } from "../trigger-release-job";
import { setRunTriggerForActor } from "../trigger-service";

const save = (time: string) =>
  setRunTriggerForActor({ userId: "user-1", source: "ui" }, { runId: RUN, triggerType: "scheduled", scheduledAt: time, timezone: "UTC" });

/** Lets the time run and delivers each job of the queue when it is due. */
async function clockTo(until: string): Promise<void> {
  for (;;) {
    const job = state.jobs.filter((held) => !held.done && held.dueAt <= Date.parse(until)).sort((a, b) => a.dueAt - b.dueAt)[0];
    if (!job) break;
    if (job.dueAt > Date.now()) vi.setSystemTime(job.dueAt);
    job.done = true;
    await runAgentRunTriggerReleaseJob({ runId: RUN }, job.id);
  }
  vi.setSystemTime(Date.parse(until));
}
const waiting = () => state.jobs.filter((job) => !job.done);

const OLD_TIME = "2027-01-12T10:00:00.000Z";
const NEW_TIME = "2027-01-12T14:00:00.000Z";
const NEXT_DAY = "2027-01-13T10:00:00.000Z";
/** The project tool says the new time until the row carries it, as the real reading does. */
const moved = () =>
  (state.trigger!.scheduledAt as Date).toISOString() === NEW_TIME ? { kind: "present" } : { kind: "rescheduled", scheduledAt: NEW_TIME, cronExpression: null };

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-12T08:00:00.000Z") });
  for (const level of ["log", "info", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
  Object.assign(state, {
    run: { id: RUN, templateId: "template-1", status: "pending_trigger", lifecycleMoment: "schedule", startedAt: null, runBy: "user-1", orgId: "org-1", inputParams: {} },
    trigger: null, jobs: [], starts: [], task: moved, queueFails: false, writeFails: null,
  });
  expect(await save("2027-01-12T10:00")).toMatchObject({ ok: true });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("a one-off whose task was moved to a later time in the project tool", () => {
  it("does not start at the old time, has one job that its row names, and starts at the new time -7649", async () => {
    await clockTo(OLD_TIME);
    expect([state.starts, state.run.status]).toEqual([[], "armed"]);
    expect(waiting()).toEqual([{ id: state.trigger!.jobSchedulerId, dueAt: Date.parse(NEW_TIME) }]);
    await clockTo(NEXT_DAY);
    expect([state.starts, state.run.status]).toEqual([[`${RUN} ${NEW_TIME}`], "queued"]);
  });

  it("is moved a second time and starts at the last one -7649", async () => {
    await clockTo(OLD_TIME);
    const last = "2027-01-12T18:00:00.000Z";
    state.task = () => ((state.trigger!.scheduledAt as Date).toISOString() === last ? { kind: "present" } : { kind: "rescheduled", scheduledAt: last, cronExpression: null });
    await clockTo(NEXT_DAY);
    expect(state.starts).toEqual([`${RUN} ${last}`]);
  });

  // red-first-pin: a one-off whose task was moved to a later time in the project tool a change made here while the project tool answers stays in force -7649
  it("a change made here while the project tool answers stays in force -7649", async () => {
    let changed = false;
    state.task = async () => {
      if (changed) return { kind: "present" };
      changed = true;
      expect(await save("2027-01-12T12:00")).toMatchObject({ ok: true });
      return { kind: "rescheduled", scheduledAt: NEW_TIME, cronExpression: null };
    };
    await clockTo(NEXT_DAY);
    expect(state.starts).toEqual([`${RUN} 2027-01-12T12:00:00.000Z`]);
  });

  it("the queue does not take the new job: the run starts at the old time -7649", async () => {
    state.queueFails = true;
    await clockTo(NEXT_DAY);
    expect(state.starts).toEqual([`${RUN} ${OLD_TIME}`]);
  });

  // red-first-pin: a one-off whose task was moved to a later time in the project tool the row is not written: the run starts at the old time, once -7649
  it("the row is not written: the run starts at the old time, once -7649", async () => {
    state.writeFails = "before";
    await clockTo(NEXT_DAY);
    expect(state.starts).toEqual([`${RUN} ${OLD_TIME}`]);
  });

  it("the row is written and the answer is lost: the run starts at the new time, once -7649", async () => {
    state.writeFails = "after";
    await clockTo(NEXT_DAY);
    expect(state.starts).toEqual([`${RUN} ${NEW_TIME}`]);
  });
});

// red-first-pin: a one-off whose task is paused at its time keeps waiting and takes a new time -7649
it("a one-off whose task is paused at its time keeps waiting and takes a new time -7649", async () => {
  state.task = () => ({ kind: "paused" });
  await clockTo(OLD_TIME);
  expect([state.starts, state.run.status, waiting()]).toEqual([[], "armed", []]);
  state.task = () => ({ kind: "present" });
  expect(await save("2027-01-12T12:00")).toMatchObject({ ok: true });
  await clockTo(NEXT_DAY);
  expect(state.starts).toEqual([`${RUN} 2027-01-12T12:00:00.000Z`]);
});

describe("a one-off that has started its run, when its release job comes once more", () => {
  it.each([
    ["deleted", () => ({ kind: "deleted" })],
    ["rescheduled", () => ({ kind: "rescheduled", scheduledAt: NEXT_DAY, cronExpression: null })],
  ])("keeps its released row, also when the task was %s in the project tool -7169", async (_name, task) => {
    state.task = () => ({ kind: "present" });
    await clockTo(OLD_TIME);
    const released = state.trigger!.releasedAt;
    expect(released).toBeInstanceOf(Date);
    state.run.status = "running";
    state.task = task;
    await runAgentRunTriggerReleaseJob({ runId: RUN }, state.jobs[0]!.id);
    expect([state.trigger?.releasedAt, state.run.status, waiting()]).toEqual([released, "running", []]);
    expect(state.starts).toEqual([`${RUN} ${OLD_TIME}`]);
  });
});

describe("a run on a schedule that is started at once", () => {
  const chat = { delegatedActor: { delegation: "chat", userId: "user-1" }, userIsCaller: true };
  it.each([
    ["by its person in the app", { userId: "user-1", source: "ui" }, undefined, true],
    ["by its person in a chat", { userId: "user-1", source: "agent" }, chat, true],
    ["by an administrator in the app", { userId: "admin-2", role: "admin", source: "ui" }, undefined, false],
    ["by an outside client of its person", { userId: "user-1", source: "mcp" }, { userIsCaller: true }, false],
    ["by another run of its person", { userId: "user-1", source: "agent" }, { ...chat, runId: "run-other" }, false],
    ["by a chat token whose caller is not the person", { userId: "user-1", source: "agent" }, { ...chat, userIsCaller: false }, false],
  ])("is read as its person's own start only when they make it: %s -7169", async (_name, actor, frame, own) => {
    const start = () => setRunTriggerForActor(actor, { runId: RUN, triggerType: "immediate" });
    const result = frame ? await mcpRequestContextStorage.run(frame as never, start) : await start();
    expect(result).toMatchObject({ ok: true });
    expect([state.trigger?.triggerType, state.trigger?.scheduledAt ?? null]).toEqual(["immediate", own ? null : new Date(OLD_TIME)]);
  });

  const person = { userId: "user-1", source: "ui" };
  const other = { userId: "admin-2", role: "admin", source: "ui" };
  it.each([
    ["queued", "somebody else, then the person", other, person, new Date(OLD_TIME)],
    ["queued", "the person, then somebody else", person, other, null],
    ["pending_input", "somebody else, then the person", other, person, new Date(OLD_TIME)],
    ["pending_input", "the person, then somebody else", person, other, null],
  ])("keeps what the first start said, the run %s: %s -7169", async (status, _name, first, second, time) => {
    expect(await setRunTriggerForActor(first, { runId: RUN, triggerType: "immediate" })).toMatchObject({ ok: true });
    state.run.status = status;
    expect(await setRunTriggerForActor(second, { runId: RUN, triggerType: "immediate" })).toMatchObject({ ok: true });
    expect(state.trigger?.scheduledAt ?? null).toEqual(time);
  });
});

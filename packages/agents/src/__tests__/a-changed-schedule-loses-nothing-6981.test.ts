/**
 * A CHANGE OF A SCHEDULE LOSES NOTHING (cinatra#6981).
 *
 * The defects: a change took the old job away before it had the new one, so a failure in
 * between left a run that waits with nothing to start it; and a new time was accepted for
 * runs that a time does not start.
 *
 * Every case ends at the start of the run, not at the stored row: the clock goes on, the
 * queue delivers what it holds, and the run is `queued` or it is not.
 *
 * REAL CODE: `setRunTriggerForActor`, the queue registration and the release job, up to
 * the enqueue of the run. DOUBLES: the stores, the queue and the trigger claim, in memory.
 * The claim lets one caller in at a time. The status moves along the real table of legal
 * moves. The queue does what the real one does with a job of an id it holds: it keeps a
 * finished one, and drops a second one of the same id.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Point =
  | "read the run" | "register" | "settle" | "write the row" | "read the row" | "remove the job"
  | "open the gate" | "queue the run" | "put the run back" | "enqueue the run";
type Fault = { at: Point; landed?: boolean; error?: Error; times?: number };
const state = vi.hoisted(() => ({
  run: {} as Record<string, unknown>,
  gatedSteps: [] as unknown[],
  trigger: null as null | Record<string, unknown>,
  jobs: [] as Array<{ id: string; dueAt: number; done?: true }>,
  schedulers: new Map<string, string>(),
  starts: [] as string[],
  copies: 0,
  held: false,
  flag: false,
  faults: [] as Array<{ at: string; landed?: boolean; error?: Error; times?: number }>,
  before: {} as Record<string, undefined | (() => unknown)>,
  claim: Promise.resolve() as Promise<unknown>,
  claimUnavailable: 0,
}));
const at = vi.hoisted(() => async <T>(point: string, act: () => T | Promise<T>): Promise<T> => {
  const hook = state.before[point];
  delete state.before[point];
  await hook?.();
  const fault = state.faults.find((f) => f.at === point && (f.times ?? 1) > 0);
  if (!fault) return act();
  fault.times = (fault.times ?? 1) - 1;
  if (fault.landed) await act();
  throw fault.error ?? new Error(`"${point}" failed (test)`);
});

vi.mock("../store", async () => {
  const { RunTransitionError, __LEGAL_TRANSITIONS__ } = await import("../run-status");
  return {
    RunTransitionError,
    readAgentRunById: async () => at("read the run", () => ({ ...state.run })),
    readAgentTemplateById: async () => ({ id: "template-1", orgId: "org-1", name: "Made-up agent", packageName: "@example/made-up-agent", triggerMode: "full", gatedSteps: state.gatedSteps }),
    transitionRunStatus: async (runId: string, from: string, to: string) => {
      if (runId !== state.run.id) return;
      await at(to === "queued" ? "queue the run" : from === "queued" ? "put the run back" : "settle", () => {
        const refuse = (code: string) => new RunTransitionError({ code, runId, from, to } as never);
        if (!__LEGAL_TRANSITIONS__.has(`${from}->${to}`)) throw refuse("illegal_transition");
        if (state.run.status !== from) throw refuse("stale_from_status");
        state.run.status = to;
      });
    },
    recordRunLifecycleMoment: async () => undefined,
    createAgentRunPendingInput: async (input: object) => ({ ...input, id: `copy-${++state.copies}`, status: "pending_input" }),
  };
});
vi.mock("../trigger-store", () => {
  const ofTheRun = (runId: string) => runId === state.run.id;
  return {
    readRunTriggerByRunId: async () => at("read the row", () => (state.trigger ? { ...state.trigger } : null)),
    // The real upsert: a write that names no release stamp leaves it as it is.
    createOrUpdateRunTrigger: async (input: { runId: string }) => {
      if (!ofTheRun(input.runId)) return;
      await at("write the row", () => {
        state.trigger = { releasedAt: null, stoppedAt: null, lastFiredAt: null, scheduledAt: null, cronExpression: null, ...state.trigger, ...input, updatedAt: new Date() };
      });
    },
    deleteRunTriggerByRunId: async () => void (state.trigger = null),
    markTriggerReleasedInDb: async (runId: string) => {
      if (ofTheRun(runId)) Object.assign(state.trigger!, { releasedAt: new Date(), updatedAt: new Date() });
    },
    markTriggerFiredInDb: async () => undefined,
    stopRunTriggerInDb: async () => undefined,
  };
});
vi.mock("../trigger-claim", async (orig) => {
  const actual = await orig<typeof import("../trigger-claim")>();
  return {
    ...actual,
    withTriggerClaim: async (runId: string, body: (live: unknown) => Promise<unknown>) => {
      if (state.claimUnavailable > 0) {
        state.claimUnavailable -= 1;
        throw new actual.TriggerClaimUnavailableError(runId);
      }
      const mine = state.claim.catch(() => undefined).then(() => body(state.trigger ? { ...state.trigger } : null));
      state.claim = mine;
      return mine;
    },
  };
});
vi.mock("@/lib/background-jobs", () => ({
  BACKGROUND_JOB_NAMES: { AGENT_RUN_TRIGGER_RELEASE: "release" },
  enqueueBackgroundJob: async (_name: string, _data: unknown, options: { delay?: number; jobId: string }) =>
    at("register", () => {
      if (!state.jobs.some((job) => job.id === options.jobId)) state.jobs.push({ id: options.jobId, dueAt: Date.now() + (options.delay ?? 0) });
    }),
  ensureBackgroundJobRuntime: async () => ({
    queue: {
      upsertJobScheduler: async (id: string, repeat: { pattern: string }) => at("register", () => {
        state.schedulers.set(id, repeat.pattern);
        return { id };
      }),
      removeJobScheduler: async (id: string) => at("remove the job", () => state.schedulers.delete(id)),
      getJob: async (id: string) => {
        const job = state.jobs.find((held) => held.id === id);
        return job ? { remove: async () => at("remove the job", () => void state.jobs.splice(state.jobs.indexOf(job), 1)) } : null;
      },
    },
  }),
  getRedisConnection: async () => ({
    set: async () => at("open the gate", () => void (state.flag = true)),
    del: async () => void (state.flag = false),
    exists: async () => (state.flag ? 1 : 0),
  }),
}));
vi.mock("@/lib/agent-run-enqueue", () => ({
  enqueueAgentRun: async ({ runId }: { runId: string }) =>
    at("enqueue the run", () => void state.starts.push(`${runId === state.run.id ? "the run" : "a copy"} ${new Date().toISOString()}`)),
  enqueueDepsForTemplate: () => ({}),
}));
vi.mock("@/lib/pm-integration-providers", () => ({
  readRunTriggerPmState: async () => ({ kind: "no-provider" }),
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
vi.mock("../recommendation-hold", () => ({ maybeHoldRunForRecommendation: async () => ({ held: state.held }) }));

import { runAgentRunTriggerReleaseJob } from "../trigger-release-job";
import { ARM_SCHEDULE_REFUSALS, SAVE_SCHEDULE_REFUSALS, setRunTriggerForActor } from "../trigger-service";

const RUN = "run-6981";
const FIRST = "2027-01-12T10:00:00.000Z";
const SECOND = "2027-01-12T12:00:00.000Z";
const DAY_AFTER = "2027-01-13T20:00:00.000Z";
type Change = Omit<Parameters<typeof setRunTriggerForActor>[1], "runId">;
const oneOff = (iso: string): Change => ({ triggerType: "scheduled", scheduledAt: iso.slice(0, 16), timezone: "UTC" });
const daily = (hour: number): Change => ({ triggerType: "recurring", cronExpression: `0 ${hour} * * *`, timezone: "UTC" });
const NOW: Change = { triggerType: "immediate" };
const ask = (change: Change) => setRunTriggerForActor({ userId: "user-1", source: "ui" }, { runId: RUN, ...change });
/** The answer, or the failure when the call throws. */
const answered = (change: Change) => ask(change).catch((err: unknown) => ({ ok: false as const, error: `threw: ${(err as Error).message}` }));

/** The first daily start after `from`, of a schedule `0 <hour> * * *`. */
const nextDaily = (pattern: string, from: number) => {
  const due = new Date(from);
  due.setUTCHours(Number(pattern.split(" ")[1]), 0, 0, 0);
  if (due.getTime() <= from) due.setUTCDate(due.getUTCDate() + 1);
  return due.getTime();
};
/** Lets the time run to `until` and delivers what the queue holds when it is due. */
async function clockTo(until: string): Promise<void> {
  let from = Date.now();
  for (;;) {
    const due = [
      ...state.jobs.filter((job) => !job.done).map((job) => ({ dueAt: job.dueAt, id: job.id, job })),
      ...[...state.schedulers].map(([id, pattern]) => ({ dueAt: nextDaily(pattern, from), id: `repeat:${id}:${nextDaily(pattern, from)}`, job: null })),
    ].sort((a, b) => a.dueAt - b.dueAt)[0];
    if (!due || due.dueAt > Date.parse(until)) break;
    if (due.dueAt > Date.now()) vi.setSystemTime(due.dueAt);
    if (due.job) due.job.done = true;
    else from = due.dueAt;
    await runAgentRunTriggerReleaseJob({ runId: RUN }, due.id);
  }
  vi.setSystemTime(Date.parse(until));
}
const theQueue = () => [...state.jobs.filter((job) => !job.done).map((job) => job.id), ...state.schedulers.keys()];
const theSchedule = () => {
  const { triggerType, scheduledAt, cronExpression, enabled, releasedAt, jobSchedulerId } = state.trigger!;
  return { triggerType, scheduledAt, cronExpression, enabled, releasedAt, jobSchedulerId };
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-12T08:00:00.000Z") });
  for (const level of ["log", "info", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
  Object.assign(state, {
    run: { id: RUN, templateId: "template-1", status: "pending_trigger", lifecycleMoment: "schedule", startedAt: null, runBy: "user-1", orgId: "org-1", inputParams: {} },
    gatedSteps: [], trigger: null, jobs: [], schedulers: new Map(), starts: [], copies: 0, held: false, flag: false, faults: [], before: {}, claim: Promise.resolve(), claimUnavailable: 0,
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const OLD: Array<[string, Change, string[]]> = [
  ["a one-off time", oneOff(FIRST), [`the run ${FIRST}`]],
  ["a recurring schedule", daily(10), [`a copy ${FIRST}`, "a copy 2027-01-13T10:00:00.000Z"]],
];
const NEW: Array<[string, Change]> = [
  ["a new time", oneOff(SECOND)],
  ["a new recurrence", daily(12)],
];
/** Everything between the first question under the claim and the row that carries the change. */
const BEFORE_THE_CHANGE: Array<[string, Fault[]]> = [
  ["the queue does not take the new job", [{ at: "register" }]],
  ["the queue takes the new job and reports a failure", [{ at: "register", landed: true }]],
  ["the status cannot be settled", [{ at: "settle" }]],
  ["the row is not written", [{ at: "write the row" }]],
  ["the row is not written and the new job cannot be removed", [{ at: "write the row" }, { at: "remove the job" }]],
  ["the row is not written and cannot be read", [{ at: "write the row" }, { at: "read the row" }]],
];

/** Each way a start now is refused or fails before the run is on its way. */
const NO_START: Array<[string, Fault[]]> = [
  ["the agent's scope refuses it", [{ at: "queue the run", error: Object.assign(new Error("denied"), { code: "AGENT_TEMPLATE_SCOPE_DENIED", reason: "test" }) }]],
  ["the organization is archived", [{ at: "queue the run", error: Object.assign(new Error("archived"), { name: "OrgWriteRefusedError" }) }]],
  ["the database fails", [{ at: "queue the run", error: new Error("connection terminated") }]],
  ["the gate cannot be opened", [{ at: "open the gate" }]],
  ["the queue fails", [{ at: "enqueue the run" }]],
];

describe.each(OLD)("%s is changed and the change fails", (_old, old, oldStarts) => {
  beforeEach(async () => {
    expect(await ask(old)).toMatchObject({ ok: true });
  });

  it.each(NEW.flatMap(([to, change]) => BEFORE_THE_CHANGE.map(([what, faults]) => [to, what, change, faults] as const)))(
    "to %s, %s: it is not answered with a success, and the old schedule starts as before -6981",
    async (_to, _what, change, faults) => {
      const before = theSchedule();
      // The read of the row before the claim is not the one that fails.
      state.before["write the row"] = () => void (state.faults = faults.map((fault) => ({ ...fault })));
      if (!faults.some((fault) => fault.at === "write the row")) state.faults = faults.map((fault) => ({ ...fault }));
      expect((await answered(change)).ok).toBe(false);
      expect(theSchedule()).toEqual(before);
      state.faults = [];
      await clockTo(DAY_AFTER);
      expect(state.starts).toEqual(oldStarts);
      expect(state.run.status).toBe(old.triggerType === "scheduled" ? "queued" : "armed");
    },
  );

  it("the run cannot be read under the claim: it is refused as busy and nothing is touched -6981", async () => {
    const before = [theSchedule(), theQueue()];
    // The first read, before the claim, answers.
    state.before["read the run"] = () => void (state.before["read the row"] = () => void (state.faults = [{ at: "read the run" }]));
    expect(await answered(oneOff(SECOND))).toEqual({ ok: false, error: SAVE_SCHEDULE_REFUSALS.busy });
    expect([theSchedule(), theQueue()]).toEqual(before);
  });

  // An old job due while the start is undecided, and none.
  describe.each([
    ["", null],
    [", and its time comes meanwhile", FIRST],
  ])("to a start now that does not start%s", (_when, due) => {
    it.each(NO_START)("%s: the old schedule stands and starts as before -6981", async (_what, faults) => {
      const before = theSchedule();
      let delivered: Promise<void> | undefined;
      if (due) {
        await clockTo("2027-01-12T09:59:59.000Z");
        // The start is under way and holds the claim when the old job comes.
        state.before["queue the run"] = () => {
          delivered = clockTo("2027-01-12T10:00:30.000Z");
        };
      }
      state.faults = faults.map((fault) => ({ ...fault }));
      expect((await answered(NOW)).ok).toBe(false);
      // The gate it opened is closed again, unless the old job has opened it since.
      if (!due) expect([state.starts, theSchedule(), state.flag, state.run.status]).toEqual([[], before, false, "armed"]);
      await delivered;
      await clockTo(DAY_AFTER);
      expect(state.starts).toEqual(oldStarts);
    });
  });

  it.each(NO_START)("two starts now at once, %s for both: the old schedule stands and starts as before -6981", async (_what, faults) => {
    const before = theSchedule();
    state.faults = faults.map((fault) => ({ ...fault, times: 2 }));
    const answers = await Promise.all([answered(NOW), answered(NOW)]);
    expect(answers.map((answer) => answer.ok)).toEqual([false, false]);
    expect(theSchedule()).toEqual(before);
    await clockTo(DAY_AFTER);
    expect(state.starts).toEqual(oldStarts);
  });

  it("the run waits at an approval after its start: a start now is refused and nothing is touched -6981", async () => {
    Object.assign(state.run, { status: "pending_approval", startedAt: new Date(), lifecycleMoment: "hitl" });
    const before = [theSchedule(), theQueue()];
    expect(await answered(NOW)).toEqual({ ok: false, error: expect.stringMatching(/already started/) });
    expect([theSchedule(), theQueue(), state.flag]).toEqual([...before, false]);
  });

  it("the run is executing: a start now is satisfied, and its schedule stays -6981", async () => {
    Object.assign(state.run, { status: "running", startedAt: new Date() });
    // Also when the skill choice would stop a run that has not started.
    state.held = true;
    const before = [theSchedule(), theQueue()];
    expect(await answered(NOW)).toMatchObject({ ok: true });
    expect([theSchedule(), theQueue(), state.starts]).toEqual([...before, []]);
  });

  it("a start now is accepted: the run starts once, and the old schedule starts nothing more -6981", async () => {
    await clockTo("2027-01-12T09:59:59.000Z");
    let delivered: Promise<void> | undefined;
    state.before["queue the run"] = () => {
      delivered = clockTo("2027-01-12T10:00:30.000Z");
    };
    const answers = await Promise.all([answered(NOW), answered(NOW)]);
    expect(answers.map((answer) => answer.ok)).toEqual([true, true]);
    await delivered;
    await clockTo(DAY_AFTER);
    // Asked twice, it is one job: the queue drops the second by its id.
    expect(new Set(state.starts.map((start) => start.split(" 2027")[0]))).toEqual(new Set(["the run"]));
    expect(state.trigger).toMatchObject({ triggerType: "immediate", releasedAt: expect.any(Date) });
    expect(theQueue()).toEqual([]);
  });

  it("the run was started and the row is not written: it says so, and the old schedule starts this run no second time -6981", async () => {
    const before = theSchedule();
    state.faults = [{ at: "write the row" }];
    expect(await answered(NOW)).toEqual({ ok: false, error: expect.stringMatching(/has started/) });
    expect(theSchedule()).toEqual(before);
    state.run.status = "running";
    await clockTo(DAY_AFTER);
    expect(state.starts.filter((start) => start.startsWith("the run"))).toHaveLength(1);
  });

  it("the skill choice comes first: the run waits for it, and the old schedule goes only when the row is written -6981", async () => {
    const before = theSchedule();
    state.held = true;
    state.faults = [{ at: "write the row" }];
    expect((await answered(NOW)).ok).toBe(false);
    expect([theSchedule(), state.run.status]).toEqual([before, "armed"]);
    expect(await answered(NOW)).toMatchObject({ ok: true });
    // The choice starts a run that is `pending_input` (./recommendation-actions).
    expect([state.trigger!.triggerType, state.run.status, theQueue(), state.starts]).toEqual(["immediate", "pending_input", [], []]);
  });
});

describe("a change that did happen", () => {
  it.each([
    ["the write reports a failure although the row has it", [{ at: "write the row", landed: true }]],
    ["the old job cannot be removed", [{ at: "remove the job" }]],
  ] as Array<[string, Fault[]]>)("%s: only the new schedule starts -6981", async (_what, faults) => {
    await ask(oneOff(FIRST));
    state.faults = faults;
    expect(await answered(oneOff(SECOND))).toMatchObject({ ok: true });
    await clockTo(DAY_AFTER);
    expect(state.starts).toEqual([`the run ${SECOND}`]);
  });

  it("the old recurring job cannot be removed: it starts nothing and removes itself -6981", async () => {
    await ask(daily(10));
    state.faults = [{ at: "remove the job" }];
    expect(await answered(daily(12))).toMatchObject({ ok: true });
    expect(state.schedulers.size).toBe(2);
    await clockTo(DAY_AFTER);
    expect(state.starts).toEqual([`a copy ${SECOND}`, "a copy 2027-01-13T12:00:00.000Z"]);
    expect(theQueue()).toEqual([state.trigger!.jobSchedulerId]);
  });

  it("each change leaves one job, and the row names it -6981", async () => {
    for (const change of [oneOff(FIRST), daily(10), daily(12), oneOff(SECOND)]) {
      expect(await ask(change)).toMatchObject({ ok: true });
      expect(theQueue()).toEqual([state.trigger!.jobSchedulerId]);
    }
    expect(await ask(NOW)).toMatchObject({ ok: true });
    expect(theQueue()).toEqual([]);
  });

  it("the new job is due before its row is written: it waits for the row and starts the run -6981", async () => {
    await ask(oneOff(FIRST));
    let early: Promise<void> | undefined;
    state.before["write the row"] = () => {
      early = runAgentRunTriggerReleaseJob({ runId: RUN }, state.jobs[1].id);
    };
    expect(await ask(oneOff(SECOND))).toMatchObject({ ok: true });
    await early;
    expect(state.starts).toHaveLength(1);
    expect(state.run.status).toBe("queued");
  });
});

describe("a run without a schedule", () => {
  it.each(BEFORE_THE_CHANGE.slice(0, 4))("%s: nothing is left behind, and the next choice starts it -6981", async (_what, faults) => {
    state.faults = faults.map((fault) => ({ ...fault }));
    expect((await answered(oneOff(FIRST))).ok).toBe(false);
    expect(state.trigger).toBeNull();
    expect(theQueue()).toEqual([]);
    expect(state.run.status).toBe("pending_trigger");
    expect(await ask(oneOff(SECOND))).toMatchObject({ ok: true });
    await clockTo(DAY_AFTER);
    expect(state.starts).toEqual([`the run ${SECOND}`]);
  });
});

/** The setup states end in ./execution: see schedule-set-during-setup-6940.test.ts. */
const HELD_STEP = [{ stepId: "send", riskClass: "send" }];
describe("which run a new time starts", () => {
  it.each([
    ["pending_input", []],
    ["pending_trigger", []],
    ["armed", []],
    ["queued", HELD_STEP],
  ])("a run that waits as %s starts at the new time, once -6981", async (status, gatedSteps) => {
    await ask(oneOff(FIRST));
    Object.assign(state, { gatedSteps });
    Object.assign(state.run, { status, lifecycleMoment: null });
    expect(await ask(oneOff(SECOND))).toMatchObject({ ok: true });
    await clockTo("2027-01-12T11:59:59.000Z");
    expect(state.starts).toEqual([]);
    await clockTo(DAY_AFTER);
    expect(state.starts).toEqual([`the run ${SECOND}`]);
    expect(state.run.status).toBe("queued");
  });

  it.each([
    ["queued", { lifecycleMoment: null }],
    ["running", { startedAt: new Date() }],
    ["waiting_trigger", { startedAt: new Date() }],
    ["pending_approval", { startedAt: new Date() }],
    ["completed", { startedAt: new Date() }],
    ["failed", { startedAt: new Date() }],
    ["stopped", {}],
  ])("a run that started or ended and is %s takes no new time, and its schedule stays -6981", async (status, more) => {
    await ask(oneOff(FIRST));
    Object.assign(state.run, { status, ...more });
    const before = [theSchedule(), theQueue()];
    expect(await answered(oneOff(SECOND))).toEqual({ ok: false, error: expect.stringMatching(/already (started|finished)/) });
    expect([theSchedule(), theQueue()]).toEqual(before);
  });

  it("a run that is stopped while its schedule is changed: refused, and only the old job is left -6981", async () => {
    await ask(oneOff(FIRST));
    const before = [theSchedule(), theQueue()];
    state.before.register = () => void (state.run.status = "stopped");
    expect(await answered(oneOff(SECOND))).toEqual({ ok: false, error: ARM_SCHEDULE_REFUSALS.movedOn });
    expect([theSchedule(), theQueue()]).toEqual(before);
    await clockTo(DAY_AFTER);
    expect(state.starts).toEqual([]);
  });
});

// The process ended between the new job and the row that would have named it.
describe("a job that no row names", () => {
  const LEFT = `trigger-release-${RUN}-left-behind`;

  it.each([
    ["with another schedule", oneOff(SECOND), [`the run ${SECOND}`]],
    ["with no schedule", null, []],
  ])("a one-off, on a run %s: it ends quietly and starts nothing -6981", async (_what, schedule, starts) => {
    if (schedule) await ask(schedule);
    state.jobs.push({ id: LEFT, dueAt: Date.parse(FIRST) });
    await clockTo(DAY_AFTER);
    expect(state.starts).toEqual(starts);
  });

  it.each([
    ["with another schedule", daily(12), 2],
    ["with no schedule", null, 0],
  ])("a recurring one, on a run %s: its first time removes it -6981", async (_what, schedule, starts) => {
    if (schedule) await ask(schedule);
    state.schedulers.set(LEFT, "0 10 * * *");
    await clockTo(DAY_AFTER);
    expect(state.starts).toHaveLength(starts);
    expect([...state.schedulers.keys()]).not.toContain(LEFT);
  });

  it("a job that cannot get the claim fails this try, so that the queue asks again, and then starts the run -6981", async () => {
    await ask(oneOff(FIRST));
    await clockTo("2027-01-12T09:59:59.000Z");
    vi.setSystemTime(Date.parse(FIRST));
    state.claimUnavailable = 1;
    await expect(runAgentRunTriggerReleaseJob({ runId: RUN }, state.jobs[0].id)).rejects.toMatchObject({ name: "TriggerClaimUnavailableError" });
    await runAgentRunTriggerReleaseJob({ runId: RUN }, state.jobs[0].id);
    expect(state.starts).toEqual([`the run ${FIRST}`]);
  });
});

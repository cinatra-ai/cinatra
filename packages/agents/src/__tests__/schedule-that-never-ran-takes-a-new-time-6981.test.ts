/**
 * A ONE-OFF THAT NEVER RAN TAKES A NEW TIME ON ITS CARD (cinatra#6981).
 *
 * The defect: the release job refuses a start while a required connection is
 * missing and leaves the run armed. The card and the save both read the passed
 * time as a firing, so a person could not give the run a new time, and nothing
 * on screen said why it had not started.
 *
 * REAL CODE: the card's resolution (`resolveProposalForRun`,
 * `resolveProposalForReader`), the card's save (`updateRunTriggerScheduleForActor`),
 * the queue registration and the release job, up to the enqueue of the run.
 * DOUBLES: the stores, the queue and the trigger claim, in memory. The queue does
 * what the real one does with a job of an id it holds: it refuses to remove one in
 * progress, keeps a finished one, and drops a second one of the same id.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
const state = vi.hoisted(() => ({
  run: {} as Record<string, unknown>,
  trigger: null as null | Record<string, unknown>,
  jobs: [] as Array<{ id?: string; data: { runId: string }; dueAt: number; at: "waiting" | "in progress" | "done" }>,
  starts: [] as string[],
  missing: [] as string[],
  missingFor: null as string | null,
  askedFor: [] as unknown[],
  duringCheck: null as null | (() => Promise<unknown>),
  beforeClaim: null as null | (() => unknown),
  checkFails: false,
  whileQueueing: null as null | (() => unknown),
  consumed: null as null | Record<string, unknown>,
}));

vi.mock("../store", async () => {
  const { RunTransitionError } = await import("../run-status");
  return {
    RunTransitionError,
    readAgentRunById: async () => ({ ...state.run }),
    readAgentTemplateById: async () => ({ id: "template-1", orgId: "org-1", name: "Made-up agent", packageName: "@example/made-up-agent" }),
    transitionRunStatus: async (runId: string, from: string, to: string) => {
      if (state.run.status !== from) throw new RunTransitionError({ code: "stale_from_status", runId, from, to } as never);
      state.run.status = to;
    },
    recordRunLifecycleMoment: async () => undefined,
    createAgentRunPendingInput: async () => undefined,
  };
});
vi.mock("../trigger-store", () => ({
  readRunTriggerByRunId: async () => (state.trigger ? { ...state.trigger } : null),
  // The real upsert: a write that names no release stamp leaves it as it is.
  createOrUpdateRunTrigger: async (input: Row) => {
    state.trigger = { releasedAt: null, stoppedAt: null, lastFiredAt: null, ...state.trigger, ...input };
  },
  deleteRunTriggerByRunId: async () => void (state.trigger = null),
  markTriggerReleasedInDb: async () => void Object.assign(state.trigger!, { releasedAt: new Date() }),
  recordMissedStart: async () => false,
  markTriggerFiredInDb: async () => undefined,
  stopRunTriggerInDb: async () => undefined,
}));
vi.mock("../trigger-claim", async (orig) => ({
  ...(await orig<typeof import("../trigger-claim")>()),
  // `beforeClaim` is what happens while the next claimant waits: another one has the claim first.
  withTriggerClaim: async (_run: string, body: (live: unknown) => Promise<unknown>) => {
    const hook = state.beforeClaim;
    state.beforeClaim = null;
    if (hook) await hook();
    return body(state.trigger ? { ...state.trigger } : null);
  },
}));
vi.mock("../trigger-schedule-proposal-store", () => ({
  ProposalAlreadyConsumedError: class extends Error {},
  readInstallIntent: async () => null,
  readProposalConsume: async () => state.consumed,
  readProposalConsumeByRunId: async () => state.consumed,
}));
vi.mock("@/lib/trigger-schedule-proposal-token", async (orig) => ({
  ...(await orig<typeof import("@/lib/trigger-schedule-proposal-token")>()),
  verifyTriggerScheduleProposalTokenDetailed: () => ({
    outcome: "valid",
    proposal: { templateId: "template-1", nonce: "made-up", schedule: { kind: "scheduled", runAt: "2027-01-12T10:00", timezone: "UTC" } },
  }),
}));
vi.mock("../runtime-install-gate", () => ({ assertAgentPackageRunnable: async () => null }));
vi.mock("@/lib/background-jobs", () => ({
  BACKGROUND_JOB_NAMES: { AGENT_RUN_TRIGGER_RELEASE: "release" },
  enqueueBackgroundJob: async (_name: string, data: { runId: string }, options: { delay?: number; jobId?: string } = {}) => {
    state.whileQueueing?.();
    if (state.jobs.some((job) => job.id === options.jobId)) return;
    state.jobs.push({ id: options.jobId, data, dueAt: Date.now() + (options.delay ?? 0), at: "waiting" });
  },
  ensureBackgroundJobRuntime: async () => ({
    queue: {
      getJob: async (id: string) => {
        const job = state.jobs.find((queued) => queued.id === id);
        if (!job) return null;
        return {
          remove: async () => {
            if (job.at === "in progress") throw new Error("the job is locked by another worker");
            state.jobs.splice(state.jobs.indexOf(job), 1);
          },
        };
      },
    },
  }),
  getRedisConnection: async () => ({ set: async () => undefined, del: async () => undefined, exists: async () => 0 }),
}));
vi.mock("@/lib/agent-run-enqueue", () => ({
  enqueueAgentRun: async () => void state.starts.push(new Date().toISOString()),
  enqueueDepsForTemplate: () => ({}),
}));
vi.mock("@/lib/pm-integration-providers", () => ({
  readRunTriggerPmState: async () => ({ kind: "no-provider" }),
  syncRunTriggerPmTask: async () => undefined,
  deleteRunTriggerPmTask: async () => undefined,
}));
vi.mock("@/lib/agent-run-readiness", () => ({
  assertAgentRunReadyByPackage: async (...asked: unknown[]) => {
    state.askedFor.push(asked);
    if (state.missingFor && (asked[2] as Row | undefined)?.userId !== state.missingFor) return null;
    if (state.checkFails) throw new Error("the check failed (test)");
    const names = state.missing;
    const answer = names.length
      ? {
          error: `Connect ${names.join(", ")} first`,
          unconfiguredConnectors: names.map((displayName) => ({
            displayName, packageName: "@example/x", settingsHref: null,
          })),
        }
      : null;
    const hook = state.duringCheck;
    state.duringCheck = null;
    if (hook) await hook();
    return answer;
  },
}));
vi.mock("@/lib/authz", async (orig) => ({
  ...(await orig<typeof import("@/lib/authz")>()),
  logAuditEvent: async () => undefined,
}));
vi.mock("@/lib/org-write/authority", async (orig) => ({
  ...(await orig<typeof import("@/lib/org-write/authority")>()),
  verifySessionAuthority: async () => ({}),
}));
vi.mock("@/lib/org-write/agent-run-authority-mint", () => ({ mintTriggerReleaseAuthority: () => ({}) }));
vi.mock("@/lib/org-write/dispatch-freeze", () => ({ readOrgArchivedAtForDispatch: async () => false }));

import { runAgentRunTriggerReleaseJob } from "../trigger-release-job";
import { ARM_SCHEDULE_REFUSALS, SAVE_SCHEDULE_REFUSALS, setRunTriggerForActor, updateRunTriggerScheduleForActor } from "../trigger-service";
import { resolveProposalForReader, resolveProposalForRun } from "../trigger-schedule-proposal-service";

const RUN = "run-6981";
const OWNER = { userId: "user-1", source: "ui" as const };
const READER = { userId: "user-1", orgId: "org-1" };
const FIRST = "2027-01-12T10:00:00.000Z";
const SECOND = "2027-01-12T12:00:00.000Z";
const at = (iso: string) => ({ kind: "scheduled" as const, runAt: iso.slice(0, 16), timezone: "UTC" });
const save = (iso: string) => updateRunTriggerScheduleForActor(OWNER, { runId: RUN, schedule: at(iso) });
const title = "The run on 12.01.2027, 10:00 did not start.";
const NOT_STARTED = { title, text: "Missing connection: Made-up CRM. Connect it, then set a new time." };
const MISSED_START = { title, text: "Set a new time." };
const FINISHED = "This run has already finished \u2014 it can't be run again. Start a new run instead.";
const STARTED = "This run has already started, so a time can't start it. Start a new run to schedule it.";
const ENDED = ["completed", "failed", "stopped"];

/** Lets the time run to `until`, delivering every release job when it is due. */
async function clockTo(until: string): Promise<void> {
  for (;;) {
    const next = state.jobs.filter((job) => job.at === "waiting").sort((a, b) => a.dueAt - b.dueAt)[0];
    if (!next || next.dueAt > Date.parse(until)) break;
    next.at = "in progress";
    if (next.dueAt > Date.now()) vi.setSystemTime(next.dueAt);
    await runAgentRunTriggerReleaseJob(next.data, next.id!);
    next.at = "done";
  }
  vi.setSystemTime(Date.parse(until));
}
const settled = (resolution: Awaited<ReturnType<typeof resolveProposalForRun>>) => {
  if (resolution.phase !== "settled") throw new Error(`the card reads ${resolution.phase}`);
  return resolution;
};
/** The card on the run page, and the one in the conversation. */
const card = async () => settled(await resolveProposalForRun(RUN, READER));
async function cardInTheConversation() {
  state.consumed = { runId: RUN, templateId: "template-1" };
  return settled(await resolveProposalForReader("made-up-token", READER));
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-12T08:00:00.000Z") });
  for (const level of ["log", "info", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
  Object.assign(state, {
    missingFor: null,
    run: { id: RUN, templateId: "template-1", status: "pending_trigger", lifecycleMoment: "schedule", runBy: "user-1", orgId: "org-1", inputParams: {} },
    trigger: null, jobs: [], starts: [], missing: [], askedFor: [], duringCheck: null, beforeClaim: null, checkFails: false, whileQueueing: null, consumed: null,
  });
  expect(await setRunTriggerForActor(OWNER, { runId: RUN, triggerType: "scheduled", scheduledAt: FIRST.slice(0, 16), timezone: "UTC" })).toMatchObject({ ok: true });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("an administrator sees the missing connection of the run owner -6981", async () => {
  vi.setSystemTime(Date.parse(FIRST));
  state.missingFor = OWNER.userId;
  state.missing = ["Made-up CRM"];
  state.askedFor = [];
  const admin = { ...READER, userId: "user-2" };
  const answer = await resolveProposalForRun(RUN, admin, {
    actor: { actorType: "human", source: "ui", userId: admin.userId },
    roles: { platformRole: "platform_admin" },
  });
  expect(settled(answer)).toMatchObject({ canSave: true, saveRefusal: null, problem: NOT_STARTED });
  expect(state.askedFor).toEqual([[expect.any(String), expect.any(String), { userId: OWNER.userId }]]);
});

it("a reader without edit rights sees the run status but no connection names (#6981)", async () => {
  vi.setSystemTime(Date.parse(FIRST) + 90_000);
  state.missing = ["Made-up CRM"];
  const reader = { ...READER, userId: "user-2" };
  const read = () => resolveProposalForRun(RUN, reader, {
    actor: { actorType: "human", source: "ui", userId: reader.userId },
  });
  const hint = { canSave: false, saveRefusal: SAVE_SCHEDULE_REFUSALS.notYours };
  const missed = await read();
  expect(missed).toMatchObject(hint);
  expect(missed).not.toHaveProperty("problem");
  state.run.status = "completed";
  expect(await read()).toMatchObject({ ...hint, problem: { title: "This run has already finished." } });
});

describe("a one-off that is still armed past its time", () => {
  it("both cards report a missed start when nothing is missing -6981", async () => {
    vi.setSystemTime(Date.parse(FIRST) + 90_000);
    expect(await card()).toMatchObject({ canSave: true, saveRefusal: null, problem: MISSED_START });
    expect(await cardInTheConversation()).toMatchObject({ canSave: true, saveRefusal: null, problem: MISSED_START });
  });

  it("both cards report a missed start when the connection check fails -6981", async () => {
    vi.setSystemTime(Date.parse(FIRST) + 90_000);
    state.checkFails = true;
    expect(await card()).toMatchObject({ canSave: true, saveRefusal: null, problem: MISSED_START });
    expect(await cardInTheConversation()).toMatchObject({ canSave: true, saveRefusal: null, problem: MISSED_START });
  });

  it("both cards wait a minute when the cause is unknown -6981", async () => {
    for (const elapsed of [30_000, 60_000]) {
      vi.setSystemTime(Date.parse(FIRST) + elapsed);
      expect((await card()).problem).toBeUndefined();
      expect((await cardInTheConversation()).problem).toBeUndefined();
    }
    vi.setSystemTime(Date.parse(FIRST) + 60_001);
    expect((await card()).problem).toEqual(MISSED_START);
    expect((await cardInTheConversation()).problem).toEqual(MISSED_START);
  });
});

// red-first-pin: a one-off whose start was refused for a missing connection started now by hand, it is refused while the connection is missing and starts with it -6981
describe("a one-off whose start was refused for a missing connection", () => {
  beforeEach(async () => {
    state.missing = ["Made-up CRM"];
    await clockTo("2027-01-12T10:05:00.000Z");
    expect(state.starts).toEqual([]);
  });

  it("takes a new time on its card, and the run starts at that time, once -6981", async () => {
    state.missing = [];
    expect((await card()).canSave).toBe(true);
    expect(await save(SECOND)).toEqual({ ok: true, runId: RUN });
    await clockTo("2027-01-12T11:59:59.000Z");
    expect(state.starts).toEqual([]);
    await clockTo("2027-01-13T12:00:00.000Z");
    expect(state.starts).toEqual([SECOND]);
    expect((await card()).canSave).toBe(false);
  });

  it("the card says that the run did not start and names the missing connection -6981", async () => {
    expect((await card()).problem).toEqual(NOT_STARTED);
    // Asked for the run's owner, as the refused start was.
    expect(new Set(state.askedFor.map((asked) => JSON.stringify(asked))).size).toBe(1);
  });

  it("the card in the conversation says the same -6981", async () => {
    expect(await cardInTheConversation()).toMatchObject({ canSave: true, saveRefusal: null, problem: NOT_STARTED });
  });

  it("a new time clears the notice and reconnecting clears only the reason -6981", async () => {
    await save(SECOND);
    const title = "The run on 12.01.2027, 12:00 did not start.";
    expect((await card()).problem).toBeUndefined();
    await clockTo("2027-01-12T12:05:00.000Z");
    expect((await card()).problem).toEqual({ ...NOT_STARTED, title });
    state.missing = [];
    expect(await card()).toMatchObject({ canSave: true, saveRefusal: null, problem: { ...MISSED_START, title } });
  });

  it("started now by hand, it is refused while the connection is missing and starts with it -6981", async () => {
    const now = () => setter("ui", { triggerType: "immediate", scheduledAt: undefined })(SECOND);
    expect(await now()).toEqual({ ok: false, error: expect.stringContaining("Made-up CRM") });
    expect(state.trigger).toMatchObject({ triggerType: "scheduled", releasedAt: null });
    state.missing = [];
    expect(await now()).toMatchObject({ ok: true });
    expect(state.starts).toEqual(["2027-01-12T10:05:00.000Z"]);
  });

  it("many missing connections still fit the card -6981", async () => {
    state.missing = Array.from({ length: 40 }, (_, i) => `Made-up connection ${i}`);
    const { problem } = await card();
    expect(problem?.text).toContain("Made-up connection 0, ");
    expect(problem!.text.length).toBeLessThanOrEqual(400);
  });

  it("the card still draws and takes a new time when the connections cannot be read -6981", async () => {
    state.checkFails = true;
    expect(await card()).toMatchObject({ canSave: true, saveRefusal: null, problem: MISSED_START });
    expect(await save(SECOND)).toEqual({ ok: true, runId: RUN });
    expect(state.trigger).toMatchObject({ scheduledAt: new Date(SECOND) });
  });

  it.each([
    // Its setup form is still open: the end of setup is what it waits for.
    ["pending_approval", { canSave: true, saveRefusal: null }],
    ["waiting_trigger", { canSave: false, saveRefusal: null, problem: { title: "This run has already started.", text: "A new time can't start it. Start a new run to schedule it." } }],
    ["running", { canSave: false, saveRefusal: null, problem: { title: "This run has already started.", text: "A new time can't start it. Start a new run to schedule it." } }],
    ["completed", { canSave: false, saveRefusal: null, problem: { title: "This run has already finished.", text: "It can't be run again. Start a new run instead." } }],
    ["failed", { canSave: false, saveRefusal: null, problem: { title: "This run failed.", text: "It can't be run again. Start a new run instead." } }],
    ["stopped", { canSave: false, saveRefusal: null, problem: { title: "This run was stopped.", text: "It can't be run again. Start a new run instead." } }],
  ])("neither card says that a run that is %s missed its start -6981", async (status, says) => {
    state.run.status = status;
    expect(await card()).toMatchObject(says);
    expect(await cardInTheConversation()).toMatchObject(says);
  });

  it.each(ENDED)("a run that is %s takes no new time by any road, and keeps its schedule -6981", async (status) => {
    state.run.status = status;
    for (const [road, set] of ROADS) expect(await set(SECOND), road).toEqual({ ok: false, error: FINISHED });
    expect(state.trigger).toMatchObject({ triggerType: "scheduled", scheduledAt: new Date(FIRST), releasedAt: null });
    state.missing = [];
    await clockTo("2027-01-13T12:00:00.000Z");
    expect(state.starts).toEqual([]);
  });
});

// red-first-pin: a one-off that did run still refuses a new time, on the card and in the save -6981
describe("a one-off that did run", () => {
  it("still refuses a new time, on the card and in the save -6981", async () => {
    await clockTo("2027-01-12T10:05:00.000Z");
    expect(state.starts).toEqual([FIRST]);
    state.missing = ["Made-up CRM"];
    expect(await card()).toMatchObject({ canSave: false, saveRefusal: null });
    expect(await cardInTheConversation()).toMatchObject({ canSave: false, saveRefusal: null });
    state.run.status = "completed";
    expect(await card()).toMatchObject({ canSave: false, saveRefusal: null });
    expect(await save(SECOND)).toEqual({ ok: false, error: SAVE_SCHEDULE_REFUSALS.released });
    await clockTo("2027-01-13T12:00:00.000Z");
    expect(state.starts).toEqual([FIRST]);
  });
});

const setter = (source: "ui" | "mcp", over: Partial<Parameters<typeof setRunTriggerForActor>[1]> = {}) => (iso: string) =>
  setRunTriggerForActor({ ...OWNER, source }, { runId: RUN, triggerType: "scheduled", scheduledAt: iso.slice(0, 16), timezone: "UTC", ...over });
/** The card's save, the run page's form (`setRunTrigger`) and the trigger tool (`trigger_config_set`). */
const ROADS: Array<[string, (iso: string) => Promise<{ ok: boolean; error?: string }>]> = [
  ["the card", save],
  ["the form", setter("ui")],
  ["the tool", setter("mcp")],
];

// red-first-pin: the release has the claim first and the replacement waits for it the card: the new time is refused in words, and nothing of the fired schedule changes -6981
// red-first-pin: the release has the claim first and the replacement waits for it the form: the new time is refused in words, and nothing of the fired schedule changes -6981
// red-first-pin: the release has the claim first and the replacement waits for it the tool: the new time is refused in words, and nothing of the fired schedule changes -6981
// red-first-pin: the release has the claim first and the replacement waits for it a replacement by recurring is refused as well -6981
// red-first-pin: the release has the claim first and the replacement waits for it a replacement by right after setup is refused as well -6981
// red-first-pin: the release has the claim first and the replacement waits for it the form: a release refused for a missing connection leaves the new time free -6981
// red-first-pin: the release has the claim first and the replacement waits for it the tool: a release refused for a missing connection leaves the new time free -6981
describe("the release has the claim first and the replacement waits for it", () => {
  const FIRED = /already (fired|been released)/;
  const releaseFirst = () => {
    state.beforeClaim = () => clockTo("2027-01-12T10:00:01.000Z");
  };

  it.each(ROADS)("%s: the new time is refused in words, and nothing of the fired schedule changes -6981", async (_road, set) => {
    releaseFirst();
    expect(await set(SECOND)).toEqual({ ok: false, error: expect.stringMatching(FIRED) });
    expect(state.starts).toEqual([FIRST]);
    expect(state.trigger).toMatchObject({ triggerType: "scheduled", scheduledAt: new Date(FIRST), releasedAt: expect.any(Date) });
    await clockTo("2027-01-13T12:00:00.000Z");
    expect(state.starts).toEqual([FIRST]);
  });

  it.each([
    ["recurring", { triggerType: "recurring" as const, scheduledAt: undefined, cronExpression: "0 12 * * *" }],
    ["right after setup", { triggerType: "immediate" as const, scheduledAt: undefined }],
  ])("a replacement by %s is refused as well -6981", async (_kind, over) => {
    releaseFirst();
    expect(await setter("mcp", over)(SECOND)).toEqual({ ok: false, error: expect.stringMatching(FIRED) });
    expect(state.starts).toEqual([FIRST]);
    expect(state.trigger).toMatchObject({ triggerType: "scheduled", scheduledAt: new Date(FIRST) });
  });

  it.each(ROADS)("%s: a release refused for a missing connection leaves the new time free -6981", async (_road, set) => {
    state.missing = ["Made-up CRM"];
    releaseFirst();
    expect(await set(SECOND)).toMatchObject({ ok: true });
    state.missing = [];
    await clockTo("2027-01-13T12:00:00.000Z");
    expect(state.starts).toEqual([SECOND]);
  });
});

// red-first-pin: what else changes while a replacement waits for the claim the card: a new time that passes meanwhile is refused, and the old time stays -6981
// red-first-pin: what else changes while a replacement waits for the claim the form: a new time that passes meanwhile is refused, and the old time stays -6981
// red-first-pin: what else changes while a replacement waits for the claim the tool: a new time that passes meanwhile is refused, and the old time stays -6981
// red-first-pin: what else changes while a replacement waits for the claim the card: a run that is completed meanwhile takes no new time, and its schedule stays as it was -6981
// red-first-pin: what else changes while a replacement waits for the claim the card: a run that is failed meanwhile takes no new time, and its schedule stays as it was -6981
// red-first-pin: what else changes while a replacement waits for the claim the card: a run that is stopped meanwhile takes no new time, and its schedule stays as it was -6981
// red-first-pin: what else changes while a replacement waits for the claim the form: a run that is completed meanwhile takes no new time, and its schedule stays as it was -6981
// red-first-pin: what else changes while a replacement waits for the claim the form: a run that is failed meanwhile takes no new time, and its schedule stays as it was -6981
// red-first-pin: what else changes while a replacement waits for the claim the form: a run that is stopped meanwhile takes no new time, and its schedule stays as it was -6981
// red-first-pin: what else changes while a replacement waits for the claim the tool: a run that is completed meanwhile takes no new time, and its schedule stays as it was -6981
// red-first-pin: what else changes while a replacement waits for the claim the tool: a run that is failed meanwhile takes no new time, and its schedule stays as it was -6981
// red-first-pin: what else changes while a replacement waits for the claim the tool: a run that is stopped meanwhile takes no new time, and its schedule stays as it was -6981
// red-first-pin: what else changes while a replacement waits for the claim the card: a run that is stopped while the new time is being installed is not answered with a success -6981
// red-first-pin: what else changes while a replacement waits for the claim the form: a run that is stopped while the new time is being installed is not answered with a success -6981
// red-first-pin: what else changes while a replacement waits for the claim the tool: a run that is stopped while the new time is being installed is not answered with a success -6981
// red-first-pin: what else changes while a replacement waits for the claim the one-off of a run that ended meanwhile is not replaced by a recurring schedule either -6981
// red-first-pin: what else changes while a replacement waits for the claim the card: a run that came to wait inside its flow takes no new time -6981
// red-first-pin: what else changes while a replacement waits for the claim the form: a run that came to wait inside its flow takes no new time -6981
// red-first-pin: what else changes while a replacement waits for the claim the tool: a run that came to wait inside its flow takes no new time -6981
// red-first-pin: what else changes while a replacement waits for the claim a run that ended meanwhile keeps its schedule when it is asked to start now -6981
// red-first-pin: what else changes while a replacement waits for the claim a run that came to wait inside its flow meanwhile keeps its schedule when it is asked to start now -6981
describe("what else changes while a replacement waits for the claim", () => {
  it.each(ROADS)("%s: a new time that passes meanwhile is refused, and the old time stays -6981", async (_road, set) => {
    state.beforeClaim = () => vi.setSystemTime(Date.parse("2027-01-12T08:30:00.000Z"));
    expect(await set("2027-01-12T08:20:00.000Z")).toEqual({ ok: false, error: "scheduledAt must be in the future" });
    await clockTo("2027-01-13T12:00:00.000Z");
    expect(state.starts).toEqual([FIRST]);
  });

  it.each(ROADS.flatMap(([road, set]) => ENDED.map((status) => [road, status, set] as const)))(
    "%s: a run that is %s meanwhile takes no new time, and its schedule stays as it was -6981",
    async (_road, status, set) => {
      state.beforeClaim = () => void (state.run.status = status);
      expect(await set(SECOND)).toEqual({ ok: false, error: FINISHED });
      expect(state.trigger).toMatchObject({ triggerType: "scheduled", scheduledAt: new Date(FIRST), releasedAt: null });
      expect(state.jobs).toHaveLength(1);
      await clockTo("2027-01-13T12:00:00.000Z");
      expect(state.starts).toEqual([]);
    },
  );

  it.each(ROADS)("%s: a run that is stopped while the new time is being installed is not answered with a success -6981", async (_road, set) => {
    state.whileQueueing = () => void (state.run.status = "stopped");
    expect(await set(SECOND)).toEqual({ ok: false, error: ARM_SCHEDULE_REFUSALS.movedOn });
    expect(state.trigger).toMatchObject({ scheduledAt: new Date(FIRST), releasedAt: null });
    await clockTo("2027-01-13T12:00:00.000Z");
    expect(state.starts).toEqual([]);
  });

  it("the one-off of a run that ended meanwhile is not replaced by a recurring schedule either -6981", async () => {
    state.beforeClaim = () => void (state.run.status = "stopped");
    const daily = setter("mcp", { triggerType: "recurring", scheduledAt: undefined, cronExpression: "0 12 * * *" });
    expect(await daily(SECOND)).toEqual({ ok: false, error: FINISHED });
    expect(state.trigger).toMatchObject({ triggerType: "scheduled", scheduledAt: new Date(FIRST) });
  });

  it.each(ROADS)("%s: a run that came to wait inside its flow takes no new time -6981", async (_road, set) => {
    state.beforeClaim = () => void (state.run.status = "waiting_trigger");
    expect(await set(SECOND)).toEqual({ ok: false, error: STARTED });
    expect(state.trigger).toMatchObject({ scheduledAt: new Date(FIRST), releasedAt: null });
  });

  it.each([
    ["ended", "completed", /already finished/],
    ["came to wait inside its flow", "waiting_trigger", /paused at a trigger step/],
  ])("a run that %s meanwhile keeps its schedule when it is asked to start now -6981", async (_what, status, words) => {
    state.beforeClaim = () => void (state.run.status = status);
    expect(await setter("ui", { triggerType: "immediate", scheduledAt: undefined })(SECOND)).toEqual({ ok: false, error: expect.stringMatching(words) });
    expect(state.trigger).toMatchObject({ triggerType: "scheduled", scheduledAt: new Date(FIRST), releasedAt: null });
    expect(state.jobs.filter((job) => job.at === "waiting")).toHaveLength(1);
  });
});

// red-first-pin: the time passes while the check for the connection is running the form: a new time is taken during the check, and only that one counts -6981
// red-first-pin: the time passes while the check for the connection is running the tool: a new time is taken during the check, and only that one counts -6981
// red-first-pin: the time passes while the check for the connection is running without a new time the run starts as the check ends, once, and then refuses one -6981
describe("the time passes while the check for the connection is running", () => {
  it.each(ROADS)("%s: a new time is taken during the check, and only that one counts -6981", async (_road, set) => {
    let during: unknown;
    state.duringCheck = async () => {
      during = await set(SECOND);
    };
    await clockTo("2027-01-13T12:00:00.000Z");
    expect(during).toMatchObject({ ok: true });
    expect(state.starts).toEqual([SECOND]);
  });

  it("without a new time the run starts as the check ends, once, and then refuses one -6981", async () => {
    state.duringCheck = async () => void vi.setSystemTime(Date.parse(FIRST) + 90_000);
    await clockTo("2027-01-13T12:00:00.000Z");
    expect(state.starts).toEqual(["2027-01-12T10:01:30.000Z"]);
    expect(await save("2027-01-14T10:00:00.000Z")).toMatchObject({ ok: false });
  });
});

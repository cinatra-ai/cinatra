/**
 * A ONE-OFF THAT NEVER RAN TAKES A NEW TIME ON ITS CARD (cinatra#6981).
 *
 * The defect: the release job refuses a start while a required connection is
 * missing and leaves the run armed. The card and the save both read the passed
 * time as a firing, so a person could not give the run a new time.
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
  duringCheck: null as null | (() => Promise<unknown>),
  beforeClaim: null as null | (() => unknown),
  consumed: null as null | Record<string, unknown>,
  intent: null as null | Record<string, unknown>,
  /** The trigger claim: one holder at a time, the others wait. */
  claim: Promise.resolve() as Promise<unknown>,
  duringEnqueue: null as null | (() => Promise<unknown>),
  duringArm: null as null | (() => Promise<unknown>),
  duringRunRead: null as null | (() => Promise<unknown>),
  duringHold: null as null | (() => Promise<unknown>),
  held: false,
  /** How often a second worker took the installation over. */
  takenOver: 0,
}));

vi.mock("../store", async () => {
  const { RunTransitionError } = await import("../run-status");
  return {
    RunTransitionError,
    readAgentRunById: async () => {
      const run = { ...state.run };
      const hook = state.duringRunRead;
      state.duringRunRead = null;
      if (hook) await hook();
      return run;
    },
    readAgentTemplateById: async () => ({ id: "template-1", orgId: "org-1", name: "Made-up agent", packageName: "@example/made-up-agent" }),
    transitionRunStatus: async (runId: string, from: string, to: string) => {
      if (state.run.status !== from) throw new RunTransitionError({ code: "stale_from_status", runId, from, to } as never);
      state.run.status = to;
    },
    recordRunLifecycleMoment: async () => undefined,
    createAgentRunPendingInput: async () => undefined,
    readLatestDurableHitlGateArtifact: async () => null,
  };
});
vi.mock("../trigger-store", () => ({
  readRunTriggerByRunId: async () => (state.trigger ? { ...state.trigger } : null),
  // The real upsert: a write that names no release stamp leaves it as it is, and one that
  // names the lease of an installation writes for its holder only.
  createOrUpdateRunTrigger: async ({ installLease, ...input }: Row) => {
    if (installLease !== undefined && state.intent?.leaseToken !== installLease) throw Object.assign(new Error("the lease is lost"), { name: "InstallLeaseLostError" });
    state.trigger = { releasedAt: null, stoppedAt: null, lastFiredAt: null, ...state.trigger, ...input };
  },
  deleteRunTriggerByRunId: async () => void (state.trigger = null),
  markTriggerReleasedInDb: async () => void Object.assign(state.trigger!, { releasedAt: new Date() }),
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
    const answer = state.claim.then(() => body(state.trigger ? { ...state.trigger } : null));
    state.claim = answer.catch(() => undefined);
    return answer;
  },
}));
vi.mock("../trigger-schedule-proposal-store", () => ({
  ProposalAlreadyConsumedError: class extends Error {},
  readInstallIntent: async () => state.intent,
  // The real one gives out an intent whose lease has ended, with a lease of its own.
  claimPendingInstallIntents: async () => {
    if (state.intent?.status !== "installing" || (state.intent.leaseEndsAt as number) > Date.now()) return [];
    state.takenOver += 1;
    state.intent = { ...state.intent, leaseToken: `lease-${state.takenOver + 1}`, leaseEndsAt: Date.now() + 60_000 };
    return [state.intent];
  },
  // The real ones write only for the holder of the lease.
  markInstallIntentArmed: async (_run: string, leaseToken: string) => {
    const hook = state.duringArm;
    state.duringArm = null;
    if (hook) await hook();
    if (state.intent?.leaseToken === leaseToken) state.intent = { ...state.intent, armedAt: new Date() };
  },
  markInstallIntentDone: async (_run: string, leaseToken: string) => {
    if (state.intent?.leaseToken !== leaseToken) return false;
    state.intent = { ...state.intent, status: "done", leaseToken: null };
    return true;
  },
  releaseInstallIntent: async (_run: string, leaseToken: string) => {
    if (state.intent?.leaseToken !== leaseToken) return "not-owned";
    state.intent = { ...state.intent, status: "pending", leaseToken: null };
    return "retry";
  },
  parkInstallIntent: async (_run: string, leaseToken: string) => {
    if (state.intent?.leaseToken === leaseToken) state.intent = { ...state.intent, status: "failed", leaseToken: null };
  },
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
// A run waits for the skill choice only where a case says so.
vi.mock("../recommendation-hold", () => ({
  maybeHoldRunForRecommendation: async () => {
    const hook = state.duringHold;
    state.duringHold = null;
    if (hook) await hook();
    return { held: state.held };
  },
}));
vi.mock("../runtime-install-gate", () => ({ assertAgentPackageRunnable: async () => null }));
vi.mock("@/lib/background-jobs", () => ({
  BACKGROUND_JOB_NAMES: { AGENT_RUN_TRIGGER_RELEASE: "release" },
  enqueueBackgroundJob: async (_name: string, data: { runId: string }, options: { delay?: number; jobId?: string } = {}) => {
    if (state.jobs.some((job) => job.id === options.jobId)) return;
    state.jobs.push({ id: options.jobId, data, dueAt: Date.now() + (options.delay ?? 0), at: "waiting" });
    const hook = state.duringEnqueue;
    state.duringEnqueue = null;
    if (hook) await hook();
  },
  ensureBackgroundJobRuntime: async () => ({
    queue: {
      // A recurring schedule: no case here waits for one of its times.
      upsertJobScheduler: async () => undefined,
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
  assertAgentRunReadyByPackage: async () => {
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
import { SAVE_SCHEDULE_REFUSALS, setRunTriggerForActor, updateRunTriggerScheduleForActor } from "../trigger-service";
import { driveInstall, installScheduleForIntent, resolveProposalForReader, resolveProposalForRun } from "../trigger-schedule-proposal-service";
import { resolveBoundReference } from "@/lib/lifecycle/bound-reference-resolver";
import { encodeScheduleRunRef } from "@/lib/lifecycle/lifecycle-card-ref";

const RUN = "run-6981";
const OWNER = { userId: "user-1", source: "ui" as const };
const READER = { userId: "user-1", orgId: "org-1" };
const FIRST = "2027-01-12T10:00:00.000Z";
const SECOND = "2027-01-12T12:00:00.000Z";
const at = (iso: string) => ({ kind: "scheduled" as const, runAt: iso.slice(0, 16), timezone: "UTC" });
const save = (iso: string, actor: Parameters<typeof updateRunTriggerScheduleForActor>[0] = OWNER) => updateRunTriggerScheduleForActor(actor, { runId: RUN, schedule: at(iso) });
const FINISHED = "This run has already finished \u2014 it can't be run again. Start a new run instead.";
const STARTED = "This run has already started, so a time can't start it. Start a new run to schedule it.";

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
    run: { id: RUN, templateId: "template-1", status: "pending_trigger", lifecycleMoment: "schedule", runBy: "user-1", orgId: "org-1", inputParams: {} },
    trigger: null, jobs: [], starts: [], missing: [], duringCheck: null, beforeClaim: null, consumed: null, intent: null,
    claim: Promise.resolve(), duringEnqueue: null, duringArm: null, duringRunRead: null, duringHold: null, held: false, takenOver: 0,
  });
  expect(await setRunTriggerForActor(OWNER, { runId: RUN, triggerType: "scheduled", scheduledAt: FIRST.slice(0, 16), timezone: "UTC" })).toMatchObject({ ok: true });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const admin = { actor: { actorType: "human", source: "ui", userId: "user-2" }, roles: { platformRole: "platform_admin" } } as const;
/** The window below the card on the run page: its real resolver over the same card and row. */
async function theWindow() {
  vi.stubEnv("BETTER_AUTH_SECRET", "test-secret-6981");
  return resolveBoundReference({
    ref: encodeScheduleRunRef({ runId: RUN })!,
    actorCtx: { actor: { actorType: "human", source: "ui", userId: READER.userId }, orgId: READER.orgId, roleHints: {} } as never,
    ports: {
      enforceRunRead: async () => true,
      readArmedSchedule: async () => card(),
      readRunTrigger: async () => state.trigger as never,
    } as never,
  });
}
const bothCards = async () => [await card(), await cardInTheConversation()];

// red-first-pin: a one-off whose start was refused for a missing connection while its installation is pending no card offers the save, and the save is refused -6981
// red-first-pin: a one-off whose start was refused for a missing connection while its installation is installing no card offers the save, and the save is refused -6981
describe("a one-off whose start was refused for a missing connection", () => {
  beforeEach(async () => {
    state.missing = ["Made-up CRM"];
    await clockTo("2027-01-12T10:05:00.000Z");
    expect(state.starts).toEqual([]);
  });

  it("takes a new time on its card, and the run starts at that time, once -6981", async () => {
    expect((await card()).canSave).toBe(true);
    expect(await save(SECOND)).toEqual({ ok: true, runId: RUN });
    state.missing = [];
    await clockTo("2027-01-12T11:59:59.000Z");
    expect(state.starts).toEqual([]);
    await clockTo("2027-01-13T12:00:00.000Z");
    expect(state.starts).toEqual([SECOND]);
    expect((await card()).canSave).toBe(false);
  });

  it("both cards and the window take the new time, and the cards say nothing new -6981", async () => {
    for (const shown of await bothCards()) expect(shown).toMatchObject({ canSave: true, saveRefusal: null });
    expect(await theWindow()).toMatchObject({ kind: "armed_schedule_form", canSave: true, refusal: null });
  });

  const install = (status: string) => ({ status, triggerType: "scheduled", scheduledAt: new Date(FIRST), cronExpression: null, timezone: "UTC" });

  // The installer writes the first time again, so a new one would be lost.
  it.each(["pending", "installing"])("while its installation is %s no card offers the save, and the save is refused -6981", async (status) => {
    state.intent = install(status);
    for (const shown of await bothCards()) expect(shown).toMatchObject({ canSave: false, saveRefusal: null });
    expect(await save(SECOND)).toEqual({ ok: false, error: SAVE_SCHEDULE_REFUSALS.firedOneOff });
    expect(state.trigger).toMatchObject({ scheduledAt: new Date(FIRST) });
  });

  it.each(["done", "failed"])("once its installation is %s both cards offer the save, and it is taken -6981", async (status) => {
    state.intent = install(status);
    for (const shown of await bothCards()) expect(shown).toMatchObject({ canSave: true, saveRefusal: null });
    expect(await save(SECOND)).toEqual({ ok: true, runId: RUN });
    expect(state.trigger).toMatchObject({ scheduledAt: new Date(SECOND) });
  });

  it("an administrator may set the new time -6981", async () => {
    const other = { ...READER, userId: "user-2" };
    expect(settled(await resolveProposalForRun(RUN, other, admin)).canSave).toBe(true);
    expect(await save(SECOND, { userId: "user-2", source: "ui" })).toEqual({ ok: false, error: "forbidden" });
    expect(await save(SECOND, { userId: "user-2", source: "ui", role: "admin" })).toEqual({ ok: true, runId: RUN });
    expect(state.trigger).toMatchObject({ scheduledAt: new Date(SECOND) });
    state.missing = [];
    await clockTo("2027-01-13T12:00:00.000Z");
    expect(state.starts).toEqual([SECOND]);
  });

  it("a second missed time leaves the next one free -6981", async () => {
    expect(await save(SECOND)).toMatchObject({ ok: true });
    await clockTo("2027-01-12T12:05:00.000Z");
    expect(state.starts).toEqual([]);
    expect((await card()).canSave).toBe(true);
    state.missing = [];
    expect(await save("2027-01-12T14:00:00.000Z")).toMatchObject({ ok: true });
    await clockTo("2027-01-13T12:00:00.000Z");
    expect(state.starts).toEqual(["2027-01-12T14:00:00.000Z"]);
  });

  // Its setup form is still open: the end of setup is what it waits for.
  it("a run at its open setup form takes the new time -6981", async () => {
    state.run.status = "pending_approval";
    for (const shown of await bothCards()) expect(shown).toMatchObject({ canSave: true, saveRefusal: null });
    expect(await save(SECOND)).toEqual({ ok: true, runId: RUN });
    expect(state.trigger).toMatchObject({ triggerType: "scheduled", scheduledAt: new Date(SECOND), releasedAt: null });
    for (const shown of await bothCards()) expect(shown.schedule).toEqual(at(SECOND));
  });
});

// The lease of an installation ends after a minute: a second worker can take it over while the first one sleeps.
describe("an installation whose worker sleeps past its lease", () => {
  const firstWorker = (kind: object = {}) => {
    state.intent = {
      runId: RUN, orgId: "org-1", requestedBy: OWNER.userId, triggerType: "scheduled", scheduledAt: new Date(FIRST),
      cronExpression: null, timezone: "UTC", status: "installing", leaseToken: "lease-1", leaseEndsAt: Date.now() + 60_000, armedAt: null, ...kind,
    };
    return state.intent as never;
  };
  const secondWorker = () => {
    vi.setSystemTime(Date.now() + 61_000);
    return driveInstall(RUN);
  };
  /** The first worker wakes up after the owner saved a new time: it reports no installation and writes nothing. */
  async function wakesUpLate(first: () => Promise<unknown>) {
    const saved = { ...state.trigger };
    expect(saved).toMatchObject({ scheduledAt: new Date(SECOND) });
    const jobs = state.jobs.map((job) => job.id);
    expect(await first()).toBe("retry");
    expect(state.trigger).toEqual(saved);
    expect(state.jobs.map((job) => job.id)).toEqual(jobs);
  }
  async function theNewTimeStarts() {
    state.missing = [];
    await clockTo("2027-01-13T12:00:00.000Z");
    expect(state.starts).toEqual([SECOND]);
  }
  beforeEach(() => {
    Object.assign(state, { trigger: null, jobs: [], missing: ["Made-up CRM"] });
    state.run.status = "pending_input";
  });

  it("before its first write: the second worker finishes, and a missed start takes the new time -6981", async () => {
    const early = firstWorker();
    await secondWorker();
    expect(state).toMatchObject({ takenOver: 1, intent: { status: "done" } });
    await clockTo("2027-01-12T10:05:00.000Z");
    expect(state.starts).toEqual([]);
    expect(await save(SECOND)).toEqual({ ok: true, runId: RUN });
    await wakesUpLate(() => installScheduleForIntent(early));
    await theNewTimeStarts();
  });

  it("before it starts the run at once: the second worker is refused, and the time saved since stays -6981", async () => {
    const early = firstWorker({ triggerType: "immediate", scheduledAt: null });
    await secondWorker();
    expect(state).toMatchObject({ takenOver: 1, intent: { status: "failed" }, trigger: null });
    expect(await setRunTriggerForActor(OWNER, { runId: RUN, triggerType: "scheduled", scheduledAt: SECOND.slice(0, 16), timezone: "UTC" })).toMatchObject({ ok: true });
    state.missing = [];
    await wakesUpLate(() => installScheduleForIntent(early));
    expect(state.starts).toEqual([]);
    await theNewTimeStarts();
  });

  it.each(["duringArm", "duringEnqueue"] as const)("%s: nobody takes the installation over, and it is finished once -6981", async (step) => {
    const woken = Promise.withResolvers<void>();
    const asleep = new Promise<void>((resolve) => {
      state[step] = async () => { resolve(); await woken.promise; };
    });
    const first = installScheduleForIntent(firstWorker());
    await asleep;
    const second = secondWorker();
    // Time for the second worker, if nothing keeps it waiting.
    await new Promise((resolve) => setTimeout(resolve, 100));
    woken.resolve();
    expect(await first).toBe("installed");
    await second;
    expect(state).toMatchObject({ takenOver: 0, intent: { status: "done", leaseToken: null } });
    expect(await save(SECOND)).toEqual({ ok: true, runId: RUN });
    await theNewTimeStarts();
  });

  // The claim ends with its connection, and the worker that held it does not notice.
  describe("and the connection of its claim is cut", () => {
    /** Runs the first worker up to `step`; meanwhile the others finish. Returns what it reports. */
    async function cutAt(step: "duringRunRead" | "duringArm" | "duringEnqueue" | "duringHold", kind: object, others: () => Promise<unknown>) {
      let saved: unknown;
      const intent = firstWorker(kind);
      state[step] = async () => {
        state.claim = Promise.resolve();
        await others();
        saved = { ...state.trigger };
      };
      const reported = await installScheduleForIntent(intent);
      expect(state.takenOver).toBe(1);
      expect(state.trigger).toEqual(saved);
      return reported;
    }

    it.each(["duringRunRead", "duringArm", "duringEnqueue"] as const)("%s: the time saved since stays, and only that one starts the run -6981", async (step) => {
      const reported = await cutAt(step, {}, async () => {
        await secondWorker();
        expect(state.intent).toMatchObject({ status: "done" });
        expect(await save(SECOND)).toEqual({ ok: true, runId: RUN });
      });
      expect(reported).toBe("retry");
      expect(state.trigger).toMatchObject({ scheduledAt: new Date(SECOND) });
      await theNewTimeStarts();
    });

    /** A start at once is cut while it asks for the skill choice; the second worker is refused, and the owner saves. */
    const cutAtOnce = (schedule: object) => {
      state.missing = [];
      return cutAt("duringHold", { triggerType: "immediate", scheduledAt: null }, async () => {
        state.missing = ["Made-up CRM"];
        await secondWorker();
        expect(state.intent).toMatchObject({ status: "failed" });
        expect(await setRunTriggerForActor(OWNER, { runId: RUN, timezone: "UTC", ...schedule } as never)).toMatchObject({ ok: true });
      });
    };

    it("a start at once that waits for the skill choice leaves the time saved since -6981", async () => {
      state.held = true;
      expect(await cutAtOnce({ triggerType: "scheduled", scheduledAt: SECOND.slice(0, 16) })).toBe("retry");
      expect(state.trigger).toMatchObject({ scheduledAt: new Date(SECOND) });
      expect(state.starts).toEqual([]);
      await theNewTimeStarts();
    });

    it("a start at once that still starts the run leaves the recurring schedule saved since -6981", async () => {
      expect(await cutAtOnce({ triggerType: "recurring", cronExpression: "0 9 * * 1" })).toBe("retry");
      expect(state.trigger).toMatchObject({ triggerType: "recurring", cronExpression: "0 9 * * 1", releasedAt: null });
      expect(state.starts).toHaveLength(1);
    });
  });
});

// red-first-pin: a one-off that was not released, on a run that no time can start waiting_trigger: card, window and save answer as they did -6981
// red-first-pin: a one-off that was not released, on a run that no time can start running: card, window and save answer as they did -6981
// red-first-pin: a one-off that was not released, on a run that no time can start completed: card, window and save answer as they did -6981
// red-first-pin: a one-off that was not released, on a run that no time can start failed: card, window and save answer as they did -6981
// red-first-pin: a one-off that was not released, on a run that no time can start stopped: card, window and save answer as they did -6981
describe("a one-off that was not released, on a run that no time can start", () => {
  it.each([
    ["waiting_trigger", STARTED],
    ["running", STARTED],
    ["completed", FINISHED],
    ["failed", FINISHED],
    ["stopped", FINISHED],
  ])("%s: card, window and save answer as they did -6981", async (status, error) => {
    state.run.status = status;
    for (const shown of await bothCards()) expect(shown).toMatchObject({ canSave: true, saveRefusal: null });
    expect(await save(SECOND)).toEqual({ ok: false, error });
    vi.setSystemTime(Date.parse(FIRST) + 90_000);
    for (const shown of await bothCards()) expect(shown).toMatchObject({ canSave: false, saveRefusal: null });
    const refusal = SAVE_SCHEDULE_REFUSALS.firedOneOff;
    expect(await theWindow()).toMatchObject({ kind: "armed_schedule_form", canSave: false, refusal });
    expect(await save(SECOND)).toEqual({ ok: false, error: refusal });
    expect(state.trigger).toMatchObject({ triggerType: "scheduled", scheduledAt: new Date(FIRST), releasedAt: null });
  });
});

// red-first-pin: a one-off that did run still refuses a new time, on the card and in the save -6981
describe("a one-off that did run", () => {
  it("still refuses a new time, on the card and in the save -6981", async () => {
    await clockTo("2027-01-12T10:05:00.000Z");
    expect(state.starts).toEqual([FIRST]);
    for (const shown of await bothCards()) expect(shown).toMatchObject({ canSave: false, saveRefusal: null });
    expect(await save(SECOND)).toEqual({ ok: false, error: SAVE_SCHEDULE_REFUSALS.released });
    await clockTo("2027-01-13T12:00:00.000Z");
    expect(state.starts).toEqual([FIRST]);
  });
});

// red-first-pin: the time passes while the card saves the release has the claim first: the new time is refused, and the run starts once -6981
describe("the time passes while the card saves", () => {
  it("the release has the claim first: the new time is refused, and the run starts once -6981", async () => {
    state.beforeClaim = () => clockTo("2027-01-12T10:00:01.000Z");
    expect(await save(SECOND)).toEqual({ ok: false, error: expect.stringMatching(/already (fired|been released)/) });
    expect(state.trigger).toMatchObject({ scheduledAt: new Date(FIRST), releasedAt: expect.any(Date) });
    await clockTo("2027-01-13T12:00:00.000Z");
    expect(state.starts).toEqual([FIRST]);
  });

  it("right after the save has looked at it: the new time counts -6981", async () => {
    // The first look finds the time ahead; it has passed before the save goes on.
    const looked = vi.fn(() => queueMicrotask(() => vi.setSystemTime(Date.parse(FIRST) + 1)));
    const first = new Date(FIRST);
    first.getTime = () => {
      if (!looked.mock.calls.length) looked();
      return Date.parse(FIRST);
    };
    vi.setSystemTime(Date.parse(FIRST) - 1);
    state.trigger!.scheduledAt = first;
    expect(await save(SECOND)).toEqual({ ok: true, runId: RUN });
    expect(looked).toHaveBeenCalledTimes(1);
    expect(state.trigger).toMatchObject({ scheduledAt: new Date(SECOND) });
    await clockTo("2027-01-13T12:00:00.000Z");
    expect(state.starts).toEqual([SECOND]);
  });

  it("the release is refused for a missing connection: the new time counts -6981", async () => {
    state.missing = ["Made-up CRM"];
    state.beforeClaim = () => clockTo("2027-01-12T10:00:01.000Z");
    expect(await save(SECOND)).toMatchObject({ ok: true });
    state.missing = [];
    await clockTo("2027-01-13T12:00:00.000Z");
    expect(state.starts).toEqual([SECOND]);
  });

  it("the release still checks the connection: the new time counts, and the run starts once -6981", async () => {
    let during: unknown;
    state.duringCheck = async () => {
      during = await save(SECOND);
    };
    await clockTo("2027-01-13T12:00:00.000Z");
    expect(during).toMatchObject({ ok: true });
    expect(state.starts).toEqual([SECOND]);
  });
});

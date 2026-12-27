/**
 * A SCHEDULE SET WHILE THE SETUP FORM IS STILL OPEN IS HONOURED (cinatra#6940).
 *
 * The defect: the setup hand-off in the run executor was taken only when the run
 * had no trigger row. A row written while the run was `pending_approval` made the
 * executor skip it, and on an agent without a held step nothing else waits, so the
 * run started the moment the setup form was submitted: a one-off lost its time, a
 * recurring schedule got one run nobody asked for.
 *
 * REAL CODE: the trigger service (`setRunTriggerForActor`), the queue registration
 * (`scheduleTrigger`), the release job, the lifecycle coordinator, the trigger gate
 * and the run executor up to its `queued -> running` move, which is the start.
 * DOUBLES: the stores, the queue, Redis and the trigger claim, in memory. The claim
 * is a real queue per run: a second claimant waits for the first. The run
 * store moves a status only along the real table of legal moves and only from the
 * status the run is in. Submitting the setup form is its two effects
 * (`approveReviewTaskInternal`): `pending_approval -> queued`, and the resume job.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
type Job = { name: string; data: Row; id?: string; dueAt: number };

const state = vi.hoisted(() => ({
  install: null as Row | null,
  runs: new Map<string, Record<string, unknown>>(),
  triggers: new Map<string, Record<string, unknown>>(),
  template: {} as Record<string, unknown>,
  redis: new Set<string>(),
  jobs: [] as Array<{ name: string; data: Record<string, unknown>; id?: string; dueAt: number }>,
  schedulers: new Map<string, Record<string, unknown>>(),
  interrupts: new Map<string, Record<string, unknown>>(),
  starts: [] as Array<{ runId: string; at: string }>,
  moments: new Map<string, unknown>(),
  connectionMissing: false,
  beforeMove: null as null | ((from: string, to: string) => Promise<void>),
  claims: new Map<string, Promise<unknown>>(),
  claimWaits: 0,
  claimUnavailable: 0,
  beforeClaim: null as null | (() => Promise<unknown>),
  beforeSave: null as null | (() => Promise<unknown>),
}));
const STARTED = "the run started (test stop)";

vi.mock("@/lib/auth-session", async (original) => ({
  ...await original<object>(),
  resolveOrgRoleForUser: vi.fn(async () => "member"),
}));
vi.mock("@cinatra-ai/agent-ui-protocol/server", async (original) => ({
  ...await original<object>(),
  publishAgUiEvent: async (id: string, event: Row) => {
    if (event.type === "INTERRUPT") state.interrupts.set(id, event);
  },
  publishA2UiEvent: async () => undefined,
  readLatestAgUiInterrupt: async (id: string) => state.interrupts.get(id) ?? null,
}));
vi.mock("../store", async () => {
  const { RunTransitionError, __LEGAL_TRANSITIONS__ } = await import("../run-status");
  return {
    RunTransitionError,
    readAgentRunById: async (id: string) => {
      const row = state.runs.get(id);
      return row ? { ...row } : null;
    },
    transitionRunStatus: async (runId: string, from: string, to: string, extra?: { error?: string }) => {
      const hook = state.beforeMove;
      if (hook) await hook(from, to);
      const refuse = (code: string) => new RunTransitionError({ code, runId, from, to } as never);
      if (!__LEGAL_TRANSITIONS__.has(`${from}->${to}`)) throw refuse("illegal_transition");
      const row = state.runs.get(runId);
      if (!row || row.status !== from) throw refuse("stale_from_status");
      row.status = to;
      if (extra?.error !== undefined) row.error = extra.error;
      if (to === "running") {
        state.starts.push({ runId, at: new Date().toISOString() });
        throw new Error("the run started (test stop)");
      }
    },
    createAgentRunPendingInput: async (input: Record<string, unknown>) => {
      const row = { ...input, id: `copy-${state.runs.size}`, status: "pending_input", lifecycleMoment: null };
      if (typeof input.withinCreateTx === "function") await input.withinCreateTx({}, row);
      state.runs.set(row.id, row);
      return { ...row };
    },
    recordRunLifecycleMoment: async (input: { runId: string; moment: unknown }) => {
      state.moments.set(input.runId, input.moment);
      const row = state.runs.get(input.runId);
      if (row) row.lifecycleMoment = input.moment;
    },
    readAgentTemplateById: async () => ({ ...state.template }),
    readAgentTemplateByPackageName: async () => null,
    readAgentTemplates: async () => ({ items: [] }),
    readAgentTemplateVersionById: async () => null,
    readAgentTemplateVersionBySemver: async () => null,
    assertAgentRunDispatchAuthorized: async () => undefined,
    readRunPauseSteps: async () => null,
    findSavedConnectionForAgentUrl: () => null,
    updateAgentRunInputParams: async () => undefined,
    writeDurableHitlGateArtifact: async () => undefined,
  };
});
vi.mock("../runtime-install-gate", () => ({ assertAgentPackageRunnable: async () => null }));
vi.mock("../trigger-schedule-proposal-store", () => ({
  readProposalConsume: async () => null,
  readProposalInputs: async () => ({
    userId: "user-1", orgId: "org-1", templateId: "template-1", inputParams: '{"topic":"orchards"}',
  }),
  spendProposalWithinTx: async (_tx: unknown, input: { install: Row; runId: string; orgId: string; consumedBy: string }) => {
    state.install = { ...input.install, runId: input.runId, orgId: input.orgId, requestedBy: input.consumedBy, leaseToken: "lease" };
  },
  claimPendingInstallIntents: async () => state.install ? [state.install] : [],
  markInstallIntentArmed: async () => undefined,
  markInstallIntentDone: async () => { state.install = null; },
}));
vi.mock("../trigger-store", () => {
  const stamp = (runId: string, patch: Record<string, unknown>) => {
    const row = state.triggers.get(runId);
    if (row) Object.assign(row, patch);
  };
  return {
    readRunTriggerByRunId: async (runId: string) => {
      const row = state.triggers.get(runId);
      return row ? { ...row } : null;
    },
    // The real upsert: a write that names no release stamp leaves it as it is.
    createOrUpdateRunTrigger: async (input: Record<string, unknown>) => {
      const hook = state.beforeSave;
      state.beforeSave = null;
      if (hook) await hook();
      state.triggers.set(input.runId as string, {
        releasedAt: null,
        lastFiredAt: null,
        stoppedAt: null,
        ...state.triggers.get(input.runId as string),
        scheduledAt: null,
        cronExpression: null,
        ...input,
      });
    },
    deleteRunTriggerByRunId: async (runId: string) => void state.triggers.delete(runId),
    markTriggerReleasedInDb: async (runId: string) => stamp(runId, { releasedAt: new Date() }),
    markTriggerFiredInDb: async (runId: string) => stamp(runId, { lastFiredAt: new Date() }),
    stopRunTriggerInDb: async (runId: string) => stamp(runId, { stoppedAt: new Date(), enabled: false }),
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
      const hook = state.beforeClaim;
      state.beforeClaim = null;
      if (hook) await hook();
      const { readRunTriggerByRunId } = await import("../trigger-store");
      const before = state.claims.get(runId);
      const mine = (async () => {
        if (before) {
          state.claimWaits += 1;
          await before.catch(() => undefined);
          state.claimWaits -= 1;
        }
        return body(await readRunTriggerByRunId(runId));
      })();
      state.claims.set(runId, mine);
      try {
        return await mine;
      } finally {
        if (state.claims.get(runId) === mine) state.claims.delete(runId);
      }
    },
  };
});
vi.mock("@/lib/background-jobs", () => ({
  BACKGROUND_JOB_NAMES: { AGENT_RUN_TRIGGER_RELEASE: "release", AGENT_BUILDER_EXECUTION: "execute" },
  enqueueBackgroundJob: async (name: string, data: Record<string, unknown>, options: { delay?: number; jobId?: string } = {}) => {
    state.jobs.push({ name, data, id: options.jobId, dueAt: Date.now() + (options.delay ?? 0) });
  },
  ensureBackgroundJobRuntime: async () => ({
    queue: {
      upsertJobScheduler: async (id: string, repeat: Record<string, unknown>, job: Record<string, unknown>) =>
        void state.schedulers.set(id, { ...repeat, starts: job.data }),
      removeJobScheduler: async (id: string) => void state.schedulers.delete(id),
      getJob: async (id: string) => {
        const job = state.jobs.find((queued) => queued.id === id);
        return job ? { remove: async () => void state.jobs.splice(state.jobs.indexOf(job), 1) } : null;
      },
    },
  }),
  getRedisConnection: async () => ({
    exists: async (key: string) => (state.redis.has(key) ? 1 : 0),
    set: async (key: string) => void state.redis.add(key),
    del: async (key: string) => void state.redis.delete(key),
  }),
}));
vi.mock("@/lib/agent-run-enqueue", () => ({
  enqueueAgentRun: async (data: Record<string, unknown>) => {
    state.jobs.push({ name: "execute", data, dueAt: Date.now() });
  },
  enqueueDepsForTemplate: () => ({}),
}));
vi.mock("@/lib/pm-integration-providers", () => ({
  readRunTriggerPmState: async () => ({ kind: "no-provider" }),
  syncRunTriggerPmTask: async () => undefined,
  deleteRunTriggerPmTask: async () => undefined,
}));
vi.mock("@/lib/agent-run-readiness", () => ({
  assertAgentRunReadyByPackage: async () =>
    state.connectionMissing ? { unconfiguredConnectors: [{ displayName: "Made-up", packageName: "@example/made-up" }] } : null,
}));
vi.mock("@/lib/authz", () => ({ logAuditEvent: async () => undefined, POLICY_VERSION: "test" }));
vi.mock("../recommendation-hold", () => ({ maybeHoldRunForRecommendation: async () => ({ held: false }) }));
vi.mock("@/lib/org-write/authority", async (orig) => ({
  ...(await orig<typeof import("@/lib/org-write/authority")>()),
  verifySessionAuthority: async () => ({}),
}));
vi.mock("@/lib/org-write/agent-run-authority-mint", () => ({
  mintAgentRunExecutionAuthority: () => ({}),
  mintTriggerReleaseAuthority: () => ({}),
}));
vi.mock("@/lib/org-write/run-creation-authority", () => ({ resolveRunCreationAuthority: async () => ({}) }));
vi.mock("@/lib/org-write/dispatch-freeze", () => ({
  readOrgArchivedAtForDispatch: async () => false,
  OrganizationArchivedDispatchError: class extends Error {},
}));
vi.mock("../agent-run-serde", async (orig) => ({
  ...(await orig<typeof import("../agent-run-serde")>()),
  assertAgentRunScopeAuthorized: async () => undefined,
  assertAgentRunDispatchAuthorized: async () => undefined,
}));
vi.mock("@/lib/agents-store", () => ({ getAssignedSkillIdsForAgent: async () => [] }));
vi.mock("@/lib/agent-run-skills-used", () => ({ snapshotSkillsAtRunStart: async () => undefined }));
vi.mock("@/lib/run-selected-skill-revisions", () => ({
  clearRunSelectedSkillRevisionsBeforeStart: () => 0,
  replaceRunSelectedSkillRevisionsBeforeStart: () => true,
  readRunSelectedSkillRevisions: () => [],
}));
vi.mock("../recommendation-interception", async (orig) => ({
  ...(await orig<typeof import("../recommendation-interception")>()),
  autoApplyHeadlessRecommendation: async () => undefined,
}));
vi.mock("../skill-autosave", () => ({ runSkillAutosaveOnRunCompletion: async () => undefined }));
vi.mock("../wayflow-url", async (orig) => ({
  ...(await orig<typeof import("../wayflow-url")>()),
  resolveWayflowUrl: () => "http://made-up.example.invalid",
}));
vi.mock("@cinatra-ai/a2a", async (orig) => ({
  ...(await orig<typeof import("@cinatra-ai/a2a")>()),
  createExternalA2AClient: async () => {
    throw new Error("nothing is sent in this test");
  },
}));

import { mintTriggerScheduleProposalToken } from "@/lib/trigger-schedule-proposal-token";
import { confirmTriggerScheduleProposal } from "../trigger-schedule-proposal-service";
import { DEFAULT_RECURRING_CONFIG } from "../trigger-recurrence";
import { runAgentBuilderExecutionJob, TriggerGateClosedError } from "../execution";
import { runAgentRunTriggerReleaseJob } from "../trigger-release-job";
import { deleteRunTriggerForActor, setRunTriggerForActor } from "../trigger-service";

const RUN = "run-6940";
const ACTOR = { userId: "user-1", source: "ui" as const };
const SETUP_OPEN = "2027-01-12T08:00:00.000Z";
const SUBMITTED = "2027-01-12T08:10:00.000Z";
const CHOSEN = "2027-01-12T10:00:00.000Z";
const ONE_OFF = { triggerType: "scheduled" as const, scheduledAt: "2027-01-12T10:00", timezone: "UTC" };
const DAILY = { triggerType: "recurring" as const, cronExpression: "0 10 * * *", timezone: "UTC" };

const jobs = state.jobs as Job[];
const status = () => state.runs.get(RUN)?.status;

async function deliverDueJobs(): Promise<void> {
  for (;;) {
    const i = jobs.findIndex((job) => job.dueAt <= Date.now());
    if (i < 0) return;
    const [job] = jobs.splice(i, 1);
    try {
      if (job.name === "release") await runAgentRunTriggerReleaseJob(job.data as never, "release");
      else await runAgentBuilderExecutionJob(job.data as never, "execute");
    } catch (err) {
      // A run held at a gated step goes back to the queue with a delay.
      // The worker's own handling (src/lib/background-jobs-registry.ts).
      if (err instanceof TriggerGateClosedError) {
        jobs.push({ ...job, data: { ...job.data, gateAttempt: err.nextAttempt }, dueAt: Date.now() + err.delayMs });
      }
      else if (!(err instanceof Error && err.message === STARTED)) throw err;
    }
  }
}

/** Lets the time run to `until`, delivering every job when it is due. */
async function clockTo(until: string): Promise<void> {
  const end = Date.parse(until);
  for (;;) {
    await deliverDueJobs();
    const next = Math.min(...jobs.map((job) => job.dueAt));
    if (next > end) break;
    vi.setSystemTime(next);
  }
  vi.setSystemTime(end);
}

/** The person sends the last answer of the setup form. */
async function submitSetup(): Promise<void> {
  const run = state.runs.get(RUN)!;
  expect(run.status).toBe("pending_approval");
  run.status = "queued";
  run.inputParams = { topic: "an answer" };
  jobs.push({ name: "execute", data: { runId: RUN, resumedFromSetup: true }, dueAt: Date.now() });
  await deliverDueJobs();
}

/** One time of the registered recurring schedule. */
async function tick(at: string, runId = RUN): Promise<void> {
  await clockTo(at);
  expect(state.schedulers.size).toBe(1);
  jobs.push({ name: "release", data: { runId }, dueAt: Date.now() });
  await deliverDueJobs();
}

/**
 * Lets another writer act exactly between the executor's read of the schedule and
 * its arm, and goes on when that writer is done or provably waits for the claim.
 * Answers with that writer's own result.
 */
function atTheArm<T>(act: () => Promise<T>): () => Promise<T> {
  let writer: Promise<T> | undefined;
  state.beforeMove = async (from, to) => {
    if (`${from}->${to}` !== "pending_trigger->armed") return;
    state.beforeMove = null;
    writer = act();
    let done = false;
    const settle = () => void (done = true);
    writer.then(settle, settle);
    while (!done && state.claimWaits === 0) await new Promise((resolve) => setImmediate(resolve));
  };
  return async () => {
    if (!writer) throw new Error("the executor never came to the arm");
    return writer;
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(SETUP_OPEN) });
  vi.stubEnv("BETTER_AUTH_SECRET", "test-secret-for-lifecycle-refs");
  for (const level of ["log", "info", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation(() => undefined);
  }
  for (const store of [state.runs, state.triggers, state.redis, state.schedulers, state.moments, state.claims]) store.clear();
  jobs.length = 0;
  state.interrupts.clear();
  state.starts.length = 0;
  state.connectionMissing = false;
  state.beforeMove = null;
  state.claimWaits = 0;
  state.claimUnavailable = 0;
  state.beforeClaim = null;
  state.beforeSave = null;
  state.template = {
    id: "template-1",
    orgId: "org-1",
    name: "Made-up agent",
    status: "published",
    sourceType: "agent_builder",
    packageName: "@example/made-up-agent",
    packageVersion: null,
    type: "leaf",
    compiledPlan: [],
    taskSpec: null,
    inputSchema: { properties: { topic: { type: "string" } }, required: ["topic"] },
    approvalPolicy: null,
    agentDependencies: null,
    triggerMode: "full",
    gatedSteps: [],
    lifecycleConfig: null,
  };
  state.runs.set(RUN, {
    id: RUN,
    templateId: "template-1",
    // The setup form is open, and the run says so.
    status: "pending_approval",
    lifecycleMoment: "hitl",
    inputParams: {},
    runBy: ACTOR.userId,
    orgId: "org-1",
    projectId: null,
    versionId: null,
    packageVersion: null,
    sourceType: "agent_builder",
    parentRunId: null,
    humanPresent: true,
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

// Only an agent with a held step waits at the gate, so each row is asked of both.
const AGENTS: [string, { stepId: string; riskClass: string }[]][] = [
  ["without a held step", []],
  ["with a held step", [{ stepId: "send", riskClass: "send" }]],
];

async function confirmChatSchedule(kind: "scheduled" | "recurring") {
  state.runs.clear();
  const actor = { userId: ACTOR.userId, orgId: "org-1" };
  const proposal = mintTriggerScheduleProposalToken({
    ...actor, templateId: "template-1",
    schedule: kind === "scheduled"
      ? { kind, timezone: "UTC", runAt: ONE_OFF.scheduledAt }
      : { kind, timezone: "UTC", selection: { ...DEFAULT_RECURRING_CONFIG, frequency: "daily", hour: 10 } },
  });
  const result = await confirmTriggerScheduleProposal(actor, proposal!.token);
  if (!result.ok) throw new Error(result.error);
  return result;
}

it.each(["scheduled", "recurring"] as const)("starts a confirmed %s schedule with the answers from chat", async (kind) => {
  const result = await confirmChatSchedule(kind);
  await clockTo("2027-01-12T09:59:59.000Z");
  expect(state.starts).toEqual([]);
  if (kind === "scheduled") {
    await clockTo(CHOSEN);
    await deliverDueJobs();
    expect(state.starts).toEqual([{ runId: result.runId, at: CHOSEN }]);
  } else {
    const next = "2027-01-13T10:00:00.000Z";
    await tick(CHOSEN, result.runId);
    await tick(next, result.runId);
    expect(state.starts.map(({ at }) => at)).toEqual([CHOSEN, next]);
    expect(new Set(state.starts.map(({ runId }) => runId)).size).toBe(2);
  }
  for (const { runId } of state.starts) {
    expect(state.runs.get(runId)).toMatchObject({ status: "running", inputParams: { topic: "orchards" } });
  }
});

it.each([
  ["required", { topic: { type: "string" }, city: { type: "string" } }, ["topic", "city"], "pending_approval"],
  ["renamed", { city: { type: "string" } }, ["city"], "pending_approval"],
  ["object", { topic: { type: "object" } }, ["topic"], "failed"],
  ["number", { topic: { type: "number" } }, ["topic"], "running"],
  ["enum", { topic: { enum: ["rain"] } }, ["topic"], "running"],
  ["optional", { topic: {}, city: { type: "string" } }, ["topic"], "running"],
  ["removed", {}, [], "running"],
] as const)("checks the %s declaration on the next occurrence after Confirm", async (_, properties, required, status) => {
  const { runId } = await confirmChatSchedule("recurring");
  await clockTo("2027-01-12T09:59:59.000Z");
  state.template.inputSchema = { properties, required };
  await tick(CHOSEN, runId);
  const copy = state.runs.get("copy-1");
  expect(copy).toMatchObject({ status, inputParams: { topic: "orchards" } });
  expect(state.starts).toHaveLength(status === "running" ? 1 : 0);
  if (status === "failed") {
    expect(copy?.error).toBe('Run cannot start: input "topic" is declared type "object" but received a string. Submit a JSON object for this input.');
  } else if (status === "pending_approval") {
    expect(state.interrupts.get("copy-1")?.fieldName).toBe("city");
    expect(copy?.lifecycleMoment).toBe("hitl");
    expect(copy?.error).toBeUndefined();
  }
});

describe("a schedule set while the setup form is open", () => {
  it("one-off: the run starts at the chosen time and not at setup submit -6940", async () => {
    expect(await setRunTriggerForActor(ACTOR, { runId: RUN, ...ONE_OFF })).toMatchObject({ ok: true });
    await clockTo(SUBMITTED);
    await submitSetup();

    expect(state.starts).toEqual([]);
    expect(status()).toBe("armed");
    // It waits at its schedule and no longer says it waits at the setup form.
    expect(state.moments.get(RUN)).toBe("schedule");

    await clockTo("2027-01-12T09:59:59.000Z");
    expect(state.starts).toEqual([]);
    await clockTo("2027-01-12T12:00:00.000Z");
    expect(state.starts).toEqual([{ runId: RUN, at: CHOSEN }]);
  });

  it.each(AGENTS)("recurring, agent %s: setup submit starts no extra run, each time starts one copy -6940", async (_name, gatedSteps) => {
    state.template.gatedSteps = gatedSteps;
    expect(await setRunTriggerForActor(ACTOR, { runId: RUN, ...DAILY })).toMatchObject({ ok: true });
    await clockTo(SUBMITTED);
    await submitSetup();

    expect(state.starts).toEqual([]);
    expect(status()).toBe("armed");

    await tick(CHOSEN);
    await tick("2027-01-13T10:00:00.000Z");
    expect(state.starts.map((start) => start.at)).toEqual([CHOSEN, "2027-01-13T10:00:00.000Z"]);
    expect(state.starts.map((start) => start.runId)).not.toContain(RUN);
    expect(new Set(state.starts.map((start) => start.runId)).size).toBe(2);
  });

  it("recurring: a time that comes while the form is open starts nothing, and the next one starts with the answers -6940", async () => {
    await setRunTriggerForActor(ACTOR, { runId: RUN, ...DAILY });
    await tick(CHOSEN);
    expect(state.starts).toEqual([]);
    expect([...state.runs.keys()]).toEqual([RUN]);
    // It has not fired: Cancel schedule is offered after a first start only.
    expect(state.triggers.get(RUN)).toMatchObject({ lastFiredAt: null, enabled: true });

    await submitSetup();
    await tick("2027-01-13T10:00:00.000Z");
    expect(state.starts).toEqual([{ runId: "copy-1", at: "2027-01-13T10:00:00.000Z" }]);
    expect(state.runs.get("copy-1")).toMatchObject({ inputParams: { topic: "an answer" } });
  });

  it("recurring: a time between two answers of the form starts nothing either -6940", async () => {
    await setRunTriggerForActor(ACTOR, { runId: RUN, ...DAILY });
    // The first answer is sent and its job has not run yet: the run is queued and still at its setup step.
    Object.assign(state.runs.get(RUN)!, { status: "queued" });
    await tick(CHOSEN);
    expect(state.starts).toEqual([]);
    expect([...state.runs.keys()]).toEqual([RUN]);
  });

  it("recurring: the last answer comes while a time waits for the claim: the copy carries it -6940", async () => {
    await setRunTriggerForActor(ACTOR, { runId: RUN, ...DAILY });
    await clockTo("2027-01-12T09:59:59.000Z");
    state.beforeClaim = submitSetup;
    await tick(CHOSEN);
    expect(state.starts).toEqual([{ runId: "copy-1", at: CHOSEN }]);
    expect(state.runs.get("copy-1")).toMatchObject({ inputParams: { topic: "an answer" } });
  });

  it.each(["pending_approval", "completed", "stopped"])("recurring: a run that had started and is %s does not keep its schedule back -6940", async (now) => {
    await setRunTriggerForActor(ACTOR, { runId: RUN, ...DAILY });
    Object.assign(state.runs.get(RUN)!, { status: now, startedAt: new Date(SETUP_OPEN), inputParams: { topic: "an answer" } });
    await tick(CHOSEN);
    expect(state.starts).toEqual([{ runId: "copy-1", at: CHOSEN }]);
  });

  it("one-off that fires while the run is being armed still starts the run, once -6940", async () => {
    await setRunTriggerForActor(ACTOR, { runId: RUN, ...ONE_OFF });
    await clockTo("2027-01-12T09:59:59.000Z");
    const fire = atTheArm(async () => {
      vi.setSystemTime(new Date(CHOSEN));
      const i = jobs.findIndex((job) => job.name === "release");
      const [release] = jobs.splice(i, 1);
      await runAgentRunTriggerReleaseJob(release.data as never, "release");
    });
    await submitSetup();
    await fire();
    await clockTo("2027-01-12T12:00:00.000Z");

    expect(state.starts).toEqual([{ runId: RUN, at: CHOSEN }]);
  });

  // The person turned the schedule off, or it was stopped, before setup ended.
  describe.each(AGENTS)("the trigger is off, agent %s", (_name, gatedSteps) => {
    beforeEach(() => void (state.template.gatedSteps = gatedSteps));

    it.each([
      ["one-off, disabled", ONE_OFF, { enabled: false }],
      ["one-off, stopped", ONE_OFF, { stoppedAt: new Date(SETUP_OPEN) }],
      ["recurring, disabled", DAILY, { enabled: false }],
      ["recurring, stopped", DAILY, { enabled: false, stoppedAt: new Date(SETUP_OPEN) }],
    ])("%s: no start, the run waits at its schedule -6940", async (_kind, schedule, off) => {
      await setRunTriggerForActor(ACTOR, { runId: RUN, ...schedule });
      Object.assign(state.triggers.get(RUN)!, off);
      // Past the chosen time, so that only the switched-off trigger says no.
      await clockTo("2027-01-12T11:00:00.000Z");
      await submitSetup();
      expect(status()).toBe("armed");

      await clockTo("2027-01-12T12:00:00.000Z");
      expect(state.starts).toEqual([]);
      expect(jobs).toEqual([]);
    });

    it("right after setup, disabled: no start although it is stamped released, and the next choice starts it -6940", async () => {
      await setRunTriggerForActor(ACTOR, { runId: RUN, triggerType: "immediate", enabled: false });
      expect(state.triggers.get(RUN)).toMatchObject({ enabled: false, releasedAt: expect.any(Date) });
      await clockTo(SUBMITTED);
      await submitSetup();

      expect(state.starts).toEqual([]);
      expect(status()).toBe("pending_trigger");
      expect(state.moments.get(RUN)).toBe("schedule");

      expect(await setRunTriggerForActor(ACTOR, { runId: RUN, triggerType: "immediate" })).toMatchObject({ ok: true });
      await clockTo("2027-01-12T12:00:00.000Z");
      expect(state.starts).toEqual([{ runId: RUN, at: SUBMITTED }]);
    });
  });

  it("a new time is being saved at submit: the run starts at the new time only -6940", async () => {
    await setRunTriggerForActor(ACTOR, { runId: RUN, ...ONE_OFF });
    // The one release job ends without a release: a required connection is missing.
    state.connectionMissing = true;
    await clockTo("2027-01-12T11:00:00.000Z");
    state.connectionMissing = false;
    let submitted: Promise<void> | undefined;
    state.beforeSave = async () => {
      // The old, passed time is still in the row, and the save has the claim.
      submitted = submitSetup();
      let done = false;
      void submitted.finally(() => (done = true));
      while (!done && state.claimWaits === 0) await new Promise((resolve) => setImmediate(resolve));
    };
    await setRunTriggerForActor(ACTOR, { runId: RUN, ...ONE_OFF, scheduledAt: "2027-01-12T11:30" });
    await submitted;

    expect(status()).toBe("armed");
    await clockTo("2027-01-12T12:00:00.000Z");
    expect(state.starts).toEqual([{ runId: RUN, at: "2027-01-12T11:30:00.000Z" }]);
  });

  it.each([
    ["while the form is open", submitSetup],
    [
      "between the last answer and its job",
      async () => {
        jobs.push({ name: "execute", data: { runId: RUN, resumedFromSetup: true }, dueAt: Date.now() });
        await deliverDueJobs();
      },
    ],
  ])("one-off changed %s: the run starts at the new time only -6981", async (when, endSetup) => {
    await setRunTriggerForActor(ACTOR, { runId: RUN, ...ONE_OFF });
    if (when !== "while the form is open") Object.assign(state.runs.get(RUN)!, { status: "queued", inputParams: { topic: "an answer" } });
    expect(await setRunTriggerForActor(ACTOR, { runId: RUN, ...ONE_OFF, scheduledAt: "2027-01-12T11:30" })).toMatchObject({ ok: true });
    await endSetup();
    expect(status()).toBe("armed");
    await clockTo("2027-01-12T12:00:00.000Z");
    expect(state.starts).toEqual([{ runId: RUN, at: "2027-01-12T11:30:00.000Z" }]);
  });

  it("one-off that fired while the form was open: the run starts at submit -6940", async () => {
    await setRunTriggerForActor(ACTOR, { runId: RUN, ...ONE_OFF });
    await clockTo("2027-01-12T11:00:00.000Z");
    expect(state.starts).toEqual([]);
    await submitSetup();

    expect(state.starts).toEqual([{ runId: RUN, at: "2027-01-12T11:00:00.000Z" }]);
  });

  it.each(AGENTS)("right after setup, agent %s: the run starts at setup submit -6940", async (_name, gatedSteps) => {
    state.template.gatedSteps = gatedSteps;
    // Refused as "finish setup, it will run as soon as you do"; the row stands.
    expect(await setRunTriggerForActor(ACTOR, { runId: RUN, triggerType: "immediate" })).toMatchObject({ ok: false });
    expect(state.triggers.get(RUN)).toMatchObject({ triggerType: "immediate" });
    await clockTo(SUBMITTED);
    await submitSetup();

    expect(state.starts).toEqual([{ runId: RUN, at: SUBMITTED }]);
  });

  it("one-off on an agent with a held step: the run starts at the chosen time -6940", async () => {
    state.template.gatedSteps = [{ stepId: "send", riskClass: "send" }];
    await setRunTriggerForActor(ACTOR, { runId: RUN, ...ONE_OFF });
    await clockTo(SUBMITTED);
    await submitSetup();
    expect(state.starts).toEqual([]);
    await clockTo("2027-01-12T12:00:00.000Z");

    expect(state.starts).toEqual([{ runId: RUN, at: CHOSEN }]);
  });
});

describe("another writer acts while the run is being armed", () => {
  it.each([
    ["one-off", ONE_OFF],
    ["recurring", DAILY],
  ])("%s deleted there: the run is stopped, not left armed with no schedule -6940", async (_name, schedule) => {
    await setRunTriggerForActor(ACTOR, { runId: RUN, ...schedule });
    await clockTo(SUBMITTED);
    const deletion = atTheArm(() => deleteRunTriggerForActor(ACTOR, { runId: RUN }));
    await submitSetup();

    expect(await deletion()).toEqual({ ok: true });
    expect(state.triggers.has(RUN)).toBe(false);
    // The same end as a delete one moment later, of a schedule that waits.
    expect(status()).toBe("stopped");
    await clockTo("2027-01-12T12:00:00.000Z");
    expect(state.starts).toEqual([]);
    expect(jobs).toEqual([]);
    expect(state.schedulers.size).toBe(0);
  });

  it("changed there to right after setup: the run starts, once -6940", async () => {
    await setRunTriggerForActor(ACTOR, { runId: RUN, ...ONE_OFF });
    await clockTo(SUBMITTED);
    const change = atTheArm(() => setRunTriggerForActor(ACTOR, { runId: RUN, triggerType: "immediate" }));
    await submitSetup();

    expect(await change()).toMatchObject({ ok: true });
    await clockTo("2027-01-12T12:00:00.000Z");
    expect(state.starts).toEqual([{ runId: RUN, at: SUBMITTED }]);
  });

  it("changed to right after setup just before the arm is decided: the run starts, once -6940", async () => {
    await setRunTriggerForActor(ACTOR, { runId: RUN, ...ONE_OFF });
    await clockTo(SUBMITTED);
    // The executor has read the later time and now asks for the claim.
    state.beforeClaim = () => setRunTriggerForActor(ACTOR, { runId: RUN, triggerType: "immediate" });
    await submitSetup();

    await clockTo("2027-01-12T12:00:00.000Z");
    expect(state.starts).toEqual([{ runId: RUN, at: SUBMITTED }]);
  });

  it("changed there to another time: the run starts at the new time only -6940", async () => {
    await setRunTriggerForActor(ACTOR, { runId: RUN, ...ONE_OFF });
    await clockTo(SUBMITTED);
    const change = atTheArm(() =>
      setRunTriggerForActor(ACTOR, { runId: RUN, ...ONE_OFF, scheduledAt: "2027-01-12T11:30" }),
    );
    await submitSetup();

    expect(await change()).toMatchObject({ ok: true });
    expect(status()).toBe("armed");
    await clockTo("2027-01-12T12:00:00.000Z");
    expect(state.starts).toEqual([{ runId: RUN, at: "2027-01-12T11:30:00.000Z" }]);
  });

  it("the claim is not available, twice: the hand-off asks again after 30 and 60 seconds -6940", async () => {
    await setRunTriggerForActor(ACTOR, { runId: RUN, ...ONE_OFF });
    await clockTo(SUBMITTED);
    state.claimUnavailable = 2;
    await submitSetup();
    expect(status()).toBe("queued");
    await clockTo("2027-01-12T08:10:30.000Z");
    expect(state.claimUnavailable).toBe(0);
    expect(status()).toBe("queued");
    await clockTo("2027-01-12T08:11:29.000Z");
    expect(status()).toBe("queued");
    await clockTo("2027-01-12T08:11:30.000Z");
    expect(status()).toBe("armed");
    await clockTo("2027-01-12T12:00:00.000Z");

    expect(state.starts).toEqual([{ runId: RUN, at: CHOSEN }]);
  });
});

describe("what a schedule set during setup registers and leaves", () => {
  it("the queue gets the chosen time, the recurrence and the time zone -6940", async () => {
    const zone = { timezone: "Europe/Berlin" };
    await setRunTriggerForActor(ACTOR, { runId: RUN, ...ONE_OFF, ...zone });
    // 10:00 in Berlin in January.
    expect(jobs).toMatchObject([{ name: "release", data: { runId: RUN }, dueAt: Date.parse("2027-01-12T09:00:00.000Z") }]);

    await setRunTriggerForActor(ACTOR, { runId: RUN, ...DAILY, ...zone });
    expect(jobs).toEqual([]);
    expect([...state.schedulers.values()]).toEqual([
      { pattern: "0 10 * * *", tz: "Europe/Berlin", starts: { runId: RUN } },
    ]);
  });

  it.each(AGENTS)("deleted before setup is submitted, agent %s: the run asks for its schedule again -6940", async (_name, gatedSteps) => {
    state.template.gatedSteps = gatedSteps;
    await setRunTriggerForActor(ACTOR, { runId: RUN, ...ONE_OFF });
    expect(await deleteRunTriggerForActor(ACTOR, { runId: RUN })).toEqual({ ok: true });
    await clockTo(SUBMITTED);
    await submitSetup();

    expect(status()).toBe("pending_trigger");
    expect(state.moments.get(RUN)).toBe("schedule");
    expect(state.starts).toEqual([]);
  });
});

describe("a schedule set after setup", () => {
  it("one-off: the run waits at its schedule step, then starts at the chosen time -6940", async () => {
    await clockTo(SUBMITTED);
    await submitSetup();
    expect(status()).toBe("pending_trigger");
    expect(await setRunTriggerForActor(ACTOR, { runId: RUN, ...ONE_OFF })).toMatchObject({ ok: true });
    expect(status()).toBe("armed");
    await clockTo("2027-01-12T12:00:00.000Z");

    expect(state.starts).toEqual([{ runId: RUN, at: CHOSEN }]);
  });
});

/**
 * THE SCHEDULE AND THE TRIGGER A PERSON SETS START THE AGENT'S RUNS, WHATEVER
 * THE AGENT DECLARES (cinatra#6457, the schedule stage).
 *
 * THE RULE. A setting a person makes on core's lifecycle screens reaches the
 * agent's runs for every agent; a declaration of the agent's own that cancels
 * it is a defect. lifecycle-settings-take-effect.test.ts holds the rule for
 * skills, contexts and reviews; this file holds it for the schedule step.
 *
 * WHAT IT READS (the stated scope).
 *   - The three answers of the schedule step ("When should this run?"): right
 *     after setup, once at a time in a time zone, and recurring, with times on
 *     both sides of the zone's changes of the clock. Each is given
 *     as the schedule card gives it (`armRunScheduleForActor`,
 *     packages/agents/src/trigger-service.ts, which hands it to
 *     `setRunTriggerForActor`, the function the run page's form and the MCP
 *     tools call too).
 *   - Each of them three times: when the run is at its schedule step, and twice
 *     while its setup form is still open (cinatra#6940), given as the run page's
 *     form gives it (`setRunTriggerForActor`): the setup is sent at once, or a
 *     minute after the first of the times has come. While the form is open nothing
 *     starts and no run is made: a time that is over by then starts the run when
 *     the setup is sent, and a recurring schedule goes on with its next time.
 *   - Every pinned agent with a flow: `cinatra/oas.json` and `package.json` at
 *     the commit its lock pins, through the shared reading of the pinned packs
 *     (scripts/audit/lib/assert-extensions-cloned.mjs). The real compiler
 *     (`compileOasAgentJson`) gives what core stores of the declaration and
 *     reads on this road: the held steps (`riskClass`), the
 *     trigger mode (`metadata.cinatra.runtime`), the setup inputs (`required`,
 *     `hidden`, defaults), the approval steps and the lifecycle block.
 *     The published `executionProvider` stands in for a missing runtime, and the
 *     gates of a sub-agent (`gateSteps`) are made-up cases.
 *   - The road from the answer to the start, with core's real code: the setup
 *     hand-over in the run executor (a run whose setup is done waits at the
 *     schedule step), the arm, the queue registration (`scheduleTrigger`), the
 *     release job (`runAgentRunTriggerReleaseJob`), the launch and release of
 *     the coordinator, the enqueue, the trigger gate, and the executor
 *     (`runAgentBuilderExecutionJob`) up to its `queued -> running` move, which
 *     is the start of the run.
 *   The setting holds when nothing starts before the person's time, exactly
 *   one run starts at each of its times, and that run carries the inputs, the
 *   person, the organization and the project of the run that was scheduled.
 *
 * STATED LIMITS.
 *   - The stores, the queue, Redis and the trigger claim are doubles in memory.
 *     The run store double moves a status only along the real table of legal
 *     moves and only from the status the run is in; the queue double delivers a
 *     job once, at its time, to the handler core's own job name stands for,
 *     fails on any other name, and drops a second job of an id it has seen. The
 *     times of a recurring schedule are worked out by the cron parser core
 *     uses, from the pattern and time zone core registered.
 *   - Every required connection counts as configured, every declared sub-agent
 *     as installed, and no project management tool holds the schedule: a
 *     missing connection stops a start by its own rule, for every start alike.
 *   - The question about skills at run start is not asked here (its hold is a
 *     double); it is a setting of its own.
 *   - A connector's tool that a flow names in a step that may be left out counts
 *     as declared a read, as the pack's own registration declares it.
 *   - Sending the setup form is its two effects: the run goes from
 *     `pending_approval` to `queued`, and its resume job is queued.
 *   - A later change of a schedule and a start time a tool call gives are next
 *     stages.
 *   - What the flow runtime does after the start is not read.
 *   - An agent pack without a flow has no compiled declaration and is not read.
 *
 * Run `node scripts/ci/sync-dev-extensions.mjs --pinned` before this suite: a
 * pinned pack that is not checked out fails it. Only the tree pruned to the
 * required extensions passes with fewer: every pack pinned for development
 * alone is then absent, and each is named as not read.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

type RunRow = {
  id: string;
  templateId: string;
  status: string;
  inputParams: Record<string, unknown>;
  runBy: string | null;
  orgId: string;
  projectId: string | null;
  error?: string | null;
  [key: string]: unknown;
};
type Job = { id: string; name: string; data: Record<string, unknown>; dueAt: number };
type Scheduler = { id: string; pattern: string; tz: string; name: string; data: Record<string, unknown>; from: number };
type Start = { at: string; runId: string; templateId: string; inputParams: unknown; runBy: string | null; orgId: string; projectId: string | null };

const state = vi.hoisted(() => ({
  runs: new Map<string, unknown>(),
  templates: new Map<string, unknown>(),
  triggers: new Map<string, unknown>(),
  redis: new Set<string>(),
  jobs: [] as unknown[],
  seenJobIds: new Set<string>(),
  schedulers: new Map<string, unknown>(),
  events: new Map<string, unknown[]>(),
  starts: [] as unknown[],
  copies: 0, savepoints: 0,
  testStop: "the run started (test stop)",
}));
const runs = state.runs as Map<string, RunRow>;
const jobs = state.jobs as Job[];
const schedulers = state.schedulers as Map<string, Scheduler>;
const starts = state.starts as Start[];
vi.mock("server-only", () => ({}));

// --- the run store ----------------------------------------------------------
vi.mock("../../../packages/agents/src/store", async () => {
  const { RunTransitionError, __LEGAL_TRANSITIONS__ } = await import("../../../packages/agents/src/run-status");
  const rows = state.runs as Map<string, RunRow>;
  return {
    RunTransitionError,
    readAgentRunById: async (id: string) => {
      const row = rows.get(id);
      return row ? structuredClone(row) : null;
    },
    transitionRunStatus: async (runId: string, from: string, to: string, extra?: { error?: string }) => {
      const refuse = (code: string) => new RunTransitionError({ code, runId, from, to } as never);
      if (!__LEGAL_TRANSITIONS__.has(`${from}->${to}`)) throw refuse("illegal_transition");
      const row = rows.get(runId);
      if (!row || row.status !== from) throw refuse("stale_from_status");
      row.status = to;
      if (extra?.error !== undefined) row.error = extra.error;
      if (to === "running") {
        const { id, templateId, inputParams, runBy, orgId, projectId } = structuredClone(row);
        state.starts.push({ at: new Date().toISOString(), runId: id, templateId, inputParams, runBy, orgId, projectId });
        // What the executor sends to the flow runtime is not read: stop it here.
        throw new Error(state.testStop);
      }
    },
    createAgentRunPendingInput: async ({ withinCreateTx, ...input }: Partial<RunRow> & {
      withinCreateTx?: (tx: unknown, run: { id: string; orgId: unknown }) => Promise<void>;
    }) => {
      const row = { ...structuredClone(input), id: `copy-${++state.copies}`, status: "pending_input" } as RunRow;
      rows.set(row.id, row);
      // As creation does: the companion write runs on the creating transaction, where it
      // takes a savepoint. The write itself is not read here.
      await withinCreateTx?.({ transaction: async () => { state.savepoints += 1; } }, { id: row.id, orgId: row.orgId });
      return structuredClone(row);
    },
    createAgentRun: async () => {
      throw new Error("no schedule creates a run on this road");
    },
    recordRunLifecycleMoment: async () => undefined,
    readAgentTemplateById: async (id: string) => structuredClone(state.templates.get(id) ?? null),
    readAgentTemplateByPackageName: async () => null,
    // Every declared sub-agent counts as installed.
    readAgentTemplates: async () => ({ items: [{ packageVersion: null }] }),
    readAgentTemplateVersionById: async () => null,
    readAgentTemplateVersionBySemver: async () => null,
    assertAgentRunDispatchAuthorized: async () => undefined,
    readRunPauseSteps: async () => null,
    findSavedConnectionForAgentUrl: () => null,
    updateAgentRunInputParams: async () => undefined,
    writeDurableHitlGateArtifact: async () => undefined,
  };
});
vi.mock("../../../packages/agents/src/trigger-store", () => {
  type Row = Record<string, unknown>;
  const rows = state.triggers as Map<string, Row>;
  const stamp = (runId: string, patch: Row) => {
    const row = rows.get(runId);
    if (row) Object.assign(row, patch, { updatedAt: new Date() });
  };
  return {
    readRunTriggerByRunId: async (runId: string) => {
      const row = rows.get(runId);
      return row ? { ...row } : null;
    },
    // The real upsert: a write that names no release stamp leaves it as it is.
    createOrUpdateRunTrigger: async (input: Row) => {
      const before = rows.get(input.runId as string);
      const now = new Date();
      rows.set(input.runId as string, {
        releasedAt: null,
        lastFiredAt: null,
        stoppedAt: null,
        createdAt: now,
        ...before,
        runId: input.runId,
        triggerType: input.triggerType,
        scheduledAt: input.scheduledAt ?? null,
        cronExpression: input.cronExpression ?? null,
        timezone: input.timezone ?? "UTC",
        enabled: input.enabled ?? true,
        jobSchedulerId: input.jobSchedulerId ?? null,
        ...(input.releasedAt !== undefined ? { releasedAt: input.releasedAt } : {}),
        updatedAt: now,
      });
    },
    deleteRunTriggerByRunId: async (runId: string) => void rows.delete(runId),
    markTriggerReleasedInDb: async (runId: string) => stamp(runId, { releasedAt: new Date() }),
    markTriggerFiredInDb: async (runId: string) => stamp(runId, { lastFiredAt: new Date() }),
    stopRunTriggerInDb: async (runId: string) => stamp(runId, { stoppedAt: new Date(), enabled: false }),
  };
});
vi.mock("../../../packages/agents/src/trigger-claim", async (orig) => ({
  ...(await orig<typeof import("../../../packages/agents/src/trigger-claim")>()),
  withTriggerClaim: async (runId: string, body: (live: unknown) => Promise<unknown>) => {
    const { readRunTriggerByRunId } = await import("../../../packages/agents/src/trigger-store");
    return body(await readRunTriggerByRunId(runId));
  },
}));
vi.mock("../../../packages/agents/src/pm-link-store", () => ({ deletePmLinkByRunId: async () => undefined }));

// --- the queue and Redis ----------------------------------------------------
vi.mock("@/lib/background-jobs", async () => ({
  // The real names: the worker's registry (src/lib/background-jobs-registry.ts) finds its handler by them.
  BACKGROUND_JOB_NAMES: (await import("@/lib/background-jobs-names")).BACKGROUND_JOB_NAMES,
  enqueueBackgroundJob: async (name: string, data: Record<string, unknown>, options: { jobId?: string; delay?: number } = {}) => {
    const id = options.jobId ?? `job-${state.seenJobIds.size}`;
    // The queue keeps the id of a finished job and drops a second job of it.
    if (!state.seenJobIds.has(id)) {
      state.seenJobIds.add(id);
      state.jobs.push({ id, name, data, dueAt: Date.now() + (options.delay ?? 0) });
    }
    return id;
  },
  ensureBackgroundJobRuntime: async () => ({
    queue: {
      upsertJobScheduler: async (
        id: string,
        repeat: { pattern: string; tz: string },
        template: { name: string; data: Record<string, unknown> },
      ) => void state.schedulers.set(id, { id, ...repeat, name: template.name, data: template.data, from: Date.now() }),
      removeJobScheduler: async (id: string) => void state.schedulers.delete(id),
      getJob: async () => null,
    },
  }),
  getRedisConnection: async () => ({
    exists: async (key: string) => (state.redis.has(key) ? 1 : 0),
    set: async (key: string) => void state.redis.add(key),
    del: async (key: string) => void state.redis.delete(key),
  }),
}));

// --- what the road asks besides ---------------------------------------------
vi.mock("@/lib/pm-integration-providers", () => ({
  readRunTriggerPmState: async () => ({ kind: "no-provider" }),
  syncRunTriggerPmTask: async () => undefined,
  deleteRunTriggerPmTask: async () => undefined,
}));
// A connector declares at its registration that a step may call its read without a model; none is registered here.
vi.mock("@/lib/extension-self-mcp", () => ({ readDeclaredStepOf: async () => "read", readOutwardToolNames: async () => new Set<string>() }));
vi.mock("@/lib/agent-run-readiness", () => ({ assertAgentRunReadyByPackage: async () => null }));
vi.mock("../../../packages/agents/src/recommendation-hold", () => ({
  maybeHoldRunForRecommendation: async () => ({ held: false, reason: "not asked here" }),
}));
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
vi.mock("../../../packages/agents/src/agent-run-serde", async (orig) => ({
  ...(await orig<typeof import("../../../packages/agents/src/agent-run-serde")>()),
  assertAgentRunScopeAuthorized: async () => undefined,
  assertAgentRunDispatchAuthorized: async () => undefined,
}));
vi.mock("@/lib/agents-store", () => ({ getAssignedSkillIdsForAgent: async () => [] }));
vi.mock("@/lib/agent-run-skills-used", () => ({ snapshotSkillsAtRunStart: async () => undefined }));
vi.mock("@/lib/run-selected-skill-revisions", () => ({
  replaceRunSelectedSkillRevisionsBeforeStart: () => true,
  copyRunSkillChoice: async () => undefined,
  readRunSkillChoice: () => ({ kind: "unanswered" }),
  readRunSelectedSkillRevisions: () => [],
}));
vi.mock("../../../packages/agents/src/recommendation-interception", async (orig) => ({
  ...(await orig<typeof import("../../../packages/agents/src/recommendation-interception")>()),
  autoApplyHeadlessRecommendation: async () => undefined,
}));
vi.mock("../../../packages/agents/src/skill-autosave", () => ({ runSkillAutosaveOnRunCompletion: async () => undefined }));
vi.mock("../../../packages/agents/src/wayflow-url", async (orig) => ({
  ...(await orig<typeof import("../../../packages/agents/src/wayflow-url")>()),
  resolveWayflowUrl: () => "http://made-up.example.invalid",
}));
// The live channel beside that log: no listener here, and no connection.
vi.mock("ioredis", () => {
  class Redis {
    publish = async () => 0;
    on = () => this;
  }
  return { Redis, default: Redis };
});
vi.mock("@cinatra-ai/a2a", () => ({
  createExternalA2AClient: async () => {
    throw new Error("nothing is sent in this test");
  },
  getOrAddWayflowRendererGateIndex: async () => 0,
  rememberWayflowGateTask: async () => undefined,
  rememberLatestWayflowGateTask: async () => undefined,
  rememberWayflowGateNodeClaim: async () => undefined,
  rememberAnsweredGateSubmission: async () => undefined,
  resolveRunIdByWayflowTaskId: async () => null,
  resolveLatestWayflowGateTaskId: async () => null,
  // The event log of a run, which a run that asks for an answer writes its question to and reads it back from.
  xaddRunEvent: async (runId: string, event: unknown) => {
    state.events.set(runId, [event, ...(state.events.get(runId) ?? [])]);
  },
  readRecentRunEventsReverse: async (runId: string) => (state.events.get(runId) ?? []).map((event, i) => ({ id: String(i), event })),
}));

import { armRunScheduleForActor, setRunTriggerForActor, type SavedScheduleSelection } from "../../../packages/agents/src/trigger-service";
import { buildCron } from "../../../packages/agents/src/trigger-recurrence";
import { runAgentRunTriggerReleaseJob } from "../../../packages/agents/src/trigger-release-job";
import { runAgentBuilderExecutionJob, TriggerGateClosedError } from "../../../packages/agents/src/execution";
import { resolveAgentRuntimeMountDir } from "../../../packages/agents/src/agent-runtime-mount";
import { compileOasAgentJson, type CompiledAgentOas } from "../../../packages/agents/src/oas-compiler";
import { BACKGROUND_JOB_NAMES } from "@/lib/background-jobs-names";
import { readManifestLifecycle, serializeLifecycleConfig } from "@/lib/lifecycle/lifecycle-policy";
import { packCheckout, packFiles, pinnedPacks, readPinnedJson } from "../../../scripts/audit/lib/assert-extensions-cloned.mjs";

const REPO_ROOT = path.resolve(__dirname, "../../..");
/** The cron parser of the agents package, which core checks a recurring schedule with. */
const { CronExpressionParser } = createRequire(path.join(REPO_ROOT, "packages/agents/package.json"))("cron-parser") as {
  CronExpressionParser: { parse(pattern: string, options: { tz: string; currentDate: Date }): { next(): { getTime(): number } } };
};
const REQUIRED_LOCK = "cinatra-required-extensions.lock.json";
const FLOW_REL = "cinatra/oas.json";
const PERSON = "user-1";
const RUN = "run-1";
const TEMPLATE = "template-1";

/** The moment the person answers the schedule step. */
const NOW = "2027-03-01T08:00:00.000Z";
/** What the form's selection holds besides the fields an answer names. */
const SELECTION = { interval: 1, dayOfMonth: 1, monthlyMode: "date", nthWeek: 1, monthlyWeekday: 1, quarterAnchor: "start", yearlyMonth: 1, hour: 6, minute: 45 } as const;
/**
 * The person's answers, and the exact instants each one names. Berlin is one hour ahead of UTC until 28 March 2027,
 * two hours until 31 October and one hour after it. So the times of each kind of answer stand on both sides of a
 * change of the clock: a fixed offset or UTC in place of the person's zone misses some of them.
 */
const ANSWERS: Array<{ label: string; schedule: SavedScheduleSelection; times: string[] }> = [
  { label: "right after setup", schedule: { kind: "immediate" }, times: [NOW] },
  {
    label: "once, in winter time",
    schedule: { kind: "scheduled", runAt: "2027-03-10T09:15", timezone: "Europe/Berlin" },
    times: ["2027-03-10T08:15:00.000Z"],
  },
  {
    label: "once, in summer time",
    schedule: { kind: "scheduled", runAt: "2027-03-30T09:15", timezone: "Europe/Berlin" },
    times: ["2027-03-30T07:15:00.000Z"],
  },
  {
    label: "every month on the 15th, over both changes of the clock",
    schedule: { kind: "recurring", timezone: "Europe/Berlin", selection: { ...SELECTION, frequency: "monthly", weekdays: [], dayOfMonth: 15 } },
    times: [
      "2027-03-15T05:45:00.000Z",
      "2027-04-15T04:45:00.000Z",
      "2027-05-15T04:45:00.000Z",
      "2027-06-15T04:45:00.000Z",
      "2027-07-15T04:45:00.000Z",
      "2027-08-15T04:45:00.000Z",
      "2027-09-15T04:45:00.000Z",
      "2027-10-15T04:45:00.000Z",
      "2027-11-15T05:45:00.000Z",
    ],
  },
  {
    label: "every Monday and Thursday, over the change to summer time",
    schedule: { kind: "recurring", timezone: "Europe/Berlin", selection: { ...SELECTION, frequency: "weekly", weekdays: [1, 4] } },
    times: [
      "2027-03-04T05:45:00.000Z",
      "2027-03-08T05:45:00.000Z",
      "2027-03-11T05:45:00.000Z",
      "2027-03-15T05:45:00.000Z",
      "2027-03-18T05:45:00.000Z",
      "2027-03-22T05:45:00.000Z",
      "2027-03-25T05:45:00.000Z",
      "2027-03-29T04:45:00.000Z",
      "2027-04-01T04:45:00.000Z",
    ],
  },
];
/** Equal as the stores hold data (JSON): the order of an object's keys does not count, the order of a list does. */
const same = (a: object, b: object) => isDeepStrictEqual(JSON.parse(JSON.stringify(a)), JSON.parse(JSON.stringify(b)));

/** The place the executor reads an installed agent's flow from (its check that every input can arrive). */
let dataRoot = "";
beforeAll(() => {
  dataRoot = mkdtempSync(path.join(tmpdir(), "schedule-setting-"));
  vi.stubEnv("CINATRA_EXTENSION_DATA_ROOT", dataRoot);
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(dataRoot, { recursive: true, force: true });
});
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(NOW) });
  // The road logs each step of each run.
  for (const level of ["log", "info", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

type Manifest = { name?: string; cinatra?: Record<string, unknown> };
/** Compiles the agent and puts its flow where an installed agent's flow is. */
async function compile(name: string, flow: unknown, manifest: Manifest): Promise<CompiledAgentOas> {
  const compiled = await compileOasAgentJson({
    packageName: name,
    oasSource: Buffer.from(JSON.stringify(flow)),
    oasSourcePath: path.join(REPO_ROOT, "made-up-place", FLOW_REL),
    packageManifest: JSON.stringify(manifest),
    // As the install does: the published provider stands in for a runtime the flow does not name.
    executionProvider: manifest.cinatra?.executionProvider as string | undefined,
  });
  if (!compiled.ok) throw new Error(`${name} does not compile: ${compiled.error}`);
  const installed = path.join(resolveAgentRuntimeMountDir(), name.replace(/^@/, ""), FLOW_REL);
  mkdirSync(path.dirname(installed), { recursive: true });
  writeFileSync(installed, JSON.stringify(flow));
  return compiled.value;
}

/** What core stores of the declaration (`syncCompiledTemplateToDb`, install-from-package.ts). */
function templateOf(manifest: Manifest, compiled: CompiledAgentOas) {
  return {
    id: TEMPLATE,
    orgId: "org-1",
    name: manifest.name,
    status: "published",
    sourceType: "agent_builder",
    packageName: manifest.name,
    packageVersion: null,
    compiledPlan: [],
    taskSpec: compiled.prompt ?? null,
    type: compiled.type,
    inputSchema: compiled.inputSchema,
    approvalPolicy: compiled.approvalPolicy,
    agentDependencies: compiled.agentDependencies,
    executionProvider: manifest.cinatra?.executionProvider,
    triggerMode: compiled.triggerMode,
    gatedSteps: compiled.gatedSteps,
    lifecycleConfig: serializeLifecycleConfig(readManifestLifecycle(manifest as never)),
  };
}

/** The person's answers to the setup form: a value for every input the form asks for. */
function answeredSetup(compiled: CompiledAgentOas): Record<string, unknown> {
  const schema = (compiled.inputSchema ?? {}) as { required?: string[]; properties?: Record<string, { type?: string; "x-hidden"?: boolean }> };
  const valueOf = (type: string | undefined) =>
    type === "object" ? { answer: "a" } : type === "array" ? ["a"] : type === "boolean" ? true : type === "number" || type === "integer" ? 1 : "an answer";
  const asked = (schema.required ?? []).filter((field) => schema.properties?.[field]?.["x-hidden"] !== true);
  return Object.fromEntries(asked.map((field) => [field, valueOf(schema.properties?.[field]?.type)]));
}

/** Delivers every job that is due now, in order, as the worker does: by the job's name, and a name without a handler fails. */
async function deliverDueJobs(): Promise<void> {
  for (;;) {
    const i = jobs.findIndex((j) => j.dueAt <= Date.now());
    if (i < 0) return;
    const [job] = jobs.splice(i, 1) as [Job];
    try {
      if (job.name === BACKGROUND_JOB_NAMES.AGENT_RUN_TRIGGER_RELEASE) await runAgentRunTriggerReleaseJob(job.data as never, job.id);
      else if (job.name === BACKGROUND_JOB_NAMES.AGENT_BUILDER_EXECUTION) await runAgentBuilderExecutionJob(job.data as never, job.id);
      else throw new Error(`the job ${job.id} is queued as "${job.name}", which starts neither a release nor a run`);
    } catch (err) {
      // A run that is held for its trigger goes back to the queue with a delay.
      if (err instanceof TriggerGateClosedError) jobs.push({ ...job, dueAt: Date.now() + 60_000 });
      // The store double stops the executor at the start of a run, with its own words; any other error stands.
      else if (!(err instanceof Error && err.message === state.testStop)) throw err;
    }
  }
}

/** Lets the time run to `until`, delivering each job and each time of a registered recurring schedule when it comes. */
async function runClockTo(until: number): Promise<void> {
  for (;;) {
    await deliverDueJobs();
    const next = [
      ...jobs.map((j) => ({ at: j.dueAt, scheduler: undefined as Scheduler | undefined })),
      ...[...schedulers.values()].map((s) => ({
        at: CronExpressionParser.parse(s.pattern, { tz: s.tz, currentDate: new Date(s.from) }).next().getTime(),
        scheduler: s,
      })),
    ].sort((a, b) => a.at - b.at)[0];
    if (!next || next.at > until) break;
    vi.setSystemTime(next.at);
    if (next.scheduler) {
      next.scheduler.from = next.at;
      // The id the real queue gives a time of a schedule: the release job reads the schedule from it.
      jobs.push({ id: `repeat:${next.scheduler.id}:${next.at}`, name: next.scheduler.name, data: next.scheduler.data, dueAt: next.at });
    }
  }
  vi.setSystemTime(until);
}

/** The moments a person sets the schedule at: the run's schedule step, and its open setup form (cinatra#6940). */
const MOMENTS = [
  { setupIsOpen: false, sentLate: false, when: "" },
  { setupIsOpen: true, sentLate: false, when: ", set while the setup form is open" },
  { setupIsOpen: true, sentLate: true, when: ", set while the setup form is open, which is sent after the first time has come" },
];
const SETTINGS = MOMENTS.flatMap(({ setupIsOpen, sentLate, when }) =>
  ANSWERS.map(({ label, schedule, times }) => {
    const sentAt = sentLate ? Date.parse(times[0]!) + 60_000 : Date.parse(NOW);
    // The first time came while the form was open: a one-off starts when the setup is sent, a recurring schedule at its next time.
    const starting = !sentLate ? times : schedule.kind === "recurring" ? times.slice(1) : [new Date(sentAt).toISOString()];
    return { schedule, setupIsOpen, sentAt, times: starting, label: label + when };
  }),
);

/** The answer to "right after setup" while the setup form is open (packages/agents/src/trigger-service.ts). */
const STARTS_AFTER_SETUP = "This run is still waiting for an answer in its setup form. Finish setup — it will run as soon as you do.";

/** The run page's form: it sets the schedule of a run whatever step the run is at. */
function setOnTheRunPage(schedule: SavedScheduleSelection) {
  const actor = { userId: PERSON, source: "ui" as const };
  if (schedule.kind === "immediate") return setRunTriggerForActor(actor, { runId: RUN, triggerType: "immediate" });
  const { timezone } = schedule;
  return schedule.kind === "scheduled"
    ? setRunTriggerForActor(actor, { runId: RUN, triggerType: "scheduled", scheduledAt: schedule.runAt, timezone })
    : setRunTriggerForActor(actor, { runId: RUN, triggerType: "recurring", cronExpression: buildCron(schedule.selection), timezone });
}

/** Each setting of the schedule that does not start the agent's runs as the person set it. */
async function scheduleFindings(who: string, compiled: CompiledAgentOas, manifest: Manifest): Promise<string[]> {
  const findings: string[] = [];
  for (const { label, schedule, times, setupIsOpen, sentAt } of SETTINGS) {
    const finding = (text: string) => findings.push(`${who}: ${label}: ${text}`);
    vi.setSystemTime(new Date(NOW));
    for (const store of [state.runs, state.templates, state.triggers, state.redis, state.seenJobIds, state.schedulers, state.events]) store.clear();
    jobs.length = 0;
    starts.length = 0;
    const inputParams = answeredSetup(compiled);
    state.templates.set(TEMPLATE, templateOf(manifest, compiled));
    runs.set(RUN, {
      id: RUN, templateId: TEMPLATE, status: setupIsOpen ? "pending_approval" : "queued", inputParams: setupIsOpen ? {} : inputParams, runBy: PERSON, orgId: "org-1", projectId: "project-1",
      versionId: null, packageVersion: null, sourceType: "agent_builder", parentRunId: null, humanPresent: true, createdAt: new Date(),
    });
    if (setupIsOpen) {
      const set = await setOnTheRunPage(schedule);
      // The person leaves the form open until then; every time that comes is delivered.
      await runClockTo(sentAt);
      await deliverDueJobs();
      const open = runs.get(RUN)!;
      // "Right after setup" is answered with this one sentence, which promises the start that is read below. Every other
      // setting is taken.
      const answer = set.ok ? "taken" : set.error;
      const expectedAnswer = schedule.kind === "immediate" ? STARTS_AFTER_SETUP : "taken";
      if (answer !== expectedAnswer) {
        finding(`the setting is answered "${answer}", not "${expectedAnswer}"`);
        continue;
      }
      if (open.status !== "pending_approval" || starts.length > 0 || runs.size > 1) {
        finding(`the open setup form is passed over: the run is ${open.status}, with ${starts.length} start(s) and ${runs.size - 1} other run(s)`);
        continue;
      }
      Object.assign(open, { status: "queued", inputParams });
    }
    // The person sends the last setup answer: the run waits at its schedule step and has not started. A schedule that is
    // set already is not asked again: the run waits for it, or starts when it says right after setup.
    jobs.push({ id: "resume-1", name: BACKGROUND_JOB_NAMES.AGENT_BUILDER_EXECUTION, data: { runId: RUN, resumedFromSetup: true }, dueAt: Date.now() });
    await deliverDueJobs();
    const waiting = runs.get(RUN)!;
    const expectedStatus = !setupIsOpen ? "pending_trigger" : schedule.kind !== "recurring" && Date.parse(times[0]!) <= sentAt ? "running" : "armed";
    if (waiting.status !== expectedStatus) {
      finding(`after setup the run is ${waiting.status}, not ${setupIsOpen ? expectedStatus : "at its schedule step"}${waiting.error ? ` (${waiting.error})` : ""}`);
      continue;
    }
    if (!setupIsOpen) {
      const armed = await armRunScheduleForActor({ userId: PERSON, source: "ui" }, { runId: RUN, schedule });
      if (!armed.ok || armed.alreadyArmed) {
        finding(armed.ok ? "the answer is taken for one given before" : `the answer is refused (${armed.error})`);
        continue;
      }
    }
    // To one second before each time, then to the time itself, until one is missed; then a day past the last one read.
    const at = times.map((time) => Date.parse(time));
    let read = 0;
    for (const [i, time] of at.entries()) {
      read = time;
      await runClockTo(Math.max(time - 1000, Date.now()));
      await runClockTo(time);
      if (starts.length !== i + 1) break;
    }
    await runClockTo(read + 86_400_000);
    const started = starts.map((s) => s.at);
    if (!same(started, times)) {
      const last = [...runs.values()].at(-1)!;
      finding(
        `set for ${times.join(", ")}, started ${started.join(", ") || "never"} by ${new Date().toISOString()}; ` +
          `the last run is ${last.status}${last.error ? ` (${last.error})` : ""}`,
      );
      continue;
    }
    for (const s of starts) {
      const { templateId, runBy, orgId, projectId } = s;
      const carried = { inputs: s.inputParams, templateId, runBy, orgId, projectId };
      const expected = { inputs: inputParams, templateId: TEMPLATE, runBy: PERSON, orgId: "org-1", projectId: "project-1" };
      if (!same(carried, expected)) finding(`the run started at ${s.at} carries ${JSON.stringify(carried)}, not ${JSON.stringify(expected)}`);
    }
    // A recurring schedule starts a run of its own each time and stays as the person set it.
    if (schedule.kind === "recurring" && new Set(starts.map((s) => s.runId)).size !== times.length) finding("two of its times started one run");
  }
  return findings;
}

// --- made-up agents ---------------------------------------------------------
const MADE_UP = "@example/made-up-agent";
type Declares = { flow?: Record<string, unknown>; start?: Record<string, unknown>; inputs?: unknown[]; steps?: Array<Record<string, unknown>>; parts?: Record<string, unknown> };
const flowOf = ({ flow = {}, start = {}, inputs = [], steps = [], parts = {} }: Declares) => {
  const chain = ["start", ...steps.map((s) => String(s.id)), "end"];
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id: "made-up-flow",
    name: "Made-up flow",
    metadata: { madeUpFlow: true, cinatra: { type: "leaf", ...flow } },
    inputs,
    outputs: [],
    start_node: { $component_ref: "start" },
    nodes: chain.map((n) => ({ $component_ref: n })),
    control_flow_connections: chain.slice(1).map((to, i) => ({
      component_type: "ControlFlowEdge", name: `e${i}`, from_node: { $component_ref: chain[i] }, to_node: { $component_ref: to },
    })),
    data_flow_connections: [],
    $referenced_components: {
      start: { component_type: "StartNode", id: "start", name: "Start", inputs, metadata: { cinatra: start } },
      end: { component_type: "EndNode", id: "end", name: "End", outputs: [] },
      ...Object.fromEntries(steps.map((s) => [String(s.id), s])),
      ...parts,
    },
  };
};
const gateStep = (cinatra: Record<string, unknown>) => ({
  component_type: "InputMessageNode", id: "gate", name: "gate", metadata: { cinatra }, outputs: [{ title: "answer", type: "string" }],
});
/** An agent step of the flow's own that says what it does by its `riskClass`. */
const agentStep = (riskClass: string) => ({
  component_type: "AgentNode", id: "act", name: "act", metadata: { cinatra: { riskClass } }, agent: { $component_ref: "actor" },
});
const actor = { actor: { component_type: "Agent", id: "actor", name: "actor", system_prompt: "Do the work.", inputs: [], outputs: [] } };
const MANIFEST: Manifest = { name: MADE_UP, cinatra: { kind: "agent" } };

describe("made-up agents: the schedule a person sets starts the runs, whatever the agent declares", () => {
  // red-first-expect: to be greater than 0
  it("a repeated run takes a savepoint of the transaction that creates it", async () => {
    state.savepoints = 0;
    const compiled = await compile(MADE_UP, flowOf({}), MANIFEST);
    expect(await scheduleFindings("a made-up agent", compiled, MANIFEST)).toEqual([]);
    expect(state.savepoints).toBeGreaterThan(0);
  });

  // red-first-pin: the runs start at the person's times under every declaration core reads on this road
  it("the runs start at the person's times under every declaration core reads on this road", async () => {
    // What the agent declares, what the compiler makes of it, and the shape that proves core read it.
    const cases: Array<[string, Declares, (c: CompiledAgentOas) => unknown, unknown]> = [
      ["nothing", {}, (c) => [c.triggerMode, c.gatedSteps], ["full", []]],
      ["a step held until the trigger fires", { steps: [agentStep("made_up_records_send")], parts: actor }, (c) => c.gatedSteps.length, 1],
      ["a runtime core does not know", { flow: { runtime: "made-up-runtime" } }, (c) => c.triggerMode, "start-only"],
      [
        "setup inputs, one of them hidden with a default",
        {
          inputs: [{ title: "topic", type: "string" }, { title: "options", type: "object" }, { title: "tone", type: "string", default: "plain" }],
          start: { required: ["topic", "options"], hidden: ["tone"] },
        },
        (c) => new Set((c.inputSchema as { required?: string[] }).required),
        new Set(["topic", "options"]),
      ],
      ["an approval step", { steps: [gateStep({ requiresApproval: true })] }, (c) => c.approvalPolicy.steps.some((s) => s.requiresApproval), true],
    ];
    const findings: string[] = [];
    for (const [what, declares, reading, expected] of cases) {
      const compiled = await compile(MADE_UP, flowOf(declares), MANIFEST);
      expect(reading(compiled), what).toEqual(expected);
      findings.push(...(await scheduleFindings(`an agent that declares ${what}`, compiled, MANIFEST)));
    }
    expect(findings).toEqual([]);
  });

  // red-first-pin: the runs start at the person's times when the published provider stands in for a missing runtime
  it("the runs start at the person's times when the published provider stands in for a missing runtime", async () => {
    // The same step is held for its trigger under the one provider, and no single step can be held under the other.
    for (const [executionProvider, expected] of [["default", ["start-only", 0]], ["wayflow", ["full", 1]]] as const) {
      const manifest = { ...MANIFEST, cinatra: { ...MANIFEST.cinatra, executionProvider } };
      const compiled = await compile(MADE_UP, flowOf({ steps: [agentStep("made_up_records_send")], parts: actor }), manifest);
      expect([compiled.triggerMode, compiled.gatedSteps.length], executionProvider).toEqual(expected);
      expect(await scheduleFindings(`an agent published for ${executionProvider}`, compiled, manifest)).toEqual([]);
    }
  });

  // red-first-pin: the runs start at the person's times when the agent declares gate steps, one of them with a risk class
  it("the runs start at the person's times when the agent declares gate steps, one of them with a risk class", async () => {
    const gate = { renderer: "@example/made-up-agent:output", hitlOwnedBy: "self", gateCount: 1 };
    const gateSteps = [{ ...gate, name: "Review" }, { ...gate, name: "Send", riskClass: "made_up_records_send" }];
    const part = { component_type: "FlowNode", id: "review", name: "Review and send", subflow: { $component_ref: "review_flow" }, metadata: { cinatra: { gateSteps } } };
    const subflow = { ...flowOf({ steps: [gateStep({ renderer: gate.renderer, requiresApproval: true })] }), id: "review_flow" };
    const compiled = await compile(MADE_UP, flowOf({ flow: { type: "orchestrator" }, steps: [part], parts: { review_flow: subflow } }), MANIFEST);
    expect(compiled.approvalPolicy.steps.map((s) => [s.name, s.riskClass])).toEqual([["Review", undefined], ["Send", "made_up_records_send"]]);
    // A step of a sub-agent is not held for its risk class (collectGatedSteps): the run waits as a whole.
    expect(compiled.gatedSteps).toEqual([]);
    expect(await scheduleFindings("an agent with gate steps", compiled, MANIFEST)).toEqual([]);
  });

  // red-first-pin: the check reports an agent whose declaration keeps every scheduled run from starting
  it("the check reports an agent whose declaration keeps every scheduled run from starting", async () => {
    const hidden = { inputs: [{ title: "secret", type: "string" }], start: { hidden: ["secret"] } };
    const compiled = await compile(MADE_UP, flowOf(hidden), MANIFEST);
    const findings = await scheduleFindings(MADE_UP, compiled, MANIFEST);
    expect(findings).toHaveLength(SETTINGS.length);
    for (const [i, { label }] of SETTINGS.entries()) {
      expect(findings[i]).toContain(`${MADE_UP}: ${label}: after setup the run is failed`);
      // For this reason and no other: the executor's own words on a hidden input nothing can supply.
      expect(findings[i]).toContain(`${MADE_UP} declares hidden input(s) "secret" with no default`);
    }
  });
});

describe("every pinned agent: the schedule a person sets starts its runs", () => {
  // red-first-pin: starts at the person's times, with the inputs of the scheduled run
  it("starts at the person's times, with the inputs of the scheduled run", async () => {
    const required = new Set<string>(
      (JSON.parse(readFileSync(path.join(REPO_ROOT, REQUIRED_LOCK), "utf8")).packages ?? []).map((p: { packageName: string }) => p.packageName),
    );
    const pinned = pinnedPacks(REPO_ROOT) as Array<{ name: string; sha: string }>;
    const findings: string[] = [];
    const missing: string[] = [];
    const count = { read: 0, notAnAgent: 0, withoutFlow: 0, agents: 0, held: 0 };
    for (const { name, sha } of pinned) {
      let pack: { dir: string; rel: string };
      try {
        pack = packCheckout(REPO_ROOT, name, sha);
      } catch (err) {
        // The shared reader tells an absent pack from a broken one by its message alone; any other message stands as a failure.
        if (!String((err as Error).message).includes("is not checked out at")) throw err;
        missing.push(name);
        continue;
      }
      count.read += 1;
      const entries = new Map((packFiles(pack.dir, sha, pack.rel) as Array<{ rel: string; mode: string }>).map((e) => [e.rel, e]));
      const manifest = readPinnedJson(pack.dir, sha, entries.get("package.json"), `${pack.rel}/package.json`) as Manifest;
      if (manifest.cinatra?.kind !== "agent") count.notAnAgent += 1;
      else if (!entries.has(FLOW_REL)) count.withoutFlow += 1;
      else {
        const compiled = await compile(name, readPinnedJson(pack.dir, sha, entries.get(FLOW_REL), `${pack.rel}/${FLOW_REL}`), manifest);
        count.agents += 1;
        if (compiled.gatedSteps.length > 0) count.held += 1;
        findings.push(...(await scheduleFindings(name, compiled, manifest)));
      }
    }
    // One tree may miss packs: the one pruned to the required extensions (scripts/ci/prune-extensions-to-required.mjs),
    // which misses every pack pinned for development alone. In any other tree a missing pinned pack fails, by name.
    const devOnly = pinned.map((p) => p.name).filter((name) => !required.has(name));
    const requiredOnly = missing.length > 0 && same([...missing].sort(), [...devOnly].sort());
    process.stdout.write(
      `[schedule-setting] ${count.read} of ${pinned.length} pinned packs read: ${count.agents} agents with a flow (${count.held} with a held step), ` +
        `${count.withoutFlow} agents without one, ${count.notAnAgent} other packs\n` +
        (requiredOnly ? `[schedule-setting] NOT READ (the tree holds only the required extensions): ${missing.join(", ")}\n` : ""),
    );
    expect(requiredOnly ? [] : missing, "pinned packs that are not checked out").toEqual([]);
    expect(count.read).toBe(requiredOnly ? required.size : pinned.length);
    expect(count.agents).toBeGreaterThan(0);
    expect(findings).toEqual([]);
  }, 600_000);
});

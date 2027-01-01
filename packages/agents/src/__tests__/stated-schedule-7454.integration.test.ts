/**
 * A run with a stated time, on a real database (cinatra#7454).
 *
 * A person in a conversation starts a made-up agent that asks for one text and
 * names a time. Driven for real: `agent_run`, the worker, the answer to the form,
 * the schedule step's own Confirm, the schedule's row and the release job.
 * Stand-ins: the session, the execution queue, the job queue (this file says when a
 * job is due), the live event stream, and the outside agent, which records what it
 * gets.
 *
 * DB-gated: skips when SUPABASE_DB_URL is unset.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const h = vi.hoisted(() => ({
  /** What waits for the worker. */
  queued: [] as { runId: string; resumedFromSetup?: boolean; jobId?: string }[],
  /** The ids the execution queue has seen. A finished job keeps its id, as in BullMQ. */
  ids: new Map<string, "waiting" | "finished">(),
  /** The next write of a schedule row fails. */
  rowFails: false,
  /** The one-off jobs, each with the time it is due. */
  jobs: new Map<string, { runId: string; due: number }>(),
  /** The repeating jobs. */
  repeating: new Map<string, { runId: string; pattern: string; tz: string }>(),
  /** What the outside agent was asked. */
  asked: [] as string[],
  events: [] as { runId: string; event: { type: string } }[],
}));

vi.mock("@/lib/auth-session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth-session")>()),
  getAuthSession: vi.fn(async () => null),
  resolveOrgRoleForUser: vi.fn(async () => "member"),
}));
vi.mock("@/lib/agent-run-enqueue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/agent-run-enqueue")>()),
  enqueueAgentRun: vi.fn(async (data: { runId: string }, options?: { jobId?: string; overwriteIfStale?: boolean }) => {
    const jobId = options?.jobId ?? randomUUID();
    const seen = h.ids.get(jobId);
    if (!seen || (seen === "finished" && options?.overwriteIfStale)) {
      h.ids.set(jobId, "waiting");
      h.queued.push({ ...data, jobId });
    }
    return { runId: data.runId, jobId: data.runId, status: "queued" };
  }),
}));
vi.mock("@/lib/background-jobs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/background-jobs")>()),
  getRedisConnection: vi.fn(async () => ({ set: async () => "OK", get: async () => null, exists: async () => 0, del: async () => 1 })),
  enqueueBackgroundJob: vi.fn(async (_name: string, data: { runId: string }, options?: { jobId: string; delay?: number }) => {
    if (options?.delay !== undefined) h.jobs.set(options.jobId, { runId: data.runId, due: Date.now() + options.delay });
    // The answer to the form gives the run back to the worker by this road.
    else if (options?.jobId.startsWith("resume-")) h.queued.push(data);
  }),
  ensureBackgroundJobRuntime: vi.fn(async () => ({
    queue: {
      getJob: async () => undefined,
      removeJobScheduler: async () => undefined,
      upsertJobScheduler: async (id: string, repeat: { pattern: string; tz: string }, job: { data: { runId: string } }) => {
        h.repeating.set(id, { ...repeat, ...job.data });
      },
    },
  })),
}));
vi.mock("@cinatra-ai/agent-ui-protocol/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@cinatra-ai/agent-ui-protocol/server")>()),
  publishAgUiEvent: vi.fn(async (runId: string, event: { type: string }) => void h.events.push({ runId, event })),
  publishA2UiEvent: vi.fn(async () => undefined),
  readLatestAgUiInterrupt: vi.fn(async (runId: string) =>
    h.events.findLast((entry) => entry.runId === runId && entry.event.type === "INTERRUPT")?.event ?? null),
}));
vi.mock("@/lib/nango-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/nango-system")>()),
  getNangoConnection: vi.fn(async () => null),
  listSavedNangoConnections: (kind: string) =>
    kind === "a2aServer" ? [{ providerConfigKey: "made-up", connectionId: "made-up", metadata: { baseUrl: "https://agent.example.com" } }] : [],
}));
vi.mock("../trigger-store", async (importOriginal) => {
  const real = await importOriginal<typeof import("../trigger-store")>();
  return {
    ...real,
    createOrUpdateRunTrigger: vi.fn(async (...args: Parameters<typeof real.createOrUpdateRunTrigger>) => {
      if (h.rowFails) throw new Error("the row could not be written");
      return real.createOrUpdateRunTrigger(...args);
    }),
  };
});
const dbUrl = process.env.SUPABASE_DB_URL;
const hasDb = typeof dbUrl === "string" && dbUrl.length > 0 && !isPlaceholderDbUrl(dbUrl);
const SCHEMA = process.env.SUPABASE_SCHEMA ?? "cinatra";
const SUITE = randomUUID();
const ORG = `org-stated-${SUITE}`;
const PERSON = `user-stated-${SUITE}`;
const AGENT = `@example-org/stated-agent-${SUITE.slice(0, 8)}`;
const authority = { orgId: ORG, can: () => true } as never;
const ONE_OFF = { kind: "scheduled", runAt: "2099-01-01T10:00", timezone: "UTC" } as const;
const DUE = Date.UTC(2099, 0, 1, 10);
const EVERY_MONDAY = {
  kind: "recurring", timezone: "Europe/Berlin",
  selection: {
    frequency: "weekly", interval: 1, weekdays: [1], dayOfMonth: 1, monthlyMode: "date", nthWeek: 1,
    monthlyWeekday: 1, quarterAnchor: "start", yearlyMonth: 1, hour: 9, minute: 0,
  },
} as const;

async function sql(text: string, values: unknown[] = []) {
  const client = new Client({ connectionString: dbUrl });
  await client.connect();
  try {
    return (await client.query(text, values)).rows;
  } finally {
    await client.end();
  }
}

beforeAll(async () => {
  if (!hasDb) return;
  await sql(`INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now())`, [ORG]);
  await sql(
    `INSERT INTO public."user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1, 'Example Person', $2, true, now(), now())`,
    [PERSON, `${PERSON}@example.com`],
  );
  await sql(`INSERT INTO public."member" (id, "organizationId", "userId", role, "createdAt") VALUES ($1, $2, $3, 'member', now())`, [`m-${PERSON}`, ORG, PERSON]);
  const { createAgentTemplate } = await import("../store");
  await createAgentTemplate({
    id: `t_${SUITE}`, name: "Example agent", packageName: AGENT, sourceNl: "test", compiledPlan: [], orgId: ORG,
    inputSchema: { type: "object", required: ["topic"], properties: { topic: { type: "string" } } },
    approvalPolicy: { steps: [] },
  } as never);
  await sql(`UPDATE "${SCHEMA}"."agent_templates" SET source_type = 'external', agent_url = 'https://agent.example.com' WHERE org_id = $1`, [ORG]);
}, 60_000);

afterAll(async () => {
  if (!hasDb) return;
  await sql(`DELETE FROM "${SCHEMA}"."agent_run_triggers" WHERE run_id IN (SELECT id FROM "${SCHEMA}"."agent_runs" WHERE org_id = $1)`, [ORG]);
  await sql(`DELETE FROM "${SCHEMA}"."agent_runs" WHERE org_id = $1`, [ORG]);
  await sql(`DELETE FROM "${SCHEMA}"."agent_templates" WHERE org_id = $1`, [ORG]);
  await sql(`DELETE FROM public."organization" WHERE id = $1`, [ORG]);
  await sql(`DELETE FROM public."user" WHERE id = $1`, [PERSON]);
});

beforeEach(async () => {
  const a2a = await import("@cinatra-ai/a2a");
  vi.spyOn(a2a, "createExternalA2AClient").mockResolvedValue({
    streamTask: async function* (message: string) {
      h.asked.push(message);
      yield { kind: "status-update", id: `task-${h.asked.length}`, status: { state: "working" } };
    },
  } as never);
  vi.spyOn(a2a, "startExternalSseProxyFromStream").mockResolvedValue(undefined as never);
  h.queued.length = 0;
  h.asked.length = 0;
  h.events.length = 0;
  h.jobs.clear();
  h.ids.clear();
  h.rowFails = false;
  h.repeating.clear();
});

/** The assistant's own call, for the person in the conversation. */
async function start(input: { topic?: string; schedule?: object }): Promise<string> {
  const { createAgentBuilderPrimitiveHandlers } = await import("../mcp/handlers");
  const answer = (await createAgentBuilderPrimitiveHandlers().agent_run({
    primitiveName: "agent_run",
    input: {
      packageName: AGENT,
      inputParams: JSON.stringify(input.topic ? { topic: input.topic } : {}),
      ...(input.schedule ? { schedule: input.schedule } : {}),
    },
    actor: {
      actorType: "human", source: "mcp", userId: PERSON, orgId: ORG, platformRole: "member", orgRole: "member",
      teamIds: [], projectGrants: [], projectIds: [], delegatedRestricted: true, orgWriteAuthority: authority,
    } as never,
    mode: "agentic",
  })) as { runId?: string; error?: string; scheduleConfirmed?: boolean };
  expect(answer.error).toBeUndefined();
  expect(answer.scheduleConfirmed).toBe(input.schedule ? false : undefined);
  return answer.runId!;
}

/** The worker takes everything that waits for it. */
async function work() {
  const { runAgentBuilderExecutionJob } = await import("../execution");
  for (const { jobId = `job-${randomUUID()}`, ...data } of h.queued.splice(0)) {
    await runAgentBuilderExecutionJob(data, jobId);
    h.ids.set(jobId, "finished");
  }
}

async function readRun(runId: string) {
  const { readAgentRunById } = await import("../store");
  return (await readAgentRunById(runId))!;
}

/** The time the schedule card of a waiting run opens on. */
async function timeOnTheCard(runId: string) {
  const { resolveProposalForRun } = await import("../trigger-schedule-proposal-service");
  const card = await resolveProposalForRun(runId, { userId: PERSON, orgId: ORG }, undefined, { fromScheduleStep: true });
  return card.phase === "run_pending" ? card.statedSchedule : card.phase;
}

async function confirm(runId: string, schedule: object) {
  const { armRunScheduleForActor } = await import("../trigger-service");
  return armRunScheduleForActor({ userId: PERSON, source: "ui" }, { runId, schedule: schedule as never });
}

async function fire(runId: string, jobId: string) {
  const { runAgentRunTriggerReleaseJob } = await import("../trigger-release-job");
  await runAgentRunTriggerReleaseJob({ runId }, jobId);
}

/** Nothing is set for this run, and nothing of it ran. */
async function expectNothingSet(runId: string) {
  const { readRunTriggerByRunId } = await import("../trigger-store");
  expect(await readRunTriggerByRunId(runId)).toBeNull();
  expect(h.jobs.size + h.repeating.size).toBe(0);
  expect(h.queued).toEqual([]);
  expect(h.asked).toEqual([]);
}

const asked = () => h.asked.map((message) => JSON.parse(message) as unknown);

describe.skipIf(!hasDb)("a run with a stated time", () => {
  it("with its input given: no form, the schedule card with that time, and it runs at that time with that input", async () => {
    const runId = await start({ topic: "made-up topic", schedule: ONE_OFF });
    await work();
    expect((await readRun(runId)).status).toBe("pending_trigger");
    expect(h.events.filter(({ event }) => event.type === "INTERRUPT")).toEqual([]);
    expect(await timeOnTheCard(runId)).toEqual(ONE_OFF);
    await expectNothingSet(runId);

    expect(await confirm(runId, ONE_OFF)).toMatchObject({ ok: true, alreadyArmed: false });
    expect((await readRun(runId)).status).toBe("armed");
    const [[jobId, job] = ["", { due: 0 }]] = [...h.jobs];
    expect(Math.abs(job.due - DUE)).toBeLessThan(5_000);
    expect(h.asked).toEqual([]);

    await fire(runId, jobId);
    await work();
    expect((await readRun(runId)).error).toBeNull();
    expect(asked()).toEqual([{ topic: "made-up topic" }]);
  });

  it("with its input missing: the form first, then the schedule card with that time, and nothing is set before Confirm", async () => {
    const runId = await start({ schedule: ONE_OFF });
    await work();
    expect((await readRun(runId)).status).toBe("pending_approval");
    await expectNothingSet(runId);

    const { approveReviewTaskInternal } = await import("../review-task-actions");
    await approveReviewTaskInternal(`setup-${runId}`, PERSON, { topic: "typed topic" }, "topic");
    await work();
    expect((await readRun(runId)).status).toBe("pending_trigger");
    expect(await timeOnTheCard(runId)).toEqual(ONE_OFF);
    await expectNothingSet(runId);

    expect(await confirm(runId, ONE_OFF)).toMatchObject({ ok: true });
    await fire(runId, [...h.jobs.keys()][0]!);
    await work();
    expect(asked()).toEqual([{ topic: "typed topic" }]);
  });

  it("starts nothing while its form or its schedule card is open, also when the worker takes it again", async () => {
    const open = await start({ schedule: ONE_OFF });
    const unconfirmed = await start({ topic: "made-up topic", schedule: ONE_OFF });
    await work();
    for (const [runId, status] of [[open, "pending_approval"], [unconfirmed, "pending_trigger"]] as const) {
      await fire(runId, `agent-run-trigger-${runId}`);
      h.queued.push({ runId });
      await work();
      expect((await readRun(runId)).status).toBe(status);
      await expectNothingSet(runId);
    }
  });

  it.each([["right after setup", { kind: "immediate" }], ["at a later time", ONE_OFF]] as const)(
    "a start whose schedule could not be stored goes back to the schedule step, and a second Confirm starts the run %s",
    async (_when, second) => {
      const runId = await start({ topic: "made-up topic", schedule: ONE_OFF });
      await work();
      h.rowFails = true;
      expect(await confirm(runId, { kind: "immediate" })).toMatchObject({ ok: false });
      await work();
      expect((await readRun(runId)).status).toBe("pending_trigger");
      expect(h.asked).toEqual([]);

      h.rowFails = false;
      expect(await confirm(runId, second)).toMatchObject({ ok: true });
      for (const jobId of h.jobs.keys()) await fire(runId, jobId);
      await work();
      expect(asked()).toEqual([{ topic: "made-up topic" }]);
    },
  );

  it("on a repeating schedule: each run has the inputs of the first and asks nothing", async () => {
    const runId = await start({ topic: "made-up topic", schedule: EVERY_MONDAY });
    await work();
    expect(await timeOnTheCard(runId)).toEqual(EVERY_MONDAY);
    expect(await confirm(runId, EVERY_MONDAY)).toMatchObject({ ok: true });
    const [[jobId, job] = ["", {}]] = [...h.repeating];
    expect(job).toMatchObject({ runId, tz: "Europe/Berlin" });
    await fire(runId, jobId);
    await fire(runId, jobId);
    const copies = h.queued.map((data) => data.runId);
    expect(new Set(copies).size).toBe(2);
    expect(copies).not.toContain(runId);
    await work();
    expect(asked()).toEqual([{ topic: "made-up topic" }, { topic: "made-up topic" }]);
    for (const copy of copies) expect((await readRun(copy)).statedSchedule).toBeNull();
  });
});

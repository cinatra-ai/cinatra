/**
 * Runs that start at a later time, on a real database (cinatra#6834).
 *
 * Two made-up agents: one run stands for the starter, its flow step names two
 * later starts of the other. Driven for real: the step's start module, the whole
 * `agent_run` and `agent_run_stop` handlers, the launch fence, the trigger
 * service with its claim, the release job, the save path of the schedule form
 * and the objects read's lineage. Stand-ins: the session, the runtime probe, the
 * execution queue, the readiness of one made-up connector, and the job queue,
 * which is a clock this file moves: a job runs when its delay is over.
 *
 * The person's project grant is a real row, read by the resolver the passthrough
 * uses, and the last write of a schedule can be made to fail once.
 *
 * DB-gated: skips when SUPABASE_DB_URL is unset (matches agent-run-start-key).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { POLICY_VERSION, type ActorContext } from "@/lib/authz/actor-context";

const h = vi.hoisted(() => ({
  jobs: new Map<string, { runId: string; due: number }>(),
  executed: [] as string[],
  unconfigured: false,
  loseLastWrite: false,
}));

vi.mock("@/lib/auth-session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth-session")>()),
  getAuthSession: vi.fn(async () => null),
  resolveOrgRoleForUser: vi.fn(async () => "member"),
}));
vi.mock("@/lib/agent-run-enqueue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/agent-run-enqueue")>()),
  enqueueAgentRun: vi.fn(async ({ runId }: { runId: string }) => {
    h.executed.push(runId);
    return { runId, jobId: runId, status: "queued" };
  }),
}));
vi.mock("../wayflow-preflight", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../wayflow-preflight")>()),
  preflightWayflowAgent: vi.fn(async () => ({ code: "OK" })),
}));
vi.mock("@/lib/agent-run-readiness", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/agent-run-readiness")>()),
  assertAgentRunReadyByPackage: vi.fn(async (_pkg: string, agent: string) =>
    h.unconfigured
      ? {
          error: "Example Connector is not configured.",
          code: "AGENT_RUN_CONNECTIONS_UNCONFIGURED",
          agent,
          agentDisplayName: agent,
          unconfiguredConnectors: [{ displayName: "Example Connector", packageName: "@example-org/example-connector" }],
        }
      : null,
  ),
}));
vi.mock("../trigger-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../trigger-store")>();
  return {
    ...actual,
    createOrUpdateRunTrigger: vi.fn(async (input: Parameters<typeof actual.createOrUpdateRunTrigger>[0]) => {
      if (h.loseLastWrite && input.jobSchedulerId) {
        h.loseLastWrite = false;
        throw new Error("the last write of the schedule failed");
      }
      return actual.createOrUpdateRunTrigger(input);
    }),
  };
});
vi.mock("@/lib/background-jobs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/background-jobs")>();
  return {
    ...actual,
    getRedisConnection: vi.fn(async () => ({ set: async () => "OK", exists: async () => 0, del: async () => 1 })),
    enqueueBackgroundJob: vi.fn(async (_name: string, data: { runId: string }, options: { jobId: string; delay: number }) => {
      // As the queue does: a job id it still holds is not added a second time.
      if (!h.jobs.has(options.jobId)) h.jobs.set(options.jobId, { runId: data.runId, due: Date.now() + options.delay });
    }),
    ensureBackgroundJobRuntime: vi.fn(async () => ({
      queue: {
        getJob: async (id: string) => (h.jobs.has(id) ? { remove: async () => void h.jobs.delete(id) } : null),
        removeJobScheduler: async () => undefined,
      },
    })),
  };
});

const SCHEMA = process.env.SUPABASE_SCHEMA ?? "cinatra";
const dbUrl = process.env.SUPABASE_DB_URL;
const hasDb = typeof dbUrl === "string" && dbUrl.length > 0 && !isPlaceholderDbUrl(dbUrl);

const ORG = "org-later-start-6834";
const PERSON = "user-later-start-6834";
const PROJECT = `project-${randomUUID()}`;
const STEP = "start-later-step";
const LATER_AGENT = `@example-org/later-agent-${randomUUID().slice(0, 8)}`;
const HOUR = 60 * 60 * 1000;
const authority = { orgId: ORG, can: () => true } as never;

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
  await sql(
    `INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now()) ON CONFLICT (id) DO NOTHING`,
    [ORG],
  );
  await sql(
    `INSERT INTO public."user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
     VALUES ($1, 'Example Person', $2, true, now(), now()) ON CONFLICT (id) DO NOTHING`,
    [PERSON, `${PERSON}@example.com`],
  );
  await sql(
    `INSERT INTO public."member" (id, "organizationId", "userId", role, "createdAt") VALUES ($1, $2, $3, 'member', now()) ON CONFLICT (id) DO NOTHING`,
    [`m-${PERSON}`, ORG, PERSON],
  );
  await sql(
    `INSERT INTO "${SCHEMA}"."projects" (id, name, slug, owner_level, owner_id, organization_id) VALUES ($1, 'Example project', $1, 'user', 'someone-else', $2)`,
    [PROJECT, ORG],
  );
}, 30_000);

afterAll(async () => {
  if (!hasDb) return;
  await sql(`DELETE FROM "${SCHEMA}"."projects" WHERE id = $1`, [PROJECT]);
  await sql(`DELETE FROM public."organization" WHERE id = $1`, [ORG]);
  await sql(`DELETE FROM public."user" WHERE id = $1`, [PERSON]);
});

async function grantProject() {
  await sql(
    `INSERT INTO "${SCHEMA}"."project_access" (project_id, principal_level, principal_id, role, granted_by)
     VALUES ($1, 'user', $2, 'write', 'someone-else') ON CONFLICT DO NOTHING`,
    [PROJECT, PERSON],
  );
}

beforeEach(async () => {
  h.jobs.clear();
  h.executed.length = 0;
  h.unconfigured = false;
  h.loseLastWrite = false;
  if (hasDb) await grantProject();
});

async function makeTemplate(packageName: string): Promise<string> {
  const { createAgentTemplate } = await import("../store");
  const id = `t_${randomUUID()}`;
  await createAgentTemplate({
    id,
    name: packageName,
    packageName,
    sourceNl: "test",
    compiledPlan: [],
    inputSchema: {},
    approvalPolicy: { steps: [] },
    orgId: ORG,
  } as never);
  return id;
}

/** The run whose flow step makes the later starts. */
async function makeStarter(): Promise<string> {
  const { createAgentRun } = await import("../store");
  const templateId = await makeTemplate(`@example-org/starter-agent-${randomUUID().slice(0, 8)}`);
  const id = `r_${randomUUID()}`;
  await createAgentRun(
    { id, templateId, inputParams: {}, orgId: ORG, runBy: PERSON, projectId: PROJECT } as never,
    authority,
  );
  return id;
}

const actorContext: ActorContext = {
  principalType: "HumanUser",
  principalId: PERSON,
  organizationId: ORG,
  platformRole: "member",
  teamIds: [],
  projectGrants: [],
  projectIds: [],
  authSource: "a2a",
  policyVersion: POLICY_VERSION,
};

/** What the flow step posts, as the passthrough hands it on. */
async function step(starterId: string, starts: unknown) {
  const { startRunsLater } = await import("@/lib/agent-runs-start-later");
  const { createAgentBuilderPrimitiveHandlers } = await import("../mcp/handlers");
  const { buildActorContextFromRun, resolveRunOwnerMembershipOrgRole } = await import("@/lib/authz/build-actor-context-from-run");
  return startRunsLater({
    input: { starts },
    run: { id: starterId, orgId: ORG, runBy: PERSON },
    verifiedStepId: STEP,
    // The role and the grants as the passthrough route reads them, live, for each call.
    actor: {
      actorType: "human", source: "a2a", userId: PERSON, orgId: ORG, platformRole: "member",
      orgRole: await resolveRunOwnerMembershipOrgRole({ orgId: ORG, runBy: PERSON }),
    } as never,
    actorContext: await buildActorContextFromRun({ id: starterId, runBy: PERSON, orgId: ORG }),
    agentRun: createAgentBuilderPrimitiveHandlers().agent_run as never,
  });
}

async function made(starterId: string, starts: unknown) {
  const outcome = await step(starterId, starts);
  if (!outcome.ok) throw new Error(outcome.error);
  return outcome.result.runs;
}

/** Move the clock: every job whose time has come runs once. */
async function reach(at: number) {
  const { runAgentRunTriggerReleaseJob } = await import("../trigger-release-job");
  for (const [id, job] of [...h.jobs]) {
    if (job.due <= at) await runAgentRunTriggerReleaseJob({ runId: job.runId }, id);
  }
}

async function runOf(id: string) {
  const { readAgentRunById } = await import("../store");
  const run = await readAgentRunById(id);
  if (!run) throw new Error(`no run ${id}`);
  return run;
}

const iso = (ms: number) => new Date(ms).toISOString();

describe.skipIf(!hasDb)("a flow step starts later runs without a model (cinatra#6834)", () => {
  it("two later runs with different inputs start at their times, not before, read the records their inputs name, and a repeated step starts no further run", async () => {
    await makeTemplate(LATER_AGENT);
    const starter = await makeStarter();
    const t0 = Date.now();
    const starts = [
      { packageName: LATER_AGENT, startAt: iso(t0 + HOUR), inputParams: { note: "first", recordId: "record-1" } },
      { packageName: LATER_AGENT, startAt: iso(t0 + 2 * HOUR), inputParams: { note: "second", records: ["record-2"] } },
    ];
    const [first, second] = await made(starter, starts);
    expect([first!.status, second!.status]).toEqual(["armed", "armed"]);
    expect(h.executed).toEqual([]);

    // Same person, organization and project as the starter, and named by it.
    for (const [made, note] of [[first!, "first"], [second!, "second"]] as const) {
      expect(await runOf(made.runId)).toMatchObject({
        runBy: PERSON,
        orgId: ORG,
        projectId: PROJECT,
        startedByRunId: starter,
        inputParams: { note },
      });
    }

    // The same step again: the same two runs, and no third job or run.
    const again = await made(starter, starts);
    expect(again.map((r) => [r.runId, r.alreadyStarted])).toEqual([
      [first!.runId, true],
      [second!.runId, true],
    ]);
    expect(h.jobs.size).toBe(2);
    expect(await sql(`SELECT id FROM "${SCHEMA}"."agent_runs" WHERE started_by_run_id = $1`, [starter])).toHaveLength(2);

    // Each starts at its own time, and not before.
    await reach(t0 + HOUR - 1_000);
    expect(h.executed).toEqual([]);
    await reach(t0 + HOUR + 1_000);
    expect(h.executed).toEqual([first!.runId]);
    expect((await runOf(second!.runId)).status).toBe("armed");
    await reach(t0 + 2 * HOUR + 1_000);
    expect(new Set(h.executed)).toEqual(new Set([first!.runId, second!.runId]));

    // Each reads the starter's record its own inputs name, and not the other's.
    const { createExtensionObjectsPort } = await import("@/lib/extension-objects-port");
    const read = (runId: string, objectId: string) =>
      createExtensionObjectsPort(
        {
          packageName: LATER_AGENT,
          packageVersion: "1.0.0",
          cinatra: { kind: "agent", dependencies: [] },
          run: { id: runId, orgId: ORG, runBy: PERSON },
          actor: actorContext,
        },
        {
          readObject: (id) => ({ id, type: "@example-org/records:record", data: { of: id }, runId: starter, orgId: ORG }),
          audit: async () => {},
        },
      ).read({ objectId });
    await expect(read(first!.runId, "record-1")).resolves.toMatchObject({ data: { of: "record-1" } });
    await expect(read(second!.runId, "record-2")).resolves.toMatchObject({ data: { of: "record-2" } });
    await expect(read(first!.runId, "record-2")).rejects.toThrow(/is not an object of this run/);
  }, 120_000);

  it("a person who lost the access to the starter's project starts nothing in it, and starts again once it is granted", async () => {
    await makeTemplate(`${LATER_AGENT}-project`);
    const starter = await makeStarter();
    const starts = [{ packageName: `${LATER_AGENT}-project`, startAt: iso(Date.now() + HOUR) }];
    await sql(`DELETE FROM "${SCHEMA}"."project_access" WHERE project_id = $1`, [PROJECT]);
    expect(await step(starter, starts)).toEqual({
      ok: false,
      status: 400,
      error: "Later start 1 of 1: Missing project_access grant for project context.",
    });
    expect(await sql(`SELECT id FROM "${SCHEMA}"."agent_runs" WHERE started_by_run_id = $1`, [starter])).toEqual([]);
    expect(h.jobs.size).toBe(0);
    await grantProject();
    const [run] = await made(starter, starts);
    expect((await runOf(run!.runId)).projectId).toBe(PROJECT);
  }, 120_000);

  it("a schedule whose last write failed is a failed start, and the repeated step sets it on the same run", async () => {
    await makeTemplate(`${LATER_AGENT}-lost`);
    const starter = await makeStarter();
    const at = Date.now() + HOUR;
    const starts = [{ packageName: `${LATER_AGENT}-lost`, startAt: iso(at) }];
    h.loseLastWrite = true;
    const failed = await step(starter, starts);
    expect(failed).toMatchObject({ ok: false, error: expect.stringContaining("could not be scheduled. Nothing will start") });
    expect(h.jobs.size).toBe(0);
    const [row] = await sql(`SELECT id, status FROM "${SCHEMA}"."agent_runs" WHERE started_by_run_id = $1`, [starter]);
    expect(row.status).toBe("armed");

    const [again] = await made(starter, starts);
    expect(again).toMatchObject({ runId: row.id, status: "armed", alreadyStarted: true });
    expect(h.jobs.size).toBe(1);
    await reach(at + 1_000);
    expect(h.executed).toEqual([row.id]);
  }, 120_000);

  it("a repeated step that asks for another time is told the time that is set, and the run starts at that one", async () => {
    await makeTemplate(`${LATER_AGENT}-moved`);
    const starter = await makeStarter();
    const at = Math.ceil((Date.now() + HOUR) / 1_000) * 1_000;
    const start = (ms: number) => [{ packageName: `${LATER_AGENT}-moved`, startAt: iso(ms) }];
    const [first] = await made(starter, start(at));
    expect(first).toEqual({ runId: first!.runId, status: "armed", startAt: iso(at) });
    const [again] = await made(starter, start(at + HOUR));
    expect(again).toEqual({ ...first, alreadyStarted: true });
    await reach(at + 1_000);
    expect(h.executed).toEqual([first!.runId]);
  }, 120_000);

  it("refuses a list with a past time with a sentence, before it starts anything", async () => {
    await makeTemplate(`${LATER_AGENT}-past`);
    const starter = await makeStarter();
    const now = Date.now();
    const outcome = await step(starter, [
      { packageName: `${LATER_AGENT}-past`, startAt: iso(now + HOUR) },
      { packageName: `${LATER_AGENT}-past`, startAt: iso(now - HOUR) },
    ]);
    expect(outcome).toEqual({
      ok: false,
      status: 400,
      error: "Later start 2 of 2: startAt is in the past. A run can only be set to start later. Nothing was started.",
    });
    expect(await sql(`SELECT id FROM "${SCHEMA}"."agent_runs" WHERE started_by_run_id = $1`, [starter])).toEqual([]);
  }, 120_000);

  it("a waiting later run that was stopped does not start at its time", async () => {
    await makeTemplate(`${LATER_AGENT}-stop`);
    const starter = await makeStarter();
    const at = Date.now() + HOUR;
    const [waiting] = await made(starter, [{ packageName: `${LATER_AGENT}-stop`, startAt: iso(at) }]);
    const { createAgentBuilderPrimitiveHandlers } = await import("../mcp/handlers");
    const stopped = await createAgentBuilderPrimitiveHandlers().agent_run_stop({
      primitiveName: "agent_run_stop",
      input: { runId: waiting!.runId },
      actor: { actorType: "human", source: "ui", userId: PERSON, orgId: ORG, orgWriteAuthority: authority } as never,
      mode: "deterministic",
    });
    expect(stopped).toMatchObject({ status: "stopped" });
    await reach(at + 1_000);
    expect(h.executed).toEqual([]);
    expect((await runOf(waiting!.runId)).status).toBe("stopped");
  }, 120_000);

  it("a later run whose required connector is not configured at its time does not start, its owner is told, and it starts when the owner lets it go", async () => {
    await makeTemplate(`${LATER_AGENT}-held`);
    const starter = await makeStarter();
    const { setRunWaitNotifier } = await import("../run-wait-notifier");
    const told = vi.fn(async () => {});
    setRunWaitNotifier({ onEnterHumanWait: async () => {}, onLeaveHumanWait: async () => {}, onScheduledStartHeld: told } as never);
    try {
      const at = Date.now() + 3_000;
      const [waiting] = await made(starter, [{ packageName: `${LATER_AGENT}-held`, startAt: iso(at) }]);
      const runId = waiting!.runId;
      h.unconfigured = true;
      await new Promise((resolve) => setTimeout(resolve, 4_500)); // the stored time must really be over
      await reach(Date.now());
      expect(h.executed).toEqual([]);
      expect((await runOf(runId)).status).toBe("armed");
      expect(told).toHaveBeenCalledTimes(1);
      expect(told).toHaveBeenCalledWith({ runId, scheduledAt: expect.any(Date), connectors: ["Example Connector"] });

      // The owner configures the connector and saves a new time on the run's own schedule form.
      h.unconfigured = false;
      const { updateRunTriggerScheduleForActor } = await import("../trigger-service");
      const next = Date.now() + HOUR;
      const saved = await updateRunTriggerScheduleForActor(
        { userId: PERSON, source: "ui" } as never,
        { runId, schedule: { kind: "scheduled", runAt: iso(next).slice(0, 19), timezone: "UTC" } } as never,
      );
      expect(saved).toEqual({ ok: true, runId });
      await reach(next + 1_000);
      expect(h.executed).toEqual([runId]);
    } finally {
      setRunWaitNotifier(null as never);
    }
  }, 120_000);
});

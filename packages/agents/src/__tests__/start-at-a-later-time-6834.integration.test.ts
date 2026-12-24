/**
 * A run that starts at a later time, on a real database (cinatra#6834).
 *
 * Two made-up agents: a run of one stands for the starter and starts the other
 * through `agent_run` with a start time. Driven for real: the whole `agent_run`
 * and `agent_run_stop` handlers, the start key and its unique index, the launch
 * fence, the trigger service with its claim, and the release job. Stand-ins: the
 * session, the runtime probe, the execution queue, and the job queue, which is a
 * clock this file moves: each job is delivered once, when its delay is over.
 *
 * The person's project grant is a real row, and the last write of a schedule can
 * be made to fail once.
 *
 * DB-gated: skips when SUPABASE_DB_URL is unset (matches agent-run-start-key).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const h = vi.hoisted(() => ({
  jobs: new Map<string, { runId: string; due: number; delivered?: true }>(),
  executed: [] as string[],
  loseLastWrite: false,
  duringPreflight: null as null | (() => Promise<unknown>),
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
  preflightWayflowAgent: vi.fn(async () => {
    const meanwhile = h.duringPreflight;
    h.duringPreflight = null;
    if (meanwhile && (await meanwhile()) === "refuse") return { code: "WAYFLOW_AGENT_NOT_REGISTERED", error: "The runtime has not loaded this agent." };
    return { code: "OK" };
  }),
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

// Every id is new for this run of the suite, so it can remove its rows and no other's.
const SUITE = randomUUID();
const ORG = `org-later-start-${SUITE}`;
const PERSON = `user-later-start-${SUITE}`;
const PROJECT = `project-${SUITE}`;
const OTHER_PROJECT = `project-other-${SUITE}`;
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
    `INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now())`,
    [ORG],
  );
  await sql(
    `INSERT INTO public."user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
     VALUES ($1, 'Example Person', $2, true, now(), now())`,
    [PERSON, `${PERSON}@example.com`],
  );
  await sql(
    `INSERT INTO public."member" (id, "organizationId", "userId", role, "createdAt") VALUES ($1, $2, $3, 'member', now())`,
    [`m-${PERSON}`, ORG, PERSON],
  );
  for (const project of [PROJECT, OTHER_PROJECT]) {
    await sql(
      `INSERT INTO "${SCHEMA}"."projects" (id, name, slug, owner_level, owner_id, organization_id) VALUES ($1, 'Example project', $1, 'user', 'someone-else', $2)`,
      [project, ORG],
    );
  }
}, 30_000);

afterAll(async () => {
  if (!hasDb) return;
  await sql(`DELETE FROM "${SCHEMA}"."agent_run_triggers" WHERE run_id IN (SELECT id FROM "${SCHEMA}"."agent_runs" WHERE org_id = $1)`, [ORG]);
  await sql(`DELETE FROM "${SCHEMA}"."agent_runs" WHERE org_id = $1`, [ORG]);
  await sql(`DELETE FROM "${SCHEMA}"."agent_templates" WHERE org_id = $1`, [ORG]);
  await sql(`DELETE FROM "${SCHEMA}"."project_access" WHERE project_id = ANY($1)`, [[PROJECT, OTHER_PROJECT]]);
  await sql(`DELETE FROM "${SCHEMA}"."projects" WHERE organization_id = $1`, [ORG]);
  await sql(`DELETE FROM public."organization" WHERE id = $1`, [ORG]);
  await sql(`DELETE FROM public."user" WHERE id = $1`, [PERSON]);
});

async function grantProject(project = PROJECT) {
  await sql(
    `INSERT INTO "${SCHEMA}"."project_access" (project_id, principal_level, principal_id, role, granted_by)
     VALUES ($1, 'user', $2, 'write', 'someone-else') ON CONFLICT DO NOTHING`,
    [project, PERSON],
  );
}

beforeEach(async () => {
  h.jobs.clear();
  h.executed.length = 0;
  h.loseLastWrite = false;
  h.duringPreflight = null;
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
async function makeStarter(projectId = PROJECT): Promise<string> {
  const { createAgentRun } = await import("../store");
  const templateId = await makeTemplate(`@example-org/starter-agent-${randomUUID().slice(0, 8)}`);
  const id = `r_${randomUUID()}`;
  await createAgentRun(
    { id, templateId, inputParams: {}, orgId: ORG, runBy: PERSON, projectId } as never,
    authority,
  );
  return id;
}

type Answer = { runId?: string; status?: string; startAt?: string | null; alreadyStarted?: boolean; error?: string; message?: string };

/** What the starter's own call of `agent_run` gives, with the person's role and grants read live. */
async function start(starterId: string, input: { packageName: string; startAt: string; inputParams?: object; timeoutSeconds?: number; key?: string }): Promise<Answer> {
  const { createAgentBuilderPrimitiveHandlers } = await import("../mcp/handlers");
  const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server/request-context");
  const { buildActorContextFromRun, resolveRunOwnerMembershipOrgRole } = await import("@/lib/authz/build-actor-context-from-run");
  const person = await buildActorContextFromRun({ id: starterId, runBy: PERSON, orgId: ORG });
  const orgRole = await resolveRunOwnerMembershipOrgRole({ orgId: ORG, runBy: PERSON });
  return mcpRequestContextStorage.run({ runId: starterId, verifiedRunScopeId: starterId } as never, () =>
    createAgentBuilderPrimitiveHandlers().agent_run({
      primitiveName: "agent_run",
      input: {
        packageName: input.packageName,
        startAt: input.startAt,
        ...(input.inputParams ? { inputParams: JSON.stringify(input.inputParams) } : {}),
        ...(input.timeoutSeconds ? { timeoutSeconds: input.timeoutSeconds } : {}),
        ...(input.key ? { idempotencyKey: input.key } : {}),
      },
      actor: {
        actorType: "human", source: "a2a", userId: PERSON, orgId: ORG, platformRole: "member", orgRole,
        teamIds: person.teamIds, projectGrants: person.projectGrants, projectIds: person.projectIds,
      } as never,
      mode: "agentic",
    }),
  ) as Promise<Answer>;
}

/** An agent, a run that starts it, and the call that does so. */
async function scene(name: string) {
  const packageName = `${LATER_AGENT}-${name}`;
  await makeTemplate(packageName);
  const starter = await makeStarter();
  return {
    starter,
    packageName,
    // A key belongs to the person, not to the agent: each scene has keys of its own.
    call: (startAt: number, { key = "task", ...over }: { inputParams?: object; timeoutSeconds?: number; key?: string } = {}) =>
      start(starter, { packageName, startAt: iso(startAt), key: `${starter}:${key}`, ...over }),
    runs: () => sql(`SELECT id, status FROM "${SCHEMA}"."agent_runs" WHERE started_by_run_id = $1`, [starter]),
  };
}

async function stop(runId: string) {
  const { createAgentBuilderPrimitiveHandlers } = await import("../mcp/handlers");
  return createAgentBuilderPrimitiveHandlers().agent_run_stop({
    primitiveName: "agent_run_stop",
    input: { runId },
    actor: { actorType: "human", source: "ui", userId: PERSON, orgId: ORG, orgWriteAuthority: authority } as never,
    mode: "deterministic",
  });
}

/**
 * Move the clock: every job whose time has come is delivered, and never a second
 * time. A delivered job stays known to the queue until it is removed.
 */
async function reach(at: number) {
  const { runAgentRunTriggerReleaseJob } = await import("../trigger-release-job");
  for (const [id, job] of [...h.jobs]) {
    if (job.delivered || job.due > at) continue;
    job.delivered = true;
    await runAgentRunTriggerReleaseJob({ runId: job.runId }, id);
  }
}

async function runOf(id: string) {
  const { readAgentRunById } = await import("../store");
  const run = await readAgentRunById(id);
  if (!run) throw new Error(`no run ${id}`);
  return run;
}

const iso = (ms: number) => new Date(ms).toISOString();

describe.skipIf(!hasDb)("a run starts another agent's run at a later time (cinatra#6834)", () => {
  it("two later runs with different inputs are let go at their times, not before, and exactly once", async () => {
    const { starter, call, runs } = await scene("two");
    const t0 = Date.now();
    const first = await call(t0 + HOUR, { inputParams: { note: "first" }, key: "first" });
    const second = await call(t0 + 2 * HOUR, { inputParams: { note: "second" }, key: "second" });
    expect(first).toMatchObject({ status: "armed", startAt: iso(t0 + HOUR), message: expect.stringContaining("waits for its start time") });
    expect(second).toMatchObject({ status: "armed", startAt: iso(t0 + 2 * HOUR) });

    // Same person, organization and project as the starter, and named by it.
    for (const [made, note] of [[first, "first"], [second, "second"]] as const) {
      expect(await runOf(made.runId!)).toMatchObject({ runBy: PERSON, orgId: ORG, projectId: PROJECT, startedByRunId: starter, inputParams: { note } });
    }

    // The same calls again: the same two runs, no third run and no third job.
    expect(await call(t0 + HOUR, { inputParams: { note: "first" }, key: "first" })).toMatchObject({ runId: first.runId, alreadyStarted: true, startAt: iso(t0 + HOUR) });
    expect(await call(t0 + 2 * HOUR, { inputParams: { note: "second" }, key: "second" })).toMatchObject({ runId: second.runId, alreadyStarted: true });
    expect(await runs()).toHaveLength(2);
    expect(h.jobs.size).toBe(2);

    // The dispatches are compared as a list: a second one of the same run fails here.
    await reach(t0 + HOUR - 1);
    expect(h.executed).toEqual([]);
    await reach(t0 + HOUR + 1_000);
    expect(h.executed).toEqual([first.runId]);
    await reach(t0 + 2 * HOUR + 1_000);
    expect(h.executed).toEqual([first.runId, second.runId]);

    // A repeat after the release says so, and lets nothing go again.
    const after = await call(t0 + HOUR, { inputParams: { note: "first" }, key: "first" });
    expect(after).toMatchObject({ runId: first.runId, status: "queued", startAt: iso(t0 + HOUR), error: expect.stringContaining("was already let go") });
    await reach(t0 + 3 * HOUR);
    expect(h.executed).toEqual([first.runId, second.runId]);
  }, 120_000);

  it("a person who lost the access to the starter's project starts nothing in it, and starts again once it is granted", async () => {
    const { call, runs } = await scene("project");
    const at = Date.now() + HOUR;
    await sql(`DELETE FROM "${SCHEMA}"."project_access" WHERE project_id = $1`, [PROJECT]);
    expect(await call(at)).toEqual({ error: "Missing project_access grant for project context." });
    expect(await runs()).toEqual([]);
    expect(h.jobs.size).toBe(0);
    await grantProject();
    expect((await runOf((await call(at)).runId!)).projectId).toBe(PROJECT);
  }, 120_000);

  it("a schedule whose last write failed leaves the run without one, says so, and no repeat sets it", async () => {
    const { call, runs } = await scene("lost");
    const at = Date.now() + HOUR;
    h.loseLastWrite = true;
    const failed = await call(at);
    const [row] = await runs();
    expect(failed).toMatchObject({
      runId: row.id, status: "armed",
      error: `The schedule could not be set. Run ${row.id} exists without a schedule, so it will not start; it can be stopped.`,
    });
    expect(h.jobs.size).toBe(0);
    for (let i = 0; i < 2; i += 1) {
      expect(await call(at)).toMatchObject({ runId: row.id, status: "armed", error: expect.stringContaining("has no schedule that will start it") });
    }
    expect(await runs()).toEqual([row]);
    expect(h.jobs.size).toBe(0);
    await reach(at + 1_000);
    expect(h.executed).toEqual([]);
    expect(await stop(row.id)).toMatchObject({ status: "stopped" });
  }, 120_000);

  it("a waiting run that was stopped does not start, and a repeat says so before and after its time", async () => {
    const { call } = await scene("stopped");
    const at = Date.now() + HOUR;
    const { runId } = await call(at);
    expect(await stop(runId!)).toMatchObject({ status: "stopped" });
    const stopped = { runId, status: "stopped", startAt: iso(at), error: expect.stringContaining("is stopped and will not start") };
    expect(await call(at)).toMatchObject(stopped);
    await reach(at + 1_000);
    expect(h.executed).toEqual([]);
    expect(await call(at)).toMatchObject(stopped);
    expect((await runOf(runId!)).status).toBe("stopped");
  }, 120_000);

  it("a repeat with another time or other inputs is refused with the stored time, and the run starts at that one", async () => {
    const { call } = await scene("moved");
    const at = Date.now() + HOUR;
    const { runId } = await call(at, { inputParams: { note: "a", n: 1 } });
    expect(await call(at, { inputParams: { n: 1, note: "a" } })).toMatchObject({ runId, message: expect.any(String) });
    expect(await call(at + HOUR, { inputParams: { note: "a", n: 1 } })).toMatchObject({ runId, startAt: iso(at), error: expect.stringContaining("another start time") });
    expect(await call(at, { inputParams: { note: "b", n: 1 } })).toMatchObject({ runId, startAt: iso(at), error: expect.stringContaining("other inputs") });
    expect((await runOf(runId!)).inputParams).toEqual({ note: "a", n: 1 });
    await reach(at + 1_000);
    expect(h.executed).toEqual([runId]);
  }, 120_000);

  it("the same key from a starter in another project is refused without a word about the first project's run", async () => {
    const { starter, packageName, call } = await scene("projects");
    const at = Date.now() + HOUR;
    const first = await call(at);
    await grantProject(OTHER_PROJECT);
    const other = await makeStarter(OTHER_PROJECT);
    const same = { packageName, startAt: iso(at), key: `${starter}:task` };
    expect(await start(other, same)).toEqual({ error: expect.stringContaining("names a run in another project. Nothing was started or changed.") });
    expect(await sql(`SELECT id FROM "${SCHEMA}"."agent_runs" WHERE started_by_run_id = $1`, [other])).toEqual([]);
    expect(h.jobs.size).toBe(1);
    // Another starter in the first project is the same caller: it finds the run.
    expect(await start(await makeStarter(), same)).toMatchObject({ runId: first.runId, alreadyStarted: true, message: expect.any(String) });
    // Another key starts a run in the other project.
    expect((await runOf((await start(other, { ...same, key: `${other}:task` })).runId!)).projectId).toBe(OTHER_PROJECT);
  }, 120_000);

  it("the same key from a starter with another scope limit is refused without a word about the run", async () => {
    const { starter, packageName, call } = await scene("scopes");
    const at = Date.now() + HOUR;
    const first = await call(at);
    const narrow = await makeStarter();
    // The starter's stored limit, with its project part as the run creator derives it.
    const own = (await runOf(narrow)).oboCeiling ?? [];
    await sql(`UPDATE "${SCHEMA}"."agent_runs" SET obo_ceiling = $2 WHERE id = $1`, [narrow, JSON.stringify([...own, { tier: "team", id: "team-made-up" }])]);
    const same = { packageName, startAt: iso(at), key: `${starter}:task` };
    expect(await start(narrow, same)).toEqual({ error: expect.stringContaining("names a run with another scope limit. Nothing was started or changed.") });
    expect(await call(at)).toMatchObject({ runId: first.runId, alreadyStarted: true, message: expect.any(String) });
  }, 120_000);

  it("a repeat with another timeout is refused, and the stored one stays", async () => {
    const { call } = await scene("timeout");
    const at = Date.now() + HOUR;
    const { runId } = await call(at, { timeoutSeconds: 10 });
    expect(await call(at, { timeoutSeconds: 10 })).toMatchObject({ runId, message: expect.any(String) });
    expect(await call(at, { timeoutSeconds: 600 })).toMatchObject({ runId, startAt: iso(at), error: expect.stringContaining("another timeout") });
    expect(await call(at)).toMatchObject({ runId, error: expect.stringContaining("another timeout") });
    expect((await runOf(runId!)).timeoutSeconds).toBe(10);
  }, 120_000);

  it("a time that comes too near while the gates run is refused before a run exists", async () => {
    const { call, runs } = await scene("near");
    const at = Date.now() + HOUR;
    let clock: { mockRestore: () => void } | undefined;
    h.duringPreflight = async () => {
      clock = vi.spyOn(Date, "now").mockReturnValue(at - 500);
    };
    try {
      expect(await call(at)).toEqual({ error: expect.stringContaining("less than a second away") });
    } finally {
      clock?.mockRestore();
    }
    expect(await runs()).toEqual([]);
  }, 120_000);

  it("six calls at once with one key make one run and one schedule, and each says only what it read", async () => {
    const { call, runs } = await scene("race");
    const at = Date.now() + HOUR;
    const answers = await Promise.all(Array.from({ length: 6 }, () => call(at)));
    expect(await runs()).toHaveLength(1);
    expect(h.jobs.size).toBe(1);
    expect(new Set(answers.map((a) => a.runId)).size).toBe(1);
    expect(answers.filter((a) => !a.error && !a.alreadyStarted)).toHaveLength(1);
    for (const a of answers) {
      if (a.error) expect(a.error).toContain("unless the call that created it is still setting one");
      else expect(a).toMatchObject({ status: "armed", startAt: iso(at) });
    }
    await reach(at + 1_000);
    expect(h.executed).toEqual([answers[0]!.runId]);
  }, 120_000);

  it("the loser of a conflict on the key never reports the winner's lost schedule as set", async () => {
    const { call, runs } = await scene("loser");
    const at = Date.now() + HOUR;
    // The winner runs whole between the loser's key lookup and the loser's own insert, which then meets the unique key.
    let winner: Answer = {};
    h.duringPreflight = async () => {
      h.loseLastWrite = true;
      winner = await call(at);
    };
    const loser = await call(at);
    expect(winner.error).toContain("The schedule could not be set.");
    expect(loser).toMatchObject({ runId: winner.runId, alreadyStarted: true, error: expect.stringContaining("has no schedule that will start it") });
    expect(await runs()).toHaveLength(1);

    h.duringPreflight = async () => {
      winner = await call(at, { key: "task-2" });
    };
    expect(await call(at, { key: "task-2" })).toMatchObject({ runId: winner.runId, alreadyStarted: true, status: "armed", startAt: iso(at) });
    expect(h.jobs.size).toBe(1);

    // The same when the runtime refuses this call after its key lookup: it is told the stored state, not a start.
    h.duringPreflight = async () => {
      h.loseLastWrite = true;
      winner = await call(at, { key: "task-3" });
      return "refuse";
    };
    expect(await call(at, { key: "task-3" })).toMatchObject({ runId: winner.runId, error: expect.stringContaining("has no schedule that will start it") });
    expect(h.jobs.size).toBe(1);
  }, 120_000);

  it("refuses a time that is over and a time finer than a millisecond, before it creates anything", async () => {
    const { starter, call, runs } = await scene("refused");
    expect(await call(Date.now() - HOUR)).toEqual({ error: expect.stringContaining("startAt is in the past") });
    expect(await start(starter, { packageName: `${LATER_AGENT}-refused`, startAt: "2999-03-01T09:00:00.000500Z" })).toEqual({
      error: expect.stringContaining("at most three digits"),
    });
    expect(await runs()).toEqual([]);
  }, 120_000);
});

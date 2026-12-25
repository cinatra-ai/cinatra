/**
 * A run that starts at a later time, on a real database (cinatra#6834).
 *
 * Two made-up agents: a run of one stands for the starter and starts the other
 * through `agent_run` with a start time. Driven for real: the whole `agent_run`
 * and `agent_run_stop` handlers, the start key and its unique index, the launch
 * fence, the trigger claim and its row, and the release job. Stand-ins: the
 * session, the runtime probe, the execution queue, and the job queue, which is a
 * clock this file moves: each job is delivered once, when its delay is over.
 *
 * The same start from a flow step without a model goes through the real route of
 * such steps, with the run's bound flow and its signed step proof. Stand-ins
 * there: the bridge token check, and the tool map, which holds this package's
 * own handlers only.
 *
 * The person's project grant is a real row. Each write of a schedule can be made
 * to fail once, before or after it lands, or to take long, and the undo can fail.
 *
 * DB-gated: skips when SUPABASE_DB_URL is unset (matches agent-run-start-key).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac, randomUUID } from "node:crypto";
import { Client } from "pg";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const h = vi.hoisted(() => ({
  jobs: new Map<string, { runId: string; due: number; delivered?: true }>(),
  executed: [] as string[],
  /** The one write that fails next, and whether it landed before its answer was lost. */
  fail: null as null | { write: "arm" | "job" | "row"; landed: boolean },
  /** What happens right after a write, or after the removal of a job, once. */
  after: {} as { arm?: () => unknown; job?: () => unknown; row?: () => unknown; removal?: () => unknown },
  /** Neither a row nor a job can be taken away. */
  undoFails: false,
  duringPreflight: null as null | (() => Promise<unknown>),
  /** The start key for which `agent_run` itself throws. */
  throwsForKey: null as null | string,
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
vi.mock("@/lib/wayflow-bridge-auth", () => ({ isAuthorizedBridgeRequest: () => true }));
vi.mock("@/lib/primitive-handlers", () => ({
  collectAllPrimitiveHandlers: async () => {
    const handlers = (await import("../mcp/handlers")).createAgentBuilderPrimitiveHandlers();
    const agentRun = handlers.agent_run as (request: { input: { idempotencyKey?: string } }) => Promise<unknown>;
    return { ...handlers, agent_run: async (request: Parameters<typeof agentRun>[0]) => {
      if (request.input.idempotencyKey === h.throwsForKey) throw new Error("the store is away");
      return agentRun(request);
    } };
  },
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
/** Do one write, or fail it as `h.fail` says. */
async function write<T>(name: NonNullable<typeof h.fail>["write"], act: () => Promise<T>): Promise<T> {
  const fails = h.fail?.write === name ? h.fail : null;
  if (fails) h.fail = null;
  const done = !fails || fails.landed ? await act() : undefined;
  await happens(name);
  if (fails) throw new Error(`the write "${name}" failed`);
  return done as T;
}
async function happens(name: keyof typeof h.after) {
  const next = h.after[name];
  delete h.after[name];
  await next?.();
}
vi.mock("../run-transition", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../run-transition")>();
  return {
    ...actual,
    transitionRunStatus: vi.fn((...args: Parameters<typeof actual.transitionRunStatus>) =>
      args[2] === "armed" ? write("arm", () => actual.transitionRunStatus(...args)) : actual.transitionRunStatus(...args)),
  };
});
vi.mock("../trigger-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../trigger-store")>();
  return {
    ...actual,
    deleteRunTriggerByRunId: vi.fn(async (runId: string) => {
      if (h.undoFails) throw new Error("the row could not be deleted");
      return actual.deleteRunTriggerByRunId(runId);
    }),
    createOrUpdateRunTrigger: vi.fn(async (input: Parameters<typeof actual.createOrUpdateRunTrigger>[0]) => {
      return write("row", () => actual.createOrUpdateRunTrigger(input));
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
      await write("job", async () => {
        if (!h.jobs.has(options.jobId)) h.jobs.set(options.jobId, { runId: data.runId, due: Date.now() + options.delay });
      });
    }),
    ensureBackgroundJobRuntime: vi.fn(async () => ({
      queue: {
        getJob: async (id: string) => (h.jobs.has(id) ? {
          getState: async () => (h.jobs.get(id)?.delivered ? "completed" : "delayed"),
          remove: async () => {
            if (h.undoFails) throw new Error("the queue did not remove the job");
            h.jobs.delete(id);
            await happens("removal");
          },
        } : undefined),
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
  h.fail = null;
  h.after = {};
  h.undoFails = false;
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
async function makeStarter(projectId: string | null = PROJECT): Promise<string> {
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
async function start(starterId: string, input: { packageName: string; startAt: string; inputParams?: object; inputText?: string; timeoutSeconds?: number; key?: string; frameProject?: string }): Promise<Answer> {
  const { createAgentBuilderPrimitiveHandlers } = await import("../mcp/handlers");
  const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server/request-context");
  const { buildActorContextFromRun, resolveRunOwnerMembershipOrgRole } = await import("@/lib/authz/build-actor-context-from-run");
  const person = await buildActorContextFromRun({ id: starterId, runBy: PERSON, orgId: ORG });
  const orgRole = await resolveRunOwnerMembershipOrgRole({ orgId: ORG, runBy: PERSON });
  return mcpRequestContextStorage.run({ runId: starterId, verifiedRunScopeId: starterId, ...(input.frameProject ? { projectContext: { projectId: input.frameProject } } : {}) } as never, () =>
    createAgentBuilderPrimitiveHandlers().agent_run({
      primitiveName: "agent_run",
      input: {
        packageName: input.packageName,
        startAt: input.startAt,
        ...(input.inputParams ? { inputParams: JSON.stringify(input.inputParams) } : {}),
        ...(input.inputText ? { inputParams: input.inputText } : {}),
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

/** The one answer to every failure of a schedule. */
const notSet = (runId?: string) => ({ error: `The schedule could not be set. Run ${runId} exists. Stop that run before you start the same work in another way.`, runId });

/** Run `body` with a clock that `forward` moves, and put the real one back. */
async function withClock(body: (forward: (ms: number) => void) => Promise<void>) {
  const real = Date.now.bind(Date);
  let ahead = 0;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => real() + ahead);
  try {
    await body((ms) => { ahead += ms; });
  } finally {
    clock.mockRestore();
  }
}

/** A person sets the run's time through the schedule service. */
async function setTime(runId: string, at: number) {
  const { setRunTriggerForActor } = await import("../trigger-service");
  return setRunTriggerForActor({ userId: PERSON, source: "ui" }, { runId, triggerType: "scheduled", scheduledAt: iso(at).slice(0, -1), timezone: "UTC" });
}

const STEP_KEY = "step-attest-key-under-test";
const STEP = "plan_later_runs";
const FLOW = JSON.stringify({
  component_type: "Flow", agentspec_version: "26.1.0", id: "flow", name: "flow",
  start_node: { $component_ref: "start" }, nodes: ["start", STEP, "end"].map((id) => ({ $component_ref: id })),
  control_flow_connections: [], data_flow_connections: [],
  $referenced_components: {
    start: { component_type: "StartNode", id: "start", name: "start" },
    [STEP]: {
      component_type: "ApiNode", id: STEP, name: STEP, url: "{{CINATRA_BASE_URL}}/api/agents/passthrough", http_method: "POST",
      data: { tool: "agent_runs_start_later", input: { starts: "{{ starts }}" }, agent_run_id: "{{ agent_run_id }}" },
    },
    end: { component_type: "EndNode", id: "end", name: "end" },
  },
});

/** A running starter whose bound flow has a step without a model, and the call of that step as the flow runtime signs it. */
async function flowStep() {
  const serde = await import("../agent-run-serde");
  const starter = await makeStarter();
  const [contextId, attempt] = [`ctx-${randomUUID()}`, randomUUID()];
  await sql(
    `UPDATE "${SCHEMA}"."agent_runs" SET status = 'running', execution_attempt_id = $2, a2a_context_id = $3, execution_deadline_at = now() + interval '1 hour' WHERE id = $1`,
    [starter, attempt, contextId],
  );
  const policy = serde.createRunStepToolPolicy({ contextId, rawSource: FLOW });
  await serde.bindRunStepToolPolicy({ orgId: ORG, runId: starter, executionAttemptId: attempt, authority, policy });
  return {
    starter,
    runs: () => sql(`SELECT id, status FROM "${SCHEMA}"."agent_runs" WHERE started_by_run_id = $1`, [starter]),
    async call(starts: object[], { runId = starter, signed = true }: { runId?: string; signed?: boolean } = {}) {
      const { POST } = await import("@/app/api/agents/passthrough/route");
      const expiry = Math.floor(Date.now() / 1000) + 300;
      const proof = [contextId, STEP, attempt, policy.sourceSha256, policy.executedSourceSha256, policy.declarationSourceSha256, expiry].join("\n");
      const response = await POST(new Request("http://localhost:3000/api/agents/passthrough", {
        method: "POST",
        headers: {
          "content-type": "application/json", "x-cinatra-a2a-context-id": contextId,
          ...(signed ? {
            "x-cinatra-step-node": STEP, "x-cinatra-execution-attempt": attempt,
            "x-cinatra-step-attestation": `s2:${expiry}:${createHmac("sha256", STEP_KEY).update(`s2\n${proof}`).digest("hex")}`,
            "x-cinatra-raw-source": policy.sourceSha256, "x-cinatra-executed-source": policy.executedSourceSha256,
            "x-cinatra-declaration-source": policy.declarationSourceSha256,
          } : {}),
        },
        body: JSON.stringify({ tool: "agent_runs_start_later", input: { starts: JSON.stringify(starts) }, agent_run_id: runId }),
      }));
      return { status: response.status, body: (await response.json()) as { error?: string; runs?: Answer[] } };
    },
  };
}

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
    h.fail = { write: "row", landed: false };
    const failed = await call(at);
    const [row] = await runs();
    expect(failed).toEqual(notSet(row.id));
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

  it("a schedule that failed and whose job could not be taken back starts nothing, also beside a second run", async () => {
    const { call, runs } = await scene("orphan");
    const at = Date.now() + HOUR;
    h.fail = { write: "row", landed: false };
    h.undoFails = true;
    const failed = await call(at);
    expect(failed).toEqual(notSet(failed.runId));
    // The job is still in the queue, and the run is armed.
    expect(h.jobs.size).toBe(1);
    expect((await runOf(failed.runId!)).status).toBe("armed");
    h.undoFails = false;
    const second = await call(at, { key: "again" });
    expect(second.message).toContain("waits for its start time");
    await reach(at + 1_000);
    expect(h.executed).toEqual([second.runId]);
    expect((await runOf(failed.runId!)).status).toBe("armed");
    expect(await runs()).toHaveLength(2);
  }, 120_000);

  it("a person can give a run a new time, and only that one counts, also while the queue keeps the first job", async () => {
    const { call } = await scene("new-time");
    const at = Date.now() + HOUR;
    const later = at + HOUR;
    // The first job stays in the queue each time: after a schedule that was set, and after three that failed.
    for (const [key, fail, fired] of [
      ["set", null, false],
      ["row-lost", { write: "row", landed: false }, false],
      ["job-landed", { write: "job", landed: true }, false],
      ["fired", { write: "row", landed: false }, true],
    ] as const) {
      h.jobs.clear();
      h.executed.length = 0;
      h.fail = fail ? { ...fail } : null;
      h.undoFails = true;
      const { runId, error } = await call(at, { key });
      expect(error, key).toBe(fail ? notSet(runId).error : undefined);
      expect(h.jobs.size, key).toBe(1);
      if (fired) await reach(at + 1_000);
      expect(await setTime(runId!, later), key).toMatchObject({ ok: true });
      expect(h.jobs.size, key).toBe(2);
      await reach(later - 1_000);
      expect(h.executed, key).toEqual([]);
      await reach(later + 1_000);
      expect(h.executed, key).toEqual([runId]);
    }
  }, 120_000);

  it("each write of the schedule fails, before and after it lands, and the undo works or fails: the answer is always a failure", async () => {
    const { call } = await scene("writes");
    const at = Date.now() + HOUR;
    const started: string[] = [];
    for (const name of ["arm", "job", "row"] as const) {
      for (const landed of [false, true]) {
        for (const undone of [true, false]) {
          const key = `${name}-${landed ? "landed" : "lost"}-undo-${undone ? "works" : "fails"}`;
          h.executed.length = 0;
          h.fail = { write: name, landed };
          h.undoFails = !undone;
          const answer = await call(at, { key });
          expect(h.fail, key).toBeNull();
          expect(answer, key).toEqual(notSet(answer.runId));
          h.undoFails = false;
          const again = await call(at, { key });
          expect(again.runId, key).toBe(answer.runId);
          await reach(at + 1_000);
          expect(h.executed.length, key).toBeLessThanOrEqual(1);
          // A repeat says what will happen.
          expect(again.error === undefined, key).toBe(h.executed.length === 1);
          if (h.executed.length === 1) started.push(key);
        }
      }
    }
    // THE STATED LIMIT: the last write landed though it reported a failure, and it could not be taken back.
    expect(started).toEqual(["row-landed-undo-fails"]);
  }, 120_000);

  it("a write that reported a failure stays a failure when the start time comes before the answer", async () => {
    const { call } = await scene("overdue");
    for (const undone of [true, false]) {
      await withClock(async (forward) => {
        const at = Date.now() + HOUR;
        h.fail = { write: "row", landed: true };
        h.undoFails = !undone;
        h.after.row = () => forward(2 * HOUR);
        const answer = await call(at, { key: `undo-${undone}` });
        expect(Date.now()).toBeGreaterThan(at);
        expect(answer).toEqual(notSet(answer.runId));
        expect(await call(at, { key: `undo-${undone}` })).toMatchObject({ runId: answer.runId, error: expect.any(String) });
      });
    }
  }, 120_000);

  it("slow steps before the queue takes the job do not move the start, and a start that came too near is refused", async () => {
    const { call } = await scene("slow");
    await withClock(async (forward) => {
      const at = Date.now() + HOUR;
      h.after.arm = () => forward(HOUR / 2);
      const { runId, message } = await call(at);
      expect(message).toContain("waits for its start time");
      expect([...h.jobs.values()].map((job) => Math.abs(job.due - at) < 1_000)).toEqual([true]);
      // A person's new time, with a slow removal of the first job: the same.
      h.after.removal = () => forward(HOUR / 4);
      expect(await setTime(runId!, at + HOUR)).toMatchObject({ ok: true });
      expect(h.after.removal).toBeUndefined();
      expect([...h.jobs.values()].map((job) => Math.abs(job.due - at - HOUR) < 1_000)).toEqual([true]);
    });
    h.jobs.clear();
    await withClock(async (forward) => {
      const at = Date.now() + HOUR;
      h.after.arm = () => forward(at - Date.now() - 500);
      const answer = await call(at, { key: "near" });
      expect(answer).toEqual(notSet(answer.runId));
      expect(h.jobs.size).toBe(0);
    });
  }, 120_000);

  it("a job that comes while its schedule is still being written waits for the last write, and then follows it", async () => {
    const { call } = await scene("early-job");
    const at = Date.now() + HOUR;
    for (const fails of [false, true]) {
      h.jobs.clear();
      h.executed.length = 0;
      let firing: Promise<void> | undefined;
      h.after.job = async () => {
        firing = reach(at + 1_000);
        await new Promise((resolve) => setTimeout(resolve, 500));
      };
      h.fail = fails ? { write: "row", landed: true } : null;
      const { runId, error } = await call(at, { key: `fails-${fails}` });
      await firing;
      expect(error).toBe(fails ? notSet(runId).error : undefined);
      expect(h.executed).toEqual(fails ? [] : [runId]);
    }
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

  it("a starter without a project starts a run without one, whatever project the frame names", async () => {
    const { packageName, runs } = await scene("no-project");
    await grantProject(OTHER_PROJECT);
    const starter = await makeStarter(null);
    const at = Date.now() + HOUR;
    const same = { packageName, startAt: iso(at), key: `${starter}:task`, frameProject: OTHER_PROJECT };
    const { runId } = await start(starter, same);
    expect((await runOf(runId!)).projectId).toBeNull();
    expect(await start(starter, same)).toMatchObject({ runId, message: expect.any(String) });
    // Nor does the frame's project take the place of a starter's own.
    const owned = await makeStarter();
    expect((await runOf((await start(owned, { ...same, key: `${owned}:task` })).runId!)).projectId).toBe(PROJECT);
    expect(await runs()).toEqual([]);
  }, 120_000);

  it("the same inputs are the same after the store wrote them", async () => {
    const { starter, packageName, runs } = await scene("stored-form");
    const at = Date.now() + HOUR;
    const same = { packageName, startAt: iso(at), key: `${starter}:task`, inputText: '{"n":-0,"big":1e400,"list":[-0]}' };
    const { runId } = await start(starter, same);
    expect(await start(starter, same)).toMatchObject({ runId, message: expect.any(String) });
    // The same instant in another zone is the same start time.
    const zoned = `${new Date(at + 2 * HOUR).toISOString().slice(0, -1)}+02:00`;
    expect(await start(starter, { ...same, startAt: zoned })).toMatchObject({ runId, message: expect.any(String) });
    expect(await start(starter, { ...same, inputText: '{"n":1,"big":null,"list":[0]}' })).toMatchObject({ runId, error: expect.stringContaining("other inputs") });
    expect(await runs()).toHaveLength(1);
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
      h.fail = { write: "row", landed: false };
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
      h.fail = { write: "row", landed: false };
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

describe.skipIf(!hasDb)("a flow step without a model starts later runs (cinatra#6834)", () => {
  const before = process.env.CINATRA_CONTEXT_ATTEST_KEY;
  beforeAll(() => { process.env.CINATRA_CONTEXT_ATTEST_KEY = STEP_KEY; });
  afterAll(() => {
    if (before === undefined) delete process.env.CINATRA_CONTEXT_ATTEST_KEY;
    else process.env.CINATRA_CONTEXT_ATTEST_KEY = before;
  });

  /** Two made-up agents, a flow step, and the two starts the step asks for, one of each agent. */
  async function plan(name: string) {
    const packageName = `${LATER_AGENT}-step-${name}`;
    const other = `${packageName}-other`;
    const agents = [await makeTemplate(packageName), await makeTemplate(other)];
    const step = await flowStep();
    const t0 = Date.now();
    const start = (key: string, startAt: number) => ({ packageName, startAt: iso(startAt), idempotencyKey: `${step.starter}:${key}`, inputParams: { note: key } });
    return { ...step, t0, start, agents, two: [start("first", t0 + HOUR), { ...start("second", t0 + 2 * HOUR), packageName: other }] };
  }

  it("two later runs of two agents with their own inputs start at their times and not before, and a repeat of the step starts none", async () => {
    const { starter, call, runs, t0, agents, two } = await plan("two");
    const made = await call(two);
    expect(made).toMatchObject({ status: 200, body: { runs: [{ status: "armed", startAt: iso(t0 + HOUR) }, { status: "armed", startAt: iso(t0 + 2 * HOUR) }] } });
    const [first, second] = made.body.runs!.map((run) => run.runId!);
    for (const [id, note, templateId] of [[first, "first", agents[0]], [second, "second", agents[1]]] as const) {
      expect(await runOf(id!)).toMatchObject({ templateId, runBy: PERSON, orgId: ORG, projectId: PROJECT, startedByRunId: starter, inputParams: { note } });
    }

    expect(await call(two)).toMatchObject({ status: 200, body: { runs: [{ runId: first, alreadyStarted: true }, { runId: second, alreadyStarted: true }] } });
    expect(await runs()).toHaveLength(2);
    expect(h.jobs.size).toBe(2);

    await reach(t0 + HOUR - 1);
    expect(h.executed).toEqual([]);
    await reach(t0 + HOUR + 1_000);
    expect(h.executed).toEqual([first]);
    await reach(t0 + 2 * HOUR + 1_000);
    expect(h.executed).toEqual([first, second]);
  }, 120_000);

  it("a time that is over is refused, the other starts of the list are set, and the step fails", async () => {
    const { call, runs, t0, start, two } = await plan("past");
    const answer = await call([start("over", t0 - HOUR), ...two]);
    expect(answer).toMatchObject({ status: 422, body: {
      error: expect.stringContaining("1 of 3 later starts were not made or not confirmed"),
      runs: [{ error: expect.stringContaining("startAt is in the past") }, { status: "armed" }, { status: "armed" }],
    } });
    expect(await runs()).toHaveLength(2);
  }, 120_000);

  // Fails when a throw ends the list, or when a repeat starts a run again that the first call made.
  it("a start that throws leaves the others set, and a repeat of the step starts only the missing one", async () => {
    const { call, runs, t0, start } = await plan("throws");
    const three = [1, 2, 3].map((n) => start(`n${n}`, t0 + n * HOUR));
    h.throwsForKey = three[1]!.idempotencyKey;
    const first = await call(three).finally(() => { h.throwsForKey = null; });
    expect(first).toMatchObject({ status: 422, body: { runs: [{ status: "armed" }, { error: expect.stringContaining("could not be confirmed") }, { status: "armed" }] } });
    expect(await runs()).toHaveLength(2);

    const [one, , three_] = first.body.runs!;
    const again = await call(three);
    expect(again).toMatchObject({ status: 200, body: { runs: [
      { runId: one!.runId, alreadyStarted: true }, { status: "armed", startAt: iso(t0 + 2 * HOUR) }, { runId: three_!.runId, alreadyStarted: true },
    ] } });
    expect(await runs()).toHaveLength(3);
    expect(h.jobs.size).toBe(3);
  }, 120_000);

  it("nothing starts for another run, without the step's proof, beyond thirty, or without access to the run's project", async () => {
    const { call, runs, t0, start, two } = await plan("refused");
    const other = await flowStep();
    expect((await call(two, { runId: other.starter })).status).toBe(403);
    expect((await call(two, { signed: false })).status).toBe(403);
    expect((await call(Array.from({ length: 31 }, (_, n) => start(`n${n}`, t0 + HOUR)))).status).toBe(400);
    await sql(`DELETE FROM "${SCHEMA}"."project_access" WHERE project_id = $1`, [PROJECT]);
    expect(await call(two)).toMatchObject({ status: 422, body: { error: expect.stringContaining("Missing project_access grant for project context.") } });
    expect([...(await runs()), ...(await other.runs())]).toEqual([]);
    expect(h.jobs.size).toBe(0);
  }, 120_000);
});

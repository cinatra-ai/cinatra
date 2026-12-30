/**
 * cinatra#6469: the answer to a run's first dispatch can come after the run failed and a retry set it back. It then
 * changes nothing.
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided. Run with:
 *   CINATRA_TEST_DB_URL=postgres://postgres:postgres@localhost:5634/postgres \
 *     pnpm --filter @cinatra-ai/agents test:integration answer-after-a-retry-6469
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";

import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { endPublishDecisionSuite } from "./__fixtures__/publish-decision-suite-teardown";

vi.mock("../agent-run-serde", async (orig) => ({
  ...(await orig<typeof import("../agent-run-serde")>()),
  assertAgentRunDispatchAuthorized: vi.fn(async () => undefined),
}));

const h = vi.hoisted(() => ({
  /** Runs once while an answer is being handled, after it was bound to the run: where its outputs are stored, or where the
   *  pause is told. What a pause that names no step stores is stored while the run is locked, so no retry comes in there. */
  meanwhile: null as null | (() => Promise<void>),
  at: "outputs" as "outputs" | "notice",
  /** Runs once right after the run's failure was written, before the move returns. */
  afterFailure: null as null | (() => Promise<void>),
  /** The runs whose log was told that they failed. */
  toldFailed: [] as string[],
  reach: async () => {
    const step = h.meanwhile;
    h.meanwhile = null;
    await step?.();
  },
}));
vi.mock("../run-wait-notifier", async (orig) => {
  const actual = await orig<typeof import("../run-wait-notifier")>();
  return {
    ...actual,
    dispatchRunWaitTransition: vi.fn(async (args: Parameters<typeof actual.dispatchRunWaitTransition>[0]) => {
      await actual.dispatchRunWaitTransition(args);
      const step = args.to === "failed" ? h.afterFailure : null;
      if (step) h.afterFailure = null;
      await step?.();
    }),
  };
});
vi.mock("@cinatra-ai/agent-ui-protocol/server", async (orig) => ({
  ...(await orig<typeof import("@cinatra-ai/agent-ui-protocol/server")>()),
  publishAgUiEvent: vi.fn(async (runId: string, event: { type: string }) => {
    if (event.type === "RUN_ERROR") h.toldFailed.push(runId);
    if (h.at === "notice") await h.reach();
  }),
}));
vi.mock("../step-snapshots", async (orig) => ({
  ...(await orig<typeof import("../step-snapshots")>()),
  persistStepSnapshots: vi.fn(async () => {
    if (h.at === "outputs") await h.reach();
  }),
}));

const TEST_SCHEMA = "cinatra_test_answer_retry_6469";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const PRIOR_SCHEMA = process.env.SUPABASE_SCHEMA;
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const RUNS = `"${TEST_SCHEMA}"."agent_runs"`;
const ORG = "org-6469";
const AUTHORITY = { orgId: ORG, can: () => true } as never;

let execution: typeof import("../execution");
let store: typeof import("../store");
let a2a: typeof import("@cinatra-ai/a2a");
let dbMod: typeof import("../db");
let admin: Client;

/** What the job that dispatched a run holds while it waits for the answer. */
type Job = { run: NonNullable<Awaited<ReturnType<typeof store.readAgentRunById>>>; attemptGeneration: number; leg: number };

const move = (runId: string, ...edge: [from: string, to: string, meta?: object]) =>
  store.transitionRunStatus(runId, edge[0] as never, edge[1] as never, edge[2] as never, AUTHORITY);

/** The job's own dispatch: it reads the run, then starts it. */
async function dispatch(runId: string): Promise<Job> {
  const run = (await store.readAgentRunById(runId))!;
  const attemptGeneration = run.resetGeneration ?? 0;
  let leg = 0;
  await move(runId, "queued", "running", {
    dispatch: { attemptId: randomUUID() }, attemptGeneration, onLegStarted: (started: number) => { leg = started; } });
  return { run, attemptGeneration, leg };
}

async function startedRun(): Promise<Job> {
  const id = `run-${randomUUID()}`;
  await admin.query(
    `INSERT INTO ${RUNS} (id, template_id, org_id, status, input_params) VALUES ($1, $2, $3, 'queued', '{}')`,
    [id, `tpl-${randomUUID()}`, ORG]);
  return dispatch(id);
}

const taskOf = (state: string, metadata = {}) => ({
  id: `task-${randomUUID()}`,
  contextId: `context-${randomUUID()}`,
  status: { state },
  history: [{ role: "agent", parts: [{ kind: "text", text: "The answer of the first send." }], metadata }],
});
const answer = (job: Job, task: ReturnType<typeof taskOf>) =>
  execution.handleFirstDispatchTaskState({
    runId: job.run.id, run: job.run, fromStatus: "running", task, authority: AUTHORITY, leg: job.leg,
    attemptGeneration: job.attemptGeneration });

/** Everything the handling of an answer can change on the run. */
async function stateOf(runId: string) {
  const { rows: [row] } = await admin.query(`SELECT * FROM ${RUNS} WHERE id = $1`, [runId]);
  const { rows: messages } = await admin.query(`SELECT * FROM "${TEST_SCHEMA}"."agent_run_messages" WHERE run_id = $1`, [runId]);
  return { row, messages, openTask: await a2a.resolveLatestWayflowGateTaskId(runId) };
}

/** A retry: the failed attempt is set back and the run is started again. */
async function setBack({ run }: Job) {
  if ((await store.readAgentRunById(run.id))!.status === "running") await move(run.id, "running", "failed", { error: "The attempt timed out." });
  await move(run.id, "failed", "pending_input", { resetGeneration: run.resetGeneration ?? 0 });
}
const RETRIED: Array<[string, (job: Job) => Promise<void>]> = [
  ["was set back and runs again", async (job) => {
    await setBack(job);
    await move(job.run.id, "pending_input", "queued");
    await dispatch(job.run.id);
    const nextTask = `task-${randomUUID()}`;
    await store.updateAgentRunA2ATaskId(job.run.id, nextTask);
    await a2a.rememberLatestWayflowGateTask(job.run.id, nextTask);
  }],
  ["was set back and has not started again", setBack],
];

beforeAll(async () => {
  if (!HAS_DB) return;
  process.env.SUPABASE_SCHEMA = TEST_SCHEMA;
  admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`);
  await admin.query(`CREATE SCHEMA "${TEST_SCHEMA}"`);
  const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
  const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
  await replayStoreSchema(admin, buildCreateStoreSchemaQueries(TEST_SCHEMA));
  (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;
  await admin.query(`INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now()) ON CONFLICT (id) DO NOTHING`, [ORG]);
  dbMod = await import("../db");
  store = await import("../store");
  a2a = await import("@cinatra-ai/a2a");
  execution = await import("../execution");
}, 90_000);

afterAll(async () => {
  if (!HAS_DB) return;
  await endPublishDecisionSuite({
    pool: dbMod?.agentBuilderPool,
    admin,
    dropSchemaSql: `DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`,
    priorSchema: PRIOR_SCHEMA,
  });
});

describe.skipIf(!HAS_DB)("the answer to a first dispatch (cinatra#6469)", () => {
  describe.each(RETRIED)("when the run %s", (_what, retry) => {
    it.each(["input-required", "completed", "failed"])("changes nothing: %s", async (state) => {
      const job = await startedRun();
      await retry(job);
      const before = await stateOf(job.run.id);
      await answer(job, taskOf(state));
      expect(await stateOf(job.run.id)).toEqual(before);
      expect(h.toldFailed).not.toContain(job.run.id);
    });

    it("changes nothing when the send itself failed", async () => {
      const job = await startedRun();
      await retry(job);
      const before = await stateOf(job.run.id);
      await execution.failRunOnWayflowDispatchError({
        runId: job.run.id, orgId: ORG, runError: "The send timed out.", authority: AUTHORITY,
        attemptGeneration: job.attemptGeneration });
      expect(await stateOf(job.run.id)).toEqual(before);
      expect(h.toldFailed).not.toContain(job.run.id);
    });

    it("is not told of a failed send whose failure was written right before the retry", async () => {
      const job = await startedRun();
      h.afterFailure = () => retry(job);
      await execution.failRunOnWayflowDispatchError({
        runId: job.run.id, orgId: ORG, runError: "The send timed out.", authority: AUTHORITY,
        attemptGeneration: job.attemptGeneration });
      expect(h.afterFailure).toBeNull();
      expect((await stateOf(job.run.id)).row).toMatchObject({ reset_generation: 1 });
      expect(h.toldFailed).not.toContain(job.run.id);
    });
  });

  describe.each(RETRIED)("when the run %s while the answer was being handled", (_what, retry) => {
    it.each<[string, string, "outputs" | "notice", object?]>([
      ["a pause at a step", "input-required", "outputs", { cinatra_gate_node: { node: "a_step", attestation: "" } }],
      ["a pause that names no step", "input-required", "notice"],
      ["completed", "completed", "outputs"],
      ["failed", "failed", "outputs"],
    ])("neither moves the run nor records the end of a leg: %s", async (_name, state, at, metadata) => {
      const job = await startedRun();
      let status = "";
      h.at = at;
      h.meanwhile = async () => {
        await retry(job);
        status = (await stateOf(job.run.id)).row.status;
      };
      await answer(job, taskOf(state, metadata));
      expect(h.meanwhile).toBeNull();
      expect((await stateOf(job.run.id)).row).toMatchObject({ status, reset_generation: 1, execution_leg_ended_at: null });
      expect(h.toldFailed).not.toContain(job.run.id);
    });
  });

  describe("when no retry has set the run back", () => {
    it("is applied: the run takes the task, the context and the outcome", async () => {
      const job = await startedRun();
      const task = taskOf("failed");
      await answer(job, task);
      const { row } = await stateOf(job.run.id);
      expect(row).toMatchObject({ status: "failed", a2a_task_id: task.id, a2a_context_id: task.contextId });
      expect(row.execution_leg_ended_at).not.toBeNull();
      expect(h.toldFailed.filter((id) => id === job.run.id)).toHaveLength(1);
    });

    it("ends the run when the send itself failed", async () => {
      const job = await startedRun();
      await execution.failRunOnWayflowDispatchError({
        runId: job.run.id, orgId: ORG, runError: "The send timed out.", authority: AUTHORITY,
        attemptGeneration: job.attemptGeneration });
      expect((await stateOf(job.run.id)).row).toMatchObject({ status: "failed", error: "The send timed out." });
      expect(h.toldFailed.filter((id) => id === job.run.id)).toHaveLength(1);
    });

    it("is applied to a run that was stopped and resumed meanwhile: it goes on in the same conversation", async () => {
      const job = await startedRun();
      await move(job.run.id, "running", "stopped");
      await move(job.run.id, "stopped", "queued");
      await dispatch(job.run.id);
      const task = taskOf("completed");
      await answer(job, task);
      expect((await stateOf(job.run.id)).row).toMatchObject({ status: "completed", a2a_task_id: task.id });
    });

    it("records the end of the leg of a run that was stopped meanwhile, and leaves it stopped", async () => {
      const job = await startedRun();
      await move(job.run.id, "running", "stopped");
      await answer(job, taskOf("failed"));
      const { row } = await stateOf(job.run.id);
      expect(row.status).toBe("stopped");
      expect(row.execution_leg_ended_at).not.toBeNull();
    });
  });
});

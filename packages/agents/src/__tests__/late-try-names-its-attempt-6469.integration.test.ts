/**
 * cinatra#6469: the end of a run that could not be written at once is tried again some seconds later. That later try
 * belongs to the attempt the run was in when it took that answer. A run that was stopped and resumed, or set back by a
 * retry, in the meantime takes nothing from it.
 *
 * Real handler, real worker job, real Postgres. A trigger refuses the park for as long as the test says so; the queue is
 * replaced by a list.
 *
 * DB-gated: self-skips unless SUPABASE_DB_URL names a real database.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { endPublishDecisionSuite } from "./__fixtures__/publish-decision-suite-teardown";

const TEST_SCHEMA = "cinatra_test_late_try_6469";
const PRIOR_SCHEMA = process.env.SUPABASE_SCHEMA;
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const T = (table: string) => `"${TEST_SCHEMA}"."${table}"`;
const ORG = "org-6469-late-try";
const AUTHORITY = { orgId: ORG, can: () => true } as never;
const REASON = "Made-up words of the task.";

const seen = vi.hoisted(() => ({ jobs: [] as Record<string, unknown>[], events: [] as string[] }));
vi.mock("@/lib/background-jobs", async (orig) => ({ ...(await orig<Record<string, unknown>>()), enqueueBackgroundJob: async (_name: string, data: Record<string, unknown>) => { seen.jobs.push(data); } }));
vi.mock("@cinatra-ai/agent-ui-protocol/server", async (orig) => ({ ...(await orig<Record<string, unknown>>()), publishAgUiEvent: async (_id: string, event: { type: string; message?: string }) => { seen.events.push([event.type, event.message].filter(Boolean).join(" ")); } }));

let execution: typeof import("../execution");
let hold: typeof import("../run-produced-review-hold");
let dbMod: typeof import("../db");
let admin: Client;

beforeAll(async () => {
  if (!HAS_DB) return;
  process.env.SUPABASE_SCHEMA = TEST_SCHEMA;
  admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`);
  await admin.query(`CREATE SCHEMA "${TEST_SCHEMA}"`);
  const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
  const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
  await replayStoreSchema(admin, buildCreateStoreSchemaQueries(TEST_SCHEMA), { additionalHeads: ["DO $$ "] });
  (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;
  await admin.query(`INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now()) ON CONFLICT (id) DO NOTHING`, [ORG]);
  await admin.query(`CREATE FUNCTION "${TEST_SCHEMA}".no_park() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'the park is not written'; END $f$`);
  execution = await import("../execution");
  hold = await import("../run-produced-review-hold");
  dbMod = await import("../db");
}, 120_000);
beforeEach(() => { seen.jobs.length = 0; seen.events.length = 0; });
afterAll(async () => {
  if (!HAS_DB) return;
  await endPublishDecisionSuite({
    pool: dbMod?.agentBuilderPool, admin, dropSchemaSql: `DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`, priorSchema: PRIOR_SCHEMA,
  });
});

const whole = async (runId: string) => (await admin.query(`SELECT * FROM ${T("agent_runs")} WHERE id = $1`, [runId])).rows[0] as Record<string, unknown>;
const set = (runId: string, columns: string) => admin.query(`UPDATE ${T("agent_runs")} SET ${columns} WHERE id = $1`, [runId]);

/** The run filed an artifact whose review nobody has decided. */
async function fileForReview(runId: string): Promise<void> {
  await admin.query(
    `INSERT INTO ${T("artifact_produced_outbox")} (event_id, org_id, artifact_id, representation_revision_id, event_kind, emitter, producer_run_id, origin_kind, destination_class, continuation_mode, status, continuation_address)
     VALUES ('ev-' || $1, $2, 'art-' || $1, 'rev-' || $1, 'artifact_produced', 'createSemanticArtifact', $1, 'agent_produced', 'none', 'async_effects_gated', 'processed', 'gate-' || $1)`, [runId, ORG]);
  await admin.query(`INSERT INTO ${T("artifact_review_gates")} (id, run_id, org_id, review_task_id, status, pinned_targets)
    VALUES ('gate-' || $1, $1, $2, 'review-' || $1, 'pending', jsonb_build_array(jsonb_build_object('artifactId', 'art-' || $1, 'representationRevisionId', 'rev-' || $1)))`, [runId, ORG]);
}

const ROADS = ["the resume of a stopped run", "a first dispatch", "a first dispatch whose run was stopped and resumed before it answered", "a dispatch that failed"] as const;
type Road = (typeof ROADS)[number];
const answers = (road: Road) => road !== "a dispatch that failed";
/** An answer ends a run, and the wait for its review cannot be written. Returns the job the queue was given. */
async function unwritten(road: Road, { state = "failed", words = REASON, onAnswerTaken = vi.fn() } = {}) {
  const runId = `run-${randomUUID()}`;
  await admin.query(`INSERT INTO ${T("agent_runs")} (id, template_id, org_id, status, input_params, run_by, execution_attempt_id, a2a_context_id, a2a_task_id, reset_generation)
    VALUES ($1, 'tpl', $2, 'running', '{}', 'user-6469', 'attempt-1', 'ctx-' || $1, 'task-1-' || $1, 1)`, [runId, ORG]);
  await fileForReview(runId);
  await admin.query(`CREATE TRIGGER no_park BEFORE UPDATE ON ${T("agent_runs")} FOR EACH ROW WHEN (NEW.status = 'pending_approval') EXECUTE FUNCTION "${TEST_SCHEMA}".no_park()`);
  try {
    const { readAgentRunById } = await import("../store");
    const run = (await readAgentRunById(runId))!;
    const said = { role: "agent", parts: [{ kind: "text", text: words }] };
    const answer = { runId, run, fromStatus: "running" as const, authority: AUTHORITY, onAnswerTaken,
      task: { id: `task-2-${runId}`, contextId: `ctx-${runId}`, status: { state, message: said }, history: [said] } as never };
    await expect(
      road === "a first dispatch" ? execution.handleFirstDispatchTaskState({ ...answer, attemptGeneration: 1, attemptId: "attempt-1" })
      : road === "a first dispatch whose run was stopped and resumed before it answered" ? execution.handleFirstDispatchTaskState({ ...answer, attemptGeneration: 1, attemptId: "attempt-0" })
      : road === "a dispatch that failed" ? execution.failRunOnWayflowDispatchError({ runId, orgId: ORG, runError: REASON, authority: AUTHORITY, attemptGeneration: 1, attempt: { executionAttemptId: "attempt-1" } })
      : execution.handleWayflowTaskState({ ...answer, claimedGate: { a2aTaskId: `task-1-${runId}`, executionAttemptId: "attempt-1" } }),
    ).rejects.toBeInstanceOf(execution.ProducedReviewHoldUnpersistedError);
  } finally {
    await admin.query(`DROP TRIGGER no_park ON ${T("agent_runs")}`);
  }
  expect(await whole(runId)).toMatchObject({ status: "running", produced_review_park: null });
  expect(seen.jobs).toEqual([expect.objectContaining({ runId })]);
  // The log is told no end.
  expect(seen.events.filter((event) => event.startsWith("RUN_"))).toEqual([]);
  return { runId, job: JSON.parse(JSON.stringify(seen.jobs[0])) as { runId: string } };
}
const decide = (runId: string) => admin.query(`UPDATE ${T("artifact_review_gates")} SET status = 'resolved', disposition = 'approve', fingerprint = 'made-up', resolved_by = 'user-6469', resolved_at = now() WHERE run_id = $1`, [runId]);

describe.skipIf(!HAS_DB).each<Road>([...ROADS])("the later try of an end that could not be written (%s)", (road) => {
  it("lets the run wait for its review, and the run ends with its reason when that is decided", async () => {
    const { runId, job } = await unwritten(road);
    await execution.runAgentBuilderExecutionJob(job, "job-late");
    expect((await whole(runId)).status).toBe("pending_approval");
    await decide(runId);
    expect(await hold.releaseHeldRun(runId, AUTHORITY)).toEqual({ released: true, terminal: "failed" });
    expect(await whole(runId)).toMatchObject({ status: "failed", error: REASON });
  });

  it("ends the run when its review was decided meanwhile", async () => {
    const { runId, job } = await unwritten(road);
    await decide(runId);
    await execution.runAgentBuilderExecutionJob(job, "job-late");
    expect(await whole(runId)).toMatchObject({ status: "failed", error: REASON });
    expect(seen.events).toEqual([`RUN_ERROR ${REASON}`]);
  });

  it.each([
    ["was stopped and resumed", "execution_attempt_id = 'attempt-2'", false],
    ["was stopped and resumed, with its review decided", "execution_attempt_id = 'attempt-2'", true],
    ["was resumed and waits at a question", "execution_attempt_id = 'attempt-2', status = 'pending_approval', a2a_task_id = 'task-3-' || id", false],
    ["was set back by a retry and is queued", "status = 'queued', reset_generation = 2", true],
    ["ended", "status = 'completed'", true],
    ["was stopped and resumed and waits at the same task", "execution_attempt_id = 'attempt-2', status = 'pending_approval'", false],
    ...(answers(road) ? [["took another answer", "a2a_task_id = 'task-3-' || id", false], ["took another answer and waits at it", "a2a_task_id = 'task-3-' || id, status = 'pending_approval'", false]] as [string, string, boolean][] : []),
  ])("changes nothing when the run %s meanwhile", async (_what, columns, decided) => {
    const { runId, job } = await unwritten(road);
    await set(runId, columns);
    if (decided) await decide(runId);
    const before = await whole(runId);
    await execution.runAgentBuilderExecutionJob(job, "job-late");
    expect(await whole(runId)).toEqual(before);
    expect(seen).toEqual({ jobs: [expect.anything()], events: [] });
  });

  it.runIf(answers(road))("the handler says which attempt and which task the run took the answer in", async () => {
    const onAnswerTaken = vi.fn();
    const { runId } = await unwritten(road, { onAnswerTaken });
    expect(onAnswerTaken.mock.calls).toEqual([[{ executionAttemptId: "attempt-1", a2aTaskId: `task-2-${runId}` }]]);
  });

  it.each(([
    ["the run is stopped and resumed", "execution_attempt_id = 'attempt-2'", null],
    ...(answers(road) ? [["the run takes another answer", "a2a_task_id = 'task-3-' || id", null], ["the run, put back at the gate of this answer, waits again", "pause_generation = 8", "status = 'pending_approval', pause_generation = 7"]] as [string, string, string | null][] : []),
  ] as [string, string, string | null][]).flatMap(([what, then, first]) => [[`${what}, its review open`, then, first, false], [`${what}, its review decided`, then, first, true]] as [string, string, string | null, boolean][]))("changes nothing when this happens while the later try works: %s", async (_what, then, first, decided) => {
    const { runId, job } = await unwritten(road);
    if (first) await set(runId, first);
    if (decided) await decide(runId);
    const { holdRunForProducedReview } = hold;
    let before: unknown;
    const asked = vi.spyOn(hold, "holdRunForProducedReview").mockImplementationOnce(async (...args) => {
      await set(runId, then);
      before = await whole(runId);
      return holdRunForProducedReview(...args);
    });
    await execution.runAgentBuilderExecutionJob(job, "job-late");
    expect(asked).toHaveBeenCalledOnce();
    asked.mockRestore();
    expect(await whole(runId)).toEqual(before);
    expect(seen).toEqual({ jobs: [expect.anything()], events: [] });
  });

  it.runIf(answers(road))("lets a run that a delivery put back at the gate of this answer wait for its review, and the run ends after it", async () => {
    const { runId, job } = await unwritten(road);
    await set(runId, "status = 'pending_approval', pause_generation = 7");
    await execution.runAgentBuilderExecutionJob(job, "job-late");
    await decide(runId);
    expect(await hold.releaseHeldRun(runId, AUTHORITY)).toEqual({ released: true, terminal: "failed" });
    expect(await whole(runId)).toMatchObject({ status: "failed", error: REASON });
  });
  it.runIf(answers(road))("ends a run that a delivery put back at the gate of this answer when its review was decided meanwhile", async () => {
    const { runId, job } = await unwritten(road);
    await set(runId, "status = 'pending_approval', pause_generation = 7");
    await decide(runId);
    await execution.runAgentBuilderExecutionJob(job, "job-late");
    expect(await whole(runId)).toMatchObject({ status: "failed", error: REASON });
  });

  it.runIf(answers(road)).each([
    ["a completed answer", { state: "completed" }],
    ["a reason too long for the queue", { words: "Made-up words. ".repeat(20_000) }],
  ])("names the attempt for %s", async (_what, how) => {
    const { runId, job } = await unwritten(road, how);
    expect(job).toMatchObject({ producedReviewHold: { attempt: { executionAttemptId: "attempt-1", a2aTaskId: `task-2-${runId}` } } });
    await set(runId, "execution_attempt_id = 'attempt-2'");
    const before = await whole(runId);
    await execution.runAgentBuilderExecutionJob(job, "job-late");
    expect(await whole(runId)).toEqual(before);
  });

  it("names the attempt again when it cannot be written either", async () => {
    const { runId, job } = await unwritten(road);
    await admin.query(`CREATE TRIGGER no_park BEFORE UPDATE ON ${T("agent_runs")} FOR EACH ROW WHEN (NEW.status = 'pending_approval') EXECUTE FUNCTION "${TEST_SCHEMA}".no_park()`);
    try {
      await expect(execution.runAgentBuilderExecutionJob(job, "job-late")).rejects.toBeInstanceOf(execution.ProducedReviewHoldUnpersistedError);
    } finally {
      await admin.query(`DROP TRIGGER no_park ON ${T("agent_runs")}`);
    }
    expect((seen.jobs[1] as { producedReviewHold: unknown }).producedReviewHold).toEqual((job as unknown as { producedReviewHold: unknown }).producedReviewHold);
    await set(runId, "execution_attempt_id = 'attempt-2'");
    const before = await whole(runId);
    await execution.runAgentBuilderExecutionJob(seen.jobs[1] as { runId: string }, "job-later");
    expect(await whole(runId)).toEqual(before);
  });
});

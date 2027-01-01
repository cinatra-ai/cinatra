/**
 * cinatra#6469: whether an AI step of a run left calls that wait for a person, read on a real Postgres. The calls are
 * written by the store itself (cinatra#6468).
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided. Run with:
 *   CINATRA_TEST_DB_URL=postgres://postgres:postgres@localhost:5634/postgres \
 *     pnpm --filter @cinatra-ai/agents test:integration waiting-calls-of-step-6469
 */
import { randomUUID } from "node:crypto";
import { Client, Pool } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { endPublishDecisionSuite } from "./__fixtures__/publish-decision-suite-teardown";

const TEST_SCHEMA = "cinatra_test_waiting_calls_of_step_6469";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const PRIOR_SCHEMA = process.env.SUPABASE_SCHEMA;
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const T = (table: string) => `"${TEST_SCHEMA}"."${table}"`;
const STEP = "write_summary";
const AUTHORITY = { orgId: "org-6469", can: () => true } as never;

let calls: typeof import("@/lib/connector-instance-pending-call-store");
let waiting: typeof import("../waiting-calls-of-step");
let dbMod: typeof import("../db");
let runs: typeof import("../run-transition");
let admin: Client;

type Run = { runId: string; orgId: string; contextId: string; attemptId: string };

async function seedRun(over: Partial<Run> = {}): Promise<Run> {
  const run = { runId: `run-${randomUUID()}`, orgId: "org-6469", contextId: `ctx-${randomUUID()}`, attemptId: `attempt-${randomUUID()}`, ...over };
  await admin.query(
    `INSERT INTO ${T("agent_runs")} (id, template_id, org_id, status, input_params, run_by, execution_attempt_id, a2a_context_id)
     VALUES ($1, $2, $3, 'running', '{}', 'user-6469', $4, $5)`,
    [run.runId, `tpl-${randomUUID()}`, run.orgId, run.attemptId, run.contextId]);
  return run;
}

async function leaveCall(run: Run, over: { stepId?: string; stepCallId?: string } = {}): Promise<string> {
  const parked = await calls.parkRunToolCall({
    visit: { orgId: run.orgId, runId: run.runId, generation: 0, attemptId: run.attemptId, stepId: over.stepId ?? STEP, stepCallId: over.stepCallId ?? "visit-1" },
    toolName: "record_update", args: { n: 1 }, userId: "user-6469",
    owner: { kind: "extension", packageName: "@acme/made-up-connector", version: "1.2.0", name: "record_update" },
  });
  if (parked.outcome !== "parked") throw new Error(`not parked: ${parked.outcome}`);
  return parked.id;
}

const ask = (run: Run, over: Partial<{ contextId: string; executionAttemptId: string; stepId: string }> = {}) =>
  waiting.stepLeftWaitingCalls({ contextId: run.contextId, executionAttemptId: run.attemptId, stepId: STEP, ...over });
const setCall = (id: string, set: string) => admin.query(`UPDATE ${T("connector_instance_pending_call")} SET ${set} WHERE id = $1`, [id]);
const setRun = (run: Run, set: string) => admin.query(`UPDATE ${T("agent_runs")} SET ${set} WHERE id = $1`, [run.runId]);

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
  calls = await import("@/lib/connector-instance-pending-call-store");
  waiting = await import("../waiting-calls-of-step");
  dbMod = await import("../db");
  runs = await import("../run-transition");
}, 120_000);
afterEach(() => void vi.restoreAllMocks());
afterAll(async () => {
  if (!HAS_DB) return;
  await endPublishDecisionSuite({
    pool: dbMod?.agentBuilderPool, admin, dropSchemaSql: `DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`, priorSchema: PRIOR_SCHEMA,
  });
});

describe.skipIf(!HAS_DB)("whether a step left calls that wait", () => {
  it("is yes for the step that left one, read in one statement, and no for another step of the run", async () => {
    const run = await seedRun();
    await leaveCall(run);
    const statement = vi.spyOn(Pool.prototype, "query");
    expect(await ask(run)).toBe(true);
    expect(statement).toHaveBeenCalledTimes(1);
    expect(await ask(run, { stepId: "send_summary" })).toBe(false);
  });

  it("is no for a step that left none, also while another run waits at a step of the same name", async () => {
    const run = await seedRun();
    const other = await seedRun({ attemptId: run.attemptId }); // only the run differs
    await leaveCall(other);
    expect(await ask(other)).toBe(true);
    expect(await ask(run)).toBe(false);
  });

  it.each([["the earlier", 0], ["the later", 1]] as const)("is yes while only the call of %s visit still waits, and no once none does", async (_name, waits) => {
    const run = await seedRun();
    const left = [await leaveCall(run), await leaveCall(run, { stepCallId: "visit-2" })];
    await setCall(left[1 - waits]!, "status = 'executed', args = NULL");
    expect(await ask(run)).toBe(true);
    await setCall(left[waits]!, "status = 'denied', args = NULL");
    expect(await ask(run)).toBe(false);
  });

  it.each([
    ["another attempt", "run_attempt_id = 'attempt-before'"],
    ["another organization", "org_id = 'org-other'"],
  ])("counts no call of %s", async (_name, set) => {
    const run = await seedRun();
    const call = await leaveCall(run);
    expect(await ask(run)).toBe(true);
    await setCall(call, set);
    expect(await ask(run)).toBe(false);
    await setCall(call, "status = 'cancelled', args = NULL"); // as the end of a run leaves it
    expect(await ask(run)).toBe(false);
  });

  it.each([
    ["was stopped while the step worked", "stopped", "status = 'stopped'"],
    ["is being resumed after a stop", "stopped", "status = 'queued'"],
    ["was resumed under another attempt after a stop", "stopped", "status = 'running', execution_attempt_id = 'attempt-after'"],
    ["failed and was started again", "failed", "status = 'running', execution_attempt_id = 'attempt-after', reset_generation = reset_generation + 1"],
  ] as const)("says what the step left in the attempt that asks, when the run %s", async (_name, end, after) => {
    const [left, none, refused, before, later] = [await seedRun(), await seedRun(), await seedRun(), await seedRun(), await seedRun()];
    const closed = await leaveCall(left);
    await leaveCall(none, { stepId: "another-step" });
    await setCall(await leaveCall(before), "run_attempt_id = 'attempt-before'");
    const next = await leaveCall(later);
    const call = await leaveCall(refused);
    await setCall(call, "status = 'cancelled', args = NULL, decided_by = 'user-6469'");
    for (const run of [left, none, refused, before, later]) {
      // The run's own end, which closes its waiting calls.
      await runs.transitionRunStatus(run.runId, "running", end, { completedAt: new Date() }, AUTHORITY);
      await setRun(run, after);
    }
    const { rows } = await admin.query(`SELECT status, args, decided_by FROM ${T("connector_instance_pending_call")} WHERE id = $1`, [closed]);
    expect(rows).toEqual([{ status: "cancelled", args: null, decided_by: null }]);
    // As the next attempt leaves its own call.
    await setCall(next, "run_attempt_id = 'attempt-after', status = 'pending', args = '{}'::jsonb");
    expect(await ask(left)).toBe(true);
    expect(await ask(none)).toBe(false);
    expect(await ask(refused)).toBe(false);
    expect(await ask(before)).toBe(false);
    expect(await ask(later)).toBe(false);
  });

  it.each(["failed", "completed", "pending_approval"])("has no answer for a run that is %s", async (status) => {
    const run = await seedRun();
    await leaveCall(run);
    await setRun(run, `status = '${status}'`);
    expect(await ask(run)).toBeNull();
  });

  it("reads the run of the conversation only: a call of another run does not count, and without a run there is no answer", async () => {
    const run = await seedRun();
    await leaveCall(run);
    const other = await seedRun();
    expect(await ask(run, { contextId: other.contextId })).toBe(false);
    expect(await ask(run, { contextId: "ctx-of-no-run" })).toBeNull();
  });
});

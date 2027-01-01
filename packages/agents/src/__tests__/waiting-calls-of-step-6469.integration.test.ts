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

let calls: typeof import("@/lib/connector-instance-pending-call-store");
let waiting: typeof import("../waiting-calls-of-step");
let dbMod: typeof import("../db");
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
    await leaveCall(await seedRun());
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
    ["an earlier attempt", "run_attempt_id = 'attempt-before'"],
    ["an earlier start of the run", "run_generation = -1"],
    ["a later start of the run", "run_generation = 1"],
    ["another organization", "org_id = 'org-other'"],
  ])("does not count a waiting call of %s", async (_name, set) => {
    const run = await seedRun();
    const call = await leaveCall(run);
    expect(await ask(run)).toBe(true);
    await setCall(call, set);
    expect(await ask(run)).toBe(false);
  });

  it.each(["stopped", "failed", "completed", "pending_approval", "queued"])("has no answer for a run that is %s", async (status) => {
    const run = await seedRun();
    await leaveCall(run);
    await setRun(run, `status = '${status}'`);
    expect(await ask(run)).toBeNull();
  });

  it("has no answer for another attempt or another conversation than the run's", async () => {
    const run = await seedRun();
    await leaveCall(run);
    const other = await seedRun();
    expect(await ask(run, { executionAttemptId: other.attemptId })).toBeNull();
    expect(await ask(run, { contextId: other.contextId })).toBeNull();
  });
});

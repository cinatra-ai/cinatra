/**
 * cinatra#6469: a run waits after an AI step that left calls for a person, against a real Postgres: the runtime's question
 * through its real route, the stop, "Do not allow", and what the run's end does with calls that still wait. The calls are
 * written by the store itself (cinatra#6468).
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided. Run with:
 *   CINATRA_TEST_DB_URL=postgres://postgres:postgres@localhost:5634/postgres \
 *     pnpm --filter @cinatra-ai/agents test:integration run-waits-for-held-calls-6469
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "pg";

import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { endPublishDecisionSuite } from "./__fixtures__/publish-decision-suite-teardown";

const ORG = "org-6469";
const USER = "user-6469";

vi.mock("@cinatra-ai/a2a", async (orig) => ({
  ...(await orig<typeof import("@cinatra-ai/a2a")>()),
  expireRunStream: vi.fn(async () => undefined),
}));
vi.mock("../run-wait-notifier", async (orig) => ({
  ...(await orig<typeof import("../run-wait-notifier")>()),
  dispatchRunWaitTransition: vi.fn(async () => undefined),
}));
vi.mock("@/lib/auth-session", async (orig) => ({
  ...(await orig<typeof import("@/lib/auth-session")>()),
  resolveOrgRoleForUser: vi.fn(async () => "org_owner"),
}));
// The real module, with only the access decision replaced.
vi.mock("../auth-policy", async (orig) => ({
  ...(await orig<typeof import("../auth-policy")>()),
  enforceRunAccess: vi.fn(async () => undefined),
}));

const TEST_SCHEMA = "cinatra_test_run_waits_6469";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const PRIOR_SCHEMA = process.env.SUPABASE_SCHEMA;
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const T = (table: string) => `"${TEST_SCHEMA}"."${table}"`;
const AUTHORITY = { orgId: ORG, can: () => true } as never;
const KEY = "attest-key-6469";
/** The names the flow runtime gives the two steps it places after an AI step. */
const CHECK = "cinatra_held_calls_check__";
const WAIT = "cinatra_held_calls_gate__";
/** The AI step of the made-up flow. */
const STEP = "call_llm_bridge";
const SOURCE = readFileSync(join(__dirname, "fixtures", "synthetic-gemini-agent.json"), "utf-8");
const OWNER = { kind: "extension", packageName: "@acme/made-up-connector", version: "1.2.0", name: "record_update" };

let calls: typeof import("@/lib/connector-instance-pending-call-store");
let serde: typeof import("../agent-run-serde");
let store: typeof import("../store");
let gate: typeof import("../publish-decision-actions");
let dbMod: typeof import("../db");
let admin: Client;

type Seeded = { runId: string; contextId: string; attemptId: string };

/** A run that runs under its first attempt, its flow bound to that attempt as the first dispatch binds it. */
async function seedRun(): Promise<Seeded> {
  const run = { runId: `run-${randomUUID()}`, contextId: `ctx-${randomUUID()}`, attemptId: `attempt-${randomUUID()}` };
  await admin.query(
    `INSERT INTO ${T("agent_runs")} (id, template_id, org_id, status, input_params, run_by, execution_attempt_id, a2a_context_id)
     VALUES ($1, $2, $3, 'running', '{}', $4, $5, $6)`,
    [run.runId, `tpl-${randomUUID()}`, ORG, USER, run.attemptId, run.contextId]);
  await serde.bindRunStepToolPolicy({ orgId: ORG, runId: run.runId, executionAttemptId: run.attemptId,
    policy: serde.createRunStepToolPolicy({ contextId: run.contextId, rawSource: SOURCE }), authority: AUTHORITY });
  return run;
}

/** The step's AI call leaves one write waiting, as core's tool server leaves it. */
async function leaveCall(run: Seeded, over: { stepId?: string; n?: number } = {}): Promise<string> {
  const parked = await calls.parkRunToolCall({
    visit: { orgId: ORG, runId: run.runId, generation: 0, attemptId: run.attemptId, stepId: over.stepId ?? STEP, stepCallId: "visit-1" },
    toolName: "record_update", args: { n: over.n ?? 1 }, owner: OWNER, userId: USER,
  });
  if (parked.outcome !== "parked") throw new Error(`not parked: ${parked.outcome}`);
  return parked.id;
}

/** The question of the runtime's check step, signed as the runtime signs every call of a step. */
async function ask(run: Seeded, over: { node?: string; attemptId?: string } = {}): Promise<{ status: number; body: unknown }> {
  const node = over.node ?? `${CHECK}${STEP}`;
  const attempt = over.attemptId ?? run.attemptId;
  const source = serde.createRunStepToolPolicy({ contextId: run.contextId, rawSource: SOURCE });
  const expiry = Math.floor(Date.now() / 1000) + 300;
  const signed = [run.contextId, node, attempt, source.sourceSha256, source.executedSourceSha256, source.declarationSourceSha256, expiry];
  const { POST } = await import("@/app/api/agents/run-held-calls/route");
  const response = await POST(new Request("http://localhost/api/agents/run-held-calls", {
    method: "POST", body: "{}",
    headers: {
      "x-cinatra-bridge-token": "bridge", "x-cinatra-a2a-context-id": run.contextId, "x-cinatra-execution-attempt": attempt,
      "x-cinatra-raw-source": source.sourceSha256, "x-cinatra-executed-source": source.executedSourceSha256,
      "x-cinatra-declaration-source": source.declarationSourceSha256, "x-cinatra-step-node": node,
      "x-cinatra-step-attestation": `s2:${expiry}:${createHmac("sha256", KEY).update(`s2\n${signed.join("\n")}`).digest("hex")}`,
    },
  }));
  return { status: response.status, body: await response.json() };
}

const taskOf = (run: Seeded) => `task-${run.runId}`;

/** The runtime stops at the waiting step: the real classification of the pause, with the claim the runtime signs. */
async function stopAtWaitingStep(run: Seeded, over: { key?: string; fromStatus?: string } = {}): Promise<boolean> {
  const taskId = taskOf(run);
  const node = `${WAIT}${STEP}`;
  return gate.holdRunAtPublishGate({
    run: { id: run.runId, orgId: ORG, templateId: "tpl-gone", resetGeneration: 0, a2aContextId: run.contextId } as never,
    fromStatus: (over.fromStatus ?? "running") as never,
    task: { id: taskId, contextId: run.contextId },
    claim: { node, attestation: `g1:${createHmac("sha256", over.key ?? KEY).update(`g1\n${run.contextId}\n${taskId}\n${node}`).digest("hex")}` },
    authority: AUTHORITY,
  });
}

const one = async (text: string, values: unknown[]) => (await admin.query(text, values)).rows[0] as Record<string, unknown> | undefined;
const runRow = (run: Seeded) => one(`SELECT status, error FROM ${T("agent_runs")} WHERE id = $1`, [run.runId]);
const callRow = (id: string) => one(`SELECT status, args FROM ${T("connector_instance_pending_call")} WHERE id = $1`, [id]);
const decisionsOf = async (run: Seeded) =>
  (await admin.query(`SELECT * FROM ${T("agent_run_publish_decisions")} WHERE run_id = $1`, [run.runId])).rows as Array<Record<string, unknown>>;

beforeAll(async () => {
  if (!HAS_DB) return;
  process.env.SUPABASE_SCHEMA = TEST_SCHEMA;
  vi.stubEnv("CINATRA_CONTEXT_ATTEST_KEY", KEY);
  vi.stubEnv("CINATRA_BRIDGE_TOKEN", "bridge");
  admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`);
  await admin.query(`CREATE SCHEMA "${TEST_SCHEMA}"`);
  const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
  const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
  await replayStoreSchema(admin, buildCreateStoreSchemaQueries(TEST_SCHEMA), { additionalHeads: ["DO $$ "] });
  (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;
  await admin.query(`INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now()) ON CONFLICT (id) DO NOTHING`, [ORG]);
  calls = await import("@/lib/connector-instance-pending-call-store");
  serde = await import("../agent-run-serde");
  store = await import("../store");
  gate = await import("../publish-decision-actions");
  dbMod = await import("../db");
}, 120_000);

afterAll(async () => {
  if (!HAS_DB) return;
  vi.unstubAllEnvs();
  await endPublishDecisionSuite({
    pool: dbMod?.agentBuilderPool, admin, dropSchemaSql: `DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`, priorSchema: PRIOR_SCHEMA,
  });
});

describe.skipIf(!HAS_DB)("a run after an AI step", () => {
  it("goes on when the step left no waiting call, and stops when it left one", async () => {
    const run = await seedRun();
    expect(await ask(run)).toEqual({ status: 200, body: { verdict: "clear" } });
    await leaveCall(run);
    expect(await ask(run)).toEqual({ status: 200, body: { verdict: "waiting" } });
  });

  it("goes on past a call that another run or another step left, or that was already answered", async () => {
    const run = await seedRun();
    await leaveCall(await seedRun());
    await leaveCall(run, { stepId: "other_step" });
    await calls.denyPendingCall(await leaveCall(run), { decidedBy: USER, as: "denied", runId: run.runId });
    expect(await ask(run)).toEqual({ status: 200, body: { verdict: "clear" } });
  });

  it("is refused for a step that does not ask, a step the flow does not have, another attempt and a run that has ended", async () => {
    const run = await seedRun();
    await leaveCall(run);
    expect(await ask(run, { node: STEP })).toEqual({ status: 403, body: { error: "step_not_a_check" } });
    const gone = { status: 403, body: { error: "run_not_running" } };
    expect(await ask(run, { node: `${CHECK}no_such_step` })).toEqual(gone);
    expect(await ask(run, { attemptId: "attempt-0" })).toEqual(gone);
    await store.transitionRunStatus(run.runId, "running", "stopped", { completedAt: new Date() }, AUTHORITY);
    expect(await ask(run)).toEqual(gone);
  });

  it("parks as waiting for approval at the waiting step, and its decision names exactly the calls that wait", async () => {
    const run = await seedRun();
    const ids = [await leaveCall(run, { n: 1 }), await leaveCall(run, { n: 2 })];
    await leaveCall(run, { stepId: "other_step" });
    expect(await stopAtWaitingStep(run)).toBe(true);
    expect(await runRow(run)).toMatchObject({ status: "pending_approval", error: null });
    const [decision, ...more] = await decisionsOf(run);
    expect(more).toEqual([]);
    expect(decision).toMatchObject({ status: "parked", node_id: `${WAIT}${STEP}`, gate_task_id: taskOf(run), declared_rows: null });
    expect(JSON.parse(decision!.surfaced_values as string)).toEqual({ heldCallIds: ids });
    expect(await callRow(ids[0]!)).toEqual({ status: "pending", args: { n: 1 } });
    // Nothing but the answer to that decision lets the run go on.
    await expect(gate.assertNoOpenPublishDecision(run.runId)).rejects.toMatchObject({ code: gate.PUBLISH_DECISION_REQUIRED });
  });

  it("changes nothing when the runtime tells the same stop again, before its answer and after it", async () => {
    const run = await seedRun();
    const id = await leaveCall(run);
    await stopAtWaitingStep(run);
    expect(await stopAtWaitingStep(run, { fromStatus: "pending_approval" })).toBe(true);
    expect(await decisionsOf(run)).toHaveLength(1);
    await admin.query(`UPDATE ${T("agent_run_publish_decisions")} SET status = 'released', decided_by = $2, decided_at = now() WHERE run_id = $1`, [run.runId, USER]);
    await admin.query(`UPDATE ${T("agent_runs")} SET status = 'running' WHERE id = $1`, [run.runId]);
    await calls.consumePendingCall(id, { decidedBy: USER, runId: run.runId });
    expect(await stopAtWaitingStep(run)).toBe(true);
    expect(await runRow(run)).toMatchObject({ status: "running", error: null });
  });

  it("ends as failed at a waiting step whose calls cannot be found, or whose claim is not the runtime's", async () => {
    const empty = await seedRun();
    expect(await stopAtWaitingStep(empty)).toBe(true);
    expect(await runRow(empty)).toMatchObject({ status: "failed", error: expect.stringMatching(/^held_calls_missing: /) });
    const forged = await seedRun();
    const id = await leaveCall(forged);
    expect(await stopAtWaitingStep(forged, { key: "another key" })).toBe(true);
    expect(await runRow(forged)).toMatchObject({ status: "failed", error: expect.stringMatching(/^publish_gate_unverified: /) });
    expect([await decisionsOf(empty), await decisionsOf(forged)]).toEqual([[], []]);
    expect(await callRow(id)).toEqual({ status: "cancelled", args: null });
  });

  it("ends as stopped on Do not allow: who, when and the note are kept, and none of its calls can run any more", async () => {
    const run = await seedRun();
    const ids = [await leaveCall(run, { n: 1 }), await leaveCall(run, { n: 2 })];
    await stopAtWaitingStep(run);
    expect(await gate.declinePublishDecision({ runId: run.runId, note: "Not these.",
      actorContext: { actorType: "human", source: "ui", userId: USER } as never })).toEqual({ ok: true, runStopped: true });
    expect(await runRow(run)).toMatchObject({ status: "stopped" });
    expect((await decisionsOf(run))[0]).toMatchObject({ status: "declined", decided_by: USER, decided_at: expect.any(Date), decision_note: "Not these." });
    for (const id of ids) {
      expect(await callRow(id)).toEqual({ status: "cancelled", args: null });
      expect(await calls.consumePendingCall(id, { decidedBy: USER, runId: run.runId })).toBeNull();
    }
  });

  it.each(["stopped", "failed", "completed"] as const)("closes its waiting calls, and only its own, when it ends as %s", async (end) => {
    const [run, other] = [await seedRun(), await seedRun()];
    const [mine, theirs] = [await leaveCall(run), await leaveCall(other)];
    const taken = await leaveCall(run, { n: 2 });
    await calls.consumePendingCall(taken, { decidedBy: USER, runId: run.runId });
    await store.transitionRunStatus(run.runId, "running", end, { completedAt: new Date() }, AUTHORITY);
    expect(await callRow(mine)).toEqual({ status: "cancelled", args: null });
    expect(await callRow(taken)).toEqual({ status: "executing", args: { n: 2 } });
    expect(await callRow(theirs)).toEqual({ status: "pending", args: { n: 1 } });
  });

  it("keeps its waiting calls when the move that would end it is refused", async () => {
    const run = await seedRun();
    const id = await leaveCall(run);
    await expect(store.transitionRunStatus(run.runId, "pending_approval", "stopped", { completedAt: new Date() }, AUTHORITY))
      .rejects.toMatchObject({ code: "stale_from_status" });
    expect(await callRow(id)).toMatchObject({ status: "pending" });
  });
});

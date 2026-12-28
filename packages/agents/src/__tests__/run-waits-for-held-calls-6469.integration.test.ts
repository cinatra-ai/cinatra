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

const latestTask = vi.hoisted(() => new Map<string, string>());
const ORG = "org-6469";
const USER = "user-6469";

vi.mock("@cinatra-ai/a2a", async (orig) => ({
  ...(await orig<typeof import("@cinatra-ai/a2a")>()),
  expireRunStream: vi.fn(async () => undefined),
  // The latest gate task of each run, kept here instead of in Redis.
  rememberLatestWayflowGateTask: vi.fn(async (runId: string, taskId: string) => { latestTask.set(runId, taskId); }),
  resolveLatestWayflowGateTaskId: vi.fn(async (runId: string) => latestTask.get(runId) ?? null),
  rememberWayflowGateNodeClaim: vi.fn(async () => undefined),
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
let execution: typeof import("../execution");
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

const PERSON = { actorType: "human", source: "ui", userId: USER } as never;
const taskOf = (run: Seeded) => `task-${run.runId}`;

type Stop = { key?: string; unsigned?: boolean; fromStatus?: string; step?: string; task?: string };

/** The runtime stops at the waiting step and answers with that task: the whole handler of an answer, with the claim the
 *  runtime signs. */
async function stopAtWaitingStep(run: Seeded, over: Stop = {}): Promise<void> {
  const taskId = over.task ?? taskOf(run);
  const node = `${WAIT}${over.step ?? STEP}`;
  const signature = createHmac("sha256", over.key ?? KEY).update(`g1\n${run.contextId}\n${taskId}\n${node}`).digest("hex");
  const claim = { node, attestation: over.unsigned ? "" : `g1:${signature}` };
  await execution.handleWayflowTaskState({
    runId: run.runId, authority: AUTHORITY, fromStatus: (over.fromStatus ?? "running") as never,
    run: { ...(await store.readAgentRunById(run.runId))!, resetGeneration: 0 },
    task: { id: taskId, contextId: run.contextId, status: { state: "input-required", message: { parts: [] } }, metadata: {},
      history: [{ role: "agent", parts: [], metadata: { cinatra_gate_node: claim } }] } as never,
  });
}

/** The two places that name the gate task the run waits at: its row and the latest-task key. */
const gateTaskOf = async (run: Seeded) =>
  [(await one(`SELECT a2a_task_id AS task FROM ${T("agent_runs")} WHERE id = $1`, [run.runId]))?.task, latestTask.get(run.runId)];

const one = async (text: string, values: unknown[]) => (await admin.query(text, values)).rows[0] as Record<string, unknown> | undefined;
const runRow = (run: Seeded) => one(`SELECT status, error FROM ${T("agent_runs")} WHERE id = $1`, [run.runId]);
const callRow = (id: string) => one(`SELECT status, args FROM ${T("connector_instance_pending_call")} WHERE id = $1`, [id]);
const decisionsOf = async (run: Seeded) =>
  (await admin.query(`SELECT * FROM ${T("agent_run_publish_decisions")} WHERE run_id = $1 ORDER BY created_at, id`, [run.runId])).rows as Array<Record<string, unknown>>;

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
  execution = await import("../execution");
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
    await stopAtWaitingStep(run);
    expect(await runRow(run)).toMatchObject({ status: "pending_approval", error: null });
    const [decision, ...more] = await decisionsOf(run);
    expect(more).toEqual([]);
    expect(decision).toMatchObject({ status: "parked", node_id: `${WAIT}${STEP}`, gate_task_id: taskOf(run), declared_rows: null });
    expect(JSON.parse(decision!.surfaced_values as string)).toEqual({ heldCallIds: ids });
    expect(await callRow(ids[0]!)).toEqual({ status: "pending", args: { n: 1 } });
    // Nothing but the answer to that decision lets the run go on.
    await expect(gate.assertNoOpenPublishDecision(run.runId)).rejects.toMatchObject({ code: gate.PUBLISH_DECISION_REQUIRED });
  });

  /** Brings the run to one of the states a report of its stop can meet. */
  const setRun = (run: Seeded, set: string) => admin.query(`UPDATE ${T("agent_runs")} SET ${set} WHERE id = $1`, [run.runId]);
  const allowed = async (run: Seeded) => {
    await admin.query(`UPDATE ${T("agent_run_publish_decisions")} SET status = 'released', decided_by = $2, decided_at = now() WHERE run_id = $1`, [run.runId, USER]);
    await admin.query(`UPDATE ${T("connector_instance_pending_call")} SET status = 'executing' WHERE run_id = $1`, [run.runId]);
    await setRun(run, "status = 'running'");
  };
  const waits = async (run: Seeded) => { const id = await leaveCall(run); await stopAtWaitingStep(run); return id; };
  const answered = async (run: Seeded) => { await waits(run); await allowed(run); };
  const waitsLater = async (run: Seeded) => {
    await answered(run);
    await leaveCall(run, { stepId: "other_step" });
    await stopAtWaitingStep(run, { step: "other_step", task: `later-${run.runId}` });
  };
  const again = (over: Stop = {}) => (run: Seeded) => stopAtWaitingStep(run, over);
  const both = (run: Seeded) => Promise.all([stopAtWaitingStep(run), stopAtWaitingStep(run)]);
  const fromPause = { fromStatus: "pending_approval" };

  // Each state of the run and of its decision x the report the runtime then tells. The last column: the status of the
  // run afterwards, then the status of each of its decisions, oldest first.
  it.each<[string, (run: Seeded) => Promise<unknown>, (run: Seeded) => Promise<unknown>, [string, ...string[]]]>([
    ["runs, no decision: first report", leaveCall, again(), ["pending_approval", "parked"]],
    ["runs, no decision: two reports at once", leaveCall, both, ["pending_approval", "parked"]],
    ["runs, no decision: no signature", leaveCall, again({ unsigned: true }), ["failed"]],
    ["runs, no decision: wrong signature", leaveCall, again({ key: "another key" }), ["failed"]],
    ["runs, decision answered: repeated report", answered, again(), ["running", "released"]],
    ["runs, a later decision answered too: repeated report",
      async (run) => { await waitsLater(run); await allowed(run); }, again(), ["running", "released", "released"]],
    ["runs, decision answered: no signature", answered, again({ unsigned: true }), ["failed", "released"]],
    ["waits, decision parked: repeated report", waits, again(fromPause), ["pending_approval", "parked"]],
    ["waits, decision parked: a report that read the run as running", waits, again(), ["pending_approval", "parked"]],
    ["waits, decision parked: two such reports at once", waits, both, ["pending_approval", "parked"]],
    ["waits, decision parked: no signature, the run read as running", waits, again({ unsigned: true }), ["pending_approval", "parked"]],
    ["waits, decision parked: no signature", waits, again({ ...fromPause, unsigned: true }), ["failed", "run_ended"]],
    ["waits, decision parked: wrong signature", waits, again({ ...fromPause, key: "another key" }), ["failed", "run_ended"]],
    ["waits at a later stop: repeated report of the answered one", waitsLater, again(fromPause), ["pending_approval", "released", "parked"]],
    ["waits at a later stop: such a report that read the run as running", waitsLater, again(), ["pending_approval", "released", "parked"]],
    ["has ended, no decision: first report",
      async (run) => { await leaveCall(run); await store.transitionRunStatus(run.runId, "running", "stopped", { completedAt: new Date() }, AUTHORITY); },
      again(), ["stopped"]],
    ["has ended, decision declined: repeated report",
      async (run) => { await waits(run); await gate.declinePublishDecision({ runId: run.runId, actorContext: PERSON }); }, again(), ["stopped", "declined"]],
    ["runs its next attempt: a report of the attempt before",
      async (run) => { await leaveCall(run); await setRun(run, "reset_generation = 1"); }, again(), ["running"]],
  ])("the run %s", async (_name, at, report, [status, ...decisions]) => {
    const run = await seedRun();
    await at(run);
    const before = await gateTaskOf(run);
    const repeats = (await decisionsOf(run)).length > 0;
    await report(run);
    if (repeats) expect(await gateTaskOf(run)).toEqual(before);
    expect({ run: (await runRow(run))?.status, decisions: (await decisionsOf(run)).map((row) => row.status) }).toEqual({ run: status, decisions });
  });

  it("names a call that is being left while the run stops, and takes none after it", async () => {
    const run = await seedRun();
    const first = await leaveCall(run);
    // The row already names the stop's task, so the handler writes nothing before the stop that would wait for the lock.
    await setRun(run, `a2a_task_id = '${taskOf(run)}'`);
    const leaving = new Client({ connectionString: DB_URL });
    await leaving.connect();
    try {
      // The store leaves a call under a share lock on the running run. This one is written but not committed yet.
      await leaving.query("BEGIN");
      await leaving.query(`SELECT id FROM ${T("agent_runs")} WHERE id = $1 AND status = 'running' FOR SHARE`, [run.runId]);
      await leaving.query(`INSERT INTO ${T("connector_instance_pending_call")}
        SELECT (jsonb_populate_record(c, jsonb_build_object('id', c.id || '-2', 'args_hash', 'another'))).* FROM ${T("connector_instance_pending_call")} c WHERE id = $1`, [first]);
      const stop = stopAtWaitingStep(run);
      await new Promise((done) => setTimeout(done, 400));
      await leaving.query("COMMIT");
      await stop;
    } finally {
      await leaving.end();
    }
    const [decision] = await decisionsOf(run);
    expect((JSON.parse(decision!.surfaced_values as string) as { heldCallIds: string[] }).heldCallIds.sort()).toEqual([first, `${first}-2`]);
    await expect(leaveCall(run, { n: 3 })).rejects.toThrow("not parked: run_not_running");
  });

  it("is refused when the run went on to its next attempt while the question was read", async () => {
    const run = await seedRun();
    const read = serde.readCurrentRunStepToolPolicy;
    const spy = vi.spyOn(serde, "readCurrentRunStepToolPolicy").mockImplementation(async (...args) => {
      const policy = await read(...args);
      await setRun(run, "execution_attempt_id = 'attempt-next', reset_generation = 1");
      return policy;
    });
    try {
      expect(await ask(run)).toEqual({ status: 403, body: { error: "run_not_running" } });
    } finally {
      spy.mockRestore();
    }
  });

  it("records nothing when the decision cannot be written: the run fails, and it does not wait for an answer nobody can give", async () => {
    const run = await seedRun();
    const id = await leaveCall(run);
    await admin.query(`ALTER TABLE ${T("agent_run_publish_decisions")} ADD CONSTRAINT refuse_6469 CHECK (run_id <> '${run.runId}') NOT VALID`);
    try {
      await stopAtWaitingStep(run);
    } finally {
      await admin.query(`ALTER TABLE ${T("agent_run_publish_decisions")} DROP CONSTRAINT refuse_6469`);
    }
    expect(await runRow(run)).toMatchObject({ status: "failed", error: expect.stringMatching(/^publish_decision_unrecorded: /) });
    expect(await decisionsOf(run)).toEqual([]);
    expect(await callRow(id)).toEqual({ status: "cancelled", args: null });
  });

  it("cannot be allowed while its card cannot show what each call would write: it keeps waiting, and no call is taken", async () => {
    const run = await seedRun();
    const id = await waits(run);
    await admin.query(`INSERT INTO ${T("agent_templates")} (id, org_id, owner_level, owner_id, name, source_nl, compiled_plan, input_schema, approval_policy, package_name)
      SELECT template_id, $2, 'organization', $2, 'seed', 'seed', '[]', '{}', '{}', '@acme/made-up-agent' FROM ${T("agent_runs")} WHERE id = $1`, [run.runId, ORG]);
    // The agent's install scope and the runtime's address are no part of this question.
    const outside = [
      vi.spyOn(serde, "assertAgentRunDispatchAuthorized").mockResolvedValue(undefined),
      vi.spyOn(await import("../wayflow-url"), "resolveWayflowUrl").mockReturnValue("http://wayflow.test"),
    ];
    try {
      expect(await gate.approvePublishDecision({ runId: run.runId, actorContext: PERSON }))
        .toMatchObject({ ok: false, code: gate.PUBLISH_DECISION_ITEMS_NOT_SHOWN });
    } finally {
      for (const spy of outside) spy.mockRestore();
    }
    expect(await runRow(run)).toMatchObject({ status: "pending_approval" });
    expect((await decisionsOf(run)).map((row) => row.status)).toEqual(["parked"]);
    expect(await callRow(id)).toMatchObject({ status: "pending" });
  });

  it("is told that the record could not be read when the database fails, not that the run has ended", async () => {
    const run = await seedRun();
    await leaveCall(run);
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await admin.query(`ALTER TABLE ${T("agent_run_outward_action_policies")} RENAME TO policies_away`);
    try {
      expect(await ask(run)).toEqual({ status: 500, body: { error: "unavailable" } });
      expect(JSON.stringify(logged.mock.calls)).not.toContain(run.runId);
    } finally {
      await admin.query(`ALTER TABLE ${T("policies_away")} RENAME TO agent_run_outward_action_policies`);
      logged.mockRestore();
    }
    expect(await ask(run)).toEqual({ status: 200, body: { verdict: "waiting" } });
  });

  it("ends as failed at a waiting step whose calls cannot be found, or whose claim is not the runtime's", async () => {
    const empty = await seedRun();
    await stopAtWaitingStep(empty);
    expect(await runRow(empty)).toMatchObject({ status: "failed", error: expect.stringMatching(/^held_calls_missing: /) });
    const forged = await seedRun();
    const id = await leaveCall(forged);
    await stopAtWaitingStep(forged, { key: "another key" });
    expect(await runRow(forged)).toMatchObject({ status: "failed", error: expect.stringMatching(/^publish_gate_unverified: /) });
    expect([await decisionsOf(empty), await decisionsOf(forged)]).toEqual([[], []]);
    expect(await callRow(id)).toEqual({ status: "cancelled", args: null });
  });

  it("ends as stopped on Do not allow: who, when and the note are kept, and none of its calls can run any more", async () => {
    const run = await seedRun();
    const ids = [await leaveCall(run, { n: 1 }), await leaveCall(run, { n: 2 })];
    await stopAtWaitingStep(run);
    expect(await gate.declinePublishDecision({ runId: run.runId, note: "Not these.",
      actorContext: PERSON })).toEqual({ ok: true, runStopped: true });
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

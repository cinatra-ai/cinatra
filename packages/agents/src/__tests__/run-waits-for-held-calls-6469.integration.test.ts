/**
 * cinatra#6469: a run waits after an AI step that left calls for a person, against a real Postgres and Redis: the stop, the reports of
 * it that come again, late or at the same time, and "Do not allow". The calls are written by the store itself (cinatra#6468).
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided. Run with a Redis of its own in REDIS_URL and:
 *   CINATRA_TEST_DB_URL=postgres://postgres:postgres@localhost:5634/postgres \
 *     pnpm --filter @cinatra-ai/agents test:integration run-waits-for-held-calls-6469
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "pg";

import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { endPublishDecisionSuite } from "./__fixtures__/publish-decision-suite-teardown";

/** Set by a test: called once, after a report has asked whether the decision of its stop exists and before it goes on. */
const hold = vi.hoisted(() => ({ afterTheQuestion: null as null | (() => Promise<void>) }));
const ORG = "org-6469";
const USER = "user-6469";

vi.mock("@cinatra-ai/a2a", async (orig) => ({
  ...(await orig<typeof import("@cinatra-ai/a2a")>()),
  expireRunStream: vi.fn(async () => undefined),
}));
vi.mock("../publish-decision-store", async (orig) => {
  const real = await orig<typeof import("../publish-decision-store")>();
  return { ...real, readDecisionOfStop: async (...args: Parameters<typeof real.readDecisionOfStop>) => {
    const row = await real.readDecisionOfStop(...args);
    const wait = hold.afterTheQuestion;
    hold.afterTheQuestion = null;
    await wait?.();
    return row;
  } };
});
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
/** The name the flow runtime gives the waiting step it places after an AI step. */
const WAIT = "cinatra_held_calls_gate__";
/** The AI step of the made-up flow. */
const STEP = "call_llm_bridge";
const SOURCE = readFileSync(join(__dirname, "fixtures", "synthetic-gemini-agent.json"), "utf-8");
const OWNER = { kind: "extension", packageName: "@acme/made-up-connector", version: "1.2.0", name: "record_update" };

let calls: typeof import("@/lib/connector-instance-pending-call-store");
let serde: typeof import("../agent-run-serde");
let store: typeof import("../store");
let a2a: typeof import("@cinatra-ai/a2a");
let transition: typeof import("../run-transition");
let gate: typeof import("../publish-decision-actions");
let resume: typeof import("../review-task-actions");
let log: typeof import("@cinatra-ai/agent-ui-protocol/server");
let execution: typeof import("../execution");
let dbMod: typeof import("../db");
let admin: Client;

type Seeded = { runId: string; contextId: string; attemptId: string };

/** A run that runs under its first attempt, its flow bound to that attempt as the first dispatch binds it. */
async function seedRun(): Promise<Seeded> {
  const run = { runId: `run-${randomUUID()}`, contextId: `ctx-${randomUUID()}`, attemptId: `attempt-${randomUUID()}` };
  await admin.query(
    `INSERT INTO ${T("agent_runs")} (id, template_id, org_id, status, input_params, run_by, execution_attempt_id, a2a_context_id, execution_leg)
     VALUES ($1, $2, $3, 'running', '{}', $4, $5, $6, 1)`,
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

const PERSON = { actorType: "human", source: "ui", userId: USER } as never;
const taskOf = (run: Seeded) => `task-${run.runId}`;

type Stop = { key?: string; unsigned?: boolean; fromStatus?: string; step?: string; task?: string; attemptGeneration?: number | null; context?: string };

/** What the runtime signs for its waiting step. */
function claimOf(run: Seeded, over: Stop = {}): { node: string; attestation: string } {
  const taskId = over.task ?? taskOf(run);
  const node = `${WAIT}${over.step ?? STEP}`;
  const signature = createHmac("sha256", over.key ?? KEY).update(`g1\n${over.context ?? run.contextId}\n${taskId}\n${node}`).digest("hex");
  return { node, attestation: over.unsigned ? "" : `g1:${signature}` };
}

/** The runtime stops at the waiting step and answers with that task: the handler of a first dispatch, with the claim the
 *  runtime signs. `attemptGeneration: null`: a handler that names no generation. */
async function stopAtWaitingStep(run: Seeded, over: Stop = {}): Promise<void> {
  await execution.handleFirstDispatchTaskState({
    runId: run.runId, authority: AUTHORITY, fromStatus: (over.fromStatus ?? "running") as never, leg: 1,
    attemptGeneration: over.attemptGeneration === null ? undefined : over.attemptGeneration ?? 0,
    run: { ...(await store.readAgentRunById(run.runId))!, resetGeneration: 0 },
    task: stopTaskOf(run, over),
  });
}

/** The answer of the runtime that stands at the waiting step. */
const stopTaskOf = (run: Seeded, over: Stop = {}) => ({
  id: over.task ?? taskOf(run), contextId: over.context ?? run.contextId, status: { state: "input-required", message: { parts: [] } }, metadata: {},
  history: [{ role: "agent", parts: [], metadata: { cinatra_gate_node: claimOf(run, over) } }],
}) as never;

/** A first dispatch is answered with a review step that the organization's policy waives. The handler sends the waiver
 *  itself, and the answer to that is the stop. Only the policy's answer and the send are doubles. */
async function stopBehindAWaivedReview(run: Seeded): Promise<void> {
  const row = (await store.readAgentRunById(run.runId))!;
  await admin.query(
    `INSERT INTO ${T("agent_templates")} (id, name, source_nl, compiled_plan, input_schema, approval_policy, package_name)
     VALUES ($1, $1, '', '[]', '{}', '{}', '@acme/made-up-' || $1)`, [row.templateId]);
  const slot = globalThis as { __cinatraArtifactReviewGateSeam?: unknown };
  slot.__cinatraArtifactReviewGateSeam = {
    decideDeclaredReview: async () => ({ review: false, waived: true, why: "the policy waives it" }),
    emit: async () => { throw new Error("no gate is opened"); }, emitFamily: async () => { throw new Error("no gate is opened"); },
    readGate: async () => null, listGates: async () => [],
  };
  const doubles = [
    vi.spyOn(store, "readRunPauseSteps").mockResolvedValue({ approvalPolicy: { steps: [{ stepNumber: 1, nodeType: "input_message", requiresApproval: true,
      hitlOwnedBy: "self", xRenderer: "@acme/made-up-agent:output", artifactReviewTargetsInput: "reviewTargets" }] } } as never),
    vi.spyOn(resume, "prepareWayflowResume").mockResolvedValue({} as never),
    vi.spyOn(resume, "sendPreparedWayflowAnswer").mockResolvedValue(stopTaskOf(run)),
  ];
  try {
    await execution.handleFirstDispatchTaskState({
      runId: run.runId, authority: AUTHORITY, fromStatus: "running", leg: 1, attemptGeneration: 0,
      reviewWaiver: { executionAttemptId: run.attemptId },
      run: { ...row, resetGeneration: 0, inputParams: { reviewTargets: [{ artifactId: "art-1", representationRevisionId: "rev-1" }] } },
      task: { id: `review-${run.runId}`, contextId: run.contextId, status: { state: "input-required", message: { parts: [] } }, metadata: {}, history: [] } as never,
    });
    expect(doubles[2]).toHaveBeenCalledTimes(1);
  } finally {
    for (const double of doubles) double.mockRestore();
    delete slot.__cinatraArtifactReviewGateSeam;
  }
}

/** The two places that name the gate task the run waits at: its row and the latest-task key. */
const gateTaskOf = async (run: Seeded) =>
  [(await one(`SELECT a2a_task_id AS task FROM ${T("agent_runs")} WHERE id = $1`, [run.runId]))?.task, await a2a.resolveLatestWayflowGateTaskId(run.runId)];

/** When the end of the run's leg was recorded. */
const legEndOf = async (run: Seeded) =>
  (await one(`SELECT execution_leg_ended_at AS at FROM ${T("agent_runs")} WHERE id = $1`, [run.runId]))?.at as Date | null;

const one = async (text: string, values: unknown[]) => (await admin.query(text, values)).rows[0] as Record<string, unknown> | undefined;
const runRow = (run: Seeded) => one(`SELECT status, error FROM ${T("agent_runs")} WHERE id = $1`, [run.runId]);
const callRow = (id: string) => one(`SELECT status, args FROM ${T("connector_instance_pending_call")} WHERE id = $1`, [id]);
const decisionsOf = async (run: Seeded) =>
  (await admin.query(`SELECT * FROM ${T("agent_run_publish_decisions")} WHERE run_id = $1 ORDER BY created_at, id`, [run.runId])).rows as Array<Record<string, unknown>>;

beforeAll(async () => {
  if (!HAS_DB) return;
  process.env.SUPABASE_SCHEMA = TEST_SCHEMA;
  vi.stubEnv("CINATRA_CONTEXT_ATTEST_KEY", KEY);
  vi.stubEnv("WAYFLOW_BASE_URL", "http://wayflow.test");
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
  a2a = await import("@cinatra-ai/a2a");
  transition = await import("../run-transition");
  gate = await import("../publish-decision-actions");
  resume = await import("../review-task-actions");
  log = await import("@cinatra-ai/agent-ui-protocol/server");
  execution = await import("../execution");
  dbMod = await import("../db");
}, 120_000);

/** The ends as failed that the log of a run was told. A run that ended without one shows as running on every later load. */
const failedEndsOf = (run: Seeded) => vi.mocked(log.publishAgUiEvent).mock.calls.filter(([id, event]) => id === run.runId && event.type === "RUN_ERROR").length;
beforeEach(() => { if (HAS_DB) vi.spyOn(log, "publishAgUiEvent"); });
// A double that a test did not use up is not left to the next one.
afterEach(() => { vi.restoreAllMocks(); hold.afterTheQuestion = null; });

afterAll(async () => {
  if (!HAS_DB) return;
  vi.unstubAllEnvs();
  await endPublishDecisionSuite({
    pool: dbMod?.agentBuilderPool, admin, dropSchemaSql: `DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`, priorSchema: PRIOR_SCHEMA,
  });
});

describe.skipIf(!HAS_DB)("a run that stops after an AI step", () => {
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
  const fromPause = { fromStatus: "pending_approval" };

  // Each state of the run and of its decision x the report the runtime then tells. The last column: the status of the
  // run afterwards, then the status of each of its decisions, oldest first.
  it.each<[string, (run: Seeded) => Promise<unknown>, (run: Seeded) => Promise<unknown>, [string, ...string[]]]>([
    ["runs, no decision: first report", leaveCall, again(), ["pending_approval", "parked"]],
    ["runs, no decision: no signature", leaveCall, again({ unsigned: true }), ["failed"]],
    ["runs, no decision: wrong signature", leaveCall, again({ key: "another key" }), ["failed"]],
    ["runs, decision answered: repeated report", answered, again(), ["running", "released"]],
    ["runs, a later decision answered too: repeated report",
      async (run) => { await waitsLater(run); await allowed(run); }, again(), ["running", "released", "released"]],
    ["runs, decision answered: no signature", answered, again({ unsigned: true }), ["running", "released"]],
    ["waits, decision parked: repeated report", waits, again(fromPause), ["pending_approval", "parked"]],
    ["waits, decision parked: a report that read the run as running", waits, again(), ["pending_approval", "parked"]],
    ["waits, decision parked: such a report that names no generation", waits, again({ attemptGeneration: null }), ["pending_approval", "parked"]],
    ["waits, decision parked: no signature, the run read as running", waits, again({ unsigned: true }), ["pending_approval", "parked"]],
    ["waits, decision parked: no signature", waits, again({ ...fromPause, unsigned: true }), ["pending_approval", "parked"]],
    ["waits, decision parked: wrong signature", waits, again({ ...fromPause, key: "another key" }), ["pending_approval", "parked"]],
    ["waits at a later stop: repeated report of the answered one", waitsLater, again(fromPause), ["pending_approval", "released", "parked"]],
    ["waits at a later stop: such a report that read the run as running", waitsLater, again(), ["pending_approval", "released", "parked"]],
    ["has ended, no decision: first report",
      async (run) => { await leaveCall(run); await store.transitionRunStatus(run.runId, "running", "stopped", { completedAt: new Date() }, AUTHORITY); },
      again(), ["stopped"]],
    ["has ended, decision declined: repeated report",
      async (run) => { await waits(run); await gate.declinePublishDecision({ runId: run.runId, actorContext: PERSON }); }, again(), ["stopped", "declined"]],
  ])("the run %s", async (_name, at, report, [status, ...decisions]) => {
    const run = await seedRun();
    await at(run);
    const before = await gateTaskOf(run);
    const repeats = (await decisionsOf(run)).length > 0;
    const statusBefore = (await runRow(run))?.status;
    if (repeats) await setRun(run, "execution_leg_ended_at = '2026-01-01T00:00:00Z'");
    await report(run);
    if (repeats) expect(await gateTaskOf(run)).toEqual(before);
    // A report that is told again leaves the end of the leg as the first one recorded it. Any other report records it.
    const changed = (await runRow(run))?.status !== statusBefore;
    expect(failedEndsOf(run)).toBe(status === "failed" ? 1 : 0);
    expect((await legEndOf(run))?.toISOString() === "2026-01-01T00:00:00.000Z").toBe(repeats && !changed);
    expect(await legEndOf(run)).toBeInstanceOf(Date);
    expect({ run: (await runRow(run))?.status, decisions: (await decisionsOf(run)).map((row) => row.status) }).toEqual({ run: status, decisions });
  });

  it("runs its next attempt: the late answer of the attempt before writes nothing", async () => {
    const run = await seedRun();
    await leaveCall(run);
    await setRun(run, "reset_generation = 1, a2a_task_id = 'task-of-the-next-attempt'");
    await stopAtWaitingStep(run, { attemptGeneration: 0 });
    expect(await gateTaskOf(run)).toEqual(["task-of-the-next-attempt", null]);
    expect([(await runRow(run))?.status, await decisionsOf(run), await legEndOf(run)]).toEqual(["running", [], null]);
  });

  /**
   * Starts `reports` while another session holds the run row by `lock`, waits until Postgres shows that many sessions
   * waiting for that session, does `before` in it and commits. The move of the stop is the first write of a report.
   */
  async function whileTheRunIsLocked(run: Seeded, lock: "UPDATE" | "SHARE", reports: Array<() => Promise<void>>, before = async (_holder: Client) => {}) {
    const holder = new Client({ connectionString: DB_URL });
    await holder.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(`SELECT id FROM ${T("agent_runs")} WHERE id = $1 AND status = 'running' FOR ${lock}`, [run.runId]);
      await before(holder);
      const running = Promise.all(reports.map((report) => report()));
      const { pid } = (await holder.query("SELECT pg_backend_pid() AS pid")).rows[0] as { pid: number };
      // The second waiter queues behind the first one, so the sessions are followed along the chain of blockers.
      await vi.waitFor(async () => {
        const { rows } = await admin.query(
          `WITH RECURSIVE waiting AS (
             SELECT pid FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND $1 = ANY(pg_blocking_pids(pid))
             UNION SELECT a.pid FROM pg_stat_activity a JOIN waiting w ON w.pid = ANY(pg_blocking_pids(a.pid)) WHERE a.wait_event_type = 'Lock')
           SELECT pid FROM waiting`, [pid]);
        expect(rows).toHaveLength(reports.length);
      }, { timeout: 20_000, interval: 20 });
      await holder.query("COMMIT");
      await running;
    } finally {
      await holder.end();
    }
  }

  it("names a call that is being left while the run stops, and takes none after it", async () => {
    const run = await seedRun();
    const first = await leaveCall(run);
    // The store leaves a call under a share lock on the running run. This one is written but not committed yet.
    await whileTheRunIsLocked(run, "SHARE", [() => stopAtWaitingStep(run)], async (holder) => {
      await holder.query(`INSERT INTO ${T("connector_instance_pending_call")}
        SELECT (jsonb_populate_record(c, jsonb_build_object('id', c.id || '-2', 'args_hash', 'another'))).* FROM ${T("connector_instance_pending_call")} c WHERE id = $1`, [first]);
    });
    const [decision] = await decisionsOf(run);
    expect((JSON.parse(decision!.surfaced_values as string) as { heldCallIds: string[] }).heldCallIds.sort()).toEqual([first, `${first}-2`]);
    await expect(leaveCall(run, { n: 3 })).rejects.toThrow("not parked: run_not_running");
  });

  it("stops once when two reports of its stop are at the move at the same time", async () => {
    const run = await seedRun();
    const id = await leaveCall(run);
    await whileTheRunIsLocked(run, "UPDATE", [() => stopAtWaitingStep(run), () => stopAtWaitingStep(run)]);
    expect(await runRow(run)).toMatchObject({ status: "pending_approval", error: null });
    expect((await decisionsOf(run)).map((row) => [row.status, row.surfaced_values])).toEqual([["parked", JSON.stringify({ heldCallIds: [id] })]]);
    expect(await callRow(id)).toMatchObject({ status: "pending" });
  });

  it("does not stop again for a report that was already at the move when its stop was recorded and answered", async () => {
    const run = await seedRun();
    await answered(run);
    const table = T("agent_run_publish_decisions");
    const { row } = (await one(`DELETE FROM ${table} d WHERE run_id = $1 RETURNING to_jsonb(d) AS row`, [run.runId]))!;
    await whileTheRunIsLocked(run, "UPDATE", [() => stopAtWaitingStep(run)], async (holder) => {
      await holder.query(`INSERT INTO ${table} SELECT (jsonb_populate_record(NULL::${table}, $1::jsonb)).*`, [JSON.stringify(row)]);
    });
    expect(await runRow(run)).toMatchObject({ status: "running", error: null });
    expect((await decisionsOf(run)).map((decision) => decision.status)).toEqual(["released"]);
  });

  it.each<[string, (run: Seeded) => Promise<unknown>, [string, ...string[]]]>([
    ["waits at a later stop", waitsLater, ["pending_approval", "released", "parked"]],
    ["runs on from its stop", answered, ["running", "released"]],
  ])("%s, and keeps the task and the end of the leg, when a report that found no decision goes on only then", async (_name, meanwhile, [status, ...decisions]) => {
    for (const attemptGeneration of [0, null]) {
      const run = await seedRun();
      const [asked, goOn] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      hold.afterTheQuestion = async () => { asked.resolve(); await goOn.promise; };
      const late = stopAtWaitingStep(run, { attemptGeneration });
      await asked.promise;
      await meanwhile(run);
      const before = [await gateTaskOf(run), await legEndOf(run)];
      goOn.resolve();
      await late;
      expect([await gateTaskOf(run), await legEndOf(run)]).toEqual(before);
      expect(before).toEqual([Array(2).fill(status === "running" ? taskOf(run) : `later-${run.runId}`), expect.any(Date)]);
      expect({ run: (await runRow(run))?.status, decisions: (await decisionsOf(run)).map((row) => row.status) }).toEqual({ run: status, decisions });
    }
  });

  // Every place a report can fail at x what another report of the same stop did right before. `asks` are the acts at the
  // looks for the decision, in their order: the first one, the one in the move, the one in the end, the one behind it.
  const down = async () => { throw new Error("connection lost"); };
  type Act = () => Promise<unknown>;
  const asks = (...acts: Array<Act | null>) => {
    const [act, ...later] = acts;
    hold.afterTheQuestion = async () => { try { await act?.(); } finally { if (later.length > 0) asks(...later); } };
  };
  /** The next move to `failed` begins with `act`; the one after it is as always. */
  const atTheEnd = (act: Act) => {
    const real = store.transitionRunStatus;
    const spy = vi.spyOn(store, "transitionRunStatus").mockImplementation(async (...args: Parameters<typeof real>) => {
      if (args[2] === "failed") { spy.mockRestore(); await act(); }
      return real(...args);
    });
  };
  const atTheGeneration = (act: Act) => {
    // A first dispatch asks by the first one, an answer behind a waived review by the second one.
    const spies = [vi.spyOn(transition, "runIsAtGeneration"), vi.spyOn(transition, "bindResumeLegToTask")];
    for (const spy of spies) spy.mockImplementation(async () => { for (const each of spies) each.mockRestore(); await act(); return true; });
  };
  const meanwhile: Array<[string, null | ((run: Seeded) => Promise<unknown>), [string, ...string[]]]> = [
    ["no other report came", null, ["failed"]],
    ["another one stopped the run", stopAtWaitingStep, ["pending_approval", "parked"]],
    ["another one stopped the run, and it was allowed", async (run) => { await stopAtWaitingStep(run); await allowed(run); }, ["running", "released"]],
    ["another one stopped the run, and it waits at a later stop", async (run) => {
      await stopAtWaitingStep(run);
      await allowed(run);
      await leaveCall(run, { stepId: "other_step" });
      await stopAtWaitingStep(run, { step: "other_step", task: `later-${run.runId}` });
    }, ["pending_approval", "released", "parked"]],
  ];
  const roads: Array<[string, (run: Seeded) => Promise<void>]> = [["a first dispatch", stopAtWaitingStep], ["a waived review", stopBehindAWaivedReview]];
  const places: Array<[string, (other: Act) => void]> = [
    ["the first look for the decision", (other) => asks(async () => { await other(); await down(); })],
    ["the check that the answer still belongs to the run", (other) => atTheGeneration(async () => { await other(); await down(); })],
    ["the look in the move, and the other report came before the move", (other) => asks(other, down)],
    ["the look in the move, and the other report came after its rollback", (other) => { asks(null, down); atTheEnd(other); }],
    ["the move and the first try to end the run", (other) => { asks(null, down); atTheEnd(async () => { await other(); await down(); }); }],
    ["the first look and the look in the end", (other) => asks(async () => { await other(); await down(); }, down)],
  ];
  it.each(roads.flatMap(([road, report]) => places.flatMap(([place, arm]) => meanwhile.map(([what, other, [status, ...decisions]]) =>
    [`${road}: ${place}; ${what}`, { report, place, arm, other, status, decisions }] as const))))(
    "a report fails, %s", async (_name, { report: tell, place, arm, other, status, decisions }) => {
      const run = await seedRun();
      await leaveCall(run);
      let before: unknown;
      const state = async () => ({ status: (await runRow(run))?.status, gate: await gateTaskOf(run), legEnd: await legEndOf(run) });
      arm(async () => { await other?.(run); before = await state(); });
      const report = tell(run);
      if (place === "the first look and the look in the end") {
        // The end itself could not be written: the run stands as it is, and the worker is told so.
        await expect(report).rejects.toBeInstanceOf(execution.HeldCallsReportNotEndedError);
        expect(await state()).toEqual(before);
        return;
      }
      await report;
      expect({ run: (await runRow(run))?.status, decisions: (await decisionsOf(run)).map((row) => row.status) }).toEqual({ run: status, decisions });
      expect(failedEndsOf(run)).toBe(other ? 0 : 1);
      if (other) expect(await state()).toEqual(before);
      else expect(await legEndOf(run)).toBeInstanceOf(Date);
      expect(hold.afterTheQuestion).toBeNull();
    });

  it("does not stop when the latest-task key cannot be written: the run fails, with no decision", async () => {
    const run = await seedRun();
    await leaveCall(run);
    expect(await gate.holdRunAtPublishGate({ run: (await store.readAgentRunById(run.runId))!, fromStatus: "running", authority: AUTHORITY,
      task: { id: taskOf(run), contextId: run.contextId }, claim: claimOf(run), rememberGate: async () => { throw new Error("redis is down"); } })).toBe(true);
    expect(await runRow(run)).toMatchObject({ status: "failed", error: expect.stringMatching(/^publish_decision_unrecorded: /) });
    expect(await decisionsOf(run)).toEqual([]);
  });

  it("names the task and the conversation of its stop, on its row and in the latest-task key", async () => {
    const run = await seedRun();
    await leaveCall(run);
    await stopAtWaitingStep(run, { context: `new-${run.contextId}` });
    expect(await gateTaskOf(run)).toEqual([taskOf(run), taskOf(run)]);
    expect(await one(`SELECT a2a_context_id AS context FROM ${T("agent_runs")} WHERE id = $1`, [run.runId])).toEqual({ context: `new-${run.contextId}` });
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
});

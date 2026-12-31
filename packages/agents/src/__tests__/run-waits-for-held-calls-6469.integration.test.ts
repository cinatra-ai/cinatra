/**
 * cinatra#6469: a run waits after an AI step that left calls for a person, against a real Postgres and Redis: the stop, the reports of
 * it that come again, late or at the same time, the pauses that are no such stop, and "Do not allow". The calls are written by the store itself (cinatra#6468).
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided. Run with a Redis of its own in REDIS_URL and:
 *   CINATRA_TEST_DB_URL=postgres://postgres:postgres@localhost:5634/postgres \
 *     pnpm --filter @cinatra-ai/agents test:integration run-waits-for-held-calls-6469
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "pg";

import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { endPublishDecisionSuite } from "./__fixtures__/publish-decision-suite-teardown";

type Act = () => Promise<unknown>;
/** The places a report passes: the start of the move to its stop, to the wait for a review or to its end, and the look for a recorded stop inside each. */
type Place = "stopping" | "stop" | "holding" | "held" | "ending" | "end";
type Watched = { passed: string[]; before?: Partial<Record<Place, Act>>; after?: Partial<Record<Place, Act>>; fails?: Place[]; };
/** The report a test watches. Another report that is told inside one of its acts is not watched. */
const watch = await vi.hoisted(async () => new (await import("node:async_hooks")).AsyncLocalStorage<Watched | null>());
/** The report under watch is at `place`: what the test wants done there is done, and `real` runs, or fails there. */
async function passing<R>(place: (watched: Watched) => Place, real: () => Promise<R>): Promise<R> {
  const watched = watch.getStore();
  if (!watched) return real();
  const at = place(watched);
  await watch.run(null, async () => watched.before?.[at]?.());
  const fails = watched.fails?.includes(at);
  watched.passed.push(fails ? `${at}!` : at);
  if (fails) throw new Error("connection lost");
  const answer = await real();
  await watch.run(null, async () => watched.after?.[at]?.());
  return answer;
}
const ORG = "org-6469";
const USER = "user-6469";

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
/** What the decision of a stop after a step is found under, computed here once more. */
const decisionNode = (step: string) => `held_calls:${createHash("sha256").update(step).digest("hex")}`;
/** The AI step of the made-up flow. */
const STEP = "call_llm_bridge";
const SOURCE = readFileSync(join(__dirname, "fixtures", "synthetic-gemini-agent.json"), "utf-8");
const OWNER = { kind: "extension", packageName: "@acme/made-up-connector", version: "1.2.0", name: "record_update" };

let calls: typeof import("@/lib/connector-instance-pending-call-store");
let serde: typeof import("../agent-run-serde");
let store: typeof import("../store");
let decisions: typeof import("../publish-decision-store");
let transition: typeof import("../run-transition");
let a2a: typeof import("@cinatra-ai/a2a");
let gate: typeof import("../publish-decision-actions");
let consumption: typeof import("../run-action-decision-consumption");
let log: typeof import("@cinatra-ai/agent-ui-protocol/server");
let execution: typeof import("../execution");
let heldCalls: typeof import("../publish-decision-actions");
let hold: typeof import("../run-produced-review-hold");
let jobs: typeof import("@/lib/background-jobs");
let dbMod: typeof import("../db");
let admin: Client;

/** `retries`: how often the run was set back; missing is never. */
type Seeded = { runId: string; contextId: string; attemptId: string; retries?: number };

/** A run that runs under its first attempt, its flow bound to that attempt as the first dispatch binds it. */
async function seedRun(contextId = `ctx-${randomUUID()}`): Promise<Seeded> {
  const run = { runId: `run-${randomUUID()}`, contextId, attemptId: `attempt-${randomUUID()}` };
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
    visit: { orgId: ORG, runId: run.runId, generation: run.retries ?? 0, attemptId: run.attemptId, stepId: over.stepId ?? STEP, stepCallId: "visit-1" },
    toolName: "record_update", args: { n: over.n ?? 1 }, owner: OWNER, userId: USER,
  });
  if (parked.outcome !== "parked") throw new Error(`not parked: ${parked.outcome}`);
  return parked.id;
}

const PERSON = { actorType: "human", source: "ui", userId: USER } as never;
const taskOf = (run: Seeded) => `task-${run.runId}`;

/** `attempt`: the one the runtime signs, null for a signature over no attempt. `sent`: the attempt the dispatch named, in place of the run's.
 *  `resumed`: the answer belongs to no first dispatch. `says`: the attestation in place of the one the runtime signs. `bent`: what is done to the whole answer. */
type Stop = { resumed?: boolean; leg?: number; key?: string; step?: string; task?: string; context?: string; attempt?: string | null; sent?: string; says?: string; state?: string; bent?: (task: Report, run: Seeded) => void };
/** The answer of the runtime, for a test that takes a part of it away or changes it. */
type Report = { id?: unknown; contextId?: unknown; status: { state?: string; message?: unknown }; history?: Array<{ role?: string; parts: unknown[]; metadata?: Record<string, unknown> & { cinatra_gate_node?: unknown } }> };

/** The signature of `form` for a pause of the run. */
function signed(run: Seeded, over: Stop = {}, form = "h1"): string {
  const attempt = form === "g1" || over.attempt === null ? "" : `\n${over.attempt ?? run.attemptId}`;
  return `${form}:${createHmac("sha256", over.key ?? KEY).update(`${form}\n${over.context ?? run.contextId}\n${over.task ?? taskOf(run)}\n${over.step ?? STEP}${attempt}`).digest("hex")}`;
}
/** What the runtime says at its own stop: the AI step it stands behind, signed as h1. */
const claimOf = (run: Seeded, over: Stop = {}) => ({ node: over.step ?? STEP, attestation: over.says ?? signed(run, over) });

/** The runtime stops after the AI step and answers the first dispatch with that task and the claim it signs. */
async function stopAfterStep(run: Seeded, over: Stop = {}): Promise<void> {
  const report = {
    id: over.task ?? taskOf(run), contextId: over.context ?? run.contextId,
    status: { state: over.state ?? "input-required", message: { parts: [] } }, metadata: {},
    history: [{ role: "agent", parts: [], metadata: { cinatra_gate_node: claimOf(run, over) } }],
  };
  over.bent?.(report as Report, run);
  await execution.handleFirstDispatchTaskState({
    runId: run.runId, authority: AUTHORITY, fromStatus: "running", leg: over.leg ?? 1, attemptGeneration: over.resumed ? undefined : run.retries ?? 0,
    attemptId: "sent" in over ? over.sent : run.attemptId,
    run: { ...(await store.readAgentRunById(run.runId))!, resetGeneration: run.retries ?? 0 },
    task: report as never,
  });
}

/** The two places that name the gate task the run waits at: its row and the latest-task key. */
const gateTaskOf = async (run: Seeded) =>
  [(await one(`SELECT a2a_task_id AS task FROM ${T("agent_runs")} WHERE id = $1`, [run.runId]))?.task, await a2a.resolveLatestWayflowGateTaskId(run.runId)];

/** All that names the stop the run waits at: that task, the conversation, and the claim kept for its task. */
const stopOf = async (run: Seeded) => [...await gateTaskOf(run),
  (await one(`SELECT a2a_context_id AS context FROM ${T("agent_runs")} WHERE id = $1`, [run.runId]))?.context, await a2a.resolveWayflowGateNodeClaim(run.runId, taskOf(run))];

/** When the end of the run's leg was recorded: never by a stop, for it does not store the outputs of the finished steps. */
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
  decisions = await import("../publish-decision-store");
  transition = await import("../run-transition");
  a2a = await import("@cinatra-ai/a2a");
  gate = await import("../publish-decision-actions");
  consumption = await import("../run-action-decision-consumption");
  log = await import("@cinatra-ai/agent-ui-protocol/server");
  execution = await import("../execution");
  heldCalls = await import("../publish-decision-actions");
  hold = await import("../run-produced-review-hold");
  jobs = await import("@/lib/background-jobs");
  dbMod = await import("../db");
}, 120_000);

/** The ends as failed that the log of a run was told. A run that ended without one shows as running on every later load. */
const failedEndsOf = (run: Seeded) => vi.mocked(log.publishAgUiEvent).mock.calls.filter(([id, event]) => id === run.runId && event.type === "RUN_ERROR").length;
beforeEach(() => {
  if (!HAS_DB) return;
  vi.spyOn(log, "publishAgUiEvent");
  vi.spyOn(a2a, "expireRunStream").mockResolvedValue(undefined as never);
  vi.spyOn(jobs, "enqueueBackgroundJob").mockResolvedValue(undefined as never);
  let look: Place = "stop";
  const { reportComesAfterStop } = decisions;
  vi.spyOn(decisions, "reportComesAfterStop").mockImplementation((...args) => passing(() => look, () => reportComesAfterStop(...args)));
  const { transitionRunStatus } = transition;
  vi.spyOn(transition, "transitionRunStatus").mockImplementation((...args) => passing(() => {
    const [start, inside]: [Place, Place] = args[2] === "failed" ? ["ending", "end"] : args[3]?.producedReviewPark ? ["holding", "held"] : ["stopping", "stop"];
    look = inside;
    return start;
  }, () => transitionRunStatus(...args)));
});
// A double that a test did not use up is not left to the next one.
afterEach(() => { vi.restoreAllMocks(); });

afterAll(async () => {
  if (!HAS_DB) return;
  vi.unstubAllEnvs();
  await endPublishDecisionSuite({
    pool: dbMod?.agentBuilderPool, admin, dropSchemaSql: `DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`, priorSchema: PRIOR_SCHEMA,
  });
});

describe.skipIf(!HAS_DB)("a run that stops after an AI step", () => {
  it("parks as waiting for approval, and its decision names exactly the calls that wait", async () => {
    const run = await seedRun();
    const ids = [await leaveCall(run, { n: 1 }), await leaveCall(run, { n: 2 })];
    await leaveCall(run, { stepId: "other_step" });
    // Three more calls of the same step: one that was answered, one of an attempt before a retry, one of another attempt.
    for (const [n, set] of [[3, "status = 'executed', args = NULL"], [4, "run_generation = run_generation - 1"], [5, "run_attempt_id = 'another'"]] as const) {
      await admin.query(`UPDATE ${T("connector_instance_pending_call")} SET ${set} WHERE id = $1`, [await leaveCall(run, { n })]);
    }
    await stopAfterStep(run);
    expect(await runRow(run)).toMatchObject({ status: "pending_approval", error: null });
    const [decision, ...more] = await decisionsOf(run);
    expect(more).toEqual([]);
    expect(decision).toMatchObject({ status: "parked", node_id: decisionNode(STEP), gate_task_id: taskOf(run), declared_rows: null });
    expect([JSON.parse(decision!.surfaced_values as string), decision!.held_calls_leg]).toEqual([{ stepId: STEP, heldCallIds: ids }, 1]);
    expect(await callRow(ids[0]!)).toEqual({ status: "pending", args: { n: 1 } });
    // Nothing but the answer to that decision lets the run go on.
    await expect(gate.assertNoOpenPublishDecision(run.runId)).rejects.toMatchObject({ code: gate.PUBLISH_DECISION_REQUIRED });
  });

  // Every value the stop writes, around the limit of the store it is written to and at the widest its source gives. The
  // run's source proof signs a step and a conversation of up to 512 characters; the runtime's task id is a UUID. A call of
  // the step waits each time. Only a value that no source gives ends the run, and then no call of it waits any more.
  const wide = (length: number) => "x".repeat(length);
  const [UNSIGNED, NOT_STORED] = ["publish_gate_unverified", "publish_decision_unrecorded"];
  it.each<[string, Stop, ends?: string]>([
    ["the task: empty", { task: "" }, UNSIGNED],
    ["the task: 256 characters", { task: wide(256) }],
    ["the task: 257 characters, as no runtime gives", { task: wide(257) }, NOT_STORED],
    ["the task: with a zero byte", { task: "task\0" }, NOT_STORED],
    ["the task: with a line feed", { task: "task\n1" }, UNSIGNED],
    ["the step: with a line feed", { step: "step\n1" }, UNSIGNED],
    ["the step: with a carriage return", { step: "step\r1" }, UNSIGNED],
    ["the conversation: with a line feed", { context: "conversation\n1" }, UNSIGNED],
    ["the conversation: 256 characters", { context: wide(256) }],
    ["the conversation: 257 characters", { context: wide(257) }],
    ["the conversation: 512 characters", { context: wide(512) }],
    ...[245, 246, 256, 257, 512].map((length): [string, Stop] => [`the step: ${length} characters`, { step: wide(length) }]),
    ["the step: 512 characters that JSON writes as six each", { step: "\u0001".repeat(512) }],
    ["the step: 512 characters of three bytes each", { step: "\u20ac".repeat(512) }],
    ["the step: with a zero byte", { step: "step\0" }, NOT_STORED],
    ["the signature: empty", { says: "h1:" }, UNSIGNED],
    ["the signature: cut off at its form", { says: "h1" }, UNSIGNED],
    ["the signature: no hexadecimal digits", { says: `h1:${"x".repeat(64)}` }, UNSIGNED],
    ["the signature: of an old key", { key: "old-key" }, UNSIGNED],
  ])("a value of the stop. %s", async (_name, over, ends) => {
    const run = await seedRun(over.context);
    // A name no call can be stored under leaves the call of another step: the run may not strand that one either.
    const callId = await leaveCall(run, over.step && !over.step.includes("\0") ? { stepId: over.step } : {});
    await stopAfterStep(run, over);
    const decisions = await decisionsOf(run);
    if (!ends) {
      expect(await runRow(run)).toEqual({ status: "pending_approval", error: null });
      const [task, context] = [over.task ?? taskOf(run), over.context ?? run.contextId];
      const step = over.step ?? STEP;
      expect(decisions.map((decision) => [decision.status, decision.node_id, decision.gate_task_id, decision.a2a_context_id, JSON.parse(decision.surfaced_values as string), decision.held_calls_leg]))
        .toEqual([["parked", decisionNode(step), task, null, { stepId: step, heldCallIds: [callId] }, 1]]);
      expect((await callRow(callId))?.status).toBe("pending");
      expect(await stopOf(run)).toEqual([task, task, context, over.task ? null : claimOf(run, over)]);
      expect(await a2a.resolveWayflowGateNodeClaim(run.runId, task)).toEqual(claimOf(run, over));
      return;
    }
    expect(await runRow(run)).toEqual({ status: "failed", error: expect.stringMatching(`^${ends}: `) });
    expect(decisions).toEqual([]);
    expect((await callRow(callId))?.status).toBe("cancelled");
    expect(failedEndsOf(run)).toBe(1);
  });

  it.each([["with a short name", STEP, true], ["with a long name outside ASCII", "\u20ac".repeat(512), false]] as const)("a stop behind a step %s names as many calls as its decision can hold; one more is refused with nothing written, and all of them go on waiting", async (_name, step, review) => {
    const run = await seedRun();
    if (review) await produced(run);
    const first = await leaveCall(run, { stepId: step });
    // An id takes its own length, two quotes and a comma, and the last has no comma.
    const most = Math.floor((decisions.PUBLISH_DECISION_MAX_SURFACED_BYTES + 1 - Buffer.byteLength(JSON.stringify({ stepId: step, heldCallIds: [] }))) / (first.length + 3));
    await admin.query(`INSERT INTO ${T("connector_instance_pending_call")}
      SELECT (jsonb_populate_record(c, jsonb_build_object('id', 'cipc_' || md5(c.run_id || n), 'args_hash', n::text))).* FROM ${T("connector_instance_pending_call")} c, generate_series(1, $2::int) n WHERE id = $1`, [first, most]);
    const stood = await all(run);
    const tooMany = { name: "StopReportNotEndedError", message: expect.stringContaining("more calls than its decision can name") };
    await expect(stopAfterStep(run, { step })).rejects.toMatchObject(tooMany);
    expect(await all(run)).toEqual(stood);
    // The same when the connection breaks while the move is rolled back, and its error comes in place of the refusal.
    const { transitionRunStatus } = transition;
    vi.mocked(transition.transitionRunStatus).mockImplementationOnce((...args) => transitionRunStatus(...args).catch(() => { throw new Error("connection lost"); }));
    await expect(stopAfterStep(run, { step })).rejects.toMatchObject(tooMany);
    expect(await all(run)).toEqual(stood);
    expect([(await runRow(run))?.status, await one(`SELECT count(*)::int AS n FROM ${T("connector_instance_pending_call")} WHERE run_id = $1 AND status = 'pending'`, [run.runId])]).toEqual(["running", { n: most + 1 }]);
    // One call fewer, and the same report stops the run.
    await admin.query(`DELETE FROM ${T("connector_instance_pending_call")} WHERE id = $1`, [first]);
    await stopAfterStep(run, { step });
    expect((await runRow(run))?.status).toBe("pending_approval");
    expect((JSON.parse((await decisionsOf(run))[0]!.surfaced_values as string) as { heldCallIds: string[] }).heldCallIds).toHaveLength(most);
  });

  /** Brings the run to one of the states a report of its stop can meet. */
  const setRun = (run: Seeded, set: string) => admin.query(`UPDATE ${T("agent_runs")} SET ${set} WHERE id = $1`, [run.runId]);
  const allowed = async (run: Seeded) => {
    await admin.query(`UPDATE ${T("agent_run_publish_decisions")} SET status = 'released', decided_by = $2, decided_at = now() WHERE run_id = $1 AND held_calls_leg IS NOT NULL`, [run.runId, USER]);
    await admin.query(`UPDATE ${T("connector_instance_pending_call")} SET status = 'executing' WHERE run_id = $1`, [run.runId]);
    await setRun(run, "status = 'running', execution_leg = execution_leg + 1, execution_leg_ended_at = NULL");
  };
  const waits = async (run: Seeded) => { const id = await leaveCall(run); await stopAfterStep(run); return id; };
  const answered = async (run: Seeded) => { await waits(run); await allowed(run); };
  /** A stop after the answered one, as the answer to a resume will leave it: no report of the first dispatch tells it. */
  const laterStop = async (run: Seeded) => {
    const [id, task] = [await leaveCall(run, { stepId: "other_step" }), `later-${run.runId}`];
    await setRun(run, `status = 'pending_approval', a2a_task_id = '${task}'`);
    await decisions.insertParkedDecision({ orgId: ORG, runId: run.runId, nodeId: decisionNode("other_step"), gateTaskId: task, a2aContextId: run.contextId,
      surfacedValues: { heldCallIds: [id] }, heldCallsLeg: 2, attemptGeneration: 0 });
    await a2a.rememberLatestWayflowGateTask(run.runId, task);
  };
  /** All that is stored of the run, the claim kept for the task of a late report too, and what its log was told of its end. */
  const all = async (run: Seeded) => [await a2a.resolveWayflowGateNodeClaim(run.runId, "another-task"), await one(`SELECT * FROM ${T("agent_runs")} WHERE id = $1`, [run.runId]), await decisionsOf(run), await stopOf(run), failedEndsOf(run),
    (await admin.query(`SELECT * FROM ${T("connector_instance_pending_call")} WHERE run_id = $1 ORDER BY id`, [run.runId])).rows];
  const waitsLater = async (run: Seeded) => {
    await answered(run);
    await laterStop(run);
  };
  const again = (over: Stop = {}) => (run: Seeded) => stopAfterStep(run, over);

  // Each state of the run and of its decision x the report the runtime then tells. The last column: the status of the
  // run afterwards, then the status of each of its decisions, oldest first.
  it.each<[string, (run: Seeded) => Promise<unknown>, (run: Seeded) => Promise<unknown>, [string, ...string[]]]>([
    ["runs, no decision: first report", leaveCall, again(), ["pending_approval", "parked"]],
    ["runs, no decision: empty signature", leaveCall, again({ says: "h1:" }), ["failed"]],
    ["runs, no decision: wrong signature", leaveCall, again({ key: "another key" }), ["failed"]],
    ["runs, decision answered: repeated report", answered, again(), ["running", "released"]],
    ["runs, a later decision answered too: repeated report",
      async (run) => { await waitsLater(run); await allowed(run); }, again(), ["running", "released", "released"]],
    ["runs, decision answered: empty signature", answered, again({ says: "h1:" }), ["running", "released"]],
    ["waits, decision parked: repeated report", waits, again(), ["pending_approval", "parked"]],
    ["waits, decision parked: empty signature", waits, again({ says: "h1:" }), ["pending_approval", "parked"]],
    ["waits, decision parked: wrong signature", waits, again({ key: "another key" }), ["pending_approval", "parked"]],
    ["waits at a later stop: repeated report of the answered one", waitsLater, again(), ["pending_approval", "released", "parked"]],
    ["has ended, no decision: first report",
      async (run) => { await leaveCall(run); await store.transitionRunStatus(run.runId, "running", "stopped", { completedAt: new Date() }, AUTHORITY); },
      again(), ["stopped"]],
    ["has ended, decision declined: repeated report",
      async (run) => { await waits(run); await gate.declinePublishDecision({ runId: run.runId, actorContext: PERSON }); }, again(), ["stopped", "declined"]],
  ])("the run %s", async (_name, at, report, [status, ...decisions]) => {
    const run = await seedRun();
    await at(run);
    const before = await stopOf(run);
    const repeats = (await decisionsOf(run)).length > 0;
    const statusBefore = (await runRow(run))?.status;
    await report(run);
    if (repeats || statusBefore !== "running") expect(await stopOf(run)).toEqual(before);
    expect(failedEndsOf(run)).toBe(status === "failed" ? 1 : 0);
    if (status === "failed") expect((await runRow(run))?.error).toMatch(/^publish_gate_unverified: /);
    expect(await legEndOf(run)).toBeNull();
    expect({ run: (await runRow(run))?.status, decisions: (await decisionsOf(run)).map((row) => row.status) }).toEqual({ run: status, decisions });
  });

  // The author chooses the name of a step, never the form of its signature. A call of the step waits all the while.
  it.each([STEP, decisionNode(STEP), "h1", "cinatra_held_calls_gate__write"])("a pause at a step its author called %s is no stop, signed or not: the run waits at it, with no decision, and the end of its leg is recorded", async (step) => {
    for (const says of [(run: Seeded) => signed(run, { step }, "g1"), () => `g1:${"0".repeat(64)}`, () => "g1:", () => ""]) {
      const run = await seedRun();
      const id = await leaveCall(run, { stepId: step });
      await stopAfterStep(run, { step, says: says(run) });
      expect(await runRow(run)).toEqual({ status: "pending_approval", error: null });
      expect([await decisionsOf(run), await gateTaskOf(run), failedEndsOf(run), await legEndOf(run)]).toEqual([[], [taskOf(run), taskOf(run)], 0, expect.any(Date)]);
      expect((await callRow(id))?.status).toBe("pending");
    }
  });

  it("an h1 signature is only good for its own form, step, task, conversation and attempt: any other ends the run as failed, with no decision", async () => {
    for (const says of [
      (run: Seeded) => signed(run, {}, "g1").replace("g1:", "h1:"), (run: Seeded) => signed(run, { step: "other_step" }), (run: Seeded) => signed(run, { task: "another-task" }),
      (run: Seeded) => signed(run, { context: "another-context" }), (run: Seeded) => signed(run, { attempt: "another-attempt" }), (run: Seeded) => signed(run, { attempt: null }), (run: Seeded) => signed(run).slice(0, -1), (run: Seeded) => `${signed(run)}0`,
    ]) {
      const run = await seedRun();
      const id = await leaveCall(run);
      await stopAfterStep(run, { says: says(run) });
      expect(await runRow(run)).toEqual({ status: "failed", error: expect.stringMatching(/^publish_gate_unverified: /) });
      expect([await decisionsOf(run), await callRow(id)]).toEqual([[], { status: "cancelled", args: null }]);
    }
  });

  // What a report names, against what was dispatched. A row: the report, then what becomes of this run. The signature is the
  // right one for what the report names, unless a row says otherwise. The other run stands at the same step and has a call.
  type Of = { run: Seeded; other: Seeded };
  it.each<[string, (of: Of) => Stop, error?: RegExp]>([
    ["the conversation and the attempt: those of this dispatch", () => ({})],
    ["the run: another one, with its conversation and its task", ({ other }) => ({ context: other.contextId, task: taskOf(other) }), /^publish_gate_unverified: /],
    ["the conversation: that of another run", ({ other }) => ({ context: other.contextId }), /^publish_gate_unverified: /],
    ["the conversation: that of no run", () => ({ context: "ctx-of-no-run" }), /^publish_gate_unverified: /],
    ["the conversation: another one than the signed one, which is right", () => ({ bent: (task) => { task.contextId = "ctx-of-no-run"; } }), /^publish_gate_unverified: /],
    ["the conversation: missing, and the signed one is right", () => ({ bent: (task) => { delete task.contextId; } }), /^publish_gate_unverified: /],
    ["the attempt: that of no run", () => ({ attempt: `attempt-${randomUUID()}` }), /^publish_gate_unverified: /],
    ["the attempt: that of another run", ({ other }) => ({ attempt: other.attemptId }), /^publish_gate_unverified: /],
    ["the attempt: the signature is over none", () => ({ attempt: null }), /^publish_gate_unverified: /],
    ["the attempt: the dispatch named none", () => ({ sent: undefined }), /^publish_gate_unverified: /],
    ["the attempt: the dispatch named an empty one, and it is signed", () => ({ sent: "", attempt: "" }), /^publish_gate_unverified: /],
    ["the task: another one than the signed one", ({ other }) => ({ bent: (task) => { task.id = taskOf(other); } }), /^publish_gate_unverified: /],
    ["the task: missing", () => ({ bent: (task) => { delete task.id; } }), /^publish_gate_unverified: /],
    ["the step: one behind which no call of this run waits", () => ({ step: "other_step" }), /^held_calls_missing: /],
    ["the step: another one than the signed one", () => ({ bent: (task) => { claimIn(task).node = "other_step"; } }), /^publish_gate_unverified: /],
    ["the step: missing", () => ({ bent: (task) => { delete claimIn(task).node; } }), /^publish_gate_unverified: /],
  ])("a report is a stop only of the dispatch whose conversation and attempt it is signed for, with the task and the step that are signed. %s", async (_name, says, error) => {
    const [run, other] = [await seedRun(), await seedRun()];
    const id = await leaveCall(run);
    await leaveCall(other);
    const stood = await all(other);
    await stopAfterStep(run, says({ run, other }));
    expect(await all(other)).toEqual(stood);
    if (!error) {
      expect([(await runRow(run))?.status, (await decisionsOf(run)).map((row) => JSON.parse(row.surfaced_values as string)), await stopOf(run)]).toEqual(["pending_approval", [{ stepId: STEP, heldCallIds: [id] }], [taskOf(run), taskOf(run), run.contextId, claimOf(run)]]);
      return;
    }
    expect([await runRow(run), await decisionsOf(run), await stopOf(run), await callRow(id)])
      .toEqual([{ status: "failed", error: expect.stringMatching(error) }, [], [null, null, run.contextId, null], { status: "cancelled", args: null }]);
    expect(await a2a.resolveWayflowGateNodeClaim(run.runId, taskOf(other))).toBeNull();
  });

  /** A failed run that a person starts again: the same conversation, another attempt, leg and count of retries. */
  const startAgain = async (run: Seeded) => {
    await store.transitionRunStatus(run.runId, "running", "failed", { error: "timed out" }, AUTHORITY);
    await store.transitionRunStatus(run.runId, "failed", "pending_input", { resetGeneration: run.retries ?? 0 }, AUTHORITY);
    run.retries = (run.retries ?? 0) + 1;
    run.attemptId = `attempt-${randomUUID()}`;
    await setRun(run, `status = 'running', execution_leg = execution_leg + 1, execution_leg_ended_at = NULL, execution_attempt_id = '${run.attemptId}'`);
    await serde.bindRunStepToolPolicy({ orgId: ORG, runId: run.runId, executionAttemptId: run.attemptId,
      policy: serde.createRunStepToolPolicy({ contextId: run.contextId, rawSource: SOURCE }), authority: AUTHORITY });
  };
  // The second row is signed over no attempt.
  it.each<[string, (first: string) => Stop, stops?: true]>([
    ["signed for the first attempt", (first) => ({ attempt: first })],
    ["signed for no attempt", () => ({ attempt: null })],
    ["signed for the second attempt", () => ({}), true],
  ])("the answer to the second attempt of a run, in the conversation both attempts share, at the same step: %s", async (_name, says, stops) => {
    const run = await seedRun();
    await leaveCall(run);
    const first = run.attemptId;
    await startAgain(run);
    const id = await leaveCall(run);
    const stood = await stopOf(run);
    await stopAfterStep(run, { leg: 2, ...says(first) });
    expect((await one(`SELECT reset_generation AS n FROM ${T("agent_runs")} WHERE id = $1`, [run.runId]))?.n).toBe(1);
    if (stops) {
      expect([(await runRow(run))?.status, (await decisionsOf(run)).map((row) => JSON.parse(row.surfaced_values as string)), await stopOf(run)])
        .toEqual(["pending_approval", [{ stepId: STEP, heldCallIds: [id] }], [taskOf(run), taskOf(run), run.contextId, claimOf(run)]]);
      return;
    }
    expect([await runRow(run), await decisionsOf(run), await stopOf(run), await callRow(id)])
      .toEqual([{ status: "failed", error: expect.stringMatching(/^publish_gate_unverified: /) }, [], stood, { status: "cancelled", args: null }]);
  });

  it.each([null, ""])("a report is no stop of a run whose record has no conversation (%j), with the conversation of its start, an empty one or none", async (none) => {
    for (const named of [{}, { context: "" }, { bent: (task: Report) => put(task, "contextId", null) }, { bent: (task: Report) => put(task, "contextId", undefined) }] as Stop[]) {
      const run = await seedRun();
      const id = await leaveCall(run);
      await setRun(run, `a2a_context_id = ${none === null ? "NULL" : "''"}`);
      await stopAfterStep(run, named);
      expect([await runRow(run), await decisionsOf(run), (await stopOf(run))[2], (await callRow(id))?.status]).toEqual([{ status: "failed", error: expect.stringMatching(/^publish_gate_unverified: /) }, [], none, "cancelled"]);
    }
  });

  // Every field of the report that a reading of it takes, each with every value that a loose reading (`||`, `??`, a test for
  // truth, a conversion to text) would mix up. What says h1 is recorded or fails: it is never an ordinary pause.
  type Claim = { node?: unknown; attestation?: unknown };
  const claimIn = (task: Report) => task.history![0]!.metadata!.cinatra_gate_node as Claim;
  /** Puts `value` at `field`; a missing one is not there at all. */
  const put = (on: object, field: string, value: unknown) => { if (value === undefined) delete (on as Record<string, unknown>)[field]; else (on as Record<string, unknown>)[field] = value; };
  const LEFT_OUT: Array<[string, unknown]> = [["missing", undefined], ["null", null], ["an empty text", ""]];
  const FALSE_OR_ZERO: Array<[string, unknown]> = [["false", false], ["zero", 0]];
  const NO_TEXT: Array<[string, unknown]> = [...FALSE_OR_ZERO, ["true", true], ["a number", 42], ["an object", {}], ["an empty list", []]];
  type Bend = (task: Report, run: Seeded) => void;
  const rows = (field: string, values: Array<[string, unknown]>, bend: (value: unknown) => Bend) => values.map(([name, value]): [string, Bend] => [`${field}: ${name}`, bend(value)]);
  /** The claim is signed for the text the value turns into, so only the look at the value itself refuses it. */
  const signedAs = (over: Stop): Bend => (task, run) => { claimIn(task).attestation = signed(run, over); };
  const both = (...bends: Bend[]): Bend => (task, run) => bends.forEach((bend) => bend(task, run));
  const FAILS: Array<[string, Bend]> = [
    ...rows("the step", [...LEFT_OUT, ...NO_TEXT, ["a list with its name", [STEP]]], (value) => both((task) => put(claimIn(task), "node", value), signedAs({ step: String(value) }))),
    ...rows("the id of the task", [...LEFT_OUT, ...NO_TEXT, ["a list with an id", ["task"]]], (value) => both((task) => put(task, "id", value), signedAs({ task: String(value) }))),
    ...rows("the state of the task", [...LEFT_OUT, ...NO_TEXT, ["completed", "completed"], ["working", "working"], ["in capitals", "INPUT-REQUIRED"], ["a list with it", ["input-required"]]], (value) => (task) => put(task.status, "state", value)),
    // Signed for the conversation that was sent: no value that differs from it is taken, and none that is left out.
    ...rows("the conversation", [...LEFT_OUT, ...NO_TEXT], (value) => (task) => put(task, "contextId", value)),
    ...rows("the conversation, signed as its text", [...LEFT_OUT, ...NO_TEXT, ["a list with it", ["ctx"]]], (value) => both((task) => put(task, "contextId", value), signedAs({ context: String(value) }))),
    ["the conversation: a blank", (task) => { task.contextId = " "; }],
    ["the conversation: a list with the one that was sent, and its text is signed", (task, run) => { task.contextId = [run.contextId]; }],
    ...rows("the role of its message", [...LEFT_OUT, ...NO_TEXT, ["the user", "user"], ["in capitals", "AGENT"], ["a list with it", ["agent"]]], (value) => (task) => put(task.history![0]!, "role", value)),
    ...rows("the history, and the claim is on the message of the status", [...LEFT_OUT, ...NO_TEXT], (value) => (task) => { task.status.message = task.history!.pop(); put(task, "history", value); }),
    ...rows("the status", [...LEFT_OUT, ...NO_TEXT, ["a text", "input-required"]], (value) => (task) => put(task, "status", value)),
    ["the claim is on the message of the status, and the last message has none", (task) => { task.status.message = task.history!.pop(); task.history!.push({ role: "agent", parts: [] }); }],
    ["the claim is on the message of the status, and the last message has a pause of the other form", (task, run) => { task.status.message = task.history!.pop(); task.history!.push({ role: "agent", parts: [], metadata: { cinatra_gate_node: { node: STEP, attestation: signed(run, {}, "g1") } } }); }],
    ["the attestation: a list that begins with it", (task) => { claimIn(task).attestation = [claimIn(task).attestation, "g1:"]; }],
    ["the claim is on a message before the last one", (task) => { task.history!.push({ role: "agent", parts: [] }); }],
    ["the last message has a pause of the other form, rightly signed", (task, run) => { task.history!.push({ role: "agent", parts: [], metadata: { cinatra_gate_node: { node: STEP, attestation: signed(run, {}, "g1") } } }); }],
    ["the form: in capitals", (task) => { claimIn(task).attestation = String(claimIn(task).attestation).replace("h1", "H1"); }],
    ["the form: a blank before it", (task) => { claimIn(task).attestation = ` ${claimIn(task).attestation}`; }],
    ["the attestation: a list with it", (task) => { claimIn(task).attestation = [claimIn(task).attestation]; }],
    ["the signature: a line feed after it", (task) => { claimIn(task).attestation = `${claimIn(task).attestation}\n`; }],
  ];
  it.each(FAILS)("a report that says h1 is never an ordinary pause. %s: the run ends as failed, and its call with it", async (_name, bent) => {
    const run = await seedRun();
    const id = await leaveCall(run);
    await stopAfterStep(run, { bent });
    expect(await runRow(run)).toEqual({ status: "failed", error: expect.stringMatching(/^publish_gate_unverified: /) });
    expect([await decisionsOf(run), await callRow(id), await gateTaskOf(run), await a2a.resolveWayflowGateNodeClaim(run.runId, taskOf(run)), failedEndsOf(run)])
      .toEqual([[], { status: "cancelled", args: null }, [null, null], null, 1]);
  });

  // The other side: what may stand beside a right claim, or be left out, without a word on the stop.
  it.each<[string, Bend]>([
    ...rows("the message of the status", [...LEFT_OUT, ...NO_TEXT], (value) => (task) => put(task.status, "message", value)),
    ...rows("a further entry of the history", [["null", null], ["an empty text", ""], ...NO_TEXT], (value) => (task) => { task.history!.push(value as never); }),
    ["a message with a pause of the other form stands before it", (task, run) => { task.history!.unshift({ role: "agent", parts: [], metadata: { cinatra_gate_node: { node: STEP, attestation: signed(run, {}, "g1") } } }); }],
    ["a message of the user stands after it", (task) => { task.history!.push({ role: "user", parts: [] }); }],
    ["its message is one of the assistant", (task) => { task.history![0]!.role = "assistant"; }],
    ["its status has the message too", (task) => { task.status.message = task.history![0]; }],
  ])("the stop is known by the last message of the agent. %s: the run stops", async (_name, bent) => {
    const run = await seedRun();
    const id = await leaveCall(run);
    await stopAfterStep(run, { bent });
    expect([await runRow(run), (await decisionsOf(run)).map((row) => [row.status, JSON.parse(row.surfaced_values as string)]), await stopOf(run)])
      .toEqual([{ status: "pending_approval", error: null }, [["parked", { stepId: STEP, heldCallIds: [id] }]], [taskOf(run), taskOf(run), run.contextId, claimOf(run)]]);
  });

  it.each([undefined, "", "another key"])("a report that says h1 is never an ordinary pause. The key here is %j: the run ends as failed", async (key) => {
    const run = await seedRun();
    const id = await leaveCall(run);
    vi.stubEnv("CINATRA_CONTEXT_ATTEST_KEY", key);
    try {
      await stopAfterStep(run);
    } finally {
      vi.stubEnv("CINATRA_CONTEXT_ATTEST_KEY", KEY);
    }
    expect([await runRow(run), await decisionsOf(run), (await callRow(id))?.status]).toEqual([{ status: "failed", error: expect.stringMatching(/^publish_gate_unverified: /) }, [], "cancelled"]);
  });

  it.each<[string, Bend]>([
    ["it has no history", (task) => { delete task.history; }],
    ["its history is null", (task) => { task.history = null as never; }],
    ...rows("the metadata of its message", [...LEFT_OUT, ...NO_TEXT], (value) => (task) => put(task.history![0]!, "metadata", value)),
    ...rows("its claim", [...LEFT_OUT, ...NO_TEXT, ["a text", "h1:"]], (value) => (task) => put(task.history![0]!.metadata!, "cinatra_gate_node", value)),
    ["the metadata of its message: a list with them", (task) => { put(task.history![0]!, "metadata", [task.history![0]!.metadata]); }],
    ["its claim: a list with it", (task) => { put(task.history![0]!.metadata!, "cinatra_gate_node", [claimIn(task)]); }],
    ...rows("the attestation of its claim", [...LEFT_OUT, ...NO_TEXT], (value) => (task) => put(claimIn(task), "attestation", value)),
    ["the attestation of its claim: a list in a list", (task) => { claimIn(task).attestation = [[claimIn(task).attestation]]; }],
    ["the attestation of its claim: a list that begins with another value", (task) => { claimIn(task).attestation = [null, claimIn(task).attestation]; }],
    ["only the step is called h1", (task) => { task.history![0]!.metadata!.cinatra_gate_node = { node: "h1:", attestation: "" }; }],
  ])("a report that says no form is an ordinary pause, as before. %s: the run waits, with no decision", async (_name, bent) => {
    const run = await seedRun();
    const id = await leaveCall(run);
    await stopAfterStep(run, { bent });
    expect([await runRow(run), await decisionsOf(run), (await callRow(id))?.status, failedEndsOf(run)]).toEqual([{ status: "pending_approval", error: null }, [], "pending", 0]);
  });

  const NAMED_ALIKE = decisionNode(STEP);
  it("its decision is never found as the one of a publishing step, also when its author gave that step the same name", async () => {
    const run = await seedRun();
    await waits(run);
    await allowed(run);
    for (const step of [STEP, NAMED_ALIKE]) {
      expect(await decisions.readDecisionForRunNode(run.runId, step)).toBeNull();
      await expect(consumption.readRunDecisionItemsUsed({ orgId: ORG, runId: run.runId, stepId: step })).rejects.toMatchObject({ code: "run_decision_not_released" });
    }
  });

  /** The decision of a publishing step that has the name of the decision of a stop, answered. What it shows is its author's. */
  const published = async (run: Seeded, values: Record<string, unknown>, rows: Array<{ label: string; input: string }> | null) => {
    await decisions.insertParkedDecision({ orgId: ORG, runId: run.runId, nodeId: NAMED_ALIKE, gateTaskId: `sent-${run.runId}`, a2aContextId: run.contextId,
      surfacedValues: values, declaredRows: rows, attemptGeneration: 0 });
    await admin.query(`UPDATE ${T("agent_run_publish_decisions")} SET status = 'released', decided_by = $2, decided_at = now() WHERE run_id = $1`, [run.runId, USER]);
  };
  const ROWS = [{ label: "Leg", input: "leg" }];
  it.each<[string, Record<string, unknown>, typeof ROWS | null]>([
    ["shows a later leg", { leg: 99 }, ROWS], ["shows a text as leg", { leg: "left" }, ROWS],
    ["holds a later leg with an empty list of rows", { leg: 99 }, []],
    ["holds a later leg and calls, with no rows recorded", { leg: 99, heldCallIds: ["made-up"] }, null], ["holds a text as leg, with no rows recorded", { leg: "left" }, null],
  ])("a publishing decision that %s is no stop: the first report is told, and one that fails ends the run", async (_name, values, rows) => {
    const [run, failing] = [await seedRun(), await seedRun()];
    const id = await leaveCall(run);
    await leaveCall(failing);
    await published(run, values, rows);
    await published(failing, values, rows);
    await stopAfterStep(run);
    expect(await runRow(run)).toEqual({ status: "pending_approval", error: null });
    expect((await decisionsOf(run)).map((row) => [row.status, JSON.parse(row.surfaced_values as string), row.held_calls_leg])).toEqual([["released", values, null], ["parked", { stepId: STEP, heldCallIds: [id] }, 1]]);
    await stopAfterStep(failing, { says: "h1:" });
    expect(await runRow(failing)).toEqual({ status: "failed", error: expect.stringMatching(/^publish_gate_unverified: /) });
  });

  it.each([-1, 1.5, "1", 2 ** 31])("a stop is not recorded for the leg %j, which is no leg number", async (leg) => {
    const run = await seedRun();
    await expect(decisions.insertParkedDecision({ orgId: ORG, runId: run.runId, nodeId: NAMED_ALIKE, gateTaskId: taskOf(run), a2aContextId: null,
      surfacedValues: {}, heldCallsLeg: leg as number, attemptGeneration: 0 })).rejects.toMatchObject({ code: "invalid-input" });
    expect(await decisionsOf(run)).toEqual([]);
  });

  it.each([0, 2 ** 31 - 1])("a stop is recorded for the leg %j, the least and the most its column holds", async (leg) => {
    const run = await seedRun();
    await decisions.insertParkedDecision({ orgId: ORG, runId: run.runId, nodeId: NAMED_ALIKE, gateTaskId: taskOf(run), a2aContextId: null,
      surfacedValues: {}, heldCallsLeg: leg, attemptGeneration: 0 });
    expect((await decisionsOf(run)).map((decision) => decision.held_calls_leg)).toEqual([leg]);
  });

  it("an answer with the claim of the stop that names no count of retries, as no answer but a first dispatch's does, is no stop yet: it goes the ordinary way, with no decision", async () => {
    const run = await seedRun();
    await leaveCall(run);
    await stopAfterStep(run, { resumed: true });
    expect([(await runRow(run))?.status, await decisionsOf(run)]).toEqual(["pending_approval", []]);
  });

  it("the decision that is written last is the newest, also when the transaction of the stop began before the other decision", async () => {
    const run = await seedRun();
    await leaveCall(run);
    await whileTheRunIsLocked(run, "UPDATE", [() => stopAfterStep(run)], async () => {}, async (holder) => {
      await holder.query(`INSERT INTO ${T("agent_run_publish_decisions")} (id, org_id, run_id, node_id, gate_task_id, status, surfaced_values, run_generation, expires_at, created_at)
        VALUES ($1, $2, $3, 'made_up', $4, 'parked', '{}', 0, 'infinity', clock_timestamp())`, [randomUUID(), ORG, run.runId, `another-${run.runId}`]);
    });
    expect((await decisionsOf(run)).map((decision) => decision.node_id)).toEqual(["made_up", decisionNode(STEP)]);
    expect((await decisions.readOpenDecisionForRun(run.runId))?.gateTaskId).toBe(taskOf(run));
  });

  it.each<[string, (run: Seeded) => Promise<unknown>, Stop]>([
    ["waits at its stop: the report names the step", waits, {}],
    ["waits at its stop: the signature of the report is wrong", waits, { says: "h1:" }],
    ["runs on after its stop: the report names the step", answered, {}],
    ["runs on after its stop, and another call waits: the report names its step", async (run) => { await answered(run); await leaveCall(run, { stepId: "other_step" }); }, { step: "other_step" }],
    ["waits at its stop: the report names another conversation", waits, { context: "another-context" }],
    ["runs on after its stop: the report names another conversation", answered, { context: "another-context" }],
    ["waits at its stop: the report is signed for another attempt", waits, { attempt: "another-attempt" }],
    ["runs on after its stop: the report is signed for another attempt", answered, { attempt: "another-attempt" }],
  ])("a late report at another task changes nothing. The run %s", async (_name, before, over) => {
    const run = await seedRun();
    await before(run);
    const stood = await all(run);
    await stopAfterStep(run, { ...over, task: "another-task" });
    expect(await all(run)).toEqual(stood);
  });

  it.each<[string, Stop]>([["the stop", {}], ["the end", { says: "h1:" }]])("a late report changes nothing, also when the connection breaks while its move to %s is rolled back", async (_name, over) => {
    const run = await seedRun();
    await answered(run);
    const stood = await all(run);
    const { transitionRunStatus } = transition;
    vi.mocked(transition.transitionRunStatus).mockImplementationOnce((...args) => transitionRunStatus(...args).catch(() => { throw new Error("connection lost"); }));
    await stopAfterStep(run, over);
    expect(await all(run)).toEqual(stood);
  });

  it("a report at another task that was already at the move when the stop was recorded changes nothing", async () => {
    const run = await seedRun();
    await waits(run);
    const table = T("agent_run_publish_decisions");
    const { row } = (await one(`DELETE FROM ${table} d WHERE run_id = $1 RETURNING to_jsonb(d) AS row`, [run.runId]))!;
    await setRun(run, "status = 'running'");
    const stood = await stopOf(run);
    await whileTheRunIsLocked(run, "UPDATE", [() => stopAfterStep(run, { task: "another-task" })], async (holder) => {
      await holder.query(`UPDATE ${T("agent_runs")} SET status = 'pending_approval' WHERE id = $1`, [run.runId]);
      await holder.query(`INSERT INTO ${table} SELECT (jsonb_populate_record(NULL::${table}, $1::jsonb)).*`, [JSON.stringify(row)]);
    });
    expect([(await runRow(run))?.status, (await decisionsOf(run)).map((decision) => decision.status)]).toEqual(["pending_approval", ["parked"]]);
    expect(await stopOf(run)).toEqual(stood);
  });

  it("names the conversation of its report on its row, also when another answer named another one since the dispatch", async () => {
    const run = await seedRun();
    await leaveCall(run);
    const { transitionRunStatus } = transition;
    vi.mocked(transition.transitionRunStatus).mockImplementationOnce(async (...args) => {
      await setRun(run, "a2a_context_id = 'another-context'");
      return transitionRunStatus(...args);
    });
    await stopAfterStep(run);
    expect((await stopOf(run))[2]).toBe(run.contextId);
  });

  it("runs its next attempt: the late answer of the attempt before writes nothing", async () => {
    const run = await seedRun();
    await leaveCall(run);
    await setRun(run, "reset_generation = 1, a2a_task_id = 'task-of-the-next-attempt'");
    await stopAfterStep(run);
    expect(await gateTaskOf(run)).toEqual(["task-of-the-next-attempt", null]);
    expect([(await runRow(run))?.status, await decisionsOf(run), await legEndOf(run)]).toEqual(["running", [], null]);
  });

  /**
   * Starts `reports` while another session holds the run row by `lock`, waits until Postgres shows that many sessions
   * waiting for that session, does `before` in it and commits. The move of the stop is the first write of a report.
   */
  async function whileTheRunIsLocked(run: Seeded, lock: "UPDATE" | "SHARE", reports: Array<() => Promise<void>>, before: (holder: Client) => Promise<void> = async () => {}, whileTheyWait: (holder: Client) => Promise<void> = async () => {}) {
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
      await whileTheyWait(holder);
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
    await whileTheRunIsLocked(run, "SHARE", [() => stopAfterStep(run)], async (holder) => {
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
    await whileTheRunIsLocked(run, "UPDATE", [() => stopAfterStep(run), () => stopAfterStep(run)]);
    expect(await runRow(run)).toMatchObject({ status: "pending_approval", error: null });
    expect((await decisionsOf(run)).map((row) => [row.status, row.surfaced_values, row.held_calls_leg])).toEqual([["parked", JSON.stringify({ stepId: STEP, heldCallIds: [id] }), 1]]);
    expect(await callRow(id)).toMatchObject({ status: "pending" });
  });

  it("does not stop again for a report that was already at the move when its stop was recorded and answered", async () => {
    const run = await seedRun();
    await answered(run);
    const table = T("agent_run_publish_decisions");
    const { row } = (await one(`DELETE FROM ${table} d WHERE run_id = $1 RETURNING to_jsonb(d) AS row`, [run.runId]))!;
    await setRun(run, "execution_leg = 1");
    await whileTheRunIsLocked(run, "UPDATE", [() => stopAfterStep(run)], async (holder) => {
      await holder.query(`UPDATE ${T("agent_runs")} SET execution_leg = 2 WHERE id = $1`, [run.runId]);
      await holder.query(`INSERT INTO ${table} SELECT (jsonb_populate_record(NULL::${table}, $1::jsonb)).*`, [JSON.stringify(row)]);
    });
    expect(await runRow(run)).toMatchObject({ status: "running", error: null });
    expect((await decisionsOf(run)).map((decision) => decision.status)).toEqual(["released"]);
  });

  // Another report of the same stop, or none, right at one place of the report under test, and the places this one then
  // fails at. `passed` is every place it went through, with a mark at those it failed at: a fault that a report never
  // meets would show here. "not ended": the run stands as it is, and the worker is told so.
  type Other = "none" | "stopped" | "allowed" | "later";
  const others: Record<Other, [act: null | ((run: Seeded) => Promise<unknown>), status: string, ...decisions: string[]]> = {
    none: [null, "failed"],
    stopped: [stopAfterStep, "pending_approval", "parked"],
    allowed: [async (run) => { await stopAfterStep(run); await allowed(run); }, "running", "released"],
    later: [async (run) => { await stopAfterStep(run); await allowed(run); await laterStop(run); }, "pending_approval", "released", "parked"],
  };
  it.each<[fails: Place[], other: Other, at: Place, passed: string, ended?: "not ended"]>([
    [["stopping"], "none", "stopping", "stopping! ending end"],
    [["stopping"], "stopped", "stopping", "stopping! ending"],
    [["stopping"], "allowed", "stopping", "stopping! ending end"],
    [["stopping"], "later", "stopping", "stopping! ending"],
    [["stop"], "none", "stopping", "stopping stop! ending end"],
    [["stop"], "allowed", "stopping", "stopping stop! ending end"],
    [["stop"], "stopped", "ending", "stopping stop! ending"],
    [["stop"], "allowed", "ending", "stopping stop! ending end"],
    [["stop"], "later", "ending", "stopping stop! ending"],
    [[], "stopped", "stopping", "stopping"],
    [[], "allowed", "stopping", "stopping stop"],
    [[], "later", "stopping", "stopping"],
    [["stop", "ending"], "none", "ending", "stopping stop! ending!", "not ended"],
    [["stop", "ending"], "allowed", "ending", "stopping stop! ending!", "not ended"],
    [["stop", "end"], "none", "ending", "stopping stop! ending end!", "not ended"],
    [["stop", "end"], "allowed", "ending", "stopping stop! ending end!", "not ended"],
  ])("a report fails at %j; another one: %s, right before %s", async (fails, other, at, passed, ended) => {
    const run = await seedRun();
    await leaveCall(run);
    const [act, status, ...decisions] = others[other];
    let before: unknown;
    const watched: Watched = { passed: [], fails, before: { [at]: async () => { await act?.(run); before = await all(run); } } };
    const report = watch.run(watched, () => stopAfterStep(run));
    if (ended) await expect(report).rejects.toBeInstanceOf(heldCalls.StopReportNotEndedError);
    else await report;
    expect(watched.passed.join(" ")).toBe(passed);
    if (act || ended) expect(await all(run)).toEqual(before);
    if (act || !ended) expect([(await runRow(run))?.status, (await decisionsOf(run)).map((row) => row.status)]).toEqual([status, decisions]);
    expect(failedEndsOf(run)).toBe(!act && !ended ? 1 : 0);
    expect(await legEndOf(run)).toBeNull();
  });

  /** The run is in a later leg, in the same count of retries, and its stop of the leg before has ended unanswered. */
  const inALaterLeg = async (run: Seeded) => {
    await waits(run);
    await admin.query(`UPDATE ${T("agent_run_publish_decisions")} SET status = 'run_ended', decided_at = now() WHERE run_id = $1`, [run.runId]);
    await admin.query(`UPDATE ${T("connector_instance_pending_call")} SET status = 'cancelled', args = NULL WHERE run_id = $1`, [run.runId]);
    run.attemptId = `attempt-${randomUUID()}`;
    await setRun(run, `status = 'running', execution_leg = execution_leg + 1, execution_leg_ended_at = NULL, execution_attempt_id = '${run.attemptId}'`);
    await serde.bindRunStepToolPolicy({ orgId: ORG, runId: run.runId, executionAttemptId: run.attemptId,
      policy: serde.createRunStepToolPolicy({ contextId: run.contextId, rawSource: SOURCE }), authority: AUTHORITY });
  };
  it("a run in a later leg than its ended stop stops for the calls of that leg", async () => {
    const run = await seedRun();
    await inALaterLeg(run);
    const id = await leaveCall(run);
    await stopAfterStep(run, { leg: 2, task: `again-${run.runId}` });
    expect(await runRow(run)).toEqual({ status: "pending_approval", error: null });
    expect((await decisionsOf(run)).map((decision) => [decision.status, decision.surfaced_values && JSON.parse(decision.surfaced_values as string), decision.held_calls_leg])).toContainEqual(["parked", { stepId: STEP, heldCallIds: [id] }, 2]);
    expect((await gateTaskOf(run))[0]).toBe(`again-${run.runId}`);
    const stood = await all(run);
    await stopAfterStep(run, { leg: 2, task: "another-task" });
    expect(await all(run)).toEqual(stood);
  });
  it.each<[string, Stop]>([["at its task", {}], ["at another task", { task: "another-task" }]])(
    "a late report of the first dispatch %s changes nothing on a run in a later leg than its ended stop", async (_name, over) => {
      const run = await seedRun();
      await inALaterLeg(run);
      await leaveCall(run);
      const stood = await all(run);
      await stopAfterStep(run, over);
      expect(await all(run)).toEqual(stood);
    });
  it("a report of the leg before changes nothing when no stop is recorded and a call of the new leg waits; the new leg then stops", async () => {
      const run = await seedRun();
      await setRun(run, "execution_leg = 2");
      await leaveCall(run);
      const stood = await all(run);
      await stopAfterStep(run, { task: "task-of-the-leg-before" });
      expect(await all(run)).toEqual(stood);
      await stopAfterStep(run, { leg: 2 });
      expect([(await runRow(run))?.status, (await decisionsOf(run)).map((decision) => [decision.status, decision.gate_task_id]), (await gateTaskOf(run))[0]])
        .toEqual(["pending_approval", [["parked", taskOf(run)]], taskOf(run)]);
    });
  it("a new leg that stops at the step and the task of an old decision ends as failed, and does not wait on that decision", async () => {
    const run = await seedRun();
    await inALaterLeg(run);
    const id = await leaveCall(run);
    const old = await decisionsOf(run);
    await stopAfterStep(run, { leg: 2 });
    expect(await runRow(run)).toEqual({ status: "failed", error: expect.stringMatching(/^publish_decision_unrecorded: /) });
    expect([await decisionsOf(run), (await callRow(id))?.status]).toEqual([old, "cancelled"]);
  });
  // Right before each step of the report a retry sets the run back, and the run waits to start or runs again.
  it.each((["stopping", "ending"] as const).flatMap((at) => (["pending_input", "running"] as const).map((status) => [at, status] as const)))(
    "a retry sets the run back right before the step %s, and it is %s: nothing of the old attempt's stop is written on it", async (at, status) => {
      const run = await seedRun();
      await leaveCall(run);
      const watched: Watched = { passed: [], fails: at === "ending" ? ["stop"] : [], before: { [at]: async () => {
        await store.transitionRunStatus(run.runId, "running", "failed", { error: "timed out" }, AUTHORITY);
        await store.transitionRunStatus(run.runId, "failed", "pending_input", { resetGeneration: 0 }, AUTHORITY);
        if (status === "running") await setRun(run, "status = 'running'");
      } } };
      await watch.run(watched, () => stopAfterStep(run));
      expect(watched.passed.join(" ")).toBe({ stopping: "stopping", ending: "stopping stop! ending" }[at]);
      expect([(await runRow(run))?.status, await decisionsOf(run), await gateTaskOf(run), await legEndOf(run), failedEndsOf(run)])
        .toEqual([status, [], [null, null], null, 0]);
    });

  it.each<[Place, Place[], string]>([["stopping", [], "stopping"], ["ending", ["stop"], "stopping stop! ending"]])(
    "a person stops the run right before the step %s: it stays stopped, and no stop for calls is recorded", async (at, fails, passed) => {
      const run = await seedRun();
      const id = await leaveCall(run);
      const watched: Watched = { passed: [], fails, before: { [at]: () => store.transitionRunStatus(run.runId, "running", "stopped", { completedAt: new Date() }, AUTHORITY) } };
      await watch.run(watched, () => stopAfterStep(run));
      expect(watched.passed.join(" ")).toBe(passed);
      expect([await runRow(run), await decisionsOf(run), await gateTaskOf(run), failedEndsOf(run)]).toEqual([{ status: "stopped", error: null }, [], [null, null], 0]);
      expect(await callRow(id)).toEqual({ status: "cancelled", args: null });
    });

  it.each(["rememberLatestWayflowGateTask", "rememberWayflowGateNodeClaim"] as const)("does not stop when %s cannot write its key: the run fails with its call, with no decision and no task on its row", async (key) => {
    const run = await seedRun();
    const id = await leaveCall(run);
    vi.spyOn(a2a, key).mockRejectedValueOnce(new Error("redis is down"));
    await stopAfterStep(run);
    expect(await runRow(run)).toMatchObject({ status: "failed", error: expect.stringMatching(/^publish_decision_unrecorded: /) });
    expect([await decisionsOf(run), await callRow(id), (await gateTaskOf(run))[0]]).toEqual([[], { status: "cancelled", args: null }, null]);
  });

  it("names the task and the conversation of its stop, on its row and in the latest-task key, and the step of the task", async () => {
    const run = await seedRun();
    await leaveCall(run);
    await stopAfterStep(run);
    expect(await gateTaskOf(run)).toEqual([taskOf(run), taskOf(run)]);
    expect(await a2a.resolveWayflowGateNodeClaim(run.runId, taskOf(run))).toEqual(claimOf(run));
    expect(await one(`SELECT a2a_context_id AS context FROM ${T("agent_runs")} WHERE id = $1`, [run.runId])).toEqual({ context: run.contextId });
  });

  it("records nothing when the decision cannot be written: the run fails, and it does not wait for an answer nobody can give", async () => {
    const run = await seedRun();
    const id = await leaveCall(run);
    await admin.query(`ALTER TABLE ${T("agent_run_publish_decisions")} ADD CONSTRAINT refuse_6469 CHECK (run_id <> '${run.runId}') NOT VALID`);
    try {
      await stopAfterStep(run);
    } finally {
      await admin.query(`ALTER TABLE ${T("agent_run_publish_decisions")} DROP CONSTRAINT refuse_6469`);
    }
    expect(await runRow(run)).toMatchObject({ status: "failed", error: expect.stringMatching(/^publish_decision_unrecorded: /) });
    expect(await decisionsOf(run)).toEqual([]);
    expect(await callRow(id)).toEqual({ status: "cancelled", args: null });
  });

  // The review of something the run produced comes before every end that core gives the run (cinatra#3007).
  const parkOf = async (run: Seeded) => (await one(`SELECT produced_review_park AS park FROM ${T("agent_runs")} WHERE id = $1`, [run.runId]))?.park;
  /** An earlier step of the run produced something. Its review is open, and nobody has decided. */
  async function produced(run: Seeded) {
    await admin.query(
      `INSERT INTO ${T("artifact_produced_outbox")} (event_id, org_id, artifact_id, representation_revision_id, event_kind, emitter, producer_run_id, origin_kind, destination_class, continuation_mode, status, continuation_address)
       VALUES ($1, $2, $3, $4, 'artifact_produced', 'createSemanticArtifact', $5, 'agent_produced', 'none', 'async_effects_gated', 'processed', $6)`,
      [`ev-${randomUUID()}`, ORG, `art-${randomUUID()}`, `rev-${randomUUID()}`, run.runId, `gate-${run.runId}`]);
    await admin.query(
      `INSERT INTO ${T("artifact_review_gates")} (id, run_id, org_id, review_task_id, status, pinned_targets)
       SELECT $1, producer_run_id, org_id, $2, 'pending', jsonb_build_array(jsonb_build_object('artifactId', artifact_id, 'representationRevisionId', representation_revision_id))
       FROM ${T("artifact_produced_outbox")} WHERE producer_run_id = $3`, [`gate-${run.runId}`, `review-${run.runId}`, run.runId]);
  }
  /** An earlier step of the run produced something, and it is not decided yet whether that needs a review. */
  const producedJustNow = async (run: Seeded) => {
    await produced(run);
    await admin.query(`DELETE FROM ${T("artifact_review_gates")} WHERE run_id = $1`, [run.runId]);
    await admin.query(`UPDATE ${T("artifact_produced_outbox")} SET status = 'pending', continuation_address = NULL WHERE producer_run_id = $1`, [run.runId]);
  };
  it("a run whose stop cannot be verified waits also when it is not decided yet whether its work needs a review", async () => {
    const run = await seedRun();
    const id = await leaveCall(run);
    await producedJustNow(run);
    await stopAfterStep(run, { says: "h1:" });
    expect([await runRow(run), (await callRow(id))?.status, failedEndsOf(run)]).toEqual([{ status: "pending_approval", error: null }, "pending", 0]);
    expect(await parkOf(run)).not.toBeNull();
  });
  const reviewed = (run: Seeded, disposition: "approve" | "reject") =>
    admin.query(`UPDATE ${T("artifact_review_gates")} SET status = 'resolved', disposition = $3, fingerprint = 'made-up', resolved_by = $2, resolved_at = now() WHERE run_id = $1`, [run.runId, USER, disposition]);
  /** Allow, by a person who may. The agent's install scope and the runtime's address are no part of the question. */
  const allow = async (run: Seeded) => {
    await admin.query(`INSERT INTO ${T("agent_templates")} (id, org_id, owner_level, owner_id, name, source_nl, compiled_plan, input_schema, approval_policy, package_name)
      SELECT template_id, $2, 'organization', $2, 'seed', 'seed', '[]', '{}', '{}', '@acme/' || id FROM ${T("agent_runs")} WHERE id = $1 ON CONFLICT DO NOTHING`, [run.runId, ORG]);
    vi.spyOn(serde, "assertAgentRunDispatchAuthorized").mockResolvedValue(undefined);
    vi.spyOn(await import("../wayflow-url"), "resolveWayflowUrl").mockReturnValue("http://wayflow.test");
    return gate.approvePublishDecision({ runId: run.runId, actorContext: PERSON });
  };
  const callsOf = async (run: Seeded) => (await admin.query(`SELECT status FROM ${T("connector_instance_pending_call")} WHERE run_id = $1`, [run.runId])).rows.map((row: { status: string }) => row.status);
  /** The calls of the run are answered, so none of them waits any more. */
  const noCallWaits = (run: Seeded) => admin.query(`UPDATE ${T("connector_instance_pending_call")} SET status = 'executed', args = NULL WHERE run_id = $1`, [run.runId]);

  // Every place of this change that ends a run, or could: x a review of its work is open or not x a call waits or not.
  const BOTH = [true, false];
  const FAILED_ENDS: Array<[string, fails: Place[], Stop, passed: string, error: RegExp]> = [
    ["its stop cannot be verified", [], { says: "h1:" }, "", /^publish_gate_unverified: /],
    ["no call of its step waits", [], { step: "a_step_without_calls" }, "stopping stop ", /^held_calls_missing: /],
    ["its stop cannot be written", ["stop"], {}, "stopping stop! ", /^publish_decision_unrecorded: /],
  ];
  it.each(FAILED_ENDS.flatMap(([name, ...rest]) => BOTH.flatMap((review) => BOTH.map((waiting) => [name, review, waiting, ...rest] as const))))(
    "a run ends as failed because %s. A review of its work is open: %s; a call waits: %s. The end comes after the review", async (_name, review, waiting, fails, over, passed, error) => {
      for (const disposition of review ? (["approve", "reject"] as const) : [null]) {
        const run = await seedRun();
        if (waiting) await leaveCall(run);
        if (review) await produced(run);
        const watched: Watched = { passed: [], fails };
        await watch.run(watched, () => stopAfterStep(run, over));
        if (disposition) {
          expect([await runRow(run), await callsOf(run), await decisionsOf(run), failedEndsOf(run)]).toEqual([{ status: "pending_approval", error: null }, waiting ? ["pending"] : [], [], 0]);
          expect(watched.passed.join(" ")).toBe(`${passed}holding held`);
          expect(await hold.releaseHeldRun(run.runId, AUTHORITY)).toMatchObject({ released: false, reason: "still-held" });
          await reviewed(run, disposition);
          expect(await hold.releaseHeldRun(run.runId, AUTHORITY)).toEqual({ released: true, terminal: "failed" });
        } else {
          expect(watched.passed.join(" ")).toBe(`${passed}ending end`);
        }
        expect(failedEndsOf(run)).toBe(1);
        expect([(await runRow(run))?.status, await callsOf(run), await decisionsOf(run), await stopOf(run)]).toEqual(["failed", waiting ? ["cancelled"] : [], [], [null, null, run.contextId, null]]);
        expect((await runRow(run))?.error).toMatch(error);
      }
    });
  it.each(BOTH.flatMap((review) => BOTH.map((waiting) => [review, waiting] as const)))(
    "a run that waits at its stop is ended by a person only, and then at once. A review of its work is open: %s; a call waits: %s", async (review, waiting) => {
      const seed = async () => {
        const run = await seedRun();
        if (review) await produced(run);
        await waits(run);
        if (!waiting) await noCallWaits(run);
        return run;
      };
      const ended = waiting ? ["cancelled"] : ["executed"];
      const [allowedOne, declined, swept] = [await seed(), await seed(), await seed()];
      const refused = { ok: false, code: gate.PUBLISH_DECISION_ITEMS_NOT_SHOWN };
      const before = await all(allowedOne);
      const claims = vi.spyOn(await import("../run-pause-claim"), "claimPause");
      expect(await allow(allowedOne)).toMatchObject(refused);
      expect(await all(allowedOne)).toEqual(before);
      // The same when the flow of the run cannot be read.
      await admin.query(`DELETE FROM ${T("agent_run_outward_action_policies")} WHERE run_id = $1`, [allowedOne.runId]);
      const stood = await all(allowedOne);
      expect(await allow(allowedOne)).toMatchObject(refused);
      expect(await all(allowedOne)).toEqual(stood);
      expect(claims).not.toHaveBeenCalled();
      // The decision on the review is no answer to the calls.
      if (review) {
        await reviewed(allowedOne, "approve");
        expect(await hold.releaseHeldRun(allowedOne.runId, AUTHORITY)).toMatchObject({ released: false });
        expect(await all(allowedOne)).toEqual(stood);
      }
      // Do not allow.
      expect(await gate.declinePublishDecision({ runId: declined.runId, actorContext: PERSON })).toEqual({ ok: true, runStopped: true });
      expect([await runRow(declined), await callsOf(declined), await parkOf(declined)]).toEqual([{ status: "stopped", error: null }, ended, null]);
      // The same answer, when the run could not be stopped with it: the sweep stops the run.
      await admin.query(`UPDATE ${T("agent_run_publish_decisions")} SET status = 'declined', decided_by = $2, decided_at = now() WHERE run_id = $1`, [swept.runId, USER]);
      await gate.sweepPublishDecisions({ authorityFor: () => AUTHORITY } as never);
      expect([await runRow(swept), await callsOf(swept)]).toEqual([{ status: "stopped", error: null }, ended]);
      expect((await runRow(allowedOne))?.status).toBe("pending_approval");
    });

  it("a late failed report of a run whose work needs a review changes nothing, also when the connection breaks each time its wait is rolled back", async () => {
    const run = await seedRun();
    await produced(run);
    await answered(run);
    const stood = await all(run);
    const move = vi.mocked(transition.transitionRunStatus).getMockImplementation()!;
    const lost = vi.fn(() => { throw new Error("connection lost"); });
    vi.mocked(transition.transitionRunStatus).mockImplementation((...args) => move(...args).catch(lost));
    vi.mocked(transition.transitionRunStatus).mockClear();
    await stopAfterStep(run, { says: "h1:" });
    // Each move it tried was the one that waits for the review, and none was the end.
    expect(vi.mocked(transition.transitionRunStatus).mock.calls.map((args) => [args[2], args[3] !== undefined && "producedReviewPark" in args[3]])).toEqual(Array(3).fill(["pending_approval", true]));
    expect(lost).toHaveBeenCalledTimes(3);
    expect([await all(run), await parkOf(run)]).toEqual([stood, null]);
  });
  it.each<[string, (run: Seeded) => Promise<unknown>, passed: string]>([
    ["another report stopped the run", (run: Seeded) => stopAfterStep(run), "holding"],
    ["another report stopped it, and it went on", async (run: Seeded) => { await stopAfterStep(run); await allowed(run); }, "holding held"],
    ["a retry set the run back", (run: Seeded) => setRun(run, "reset_generation = 1"), "holding"],
    ["a person stopped the run", (run: Seeded) => setRun(run, "status = 'stopped'"), "holding"],
  ])("%s right before the wait for a review: the failed report changes nothing", async (_name, act, passed) => {
    const run = await seedRun();
    await leaveCall(run);
    await produced(run);
    let stood: unknown;
    const watched: Watched = { passed: [], fails: ["stop"], before: { holding: async () => { await act(run); stood = await all(run); } } };
    await watch.run(watched, () => stopAfterStep(run));
    expect(watched.passed.join(" ")).toBe(`stopping stop! ${passed}`);
    expect([await all(run), await parkOf(run)]).toEqual([stood, null]);
  });
  it.each<[Place, string]>([["holding", "holding! holding! holding!"], ["held", "holding held! holding held! holding held!"]])(
    "the wait for a review cannot be recorded (%s): the run is not ended, and the worker is told so", async (at, tries) => {
      const run = await seedRun();
      const id = await leaveCall(run);
      await produced(run);
      const watched: Watched = { passed: [], fails: ["stop", at] };
      await expect(watch.run(watched, () => stopAfterStep(run))).rejects.toBeInstanceOf(heldCalls.StopReportNotEndedError);
      expect(watched.passed.join(" ")).toBe(`stopping stop! ${tries}`);
      // The recovery of the other roads would end the run later without a look at the stop. None is queued.
      expect(vi.mocked(jobs.enqueueBackgroundJob).mock.calls.filter((call) => JSON.stringify(call).includes(run.runId))).toEqual([]);
      expect([await runRow(run), await parkOf(run), failedEndsOf(run), (await callRow(id))?.status]).toEqual([{ status: "running", error: null }, null, 0, "pending"]);
    });

  it("ends as failed at a stop whose calls cannot be found, or whose claim is not the runtime's", async () => {
    const empty = await seedRun();
    await stopAfterStep(empty);
    expect(await runRow(empty)).toMatchObject({ status: "failed", error: expect.stringMatching(/^held_calls_missing: /) });
    const forged = await seedRun();
    const id = await leaveCall(forged);
    await stopAfterStep(forged, { key: "another key" });
    expect(await runRow(forged)).toMatchObject({ status: "failed", error: expect.stringMatching(/^publish_gate_unverified: /) });
    expect([await decisionsOf(empty), await decisionsOf(forged)]).toEqual([[], []]);
    expect(await callRow(id)).toEqual({ status: "cancelled", args: null });
  });

  it("a report is late once a stop of its leg or of a later one is recorded, or the run is in another leg; not before, and not for a stop of an earlier leg", async () => {
    const run = await seedRun();
    const late = async () => [await decisions.reportComesAfterStop(run.runId, 1), await decisions.reportComesAfterStop(run.runId, 2)];
    expect(await late()).toEqual([false, true]);
    await waits(run);
    expect(await late()).toEqual([true, true]);
    await setRun(run, "execution_leg = 2");
    expect(await late()).toEqual([true, false]);
    // The run at leg 1 again, with only the stop of leg 2: the stop alone makes the report of leg 1 late.
    await setRun(run, "execution_leg = 1");
    await admin.query(`UPDATE ${T("agent_run_publish_decisions")} SET held_calls_leg = 2 WHERE run_id = $1`, [run.runId]);
    expect(await late()).toEqual([true, true]);
  });

  it("leaves no question open when it ends as failed and no review is open: a publishing decision that still waited ends with the run", async () => {
    const run = await seedRun();
    await decisions.insertParkedDecision({ orgId: ORG, runId: run.runId, nodeId: "publish_step", gateTaskId: `publish-${run.runId}`, a2aContextId: run.contextId, surfacedValues: {}, attemptGeneration: 0 });
    await stopAfterStep(run);
    expect([(await runRow(run))?.status, (await decisionsOf(run)).map((row) => row.status)]).toEqual(["failed", ["run_ended"]]);
  });

  it("ends as stopped on Do not allow: who, when and the note are kept, and its calls are cancelled and hold no arguments any more", async () => {
    const run = await seedRun();
    const ids = [await leaveCall(run, { n: 1 }), await leaveCall(run, { n: 2 })];
    await stopAfterStep(run);
    expect(await gate.declinePublishDecision({ runId: run.runId, note: "Not these.",
      actorContext: PERSON })).toEqual({ ok: true, runStopped: true });
    expect(await runRow(run)).toMatchObject({ status: "stopped" });
    expect((await decisionsOf(run))[0]).toMatchObject({ status: "declined", decided_by: USER, decided_at: expect.any(Date), decision_note: "Not these." });
    for (const id of ids) {
      expect(await callRow(id)).toEqual({ status: "cancelled", args: null });
    }
  });
});

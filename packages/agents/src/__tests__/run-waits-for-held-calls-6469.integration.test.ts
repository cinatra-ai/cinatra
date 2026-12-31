/**
 * cinatra#6469: a run waits after an AI step that left calls for a person, against a real Postgres and Redis: the stop, the reports of
 * it that come again, late or at the same time, and "Do not allow". The calls are written by the store itself (cinatra#6468).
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
import type { AgentRunRecord } from "../store";
import { endPublishDecisionSuite } from "./__fixtures__/publish-decision-suite-teardown";

type Act = () => Promise<unknown>;
/** The places a report passes: a look for the decision of its stop (the first one, "kept" under the lock that stores an
 *  output, the ones in the transactions of the stop, of the wait for a review ("held") and of its end, the last one behind
 *  a lost move), and the starts of its other steps; "keeping" is the lock under which it stores an output of its history. */
type Place = "first" | "generation" | "keeping" | "kept" | "holding" | "held" | "stopping" | "stop" | "ending" | "end" | "last";
type Watched = { passed: string[]; before?: Partial<Record<Place, Act>>; after?: Partial<Record<Place, Act>>; fails?: Place[]; moving?: string };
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
/** The name the flow runtime gives the waiting step it places after an AI step. */
const WAIT = "cinatra_held_calls_gate__";
/** The AI step of the made-up flow. */
const STEP = "call_llm_bridge";
const SOURCE = readFileSync(join(__dirname, "fixtures", "synthetic-gemini-agent.json"), "utf-8");
const OWNER = { kind: "extension", packageName: "@acme/made-up-connector", version: "1.2.0", name: "record_update" };

let calls: typeof import("@/lib/connector-instance-pending-call-store");
let serde: typeof import("../agent-run-serde");
let store: typeof import("../store");
let snapshots: typeof import("../step-snapshots");
let receipts: typeof import("../regenerate-segment");
let decisions: typeof import("../publish-decision-store");
let transition: typeof import("../run-transition");
let a2a: typeof import("@cinatra-ai/a2a");
let gate: typeof import("../publish-decision-actions");
let log: typeof import("@cinatra-ai/agent-ui-protocol/server");
let execution: typeof import("../execution");
let heldCalls: typeof import("../run-held-calls");
let dbMod: typeof import("../db");
let jobs: typeof import("@/lib/background-jobs");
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

/** The longest step name whose waiting step still fits in the column of its decision. */
const LONGEST_STEP = "s".repeat(256 - WAIT.length);
const PERSON = { actorType: "human", source: "ui", userId: USER } as never;
const taskOf = (run: Seeded) => `task-${run.runId}`;

/** `resumed`: the answer belongs to no first dispatch. `says`: what the answer carries in place of the claim. `made`: the finished steps handed over a receipt of their work, and with "both" the inputs of a step too; "changed" are
 *  both with other values. */
type Stop = { resumed?: boolean; leg?: number; key?: string; unsigned?: boolean; step?: string; task?: string; context?: string; names?: string | null; ofRun?: Partial<AgentRunRecord>; made?: "receipt" | "both" | "changed"; says?: Record<string, unknown>; state?: string; flow?: { mounted?: string; declared: string } };

/** What the runtime signs for its waiting step. */
function claimOf(run: Seeded, over: Stop = {}): { node: string; attestation: string } {
  const taskId = over.task ?? taskOf(run);
  const node = `${WAIT}${over.step ?? STEP}`;
  const signature = createHmac("sha256", over.key ?? KEY).update(`g1\n${over.context ?? run.contextId}\n${taskId}\n${node}`).digest("hex");
  return { node, attestation: over.unsigned ? "" : `g1:${signature}` };
}

/** The ways a step holds a flow of its own. */
const HOLDS = ["inline", "by reference", "among several", "to catch its failure"] as const;
/** The made-up flow with a further step `id`, among its steps or in a flow one of them holds; not `listed`: only described, in no list of steps. */
function flowWith(id: string, inside: (typeof HOLDS)[number] | null = null, listed = true): string {
  const flow = JSON.parse(SOURCE) as { nodes: unknown[]; $referenced_components: Record<string, unknown> };
  const step = { component_type: "InputMessageNode", id, name: "Your answer", outputs: [{ title: "answer", type: "string" }] };
  const ref = { $component_ref: "added" };
  if (inside) {
    const part = { component_type: "Flow", id: "part_flow", name: "Part", nodes: [ref], $referenced_components: { added: step } };
    if (inside === "by reference") flow.$referenced_components.part_flow = part;
    flow.nodes.push({ id: "part", name: "Part", ...({
      "inline": { component_type: "FlowNode", subflow: part },
      "by reference": { component_type: "FlowNode", subflow: { $component_ref: "part_flow" } },
      "among several": { component_type: "ParallelFlowNode", subflows: [part] },
      "to catch its failure": { component_type: "PluginCatchExceptionNode", flow: part },
    })[inside] });
  } else {
    if (listed) flow.nodes.push(ref);
    flow.$referenced_components.added = step;
  }
  return JSON.stringify(flow);
}

/** The runtime stops at the waiting step and answers the first dispatch with that task and the claim it signs. Unless `flow` says
 *  otherwise, the step stands in the flow the runtime loaded and not in the file its author wrote. */
async function stopAtWaitingStep(run: Seeded, over: Stop = {}): Promise<void> {
  await execution.handleFirstDispatchTaskState({
    runId: run.runId, authority: AUTHORITY, fromStatus: "running", leg: over.leg ?? 1, attemptGeneration: over.resumed ? undefined : 0,
    run: { ...(await store.readAgentRunById(run.runId))!, resetGeneration: 0, ...over.ofRun },
    task: stopTaskOf(run, over),
    dispatchedFlow: over.flow ?? { mounted: SOURCE, declared: flowWith((over.says?.cinatra_gate_node as { node?: string } | undefined)?.node ?? claimOf(run, over).node) },
  });
}

/** The answer of the runtime that stands at the waiting step. */
const stopTaskOf = (run: Seeded, over: Stop = {}) => ({
  id: over.task ?? taskOf(run), contextId: over.names === undefined ? over.context ?? run.contextId : over.names ?? undefined, status: { state: over.state ?? "input-required", message: { parts: [] } }, metadata: {},
  history: [{ role: "agent", parts: [], metadata: { ...(over.says ?? { cinatra_gate_node: claimOf(run, over) }), ...madeBy(run, over.made) } }],
}) as never;

/** What the runtime signs for the work of the finished steps. */
function madeBy(run: Seeded, made: Stop["made"]): Record<string, unknown> {
  if (!made) return {};
  const flowSha256 = (made === "changed" ? "e" : "f").repeat(64);
  const receipt = { step: "image_flow", artifactNode: "file_image", flowSha256,
    attestation: receipts.segmentReceiptAttestation(KEY, run.runId, "image_flow", "file_image", flowSha256) };
  const inputs = JSON.stringify({ topic: made === "changed" ? "another" : "made up" });
  const sha256 = createHash("sha256").update(inputs).digest("hex");
  const snapshot = { node: "write", inputs_json: inputs, sha256, flow_sha256: flowSha256, attestation: snapshots.stepSnapshotAttestation(KEY, run.runId, "write", sha256, flowSha256) };
  return { [receipts.SEGMENT_RECEIPT_METADATA_KEY]: receipt, ...(made !== "receipt" ? { [snapshots.CINATRA_STEP_SNAPSHOTS_METADATA_KEY]: [snapshot] } : {}) };
}
/** The outputs of finished steps the run's store holds. */
const outputsOf = async (run: Seeded) =>
  (await admin.query(`SELECT node_id FROM ${T("agent_run_step_snapshots")} WHERE run_id = $1 AND NOT ambiguous ORDER BY node_id`, [run.runId])).rows.map((row) => row.node_id as string);
const RECEIPT = "cinatra:segment-receipt";
/** Those outputs as they stand in the store, each whole. */
const storedRowsOf = async (run: Seeded) => (await admin.query(`SELECT * FROM ${T("agent_run_step_snapshots")} WHERE run_id = $1 ORDER BY node_id`, [run.runId])).rows;

/** The two places that name the gate task the run waits at: its row and the latest-task key. */
const gateTaskOf = async (run: Seeded) =>
  [(await one(`SELECT a2a_task_id AS task FROM ${T("agent_runs")} WHERE id = $1`, [run.runId]))?.task, await a2a.resolveLatestWayflowGateTaskId(run.runId)];

/** All that names the stop the run waits at: that task, the conversation, and the claim kept for the task of `stopTaskOf`. */
const stopOf = async (run: Seeded) => [...await gateTaskOf(run),
  (await one(`SELECT a2a_context_id AS context FROM ${T("agent_runs")} WHERE id = $1`, [run.runId]))?.context, await a2a.resolveWayflowGateNodeClaim(run.runId, taskOf(run))];

/** How often the outputs of the run's finished steps, and the receipts among them, were handed to their stores. */
const storedOutputsOf = (run: Seeded) =>
  [snapshots.persistStepSnapshots, receipts.persistSegmentReceipt].map((write) => vi.mocked(write).mock.calls.filter(([of]) => of.runId === run.runId).length);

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
  snapshots = await import("../step-snapshots");
  receipts = await import("../regenerate-segment");
  decisions = await import("../publish-decision-store");
  transition = await import("../run-transition");
  a2a = await import("@cinatra-ai/a2a");
  gate = await import("../publish-decision-actions");
  log = await import("@cinatra-ai/agent-ui-protocol/server");
  execution = await import("../execution");
  heldCalls = await import("../run-held-calls");
  dbMod = await import("../db");
  jobs = await import("@/lib/background-jobs");
}, 120_000);

/** The look for the decision inside a transaction, by the move the report has begun. */
const IN_MOVE: Record<string, Place> = { none: "kept", pending_approval: "stop", held: "held", failed: "end" };

/** The ends as failed that the log of a run was told. A run that ended without one shows as running on every later load. */
const failedEndsOf = (run: Seeded) => vi.mocked(log.publishAgUiEvent).mock.calls.filter(([id, event]) => id === run.runId && event.type === "RUN_ERROR").length;
/** Every end that the log of a run was told, as finished or as failed. */
const endsOf = (run: Seeded) => vi.mocked(log.publishAgUiEvent).mock.calls.filter(([id, event]) => id === run.runId && ["RUN_FINISHED", "RUN_ERROR"].includes(event.type)).map(([, event]) => event.type);
/** The jobs that were queued for the run, a recovery of its end among them. */
const jobsOf = (run: Seeded) => vi.mocked(jobs.enqueueBackgroundJob).mock.calls.filter(([, data]) => (data as { runId?: string } | undefined)?.runId === run.runId);
beforeEach(() => {
  if (!HAS_DB) return;
  vi.spyOn(log, "publishAgUiEvent");
  vi.spyOn(snapshots, "persistStepSnapshots");
  vi.spyOn(receipts, "persistSegmentReceipt");
  vi.spyOn(a2a, "expireRunStream").mockResolvedValue(undefined as never);
  vi.spyOn(jobs, "enqueueBackgroundJob").mockResolvedValue(undefined as never);
  const { reportComesAfterStop } = decisions;
  vi.spyOn(decisions, "reportComesAfterStop").mockImplementation((...args) =>
    passing((watched) => (args[2] && args[2] !== dbMod.db ? (IN_MOVE[watched.moving ?? "none"]!) : watched.passed.length === 0 ? "first" : "last"),
      () => reportComesAfterStop(...args)));
  const { runIsAtGeneration, transitionRunStatus } = transition;
  vi.spyOn(transition, "runIsAtGeneration").mockImplementation((...args) => passing(() => (args[1] ? "keeping" : "generation"), () => runIsAtGeneration(...args)));
  vi.spyOn(transition, "transitionRunStatus").mockImplementation((...args) => passing((watched) => {
    watched.moving = args[3]?.producedReviewPark ? "held" : args[2];
    return ({ held: "holding", failed: "ending" } as Record<string, Place>)[watched.moving] ?? "stopping";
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
  it("parks as waiting for approval at the waiting step, and its decision names exactly the calls that wait", async () => {
    const run = await seedRun();
    const ids = [await leaveCall(run, { n: 1 }), await leaveCall(run, { n: 2 })];
    await leaveCall(run, { stepId: "other_step" });
    // Three more calls of the same step: one that was answered, one of an attempt before a retry, one of another attempt.
    for (const [n, set] of [[3, "status = 'executed', args = NULL"], [4, "run_generation = run_generation - 1"], [5, "run_attempt_id = 'another'"]] as const) {
      await admin.query(`UPDATE ${T("connector_instance_pending_call")} SET ${set} WHERE id = $1`, [await leaveCall(run, { n })]);
    }
    await stopAtWaitingStep(run);
    expect(await runRow(run)).toMatchObject({ status: "pending_approval", error: null });
    const [decision, ...more] = await decisionsOf(run);
    expect(more).toEqual([]);
    expect(decision).toMatchObject({ status: "parked", node_id: `${WAIT}${STEP}`, gate_task_id: taskOf(run), declared_rows: null });
    expect([JSON.parse(decision!.surfaced_values as string), decision!.held_calls_leg]).toEqual([{ heldCallIds: ids }, 1]);
    expect(await callRow(ids[0]!)).toEqual({ status: "pending", args: { n: 1 } });
    // Nothing but the answer to that decision lets the run go on.
    await expect(gate.assertNoOpenPublishDecision(run.runId)).rejects.toMatchObject({ code: gate.PUBLISH_DECISION_REQUIRED });
  });

  // Every value the stop takes from the answer (`context` is what the runtime signed for, `names` what the answer says) or
  // from the run (`ofRun`, on its row and in the record the stop is handed): missing, as long as it may be, too long, not
  // storable, or old. A call of the step waits each time. A run that does not wait has ended for the named reason, and no
  // call of it waits any more: nothing is left behind.
  const [LONGEST, LONG] = ["x".repeat(256), "x".repeat(257)];
  const [UNSIGNED, NO_CALL, NOT_STORED] = ["publish_gate_unverified", "held_calls_missing", "publish_decision_unrecorded"];
  it.each<[string, Stop, ends?: string]>([
    ["the task: empty", { task: "" }, UNSIGNED],
    ["the task: the longest", { task: LONGEST }],
    ["the task: too long", { task: LONG }, NOT_STORED],
    ["the task: with a zero byte", { task: "task\0" }, NOT_STORED],
    ["the conversation: missing in the answer, the run has it", { names: null }],
    ["the conversation: empty in the answer, the run has it", { names: "" }],
    ["the conversation: missing in the answer and in the run", { names: null, ofRun: { a2aContextId: null } }, UNSIGNED],
    ["the conversation: missing in both, and signed as empty", { context: "", names: null, ofRun: { a2aContextId: null } }, UNSIGNED],
    ["the conversation: missing in the run, the answer has it", { ofRun: { a2aContextId: null } }],
    ["the conversation: missing in the answer, an old one in the run", { names: null, ofRun: { a2aContextId: "ctx-old" } }, UNSIGNED],
    ["the conversation: an old one in the run, the answer has the new one", { context: "ctx-new", ofRun: { a2aContextId: "ctx-old" } }],
    ["the conversation: the longest", { context: LONGEST }],
    ["the conversation: too long", { context: LONG }, NOT_STORED],
    ["the conversation: with a zero byte", { context: "ctx\0" }, NOT_STORED],
    ["the waiting step: the longest name", { step: LONGEST_STEP }],
    ["the waiting step: one letter longer", { step: `${LONGEST_STEP}s` }, NOT_STORED],
    ["the waiting step: with a zero byte", { step: "step\0" }, NOT_STORED],
    ["the waiting step: no name behind the prefix", { step: "" }, NO_CALL],
    ["the signature: missing", { unsigned: true }, UNSIGNED],
    ["the signature: of an old key", { key: "old-key" }, UNSIGNED],
  ])("a value of the stop. %s", async (_name, over, ends) => {
    const run = await seedRun();
    if (over.ofRun) await admin.query(`UPDATE ${T("agent_runs")} SET a2a_context_id = $2 WHERE id = $1`, [run.runId, over.ofRun.a2aContextId]);
    // A name no call can be stored under leaves the call of another step: the run may not strand that one either.
    const callId = await leaveCall(run, over.step && !over.step.includes("\0") ? { stepId: over.step } : {});
    await stopAtWaitingStep(run, over);
    const decisions = await decisionsOf(run);
    if (!ends) {
      expect(await runRow(run)).toEqual({ status: "pending_approval", error: null });
      const [task, context] = [over.task ?? taskOf(run), over.context ?? run.contextId];
      expect(decisions.map((decision) => [decision.status, decision.gate_task_id, decision.a2a_context_id, JSON.parse(decision.surfaced_values as string), decision.held_calls_leg]))
        .toEqual([["parked", task, context, { heldCallIds: [callId] }, 1]]);
      expect((await callRow(callId))?.status).toBe("pending");
      expect((await stopOf(run)).slice(0, 3)).toEqual([task, task, context]);
      return;
    }
    expect(await runRow(run)).toEqual({ status: "failed", error: expect.stringMatching(`^${ends}: `) });
    expect(decisions).toEqual([]);
    expect((await callRow(callId))?.status).toBe("cancelled");
    expect(failedEndsOf(run)).toBe(1);
  });

  /** Brings the run to one of the states a report of its stop can meet. */
  const setRun = (run: Seeded, set: string) => admin.query(`UPDATE ${T("agent_runs")} SET ${set} WHERE id = $1`, [run.runId]);
  const allowed = async (run: Seeded) => {
    await admin.query(`UPDATE ${T("agent_run_publish_decisions")} SET status = 'released', decided_by = $2, decided_at = now() WHERE run_id = $1 AND starts_with(node_id, $3)`, [run.runId, USER, WAIT]);
    await admin.query(`UPDATE ${T("connector_instance_pending_call")} SET status = 'executing' WHERE run_id = $1`, [run.runId]);
    await setRun(run, "status = 'running', execution_leg = execution_leg + 1, execution_leg_ended_at = NULL");
  };
  const waits = async (run: Seeded) => { const id = await leaveCall(run); await stopAtWaitingStep(run); return id; };
  const answered = async (run: Seeded) => { await waits(run); await allowed(run); };
  /** A stop after the answered one, as the answer to a resume will leave it: no report of the first dispatch tells it. */
  const laterStop = async (run: Seeded) => {
    const [id, task] = [await leaveCall(run, { stepId: "other_step" }), `later-${run.runId}`];
    await setRun(run, `status = 'pending_approval', a2a_task_id = '${task}'`);
    await decisions.insertParkedDecision({ orgId: ORG, runId: run.runId, nodeId: `${WAIT}other_step`, gateTaskId: task, a2aContextId: run.contextId,
      surfacedValues: { heldCallIds: [id] }, heldCallsLeg: 2, attemptGeneration: 0 });
    await a2a.rememberLatestWayflowGateTask(run.runId, task);
  };
  const waitsLater = async (run: Seeded) => {
    await answered(run);
    await laterStop(run);
  };
  /** The report names another conversation than the run has, so a write of it would show. */
  const again = (over: Stop = {}) => (run: Seeded) => stopAtWaitingStep(run, { context: `new-${run.contextId}`, ...over });

  const NAMELESS: Stop = { says: { cinatra_gate_node: { node: "" } } };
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
    ["waits, decision parked: repeated report", waits, again(), ["pending_approval", "parked"]],
    ["waits, decision parked: no signature", waits, again({ unsigned: true }), ["pending_approval", "parked"]],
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
    if (repeats) await setRun(run, "execution_leg_ended_at = '2026-01-01T00:00:00Z'");
    await report(run);
    if (repeats || statusBefore !== "running") expect(await stopOf(run)).toEqual(before);
    // A report that is told again leaves the end of the leg as the first one recorded it. Any other report records it.
    const changed = (await runRow(run))?.status !== statusBefore;
    expect(failedEndsOf(run)).toBe(status === "failed" ? 1 : 0);
    if (status === "failed") expect((await runRow(run))?.error).toMatch(/^publish_gate_unverified: /);
    expect((await legEndOf(run))?.toISOString() === "2026-01-01T00:00:00.000Z").toBe(repeats && !changed);
    expect(await legEndOf(run)).toBeInstanceOf(Date);
    expect({ run: (await runRow(run))?.status, decisions: (await decisionsOf(run)).map((row) => row.status) }).toEqual({ run: status, decisions });
  });

  it.each<[string, Stop]>([["names no step", NAMELESS], ["names another step", { says: { cinatra_gate_node: { node: "another_step", attestation: "" } } }]])(
    "a pause that %s goes the way of any other pause, also while a call waits: the run waits at it, with no decision", async (_name, over) => {
      const run = await seedRun();
      const id = await leaveCall(run);
      await stopAtWaitingStep(run, over);
      expect(await runRow(run)).toEqual({ status: "pending_approval", error: null });
      expect([await decisionsOf(run), await gateTaskOf(run), failedEndsOf(run), await legEndOf(run)]).toEqual([[], [taskOf(run), taskOf(run)], 0, expect.any(Date)]);
      expect((await callRow(id))?.status).toBe("pending");
    });

  const AUTHORED = `${WAIT}${STEP}`;
  const LOOKS_LIKE_IT = { component_type: "InputMessageNode", id: AUTHORED, name: "Made up" };
  it.each<[string, NonNullable<Stop["flow"]>]>([
    ["its author wrote", { mounted: flowWith(AUTHORED), declared: flowWith(AUTHORED) }],
    ...HOLDS.map((how): [string, NonNullable<Stop["flow"]>] => [`its author wrote in a flow a step holds ${how}`, { mounted: flowWith(AUTHORED, how), declared: flowWith(AUTHORED, how) }]),
    ["the loaded flow does not hold", { mounted: SOURCE, declared: SOURCE }],
    ["stands in a loaded flow that cannot be read", { mounted: SOURCE, declared: "{}" }],
    ["may be its author's, for the author's file is not known", { declared: flowWith(AUTHORED) }],
    ["may be its author's, for the author's file is no flow", { mounted: "{}", declared: flowWith(AUTHORED) }],
    ["may be its author's, for the author's file cannot be read", { mounted: "not a flow", declared: flowWith(AUTHORED) }],
  ])("a pause at a step with the name of a waiting step that %s is no stop, with and without a waiting call: the run waits at it, with no decision, and the end of its leg is recorded", async (_name, flow) => {
    for (const waiting of [false, true]) {
      const run = await seedRun();
      const id = waiting ? await leaveCall(run) : null;
      await stopAtWaitingStep(run, { flow });
      expect(await runRow(run)).toEqual({ status: "pending_approval", error: null });
      expect([await decisionsOf(run), await gateTaskOf(run), failedEndsOf(run), await legEndOf(run)]).toEqual([[], [taskOf(run), taskOf(run)], 0, expect.any(Date)]);
      if (id) expect((await callRow(id))?.status).toBe("pending");
    }
  });

  const asValue = (value: unknown) => (flow: string) => JSON.stringify({ ...JSON.parse(flow), metadata: { made_up: value } });
  it.each<[string, NonNullable<Stop["flow"]>]>([
    ["only says the name of the waiting step", { mounted: asValue(AUTHORED)(SOURCE), declared: asValue(AUTHORED)(flowWith(AUTHORED)) }],
    ["holds a value that looks like the waiting step", { mounted: asValue(LOOKS_LIKE_IT)(SOURCE), declared: asValue(LOOKS_LIKE_IT)(flowWith(AUTHORED)) }],
    ["describes such a step, but lists it in no flow", { mounted: flowWith(AUTHORED, null, false), declared: flowWith(AUTHORED) }],
    ...HOLDS.map((how): [string, NonNullable<Stop["flow"]>] => [`knows nothing of it, and it stands in a flow a step holds ${how}`, { mounted: SOURCE, declared: flowWith(AUTHORED, how) }]),
  ])("the runtime placed the waiting step, and the author's file %s: the run stops there", async (_name, flow) => {
    const run = await seedRun();
    const id = await leaveCall(run);
    await stopAtWaitingStep(run, { flow });
    expect((await decisionsOf(run)).map((row) => [row.status, JSON.parse(row.surfaced_values as string), row.held_calls_leg])).toEqual([["parked", { heldCallIds: [id] }, 1]]);
    expect(await runRow(run)).toEqual({ status: "pending_approval", error: null });
  });

  /** The decision of a publishing step that has the name of the waiting step, answered. What it shows is its author's. */
  const published = async (run: Seeded, values: Record<string, unknown>, rows: Array<{ label: string; input: string }> | null) => {
    await decisions.insertParkedDecision({ orgId: ORG, runId: run.runId, nodeId: AUTHORED, gateTaskId: `sent-${run.runId}`, a2aContextId: run.contextId,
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
    await stopAtWaitingStep(run);
    expect(await runRow(run)).toEqual({ status: "pending_approval", error: null });
    expect((await decisionsOf(run)).map((row) => [row.status, JSON.parse(row.surfaced_values as string), row.held_calls_leg])).toEqual([["released", values, null], ["parked", { heldCallIds: [id] }, 1]]);
    await stopAtWaitingStep(failing, { unsigned: true });
    expect(await runRow(failing)).toEqual({ status: "failed", error: expect.stringMatching(/^publish_gate_unverified: /) });
  });

  it.each([-1, 1.5, "1", 2 ** 31])("a stop is not recorded for the leg %j, which is no leg number", async (leg) => {
    const run = await seedRun();
    await expect(decisions.insertParkedDecision({ orgId: ORG, runId: run.runId, nodeId: AUTHORED, gateTaskId: taskOf(run), a2aContextId: null,
      surfacedValues: {}, heldCallsLeg: leg as number, attemptGeneration: 0 })).rejects.toMatchObject({ code: "invalid-input" });
    expect(await decisionsOf(run)).toEqual([]);
  });

  it.each<[string, Stop, string]>([["does not say that the run waits", { state: "completed" }, "completed"], ["belongs to no first dispatch", { resumed: true }, "pending_approval"]])(
    "an answer that names the waiting step, but %s, is no stop: it goes its own way, with no decision", async (_name, over, status) => {
      const run = await seedRun();
      await leaveCall(run);
      await stopAtWaitingStep(run, over);
      expect([(await runRow(run))?.status, await decisionsOf(run)]).toEqual([status, []]);
    });

  it("the decision that is written last is the newest, also when the transaction of the stop began before the other decision", async () => {
    const run = await seedRun();
    await leaveCall(run);
    await whileTheRunIsLocked(run, "UPDATE", [() => stopAtWaitingStep(run)], async () => {}, async (holder) => {
      await holder.query(`INSERT INTO ${T("agent_run_publish_decisions")} (id, org_id, run_id, node_id, gate_task_id, status, surfaced_values, run_generation, expires_at, created_at)
        VALUES ($1, $2, $3, 'made_up', $4, 'parked', '{}', 0, 'infinity', clock_timestamp())`, [randomUUID(), ORG, run.runId, `another-${run.runId}`]);
    });
    expect((await decisionsOf(run)).map((decision) => decision.node_id)).toEqual(["made_up", `${WAIT}${STEP}`]);
    expect((await decisions.readOpenDecisionForRun(run.runId))?.gateTaskId).toBe(taskOf(run));
  });

  // The receipt of the finished work could not be stored at the stop, so the leg stays open for a repair of that work.
  it.each<[string, (run: Seeded) => Promise<unknown>, Stop]>([
    ["waits at its stop: the report names the step", waits, {}],
    ["waits at its stop: the report is not signed", waits, { unsigned: true }],
    ["waits at its stop: the report brings outputs, and the stop had none", waits, { made: "changed" }],
    ["runs on after its stop: the report names the step", answered, {}],
    ["runs on after its stop, and another call waits: the report names its step", async (run) => { await answered(run); await leaveCall(run, { stepId: "other_step" }); }, { step: "other_step" }],
  ])("a late report at another task changes nothing, and its leg stays open. The run %s", async (_name, before, over) => {
    const run = await seedRun();
    await before(run);
    await setRun(run, "execution_leg_ended_at = NULL");
    const all = async () => [await one(`SELECT * FROM ${T("agent_runs")} WHERE id = $1`, [run.runId]), await decisionsOf(run), await storedRowsOf(run), await stopOf(run), endsOf(run),
      (await admin.query(`SELECT * FROM ${T("connector_instance_pending_call")} WHERE run_id = $1 ORDER BY id`, [run.runId])).rows];
    const stood = await all();
    await stopAtWaitingStep(run, { ...over, task: "another-task", context: "another-context" });
    expect(await all()).toEqual(stood);
  });

  it("a report at another task that was already at the move when the stop was recorded changes nothing, and the leg stays open", async () => {
    const run = await seedRun();
    await waits(run);
    const table = T("agent_run_publish_decisions");
    const { row } = (await one(`DELETE FROM ${table} d WHERE run_id = $1 RETURNING to_jsonb(d) AS row`, [run.runId]))!;
    await setRun(run, "status = 'running', execution_leg_ended_at = NULL");
    const stood = await stopOf(run);
    await whileTheRunIsLocked(run, "UPDATE", [() => stopAtWaitingStep(run, { task: "another-task", context: "another-context" })], async (holder) => {
      await holder.query(`UPDATE ${T("agent_runs")} SET status = 'pending_approval' WHERE id = $1`, [run.runId]);
      await holder.query(`INSERT INTO ${table} SELECT (jsonb_populate_record(NULL::${table}, $1::jsonb)).*`, [JSON.stringify(row)]);
    });
    expect([(await runRow(run))?.status, (await decisionsOf(run)).map((decision) => decision.status), await legEndOf(run)]).toEqual(["pending_approval", ["parked"], null]);
    expect(await stopOf(run)).toEqual(stood);
  });

  it("names the conversation of its decision, also when another answer named another one since the dispatch", async () => {
    const run = await seedRun();
    await leaveCall(run);
    const { transitionRunStatus } = transition;
    vi.mocked(transition.transitionRunStatus).mockImplementationOnce(async (...args) => {
      await setRun(run, "a2a_context_id = 'another-context'");
      return transitionRunStatus(...args);
    });
    await stopAtWaitingStep(run);
    expect((await decisionsOf(run)).map((decision) => decision.a2a_context_id)).toEqual([run.contextId]);
    expect((await stopOf(run))[2]).toBe(run.contextId);
  });

  it("runs its next attempt: the late answer of the attempt before writes nothing", async () => {
    const run = await seedRun();
    await leaveCall(run);
    await setRun(run, "reset_generation = 1, a2a_task_id = 'task-of-the-next-attempt'");
    await stopAtWaitingStep(run);
    expect(await gateTaskOf(run)).toEqual(["task-of-the-next-attempt", null]);
    expect([(await runRow(run))?.status, await decisionsOf(run), await legEndOf(run)]).toEqual(["running", [], null]);
    expect(storedOutputsOf(run)).toEqual([0, 0]);
  });

  /**
   * Starts `reports` while another session holds the run row by `lock`, waits until Postgres shows that many sessions
   * waiting for that session, does `before` in it and commits. The move of the stop is the first write of a report whose
   * answer holds no outputs of finished steps; else it is the store of those outputs.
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
    expect((await decisionsOf(run)).map((row) => [row.status, row.surfaced_values, row.held_calls_leg])).toEqual([["parked", JSON.stringify({ heldCallIds: [id] }), 1]]);
    expect(await callRow(id)).toMatchObject({ status: "pending" });
  });

  it.each<[string, Stop]>([["at the move", {}], ["at the store of its outputs", { made: "both" }]])("does not stop again, and stores no outputs, for a report that was already %s when its stop was recorded and answered", async (_name, over) => {
    const run = await seedRun();
    await answered(run);
    const table = T("agent_run_publish_decisions");
    const { row } = (await one(`DELETE FROM ${table} d WHERE run_id = $1 RETURNING to_jsonb(d) AS row`, [run.runId]))!;
    await setRun(run, "execution_leg = 1");
    await whileTheRunIsLocked(run, "UPDATE", [() => stopAtWaitingStep(run, over)], async (holder) => {
      await holder.query(`UPDATE ${T("agent_runs")} SET execution_leg = 2 WHERE id = $1`, [run.runId]);
      await holder.query(`INSERT INTO ${table} SELECT (jsonb_populate_record(NULL::${table}, $1::jsonb)).*`, [JSON.stringify(row)]);
    });
    expect(await runRow(run)).toMatchObject({ status: "running", error: null });
    expect((await decisionsOf(run)).map((decision) => decision.status)).toEqual(["released"]);
    expect(await storedRowsOf(run)).toEqual([]);
  });

  // Another report of the same stop, or none, right at one place of the report under test, and the places this one then
  // fails at. `passed` is every place it went through, with a mark at those it failed at: a fault that a report never
  // meets would show here. "not ended": the run stands as it is, and the worker is told so.
  type Other = "none" | "stopped" | "allowed" | "later";
  const others: Record<Other, [act: null | ((run: Seeded, over?: Stop) => Promise<unknown>), status: string, ...decisions: string[]]> = {
    none: [null, "failed"],
    stopped: [stopAtWaitingStep, "pending_approval", "parked"],
    allowed: [async (run, over) => { await stopAtWaitingStep(run, over); await allowed(run); }, "running", "released"],
    later: [async (run, over) => {
      await stopAtWaitingStep(run, over);
      await allowed(run);
      await laterStop(run);
    }, "pending_approval", "released", "parked"],
  };
  const whole = "first generation keeping kept stopping stop";
  it.each<[fails: Place[], other: Other, at: Place, passed: string, ended?: "not ended"]>([
    [["first"], "none", "first", "first! keeping kept ending end"],
    [["first"], "stopped", "first", "first! keeping kept ending last"],
    [["first"], "allowed", "first", "first! keeping kept ending end"],
    [["first"], "later", "first", "first! keeping kept ending last"],
    [["generation"], "none", "generation", "first generation! keeping kept ending end"],
    [["generation"], "stopped", "generation", "first generation! keeping kept ending last"],
    [["generation"], "allowed", "generation", "first generation! keeping kept ending end"],
    [["generation"], "later", "generation", "first generation! keeping kept ending last"],
    [["stopping"], "none", "stopping", "first generation keeping kept stopping! ending end"],
    [["stopping"], "stopped", "stopping", "first generation keeping kept stopping! ending last"],
    [["stopping"], "allowed", "stopping", "first generation keeping kept stopping! ending end"],
    [["stopping"], "later", "stopping", "first generation keeping kept stopping! ending last"],
    [["stop"], "none", "stopping", `${whole}! ending end`],
    [["stop"], "allowed", "stopping", `${whole}! ending end`],
    [["stop"], "stopped", "ending", `${whole}! ending last`],
    [["stop"], "allowed", "ending", `${whole}! ending end`],
    [["stop"], "later", "ending", `${whole}! ending last`],
    [[], "stopped", "stopping", "first generation keeping kept stopping last"],
    [[], "allowed", "stopping", whole],
    [[], "later", "stopping", "first generation keeping kept stopping last"],
    [["last"], "stopped", "stopping", "first generation keeping kept stopping last!", "not ended"],
    [["first", "ending"], "none", "first", "first! keeping kept ending!", "not ended"],
    [["stop", "ending"], "allowed", "ending", `${whole}! ending!`, "not ended"],
    [["stop", "end"], "none", "ending", `${whole}! ending end!`, "not ended"],
    [["stop", "end"], "allowed", "ending", `${whole}! ending end!`, "not ended"],
    [["stop", "last"], "stopped", "ending", `${whole}! ending last!`, "not ended"],
    [["stop", "last"], "later", "ending", `${whole}! ending last!`, "not ended"],
  ])("a report fails at %j; another one: %s, right before %s", async (fails, other, at, passed, ended) => {
    const run = await seedRun();
    await leaveCall(run);
    const told = (of: Seeded) => stopAtWaitingStep(of, { made: "receipt" });
    const state = async () => ({ status: (await runRow(run))?.status, gate: await gateTaskOf(run), legEnd: await legEndOf(run),
      decisions: (await decisionsOf(run)).map((row) => row.status) });
    const [act, status, ...decisions] = others[other];
    let before: unknown;
    const watched: Watched = { passed: [], fails, before: { [at]: async () => { await act?.(run, { made: "receipt" }); before = await state(); } } };
    const report = watch.run(watched, () => told(run));
    if (ended) await expect(report).rejects.toBeInstanceOf(heldCalls.StopReportNotEndedError);
    else await report;
    expect(watched.passed.join(" ")).toBe(passed);
    const now = await state();
    if (act || ended) expect(now).toEqual(before);
    if (act || !ended) expect(now).toMatchObject({ status, decisions, legEnd: other === "none" || other === "stopped" ? expect.any(Date) : null }); // null: a new leg runs since
    // Wherever it fails, the receipt of the finished work is stored, so the end of the leg closes no repair without it.
    expect(await outputsOf(run)).toEqual([RECEIPT]);
    expect(failedEndsOf(run)).toBe(!act && !ended ? 1 : 0);
  });

  // The outputs the late report hands over are other ones than those of the report before it, if that had any.
  it.each((["stopped", "later", "allowed"] as const).flatMap((other) => ([undefined, "both"] as const).map((made) => [other, made] as const)))(
    "a report that found no decision goes on only after another one was %s, with outputs %s: it changes nothing, the outputs included", async (other, made) => {
      const run = await seedRun();
      await leaveCall(run);
      let before: unknown;
      const state = async () => [await storedRowsOf(run), await legEndOf(run)];
      const watched: Watched = { passed: [], after: { first: async () => { await others[other][0]!(run, { made }); before = await state(); } } };
      await watch.run(watched, () => stopAtWaitingStep(run, { made: "changed" }));
      const [, status, ...decisions] = others[other];
      expect(watched.passed.join(" ")).toBe(`first generation keeping kept keeping kept stopping ${other === "allowed" ? "stop" : "last"}`);
      expect({ status: (await runRow(run))?.status, decisions: (await decisionsOf(run)).map((row) => row.status) }).toEqual({ status, decisions });
      expect(await gateTaskOf(run)).toEqual(Array(2).fill(other === "later" ? `later-${run.runId}` : taskOf(run)));
      expect(await outputsOf(run)).toEqual(made ? [RECEIPT, "write"] : []);
      expect(await state()).toEqual(before);
    });

  it.each<[Place[], string, string]>([
    [["keeping"], "first generation keeping! stopping stop", "pending_approval"],
    [["keeping", "stop"], "first generation keeping! stopping stop! ending end", "failed"],
    [["kept"], "first generation keeping kept! stopping stop", "pending_approval"],
    [["first", "keeping"], "first! keeping! ending end", "failed"],
    [["generation", "keeping"], "first generation! keeping! ending end", "failed"],
  ])("a receipt that cannot be stored keeps the leg open: the report fails at %j", async (fails, passed, status) => {
    const run = await seedRun();
    await leaveCall(run);
    const watched: Watched = { passed: [], fails };
    await watch.run(watched, () => stopAtWaitingStep(run, { made: "receipt" }));
    expect(watched.passed.join(" ")).toBe(passed);
    expect([(await runRow(run))?.status, await outputsOf(run), await legEndOf(run)]).toEqual([status, [], null]);
  });

  // The stop is told once. The answer to a resume is a new task with a history of its own: it does not bring the receipt again.
  it("a receipt that could not be stored at the stop is not stored from a late report either, and the leg stays open", async () => {
    const run = await seedRun();
    await leaveCall(run);
    await watch.run({ passed: [], fails: ["keeping"] }, () => stopAtWaitingStep(run, { made: "receipt" }));
    for (const task of [undefined, "another-task"]) await stopAtWaitingStep(run, { made: "receipt", task });
    expect([(await runRow(run))?.status, await outputsOf(run), await legEndOf(run)]).toEqual(["pending_approval", [], null]);
  });

  /** A person stopped the run at its stop and started it again: a new dispatch, in the same count of retries. */
  const startedAgain = async (run: Seeded) => {
    await waits(run);
    await admin.query(`UPDATE ${T("agent_run_publish_decisions")} SET status = 'run_ended', decided_at = now() WHERE run_id = $1`, [run.runId]);
    await admin.query(`UPDATE ${T("connector_instance_pending_call")} SET status = 'cancelled', args = NULL WHERE run_id = $1`, [run.runId]);
    run.attemptId = `attempt-${randomUUID()}`;
    await setRun(run, `status = 'running', execution_leg = execution_leg + 1, execution_leg_ended_at = NULL, execution_attempt_id = '${run.attemptId}'`);
    await serde.bindRunStepToolPolicy({ orgId: ORG, runId: run.runId, executionAttemptId: run.attemptId,
      policy: serde.createRunStepToolPolicy({ contextId: run.contextId, rawSource: SOURCE }), authority: AUTHORITY });
  };
  it("a run that a person stopped at its stop and started again stops for the calls of its new dispatch", async () => {
    const run = await seedRun();
    await startedAgain(run);
    const id = await leaveCall(run);
    await stopAtWaitingStep(run, { leg: 2, task: `again-${run.runId}` });
    expect(await runRow(run)).toEqual({ status: "pending_approval", error: null });
    expect((await decisionsOf(run)).map((decision) => [decision.status, decision.surfaced_values && JSON.parse(decision.surfaced_values as string), decision.held_calls_leg])).toContainEqual(["parked", { heldCallIds: [id] }, 2]);
    expect((await gateTaskOf(run))[0]).toBe(`again-${run.runId}`);
    const all = async () => [await one(`SELECT * FROM ${T("agent_runs")} WHERE id = $1`, [run.runId]), await decisionsOf(run), await storedRowsOf(run), await stopOf(run)];
    const stood = await all();
    await stopAtWaitingStep(run, { leg: 2, task: "another-task", made: "changed" });
    expect(await all()).toEqual(stood);
  });
  it.each<[string, Stop]>([["at its task", {}], ["at another task", { task: "another-task" }]])(
    "a late report of the first dispatch %s changes nothing on a run that a person stopped and started again", async (_name, over) => {
      const run = await seedRun();
      await startedAgain(run);
      const id = await leaveCall(run);
      const all = async () => [await one(`SELECT * FROM ${T("agent_runs")} WHERE id = $1`, [run.runId]), await decisionsOf(run), await storedRowsOf(run), await stopOf(run), await callRow(id)];
      const stood = await all();
      await stopAtWaitingStep(run, { ...over, made: "changed", context: "another-context" });
      expect(await all()).toEqual(stood);
    });
  it("a report of the leg before changes nothing when no stop is recorded and a call of the new leg waits; the new leg then stops", async () => {
      const run = await seedRun();
      await setRun(run, "execution_leg = 2");
      const id = await leaveCall(run);
      const all = async () => [await one(`SELECT * FROM ${T("agent_runs")} WHERE id = $1`, [run.runId]), await decisionsOf(run), await storedRowsOf(run), await stopOf(run), await callRow(id)];
      const stood = await all();
      await stopAtWaitingStep(run, { made: "both", task: "task-of-the-leg-before" });
      expect(await all()).toEqual(stood);
      await stopAtWaitingStep(run, { leg: 2 });
      expect([(await runRow(run))?.status, (await decisionsOf(run)).map((decision) => [decision.status, decision.gate_task_id]), (await gateTaskOf(run))[0]])
        .toEqual(["pending_approval", [["parked", taskOf(run)]], taskOf(run)]);
    });
  it("a new leg that stops at the step and the task of an old decision ends as failed, and does not wait on that decision", async () => {
    const run = await seedRun();
    await startedAgain(run);
    const id = await leaveCall(run);
    const old = await decisionsOf(run);
    await stopAtWaitingStep(run, { leg: 2 });
    expect(await runRow(run)).toEqual({ status: "failed", error: expect.stringMatching(/^publish_decision_unrecorded: /) });
    expect([await decisionsOf(run), (await callRow(id))?.status]).toEqual([old, "cancelled"]);
  });
  it("the end of a new leg is recorded beside a stop of the leg before: a person stopped it, or its stop fails and it waits for a review", async () => {
    for (const stopped of [true, false]) {
      const run = await seedRun();
      await startedAgain(run);
      await leaveCall(run);
      if (stopped) await setRun(run, "status = 'stopped'");
      else await produced(run);
      await stopAtWaitingStep(run, { leg: 2, task: `again-${run.runId}`, made: "receipt", unsigned: !stopped });
      expect([(await runRow(run))?.status, await outputsOf(run), await legEndOf(run)]).toEqual([stopped ? "stopped" : "pending_approval", [RECEIPT], expect.any(Date)]);
      // The wait is the one for the review, and no stop: only the decision of the leg before stands.
      expect([await parkOf(run), (await decisionsOf(run)).map((decision) => decision.status)]).toEqual([stopped ? null : expect.anything(), ["run_ended"]]);
    }
  });

  it("the receipt of the finished work and the inputs of a step are stored, and the end of the leg is recorded", async () => {
    const run = await seedRun();
    await leaveCall(run);
    await stopAtWaitingStep(run, { made: "both" });
    expect([(await runRow(run))?.status, await outputsOf(run), await legEndOf(run)]).toEqual(["pending_approval", [RECEIPT, "write"], expect.any(Date)]);
  });

  it("a retry that is being written when the outputs are stored: none of them is, and the next attempt stays as it is", async () => {
    const run = await seedRun();
    await leaveCall(run);
    const stood = await stopOf(run);
    await whileTheRunIsLocked(run, "UPDATE", [() => stopAtWaitingStep(run, { made: "both" })], async (holder) => {
      await holder.query(`UPDATE ${T("agent_runs")} SET reset_generation = 1 WHERE id = $1`, [run.runId]);
    });
    expect([(await runRow(run))?.status, await outputsOf(run), await decisionsOf(run), await legEndOf(run)]).toEqual(["running", [], [], null]);
    expect(await stopOf(run)).toEqual(stood);
  });

  /** An earlier step of the run produced something. */
  const producedUnread = (run: Seeded) => admin.query(
    `INSERT INTO ${T("artifact_produced_outbox")} (event_id, org_id, artifact_id, representation_revision_id, event_kind, emitter, producer_run_id, origin_kind, destination_class, continuation_mode, status)
     VALUES ($1, $2, $3, $4, 'artifact_produced', 'createSemanticArtifact', $5, 'agent_produced', 'none', 'async_effects_gated', 'pending')`,
    [`ev-${randomUUID()}`, ORG, `art-${randomUUID()}`, `rev-${randomUUID()}`, run.runId]);
  /** The review of that work is opened: a gate of its own, which the event names. Nobody has decided yet. */
  const openReview = async (run: Seeded) => {
    await admin.query(
      `INSERT INTO ${T("artifact_review_gates")} (id, run_id, org_id, review_task_id, status, pinned_targets)
       SELECT $1, producer_run_id, org_id, $2, 'pending', jsonb_build_array(jsonb_build_object('artifactId', artifact_id, 'representationRevisionId', representation_revision_id))
       FROM ${T("artifact_produced_outbox")} WHERE producer_run_id = $3`, [`gate-${run.runId}`, `review-${run.runId}`, run.runId]);
    await admin.query(`UPDATE ${T("artifact_produced_outbox")} SET status = 'processed', continuation_address = $1 WHERE producer_run_id = $2`, [`gate-${run.runId}`, run.runId]);
  };
  /** An earlier step of the run produced something, and nobody has decided yet about its review. */
  const produced = async (run: Seeded) => { await producedUnread(run); await openReview(run); };
  const parkOf = async (run: Seeded) => (await one(`SELECT produced_review_park AS park FROM ${T("agent_runs")} WHERE id = $1`, [run.runId]))?.park;

  describe.each([["is open", true], ["is not opened yet", false]])("the review of the run's work %s when the stop fails", (_when, opened) => { it.each<[string, fails: Place[], Stop, passed: string, error: RegExp]>([
    ["its claim is not the runtime's", [], { unsigned: true }, "first generation keeping kept holding held last", /^publish_gate_unverified: /],
    ["the stop cannot be written", ["stop"], {}, `${whole}! holding held last`, /^publish_decision_unrecorded: /],
    ["the first look fails", ["first"], {}, "first! keeping kept holding held last", /^publish_decision_unrecorded: /],
  ])("%s: the run waits until the review is decided, and fails only then", async (_name, fails, over, passed, error) => {
    const run = await seedRun();
    const id = await leaveCall(run);
    await producedUnread(run);
    if (opened) await openReview(run);
    const watched: Watched = { passed: [], fails };
    await watch.run(watched, () => stopAtWaitingStep(run, { made: "receipt", ...over }));
    expect(watched.passed.join(" ")).toBe(passed);
    expect(await runRow(run)).toEqual({ status: "pending_approval", error: null });
    expect([failedEndsOf(run), await decisionsOf(run), await outputsOf(run), await legEndOf(run)]).toEqual([0, [], [RECEIPT], expect.any(Date)]);
    const { releaseHeldRun } = await import("../run-produced-review-hold");
    const stillWaits = async () => {
      expect(await releaseHeldRun(run.runId, AUTHORITY)).toMatchObject({ released: false, reason: "still-held" });
      expect([await runRow(run), await parkOf(run), (await callRow(id))?.status]).toEqual([{ status: "pending_approval", error: null }, expect.anything(), "pending"]);
    };
    await stillWaits();
    if (!opened) { await openReview(run); await stillWaits(); }
    await admin.query(`UPDATE ${T("artifact_review_gates")} SET status = 'resolved', disposition = 'approve', fingerprint = 'made-up', resolved_by = $2, resolved_at = now() WHERE run_id = $1`, [run.runId, USER]);
    expect(await releaseHeldRun(run.runId, AUTHORITY)).toEqual({ released: true, terminal: "failed" });
    expect(await runRow(run)).toEqual({ status: "failed", error: expect.stringMatching(error) });
    expect(await callRow(id)).toEqual({ status: "cancelled", args: null });
  }); });

  it.each<[other: Exclude<Other, "none">, passed: string]>([
    ["stopped", `${whole}! holding last`],
    ["allowed", `${whole}! holding held last`],
    ["later", `${whole}! holding last`],
  ])("a failed report of a run whose work needs a review changes nothing when another one was %s right before the wait", async (other, passed) => {
    const run = await seedRun();
    await leaveCall(run);
    await produced(run);
    const [act, status, ...decisions] = others[other];
    let before: unknown;
    const state = async () => [await stopOf(run), await legEndOf(run), await runRow(run)];
    const watched: Watched = { passed: [], fails: ["stop"], before: { holding: async () => { await act!(run); before = await state(); } } };
    await watch.run(watched, () => stopAtWaitingStep(run, { made: "receipt" }));
    expect(watched.passed.join(" ")).toBe(passed);
    expect(await state()).toEqual(before);
    expect([(await runRow(run))?.status, (await decisionsOf(run)).map((row) => row.status), await parkOf(run), failedEndsOf(run)]).toEqual([status, decisions, null, 0]);
  });

  it.each<[Place, string]>([["holding", "holding! holding! holding!"], ["held", "holding held! holding held! holding held!"]])(
    "the wait for a review cannot be recorded (%s): the run is not ended, and the worker is told so", async (at, tries) => {
      const run = await seedRun();
      const id = await leaveCall(run);
      await produced(run);
      const watched: Watched = { passed: [], fails: ["stop", at] };
      const failed = await watch.run(watched, () => stopAtWaitingStep(run, { made: "receipt" })).catch((err: unknown) => err as Error);
      expect(failed).toBeInstanceOf(heldCalls.StopReportNotEndedError);
      // The recovery of the other roads would end the run later without a look at the stop. None is queued.
      expect((failed as Error).cause).not.toBeInstanceOf(execution.ProducedReviewHoldUnpersistedError);
      expect(jobsOf(run)).toEqual([]);
      expect(watched.passed.join(" ")).toBe(`${whole}! ${tries}`);
      expect([await runRow(run), await parkOf(run), await legEndOf(run), failedEndsOf(run)]).toEqual([{ status: "running", error: null }, null, null, 0]);
      expect((await callRow(id))?.status).toBe("pending");
    });

  it("a retry sets the run back right before the wait for a review: the next attempt does not wait for it", async () => {
    const run = await seedRun();
    await leaveCall(run);
    await produced(run);
    const watched: Watched = { passed: [], fails: ["stop"], before: { holding: () => setRun(run, "reset_generation = 1") } };
    await watch.run(watched, () => stopAtWaitingStep(run, { made: "receipt" }));
    expect(watched.passed.join(" ")).toBe(`${whole}! holding last`);
    expect([await runRow(run), await parkOf(run), await legEndOf(run)]).toEqual([{ status: "running", error: null }, null, null]);
  });

  // Right before each step of the report a retry sets the run back, and the run waits to start or runs again.
  it.each((["generation", "keeping", "stopping", "ending"] as const).flatMap((at) => (["pending_input", "running"] as const).map((status) => [at, status] as const)))(
    "a retry sets the run back right before the step %s, and it is %s: nothing of the old attempt's stop is written on it", async (at, status) => {
      const run = await seedRun();
      await leaveCall(run);
      const watched: Watched = { passed: [], fails: at === "ending" ? ["stop"] : [], before: { [at]: async () => {
        await store.transitionRunStatus(run.runId, "running", "failed", { error: "timed out" }, AUTHORITY);
        await store.transitionRunStatus(run.runId, "failed", "pending_input", { resetGeneration: 0 }, AUTHORITY);
        if (status === "running") await setRun(run, "status = 'running'");
      } } };
      await watch.run(watched, () => stopAtWaitingStep(run, { made: "receipt" }));
      const lost = "first generation keeping kept stopping last";
      expect(watched.passed.join(" ")).toBe({ generation: "first generation", keeping: "first generation keeping stopping last", stopping: lost, ending: `${whole}! ending last` }[at]);
      expect([(await runRow(run))?.status, await decisionsOf(run), await gateTaskOf(run), await legEndOf(run), failedEndsOf(run)])
        .toEqual([status, [], [null, null], null, 0]);
      expect(await outputsOf(run)).toEqual(at === "generation" || at === "keeping" ? [] : [RECEIPT]);
    });

  it.each<[Place, Place[], work: boolean, string]>([
    ["keeping", [], false, "first generation keeping kept stopping last"],
    ["stopping", [], false, "first generation keeping kept stopping last"],
    ["ending", ["stop"], false, `${whole}! ending last`],
    ["holding", ["stop"], true, `${whole}! holding last`],
  ])("a person stops the run right before the step %s: it stays stopped, and no stop for calls is recorded", async (at, fails, work, passed) => {
    const run = await seedRun();
    const id = await leaveCall(run);
    if (work) await produced(run);
    const watched: Watched = { passed: [], fails, before: { [at]: () => store.transitionRunStatus(run.runId, "running", "stopped", { completedAt: new Date() }, AUTHORITY) } };
    await watch.run(watched, () => stopAtWaitingStep(run, { made: "receipt" }));
    expect(watched.passed.join(" ")).toBe(passed);
    expect([await runRow(run), await decisionsOf(run), await parkOf(run), await gateTaskOf(run)]).toEqual([{ status: "stopped", error: null }, [], null, [null, null]]);
    expect(await outputsOf(run)).toEqual([RECEIPT]);
    expect(await callRow(id)).toEqual({ status: "cancelled", args: null });
  });

  it.each(["rememberLatestWayflowGateTask", "rememberWayflowGateNodeClaim"] as const)("does not stop when %s cannot write its key: the run fails, with no decision", async (key) => {
    const run = await seedRun();
    await leaveCall(run);
    vi.spyOn(a2a, key).mockRejectedValueOnce(new Error("redis is down"));
    await stopAtWaitingStep(run);
    expect(await runRow(run)).toMatchObject({ status: "failed", error: expect.stringMatching(/^publish_decision_unrecorded: /) });
    expect(await decisionsOf(run)).toEqual([]);
  });

  it("stores the outputs of the finished steps once; when a receipt is not stored, no end of the leg is recorded", async () => {
    for (const receipt of ["stored", "not-stored"] as const) {
      const run = await seedRun();
      await leaveCall(run);
      vi.mocked(receipts.persistSegmentReceipt).mockResolvedValueOnce(receipt as never);
      await stopAtWaitingStep(run);
      expect((await runRow(run))?.status).toBe("pending_approval");
      expect(storedOutputsOf(run)).toEqual([1, 1]);
      const { history } = stopTaskOf(run) as { history: unknown[] };
      for (const write of [snapshots.persistStepSnapshots, receipts.persistSegmentReceipt]) {
        expect(write).toHaveBeenCalledWith(expect.objectContaining({ runId: run.runId, orgId: ORG, history }));
      }
      expect(await legEndOf(run)).toEqual(receipt === "stored" ? expect.any(Date) : null);
    }
  });

  it("names the task and the conversation of its stop, on its row and in the latest-task key, and the step of the task", async () => {
    const run = await seedRun();
    await leaveCall(run);
    await stopAtWaitingStep(run, { context: `new-${run.contextId}` });
    expect(await gateTaskOf(run)).toEqual([taskOf(run), taskOf(run)]);
    expect(await a2a.resolveWayflowGateNodeClaim(run.runId, taskOf(run))).toEqual(claimOf(run, { context: `new-${run.contextId}` }));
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

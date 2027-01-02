/**
 * cinatra#6469: core records the stop the runtime reports for calls an AI step left to a person, against a real Postgres
 * and Redis: what is recorded, what is refused, what comes late, and the pauses that are no such stop. The calls are
 * written by the store itself (cinatra#6468). Where a run has a production that is not looked at yet, the drain that
 * would open its review is registered: a report that is refused or late may not touch either.
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided. Run with a Redis of its own in REDIS_URL and:
 *   CINATRA_TEST_DB_URL=postgres://postgres:postgres@localhost:5634/postgres \
 *     pnpm --filter @cinatra-ai/agents test:integration stop-for-held-calls-6469
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "pg";
import { Redis } from "ioredis";

import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import type { AgentRunRecord } from "../store";
import { dispatchRunWaitTransition } from "../run-wait-notifier";
import { endPublishDecisionSuite } from "./__fixtures__/publish-decision-suite-teardown";
import { signedStepOutputs } from "./__fixtures__/signed-step-outputs";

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

const TEST_SCHEMA = "cinatra_test_held_stop_6469";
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
let log: typeof import("@cinatra-ai/agent-ui-protocol/server");
let execution: typeof import("../execution");
let hold: typeof import("../run-produced-review-hold");
let seam: typeof import("../org-write-run-seam");
let jobs: typeof import("@/lib/background-jobs");
let dbMod: typeof import("../db");
let admin: Client;
let redis: Redis;
/** Reads every row of every table of the schema that names `$1`. */
let everyRow = "";
/** The drain the boot registers (src/lib/boot/phases/system-loops.ts): the one that opens the review of a run's work. */
const drain = vi.fn<(input: { orgId: string; runId: string; limit?: number }) => Promise<unknown>>();

/** `retries`: how often the run was set back; missing is never. */
type Seeded = { runId: string; contextId: string; attemptId: string; /** Its first attempt. */ first: string; retries?: number };

/** A run that runs under its first attempt, with five minutes left to work, its flow bound to that attempt as the first dispatch binds it. */
async function seedRun(contextId = `ctx-${randomUUID()}`): Promise<Seeded> {
  const attemptId = `attempt-${randomUUID()}`;
  const run = { runId: `run-${randomUUID()}`, contextId, attemptId, first: attemptId };
  await admin.query(
    `INSERT INTO ${T("agent_runs")} (id, template_id, org_id, status, input_params, run_by, execution_attempt_id, a2a_context_id, execution_leg, execution_deadline_at)
     VALUES ($1, $2, $3, 'running', '{}', $4, $5, $6, 1, now() + interval '5 minutes')`,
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
 *  `resumed`: the answer belongs to no first dispatch. `says`: the attestation in place of the one the runtime signs. `made`: the work its finished steps handed over. `bent`: what is done to the whole answer. */
type Stop = { resumed?: boolean; /** The count of retries at the dispatch, in place of the run's. */ retries?: number; /** The run as its dispatch read it. */ row?: AgentRunRecord; leg?: number; key?: string; step?: string; task?: string; context?: string; attempt?: string | null; sent?: string; says?: string; made?: string; state?: string; bent?: (task: Report, run: Seeded) => void; /** What the handler tells its caller of the stop. */ became?: string[] };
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
    kind: "task", // the client hands on nothing else
    id: over.task ?? taskOf(run), contextId: over.context ?? run.contextId,
    status: { state: over.state ?? "input-required", message: { parts: [] } }, metadata: {},
    history: [{ role: "agent", parts: [], metadata: { cinatra_gate_node: claimOf(run, over), ...(over.made && signedStepOutputs(KEY, run.runId, over.made)) } }],
  };
  over.bent?.(report as Report, run);
  const retries = over.retries ?? run.retries ?? 0;
  await execution.handleFirstDispatchTaskState({
    runId: run.runId, authority: AUTHORITY, fromStatus: "running", leg: "leg" in over ? over.leg : 1, attemptGeneration: over.resumed ? undefined : retries,
    attemptId: "sent" in over ? over.sent : over.retries === undefined ? run.attemptId : run.first,
    run: { ...(over.row ?? (await store.readAgentRunById(run.runId))!), resetGeneration: retries },
    task: report as never, onStopForHeldCalls: (became) => { over.became?.push(became); },
  });
}

/** The two places that name the gate task the run waits at: its row and the latest-task key. */
const gateTaskOf = async (run: Seeded) =>
  [(await one(`SELECT a2a_task_id AS task FROM ${T("agent_runs")} WHERE id = $1`, [run.runId]))?.task, await a2a.resolveLatestWayflowGateTaskId(run.runId)];

/** All that names the stop the run waits at: that task, the conversation, and the claim kept for its task. */
const stopOf = async (run: Seeded) => [...await gateTaskOf(run),
  (await one(`SELECT a2a_context_id AS context FROM ${T("agent_runs")} WHERE id = $1`, [run.runId]))?.context, await a2a.resolveWayflowGateNodeClaim(run.runId, taskOf(run))];

/** When the end of the run's leg was recorded: never by a stop. */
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
  redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379");
  await admin.query(`DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`);
  await admin.query(`CREATE SCHEMA "${TEST_SCHEMA}"`);
  const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
  const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
  await replayStoreSchema(admin, buildCreateStoreSchemaQueries(TEST_SCHEMA), { additionalHeads: ["DO $$ "] });
  (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;
  await admin.query(`INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now()) ON CONFLICT (id) DO NOTHING`, [ORG]);
  const tables = (await admin.query(`SELECT table_name AS name FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE' ORDER BY 1`, [TEST_SCHEMA])).rows as Array<{ name: string }>;
  everyRow = `SELECT * FROM (${tables.map(({ name }) => `SELECT '${name}' AS "table", to_jsonb(t) AS "row" FROM ${T(name)} t WHERE strpos(t::text, $1) > 0`).join(" UNION ALL ")}) named ORDER BY 1, named."row"::text`;
  calls = await import("@/lib/connector-instance-pending-call-store");
  serde = await import("../agent-run-serde");
  store = await import("../store");
  decisions = await import("../publish-decision-store");
  transition = await import("../run-transition");
  a2a = await import("@cinatra-ai/a2a");
  gate = await import("../publish-decision-actions");
  log = await import("@cinatra-ai/agent-ui-protocol/server");
  execution = await import("../execution");
  hold = await import("../run-produced-review-hold");
  seam = await import("../org-write-run-seam");
  jobs = await import("@/lib/background-jobs");
  dbMod = await import("../db");
  const orchestration = await import("../lifecycle-review-orchestration-store");
  drain.mockImplementation((input) => orchestration.drainProducedProductionForRun(input) as Promise<never>);
  (globalThis as { __cinatraLifecycleReviewRunner?: unknown }).__cinatraLifecycleReviewRunner =
    { drainProducedProductionForRun: (input: never) => drain(input), withProducedProductionLock: orchestration.withProducedProductionLock };
}, 120_000);

/** The events the log of a run was told, in order. */
const eventsOf = (run: Seeded) => vi.mocked(log.publishAgUiEvent).mock.calls.filter(([id]) => id === run.runId).map(([, event]) => event.type as string);
/** The moves of the run its notices were told: the one into a wait makes a notice, the one out of it takes the notice away. */
const waitsTold = (run: Seeded) => vi.mocked(dispatchRunWaitTransition).mock.calls.map(([move]) => move).filter((move) => move.runId === run.runId);
/** The ends among them: a page that is told one shows the run as ended. */
const endsOf = (run: Seeded) => eventsOf(run).filter((type) => type === "RUN_ERROR" || type === "RUN_FINISHED");
beforeEach(() => {
  if (!HAS_DB) return;
  vi.spyOn(log, "publishAgUiEvent");
  vi.spyOn(a2a, "expireRunStream").mockResolvedValue(undefined as never);
  vi.spyOn(jobs, "enqueueBackgroundJob").mockResolvedValue(undefined as never);
  vi.spyOn(hold, "holdRunForProducedReview");
});
// A double that a test did not use up is not left to the next one.
afterEach(() => {
  if (HAS_DB) {
    // Recording a stop, refusing one and finding one late never ask for a review.
    expect(hold.holdRunForProducedReview).not.toHaveBeenCalled();
    expect(drain).not.toHaveBeenCalled();
  }
  vi.restoreAllMocks();
});

afterAll(async () => {
  if (!HAS_DB) return;
  vi.unstubAllEnvs();
  await redis.quit();
  delete (globalThis as { __cinatraLifecycleReviewRunner?: unknown }).__cinatraLifecycleReviewRunner;
  await endPublishDecisionSuite({
    pool: dbMod?.agentBuilderPool, admin, dropSchemaSql: `DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`, priorSchema: PRIOR_SCHEMA,
  });
});

const setRun = (run: Seeded, set: string) => admin.query(`UPDATE ${T("agent_runs")} SET ${set} WHERE id = $1`, [run.runId]);
/** What the run produced, and the reviews of it. */
const workOf = async (run: Seeded) => [(await admin.query(`SELECT * FROM ${T("artifact_produced_outbox")} WHERE producer_run_id = $1`, [run.runId])).rows,
  (await admin.query(`SELECT * FROM ${T("artifact_review_gates")} WHERE run_id = $1`, [run.runId])).rows];
/** Every key in Redis that names the run, with its value: its log, whoever writes to it, and what is kept of its gates. The two keys of a stop are not among them: `stopOf` reads those. */
const redisOf = async ({ runId }: Seeded) => {
  const found = new Set<string>();
  for await (const keys of redis.scanStream({ match: `*${runId}*`, count: 1000 })) for (const key of keys as string[]) found.add(key);
  for (const key of [`cinatra:wayflow:latest-task:${runId}`, `cinatra:wayflow:gate-node:${runId}:task-${runId}`]) found.delete(key);
  return Promise.all([...found].sort().map(async (key) => [key, (await redis.dumpBuffer(key))?.toString("hex")]));
};
/** All that is stored of the run: its row, every row of every table that names it, the claim kept for the task of a late report too, and what its log was told. */
const all = async (run: Seeded) => ({ row: await one(`SELECT * FROM ${T("agent_runs")} WHERE id = $1`, [run.runId]), rows: (await admin.query(everyRow, [run.runId])).rows as Array<{ table: string; row: Record<string, unknown> }>,
  keys: [...await stopOf(run), await a2a.resolveWayflowGateNodeClaim(run.runId, "another-task")], events: eventsOf(run), told: waitsTold(run), redis: await redisOf(run),
  jobs: vi.mocked(jobs.enqueueBackgroundJob).mock.calls.filter((call) => JSON.stringify(call).includes(run.runId)).length, streamsEnded: vi.mocked(a2a.expireRunStream).mock.calls.filter(([id]) => id === run.runId).length });
const withoutLatestTask = ({ keys: [onRow, , ...rest], ...stored }: Awaited<ReturnType<typeof all>>) => ({ ...stored, keys: [onRow, ...rest] });
/** The run produced something, and it is not decided yet whether that needs a review. */
const producedJustNow = (run: Seeded) => admin.query(
  `INSERT INTO ${T("artifact_produced_outbox")} (event_id, org_id, artifact_id, representation_revision_id, event_kind, emitter, producer_run_id, origin_kind, destination_class, continuation_mode, status)
   VALUES ($1, $2, $3, $4, 'artifact_produced', 'createSemanticArtifact', $5, 'agent_produced', 'none', 'async_effects_gated', 'pending')`,
  [`ev-${randomUUID()}`, ORG, `art-${randomUUID()}`, `rev-${randomUUID()}`, run.runId]);

const UNVERIFIED = /^publish_gate_unverified: /;
const UNRECORDED = /^publish_decision_unrecorded: /;
const callsOf = async (run: Seeded) => (await admin.query(`SELECT id, status, args FROM ${T("connector_instance_pending_call")} WHERE run_id = $1 ORDER BY id`, [run.runId])).rows as Array<{ id: string; status: string; args: unknown }>;
/** What the runtime reported is not recorded: the run ends as failed, and every call that waited is closed with it. While its work needs a review, it
 *  waits for that first, and nothing else that is stored of it changes. Of the stop, at most the latest-task key is left; `keysStay`: and the claim kept for its task. */
async function refused(run: Seeded, over: Stop, why: RegExp, { report = () => stopAfterStep(run, over), keysStay = false } = {}): Promise<void> {
  const [stood, calls] = [await all(run), await callsOf(run)];
  expect(stood.row?.status).toBe("running");
  const keysOf = ({ keys }: typeof stood) => keys.filter((_key, at) => at !== 1 && !(keysStay && at === 3));
  const besides = (stored: typeof stood) => [stored.jobs, keysOf(stored), stored.rows.filter((each) => each.table !== "agent_runs")];
  const review = stood.rows.some((each) => each.table === "artifact_produced_outbox" && each.row.status === "pending");
  await report();
  if (review) {
    const waiting = await all(run);
    expect([waiting.row?.status, waiting.row?.error, JSON.parse(waiting.row!.produced_review_park as string)]).toEqual(["pending_approval", null, { status: "failed", error: expect.stringMatching(why) }]);
    expect(besides(waiting)).toEqual(besides(stood));
    expect([waiting.events, waiting.redis]).toEqual([stood.events, stood.redis]);
    expect(await hold.releaseHeldRun(run.runId, AUTHORITY)).toEqual({ released: false, reason: "still-held" });
    // It is looked at, and needs no review.
    await admin.query(`UPDATE ${T("artifact_produced_outbox")} SET status = 'processed' WHERE producer_run_id = $1`, [run.runId]);
    expect(await hold.releaseHeldRun(run.runId, AUTHORITY)).toEqual({ released: true, terminal: "failed" });
  }
  const ended = await all(run);
  expect([ended.row?.status, ended.row?.error, ended.row?.produced_review_park]).toEqual(["failed", expect.stringMatching(why), null]);
  expect(await callsOf(run)).toEqual(calls.map((call) => call.status === "pending" ? { ...call, status: "cancelled", args: null } : call));
  expect(ended.events).toEqual([...stood.events, "RUN_ERROR"]);
  expect(keysOf(ended)).toEqual(keysOf(stood));
  expect(ended.rows.filter((each) => each.table === "agent_run_publish_decisions")).toEqual(stood.rows.filter((each) => each.table === "agent_run_publish_decisions"));
}
/** The report is recorded: the run waits at its task, one decision names exactly the calls, and nothing else that is stored of the run changes. */
async function recorded(run: Seeded, over: Stop, heldCallIds: string[], report = () => stopAfterStep(run, over)): Promise<void> {
  const timeLeft = async () => Number((await one(`SELECT EXTRACT(EPOCH FROM execution_deadline_at - clock_timestamp()) AS left FROM ${T("agent_runs")} WHERE id = $1`, [run.runId]))!.left);
  const [stood, task, most] = [await all(run), over.task ?? taskOf(run), await timeLeft()];
  await report();
  const [{ row, rows, keys, ...rest }, least] = [await all(run), await timeLeft()];
  // The time it had left when it stopped is kept for the answer.
  const left = row!.execution_seconds_left as number;
  expect([least > 0, left >= least, left <= most]).toEqual([true, true, true]);
  // The last two are written at every pause: that time, and the attempt that waits.
  expect(row).toEqual({ ...stood.row, status: "pending_approval", a2a_task_id: task, a2a_context_id: run.contextId, pause_generation: String(Number(stood.row!.pause_generation) + 1),
    execution_seconds_left: left, human_wait_attempt_id: run.attemptId });
  const others = (from: typeof rows) => from.filter((each) => each.table !== "agent_runs" || each.row.id !== run.runId).map((each) => JSON.stringify(each));
  const [before, after] = [others(stood.rows), others(rows)];
  expect(before.filter((each) => !after.includes(each))).toEqual([]);
  expect(after.filter((each) => !before.includes(each)).map((each) => JSON.parse(each))).toEqual([{ table: "agent_run_publish_decisions", row: {
    id: expect.any(String), created_at: expect.any(String), org_id: ORG, run_id: run.runId, status: "parked",
    node_id: decisionNode(over.step ?? STEP), gate_task_id: task, surfaced_values: JSON.stringify({ stepId: over.step ?? STEP, heldCallIds }), held_calls_leg: "leg" in over ? over.leg ?? 0 : 1, run_generation: run.retries ?? 0, expires_at: "infinity",
    a2a_context_id: null, declared_rows: null, calls_in_flight: null, first_call_at: null, decided_at: null, decided_by: null, decision_note: null, release_basis: null, released_items: null, released_pause_generation: null } }]);
  // Its claim is kept for its task; every other key is as it was.
  const kept = rest.redis.filter(([key]) => key !== `cinatra:wayflow:gate-node:${run.runId}:${task}`);
  expect({ ...rest, redis: kept }).toEqual({ events: stood.events, told: [...stood.told, { runId: run.runId, from: "running", to: "pending_approval", humanWaitGate: false }], redis: stood.redis, jobs: stood.jobs, streamsEnded: stood.streamsEnded });
  // The claims kept for the first task of the run and for another one: only that of the task of this stop is new.
  expect([...keys, await a2a.resolveWayflowGateNodeClaim(run.runId, task)]).toEqual([task, task, run.contextId, task === taskOf(run) ? claimOf(run, over) : stood.keys[3], stood.keys[4], claimOf(run, over)]);
  // The readers of the open decision of the run find this one.
  expect((await decisions.readOpenDecisionForRun(run.runId))?.gateTaskId).toBe(task);
}
/** `at` stands in for the next move of a run, and is given the real one. */
function atTheMove(at: (move: () => Promise<void>) => Promise<void>): void {
  const { transitionRunStatus } = transition;
  vi.spyOn(transition, "transitionRunStatus").mockImplementationOnce((...args) => at(() => transitionRunStatus(...args)));
}

/** Another answer named another conversation since the dispatch read the run: the stop writes the one of its report. Gives the run as it was read. */
const renamed = async (run: Seeded) => {
  const row = (await store.readAgentRunById(run.runId))!;
  await setRun(run, `a2a_context_id = 'another-${run.contextId}'`);
  return { row };
};

const waits = async (run: Seeded) => { await leaveCall(run); await stopAfterStep(run); };
/** A person allowed the calls, and the run went on. */
const allowed = async (run: Seeded) => {
  await admin.query(`UPDATE ${T("agent_run_publish_decisions")} SET status = 'released', decided_by = $2, decided_at = now() WHERE run_id = $1 AND held_calls_leg IS NOT NULL`, [run.runId, USER]);
  await admin.query(`UPDATE ${T("connector_instance_pending_call")} SET status = 'executing' WHERE run_id = $1`, [run.runId]);
  await setRun(run, "status = 'running', execution_leg = execution_leg + 1, execution_leg_ended_at = NULL");
};
const answered = async (run: Seeded) => { await waits(run); await allowed(run); };
/** A stop after the answered one, as the answer to a resume will leave it: no report of the first dispatch tells it. */
const waitsLater = async (run: Seeded) => {
  await answered(run);
  const [id, task] = [await leaveCall(run, { stepId: "other_step" }), `later-${run.runId}`];
  await setRun(run, `status = 'pending_approval', a2a_task_id = '${task}'`);
  await decisions.insertParkedDecision({ orgId: ORG, runId: run.runId, nodeId: decisionNode("other_step"), gateTaskId: task, a2aContextId: run.contextId,
    surfacedValues: { heldCallIds: [id] }, heldCallsLeg: 2, attemptGeneration: 0 });
  await a2a.rememberLatestWayflowGateTask(run.runId, task);
};
/** The run runs in its next leg, under another attempt. */
const nextLeg = async (run: Seeded) => {
  run.attemptId = `attempt-${randomUUID()}`;
  await setRun(run, `status = 'running', execution_leg = execution_leg + 1, execution_leg_ended_at = NULL, execution_attempt_id = '${run.attemptId}'`);
  await serde.bindRunStepToolPolicy({ orgId: ORG, runId: run.runId, executionAttemptId: run.attemptId,
    policy: serde.createRunStepToolPolicy({ contextId: run.contextId, rawSource: SOURCE }), authority: AUTHORITY });
};
/** The run is in a later leg, in the same count of retries, and its stop of the leg before has ended unanswered. */
const inALaterLeg = async (run: Seeded) => {
  await waits(run);
  await admin.query(`UPDATE ${T("agent_run_publish_decisions")} SET status = 'run_ended', decided_at = now() WHERE run_id = $1`, [run.runId]);
  await admin.query(`UPDATE ${T("connector_instance_pending_call")} SET status = 'cancelled', args = NULL WHERE run_id = $1`, [run.runId]);
  await nextLeg(run);
};
/** The run failed, and a person set it back to start again. */
const setBack = async (run: Seeded) => {
  await store.transitionRunStatus(run.runId, "running", "failed", { error: "timed out" }, AUTHORITY);
  await store.transitionRunStatus(run.runId, "failed", "pending_input", { resetGeneration: 0 }, AUTHORITY);
};

describe.skipIf(!HAS_DB)("the stop the runtime reports for calls left to a person", () => {
  it("is recorded in one piece: the run waits, and its decision names exactly the calls that wait after the step", async () => {
    const run = await seedRun();
    await producedJustNow(run);
    const ids = [await leaveCall(run, { n: 1 }), await leaveCall(run, { n: 2 })];
    await leaveCall(run, { stepId: "other_step" });
    // Three more calls of the same step: one that was answered, one of an attempt before a retry, one of another attempt.
    for (const [n, set] of [[3, "status = 'executed', args = NULL"], [4, "run_generation = run_generation - 1"], [5, "run_attempt_id = 'another'"]] as const) {
      await admin.query(`UPDATE ${T("connector_instance_pending_call")} SET ${set} WHERE id = $1`, [await leaveCall(run, { n })]);
    }
    await recorded(run, {}, ids);
    // Nothing but the answer to that decision lets the run go on.
    await expect(gate.assertNoOpenPublishDecision(run.runId)).rejects.toMatchObject({ code: gate.PUBLISH_DECISION_REQUIRED });
  });

  // A row without a number is at leg 0, as migration core__0142 defines the column.
  it.each([[0, "0"], [undefined, "0"], [0, "NULL"], [undefined, "NULL"]] as const)("is recorded for the leg 0 of the run, when the dispatch names the leg %j and the row of the run says %s", async (leg, stored) => {
    const run = await seedRun();
    const id = await leaveCall(run);
    await setRun(run, `execution_leg = ${stored}`);
    await recorded(run, { leg }, [id]);
  });

  // The state the run is in when the report comes, by the acts that lead there. A retry gives the run another count of
  // retries, and a resume another leg.
  const STATES: Array<[string, (run: Seeded) => Promise<unknown>]> = [
    ["waits at this stop", waits],
    ["runs on after this stop was answered", answered],
    ["runs on after this stop, and another call waits", async (run) => { await answered(run); await leaveCall(run, { n: 2 }); }],
    ["waits at a later stop", waitsLater],
    ["runs on after a later stop was answered too", async (run) => { await waitsLater(run); await allowed(run); }],
    ["is in the next leg, with no stop recorded, and a call waits", async (run) => { await setRun(run, "execution_leg = 2"); await leaveCall(run); }],
    ["is in the next leg, and its stop ended unanswered", async (run) => { await inALaterLeg(run); await leaveCall(run, { n: 2 }); }],
    ["was set back by a retry and waits to start", (run) => setBack(run)],
    ["was set back by a retry and runs again", async (run) => {
      // At the same leg and with a call that waits: only the count of retries tells the report from one of this attempt.
      await setBack(run);
      run.retries = 1;
      await nextLeg(run);
      await setRun(run, "execution_leg = 1");
      await leaveCall(run);
    }],
    ["was deleted", (run) => admin.query(`DELETE FROM ${T("agent_runs")} WHERE id = $1`, [run.runId])],
    ["was stopped by a person", async (run) => { await leaveCall(run); await store.transitionRunStatus(run.runId, "running", "stopped", { completedAt: new Date() }, AUTHORITY); }],
    ["was stopped by the answer Do not allow", async (run) => { await waits(run); await gate.declinePublishDecision({ runId: run.runId, actorContext: PERSON }); }],
    ["has completed", async (run) => { await leaveCall(run); await setRun(run, "status = 'completed', completed_at = now()"); }],
    ["waits at a pause of its author's", async (run) => { await leaveCall(run); await setRun(run, "status = 'pending_approval'"); }],
  ];
  const REPORTS: Array<[string, Stop]> = [
    ["the right one", {}], ["at another task", { task: "another-task" }], ["with an empty signature", { says: "h1:" }], ["signed with another key", { key: "another key" }],
    ["of another conversation", { context: "another-context" }], ["signed for another attempt", { attempt: "another-attempt" }], ["of a step no call waits after", { step: "a_step_without_calls" }],
  ];
  it.each(STATES.flatMap(([state, reach]) => REPORTS.map(([report, over]) => [state, report, reach, over] as const)))(
    "a report that comes late changes nothing and is no error. The run %s; the report is %s", async (_state, _report, reach, over) => {
      // With work that may need a review and without: a refused report would park the one and end the other.
      for (const review of [true, false]) {
        const run = await seedRun();
        if (review) await producedJustNow(run);
        const row = (await store.readAgentRunById(run.runId))!;
        await reach(run);
        const stood = await all(run);
        await stopAfterStep(run, { ...over, row, retries: 0, attempt: over.attempt ?? run.first });
        expect(await all(run)).toEqual(stood);
      }
    });
  it.each(REPORTS)("a report the run stands ready for is recorded only when it is the right one. The report is %s", async (report, over) => {
    const run = await seedRun();
    await producedJustNow(run);
    await leaveCall(run);
    if (report === "the right one" || report === "at another task") {
      await stopAfterStep(run, over);
      expect([(await runRow(run))?.status, (await decisionsOf(run)).map((row) => [row.status, row.gate_task_id])]).toEqual(["pending_approval", [["parked", over.task ?? taskOf(run)]]]);
    } else await refused(run, over, report === "of a step no call waits after" ? UNRECORDED : UNVERIFIED);
  });

  it("the drain of these tests is a real one: asked for a review of the same run, it does change what is stored", async () => {
    const run = await seedRun();
    await producedJustNow(run);
    const stood = await workOf(run);
    await hold.holdRunForProducedReview({ runId: run.runId, orgId: ORG, fromStatus: "running", stepResults: [], withheld: { status: "failed", error: "made up" }, attemptGeneration: 0 }, AUTHORITY);
    expect(drain).toHaveBeenCalledTimes(1);
    expect(await workOf(run)).not.toEqual(stood);
    drain.mockClear();
    vi.mocked(hold.holdRunForProducedReview).mockClear();
  });

  // Every value the stop writes, around the limit of the store it is written to and at the widest its source gives. The
  // run's source proof signs a step and a conversation of up to 512 characters; the runtime's task id is a UUID.
  const wide = (length: number) => "x".repeat(length);
  it.each<[string, Stop, refusal?: RegExp]>([
    ["the task: empty", { task: "" }, UNVERIFIED],
    ["the task: 256 characters", { task: wide(256) }],
    ["the task: 257 characters, as no runtime gives", { task: wide(257) }, UNRECORDED],
    ["the task: with a zero byte", { task: "task\0" }, UNRECORDED],
    ["the task: with a line feed", { task: "task\n1" }, UNVERIFIED],
    ["the step: with a line feed", { step: "step\n1" }, UNVERIFIED],
    ["the step: with a carriage return", { step: "step\r1" }, UNVERIFIED],
    ["the step: with half of a pair of surrogates", { step: "step\ud800" }, UNVERIFIED],
    ["the conversation: with a line feed", { context: "conversation\n1" }, UNVERIFIED],
    ["the conversation: 256 characters", { context: wide(256) }],
    ["the conversation: 257 characters", { context: wide(257) }],
    ["the conversation: 512 characters", { context: wide(512) }],
    ...[245, 246, 256, 257, 512].map((length): [string, Stop] => [`the step: ${length} characters`, { step: wide(length) }]),
    ["the step: 512 characters that JSON writes as six each", { step: "\u0001".repeat(512) }],
    ["the step: 512 characters of three bytes each", { step: "\u20ac".repeat(512) }],
    ["the step: with a zero byte", { step: "step\0" }, UNRECORDED],
    ["the signature: empty", { says: "h1:" }, UNVERIFIED],
    ["the signature: cut off at its form", { says: "h1" }, UNVERIFIED],
    ["the signature: no hexadecimal digits", { says: `h1:${"x".repeat(64)}` }, UNVERIFIED],
  ])("a value of the stop. %s", async (_name, over, refusal) => {
    const run = await seedRun(over.context);
    const callId = await leaveCall(run, over.step && !over.step.includes("\0") ? { stepId: over.step } : {});
    if (refusal) return refused(run, over, refusal);
    await stopAfterStep(run, over);
    const [task, context, step] = [over.task ?? taskOf(run), over.context ?? run.contextId, over.step ?? STEP];
    expect((await decisionsOf(run)).map((decision) => [decision.status, decision.node_id, decision.gate_task_id, decision.a2a_context_id, JSON.parse(decision.surfaced_values as string), decision.held_calls_leg]))
      .toEqual([["parked", decisionNode(step), task, null, { stepId: step, heldCallIds: [callId] }, 1]]);
    expect([(await runRow(run))?.status, (await callRow(callId))?.status, (await stopOf(run)).slice(0, 3)]).toEqual(["pending_approval", "pending", [task, task, context]]);
    expect(await a2a.resolveWayflowGateNodeClaim(run.runId, task)).toEqual(claimOf(run, over));
  });

  it.each([["with a short name", STEP], ["with a long name outside ASCII", "\u20ac".repeat(512)]] as const)("a stop behind a step %s names as many calls as its decision can hold; one more, and the run ends and its calls are closed", async (_name, step) => {
    for (const over of [false, true]) {
      const run = await seedRun();
      if (over) await producedJustNow(run);
      const first = await leaveCall(run, { stepId: step });
      // An id takes its own length, two quotes and a comma, and the last has no comma.
      const most = Math.floor((decisions.PUBLISH_DECISION_MAX_SURFACED_BYTES + 1 - Buffer.byteLength(JSON.stringify({ stepId: step, heldCallIds: [] }))) / (first.length + 3));
      await admin.query(`INSERT INTO ${T("connector_instance_pending_call")}
        SELECT (jsonb_populate_record(c, jsonb_build_object('id', 'cipc_' || md5(c.run_id || n), 'args_hash', n::text))).* FROM ${T("connector_instance_pending_call")} c, generate_series(1, $2::int) n WHERE id = $1`, [first, over ? most : most - 1]);
      if (over) await refused(run, { step }, UNRECORDED);
      else {
        await stopAfterStep(run, { step });
        expect((await runRow(run))?.status).toBe("pending_approval");
        expect((JSON.parse((await decisionsOf(run))[0]!.surfaced_values as string) as { heldCallIds: string[] }).heldCallIds).toHaveLength(most);
      }
    }
  });

  // The author chooses the name of a step, never the form of its signature. A call of the step waits all the while.
  it.each([STEP, decisionNode(STEP), "h1", "cinatra_held_calls_gate__write"])("a pause at a step its author called %s is no stop, signed or not: the run waits at it, with no decision, and the end of its leg is recorded", async (step) => {
    for (const says of [(run: Seeded) => signed(run, { step }, "g1"), () => `g1:${"0".repeat(64)}`, () => "g1:", () => ""]) {
      const run = await seedRun();
      const id = await leaveCall(run, { stepId: step });
      await stopAfterStep(run, { step, says: says(run) });
      expect(await runRow(run)).toEqual({ status: "pending_approval", error: null });
      expect([await decisionsOf(run), await gateTaskOf(run), endsOf(run), await legEndOf(run)]).toEqual([[], [taskOf(run), taskOf(run)], [], expect.any(Date)]);
      expect((await callRow(id))?.status).toBe("pending");
    }
  });

  it("an h1 signature is only good for its own form, step, task, conversation and attempt", async () => {
    for (const says of [
      (run: Seeded) => signed(run, {}, "g1").replace("g1:", "h1:"), (run: Seeded) => signed(run, { step: "other_step" }), (run: Seeded) => signed(run, { task: "another-task" }),
      (run: Seeded) => signed(run, { context: "another-context" }), (run: Seeded) => signed(run, { attempt: "another-attempt" }), (run: Seeded) => signed(run, { attempt: null }), (run: Seeded) => signed(run).slice(0, -1), (run: Seeded) => `${signed(run)}0`,
    ]) {
      const run = await seedRun();
      await leaveCall(run);
      await refused(run, { says: says(run) }, UNVERIFIED);
    }
  });

  // What a report names, against what was dispatched. The signature is the right one for what the report names, unless a
  // row says otherwise. The other run stands at the same step and has a call.
  type Of = { run: Seeded; other: Seeded };
  it.each<[string, (of: Of) => Stop, refusal?: RegExp]>([
    ["the conversation and the attempt: those of this dispatch", () => ({})],
    ["the conversation: that of another run", ({ other }) => ({ context: other.contextId }), UNVERIFIED],
    ["the conversation: another one than the signed one, which is right", () => ({ bent: (task) => { task.contextId = "ctx-of-no-run"; } }), UNVERIFIED],
    ["the conversation: missing, and the signed one is right", () => ({ bent: (task) => { delete task.contextId; } }), UNVERIFIED],
    ["the attempt: that of another run", ({ other }) => ({ attempt: other.attemptId }), UNVERIFIED],
    ["the attempt: the signature is over none", () => ({ attempt: null }), UNVERIFIED],
    ["the attempt: the dispatch named none", () => ({ sent: undefined }), UNVERIFIED],
    ["the attempt: the dispatch named an empty one, and it is signed", () => ({ sent: "", attempt: "" }), UNVERIFIED],
    ["the task: another one than the signed one", ({ other }) => ({ bent: (task) => { task.id = taskOf(other); } }), UNVERIFIED],
    ["the step: another one than the signed one", () => ({ bent: (task) => { claimIn(task).node = "other_step"; } }), UNVERIFIED],
  ])("a report is a stop only of the dispatch whose conversation and attempt it is signed for, with the task and the step that are signed. %s", async (_name, says, refusal) => {
    const [run, other] = [await seedRun(), await seedRun()];
    const id = await leaveCall(run);
    await leaveCall(other);
    const stood = await all(other);
    if (refusal) await refused(run, says({ run, other }), refusal);
    else {
      await stopAfterStep(run, says({ run, other }));
      expect([(await runRow(run))?.status, (await decisionsOf(run)).map((row) => JSON.parse(row.surfaced_values as string)), await stopOf(run)]).toEqual(["pending_approval", [{ stepId: STEP, heldCallIds: [id] }], [taskOf(run), taskOf(run), run.contextId, claimOf(run)]]);
    }
    expect(await all(other)).toEqual(stood);
    expect(await a2a.resolveWayflowGateNodeClaim(run.runId, taskOf(other))).toBeNull();
  });

  it.each<[string, (first: string) => Stop, stops?: true]>([
    ["signed for the first attempt", (first) => ({ attempt: first })],
    ["signed for no attempt", () => ({ attempt: null })],
    ["signed for the second attempt", () => ({}), true],
  ])("the answer to the second attempt of a run, in the conversation both attempts share, at the same step: %s", async (_name, says, stops) => {
    const run = await seedRun();
    await leaveCall(run);
    await setBack(run);
    run.retries = 1;
    await nextLeg(run);
    const id = await leaveCall(run);
    if (!stops) return refused(run, { leg: 2, ...says(run.first) }, UNVERIFIED);
    await recorded(run, { leg: 2 }, [id]);
    expect((await one(`SELECT reset_generation AS n FROM ${T("agent_runs")} WHERE id = $1`, [run.runId]))?.n).toBe(1);
    expect([(await runRow(run))?.status, (await decisionsOf(run)).map((row) => JSON.parse(row.surfaced_values as string)), await stopOf(run)])
      .toEqual(["pending_approval", [{ stepId: STEP, heldCallIds: [id] }], [taskOf(run), taskOf(run), run.contextId, claimOf(run)]]);
  });

  it.each([null, ""])("a report is no stop of a run whose record has no conversation (%j), with the conversation of its start, an empty one or none", async (none) => {
    for (const named of [{}, { context: "" }, { bent: (task: Report) => put(task, "contextId", null) }, { bent: (task: Report) => put(task, "contextId", undefined) }] as Stop[]) {
      const run = await seedRun();
      await leaveCall(run);
      await setRun(run, `a2a_context_id = ${none === null ? "NULL" : "''"}`);
      await refused(run, named, UNVERIFIED);
    }
  });

  // Every field of the report that a reading of it takes, each with every value that a loose reading (`||`, `??`, a test for
  // truth, a conversion to text) would mix up. What says h1 is recorded or refused: it is never an ordinary pause.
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
  const REFUSED: Array<[string, Bend]> = [
    ...rows("the step", [...LEFT_OUT, ...NO_TEXT, ["a list with its name", [STEP]]], (value) => both((task) => put(claimIn(task), "node", value), signedAs({ step: String(value) }))),
    ...rows("the id of the task", [...LEFT_OUT, ...NO_TEXT, ["a list with an id", ["task"]]], (value) => both((task) => put(task, "id", value), signedAs({ task: String(value) }))),
    ...rows("the state of the task", [...LEFT_OUT, ...NO_TEXT, ["completed", "completed"], ["working", "working"], ["in capitals", "INPUT-REQUIRED"], ["a list with it", ["input-required"]]], (value) => (task) => put(task.status, "state", value)),
    // Signed for the conversation that was sent: no value that differs from it is taken, and none that is left out.
    ...rows("the conversation", [...LEFT_OUT, ...NO_TEXT], (value) => (task) => put(task, "contextId", value)),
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
  it.each(REFUSED)("a report that says h1 is never an ordinary pause. %s: it is refused", async (_name, bent) => {
    const run = await seedRun();
    await leaveCall(run);
    await refused(run, { bent }, UNVERIFIED);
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

  it.each([undefined, "", " ", "another key"])("a report that says h1 is never an ordinary pause. The key here is %j: it is refused", async (key) => {
    const [run, other] = [await seedRun(), await seedRun()];
    await leaveCall(run);
    await leaveCall(other);
    vi.stubEnv("CINATRA_CONTEXT_ATTEST_KEY", key);
    try {
      // Signed with the right key, and with the blank one where that is the key here.
      await refused(run, {}, UNVERIFIED);
      if (key?.trim() === "") await refused(other, { key }, UNVERIFIED);
    } finally {
      vi.stubEnv("CINATRA_CONTEXT_ATTEST_KEY", KEY);
    }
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
    expect([await runRow(run), await decisionsOf(run), (await callRow(id))?.status, endsOf(run)]).toEqual([{ status: "pending_approval", error: null }, [], "pending", []]);
  });

  /** The decision of a publishing step that has the name of the decision of a stop, answered. What it shows is its author's. */
  const published = async (run: Seeded, values: Record<string, unknown>, rows: Array<{ label: string; input: string }> | null) => {
    await decisions.insertParkedDecision({ orgId: ORG, runId: run.runId, nodeId: decisionNode(STEP), gateTaskId: `sent-${run.runId}`, a2aContextId: run.contextId,
      surfacedValues: values, declaredRows: rows, attemptGeneration: 0 });
    await admin.query(`UPDATE ${T("agent_run_publish_decisions")} SET status = 'released', decided_by = $2, decided_at = now() WHERE run_id = $1`, [run.runId, USER]);
  };
  it.each<[string, Record<string, unknown>, Array<{ label: string; input: string }> | null]>([
    ["shows a later leg", { leg: 99 }, [{ label: "Leg", input: "leg" }]], ["holds a later leg and calls, with no rows recorded", { leg: 99, heldCallIds: ["made-up"] }, null],
  ])("a publishing decision that %s is no stop: the report after it is recorded, and a wrong one is refused", async (_name, values, rows) => {
    const [run, wrong] = [await seedRun(), await seedRun()];
    const id = await leaveCall(run);
    await leaveCall(wrong);
    await published(run, values, rows);
    await published(wrong, values, rows);
    await recorded(run, {}, [id]);
    expect((await decisionsOf(run)).map((row) => [row.status, JSON.parse(row.surfaced_values as string), row.held_calls_leg])).toEqual([["released", values, null], ["parked", { stepId: STEP, heldCallIds: [id] }, 1]]);
    await refused(wrong, { says: "h1:" }, UNVERIFIED);
  });

  it("the answer to a resume, which names no count of retries, records the stop as the answer to a first dispatch does", async () => {
    const run = await seedRun();
    const id = await leaveCall(run);
    await recorded(run, { resumed: true }, [id]);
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

  /** What is stored of the finished steps of the run. */
  const outputsOf = async (run: Seeded) => (await admin.query(`SELECT node_id, org_id, inputs_json, ambiguous FROM ${T("agent_run_step_snapshots")} WHERE run_id = $1 ORDER BY node_id`, [run.runId])).rows as Array<Record<string, unknown>>;
  const RECEIPT = { node_id: "cinatra:segment-receipt", org_id: ORG, inputs_json: expect.stringContaining("file_image"), ambiguous: false };
  const STORED = [RECEIPT, { node_id: "write", org_id: ORG, inputs_json: '{"topic":"made up"}', ambiguous: false }];
  it.each<[string, Stop, string, (run: Seeded) => Promise<unknown>]>([
    ["is recorded", {}, "pending_approval", async () => {}],
    ["cannot be verified and ends the run", { says: "h1:" }, "failed", async () => {}],
    ["comes after a person has stopped the run", {}, "stopped", (run) => setRun(run, "status = 'stopped'")],
  ])("what the finished steps handed over is stored when the stop %s", async (_what, over, status, before) => {
    const run = await seedRun();
    await leaveCall(run);
    await before(run);
    await stopAfterStep(run, { ...over, made: "made up" });
    expect([(await runRow(run))!.status, await outputsOf(run)]).toEqual([status, STORED]);
  });
  it("what the finished steps handed over is stored when neither the stop nor the end of the run can be written, and the later try records the stop", async () => {
    const run = await seedRun();
    await leaveCall(run);
    const broken = vi.spyOn(seam, "guardedRunWrite").mockRejectedValue(new Error("connection lost"));
    await expect(stopAfterStep(run, { made: "made up" })).rejects.toMatchObject({ name: "ProducedReviewHoldUnpersistedError" });
    broken.mockRestore();
    expect([(await runRow(run))!.status, await outputsOf(run)]).toEqual(["running", STORED]);
    await execution.runAgentBuilderExecutionJob(JSON.parse(JSON.stringify(vi.mocked(jobs.enqueueBackgroundJob).mock.calls.at(-1)![1])), "job-6469-outputs");
    expect([(await runRow(run))!.status, await outputsOf(run)]).toEqual(["pending_approval", STORED]);
  });
  it("the stop is recorded also when what the finished steps handed over cannot be stored", async () => {
    const run = await seedRun();
    const id = await leaveCall(run);
    const broken = vi.spyOn(decisions, "stopMayStoreOutputsInTx").mockRejectedValue(new Error("connection lost"));
    await recorded(run, { made: "made up" }, [id]);
    expect(broken).toHaveBeenCalledTimes(2);
  });
  it.each<[string, (run: Seeded) => Promise<unknown>]>([
    ["the run waits at its stop", waits],
    ["the calls of its stop were allowed", answered],
    ["the run waits at a later stop", waitsLater],
    ["the run is in a later leg", nextLeg],
    ["the run is in a later leg after its stop", inALaterLeg],
    ["a retry has set the run back", setBack],
    ["a retry has set the run back and it runs in a leg of the same number", async (run) => { await setBack(run); await setRun(run, "status = 'running', execution_leg = 1"); }],
  ])("a late report stores nothing of what it brings when %s", async (_what, goOn) => {
    const run = await seedRun();
    const first = { ...run };
    await stopAfterStep(run, { leg: 7, made: "made up" }); // the report of another leg
    expect(await outputsOf(run)).toEqual([]);
    await goOn(run);
    const stood = await all(run);
    await stopAfterStep({ ...run, attemptId: first.attemptId }, { leg: 1, made: "changed" });
    expect(withoutLatestTask(await all(run))).toEqual(withoutLatestTask(stood));
  });
  it.each<[string, string, string]>([
    ["a retry", "reset_generation = 1", "running"],
    ["a later leg", "execution_leg = 2", "running"],
  ])("%s that is being written while the outputs are stored: none of them is", async (_what, set, status) => {
    const run = await seedRun();
    await leaveCall(run);
    await whileTheRunIsLocked(run, "UPDATE", [() => stopAfterStep(run, { made: "made up" })], async (holder) => {
      await holder.query(`UPDATE ${T("agent_runs")} SET ${set} WHERE id = $1`, [run.runId]);
    });
    expect([(await runRow(run))!.status, await outputsOf(run), await decisionsOf(run)]).toEqual([status, [], []]);
  });
  it("a stop that another report is writing while the outputs are stored: they stay as that one stored them", async () => {
    const run = await seedRun();
    await leaveCall(run);
    await stopAfterStep(run, { made: "made up" });
    const table = T("agent_run_publish_decisions");
    const { row } = (await one(`DELETE FROM ${table} d WHERE run_id = $1 RETURNING to_jsonb(d) AS row`, [run.runId]))!;
    await setRun(run, "status = 'running'");
    await whileTheRunIsLocked(run, "UPDATE", [() => stopAfterStep(run, { made: "changed" })], async (holder) => {
      await holder.query(`UPDATE ${T("agent_runs")} SET status = 'pending_approval' WHERE id = $1`, [run.runId]);
      await holder.query(`INSERT INTO ${table} SELECT (jsonb_populate_record(NULL::${table}, $1::jsonb)).*`, [JSON.stringify(row)]);
    });
    expect([await outputsOf(run), (await decisionsOf(run)).length]).toEqual([STORED, 1]);
  });

  it("names the conversation of its report on its row, also when another answer named another one since the dispatch", async () => {
    const run = await seedRun();
    await leaveCall(run);
    let named: unknown;
    atTheMove(async (move) => { await setRun(run, "a2a_context_id = 'another-context'"); named = (await stopOf(run))[2]; return move(); });
    await stopAfterStep(run);
    expect(named).toBe("another-context");
    expect((await stopOf(run))[2]).toBe(run.contextId);
  });

  /**
   * Starts `reports` while another session holds the run row by `lock`, waits until Postgres shows each of them waiting for
   * that session, does `before` in it and commits. The move of the stop is the first write of a report.
   * Counted are only the connections the reports took. Test files that run beside this one can wait behind a report too: a
   * schema with foreign keys to `public.organization` is set up or dropped under a lock on that table, which a report reads.
   */
  async function whileTheRunIsLocked(run: Seeded, lock: "UPDATE" | "SHARE", reports: Array<() => Promise<void>>, before: (holder: Client) => Promise<void> = async () => {}, whileTheyWait: (holder: Client, own: number[]) => Promise<void> = async () => {}) {
    const holder = new Client({ connectionString: DB_URL });
    await holder.connect();
    const own = new Set<number>();
    const taken = (connection: unknown) => void own.add((connection as { processID: number }).processID);
    try {
      await holder.query("BEGIN");
      await holder.query(`SELECT id FROM ${T("agent_runs")} WHERE id = $1 AND status = 'running' FOR ${lock}`, [run.runId]);
      await before(holder);
      dbMod.agentBuilderPool.on("acquire", taken);
      const running = Promise.all(reports.map((report) => report()));
      const { pid } = (await holder.query("SELECT pg_backend_pid() AS pid")).rows[0] as { pid: number };
      // A report that brings outputs writes those before its move: it waits for the same row there.
      // The second waiter queues behind the first one, so the sessions are followed along the chain of blockers.
      await vi.waitFor(async () => {
        const { rows } = await admin.query(
          `WITH RECURSIVE waiting AS (
             SELECT pid FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND $1 = ANY(pg_blocking_pids(pid))
             UNION SELECT a.pid FROM pg_stat_activity a JOIN waiting w ON w.pid = ANY(pg_blocking_pids(a.pid)) WHERE a.wait_event_type = 'Lock')
           SELECT pid FROM waiting WHERE pid = ANY($2)`, [pid, [...own]]);
        expect(rows).toHaveLength(reports.length);
      }, { timeout: 20_000, interval: 20 });
      await whileTheyWait(holder, [...own]);
      await holder.query("COMMIT");
      await running;
    } finally {
      dbMod.agentBuilderPool.off("acquire", taken);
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

  it("stops once when two reports of its stop are at the move at the same time, also while two sessions of others wait behind the same lock", async () => {
    const run = await seedRun();
    const id = await leaveCall(run);
    const others = [new Client({ connectionString: DB_URL }), new Client({ connectionString: DB_URL })];
    const waiting = async (pids: number[]) => (await admin.query("SELECT pid FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND pid = ANY($1)", [pids])).rows;
    let theirs: Promise<unknown> | undefined;
    try {
      await Promise.all(others.map((other) => other.connect()));
      const pids = await Promise.all(others.map(async (other) => (await other.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number));
      await whileTheRunIsLocked(run, "UPDATE", [() => stopAfterStep(run), () => stopAfterStep(run)], async () => {
        theirs = Promise.all(others.map((other) => other.query(`SELECT id FROM ${T("agent_runs")} WHERE id = $1 FOR UPDATE`, [run.runId])));
        await vi.waitFor(async () => expect(await waiting(pids)).toHaveLength(2), { timeout: 20_000, interval: 20 });
      }, async (_holder, own) => expect(await waiting(own), "both reports wait, not only the others").toHaveLength(2));
      await theirs;
    } finally {
      await Promise.all(others.map((other) => other.end()));
    }
    expect(await runRow(run)).toMatchObject({ status: "pending_approval", error: null });
    expect((await decisionsOf(run)).map((row) => [row.status, row.surfaced_values, row.held_calls_leg])).toEqual([["parked", JSON.stringify({ stepId: STEP, heldCallIds: [id] }), 1]]);
  });

  // The report has begun and stands right before its move; then another one is recorded, a person acts or a retry sets the run back.
  it.each(STATES.flatMap(([state, reach]) => (["moves", "breaks"] as const).map((then) => [state, then, reach] as const)))(
    "a report changes nothing and is no error when, right before its move, the run %s. The report then %s", async (_state, then, reach) => {
      const run = await seedRun();
      await producedJustNow(run);
      let stood: unknown;
      atTheMove(async (move) => {
        await reach(run);
        stood = await all(run);
        if (then === "breaks") throw new Error("connection lost");
        return move();
      });
      await stopAfterStep(run);
      expect(stood).toBeDefined();
      expect(await all(run)).toEqual(stood);
    });

  it("a late report changes nothing and is no error, also when the connection is lost as its move is rolled back", async () => {
    const run = await seedRun();
    await producedJustNow(run);
    await answered(run);
    const stood = await all(run);
    atTheMove((move) => move().catch(() => { throw new Error("connection lost"); }));
    await stopAfterStep(run);
    expect(await all(run)).toEqual(stood);
  });

  it("a report that is refused and late changes nothing, also when it cannot be read at first that it is late", async () => {
    const run = await seedRun();
    await producedJustNow(run);
    await answered(run);
    await setRun(run, "execution_leg = 1");
    const row = (await store.readAgentRunById(run.runId))!;
    const stood = await all(run);
    vi.spyOn(decisions, "reportComesAfterStop").mockRejectedValueOnce(new Error("connection lost"));
    await stopAfterStep(run, { says: "h1:", row });
    expect(await all(run)).toEqual(stood);
  });

  /** Each place the stop is written at breaks for this run until the returned function is called. */
  const trigger = async (run: Seeded, at: string) => {
    await admin.query(`CREATE FUNCTION ${T("refuse_6469")}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused by the test'; END $$`);
    await admin.query(`CREATE ${at.replaceAll("RUN", `'${run.runId}'`)} EXECUTE FUNCTION ${T("refuse_6469")}()`);
    return async () => void await admin.query(`DROP FUNCTION ${T("refuse_6469")}() CASCADE`);
  };
  const keyBreaks = (key: "rememberLatestWayflowGateTask" | "rememberWayflowGateNodeClaim") => async () => {
    const write = vi.spyOn(a2a, key).mockRejectedValue(new Error("redis is down"));
    return async () => void write.mockRestore();
  };
  const WRITES: Array<[string, (run: Seeded) => Promise<() => Promise<void>>]> = [
    ["the latest-task key", keyBreaks("rememberLatestWayflowGateTask")],
    ["the key of its claim", keyBreaks("rememberWayflowGateNodeClaim")],
    ["its decision", (run) => trigger(run, `TRIGGER refuse_6469 BEFORE INSERT ON ${T("agent_run_publish_decisions")} FOR EACH ROW WHEN (NEW.run_id = RUN)`)],
    ["its conversation", (run) => trigger(run, `TRIGGER refuse_6469 BEFORE UPDATE ON ${T("agent_runs")} FOR EACH ROW WHEN (NEW.id = RUN AND NEW.a2a_context_id IS DISTINCT FROM OLD.a2a_context_id)`)],
    ["the move of the run", (run) => trigger(run, `TRIGGER refuse_6469 BEFORE UPDATE ON ${T("agent_runs")} FOR EACH ROW WHEN (NEW.id = RUN AND NEW.status = 'pending_approval' AND NEW.a2a_task_id IS NOT NULL)`)],
    ["its commit", (run) => trigger(run, `CONSTRAINT TRIGGER refuse_6469 AFTER INSERT ON ${T("agent_run_publish_decisions")} DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.run_id = RUN)`)],
  ];
  it.each(WRITES)("a stop is recorded when %s cannot be written at first", async (_name, breaks) => {
    const run = await seedRun();
    await producedJustNow(run);
    const id = await leaveCall(run);
    const read = await renamed(run);
    const repair = await breaks(run);
    const repaired: Array<Promise<void>> = [];
    vi.spyOn(console, "warn").mockImplementation((text: unknown) => { if (String(text).includes("could not be written, attempt 1")) repaired.push(repair()); });
    await recorded(run, read, [id]);
    expect(repaired).toHaveLength(1);
    await repaired[0];
  });
  it.each(WRITES.flatMap(([name, breaks]) => [false, true].map((review) => [name, review, breaks] as const)))(
    "a run ends as failed when %s of its stop cannot be written at all. Its work may need a review: %s", async (name, review, breaks) => {
      const run = await seedRun();
      if (review) await producedJustNow(run);
      await leaveCall(run);
      const read = await renamed(run);
      const repair = await breaks(run);
      try {
        await refused(run, read, UNRECORDED, { keysStay: name === "its commit" });
      } finally {
        await repair();
      }
    });

  it.each(["rememberLatestWayflowGateTask", "rememberWayflowGateNodeClaim"] as const)("a run ends as failed while Redis is connected and does not answer the write of %s", async (key) => {
    const run = await seedRun();
    await leaveCall(run);
    const write = a2a[key] as (...args: unknown[]) => Promise<void>;
    vi.spyOn(a2a, key).mockImplementation(async (...args: unknown[]) => {
      await redis.call("CLIENT", "PAUSE", "60000", "WRITE");
      return write(...args);
    });
    const now = async () => (await runRow(run))?.status;
    await refused(run, {}, UNRECORDED, { report: async () => {
      let report: Promise<void>;
      try {
        report = stopAfterStep(run);
        await vi.waitFor(async () => expect(await now()).toBe("failed"), { timeout: 20_000, interval: 100 });
      } finally {
        await redis.call("CLIENT", "UNPAUSE");
      }
      await report;
    }, keysStay: true });
  }, 30_000);

  /** The moves of a run that `breaks` names are not made. */
  const movesBreak = (breaks: (to: string, parks: boolean) => boolean) => {
    const { transitionRunStatus } = transition;
    return vi.spyOn(transition, "transitionRunStatus").mockImplementation((...args) =>
      breaks(args[2], args[3] !== undefined && "producedReviewPark" in args[3]) ? Promise.reject(new Error("connection lost")) : transitionRunStatus(...args));
  };
  it("a run whose end cannot be written at once waits for the release of produced reviews, which ends it", async () => {
    const run = await seedRun();
    const id = await leaveCall(run);
    const broken = movesBreak((to) => to === "failed");
    await stopAfterStep(run, { says: "h1:" });
    broken.mockRestore();
    expect([(await runRow(run))?.status, (await callRow(id))?.status, await decisionsOf(run), endsOf(run)]).toEqual(["pending_approval", "pending", [], []]);
    expect(await hold.listReleasableHeldRuns()).toContainEqual({ runId: run.runId, orgId: ORG });
    expect(await hold.releaseHeldRun(run.runId, AUTHORITY)).toEqual({ released: true, terminal: "failed" });
    expect([await runRow(run), await callRow(id), endsOf(run)]).toEqual([{ status: "failed", error: expect.stringMatching(UNVERIFIED) }, { status: "cancelled", args: null }, ["RUN_ERROR"]]);
  });
  /** Neither the stop nor the end of the run can be written. Returned is the job the queue was given. */
  const unwritten = async (run: Seeded, over: Stop = {}, report = () => stopAfterStep(run, over)) => {
    const stood = await all(run);
    const broken = movesBreak(() => true);
    await expect(report()).rejects.toMatchObject({ name: "ProducedReviewHoldUnpersistedError", delivered: true, cause: { name: "StopNotRecordedError" } });
    broken.mockRestore();
    expect(await all(run)).toEqual({ ...stood, jobs: stood.jobs + 1 });
    return JSON.parse(JSON.stringify(vi.mocked(jobs.enqueueBackgroundJob).mock.calls.at(-1)![1])) as { runId: string; producedReviewHoldPark: number; producedReviewHoldChain: string; producedReviewHold: unknown };
  };
  const later = (job: { runId: string }) => execution.runAgentBuilderExecutionJob(job, "job-6469-later");
  it("the run stands as it was when neither its stop nor its end can be written, and a later try records the stop", async () => {
    const run = await seedRun();
    await producedJustNow(run);
    const id = await leaveCall(run);
    const read = await renamed(run);
    const job = await unwritten(run, read);
    await recorded(run, read, [id], () => later(job));
  });
  it("the later try ends the run as failed when its stop still cannot be written, and another one follows when its end cannot be either", async () => {
    const run = await seedRun();
    const id = await leaveCall(run);
    const first = await unwritten(run);
    const second = await unwritten(run, {}, () => later(first));
    const broken = movesBreak((to) => to === "pending_approval");
    await later(second);
    broken.mockRestore();
    expect([await runRow(run), await callRow(id), endsOf(run)]).toEqual([{ status: "failed", error: expect.stringMatching(UNRECORDED) }, { status: "cancelled", args: null }, ["RUN_ERROR"]]);
  });
  it("a second later try follows the first in the same chain, and records the stop", async () => {
    const run = await seedRun();
    const id = await leaveCall(run);
    const first = await unwritten(run);
    const second = await unwritten(run, {}, () => later(first));
    expect([first, second].map((job) => [job.producedReviewHoldPark, job.producedReviewHoldChain])).toEqual([[1, first.producedReviewHoldChain], [2, first.producedReviewHoldChain]]);
    expect(second.producedReviewHold).toEqual(first.producedReviewHold);
    await recorded(run, {}, [id], () => later(second));
  });
  it("the later try of a stop whose claim is not verified carries nothing of the report and ends the run as failed", async () => {
    const run = await seedRun();
    await leaveCall(run);
    const job = await unwritten(run, { says: "h1:" });
    expect(job.producedReviewHold).toEqual({ withheld: { status: "failed" }, attempt: { executionAttemptId: run.attemptId }, stop: { report: null, attemptGeneration: 0, leg: 1, written: [] } });
    await refused(run, {}, UNVERIFIED, { report: () => later(job) });
  });
  it.each<[string, (run: Seeded) => Promise<unknown>]>([
    ["it was stopped and resumed", nextLeg],
    ["its stop was recorded and the calls were allowed", answered],
    ["another report recorded its stop", waits],
    ["a retry set it back", setBack],
    ["a retry set it back and it runs again in a leg of the same number", async (run) => { await setBack(run); await setRun(run, "status = 'running', execution_leg = 1"); await leaveCall({ ...run, retries: 1 }, { n: 2 }); }],
  ])("the later try changes nothing when %s meanwhile", async (_what, goOn) => {
    const run = await seedRun();
    await leaveCall(run);
    const job = await unwritten(run);
    await goOn(run);
    const stood = await all(run);
    await later(job);
    expect(await all(run)).toEqual(stood);
  });

  /** The writes of the run are made one after the other as `outcomes` says: made, refused, taken back at their end, or made without the writer learning it. */
  const writesEnd = (...outcomes: Array<"made" | "refused" | "taken back" | "made, and not confirmed">) => {
    const { guardedRunWrite } = seam;
    const left = [...outcomes];
    return vi.spyOn(seam, "guardedRunWrite").mockImplementation(async (...args) => {
      const outcome = left.shift();
      if (outcome === "refused") throw new Error("connection lost");
      if (outcome === "taken back") return guardedRunWrite(args[0], args[1], async (tx) => { await args[2](tx); throw new Error("connection lost"); });
      const result = await guardedRunWrite(...args);
      if (outcome === "made, and not confirmed") throw new Error("connection lost");
      return result;
    });
  };
  it.each([
    ["the first write", ["made, and not confirmed"]],
    ["the last write", ["refused", "refused", "made, and not confirmed"]],
  ] as const)("the wait is told once when the stop is recorded and %s is not confirmed", async (_what, outcomes) => {
    const run = await seedRun();
    const id = await leaveCall(run);
    writesEnd(...outcomes);
    await recorded(run, {}, [id]);
  });
  it("the wait is told once by a second later try when the stop is recorded and nothing can be read until then", async () => {
    const run = await seedRun();
    const id = await leaveCall(run);
    await recorded(run, {}, [id], async () => {
      writesEnd("made, and not confirmed");
      const read = vi.spyOn(decisions, "stopStandsRecorded").mockRejectedValue(new Error("connection lost"));
      await expect(stopAfterStep(run)).rejects.toMatchObject({ name: "ProducedReviewHoldUnpersistedError" });
      read.mockRestore();
      expect(waitsTold(run)).toEqual([]);
      const job = JSON.parse(JSON.stringify(vi.mocked(jobs.enqueueBackgroundJob).mock.calls.at(-1)![1]));
      vi.mocked(jobs.enqueueBackgroundJob).mockClear();
      const readAgain = vi.spyOn(decisions, "stopStandsRecorded").mockRejectedValue(new Error("connection lost"));
      await expect(later(job)).rejects.toMatchObject({ name: "ProducedReviewHoldUnpersistedError" });
      readAgain.mockRestore();
      expect(waitsTold(run)).toEqual([]);
      const second = JSON.parse(JSON.stringify(vi.mocked(jobs.enqueueBackgroundJob).mock.calls.at(-1)![1]));
      vi.mocked(jobs.enqueueBackgroundJob).mockClear();
      await later(second);
    });
  });
  it("the wait is told once when the stop is recorded, and the run is found waiting only where its end would be kept for a review", async () => {
    const run = await seedRun();
    const id = await leaveCall(run);
    await recorded(run, {}, [id], async () => {
      const writes = writesEnd("made, and not confirmed", "made", "made", "refused", "made");
      const read = vi.spyOn(decisions, "stopStandsRecorded").mockRejectedValueOnce(new Error("connection lost")).mockRejectedValueOnce(new Error("connection lost"));
      await stopAfterStep(run);
      expect([writes.mock.calls.length, read.mock.calls.length]).toEqual([5, 3]);
    });
  });
  it("a later try whose own writes were taken back tells nothing at the stop of another report", async () => {
    const run = await seedRun();
    await leaveCall(run);
    const writes = writesEnd("taken back", "taken back", "taken back", ...Array<"refused">(20).fill("refused"));
    await expect(stopAfterStep(run)).rejects.toMatchObject({ name: "ProducedReviewHoldUnpersistedError" });
    writes.mockRestore();
    const job = JSON.parse(JSON.stringify(vi.mocked(jobs.enqueueBackgroundJob).mock.calls.at(-1)![1]));
    expect(job.producedReviewHold.stop.written).toHaveLength(3);
    await stopAfterStep(run);
    expect(waitsTold(run)).toHaveLength(1);
    const read = vi.spyOn(decisions, "stopStandsRecorded");
    await later(job);
    expect([await Promise.all(read.mock.results.map((result) => result.value)), waitsTold(run).length]).toEqual([[null], 1]);
  });
  it("a stop of its own is told apart: the run waits at it, it is answered or left, or it was never recorded", async () => {
    const run = await seedRun();
    await waits(run);
    const ids = (await decisionsOf(run)).map((decision) => decision.id as string);
    const stands = (of = ids) => decisions.stopStandsRecorded(run.runId, of);
    expect([ids.length, await stands(), await stands(["another-decision"])]).toEqual([1, "waits", null]);
    await setRun(run, "status = 'running'");
    expect(await stands()).toBe("left");
    await setRun(run, "status = 'pending_approval'");
    await admin.query(`UPDATE ${T("agent_run_publish_decisions")} SET status = 'released', decided_by = $2, decided_at = now() WHERE run_id = $1`, [run.runId, USER]);
    expect(await stands()).toBe("left");
  });
  it.each<[string, string[], (run: Seeded) => Promise<unknown>, Stop]>([
    ["is recorded", ["recorded"], async () => {}, {}],
    ["cannot be verified", ["failed"], async () => {}, { says: "h1:" }],
    ["cannot be verified and the work of the run needs a review first", ["failed"], producedJustNow, { says: "h1:" }],
    ["was recorded by another report", ["late"], async (run) => { await stopAfterStep(run); }, {}],
  ])("the handler says what became of a stop that %s", async (_what, told, before, over) => {
    const run = await seedRun();
    await leaveCall(run);
    await before(run);
    const became: string[] = [];
    await stopAfterStep(run, { ...over, became });
    expect(became).toEqual(told);
  });
  it.each<[string, (run: Seeded) => Promise<unknown>, string, string[]]>([
    ["the run ends as failed", async () => {}, "failed", ["RUN_ERROR"]],
    ["the run waits with its end for a review", producedJustNow, "pending_approval", []],
  ])("%s, and only the confirmation of that is lost: the handler says that it failed, and the log is told of an end once", async (_what, before, status, ends) => {
    const run = await seedRun();
    await leaveCall(run);
    await before(run);
    writesEnd(...(status === "failed" ? [] : ["made"] as const), "made, and not confirmed");
    const became: string[] = [];
    await stopAfterStep(run, { says: "h1:", became });
    expect([became, (await runRow(run))!.status, endsOf(run)]).toEqual([["failed"], status, ends]);
  });
  it.each<[string, (run: Seeded) => Promise<unknown>, number]>([
    ["another report records the stop before the second try: only that one tells it", stopAfterStep, 1],
    ["the calls are allowed before the second try: nobody waits any more", allowed, 0],
  ])("%s", async (_what, goOn, told) => {
    const run = await seedRun();
    await leaveCall(run);
    const writes = writesEnd(told ? "taken back" : "made, and not confirmed");
    const between: Array<Promise<unknown>> = [];
    vi.spyOn(console, "warn").mockImplementation((text: unknown) => { if (String(text).includes("could not be written, attempt 1")) between.push(goOn(run)); });
    const became: string[] = [];
    await stopAfterStep(run, { became });
    // A decision of its own that was answered meanwhile was recorded; one that was taken back never was.
    expect(became).toEqual([told ? "late" : "recorded"]);
    expect([between.length, writes.mock.calls.length > 1]).toEqual([1, true]);
    await between[0];
    expect(waitsTold(run)).toHaveLength(told);
  });

  it("in a later leg than its ended stop, the run stops for the calls of that leg, but not at the task of the old decision", async () => {
    const refusedOne = await seedRun();
    await inALaterLeg(refusedOne);
    await leaveCall(refusedOne, { n: 2 });
    await refused(refusedOne, { leg: 2 }, UNRECORDED);
    const run = await seedRun();
    await inALaterLeg(run);
    const id = await leaveCall(run, { n: 2 });
    await recorded(run, { leg: 2, task: `again-${run.runId}` }, [id]);
    expect((await decisionsOf(run)).map((decision) => [decision.status, decision.surfaced_values && JSON.parse(decision.surfaced_values as string), decision.held_calls_leg])).toContainEqual(["parked", { stepId: STEP, heldCallIds: [id] }, 2]);
    expect((await gateTaskOf(run))[0]).toBe(`again-${run.runId}`);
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

  it("ends as stopped on Do not allow: who, when and the note are kept, and its calls are cancelled and hold no arguments any more", async () => {
    const run = await seedRun();
    const ids = [await leaveCall(run, { n: 1 }), await leaveCall(run, { n: 2 })];
    await stopAfterStep(run);
    expect(await gate.declinePublishDecision({ runId: run.runId, note: "Not these.", actorContext: PERSON })).toEqual({ ok: true, runStopped: true });
    expect(await runRow(run)).toMatchObject({ status: "stopped" });
    expect((await decisionsOf(run))[0]).toMatchObject({ status: "declined", decided_by: USER, decided_at: expect.any(Date), decision_note: "Not these." });
    for (const id of ids) expect(await callRow(id)).toEqual({ status: "cancelled", args: null });
  });
});

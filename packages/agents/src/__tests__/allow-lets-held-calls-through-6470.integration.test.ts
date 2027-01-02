/**
 * cinatra#6470: "Allow" on a run that waits for a person's answer about held calls, against a real Postgres and Redis. The stop, the
 * decision, the pause claim and the calls' rows are the real ones. The flow runtime, the tool and the reading of the
 * person's rights are doubles.
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided. Run with a Redis of its own in REDIS_URL and:
 *   CINATRA_TEST_DB_URL=postgres://postgres:postgres@localhost:5634/postgres \
 *     pnpm --filter @cinatra-ai/agents test:integration allow-lets-held-calls-through-6470
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "pg";

import { CINATRA_PUBLISH_DECISION_MESSAGE_KEY as PUBLISH_KEY } from "@/lib/agent-run-token";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { endPublishDecisionSuite } from "./__fixtures__/publish-decision-suite-teardown";

type Sent = { contextId: string; parts: Array<{ text: string }>; metadata: Record<string, unknown> };
type HeldBy = { runId: string; attemptId: string; generation: number };
/** The flow runtime and the tool. `connect` fails before the run moves on, `send` is the answer to the message. */
const world = vi.hoisted(() => ({
  sent: [] as unknown[],
  connect: async (): Promise<void> => {},
  send: async (): Promise<unknown> => ({}),
  tool: async (_args: Record<string, unknown>): Promise<unknown> => ({}),
  registration: {} as Record<string, unknown>,
  running: async (_call: HeldBy): Promise<boolean> => false,
}));
vi.mock("../../../a2a/src/external-client", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  createExternalA2AClient: vi.fn(async () => {
    await world.connect();
    return { sendTask: async ({ message }: { message: Sent }) => { world.sent.push(message); return world.send(); } };
  }),
}));
vi.mock("../run-wait-notifier", async (orig) => ({
  ...(await orig<typeof import("../run-wait-notifier")>()),
  dispatchRunWaitTransition: vi.fn(async () => undefined),
}));
vi.mock("@/lib/auth-session", async (orig) => ({
  ...(await orig<typeof import("@/lib/auth-session")>()),
  resolveOrgRoleForUser: vi.fn(async () => "org_owner"),
}));
vi.mock("../auth-policy", async (orig) => ({
  ...(await orig<typeof import("../auth-policy")>()),
  enforceRunAccess: vi.fn(async () => undefined),
}));
vi.mock("../agent-run-serde", async (orig) => ({
  ...(await orig<typeof import("../agent-run-serde")>()),
  assertAgentRunDispatchAuthorized: vi.fn(async () => undefined),
}));
vi.mock("@/lib/run-held-call-frame", () => ({
  buildHeldRunCallFrame: async (row: { run: HeldBy }) => ((await world.running(row.run)) ? { runId: row.run.runId, orgId: "org-6470-allow", userId: "user-6470" } : null),
}));
// The door to the tool: it asks what the real one asks, then reaches the tool.
vi.mock("@/lib/extension-self-mcp", () => ({
  callHeldRunPrimitive: async (_name: string, args: Record<string, unknown>, asks: { changedSinceHold: (now: unknown) => string | null; frameNow: () => Promise<unknown> }) => {
    const code = asks.changedSinceHold({ owner: OWNER, ...world.registration }) ?? ((await asks.frameNow()) ? null : "run_frame_changed");
    return code ? { outcome: "refused", code } : { outcome: "answered", result: await world.tool(args) };
  },
}));

const TEST_SCHEMA = "cinatra_test_allow_held_calls_6470";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const PRIOR_SCHEMA = process.env.SUPABASE_SCHEMA;
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const T = (table: string) => `"${TEST_SCHEMA}"."${table}"`;
const [ORG, USER, PERSON_ID] = ["org-6470-allow", "user-6470", "person-6470"];
const AUTHORITY = { orgId: ORG, can: () => true } as never;
const PERSON = { actorType: "human", source: "ui", userId: PERSON_ID } as never;
const KEY = "attest-key-6470";
const STEP = "call_llm_bridge";
/** What the decision of a stop after the step is found under, computed here once more. */
const NODE = `held_calls:${createHash("sha256").update(STEP).digest("hex")}`;
const SOURCE = readFileSync(join(__dirname, "fixtures", "synthetic-gemini-agent.json"), "utf-8");
const OWNER = { kind: "extension-default", packageName: "@acme/made-up-connector", version: "1.2.0", name: "record_update" };
const REGISTRATION = { inputSchema: { type: "object" }, markings: { readOnlyHint: false }, declaredOutward: { subject: null } };

let calls: typeof import("@/lib/connector-instance-pending-call-store");
let executor: typeof import("@/lib/connector-instance-pending-call-executor");
let serde: typeof import("../agent-run-serde");
let store: typeof import("../store");
let decisions: typeof import("../publish-decision-store");
let gate: typeof import("../publish-decision-actions");
let execution: typeof import("../execution");
let dbMod: typeof import("../db");
let admin: Client;
let templateId: string;

type Waiting = { runId: string; contextId: string; attemptId: string; ids: string[] };
const one = async (text: string, values: unknown[]) => (await admin.query(text, values)).rows[0] as Record<string, unknown>;
const runStatus = async (run: Waiting) => (await one(`SELECT status FROM ${T("agent_runs")} WHERE id = $1`, [run.runId])).status;
const callRows = async (run: Waiting) =>
  (await admin.query(`SELECT status, args, decided_by, failure_code FROM ${T("connector_instance_pending_call")} WHERE run_id = $1 ORDER BY created_at, id`, [run.runId])).rows;
const statuses = async (run: Waiting) => (await callRows(run)).map((row) => row.status);
const decisionOf = (run: Waiting) => one(`SELECT * FROM ${T("agent_run_publish_decisions")} WHERE run_id = $1 AND node_id = $2`, [run.runId, NODE]);

/** A run that waits at the stop its AI step's two calls brought about. `before`: what happened in the run earlier. */
async function waitingRun(before: (run: Waiting) => Promise<unknown> = async () => {}): Promise<Waiting> {
  const run: Waiting = { runId: `run-${randomUUID()}`, contextId: `ctx-${randomUUID()}`, attemptId: `attempt-${randomUUID()}`, ids: [] };
  await admin.query(
    `INSERT INTO ${T("agent_runs")} (id, template_id, org_id, status, input_params, run_by, execution_attempt_id, a2a_context_id, execution_leg, package_version)
     VALUES ($1, $2, $3, 'running', '{}', $4, $5, $6, 1, '1.0.0')`, [run.runId, templateId, ORG, USER, run.attemptId, run.contextId]);
  await serde.bindRunStepToolPolicy({ orgId: ORG, runId: run.runId, executionAttemptId: run.attemptId,
    policy: serde.createRunStepToolPolicy({ contextId: run.contextId, rawSource: SOURCE }), authority: AUTHORITY });
  await before(run);
  for (const n of [1, 2]) {
    const parked = await calls.parkRunToolCall({ toolName: "record_update", args: { n }, owner: OWNER, userId: USER, ...REGISTRATION,
      visit: { orgId: ORG, runId: run.runId, generation: 0, attemptId: run.attemptId, stepId: STEP, stepCallId: "visit-1" } });
    if (parked.outcome !== "parked") throw new Error(parked.outcome);
    run.ids.push(parked.id);
  }
  const taskId = `task-${run.runId}`;
  const signature = createHmac("sha256", KEY).update(`h1\n${run.contextId}\n${taskId}\n${STEP}\n${run.attemptId}`).digest("hex");
  await execution.handleFirstDispatchTaskState({
    runId: run.runId, authority: AUTHORITY, fromStatus: "running", leg: 1, attemptGeneration: 0, attemptId: run.attemptId,
    run: { ...(await store.readAgentRunById(run.runId))!, resetGeneration: 0 },
    task: { id: taskId, contextId: run.contextId, status: { state: "input-required", message: { parts: [] } }, metadata: {},
      history: [{ role: "agent", parts: [], metadata: { cinatra_gate_node: { node: STEP, attestation: `h1:${signature}` } } }] } as never,
  });
  expect(await runStatus(run)).toBe("pending_approval");
  return run;
}
const allow = (run: Waiting, heldCallIds: readonly string[] | undefined = run.ids) =>
  gate.approvePublishDecision({ runId: run.runId, actorContext: PERSON, heldCallIds });
const decline = (run: Waiting) => gate.declinePublishDecision({ runId: run.runId, actorContext: PERSON });
/** The two other roads on which a person or a tool sends a waiting run on. */
const continueRun = async ({ runId }: Waiting) => (await import("../review-task-actions")).approveReviewTaskInternal(`wayflow-task-${runId}`, USER, { userResponse: "Go on." });
const resumeTool = async ({ runId }: Waiting) => (await import("../mcp/handlers")).createAgentBuilderPrimitiveHandlers().agent_run_resume({
  primitiveName: "agent_run_resume", input: { runId, userResponse: "Go on." }, actor: { actorType: "user", source: "mcp", userId: USER }, mode: "deterministic" } as never);
const NOT_SHOWN = { ok: false, code: "publish_decision_items_not_shown", message: expect.any(String) };

/** A gate the test opens by hand: `reached` resolves when somebody stands at it. */
function door() {
  let open = () => {}, arrive = () => {};
  const opened = new Promise<void>((resolve) => { open = resolve; });
  const reached = new Promise<void>((resolve) => { arrive = resolve; });
  return { reached, open, pass: async () => { arrive(); await opened; } };
}
const reachedWith = (tool: ReturnType<typeof vi.fn>) => tool.mock.calls.map(([args]) => args);
let tool: ReturnType<typeof vi.fn>;
const lastText = () => JSON.parse((world.sent.at(-1) as Sent).parts[0]!.text);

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
  executor = await import("@/lib/connector-instance-pending-call-executor");
  serde = await import("../agent-run-serde");
  store = await import("../store");
  decisions = await import("../publish-decision-store");
  gate = await import("../publish-decision-actions");
  execution = await import("../execution");
  dbMod = await import("../db");
  templateId = `tpl-${randomUUID()}`;
  await admin.query(
    `INSERT INTO ${T("agent_templates")} (id, org_id, owner_level, owner_id, name, source_nl, compiled_plan, input_schema, approval_policy, package_name, package_version, source_type, has_artifact_bindings)
     VALUES ($1, $2, 'organization', $2, 'seed', 'seed', '[]', '{}', '{}', '@acme/made-up-agent', '1.0.0', 'internal', false)`, [templateId, ORG]);
}, 120_000);

beforeEach(() => {
  world.sent = [];
  world.connect = async () => {};
  world.send = async () => { const { contextId } = world.sent.at(-1) as Sent; return { id: `task-${randomUUID()}`, contextId, status: { state: "completed" }, history: [], artifacts: [] }; };
  world.registration = REGISTRATION;
  // As the real one asks: the run runs, under the attempt that made the call.
  world.running = async ({ runId, attemptId, generation }) => {
    const run = await one(`SELECT status, execution_attempt_id, reset_generation FROM ${T("agent_runs")} WHERE id = $1`, [runId]);
    return run.status === "running" && run.execution_attempt_id === attemptId && Number(run.reset_generation ?? 0) === generation;
  };
  tool = vi.fn(async ({ n }: { n: number }) => ({ updated: n }));
  world.tool = tool as never;
});

afterAll(async () => {
  if (!HAS_DB) return;
  vi.unstubAllEnvs();
  await endPublishDecisionSuite({
    pool: dbMod?.agentBuilderPool, admin, dropSchemaSql: `DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`, priorSchema: PRIOR_SCHEMA,
  });
});

describe.skipIf(!HAS_DB)("Allow on a stop for held calls", () => {
  it("lets each call through once with the held arguments, and the run goes on with the results", async () => {
    const run = await waitingRun();
    expect(await allow(run)).toEqual({ ok: true, resumed: true });
    expect(reachedWith(tool)).toEqual([{ n: 1 }, { n: 2 }]);
    expect(world.sent).toHaveLength(1);
    expect((world.sent[0] as Sent).contextId).toBe(run.contextId);
    expect(lastText()).toEqual({ heldCalls: [
      { call: run.ids[0], tool: "record_update", outcome: "carried_out", result: { updated: 1 } },
      { call: run.ids[1], tool: "record_update", outcome: "carried_out", result: { updated: 2 } }] });
    expect(await runStatus(run)).toBe("completed");
    const row = { status: "executed", args: null, decided_by: PERSON_ID, failure_code: null };
    expect(await callRows(run)).toEqual([row, row]);
    expect(await decisionOf(run)).toMatchObject({ status: "released", decided_by: PERSON_ID, decided_at: expect.any(Date), release_basis: null });
  });

  it.each<[string, (ids: string[]) => string[] | undefined]>([
    ["no call", () => undefined],
    ["an empty list", () => []],
    ["one of the two", (ids) => [ids[0]!]],
    ["one of the two, twice", (ids) => [ids[0]!, ids[0]!]],
    ["one of the two and another call", (ids) => [ids[0]!, "cipc_another"]],
    ["the two and one more", (ids) => [...ids, "cipc_another"]],
  ])("is refused when the answer names %s: nothing goes through and the run waits on", async (_name, named) => {
    const run = await waitingRun();
    expect(await gate.approvePublishDecision({ runId: run.runId, actorContext: PERSON, heldCallIds: named(run.ids) })).toEqual(NOT_SHOWN);
    expect([await runStatus(run), (await decisionOf(run)).status, await statuses(run)]).toEqual(["pending_approval", "parked", ["pending", "pending"]]);
    expect([reachedWith(tool), world.sent]).toEqual([[], []]);
    // The right answer still works after it.
    expect(await allow(run, [...run.ids].reverse())).toEqual({ ok: true, resumed: true });
    expect(reachedWith(tool)).toEqual([{ n: 1 }, { n: 2 }]);
  });

  it("does nothing a second time, neither while the first Allow is at a tool nor after it", async () => {
    const run = await waitingRun();
    const at = door();
    tool.mockImplementationOnce(async () => { await at.pass(); return "first"; });
    const first = allow(run);
    await at.reached;
    expect(await allow(run)).toEqual({ ok: true, resumed: false });
    expect(await statuses(run)).toEqual(["executing", "pending"]);
    at.open();
    expect(await first).toEqual({ ok: true, resumed: true });
    expect(await allow(run)).toEqual({ ok: true, resumed: false });
    expect(await allow(run, [])).toEqual(NOT_SHOWN);
    expect(reachedWith(tool)).toEqual([{ n: 1 }, { n: 2 }]);
    expect(world.sent).toHaveLength(1);
  });

  it("lets each call through once for two Allows at the same time", async () => {
    const run = await waitingRun();
    const answers = await Promise.allSettled([allow(run), allow(run)]);
    expect(answers.filter((a) => a.status === "fulfilled" && a.value.ok && "resumed" in a.value && a.value.resumed)).toHaveLength(1);
    expect(reachedWith(tool)).toEqual([{ n: 1 }, { n: 2 }]);
    expect(world.sent).toHaveLength(1);
  });

  // Both answers wait for the decision's row, in the order given: the first in the queue decides, the other changes nothing.
  it.each(["allow", "decline"] as const)("and Do not allow at the same time, %s first: only that one counts", async (first) => {
    const run = await waitingRun();
    const { id } = await decisionOf(run);
    await admin.query("BEGIN");
    await admin.query(`SELECT 1 FROM ${T("agent_run_publish_decisions")} WHERE id = $1 FOR UPDATE`, [id]);
    const answers: Record<string, Promise<unknown>> = {};
    try {
      for (const [n, act] of (first === "allow" ? ["allow", "decline"] : ["decline", "allow"]).entries()) {
        answers[act] = act === "allow" ? allow(run) : decline(run);
        await waitingForDecision(n + 1);
      }
    } finally {
      await admin.query("COMMIT");
    }
    if (first === "allow") {
      expect(await answers.allow).toEqual({ ok: true, resumed: true });
      expect(await answers.decline).toMatchObject({ ok: false, code: "publish_decision_not_open", currentStatus: "released" });
      expect(reachedWith(tool)).toEqual([{ n: 1 }, { n: 2 }]);
      expect([await runStatus(run), await statuses(run), world.sent.length]).toEqual(["completed", ["executed", "executed"], 1]);
      return;
    }
    expect(await answers.allow).toMatchObject({ ok: false, code: "publish_decision_not_open", currentStatus: "declined" });
    expect(await answers.decline).toEqual({ ok: true, runStopped: expect.any(Boolean) });
    // While Allow holds the pause, the stop is left to the sweep.
    if (!((await answers.decline) as { runStopped: boolean }).runStopped) await gate.sweepPublishDecisions({ authorityFor: () => AUTHORITY });
    expect([await runStatus(run), await statuses(run), reachedWith(tool), world.sent]).toEqual(["stopped", ["cancelled", "cancelled"], [], []]);
  }, 40_000);

  it("lets no further call through and sends nothing when the run ends while the first is at its tool", async () => {
    const run = await waitingRun();
    const end = (to: "stopped" | "failed") => store.transitionRunStatus(run.runId, "running", to, { completedAt: new Date() }, AUTHORITY);
    let stopRefused: unknown;
    tool.mockImplementationOnce(async () => {
      stopRefused = await end("stopped").catch((err: { code?: string }) => err.code);
      await end("failed");
      return 1;
    });
    await expect(allow(run)).rejects.toMatchObject({ code: "publish_resume_failed" });
    // A person's stop is refused for as long as an answer is on its way into the run, as at every other gate.
    expect(stopRefused).toBe("pause_resume_in_flight");
    expect(reachedWith(tool)).toEqual([{ n: 1 }]);
    expect([await runStatus(run), await statuses(run), world.sent]).toEqual(["failed", ["executed", "cancelled"], []]);
  });

  it("tells a refused call as not carried out: its tool changed since the person was asked", async () => {
    const run = await waitingRun();
    world.registration = { ...REGISTRATION, markings: { readOnlyHint: true } };
    expect(await allow(run)).toEqual({ ok: true, resumed: true });
    expect(tool).not.toHaveBeenCalled();
    expect(lastText()).toEqual({ heldCalls: run.ids.map((call) => ({ call, tool: "record_update", outcome: "not_carried_out", reason: "tool_changed" })) });
  });

  const clock = performance.now.bind(performance);
  let ahead = 0;
  /** Each time, the clock jumps by the time limit of a release. */
  const passTheLimit = () => { ahead += executor.EXECUTE_TIMEOUT_MS; vi.spyOn(performance, "now").mockImplementation(() => clock() + ahead); };
  const UNKNOWN = { outcome: "unknown", note: expect.stringContaining("Do not make it again") };

  it("tells a call whose tool answered past the time limit as not known, and never sends it again", async () => {
    const run = await waitingRun();
    tool.mockImplementationOnce(async () => { passTheLimit(); return "late"; });
    expect(await allow(run)).toEqual({ ok: true, resumed: true });
    vi.restoreAllMocks();
    expect(lastText().heldCalls).toEqual([
      { call: run.ids[0], tool: "record_update", ...UNKNOWN },
      { call: run.ids[1], tool: "record_update", outcome: "carried_out", result: { updated: 2 } }]);
    expect(await allow(run)).toEqual({ ok: true, resumed: false });
    expect(reachedWith(tool).filter(({ n }) => n === 1)).toHaveLength(1);
    await vi.waitFor(async () => expect((await statuses(run))[0]).toBe("executed"));
  });

  it("tells a call as not known when the time limit passed before its tool, and closes it before the run hears so", async () => {
    const run = await waitingRun();
    const running = world.running;
    world.running = async (call) => { passTheLimit(); return running(call); };
    const send = world.send;
    let atTheMessage: unknown;
    world.send = async () => { atTheMessage = await statuses(run); return send(); };
    expect(await allow(run)).toEqual({ ok: true, resumed: true });
    vi.restoreAllMocks();
    expect(lastText()).toEqual({ heldCalls: run.ids.map((call) => ({ call, tool: "record_update", ...UNKNOWN })) });
    expect(await allow(run)).toEqual({ ok: true, resumed: false });
    expect([reachedWith(tool), atTheMessage]).toEqual([[], ["cancelled", "cancelled"]]);
  });

  it("lets the calls through on a second Allow when the first failed before the run moved on, and until then no other road sends the run on", async () => {
    const run = await waitingRun();
    world.connect = async () => { throw new Error("no runtime"); };
    await expect(allow(run)).rejects.toMatchObject({ code: "publish_resume_failed" });
    expect([await runStatus(run), (await decisionOf(run)).status, await statuses(run), reachedWith(tool)]).toEqual(["pending_approval", "released", ["pending", "pending"], []]);
    world.connect = async () => {};
    await expect(resumeTool(run)).resolves.toMatchObject({ code: "publish_decision_required" });
    await expect(continueRun(run)).rejects.toMatchObject({ code: "publish_decision_required" });
    expect([await runStatus(run), await statuses(run), world.sent]).toEqual(["pending_approval", ["pending", "pending"], []]);
    expect(await allow(run, [run.ids[0]!])).toEqual(NOT_SHOWN);
    expect(await allow(run)).toEqual({ ok: true, resumed: true });
    expect(reachedWith(tool)).toEqual([{ n: 1 }, { n: 2 }]);
  });

  it("does not let them through again when the message to the run fails after them", async () => {
    const run = await waitingRun();
    world.send = async () => { throw new Error("connection lost"); };
    await expect(allow(run)).rejects.toMatchObject({ code: "publish_resume_failed" });
    expect(await allow(run)).toEqual({ ok: true, resumed: false });
    expect(reachedWith(tool)).toEqual([{ n: 1 }, { n: 2 }]);
    // The message may have arrived, so the run goes on running; no road sends it a second one.
    expect([await runStatus(run), await statuses(run)]).toEqual(["running", ["executed", "executed"]]);
  });

  it("names no publish decision of its own: the run goes on under the publish a person allowed before, or under none", async () => {
    await allow(await waitingRun());
    expect((world.sent.at(-1) as Sent).metadata).not.toHaveProperty(PUBLISH_KEY);
    let published = "";
    const run = await waitingRun(async ({ runId, contextId }) => {
      const parked = await decisions.insertParkedDecision({ orgId: ORG, runId, nodeId: "publish", gateTaskId: `publish-${runId}`, a2aContextId: contextId, surfacedValues: {}, declaredRows: [] });
      published = parked.decision.id;
      await decisions.decide(published, { from: "parked", to: "released", actor: PERSON_ID });
    });
    expect(await allow(run)).toEqual({ ok: true, resumed: true });
    expect((world.sent.at(-1) as Sent).metadata[PUBLISH_KEY]).toBe(published);
  });
});

/** Waits until so many answers wait for the decision's row, which `admin` holds. */
async function waitingForDecision(count: number) {
  const watcher = new Client({ connectionString: DB_URL });
  await watcher.connect();
  try {
    await vi.waitFor(async () => {
      const { rows } = await watcher.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE 'update%agent_run_publish_decisions%' AND query LIKE $1`, [`%${TEST_SCHEMA}%`]);
      expect(rows[0].n).toBe(count);
    }, { timeout: 15_000, interval: 50 });
  } finally {
    await watcher.end();
  }
}

/**
 * cinatra#6469: a run that was stopped at a question, resumed and then answered: the runtime's answer to that message,
 * through the real handler and against a real Postgres: a task that failed ends the run, after the open review of what it filed; a task that completed or paused
 * completes or parks it; a late answer changes nothing.
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided. Run with:
 *   CINATRA_TEST_DB_URL=postgres://postgres:postgres@localhost:5634/postgres \
 *     pnpm --filter @cinatra-ai/agents test:integration resume-ends-after-review-6469
 */
import { randomUUID } from "node:crypto";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { endPublishDecisionSuite } from "./__fixtures__/publish-decision-suite-teardown";

const TEST_SCHEMA = "cinatra_test_resume_after_review_6469";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const PRIOR_SCHEMA = process.env.SUPABASE_SCHEMA;
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const T = (table: string) => `"${TEST_SCHEMA}"."${table}"`;
const ORG = "org-6469-resume";
const AUTHORITY = { orgId: ORG, can: () => true } as never;
const LEFT = "A step of this run left an action that waits for approval. The run ended, and the action was not carried out.";
const CHANGED = "The agent was changed while this run was waiting. Start the run again.";

const wire = vi.hoisted(() => ({ sendTask: vi.fn(), events: [] as string[] }));
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: async () => ({ user: { id: "user-6469" } }), isPlatformAdmin: () => false, resolveOrgRoleForUser: async () => "member",
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
// The real event log: a pause is parked only when its question can be read there.
vi.mock("@cinatra-ai/agent-ui-protocol/server", async (orig) => {
  const actual = await orig<typeof import("@cinatra-ai/agent-ui-protocol/server")>();
  return { ...actual, publishAgUiEvent: async (...args: Parameters<typeof actual.publishAgUiEvent>) => {
    const { type, status, message } = args[1] as { type: string; status?: string; message?: string };
    wire.events.push([type, type === "RUN_FINISHED" && status, type === "RUN_ERROR" && message].filter(Boolean).join(" "));
    return actual.publishAgUiEvent(...args);
  } };
});
vi.mock("../wayflow-url", async (orig) => ({ ...(await orig<Record<string, unknown>>()), resolveWayflowUrl: () => "http://wayflow.test" }));
vi.mock("../wayflow-run-token-carrier", async (orig) => ({ ...(await orig<Record<string, unknown>>()), mintResumeRunTokenMetadata: async () => ({}) }));
vi.mock("../store", async (orig) => ({ ...(await orig<Record<string, unknown>>()), readAgentTemplateById: async () => ({ id: "tpl", packageName: "@example-org/made-up-agent" }) }));

let action: typeof import("../orchestrator-actions");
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
  // Who may start the agent is no part of the question.
  vi.spyOn(await import("../agent-run-serde"), "assertAgentRunDispatchAuthorized").mockResolvedValue(undefined);
  action = await import("../orchestrator-actions");
  hold = await import("../run-produced-review-hold");
  dbMod = await import("../db");
}, 120_000);
beforeEach(() => { wire.events.length = 0; });
afterAll(async () => {
  if (!HAS_DB) return;
  await endPublishDecisionSuite({
    pool: dbMod?.agentBuilderPool, admin, dropSchemaSql: `DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`, priorSchema: PRIOR_SCHEMA,
  });
});

const whole = async (runId: string) => (await admin.query(`SELECT * FROM ${T("agent_runs")} WHERE id = $1`, [runId])).rows[0] as Record<string, unknown>;

/** What the resumed steps filed: an artifact whose review nobody has decided. */
async function fileForReview(runId: string): Promise<void> {
  await admin.query(
    `INSERT INTO ${T("artifact_produced_outbox")} (event_id, org_id, artifact_id, representation_revision_id, event_kind, emitter, producer_run_id, origin_kind, destination_class, continuation_mode, status, continuation_address)
     VALUES ('ev-' || $1, $2, 'art-' || $1, 'rev-' || $1, 'artifact_produced', 'createSemanticArtifact', $1, 'agent_produced', 'none', 'async_effects_gated', 'processed', 'gate-' || $1)`, [runId, ORG]);
  await admin.query(`INSERT INTO ${T("artifact_review_gates")} (id, run_id, org_id, review_task_id, status, pinned_targets)
    VALUES ('gate-' || $1, $1, $2, 'review-' || $1, 'pending', jsonb_build_array(jsonb_build_object('artifactId', 'art-' || $1, 'representationRevisionId', 'rev-' || $1)))`, [runId, ORG]);
}

const RESTARTED = "The agent was restarted while this run was waiting. Start the run again.";
type Answer = { state: string; code?: string; text?: string; contextId?: string };
/** The end of a task the runtime refused or stopped with a code. */
const coded = (code: string): Answer => ({ state: "failed", code });

/** A run that waits at its question is stopped, resumed and answered; `meanwhile` happens before the runtime replies. */
async function resumed(reply: Answer, meanwhile: (runId: string) => Promise<void> = async () => {}) {
  const runId = `run-${randomUUID()}`;
  const [task, context] = [`task-1-${runId}`, `ctx-${runId}`];
  await admin.query(`INSERT INTO ${T("agent_runs")} (id, template_id, org_id, status, input_params, run_by, execution_attempt_id, a2a_context_id, a2a_task_id)
    VALUES ($1, 'tpl', $2, 'running', '{}', 'user-6469', 'attempt-before', $3, $4)`, [runId, ORG, context, task]);
  const store = await import("../store");
  await store.writeDurableHitlGateArtifact({ runId, reviewTaskId: `wayflow-${task}`, xRenderer: "question", inputSchema: { type: "object", properties: { note: { type: "string" } } }, values: {} });
  await admin.query(`INSERT INTO ${T("agent_run_waiting_conversations")} (run_id, org_id, context_id, task_id, flow_sha256, ciphertext, iv) VALUES ($1, $2, $3, $4, 'flow', 'text', 'iv')`, [runId, ORG, context, task]);
  await store.transitionRunStatus(runId, "running", "pending_approval", { pauseTaskId: task }, AUTHORITY);
  expect(await action.cancelOrchestratorAction(runId)).toEqual({ ok: true });
  expect(await action.resumeStoppedOrchestratorAction(runId)).toEqual({ ok: true });
  expect(wire.events).toEqual(["RUN_FINISHED stopped", "RUN_STARTED", "INTERRUPT"]);
  wire.events.length = 0;
  let before: Record<string, unknown> = {};
  wire.sendTask.mockImplementationOnce(async () => {
    await meanwhile(runId);
    before = await whole(runId);
    const said = { role: "agent", parts: reply.code ? [{ kind: "data", data: { __cinatra_task_refusal__: reply.code } }] : [{ kind: "text", text: reply.text ?? "Made-up words." }] };
    return { id: `task-2-${runId}`, contextId: reply.contextId ?? context, kind: "task", status: { state: reply.state, ...(reply.text ? { message: said } : {}) }, history: [said] };
  });
  const run = (await store.readAgentRunById(runId))!;
  expect(run).toMatchObject({ status: "pending_approval", a2aTaskId: task, a2aContextId: context });
  const { resumeWayflowUnderPauseClaim } = await import("../run-resume-under-claim");
  const answer = await resumeWayflowUnderPauseClaim({
    run: run as never, client: { sendTask: wire.sendTask }, resumeText: "blue",
    prompt: { agentId: "@example-org/made-up-agent", message: "blue", submittedValues: null },
    authority: AUTHORITY, readRun: () => store.readAgentRunById(runId),
  }).catch((error: Error) => ({ thrown: error.message }));
  return { runId, answer, before };
}

describe.skipIf(!HAS_DB)("the end of a run that was resumed after a stop and then answered", () => {
  it.each([["step_left_waiting_calls", LEFT], ["flow_changed", CHANGED]])("%s: waits for the open review of what the run filed, and ends with its reason when that is decided", async (code, reason) => {
    const { runId } = await resumed(coded(code), fileForReview);
    expect((await whole(runId)).status).toBe("pending_approval");
    expect(wire.events).toEqual([]);
    expect(await hold.releaseHeldRun(runId, AUTHORITY)).toEqual({ released: false, reason: "still-held" });
    await admin.query(`UPDATE ${T("artifact_review_gates")} SET status = 'resolved', disposition = 'approve', fingerprint = 'made-up', resolved_by = 'user-6469', resolved_at = now() WHERE run_id = $1`, [runId]);
    expect(await hold.releaseHeldRun(runId, AUTHORITY)).toEqual({ released: true, terminal: "failed" });
    expect(await whole(runId)).toMatchObject({ status: "failed", error: reason });
  });

  it("keeps the step results the run stored, also when they cannot be read", async () => {
    const stored = [{ step: "made-up" }];
    const query = Pool.prototype.query;
    let failed = 0;
    const spy = vi.spyOn(Pool.prototype, "query").mockImplementation(function (this: Pool, ...args: unknown[]) {
      const text = typeof args[0] === "string" ? args[0] : (args[0] as { text?: string })?.text ?? "";
      if (text.startsWith('select "step_results" from')) {
        failed += 1;
        return Promise.reject(new Error("connection lost"));
      }
      return (query as (...all: unknown[]) => unknown).apply(this, args);
    } as never);
    const { runId } = await resumed(coded("step_left_waiting_calls"), async (id) => {
      await fileForReview(id);
      await admin.query(`UPDATE ${T("agent_runs")} SET step_results = $2 WHERE id = $1`, [id, JSON.stringify(stored)]);
    }).finally(() => spy.mockRestore());
    expect(failed).toBeGreaterThan(0);
    const { readRunReviewSlot } = await import("../artifact-review-gate-store");
    expect(await readRunReviewSlot(runId)).toMatchObject({ parkedOnProducedReview: true, reviewTaskId: `review-${runId}` });
    await admin.query(`UPDATE ${T("artifact_review_gates")} SET status = 'resolved', disposition = 'approve', fingerprint = 'made-up', resolved_by = 'user-6469', resolved_at = now() WHERE run_id = $1`, [runId]);
    expect(await hold.releaseHeldRun(runId, AUTHORITY)).toEqual({ released: true, terminal: "failed" });
    const after = (await whole(runId)).step_results;
    expect(typeof after === "string" ? JSON.parse(after) : after).toEqual(stored);
  });

  it("ends the run at once when nothing it filed waits for a review", async () => {
    const { runId } = await resumed(coded("step_left_waiting_calls"));
    expect(await whole(runId)).toMatchObject({ status: "failed", error: LEFT });
    expect(wire.events).toEqual([`RUN_ERROR ${LEFT}`]);
  });

  it.each([
    ["no conversation", "conversation_unknown", RESTARTED],
    ["the flow was changed", "flow_changed", CHANGED],
  ])("a runtime that refused the answer (%s) ends the run failed with the plain reason", async (_case, code, reason) => {
    const { runId } = await resumed(coded(code));
    expect(await whole(runId)).toMatchObject({ status: "failed", error: reason });
    expect(wire.events).toEqual([`RUN_ERROR ${reason}`]);
  });

  // The runtime gives no words for a step that failed, nor for a question about waiting calls that got no answer.
  it.each([
    [undefined, "WayFlow task failed"],
    ["Made-up words of the task.", "Made-up words of the task."],
  ])("a task that failed without a code ends the run as failed (its words: %s)", async (text, reason) => {
    const { runId } = await resumed({ state: "failed", text });
    expect(await whole(runId)).toMatchObject({ status: "failed", error: reason, a2a_task_id: `task-2-${runId}` });
    expect(wire.events).toEqual([`RUN_ERROR ${reason}`]);
  });

  it("a task that completed completes the run", async () => {
    const { runId } = await resumed({ state: "completed" });
    expect(await whole(runId)).toMatchObject({ status: "completed", a2a_task_id: `task-2-${runId}`, completed_at: expect.anything() });
    expect(JSON.stringify((await whole(runId)).step_results)).toContain("Made-up words.");
    expect(wire.events).toContain("RUN_FINISHED completed");
  });

  it("a task that paused at its next question parks the run there", async () => {
    const { runId } = await resumed({ state: "input-required", text: "Which one?" });
    expect(await whole(runId)).toMatchObject({ status: "pending_approval", a2a_task_id: `task-2-${runId}` });
    expect(wire.events).toContain("INTERRUPT");
  });

  it("announces no end of its own when the run was stopped while its end was written", async () => {
    const { holdRunForProducedReview } = hold;
    const spy = vi.spyOn(hold, "holdRunForProducedReview").mockImplementationOnce(async (...args) => {
      await admin.query(`UPDATE ${T("agent_runs")} SET status = 'stopped' WHERE id = $1`, [args[0].runId]);
      return holdRunForProducedReview(...args);
    });
    const { runId } = await resumed({ state: "failed" }).finally(() => spy.mockRestore());
    expect((await whole(runId)).status).toBe("stopped");
    expect(wire.events).toEqual([]);
  });

  describe.each<[string, (id: string) => Promise<unknown>]>([
    ["was stopped and resumed again", (id) => admin.query(`UPDATE ${T("agent_runs")} SET execution_attempt_id = 'attempt-later' WHERE id = $1`, [id])],
    ["was stopped again", (id) => admin.query(`UPDATE ${T("agent_runs")} SET status = 'stopped' WHERE id = $1`, [id])],
    ["took another answer", (id) => admin.query(`UPDATE ${T("agent_runs")} SET a2a_task_id = 'task-other-' || $1 WHERE id = $1`, [id])],
  ])("when the run %s before the answer came", (_what, meanwhile) => {
    it.each<Answer>([coded("step_left_waiting_calls"), { state: "failed", text: "Made-up words." }, { state: "completed" }, { state: "input-required", text: "Which one?" }])("changes nothing: $state $code", async (reply) => {
      const { runId, answer, before } = await resumed(reply, async (id) => {
        await fileForReview(id);
        await meanwhile(id);
      });
      expect(answer).toMatchObject({ runId, status: before.status, error: expect.stringContaining("the reply was not applied") });
      // The sender gives back only its own claim.
      const sender = { pause_claim_expires_at: null, pause_claim_phase: null, pause_claim_token: null, pause_send_alive_at: null };
      expect(await whole(runId)).toEqual({ ...before, ...sender });
      expect(wire.events).toEqual([]);
    });
  });
});

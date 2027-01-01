/**
 * cinatra#6469: a run resumed after a stop, whose task the runtime ends with a reason, waits for the open review of what
 * it filed before it ends, against a real Postgres.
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
vi.mock("@cinatra-ai/a2a", () => ({ createExternalA2AClient: async () => ({ sendTask: wire.sendTask }), expireRunStream: async () => undefined, keepRunStream: async () => undefined }));
vi.mock("@cinatra-ai/agent-ui-protocol/server", () => ({ publishAgUiEvent: async (_run: string, event: { type: string }) => void wire.events.push(event.type) }));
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

/** A stopped run is resumed; `meanwhile` happens before the runtime answers that the task ended with `code`. */
async function resumed(code: string, meanwhile: (runId: string) => Promise<void>) {
  const runId = `run-${randomUUID()}`;
  await admin.query(`INSERT INTO ${T("agent_runs")} (id, template_id, org_id, status, input_params, run_by, execution_attempt_id, a2a_context_id)
    VALUES ($1, 'tpl', $2, 'stopped', '{}', 'user-6469', 'attempt-before', 'ctx-' || $1)`, [runId, ORG]);
  let before: Record<string, unknown> = {};
  wire.sendTask.mockImplementationOnce(async () => {
    await meanwhile(runId);
    before = await whole(runId);
    return { id: "task-2", kind: "task", status: { state: "failed" }, history: [{ role: "agent", parts: [{ kind: "data", data: { __cinatra_task_refusal__: code } }] }] };
  });
  const answer = await action.resumeStoppedOrchestratorAction(runId);
  return { runId, answer, before };
}

describe.skipIf(!HAS_DB)("the end of a run resumed after a stop", () => {
  it.each([["step_left_waiting_calls", LEFT], ["flow_changed", CHANGED]])("%s: waits for the open review of what the run filed, and ends with its reason when that is decided", async (code, reason) => {
    const { runId, answer } = await resumed(code, fileForReview);
    // For the person who pressed Resume the run went on, and it waits now.
    expect(answer).toEqual({ ok: true });
    expect((await whole(runId)).status).toBe("pending_approval");
    expect(wire.events).toEqual(["RUN_STARTED"]);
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
    const { runId } = await resumed("step_left_waiting_calls", async (id) => {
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
    const { runId, answer } = await resumed("step_left_waiting_calls", async () => {});
    expect(answer).toEqual({ ok: false, error: LEFT });
    expect(await whole(runId)).toMatchObject({ status: "failed", error: LEFT });
    expect(wire.events).toEqual(["RUN_ERROR"]);
  });

  it("changes nothing when the run was stopped and resumed again before the answer came", async () => {
    const { runId, answer, before } = await resumed("step_left_waiting_calls", async (id) => {
      await fileForReview(id);
      await admin.query(`UPDATE ${T("agent_runs")} SET execution_attempt_id = 'attempt-later' WHERE id = $1`, [id]);
    });
    expect(answer).toEqual({ ok: false, error: LEFT });
    expect(before).toMatchObject({ status: "running", execution_attempt_id: "attempt-later" });
    expect(await whole(runId)).toEqual(before);
    expect(wire.events).toEqual([]);
  });
});

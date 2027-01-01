/**
 * cinatra#6469: a release after a review belongs to the wait it read, against a real Postgres.
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided. Run with:
 *   CINATRA_TEST_DB_URL=postgres://postgres:postgres@localhost:5634/postgres \
 *     pnpm --filter @cinatra-ai/agents test:integration review-release-wait-6469
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";

import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { endPublishDecisionSuite } from "./__fixtures__/publish-decision-suite-teardown";

const TEST_SCHEMA = "cinatra_test_review_release_6469";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const PRIOR_SCHEMA = process.env.SUPABASE_SCHEMA;
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const T = (table: string) => `"${TEST_SCHEMA}"."${table}"`;
const ORG = "org-6469-release";
const AUTHORITY = { orgId: ORG, can: () => true } as never;

let hold: typeof import("../run-produced-review-hold");
let decisions: typeof import("../publish-decision-store");
let transition: typeof import("../run-transition");
let calls: typeof import("@/lib/connector-instance-pending-call-store");
let claims: typeof import("../run-pause-claim");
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
  hold = await import("../run-produced-review-hold");
  decisions = await import("../publish-decision-store");
  transition = await import("../run-transition");
  calls = await import("@/lib/connector-instance-pending-call-store");
  claims = await import("../run-pause-claim");
  dbMod = await import("../db");
}, 120_000);
afterEach(() => { vi.restoreAllMocks(); });
afterAll(async () => {
  if (!HAS_DB) return;
  await endPublishDecisionSuite({
    pool: dbMod?.agentBuilderPool, admin, dropSchemaSql: `DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`, priorSchema: PRIOR_SCHEMA,
  });
});

type Withheld = Parameters<typeof hold.holdRunForProducedReview>[0]["withheld"];
const FAILED: Withheld = { status: "failed", error: "the first attempt failed" };
const COMPLETED: Withheld = { status: "completed" };
const CAPTURED: Withheld = { status: "completed", derivationOutbox: { orgId: ORG, templateId: "tpl", packageVersion: null, createdBy: "user-6469", content: "the draft", contentIsJson: false, contentHash: "a".repeat(64) } };

/** A run that waited for the review of something it produced; the review is decided, and no release has run yet. */
async function reviewedRun(withheld: Withheld, disposition: "approve" | "reject" = "approve"): Promise<string> {
  const runId = `run-${randomUUID()}`;
  // Who may start the agent is no part of the question.
  vi.spyOn(await import("../agent-run-serde"), "assertAgentRunDispatchAuthorized").mockResolvedValue(undefined);
  await admin.query(`INSERT INTO ${T("agent_runs")} (id, template_id, org_id, status, input_params, run_by, execution_attempt_id, execution_leg)
    VALUES ($1, 'tpl', $2, 'running', '{}', 'user-6469', 'attempt-1', 1)`, [runId, ORG]);
  await admin.query(
    `INSERT INTO ${T("artifact_produced_outbox")} (event_id, org_id, artifact_id, representation_revision_id, event_kind, emitter, producer_run_id, origin_kind, destination_class, continuation_mode, status, continuation_address)
     VALUES ('ev-' || $1, $2, 'art-' || $1, 'rev-' || $1, 'artifact_produced', 'createSemanticArtifact', $1, 'agent_produced', 'none', 'async_effects_gated', 'processed', 'gate-' || $1)`, [runId, ORG]);
  await admin.query(`INSERT INTO ${T("artifact_review_gates")} (id, run_id, org_id, review_task_id, status, pinned_targets)
    VALUES ('gate-' || $1, $1, $2, 'review-' || $1, 'pending', jsonb_build_array(jsonb_build_object('artifactId', 'art-' || $1, 'representationRevisionId', 'rev-' || $1)))`, [runId, ORG]);
  expect(await hold.holdRunForProducedReview({ runId, orgId: ORG, fromStatus: "running", stepResults: [], withheld, attemptGeneration: 0, drain: async () => {} }, AUTHORITY)).toMatchObject({ held: true });
  await admin.query(`UPDATE ${T("artifact_review_gates")} SET status = 'resolved', disposition = $2, fingerprint = 'made-up', resolved_by = 'user-6469', resolved_at = now() WHERE run_id = $1`, [runId, disposition]);
  return runId;
}

/** The run, its calls and its decisions, whole. */
const all = async (runId: string) => (await admin.query(`SELECT to_jsonb(r) AS run,
    (SELECT jsonb_agg(to_jsonb(c)) FROM ${T("connector_instance_pending_call")} c WHERE c.run_id = r.id) AS calls,
    (SELECT jsonb_agg(to_jsonb(d)) FROM ${T("agent_run_publish_decisions")} d WHERE d.run_id = r.id) AS decisions
  FROM ${T("agent_runs")} r WHERE r.id = $1`, [runId])).rows[0] as { run: { status: string; pause_generation: number }; calls: unknown[]; decisions: unknown[] };

describe.skipIf(!HAS_DB)("the release of a run after its review", () => {
  /** The run, which runs, leaves a call for a person and waits at a publishing step. */
  const waitsAgain = async (runId: string, generation: number, attemptId: string) => {
    const parked = await calls.parkRunToolCall({ visit: { orgId: ORG, runId, generation, attemptId, stepId: "ai_step", stepCallId: "visit-1" },
      toolName: "record_update", args: { n: 1 }, owner: { kind: "extension", packageName: "@acme/made-up-connector", version: "1.2.0", name: "record_update" }, userId: "user-6469" } as never);
    if (parked.outcome !== "parked") throw new Error(`not parked: ${parked.outcome}`);
    await decisions.insertParkedDecision({ orgId: ORG, runId, nodeId: "publish_step", gateTaskId: "task-2", a2aContextId: null, surfacedValues: {}, attemptGeneration: generation });
    await transition.transitionRunStatus(runId, "running", "pending_approval", { attemptGeneration: generation }, AUTHORITY);
  };
  /** Another release ends the run, and a retry runs. */
  const releasedAndRetried = async (runId: string) => {
    expect(await hold.releaseHeldRun(runId, AUTHORITY)).toEqual({ released: true, terminal: "failed" });
    await transition.transitionRunStatus(runId, "failed", "pending_input", { resetGeneration: 0 }, AUTHORITY);
    await transition.transitionRunStatus(runId, "pending_input", "queued", {}, AUTHORITY);
    await transition.transitionRunStatus(runId, "queued", "running", { dispatch: { attemptId: "attempt-2" } }, AUTHORITY);
    await waitsAgain(runId, 1, "attempt-2");
  };
  /** The run goes on in the same attempt. */
  const wentOn = async (runId: string) => {
    const claim = await claims.claimPause({ runId, orgId: ORG, generation: (await all(runId)).run.pause_generation }, AUTHORITY);
    if (claim.kind !== "claimed") throw new Error(`not claimed: ${claim.kind}`);
    await transition.transitionRunStatus(runId, "pending_approval", "running", { pauseFence: { token: claim.token, generation: claim.generation } }, AUTHORITY);
    await waitsAgain(runId, 0, "attempt-1");
  };

  it.each<[string, Withheld, (runId: string) => Promise<void>]>([
    ["a later attempt waits (failed)", FAILED, releasedAndRetried],
    ["the same attempt waits again (failed)", FAILED, wentOn],
    ["the same attempt waits again (completed)", COMPLETED, wentOn],
    ["the same attempt waits again (completed, with a captured output)", CAPTURED, wentOn],
  ])("changes nothing at another wait than the one it read, which begins right before its write: %s", async (_name, withheld, act) => {
    const runId = await reviewedRun(withheld);
    // The release has read the wait and is about to write.
    const { transitionRunStatus } = transition;
    let stood: Awaited<ReturnType<typeof all>> | undefined;
    vi.spyOn(transition, "transitionRunStatus").mockImplementationOnce(async (...own) => {
      await act(runId);
      stood = await all(runId);
      return transitionRunStatus(...own);
    });
    const release = await hold.releaseHeldRun(runId, AUTHORITY);
    expect(stood).toMatchObject({ run: { status: "pending_approval" }, calls: [{ status: "pending" }], decisions: [{ status: "parked" }] });
    expect(await all(runId)).toEqual(stood);
    expect(release).toEqual({ released: false, reason: "stale-from-status" });
  });

  it.each([["failed", FAILED], ["completed", COMPLETED], ["completed, with a captured output", CAPTURED]] as const)("waits for the lock of the run before it compares the wait (%s)", async (_name, withheld) => {
    const runId = await reviewedRun(withheld);
    const holder = new Client({ connectionString: DB_URL });
    await holder.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(`UPDATE ${T("agent_runs")} SET pause_generation = pause_generation + 1 WHERE id = $1`, [runId]);
      const pid = (await holder.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
      const release = hold.releaseHeldRun(runId, AUTHORITY);
      await vi.waitFor(async () => {
        const { rows } = await admin.query("SELECT 1 FROM pg_stat_activity WHERE $1::int = ANY (pg_blocking_pids(pid))", [pid]);
        expect(rows).toHaveLength(1);
      }, { timeout: 10_000, interval: 20 });
      await holder.query("COMMIT");
      expect(await release).toEqual({ released: false, reason: "stale-from-status" });
      expect((await all(runId)).run.status).toBe("pending_approval");
    } finally {
      await holder.end();
    }
  });

  it.each([
    ["approve", FAILED, "failed", "the first attempt failed", null], ["approve", COMPLETED, "completed", null, null], ["approve", CAPTURED, "completed", null, "the draft"],
    ["reject", FAILED, "failed", "the first attempt failed", null], ["reject", COMPLETED, "failed", expect.stringContaining("was rejected"), null], ["reject", CAPTURED, "failed", expect.stringContaining("was rejected"), null],
  ] as const)("ends the run when nothing came in between, with its error and its captured output: %s, %j", async (disposition, withheld, terminal, error, captured) => {
    const runId = await reviewedRun(withheld, disposition);
    expect(await hold.releaseHeldRun(runId, AUTHORITY)).toEqual({ released: true, terminal });
    expect((await all(runId)).run).toMatchObject({ status: terminal, error, produced_review_park: null });
    const { rows } = await admin.query(`SELECT content FROM ${T("agent_run_output_derivations")} WHERE run_id = $1`, [runId]);
    expect(rows).toEqual(captured === null ? [] : [{ content: captured }]);
    expect(await hold.releaseHeldRun(runId, AUTHORITY)).toEqual({ released: false, reason: "not-parked" });
  });

  it.each([["running", "failed", 0], ["pending_approval", "failed", -1], ["pending_approval", "failed", 1.5]] as const)("a move from %s to %s takes no wait number %j", async (from, to, waitGeneration) => {
    const runId = await reviewedRun(FAILED);
    const stood = await all(runId);
    await expect(transition.transitionRunStatus(runId, from, to, { waitGeneration }, AUTHORITY)).rejects.toMatchObject({ code: "illegal_transition" });
    expect(await all(runId)).toEqual(stood);
  });
});

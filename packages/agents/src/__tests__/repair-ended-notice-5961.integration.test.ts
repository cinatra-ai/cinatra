/**
 * cinatra#5961 — a repair whose run has ended with nothing is escalated, and its
 * notice cannot be lost: the REAL road, against a real Postgres.
 *
 *   ESCALATION. Two escalations of one repair race on two connections of the
 *   pool: exactly one commits, `ended_notice` is 'owed' once. A run whose last
 *   leg did not record its end (a new leg started), and a claim that finds an
 *   answer when it is asked again, escalate nothing.
 *
 *   TOLD ONCE. The real owed-notice pass and the REAL host notifier
 *   (src/lib/agent-run-wait-notifications.ts) over the real notifications store:
 *   a pass with no notifier wired leaves the notice owed and writes nothing; the
 *   next pass writes exactly one notification and marks the notice 'sent' in the
 *   same statement; a third pass writes nothing more.
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided. Run with:
 *   SUPABASE_DB_URL=postgres://user:pass@localhost:5432/db \
 *     pnpm --filter @cinatra-ai/agents test:integration repair-ended-notice-5961
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";

import { LIFECYCLE_REVIEW_ORCHESTRATION_ENV } from "@/lib/lifecycle/lifecycle-activation";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

// Host-adapter registration is a no-op: this suite registers the REAL runners
// against its own schema below (the async-clear integration suite's posture).
vi.mock("@/lib/notifications-host", () => ({}));

const TEST_SCHEMA = "cinatra_test_repair_ended_notice_5961";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const q = (s: string) => s.replaceAll('"', '""');
const ORG = "org-5961-notice";
const USER = "user-5961-notice";

let dispatchStore: typeof import("../lifecycle-repair-dispatch-store");
let completion: typeof import("../lifecycle-repair-producer-completion-store");
let seam: typeof import("../run-wait-notifier");
let dbMod: typeof import("../db");

async function pool(text: string, values: unknown[] = []) {
  return dbMod.agentBuilderPool.query(text, values);
}

/** A reviewed run, its gate, and a dispatched repair whose run has `run` facts. */
async function seed(run: { status: string; legEnded: boolean }): Promise<{ repairId: string; repairRunId: string; reviewedRunId: string }> {
  const repairId = randomUUID();
  const reviewedRunId = `run-${randomUUID()}`;
  const repairRunId = `lifecycle-repair-run:${repairId}`;
  const gateId = `gate-${randomUUID()}`;
  await pool(
    `INSERT INTO "${q(TEST_SCHEMA)}"."agent_runs" (id, template_id, org_id, run_by, input_params, status, title)
     VALUES ($1, $2, $3, $4, '{}', 'completed', 'The reviewed run')`,
    [reviewedRunId, `tmpl-${randomUUID()}`, ORG, USER],
  );
  await pool(
    `INSERT INTO "${q(TEST_SCHEMA)}"."artifact_review_gates" (id, run_id, org_id, review_task_id, status, pinned_targets,
       disposition, fingerprint, resolved_at)
     VALUES ($1, $2, $3, $4, 'resolved', '[]'::jsonb, 'changes_requested', $5, now())`,
    [gateId, reviewedRunId, ORG, `lifecycle-review:${randomUUID()}`, `fp-${randomUUID()}`],
  );
  await pool(
    `INSERT INTO "${q(TEST_SCHEMA)}"."lifecycle_repair" (id, lineage_id, gate_id, org_id, producer_run_id, base_artifact_id,
       base_representation_revision_id, expected_base_revision_id, findings, continuation_mode, attempt, route, status,
       idempotency_key)
     VALUES ($1, $1, $2, $3, $4, 'art-base', 'rev-base', 'rev-base', '[]'::jsonb, 'async_effects_gated', 1,
       'producer_repair', 'dispatched', $5)`,
    [repairId, gateId, ORG, reviewedRunId, `pw:${randomUUID()}`],
  );
  await pool(
    `INSERT INTO "${q(TEST_SCHEMA)}"."agent_runs" (id, template_id, org_id, run_by, input_params, status,
       execution_attempt_id, execution_leg, execution_leg_ended_at)
     VALUES ($1, $2, $3, $4, '{}', $5, 'att-1', 1, ${run.legEnded ? "now()" : "NULL"})`,
    [repairRunId, `tmpl-${randomUUID()}`, ORG, USER, run.status],
  );
  return { repairId, repairRunId, reviewedRunId };
}

async function repairRow(repairId: string) {
  const r = await pool(`SELECT status, ended_notice FROM "${q(TEST_SCHEMA)}"."lifecycle_repair" WHERE id=$1`, [repairId]);
  return r.rows[0] as { status: string; ended_notice: string | null };
}

async function noticesFor(repairId: string): Promise<number> {
  const r = await pool(
    `SELECT count(*)::int AS n FROM "${q(TEST_SCHEMA)}"."notifications" WHERE dedupe_key = $1`,
    [`repair-ended-without-work:${repairId}`],
  );
  return (r.rows[0] as { n: number }).n;
}

beforeAll(async () => {
  if (!HAS_DB) return;
  process.env.SUPABASE_SCHEMA = TEST_SCHEMA;
  process.env[LIFECYCLE_REVIEW_ORCHESTRATION_ENV] = "on";
  const admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS "${q(TEST_SCHEMA)}" CASCADE`);
  await admin.query(`CREATE SCHEMA "${q(TEST_SCHEMA)}"`);
  const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
  const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
  await replayStoreSchema(admin, buildCreateStoreSchemaQueries(TEST_SCHEMA));
  await admin.end();
  (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;

  const { runPostgresQueriesSync } = await import("@/lib/postgres-sync");
  const { runPostgresQueriesAsync } = await import("@/lib/postgres-async");
  const { setNotificationsHostAdapters } = await import("@cinatra-ai/notifications/server");
  setNotificationsHostAdapters({
    getPostgresConnectionString: () => DB_URL,
    ensurePostgresSchema: () => {},
    postgresSchema: TEST_SCHEMA,
    runPostgresQueriesSync,
    runPostgresQueriesAsync,
    getAuthSession: async () => null,
    buildActorContext: async () => {
      throw new Error("not used in this suite");
    },
  });

  dispatchStore = await import("../lifecycle-repair-dispatch-store");
  completion = await import("../lifecycle-repair-producer-completion-store");
  seam = await import("../run-wait-notifier");
  dbMod = await import("../db");
}, 120_000);

beforeEach(async () => {
  if (!HAS_DB) return;
  process.env[LIFECYCLE_REVIEW_ORCHESTRATION_ENV] = "on";
  seam.setRunWaitNotifier(null);
  // Each case reads its own repair; no notice of an earlier case is left owed.
  await pool(`UPDATE "${q(TEST_SCHEMA)}"."lifecycle_repair" SET ended_notice = 'none' WHERE ended_notice = 'owed'`);
});

afterAll(async () => {
  if (!HAS_DB) return;
  seam?.setRunWaitNotifier(null);
  delete process.env[LIFECYCLE_REVIEW_ORCHESTRATION_ENV];
  await dbMod?.agentBuilderPool?.end().catch(() => {});
  const admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS "${q(TEST_SCHEMA)}" CASCADE`).catch(() => {});
  await admin.end().catch(() => {});
  delete (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized;
});

describe.skipIf(!HAS_DB)("cinatra#5961 — the escalation of a repair whose run has ended with nothing", () => {
  // red-first-expect: is not a function
  it("two escalations racing on two connections: exactly one commits, and the notice is owed once", async () => {
    const s = await seed({ status: "completed", legEnded: true });
    const nothing = async () => true;
    const results = await Promise.all([
      dispatchStore.escalateRepairOfEndedRun(s.repairId, nothing),
      dispatchStore.escalateRepairOfEndedRun(s.repairId, nothing),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await repairRow(s.repairId)).toEqual({ status: "escalated", ended_notice: "owed" });
  });

  // red-first-expect: is not a function
  it("a run whose last leg recorded no end (a new leg started) escalates nothing", async () => {
    const s = await seed({ status: "running", legEnded: false });
    expect(await dispatchStore.escalateRepairOfEndedRun(s.repairId, async () => true)).toBe(false);
    await pool(`UPDATE "${q(TEST_SCHEMA)}"."agent_runs" SET status='failed' WHERE id=$1`, [s.repairRunId]);
    // Moved to failed by another writer while its leg still runs: still no end recorded.
    expect(await dispatchStore.escalateRepairOfEndedRun(s.repairId, async () => true)).toBe(false);
    expect(await repairRow(s.repairId)).toEqual({ status: "dispatched", ended_notice: null });
  });

  // red-first-expect: is not a function
  it("a claim that finds an answer when it is asked again under the lock escalates nothing", async () => {
    const s = await seed({ status: "completed", legEnded: true });
    expect(await dispatchStore.escalateRepairOfEndedRun(s.repairId, async () => false)).toBe(false);
    expect(await repairRow(s.repairId)).toEqual({ status: "dispatched", ended_notice: null });
  });
});

describe.skipIf(!HAS_DB)("cinatra#5961 — the notice is told once, on the real notifier and store", () => {
  // red-first-expect: is not a function
  it("three passes: no notifier leaves it owed; the real notifier writes one row and marks it sent; the third writes nothing", async () => {
    const s = await seed({ status: "completed", legEnded: true });
    expect(await dispatchStore.escalateRepairOfEndedRun(s.repairId, async () => true)).toBe(true);

    // Pass 1: no notifier wired (a host that is down, a process that stops): still owed, nothing written.
    await completion.sendOwedRepairEndedNotices();
    expect(await repairRow(s.repairId)).toEqual({ status: "escalated", ended_notice: "owed" });
    expect(await noticesFor(s.repairId)).toBe(0);

    // Pass 2: the real host notifier writes the row and the mark in one statement.
    const { runWaitNotifier } = await import("@/lib/agent-run-wait-notifications");
    seam.setRunWaitNotifier(runWaitNotifier);
    await completion.sendOwedRepairEndedNotices();
    expect(await repairRow(s.repairId)).toEqual({ status: "escalated", ended_notice: "sent" });
    expect(await noticesFor(s.repairId)).toBe(1);

    // Pass 3, and a direct second write: nothing more.
    await completion.sendOwedRepairEndedNotices();
    await runWaitNotifier.onRepairEndedWithoutWork!({ runId: s.reviewedRunId, repairId: s.repairId });
    expect(await noticesFor(s.repairId)).toBe(1);
  });
});

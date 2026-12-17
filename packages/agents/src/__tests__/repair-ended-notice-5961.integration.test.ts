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
 *   THE PARKED RUN GOES ON. A run parked on a declared review of two works, the
 *   first approved, a change asked on the second; the repair's run fails on the
 *   worker's real first-dispatch road, which records its leg's end. One real
 *   maintenance pass escalates the repair and tells the person; the real resume
 *   worker and the real task-state handler then take the parked run to its end.
 *   Replaced there: the WayFlow runtime (its client answers `completed`), the
 *   Redis and AG-UI publishes, and the worker's install-scope recheck.
 *
 * CI: the job "Agents integration — gated set" (build-image.yml) runs this file.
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
// The WayFlow side of the resume, replaced at the a2a SOURCE modules (the barrel
// imports the agents store, so a mock of the barrel can lose to the real one).
vi.mock("../../../a2a/src/event-log", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  expireRunStream: vi.fn(async () => undefined),
  resolveLatestWayflowGateTaskId: vi.fn(async () => null),
}));
vi.mock("../../../a2a/src/external-client", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  createExternalA2AClient: vi.fn(async () => ({
    sendTask: vi.fn(async () => ({ id: `task-answer-${randomUUID()}`, status: { state: "completed" } })),
  })),
}));
vi.mock("@cinatra-ai/agent-ui-protocol/server", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  publishAgUiEvent: vi.fn(async () => undefined),
}));
vi.mock("../wayflow-url", async (orig) => ({
  ...(await orig<typeof import("../wayflow-url")>()),
  resolveWayflowUrl: vi.fn(() => "http://wayflow.test"),
}));
// The install-scope recheck reads the run's principal; this suite seeds none.
vi.mock("../agent-run-serde", async (orig) => ({
  ...(await orig<typeof import("../agent-run-serde")>()),
  assertAgentRunDispatchAuthorized: vi.fn(async () => undefined),
}));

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
  beforeEach(async () => {
    // Each case reads its own repair; no notice of an earlier case is left owed.
    await pool(`UPDATE "${q(TEST_SCHEMA)}"."lifecycle_repair" SET ended_notice = 'none' WHERE ended_notice = 'owed'`);
  });

  // red-first-expect: does not exist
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

async function statusOf(runId: string): Promise<string> {
  const r = await pool(`SELECT status FROM "${q(TEST_SCHEMA)}"."agent_runs" WHERE id=$1`, [runId]);
  return (r.rows[0] as { status: string }).status;
}

/** A run parked on a declared review of two works, the first approved, a change asked on the second, and the repair
 *  dispatched with its run queued. */
async function parkRunBehindRepair() {
  const gateStore = await import("../artifact-review-gate-store");
  const repairStore = await import("../lifecycle-repair-store");
  const { recordReviewSurfaceChangesRequested } = await import("../lifecycle-review-changes-requested-store");
  const { buildReviewApproveEnvelope } = await import("@/lib/artifacts/artifact-review-rejection");
  const T = (table: string) => `"${q(TEST_SCHEMA)}"."${table}"`;

  // A run parked at a declared review of a post and its picture.
  await pool(`INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now()) ON CONFLICT (id) DO NOTHING`, [ORG]);
  const templateId = `tmpl-${randomUUID()}`;
  const parkedRunId = `run-${randomUUID()}`;
  const taskId = `task-${randomUUID()}`;
  // The template records that its package binds no artifact, so the run's end reads no package registry.
  await pool(
    `INSERT INTO ${T("agent_templates")}
       (id, org_id, owner_level, owner_id, name, source_nl, compiled_plan, input_schema, approval_policy, package_name, package_version,
        has_artifact_bindings, lifecycle_config)
     VALUES ($1,$2,'organization',$2,'seed','seed','[]','{}','{}',$3,'1.0.0',false,$4)`,
    [templateId, ORG, `@example-org/seed-${templateId}`, JSON.stringify({ repairCapable: true })],
  );
  await pool(
    `INSERT INTO ${T("agent_runs")} (id, template_id, org_id, run_by, input_params, status, title, package_version, a2a_task_id, a2a_context_id)
     VALUES ($1,$2,$3,$4,'{}','pending_approval','The parked run','1.0.0',$5,$6)`,
    [parkedRunId, templateId, ORG, USER, taskId, `ctx-${randomUUID()}`],
  );
  const post = { artifactId: `art-post-${randomUUID()}`, representationRevisionId: `rev-post-${randomUUID()}` };
  const picture = { artifactId: `art-img-${randomUUID()}`, representationRevisionId: `rev-img-${randomUUID()}` };
  for (const [id, type] of [[post.artifactId, "document"], [picture.artifactId, "image"]]) {
    await pool(`INSERT INTO ${T("objects")} (id, type, data, org_id) VALUES ($1, $2, '{}'::jsonb, $3)`, [id, type, ORG]);
  }
  const postTask = `wayflow-${taskId}`;
  const pictureTask = `${postTask}#2`;
  await gateStore.emitDeclaredReviewGateFamily({ runId: parkedRunId, orgId: ORG, reviewTaskId: postTask, targets: [post, picture] });

  // A change is asked on the picture, then the post is approved as the decision commit leaves it.
  const asked = await recordReviewSurfaceChangesRequested({
    runId: parkedRunId, reviewTaskId: pictureTask, baseTarget: picture,
    currentBaseRevisionId: picture.representationRevisionId, feedback: "Make the sky darker", origin: "typed",
  });
  if (!asked.ok) throw new Error(`changes_requested refused: ${asked.code}`);
  const repairId = asked.repairId;
  const postGate = (await gateStore.readReviewGate(parkedRunId, postTask))!;
  await pool(
    `UPDATE ${T("artifact_review_gates")} SET status='resolved', disposition='approve', fingerprint=$2, resolved_at=now() WHERE id=$1`,
    [postGate.id, `fp-${randomUUID()}`],
  );
  await pool(
    `INSERT INTO ${T("artifact_review_resume_outbox")} (gate_id, run_id, review_task_id, kind, response_text) VALUES ($1,$2,$3,'approve',$4)`,
    [postGate.id, parkedRunId, postTask,
      JSON.stringify(buildReviewApproveEnvelope({ reviewTaskId: postTask, comment: null, targets: postGate.pinnedTargets }))],
  );

  // The repair is dispatched; its run is queued.
  expect(await repairStore.markRepairDispatched(repairId)).toBe(true);
  const repairRunId = dispatchStore.repairRunId(repairId);
  await pool(
    `INSERT INTO ${T("agent_runs")} (id, template_id, org_id, run_by, input_params, status) VALUES ($1,$2,$3,$4,'{}','queued')`,
    [repairRunId, templateId, ORG, USER],
  );
  // The run's write permission, as the other integration suites state it: only the worker may take the real one.
  const authority = { orgId: ORG, can: () => true };
  return { parkedRunId, repairId, repairRunId, authority };
}

/** One maintenance pass and one resume pass, with the real notifier. */
async function sweepOnce() {
  const { sweepLifecycleGateMaintenance } = await import("../lifecycle-review-orchestration-store");
  const { sweepArtifactReviewResumeIntents } = await import("../artifact-review-resume-delivery");
  const { runWaitNotifier } = await import("@/lib/agent-run-wait-notifications");
  seam.setRunWaitNotifier(runWaitNotifier);
  await sweepLifecycleGateMaintenance();
  await sweepArtifactReviewResumeIntents();
}

describe.skipIf(!HAS_DB)("cinatra#5961 — the run parked behind a repair that ended with nothing goes on", () => {
  // red-first-expect: expected 'dispatched' to be 'escalated'
  it("a failed repair run: the maintenance pass escalates the repair and tells the person, and the parked run ends completed", async () => {
    const repairStore = await import("../lifecycle-repair-store");
    const { sweepLifecycleGateMaintenance } = await import("../lifecycle-review-orchestration-store");
    const { sweepArtifactReviewResumeIntents } = await import("../artifact-review-resume-delivery");
    const { transitionRunStatus } = await import("../run-transition");
    const { handleFirstDispatchTaskState } = await import("../execution");
    const { readAgentRunById } = await import("../store");
    const { parkedRunId, repairId, repairRunId, authority } = await parkRunBehindRepair();

    // The repair run starts its first leg and the runtime answers `failed`.
    let leg: number | undefined;
    await transitionRunStatus(
      repairRunId, "queued", "running",
      { dispatch: { attemptId: randomUUID() }, onLegStarted: (n) => { leg = n; } },
      authority,
    );
    await handleFirstDispatchTaskState({
      runId: repairRunId, run: (await readAgentRunById(repairRunId))!, fromStatus: "running", authority, leg,
      task: { id: `task-${randomUUID()}`, status: { state: "failed" } },
    });
    expect(await statusOf(repairRunId)).toBe("failed");

    // While the repair is open, the resume worker sets the post's approval aside: the run stays parked.
    await sweepArtifactReviewResumeIntents();
    expect(await statusOf(parkedRunId)).toBe("pending_approval");

    const { runWaitNotifier } = await import("@/lib/agent-run-wait-notifications");
    seam.setRunWaitNotifier(runWaitNotifier);
    await sweepLifecycleGateMaintenance();
    expect((await repairStore.readRepair(repairId))?.status).toBe("escalated");
    expect((await repairRow(repairId)).ended_notice).toBe("sent");
    expect(await noticesFor(repairId)).toBe(1);

    // The escalation carried the post's approval: the next resume pass takes the run to its end.
    await sweepArtifactReviewResumeIntents();
    expect(await statusOf(parkedRunId)).toBe("completed");
  }, 60_000);
});

// cinatra#6074 — the same road for a repair run that was RESUMED once: the real pause claim, fence, resume and task-state
// handler on real rows. Replaced: the runtime's answer, by the client the resume is handed.
describe.skipIf(!HAS_DB)("cinatra#6074 — a repair run that was resumed once and then ended with nothing", () => {
  /** The repair run's first leg pauses for an answer; the resume tool answers it and the runtime answers `failed`. */
  async function resumeOnceAndFail(repairRunId: string, authority: never, firstLegEnded: boolean) {
    const { transitionRunStatus, recordExecutionLegEnded } = await import("../run-transition");
    const { resumeWayflowUnderPauseClaim } = await import("../run-resume-under-claim");
    const { readAgentRunById } = await import("../store");
    let leg = 0;
    await transitionRunStatus(
      repairRunId, "queued", "running",
      { dispatch: { attemptId: randomUUID() }, onLegStarted: (n) => { leg = n; } }, authority,
    );
    await pool(`UPDATE "${q(TEST_SCHEMA)}"."agent_runs" SET a2a_context_id = 'ctx-repair' WHERE id = $1`, [repairRunId]);
    await transitionRunStatus(repairRunId, "running", "pending_approval", { pauseTaskId: `task-${randomUUID()}` }, authority);
    if (firstLegEnded) expect(await recordExecutionLegEnded({ runId: repairRunId, orgId: ORG, leg }, authority)).toBe(true);
    const run = (await readAgentRunById(repairRunId))!;
    const answer = await resumeWayflowUnderPauseClaim({
      run: run as never,
      client: { sendTask: async () => ({ id: `task-${randomUUID()}`, contextId: "ctx-repair", status: { state: "failed" } }) },
      resumeText: "go on",
      prompt: { agentId: "seed", message: "", submittedValues: null },
      authority,
      readRun: () => readAgentRunById(repairRunId),
    });
    expect(answer.error).toBeUndefined();
    expect(await statusOf(repairRunId)).toBe("failed");
  }

  // red-first-expect: expected { status: 'dispatched'
  it("its repair is closed, the person is told once, and the parked run goes on to its end", async () => {
    const { parkedRunId, repairId, repairRunId, authority } = await parkRunBehindRepair();
    await resumeOnceAndFail(repairRunId, authority as never, true);
    await sweepOnce();
    expect(await repairRow(repairId)).toEqual({ status: "escalated", ended_notice: "sent" });
    expect(await noticesFor(repairId)).toBe(1);
    expect(await statusOf(parkedRunId)).toBe("completed");
  }, 60_000);

  // red-first-pin: the leg before the resume recorded no end: the repair stays open and the run stays parked
  it("the leg before the resume recorded no end: the repair stays open and the run stays parked", async () => {
    const { parkedRunId, repairId, repairRunId, authority } = await parkRunBehindRepair();
    await resumeOnceAndFail(repairRunId, authority as never, false);
    await sweepOnce();
    expect(await repairRow(repairId)).toEqual({ status: "dispatched", ended_notice: null });
    expect(await statusOf(parkedRunId)).toBe("pending_approval");
  }, 60_000);
});

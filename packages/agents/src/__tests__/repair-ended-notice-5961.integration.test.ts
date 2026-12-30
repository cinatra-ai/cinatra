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
import { createHash, randomUUID } from "node:crypto";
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
// `runtimeFake`: the cinatra#6074 Allow cases answer the send of the context "ctx-repair" themselves; every other send
// is answered `completed`.
const runtimeFake = vi.hoisted(() => ({
  connect: null as null | (() => void),
  send: null as null | (() => Promise<unknown>),
}));
vi.mock("../../../a2a/src/external-client", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  createExternalA2AClient: vi.fn(async () => {
    runtimeFake.connect?.();
    return {
      sendTask: vi.fn(async (params: { message?: { contextId?: string } }) =>
        runtimeFake.send && params.message?.contextId === "ctx-repair"
          ? runtimeFake.send()
          : { id: `task-answer-${randomUUID()}`, status: { state: "completed" } }),
    };
  }),
}));
// The membership of the person who answers the publish card; this suite seeds no member row.
vi.mock("@/lib/auth-session", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  resolveOrgRoleForUser: vi.fn(async () => "member"),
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
    const nothing = async () => "it wrote nothing";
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
    expect(await dispatchStore.escalateRepairOfEndedRun(s.repairId, async () => "it wrote nothing")).toBe(false);
    await pool(`UPDATE "${q(TEST_SCHEMA)}"."agent_runs" SET status='failed' WHERE id=$1`, [s.repairRunId]);
    // Moved to failed by another writer while its leg still runs: still no end recorded.
    expect(await dispatchStore.escalateRepairOfEndedRun(s.repairId, async () => "it wrote nothing")).toBe(false);
    expect(await repairRow(s.repairId)).toEqual({ status: "dispatched", ended_notice: null });
  });

  // red-first-expect: is not a function
  it("a claim that finds an answer when it is asked again under the lock escalates nothing", async () => {
    const s = await seed({ status: "completed", legEnded: true });
    expect(await dispatchStore.escalateRepairOfEndedRun(s.repairId, async () => null)).toBe(false);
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
    expect(await dispatchStore.escalateRepairOfEndedRun(s.repairId, async () => "it wrote nothing")).toBe(true);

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
    if (firstLegEnded) expect(await recordExecutionLegEnded({ runId: repairRunId, orgId: ORG, leg, attemptGeneration: 0 }, authority)).toBe(true);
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

// cinatra#6074 with cinatra#5983 — the same road when the answer is the publish card's Allow. One send does two things:
// while it lives, a keeper records that its sender is alive; once its answer is handled, the end of the leg is recorded.
// Real: the decision store, the claim, the fence, the keeper, the send, the task-state handler, the stop and the sweeps.
// Replaced: the runtime (runtimeFake), whose answer each case holds back, refuses or lets come late.
describe.skipIf(!HAS_DB)("cinatra#6074 — a repair run answered by the publish card's Allow", () => {
  const T = (table: string) => `"${q(TEST_SCHEMA)}"."${table}"`;
  const seamSlot = globalThis as { __cinatraArtifactReviewGateSeam?: unknown };
  const FAILED = () => ({ id: `task-${randomUUID()}`, contextId: "ctx-repair", status: { state: "failed" } });
  let priorSeam: unknown;

  beforeAll(async () => {
    priorSeam = seamSlot.__cinatraArtifactReviewGateSeam;
    const { bindArtifactReviewGateSeam } = await import("../artifact-review-gate-seam");
    bindArtifactReviewGateSeam();
  });
  afterAll(() => { seamSlot.__cinatraArtifactReviewGateSeam = priorSeam; });
  beforeEach(() => { runtimeFake.connect = null; runtimeFake.send = null; });

  /** The repair run's first leg ended at a publish gate behind an approved review, and its card waits for an answer. */
  async function parkRepairAtPublishCard() {
    const { transitionRunStatus, recordExecutionLegEnded } = await import("../run-transition");
    const { insertParkedDecision } = await import("../publish-decision-store");
    const parked = await parkRunBehindRepair();
    const { repairRunId } = parked;
    const authority = parked.authority as never;
    const taskId = `task-${randomUUID()}`;
    const attemptId = randomUUID();
    let leg = 0;
    await transitionRunStatus(repairRunId, "queued", "running", { dispatch: { attemptId }, onLegStarted: (n) => { leg = n; } }, authority);
    await pool(`UPDATE ${T("agent_runs")} SET a2a_context_id = 'ctx-repair' WHERE id = $1`, [repairRunId]);
    await transitionRunStatus(repairRunId, "running", "pending_approval", { pauseTaskId: taskId }, authority);
    expect(await recordExecutionLegEnded({ runId: repairRunId, orgId: ORG, leg, attemptGeneration: 0 }, authority)).toBe(true);
    const source = JSON.stringify({ component_type: "Flow", id: "seed", name: "seed", nodes: [], $referenced_components: {} });
    await pool(
      `INSERT INTO ${T("agent_run_outward_action_policies")} (run_id, org_id, execution_attempt_id, policy) VALUES ($1,$2,$3,$4::jsonb)`,
      [repairRunId, ORG, attemptId, JSON.stringify({ source, declarationSourceSha256: createHash("sha256").update(source).digest("hex") })],
    );
    await pool(
      `INSERT INTO ${T("artifact_review_gates")} (id, run_id, org_id, review_task_id, status, pinned_targets, disposition,
         fingerprint, resolved_by, resolved_at, run_generation)
       VALUES ($1,$2,$3,$4,'resolved','[]'::jsonb,'approve',$5,'user-reviewer',now(),0)`,
      [`gate-${randomUUID()}`, repairRunId, ORG, `lifecycle-review:${randomUUID()}`, createHash("sha256").update(randomUUID()).digest("hex")],
    );
    await insertParkedDecision({
      orgId: ORG, runId: repairRunId, nodeId: "publish", gateTaskId: taskId, a2aContextId: "ctx-repair", surfacedValues: {}, declaredRows: [],
    });
    return parked;
  }

  /** The Allow's answer, or the code of its failure: a case reads either as a value. */
  async function allow(runId: string): Promise<unknown> {
    const { approvePublishDecision } = await import("../publish-decision-actions");
    return approvePublishDecision({
      runId, actorContext: { actorType: "human", source: "ui", userId: USER }, roleHints: { actorOrganizationId: ORG },
    }).catch((err: { code?: string; message?: string }) => err.code ?? err.message);
  }
  async function stop(runId: string, authority: unknown): Promise<string> {
    const { transitionRunStatus } = await import("../run-transition");
    return transitionRunStatus(runId, "running", "stopped", undefined, authority as never)
      .then(() => "stopped", (err: { code?: string }) => String(err.code));
  }
  async function runRow(runId: string) {
    const { rows } = await pool(
      `SELECT status, execution_leg AS leg, execution_leg_ended_at IS NOT NULL AS "legEnded", pause_claim_phase AS phase,
              pause_send_alive_at::text AS alive FROM ${T("agent_runs")} WHERE id = $1`, [runId]);
    return rows[0] as { status: string; leg: number; legEnded: boolean; phase: string | null; alive: string | null };
  }
  /** The runtime holds its answer until `answer` is called. */
  function holdTheSend() {
    const held = { sends: 0, answer: (() => {}) as (task: unknown) => void, refuse: (() => {}) as (err: Error) => void };
    runtimeFake.send = () => {
      held.sends += 1;
      return new Promise((resolve, reject) => { held.answer = resolve; held.refuse = reject; });
    };
    return held;
  }
  /** The message is out and its sender has shown that it is alive. */
  async function untilSending(runId: string, held: { sends: number }) {
    await vi.waitFor(() => expect(held.sends, "the Allow sent nothing").toBe(1), { timeout: 10_000 });
    await vi.waitFor(async () => expect((await runRow(runId)).alive, "no keeper recorded that the sender is alive").not.toBeNull(), { timeout: 5_000 });
  }

  // red-first-expect: expected { status: 'failed', leg: 2
  it("while the send runs the repair stays open and a stop and a second Allow change nothing; its one answer closes the repair, and a later Allow sends nothing", async () => {
    const { parkedRunId, repairId, repairRunId, authority } = await parkRepairAtPublishCard();
    const held = holdTheSend();
    const first = allow(repairRunId);
    await untilSending(repairRunId, held);

    expect(await runRow(repairRunId)).toMatchObject({ status: "running", leg: 2, legEnded: false, phase: "sending" });
    expect(await allow(repairRunId)).toEqual({ ok: true, resumed: false });
    expect(await stop(repairRunId, authority)).toBe("pause_resume_in_flight");
    await sweepOnce();
    expect(await repairRow(repairId)).toEqual({ status: "dispatched", ended_notice: null });
    expect(await statusOf(parkedRunId)).toBe("pending_approval");

    held.answer(FAILED());
    expect(await first).toEqual({ ok: true, resumed: true });
    expect(await runRow(repairRunId)).toMatchObject({ status: "failed", leg: 2, legEnded: true, phase: null });
    expect(await allow(repairRunId)).toEqual({ ok: true, resumed: false });
    expect(held.sends).toBe(1);
    await sweepOnce();
    await sweepOnce();
    expect(await repairRow(repairId)).toEqual({ status: "escalated", ended_notice: "sent" });
    expect(await noticesFor(repairId)).toBe(1);
    expect(await statusOf(parkedRunId)).toBe("completed");
  }, 60_000);

  // red-first-pin: the send fails after the answer was taken: no end is recorded and the repair stays open; another Allow sends nothing, and a stop ends the run
  it("the send fails after the answer was taken: no end is recorded and the repair stays open; another Allow sends nothing, and a stop ends the run", async () => {
    const { parkedRunId, repairId, repairRunId, authority } = await parkRepairAtPublishCard();
    const held = holdTheSend();
    const first = allow(repairRunId);
    await untilSending(repairRunId, held);
    held.refuse(new Error("the connection was cut"));
    expect(await first).toBe("publish_resume_failed");
    // The runtime may still work on the answer, so nothing says that the leg ended. The claim is settled.
    expect(await runRow(repairRunId)).toMatchObject({ status: "running", leg: 2, legEnded: false, phase: null });
    expect(await allow(repairRunId)).toEqual({ ok: true, resumed: false });
    expect(held.sends).toBe(1);
    await sweepOnce();
    expect(await repairRow(repairId)).toEqual({ status: "dispatched", ended_notice: null });

    // No sender holds the run any more, so a person can stop it; its repair is still not closed by guesswork.
    expect(await stop(repairRunId, authority)).toBe("stopped");
    await sweepOnce();
    expect(await runRow(repairRunId)).toMatchObject({ status: "stopped", legEnded: false });
    expect(await repairRow(repairId)).toEqual({ status: "dispatched", ended_notice: null });
    expect(await statusOf(parkedRunId)).toBe("pending_approval");
  }, 60_000);

  // red-first-expect: expected { status: 'failed', leg: 2
  it("a try that fails before its send keeps the record of the leg before it, so the Allow pressed again closes the repair", async () => {
    const { parkedRunId, repairId, repairRunId } = await parkRepairAtPublishCard();
    const held = holdTheSend();
    runtimeFake.connect = () => { throw new Error("the runtime cannot be reached"); };
    expect(await allow(repairRunId)).toBe("publish_resume_failed");
    expect(held.sends).toBe(0);
    expect(await runRow(repairRunId)).toMatchObject({ status: "pending_approval", leg: 1, legEnded: true, phase: null, alive: null });
    await sweepOnce();
    expect(await repairRow(repairId)).toEqual({ status: "dispatched", ended_notice: null });

    runtimeFake.connect = null;
    const again = allow(repairRunId);
    await untilSending(repairRunId, held);
    held.answer(FAILED());
    expect(await again).toEqual({ ok: true, resumed: true });
    expect(await runRow(repairRunId)).toMatchObject({ status: "failed", leg: 2, legEnded: true });
    await sweepOnce();
    expect(await repairRow(repairId)).toEqual({ status: "escalated", ended_notice: "sent" });
    expect(await statusOf(parkedRunId)).toBe("completed");
  }, 60_000);

  // red-first-pin: a stop that lands in between, once the send's lease ran out: the late answer is not applied, records no end and leaves the repair open
  it("a stop that lands in between, once the send's lease ran out: the late answer is not applied, records no end and leaves the repair open", async () => {
    const { parkedRunId, repairId, repairRunId, authority } = await parkRepairAtPublishCard();
    const held = holdTheSend();
    const first = allow(repairRunId);
    await untilSending(repairRunId, held);
    await pool(`UPDATE ${T("agent_runs")} SET pause_claim_expires_at = now() - interval '1 second' WHERE id = $1`, [repairRunId]);
    expect(await stop(repairRunId, authority)).toBe("stopped");
    await sweepOnce();
    expect(await repairRow(repairId), "the repair was closed while its send still ran").toEqual({ status: "dispatched", ended_notice: null });

    held.answer(FAILED());
    expect(await first).toEqual({ ok: true, resumed: true });
    expect(await runRow(repairRunId)).toMatchObject({ status: "stopped", leg: 2, legEnded: false, phase: null });
    await sweepOnce();
    expect(await repairRow(repairId)).toEqual({ status: "dispatched", ended_notice: null });
    expect(await statusOf(parkedRunId)).toBe("pending_approval");
  }, 60_000);

  // red-first-pin: the run is started again after that stop: the late answer of the earlier send does not end the new work, and the repair closes only when the new work ends
  it("the run is started again after that stop: the late answer of the earlier send does not end the new work, and the repair closes only when the new work ends", async () => {
    const { transitionRunStatus } = await import("../run-transition");
    const { handleFirstDispatchTaskState } = await import("../execution");
    const { readAgentRunById } = await import("../store");
    const { parkedRunId, repairId, repairRunId, authority } = await parkRepairAtPublishCard();
    const held = holdTheSend();
    const first = allow(repairRunId);
    await untilSending(repairRunId, held);
    await pool(`UPDATE ${T("agent_runs")} SET pause_claim_expires_at = now() - interval '1 second' WHERE id = $1`, [repairRunId]);
    expect(await stop(repairRunId, authority)).toBe("stopped");
    let leg: number | undefined;
    await transitionRunStatus(repairRunId, "stopped", "queued", undefined, authority);
    await transitionRunStatus(repairRunId, "queued", "running",
      { dispatch: { attemptId: randomUUID() }, onLegStarted: (n) => { leg = n; } }, authority);

    held.answer(FAILED());
    expect(await first).toEqual({ ok: true, resumed: true });
    expect(await runRow(repairRunId)).toMatchObject({ status: "running", leg: 3, legEnded: false });
    await sweepOnce();
    expect(await repairRow(repairId), "the repair was closed while its run worked again").toEqual({ status: "dispatched", ended_notice: null });

    await handleFirstDispatchTaskState({
      runId: repairRunId, run: (await readAgentRunById(repairRunId))!, fromStatus: "running", authority, leg, task: FAILED(),
    });
    expect(await runRow(repairRunId)).toMatchObject({ status: "failed", leg: 3, legEnded: true });
    await sweepOnce();
    expect(await repairRow(repairId)).toEqual({ status: "escalated", ended_notice: "sent" });
    expect(await statusOf(parkedRunId)).toBe("completed");
  }, 60_000);
});

/**
 * cinatra#5959 — a repair run finishes, and its work goes to the next review.
 *
 * A request for changes on a review starts a repair run that makes the work
 * again. While the repair is open, the review orchestration leaves the repair
 * run's answer PENDING on purpose ("awaiting-response"): the review that decides
 * it is the repair's successor gate, which the repair completer opens once the
 * repair run has FINISHED. The hold for produced work counted that pending answer
 * as unreviewed work and parked the repair run in `pending_approval`; the
 * completer read a parked run as waiting for a person and left the repair open.
 * Each waited for the other, so the next revision was never put up for review.
 *
 * The road is driven through the real stores, against a real Postgres: an
 * automatic review gate, a typed request for changes with a producer that can
 * repair, the repair dispatch, the repair run's answer, the executor's own hold
 * before its terminal write, and the repair completer. The answer and the base
 * are of the app-owned CMS snapshot type, the fixture the generic completer's
 * own suite accepts (lifecycle-repair-cms-base-generic-completion-3862).
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided. Run with:
 *   SUPABASE_DB_URL=postgres://user:pass@localhost:5432/db \
 *     pnpm --filter @cinatra-ai/agents test:integration repair-run-finishes-5959
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";

import {
  producedEventId,
  type ArtifactProducedEvent,
  type ProducedEventEmitter,
} from "@/lib/lifecycle/lifecycle-produced-event";
import { autoReviewTaskId } from "@/lib/lifecycle/lifecycle-orchestration";
import { LIFECYCLE_REVIEW_ORCHESTRATION_ENV } from "@/lib/lifecycle/lifecycle-activation";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const TEST_SCHEMA = "cinatra_test_repair_run_finishes_5959";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const q = (s: string) => s.replaceAll('"', '""');
const ORG = "org-5959";
const MEMBER_USER = "user-5959-member";
const MANIFEST_REPAIR_CAPABLE = JSON.stringify({ repairCapable: true });
const CMS_SNAPSHOT_EMITTER: ProducedEventEmitter = "object_cms_snapshot_capture";
const CMS_SNAPSHOT_TYPE = "@cinatra-ai/objects:cms-content-snapshot";
const CMS_FIELDS_MIME = "application/vnd.cinatra.cms-fields+json";

/** An org-write authority is a structural `{ orgId, can }`, the shape the host
 *  mints for the agent-run dispatcher (produced-review-ordering precedent). */
const AUTHORITY = { orgId: ORG, can: () => true };

let outboxStore: typeof import("../lifecycle-produced-outbox-store");
let gateStore: typeof import("../artifact-review-gate-store");
let orch: typeof import("../lifecycle-review-orchestration-store");
let crStore: typeof import("../lifecycle-review-changes-requested-store");
let dispatchStore: typeof import("../lifecycle-repair-dispatch-store");
let completion: typeof import("../lifecycle-repair-producer-completion-store");
let hold: typeof import("../run-produced-review-hold");
let effectHold: typeof import("../lifecycle-effect-hold-store");
let transition: typeof import("../run-transition");
let dbMod: typeof import("../db");

async function pool(text: string, values: unknown[] = []) {
  return dbMod.agentBuilderPool.query(text, values);
}

function producedEvent(over: Partial<ArtifactProducedEvent> & { producerRunId: string }): ArtifactProducedEvent {
  const artifactId = over.artifactId ?? `art-${randomUUID()}`;
  const representationRevisionId = over.representationRevisionId ?? `rev-${randomUUID()}`;
  return {
    eventId: producedEventId(artifactId, representationRevisionId),
    orgId: ORG,
    artifactId,
    representationRevisionId,
    eventKind: "artifact_produced",
    emitter: "createSemanticArtifact",
    producerAgentId: null,
    originKind: "agent_produced",
    destinationClass: "external_publish",
    continuationMode: "async_effects_gated",
    continuationAddress: null,
    ...over,
  };
}

/** The repair run's answer: its object row, substance and representation, marked
 * with the run that wrote it, plus the outbox row that announces it. */
async function writeRunAnswer(runId: string): Promise<{ artifactId: string; representationRevisionId: string }> {
  const artifactId = `art-${randomUUID()}`;
  const revisionId = `rev-${randomUUID()}`;
  const resourceId = `res-${randomUUID()}`;
  await pool(
    `INSERT INTO "${q(TEST_SCHEMA)}"."objects" (id, type, data, org_id) VALUES ($1, $2, $3::jsonb, $4)`,
    [artifactId, CMS_SNAPSHOT_TYPE, JSON.stringify({ artifactType: "file", mime: CMS_FIELDS_MIME, latestRepresentationRevisionId: revisionId }), ORG],
  );
  await pool(
    `INSERT INTO "${q(TEST_SCHEMA)}"."resource" (id, org_id, kind, substance_key, mime, size_bytes, created_by, metadata)
     VALUES ($1, $2, 'blob', $3, $4, 11, NULL, '{}'::jsonb)`,
    [resourceId, ORG, `blob:answer-${artifactId}`, CMS_FIELDS_MIME],
  );
  await pool(
    `INSERT INTO "${q(TEST_SCHEMA)}"."representation" (id, org_id, artifact_id, resource_id, revision, form, created_by_run_id)
     VALUES ($1, $2, $3, $4, 1, 'file', $5)`,
    [revisionId, ORG, artifactId, resourceId, runId],
  );
  await outboxStore.emitArtifactProduced(
    producedEvent({ artifactId, representationRevisionId: revisionId, producerRunId: runId }),
    dbMod.db,
  );
  return { artifactId, representationRevisionId: revisionId };
}

async function runStatus(runId: string): Promise<string | undefined> {
  const r = await pool(`SELECT status FROM "${q(TEST_SCHEMA)}"."agent_runs" WHERE id=$1`, [runId]);
  return (r.rows[0] as { status: string } | undefined)?.status;
}

async function repairRow(repairId: string) {
  const r = await pool(
    `SELECT status, successor_gate_id, successor_artifact_id FROM "${q(TEST_SCHEMA)}"."lifecycle_repair" WHERE id=$1`,
    [repairId],
  );
  return r.rows[0] as { status: string; successor_gate_id: string | null; successor_artifact_id: string | null } | undefined;
}

async function gateRow(gateId: string) {
  const r = await pool(
    `SELECT status, pinned_targets FROM "${q(TEST_SCHEMA)}"."artifact_review_gates" WHERE id=$1`,
    [gateId],
  );
  return r.rows[0] as { status: string; pinned_targets: Array<{ artifactId: string }> } | undefined;
}

/** An automatic review of a captured CMS snapshot, a typed request for changes
 * with a producer that can repair, and the repair dispatch. The repair run is
 * then running, as the worker leaves it when it has claimed the run. */
async function driveToRunningRepairRun(): Promise<{ repairId: string; repairRunId: string; baseArtifactId: string }> {
  const templateId = `tmpl-${randomUUID()}`;
  await pool(
    `INSERT INTO "${q(TEST_SCHEMA)}"."agent_templates"
       (id, org_id, owner_level, owner_id, name, source_nl, compiled_plan, input_schema, approval_policy, package_name, lifecycle_config)
     VALUES ($1,$2,'organization',$2,'seed','seed','[]','{}','{}',$3,$4)`,
    [templateId, ORG, `@cinatra-ai/repair-5959-${randomUUID()}-agent`, MANIFEST_REPAIR_CAPABLE],
  );
  const producerRunId = `run-${randomUUID()}`;
  await pool(
    `INSERT INTO "${q(TEST_SCHEMA)}"."agent_runs" (id, template_id, org_id, run_by, input_params) VALUES ($1,$2,$3,$4,'{}')`,
    [producerRunId, templateId, ORG, MEMBER_USER],
  );
  const base = producedEvent({ producerRunId, emitter: CMS_SNAPSHOT_EMITTER });
  await pool(`INSERT INTO "${q(TEST_SCHEMA)}"."objects" (id, type, data, org_id) VALUES ($1, $2, '{}'::jsonb, $3)`, [
    base.artifactId,
    CMS_SNAPSHOT_TYPE,
    ORG,
  ]);
  await outboxStore.emitArtifactProduced(base, dbMod.db);

  await orch.sweepReviewOrchestration({ limit: 50 });
  const baseTaskId = autoReviewTaskId(base.eventId);
  expect(await gateStore.readReviewGate(producerRunId, baseTaskId)).not.toBeNull();
  const cr = await crStore.recordReviewSurfaceChangesRequested({
    runId: producerRunId,
    reviewTaskId: baseTaskId,
    baseTarget: { artifactId: base.artifactId, representationRevisionId: base.representationRevisionId },
    currentBaseRevisionId: base.representationRevisionId,
    feedback: "fix the title",
  });
  if (!cr.ok) throw new Error(`changes-request failed: ${cr.error}`);
  expect(cr.route.kind).toBe("producer_repair");
  expect((await dispatchStore.dispatchPendingProducerRepairs()).dispatched).toBe(1);
  const repairRunId = dispatchStore.repairRunId(cr.repairId);
  await pool(`UPDATE "${q(TEST_SCHEMA)}"."agent_runs" SET status='running' WHERE id=$1`, [repairRunId]);
  return { repairId: cr.repairId, repairRunId, baseArtifactId: base.artifactId };
}

/** The terminal payload the executor builds. */
function terminalPayload() {
  return [{ kind: "wayflow_response", a2aTaskId: `task-${randomUUID()}`, output: "the repaired work" }];
}

/** What the executor does at the end of a run: ask the hold, and write the
 * terminal status only when nothing holds the run. */
async function finishLikeTheExecutor(runId: string) {
  const outcome = await hold.holdRunForProducedReview(
    { runId, orgId: ORG, fromStatus: "running", stepResults: terminalPayload(), withheld: { status: "completed" } },
    AUTHORITY,
  );
  if (!outcome.held) await transition.transitionRunStatus(runId, "running", "completed", undefined, AUTHORITY);
  return outcome;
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

  const authAdmin = new Client({ connectionString: DB_URL });
  await authAdmin.connect();
  await authAdmin.query(
    `INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $2, $3, now()) ON CONFLICT (id) DO NOTHING`,
    [ORG, ORG, ORG],
  );
  await authAdmin.query(
    `INSERT INTO public."user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
     VALUES ($1, $2, $3, false, now(), now()) ON CONFLICT (id) DO NOTHING`,
    [MEMBER_USER, MEMBER_USER, `${MEMBER_USER}@5959.test`],
  );
  await authAdmin.query(
    `INSERT INTO public."member" (id, "organizationId", "userId", role, "createdAt")
     VALUES ($1, $2, $3, 'member', now()) ON CONFLICT (id) DO NOTHING`,
    [`m-5959-${ORG}`, ORG, MEMBER_USER],
  );
  await authAdmin.end();

  outboxStore = await import("../lifecycle-produced-outbox-store");
  gateStore = await import("../artifact-review-gate-store");
  orch = await import("../lifecycle-review-orchestration-store");
  crStore = await import("../lifecycle-review-changes-requested-store");
  dispatchStore = await import("../lifecycle-repair-dispatch-store");
  completion = await import("../lifecycle-repair-producer-completion-store");
  hold = await import("../run-produced-review-hold");
  effectHold = await import("../lifecycle-effect-hold-store");
  transition = await import("../run-transition");
  dbMod = await import("../db");
  // The executor's inline drain rides the boot-registered runner slot; wire it as
  // the system-loops boot phase does, so the hold takes the real path.
  (globalThis as { __cinatraLifecycleReviewRunner?: Record<string, unknown> }).__cinatraLifecycleReviewRunner = {
    drainProducedProductionForRun: async (input: { orgId: string; runId: string; limit?: number }) => {
      await orch.drainProducedProductionForRun(input);
    },
    withProducedProductionLock: orch.withProducedProductionLock,
  };
}, 120_000);

beforeEach(async () => {
  if (!HAS_DB) return;
  process.env[LIFECYCLE_REVIEW_ORCHESTRATION_ENV] = "on";
  // Each case reads its own repair, so no dispatched repair of an earlier case is
  // left in the completer's scan.
  await pool(`UPDATE "${q(TEST_SCHEMA)}"."lifecycle_repair" SET status='stale' WHERE status='dispatched'`);
});

afterAll(async () => {
  if (!HAS_DB) return;
  delete process.env[LIFECYCLE_REVIEW_ORCHESTRATION_ENV];
  delete (globalThis as { __cinatraLifecycleReviewRunner?: unknown }).__cinatraLifecycleReviewRunner;
  await dbMod?.agentBuilderPool?.end().catch(() => {});
  const admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS "${q(TEST_SCHEMA)}" CASCADE`).catch(() => {});
  await admin.end().catch(() => {});
  const authAdmin = new Client({ connectionString: DB_URL });
  await authAdmin.connect();
  await authAdmin.query(`DELETE FROM public."member" WHERE "userId" = $1`, [MEMBER_USER]).catch(() => {});
  await authAdmin.query(`DELETE FROM public."user" WHERE id = $1`, [MEMBER_USER]).catch(() => {});
  await authAdmin.query(`DELETE FROM public."organization" WHERE id = $1`, [ORG]).catch(() => {});
  await authAdmin.end().catch(() => {});
  delete (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized;
});

describe.skipIf(!HAS_DB)("cinatra#5959 — a repair run finishes and its work goes to the next review", () => {
  it("the repair run reaches its terminal status, the repair closes as repaired, and the review of the next revision is open", async () => {
    const ctx = await driveToRunningRepairRun();
    const answer = await writeRunAnswer(ctx.repairRunId);

    await finishLikeTheExecutor(ctx.repairRunId);
    await completion.completeDispatchedProducerRepairs({ limit: 50 });

    // red-first-expect: expected 'pending_approval' to be 'completed'
    expect(await runStatus(ctx.repairRunId)).toBe("completed");
    const repair = await repairRow(ctx.repairId);
    expect(repair?.status).toBe("repaired");
    expect(repair?.successor_artifact_id).toBe(ctx.baseArtifactId);
    expect(repair?.successor_gate_id).not.toBeNull();
    const successor = await gateRow(repair!.successor_gate_id!);
    expect(successor?.status).toBe("pending");
    expect(successor?.pinned_targets.map((t) => t.artifactId)).toEqual([ctx.baseArtifactId]);
    // The repair run's own write never escaped review: its outward effect is
    // still held, fail-closed.
    expect((await effectHold.isArtifactEffectHeld(answer)).held).toBe(true);
  });

  it("a repair run an earlier build parked on its own answer is released by the release drain, and its repair then closes", async () => {
    const ctx = await driveToRunningRepairRun();
    await writeRunAnswer(ctx.repairRunId);
    // The park the hold took before this fix: the run waits in `pending_approval`
    // carrying the terminal write it withheld.
    await pool(
      `UPDATE "${q(TEST_SCHEMA)}"."agent_runs"
         SET status='pending_approval', produced_review_park=$2, step_results=$3
       WHERE id=$1`,
      [
        ctx.repairRunId,
        JSON.stringify({ status: "completed" }),
        JSON.stringify([{ kind: "wayflow_response", output: "the repaired work", lifecycle_review_withheld_terminal: { status: "completed" } }]),
      ],
    );

    const releasable = (await hold.listReleasableHeldRuns(200)).some((r) => r.runId === ctx.repairRunId);
    // red-first-expect: expected false to be true
    expect(releasable).toBe(true);
    expect(await hold.releaseHeldRun(ctx.repairRunId, AUTHORITY)).toEqual({ released: true, terminal: "completed" });
    await completion.completeDispatchedProducerRepairs({ limit: 50 });
    expect(await runStatus(ctx.repairRunId)).toBe("completed");
    expect((await repairRow(ctx.repairId))?.status).toBe("repaired");
  });

  // red-first-pin: a run whose id only looks like a repair run's is still held on its pending work
  it("a run whose id only looks like a repair run's is still held on its pending work", async () => {
    const runId = `lifecycle-repair-run:${randomUUID()}`;
    await pool(
      `INSERT INTO "${q(TEST_SCHEMA)}"."agent_runs" (id, template_id, org_id, status, run_by, input_params)
       VALUES ($1,$2,$3,'running',$4,'{}')`,
      [runId, `tmpl-${randomUUID()}`, ORG, MEMBER_USER],
    );
    await writeRunAnswer(runId);

    const outcome = await hold.holdRunForProducedReview(
      {
        runId,
        orgId: ORG,
        fromStatus: "running",
        stepResults: terminalPayload(),
        withheld: { status: "completed" },
        // No orchestration: the answer stays pending, as it does while a sweep has not run.
        drain: async () => {},
      },
      AUTHORITY,
    );

    expect(outcome).toEqual({ held: true, reason: "awaiting-orchestration" });
    expect(await runStatus(runId)).toBe("pending_approval");
  });
});

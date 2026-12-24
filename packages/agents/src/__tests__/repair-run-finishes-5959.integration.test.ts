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
 * The hold is right and stays: a repair run may write more than its answer, and
 * every other write needs its ordinary review before the run may end. The
 * completer reads a run parked on its own work as finished producing.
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
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";

import {
  producedEventId,
  type ArtifactProducedEvent,
  type ProducedEventEmitter,
} from "@/lib/lifecycle/lifecycle-produced-event";
import { autoReviewTaskId } from "@/lib/lifecycle/lifecycle-orchestration";
import { LIFECYCLE_REVIEW_ORCHESTRATION_ENV } from "@/lib/lifecycle/lifecycle-activation";
import { runPostgresQueriesSync } from "@/lib/postgres-sync";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

// The dispatch queues the repair run's job; no worker runs here, so nothing is queued.
vi.mock("@/lib/background-jobs", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  enqueueBackgroundJob: vi.fn(async () => undefined),
}));

// The real re-file door, with a step a test may put right before it: what another
// writer does after the completer has read the reviewed artifact.
const refileDoor = vi.hoisted(() => ({ before: null as (() => void) | null }));
vi.mock("@/lib/artifacts/artifact-revision-append", async (orig) => {
  const real = await orig<typeof import("@/lib/artifacts/artifact-revision-append")>();
  return {
    ...real,
    refileRevisionOntoArtifact: (input: Parameters<typeof real.refileRevisionOntoArtifact>[0]) => {
      refileDoor.before?.();
      return real.refileRevisionOntoArtifact(input);
    },
  };
});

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
async function writeRunAnswer(
  runId: string,
  mime = CMS_FIELDS_MIME,
): Promise<{ artifactId: string; representationRevisionId: string }> {
  const artifactId = `art-${randomUUID()}`;
  const revisionId = `rev-${randomUUID()}`;
  const resourceId = `res-${randomUUID()}`;
  await pool(
    `INSERT INTO "${q(TEST_SCHEMA)}"."objects" (id, type, data, org_id) VALUES ($1, $2, $3::jsonb, $4)`,
    [artifactId, CMS_SNAPSHOT_TYPE, JSON.stringify({ artifactType: "file", mime, latestRepresentationRevisionId: revisionId }), ORG],
  );
  await pool(
    `INSERT INTO "${q(TEST_SCHEMA)}"."resource" (id, org_id, kind, substance_key, mime, size_bytes, created_by, metadata)
     VALUES ($1, $2, 'blob', $3, $4, 11, NULL, '{}'::jsonb)`,
    [resourceId, ORG, `blob:answer-${artifactId}`, mime],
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

/** The run's next revision of an artifact that exists, as the append road leaves it. */
async function reviseAsRun(
  runId: string,
  artifactId: string,
  revisionId = `rev-${randomUUID()}`,
): Promise<{ artifactId: string; representationRevisionId: string }> {
  const resourceId = `res-${randomUUID()}`;
  await pool(
    `INSERT INTO "${q(TEST_SCHEMA)}"."resource" (id, org_id, kind, substance_key, mime, size_bytes, created_by, metadata)
     VALUES ($1, $2, 'blob', $3, $4, 11, NULL, '{}'::jsonb)`,
    [resourceId, ORG, `blob:revision-${revisionId}`, CMS_FIELDS_MIME],
  );
  await pool(
    `INSERT INTO "${q(TEST_SCHEMA)}"."representation" (id, org_id, artifact_id, resource_id, revision, form, created_by_run_id)
     SELECT $1::text, $2::text, $3::text, $4::text, COALESCE(MAX(revision), 0) + 1, 'file', $5::text
       FROM "${q(TEST_SCHEMA)}"."representation" WHERE org_id=$2::text AND artifact_id=$3::text`,
    [revisionId, ORG, artifactId, resourceId, runId],
  );
  await pool(
    `UPDATE "${q(TEST_SCHEMA)}"."objects"
        SET data = data || jsonb_build_object('latestRepresentationRevisionId', $2::text) WHERE id=$1`,
    [artifactId, revisionId],
  );
  await outboxStore.emitArtifactProduced(
    producedEvent({ artifactId, representationRevisionId: revisionId, producerRunId: runId, emitter: "artifact_revision_append" }),
    dbMod.db,
  );
  return { artifactId, representationRevisionId: revisionId };
}

/** Moves the event of one write a minute back, so every other write is later. */
async function writtenEarlier(write: { artifactId: string; representationRevisionId: string }) {
  await pool(
    `UPDATE "${q(TEST_SCHEMA)}"."artifact_produced_outbox" SET created_at = created_at - interval '1 minute' WHERE event_id=$1`,
    [producedEventId(write.artifactId, write.representationRevisionId)],
  );
}

/** The substance each revision of an artifact binds, oldest first. */
async function substancesOf(artifactId: string): Promise<string[]> {
  const r = await pool(
    `SELECT resource_id FROM "${q(TEST_SCHEMA)}"."representation" WHERE artifact_id=$1 ORDER BY revision`,
    [artifactId],
  );
  return (r.rows as Array<{ resource_id: string }>).map((row) => row.resource_id);
}

/** The revision the review was raised on, as a row of its own; the artifact points at it. */
async function seedReviewedRevision(ctx: { repairId: string; baseArtifactId: string }): Promise<{ resourceId: string }> {
  const resourceId = `res-${randomUUID()}`;
  await pool(
    `INSERT INTO "${q(TEST_SCHEMA)}"."resource" (id, org_id, kind, substance_key, mime, size_bytes, created_by, metadata)
     VALUES ($1, $2, 'blob', $3, $4, 11, NULL, '{}'::jsonb)`,
    [resourceId, ORG, `blob:reviewed-${resourceId}`, CMS_FIELDS_MIME],
  );
  await pool(
    `INSERT INTO "${q(TEST_SCHEMA)}"."representation" (id, org_id, artifact_id, resource_id, revision, form)
     SELECT base_representation_revision_id, org_id, base_artifact_id, $2::text, 1, 'file'
       FROM "${q(TEST_SCHEMA)}"."lifecycle_repair" WHERE id=$1`,
    [ctx.repairId, resourceId],
  );
  await pool(
    `UPDATE "${q(TEST_SCHEMA)}"."objects" o
        SET data = o.data || jsonb_build_object('latestRepresentationRevisionId', r.base_representation_revision_id)
       FROM "${q(TEST_SCHEMA)}"."lifecycle_repair" r WHERE r.id=$1 AND o.id=r.base_artifact_id`,
    [ctx.repairId],
  );
  return { resourceId };
}

/** The revision an artifact's own envelope points at. */
async function pointerOf(artifactId: string): Promise<string | null> {
  const r = await pool(
    `SELECT data->>'latestRepresentationRevisionId' AS pointer FROM "${q(TEST_SCHEMA)}"."objects" WHERE id=$1`,
    [artifactId],
  );
  return (r.rows[0] as { pointer: string | null }).pointer;
}

/** The repair run ends, its last leg's end recorded, and the completer looks once. */
async function endRunAndComplete(runId: string) {
  await pool(
    `UPDATE "${q(TEST_SCHEMA)}"."agent_runs"
        SET status='completed', execution_attempt_id='att-1', execution_leg=1, execution_leg_ended_at=now() WHERE id=$1`,
    [runId],
  );
  return completion.completeDispatchedProducerRepairs({ limit: 50 });
}

async function answerRow(repairId: string) {
  const r = await pool(
    `SELECT status, successor_artifact_id, successor_representation_revision_id, change_summary, ended_notice
       FROM "${q(TEST_SCHEMA)}"."lifecycle_repair" WHERE id=$1`,
    [repairId],
  );
  return r.rows[0] as Record<string, string | null>;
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

/** A person decides every review still pending on `runId`'s own work, as the
 * decision commit leaves a gate (resolved, a disposition, a fingerprint). */
async function decidePendingGatesOf(runId: string, disposition: (gateId: string) => "approve" | "reject") {
  const pending = await pool(
    `SELECT id FROM "${q(TEST_SCHEMA)}"."artifact_review_gates" WHERE run_id=$1 AND status='pending'`,
    [runId],
  );
  expect(pending.rows.length).toBeGreaterThan(0);
  for (const { id } of pending.rows as Array<{ id: string }>) {
    await pool(
      `UPDATE "${q(TEST_SCHEMA)}"."artifact_review_gates"
          SET status='resolved', disposition=$2, fingerprint=$3, resolved_at=now()
        WHERE id=$1 AND status='pending'`,
      [id, disposition(id), `fp-${randomUUID()}`],
    );
  }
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
  it("the repair run parked on its own work is taken as finished: the repair closes as repaired, the review of the next revision opens, and the run ends once its own review is decided", async () => {
    const ctx = await driveToRunningRepairRun();
    const answer = await writeRunAnswer(ctx.repairRunId);

    // The hold is unchanged: the run parks on its own work, as any run does.
    expect(await finishLikeTheExecutor(ctx.repairRunId)).toEqual({ held: true, reason: "awaiting-orchestration" });
    await completion.completeDispatchedProducerRepairs({ limit: 50 });

    const repair = await repairRow(ctx.repairId);
    // red-first-expect: expected 'dispatched' to be 'repaired'
    expect(repair?.status).toBe("repaired");
    expect(repair?.successor_artifact_id).toBe(ctx.baseArtifactId);
    expect(repair?.successor_gate_id).not.toBeNull();
    const successor = await gateRow(repair!.successor_gate_id!);
    expect(successor?.status).toBe("pending");
    expect(successor?.pinned_targets.map((t) => t.artifactId)).toEqual([ctx.baseArtifactId]);
    // The run has not reached its end, and its own write never escaped review.
    expect(await runStatus(ctx.repairRunId)).toBe("pending_approval");
    expect((await effectHold.isArtifactEffectHeld(answer)).held).toBe(true);

    // The review of its own work opens like any other; once decided, the release
    // drain performs the terminal write the run withheld.
    await orch.sweepReviewOrchestration({ limit: 50 });
    expect(await hold.releaseHeldRun(ctx.repairRunId, AUTHORITY)).toEqual({ released: false, reason: "still-held" });
    await decidePendingGatesOf(ctx.repairRunId, () => "approve");
    expect(await hold.releaseHeldRun(ctx.repairRunId, AUTHORITY)).toEqual({ released: true, terminal: "completed" });
    expect(await runStatus(ctx.repairRunId)).toBe("completed");
  });

  it("SIBLING: a repair run that writes two outputs: the one on the reviewed artifact is the repair's successor, the other gets an ordinary review, the run does not end before that review is decided, and a rejection of it fails the run", async () => {
    const ctx = await driveToRunningRepairRun();
    const sibling = await writeRunAnswer(ctx.repairRunId);
    // The other write is the answer: the next revision of the reviewed artifact (cinatra#6861).
    await reviseAsRun(ctx.repairRunId, ctx.baseArtifactId);
    await writtenEarlier(sibling);

    expect((await finishLikeTheExecutor(ctx.repairRunId)).held).toBe(true);
    await completion.completeDispatchedProducerRepairs({ limit: 50 });
    const repair = await repairRow(ctx.repairId);
    // red-first-expect: expected 'dispatched' to be 'repaired'
    expect(repair?.status).toBe("repaired");
    expect(repair?.successor_artifact_id).toBe(ctx.baseArtifactId);
    expect(await runStatus(ctx.repairRunId)).toBe("pending_approval");

    await orch.sweepReviewOrchestration({ limit: 50 });
    const siblingGates = await pool(
      `SELECT id FROM "${q(TEST_SCHEMA)}"."artifact_review_gates"
        WHERE run_id=$1 AND status='pending' AND pinned_targets @> $2::jsonb`,
      [ctx.repairRunId, JSON.stringify([{ artifactId: sibling.artifactId }])],
    );
    expect(siblingGates.rows).toHaveLength(1);
    expect((await effectHold.isArtifactEffectHeld(sibling)).held).toBe(true);
    expect(await hold.releaseHeldRun(ctx.repairRunId, AUTHORITY)).toEqual({ released: false, reason: "still-held" });
    expect(await runStatus(ctx.repairRunId)).toBe("pending_approval");

    const siblingGateId = (siblingGates.rows[0] as { id: string }).id;
    await decidePendingGatesOf(ctx.repairRunId, (gateId) => (gateId === siblingGateId ? "reject" : "approve"));
    expect(await hold.releaseHeldRun(ctx.repairRunId, AUTHORITY)).toEqual({ released: true, terminal: "failed" });
    expect(await runStatus(ctx.repairRunId)).toBe("failed");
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

// The answer of a repair is the run's write for the REVIEWED artifact, never
// simply the run's last write.
describe.skipIf(!HAS_DB)("cinatra#6861 — which write of a repair run answers the repair", () => {
  const NOT_TIED = /nothing that answers for the reviewed artifact/;

  it("the reviewed artifact written FIRST and another artifact after it: the reviewed artifact's own revision is the answer", async () => {
    const ctx = await driveToRunningRepairRun();
    const own = await reviseAsRun(ctx.repairRunId, ctx.baseArtifactId);
    await writeRunAnswer(ctx.repairRunId);
    await writtenEarlier(own);

    await endRunAndComplete(ctx.repairRunId);

    // The other artifact's content is not a revision of the reviewed one.
    // red-first-expect: to have a length of 1 but got 2
    expect(await substancesOf(ctx.baseArtifactId)).toHaveLength(1);
    expect(await answerRow(ctx.repairId)).toMatchObject({
      status: "repaired",
      successor_artifact_id: ctx.baseArtifactId,
      successor_representation_revision_id: own.representationRevisionId,
    });
  });

  // red-first-pin: the reviewed artifact written LAST: its own revision is the answer
  it("the reviewed artifact written LAST: its own revision is the answer", async () => {
    const ctx = await driveToRunningRepairRun();
    const other = await writeRunAnswer(ctx.repairRunId);
    const own = await reviseAsRun(ctx.repairRunId, ctx.baseArtifactId);
    await writtenEarlier(other);

    await endRunAndComplete(ctx.repairRunId);

    expect(await substancesOf(ctx.baseArtifactId)).toHaveLength(1);
    expect(await answerRow(ctx.repairId)).toMatchObject({
      status: "repaired",
      successor_artifact_id: ctx.baseArtifactId,
      successor_representation_revision_id: own.representationRevisionId,
    });
  });

  it("NO write for the reviewed artifact but two others: nothing is filed onto it, the repair ends as not repaired and its notice is owed", async () => {
    const ctx = await driveToRunningRepairRun();
    await writtenEarlier(await writeRunAnswer(ctx.repairRunId));
    await writeRunAnswer(ctx.repairRunId);

    const summary = await endRunAndComplete(ctx.repairRunId);

    // red-first-expect: to deeply equal []
    expect(await substancesOf(ctx.baseArtifactId)).toEqual([]);
    expect(summary).toEqual({ scanned: 1, completed: 0, pending: 0, unresolved: 0, escalated: 1, failed: 0 });
    expect(await answerRow(ctx.repairId)).toMatchObject({
      status: "escalated",
      successor_artifact_id: null,
      change_summary: expect.stringMatching(NOT_TIED),
      ended_notice: "owed",
    });
  });

  it("the run's only write revises ANOTHER artifact that existed before it: that content is not filed onto the reviewed one", async () => {
    const ctx = await driveToRunningRepairRun();
    // An artifact another run made.
    const existing = await writeRunAnswer(`run-${randomUUID()}`);
    await reviseAsRun(ctx.repairRunId, existing.artifactId);

    await endRunAndComplete(ctx.repairRunId);

    // red-first-expect: to deeply equal []
    expect(await substancesOf(ctx.baseArtifactId)).toEqual([]);
    expect(await answerRow(ctx.repairId)).toMatchObject({
      status: "escalated",
      change_summary: expect.stringMatching(NOT_TIED),
    });
  });

  // red-first-pin: ONE new artifact of an accepted type is still filed onto the reviewed artifact, by its latest revision
  it("ONE new artifact of an accepted type is still filed onto the reviewed artifact, by its latest revision", async () => {
    const ctx = await driveToRunningRepairRun();
    const draft = await writeRunAnswer(ctx.repairRunId);
    await reviseAsRun(ctx.repairRunId, draft.artifactId);
    await writtenEarlier(draft);

    await endRunAndComplete(ctx.repairRunId);

    expect(await answerRow(ctx.repairId)).toMatchObject({
      status: "repaired",
      successor_artifact_id: ctx.baseArtifactId,
    });
    expect(await substancesOf(ctx.baseArtifactId)).toEqual([(await substancesOf(draft.artifactId))[1]]);
  });

  it("one new artifact of an accepted type and a later one of a type the reviewed artifact refuses: the accepted one is filed", async () => {
    const ctx = await driveToRunningRepairRun();
    const accepted = await writeRunAnswer(ctx.repairRunId);
    await writeRunAnswer(ctx.repairRunId, "image/png");
    await writtenEarlier(accepted);

    await endRunAndComplete(ctx.repairRunId);

    // red-first-expect: to deeply equal
    expect(await substancesOf(ctx.baseArtifactId)).toEqual(await substancesOf(accepted.artifactId));
    expect((await answerRow(ctx.repairId)).status).toBe("repaired");
  });

  // red-first-pin: one new artifact written 500 times is one artifact: its latest revision is filed
  it("one new artifact written 500 times is one artifact: its latest revision is filed", async () => {
    const ctx = await driveToRunningRepairRun();
    const answer = await writeRunAnswer(ctx.repairRunId);
    await pool(
      `INSERT INTO "${q(TEST_SCHEMA)}"."representation" (id, org_id, artifact_id, resource_id, revision, form, created_by_run_id)
       SELECT id || '-' || n, org_id, artifact_id, resource_id, 1 + n, form, created_by_run_id
         FROM "${q(TEST_SCHEMA)}"."representation", generate_series(1, 498) AS n WHERE artifact_id = $1`,
      [answer.artifactId],
    );
    await pool(
      `INSERT INTO "${q(TEST_SCHEMA)}"."artifact_produced_outbox"
         (event_id, org_id, artifact_id, representation_revision_id, emitter, producer_run_id, origin_kind,
          destination_class, continuation_mode, status, created_at)
       SELECT event_id || '-' || n, org_id, artifact_id, representation_revision_id || '-' || n, 'artifact_revision_append',
              producer_run_id, origin_kind, destination_class, continuation_mode, 'processed', created_at
         FROM "${q(TEST_SCHEMA)}"."artifact_produced_outbox", generate_series(1, 498) AS n
        WHERE artifact_id = $1`,
      [answer.artifactId],
    );
    await reviseAsRun(ctx.repairRunId, answer.artifactId);
    const written = await substancesOf(answer.artifactId);
    expect(written).toHaveLength(500);

    await endRunAndComplete(ctx.repairRunId);

    expect((await answerRow(ctx.repairId)).status).toBe("repaired");
    expect(await substancesOf(ctx.baseArtifactId)).toEqual([written[499]]);
  });

  it("an artifact that existed WITHOUT a revision and got its first one from this run is not this run's new artifact", async () => {
    const ctx = await driveToRunningRepairRun();
    const existing = `art-${randomUUID()}`;
    await pool(
      `INSERT INTO "${q(TEST_SCHEMA)}"."objects" (id, type, data, org_id) VALUES ($1, $2, '{"artifactType":"file"}'::jsonb, $3)`,
      [existing, CMS_SNAPSHOT_TYPE, ORG],
    );
    await reviseAsRun(ctx.repairRunId, existing);

    await endRunAndComplete(ctx.repairRunId);

    // red-first-expect: to deeply equal []
    expect(await substancesOf(ctx.baseArtifactId)).toEqual([]);
    expect(await answerRow(ctx.repairId)).toMatchObject({
      status: "escalated",
      change_summary: expect.stringMatching(NOT_TIED),
      ended_notice: "owed",
    });
  });

  it.each([
    ["at the same time as", "0 seconds"],
    ["a minute before", "1 minute"],
  ])("the final revision's event, dated %s the draft's and with a smaller id: the final revision is filed", async (_, behind) => {
    const ctx = await driveToRunningRepairRun();
    const draft = await writeRunAnswer(ctx.repairRunId);
    const draftEvent = producedEventId(draft.artifactId, draft.representationRevisionId);
    let finalId = `rev-${randomUUID()}`;
    while (producedEventId(draft.artifactId, finalId) >= draftEvent) finalId = `rev-${randomUUID()}`;
    await reviseAsRun(ctx.repairRunId, draft.artifactId, finalId);
    await pool(
      `UPDATE "${q(TEST_SCHEMA)}"."artifact_produced_outbox"
          SET created_at = date_trunc('second', now()) - CASE WHEN event_id = $2 THEN interval '0' ELSE $3::interval END
        WHERE artifact_id = $1`,
      [draft.artifactId, draftEvent, behind],
    );

    await endRunAndComplete(ctx.repairRunId);

    // red-first-expect: to deeply equal
    expect(await substancesOf(ctx.baseArtifactId)).toEqual([(await substancesOf(draft.artifactId))[1]]);
    expect((await answerRow(ctx.repairId)).status).toBe("repaired");
  });

  it("a write whose revision cannot be read is no answer: the repair ends as not repaired", async () => {
    const ctx = await driveToRunningRepairRun();
    await writeRunAnswer(ctx.repairRunId);
    await outboxStore.emitArtifactProduced(producedEvent({ producerRunId: ctx.repairRunId }), dbMod.db);

    await endRunAndComplete(ctx.repairRunId);

    // red-first-expect: to match object
    expect(await answerRow(ctx.repairId)).toMatchObject({
      status: "escalated",
      change_summary: expect.stringMatching(NOT_TIED),
    });
    expect(await substancesOf(ctx.baseArtifactId)).toEqual([]);
  });

  // red-first-pin: a reviewed artifact that has a revision keeps it below the run's own write to it
  it("a reviewed artifact that has a revision keeps it below the run's own write to it", async () => {
    const ctx = await driveToRunningRepairRun();
    const reviewed = await seedReviewedRevision(ctx);
    const own = await reviseAsRun(ctx.repairRunId, ctx.baseArtifactId);

    await endRunAndComplete(ctx.repairRunId);

    expect(await answerRow(ctx.repairId)).toMatchObject({
      status: "repaired",
      successor_representation_revision_id: own.representationRevisionId,
    });
    const filed = await substancesOf(ctx.baseArtifactId);
    expect(filed).toHaveLength(2);
    expect(filed[0]).toBe(reviewed.resourceId);
    expect(await pointerOf(ctx.baseArtifactId)).toBe(own.representationRevisionId);
  });

  // red-first-pin: a reviewed artifact that has a revision keeps it below the filed answer, and points at the answer
  it("a reviewed artifact that has a revision keeps it below the filed answer, and points at the answer", async () => {
    const ctx = await driveToRunningRepairRun();
    const reviewed = await seedReviewedRevision(ctx);
    const answer = await writeRunAnswer(ctx.repairRunId);

    await endRunAndComplete(ctx.repairRunId);

    const row = await answerRow(ctx.repairId);
    expect(row.status).toBe("repaired");
    expect(await substancesOf(ctx.baseArtifactId)).toEqual([
      reviewed.resourceId,
      ...(await substancesOf(answer.artifactId)),
    ]);
    expect(await pointerOf(ctx.baseArtifactId)).toBe(row.successor_representation_revision_id);
  });
});

// A repair whose run is over reaches an end; it is never read again for ever.
describe.skipIf(!HAS_DB)("cinatra#6861 — an ended run whose answer can never be filed ends its repair", () => {
  it("the run's only write is of a type the reviewed artifact refuses: the repair ends with that reason and its notice is owed", async () => {
    const ctx = await driveToRunningRepairRun();
    await writeRunAnswer(ctx.repairRunId, "image/png");

    const summary = await endRunAndComplete(ctx.repairRunId);

    // red-first-expect: to deeply equal
    expect(summary).toEqual({ scanned: 1, completed: 0, pending: 0, unresolved: 0, escalated: 1, failed: 0 });
    expect(await answerRow(ctx.repairId)).toMatchObject({
      status: "escalated",
      change_summary: expect.stringMatching(/cannot be a new revision of the reviewed artifact \(accepts-mismatch\)$/),
      ended_notice: "owed",
    });
    expect(await substancesOf(ctx.baseArtifactId)).toEqual([]);
    expect((await completion.completeDispatchedProducerRepairs({ limit: 50 })).scanned).toBe(0);
  });

  it("the run's write IS the reviewed revision: the repair ends with that reason and its notice is owed", async () => {
    const ctx = await driveToRunningRepairRun();
    await seedReviewedRevision(ctx);
    await pool(
      `UPDATE "${q(TEST_SCHEMA)}"."artifact_produced_outbox"
          SET producer_run_id=$2, emitter='createSemanticArtifact' WHERE artifact_id=$1`,
      [ctx.baseArtifactId, ctx.repairRunId],
    );

    await endRunAndComplete(ctx.repairRunId);

    // red-first-expect: to match object
    expect(await answerRow(ctx.repairId)).toMatchObject({
      status: "escalated",
      change_summary: expect.stringMatching(/\(successor-equals-base\)$/),
      ended_notice: "owed",
    });
  });

  it("the reviewed artifact was deleted: the repair ends as stale, and nothing is filed", async () => {
    const ctx = await driveToRunningRepairRun();
    await writeRunAnswer(ctx.repairRunId);
    await pool(`UPDATE "${q(TEST_SCHEMA)}"."objects" SET deleted_at=now() WHERE id=$1`, [ctx.baseArtifactId]);

    await endRunAndComplete(ctx.repairRunId);

    // red-first-expect: to be 'stale'
    expect((await answerRow(ctx.repairId)).status).toBe("stale");
    expect(await substancesOf(ctx.baseArtifactId)).toEqual([]);
  });

  it("the reviewed artifact is deleted after the completer read it and before the re-file: the repair ends as stale, without a notice", async () => {
    const ctx = await driveToRunningRepairRun();
    await writeRunAnswer(ctx.repairRunId);
    refileDoor.before = () => {
      runPostgresQueriesSync({
        connectionString: DB_URL,
        queries: [
          { text: `UPDATE "${q(TEST_SCHEMA)}"."objects" SET deleted_at=now() WHERE id=$1`, values: [ctx.baseArtifactId] },
        ],
      });
    };
    try {
      await endRunAndComplete(ctx.repairRunId);
    } finally {
      refileDoor.before = null;
    }

    // red-first-expect: to match object
    expect(await answerRow(ctx.repairId)).toMatchObject({ status: "stale", ended_notice: null });
    expect(await substancesOf(ctx.baseArtifactId)).toEqual([]);
  });
});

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
 * are of a record type the suite registers, the fixture the generic completer's
 * own suite uses too (lifecycle-repair-cms-base-generic-completion-3862).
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
} from "@/lib/lifecycle/lifecycle-produced-event";
import { autoReviewTaskId } from "@/lib/lifecycle/lifecycle-orchestration";
import { LIFECYCLE_REVIEW_ORCHESTRATION_ENV } from "@/lib/lifecycle/lifecycle-activation";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

// The dispatch queues the repair run's job; no worker runs here, so nothing is queued.
vi.mock("@/lib/background-jobs", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  enqueueBackgroundJob: vi.fn(async () => undefined),
}));

// What happens after the completer's first look and before the escalation takes its lock. Everything else is the real store.
const beforeTheLock = vi.hoisted(() => ({ run: null as null | (() => Promise<void>) }));
vi.mock("../lifecycle-repair-dispatch-store", async (orig) => {
  const real = await orig<typeof import("../lifecycle-repair-dispatch-store")>();
  return {
    ...real,
    escalateRepairOfEndedRun: async (...args: Parameters<typeof real.escalateRepairOfEndedRun>) => {
      const happens = beforeTheLock.run;
      beforeTheLock.run = null;
      await happens?.();
      return real.escalateRepairOfEndedRun(...args);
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
const RECORD_TYPE = "@acme/made-up-record-artifact:record";
const RECORD_MIME = "application/vnd.acme.record+json";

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
async function writeRunAnswer(runId: string, mime: string = RECORD_MIME): Promise<{ artifactId: string; representationRevisionId: string }> {
  const artifactId = `art-${randomUUID()}`;
  const revisionId = `rev-${randomUUID()}`;
  const resourceId = `res-${randomUUID()}`;
  await pool(
    `INSERT INTO "${q(TEST_SCHEMA)}"."objects" (id, type, data, org_id) VALUES ($1, $2, $3::jsonb, $4)`,
    [artifactId, RECORD_TYPE, JSON.stringify({ artifactType: "file", mime, latestRepresentationRevisionId: revisionId }), ORG],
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

/** The run's pending reviews that pin `artifactId`, each with every artifact it pins. */
async function pendingGatesOver(runId: string, artifactId: string) {
  const r = await pool(
    `SELECT id, pinned_targets FROM "${q(TEST_SCHEMA)}"."artifact_review_gates"
      WHERE run_id=$1 AND status='pending' AND pinned_targets @> $2::jsonb`,
    [runId, JSON.stringify([{ artifactId }])],
  );
  return (r.rows as Array<{ id: string; pinned_targets: Array<{ artifactId: string }> }>).map((g) => ({
    id: g.id,
    pinned: g.pinned_targets.map((t) => t.artifactId),
  }));
}

async function gateRow(gateId: string) {
  const r = await pool(
    `SELECT status, pinned_targets FROM "${q(TEST_SCHEMA)}"."artifact_review_gates" WHERE id=$1`,
    [gateId],
  );
  return r.rows[0] as { status: string; pinned_targets: Array<{ artifactId: string }> } | undefined;
}

/** An automatic review of a record of the suite's type, a typed request for changes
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
  const base = producedEvent({ producerRunId });
  await pool(`INSERT INTO "${q(TEST_SCHEMA)}"."objects" (id, type, data, org_id) VALUES ($1, $2, '{}'::jsonb, $3)`, [
    base.artifactId,
    RECORD_TYPE,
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
  // The suite's own record type: a file whose one accepted form is a JSON record.
  const { objectTypeRegistry } = await import("@cinatra-ai/objects/registry");
  const { z } = await import("zod");
  objectTypeRegistry.register(
    {
      type: RECORD_TYPE,
      category: "report",
      schema: z.object({}).passthrough(),
      lifecycle: { sources: ["agent"], mutableBy: [] },
      renderers: { listRow: null, card: null, detail: null },
      isArtifact: { accepts: { file: { mimeTypes: [RECORD_MIME] } } },
      dispositions: {
        projection: "artifact-safe",
        pinnable: true,
        snapshotPolicy: "none",
        sensitivity: "normal",
        mutability: "record",
      },
    } as never,
    "@acme/made-up-record-artifact",
  );
}, 120_000);

beforeEach(async () => {
  if (!HAS_DB) return;
  process.env[LIFECYCLE_REVIEW_ORCHESTRATION_ENV] = "on";
  beforeTheLock.run = null;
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

  it("SIBLING: a repair run that writes two outputs: the reviewed artifact's new revision is the repair's successor, the other gets an ordinary review, the run does not end before that review is decided, and a rejection of it fails the run", async () => {
    const ctx = await driveToRepairOfRevisionOne();
    const sibling = await writeRunAnswer(ctx.repairRunId);
    await reviseReviewed(ctx.repairRunId, ctx.baseArtifactId, 2);

    expect((await finishLikeTheExecutor(ctx.repairRunId)).held).toBe(true);
    await completion.completeDispatchedProducerRepairs({ limit: 50 });
    const repair = await repairRow(ctx.repairId);
    expect(repair?.status).toBe("repaired");
    expect(repair?.successor_artifact_id).toBe(ctx.baseArtifactId);
    expect(await runStatus(ctx.repairRunId)).toBe("pending_approval");

    await orch.sweepReviewOrchestration({ limit: 50 });
    const siblingGates = await pendingGatesOver(ctx.repairRunId, sibling.artifactId);
    expect(siblingGates.map((g) => g.pinned)).toEqual([[sibling.artifactId]]);
    expect((await effectHold.isArtifactEffectHeld(sibling)).held).toBe(true);
    expect(await hold.releaseHeldRun(ctx.repairRunId, AUTHORITY)).toEqual({ released: false, reason: "still-held" });
    expect(await runStatus(ctx.repairRunId)).toBe("pending_approval");

    const siblingGateId = siblingGates[0]!.id;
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

/** One more revision of `artifactId`, as `runId` leaves it: the revision, the
 * artifact\x27s pointer on it, and the event that announces it. */
async function writeRevision(runId: string, artifactId: string, revision: number, representationRevisionId: string) {
  const resourceId = `res-${randomUUID()}`;
  await pool(
    `INSERT INTO "${q(TEST_SCHEMA)}"."resource" (id, org_id, kind, substance_key, mime, size_bytes, created_by, metadata)
     VALUES ($1, $2, \x27blob\x27, $3, $4, 11, NULL, \x27{}\x27::jsonb)`,
    [resourceId, ORG, `blob:revision-${representationRevisionId}`, RECORD_MIME],
  );
  await pool(
    `INSERT INTO "${q(TEST_SCHEMA)}"."representation" (id, org_id, artifact_id, resource_id, revision, form, created_by_run_id)
     VALUES ($1, $2, $3, $4, $5, \x27file\x27, $6)`,
    [representationRevisionId, ORG, artifactId, resourceId, revision, runId],
  );
  await pool(`UPDATE "${q(TEST_SCHEMA)}"."objects" SET data = data || $2::jsonb WHERE id = $1`, [
    artifactId,
    JSON.stringify({ artifactType: "file", mime: RECORD_MIME, latestRepresentationRevisionId: representationRevisionId }),
  ]);
}

/** A repair run\x27s further write of the reviewed artifact itself. */
async function reviseReviewed(runId: string, artifactId: string, revision: number): Promise<string> {
  const representationRevisionId = `rev-${randomUUID()}`;
  await writeRevision(runId, artifactId, revision, representationRevisionId);
  await outboxStore.emitArtifactProduced(
    producedEvent({ artifactId, representationRevisionId, producerRunId: runId, emitter: "artifact_revision_append" }),
    dbMod.db,
  );
  return representationRevisionId;
}

async function ageEvent(artifactId: string, representationRevisionId: string) {
  await pool(
    `UPDATE "${q(TEST_SCHEMA)}"."artifact_produced_outbox" SET created_at = created_at - interval \x271 minute\x27 WHERE event_id=$1`,
    [producedEventId(artifactId, representationRevisionId)],
  );
}

async function revisionsOf(artifactId: string) {
  const r = await pool(
    `SELECT id, revision, resource_id FROM "${q(TEST_SCHEMA)}"."representation" WHERE artifact_id=$1 ORDER BY revision`,
    [artifactId],
  );
  return r.rows as Array<{ id: string; revision: number; resource_id: string }>;
}

async function pointerOf(artifactId: string) {
  const r = await pool(
    `SELECT data->>\x27latestRepresentationRevisionId\x27 AS pointer FROM "${q(TEST_SCHEMA)}"."objects" WHERE id=$1`,
    [artifactId],
  );
  return (r.rows[0] as { pointer: string | null }).pointer;
}

/** A running repair run whose reviewed artifact holds its reviewed revision 1. */
async function driveToRepairOfRevisionOne() {
  const ctx = await driveToRunningRepairRun();
  const reviewed = await pool(
    `SELECT representation_revision_id AS id FROM "${q(TEST_SCHEMA)}"."artifact_produced_outbox" WHERE artifact_id=$1`,
    [ctx.baseArtifactId],
  );
  await writeRevision(`run-${randomUUID()}`, ctx.baseArtifactId, 1, (reviewed.rows[0] as { id: string }).id);
  return ctx;
}

/** The run's one leg recorded its own end, as the executor leaves it: nothing more is written. */
async function recordTheRunIsOver(runId: string) {
  await pool(
    `UPDATE "${q(TEST_SCHEMA)}"."agent_runs"
        SET execution_attempt_id = 'att-1', execution_leg = 1, execution_leg_ended_at = now() WHERE id = $1`,
    [runId],
  );
}

async function endingOf(repairId: string) {
  const r = await pool(
    `SELECT status, ended_notice, successor_gate_id, change_summary FROM "${q(TEST_SCHEMA)}"."lifecycle_repair" WHERE id=$1`,
    [repairId],
  );
  const { change_summary: changeSummary, ...row } = r.rows[0] as { status: string; change_summary: string | null };
  return { ...row, reason: dispatchStore.dispatchEscalationReason({ status: row.status, changeSummary }) };
}

async function completeTheRepair(ctx: { repairId: string; repairRunId: string }) {
  await finishLikeTheExecutor(ctx.repairRunId);
  await completion.completeDispatchedProducerRepairs({ limit: 50 });
  const repair = await repairRow(ctx.repairId);
  const pinned = repair?.successor_gate_id ? (await gateRow(repair.successor_gate_id))?.pinned_targets : undefined;
  return { repair, pinned: pinned as Array<{ artifactId: string; representationRevisionId: string }> | undefined };
}

describe.skipIf(!HAS_DB)("cinatra#6861 — the write of the reviewed artifact answers the repair", () => {
  it("the reviewed artifact written first and another artifact after it: the reviewed artifact\x27s own content is the successor and the other is left alone", async () => {
    const ctx = await driveToRepairOfRevisionOne();
    const own = await reviseReviewed(ctx.repairRunId, ctx.baseArtifactId, 2);
    await ageEvent(ctx.baseArtifactId, own);
    const other = await writeRunAnswer(ctx.repairRunId);

    const { repair, pinned } = await completeTheRepair(ctx);
    expect(repair?.status).toBe("repaired");
    expect((await revisionsOf(ctx.baseArtifactId)).map((r) => r.revision)).toEqual([1, 2]);
    expect(pinned).toMatchObject([{ artifactId: ctx.baseArtifactId, representationRevisionId: own }]);
    expect(await pointerOf(ctx.baseArtifactId)).toBe(own);
    expect((await revisionsOf(other.artifactId)).map((r) => r.id)).toEqual([other.representationRevisionId]);
    expect(await pointerOf(other.artifactId)).toBe(other.representationRevisionId);
  });

  // red-first-pin: the write order main already answers rightly
  it("another artifact written first and the reviewed artifact after it: the same successor", async () => {
    const ctx = await driveToRepairOfRevisionOne();
    const other = await writeRunAnswer(ctx.repairRunId);
    await ageEvent(other.artifactId, other.representationRevisionId);
    const own = await reviseReviewed(ctx.repairRunId, ctx.baseArtifactId, 2);

    const { repair, pinned } = await completeTheRepair(ctx);
    expect(repair?.status).toBe("repaired");
    expect((await revisionsOf(ctx.baseArtifactId)).map((r) => r.revision)).toEqual([1, 2]);
    expect(pinned).toMatchObject([{ artifactId: ctx.baseArtifactId, representationRevisionId: own }]);
    expect((await revisionsOf(other.artifactId)).map((r) => r.id)).toEqual([other.representationRevisionId]);
  });

  it("the reviewed artifact written twice: the write of the highest revision is taken at the claim, also when the draft\x27s event is the later one", async () => {
    const ctx = await driveToRepairOfRevisionOne();
    const draft = await reviseReviewed(ctx.repairRunId, ctx.baseArtifactId, 2);
    const final = await reviseReviewed(ctx.repairRunId, ctx.baseArtifactId, 3);
    await ageEvent(ctx.baseArtifactId, final);
    await writeRunAnswer(ctx.repairRunId);

    const { repair, pinned } = await completeTheRepair(ctx);
    expect(repair?.status).toBe("repaired");
    expect((await revisionsOf(ctx.baseArtifactId)).map((r) => r.revision)).toEqual([1, 2, 3]);
    expect(pinned).toMatchObject([{ artifactId: ctx.baseArtifactId, representationRevisionId: final }]);
    expect(pinned?.[0]?.representationRevisionId).not.toBe(draft);
  });

  // red-first-pin: a run with no write for the reviewed artifact is answered as before
  it("one new artifact and no write for the reviewed one: its content is filed onto the reviewed artifact", async () => {
    const ctx = await driveToRepairOfRevisionOne();
    const answer = await writeRunAnswer(ctx.repairRunId);

    const { repair, pinned } = await completeTheRepair(ctx);
    expect(repair?.status).toBe("repaired");
    const revisions = await revisionsOf(ctx.baseArtifactId);
    expect(revisions.map((r) => r.revision)).toEqual([1, 2]);
    expect(revisions[1]?.resource_id).toBe((await revisionsOf(answer.artifactId))[0]?.resource_id);
    expect(pinned).toMatchObject([{ artifactId: ctx.baseArtifactId, representationRevisionId: revisions[1]!.id }]);
    expect(await pointerOf(ctx.baseArtifactId)).toBe(revisions[1]!.id);
  });

  it("several new artifacts and no write for the reviewed one: none is filed onto it, the repair stays open while the run may still write, then ends as not repaired and says why, and each artifact gets its own review", async () => {
    const ctx = await driveToRepairOfRevisionOne();
    const others = [await writeRunAnswer(ctx.repairRunId), await writeRunAnswer(ctx.repairRunId)];

    // No end of the run's execution is recorded yet: a write may still come.
    const open = await completeTheRepair(ctx);
    // red-first-expect: expected 'repaired' to be 'dispatched'
    expect(open.repair?.status).toBe("dispatched");

    await recordTheRunIsOver(ctx.repairRunId);
    await completion.completeDispatchedProducerRepairs({ limit: 50 });
    expect(await endingOf(ctx.repairId)).toEqual({
      status: "escalated",
      ended_notice: "owed",
      successor_gate_id: null,
      reason: "the repair run wrote several artifacts and none of them is the reviewed one",
    });
    expect((await revisionsOf(ctx.baseArtifactId)).map((r) => r.revision)).toEqual([1]);
    expect(await pointerOf(ctx.baseArtifactId)).toBe((await revisionsOf(ctx.baseArtifactId))[0]!.id);

    await orch.sweepReviewOrchestration({ limit: 50 });
    // One review each, pinning that artifact alone: never one review over both.
    const gates = [
      ...(await pendingGatesOver(ctx.repairRunId, others[0]!.artifactId)),
      ...(await pendingGatesOver(ctx.repairRunId, others[1]!.artifactId)),
    ];
    expect(gates.map((g) => g.pinned)).toEqual([[others[0]!.artifactId], [others[1]!.artifactId]]);
    expect(new Set(gates.map((g) => g.id)).size).toBe(2);
  });

  it.each(["final", "draft"] as const)("one new artifact written twice is one artifact: its highest revision is filed onto the reviewed one, the %s's event being the later one", async (later) => {
    const ctx = await driveToRepairOfRevisionOne();
    const answer = await writeRunAnswer(ctx.repairRunId);
    const final = await reviseReviewed(ctx.repairRunId, answer.artifactId, 2);
    await ageEvent(answer.artifactId, later === "final" ? answer.representationRevisionId : final);

    const { repair } = await completeTheRepair(ctx);
    expect(repair?.status).toBe("repaired");
    const revisions = await revisionsOf(ctx.baseArtifactId);
    expect(revisions.map((r) => r.revision)).toEqual([1, 2]);
    const filed = (await revisionsOf(answer.artifactId)).find((r) => r.resource_id === revisions[1]?.resource_id);
    // red-first-expect: expected 1 to be 2
    expect(filed?.revision).toBe(2);
  });

  // red-first-pin: one new artifact of a type the reviewed one does not accept
  it("one new artifact of a type the reviewed one does not accept: nothing is filed, the refusal is logged and the repair stays open", async () => {
    const ctx = await driveToRepairOfRevisionOne();
    await writeRunAnswer(ctx.repairRunId, "text/html");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { repair } = await completeTheRepair(ctx);
      expect(repair?.status).toBe("dispatched");
      expect(repair?.successor_gate_id).toBeNull();
      expect(errors.mock.calls.map((c) => String(c[0])).filter((m) => m.includes(ctx.repairId) && m.includes("accepts-mismatch"))).toHaveLength(1);
    } finally {
      errors.mockRestore();
    }
    expect((await revisionsOf(ctx.baseArtifactId)).map((r) => r.revision)).toEqual([1]);
  });

  it("one new artifact of an accepted type and one of another type: both count, so the run has no answer and nothing is filed", async () => {
    const ctx = await driveToRepairOfRevisionOne();
    const picture = await writeRunAnswer(ctx.repairRunId, "text/html");
    await ageEvent(picture.artifactId, picture.representationRevisionId);
    await writeRunAnswer(ctx.repairRunId);
    await recordTheRunIsOver(ctx.repairRunId);

    const { repair } = await completeTheRepair(ctx);
    // red-first-expect: expected 'repaired' to be 'escalated'
    expect(repair?.status).toBe("escalated");
    expect((await endingOf(ctx.repairId)).reason).toBe("the repair run wrote several artifacts and none of them is the reviewed one");
    expect((await revisionsOf(ctx.baseArtifactId)).map((r) => r.revision)).toEqual([1]);
  });

  it("a retry writes two other artifacts between the completer's first look and the lock: the reason recorded is what the lock's own reading found", async () => {
    const ctx = await driveToRepairOfRevisionOne();
    await recordTheRunIsOver(ctx.repairRunId);
    beforeTheLock.run = async () => {
      await writeRunAnswer(ctx.repairRunId);
      await writeRunAnswer(ctx.repairRunId);
      await pool(`UPDATE "${q(TEST_SCHEMA)}"."agent_runs" SET execution_leg = 2, execution_leg_ended_at = now() WHERE id = $1`, [ctx.repairRunId]);
    };

    await completeTheRepair(ctx);
    expect(beforeTheLock.run).toBeNull();
    const ending = await endingOf(ctx.repairId);
    // red-first-expect: expected null to be 'the repair run wrote
    expect(ending.reason).toBe("the repair run wrote several artifacts and none of them is the reviewed one");
    expect(ending).toMatchObject({ status: "escalated", ended_notice: "owed", successor_gate_id: null });
  });

  // red-first-pin: a retry writes the answer between
  it("a retry writes the answer between the completer's first look and the lock: the repair is not ended, and the next pass files the answer", async () => {
    const ctx = await driveToRepairOfRevisionOne();
    await recordTheRunIsOver(ctx.repairRunId);
    beforeTheLock.run = async () => {
      await writeRunAnswer(ctx.repairRunId);
    };

    expect((await completeTheRepair(ctx)).repair?.status).toBe("dispatched");
    expect(beforeTheLock.run).toBeNull();
    await completion.completeDispatchedProducerRepairs({ limit: 50 });
    expect((await repairRow(ctx.repairId))?.status).toBe("repaired");
    expect((await revisionsOf(ctx.baseArtifactId)).map((r) => r.revision)).toEqual([1, 2]);
  });

  // red-first-pin: no write at all
  it("no write at all: the repair ends as not repaired and says that the run ended without new work", async () => {
    const ctx = await driveToRepairOfRevisionOne();
    await recordTheRunIsOver(ctx.repairRunId);

    await completeTheRepair(ctx);
    expect(await endingOf(ctx.repairId)).toEqual({
      status: "escalated",
      ended_notice: "owed",
      successor_gate_id: null,
      reason: "the repair run ended without new work",
    });
    expect((await revisionsOf(ctx.baseArtifactId)).map((r) => r.revision)).toEqual([1]);
  });
});

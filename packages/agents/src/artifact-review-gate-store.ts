import "server-only";
import { electCurrentReviewGate } from "./run-step-rail";

// ---------------------------------------------------------------------------
// artifact-review-gate-store (cinatra#1796, epic #1620 S13)
//
// The persistence half of the #1795/#1807 generic artifact-review surface — the
// EMITTING GATE that pins immutable review targets, the run/gate read ports the
// preparation + decision PURE cores consume, and the ATOMIC decision commit
// (gate CAS + audit rows + reject→tombstone disposition record + the
// exactly-once-persisted resume intent, in ONE transaction). #1807 shipped the
// pure cores and their
// injected-port contracts; THIS store supplies the live binding they were fenced
// against, and the emit primitive a reviewer workflow calls at gate creation.
//
//   emitArtifactReviewGate   — PIN a run's review targets at gate creation. One
//                              row per (run_id, review_task_id); idempotent on a
//                              re-emit of the SAME pinned set, fail-closed on a
//                              DIFFERENT set (never silently overwrite a pin a
//                              reviewer may already be acting on).
//   readGatePinnedTargets    — the PREPARATION core's gate port: pending (+ the
//                              frozen pinned set) | resolved (+ the SAME frozen
//                              set, which the read-only history reading draws) |
//                              not-found.
//   readReviewGateState      — the DECISION core's gate port: pending (+ pinned
//                              set) | resolved (+ resolving fingerprint) |
//                              unavailable (absent → folded, so existence is not
//                              leaked).
//   commitReviewDecision     — the DECISION core's `commit` port: persist the
//                              plan in ONE transaction (terminal gate CAS stamping
//                              the fingerprint + disposition, audit rows, reject
//                              tombstone dispositions, and the resume outbox
//                              intent). Returns committed | already-resolved
//                              (matching-fingerprint race) | conflict; THROWS on a
//                              persistence failure so the core aborts with nothing
//                              committed (zero partial commit).
//   claimPendingResumeIntents / markResumeIntentDelivered — the lease drain the
//                              resume-delivery worker uses (0071 outbox-lease
//                              precedent). The intent is persisted EXACTLY ONCE
//                              (PK gate_id) but delivery is AT-LEAST-ONCE — a
//                              worker can send then crash before marking done and
//                              the expired lease is re-claimed — so the downstream
//                              resume consumer (the A2A/HITL resume, downstream of
//                              THIS slice) must be idempotent per gate. The actual
//                              resume SEND is not built here; this store owns the
//                              durable intent + the recoverable lease.
//   readReviewGate / readResumeIntent / readDispositions — inspection readers.
// ---------------------------------------------------------------------------

import { createHash, randomUUID } from "node:crypto";
import { and, desc, eq, getTableColumns, gte, inArray, isNotNull, isNull, lt, lte, or, sql } from "drizzle-orm";
import type { PrimitiveActorContext } from "@cinatra-ai/mcp-client";

import { db } from "./db";
import { createdAtMicrosSql, isHumanDecisionFingerprint } from "./declared-review-pause";
import type { GuardedRunTx } from "./org-write-run-seam";
import { readLatestDecisionForRun } from "./publish-decision-store";
import { dispatchAutoGateResolved } from "./run-wait-notifier";
// THE PARK'S OWN READING (cinatra#3046), from the module that writes the marker.
// Re-exported below for the seed route, which reads this module already and must
// be able to answer the park from the run row it holds when a slot read fails.
import { isParkedOnProducedReview } from "./run-produced-review-hold";
import {
  agentRunPublishDecisions,
  agentRuns,
  artifactReviewGates,
  artifactReviewAudit,
  artifactReviewDispositions,
  artifactReviewResumeOutbox,
  suggestionDecisionLedger,
  suggestionApplicationOutbox,
  gateAdvisoryComments,
  artifactVerificationRecords,
  artifactProducedOutbox,
  lifecycleRepair,
  type PinnedReviewTargetRow,
} from "./schema";
import {
  enforceRunAccess,
  resolveEffectivePolicy,
  type ActorRoleHints,
  type RunForAccessCheck,
} from "./auth-policy";
import {
  readAgentRunById,
  readAgentTemplateById,
  readRunCoOwners,
} from "./store";
import { AuthzError } from "@/lib/authz/errors";

import {
  normalizeReviewTargets,
  declaredReviewPlan,
  baseReviewTaskId,
  pinnedDeclaredReviewPlan,
  sameDeclaredReviewPlan,
  type DeclaredReviewPlan,
  reviewTargetKey,
  MAX_REVIEW_TARGETS,
  type ArtifactReviewTarget,
  type ReviewAnswerEntry,
} from "@/lib/artifacts/artifact-review-target";
import type {
  GatePinnedOutcome,
  RunAccessOutcome,
} from "@/lib/artifacts/artifact-review-preparation";
import type {
  ReviewCommitOutcome,
  ReviewDecisionCommitPlan,
  ReviewGateState,
  ReviewRunAccessOp,
} from "@/lib/artifacts/artifact-review-decision";

// ---------------------------------------------------------------------------
// Canonicalization — the stored pinned set is order-stable (sorted by the
// canonical target key), so a re-emit with reordered inputs is byte-identical
// and the idempotency comparison never trips on order (the decision core sorts
// the same way).
// ---------------------------------------------------------------------------

function byTargetKey(a: ArtifactReviewTarget, b: ArtifactReviewTarget): number {
  const ka = reviewTargetKey(a);
  const kb = reviewTargetKey(b);
  return ka < kb ? -1 : ka > kb ? 1 : 0;
}

function canonicalPinnedSet(targets: ArtifactReviewTarget[]): PinnedReviewTargetRow[] {
  return [...targets].sort(byTargetKey).map((t) => ({
    artifactId: t.artifactId,
    representationRevisionId: t.representationRevisionId,
  }));
}

function pinnedSetKey(targets: ReadonlyArray<PinnedReviewTargetRow>): string {
  return targets.map((t) => reviewTargetKey(t)).join("");
}

function rowsToTargets(rows: ReadonlyArray<PinnedReviewTargetRow>): ArtifactReviewTarget[] {
  return rows.map((r) => ({
    artifactId: r.artifactId,
    representationRevisionId: r.representationRevisionId,
  }));
}

export class ArtifactReviewGateError extends Error {
  readonly code: "invalid-targets" | "pin-conflict";
  constructor(code: "invalid-targets" | "pin-conflict", message: string) {
    super(message);
    this.name = "ArtifactReviewGateError";
    this.code = code;
  }
}

// A drizzle query executor — the module-level `db` OR a `tx` handle from
// `db.transaction`. Both expose the identical query-builder surface, so the emit
// primitive can run STANDALONE (its own implicit statement) or ENLISTED in a
// caller's open transaction. The enlisted form is what makes the repair
// successor-gate emit + finalize ATOMIC (cinatra#2065 Seam A): a rollback before
// the caller's commit leaves NO gate row, so a fresh-target retry never strands a
// gate or hits a pin conflict.
export type GateStoreExecutor =
  | typeof db
  | Parameters<Parameters<typeof db.transaction>[0]>[0];

// ---------------------------------------------------------------------------
// The emitting gate.
// ---------------------------------------------------------------------------

export interface EmitReviewGateResult {
  gateId: string;
  /** The canonical pinned target set (order-stable). */
  targets: ArtifactReviewTarget[];
  /** True when the gate already existed with the SAME pinned set (idempotent
   * re-emit). */
  idempotent: boolean;
}

/**
 * PIN one artifact revision at gate creation. "Latest" is resolved by the
 * CALLER before it reaches here — this store freezes exactly what it is given, so
 * a reviewer approves the exact revision the gate froze (no review/serve TOCTOU).
 *
 * TRUST BOUNDARY — this is a TRUSTED, server-internal primitive, NOT a
 * client-reachable surface. It is invoked by the reviewer agent's OWN execution
 * (pre-interrupt target pinning, under the run's borrowed server-side authority)
 * or by a run-access-guarded server action — exactly as `writeHitlPrompt` and the
 * setup-interrupt status flip are invoked. The RESPONDER-side surfaces (the
 * preparation + decision binders, `enforceReviewRunAccess`) enforce run access
 * against the actual reviewing actor; the emitter, being the run itself, does not
 * re-authorize itself (a tautological self-check). The gate deliberately carries
 * NO FK to agent_runs (the auditor-review-companion precedent — synthetic ids +
 * run-row-churn tolerance), so emit does not require the run row to exist.
 *
 * Idempotent on (run_id, review_task_id): a re-emit of the SAME canonical pinned
 * set AND org returns the existing gate; a re-emit with a DIFFERENT set or a
 * DIFFERENT org is fail-closed (throws pin-conflict) — the gate is never silently
 * re-pinned, and never re-tagged to another org, under a reviewer.
 *
 * `executor` (cinatra#2065): the query handle the emit runs through — the
 * module-level `db` by default, or a caller's open `tx` so the emit is ATOMIC
 * with the caller's other writes (the repair successor-gate emit + finalize; the
 * insert AND the conflict reconcile read both run on it, so an in-transaction
 * re-emit sees the caller's own uncommitted rows). Existing callers pass none and
 * keep the standalone semantics unchanged.
 */
export async function emitArtifactReviewGate(input: {
  runId: string;
  orgId: string;
  reviewTaskId: string;
  targets: unknown;
  /** Optional gate TTL (cinatra#2039, epic #2037 S1). An AUTO-created review gate
   * passes an expiry so the lifecycle maintenance drain can resolve it per policy
   * (optional auto-resolve / required block+notify); a flow-authored gate passes
   * none (null — the expiry drain never touches it). Set only on the INSERT: a
   * re-emit onto an existing gate never re-stamps the expiry (idempotent pin). */
  expiresAt?: Date | null;
  /** cinatra#4762: the reset generation of the attempt the gate belongs to, carried by that attempt, never read from
   *  the run row at the raise: the executor passes the generation of the run record it read for the attempt; the
   *  produced-event drain passes the event's producer_run_generation. A null, a non-integer or an absent value (a
   *  caller with no attempt identity) is stamped -1, which never counts. "unknown": the output names no attempt (an
   *  event written before the column existed); the gate is stamped null, as a gate raised before the column existed,
   *  which the publish gate reads as generation 0 once settled and as holding every attempt while open. */
  runGeneration?: number | null | "unknown";
  /** cinatra#4762: a gate that continues a review of the same attempt (a failed verification's reopen, a repair's
   *  successor) takes the generation of the gate it continues, on the same run, read in the insert, null included (a
   *  gate of an unknown attempt continues as one). A missing gate, or one of another run, stamps -1. Wins over
   *  runGeneration. */
  successorOfGateId?: string;
  /** cinatra#5983: a gate reached in a sender's reply is written only while the run still holds that sender's token,
   *  checked under the run row's share lock in the gate's own transaction; a lost token writes nothing and throws
   *  SendFenceLostError. */
  sendFence?: import("./run-status").SendFence;
}, executor: GateStoreExecutor = db, plan?: DeclaredReviewPlan, answerOrder?: readonly ReviewAnswerEntry[]): Promise<EmitReviewGateResult> {
  const normalized = normalizeReviewTargets(input.targets);
  if (!normalized.ok) {
    throw new ArtifactReviewGateError("invalid-targets", normalized.error);
  }
  const pinned = canonicalPinnedSet(normalized.targets);
  if (plan) {
    const canonical = declaredReviewPlan({ runId: input.runId, orgId: input.orgId,
      reviewTaskId: plan.baseTaskId, targets: plan.legs.map(leg => leg.targets[0]) });
    const leg = canonical?.legs.find(leg => leg.reviewTaskId === input.reviewTaskId);
    if (!canonical || !sameDeclaredReviewPlan(plan, canonical) || !leg || pinned.length !== 1 ||
        reviewTargetKey(pinned[0]) !== reviewTargetKey(leg.targets[0])) {
      throw new ArtifactReviewGateError("invalid-targets", "The declared review plan does not bind this exact gate.");
    }
    // cinatra#6846: a waived artifact opens no gate, so the step's own gates record what the answer states.
    Object.assign(pinned[0], { declaredReviewPlan: canonical, ...(answerOrder ? { answerOrder } : {}) });
  }
  // Only NEW gates must be singleton. An exact replay of a grandfathered gate
  // is a read, not a mint: keep its original pins, status and decision untouched.
  // Keep the general normalizer's historical bound for readback and decisions.
  if (normalized.targets.length !== 1) {
    const existing = await readReviewGateVia(executor, input.runId, input.reviewTaskId);
    if (existing) {
      const existingPinned = canonicalPinnedSet(rowsToTargets(existing.pinnedTargets));
      if (existing.orgId !== input.orgId || pinnedSetKey(existingPinned) !== pinnedSetKey(pinned)) {
        throw new ArtifactReviewGateError(
          "pin-conflict",
          `Review gate ${input.reviewTaskId} on run ${input.runId} already belongs to another organization or target set.`,
        );
      }
      return { gateId: existing.id, targets: rowsToTargets(existingPinned), idempotent: true };
    }
    throw new ArtifactReviewGateError(
      "invalid-targets",
      "A review gate must pin exactly one artifact revision. Open a separate review for each artifact.",
    );
  }
  // cinatra#4762: the gate is written in one transaction (a savepoint of the caller's) that first takes the run row FOR
  // KEY SHARE, as every writer of the run's output does (lifecycle-emit.ts producerRunLockOps). A publishing call's
  // check reads the review fence and takes its decision under the same row FOR UPDATE, so this gate is committed before
  // that read (and seen there), or this transaction reads the call's claim after the lock and refuses.
  return executor.transaction(async (tx) => {
    await tx.execute(sql`select 1 from ${agentRuns} where ${agentRuns.id} = ${input.runId} for key share`);
    if (input.sendFence) {
      const { lockSendFenceInTx } = await import("./run-send-fence");
      await lockSendFenceInTx(tx as unknown as typeof db, input.runId, input.sendFence, `the review gate ${input.reviewTaskId}`);
    }
    const gateId = randomUUID();
    const [inserted] = await tx
      .insert(artifactReviewGates)
      .values({
        id: gateId,
        runId: input.runId,
        orgId: input.orgId,
        reviewTaskId: input.reviewTaskId,
        status: "pending",
        pinnedTargets: pinned,
        expiresAt: input.expiresAt ?? null,
        // cinatra#4762: the attempt the gate belongs to, as its caller carries it (see runGeneration and
        // successorOfGateId), never the run row's state at the raise: a delayed writer of an ended attempt would read
        // the next attempt there. A retry's reset raises the generation once, so a review of an ended attempt never
        // counts again. No attempt identity: -1.
        // -2 marks a continued gate with no generation inside the read; it is stored as null.
        runGeneration: typeof input.successorOfGateId === "string"
          ? sql`nullif(coalesce((select coalesce(prior_gate.run_generation, -2) from ${artifactReviewGates} prior_gate where prior_gate.id = ${input.successorOfGateId} and prior_gate.run_id = ${input.runId}), -1), -2)`
          : input.runGeneration === "unknown" ? null
          : Number.isSafeInteger(input.runGeneration) ? (input.runGeneration as number) : -1,
      })
      // One gate per (run, task) — the run_task_uniq index.
      .onConflictDoNothing({
        target: [artifactReviewGates.runId, artifactReviewGates.reviewTaskId],
      })
      .returning({ id: artifactReviewGates.id });

    if (inserted) {
      // No new review while a publishing call of the run holds its released decision: that call read the review
      // fence without this review (publish-decision-store claimPublishCall). Thrown inside the transaction, so the
      // insert rolls back; not a gate refusal (ArtifactReviewGateError), so no caller falls back to another gate.
      if (await publishCallInFlight(tx, input.runId)) {
        throw Object.assign(new Error("A publishing call of this run is in flight; no review opens until it ends."),
          { code: PUBLISH_CALL_IN_FLIGHT });
      }
      return { gateId: inserted.id, targets: rowsToTargets(pinned), idempotent: false };
    }

    // Conflict: a gate already exists for this (run, task). Idempotent iff the
    // pinned set AND org match; otherwise fail closed (never re-pin / re-tag). The
    // reconcile read runs on the SAME executor as the insert so an in-transaction
    // re-emit resolves against the caller's own (possibly uncommitted) row.
    const existing = await readReviewGateVia(tx, input.runId, input.reviewTaskId);
    if (!existing) {
      // Extremely narrow race (row vanished between insert-conflict and read).
      throw new ArtifactReviewGateError(
        "pin-conflict",
        `Review gate ${input.reviewTaskId} on run ${input.runId} could not be reconciled.`,
      );
    }
    if (existing.orgId !== input.orgId) {
      throw new ArtifactReviewGateError(
        "pin-conflict",
        `Review gate ${input.reviewTaskId} on run ${input.runId} is bound to a different org.`,
      );
    }
    const existingPinned = canonicalPinnedSet(rowsToTargets(existing.pinnedTargets));
    if (plan && !sameDeclaredReviewPlan(pinnedDeclaredReviewPlan(existing.pinnedTargets), plan)) {
      throw new ArtifactReviewGateError("pin-conflict", "The existing gate has no matching immutable declared review plan.");
    }
    if (pinnedSetKey(existingPinned) !== pinnedSetKey(pinned)) {
      throw new ArtifactReviewGateError(
        "pin-conflict",
        `Review gate ${input.reviewTaskId} on run ${input.runId} already pinned a different target set.`,
      );
    }
    return { gateId: existing.id, targets: rowsToTargets(existingPinned), idempotent: true };
  });
}

/** cinatra#4762: the code of the refusal of a new review while a publishing call of its run is in flight. */
export const PUBLISH_CALL_IN_FLIGHT = "publish_call_in_flight";

/** cinatra#4762: a decision of the run's current attempt has a publishing call in flight (publish-decision-store
 *  claimPublishCall). Read after the caller took the run row, so it sees every claim committed before that lock. */
async function publishCallInFlight(tx: GateStoreExecutor, runId: string): Promise<boolean> {
  const found = await tx.execute(sql`select 1 from ${agentRunPublishDecisions} call_claim
    join ${agentRuns} claim_run on claim_run.id = call_claim.run_id
    where call_claim.run_id = ${runId} and call_claim.calls_in_flight > 0
      and coalesce(call_claim.run_generation, claim_run.reset_generation) = claim_run.reset_generation
    limit 1`);
  return found.rows.length > 0;
}

// ---------------------------------------------------------------------------
// Read ports.
// ---------------------------------------------------------------------------

/** All required singleton rows become visible together. A later refusal or
 * crash rolls back the earlier inserts using the store's existing transaction.
 * Replays cannot change a previously frozen plan or accept a different revision,
 * and the answer order stays the one recorded when the rows were inserted. */
export async function emitDeclaredReviewGateFamily(input: {
  runId: string; orgId: string; reviewTaskId: string; targets: unknown;
  /** cinatra#4762: the raising attempt's reset generation; every leg carries it (see emitArtifactReviewGate). */
  runGeneration?: number | null;
  /** cinatra#5983: every leg carries the sender's token (see emitArtifactReviewGate). */
  sendFence?: import("./run-status").SendFence;
  /** cinatra#6846: what the step's answer states, when a review of the step is waived; every leg records it. */
  answerOrder?: readonly ReviewAnswerEntry[];
}): Promise<void> {
  const plan = declaredReviewPlan(input);
  if (!plan) throw new ArtifactReviewGateError("invalid-targets", "The declared review set cannot form exact singleton legs.");
  // Beside the waived artifacts the answer states exactly the plan's legs, in their order.
  const reviewed = input.answerOrder?.filter((entry) => !entry.waived).map(reviewTargetKey);
  if (reviewed && JSON.stringify(reviewed) !== JSON.stringify(plan.legs.map((leg) => reviewTargetKey(leg.targets[0])))) {
    throw new ArtifactReviewGateError("invalid-targets", "The answer order does not name the reviews of this step.");
  }
  await db.transaction(async tx => {
    // Read before any insert; extra or mismatched historical slots cannot be
    // reinterpreted as the current pause's exact required membership.
    const existing = (await listReviewGatesForRun(input.runId, tx))
      .filter(gate => baseReviewTaskId(gate.reviewTaskId) === plan.baseTaskId);
    for (const gate of existing) {
      const leg = plan.legs.find(leg => leg.reviewTaskId === gate.reviewTaskId);
      const pins = normalizeReviewTargets(gate.pinnedTargets);
      if (!leg || gate.orgId !== input.orgId || gate.pinnedTargets.length !== 1 || !pins.ok || pins.targets.length !== 1 ||
          reviewTargetKey(pins.targets[0]) !== reviewTargetKey(leg.targets[0]) ||
          !sameDeclaredReviewPlan(pinnedDeclaredReviewPlan(gate.pinnedTargets), plan)) {
        throw new ArtifactReviewGateError("pin-conflict", "The existing declared review membership cannot be verified.");
      }
    }
    for (const leg of plan.legs) {
      await emitArtifactReviewGate({ ...input, reviewTaskId: leg.reviewTaskId, targets: leg.targets }, tx, plan, input.answerOrder);
    }
  });
}

export interface ReviewGateRow {
  id: string;
  runId: string;
  orgId: string;
  reviewTaskId: string;
  status: "pending" | "resolved";
  pinnedTargets: PinnedReviewTargetRow[];
  disposition: string | null;
  fingerprint: string | null;
  resolvedBy: string | null;
  resolvedAt: Date | null;
  createdAt: Date;
  /** cinatra#4762 — the run's reset_generation when the gate was raised (-1: the run was not executing); null for a
   *  gate raised before the column existed. Set by `listReviewGatesForRun`. */
  runGeneration?: number | null;
  /** cinatra#4312 — `created_at` in microseconds since the epoch, as decimal text,
   * signed before 1970 (`createdAtMicrosSql`); set by `listReviewGatesForRun`. */
  createdAtMicros?: string;
}

/** cinatra#4762 — a review of a run with the gate that continues it after a change request: the successor the repair of
 *  this gate recorded in the gate's org (`lifecycle_repair.successor_gate_id`, one repair per gate), or null when no
 *  repair of it has finished. */
export type ReviewGateLineageRow = ReviewGateRow & { successorGateId: string | null; reproducedGeneration: number | null };

/** cinatra#4762 — every gate a run owns, as `listReviewGatesForRun` lists it, each with the successor gate its repair
 *  recorded, read in one statement, and the later attempt that reproduced exactly its pinned revisions
 *  (`reproducedGeneration`): the run's produced events of every pinned revision, in the gate's org, all stamped with
 *  one generation newer than the gate's. A retry that writes identical bytes reuses the revision and only restamps its
 *  event (lifecycle-emit buildProducedEventInsertOp), so the review of those bytes is a review of that attempt too.
 *  Null when a pinned revision has no such event, the events disagree, or the gate has no generation.
 *  A plain read; authorization is the caller's job, as for listReviewGatesForRun. */
export async function listReviewLineageForRun(runId: string, executor: GateStoreExecutor = db): Promise<ReviewGateLineageRow[]> {
  const rows = await executor
    .select({
      ...getTableColumns(artifactReviewGates),
      createdAtMicros: createdAtMicrosSql(artifactReviewGates.createdAt),
      successorGateId: lifecycleRepair.successorGateId,
    })
    .from(artifactReviewGates)
    .leftJoin(lifecycleRepair, and(eq(lifecycleRepair.gateId, artifactReviewGates.id), eq(lifecycleRepair.orgId, artifactReviewGates.orgId)))
    .where(eq(artifactReviewGates.runId, runId))
    .orderBy(artifactReviewGates.createdAt);
  const events = rows.length === 0 ? [] : await executor
    .select({
      orgId: artifactProducedOutbox.orgId,
      artifactId: artifactProducedOutbox.artifactId,
      representationRevisionId: artifactProducedOutbox.representationRevisionId,
      generation: artifactProducedOutbox.producerRunGeneration,
    })
    .from(artifactProducedOutbox)
    .where(eq(artifactProducedOutbox.producerRunId, runId));
  const reproducedGeneration = (row: (typeof rows)[number]): number | null => {
    const own = row.runGeneration;
    if (own == null) return null;
    const pinned = (row.pinnedTargets ?? []) as PinnedReviewTargetRow[];
    const stamps = pinned.map((t) => Math.max(-1, ...events
      .filter((e) => e.orgId === row.orgId && e.artifactId === t.artifactId && e.representationRevisionId === t.representationRevisionId)
      .map((e) => e.generation ?? -1)));
    const [first] = stamps;
    return first !== undefined && first > own && stamps.every((g) => g === first) ? first : null;
  };
  return rows.map((row) => ({
    id: row.id,
    runId: row.runId,
    orgId: row.orgId,
    reviewTaskId: row.reviewTaskId,
    status: row.status as "pending" | "resolved",
    pinnedTargets: row.pinnedTargets as PinnedReviewTargetRow[],
    disposition: row.disposition,
    fingerprint: row.fingerprint,
    resolvedBy: row.resolvedBy,
    resolvedAt: row.resolvedAt,
    createdAt: row.createdAt,
    createdAtMicros: row.createdAtMicros,
    runGeneration: row.runGeneration,
    successorGateId: row.successorGateId ?? null,
    reproducedGeneration: reproducedGeneration(row),
  }));
}

/** cinatra#4762 — does an output of this attempt still wait for the review orchestration? A produced event of the run,
 *  in its org, stamped with the attempt's generation and still pending, may yet raise a review of the attempt (only the
 *  drain's planner can say it will not), so it counts as a review not yet settled. An event with no generation (written
 *  before the column existed) names no attempt, so it may be this one's: it counts too (fail closed). Events stamped
 *  with another attempt's generation, or -1, raise reviews no publish gate of this attempt counts, so they are not read. */
export async function hasPendingProducedEventForAttempt(
  input: { orgId: string; runId: string; generation: number },
  executor: GateStoreExecutor = db,
): Promise<boolean> {
  const [row] = await executor
    .select({ eventId: artifactProducedOutbox.eventId })
    .from(artifactProducedOutbox)
    .where(and(
      eq(artifactProducedOutbox.status, "pending"),
      eq(artifactProducedOutbox.orgId, input.orgId),
      eq(artifactProducedOutbox.producerRunId, input.runId),
      or(eq(artifactProducedOutbox.producerRunGeneration, input.generation), isNull(artifactProducedOutbox.producerRunGeneration)),
    ))
    .limit(1);
  return row !== undefined;
}

export async function readReviewGate(
  runId: string,
  reviewTaskId: string,
): Promise<ReviewGateRow | null> {
  return readReviewGateVia(db, runId, reviewTaskId);
}

/** `readReviewGate` through an explicit executor — used by `emitArtifactReviewGate`
 * so an enlisted (in-transaction) re-emit reconciles against the caller's own
 * uncommitted row. Identical projection to `readReviewGate`. */
async function readReviewGateVia(
  executor: GateStoreExecutor,
  runId: string,
  reviewTaskId: string,
): Promise<ReviewGateRow | null> {
  const rows = await executor
    .select()
    .from(artifactReviewGates)
    .where(
      and(
        eq(artifactReviewGates.runId, runId),
        eq(artifactReviewGates.reviewTaskId, reviewTaskId),
      ),
    )
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  return {
    id: row.id,
    runId: row.runId,
    orgId: row.orgId,
    reviewTaskId: row.reviewTaskId,
    status: row.status as "pending" | "resolved",
    pinnedTargets: row.pinnedTargets as PinnedReviewTargetRow[],
    disposition: row.disposition,
    fingerprint: row.fingerprint,
    resolvedBy: row.resolvedBy,
    resolvedAt: row.resolvedAt,
    createdAt: row.createdAt,
  };
}

// ---------------------------------------------------------------------------
// Run-scoped gate reader (cinatra#2066, C0). Every OTHER gate reader is pair- or
// gate-keyed — a run could not enumerate its own gates, so a RESOLVED gate was
// invisible from any run surface (the run-embedding audit's lack #2). This is the
// missing run-scoped reader: it lists EVERY gate a run owns (pending AND
// resolved), ordered by creation so the canonical run view can weave them into
// the step rail as live steps and as read-only history. It reads the SAME table
// through the SAME run-scoped index the emit path anchors on
// (`artifact_review_gates_run_task_uniq`); no schema change. AUTHORIZATION IS
// THE CALLER'S JOB — the precedent this port set, and the one
// `lifecycle-policy-store` names when it makes the same choice: this is a plain
// read, exactly like `readReviewGate`, and each caller clears its OWN door
// first, by the route that door belongs to. They are not the same call: the
// review surface enforces `enforceReviewRunAccess`, while the run screens go
// through the actor-aware `readAgentRunById`, which enforces the run's
// effective policy in `enforceRunAccess`.
// ---------------------------------------------------------------------------
export async function listReviewGatesForRun(runId: string, executor: GateStoreExecutor = db): Promise<ReviewGateRow[]> {
  const rows = await executor
    .select({ ...getTableColumns(artifactReviewGates), createdAtMicros: createdAtMicrosSql(artifactReviewGates.createdAt) })
    .from(artifactReviewGates)
    .where(eq(artifactReviewGates.runId, runId))
    .orderBy(artifactReviewGates.createdAt);
  return rows.map((row) => ({
    id: row.id,
    runId: row.runId,
    orgId: row.orgId,
    reviewTaskId: row.reviewTaskId,
    status: row.status as "pending" | "resolved",
    pinnedTargets: row.pinnedTargets as PinnedReviewTargetRow[],
    disposition: row.disposition,
    fingerprint: row.fingerprint,
    resolvedBy: row.resolvedBy,
    resolvedAt: row.resolvedAt,
    createdAt: row.createdAt,
    createdAtMicros: row.createdAtMicros,
    runGeneration: row.runGeneration,
  }));
}

/** cinatra#5649 — one review of a revision, as the publish fence reads it (personApproved and the settled outcome). */
export type ReviewOfRevision = {
  /** The run whose review it is. */
  runId: string;
  status: string;
  disposition: string | null;
  fingerprint: string | null;
  resolvedBy: string | null;
};

/**
 * cinatra#5649 — the reviews of exactly these revisions in ONE organization, in any run of it: for each target, every
 * gate of `orgId` whose pinned set names that artifact at that revision. A gate of another organization, or one that
 * pins another revision of the same artifact (an edit makes a new revision), is never one of them. The database narrows
 * by organization and by containment of the pair; each row is then checked again here, pair for pair, so only an exact
 * match counts. At most MAX_REVIEW_TARGETS targets are read at once (the caller's list is already bounded); an empty
 * list reads nothing. A plain read; authorization is the caller's job, as for listReviewGatesForRun.
 */
export async function listReviewsOfRevisionsInOrg(
  input: { orgId: string; targets: readonly ArtifactReviewTarget[] },
  executor: GateStoreExecutor = db,
): Promise<Array<ArtifactReviewTarget & { reviews: ReviewOfRevision[] }>> {
  const { orgId } = input;
  const targets = [...new Map(input.targets.map((t) => [reviewTargetKey(t), t] as const)).values()];
  if (typeof orgId !== "string" || orgId.length === 0 || targets.length === 0) return [];
  if (targets.length > MAX_REVIEW_TARGETS) throw new Error("too many revisions to read their reviews at once");
  const contains = targets.map((t) =>
    sql`${artifactReviewGates.pinnedTargets} @> ${JSON.stringify([{ artifactId: t.artifactId, representationRevisionId: t.representationRevisionId }])}::jsonb`);
  const rows = await executor
    .select({
      runId: artifactReviewGates.runId,
      orgId: artifactReviewGates.orgId,
      status: artifactReviewGates.status,
      pinnedTargets: artifactReviewGates.pinnedTargets,
      disposition: artifactReviewGates.disposition,
      fingerprint: artifactReviewGates.fingerprint,
      resolvedBy: artifactReviewGates.resolvedBy,
    })
    .from(artifactReviewGates)
    .where(and(eq(artifactReviewGates.orgId, orgId), or(...contains)));
  return targets.map((t) => ({
    artifactId: t.artifactId,
    representationRevisionId: t.representationRevisionId,
    reviews: rows
      .filter((row) => row.orgId === orgId && Array.isArray(row.pinnedTargets) &&
        (row.pinnedTargets as unknown[]).some((p) => typeof p === "object" && p !== null &&
          (p as PinnedReviewTargetRow).artifactId === t.artifactId &&
          (p as PinnedReviewTargetRow).representationRevisionId === t.representationRevisionId))
      .map((row) => ({
        runId: row.runId,
        status: row.status,
        disposition: row.disposition ?? null,
        fingerprint: row.fingerprint ?? null,
        resolvedBy: row.resolvedBy ?? null,
      })),
  }));
}

/**
 * THE RUN'S REVIEW SLOT (cinatra#2997) — what the run card must draw where the
 * review screen goes.
 *
 * The maintainer's reading of the run card is that it is a placeholder for the
 * review screen while the agent works, and becomes the review screen itself when
 * the work opens one. That is a question about the RUN, asked on the run's own
 * surface, so it is answered from the run's own rows rather than from a model
 * turn or a pull tool:
 *
 *   `reviewTaskId` — the FIRST pending gate in raise order, or the most recent
 *     resolved gate when no pending gate remains. The
 *     resolved one is deliberately included: a reader who approves in place must
 *     keep seeing what they decided, and the card's own state ladder draws that
 *     (§IV settled) from the same ref. Dropping it here would replace the
 *     reader's own decision with a completion notice the moment it landed.
 *
 *   `awaiting` — the run produced something whose review question has not been
 *     answered yet: an `artifact_produced_outbox` row for this run is still
 *     `pending`, so the shipped sweeper may still open a gate on it. This is what
 *     keeps the placeholder up across the seconds between a run reaching
 *     `completed` and its gate row existing, instead of flashing a completion
 *     notice that is about to be wrong. It is a fact about a row, never a timer.
 *
 * BOTH ARE ALWAYS READ, and the ORDER IS THE OUTBOX FIRST. Two reasons, and both
 * are defects that a "return as soon as a gate is found" shape actually has:
 *
 *   A RUN CAN OWE A SECOND REVIEW. Gate A is decided, the run produces another
 *   artifact, and its outbox row is pending. Skipping the outbox read because a
 *   gate exists would answer `awaiting: false` — and the caller, holding a ref
 *   already, would stop looking and sit on the settled card while gate B opened
 *   behind it.
 *
 *   THE SWEEPER RUNS BETWEEN THE TWO QUERIES. Gate-then-outbox can read no gate,
 *   then have the sweeper create the gate AND mark the event processed, then read
 *   no pending row: `{null, false}` — "there is no review here", about a run that
 *   has one. Outbox-then-gate cannot produce that answer: the outbox read either
 *   sees the row still pending (`awaiting: true`, so the caller looks again) or
 *   it was already processed, in which case the gate read that follows it sees
 *   the gate. The remaining skew is the harmless direction — `awaiting: true`
 *   beside a ref, which costs one more read.
 *
 * Both empty ⇒ this run has no review to show, now or later, and the caller
 * draws its terminal rendering (the completion notice).
 *
 * AUTHORIZATION IS THE CALLER'S JOB — the `listReviewGatesForRun` precedent this
 * sits beside, and for the same reason: every caller clears its own door first
 * (the seed route and the run screen both go through the actor-aware
 * `readAgentRunById`), and this is a plain run-scoped read behind it. It returns
 * an id and a boolean — never a target, a title or an artifact.
 *
 * COST. The gate read is the run-scoped index the emit path anchors on. The
 * outbox read is `status = 'pending'` first (the `..._status_idx` leading
 * column, and a set the sweeper keeps drained) narrowed to this run — there is
 * no per-run index on that table and this deliberately does not add one for a
 * bounded head scan.
 */
export { isParkedOnProducedReview };

export async function readRunReviewSlot(
  runId: string,
): Promise<{
  reviewTaskId: string | null;
  /** The run is completed and its last decision was "Allow", made after this review (cinatra#7954). */
  endedAfterAllow?: true;
  awaiting: boolean;
  parkedOnProducedReview: boolean;
}> {
  const [pendingProduced] = await db
    .select({ eventId: artifactProducedOutbox.eventId })
    .from(artifactProducedOutbox)
    .where(
      and(
        eq(artifactProducedOutbox.status, "pending"),
        eq(artifactProducedOutbox.producerRunId, runId),
      ),
    )
    .limit(1);
  // Use the rail's actual comparator, including task-key ties. Database text
  // collation need not equal JavaScript localeCompare, so SQL cannot elect that
  // tie on the rail's behalf. Keep SQL's old DESC order for settled history.
  // This reads each run-scoped gate's small metadata projection instead of one
  // row; the common path still makes three queries, without loading targets.
  const gates = await db
    .select({ reviewTaskId: artifactReviewGates.reviewTaskId, status: artifactReviewGates.status, createdAt: artifactReviewGates.createdAt })
    .from(artifactReviewGates)
    .where(eq(artifactReviewGates.runId, runId))
    .orderBy(desc(artifactReviewGates.createdAt), desc(artifactReviewGates.id));
  const gate = electCurrentReviewGate(gates) ?? gates[0];
  // AND IS THE RUN ITSELF WAITING ON THIS REVIEW? (cinatra#3046.)
  //
  // The two facts above describe the REVIEW. This one describes the RUN, and no
  // surface can derive it from the other two: a run sitting in the parked status
  // with a gate on file is either waiting on that gate or waiting on a question
  // somebody still has to answer, and those two draw opposite screens. The park's
  // own marker is the only row that tells them apart, so it is read here — beside
  // the other two, by the one reader every run surface already asks — rather than
  // guessed at by each surface from the shape of the pause.
  //
  // ONE INDEXED READ of the run's own row, on the branch that already read two,
  // and the predicate is the PARK'S OWN — it lives with the module that WRITES
  // the marker, so the reading and the writing cannot drift into two ideas of
  // what a park is.
  const [run] = await db
    .select({ status: agentRuns.status, stepResults: agentRuns.stepResults, producedReviewPark: agentRuns.producedReviewPark })
    .from(agentRuns)
    .where(eq(agentRuns.id, runId))
    .limit(1);
  const parkedOnProducedReview = run ? isParkedOnProducedReview(run) : false;
  if (!parkedOnProducedReview) {
    // A decided review is history once the person allowed the change that followed it: the surfaces then draw how the
    // run ended (cinatra#7954). The gate stays named here, because the rail keeps its row.
    const latestDecision =
      run?.status === "completed" && gate?.status === "resolved"
        ? await readLatestDecisionForRun(runId).catch(() => null)
        : null;
    const endedAfterAllow =
      latestDecision?.status === "released" && gate !== undefined && gate.createdAt < latestDecision.createdAt;
    return {
      ...(endedAfterAllow ? { endedAfterAllow: true as const } : {}),
      reviewTaskId: gate?.reviewTaskId ?? null,
      awaiting: Boolean(pendingProduced),
      parkedOnProducedReview: false,
    };
  }

  // AND FOR A PARKED RUN THE GATE IS THE ONE ITS OWN PRODUCTION LINKED.
  //
  // "The run's most recent resolved review gate" is the right answer
  // for a run that has FINISHED with no pending gate: a decided review stays on file as
  // read-only history and the surface draws it. For a run PARKED on its produced output's
  // review it can be the wrong gate entirely. A run that owes a SECOND review
  // carries both at once — the first gate decided, the next one not minted yet
  // (or its linkage failed closed) — and naming the decided one there draws a
  // review the reader already answered over the one the run is actually held for,
  // with nothing on the surface to tell them apart.
  //
  // THE CORRELATION IS THE LINKAGE, not a status heuristic. Reading "a resolved
  // gate cannot be this park's" would be wrong in a real, observable window: a
  // decision commits and the release is a separate write, so between them the
  // run is still parked and its OWN gate is already `resolved` — and refusing it
  // there would regress the decided card the reader is looking at back to a
  // placeholder. So the gate is chosen the way the hold itself chooses it: through
  // the `continuation_address` the producing transaction wrote on this run's
  // produced events, which is the linkage `resolveProducedReviewHold` reads.
  //
  // AND AMONG THAT LINKAGE, THE ORDER IS THE HOLD'S OWN LADDER, because "the
  // newest linked gate" is still the wrong gate in two reachable states:
  //
  //   • THE FIRST UNDECIDED GATE in rail raise order wins over a decided one,
  //     however new the decided one is. The undecided one is what the run is being
  //     held for and the only one the reader can act on; a newer decided gate would hide it.
  //   • NOTHING UNDECIDED, AND ANOTHER PRODUCTION STILL PENDING ⇒ NO GATE YET.
  //     A run reviewed once and then producing again carries its first gate's
  //     linkage for ever, so this is the state that would draw the review the
  //     reader already answered in place of the one that is about to open. It is
  //     the placeholder's window, and the outbox row is what says so.
  //   • NOTHING UNDECIDED AND NOTHING PENDING ⇒ the newest linked gate, which is
  //     the DECIDED-BUT-NOT-YET-RELEASED window: the decision has committed and
  //     the terminal write is a second write, so between them the run is still
  //     parked and its own gate is already resolved. The reader is looking at the
  //     card they just decided and it must not regress to a placeholder.
  //
  // NO LINKAGE AT ALL ⇒ NO GATE YET, the same placeholder window — which is also
  // what a linkage that resolves to no row in this organization reads as, and
  // that run is held fail-closed by `resolveProducedReviewHold` for the same
  // reason.
  //
  // COST is paid only on this branch — a parked run — and the common path above
  // is unchanged.
  const linked = await db
    .select({ gateId: artifactProducedOutbox.continuationAddress })
    .from(artifactProducedOutbox)
    .where(
      and(
        eq(artifactProducedOutbox.producerRunId, runId),
        isNotNull(artifactProducedOutbox.continuationAddress),
      ),
    );
  const linkedGateIds = [
    ...new Set(linked.map((r) => r.gateId).filter((id): id is string => !!id)),
  ];
  const linkedGates =
    linkedGateIds.length === 0
      ? []
      : await db
          .select({
            reviewTaskId: artifactReviewGates.reviewTaskId,
            status: artifactReviewGates.status,
            createdAt: artifactReviewGates.createdAt,
          })
          .from(artifactReviewGates)
          .where(
            and(
              eq(artifactReviewGates.runId, runId),
              inArray(artifactReviewGates.id, linkedGateIds),
            ),
          )
          .orderBy(desc(artifactReviewGates.createdAt), desc(artifactReviewGates.id));
  const undecided = electCurrentReviewGate(linkedGates);
  const heldGate = undecided ?? (pendingProduced ? undefined : linkedGates[0]);
  return {
    reviewTaskId: heldGate?.reviewTaskId ?? null,
    awaiting: Boolean(pendingProduced),
    parkedOnProducedReview: true,
  };
}

/** One advisory-seam comment attached to a gate (zero-authority, decision-free). */
export interface GateAdvisoryCommentRow {
  id: string;
  gateId: string;
  authorId: string;
  authorKind: string;
  body: string;
  createdAt: Date;
}

/** One post-change verification record bound to a gate. */
export interface GateVerificationRecordRow {
  id: string;
  gateId: string;
  reviewedArtifactId: string;
  reviewedRepresentationRevisionId: string;
  repairedArtifactId: string;
  repairedRepresentationRevisionId: string;
  outcome: string;
  createdAt: Date;
}

/** Batch-read the advisory comments for a set of gates (run-scoped fan-out from
 * `listReviewGatesForRun`). Empty gate set ⇒ no query. Ordered by (gate, time). */
export async function readAdvisoryCommentsForGates(
  gateIds: readonly string[],
): Promise<GateAdvisoryCommentRow[]> {
  if (gateIds.length === 0) return [];
  const rows = await db
    .select()
    .from(gateAdvisoryComments)
    .where(inArray(gateAdvisoryComments.gateId, gateIds as string[]))
    .orderBy(gateAdvisoryComments.gateId, gateAdvisoryComments.createdAt);
  return rows.map((r) => ({
    id: r.id,
    gateId: r.gateId,
    authorId: r.authorId,
    authorKind: r.authorKind,
    body: r.body,
    createdAt: r.createdAt,
  }));
}

/** Batch-read the verification records for a set of gates (run-scoped fan-out). */
export async function readVerificationRecordsForGates(
  gateIds: readonly string[],
): Promise<GateVerificationRecordRow[]> {
  if (gateIds.length === 0) return [];
  const rows = await db
    .select()
    .from(artifactVerificationRecords)
    .where(inArray(artifactVerificationRecords.gateId, gateIds as string[]))
    .orderBy(artifactVerificationRecords.gateId, artifactVerificationRecords.createdAt);
  return rows.map((r) => ({
    id: r.id,
    gateId: r.gateId,
    reviewedArtifactId: r.reviewedArtifactId,
    reviewedRepresentationRevisionId: r.reviewedRepresentationRevisionId,
    repairedArtifactId: r.repairedArtifactId,
    repairedRepresentationRevisionId: r.repairedRepresentationRevisionId,
    outcome: r.outcome,
    createdAt: r.createdAt,
  }));
}

// The gate-bound SUGGESTION SNAPSHOT reader + writer live in their own leaf
// (`gate-suggestion-snapshot-store`, cinatra#2570) for the #2567 reason: the
// read has to hash-verify each payload, and the verifier is the producer's — a
// module this widely-imported store has no other reason to pull in.

/** The PREPARATION core's `readGatePinnedTargets` port. */
export async function readGatePinnedTargets(
  runId: string,
  reviewTaskId: string,
  options?: { decisionFactsForOrgId?: string; executor?: GateStoreExecutor },
): Promise<GatePinnedOutcome> {
  const gate = await readReviewGateVia(options?.executor ?? db, runId, reviewTaskId);
  if (!gate) return { status: "not-found" };
  // A DECIDED gate still names its frozen pinned set, because the reviewed work
  // stays on screen after the decision: "A resolved gate opens read-only: what
  // was decided, and the reviewed target(s), kept for the run's audit trail."
  // So this answers `resolved` rather than a bare "not pending" that throws the
  // set away — and it is the SAME immutable set the gate froze, never the
  // artifact's latest. Preparing from it is OPT-IN at the core
  // (`acceptResolvedGate`), so every decision path still fails closed here.
  if (gate.status !== "pending") {
    const time = gate.resolvedAt;
    const decision = gate.status === "resolved" &&
      typeof options?.decisionFactsForOrgId === "string" && options.decisionFactsForOrgId.length > 0 &&
      gate.orgId === options.decisionFactsForOrgId && gate.runId === runId && gate.reviewTaskId === reviewTaskId &&
      typeof gate.id === "string" && gate.id.length > 0 && gate.disposition === "approve" &&
      isHumanDecisionFingerprint(gate.fingerprint) &&
      time instanceof Date && Number.isFinite(time.getTime())
      ? { gateId: gate.id, orgId: gate.orgId, runId: gate.runId, reviewTaskId: gate.reviewTaskId,
          fingerprint: gate.fingerprint, disposition: "approve" as const, decidedAt: time.toISOString() }
      : undefined;
    return { status: "resolved", targets: rowsToTargets(gate.pinnedTargets), ...(decision ? { decision } : {}) };
  }
  return { status: "pending", targets: rowsToTargets(gate.pinnedTargets) };
}

/** The DECISION core's `readGateState` port. Absent is folded into `unavailable`
 * so gate existence is never leaked to the caller. */
export async function readReviewGateState(
  runId: string,
  reviewTaskId: string,
): Promise<ReviewGateState> {
  const gate = await readReviewGate(runId, reviewTaskId);
  if (!gate) return { status: "unavailable" };
  if (gate.status === "pending") {
    return { status: "pending", targets: rowsToTargets(gate.pinnedTargets) };
  }
  // resolved — carries the resolving fingerprint for sequential-retry idempotency.
  // A resolved gate ALWAYS carries a fingerprint (the CAS stamps it); guard
  // defensively so a corrupt row degrades to unavailable rather than "" matching.
  if (gate.fingerprint) return { status: "resolved", fingerprint: gate.fingerprint };
  return { status: "unavailable" };
}

// ---------------------------------------------------------------------------
// The atomic decision commit (the DECISION core's `commit` port).
// ---------------------------------------------------------------------------

/**
 * Persist a decision plan in ONE transaction. Terminal (approve/reject) resolves
 * the gate via a CAS (status pending→resolved, stamping the fingerprint +
 * disposition) and writes the audit rows, any reject tombstone dispositions, and
 * the exactly-once-persisted resume outbox intent. A non-terminal `comment` writes audit
 * rows only (the gate stays pending). All effects are driven from the canonically
 * sorted `plan.auditRows` / `plan.dispositionOps`, so the persisted bytes match
 * the order-independent fingerprint.
 *
 * Idempotency: a terminal CAS that matches 0 rows re-reads the gate — a
 * MATCHING-fingerprint resolved gate is `already-resolved` (a concurrent race
 * committed the same decision; no duplicate effects); any other state is
 * `conflict`. The audit unique index + the outbox PK make re-driven inserts
 * no-ops even under a race.
 *
 * THROWS on a persistence failure (the transaction rolls back every effect,
 * including the resume intent) — the decision core catches it as `commit-failed`,
 * so a committed decision's resume can never be lost and a failure commits nothing.
 */
export async function commitReviewDecision(
  plan: ReviewDecisionCommitPlan,
): Promise<ReviewCommitOutcome> {
  const outcome: ReviewCommitOutcome = await db.transaction(async (tx): Promise<ReviewCommitOutcome> => {
    let gateId: string;
    let orgId: string;

    // PLAN SELF-CONSISTENCY (cinatra#2047 D-2, convergence round). `terminal` is
    // DERIVED from the disposition, never independent: only a `comment` is
    // non-terminal. Without this check a direct store caller could hand in
    // {disposition:"approve", terminal:false} — a plan that skips the gate CAS
    // entirely and lands an APPROVE audit row on a still-PENDING gate, leaving
    // the gate's decision trail disagreeing with the gate's own state. The pure
    // decision core never builds such a plan; these checks make it
    // structurally impossible for every other caller too.
    const expectedTerminal = plan.disposition !== "comment";
    if (plan.terminal !== expectedTerminal) {
      throw new Error(
        `artifact-review commit: plan.terminal=${plan.terminal} disagrees with disposition "${plan.disposition}" (terminal is derived: only a comment is non-terminal)`,
      );
    }
    // ...and every audit row must carry the plan's OWN disposition, so no row of a
    // different disposition can ride along inside an otherwise-consistent plan.
    for (const row of plan.auditRows) {
      if (row.disposition !== plan.disposition) {
        throw new Error(
          `artifact-review commit: audit row disposition "${row.disposition}" disagrees with the plan disposition "${plan.disposition}"`,
        );
      }
      if (row.tickedRows !== undefined && row.tickedRows !== null && plan.disposition !== "approve") {
        throw new Error(
          `artifact-review commit: audit row tickedRows require "approve", got plan disposition "${plan.disposition}"`,
        );
      }
    }
    // The SUGGESTION half obeys the same rule (cinatra#2571): the pure core
    // refuses a partition on a non-terminal decision and refuses accepted items on
    // a reject, and these two checks make that structurally impossible for a
    // direct store caller too. Without them, a hand-built plan could land a
    // per-item "applied" ledger row on a gate that stays pending — the second
    // approval pathway #2047 row 8 bans — or queue an application intent against
    // revisions the same decision is tombstoning.
    if (plan.suggestionPlan) {
      if (!plan.terminal) {
        throw new Error(
          "artifact-review commit: a suggestion partition requires a terminal decision",
        );
      }
      if (plan.disposition === "reject" && plan.suggestionPlan.accepted.length > 0) {
        throw new Error(
          "artifact-review commit: a reject decision cannot accept suggestions",
        );
      }
      const overlap = new Set(plan.suggestionPlan.accepted);
      if (plan.suggestionPlan.dismissed.some((id) => overlap.has(id))) {
        throw new Error(
          "artifact-review commit: a suggestion cannot be both accepted and dismissed",
        );
      }
    }

    if (plan.terminal) {
      // Terminal CAS: pending → resolved, stamping fingerprint + disposition + the
      // DECIDING ACTOR. `resolved_by` has existed (and been read) since #1796 and
      // was never written: a resolved gate carried no decider of record at all.
      const casRows = await tx
        .update(artifactReviewGates)
        .set({
          status: "resolved",
          disposition: plan.disposition,
          fingerprint: plan.fingerprint,
          resolvedBy: plan.decidedBy ?? null,
          resolvedAt: sql`now()`,
        })
        .where(
          and(
            eq(artifactReviewGates.runId, plan.runId),
            eq(artifactReviewGates.reviewTaskId, plan.reviewTaskId),
            eq(artifactReviewGates.status, "pending"),
          ),
        )
        .returning({ id: artifactReviewGates.id, orgId: artifactReviewGates.orgId });

      if (casRows.length !== 1) {
        // The gate was not pending. Discriminate idempotent race from conflict.
        const gate = await readReviewGateWithinTx(tx, plan.runId, plan.reviewTaskId);
        if (gate && gate.status === "resolved" && gate.fingerprint === plan.fingerprint) {
          return { status: "already-resolved" };
        }
        return { status: "conflict" };
      }
      gateId = casRows[0].id;
      orgId = casRows[0].orgId;
    } else {
      // Non-terminal comment: the gate must still be pending (a comment cannot
      // annotate a resolved/absent gate). No status change. LOCK the gate row
      // (FOR UPDATE) so a concurrent terminal CAS cannot resolve the gate BETWEEN
      // this read and the audit insert — the lock serializes the two, so the
      // comment either commits while still pending or reads the resolved status
      // and fails closed (no comment lands on a just-resolved gate).
      const gate = await readReviewGateWithinTx(tx, plan.runId, plan.reviewTaskId, {
        forUpdate: true,
      });
      if (!gate || gate.status !== "pending") {
        return { status: "conflict" };
      }
      gateId = gate.id;
      orgId = gate.orgId;
    }

    // Audit rows — idempotent on (gate_id, decision_fingerprint, artifact_id,
    // representation_revision_id) so a response-lost retry re-drives no dupes.
    if (plan.auditRows.length > 0) {
      await tx
        .insert(artifactReviewAudit)
        .values(
          plan.auditRows.map((r) => ({
            id: randomUUID(),
            gateId,
            runId: plan.runId,
            reviewTaskId: plan.reviewTaskId,
            decisionFingerprint: plan.fingerprint,
            artifactId: r.artifactId,
            representationRevisionId: r.representationRevisionId,
            disposition: r.disposition,
            tickedRows: r.tickedRows ?? null,
            rendererKind: r.rendererProvenance.kind,
            rendererPackage: r.rendererProvenance.packageName,
            rendererDigest: r.rendererProvenance.digest,
            // A text column cannot store U+0000, and no note may make the decision fail on it.
            note: plan.comment?.replaceAll("\u0000", "").trim() || null,
          })),
        )
        .onConflictDoNothing({
          target: [
            artifactReviewAudit.gateId,
            artifactReviewAudit.decisionFingerprint,
            artifactReviewAudit.artifactId,
            artifactReviewAudit.representationRevisionId,
          ],
        });
    }

    // THE NOTE ITSELF (cinatra#3080: "Comment records the note and changes
    // nothing else"). The audit row keeps the words with the decision
    // (cinatra#7513). A comment is also recorded here, on the gate's
    // own zero-authority advisory seam: gate-bound, provenance-stamped,
    // STRUCTURALLY decision-free (the table carries no disposition), idempotent
    // per (gate, key). The key IS the decision fingerprint, which already covers
    // the exact words, so a response-lost retry re-files the same note rather
    // than a second one. Written INSIDE this transaction: the note and the audit
    // row are one filing. Only a NON-TERMINAL comment writes here.
    if (!plan.terminal && plan.comment !== null && plan.comment.trim().length > 0) {
      await tx
        .insert(gateAdvisoryComments)
        .values({
          id: randomUUID(),
          gateId,
          authorId: plan.decidedBy ?? "unknown",
          authorKind: "user",
          body: plan.comment.trim(),
          idempotencyKey: plan.fingerprint,
          runCausation: plan.runId,
        })
        .onConflictDoNothing({
          target: [gateAdvisoryComments.gateId, gateAdvisoryComments.idempotencyKey],
        });
    }

    // Reject tombstone dispositions (durable record; the objects-store tombstone
    // application is drained downstream via applied_at). Idempotent on
    // (gate_id, artifact_id, representation_revision_id).
    if (plan.dispositionOps.length > 0) {
      await tx
        .insert(artifactReviewDispositions)
        .values(
          plan.dispositionOps.map((op) => ({
            id: randomUUID(),
            gateId,
            orgId,
            runId: plan.runId,
            artifactId: op.artifactId,
            representationRevisionId: op.representationRevisionId,
            kind: op.kind,
          })),
        )
        .onConflictDoNothing({
          target: [
            artifactReviewDispositions.gateId,
            artifactReviewDispositions.artifactId,
            artifactReviewDispositions.representationRevisionId,
          ],
        });
    }

    // Terminal resume intent (PK gate_id ⇒ at most one durable intent per gate).
    // A PLAIN insert, deliberately NOT onConflictDoNothing: the terminal CAS above
    // just won pending→resolved for the FIRST (and only) time for this gate, so
    // this commit is the SOLE legitimate inserter of the gate's intent. Any
    // pre-existing outbox row is therefore an invariant violation — the PK
    // conflict throws, rolling back the whole commit, rather than silently
    // accepting a stale (possibly wrong-kind) row.
    if (plan.resumeIntent) {
      const responseText =
        plan.resumeIntent.kind === "approve"
          ? plan.resumeIntent.userResponse
          : plan.resumeIntent.rejectResponse;
      await tx.insert(artifactReviewResumeOutbox).values({
        gateId,
        runId: plan.runId,
        reviewTaskId: plan.reviewTaskId,
        kind: plan.resumeIntent.kind,
        responseText,
        status: "pending",
      });
    }

    // SUGGESTION DECISIONS (cinatra#2571, epic #2564 S6b) — the per-item ledger
    // and, iff anything was accepted, the ONE application intent for this gate.
    // Both ride THIS transaction on purpose: the reviewer's per-item choices are
    // part of the decision the CAS just resolved, so they must land with it or not
    // at all. A separate write after the commit would be a second approval path
    // with its own failure mode (a resolved gate whose accepted set never
    // persisted, or an intent for a decision that rolled back).
    if (plan.suggestionPlan) {
      const { snapshotId, accepted, dismissed } = plan.suggestionPlan;
      const ledgerRows = [
        ...accepted.map((suggestionId) => ({ suggestionId, decision: "applied" as const })),
        ...dismissed.map((suggestionId) => ({ suggestionId, decision: "dismissed" as const })),
      ];
      if (ledgerRows.length > 0) {
        // A PLAIN insert, deliberately NOT onConflictDoNothing (Codex round 1,
        // non-blocking 1) — the same reasoning as the resume intent below. The
        // terminal CAS above just won pending→resolved for the FIRST and only
        // time for this gate, and a gate resolved by an IDENTICAL decision short-
        // circuits in the pure core before it ever reaches this commit. So this
        // commit is the sole legitimate inserter of these rows, and a pre-existing
        // row for the same (snapshot, suggestion) is an invariant violation, not a
        // retry: swallowing it would silently keep an OLDER row whose `decision`
        // or `decision_fingerprint` may disagree with the decision that just won.
        // The unique-index conflict throws instead, rolling back the whole commit.
        await tx
          .insert(suggestionDecisionLedger)
          .values(
            ledgerRows.map((r) => ({
              // DERIVED row id — the same (snapshot, suggestion) always names the
              // same row, so the ledger's identity is a function of what was
              // decided rather than of when it was written.
              id: suggestionLedgerRowId(snapshotId, r.suggestionId),
              suggestionId: r.suggestionId,
              snapshotId,
              gateId,
              decision: r.decision,
              // The gate CAS already recorded WHO decided; the ledger repeats it so
              // a per-item row is readable without joining the gate. `unknown` only
              // where the host could not name an actor (a non-human carrier) — the
              // column is NOT NULL and a fabricated id would be worse than a token.
              decidedBy: plan.decidedBy ?? "unknown",
              decisionFingerprint: plan.fingerprint,
            })),
          );
      }

      // The application intent — ONE per gate (PK gate_id), and only when there is
      // something to apply. A PLAIN insert, exactly like the resume intent above:
      // the terminal CAS just won pending→resolved for the first and only time, so
      // this commit is the sole legitimate inserter. A pre-existing row is an
      // invariant violation and the PK conflict throws, rolling the whole decision
      // back rather than silently leaving a stale accepted set in place.
      if (accepted.length > 0) {
        await tx.insert(suggestionApplicationOutbox).values({
          gateId,
          runId: plan.runId,
          reviewTaskId: plan.reviewTaskId,
          snapshotId,
          decisionFingerprint: plan.fingerprint,
          acceptedIds: accepted,
          status: "pending",
        });
      }
    }

    return { status: "committed" };
  });
  // cinatra#2066 C2 — a TERMINAL decision resolved this gate: clear the
  // auto-gate-open run-view notification (if this gate minted one). Fired AFTER
  // the transaction commits — best-effort and OUTSIDE the tx so a notification
  // failure can never roll back a committed decision. Idempotent by
  // (runId, reviewTaskId): a delete that names no row (a flow-authored gate, an
  // initiator-less run, or an `already-resolved` race that minted nothing new) is
  // a harmless no-op.
  if (plan.terminal && outcome.status === "committed") {
    await dispatchAutoGateResolved({
      runId: plan.runId,
      reviewTaskId: plan.reviewTaskId,
    });
  }
  return outcome;
}

/**
 * The DERIVED suggestion-ledger row id (cinatra#2571): the same
 * (snapshot, suggestion) always names the same row. Idempotency without relying
 * on a generated id.
 */
export function suggestionLedgerRowId(snapshotId: string, suggestionId: string): string {
  const material = `${snapshotId}\u0000${suggestionId}`;
  return `sdec_${createHash("sha256").update(material).digest("hex").slice(0, 32)}`;
}

async function readReviewGateWithinTx(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  runId: string,
  reviewTaskId: string,
  opts?: { forUpdate?: boolean },
): Promise<{ id: string; orgId: string; status: string; fingerprint: string | null } | null> {
  const base = tx
    .select({
      id: artifactReviewGates.id,
      orgId: artifactReviewGates.orgId,
      status: artifactReviewGates.status,
      fingerprint: artifactReviewGates.fingerprint,
    })
    .from(artifactReviewGates)
    .where(
      and(
        eq(artifactReviewGates.runId, runId),
        eq(artifactReviewGates.reviewTaskId, reviewTaskId),
      ),
    )
    .limit(1);
  const rows = opts?.forUpdate ? await base.for("update") : await base;
  return rows[0] ?? null;
}

// ---------------------------------------------------------------------------
// The resume-intent drain (exactly-once persistence, at-least-once delivery — the
// delivery worker's lease seam; the resume consumer must be idempotent per gate).
// ---------------------------------------------------------------------------

export interface ResumeIntentRow {
  gateId: string;
  runId: string;
  reviewTaskId: string;
  kind: "approve" | "reject";
  responseText: string;
  status: "pending" | "delivering" | "done";
  attempts: number;
  leaseToken: string | null;
  leaseExpiresAt: Date | null;
  /** cinatra#3745: set while this gate's delivery holds the run it moved pending_approval -> running. */
  runClaimedAt: Date | null;
  /** cinatra#3745: the A2A task this gate's send returned (run token stripped), recorded before the handler ran. */
  resumeTaskResult: unknown | null;
  /**
   * cinatra#3745 with cinatra#4312: true when the intent has used its last
   * attempt (`attempts >= max_attempts`); on a row the claim returns, this claim
   * took it. Absent on a row no store read built, which is read as false.
   */
  finalAttempt?: boolean;
}

function toResumeIntentRow(row: typeof artifactReviewResumeOutbox.$inferSelect): ResumeIntentRow {
  return {
    gateId: row.gateId,
    runId: row.runId,
    reviewTaskId: row.reviewTaskId,
    kind: row.kind as "approve" | "reject",
    responseText: row.responseText,
    status: row.status as "pending" | "delivering" | "done",
    attempts: row.attempts,
    leaseToken: row.leaseToken,
    leaseExpiresAt: row.leaseExpiresAt,
    runClaimedAt: row.runClaimedAt ?? null,
    resumeTaskResult: row.resumeTaskResult ?? null,
    finalAttempt: row.attempts >= row.maxAttempts,
  };
}

export async function readResumeIntent(gateId: string): Promise<ResumeIntentRow | null> {
  const rows = await db
    .select()
    .from(artifactReviewResumeOutbox)
    .where(eq(artifactReviewResumeOutbox.gateId, gateId))
    .limit(1);
  const row = rows[0];
  return row ? toResumeIntentRow(row) : null;
}

/**
 * LEASE the next batch of deliverable resume intents (pending, or delivering with
 * an EXPIRED lease — a crashed worker's rows are recoverable). One winner per row
 * (FOR UPDATE SKIP LOCKED), a fresh lease token + expiry stamped, `attempts`
 * incremented. The delivery worker sends each (approve→approve wire /
 * reject→reject wire, the `kind` is authoritative), then calls
 * markResumeIntentDelivered with the SAME lease token. Delivery is AT-LEAST-ONCE
 * (a crash after send, before mark, re-delivers on lease expiry), so the resume
 * consumer must be idempotent per gate.
 */
export async function claimPendingResumeIntents(opts?: {
  limit?: number;
  leaseMs?: number;
}): Promise<ResumeIntentRow[]> {
  const limit = Math.max(1, Math.min(opts?.limit ?? 20, 200));
  const leaseMs = Math.max(1000, opts?.leaseMs ?? 60_000);
  const leaseToken = randomUUID();

  const claimed = await db.transaction(async (tx) => {
    const candidates = await tx
      .select({ gateId: artifactReviewResumeOutbox.gateId })
      .from(artifactReviewResumeOutbox)
      .where(
        and(
          // Gate-store extension (cinatra#2038 S0): a DEAD-LETTERED intent is
          // never re-claimed — its attempts were exhausted; it awaits ops.
          isNull(artifactReviewResumeOutbox.deadLetteredAt),
          // cinatra#4312 — nor an intent that has used its attempts but is not
          // dead-lettered yet: the sweep dead-letters it
          // (deadLetterExhaustedResumeIntents) instead of a further attempt.
          // Each claim uses an attempt (the update below), whatever the
          // delivery then returns, a `retryable` outcome included
          // (artifact-review-resume-delivery `sweepArtifactReviewResumeIntents`).
          // cinatra#3745: an intent whose delivery claimed the run is bounded
          // the same way. The delivery's claim of the last attempt puts a
          // claimed run with nothing recorded back on its gate instead of a
          // re-send (artifact-review-resume-delivery). A claimed intent that
          // used its attempts with its mark still set (the last claim died
          // before it put the run back) is settled by its own lease
          // (`leaseExhaustedResumeClaims`), never re-claimed here.
          lt(artifactReviewResumeOutbox.attempts, artifactReviewResumeOutbox.maxAttempts),
          or(
            eq(artifactReviewResumeOutbox.status, "pending"),
            and(
              eq(artifactReviewResumeOutbox.status, "delivering"),
              lte(artifactReviewResumeOutbox.leaseExpiresAt, sql`now()`),
            ),
          ),
        ),
      )
      .orderBy(artifactReviewResumeOutbox.createdAt)
      .limit(limit)
      .for("update", { skipLocked: true });

    if (candidates.length === 0) return [];
    const ids = candidates.map((c) => c.gateId);
    return tx
      .update(artifactReviewResumeOutbox)
      .set({
        status: "delivering",
        leaseToken,
        leaseExpiresAt: sql`now() + (${leaseMs} || ' milliseconds')::interval`,
        attempts: sql`${artifactReviewResumeOutbox.attempts} + 1`,
        updatedAt: sql`now()`,
      })
      .where(inArray(artifactReviewResumeOutbox.gateId, ids))
      .returning();
  });

  return claimed.map(toResumeIntentRow);
}

/**
 * The held-lease guard every in-flight write of a delivery shares (cinatra#3745):
 * the row is `delivering`, not dead-lettered, under the caller's lease token. The
 * token is the fence: a reclaim replaces it. The expiry time is not read here.
 */
function heldLease(gateId: string, leaseToken: string) {
  return and(
    eq(artifactReviewResumeOutbox.gateId, gateId),
    eq(artifactReviewResumeOutbox.leaseToken, leaseToken),
    eq(artifactReviewResumeOutbox.status, "delivering"),
    isNull(artifactReviewResumeOutbox.deadLetteredAt),
  );
}

/**
 * Extend a held lease (cinatra#3745). The delivery renews while it is in
 * flight and fences on it before every send, re-send and replay. False when the
 * lease is no longer this worker's: the caller must send, release and close nothing.
 */
export async function renewResumeIntentLease(gateId: string, leaseToken: string, leaseMs: number): Promise<boolean> {
  const ms = Math.max(1000, leaseMs);
  const renewed = await db
    .update(artifactReviewResumeOutbox)
    .set({ leaseExpiresAt: sql`now() + (${ms} || ' milliseconds')::interval`, updatedAt: sql`now()` })
    .where(heldLease(gateId, leaseToken))
    .returning({ gateId: artifactReviewResumeOutbox.gateId });
  return renewed.length === 1;
}

/**
 * The claim mark and send witness of an intent this worker leases, read AFTER
 * the run (cinatra#3745): an entry into `running` by another driver clears the
 * mark in the run's own transaction, so the claim-time copy can be stale. Null
 * when the row is no longer under this lease.
 */
export async function readResumeIntentClaim(
  gateId: string,
  leaseToken: string,
): Promise<{ runClaimed: boolean; result: unknown } | null> {
  const rows = await db
    .select({ runClaimedAt: artifactReviewResumeOutbox.runClaimedAt, result: artifactReviewResumeOutbox.resumeTaskResult })
    .from(artifactReviewResumeOutbox)
    .where(heldLease(gateId, leaseToken))
    .limit(1);
  const row = rows[0];
  return row ? { runClaimed: row.runClaimedAt != null, result: row.result ?? null } : null;
}

/**
 * Record the A2A task this gate's send returned, under the held lease and the
 * delivery's own run claim (cinatra#3745), BEFORE the handler runs. A
 * re-claim that finds it replays the handler instead of re-sending. The caller
 * strips the run token first. False when the lease or the claim is gone.
 */
export async function recordResumeTaskResult(gateId: string, leaseToken: string, task: unknown): Promise<boolean> {
  const recorded = await db
    .update(artifactReviewResumeOutbox)
    .set({ resumeTaskResult: task, updatedAt: sql`now()` })
    .where(and(heldLease(gateId, leaseToken), isNotNull(artifactReviewResumeOutbox.runClaimedAt)))
    .returning({ gateId: artifactReviewResumeOutbox.gateId });
  return recorded.length === 1;
}

// The two writes a run edge makes to the resume intents (cinatra#3745).
// transitionRunStatus (run-transition.ts) calls them inside the run's own
// guarded transaction, right after its CAS. They live here because this store
// owns every write to the resume outbox (the review-decision writer guard).

/** What a fenced run edge does to its intent's claim mark. */
export type ResumeIntentClaimMark = "claim" | "release" | "none";

/**
 * Fence a run edge on its intent's held lease, in the run's transaction, and
 * move the claim mark with the edge: "claim" sets run_claimed_at and clears the
 * recorded task, "release" clears both, "none" only fences. A release also
 * needs the mark still set: an entry into `running` by another driver clears
 * it, so a delivery that read the run before that entry puts nothing back.
 * False when no row is `delivering` under this lease for this run (for a
 * release, with the mark set); the caller then throws, so the run CAS rolls
 * back with it.
 */
export async function fenceResumeIntentLeaseInRunTx(
  tx: GuardedRunTx,
  input: { runId: string; gateId: string; leaseToken: string; claimMark: ResumeIntentClaimMark },
): Promise<boolean> {
  const claimMark =
    input.claimMark === "claim"
      ? { runClaimedAt: sql`now()`, resumeTaskResult: null }
      : input.claimMark === "release"
        ? { runClaimedAt: null, resumeTaskResult: null }
        : {};
  const fenced = await (tx as unknown as typeof db)
    .update(artifactReviewResumeOutbox)
    .set({ ...claimMark, updatedAt: sql`now()` })
    .where(
      and(
        eq(artifactReviewResumeOutbox.gateId, input.gateId),
        eq(artifactReviewResumeOutbox.runId, input.runId),
        eq(artifactReviewResumeOutbox.leaseToken, input.leaseToken),
        eq(artifactReviewResumeOutbox.status, "delivering"),
        isNull(artifactReviewResumeOutbox.deadLetteredAt),
        ...(input.claimMark === "release" ? [isNotNull(artifactReviewResumeOutbox.runClaimedAt)] : []),
      ),
    )
    .returning({ gateId: artifactReviewResumeOutbox.gateId });
  return fenced.length === 1;
}

/**
 * On every run edge into `running`, in the run's transaction: clear the claim
 * marks of the run's OTHER delivering intents, because another driver advances
 * the run from now on. The recorded task is KEPT: it is the witness that the
 * intent's resume was delivered, so its delivery closes instead of waiting, and
 * with no mark it is never replayed (cinatra#3745). `keepGateId` is the
 * delivery's own gate on its claim (null on any other entry). One statement on
 * the tx's `execute` surface.
 */
export async function clearOtherResumeClaimsInRunTx(
  tx: GuardedRunTx,
  input: { runId: string; keepGateId: string | null },
): Promise<void> {
  const keep = input.keepGateId === null ? sql`` : sql` AND gate_id <> ${input.keepGateId}`;
  await tx.execute(
    sql`UPDATE ${artifactReviewResumeOutbox} SET run_claimed_at = NULL, updated_at = now()
        WHERE run_id = ${input.runId} AND status = 'delivering' AND run_claimed_at IS NOT NULL${keep}`,
  );
}

/**
 * The latest decision of these gates, when the flow never received it: its
 * intent has no recorded task. The delivery closes an intent when it finds the
 * run stopped, so a closed intent without a task is one of them (cinatra#7462).
 */
export async function readUndeliveredDecision(
  gateIds: readonly string[],
  executor: GateStoreExecutor = db,
): Promise<string | null> {
  if (gateIds.length === 0) return null;
  const [latest] = await executor
    .select({ gateId: artifactReviewResumeOutbox.gateId, result: artifactReviewResumeOutbox.resumeTaskResult })
    .from(artifactReviewResumeOutbox)
    .where(inArray(artifactReviewResumeOutbox.gateId, [...gateIds]))
    .orderBy(desc(artifactReviewResumeOutbox.createdAt), desc(artifactReviewResumeOutbox.gateId))
    .limit(1);
  return latest && latest.result === null ? latest.gateId : null;
}

/**
 * Hand such a decision to the delivery again, in the transaction that reopens
 * the run (cinatra#7462). The lease goes, so a delivery that still holds the old
 * one can neither send nor close it.
 */
export async function rearmUndeliveredDecision(executor: GateStoreExecutor, gateId: string): Promise<boolean> {
  const rearmed = await executor
    .update(artifactReviewResumeOutbox)
    .set({
      status: "pending", attempts: 0, leaseToken: null, leaseExpiresAt: null,
      runClaimedAt: null, deadLetteredAt: null, updatedAt: sql`now()`,
    })
    .where(and(eq(artifactReviewResumeOutbox.gateId, gateId), isNull(artifactReviewResumeOutbox.resumeTaskResult)))
    .returning({ gateId: artifactReviewResumeOutbox.gateId });
  return rearmed.length === 1;
}

/**
 * Close the leased intent of a run that is still stopped, under the lock on the
 * run's row that Resume takes before it reads the review (cinatra#7462). So
 * either Resume sees the closed intent and arms it again, or this sees the
 * reopened run and closes nothing. Null when the run is no longer stopped.
 */
export async function closeIntentOfStoppedRun(runId: string, gateId: string, leaseToken: string): Promise<boolean | null> {
  return withRunDecisionLock(runId, async (tx) => {
    const [run] = await tx.select({ status: agentRuns.status }).from(agentRuns).where(eq(agentRuns.id, runId));
    return run?.status === "stopped" ? markResumeIntentDelivered(gateId, leaseToken, tx) : null;
  });
}

/**
 * Leave a leased intent for a later lease (cinatra#3745). The delivery found
 * another driver holding the run with no witness that this gate's resume was
 * delivered, so it decides nothing now: a claim that fails before its dispatch
 * puts the run back on this gate. The row stays `delivering` under this lease
 * until the lease lapses. The claim's attempt stays used, as for every outcome
 * that leaves an intent for a re-claim (cinatra#4312): a deferral that repeats
 * on every attempt is dead-lettered for ops like any other. False when the
 * lease is no longer this worker's.
 */
export async function deferResumeIntent(gateId: string, leaseToken: string): Promise<boolean> {
  const deferred = await db
    .update(artifactReviewResumeOutbox)
    .set({ updatedAt: sql`now()` })
    .where(heldLease(gateId, leaseToken))
    .returning({ gateId: artifactReviewResumeOutbox.gateId });
  return deferred.length === 1;
}

/**
 * Mark a leased resume intent DELIVERED — single-shot, guarded by the lease
 * token so a STALE worker (whose lease expired and was re-claimed) can never mark
 * another worker's in-flight delivery done. Returns true iff the row was still
 * `delivering` under this token. The token is the fence (a reclaim replaces it);
 * neither the expiry time nor `dead_lettered_at` is read, so an expired token
 * that no one reclaimed, and a dead-lettered row still `delivering`, are marked
 * done (cinatra#3745 states this; it changes nothing here).
 */
export async function markResumeIntentDelivered(
  gateId: string,
  leaseToken: string,
  executor: GateStoreExecutor = db,
): Promise<boolean> {
  const done = await executor
    .update(artifactReviewResumeOutbox)
    .set({ status: "done", updatedAt: sql`now()` })
    .where(
      and(
        eq(artifactReviewResumeOutbox.gateId, gateId),
        eq(artifactReviewResumeOutbox.leaseToken, leaseToken),
        eq(artifactReviewResumeOutbox.status, "delivering"),
      ),
    )
    .returning({ gateId: artifactReviewResumeOutbox.gateId });
  return done.length === 1;
}

/**
 * cinatra#4312 — run `fn` in one transaction that holds a SHARE lock on the
 * run's row. The resume worker writes the acknowledgement that keeps a run
 * parked (another artifact of the pause, or a regenerated artifact's review, is
 * open; no resume is sent) inside this lock, on a re-read of the family and of
 * its repair lineages. A close of a lineage with no gate decision takes the
 * same row with `FOR NO KEY UPDATE` before it reads the lineage and the family's
 * decisions and inserts a resume intent that carries the latest one
 * (lifecycle-repair-store `carryDeclaredReviewDecision`). So the two cannot
 * interleave: either the acknowledgement commits first and the close then reads
 * the lineage closed and inserts the carrier, or the close commits first and the
 * re-read sees the lineage closed and the worker resumes the run itself. A run
 * row that does not exist takes no lock; `fn` still runs.
 */
export async function withRunDecisionLock<T>(
  runId: string,
  fn: (tx: GateStoreExecutor) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.select({ id: agentRuns.id }).from(agentRuns).where(eq(agentRuns.id, runId)).for("share");
    return fn(tx);
  });
}

/**
 * cinatra#3745: LEASE the claimed intents that used their attempts, to settle
 * them. Such an intent's last claim died after it took the attempt and before
 * it put the run back on its gate: the mark is still set, no lease is live, and
 * neither the claim nor the dead-letter pass takes it. A fresh lease token and
 * expiry are stamped, `attempts` is NOT incremented: the settle sends nothing.
 * It replays a recorded task and closes the intent, or it puts the run back (a
 * release under this lease) and then dead-letters the intent under the same lease. One winner per row (FOR UPDATE SKIP LOCKED); a
 * settle that dies is leased again once its lease lapsed.
 */
export async function leaseExhaustedResumeClaims(opts?: {
  limit?: number;
  leaseMs?: number;
}): Promise<ResumeIntentRow[]> {
  const limit = Math.max(1, Math.min(opts?.limit ?? 20, 200));
  const leaseMs = Math.max(1000, opts?.leaseMs ?? 60_000);
  const leaseToken = randomUUID();

  const leased = await db.transaction(async (tx) => {
    const candidates = await tx
      .select({ gateId: artifactReviewResumeOutbox.gateId })
      .from(artifactReviewResumeOutbox)
      .where(
        and(
          isNull(artifactReviewResumeOutbox.deadLetteredAt),
          isNotNull(artifactReviewResumeOutbox.runClaimedAt),
          gte(artifactReviewResumeOutbox.attempts, artifactReviewResumeOutbox.maxAttempts),
          eq(artifactReviewResumeOutbox.status, "delivering"),
          or(
            isNull(artifactReviewResumeOutbox.leaseExpiresAt),
            lte(artifactReviewResumeOutbox.leaseExpiresAt, sql`now()`),
          ),
        ),
      )
      .orderBy(artifactReviewResumeOutbox.createdAt)
      .limit(limit)
      .for("update", { skipLocked: true });

    if (candidates.length === 0) return [];
    return tx
      .update(artifactReviewResumeOutbox)
      .set({
        leaseToken,
        leaseExpiresAt: sql`now() + (${leaseMs} || ' milliseconds')::interval`,
        updatedAt: sql`now()`,
      })
      .where(inArray(artifactReviewResumeOutbox.gateId, candidates.map((c) => c.gateId)))
      .returning();
  });

  return leased.map(toResumeIntentRow);
}

/**
 * cinatra#3745: dead-letter ONE intent under the held lease: the settle of a
 * claimed intent that used its attempts, after it put the run back or found
 * nothing of this gate to put back. False when the lease is no longer this
 * worker's.
 */
export async function deadLetterResumeIntentUnderLease(
  gateId: string,
  leaseToken: string,
  lastError: string,
): Promise<boolean> {
  const dead = await db
    .update(artifactReviewResumeOutbox)
    .set({ deadLetteredAt: sql`now()`, lastError, updatedAt: sql`now()` })
    .where(heldLease(gateId, leaseToken))
    .returning({ gateId: artifactReviewResumeOutbox.gateId });
  return dead.length === 1;
}

// ---------------------------------------------------------------------------
// Gate-store extension: resume DEAD-LETTER (cinatra#2038, epic #2037 S0).
//
// The 0072 lease drain re-claims a delivering row whenever its lease expires —
// with no ceiling, a permanently-undeliverable resume would be re-leased forever.
// This slice adds a `max_attempts` ceiling + a `dead_lettered_at` STATE marker: a
// row whose `attempts` reached its `max_attempts` and is not `done` is
// DEAD-LETTERED (removed from the claim set — see `claimPendingResumeIntents` —
// and surfaced to ops), never silently retried into oblivion.
// ---------------------------------------------------------------------------

/**
 * Dead-letter every resume intent that has EXHAUSTED its delivery attempts
 * (`attempts >= max_attempts`), is not yet `done` / already dead-lettered, AND is
 * NOT actively in-flight. A `delivering` row with a LIVE lease is left alone — its
 * current attempt may still succeed; only once that lease EXPIRES (the worker
 * crashed / gave up) is the exhausted row dead-lettered instead of re-claimed. A
 * `pending` row (no live lease) with exhausted attempts is dead-lettered directly.
 * Sets `dead_lettered_at = now()` (+ an optional `last_error`) so the row leaves
 * the claim set and appears in ops visibility. Bounded to `limit` per pass via a
 * LIMIT subquery; returns the ACTUAL count transitioned. Idempotent.
 */
export async function deadLetterExhaustedResumeIntents(opts?: {
  lastError?: string;
  limit?: number;
}): Promise<number> {
  const limit = Math.max(1, Math.min(opts?.limit ?? 100, 500));
  // The FULL eligibility predicate: exhausted, not delivered/dead, and NOT
  // actively in-flight (a `delivering` row with a LIVE lease is left to finish).
  const eligibleCond = and(
    isNull(artifactReviewResumeOutbox.deadLetteredAt),
    // cinatra#3745: an intent whose delivery still holds the run (its claim
    // mark is set) is left out: a dead letter alone would leave the run
    // `running` with no driver. The sweep settles it first under its own lease
    // (`leaseExhaustedResumeClaims`): the run goes back on its gate, then that
    // lease dead-letters the intent (`deadLetterResumeIntentUnderLease`). Once
    // a release cleared the mark, this pass takes it like any other.
    isNull(artifactReviewResumeOutbox.runClaimedAt),
    gte(artifactReviewResumeOutbox.attempts, artifactReviewResumeOutbox.maxAttempts),
    or(
      // A pending (un-leased) exhausted row.
      eq(artifactReviewResumeOutbox.status, "pending"),
      // A delivering row with NO LIVE lease — expired OR never set (NULL). Either
      // way no worker is in-flight, so an exhausted strand is dead-letterable; a
      // NULL-lease delivering row would otherwise be un-claimable AND
      // un-dead-letterable (stuck forever). A LIVE lease (future, non-null) matches
      // neither branch, so the "leave an in-flight attempt to finish" rule holds.
      and(
        eq(artifactReviewResumeOutbox.status, "delivering"),
        or(
          isNull(artifactReviewResumeOutbox.leaseExpiresAt),
          lte(artifactReviewResumeOutbox.leaseExpiresAt, sql`now()`),
        ),
      ),
    ),
  );
  const eligible = db
    .select({ gateId: artifactReviewResumeOutbox.gateId })
    .from(artifactReviewResumeOutbox)
    .where(eligibleCond)
    .limit(limit);
  const dead = await db
    .update(artifactReviewResumeOutbox)
    .set({
      deadLetteredAt: sql`now()`,
      lastError: opts?.lastError ?? "resume delivery attempts exhausted",
      updatedAt: sql`now()`,
    })
    // RE-ASSERT the FULL eligibility predicate under the UPDATE (a proper CAS), not
    // just `dead_lettered_at IS NULL`: between the subquery select and this update a
    // concurrent claim could re-lease the row (fresh future lease) or a delivery
    // could mark it `done` — neither may be dead-lettered.
    .where(and(inArray(artifactReviewResumeOutbox.gateId, eligible), eligibleCond))
    .returning({ gateId: artifactReviewResumeOutbox.gateId });
  return dead.length;
}

/** cinatra#4476 — the attempts a re-armed intent gets on top of those it used. */
export const RECOVERY_ATTEMPTS_BUDGET = 20;

/**
 * cinatra#4476 — RE-ARM one resume intent that used its attempts, ONCE, for the
 * upgrade recovery (`declared-review-recovery.ts`, which holds the run row
 * `FOR NO KEY UPDATE` and the pause's once marker in the same transaction).
 *
 * A compare-and-set on the whole state: the row is `pending` or `delivering` (the
 * two states a writer leaves an open intent in; a `done` row and a row in any other
 * status are never written), it is dead-lettered or has used its attempts, and no
 * lease is live (`pending`, or a lease that is missing or expired). So an intent a
 * worker holds, one the claim can still take, and a closed one are never written.
 * The write:
 *   - `status` 'pending', `lease_token` and `lease_expires_at` cleared: the next
 *     claim takes it like a new intent, and no earlier holder's lease token can
 *     mark it (the mark is lease-guarded);
 *   - `dead_lettered_at` cleared: it leaves the ops list;
 *   - `attempts` kept, `max_attempts` = attempts + RECOVERY_ATTEMPTS_BUDGET: the
 *     count of claims stays the record, and the bound holds again after the new
 *     budget;
 *   - `last_error` keeps the earlier error behind a note of the re-arm.
 * The kind and response text are not written. Returns true when it wrote the row.
 */
export async function rearmExhaustedResumeIntent(
  executor: GateStoreExecutor,
  gateId: string,
): Promise<boolean> {
  const rows = await executor
    .update(artifactReviewResumeOutbox)
    .set({
      status: "pending",
      leaseToken: null,
      leaseExpiresAt: null,
      deadLetteredAt: null,
      maxAttempts: sql`${artifactReviewResumeOutbox.attempts} + ${RECOVERY_ATTEMPTS_BUDGET}`,
      lastError: sql`'re-armed once by the upgrade recovery; before: ' || coalesce(${artifactReviewResumeOutbox.lastError}, 'no error recorded')`,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(artifactReviewResumeOutbox.gateId, gateId),
        inArray(artifactReviewResumeOutbox.status, ["pending", "delivering"]),
        or(
          isNotNull(artifactReviewResumeOutbox.deadLetteredAt),
          gte(artifactReviewResumeOutbox.attempts, artifactReviewResumeOutbox.maxAttempts),
        ),
        or(
          eq(artifactReviewResumeOutbox.status, "pending"),
          isNull(artifactReviewResumeOutbox.leaseExpiresAt),
          lte(artifactReviewResumeOutbox.leaseExpiresAt, sql`now()`),
        ),
      ),
    )
    .returning({ gateId: artifactReviewResumeOutbox.gateId });
  return rows.length === 1;
}

export interface DeadLetteredResumeRow {
  gateId: string;
  runId: string;
  reviewTaskId: string;
  kind: "approve" | "reject";
  attempts: number;
  maxAttempts: number;
  lastError: string | null;
  deadLetteredAt: Date | null;
  /** The org that owns the gate this resume intent belongs to (the resume outbox
   * itself carries no org column — it is joined from the gate, which is also what
   * makes the ops surface org-scopable). Null only for a gate that no longer
   * exists (the FK cascades, so in practice never). */
  orgId: string | null;
}

/**
 * Ops visibility: the dead-lettered resume intents (delivery attempts exhausted).
 * The surface the S0 AC's "dead-letter transition … surfaced in ops visibility"
 * requires — consumed by `/configuration/lifecycle-operations` (cinatra#2047 D-4);
 * before that lane nothing in production read this set, so a stuck review release
 * was silent.
 *
 * `orgId` SCOPES the read through the joined gate (a multi-tenant ops surface must
 * never show another org's stuck releases); omitting it returns the unscoped set
 * (tests / a single-org instance script).
 */
export async function readDeadLetteredResumeIntents(opts?: {
  orgId?: string;
  limit?: number;
}): Promise<DeadLetteredResumeRow[]> {
  const limit = Math.max(1, Math.min(opts?.limit ?? 100, 500));
  const rows = await db
    .select({ row: artifactReviewResumeOutbox, orgId: artifactReviewGates.orgId })
    .from(artifactReviewResumeOutbox)
    .leftJoin(artifactReviewGates, eq(artifactReviewGates.id, artifactReviewResumeOutbox.gateId))
    .where(
      opts?.orgId
        ? and(
            isNotNull(artifactReviewResumeOutbox.deadLetteredAt),
            eq(artifactReviewGates.orgId, opts.orgId),
          )
        : isNotNull(artifactReviewResumeOutbox.deadLetteredAt),
    )
    .orderBy(desc(artifactReviewResumeOutbox.deadLetteredAt))
    .limit(limit);
  return rows.map(({ row: r, orgId }) => ({
    gateId: r.gateId,
    runId: r.runId,
    reviewTaskId: r.reviewTaskId,
    kind: r.kind as "approve" | "reject",
    attempts: r.attempts,
    maxAttempts: r.maxAttempts,
    lastError: r.lastError,
    deadLetteredAt: r.deadLetteredAt,
    orgId: orgId ?? null,
  }));
}

// ---------------------------------------------------------------------------
// Disposition inspection (the tombstone-application drain is downstream; the
// record + its `applied_at` pending marker are this store's durable output).
// ---------------------------------------------------------------------------

export interface ReviewDispositionRow {
  id: string;
  gateId: string;
  orgId: string;
  runId: string;
  artifactId: string;
  representationRevisionId: string;
  kind: string;
  appliedAt: Date | null;
}

export async function readGateDispositions(gateId: string): Promise<ReviewDispositionRow[]> {
  const rows = await db
    .select()
    .from(artifactReviewDispositions)
    .where(eq(artifactReviewDispositions.gateId, gateId));
  return rows.map((r) => ({
    id: r.id,
    gateId: r.gateId,
    orgId: r.orgId,
    runId: r.runId,
    artifactId: r.artifactId,
    representationRevisionId: r.representationRevisionId,
    kind: r.kind,
    appliedAt: r.appliedAt,
  }));
}

export interface ReviewAuditRowRead {
  gateId: string;
  runId: string;
  reviewTaskId: string;
  decisionFingerprint: string;
  artifactId: string;
  representationRevisionId: string;
  disposition: string;
  /** The keys of the rows left ticked in this version; null when no ticks were sent (cinatra#7947). */
  tickedRows: string[] | null;
  rendererKind: string;
  rendererPackage: string | null;
  rendererDigest: string | null;
  /** The reviewer's note; null when none was written or the row is older than the column. */
  note: string | null;
}

export async function readGateAuditRows(gateId: string): Promise<ReviewAuditRowRead[]> {
  const rows = await db
    .select()
    .from(artifactReviewAudit)
    .where(eq(artifactReviewAudit.gateId, gateId));
  return rows.map((r) => ({
    gateId: r.gateId,
    runId: r.runId,
    reviewTaskId: r.reviewTaskId,
    decisionFingerprint: r.decisionFingerprint,
    artifactId: r.artifactId,
    representationRevisionId: r.representationRevisionId,
    disposition: r.disposition,
    tickedRows: r.tickedRows,
    rendererKind: r.rendererKind,
    rendererPackage: r.rendererPackage,
    rendererDigest: r.rendererDigest,
    note: r.note,
  }));
}

// ---------------------------------------------------------------------------
// Run-access resolution — the run/gate ports' `verifyRunAccess` half. Resolves
// the run's effective auth policy + co-owners exactly as review-task-actions'
// resume gate does, then enforces the review op against the ACTUAL reviewing
// actor. Kept here (agents-coupled) so the artifact-side binder in
// src/app/artifacts/[id]/review-target-prepare.ts stays free of any
// agents-package coupling (the #1807 split).
//
//   preparation  → op "read"          (a reviewer must be able to READ the run)
//   approve/reject → op "approveHitl"  (a terminal decision drives the gate)
//   comment      → op "respondToHitl"  (a non-terminal annotation)
//
// A null run becomes a 404-shaped AuthzError inside enforceRunAccess so a caller
// cannot probe foreign run ids via the error — mapped here to {ok:false,404}.
// ---------------------------------------------------------------------------

export async function enforceReviewRunAccess(
  runId: string,
  actor: PrimitiveActorContext,
  op: "read" | ReviewRunAccessOp,
  roles?: ActorRoleHints,
  options?: { includeOrgId: true },
): Promise<RunAccessOutcome> {
  // Plain fetch (no actor ⇒ no internal enforce) — this helper OWNS the gate.
  const run = await readAgentRunById(runId);
  let runForCheck: RunForAccessCheck | null = null;
  if (run) {
    // Resolve the effective policy through the SHARED resolver (falls back to
    // DEFAULT_AGENT_AUTH_POLICY — owner-only — when both run + template policy
    // are null; a bare `?? null` would let a null policy read as no ceiling).
    // Spread `...run` so `oboCeiling` (and the rest of the run record) rides into
    // enforceRunAccess for OBO containment — the exact runForCheck construction
    // readAgentRunById uses; a hand-picked subset silently dropped the ceiling.
    let effectivePolicy = run.authPolicy;
    if (!effectivePolicy) {
      const template = run.templateId ? await readAgentTemplateById(run.templateId) : null;
      effectivePolicy = resolveEffectivePolicy(run, template);
    }
    const coOwnerRows = await readRunCoOwners(run.id);
    runForCheck = {
      ...run,
      effectivePolicy,
      coOwnerUserIds: coOwnerRows.map((r) => r.userId),
    };
  }
  try {
    await enforceRunAccess(runForCheck, actor, op, roles);
    return { ok: true, ...(options?.includeOrgId && run ? { orgId: run.orgId } : {}) };
  } catch (err) {
    if (err instanceof AuthzError) return { ok: false, status: err.statusCode };
    throw err;
  }
}

import "server-only";

// ---------------------------------------------------------------------------
// lifecycle-repair-store (cinatra#2040, epic #2037 S2)
//
// The PERSISTENCE + DRIVE half of the REPAIR LOOP. S0 (#2038) decided the
// `changes_requested` + repair-protocol contracts FENCED; S1 (#2039) shipped
// automatic review (auto-gates, effects-gating, delivery/disposition workers,
// production-side batch coalescing with an IN-MEMORY seal). This store is S2's
// consumer: it UNFENCES `changes_requested` and ships the first complete
// request → repair → re-review round-trip, plus the two routed schema additions
// (the durable batch-membership epoch that replaces S1's in-memory seal, and the
// durable rejected-recommendation efficacy row).
//
//   recordChangesRequested   — a reviewer says "make these changes": CLOSE the
//                              immutable review attempt (CAS the base gate
//                              pending → resolved, disposition 'changes_requested')
//                              and OPEN a durable repair (structured findings, the
//                              base-revision CAS witness, the cycle-guard attempt
//                              counter, the route). Fail-closed on a stale/tombstoned
//                              base; escalates (never dispatches) past the cycle bound.
//   submitRepairResponse     — the producer's typed response: validate lineage +
//                              base-revision CAS + live re-authorization, then PIN
//                              the successor revision in a NEW gate (never repin under
//                              the reviewer) and re-point the artifact's held effect
//                              onto the successor.
//   sealBatchEpoch / resolveOpenBatchEpoch / closeBatchEpoch — the DURABLE
//                              sealed-membership epoch: the frozen membership is
//                              persisted BEFORE any gate emit, so a re-sweep after a
//                              crash recovers the FROZEN set instead of re-snapshotting
//                              a grown pending set (closing S1's documented crash-window).
//   recordBatchDisposition   — the durable per-epoch aggregate disposition
//                              (approved / changes_requested / rejected / partially_approved).
//   writeRunRejectedRecommendations — the routed AC-6 rejected-recommendation row.
//
// SWITCHED: this store runs by DEFAULT (the #2047 ruling) and goes inert only
// when a deployment sets `CINATRA_LIFECYCLE_REVIEW_ORCHESTRATION=off` — the
// repair drains short-circuit exactly as the S1 drains do, and with the opt-out
// set no production caller reaches this store (the emitters write no event row).
// ---------------------------------------------------------------------------

import { createHash, randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";

import { db } from "./db";
import {
  agentRuns,
  artifactReviewGates,
  artifactReviewAudit,
  artifactProducedOutbox,
  artifactReviewResumeOutbox,
  artifactVerificationRecords,
  lifecycleRepair,
  lifecycleBatchEpoch,
  lifecycleBatchDisposition,
} from "./schema";
import { emitArtifactReviewGate, ArtifactReviewGateError } from "./artifact-review-gate-store";
import type { OrgWriteAuthority } from "@cinatra-ai/org-write-kernel";
import { guardedRunWrite } from "./org-write-run-seam";
import { markPauseChangesRequestedInTx, type PauseEndMarkRefusal } from "./run-pause-claim";
import { dispatchAutoGateOpen, dispatchAutoGateResolved } from "./run-wait-notifier";

import {
  validateChangesRequested,
  validateRepairLineage,
  evaluateRepairCycle,
  routeChangesRequested,
  MAX_REPAIR_CYCLES,
  type ChangesRequestedRequest,
  type RepairResponse,
  type RepairFinding,
  type RepairFindingOutcome,
  type ChangesRequestedRoute,
} from "@/lib/lifecycle/lifecycle-repair";
import {
  aggregateBatchDisposition,
  sealBatch,
  batchMembershipHash,
  type BatchTarget,
  type PerTargetOutcome,
  type BatchDisposition,
} from "@/lib/lifecycle/lifecycle-batch";
import {
  REPAIR_SUCCESSOR_TASK_PREFIX,
  VERIFICATION_REOPEN_TASK_PREFIX,
  isRepairSuccessorTaskId,
  isVerificationReopenTaskId,
  repairSuccessorReviewTaskId,
} from "@/lib/lifecycle/lifecycle-orchestration";
import { readRegenerateNote } from "@/lib/lifecycle/lifecycle-policy";
import { baseReviewTaskId, isDeclaredReviewLeg, isDeclaredReviewTaskId } from "@/lib/artifacts/artifact-review-target";
import { createdAtMicrosSql, laterDeclaredPause } from "./declared-review-pause";
import {
  REGENERATE_BOUND_REACHED,
  REGENERATE_NO_NOTE_INPUT,
  REGENERATE_NO_STEP_ROAD,
} from "@/lib/artifacts/review-surface-model";
import { regenerateStepRoadDispatches } from "./regenerate-step-road";

/** The store's executor: the pool, or the caller's open transaction. */
type RepairStoreExecutor =
  | typeof db
  | Parameters<Parameters<typeof db.transaction>[0]>[0];

/** The tail of a repair-successor task id after its prefix: `<repairId>:<attempt>`. */
const SUCCESSOR_TASK_TAIL = /^([^:]+):([1-9][0-9]*)$/;

// ---------------------------------------------------------------------------
// changes_requested — close the review attempt, open the repair.
// ---------------------------------------------------------------------------

/** The synthetic run id a successor gate carries when the repair names no
 * producing run (mirrors the orchestration store's orphan fallback). Exported so
 * the recovery store re-derives the SAME deterministic (run, task) slot a legacy
 * orphan occupies (cinatra#2065). */
export function orphanRepairRunId(repairId: string): string {
  return `lifecycle-repair-orphan:${repairId}`;
}

/** The changes_requested resolution fingerprint the base gate carries — a stable
 * hash over the gate + the idempotency KEY + the sorted finding ids. Keyed on the
 * stable `idempotencyKey` (NOT the per-attempt `decisionId`), so a response-lost
 * retry with the same key re-derives the SAME fingerprint → the gate CAS re-read is
 * idempotent. */
function changesRequestedFingerprint(req: ChangesRequestedRequest): string {
  const material = JSON.stringify({
    gateId: req.gateId,
    idempotencyKey: req.idempotencyKey,
    disposition: "changes_requested",
    findingIds: req.findings.map((f) => f.id).sort(),
  });
  return `changes_requested:${createHash("sha256").update(material).digest("hex")}`;
}

/** Sorted finding-id fingerprint — the payload guard for an idempotency-key reuse
 * (the same key MUST carry the same findings). */
function findingIdSignature(findings: ReadonlyArray<{ id: string }>): string {
  return findings.map((f) => f.id).sort().join("");
}

export interface RecordChangesRequestedInput {
  /** The base gate that received the decision. */
  runId: string;
  reviewTaskId: string;
  orgId: string;
  request: ChangesRequestedRequest;
  /** Whether the producing agent declares the `repairs` capability. */
  repairCapable: boolean;
  /** An org-designated repair route for a non-repairing producer (else escalate). */
  orgRepairRoute?: string | null;
  producerRunId?: string | null;
  producerAgentId?: string | null;
  /** The LIVE current revision of the base artifact (the store's caller resolves
   * it — host-specific). null ⇒ the base was tombstoned/removed. */
  currentBaseRevisionId: string | null;
  // cinatra#4312 — no caller-set lineage id: the store derives the lineage from
  // the decided gate itself (`deriveDecidedGateLineage`), because the lineage
  // decides same-artifact enforcement, the verification reopen, the carrier
  // scope and the resume road.
  /** The cycle bound (test override); defaults to `MAX_REPAIR_CYCLES`. */
  maxCycles?: number;
  /** The DECIDING actor (cinatra#2047 D-2). `changes_requested` RESOLVES the base
   * gate, so it is a terminal decision and must leave the same decider of record
   * the approve/reject commit now leaves: `resolved_by` on the gate. Null where
   * the host cannot name an actor (a worker-driven record). */
  decidedBy?: string | null;
  /**
   * WHICH ROAD ASKED (cinatra#3080 acceptance item 4). Two callers reach this
   * one operation and they want different things of a run that has nothing left
   * to make the work again:
   *
   *   `typed`      — the change road's own request. A producer that cannot
   *                  repair ESCALATES to a human or an org route: the request is
   *                  recorded, the gate closes, and a person picks it up. That
   *                  is the route's design and it is unchanged.
   *   `regenerate` — the review floor's Regenerate, which promises exactly one
   *                  thing: this work, made again, under a successor gate. When
   *                  no producing step can deliver that, the operation REFUSES
   *                  before it writes anything and the gate stays PENDING. It
   *                  must never settle a gate whose successor is not coming —
   *                  the shape a real run was found in: one gate row before, one
   *                  gate row after, a review closed for a revision nobody was
   *                  going to make.
   *
   * Defaults to `typed`, so every caller that predates this field keeps its
   * behaviour byte for byte.
   */
  origin?: "typed" | "regenerate";
  /**
   * THE PRODUCING STEP'S DECLARED NOTE INPUT (cinatra#3080, the 2026-10-13
   * decision): the producing template's artifact-scoped `regenerate` entry
   * (cinatra#4264) for the node that filed the reviewed revision, or null when
   * there is none. Read ONLY for `origin: "regenerate"`, where it REPLACES
   * `repairCapable`: a Regenerate is available exactly when that step declares
   * its Note input, whatever the agent-level flag or the template's root
   * `repairFindingsInput` says. Absent or null ⇒ the Regenerate is refused with
   * the plain reason, before anything is written. A recorded Regenerate stores
   * the entry's `artifactNode` as the repair's `regenerate_node_id` (the
   * Regenerate intent), so its dispatch re-derives the same entry and never
   * runs it as an ordinary repair. While no step road dispatches a Regenerate
   * (`regenerateStepRoadDispatches`), an admitted Regenerate is refused before
   * anything is written. Ignored by the `typed` road.
   */
  regenerateEntry?: { artifactNode: string; step: string; noteInput: string } | null;
  /**
   * cinatra#4245: the change request ENDS the pause of `runId` at a review step
   * the flow declares itself (`pauseTaskId` is the A2A task of that pause). Only
   * `invalid-request` and a new record's `tombstoned-base` or `stale-base` answer
   * before the guard. The record writes only inside ONE transaction guarded for
   * `runId` under `authority` (the best-effort clear of the gate's notification
   * follows the commit). There the gate must be a `wayflow-` gate of this run,
   * org and task (or its leg `#<n>`, n a decimal from 2 without a leading zero;
   * any other suffix refuses), a retry answers from an existing repair only
   * when that repair ended the pause, and a new record writes the run's end
   * mark (locking the run row), then refuses while a gate of the run (another
   * gate, or this one by a concurrent record) has a requested repair that ended
   * no pause, then writes the gate's compare-and-set (bound to `runId`, the org
   * and the gate's review task) and the repair row, which keeps the generation
   * the mark ended (the drain's order to stop the run). A record that ends no
   * pause takes its gate's run row FOR KEY SHARE first, so it commits either before
   * the declared record's sibling read (which refuses while that repair is still
   * `requested`; one the drain moved off `requested` first does not refuse it: a
   * dispatched one started its repair run before the end mark existed, an
   * escalated one started no run) or after the end mark is committed (and the
   * drain then holds its repair). A `pause-*` refusal writes
   * nothing; a guard refusal throws. Absent for every other change request,
   * whose road is unchanged; no caller passes it yet.
   */
  declaredPause?: { pauseTaskId: string; authority: OrgWriteAuthority | undefined };
}

/** The gate fields the verification-reopen binding reads. */
type ReopenCandidateGate = { id: string; runId: string; orgId: string };

/**
 * cinatra#4312 — did the verification of `repair`'s successor open `gate` as its
 * reopen? The proof is the name on the record: `lifecycle-verification-store`
 * writes `reopened_gate_id` in the transaction that inserts the gate, only when it
 * inserted it. A gate that merely occupies the (run, task) slot has no such name,
 * unless a repair row at attempt 2 or later already rests on it: the statement of
 * core__0125's backfill, which the review orchestration sweep repeats, names such
 * a gate, and it cannot tell an old writer's row from a hand-written one.
 * All of:
 *   - the repair is `repaired` with a successor gate;
 *   - the record `verify:<successor>` is bound to that gate and names `gate`, so a
 *     verified, withheld or cycle-bound verification (which opens no gate), and a
 *     verification that answered `reopen-conflict`, pass for no gate. A database
 *     upgraded from before the name gets it by the backfill of core__0125, which the
 *     upgrade runs once and the sweep repeats; its header states its limit;
 *   - `gate` is on the repair's producing run, or its orphan run id, and in the
 *     repair's org. The external-change road takes its run and org from its caller,
 *     and it names what it inserted there;
 *   - the repair's lineage is not a declared review leg's: the external-change road
 *     can open and name a gate on such a successor, and a note on it is refused. A
 *     lineage whose root cannot be read (`readBoundLineageRoot` throws) passes for no
 *     gate either.
 * The pinned revision is not compared: a read-back verification reopens on its
 * read-back revision.
 *
 * cinatra#4476 — `declaredLineage: "read"` leaves out the declared-lineage check
 * and nothing else: the lineage's root must still be bound to it (attempt 1 is one
 * repair of the root gate, in the root gate's org; a root that cannot be read or
 * is not bound passes for no gate in both modes). Only the chain check
 * (`assertWellFormedLineage`) passes "read". It reads an
 * attempt that is ALREADY WRITTEN on a named reopen gate of a declared leg's
 * lineage. The new code never writes such an attempt: the record-time road
 * (`deriveDecidedGateLineage`) keeps the check, so a note on that gate is refused
 * (`lineage-unbound`). Such an attempt comes from an old writer during the deploy
 * window (or from a hand-written row), and only the backfill statement names its
 * gate. Without this, that lineage reads `malformed-lineage` for ever and no road
 * resumes its run.
 */
async function isRecordedVerificationReopen(
  gate: ReopenCandidateGate,
  repair: LineageAttemptRow,
  executor: RepairStoreExecutor = db,
  declaredLineage: "refuse" | "read" = "refuse",
): Promise<boolean> {
  if (repair.status !== "repaired" || !repair.successorGateId) return false;
  if (gate.runId !== (repair.producerRunId ?? orphanRepairRunId(repair.id))) return false;
  if (gate.orgId !== repair.orgId) return false;
  // Both modes read the lineage's bound root (`readBoundLineageRoot`: attempt 1 is
  // one repair of the root gate, in the root gate's org), so the reopen link holds
  // the whole chain to the root's org. Only "refuse" then refuses a declared leg's
  // lineage.
  try {
    const root = await readBoundLineageRoot(repair.lineageId, executor);
    if (declaredLineage === "refuse" && isDeclaredRoot(root)) return false;
  } catch {
    return false;
  }
  const [record] = await executor
    .select({ gateId: artifactVerificationRecords.gateId, reopenedGateId: artifactVerificationRecords.reopenedGateId })
    .from(artifactVerificationRecords)
    .where(eq(artifactVerificationRecords.id, `verify:${repair.successorGateId}`))
    .limit(1);
  return record?.gateId === repair.successorGateId && record.reopenedGateId === gate.id;
}

/**
 * cinatra#4312 — the repair lineage a `changes_requested` on gate `gateId` joins,
 * read from the decided gate's OWN persisted task id (never from the caller):
 *   - a repair-SUCCESSOR gate (`${PREFIX}<repairId>:<attempt>`) joins the lineage
 *     of the repair that names THIS gate as its successor, at that attempt and in
 *     the gate's org; any other state refuses (`lineage-unbound`);
 *   - a post-change VERIFICATION-REOPEN gate (cinatra#2042) joins the lineage of
 *     the repair whose successor its verification read, so the cycle bound
 *     counts the verify→reopen→repair loop, but only when that verification's
 *     record names the gate (`isRecordedVerificationReopen`); a reopen-shaped gate
 *     that names a repair's successor in any other way refuses (`lineage-unbound`), as does more than one repair
 *     naming that successor. A reopen-shaped gate whose encoded gate is no
 *     repair's successor (an external-change verification) starts a fresh
 *     lineage;
 *   - every other gate starts a fresh lineage: its own id.
 * A gate that does not exist starts a fresh lineage here; the gate CAS of the
 * record refuses it.
 */
async function deriveDecidedGateLineage(
  gateId: string,
): Promise<{ ok: true; lineageId: string } | { ok: false; code: "lineage-unbound"; error: string }> {
  const [gate] = await db
    .select({
      id: artifactReviewGates.id,
      runId: artifactReviewGates.runId,
      reviewTaskId: artifactReviewGates.reviewTaskId,
      orgId: artifactReviewGates.orgId,
    })
    .from(artifactReviewGates)
    .where(eq(artifactReviewGates.id, gateId))
    .limit(1);
  if (!gate) return { ok: true, lineageId: gateId };
  const unbound = (why: string) =>
    ({ ok: false as const, code: "lineage-unbound" as const, error: `gate ${gateId}: ${why}` });
  if (isRepairSuccessorTaskId(gate.reviewTaskId)) {
    const tail = SUCCESSOR_TASK_TAIL.exec(gate.reviewTaskId.slice(REPAIR_SUCCESSOR_TASK_PREFIX.length));
    if (!tail) return unbound(`not a repair successor task id: ${gate.reviewTaskId}`);
    const repair = await readRepair(tail[1]);
    if (!repair || String(repair.attempt) !== tail[2] || repair.successorGateId !== gateId || repair.orgId !== gate.orgId) {
      return unbound(`repair ${tail[1]} does not name this gate as its successor at attempt ${tail[2]}`);
    }
    return { ok: true, lineageId: repair.lineageId };
  }
  if (isVerificationReopenTaskId(gate.reviewTaskId)) {
    // The reopen task encodes the verification id `verify:<successorGateId>`.
    const verificationId = gate.reviewTaskId.slice(VERIFICATION_REOPEN_TASK_PREFIX.length);
    const successorGateId = verificationId.startsWith("verify:") ? verificationId.slice("verify:".length) : verificationId;
    const repairs = successorGateId
      ? await db.select().from(lifecycleRepair).where(eq(lifecycleRepair.successorGateId, successorGateId)).limit(2)
      : [];
    if (repairs.length === 0) return { ok: true, lineageId: gateId };
    if (repairs.length > 1) return unbound(`more than one repair names gate ${successorGateId} as its successor`);
    const [repair] = repairs;
    if (repair.orgId !== gate.orgId) return unbound(`repair ${repair.id} is in another org`);
    if (!(await isRecordedVerificationReopen(gate, repair))) {
      return unbound(`not the verification reopen of repair ${repair.id}'s successor ${successorGateId}`);
    }
    return { ok: true, lineageId: repair.lineageId };
  }
  return { ok: true, lineageId: gateId };
}

/** A refusal of a change request that names its pause, carried out of the guarded
 * transaction so it rolls back. `pause-gate-mismatch`: the gate is not a gate of
 * the run, its org and the named pause task. `pause-mode-conflict`: the gate's
 * repair, or a requested repair of another gate of the run, was opened by a
 * change request that ended no pause. `pause-not-repairable`:
 * the repair would escalate, and only a requested repair is drained. */
class PauseEndMarkRefused extends Error {
  constructor(readonly code: PauseEndMarkRefusal | "pause-gate-mismatch" | "pause-mode-conflict" | "pause-not-repairable") {
    super(`the change request cannot end this pause (${code})`);
    this.name = "PauseEndMarkRefused";
  }
}

/** The pause task of a `wayflow-<task>` gate or of its leg `wayflow-<task>#<n>`,
 * where n is the decimal leg number a review plan gives a leg after the first
 * (2 and up, no leading zero); null for any other review task, a malformed
 * suffix included. */
function pauseTaskOfGate(reviewTaskId: string): string | null {
  const leg = /^wayflow-([^#]+)(?:#(?:[2-9]|[1-9][0-9]+))?$/.exec(reviewTaskId);
  return leg ? leg[1] : null;
}

/** The transaction the record writes on: plain, or the guarded one of a declared pause. */
type RepairRecordTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type RecordChangesRequestedResult =
  | {
      ok: true;
      repairId: string;
      route: ChangesRequestedRoute;
      attempt: number;
      /** 'requested' — a producer repair is pending; 'escalated' — routed to a
       * human / org route or the cycle bound tripped (never dispatch a repair). */
      status: "requested" | "escalated";
      idempotent: boolean;
    }
  | { ok: false; code: string; error: string };

/**
 * Record a `changes_requested` decision. Validates the request shape + the base
 * revision CAS (the base must still be the revision the reviewer saw; a
 * tombstoned/moved base is rejected), CLOSES the immutable review attempt (CAS the
 * base gate pending → resolved, disposition 'changes_requested', so the effect
 * stays HELD — see the disposition-aware `evaluateEffectHold`), and OPENS a durable
 * repair carrying the cycle-guard attempt counter + the route. Past the cycle bound
 * the lineage ESCALATES (never dispatches another repair). Idempotent on the gate
 * (one repair per gate); a re-drive with the same idempotency key returns the
 * existing repair.
 */
export async function recordChangesRequested(
  input: RecordChangesRequestedInput,
): Promise<RecordChangesRequestedResult> {
  const { request } = input;

  const shape = validateChangesRequested(request);
  if (!shape.ok) return { ok: false, code: "invalid-request", error: shape.error };

  // 1. IDEMPOTENCY FIRST (BEFORE the base-revision CAS): a response-lost retry must
  //    still succeed even if the base has since moved — the repair was already
  //    recorded against the revision the reviewer saw. Reconcile an existing repair;
  //    only a genuinely-NEW record runs the base CAS.
  const existing = await db
    .select()
    .from(lifecycleRepair)
    .where(eq(lifecycleRepair.gateId, request.gateId))
    .limit(1);
  // A REGENERATE RECONCILES ONLY AGAINST ITS OWN ROW (pre-review 1 of #4571,
  // finding 3). The key carries the origin, so a row with this request's key is
  // this Regenerate's own earlier press (a double press, a second tab): that one
  // reconciles here, idempotently. Any OTHER row on the gate is a different
  // decision, typed or otherwise, and a Regenerate never adopts it: it goes on
  // to Regenerate's own guards below, where the gate-state read answers first
  // (that row's commit resolved the gate, so the first decision stands) and the
  // declared-Note-input refusal after it, before any write.
  const ownRow =
    !!existing[0] &&
    (input.origin !== "regenerate" || existing[0].idempotencyKey === request.idempotencyKey);
  if (existing[0] && !ownRow) {
    // The other row's transaction closed the gate, so its notification clear is
    // owed whatever this call answers (cinatra#2864, as below).
    await dispatchAutoGateResolved({
      runId: input.runId,
      reviewTaskId: input.reviewTaskId,
    });
  }
  // cinatra#4245: a change request that names its pause decides on an existing
  // repair inside its guarded transaction (below), never before the guard.
  if (existing[0] && ownRow && !input.declaredPause) {
    // cinatra#2864 — a RE-DRIVE clears too. A repair row exists for this gate only
    // because a prior call's transaction committed, and that transaction CASed the
    // gate to `resolved` in the same breath — so the gate is closed, whatever this
    // re-drive goes on to answer, and its open notification is owed a delete.
    //
    // Without this, the clear had exactly ONE chance: the post-commit dispatch of
    // the first call. Lost to a swallowed notifier error or a process that died
    // between the commit and the dispatch, it was never re-attempted, and a retry
    // — the very thing a response-lost caller does — returned success past the
    // stale row. The delete is idempotent, so re-driving it costs nothing.
    await dispatchAutoGateResolved({
      runId: input.runId,
      reviewTaskId: input.reviewTaskId,
    });
    return reconcileExistingRepair(existing[0], request);
  }

  // 2. Base-revision CAS at FIRST-record time (the same TOCTOU the decision core
  //    guards): the base must still be the revision the reviewer saw.
  // A Regenerate that met ANOTHER decision's row (`ownRow` false, above) is no
  // retry of its own: it keeps the base check, as it did before (cinatra#3080).
  const retry = existing[0] !== undefined && ownRow;
  if (!retry && input.currentBaseRevisionId === null) {
    return { ok: false, code: "tombstoned-base", error: "base target tombstoned/absent — changes_requested rejected" };
  }
  if (!retry && input.currentBaseRevisionId !== request.expectedBaseRevisionId) {
    return { ok: false, code: "stale-base", error: "base revision moved since the review (CAS witness mismatch) — stale changes_requested rejected" };
  }

  // A REGENERATE NEEDS A STEP THAT NAMES WHERE THE NOTE GOES (cinatra#3080, the
  // 2026-10-13 decision). "On a review whose producing step declares no such
  // input, Regenerate is refused with a plain reason." The test is the step's
  // OWN declaration, never the agent-level `repairCapable` flag: that flag says
  // the agent answers a typed repair request, not which input the Note fills.
  // Refused BEFORE the transaction and before this operation's cycle-guard read
  // of the lineage's prior attempts, so nothing is written and the gate is left
  // exactly as the reviewer found it: pending, its floor still live, the stated
  // reason on screen. The lineage is derived from the decided gate only after
  // this refusal (`deriveDecidedGateLineage`, below; reads only). Comment and
  // Continue do not reach this operation; the conversation's comment reaches it
  // on the `typed` road, which this refusal does not touch.
  //
  // A GATE THAT IS NO LONGER PENDING ANSWERS FIRST (cinatra#3080). Every
  // Regenerate refusal comes before the transaction's gate CAS, the
  // one place that otherwise sees the gate's state. So a Regenerate that lands
  // after a Continue (or any decision that resolved the gate) would read as
  // "Regenerate is not available", a retryable error, when the first decision
  // stands and the answer is the BLOCKED one. The gate's state is read first;
  // a read only. A gate that resolves after this read is still caught by the
  // CAS below.
  if (input.origin === "regenerate") {
    const [gateNow] = await db
      .select({ status: artifactReviewGates.status })
      .from(artifactReviewGates)
      .where(eq(artifactReviewGates.id, request.gateId))
      .limit(1);
    if (gateNow?.status !== "pending") {
      return {
        ok: false,
        code: "gate-not-pending",
        error: "the review gate is not pending — a different decision resolved it",
      };
    }
  }
  const regenerateEntry = input.origin === "regenerate" ? (input.regenerateEntry ?? null) : null;
  const declaredNoteInput = regenerateEntry?.noteInput.trim() ?? "";
  const regenerateNodeId = regenerateEntry?.artifactNode.trim() ?? "";
  if (input.origin === "regenerate" && (declaredNoteInput.length === 0 || regenerateNodeId.length === 0)) {
    return { ok: false, code: "regenerate-unavailable", error: REGENERATE_NO_NOTE_INPUT };
  }
  // A REGENERATE THAT NOTHING CAN DISPATCH IS NOT RECORDED (cinatra#3080 on
  // cinatra#4264). The step names its Note input, but only the step road reruns
  // that one step with the Note there, and the drain's ordinary road never runs
  // a Regenerate (with the step road off, the drain escalates one). Recording
  // it would then settle the gate with no repair dispatched and no successor
  // review ever opened. So, while the step road is off
  // (`regenerateStepRoadDispatches`), it is refused here, before
  // the lineage reads and the transaction: nothing is written and the gate is
  // left pending with the plain reason on screen.
  if (input.origin === "regenerate" && !regenerateStepRoadDispatches()) {
    return { ok: false, code: "regenerate-unavailable", error: REGENERATE_NO_STEP_ROAD };
  }

  const derived = await deriveDecidedGateLineage(request.gateId);
  if (!derived.ok) return derived;
  const lineageId = derived.lineageId;
  // Count prior repair attempts on this lineage (the cycle-guard counter).
  const priorRows = await db
    .select({ attempt: lifecycleRepair.attempt })
    .from(lifecycleRepair)
    .where(eq(lifecycleRepair.lineageId, lineageId));
  const priorAttempts = priorRows.reduce((m, r) => Math.max(m, r.attempt), 0);
  const cycle = evaluateRepairCycle(priorAttempts, input.maxCycles ?? MAX_REPAIR_CYCLES);
  const route = routeChangesRequested({
    // For a Regenerate the step's declaration (checked above) is what makes the
    // work again, so it stands in the flag's place; the typed road keeps the flag.
    repairCapable:
      input.origin === "regenerate" ? declaredNoteInput.length > 0 : input.repairCapable,
    continuationMode: request.continuationMode,
    orgRepairRoute: input.orgRepairRoute ?? null,
  });

  // A REGENERATE THAT CANNOT REGENERATE IS REFUSED, NOT HALF-FIRED (cinatra#3080
  // item 4). BEFORE the transaction, so nothing is written and the gate is left
  // exactly as the reviewer found it: pending, with its floor still live and the
  // stated reason on screen. An escalation is a fine answer to a TYPED change
  // request — a person picks it up — but it is not an answer to Regenerate,
  // which promises the same work made again beneath a successor gate. Settling
  // the gate anyway is the worst of the three outcomes: the run is released from
  // a decision nobody made, toward a revision that is not coming. A declared
  // step always routes to the producer, so the remaining refusal is the bound.
  if (input.origin === "regenerate" && cycle.escalate) {
    return { ok: false, code: "regenerate-unavailable", error: REGENERATE_BOUND_REACHED };
  }

  // Escalate (never dispatch) when the cycle bound tripped OR the producer cannot
  // repair (routed to a human / org route). Only a repair-capable producer within
  // the bound gets a live 'requested' repair.
  const escalated = cycle.escalate || route.kind !== "producer_repair";
  const status: "requested" | "escalated" = escalated ? "escalated" : "requested";
  const repairId = randomUUID();
  const fingerprint = changesRequestedFingerprint(request);

  const writeRecord = async (tx: RepairRecordTx, ended: { generation: number; reviewTaskId: string } | null) => {
    // cinatra#4245: the gate of an ended pause is the marked run's own gate, at that pause.
    const bound =
      ended === null
        ? []
        : [
            eq(artifactReviewGates.runId, input.runId),
            eq(artifactReviewGates.orgId, input.orgId),
            eq(artifactReviewGates.reviewTaskId, ended.reviewTaskId),
          ];
    // CLOSE the review attempt: CAS the base gate pending → resolved with the
    // 'changes_requested' terminal disposition. A gate already resolved by THIS
    // decision (matching fingerprint) is idempotent; a different terminal state is
    // a conflict (thrown → the whole record rolls back).
    const cas = await tx
      .update(artifactReviewGates)
      .set({
        status: "resolved",
        disposition: "changes_requested",
        fingerprint,
        // The DECIDING actor (cinatra#2047 D-2) — `changes_requested` resolves the
        // gate, so it records its decider exactly like approve/reject.
        resolvedBy: input.decidedBy ?? null,
        resolvedAt: sql`now()`,
      })
      .where(
        and(
          eq(artifactReviewGates.id, request.gateId),
          eq(artifactReviewGates.status, "pending"),
          ...bound,
        ),
      )
      .returning({ id: artifactReviewGates.id, orgId: artifactReviewGates.orgId });
    if (cas.length !== 1) {
      const [gate] = await tx
        .select({ status: artifactReviewGates.status, disposition: artifactReviewGates.disposition, fingerprint: artifactReviewGates.fingerprint })
        .from(artifactReviewGates)
        .where(and(eq(artifactReviewGates.id, request.gateId), ...bound))
        .limit(1);
      if (!(gate && gate.status === "resolved" && gate.disposition === "changes_requested" && gate.fingerprint === fingerprint)) {
        throw new Error("changes_requested gate CAS conflict — the gate is not pending");
      }
    }

    // Immutable audit rows for the changes_requested decision (one per finding-less
    // whole-target row — the base target carries the decision; the findings live on
    // the repair record). Idempotent on (gate, fingerprint, artifact, revision).
    await tx
      .insert(artifactReviewAudit)
      .values({
        id: randomUUID(),
        gateId: request.gateId,
        runId: input.runId,
        reviewTaskId: input.reviewTaskId,
        decisionFingerprint: fingerprint,
        artifactId: request.baseTarget.artifactId,
        representationRevisionId: request.baseTarget.representationRevisionId,
        disposition: "changes_requested",
        rendererKind: "floor",
        rendererPackage: null,
        rendererDigest: null,
        note: readRegenerateNote(request.findings)?.trim() ?? null,
      })
      .onConflictDoNothing({
        target: [
          artifactReviewAudit.gateId,
          artifactReviewAudit.decisionFingerprint,
          artifactReviewAudit.artifactId,
          artifactReviewAudit.representationRevisionId,
        ],
      });

    const ins = await tx
      .insert(lifecycleRepair)
      .values({
        id: repairId,
        lineageId,
        gateId: request.gateId,
        orgId: input.orgId,
        producerRunId: input.producerRunId ?? null,
        producerAgentId: input.producerAgentId ?? null,
        baseArtifactId: request.baseTarget.artifactId,
        baseRepresentationRevisionId: request.baseTarget.representationRevisionId,
        expectedBaseRevisionId: request.expectedBaseRevisionId,
        findings: request.findings as unknown,
        continuationMode: request.continuationMode,
        continuationAddress: request.continuationAddress ?? null,
        attempt: cycle.attempt,
        route: route.kind,
        status,
        idempotencyKey: request.idempotencyKey,
        pausedRunGeneration: ended?.generation ?? null,
        // cinatra#3080 on cinatra#4264: a Regenerate names the node whose entry
        // it was admitted under; NULL keeps every other repair ordinary.
        regenerateNodeId: input.origin === "regenerate" ? regenerateNodeId : null,
      })
      .onConflictDoNothing({ target: [lifecycleRepair.gateId] })
      .returning();
    if (ins[0]) {
      // cinatra#4312 — an escalated lineage has no successor to decide. If the
      // settled gate's lineage started on a leg of a declared review whose run is
      // still paused, the same commit inserts a resume intent that carries the
      // family's latest decision (carryDeclaredReviewDecision).
      if (status === "escalated") await carryDeclaredReviewDecision(tx, lineageId);
      return { row: ins[0], fresh: true as const };
    }
    // A CONCURRENT identical call won the (gate) UNIQUE — read the durable winner
    // so we never return a repairId that was never persisted.
    const [won] = await tx
      .select()
      .from(lifecycleRepair)
      .where(eq(lifecycleRepair.gateId, request.gateId))
      .limit(1);
    return { row: won ?? null, fresh: false as const };
  };

  let persisted: Awaited<ReturnType<typeof writeRecord>>;
  if (input.declaredPause) {
    const { pauseTaskId, authority } = input.declaredPause;
    try {
      persisted = await guardedRunWrite(
        authority,
        { orgId: input.orgId, runId: input.runId, capability: "run.execute" },
        async (tx) => {
          const rtx = tx as unknown as RepairRecordTx;
          const [gate] = await rtx
            .select({ reviewTaskId: artifactReviewGates.reviewTaskId })
            .from(artifactReviewGates)
            .where(and(eq(artifactReviewGates.id, request.gateId), eq(artifactReviewGates.runId, input.runId), eq(artifactReviewGates.orgId, input.orgId)))
            .limit(1);
          if (!gate || pauseTaskOfGate(gate.reviewTaskId) !== pauseTaskId) throw new PauseEndMarkRefused("pause-gate-mismatch");
          // A retry answers from the existing repair only when that repair ended
          // this pause, and the run still carries its end mark or left the pause.
          const [prior] = await rtx.select().from(lifecycleRepair).where(eq(lifecycleRepair.gateId, request.gateId)).limit(1);
          if (prior) {
            if (prior.pausedRunGeneration === null) throw new PauseEndMarkRefused("pause-mode-conflict");
            const [run] = await rtx
              .select({ status: agentRuns.status, generation: agentRuns.pauseGeneration, phase: agentRuns.pauseClaimPhase })
              .from(agentRuns)
              .where(and(eq(agentRuns.id, input.runId), eq(agentRuns.orgId, input.orgId)))
              .limit(1);
            if (run?.status === "pending_approval" && !(run.phase === "changes_requested" && Number(run.generation) === prior.pausedRunGeneration)) {
              throw new PauseEndMarkRefused("pause-moved-on");
            }
            return { row: prior, fresh: false as const };
          }
          // The repair row this call read before the guard is gone: no fresh record past a skipped base check.
          if (retry) throw new Error("lifecycle_repair row vanished before the guarded record");
          // A change request that ends a pause needs a repair the drain carries out,
          // because the drain is what stops the run. An escalated repair is never
          // drained, so the run would wait at an ended pause forever: refused.
          if (status !== "requested") throw new PauseEndMarkRefused("pause-not-repairable");
          const mark = await markPauseChangesRequestedInTx(tx, {
            runId: input.runId,
            orgId: input.orgId,
            gatePauseTaskId: pauseTaskId,
          });
          if (mark.kind === "refused") throw new PauseEndMarkRefused(mark.code);
          // A requested repair of a gate of this run that ended no pause would
          // start its repair run without a stop of its own, so the record refuses
          // to end the pause beside one (the refusal rolls the mark back). The
          // read follows the mark: the mark holds the run row, and a record that
          // ends no pause takes that row FOR KEY SHARE before it writes, so it has
          // either committed before this read or commits after this transaction,
          // and the drain then holds its repair while the run carries the end mark.
          // A repair a drain selected before the mark and launches during it is
          // still `requested` here: the drain's move to `dispatched` takes the same
          // row FOR SHARE (markRepairDispatched), so it waits for this transaction.
          const [plainSibling] = await rtx
            .select({ id: lifecycleRepair.id })
            .from(lifecycleRepair)
            .innerJoin(artifactReviewGates, eq(artifactReviewGates.id, lifecycleRepair.gateId))
            .where(
              and(
                eq(artifactReviewGates.runId, input.runId),
                eq(artifactReviewGates.orgId, input.orgId),
                eq(lifecycleRepair.status, "requested"),
                isNull(lifecycleRepair.pausedRunGeneration),
              ),
            )
            .limit(1);
          if (plainSibling) throw new PauseEndMarkRefused("pause-mode-conflict");
          const written = await writeRecord(rtx, { generation: mark.generation, reviewTaskId: gate.reviewTaskId });
          // A concurrent record won the gate's repair row: it must have ended this same pause.
          if (!written.fresh && written.row?.pausedRunGeneration !== mark.generation) throw new PauseEndMarkRefused("pause-mode-conflict");
          return written;
        },
      );
    } catch (err) {
      if (err instanceof PauseEndMarkRefused) return { ok: false, code: err.code, error: err.message };
      throw err;
    }
  } else {
    persisted = await db.transaction(async (tx) => {
      // cinatra#4245: the gate's run row FOR KEY SHARE, before any write, so this
      // record and a declared record of the same run cannot cross (see the
      // sibling read of the declared road): the end mark holds the row FOR UPDATE,
      // and KEY SHARE waits for that mode as SHARE does. KEY SHARE, not SHARE: an
      // escalated record takes the same row FOR NO KEY UPDATE in this transaction
      // (carryDeclaredReviewDecision), and SHARE conflicts with that mode, so two
      // escalated records of one run each held SHARE and waited for the other's
      // (a deadlock; one record failed). KEY SHARE conflicts with neither that
      // mode nor a status write of the run. No row (a gate of no run) locks nothing.
      await tx
        .select({ id: agentRuns.id })
        .from(agentRuns)
        .where(
          sql`EXISTS (SELECT 1 FROM ${artifactReviewGates} g WHERE g.id = ${request.gateId} AND g.run_id = ${agentRuns.id} AND g.org_id = ${agentRuns.orgId})`,
        )
        .for("key share");
      return writeRecord(tx, null);
    });
  }

  if (!persisted.row) throw new Error("lifecycle_repair row vanished after insert-conflict");
  // cinatra#2864 — `changes_requested` is a TERMINAL disposition: the CAS above
  // just closed this review attempt, so the gate's open notification goes with it.
  // Third of the three transitions that take a gate out of `pending` (the other
  // two are the ordinary decision commit and the optional-expiry drain), and the
  // last one that still left its bell entry behind — a reviewer who asked for
  // changes kept an entry pointing at a review that had already closed.
  //
  // AFTER the transaction, never inside it: the same ordering (and the same
  // reason) as the decision commit — a notification failure can never roll back a
  // committed repair record. `dispatchAutoGateResolved` swallows its own errors,
  // so this await cannot fail the record either.
  await dispatchAutoGateResolved({
    runId: input.runId,
    reviewTaskId: input.reviewTaskId,
  });
  if (!persisted.fresh) return reconcileExistingRepair(persisted.row, request);
  return { ok: true, repairId: persisted.row.id, route, attempt: cycle.attempt, status, idempotent: false };
}

/** Reconcile a re-drive against an EXISTING repair for the same gate. The same
 * idempotency key MUST carry the same base + findings (else it was reused for a
 * different decision — a conflict); a DIFFERENT key on the same gate is a genuine
 * gate-conflict (a second changes_requested on an already-repairing gate). The
 * route is reconstructed FROM the durable row (continuation mode included), never
 * fabricated. */
function reconcileExistingRepair(
  row: typeof lifecycleRepair.$inferSelect,
  request: ChangesRequestedRequest,
): RecordChangesRequestedResult {
  if (row.idempotencyKey !== request.idempotencyKey) {
    return { ok: false, code: "gate-conflict", error: "a different changes_requested decision already opened a repair on this gate" };
  }
  const sameBase =
    row.baseArtifactId === request.baseTarget.artifactId &&
    row.baseRepresentationRevisionId === request.baseTarget.representationRevisionId &&
    row.expectedBaseRevisionId === request.expectedBaseRevisionId;
  const sameFindings = findingIdSignature((row.findings as RepairFinding[]) ?? []) === findingIdSignature(request.findings);
  if (!sameBase || !sameFindings) {
    return { ok: false, code: "idempotency-key-reuse", error: "the idempotency key was reused with a different base or findings" };
  }
  return {
    ok: true,
    repairId: row.id,
    route: routeFromRow(row.route, row.continuationMode),
    attempt: row.attempt,
    status: row.status === "escalated" ? "escalated" : "requested",
    idempotent: true,
  };
}

/** Reconstruct the route from the durable row — continuation mode from the stored
 * `continuation_mode` (never fabricated). The org-route STRING is not round-tripped
 * on the row (only the kind is durable); org_repair_route reconstructs to a stable
 * marker — the KIND, the datum a dispatch decision keys on, is authoritative. */
function routeFromRow(route: string, continuationMode: string): ChangesRequestedRoute {
  if (route === "producer_repair") {
    return { kind: "producer_repair", continuationMode: continuationMode === "checkpointed" ? "checkpointed" : "async_effects_gated" };
  }
  if (route === "org_repair_route") return { kind: "org_repair_route", route: "org-designated" };
  return { kind: "human_escalation", reason: "escalated" };
}

// ---------------------------------------------------------------------------
// Repair response — pin the successor in a NEW gate.
// ---------------------------------------------------------------------------

export interface SubmitRepairResponseInput {
  repairId: string;
  response: RepairResponse;
  /** The LIVE current revision of the base artifact at repair time (CAS re-check).
   * null ⇒ tombstoned. */
  currentBaseRevisionId: string | null;
  /** Live re-authorization at repair dispatch (actor, org-binding, connector use).
   * The captured request context is provenance-only; the caller performs the live
   * re-auth and passes the verdict. false ⇒ the repair is rejected. */
  reauthorized: boolean;
  /** Gate TTL for the successor gate (optional). */
  expiresAt?: Date | null;
  /**
   * cinatra#4264 B1b: the revision a Regenerate segment run wrote before it
   * was re-filed onto the reviewed artifact. Written in the SAME update that
   * sets `repaired` and the successor, so a crash leaves both or neither; the
   * review orchestration then settles that revision's produced event under
   * the successor gate (`successor-gated`) instead of gating it a second time.
   * Ordinary repairs pass none.
   */
  sourceTarget?: { artifactId: string; representationRevisionId: string } | null;
}

export type SubmitRepairResponseResult =
  | { ok: true; successorGateId: string; successorTaskId: string }
  | { ok: false; code: string; error: string };

/** cinatra#4312 — a landed repair's verification is best-effort, and the repair
 * stands either way. A `reopen-conflict` means that no reopen gate opened for a failed
 * verification, so it is logged instead of disappearing. */
function warnOnReopenConflict(repairId: string, result: { ok: true } | { ok: false; code: string; error: string }): void {
  if (!result.ok && result.code === "reopen-conflict") {
    console.warn(`[lifecycle-repair] verification of repair ${repairId}: reopen-conflict: ${result.error}`);
  }
}

/** Sentinel that forces the atomic emit+finalize transaction to ROLL BACK (drizzle
 * rolls back only on a throw) while carrying the non-finalized outcome out to the
 * caller — so a freshly-emitted successor gate is never committed without its
 * finalize (cinatra#2065). */
class FinalizeRollback extends Error {
  constructor(
    readonly outcome:
      | { kind: "concurrent" }
      | { kind: "pin-conflict"; message: string },
  ) {
    super("lifecycle-repair finalize rollback");
    this.name = "FinalizeRollback";
  }
}

/**
 * Submit a producer's repair RESPONSE. Validates the lineage + base-revision CAS
 * (a moved/tombstoned base ⇒ the repair is STALE) + live re-authorization, then
 * pins the successor revision in a NEW gate (never repin under the reviewer) and
 * re-points the artifact's held effect onto the successor. Idempotent: a re-drive
 * of an already-repaired repair returns its successor gate.
 */
export async function submitRepairResponse(
  input: SubmitRepairResponseInput,
): Promise<SubmitRepairResponseResult> {
  const [repair] = await db
    .select()
    .from(lifecycleRepair)
    .where(eq(lifecycleRepair.id, input.repairId))
    .limit(1);
  if (!repair) return { ok: false, code: "not-found", error: "repair not found" };

  // Idempotent success: already repaired → return the pinned successor gate. RE-RUN
  // the (fully idempotent) verification trigger here too (cinatra#2042): if a crash
  // landed the successor but the verification record/reopen never wrote — or wrote
  // the record but not the reopen gate — a retry of the repair response now heals it
  // (the record insert is onConflictDoNothing and the reopen emit is idempotent on
  // run+task). Best-effort: it never fails the (already-committed) repair.
  if (repair.status === "repaired" && repair.successorGateId) {
    try {
      const { triggerVerificationForLandedRepair } = await import("./lifecycle-verification-store");
      warnOnReopenConflict(repair.id, await triggerVerificationForLandedRepair({ repairId: repair.id, orgId: repair.orgId }));
    } catch {
      /* swallowed — verification is an annotation, never a repair-blocking dependency. */
    }
    return {
      ok: true,
      successorGateId: repair.successorGateId,
      successorTaskId: repairSuccessorReviewTaskId(repair.id, repair.attempt),
    };
  }
  if (repair.status !== "requested" && repair.status !== "dispatched") {
    return { ok: false, code: "wrong-status", error: `repair is ${repair.status} — cannot accept a response` };
  }

  // Reconstruct the request the repair was opened against.
  const request: ChangesRequestedRequest = {
    gateId: repair.gateId,
    decisionId: repair.id,
    idempotencyKey: repair.idempotencyKey,
    baseTarget: { artifactId: repair.baseArtifactId, representationRevisionId: repair.baseRepresentationRevisionId },
    expectedBaseRevisionId: repair.expectedBaseRevisionId,
    findings: (repair.findings as RepairFinding[]) ?? [],
    continuationMode: repair.continuationMode as "checkpointed" | "async_effects_gated",
    continuationAddress: repair.continuationAddress,
  };

  // cinatra#4312 — a lineage that started on a declared review leg (the featured
  // image's) repairs THAT artifact: its successor must be a new revision of the
  // reviewed artifact, never another one (the post's included). A lineage root
  // that is missing or not bound to the lineage refuses the response; it never
  // widens what may be pinned.
  let declaredLineage: boolean;
  try {
    declaredLineage = await isDeclaredReviewLineage(repair.lineageId);
  } catch (err) {
    if (err instanceof RepairLineageStateError) return { ok: false, code: err.code, error: err.message };
    throw err;
  }
  const lineage = validateRepairLineage({
    request,
    response: input.response,
    currentBaseRevisionId: input.currentBaseRevisionId,
    requireSameArtifact: declaredLineage,
  });
  if (!lineage.ok) {
    // A stale/tombstoned base marks the repair STALE (a moved target the review no
    // longer applies to); a producer-shape error leaves the repair open to retry.
    // cinatra#4312 — a stale lineage has no successor to decide, so the same commit
    // carries a declared review's latest decision (see carryDeclaredReviewDecision).
    if (lineage.code === "stale-base" || lineage.code === "tombstoned-base") {
      await db.transaction(async (tx) => {
        const moved = await tx
          .update(lifecycleRepair)
          .set({ status: "stale", updatedAt: sql`now()` })
          .where(and(eq(lifecycleRepair.id, repair.id), eq(lifecycleRepair.status, repair.status)))
          .returning({ lineageId: lifecycleRepair.lineageId });
        if (moved[0]) await carryDeclaredReviewDecision(tx, moved[0].lineageId);
      });
    }
    return { ok: false, code: lineage.code, error: lineage.error };
  }

  if (!input.reauthorized) {
    return { ok: false, code: "not-authorized", error: "live re-authorization at repair dispatch failed" };
  }

  // Pin the successor in a NEW gate (never repin under the reviewer). Deterministic
  // task id ⇒ a re-drive is idempotent on (run, task).
  const runId = repair.producerRunId ?? orphanRepairRunId(repair.id);
  const successorTaskId = repairSuccessorReviewTaskId(repair.id, repair.attempt);

  // ATOMIC successor-gate emit + finalize + re-point (cinatra#2065 Seam A). The
  // emit is ENLISTED in the SAME transaction as the finalize CAS and the outbox
  // re-point, so the three commit or roll back as ONE unit. This closes the
  // pre-#2065 crash-window: the OLD code emitted the successor gate in its own
  // statement BEFORE the finalize transaction, so an interruption between the two
  // stranded a pinned gate (gate row exists, repair never finalized, effect never
  // re-pointed) — and a subsequent retry that minted a FRESH successor target then
  // hit a successor-pin conflict on the deterministic (run, task) slot instead of
  // converging. With one transaction a fault before commit leaves NOTHING, so a
  // fresh-target retry emits cleanly. Pre-#2065 strands are converged by
  // `recoverOrphanedRepairSuccessor` (lifecycle-repair-recovery-store).
  //
  // CAS-guarded on the repair status so only the FIRST response finalizes (a
  // concurrent second response re-emits the SAME deterministic successor gate —
  // idempotent when its target matches — but its finalize CAS matches 0 rows, so
  // it never overwrites the first's outcomes; it returns idempotently below). The
  // held effect re-points onto the successor gate so the disposition-aware
  // effect-hold stays HELD until the successor APPROVES.
  //
  // The re-point matches the outbox row by its LIVE gate LINKAGE
  // (`continuation_address == repair.gateId`), NOT by the current repair's base
  // event id. This is load-bearing for a MULTI-CYCLE repair chain (cinatra#2063):
  // the effect that a repair gate holds is always the ORIGINAL producing event
  // (e.g. an external-publish artifact), which the round-1 re-point already moved
  // onto this gate — a round-2+ base is the round-1 SUCCESSOR artifact, whose
  // event id is NOT the one linked to this gate, so keying on the base event id
  // would match zero rows and strand the original effect on the resolved gate
  // FOREVER. A repair gate is single-target, so exactly one outbox row is ever
  // linked to it; keying on the linkage is precise (never re-points an unrelated
  // event).
  type FinalizeOutcome =
    // cinatra#2833 — `gateFresh` carries the emit's `idempotent` flag OUT of the
    // transaction so the notification can be dispatched POST-COMMIT (below) with
    // the same "only a genuinely new gate notifies" posture as every other
    // review-opening path. It cannot be dispatched inside the tx: this emit is
    // ENLISTED (Seam A), so a rollback would leave a notification pointing at a
    // gate that never existed.
    | { kind: "finalized"; successorGateId: string; gateFresh: boolean }
    | { kind: "concurrent" }
    | { kind: "pin-conflict"; message: string };
  // Any NON-finalized outcome must ROLL BACK the transaction, not commit it —
  // drizzle rolls back only on a THROW. This is load-bearing: on the finalize
  // CAS-zero path (the repair status moved between the pre-tx read and the CAS —
  // a concurrent finalize, or a requested→dispatched transition) the enlisted emit
  // may already have INSERTED a fresh successor gate; returning normally would
  // COMMIT that gate despite the repair never finalizing, stranding it and making a
  // later fresh-target retry hit a pin conflict — the exact defect #2065 closes. So
  // the non-finalized outcomes are carried out on a sentinel throw that discards the
  // emit. (Pin-conflict inserts nothing — the rollback is then a harmless no-op —
  // but throwing uniformly keeps the invariant "a gate persists ⟺ the repair
  // finalized in the same commit".)
  const outcome: FinalizeOutcome = await db
    .transaction(async (tx): Promise<FinalizeOutcome> => {
      let successorGateId: string;
      let gateFresh: boolean;
      try {
        const emitted = await emitArtifactReviewGate(
          {
            runId,
            orgId: repair.orgId,
            reviewTaskId: successorTaskId,
            targets: [
              {
                artifactId: input.response.successorTarget.artifactId,
                representationRevisionId: input.response.successorTarget.representationRevisionId,
              },
            ],
            expiresAt: input.expiresAt ?? null,
            // cinatra#4762: the successor continues the review of the attempt that raised the repaired gate.
            successorOfGateId: repair.gateId,
          },
          tx,
        );
        successorGateId = emitted.gateId;
        gateFresh = !emitted.idempotent;
      } catch (err) {
        // A pin conflict aborts with nothing written (only a read ran on the
        // conflict path). Surface it so the caller maps it to successor-pin-conflict
        // — a LEGACY orphan occupying this slot is converged by the recovery path,
        // not by silently re-pinning.
        if (err instanceof ArtifactReviewGateError) {
          throw new FinalizeRollback({ kind: "pin-conflict", message: err.message });
        }
        throw err;
      }

      const cas = await tx
        .update(lifecycleRepair)
        .set({
          status: "repaired",
          successorGateId,
          successorArtifactId: input.response.successorTarget.artifactId,
          successorRepresentationRevisionId: input.response.successorTarget.representationRevisionId,
          ...(input.sourceTarget
            ? {
                sourceArtifactId: input.sourceTarget.artifactId,
                sourceRepresentationRevisionId: input.sourceTarget.representationRevisionId,
              }
            : {}),
          findingOutcomes: input.response.findingOutcomes as unknown,
          changeSummary: input.response.changeSummary,
          updatedAt: sql`now()`,
        })
        .where(and(eq(lifecycleRepair.id, repair.id), eq(lifecycleRepair.status, repair.status)))
        .returning({ id: lifecycleRepair.id });
      // A concurrent response finalized first (or the status otherwise moved): roll
      // back so the freshly-emitted gate is DISCARDED, never committed stranded.
      if (cas.length !== 1) throw new FinalizeRollback({ kind: "concurrent" });
      // Re-point the held-effect linkage still pointing at the base gate onto the
      // successor gate (idempotent; follows the chain across multi-cycle repairs).
      await tx
        .update(artifactProducedOutbox)
        .set({ continuationAddress: successorGateId })
        .where(eq(artifactProducedOutbox.continuationAddress, repair.gateId));
      return { kind: "finalized", successorGateId, gateFresh };
    })
    .catch((err: unknown): FinalizeOutcome => {
      if (err instanceof FinalizeRollback) return err.outcome;
      throw err;
    });

  if (outcome.kind === "pin-conflict") {
    return { ok: false, code: "successor-pin-conflict", error: outcome.message };
  }
  if (outcome.kind === "concurrent") {
    // A concurrent response won; return its (the same, deterministic) successor gate.
    const winner = await readRepair(repair.id);
    if (winner?.status === "repaired" && winner.successorGateId) {
      return { ok: true, successorGateId: winner.successorGateId, successorTaskId };
    }
    return { ok: false, code: "concurrent-finalize", error: "the repair was finalized concurrently" };
  }
  const successorGateId = outcome.successorGateId;

  // cinatra#2833 — the repair SUCCESSOR pin is a review opening, so it notifies
  // through the same seam as every other one. It was outside both notifying
  // paths by construction (a direct `emitArtifactReviewGate`, never the
  // orchestration sweep), so a repaired artifact re-entered review in silence.
  //
  // POST-COMMIT, and that is load-bearing: the emit above is ENLISTED in the
  // finalize transaction (Seam A), which ROLLS BACK on every non-finalized
  // outcome — dispatching inside it would notify a human about a successor gate
  // that a concurrent finalize discarded microseconds later. Reaching here means
  // `outcome.kind === "finalized"`, i.e. the gate, the finalize CAS and the
  // effect re-point are all durable. `gateFresh` keeps the single path's
  // idempotency posture: a re-drive that re-emits the same deterministic
  // successor gate must not re-notify. Best-effort like the verification trigger
  // below — the dispatcher swallows every error, so the (already-committed)
  // repair can never fail on a notification.
  if (outcome.gateFresh && repair.producerRunId) {
    await dispatchAutoGateOpen({ runId, reviewTaskId: successorTaskId });
  }

  // S4 (cinatra#2042): a landed repair TRIGGERS post-change verification — the
  // before/after "Audit" record the run rail opens, and (on a failed
  // verdict, within the cycle bound) exactly one reopened bounded gate on the same
  // run. BEST-EFFORT: a verification error never fails the (already-committed)
  // repair; the successor gate stands regardless.
  try {
    const { triggerVerificationForLandedRepair } = await import("./lifecycle-verification-store");
    warnOnReopenConflict(repair.id, await triggerVerificationForLandedRepair({ repairId: repair.id, orgId: repair.orgId }));
  } catch {
    // swallowed — verification is an annotation, never a repair-blocking dependency.
  }

  return { ok: true, successorGateId, successorTaskId };
}

/** Mark a repair DISPATCHED (a completed flow's new repair run was dispatched).
 * Idempotent; only from 'requested'.
 *
 * cinatra#4245: the move first takes the run row of the repair's gate FOR SHARE
 * (the sub-select below; its count is never negative, so it filters nothing and
 * only takes the lock, which lasts until this statement commits). A declared
 * change request holds that row FOR UPDATE from its end mark to its commit and
 * reads its sibling repairs after the mark, so a repair the drain launched is
 * either moved off `requested` before the end mark (its run started before the
 * pause was ended) or still `requested` when the declared record reads it (which
 * then refuses `pause-mode-conflict`, and its mark rolls back). A gate of no run
 * locks nothing. */
export async function markRepairDispatched(repairId: string): Promise<boolean> {
  const runRowHeld = sql`(SELECT count(*) FROM (
    SELECT r.id FROM ${agentRuns} r
    JOIN ${artifactReviewGates} g ON g.run_id = r.id AND g.org_id = r.org_id
    WHERE g.id = ${lifecycleRepair.gateId}
    FOR SHARE OF r
  ) held) >= 0`;
  const rows = await db
    .update(lifecycleRepair)
    .set({ status: "dispatched", updatedAt: sql`now()` })
    .where(and(eq(lifecycleRepair.id, repairId), eq(lifecycleRepair.status, "requested"), runRowHeld))
    .returning({ id: lifecycleRepair.id });
  return rows.length === 1;
}

export interface RepairRow {
  id: string;
  lineageId: string;
  gateId: string;
  orgId: string;
  attempt: number;
  route: string;
  status: string;
  baseArtifactId: string;
  baseRepresentationRevisionId: string;
  expectedBaseRevisionId: string;
  findings: RepairFinding[];
  successorGateId: string | null;
  successorArtifactId: string | null;
  successorRepresentationRevisionId: string | null;
  findingOutcomes: RepairFindingOutcome[] | null;
  changeSummary: string | null;
  /** cinatra#4264 B1b: the Regenerate intent (NULL = an ordinary repair).
   *  Optional in the type only, for rows built by hand; `readRepair` sets it. */
  regenerateNodeId?: string | null;
  /** cinatra#4264 B1b: the segment run's own write, re-filed as the successor. */
  sourceArtifactId?: string | null;
  sourceRepresentationRevisionId?: string | null;
}

export async function readRepair(repairId: string): Promise<RepairRow | null> {
  const [r] = await db.select().from(lifecycleRepair).where(eq(lifecycleRepair.id, repairId)).limit(1);
  if (!r) return null;
  return toRepairRow(r);
}

/** Recover the repair whose SUCCESSOR gate is `gateId` — the anchor a post-change
 * verification-reopen gate uses to thread the ORIGINAL repair lineage (so the cycle
 * bound counts the verify→reopen→repair loop, cinatra#2042). Null for a gate that is
 * not a repair successor (e.g. an external-change verification). A read only: the
 * lineage derivation (`deriveDecidedGateLineage`) also binds the reopen gate to
 * that repair (`isRecordedVerificationReopen`) before it joins the lineage. */
export async function readRepairBySuccessorGateId(gateId: string): Promise<RepairRow | null> {
  const [r] = await db
    .select()
    .from(lifecycleRepair)
    .where(eq(lifecycleRepair.successorGateId, gateId))
    .limit(1);
  if (!r) return null;
  return toRepairRow(r);
}

/** The full lineage chain (every repair attempt), oldest attempt first — the audit
 * lineage the AC requires. */
export async function readRepairLineage(lineageId: string): Promise<RepairRow[]> {
  const rows = await db
    .select()
    .from(lifecycleRepair)
    .where(eq(lifecycleRepair.lineageId, lineageId))
    .orderBy(asc(lifecycleRepair.attempt), asc(lifecycleRepair.createdAt));
  return rows.map(toRepairRow);
}

/** A repair lineage the cinatra#4312 readers cannot read as open or closed: a
 * missing, malformed or unknown state. The readers THROW it rather than answer,
 * so a caller never resumes a run, or acknowledges a resume, on such a state.
 * The resume sweep leaves the intent for re-claim until its attempts are used,
 * then dead-letters it where ops read it (`sweepArtifactReviewResumeIntents`). */
export type RepairLineageStateCode =
  | "malformed-successor-task"
  | "unknown-repair"
  | "attempt-mismatch"
  | "successor-mismatch"
  | "missing-root-gate"
  | "missing-repair"
  | "unknown-repair-status"
  | "repaired-without-successor"
  | "missing-successor-gate"
  | "unknown-gate-status"
  | "malformed-lineage"
  | "terminal-with-successor";

export class RepairLineageStateError extends Error {
  readonly code: RepairLineageStateCode;
  constructor(code: RepairLineageStateCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "RepairLineageStateError";
    this.code = code;
  }
}

type LineageRootGate = { id: string; runId: string; orgId: string; reviewTaskId: string; pinnedTargets: unknown };

/** The gate a lineage started on, BOUND to the lineage (cinatra#4312): the gate
 * must exist (`missing-root-gate`), and the lineage's attempt 1 must be exactly
 * one repair, of THAT gate, in the gate's org (`malformed-lineage`). A lineage
 * id that names some other existing gate is refused, never read as its root. */
async function readBoundLineageRoot(lineageId: string, executor: RepairStoreExecutor = db): Promise<LineageRootGate> {
  const [root] = await executor
    .select({
      id: artifactReviewGates.id,
      runId: artifactReviewGates.runId,
      orgId: artifactReviewGates.orgId,
      reviewTaskId: artifactReviewGates.reviewTaskId,
      pinnedTargets: artifactReviewGates.pinnedTargets,
    })
    .from(artifactReviewGates)
    .where(eq(artifactReviewGates.id, lineageId))
    .limit(1);
  if (!root) throw new RepairLineageStateError("missing-root-gate", `lineage ${lineageId} has no root gate`);
  const first = await executor
    .select({ gateId: lifecycleRepair.gateId, orgId: lifecycleRepair.orgId })
    .from(lifecycleRepair)
    .where(and(eq(lifecycleRepair.lineageId, lineageId), eq(lifecycleRepair.attempt, 1)));
  if (first.length !== 1 || first[0].gateId !== lineageId || first[0].orgId !== root.orgId) {
    throw new RepairLineageStateError(
      "malformed-lineage",
      `lineage ${lineageId} does not start with one attempt-1 repair of gate ${lineageId} in its org`,
    );
  }
  return root;
}

function isDeclaredRoot(root: LineageRootGate): boolean {
  return isDeclaredReviewLeg({
    runId: root.runId, orgId: root.orgId, reviewTaskId: root.reviewTaskId, pinnedTargets: root.pinnedTargets,
  });
}

/** Did this repair lineage start on a later leg of a per-artifact DECLARED
 * review (cinatra#4312: the featured image's)? Reads the bound root
 * (`readBoundLineageRoot`): a missing or unbound root throws. */
export async function isDeclaredReviewLineage(lineageId: string, executor: RepairStoreExecutor = db): Promise<boolean> {
  return isDeclaredRoot(await readBoundLineageRoot(lineageId, executor));
}

/** The gate a repair-SUCCESSOR gate's lineage started on (the gate that first
 * received `changes_requested`). cinatra#4312: the resume worker reads it to find
 * the declared review leg a regenerated picture's successor gate answers.
 *
 * Strict: the task id must be `${PREFIX}<repairId>:<attempt>`, the repair must
 * exist, carry that attempt, be `repaired` and name THIS gate (`successorGateId`)
 * as its successor, and the lineage root must be bound to the lineage
 * (`readBoundLineageRoot`) and in the repair's org. Any other state throws a
 * `RepairLineageStateError` naming it; none of them reads as "no lineage". */
export async function readRepairLineageRootGate(
  successorReviewTaskId: string,
  successorGateId: string,
): Promise<LineageRootGate> {
  const tail = isRepairSuccessorTaskId(successorReviewTaskId)
    ? SUCCESSOR_TASK_TAIL.exec(successorReviewTaskId.slice(REPAIR_SUCCESSOR_TASK_PREFIX.length))
    : null;
  if (!tail) {
    throw new RepairLineageStateError("malformed-successor-task", `not a repair successor task id: ${successorReviewTaskId}`);
  }
  const [, repairId, attempt] = tail;
  const repair = await readRepair(repairId);
  if (!repair) throw new RepairLineageStateError("unknown-repair", `repair ${repairId} not found`);
  if (String(repair.attempt) !== attempt) {
    throw new RepairLineageStateError("attempt-mismatch", `repair ${repairId} is attempt ${repair.attempt}, the task names ${attempt}`);
  }
  if (repair.status !== "repaired" || repair.successorGateId !== successorGateId) {
    throw new RepairLineageStateError("successor-mismatch", `repair ${repairId} does not name gate ${successorGateId} as its successor`);
  }
  const root = await readBoundLineageRoot(repair.lineageId);
  if (root.orgId !== repair.orgId) {
    throw new RepairLineageStateError("malformed-lineage", `repair ${repairId} and its lineage root are in different orgs`);
  }
  return root;
}

type LineageAttemptRow = typeof lifecycleRepair.$inferSelect;

/** Structural checks of a lineage chain (oldest attempt first), cinatra#4312:
 * attempt 1 is a repair of the root gate; the attempts are 1..n with no
 * duplicate or gap, created in attempt order; one org; every attempt before
 * the latest is `repaired` with a successor; and every later attempt is a
 * repair of the attempt before it: of that attempt's successor gate, or of
 * a verification-reopen gate that the successor's verification record names
 * (`isRecordedVerificationReopen`). A lineage goes on only from those two
 * gates. The read takes a named reopen gate on a declared leg's lineage too
 * (cinatra#4476, `declaredLineage: "read"`, which still holds the lineage to its
 * bound root and the root's org): no new writer can write an attempt there, so
 * such an attempt is an old writer's. Throws `malformed-lineage`. */
async function assertWellFormedLineage(
  lineageId: string,
  chain: readonly LineageAttemptRow[],
  executor: RepairStoreExecutor,
): Promise<void> {
  const fail = (why: string): never => {
    throw new RepairLineageStateError("malformed-lineage", `lineage ${lineageId}: ${why}`);
  };
  if (chain[0].gateId !== lineageId) fail(`attempt ${chain[0].attempt} is not a repair of the root gate`);
  chain.forEach((row, i) => {
    if (row.attempt !== i + 1) fail(`attempts are not 1..${chain.length} (duplicate, gap or out of order)`);
    if (row.orgId !== chain[0].orgId) fail(`attempt ${row.attempt} is in another org`);
    if (i > 0 && row.createdAt < chain[i - 1].createdAt) fail(`attempt ${row.attempt} was created before attempt ${i}`);
    if (i < chain.length - 1 && (row.status !== "repaired" || !row.successorGateId)) {
      fail(`attempt ${row.attempt} is followed by another attempt but is ${row.status}`);
    }
  });
  for (let i = 1; i < chain.length; i++) {
    const prev = chain[i - 1];
    const row = chain[i];
    if (row.gateId === prev.successorGateId) continue;
    const [gate] = await executor
      .select({
        id: artifactReviewGates.id,
        runId: artifactReviewGates.runId,
        orgId: artifactReviewGates.orgId,
        reviewTaskId: artifactReviewGates.reviewTaskId,
      })
      .from(artifactReviewGates)
      .where(eq(artifactReviewGates.id, row.gateId))
      .limit(1);
    if (!gate || !(await isRecordedVerificationReopen(gate, prev, executor, "read"))) {
      fail(
        `attempt ${row.attempt} repairs gate ${row.gateId}, which is neither the successor of attempt ${prev.attempt} nor its verification reopen`,
      );
    }
  }
}

const hasSuccessorFields = (row: LineageAttemptRow): boolean =>
  row.successorGateId !== null || row.successorArtifactId !== null || row.successorRepresentationRevisionId !== null;

/** Is the repair lineage that `gateId` started still open (cinatra#4312)? The
 * chain must be well formed (`assertWellFormedLineage`); then an allow-list over
 * the LATEST attempt (a successor that itself received `changes_requested`
 * opened the next attempt of the same lineage):
 *   - `requested` / `dispatched` with no successor field — the producer has not
 *     answered: open;
 *   - `repaired` — open while its successor gate is `pending`, closed once it is
 *     `resolved` with any disposition but `changes_requested` (that one records
 *     the next attempt, which would then be the latest);
 *   - `escalated` / `stale` with no successor field — no successor to wait for:
 *     closed.
 * Every other state throws a `RepairLineageStateError`: no repair row for a gate
 * settled as changes requested (`missing-repair`), a malformed chain
 * (`malformed-lineage`), an escalated or stale attempt that carries a successor
 * field (`terminal-with-successor`), a requested or dispatched one that does
 * (`malformed-lineage`), an unknown status, a `repaired` attempt without a
 * successor id, a successor gate that is missing, in an unknown status, or
 * settled as changes requested with no later attempt (`malformed-lineage`).
 * `executor`: a caller's open transaction, if any: the resume worker's run
 * decision lock, or the close that carries a decision (`carryDeclaredReviewDecision`). */
export async function isRepairLineageOpen(gateId: string, executor: RepairStoreExecutor = db): Promise<boolean> {
  const chain = await executor
    .select()
    .from(lifecycleRepair)
    .where(eq(lifecycleRepair.lineageId, gateId))
    .orderBy(asc(lifecycleRepair.attempt), asc(lifecycleRepair.createdAt));
  const latest = chain[chain.length - 1];
  if (!latest) throw new RepairLineageStateError("missing-repair", `gate ${gateId} has no repair lineage`);
  await assertWellFormedLineage(gateId, chain, executor);
  switch (latest.status) {
    case "requested":
    case "dispatched":
      if (hasSuccessorFields(latest)) {
        throw new RepairLineageStateError("malformed-lineage", `repair ${latest.id} is ${latest.status} but carries a successor`);
      }
      return true;
    case "escalated":
    case "stale":
      if (hasSuccessorFields(latest)) {
        throw new RepairLineageStateError("terminal-with-successor", `repair ${latest.id} is ${latest.status} but carries a successor`);
      }
      return false;
    case "repaired":
      break;
    default:
      throw new RepairLineageStateError("unknown-repair-status", `repair ${latest.id} has status ${latest.status}`);
  }
  if (!latest.successorGateId) {
    throw new RepairLineageStateError("repaired-without-successor", `repair ${latest.id} is repaired with no successor gate`);
  }
  const [successor] = await executor
    .select({ status: artifactReviewGates.status, disposition: artifactReviewGates.disposition })
    .from(artifactReviewGates)
    .where(eq(artifactReviewGates.id, latest.successorGateId))
    .limit(1);
  if (!successor) {
    throw new RepairLineageStateError("missing-successor-gate", `successor gate ${latest.successorGateId} not found`);
  }
  if (successor.status === "pending") return true;
  if (successor.status === "resolved" && successor.disposition === "changes_requested") {
    // That decision records the next attempt in the same commit, so the latest
    // attempt cannot be this one.
    throw new RepairLineageStateError(
      "malformed-lineage",
      `successor gate ${latest.successorGateId} was settled as changes requested but the lineage has no later attempt`,
    );
  }
  if (successor.status === "resolved") return false;
  throw new RepairLineageStateError("unknown-gate-status", `successor gate ${latest.successorGateId} has status ${successor.status}`);
}

/** These legs of one review, and every gate their repair lineages repair or opened as a successor. */
export async function readReviewFamilyGateIds(legIds: readonly string[], executor: RepairStoreExecutor = db): Promise<string[]> {
  const family = new Set(legIds);
  if (family.size === 0) return [];
  for (const r of await executor
    .select({ gateId: lifecycleRepair.gateId, successorGateId: lifecycleRepair.successorGateId })
    .from(lifecycleRepair)
    .where(inArray(lifecycleRepair.lineageId, [...legIds]))) {
    family.add(r.gateId);
    if (r.successorGateId) family.add(r.successorGateId);
  }
  return [...family];
}

/**
 * What the change requests on a stopped run's review leave to wait for
 * (cinatra#7462). `open`: an artifact is still being made again, and the run
 * waits for its next review. `ended`: a change request ended the pause itself
 * (cinatra#4245), so the run does not go on from it. `none`: nothing.
 */
export async function readRegenerationWait(
  legs: readonly { id: string; disposition: string | null }[],
  executor: RepairStoreExecutor = db,
): Promise<"open" | "ended" | "none"> {
  const settled = legs.filter((leg) => leg.disposition === "changes_requested");
  if (settled.length === 0) return "none";
  const repairs = await executor
    .select({ endedPause: lifecycleRepair.pausedRunGeneration })
    .from(lifecycleRepair)
    .where(inArray(lifecycleRepair.gateId, settled.map((leg) => leg.id)));
  if (repairs.some((repair) => repair.endedPause !== null)) return "ended";
  for (const leg of settled) {
    if (await isRepairLineageOpen(leg.id, executor)) return "open";
  }
  return "none";
}

/**
 * cinatra#4312 — CARRY a declared review's decision once a lineage that one of
 * its legs started closes WITHOUT a gate decision: the latest attempt goes
 * `escalated` (at record time, or by the dispatch drain) or `stale` (a moved
 * base), or the review orchestration sweep names a verification reopen gate
 * and the lineage then reads closed. Runs inside the caller's transaction, so
 * the close and the carrier commit together.
 *
 * While the lineage was open, the resume worker closed the family's decisions
 * without a send (the run stays parked, as for a sibling leg that is still
 * pending), and a leg settled as changes requested writes no resume intent. With
 * no gate left to decide on this lineage, no later decision would resume the run.
 * So this INSERTS one new `pending` resume intent that carries the family's
 * latest decision. It never updates a row: an intent that is pending, leased,
 * done or dead-lettered keeps its status, attempts and lease as they are.
 *
 * The new intent:
 *   - is keyed on the gate the closing attempt repairs (the gate whose
 *     changes-requested decision opened that attempt; the root for attempt 1).
 *     Such a gate was settled as changes requested, so its decision wrote no
 *     intent, and each attempt closes at most once on these roads. The insert is
 *     `ON CONFLICT (gate_id) DO NOTHING`;
 *   - names the root leg's review task id, so the worker takes the family road
 *     (`declaredReviewFamilyState`, then every leg's lineage) before it sends;
 *   - copies `kind` and `response_text` of the newest intent (by `created_at`)
 *     on a gate of the family: a leg, or a gate one of the family's lineages
 *     repairs or opened as its successor. The status of that intent does not
 *     matter: only its decision is copied.
 *
 * Serialization with the worker: the run row is taken `FOR NO KEY UPDATE` before
 * the lineage and the decisions are read. The worker closes a decision without a
 * send under a SHARE lock on the same row, on a re-read of the family and of every
 * lineage (artifact-review-gate-store `withRunDecisionLock`). So that close is
 * either committed before this read (this inserts the carrier, which reads the
 * lineage closed) or made after this commit (the re-read sees the lineage closed,
 * and that worker resumes the run itself). In the second case, and when two
 * closes of a family commit together, more than one intent can be live, and
 * each can send: delivery stays at least once, as on main for two legs decided
 * at the same time. An intent that lands after the run left `pending_approval`
 * finds it advanced; one that lands after the run paused again on the same base
 * task id can send, because no stored row tells that pause apart. The worker
 * also reads `laterDeclaredPause` before it sends, so a carrier
 * inserted before a later review's gates were committed is closed without a send
 * when the worker's read sees that review; a later review whose gates are
 * committed after the worker's read is not seen.
 *
 * Nothing is inserted (null): the root is missing or not bound to the lineage
 * (another run's intents are never read), its task id is no declared review task
 * id, the run is not `pending_approval`, the lineage is still open or not
 * readable (RepairLineageStateError; a later naming or close inserts then), a
 * declared gate of another review of the run is not older than every leg of this
 * family (`laterDeclaredPause`: the run went on to a later pause, an equal
 * time cannot tell, or a time cannot be read), or the family has no decision yet
 * (its next decision writes its own intent). A failed read that is no
 * RepairLineageStateError throws, so the caller's transaction rolls back with it.
 */
export async function carryDeclaredReviewDecision(
  executor: RepairStoreExecutor,
  lineageId: string,
): Promise<string | null> {
  let root: LineageRootGate;
  try {
    root = await readBoundLineageRoot(lineageId, executor);
  } catch (err) {
    if (!(err instanceof RepairLineageStateError)) throw err;
    console.warn(`[lifecycle-repair] no carrier for lineage ${lineageId}: ${err.message}`);
    return null;
  }
  if (!isDeclaredReviewTaskId(root.reviewTaskId)) return null;
  const [run] = await executor
    .select({ status: agentRuns.status })
    .from(agentRuns)
    .where(eq(agentRuns.id, root.runId))
    .limit(1)
    .for("no key update");
  if (run?.status !== "pending_approval") return null;
  try {
    if (await isRepairLineageOpen(lineageId, executor)) return null;
  } catch (err) {
    if (!(err instanceof RepairLineageStateError)) throw err;
    console.warn(`[lifecycle-repair] no carrier for lineage ${lineageId} yet: ${err.message}`);
    return null;
  }
  const [closing] = await executor
    .select({ gateId: lifecycleRepair.gateId })
    .from(lifecycleRepair)
    .where(eq(lifecycleRepair.lineageId, lineageId))
    .orderBy(desc(lifecycleRepair.attempt), desc(lifecycleRepair.createdAt))
    .limit(1);
  if (!closing) return null;

  const base = baseReviewTaskId(root.reviewTaskId);
  const runGates = await executor
    .select({ id: artifactReviewGates.id, reviewTaskId: artifactReviewGates.reviewTaskId, createdAt: artifactReviewGates.createdAt,
      createdAtMicros: createdAtMicrosSql(artifactReviewGates.createdAt) })
    .from(artifactReviewGates)
    .where(eq(artifactReviewGates.runId, root.runId));
  const legs = runGates.filter((g) => baseReviewTaskId(g.reviewTaskId) === base);
  if (legs.length === 0) return null;
  if (laterDeclaredPause(runGates, root.reviewTaskId)) {
    console.warn(`[lifecycle-repair] no carrier for lineage ${lineageId}: run ${root.runId} is paused at a later review`);
    return null;
  }
  const familyGates = await readReviewFamilyGateIds(legs.map((g) => g.id), executor);
  const [decision] = await executor
    .select({ kind: artifactReviewResumeOutbox.kind, responseText: artifactReviewResumeOutbox.responseText })
    .from(artifactReviewResumeOutbox)
    .where(inArray(artifactReviewResumeOutbox.gateId, familyGates))
    .orderBy(desc(artifactReviewResumeOutbox.createdAt), desc(artifactReviewResumeOutbox.gateId))
    .limit(1);
  if (!decision) return null;
  const carried = await executor
    .insert(artifactReviewResumeOutbox)
    .values({
      gateId: closing.gateId,
      runId: root.runId,
      reviewTaskId: root.reviewTaskId,
      kind: decision.kind,
      responseText: decision.responseText,
      status: "pending",
    })
    .onConflictDoNothing({ target: [artifactReviewResumeOutbox.gateId] })
    .returning({ gateId: artifactReviewResumeOutbox.gateId });
  return carried[0]?.gateId ?? null;
}

/**
 * cinatra#4476 — the upgrade recovery's insert (`declared-review-recovery.ts`, which
 * holds the run row `FOR NO KEY UPDATE` and the pause's once marker in the same
 * transaction, and has read the whole family first). The same row a lineage's close
 * inserts (`carryDeclaredReviewDecision` above): one new `pending` intent on a gate
 * that holds none, on the root leg's review task id, with the family's newest
 * decision's kind and response text. `ON CONFLICT (gate_id) DO NOTHING`: it never
 * writes an existing row. Returns true when it inserted.
 */
export async function insertRecoveryCarrier(
  executor: RepairStoreExecutor,
  carrier: { gateId: string; runId: string; reviewTaskId: string; kind: string; responseText: string },
): Promise<boolean> {
  const inserted = await executor
    .insert(artifactReviewResumeOutbox)
    .values({ ...carrier, status: "pending" })
    .onConflictDoNothing({ target: [artifactReviewResumeOutbox.gateId] })
    .returning({ gateId: artifactReviewResumeOutbox.gateId });
  return inserted.length === 1;
}

function toRepairRow(r: typeof lifecycleRepair.$inferSelect): RepairRow {
  return {
    id: r.id,
    lineageId: r.lineageId,
    gateId: r.gateId,
    orgId: r.orgId,
    attempt: r.attempt,
    route: r.route,
    status: r.status,
    baseArtifactId: r.baseArtifactId,
    baseRepresentationRevisionId: r.baseRepresentationRevisionId,
    expectedBaseRevisionId: r.expectedBaseRevisionId,
    findings: (r.findings as RepairFinding[]) ?? [],
    successorGateId: r.successorGateId,
    successorArtifactId: r.successorArtifactId,
    successorRepresentationRevisionId: r.successorRepresentationRevisionId,
    findingOutcomes: (r.findingOutcomes as RepairFindingOutcome[] | null) ?? null,
    changeSummary: r.changeSummary,
    regenerateNodeId: r.regenerateNodeId ?? null,
    sourceArtifactId: r.sourceArtifactId ?? null,
    sourceRepresentationRevisionId: r.sourceRepresentationRevisionId ?? null,
  };
}

// ---------------------------------------------------------------------------
// Durable batch-membership epoch (replaces S1's in-memory seal).
// ---------------------------------------------------------------------------

export interface BatchEpochRow {
  id: string;
  orgId: string;
  producerRunId: string;
  membershipHash: string;
  membership: BatchTarget[];
  targetCount: number;
  status: "sealed" | "partitioned";
}

function toEpochRow(r: typeof lifecycleBatchEpoch.$inferSelect): BatchEpochRow {
  return {
    id: r.id,
    orgId: r.orgId,
    producerRunId: r.producerRunId,
    membershipHash: r.membershipHash,
    membership: (r.membership as BatchTarget[]) ?? [],
    targetCount: r.targetCount,
    status: r.status as "sealed" | "partitioned",
  };
}

/** The OPEN (still-sealed, not yet closed) epoch for a production, or null. At most
 * one exists (the partial-unique open index). The crash-recovery anchor: a re-sweep
 * finds the frozen membership here instead of re-snapshotting the pending set. */
export async function resolveOpenBatchEpoch(orgId: string, producerRunId: string): Promise<BatchEpochRow | null> {
  const [r] = await db
    .select()
    .from(lifecycleBatchEpoch)
    .where(
      and(
        eq(lifecycleBatchEpoch.orgId, orgId),
        eq(lifecycleBatchEpoch.producerRunId, producerRunId),
        eq(lifecycleBatchEpoch.status, "sealed"),
      ),
    )
    .limit(1);
  return r ? toEpochRow(r) : null;
}

/**
 * Resolve or SEAL a durable batch epoch for a production. MUST be called under the
 * production advisory lock (the orchestration store holds it), so this is a simple
 * find-or-create with no in-flight race:
 *
 *   - An OPEN epoch already exists (a prior pass sealed it, then crashed
 *     mid-partition) → RETURN its FROZEN membership (`reused: true`). The frozen set
 *     is what closes S1's crash-window: the re-sweep processes exactly the sealed
 *     membership, never a grown pending snapshot; a NEW revision that arrived after
 *     the seal is NOT in it and forms a successor epoch once this one closes.
 *   - No open epoch → SEAL the candidate membership durably (id + frozen membership
 *     + content hash), status 'sealed', and return it (`reused: false`).
 */
export async function sealBatchEpoch(input: {
  orgId: string;
  producerRunId: string;
  candidateMembers: BatchTarget[];
}): Promise<{ epoch: BatchEpochRow; reused: boolean }> {
  const open = await resolveOpenBatchEpoch(input.orgId, input.producerRunId);
  if (open) return { epoch: open, reused: true };

  const sealed = sealBatch({ kind: "explicit", targets: input.candidateMembers });
  if (!sealed.ok) {
    throw new Error(`sealBatchEpoch: candidate membership does not seal — ${sealed.reason}`);
  }
  const membershipHash = batchMembershipHash(sealed.targets);
  const id = randomUUID();
  const inserted = await db
    .insert(lifecycleBatchEpoch)
    .values({
      id,
      orgId: input.orgId,
      producerRunId: input.producerRunId,
      membershipHash,
      membership: sealed.targets as unknown,
      targetCount: sealed.targets.length,
      status: "sealed",
    })
    .onConflictDoNothing({
      target: [lifecycleBatchEpoch.orgId, lifecycleBatchEpoch.producerRunId, lifecycleBatchEpoch.membershipHash],
    })
    .returning();
  if (inserted[0]) return { epoch: toEpochRow(inserted[0]), reused: false };

  // The identical membership was already an epoch (a prior fully-processed epoch of
  // the same membership, or a race the lock should have prevented) — read it back.
  const [existing] = await db
    .select()
    .from(lifecycleBatchEpoch)
    .where(
      and(
        eq(lifecycleBatchEpoch.orgId, input.orgId),
        eq(lifecycleBatchEpoch.producerRunId, input.producerRunId),
        eq(lifecycleBatchEpoch.membershipHash, membershipHash),
      ),
    )
    .limit(1);
  if (!existing) throw new Error("sealBatchEpoch: epoch vanished between insert-conflict and read");
  return { epoch: toEpochRow(existing), reused: existing.status === "sealed" };
}

/** Close an epoch (all members gated + linked + marked): status 'sealed' →
 * 'partitioned'. A subsequent new revision for the production seals a SUCCESSOR
 * epoch (the open-uniq index no longer blocks it). Idempotent. */
export async function closeBatchEpoch(epochId: string): Promise<void> {
  await db
    .update(lifecycleBatchEpoch)
    .set({ status: "partitioned", partitionedAt: sql`now()` })
    .where(and(eq(lifecycleBatchEpoch.id, epochId), eq(lifecycleBatchEpoch.status, "sealed")));
}

export async function readBatchEpoch(epochId: string): Promise<BatchEpochRow | null> {
  const [r] = await db.select().from(lifecycleBatchEpoch).where(eq(lifecycleBatchEpoch.id, epochId)).limit(1);
  return r ? toEpochRow(r) : null;
}

/** Every OPEN (still-sealed) epoch, oldest first, bounded. The independent
 * epoch-drain reads this to close an epoch STRANDED by a crash between the final
 * member mark and `closeBatchEpoch` (that production then has NO pending events, so
 * the pending-keyed sweep never revisits it — an open epoch would otherwise block a
 * successor epoch forever via the open-uniq index). */
export async function listOpenBatchEpochs(limit = 100): Promise<BatchEpochRow[]> {
  const rows = await db
    .select()
    .from(lifecycleBatchEpoch)
    .where(eq(lifecycleBatchEpoch.status, "sealed"))
    .orderBy(asc(lifecycleBatchEpoch.sealedAt))
    .limit(Math.max(1, Math.min(limit, 500)));
  return rows.map(toEpochRow);
}

// ---------------------------------------------------------------------------
// Durable per-epoch aggregate disposition (S2 owns the repair-side aggregate).
// ---------------------------------------------------------------------------

export type RecordBatchDispositionResult =
  | { ok: true; disposition: BatchDisposition; idempotent: boolean }
  | { ok: false; code: "epoch-not-found" | "outcome-membership-mismatch"; error: string };

/**
 * Compute + persist the durable AGGREGATE disposition of a batch epoch from its
 * per-target outcomes (the pure `aggregateBatchDisposition` matrix: approved /
 * changes_requested / rejected / partially_approved). The outcomes MUST be a
 * BIJECTION with the epoch's FROZEN membership — every member decided exactly once,
 * no foreign or duplicate target — otherwise a subset could (wrongly) persist
 * `approved` and release effects on undecided targets. One aggregate per epoch
 * (idempotent on epoch_id); a re-drive returns the STORED first-write aggregate.
 */
export async function recordBatchDisposition(input: {
  epochId: string;
  outcomes: PerTargetOutcome[];
}): Promise<RecordBatchDispositionResult> {
  const epoch = await readBatchEpoch(input.epochId);
  if (!epoch) return { ok: false, code: "epoch-not-found", error: `batch epoch ${input.epochId} not found` };

  // Bijection guard: the decided targets must EXACTLY cover the frozen membership.
  const key = (t: { artifactId: string; representationRevisionId: string }) =>
    `${t.artifactId.length}:${t.artifactId}:${t.representationRevisionId}`;
  const memberKeys = new Set(epoch.membership.map(key));
  const decidedKeys = new Set<string>();
  for (const o of input.outcomes) {
    const k = key(o.target);
    if (!memberKeys.has(k)) {
      return { ok: false, code: "outcome-membership-mismatch", error: "an outcome names a target outside the sealed epoch membership" };
    }
    if (decidedKeys.has(k)) {
      return { ok: false, code: "outcome-membership-mismatch", error: "a target was decided more than once" };
    }
    decidedKeys.add(k);
  }
  if (decidedKeys.size !== memberKeys.size) {
    return { ok: false, code: "outcome-membership-mismatch", error: "not every sealed member was decided (incomplete outcome set)" };
  }

  const disposition = aggregateBatchDisposition(input.outcomes);
  const inserted = await db
    .insert(lifecycleBatchDisposition)
    .values({
      id: randomUUID(),
      epochId: input.epochId,
      aggregate: disposition.aggregate,
      terminal: disposition.terminal,
      effectsReleasable: disposition.effectsReleasable,
      repairScope: disposition.repairScope as unknown,
      unionFindings: disposition.unionFindings as unknown,
      perTargetOutcomes: input.outcomes as unknown,
    })
    .onConflictDoNothing({ target: [lifecycleBatchDisposition.epochId] })
    .returning({ id: lifecycleBatchDisposition.id });
  if (inserted.length === 1) return { ok: true, disposition, idempotent: false };
  // A prior write won — return the DURABLE first-write aggregate, not the recompute.
  const stored = await readBatchDisposition(input.epochId);
  return { ok: true, disposition: stored ?? disposition, idempotent: true };
}

export async function readBatchDisposition(epochId: string): Promise<BatchDisposition | null> {
  const [r] = await db
    .select()
    .from(lifecycleBatchDisposition)
    .where(eq(lifecycleBatchDisposition.epochId, epochId))
    .limit(1);
  if (!r) return null;
  return {
    aggregate: r.aggregate as BatchDisposition["aggregate"],
    terminal: r.terminal,
    repairScope: (r.repairScope as BatchTarget[]) ?? [],
    unionFindings: (r.unionFindings as RepairFinding[]) ?? [],
    effectsReleasable: r.effectsReleasable,
  };
}

// The REJECTED-recommendation efficacy row (routed AC-6) lives in the sibling
// sync-pg module `src/lib/run-selected-skill-revisions.ts` (beside the ACCEPTED
// half) so the confirm path writes both halves through one already-reachable
// module — the heavier repair store never joins the run-start route graph.

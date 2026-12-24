import "server-only";

// ---------------------------------------------------------------------------
// lifecycle-repair-producer-completion-store (cinatra#3080)
//
// THE OTHER HALF OF THE REGENERATE ROAD — the step the first capture found
// missing on the real surface.
//
// WHAT THE CAPTURE MEASURED. Pressing Regenerate settled the gate as superseded
// and minted a real repair run on the producing template, and then the road
// stopped: no revision was appended, no successor gate opened, and the review
// target was never re-pointed, while the settled panel told the reader "the
// review has moved on from it". The drawing says the opposite happens —
// "Regenerate sends the work back to be made again from the words in the note
// field, settles this gate as superseded, and raises its successor over the new
// revision", and the cards drawing draws that successor as "a fresh review card
// further down the thread" beneath the one marked superseded.
//
// A DISPATCHED REPAIR IS NOT A FINISHED ONE. `dispatchPendingProducerRepairs`
// delivers the typed request and starts the run; what turns that run's work into
// a SUCCESSOR is `submitRepairResponse`, which pins the repaired revision in a
// new gate and re-points the held effect onto it. Exactly one completer existed
// for that step and it owned CMS snapshots alone
// (`completeDispatchedProducerCmsRepairs`), skipping every repair whose base
// target is not a captured CMS resource — which is every blog draft, and every
// other producer core repairs. Those repairs sat `dispatched` forever with their
// production unclaimed, which is precisely the reading the capture photographed.
//
// This drain is the generic completer. It follows the CMS one in its bounded,
// per-row-isolated, best-effort shape, in the live re-authorization of the
// originating human, and in its refusal to finalize on nothing. It differs
// from the CMS one in how it claims the production: by the REPAIR RUN's own id
// rather than by a resource identity, because a producer that is not writing
// into a CMS has no second identity to match on. Which of the
// run's writes answers the repair is `claimProduction`'s rule (cinatra#6861).
// The CMS completer also differed in other ways: it took the matching capture
// itself as the successor instead of re-filing an answer onto the base, it
// attempted the repaired-picture capture and counted its outcomes, and it read
// the settled repair again to verify that picture's successor binding.
//
// THE ONE COMPLETER THE SWEEP RUNS (cinatra#3862 leg 7). It used to leave a
// repair whose base target was a captured CMS snapshot to the CMS bridge's
// completer. The maintenance sweep no longer runs that completer, so this drain
// takes every dispatched repair into its candidates, a captured CMS snapshot's
// included, on the one rule above. (Since cinatra#4424 the dispatch drain no
// longer asks the bridge for a CMS base's `instructions`: a producer declares
// the input that gets the reviewer's findings, for every base.)
//
// NOTHING SILENTLY DROPS, and nothing silently finalizes. A repair run still
// working is `pending` and re-checked next pass. A run that left nothing this
// drain can claim never closes a review on work that does not exist: while a
// leg of it may still write, the repair stays OPEN (`dispatched`) and counts
// `unresolved`; once its execution is over (cinatra#5961, `runExecutionIsOver`)
// the repair is ESCALATED and owes the reviewed run's initiator a notice.
// ---------------------------------------------------------------------------

import { and, asc, desc, eq, ne, notInArray, sql } from "drizzle-orm";
import { jsonb, pgSchema, text, timestamp } from "drizzle-orm/pg-core";

import { db } from "./db";
import { agentRunStepSnapshots, agentRuns, artifactProducedOutbox, artifactReviewGates, lifecycleRepair } from "./schema";
import { TERMINAL_RUN_STATUSES, runExecutionIsOver, type AgentRunStatus } from "./run-status";
import {
  dispatchRepairEndedWithoutWork,
  REPAIR_ENDED_NOTICE_NONE,
  REPAIR_ENDED_NOTICE_OWED,
} from "./run-wait-notifier";
import { readRepair, submitRepairResponse } from "./lifecycle-repair-store";
import {
  escalateRegenerateRepairOfUndeclaredRun,
  escalateRepairOfEndedRun,
  escalateRepairOfRemovedRequester,
  REPAIR_RUN_ENDED_WITH_UNFILEABLE_ANSWER,
  REPAIR_RUN_ENDED_WITHOUT_TIED_ANSWER,
  repairRunId,
  readDeliveredRepairRequest,
} from "./lifecycle-repair-dispatch-store";
import {
  claimSegmentProduction,
  hasRegenerateIntent,
  recordedRegenerateInput,
  REGENERATE_RECEIPT_NOT_RECORDED_SEGMENT,
  SEGMENT_RECEIPT_MISMATCH,
  SEGMENT_RECEIPT_NODE_ID,
  type SegmentClaimDeps,
} from "./regenerate-segment";

import { resolveOrgRoleForUser } from "@/lib/auth-session";
import { routeRegenerateFindings } from "@/lib/lifecycle/lifecycle-policy";
import {
  advanceArtifactPointerOntoRevision,
  artifactMayTakeRevision,
  refileRevisionOntoArtifact,
  SemanticArtifactRevisionAppendRefusal,
} from "@/lib/artifacts/artifact-revision-append";

/** Why a Regenerate's finding is reported skipped: its words reached no input
 *  of the segment run (cinatra#4264). */
export const REGENERATE_FINDING_NOT_DELIVERED =
  "the producing step declares no input for this field, so the run was not given these words";

/** The CMS-snapshot capture emitter, the one emitter this drain does not claim.
 * Its rows were the answers the CMS bridge's retired completer matched on a
 * resource identity; this drain claims by run id only and keeps them out of that claim,
 * so a host capture is never re-filed as a run's answer. The host writer that
 * emitted it left the application (cinatra#3862); its rows stay in the outbox,
 * and the emitter stays in the closed enumeration. */
const CMS_SNAPSHOT_EMITTER = "object_cms_snapshot_capture";

/** How many candidate rows are read per unit of pass budget — the window that
 * keeps rows this drain cannot finish from starving the rest. See the scan. */
const CANDIDATE_WINDOW_FACTOR = 8;
/** The hard ceiling on that window, so a pass is always bounded. */
const MAX_CANDIDATE_WINDOW = 500;

/**
 * The non-terminal run statuses that mean WAITING FOR A PERSON rather than
 * working. A run here does not move again by itself, so a repair behind it is
 * wedged, not in flight — see the reading at the scan.
 */
const WEDGED_RUN_STATUSES: ReadonlySet<string> = new Set<AgentRunStatus>([
  "pending_approval",
  "pending_input",
]);

/** A minimal read-only projection of `objects` — liveness and the envelope the
 * artifact's own revision pointer lives in. Nothing here writes `objects`. */
const appSchema = pgSchema(process.env.SUPABASE_SCHEMA?.trim() ?? "cinatra");
const objectsLivenessRef = appSchema.table("objects", {
  id: text("id").primaryKey(),
  orgId: text("org_id"),
  data: jsonb("data"),
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
});

/** A minimal read-only projection of the materialization ledger: which step
 * the runtime verified for a write (cinatra#4264). Nothing here writes it. */
const materializationLedgerRef = appSchema.table("artifact_materializations", {
  id: text("id").primaryKey(),
  orgId: text("org_id"),
  runId: text("run_id"),
  artifactId: text("artifact_id"),
  representationRevisionId: text("representation_revision_id"),
  path: text("path"),
  phase: text("phase"),
  verifiedStepId: text("verified_step_id"),
});

/** The emitter of the one writer that CREATES an artifact: it mints the id, inserts the row and its
 * first revision and announces them in one transaction. Every other emitter writes onto a row that may
 * have existed. */
const CREATING_EMITTER = "createSemanticArtifact";

/** The revisions table, read only for a revision's number and for the run that wrote it. */
const representationRef = appSchema.table("representation", { id: text("id").primaryKey() });

/** The reads a Regenerate segment run's claim needs (cinatra#4264 B1b). */
const segmentClaimDeps: SegmentClaimDeps = {
  listProductions: (orgId, runId) =>
    db
      .select({
        artifactId: artifactProducedOutbox.artifactId,
        representationRevisionId: artifactProducedOutbox.representationRevisionId,
      })
      .from(artifactProducedOutbox)
      .where(
        and(
          eq(artifactProducedOutbox.orgId, orgId),
          eq(artifactProducedOutbox.producerRunId, runId),
          ne(artifactProducedOutbox.emitter, CMS_SNAPSHOT_EMITTER),
        ),
      )
      .limit(2),
  readVerifiedSteps: async ({ orgId, runId, artifactId, representationRevisionId }) => {
    const rows = await db
      .select({ verifiedStepId: materializationLedgerRef.verifiedStepId })
      .from(materializationLedgerRef)
      .where(
        and(
          eq(materializationLedgerRef.orgId, orgId),
          eq(materializationLedgerRef.runId, runId),
          eq(materializationLedgerRef.artifactId, artifactId),
          eq(materializationLedgerRef.representationRevisionId, representationRevisionId),
          eq(materializationLedgerRef.path, "materialize_tool"),
          eq(materializationLedgerRef.phase, "finalized"),
        ),
      )
      .limit(2);
    return rows.map((row) => row.verifiedStepId ?? null);
  },
  readReceiptRow: async (orgId, runId) => {
    const [row] = await db
      .select({
        nodeId: agentRunStepSnapshots.nodeId,
        inputsJson: agentRunStepSnapshots.inputsJson,
        inputsSha256: agentRunStepSnapshots.inputsSha256,
        flowSha256: agentRunStepSnapshots.flowSha256,
        ambiguous: agentRunStepSnapshots.ambiguous,
      })
      .from(agentRunStepSnapshots)
      .where(
        and(
          eq(agentRunStepSnapshots.orgId, orgId),
          eq(agentRunStepSnapshots.runId, runId),
          eq(agentRunStepSnapshots.nodeId, SEGMENT_RECEIPT_NODE_ID),
        ),
      )
      .limit(1);
    return row ?? null;
  },
};

/**
 * WHERE THE LAST PASS STOPPED (cinatra#3862 leg 1, a review finding on the
 * candidate window). The window below is bounded, and a row this drain cannot
 * finish stays `dispatched`. Read oldest-first from the head every pass, a
 * window's worth of such rows would hide every completable repair behind them
 * for as long as they last. So each pass starts AFTER the last row the previous
 * pass looked at, oldest-first from there, and wraps to the head when it reaches
 * the end: every dispatched row is looked at within a bounded number of passes,
 * whatever sits in front of it.
 *
 * Kept in the process, not in a table. The sweep runs on a ~60 s loop in one
 * long-lived worker; a restart starts again at the head, which costs one round
 * of the rotation and never skips a row. `created_at` is carried as Postgres'
 * own text so the comparison keeps its microseconds.
 */
let candidateCursor: { createdAt: string; id: string } | null = null;

export interface ProducerRepairCompletionSummary {
  scanned: number;
  /** A repair whose production was found and whose successor gate is now open. */
  completed: number;
  /** The repair run has not finished yet — re-checked on the next pass. */
  pending: number;
  /**
   * A terminal run with no claimable production, a delivered request that can no
   * longer be read or names no human, or a
   * `submitRepairResponse` rejection (stale base, lineage mismatch, a successor
   * pin already occupied). The repair stays OPEN rather than finalizing wrong.
   */
  unresolved: number;
  /**
   * A Regenerate repair whose finished run's inputs are not the declared-input
   * form (cinatra#4264): escalated, its run's work never applied. And a repair
   * whose run's execution is over with nothing claimable (cinatra#5961):
   * escalated, the requested change not made, a notice owed. And a repair whose
   * requester lost access (cinatra#6007): ended, no notice owed.
   */
  escalated: number;
  failed: number;
}

/** What the repair run produced, as the successor target. */
interface ClaimedProduction {
  artifactId: string;
  representationRevisionId: string;
}

/** The run wrote work, and nothing ties one of its writes to the reviewed artifact. */
const ANSWER_NOT_TIED = "answer-not-tied";

/** How many of the DISTINCT artifacts a run wrote the claim reads. A run that wrote more, none of them
 * the reviewed one, is not searched for its one fitting artifact: its answer is not tied. */
const MAX_CLAIM_ARTIFACTS = 500;

/**
 * What each refusal of the re-file means for the repair (cinatra#6861). The type
 * makes the table complete: a new code of the writer does not compile until it
 * is named here.
 *   stale    the reviewed artifact is gone: the repair ends the way the store
 *            ends one whose base is gone;
 *   escalate the answer can never be a revision of it (`endOnUnfileableAnswer`);
 *   retry    nothing lasting was found: the next pass reads everything again.
 */
const REFILE_REFUSAL_OUTCOME: Record<
  SemanticArtifactRevisionAppendRefusal["code"],
  "stale" | "escalate" | "retry"
> = {
  "artifact-absent": "stale",
  "artifact-tombstoned": "stale",
  "artifact-not-file-backed": "escalate",
  "accepts-mismatch": "escalate",
  "source-absent": "escalate",
  "nothing-written": "retry",
};

/**
 * The production this repair run answered with, read from the produced-event
 * outbox, excluding the CMS-snapshot emitter this drain does not claim.
 *
 * WHICH WRITE ANSWERS THE REPAIR (cinatra#6861). A run may write several
 * artifacts, and neither their order nor their time says which one answers:
 *   1. a write to the reviewed artifact itself is the answer, whatever else the
 *      run wrote and in whatever order;
 *   2. otherwise the one artifact among the run's writes that the reviewed
 *      artifact's type accepts is the answer, when this run CREATED that
 *      artifact. The completer files it onto the reviewed one;
 *   3. otherwise nothing is claimed (`ANSWER_NOT_TIED`): several artifacts could
 *      be the answer, none could, or the one there is not shown to be this run's
 *      own new artifact. Neither the outbox nor the revisions record that a new
 *      artifact replaces another, so there is nothing else to read.
 *
 * CREATED is read from the creating writer's own event (`CREATING_EMITTER`). A
 * first revision by this run does not show it: an artifact that existed without
 * a revision gets its first one from whoever appends to it. `objects.run_id`
 * does not either: that writer leaves it empty and later writes replace it.
 *
 * Of ONE artifact the LATEST write counts, by its REVISION NUMBER and never by
 * the event's time or id: two events can carry one time, and an id is a hash. A
 * write whose revision cannot be read has no place in that order and is never
 * an answer. The latest counts, not the first: a producing step that
 * wrote it more than once has answered with what it ended on, and pinning an
 * intermediate write into the successor gate would ask a reviewer to decide on
 * a draft the producer had already moved past.
 */
async function claimProduction(
  orgId: string,
  producerRunId: string,
  baseArtifactId: string,
): Promise<ClaimedProduction | typeof ANSWER_NOT_TIED | null> {
  const rows = await db
    .select({
      artifactId: artifactProducedOutbox.artifactId,
      representationRevisionId: artifactProducedOutbox.representationRevisionId,
      // The outer columns are named through their table: a bare column of a
      // one-table select is rendered without it, and would read the subquery's own.
      notCreatedHere: sql<boolean>`NOT EXISTS (
        SELECT 1 FROM ${artifactProducedOutbox} creation
          JOIN ${representationRef} first_revision
            ON first_revision.id = creation.representation_revision_id
           AND first_revision.org_id = creation.org_id
           AND first_revision.artifact_id = creation.artifact_id
         WHERE creation.org_id = ${orgId}
           AND creation.producer_run_id = ${producerRunId}
           AND creation.emitter = ${CREATING_EMITTER}
           AND creation.artifact_id = ${artifactProducedOutbox}.artifact_id
           AND first_revision.revision = 1
           AND first_revision.created_by_run_id = ${producerRunId})`,
      revisionUnread: sql<boolean>`NOT EXISTS (
        SELECT 1 FROM ${representationRef} own_revision
         WHERE own_revision.id = ${artifactProducedOutbox}.representation_revision_id
           AND own_revision.org_id = ${orgId}
           AND own_revision.artifact_id = ${artifactProducedOutbox}.artifact_id)`,
    })
    .from(artifactProducedOutbox)
    .where(
      and(
        // ORG-SCOPED (cinatra#3080). The run id alone already
        // narrows this to one run, so the org equality can never be what finds
        // the row — it is here so that a row which somehow does not belong to
        // the repair's org can never BE the row, and the successor gate can
        // never be pinned across an org boundary by a single bad write.
        eq(artifactProducedOutbox.orgId, orgId),
        eq(artifactProducedOutbox.producerRunId, producerRunId),
        ne(artifactProducedOutbox.emitter, CMS_SNAPSHOT_EMITTER),
        // ONE ROW PER ARTIFACT, its write of the highest revision: however often
        // the run wrote an artifact, it counts once. A write whose revision
        // cannot be read stands first, so its artifact is never an answer.
        sql`${artifactProducedOutbox.eventId} IN (
          SELECT DISTINCT ON (written.artifact_id) written.event_id
            FROM ${artifactProducedOutbox} written
            LEFT JOIN ${representationRef} written_revision
              ON written_revision.id = written.representation_revision_id
             AND written_revision.org_id = written.org_id
             AND written_revision.artifact_id = written.artifact_id
           WHERE written.org_id = ${orgId}
             AND written.producer_run_id = ${producerRunId}
             AND written.emitter <> ${CMS_SNAPSHOT_EMITTER}
           ORDER BY written.artifact_id, written_revision.revision DESC NULLS FIRST)`,
      ),
    )
    // The reviewed artifact first, so the bound never cuts it off.
    .orderBy(desc(sql`(${artifactProducedOutbox.artifactId} = ${baseArtifactId})`))
    .limit(MAX_CLAIM_ARTIFACTS + 1);
  if (rows.length === 0) return null;

  const claimed = (row: (typeof rows)[number]): ClaimedProduction => ({
    artifactId: row.artifactId,
    representationRevisionId: row.representationRevisionId,
  });

  const own = rows.find((row) => row.artifactId === baseArtifactId);
  if (own) return own.revisionUnread ? ANSWER_NOT_TIED : claimed(own);
  if (rows.length > MAX_CLAIM_ARTIFACTS || rows.some((row) => row.revisionUnread)) return ANSWER_NOT_TIED;

  // A run's ONLY artifact is not asked for its type here: the re-file refuses a
  // type the reviewed artifact does not accept and names the refusal, and the
  // drain ends the repair on it.
  const candidates =
    rows.length === 1
      ? rows
      : rows.filter((row) =>
          artifactMayTakeRevision({
            orgId,
            targetArtifactId: baseArtifactId,
            sourceArtifactId: row.artifactId,
            sourceRepresentationRevisionId: row.representationRevisionId,
          }),
        );
  const [only] = candidates;
  return only && candidates.length === 1 && !only.notCreatedHere ? claimed(only) : ANSWER_NOT_TIED;
}

/**
 * The base artifact's live current revision, or `null` when the row is gone or
 * tombstoned — the CAS operand `submitRepairResponse` validates the lineage
 * against, so a base that moved or died under the repair is refused there rather
 * than repaired over.
 *
 * THE POINTER, NOT THE PIN (cinatra#3862 leg 1, a review finding on this read).
 * It used to read liveness alone and hand back the repair's own base revision,
 * which made the compare-and-set always agree: a person who saved a newer
 * revision of the artifact after the review would have that revision buried
 * under the regenerated one. An ordinary artifact is not immutable the way a
 * captured CMS snapshot is, so the answer is the artifact's own pointer,
 * `latestRepresentationRevisionId` in its envelope.
 *
 * TWO READINGS ARE NOT A MOVE. An envelope that names no revision carries no
 * evidence of one, so it answers the repair's base as before. A pointer that
 * names THIS repair run's own answer on the same artifact (a run that filed
 * through the revision-append road onto the reviewed artifact itself) moved by
 * the repair, not under it, so it answers the base too.
 */
async function resolveCurrentBaseRevisionId(
  orgId: string,
  baseArtifactId: string,
  expectedBaseRevisionId: string,
  production: ClaimedProduction,
): Promise<string | null> {
  const [obj] = await db
    .select({
      deletedAt: objectsLivenessRef.deletedAt,
      pointer: sql<string | null>`${objectsLivenessRef.data}->>'latestRepresentationRevisionId'`,
    })
    .from(objectsLivenessRef)
    .where(and(eq(objectsLivenessRef.id, baseArtifactId), eq(objectsLivenessRef.orgId, orgId)))
    .limit(1);
  if (!obj || obj.deletedAt) return null;
  const pointer = typeof obj.pointer === "string" && obj.pointer.length > 0 ? obj.pointer : null;
  if (pointer === null) return expectedBaseRevisionId;
  if (production.artifactId === baseArtifactId && pointer === production.representationRevisionId) {
    return expectedBaseRevisionId;
  }
  return pointer;
}

/** What one pass of the owed-notice sender did (cinatra#5961). */
export interface RepairEndedNoticePass {
  /** Owed notices handed to the notifier; each is written at most once (its fence). */
  attempted: number;
  /** Owed notices whose reviewed run names no one to tell: discharged as 'none'. */
  none: number;
}

/**
 * cinatra#5961 — write the notices still owed by repairs escalated because their
 * run ended with nothing. The escalation sets `ended_notice = 'owed'` in its own
 * commit; this pass hands each owed notice to the notifier, which writes the
 * notification row and moves the repair to 'sent' in ONE fenced statement
 * (`buildRepairEndedNoticeFence`). A notifier that fails, is not wired, or a
 * process that stops before it runs leaves the notice owed, and the next pass
 * tries again; a notice is never written twice (the fence). A reviewed run that
 * names no initiator (or no longer exists) has no one to tell: its notice is
 * discharged as 'none', and so is one whose initiator is no longer a member of the
 * organization (cinatra#6007).
 */
export async function sendOwedRepairEndedNotices(opts?: { limit?: number }): Promise<RepairEndedNoticePass> {
  const limit = Math.max(1, Math.min(opts?.limit ?? 50, 200));
  const pass: RepairEndedNoticePass = { attempted: 0, none: 0 };
  const owed = await db
    .select({ id: lifecycleRepair.id, gateId: lifecycleRepair.gateId, orgId: lifecycleRepair.orgId })
    .from(lifecycleRepair)
    .where(and(eq(lifecycleRepair.status, "escalated"), eq(lifecycleRepair.endedNotice, REPAIR_ENDED_NOTICE_OWED)))
    .orderBy(asc(lifecycleRepair.updatedAt), asc(lifecycleRepair.id))
    .limit(limit);
  for (const repair of owed) {
    try {
      const [gate] = await db
        .select({ runId: artifactReviewGates.runId })
        .from(artifactReviewGates)
        .where(and(eq(artifactReviewGates.id, repair.gateId), eq(artifactReviewGates.orgId, repair.orgId)))
        .limit(1);
      const [reviewed] = gate
        ? await db.select({ runBy: agentRuns.runBy }).from(agentRuns).where(eq(agentRuns.id, gate.runId)).limit(1)
        : [];
      // cinatra#6007: a person who is no longer a member of the organization is
      // never told; the notice is discharged as 'none'.
      if (!gate || !reviewed?.runBy || !(await resolveOrgRoleForUser(repair.orgId, reviewed.runBy))) {
        await db
          .update(lifecycleRepair)
          .set({ endedNotice: REPAIR_ENDED_NOTICE_NONE, updatedAt: sql`now()` })
          .where(and(eq(lifecycleRepair.id, repair.id), eq(lifecycleRepair.endedNotice, REPAIR_ENDED_NOTICE_OWED)));
        pass.none += 1;
        continue;
      }
      pass.attempted += 1;
      await dispatchRepairEndedWithoutWork({ runId: gate.runId, repairId: repair.id });
    } catch (err) {
      console.error(
        `[lifecycle-repair-producer-completion-store] the notice of repair ${repair.id} stays owed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
  return pass;
}

/**
 * Complete the DISPATCHED `producer_repair` repairs, within the candidate window
 * below, whose repair run has done its work — opening the successor gate the
 * drawing requires.
 *
 * Best-effort and per-row isolated, like the dispatch drain it follows: one
 * row's failure does not block the rest, and no error from a row's own work
 * leaves this function. The candidate queries run outside that per-row guard,
 * so a rejection of theirs does reach the caller; the maintenance sweep catches
 * it.
 */
export async function completeDispatchedProducerRepairs(opts?: {
  limit?: number;
}): Promise<ProducerRepairCompletionSummary> {
  const limit = Math.max(1, Math.min(opts?.limit ?? 25, 200));
  const summary: ProducerRepairCompletionSummary = {
    scanned: 0,
    completed: 0,
    pending: 0,
    unresolved: 0,
    escalated: 0,
    failed: 0,
  };

  // A WINDOW OF CANDIDATES, AND A BUDGET ONLY COMPLETABLE ROWS SPEND
  // (cinatra#3080).
  //
  // The scan used to be `oldest `limit` dispatched rows`. A row this drain
  // leaves OPEN by design (a terminal run with nothing to claim) stays
  // `dispatched`, so it sorts first again on the next pass, forever, and a
  // queue of such rows as long as the limit hides every repair behind it.
  //
  // So the LIMIT bounds the work this pass DOES, not the rows it looks at: a
  // wider window is read, and the pass stops when it has spent its budget on
  // the rows it can actually COMPLETE (the decrement below). The window is
  // still bounded (never a full-table scan), and the ordering is unchanged —
  // oldest first.
  //
  // AND IT ROTATES (cinatra#3862 leg 1). The window starts after the row the
  // previous pass looked at last (`candidateCursor`) and wraps to the head, so
  // rows this drain cannot finish delay the ones behind them by passes, never
  // for good.
  const window = Math.min(limit * CANDIDATE_WINDOW_FACTOR, MAX_CANDIDATE_WINDOW);
  const dispatchedRepairs = and(
    eq(lifecycleRepair.status, "dispatched"),
    eq(lifecycleRepair.route, "producer_repair"),
  );
  const candidateColumns = {
    id: lifecycleRepair.id,
    createdAt: sql<string>`${lifecycleRepair.createdAt}::text`,
  };
  const cursor = candidateCursor;
  const candidates = await db
    .select(candidateColumns)
    .from(lifecycleRepair)
    .where(
      cursor
        ? and(
            dispatchedRepairs,
            sql`(${lifecycleRepair.createdAt}, ${lifecycleRepair.id}) > (${cursor.createdAt}::timestamptz, ${cursor.id})`,
          )
        : dispatchedRepairs,
    )
    .orderBy(asc(lifecycleRepair.createdAt), asc(lifecycleRepair.id))
    .limit(window);
  if (cursor && candidates.length < window) {
    // The end of the queue: wrap to the head for the rest of the window.
    const seen = candidates.map((c) => c.id);
    const head = await db
      .select(candidateColumns)
      .from(lifecycleRepair)
      .where(seen.length > 0 ? and(dispatchedRepairs, notInArray(lifecycleRepair.id, seen)) : dispatchedRepairs)
      .orderBy(asc(lifecycleRepair.createdAt), asc(lifecycleRepair.id))
      .limit(window - candidates.length);
    candidates.push(...head);
  }

  let budget = limit;
  for (const { id, createdAt } of candidates) {
    if (budget <= 0) break;
    summary.scanned += 1;
    candidateCursor = { createdAt, id };
    try {
      const repair = await readRepair(id);
      // Vanished, or moved off `dispatched` under a concurrent pass — a later
      // pass reconciles; never treat a race as a failure.
      if (!repair || repair.status !== "dispatched") continue;

      const runId = repairRunId(repair.id);

      // THE RUN MUST HAVE FINISHED BEFORE ANYTHING IT WROTE IS AN ANSWER
      // (cinatra#3080). The status read used to happen only after
      // nothing was found, which made the claim "the latest thing this run has
      // written SO FAR" — so a producing step that writes more than once (an
      // outline before the draft, a picture beside the post) would have its
      // FIRST write pinned into the successor gate by whichever maintenance pass
      // ran in between, and the finished work that followed would arrive at a
      // repair already `repaired` and be dropped on the floor. A reviewer would
      // then be asked to decide on a fragment the producer had already moved
      // past, with no way back. A run that is still going has not answered yet:
      // it is `pending`, and the next pass asks again.
      const [run] = await db
        .select({
          status: agentRuns.status,
          inputParams: agentRuns.inputParams,
          producedReviewPark: agentRuns.producedReviewPark,
          stepResults: agentRuns.stepResults,
          // cinatra#5961: what `runExecutionIsOver` reads.
          executionLegEndedAt: agentRuns.executionLegEndedAt,
          executionAttemptId: agentRuns.executionAttemptId,
          executionLeg: agentRuns.executionLeg,
        })
        .from(agentRuns)
        .where(eq(agentRuns.id, runId))
        .limit(1);
      // A missing repair run can never land a production, so treating it as
      // "still running" would leave the repair pending forever.
      if (!run) {
        summary.unresolved += 1;
        continue;
      }
      // cinatra#5959 — A RUN PARKED ON THE REVIEW OF ITS OWN WORK HAS FINISHED
      // PRODUCING. The hold for produced work parks a run only at its terminal
      // edge, after its writes were recorded and in place of the terminal status
      // it then withholds (`holdRunForProducedReview`); nothing but the release of
      // that park moves the run again, and the release only performs the withheld
      // terminal write. A repair run always parks there: its answer stays pending
      // while the repair is open, so the hold cannot clear before this completer
      // answers. Waiting for a terminal status here waited for the hold, which
      // waited for this completer. Such a run is read as finished; the hold stays
      // in force, so the run reaches its end only when every ordinary review its
      // work opened (a sibling's included) is decided, as for any run.
      // A run parked at a gate its flow declares carries no withheld write and is
      // still waiting for a person (below).
      const parkedOnItsOwnWork =
        run.status === "pending_approval" &&
        (await import("./run-produced-review-hold")).isParkedOnProducedReview(run);
      if (!parkedOnItsOwnWork && !TERMINAL_RUN_STATUSES.has(run.status as AgentRunStatus)) {
        if (WEDGED_RUN_STATUSES.has(run.status)) {
          // A repair run WAITING FOR A PERSON is not working (cinatra#3080).
          // This is the exact shape the first capture
          // photographed — a repair run parked on a setup screen — and the
          // delivery fix keeps a NEW repair off it. A row stranded there BEFORE
          // that fix (or by any future park) never leaves this status on its
          // own, so counting it `pending` would report a permanent wedge as
          // ordinary progress, pass after pass, and nothing would ever say so.
          // It is unresolved, and it is said out loud.
          summary.unresolved += 1;
          console.error(
            `[lifecycle-repair-producer-completion-store] the repair run for repair ${repair.id} ` +
              `is parked at \`${run.status}\` waiting for a person — its review has no successor ` +
              `and cannot get one until the run is released or the repair is retired.`,
          );
        } else {
          summary.pending += 1;
        }
        continue;
      }

      // cinatra#4264 B1b: a Regenerate segment run answers with its filing
      // node's ONE write, proven by the ledger's verified step and the
      // runtime's signed receipt; anything else leaves the repair open. An
      // ordinary repair follows `claimProduction`'s rule. A strict NULL check: a
      // blank intent claims nothing and is never read as an ordinary repair.
      const segmentIntent = hasRegenerateIntent(repair.regenerateNodeId);
      const regenerateNodeId = repair.regenerateNodeId ?? null;
      if (segmentIntent && !regenerateNodeId) {
        summary.unresolved += 1;
        console.error(
          `[lifecycle-repair-producer-completion-store] repair ${repair.id} names a blank Regenerate node; ` +
            `its run's writes are not claimed.`,
        );
        continue;
      }
      // cinatra#4264: a Regenerate run is accepted only when its stored inputs
      // are the declared-input form its dispatch recorded in them
      // (`recordedRegenerateInput`: the record the dispatch wrote, and the
      // repair's own findings; the template and the installed flow are not
      // read, so an agent updated after the run was made never decides). A
      // run an older build made in the earlier form (no record: an older
      // dispatcher during a rolling deployment) is never applied, and one the
      // run start failed is never left `dispatched` with no successor: the
      // repair is escalated, by the rule the run start follows
      // (`escalateRegenerateRepairOfUndeclaredRun`). A second pass finds the
      // repair escalated and writes nothing.
      const regenerateInput =
        segmentIntent && regenerateNodeId
          ? recordedRegenerateInput({ regenerateNodeId, findings: repair.findings, inputParams: run.inputParams })
          : null;
      if (segmentIntent && regenerateNodeId && !regenerateInput) {
        if (await escalateRegenerateRepairOfUndeclaredRun(repair.id)) summary.escalated += 1;
        console.error(
          `[lifecycle-repair-producer-completion-store] the run of repair ${repair.id} was not made in the ` +
            `declared-input form; the repair is escalated and the run's work is not applied.`,
        );
        continue;
      }
      // A Regenerate's receipt is bound to the recorded declaration: a
      // valid receipt for another step or node escalates the repair.
      const production = segmentIntent && regenerateInput
        ? await claimSegmentProduction(
            { orgId: repair.orgId, runId, record: regenerateInput },
            segmentClaimDeps,
          )
        : await claimProduction(repair.orgId, runId, repair.baseArtifactId);
      // cinatra#5961: the same claim, asked again inside the escalation's
      // transaction (the same two readers on the same inputs).
      const claimAgain = () =>
        segmentIntent && regenerateInput
          ? claimSegmentProduction({ orgId: repair.orgId, runId, record: regenerateInput }, segmentClaimDeps)
          : claimProduction(repair.orgId, runId, repair.baseArtifactId);
      if (production === SEGMENT_RECEIPT_MISMATCH) {
        if (await escalateRegenerateRepairOfUndeclaredRun(repair.id, REGENERATE_RECEIPT_NOT_RECORDED_SEGMENT)) {
          summary.escalated += 1;
        }
        console.error(
          `[lifecycle-repair-producer-completion-store] the run of repair ${repair.id} finished another segment ` +
            `than its recorded step; the repair is escalated and the run's work is not applied.`,
        );
        continue;
      }
      const executionOver = runExecutionIsOver({
        status: run.status,
        executionLegEndedAt: run.executionLegEndedAt ?? null,
        executionAttemptId: run.executionAttemptId ?? null,
        executionLeg: run.executionLeg ?? null,
        parkedOnItsOwnWork,
      });
      if (!production || production === ANSWER_NOT_TIED) {
        // cinatra#6861: work was written, and none of it is this repair's answer.
        // That is said, and the repair goes the way of one with nothing to claim.
        const notTied = production === ANSWER_NOT_TIED;
        if (notTied) {
          console.error(
            `[lifecycle-repair-producer-completion-store] the run of repair ${repair.id} wrote work, but nothing ` +
              `ties one of its writes to the reviewed artifact ${repair.baseArtifactId}; none is filed onto it.`,
          );
        }
        // cinatra#6007: a requester who lost access ends the repair first, so a
        // run that ended with nothing never carries a decision for a removed
        // person (`escalateRepairOfEndedRun` would).
        const requester = (await readDeliveredRepairRequest(runId))?.originatingRunBy ?? null;
        if (requester && !(await resolveOrgRoleForUser(repair.orgId, requester))) {
          if (await escalateRepairOfRemovedRequester(repair, "dispatched", requester)) summary.escalated += 1;
          else summary.unresolved += 1;
          continue;
        }
        // cinatra#5961 — NOTHING TO CLAIM. When the repair run's execution is
        // over (`runExecutionIsOver`: its latest leg recorded its own end and no
        // leg followed, or it never began, and no later leg is expected), its
        // produced work is written, so no answer is still to come (but for a
        // tool call the runtime gave up on before it answered: the record does
        // not cover it, see the column comment in ./schema.ts):
        // the repair is escalated, which closes its lineage without a successor,
        // lets a declared review's parked run go on with the review's latest
        // decision, and owes the reviewed run's initiator a notice. Otherwise it
        // stays open (unresolved), and a write that still lands is taken as the
        // answer by a later pass. The escalation re-reads the run under a share
        // lock with the same rule and asks the same claim again.
        if (
          executionOver &&
          (await escalateRepairOfEndedRun(
            repair.id,
            async () => {
              const again = await claimAgain();
              return !again || again === ANSWER_NOT_TIED;
            },
            ...(notTied ? [REPAIR_RUN_ENDED_WITHOUT_TIED_ANSWER] : []),
          ))
        ) {
          summary.escalated += 1;
          continue;
        }
        summary.unresolved += 1;
        continue;
      }

      // cinatra#6861 — AN ANSWER THAT CAN NEVER BE FILED. The refusal is a fact of
      // the answer and the reviewed artifact, so every later pass would meet it
      // again. Once the run's execution is over and the claim still names the same
      // write, the repair ends on it, with the reason and the notice of a repair
      // with nothing to claim. Before that it stays open: a better write may land.
      const endOnUnfileableAnswer = async (code: string): Promise<void> => {
        const ended =
          executionOver &&
          (await escalateRepairOfEndedRun(
            repair.id,
            async () => {
              const again = await claimAgain();
              return (
                typeof again === "object" &&
                again?.artifactId === production.artifactId &&
                again.representationRevisionId === production.representationRevisionId
              );
            },
            `${REPAIR_RUN_ENDED_WITH_UNFILEABLE_ANSWER} (${code})`,
          ));
        if (ended) summary.escalated += 1;
        else summary.unresolved += 1;
      };

      const delivered = await readDeliveredRepairRequest(runId);
      if (!delivered) {
        summary.unresolved += 1;
        continue;
      }

      // LIVE re-verification (the cinatra#2286 S10 PR2 principal rule, kept): the
      // SAME originating human the dispatch verified, re-checked NOW rather than
      // trusted from the delivered request. A membership revoked between dispatch
      // and completion refuses the finalize. cinatra#6007 (maintainer decision of
      // 2026-12-15): nobody takes the repair over, so it ends, with no notice to
      // the removed person and no decision carried on their behalf, and the
      // reviewed run that person started ends with it rather than staying parked
      // (`escalateRepairOfRemovedRequester`). A request that names no human stays open.
      const reauthorized = delivered.originatingRunBy
        ? Boolean(await resolveOrgRoleForUser(repair.orgId, delivered.originatingRunBy))
        : false;
      if (!reauthorized) {
        if (
          delivered.originatingRunBy &&
          (await escalateRepairOfRemovedRequester(repair, "dispatched", delivered.originatingRunBy))
        ) {
          summary.escalated += 1;
          continue;
        }
        summary.unresolved += 1;
        continue;
      }

      // THE BUDGET IS SPENT ON THE WORK, NOT ON THE LOOKING (cinatra#3080, the
      // fix leg for the three carried defects).
      //
      // The decrement used to sit immediately after the repair was read, BEFORE
      // this pass had looked at the run, the production or the delivered
      // request — so a repair that cannot complete AT ALL (no repair run,
      // nothing produced, a membership that no longer verifies) spent a unit of
      // budget anyway, and spent it again on every later pass: such a row stays
      // `dispatched`, so it sorts oldest-first again, and the next pass buys the
      // same nothing with the same budget. A run of them at the head of the
      // queue as long as the limit starves every completable repair behind it,
      // indefinitely.
      //
      // So the budget is spent HERE, where the pass has decided this repair CAN
      // be completed and is about to do the completing work (the re-file and the
      // typed response). Everything above it is a bounded read that leaves the
      // row exactly as it found it, and the pass stays bounded both ways: by the
      // candidate window on what it looks at, and by the limit on what it
      // finishes.
      budget -= 1;

      let currentBaseRevisionId = await resolveCurrentBaseRevisionId(
        repair.orgId,
        repair.baseArtifactId,
        repair.expectedBaseRevisionId,
        production,
      );

      // ── THE SUCCESSOR IS A REVISION OF THE REVIEWED ARTIFACT ────────────
      //
      // (cinatra#3080, fix leg 8. THIS is the seam the ninth proof round's real
      // run went through, and where its defect lived.)
      //
      // A producing step is a generic agent run: it answers by writing its work
      // the only way a run can, through the create road, which mints an artifact
      // of its own. `claimProduction` above hands that artifact over when it
      // is the one possible answer among the run's writes, and this seam used
      // to pin that artifact straight into the successor gate. So the reviewer
      // decided on one artifact and was handed another: gate `d6301eed` on
      // artifact `90dbf854`, successor `096296ae` on artifact `d8eca6bd`, with
      // nothing on either row joining them.
      //
      // The drawing gives one artifact and two revisions: Regenerate "files a
      // new revision of the same artifact, and settles this gate superseded
      // beneath a successor over that same artifact" (Agent run & review §VI).
      // So the run's answer is RE-FILED onto the reviewed artifact before the
      // response is submitted. The same `resource` row is bound — the same
      // substance, already on disk — so nothing is copied and the producing run
      // keeps its own output row exactly as it wrote it; what changes is which
      // artifact the review's lineage runs through.
      //
      // A re-drive re-files nothing: the writer is idempotent on substance and
      // hands back the revision already there.
      //
      // THE POINTER MOVES ONLY BEHIND AN ACCEPTED SUCCESSOR (cinatra#3862 leg
      // 1, a review finding on this seam). The re-file writes the revision row
      // and its witness and leaves the artifact's own pointer where it is
      // (`advancePointer: false`); the pointer moves onto the re-filed revision
      // only after `submitRepairResponse` has accepted it (below). The two are
      // two transactions — the repair store's finalize is its own — so the
      // order is what holds the invariant: a refused or failed submit leaves a
      // revision row no gate pins and no pointer on it, the reviewed revision
      // stays the artifact's current one, and the next pass re-files nothing
      // (the writer is idempotent on THIS run) and submits again. What a crash
      // between the accepted submit and the pointer move can leave is the
      // other way round, and it is the one stated residual: a successor gate
      // pinning the regenerated revision while the artifact still points at
      // the reviewed one — nothing advanced without its accepted successor.
      //
      // A run answer whose type the reviewed artifact does not accept is
      // refused by the door before anything is written, and the repair ends on it
      // (`endOnUnfileableAnswer`). A reviewed artifact that is gone, now or by
      // the time the re-file locks it, takes no re-file: the response below is
      // refused `tombstoned-base` before its successor is read, which marks the
      // repair stale. `REFILE_REFUSAL_OUTCOME` names every refusal.
      let successorTarget = production;
      let refiledOntoBase = false;
      if (production.artifactId !== repair.baseArtifactId && currentBaseRevisionId !== null) {
        let refiled: ReturnType<typeof refileRevisionOntoArtifact> | null = null;
        try {
          refiled = refileRevisionOntoArtifact({
            orgId: repair.orgId,
            targetArtifactId: repair.baseArtifactId,
            sourceArtifactId: production.artifactId,
            sourceRepresentationRevisionId: production.representationRevisionId,
            createdBy: delivered.originatingRunBy ?? null,
            createdByRunId: runId,
            advancePointer: false,
          });
        } catch (err) {
          if (!(err instanceof SemanticArtifactRevisionAppendRefusal)) throw err;
          console.error(
            `[lifecycle-repair-producer-completion-store] the answer of repair ${repair.id} was not ` +
              `re-filed onto artifact ${repair.baseArtifactId} (${err.code}): ${err.message}`,
          );
          const outcome = REFILE_REFUSAL_OUTCOME[err.code];
          if (outcome !== "stale") {
            if (outcome === "escalate") await endOnUnfileableAnswer(err.code);
            else summary.unresolved += 1;
            continue;
          }
          currentBaseRevisionId = null;
        }
        if (refiled) {
          successorTarget = {
            artifactId: refiled.artifactId,
            representationRevisionId: refiled.representationRevisionId,
          };
          refiledOntoBase = true;
        }
      }

      // The producing step carries no per-finding "which one did I fix"
      // channel: it was handed the words and made the work again. An ordinary
      // repair run is handed every finding, so each is reported applied. A
      // Regenerate segment run is handed only the words of the review field
      // that belongs to the reviewed work (`routeRegenerateFindings`,
      // cinatra#4264): the picture's prompt, which the review store records
      // only for a picture with a recorded prompt, or else the Note. So only
      // the findings those words deliver are reported applied; a
      // finding that reached no input of the run is reported skipped. This is
      // an annotation, not a security boundary: the post-change verification
      // is what measures the produced revision against what the review
      // authorized.
      const deliveredFindingIds = segmentIntent
        ? new Set(
            regenerateInput
              ? (routeRegenerateFindings(repair.findings)?.deliveredFindingIds ?? [])
              : [],
          )
        : null;
      const findingOutcomes = repair.findings.map((f) =>
        deliveredFindingIds === null || deliveredFindingIds.has(f.id)
          ? { findingId: f.id, applied: true }
          : { findingId: f.id, applied: false, skipReason: REGENERATE_FINDING_NOT_DELIVERED },
      );
      const appliedCount = findingOutcomes.filter((o) => o.applied).length;

      const result = await submitRepairResponse({
        repairId: repair.id,
        currentBaseRevisionId,
        reauthorized: true,
        // cinatra#4264 B1b: the segment run's own write, recorded in the same
        // update as the successor, so its produced event settles under the
        // successor gate (one gate). Ordinary repairs pass none.
        ...(segmentIntent ? { sourceTarget: production } : {}),
        response: {
          gateId: repair.gateId,
          baseTarget: {
            artifactId: repair.baseArtifactId,
            representationRevisionId: repair.baseRepresentationRevisionId,
          },
          successorTarget: {
            artifactId: successorTarget.artifactId,
            representationRevisionId: successorTarget.representationRevisionId,
          },
          findingOutcomes,
          changeSummary: `The producing step ran again from the reviewer's note and answered ${appliedCount} requested change(s).`,
          producerProvenance: { runId, agentId: null },
        },
      });

      if (!result.ok) {
        // The answer IS the reviewed revision: no new work, on every later pass too.
        if (result.code === "successor-equals-base") await endOnUnfileableAnswer(result.code);
        else summary.unresolved += 1;
        continue;
      }
      summary.completed += 1;
      if (refiledOntoBase && currentBaseRevisionId !== null) {
        // Accepted: now the artifact's own pointer moves onto the successor,
        // and only from the revision this pass read (a compare-and-set; a write
        // that moved it in between is left standing and said out loud).
        try {
          const advance = advanceArtifactPointerOntoRevision({
            orgId: repair.orgId,
            artifactId: repair.baseArtifactId,
            fromRepresentationRevisionId: currentBaseRevisionId,
            toRepresentationRevisionId: successorTarget.representationRevisionId,
          });
          if (advance === "moved") {
            console.error(
              `[lifecycle-repair-producer-completion-store] artifact ${repair.baseArtifactId} moved after ` +
                `repair ${repair.id} was accepted; its pointer is left on the newer write.`,
            );
          }
        } catch (err) {
          console.error(
            `[lifecycle-repair-producer-completion-store] repair ${repair.id} is accepted but the pointer ` +
              `of artifact ${repair.baseArtifactId} did not move: ${
                err instanceof Error ? err.message : String(err)
              }`,
          );
        }
      }
    } catch (err) {
      summary.failed += 1;
      console.error(
        `[lifecycle-repair-producer-completion-store] completion for repair ${id} failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  return summary;
}

import "server-only";

// ---------------------------------------------------------------------------
// suggestion-decision-store (cinatra#2571, epic #2564 S6b).
//
// The READ side of the suggestion partition and of the application intents. The
// WRITE side is deliberately NOT here: ledger rows and the intent row are written
// by `artifact-review-gate-store.commitReviewDecision`, inside the same
// transaction as the gate CAS, because the reviewer's per-item choices are part
// of the one decision that CAS resolves.
//
//   readSurfacedSuggestionsForGate — the decision core's `readSurfacedSuggestions`
//     port. Resolves the gate, then reads its ONE hash-verified snapshot. A gate
//     with no snapshot, and a snapshot whose bytes no longer verify, both answer
//     null — which makes every id in a partition unsurfaced, which refuses the
//     decision. A tampered row must never be presumed to have surfaced MORE than
//     it did.
//
//   the ops reads — the intents the lifecycle-operations page lists.
//
// NOTHING APPLIES AN INTENT (cinatra#7512), and this module has no write
// statement: a recorded decision is history.
// ---------------------------------------------------------------------------

import { and, asc, desc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";

import { db } from "./db";
import {
  artifactReviewGates,
  suggestionApplicationOutbox,
  suggestionDecisionLedger,
} from "./schema";
import { readVerifiedSuggestionSnapshotForGate } from "./gate-suggestion-snapshot-store";
// The snapshot carries either shape (enabler 0.15's multi-target payload beside
// the single-target one every stored row still has). Reading it through the
// accessor is what keeps "accepted ⊆ surfaced" ONE statement over both.
import { snapshotSuggestions } from "@/lib/lifecycle/lifecycle-suggestion-producer";
import type { ProducedSuggestion } from "@/lib/lifecycle/lifecycle-suggestion-producer";

// ---------------------------------------------------------------------------
// Reads.
// ---------------------------------------------------------------------------

/** What a gate's pinned snapshot surfaced — the set a partition is checked against. */
export interface SurfacedSuggestionSet {
  snapshotId: string;
  suggestionIds: string[];
}

/**
 * The decision core's `readSurfacedSuggestions` port, bound to the live stores.
 *
 * Returns null for a gate that does not exist, a gate with no snapshot, and a
 * snapshot whose stored bytes fail their hash check. All three mean the same
 * thing to a decision: nothing was surfaced here, so no id may be decided.
 */
export async function readSurfacedSuggestionsForGate(
  runId: string,
  reviewTaskId: string,
): Promise<SurfacedSuggestionSet | null> {
  const gateRows = await db
    .select({ id: artifactReviewGates.id })
    .from(artifactReviewGates)
    .where(
      and(
        eq(artifactReviewGates.runId, runId),
        eq(artifactReviewGates.reviewTaskId, reviewTaskId),
      ),
    )
    .limit(1);
  const gateId = gateRows[0]?.id;
  if (!gateId) return null;

  const snapshot = await readVerifiedSuggestionSnapshotForGate(gateId);
  if (!snapshot) return null;
  return {
    snapshotId: snapshot.id,
    suggestionIds: snapshotSuggestions(snapshot.payload).map((s) => s.id),
  };
}

/**
 * What a gate's chips are drawn FROM (cinatra#2572, epic #2564 S6c): the
 * surfaced suggestions and, on a gate that has already been decided, the
 * partition that was RECORDED against them.
 *
 * ONE read for the whole chip row, and it is the same read the decision core
 * validates against — `readSurfacedSuggestionsForGate` above narrows this very
 * snapshot to its id set. That is the property S6c needs: a chip a reviewer can
 * see is, by construction, an id the decision core will accept, and a snapshot
 * whose bytes stopped verifying disappears from BOTH at once (no chips, and
 * every id refused) instead of drifting apart.
 *
 * `marks` is empty for a pending gate. A pending gate HAS no recorded partition
 * — the reviewer's marks live on their screen until the one terminal decision
 * carries them — so an empty map here is the truth, not a missing read.
 */
export interface GateSuggestionSurface {
  gateId: string;
  snapshotId: string;
  suggestions: ProducedSuggestion[];
  marks: Map<string, "accepted" | "dismissed">;
}

/**
 * Read the gate's surfaced suggestions (+ the recorded partition when asked).
 *
 * Returns null for a gate that does not exist, one with no snapshot, and one
 * whose snapshot no longer verifies — the same three collapses
 * `readSurfacedSuggestionsForGate` makes, for the same reason: a row edited
 * underneath the store must read as "nothing here", never as a different set.
 *
 * ACCESS IS THE CALLER'S. This is a store read, and it authorizes nothing; the
 * one caller (`resolveLifecycleCardState`) runs the reader's run READ check and
 * the gate-state read BEFORE it gets here, in that order, and never asks for a
 * gate it has not already cleared.
 */
export async function readGateSuggestionSurface(
  runId: string,
  reviewTaskId: string,
  opts?: { withRecordedMarks?: boolean },
): Promise<GateSuggestionSurface | null> {
  const gateRows = await db
    .select({ id: artifactReviewGates.id })
    .from(artifactReviewGates)
    .where(
      and(
        eq(artifactReviewGates.runId, runId),
        eq(artifactReviewGates.reviewTaskId, reviewTaskId),
      ),
    )
    .limit(1);
  const gateId = gateRows[0]?.id;
  if (!gateId) return null;

  const snapshot = await readVerifiedSuggestionSnapshotForGate(gateId);
  if (!snapshot) return null;

  const marks = new Map<string, "accepted" | "dismissed">();
  if (opts?.withRecordedMarks) {
    for (const row of await readSuggestionDecisionsForGate(gateId)) {
      // The ledger's vocabulary is the APPLICATION's (`applied`), the chip's is
      // the REVIEWER's (`accepted`), so the surface reports what
      // the chip drew. Rows belonging to a superseded snapshot are dropped: a
      // mark is only ever shown against the suggestion it was recorded for.
      if (row.snapshotId !== snapshot.id) continue;
      marks.set(row.suggestionId, row.decision === "applied" ? "accepted" : "dismissed");
    }
  }

  return {
    gateId,
    snapshotId: snapshot.id,
    suggestions: snapshotSuggestions(snapshot.payload),
    marks,
  };
}

/** One recorded per-item decision. */
export interface SuggestionDecisionRow {
  id: string;
  gateId: string;
  snapshotId: string;
  suggestionId: string;
  decision: "applied" | "dismissed";
  decidedBy: string;
  decisionFingerprint: string;
  decidedAt: Date;
  appliedAt: Date | null;
}

/** The gate's decided suggestions, oldest first. Read-only inspection (S6c's
 * chips, the ops surfaces, and the drain's own proofs). */
export async function readSuggestionDecisionsForGate(
  gateId: string,
): Promise<SuggestionDecisionRow[]> {
  const rows = await db
    .select()
    .from(suggestionDecisionLedger)
    .where(eq(suggestionDecisionLedger.gateId, gateId))
    .orderBy(asc(suggestionDecisionLedger.decidedAt), asc(suggestionDecisionLedger.suggestionId));
  return rows.map(toDecisionRow);
}

function toDecisionRow(r: typeof suggestionDecisionLedger.$inferSelect): SuggestionDecisionRow {
  return {
    id: r.id,
    gateId: r.gateId,
    snapshotId: r.snapshotId,
    suggestionId: r.suggestionId,
    decision: r.decision as "applied" | "dismissed",
    decidedBy: r.decidedBy,
    decisionFingerprint: r.decisionFingerprint,
    decidedAt: r.decidedAt,
    appliedAt: r.appliedAt,
  };
}

// ---------------------------------------------------------------------------
// The ops reads over the application intents.
// ---------------------------------------------------------------------------

/** One ops-visible application intent (dead-lettered, or still waiting). */
export interface ApplicationIntentOpsRow {
  gateId: string;
  runId: string;
  reviewTaskId: string;
  acceptedCount: number;
  appliedCount: number;
  attempts: number;
  maxAttempts: number;
  lastError: string | null;
  deadLetteredAt: Date | null;
  createdAt: Date;
  /** The org that owns the gate (the outbox carries no org column — it is joined
   * from the gate, which is what makes the ops surface org-scopable). */
  orgId: string | null;
}

/**
 * Ops visibility: application intents whose attempts were exhausted. The
 * counterpart of `readDeadLetteredResumeIntents`, consumed by
 * `/configuration/lifecycle-operations` — a stuck application must be as visible
 * as a stuck release, or accepting a suggestion becomes a silent no-op.
 *
 * `orgId` SCOPES the read through the joined gate; omitting it returns the
 * unscoped set (tests / a single-org script).
 */
export async function readDeadLetteredApplicationIntents(opts?: {
  orgId?: string;
  limit?: number;
}): Promise<ApplicationIntentOpsRow[]> {
  return readApplicationIntentOps({
    orgId: opts?.orgId,
    limit: opts?.limit,
    filter: isNotNull(suggestionApplicationOutbox.deadLetteredAt),
    order: desc(suggestionApplicationOutbox.deadLetteredAt),
  });
}

/**
 * Ops visibility: intents that are still WAITING to be applied (live, not
 * dead-lettered, not done).
 *
 * Nothing applies an intent, so a live one stays listed here.
 */
export async function readAwaitingApplicationIntents(opts?: {
  orgId?: string;
  limit?: number;
}): Promise<ApplicationIntentOpsRow[]> {
  return readApplicationIntentOps({
    orgId: opts?.orgId,
    limit: opts?.limit,
    filter: and(
      isNull(suggestionApplicationOutbox.deadLetteredAt),
      or(
        eq(suggestionApplicationOutbox.status, "pending"),
        eq(suggestionApplicationOutbox.status, "delivering"),
      ),
    ),
    order: asc(suggestionApplicationOutbox.createdAt),
  });
}

/** The column is jsonb; bytes that are not a string array name NO accepted ids
 * rather than being coerced. */
function countAcceptedIds(acceptedIds: unknown): number {
  return Array.isArray(acceptedIds)
    ? acceptedIds.filter((v) => typeof v === "string").length
    : 0;
}

async function readApplicationIntentOps(args: {
  orgId?: string;
  limit?: number;
  filter: ReturnType<typeof isNotNull> | ReturnType<typeof and>;
  order: ReturnType<typeof desc>;
}): Promise<ApplicationIntentOpsRow[]> {
  const limit = Math.max(1, Math.min(args.limit ?? 100, 500));
  const where = args.orgId
    ? and(args.filter, eq(artifactReviewGates.orgId, args.orgId))
    : args.filter;
  const rows = await db
    .select({ row: suggestionApplicationOutbox, orgId: artifactReviewGates.orgId })
    .from(suggestionApplicationOutbox)
    .leftJoin(artifactReviewGates, eq(artifactReviewGates.id, suggestionApplicationOutbox.gateId))
    .where(where)
    .orderBy(args.order)
    .limit(limit);
  if (rows.length === 0) return [];

  // The APPLIED count is read from the ledger, not from the intent: the intent
  // knows what was accepted, the ledger knows what actually landed, and the gap
  // between them is the number an operator needs.
  const gateIds = rows.map((r) => r.row.gateId);
  const applied = await db
    .select({
      gateId: suggestionDecisionLedger.gateId,
      count: sql<number>`count(*)::int`,
    })
    .from(suggestionDecisionLedger)
    .where(
      and(
        inArray(suggestionDecisionLedger.gateId, gateIds),
        eq(suggestionDecisionLedger.decision, "applied"),
        isNotNull(suggestionDecisionLedger.appliedAt),
      ),
    )
    .groupBy(suggestionDecisionLedger.gateId);
  const appliedByGate = new Map(applied.map((a) => [a.gateId, a.count]));

  return rows.map(({ row: r, orgId }) => ({
    gateId: r.gateId,
    runId: r.runId,
    reviewTaskId: r.reviewTaskId,
    acceptedCount: countAcceptedIds(r.acceptedIds),
    appliedCount: appliedByGate.get(r.gateId) ?? 0,
    attempts: r.attempts,
    maxAttempts: r.maxAttempts,
    lastError: r.lastError,
    deadLetteredAt: r.deadLetteredAt,
    createdAt: r.createdAt,
    orgId: orgId ?? null,
  }));
}

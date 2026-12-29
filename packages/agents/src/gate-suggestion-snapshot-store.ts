import "server-only";

// ---------------------------------------------------------------------------
// gate-suggestion-snapshot-store (cinatra#2570, epic #2564 S6a).
//
// The READER of `gate_suggestion_snapshots`. Nothing writes the table: no review
// gate is given a suggestion (cinatra#7512).
//
// HASH-BOUND. A stored payload is verified against its own hash before it is
// returned, so a row edited underneath the store reads as absent rather than as
// a different surfaced set.
// ---------------------------------------------------------------------------

import { eq } from "drizzle-orm";

import { db } from "./db";
import { gateSuggestionSnapshots } from "./schema";
import {
  verifyGateSuggestionSnapshotPayload,
  type GateSuggestionSnapshotPayload,
} from "@/lib/lifecycle/lifecycle-suggestion-producer";

/** The single gate-bound snapshot, hash-verified. `null` for a gate with none —
 * and for a row whose stored payload does not verify (a moved row reads as
 * absent, never as a different surfaced set). */
export async function readVerifiedSuggestionSnapshotForGate(
  gateId: string,
): Promise<{ id: string; payload: GateSuggestionSnapshotPayload; createdAt: Date } | null> {
  const rows = await db
    .select()
    .from(gateSuggestionSnapshots)
    .where(eq(gateSuggestionSnapshots.gateId, gateId))
    .orderBy(gateSuggestionSnapshots.createdAt)
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  const payload = verifyGateSuggestionSnapshotPayload(row.payload);
  if (!payload) return null;
  return { id: row.id, payload, createdAt: row.createdAt };
}

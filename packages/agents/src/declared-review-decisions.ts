import "server-only";

// ---------------------------------------------------------------------------
// cinatra#6846 — what a person decided on EACH artifact of a declared review step.
//
// A step that names several artifacts opens one review per artifact, and each
// Continue stores an answer that names only its own artifact. The resume worker
// sends one of those answers, so it adds this reading to it (`review.artifacts`).
// It is read from the SETTLED reviews, never from the answer that happens to be
// sent, so it is the same whatever the order and the speed of the decisions.
// ---------------------------------------------------------------------------

import { eq } from "drizzle-orm";

import { baseReviewTaskId, pinnedReviewAnswerOrder, reviewTargetKey } from "@/lib/artifacts/artifact-review-target";
import type { ReviewedArtifact } from "@/lib/artifacts/artifact-review-rejection";
import { readRegenerateNote } from "@/lib/lifecycle/lifecycle-policy";
import { db } from "./db";
import { artifactReviewGates } from "./schema";
import { listReviewGatesForRun, readResumeIntent } from "./artifact-review-gate-store";
import { personApproved } from "./declared-review-pause";
import { readRepairLineage } from "./lifecycle-repair-store";

type SettledGate = {
  id: string; reviewTaskId: string; status: string; disposition: string | null; fingerprint: string | null; resolvedBy: string | null;
};
type Target = { artifactId: string; representationRevisionId: string };

/** The place of a leg in the order the step named its artifacts: 1, then `#2`, `#3`, ... */
function legNumber(reviewTaskId: string): number {
  const base = baseReviewTaskId(reviewTaskId);
  return base === reviewTaskId ? 1 : Number(reviewTaskId.slice(base.length + 1));
}

/**
 * The note a person sent with the decision on `gate`, from the answer that decision
 * stored. A row on a gate can also carry the answer of ANOTHER review of the step (a
 * carrier, `carryDeclaredReviewDecision`); that answer names the other review, and its
 * note is never read as this one's.
 */
async function noteOfDecision(gate: SettledGate): Promise<string | null> {
  const intent = await readResumeIntent(gate.id);
  if (!intent) return null;
  try {
    const answer = JSON.parse(intent.responseText) as { review?: { reviewTaskId?: unknown; comment?: unknown } } | null;
    if (answer?.review?.reviewTaskId !== gate.reviewTaskId) return null;
    const comment = answer?.review?.comment;
    return typeof comment === "string" && comment.trim().length > 0 ? comment : null;
  } catch {
    return null;
  }
}

/** "approved" is the publish check's own rule: a person continued with it (`personApproved`). */
async function decidedOn(gate: SettledGate, target: Target): Promise<ReviewedArtifact> {
  return {
    artifactId: target.artifactId,
    representationRevisionId: target.representationRevisionId,
    decision: personApproved(gate) ? "approved" : "not_approved",
    comment: await noteOfDecision(gate),
  };
}

/** The decision on what one leg reviewed: one entry, unless the leg is from before one review per artifact. */
async function decidedOnLeg(leg: Awaited<ReturnType<typeof listReviewGatesForRun>>[number]): Promise<ReviewedArtifact[]> {
  const reviewed: ReviewedArtifact[] = [];
  if (leg.disposition !== "changes_requested") {
    for (const target of leg.pinnedTargets) reviewed.push(await decidedOn(leg, target));
    return reviewed;
  }
  const last = (await readRepairLineage(leg.id)).at(-1);
  if (!last) throw new Error(`review gate ${leg.id} was settled as changes requested but has no repair`);
  for (const target of leg.pinnedTargets) {
    if (target.artifactId !== last.baseArtifactId) {
      // A review from before one review per artifact: the request named another of its artifacts.
      reviewed.push({
        artifactId: target.artifactId, representationRevisionId: target.representationRevisionId,
        decision: "not_approved", comment: null,
      });
    } else if (last.status === "repaired" && last.successorGateId) {
      const [successor] = await db.select().from(artifactReviewGates)
        .where(eq(artifactReviewGates.id, last.successorGateId)).limit(1);
      if (!successor) throw new Error(`successor review gate ${last.successorGateId} not found`);
      for (const remade of successor.pinnedTargets as Target[]) reviewed.push(await decidedOn(successor, remade));
    } else {
      reviewed.push({
        artifactId: last.baseArtifactId,
        representationRevisionId: last.baseRepresentationRevisionId,
        decision: "not_approved",
        comment: readRegenerateNote(last.findings),
      });
    }
  }
  return reviewed;
}

/**
 * The decision on each artifact of the review step `reviewTaskId` belongs to, in the
 * order the step named them. The caller has read the step as settled: every leg is
 * decided and no remake is open. A leg settled with a change request is read at the
 * end of its repair lineage: the revision a person continued with when the work was
 * made again, else the revision last reviewed, not approved, with the person's note.
 * Of the request's findings only the note is read (`readRegenerateNote`): a picture's
 * prompt is recorded beside it for the step that makes the picture, not for the flow.
 *
 * An artifact whose review was waived while the step reviewed others has no leg. The
 * step's gates recorded the whole order of the answer when they opened (`answerOrder`),
 * so that one list is walked: a waived artifact is stated as waived, every other one
 * as its leg was decided.
 */
export async function readReviewedArtifacts(input: {
  runId: string; reviewTaskId: string;
}): Promise<ReviewedArtifact[]> {
  const base = baseReviewTaskId(input.reviewTaskId);
  const legs = (await listReviewGatesForRun(input.runId))
    .filter((gate) => baseReviewTaskId(gate.reviewTaskId) === base)
    .sort((a, b) => legNumber(a.reviewTaskId) - legNumber(b.reviewTaskId));
  const order = pinnedReviewAnswerOrder(legs[0]?.pinnedTargets);
  const reviewed: ReviewedArtifact[] = [];
  if (!order) {
    for (const leg of legs) reviewed.push(...(await decidedOnLeg(leg)));
    return reviewed;
  }
  for (const { waived, ...target } of order) {
    if (waived) {
      reviewed.push({ ...target, decision: "waived", comment: null });
      continue;
    }
    const leg = legs.find((candidate) => reviewTargetKey(candidate.pinnedTargets[0]) === reviewTargetKey(target));
    if (!leg) throw new Error(`review step ${base} has no review of artifact ${target.artifactId}`);
    reviewed.push(...(await decidedOnLeg(leg)));
  }
  return reviewed;
}

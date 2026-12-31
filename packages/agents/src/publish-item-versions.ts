import "server-only";

// ---------------------------------------------------------------------------
// WHICH REVISION A PUBLISH CARD SHOWS OF EACH ITEM (cinatra#7468). A revision a person saved after the review is shown,
// and can be allowed, only where the step really sends it: the tools the step may call state in their own registration
// that the host reads the text they send from the released revision (`outward.bind.revisionText`). For every other step
// the card stays at the recorded revisions, so no card offers an Allow that the call would refuse.
// ---------------------------------------------------------------------------

import type { PrimitiveActorContext } from "@cinatra-ai/mcp-client";

import type { ActorRoleHints } from "./auth-policy";
import { publishRowTargets } from "./declared-review-pause";
import { publishRowKind, type PublishItemVersions } from "./publish-decision-card";
import { readPublishItemVersions, readRunBoundGraph, type PublishDecisionRow } from "./publish-decision-store";

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * True only when the publishing step `nodeId` of the run's bound graph is one step that names its tools, at least one
 * of them sends the text of the released revision, and every other one only reads. The tools are read from the
 * registrations that serve this run; none is named here. Anything that cannot be read is false.
 */
export async function publishStepSendsReleasedText(runId: string, nodeId: string): Promise<boolean> {
  try {
    const source = await readRunBoundGraph(runId);
    if (source === null) return false;
    const document: unknown = JSON.parse(source);
    const components = isObject(document) ? document.$referenced_components : null;
    const node = isObject(components) && Object.hasOwn(components, nodeId) ? components[nodeId] : null;
    // A node that holds steps of its own, or that calls another agent, is not read here.
    if (!isObject(node) || node.component_type !== "ApiNode" || typeof node.id !== "string") return false;
    const { findPublishingAncestor } = await import("./validate-oas-runtime-invariants");
    const holder = findPublishingAncestor(document, node.id);
    if (holder.kind !== "resolved" || holder.nodeId !== nodeId) return false;
    const { readTrustedStepToolDeclaration } = await import("./agent-run-serde");
    const step = readTrustedStepToolDeclaration(source, node.id);
    if (step.kind !== "declared") return false;
    const { readRunToolStatements } = await import("@/lib/extension-self-mcp");
    let sends = false;
    for (const tool of step.tools) {
      const stated = await readRunToolStatements(tool, runId);
      if (stated === null) return false;
      if (typeof stated.declaredOutward?.bind?.revisionText === "string") sends = true;
      else if (!stated.onlyReads) return false;
    }
    return sends;
  } catch {
    return false;
  }
}

type ShownDecision = Pick<PublishDecisionRow, "runId" | "nodeId" | "status" | "declaredRows" | "surfacedValues" | "releasedItems">;

/** The revisions the card of this decision shows its items at: see readPublishItemVersions and the rule above. */
export async function readShownItemVersions(
  orgId: string,
  decision: ShownDecision,
): Promise<PublishItemVersions> {
  const versions = await readPublishItemVersions(orgId, decision);
  // An answered card stands at what its release recorded.
  if (decision.status !== "parked" || Object.keys(versions).length === 0) return versions;
  return (await publishStepSendsReleasedText(decision.runId, decision.nodeId)) ? versions : {};
}

/**
 * The same, for the card of one reader: the card moves only when this reader may open every item on it, as an Allow
 * needs. A waiting card asks for the live items, so it never moves to a deleted one; an answered card may name an item
 * that was deleted since. Else the card stays at its recorded revisions, also when the reader's organization is not the
 * run's or an item cannot be read. The card's references are built from this answer.
 */
export async function readShownItemVersionsFor(
  orgId: string,
  decision: ShownDecision,
  who: { actor: PrimitiveActorContext; roleHints: ActorRoleHints; orgId?: string },
): Promise<PublishItemVersions> {
  try {
    if ((who.orgId ?? who.roleHints.actorOrganizationId) !== orgId) return {};
    const versions = await readShownItemVersions(orgId, decision);
    if (Object.keys(versions).length === 0) return versions;
    const [{ readArtifactForDetail, readArtifactForSettledReview }, { buildActorContextFromPrimitive }] = await Promise.all([
      import("@/lib/artifacts/artifact-service"),
      import("@/lib/authz/build-actor-context"),
    ]);
    const actor = buildActorContextFromPrimitive(who.actor, orgId, who.roleHints);
    const open = decision.status === "parked" ? readArtifactForDetail : readArtifactForSettledReview;
    const items = (decision.declaredRows ?? []).flatMap((row) => {
      const targets = publishRowKind(row) === "artifacts" ? publishRowTargets(decision.surfacedValues, row.input) : undefined;
      return targets?.ok ? targets.targets : [];
    });
    const ids = [...new Set(items.map((item) => item.artifactId))];
    return ids.every((artifactId) => open({ artifactId, orgId, actor }).kind === "ok") ? versions : {};
  } catch {
    return {};
  }
}

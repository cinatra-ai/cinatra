import "server-only";

// ---------------------------------------------------------------------------
// WHICH REVISION A PUBLISH CARD SHOWS OF EACH ITEM (cinatra#7468). A revision a person saved after the review is shown,
// and can be allowed, only where the step really sends it: the tools the step may call state in their own registration
// that the host reads the text they send from the released revision (`outward.bind.revisionText`). For every other step
// the card stays at the recorded revisions. The same holds for a card whose items the call would refuse for another reason
// (an item listed twice, a missing value, a text that cannot be sent): no corrected card offers an Allow that the call
// would refuse for a reason that can be read before the click. One refusal does not hold a card back, corrected or not: an
// item already sent before a person retried the run (cinatra#7272). Its call is refused for that item alone and the step
// goes on, so the card's other items can still be sent.
// Covered are cards with exactly one items row (readPublishItemVersions) and runs that are served the default version of
// every extension whose tool the step names (readRunToolStatements). Every other card stays as one whole at its recorded revisions.
// ---------------------------------------------------------------------------

import type { PrimitiveActorContext } from "@cinatra-ai/mcp-client";
import type { PlannedOutwardDeclaration } from "@cinatra-ai/mcp-server/capability-plan";

import type { ActorRoleHints } from "./auth-policy";
import { publishRowTargets } from "./declared-review-pause";
import { publishRevisionAt, publishRowKind, type PublishItemVersions } from "./publish-decision-card";
import { readPublishItemVersions, readRunBoundGraph, type PublishDecisionRow } from "./publish-decision-store";

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * What the sending tools of the publishing step `nodeId` of the run's bound graph declare: the step is one step that
 * names its tools, at least one of them sends the text of the released revision, and every other one only reads. Empty
 * for every other step, and for one that cannot be read. The tools are read from the registrations that serve this
 * run; none is named here.
 */
async function readReleasedTextSends(runId: string, nodeId: string): Promise<PlannedOutwardDeclaration[]> {
  try {
    const source = await readRunBoundGraph(runId);
    if (source === null) return [];
    const document: unknown = JSON.parse(source);
    const components = isObject(document) ? document.$referenced_components : null;
    const node = isObject(components) && Object.hasOwn(components, nodeId) ? components[nodeId] : null;
    // A node that holds steps of its own, or that calls another agent, is not read here.
    if (!isObject(node) || node.component_type !== "ApiNode" || typeof node.id !== "string") return [];
    // The call's own reading of the step whose decision it needs; it throws for a step no call is served for.
    const { readDecisionNode } = await import("./run-action-decision-consumption");
    if (readDecisionNode(source, node.id) !== nodeId) return [];
    const { readTrustedStepToolDeclaration } = await import("./agent-run-serde");
    const step = readTrustedStepToolDeclaration(source, node.id);
    if (step.kind !== "declared") return [];
    const { readRunToolStatements } = await import("@/lib/extension-self-mcp");
    const sends: PlannedOutwardDeclaration[] = [];
    for (const tool of step.tools) {
      const stated = await readRunToolStatements(tool, runId);
      if (stated === null) return [];
      const outward = stated.declaredOutward;
      if (outward && typeof outward.bind?.revisionText === "string") sends.push(outward);
      else if (!stated.onlyReads) return [];
    }
    return sends;
  } catch {
    return [];
  }
}

type ShownDecision = Pick<PublishDecisionRow, "orgId" | "runId" | "nodeId" | "status" | "declaredRows" | "surfacedValues" | "releasedItems">;

/** The items the decision's artifacts rows record, row by row. */
const recordedItems = (decision: ShownDecision) => (decision.declaredRows ?? []).flatMap((row) => {
  const targets = publishRowKind(row) === "artifacts" ? publishRowTargets(decision.surfacedValues, row.input) : undefined;
  return targets?.ok ? targets.targets : [];
});

/**
 * The revisions the card of this decision shows its items at (readPublishItemVersions). A waiting card moves only when
 * the step's call would go through for every item on it, each at the revision shown: every sending tool of the step is
 * asked with the checks its call runs (boundRunCallCanBeFilled). Else it stays at the recorded revisions.
 */
export async function readShownItemVersions(
  orgId: string,
  decision: ShownDecision,
): Promise<PublishItemVersions> {
  const versions = await readPublishItemVersions(orgId, decision);
  // An answered card stands at what its release recorded.
  if (decision.status !== "parked" || Object.keys(versions).length === 0) return versions;
  // The call is refused under a decision that names no organization, or another one.
  if (decision.orgId !== orgId) return {};
  const sends = await readReleasedTextSends(decision.runId, decision.nodeId);
  if (sends.length === 0) return {};
  const { boundRunCallCanBeFilled } = await import("@/lib/extension-host-context");
  for (const subject of recordedItems(decision)) {
    const textRevision = publishRevisionAt(subject.representationRevisionId, versions);
    for (const outward of sends) {
      if (!(await boundRunCallCanBeFilled({ orgId, outward, decision, subject, textRevision }))) return {};
    }
  }
  return versions;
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
    const ids = [...new Set(recordedItems(decision).map((item) => item.artifactId))];
    return ids.every((artifactId) => open({ artifactId, orgId, actor }).kind === "ok") ? versions : {};
  } catch {
    return {};
  }
}

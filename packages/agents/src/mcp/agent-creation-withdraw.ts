import "server-only";

import { z } from "zod";
import {
  readAgentCreationRequestById,
  withdrawAgentCreationRequestCas,
  type AgentCreationRequestRow,
} from "@/lib/agent-creation-requests-store";
import { logAuditEventStrict } from "@/lib/authz/audit";
import { resolveAgentPublishConfig } from "./agent-source-paths";
import { withProposalBuildQueue } from "./agent-creation-request-handlers";

// ---------------------------------------------------------------------------
// cinatra#6427 — agent_creation_request_withdraw: the author takes their own
// open proposal back.
//
// Only the author, only while the proposal waits for a decision (`proposed`).
// Another member, an administrator included, cannot withdraw it: an
// administrator decides on it instead (approve or reject).
//
// What a withdrawal changes:
//   - The row moves to `withdrawn` (final). It no longer holds a slot of the
//     open-proposal limits, which count `proposed` rows; the review runs it
//     already used stay counted, because they ran.
//   - It cannot be approved: the decide CAS needs `proposed`.
//   - Its published proposed version is no longer offered. The version never
//     carried the approval's record (only an approval writes it), so the
//     listing over the instance's own registry does not show it and every
//     install road (the install pipeline, an update, a dependency range)
//     refuses it, as for a rejected proposal; a withdrawn row can no longer
//     reach an approval that would write the record. In addition the registry's
//     `proposed` dist-tag is removed when it still names this version, so no
//     name points at it. A proposal is never installed before its approval, so
//     there is no install of it to remove.
//
// Races with a build of the same package: the tag removal runs in the proposal
// build queue, so no build of this process writes the registry between its read
// and its write; and a build that wrote its version after the withdrawal (it
// records the version before its registry write) reads the row after that write
// and takes its own tag back (`buildProposalPackage`), whichever process ran it.
// ---------------------------------------------------------------------------

const WithdrawInput = z.object({ id: z.string().min(1) });

type ActorEnvelope = {
  userId?: string;
  orgId?: string | null;
  organizationId?: string | null;
};
type PrimitiveReq = { primitiveName: string; input: Record<string, unknown>; actor: ActorEnvelope; mode: string };

/** The dist-tag a proposal is published under (the proposal build's tag). */
const PROPOSAL_DIST_TAG = "proposed";

type ProposalVersion = { packageName: string; packageVersion: string };

/** The version the row's proposal was published as, or null. */
function proposalVersionOf(row: AgentCreationRequestRow): ProposalVersion | null {
  const p = row.publishResult as { stage?: unknown; packageName?: unknown; packageVersion?: unknown } | null;
  if (!p || p.stage !== "proposal") return null;
  if (typeof p.packageName !== "string" || typeof p.packageVersion !== "string") return null;
  return { packageName: p.packageName, packageVersion: p.packageVersion };
}

/**
 * Remove the registry's `proposed` dist-tag when it names this version. Another
 * proposal of the same package may hold the tag by now; then it stays. Answers
 * whether the tag was removed; a registry that cannot be read or written is
 * answered with its reason and changes nothing else (the version still has no
 * record, so it is not offered either way).
 */
export async function untagProposalVersion(version: ProposalVersion): Promise<{ untagged: boolean; error?: string }> {
  const resolved = await resolveAgentPublishConfig("private");
  if ("error" in resolved) return { untagged: false, error: resolved.error };
  try {
    const { getRegistryPackument, removeRegistryDistTag } = await import("../verdaccio/client");
    const packument = (await getRegistryPackument(version.packageName, resolved.config)) as
      | { "dist-tags"?: Record<string, unknown> }
      | null;
    if (packument?.["dist-tags"]?.[PROPOSAL_DIST_TAG] !== version.packageVersion) return { untagged: false };
    await removeRegistryDistTag({ packageName: version.packageName, tag: PROPOSAL_DIST_TAG }, resolved.config);
    return { untagged: true };
  } catch (err) {
    return { untagged: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function handleAgentCreationRequestWithdraw(req: PrimitiveReq): Promise<unknown> {
  const input = WithdrawInput.parse(req.input);
  const userId = req.actor.userId;
  if (!userId) throw new Error("authenticated user required");
  const orgId = req.actor.orgId ?? req.actor.organizationId ?? null;
  if (!orgId) throw new Error("active organization required");

  const cur = readAgentCreationRequestById(input.id, orgId);
  if (!cur) return { error: `agent_creation_request '${input.id}' not found`, code: "not_found" };
  if (cur.authorId !== userId) {
    return {
      error:
        "Only the author of a proposal can withdraw it. An administrator decides on an open proposal instead " +
        "(approve or reject).",
      code: "not_the_author",
    };
  }
  if (cur.status !== "proposed") {
    return {
      error: `This proposal is '${cur.status}', not waiting for a decision, so it cannot be withdrawn.`,
      code: "not_open",
    };
  }
  const after = withdrawAgentCreationRequestCas({ id: cur.id, orgId, authorId: userId });
  if (!after) {
    // A decision landed first.
    const now = readAgentCreationRequestById(cur.id, orgId);
    return {
      error: `This proposal is '${now?.status ?? "gone"}' now, not waiting for a decision, so it was not withdrawn.`,
      code: "not_open",
    };
  }

  const version = proposalVersionOf(after);
  const tag = version ? await withProposalBuildQueue(() => untagProposalVersion(version)) : null;
  if (tag?.error) {
    console.warn(
      `[agent_creation_request_withdraw] ${version!.packageName}@${version!.packageVersion}: the '${PROPOSAL_DIST_TAG}' dist-tag was not removed:`,
      tag.error,
    );
  }

  await logAuditEventStrict({
    organizationId: orgId,
    actorPrincipalId: userId,
    actorPrincipalType: "human",
    authSource: "ui",
    resourceType: "agent_creation_request",
    resourceId: cur.id,
    operation: "withdraw",
    decision: "allowed",
    metadata: {
      snapshotHash: cur.snapshotHash,
      packageName: cur.packageName,
      ...(version ? { proposalVersion: version.packageVersion, proposalTagRemoved: tag?.untagged === true } : {}),
    },
  });

  const payload = {
    request: after,
    ...(version
      ? { proposalVersion: { ...version, offered: false, proposedTagRemoved: tag?.untagged === true } }
      : {}),
  };
  return { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload };
}

import "server-only";

import { z } from "zod";
import {
  createAgentCreationRequest,
  readAgentCreationRequestById,
  listAgentCreationRequests,
  editRejectedRequest,
  decideAgentCreationRequestCas,
  withdrawAgentCreationRequestCas,
  markAgentCreationRequestPublished,
  markAgentCreationRequestNotificationSent,
  recordAgentCreationRequestProposalPackage,
  computeSnapshotHash,
  AgentCreationRequestNotFoundError,
  StaleProposalError,
  InvalidStateTransitionError,
  type AgentCreationRequestSnapshot,
  type AgentCreationRequestRow,
  type AgentCreationRequestNotificationState,
} from "@/lib/agent-creation-requests-store";
import {
  compareAndSwapMetadataValueFromDatabase,
  readConnectorConfigFromDatabase,
  readMetadataValueFromDatabase,
  readRawMetadataStringFromDatabase,
  writeMetadataValueIfAbsentToDatabase,
  writeMetadataValueToDatabase,
} from "@/lib/database";
import { countOtherPlatformAdmins, readUserIsPlatformAdmin } from "@/lib/better-auth-db";
import { logAuditEventStrict } from "@/lib/authz/audit";
import {
  AgentApprovalAccessTargetSchema,
  type AgentApprovalAccessDecision,
  type AgentApprovalAccessTarget,
} from "../auth-policy-types";
import { reviewApprovalRefusal, reviewFilingRefusal } from "../review-merge";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import semver from "semver";
import {
  normalizeCinatraBlockForKind,
  originScopeOfPublishedAgent,
  resolveAgentPublishConfig,
  resolveInstanceVendorSegment,
  stripLegacyOasCinatraKeys,
} from "./agent-source-paths";
import {
  copiesChangedSinceReview,
  installedAgentFlowReader,
  isEmbeddedCopy,
  placeInstalledAgentCopies,
  type PlacementRefusal,
} from "../embedded-agent-copy";
import {
  chatAgentUpdateOf,
  installTargetRefusal,
  isNewerVersion,
  readInstalledChatAgent,
  recordedUpdateOf,
  type RecordedUpdate,
} from "./agent-creation-update";

// ---------------------------------------------------------------------------
// Agent-Creation Approval Workflow — MCP primitive handlers.
//
// The proposal path builds the package in a private temporary folder and
// publishes it to the local registry WITHOUT installing it (cinatra#6332); it
// never calls the agent_source_* tools (an approval writes the source tree,
// under the approving administrator), and the proposal queues at 'proposed'
// for admin review. For a platform_admin author the propose handler
// additionally fires the documented "instant grant" (issue #382): it
// auto-approves + publishes the freshly-created proposal under the admin actor
// via the SAME gated approve→publish pipeline the admin-only decide path uses
// (only platform_admin reaches that branch). All five primitives below are
// exposed to non-admin chat actors EXCEPT `agent_creation_request_decide`,
// which is admin-only at the handler boundary AND not on the delegated-chat
// allowlist.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// cinatra#6316 — an agent package carries no skill (the separation rule of
// #2086 / #2089; the install pipeline refuses an agent that ships a SKILL.md).
// The instruction text a proposal may still carry (`skillMd`) is the agent's
// own instruction: it goes into the flow, into the `system_prompt` of its one
// model step (the flow's single `Agent` component), as first-party agents
// carry theirs. When that place is not unambiguous (no model step, or more than
// one), the text is refused: knowledge belongs in its own skill package.
// ---------------------------------------------------------------------------
export const SKILL_TEXT_UNPLACEABLE = "skill_text_unplaceable" as const;

/** The body of a SKILL.md-style text: a leading YAML frontmatter block is not
 *  instruction text and is dropped. Blank, or the publish path's historical
 *  `# SKILL` placeholder, means there is nothing to place. */
function instructionBodyOf(skillText: string | null | undefined): string {
  let text = (skillText ?? "").replace(/\r\n/g, "\n");
  if (text.startsWith("---\n")) {
    const end = text.indexOf("\n---", 4);
    if (end !== -1) {
      const after = text.indexOf("\n", end + 4);
      text = after === -1 ? "" : text.slice(after + 1);
    }
  }
  const body = text.trim();
  return body === "# SKILL" ? "" : body;
}

// The model steps of the agent's OWN steps: a copy of an installed agent's
// steps (cinatra#6408) carries that agent's instructions, not this one's.
function collectAgentComponents(node: unknown, out: Record<string, unknown>[], root = true): void {
  if (Array.isArray(node)) {
    for (const item of node) collectAgentComponents(item, out, false);
    return;
  }
  if (!node || typeof node !== "object") return;
  if (!root && isEmbeddedCopy(node)) return;
  const record = node as Record<string, unknown>;
  if (record.component_type === "Agent") out.push(record);
  for (const value of Object.values(record)) collectAgentComponents(value, out, false);
}

/**
 * Place a proposal's instruction text into its flow. Returns the flow to write
 * (a copy; the stored snapshot is never changed) or a refusal. Deterministic:
 * exactly one `Agent` component, whose `system_prompt` (if present) is a string,
 * gets the text appended after a blank line.
 */
export function placeSkillTextIntoFlow(
  oas: unknown,
  skillText: string | null | undefined,
): { ok: true; oas: unknown; placed: boolean } | { ok: false; code: typeof SKILL_TEXT_UNPLACEABLE; error: string } {
  const body = instructionBodyOf(skillText);
  if (!body) return { ok: true, oas, placed: false };
  const copy = structuredClone(oas);
  const agents: Record<string, unknown>[] = [];
  collectAgentComponents(copy, agents);
  const target = agents.length === 1 ? agents[0]! : null;
  if (!target || (target.system_prompt !== undefined && typeof target.system_prompt !== "string")) {
    return {
      ok: false,
      code: SKILL_TEXT_UNPLACEABLE,
      error:
        "An agent package carries no SKILL.md, so the proposal's skill text (skillMd) has to become the " +
        "instructions of the agent's model step in its flow. That place is not unambiguous here: the flow " +
        `has ${agents.length === 0 ? "no model step (Agent component)" : `${agents.length} model steps (Agent components)`}. ` +
        "Put the agent's instructions into its model step's system_prompt in the flow and send no skillMd; " +
        "knowledge the agent needs belongs in its own skill package, declared as a dependency.",
    };
  }
  const existing = typeof target.system_prompt === "string" ? target.system_prompt.trimEnd() : "";
  target.system_prompt = existing ? `${existing}\n\n${body}` : body;
  return { ok: true, oas: copy, placed: true };
}

const SnapshotSchema = z.object({
  oas: z.unknown(),
  packageJson: z.unknown(),
  skillMd: z.string().nullable().optional(),
});

const ProposeInput = z.object({
  packageSlug: z.string().min(1),
  packageName: z.string().min(1),
  packageVersion: z.string().min(1),
  oas: z.unknown(),
  packageJson: z.unknown(),
  skillMd: z.string().nullable().optional(),
  // cinatra#6315 — who can access the agent when an administrator's proposal
  // from a client other than the chat is published at once; the same target the
  // approval decision takes. Without it that proposal waits at `proposed` for
  // the approval screen. A proposal that queues anyway gets its access there.
  accessTarget: AgentApprovalAccessTargetSchema.optional(),
});

const EditInput = z.object({
  id: z.string().min(1),
  packageVersion: z.string().min(1).optional(),
  oas: z.unknown().optional(),
  packageJson: z.unknown().optional(),
  skillMd: z.string().nullable().optional(),
});

const ListInput = z.object({
  status: z.enum(["draft", "proposed", "approved", "rejected", "published", "withdrawn", "all"]).optional(),
  authorId: z.string().min(1).optional(),
});

const GetInput = z.object({ id: z.string().min(1) });

const DecideInput = z.object({
  id: z.string().min(1),
  decision: z.enum(["approve", "reject"]),
  reason: z.string().optional(),
  expectedSnapshotHash: z.string().min(1),
  // Who can access the agent once approved+published (cinatra#1327). REQUIRED
  // for an approve (enforced in handleAgentCreationRequestDecide, fail-closed —
  // a publish is unreachable without it); ignored for a reject. Optional in the
  // schema so a reject need not carry it.
  accessTarget: AgentApprovalAccessTargetSchema.optional(),
});

type ActorEnvelope = {
  actorType: string;
  source: string;
  userId?: string;
  platformRole?: string;
  /** True only for delegated-CHAT MCP traffic (set in buildActorFromMcpContext
   *  from the request context). Used to withhold admin instant-publish from the
   *  chat-authoring surface — see the propose handler (cinatra#538). */
  delegatedRestricted?: boolean;
};
type PrimitiveReq<T = Record<string, unknown>> = {
  primitiveName: string;
  input: T;
  actor: ActorEnvelope;
  mode: string;
};

function actorUserIdOrThrow(actor: ActorEnvelope): string {
  if (!actor.userId) throw new Error("authenticated user required");
  return actor.userId;
}

function actorOrgIdOrThrow(
  actor: ActorEnvelope & { orgId?: string | null; organizationId?: string | null },
): string {
  // The MCP registry stamps `orgId`; UI server-actions may stamp
  // `organizationId`. Accept both keys so the handler is callable from
  // either surface (the registry path is the chat reachability fix).
  const orgId = actor.orgId ?? actor.organizationId ?? null;
  if (!orgId) throw new Error("active organization required");
  return orgId;
}

function isPlatformAdminActor(actor: ActorEnvelope): boolean {
  return actor.platformRole === "platform_admin";
}

function toEnvelope(
  result: AgentCreationRequestRow | AgentCreationRequestRow[] | null,
  meta?: Record<string, unknown>,
) {
  const payload = result === null ? { request: null, ...meta } : Array.isArray(result)
    ? { requests: result, ...meta }
    : { request: result, ...meta };
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload as Record<string, unknown>,
  };
}

// ---------------------------------------------------------------------------
// agent_creation_request_propose — chat authoring entry point.
// Captures the proposal snapshot + runs the existing agent_creation_review,
// creating an agent_creation_request row at status 'proposed'.
//
// For a NON-admin author the row is returned as-is (queues for admin review).
// For a platform_admin author outside the chat that states the access
// (`accessTarget`), the documented "instant grant" fires (issue #382,
// cinatra#6315): the proposal is immediately auto-approved + published under the
// admin actor via the SAME gated approve→publish pipeline the reviewer decide
// path uses, and the stated access is written. Without an access it queues.
// Every proposal is built and published (not installed) to the local registry
// (cinatra#6332); only an approval installs, the admin instant grant included.
// ---------------------------------------------------------------------------
export async function handleAgentCreationRequestPropose(
  req: PrimitiveReq,
): Promise<unknown> {
  const input = ProposeInput.parse(req.input);
  const userId = actorUserIdOrThrow(req.actor);
  const orgId = actorOrgIdOrThrow(req.actor as ActorEnvelope & { organizationId?: string });

  const snapshot: AgentCreationRequestSnapshot = {
    oas: input.oas as Record<string, unknown>,
    packageJson: input.packageJson as Record<string, unknown>,
    skillMd: input.skillMd ?? null,
  };
  // cinatra#6407 — every agent the proposal names is installed here and approved.
  const namedRefusal = await refuseUnavailableNamedAgents({
    ...snapshot, orgId, stage: "proposal", viewer: { userId, admin: isPlatformAdminActor(req.actor) },
  });
  if (namedRefusal) return namedRefusal;
  // cinatra#6408 — the host places the steps of each installed agent the flow
  // uses, from the installed package at its installed version.
  const copies = await placeInstalledAgentCopies(snapshot.oas, installedAgentFlowReader(orgId));
  if (!copies.ok) return placementRefusalOf(copies);
  snapshot.oas = copies.oas as Record<string, unknown>;
  // The agents the placed steps name are asked the same question: each must be
  // installed here and approved.
  const placedNamed = copies.placed.length === 0 ? null : await refuseUnavailableNamedAgents({
    ...snapshot, orgId, stage: "proposal", viewer: { userId, admin: isPlatformAdminActor(req.actor) },
  });
  if (placedNamed) return placedNamed;
  // cinatra#6316 — refused before anything is saved when the skill text has no
  // unambiguous place in the flow.
  const placement = placeSkillTextIntoFlow(snapshot.oas, snapshot.skillMd);
  if (!placement.ok) return { error: placement.error, code: placement.code };
  // cinatra#6318 — the text and the limits, before any model review, build or write.
  const textRefusal = proposalTextRefusal({
    names: [input.packageSlug, input.packageName, input.packageVersion],
    snapshot,
  });
  if (textRefusal) return textRefusal;
  // cinatra#6332 — the version the row shows is the version that is published.
  // A refusal that costs nothing runs before the limit check takes its hold.
  const versionRefusal = proposalVersionRefusal(snapshot.packageJson, input.packageVersion);
  if (versionRefusal) return versionRefusal;
  // cinatra#6315 — an administrator outside the chat publishes at once only
  // with a stated access, checked as the approval decision checks it, before
  // anything is saved. Without one the proposal waits for the approval screen.
  const grantAtOnce = isPlatformAdminActor(req.actor) && req.actor.delegatedRestricted !== true;
  const accessTarget = grantAtOnce ? input.accessTarget : undefined;
  if (accessTarget) {
    const { agentApprovalAccessTargetRefusal } = await import("../agent-approval-access");
    const refusal = await agentApprovalAccessTargetRefusal({ userId, orgId, isAdmin: true, target: accessTarget });
    if (refusal) return { error: refusal.message, code: refusal.code };
  }
  const allowed = checkAgentCreationLimits({ orgId, authorId: userId });
  if ("code" in allowed) return allowed;
  // cinatra#6317 — under the name of an installed chat-created agent, this is a
  // new version of it: only a person who may edit that agent proposes one.
  const update = await chatAgentUpdateOf({ actor: req.actor, orgId, packageSlug: input.packageSlug, version: input.packageVersion });
  if (update && "error" in update) {
    releaseReviewHold(allowed.ticket);
    return update;
  }
  // The proposal records which installed agent it is a new version of; the
  // approval and a retry install it over exactly that agent only.
  if (update) snapshot.updateOf = recordedUpdateOf(update.update);
  const updateMeta = update
    ? { updateOf: { packageName: update.update.packageName, installedVersion: update.update.installedVersion } }
    : {};

  // Early collision feedback (best-effort UX — the hard block runs at publish).
  // Importing readAgentTemplates lazily avoids a circular handlers.ts dep.
  let collisionWarning: string | undefined;
  try {
    const { readAgentTemplates } = await import("../store");
    const templates = update ? { items: [] } : await readAgentTemplates();
    if (templates.items.some((t) => t.packageName === input.packageName)) {
      collisionWarning =
        `An agent_template with packageName '${input.packageName}' already exists. ` +
        `The publish-time check will REJECT this proposal — ` +
        `please choose a different packageName before submitting.`;
    }
  } catch {
    // best-effort only; the hard collision check is in decide().
  }

  // Run the existing agent_creation_review primitive
  // on the proposed OAS + package.json + SKILL.md so admins see blockers /
  // warnings BEFORE deciding. Lazy import the live handler to avoid a circular
  // dep at the type layer.
  let reviewReport: unknown = { collisionWarning };
  try {
    const reviewMod = await import("../agent-creation-review");
    const reviewResult = (await reviewMod.handleAgentCreationReview({
      primitiveName: "agent_creation_review",
      input: {
        // agent_creation_review expects oasJson as a STRING (not a parsed object).
        // The flow as saved: with the copies the host placed (cinatra#6408).
        oasJson: JSON.stringify(snapshot.oas),
        packageJson:
          typeof input.packageJson === "string"
            ? input.packageJson
            : JSON.stringify(input.packageJson),
        ...(input.skillMd ? { skillMd: input.skillMd } : {}),
        packageSlug: input.packageSlug,
      },
      actor: req.actor as Record<string, unknown>,
      mode: "deterministic",
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any, "agent", { readInstalledAgentFlow: installedAgentFlowReader(orgId) })) as Record<string, unknown>;
    reviewReport = { ...reviewResult, ...(collisionWarning ? { collisionWarning } : {}) };
  } catch (err) {
    // Non-fatal — admins can still decide on the proposal; surface the failure.
    reviewReport = {
      ...(collisionWarning ? { collisionWarning } : {}),
      reviewError: err instanceof Error ? err.message : String(err),
    };
  }

  // cinatra#6341 — a blocker of the fixed rule check: nothing is saved, no
  // administrator is asked and nothing is published; the author gets the
  // blockers. Warnings and the review agents' advice still file.
  const blocked = reviewFilingRefusal(reviewReport, "proposal");
  if (blocked) {
    recordBlockedReviewRun(allowed.ticket, { orgId, authorId: userId });
    return { ...blocked };
  }

  const saved = recordReviewRun(allowed.ticket, () => createAgentCreationRequest({
    orgId,
    authorId: userId,
    packageSlug: input.packageSlug,
    packageName: input.packageName,
    packageVersion: input.packageVersion,
    proposalSnapshot: snapshot,
    reviewReport: withReviewRun(reviewReport),
  }));
  // cinatra#6332 — the proposal is published to the local registry now, not
  // installed; a build error is answered here, before an admin decides. (The
  // instant grant below publishes it before its approval is recorded.)
  let row = saved;
  if (!accessTarget) {
    const built = await publishProposalPackage({ request: saved, actor: req.actor, orgId });
    if ("error" in built) {
      return toEnvelope(saved, {
        ...(collisionWarning ? { collisionWarning } : {}),
        ...updateMeta,
        buildError: refusalFor(built, isPlatformAdminActor(req.actor)),
      });
    }
    row = { ...saved, publishResult: built.proposalPackage };
  }

  // Admin "instant grant" (issue #382): a platform_admin outside the chat
  // publishes DIRECTLY, through the SAME gated approve→publish pipeline the
  // reviewer decide path uses (the review report's rule, collision checks,
  // private-scoped publish, strict audit). Only platform_admin — exactly the role
  // agent_creation_request_decide already authorizes — reaches this branch. The
  // reviewer self-approval guard is deliberately NOT applied: it protects the
  // approvals-UI reviewer from rubber-stamping, a different concern from an
  // admin publishing the agent they authored.
  //
  // cinatra#538: withheld for delegated-CHAT callers (the chat model can call
  // propose repeatedly in one turn); from the chat the proposal waits at
  // `proposed` for the approvals UI.
  //
  // cinatra#6315: the access of the agent is stated, never a silent default. It
  // publishes at once only with an access target given with the call (checked
  // above, as the approval decision checks it) and that access is written after
  // the publish, by the same code the decision uses. Without one the proposal
  // waits at `proposed` for the approval screen, where the access is chosen.
  if (accessTarget) {
    const grant = (await approveAndPublishCreationRequest({
      current: row,
      adminActor: req.actor,
      orgId,
      decidedBy: userId,
      expectedSnapshotHash: row.snapshotHash,
      decisionOrigin: "admin_authoring_instant_grant",
      accessDecision: { mode: "scoped", target: accessTarget },
    })) as {
      error?: string;
      code?: string;
      request?: unknown;
      structuredContent?: Record<string, unknown> & { request?: unknown; agentTemplateId?: string | null };
    };
    // Refused before the approval (cinatra#6177, cinatra#6302): the proposal
    // above is saved and stays `proposed`, so name it. The answer keeps no
    // `request`, which means an approval that is recorded.
    if (grant.code && !grant.request) {
      return {
        ...grant,
        error:
          `${grant.error} The proposal is saved as request '${row.id}' and is not approved. ` +
          "An administrator can approve it when this is solved.",
        requestId: row.id,
        instantGrant: true,
      };
    }
    // On a materialize/publish failure the row stays at `approved`; surface the
    // error to the admin (recoverable via agent_creation_request_retry_publish),
    // mirroring the reviewer decide path's failure contract.
    if (grant.error) {
      return { ...grant, instantGrant: true };
    }
    // Published: write the stated access, as the approval decision does.
    const { applyAgentApprovalAccess } = await import("../agent-approval-access");
    const accessRefusal = await applyAgentApprovalAccess({
      agentTemplateId: grant.structuredContent?.agentTemplateId,
      target: accessTarget,
      userId,
    });
    if (accessRefusal) {
      return {
        error: accessRefusal.message,
        code: accessRefusal.code,
        request: grant.structuredContent?.request,
        instantGrant: true,
      };
    }
    // Re-attach the collisionWarning meta (best-effort) so the response keeps
    // parity with the queued propose response shape.
    if (collisionWarning && grant.structuredContent) {
      grant.structuredContent = { ...grant.structuredContent, collisionWarning };
    }
    if (update && grant.structuredContent) grant.structuredContent = { ...grant.structuredContent, ...updateMeta };
    return grant;
  }

  if (grantAtOnce) {
    return toEnvelope(row, {
      ...(collisionWarning ? { collisionWarning } : {}),
      ...updateMeta,
      accessScopeRequired:
        "No access scope was given, so the agent is not published: the proposal waits at 'proposed'. " +
        "Approve it on the approval screen at /configuration/agents/approvals, where its access is chosen.",
    });
  }
  return toEnvelope(row, collisionWarning || update ? { ...(collisionWarning ? { collisionWarning } : {}), ...updateMeta } : undefined);
}

// ---------------------------------------------------------------------------
// agent_creation_request_edit — author re-snapshots a rejected request.
// ---------------------------------------------------------------------------
export async function handleAgentCreationRequestEdit(req: PrimitiveReq): Promise<unknown> {
  const input = EditInput.parse(req.input);
  const userId = actorUserIdOrThrow(req.actor);
  const orgId = actorOrgIdOrThrow(req.actor as ActorEnvelope & { organizationId?: string });

  const cur = readAgentCreationRequestById(input.id, orgId);
  if (!cur) {
    return { error: `agent_creation_request '${input.id}' not found` };
  }
  // cinatra#6407 — the edited flow and package.json name only installed, approved agents.
  const editNamed = cur.authorId !== userId ? null : await refuseUnavailableNamedAgents({
    oas: input.oas ?? cur.proposalSnapshot.oas, packageJson: input.packageJson ?? cur.proposalSnapshot.packageJson, orgId, stage: "proposal",
    viewer: { userId, admin: isPlatformAdminActor(req.actor) },
  });
  if (editNamed) return editNamed;
  if (cur.authorId !== userId) {
    return { error: "only the original author may edit a rejected request" };
  }
  const basePackageJson =
    (input.packageJson as Record<string, unknown> | undefined) ?? cur.proposalSnapshot.packageJson;
  const newSnapshot: AgentCreationRequestSnapshot = {
    oas: (input.oas as Record<string, unknown> | undefined) ?? cur.proposalSnapshot.oas,
    // cinatra#6332 — the edit's version is the version its package is published as.
    packageJson: input.packageVersion ? { ...basePackageJson, version: input.packageVersion } : basePackageJson,
    skillMd: input.skillMd ?? cur.proposalSnapshot.skillMd,
  };
  // cinatra#6408 — the host places the steps of each installed agent the edited flow uses.
  const editCopies = await placeInstalledAgentCopies(newSnapshot.oas, installedAgentFlowReader(orgId));
  if (!editCopies.ok) return placementRefusalOf(editCopies);
  newSnapshot.oas = editCopies.oas as Record<string, unknown>;
  const editPlacedNamed = editCopies.placed.length === 0 ? null : await refuseUnavailableNamedAgents({
    oas: newSnapshot.oas, packageJson: newSnapshot.packageJson, orgId, stage: "proposal",
    viewer: { userId, admin: isPlatformAdminActor(req.actor) },
  });
  if (editPlacedNamed) return editPlacedNamed;
  const editPlacement = placeSkillTextIntoFlow(newSnapshot.oas, newSnapshot.skillMd);
  if (!editPlacement.ok) return { error: editPlacement.error, code: editPlacement.code };
  // cinatra#6318 — only a rejected request can be edited: refused before its
  // review runs, then the text and the limits, before any model review, build or write.
  if (cur.status !== "rejected") {
    return { error: new InvalidStateTransitionError(cur.status, "proposed").message };
  }
  const editTextRefusal = proposalTextRefusal({ names: [input.packageVersion], snapshot: newSnapshot });
  if (editTextRefusal) return editTextRefusal;
  // cinatra#6332 — the version the row shows is the version that is published.
  // A refusal that costs nothing runs before the limit check takes its hold.
  const editedVersion = newSnapshot.packageJson.version;
  const editVersionRefusal = proposalVersionRefusal(newSnapshot.packageJson, typeof editedVersion === "string" ? editedVersion : "");
  if (editVersionRefusal) return editVersionRefusal;
  const allowed = checkAgentCreationLimits({ orgId, authorId: userId });
  if ("code" in allowed) return allowed;
  // cinatra#6317 — an edited new version of an installed chat-created agent: as at propose.
  const editUpdate = await chatAgentUpdateOf({
    actor: req.actor, orgId, packageSlug: cur.packageSlug, version: typeof editedVersion === "string" ? editedVersion : "",
  });
  if (editUpdate && "error" in editUpdate) {
    releaseReviewHold(allowed.ticket);
    return editUpdate;
  }
  if (editUpdate) newSnapshot.updateOf = recordedUpdateOf(editUpdate.update);
  // Rerun review on the edited snapshot (review-report generation also applies to edit).
  let editReviewReport: unknown | undefined;
  try {
    const reviewMod = await import("../agent-creation-review");
    editReviewReport = (await reviewMod.handleAgentCreationReview({
      primitiveName: "agent_creation_review",
      input: {
        oasJson: JSON.stringify(newSnapshot.oas),
        packageJson:
          typeof newSnapshot.packageJson === "string"
            ? newSnapshot.packageJson
            : JSON.stringify(newSnapshot.packageJson),
        ...(newSnapshot.skillMd ? { skillMd: newSnapshot.skillMd } : {}),
        packageSlug: cur.packageSlug,
      },
      actor: req.actor as Record<string, unknown>,
      mode: "deterministic",
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any, "agent", { readInstalledAgentFlow: installedAgentFlowReader(orgId) })) as unknown;
  } catch {
    editReviewReport = { reviewError: "edit-time review failed; admin should decide based on the snapshot." };
  }
  // cinatra#6341 — as at propose: the request stays rejected and nothing is published.
  const editBlocked = reviewFilingRefusal(editReviewReport, "edit");
  if (editBlocked) {
    recordBlockedReviewRun(allowed.ticket, { orgId, authorId: userId });
    return { ...editBlocked };
  }
  try {
    // A lost race for the same rejected request throws here; its run stays counted.
    const row = recordReviewRun(allowed.ticket, () => editRejectedRequest({
      id: input.id,
      orgId,
      authorId: userId,
      newSnapshot,
      newReviewReport: withReviewRun(editReviewReport, cur),
      packageVersion: editedVersion as string,
    }));
    // cinatra#6332 — an edited proposal is published as a new version.
    const built = await publishProposalPackage({ request: row, actor: req.actor, orgId });
    if ("error" in built) return toEnvelope(row, { buildError: refusalFor(built, isPlatformAdminActor(req.actor)) });
    return toEnvelope({ ...row, publishResult: built.proposalPackage });
  } catch (err) {
    if (err instanceof InvalidStateTransitionError) {
      return { error: err.message };
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// agent_creation_request_list / get — non-admin reads own; admin reads all.
// ---------------------------------------------------------------------------
export async function handleAgentCreationRequestList(req: PrimitiveReq): Promise<unknown> {
  const input = ListInput.parse(req.input);
  const userId = actorUserIdOrThrow(req.actor);
  const orgId = actorOrgIdOrThrow(req.actor as ActorEnvelope & { organizationId?: string });
  const admin = isPlatformAdminActor(req.actor);
  const rows = listAgentCreationRequests({
    orgId,
    status: input.status,
    authorId: admin ? input.authorId : userId,
  });
  return toEnvelope(rows);
}

export async function handleAgentCreationRequestGet(req: PrimitiveReq): Promise<unknown> {
  const input = GetInput.parse(req.input);
  const userId = actorUserIdOrThrow(req.actor);
  const orgId = actorOrgIdOrThrow(req.actor as ActorEnvelope & { organizationId?: string });
  const admin = isPlatformAdminActor(req.actor);
  const row = readAgentCreationRequestById(input.id, orgId);
  if (!row) return { error: `agent_creation_request '${input.id}' not found` };
  if (!admin && row.authorId !== userId) {
    return { error: "forbidden — not your request" };
  }
  return toEnvelope(row);
}

// ---------------------------------------------------------------------------
// Self-approval config (admin-overridable). Stored in the `connector_config`
// substrate (not as a bare metadata key).
// ---------------------------------------------------------------------------
const SELF_APPROVAL_CONFIG_KEY = "agent_creation";
type AgentCreationConfig = { allowSelfApproval?: boolean };
function readAllowSelfApproval(): boolean {
  try {
    const cfg = readConnectorConfigFromDatabase<AgentCreationConfig>(SELF_APPROVAL_CONFIG_KEY, {});
    return cfg.allowSelfApproval === true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// cinatra#6318 — bounds on new-agent proposals and on their creation reviews.
//
// Every propose and every edit runs the creation review: the fixed rule check
// and one model call per declared reviewer agent. Without a bound one member
// (or a chat that repeats the call) can file proposals and start model reviews
// without end. The propose and edit handlers check the proposal's text
// (`proposalTextRefusal`) and then the limits (`checkAgentCreationLimits`)
// right after their free input checks, so a refusal comes before any model
// call, any build and any write. Every author is bound, an administrator
// included. An administrator's decision (approve or reject) is never limited:
// it is what frees an open slot.
//
// What counts:
//   - An OPEN proposal is a row at `proposed` (it waits for a decision). An
//     approved, published or rejected row frees its slot. (`draft` is never
//     written by any road today.) An edit reopens a rejected row, so it takes a
//     slot too.
//   - A REVIEW is one run of the creation review: one at propose, one per edit.
//     The row keeps the times of its runs in its review report (`reviewRuns`);
//     a row written before this rule counts one run at its creation time. A run
//     whose filing was refused (cinatra#6341: a blocker of the fixed rule
//     check) has no row: its time is kept in the instance's metadata store,
//     one entry per author (`recordBlockedReviewRun`), so every server process
//     counts it and a restart keeps it.
//
// The limits are the instance's `agent_creation` setting (the same stored
// setting as `allowSelfApproval`); a missing or malformed value takes the
// default below and a value over its ceiling takes the ceiling. The count reads
// the proposal rows and the refused runs' metadata entry, so no table is added.
//
// This process also keeps a HOLD per call that passed the check (`recordReviewRun`):
//   - while the call reviews, the hold counts as an open proposal and a run;
//   - when the row is written, the row holds the run and the hold is removed;
//   - when the filing is refused for a blocker, the metadata entry holds the
//     run and the hold is removed;
//   - when the write throws after the review ran (a database error, or an edit
//     that lost a race for the same rejected request), the hold stays as a
//     SPENT run for the review window, so the paid review still counts.
// Holds live in this process's memory only. Another server process does not
// see them and a restart forgets them; the rows are the shared count. So the
// overshoot is bounded: per process, calls that overlap one review, plus spent
// runs forgotten by a restart (at most the window's maximum per author per
// process start).
// ---------------------------------------------------------------------------

const AGENT_CREATION_LIMIT_REACHED = "agent_creation_limit_reached" as const;
const PROPOSAL_TEXT_INVALID = "proposal_text_invalid" as const;

export type AgentCreationLimits = {
  maxOpenProposalsPerAuthor: number;
  maxOpenProposalsPerOrganization: number;
  maxReviewsPerAuthorPerWindow: number;
  reviewWindowMinutes: number;
};

export const DEFAULT_AGENT_CREATION_LIMITS: AgentCreationLimits = {
  maxOpenProposalsPerAuthor: 5,
  maxOpenProposalsPerOrganization: 25,
  maxReviewsPerAuthorPerWindow: 10,
  reviewWindowMinutes: 24 * 60,
};

/** The highest value each setting takes; a larger stored value is clamped. */
export const AGENT_CREATION_LIMIT_CEILINGS: AgentCreationLimits = {
  maxOpenProposalsPerAuthor: 1_000,
  maxOpenProposalsPerOrganization: 10_000,
  maxReviewsPerAuthorPerWindow: 10_000,
  reviewWindowMinutes: 366 * 24 * 60,
};

export const LIMITS_CONFIG_KEY = SELF_APPROVAL_CONFIG_KEY;
/** Runs kept on a row: enough for any window the setting can name. */
const MAX_KEPT_RUNS = 50;
/** A hold whose call never ended (the process stalled) stops counting after this. */
const IN_FLIGHT_TTL_MS = 15 * 60_000;

export function readAgentCreationLimits(): AgentCreationLimits {
  let cfg: Partial<Record<keyof AgentCreationLimits, unknown>> = {};
  try {
    cfg = readConnectorConfigFromDatabase<typeof cfg>(LIMITS_CONFIG_KEY, {}) ?? {};
  } catch {
    cfg = {};
  }
  const pick = (key: keyof AgentCreationLimits): number => {
    const value = cfg[key];
    if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
      return DEFAULT_AGENT_CREATION_LIMITS[key];
    }
    return Math.min(value, AGENT_CREATION_LIMIT_CEILINGS[key]);
  };
  return {
    maxOpenProposalsPerAuthor: pick("maxOpenProposalsPerAuthor"),
    maxOpenProposalsPerOrganization: pick("maxOpenProposalsPerOrganization"),
    maxReviewsPerAuthorPerWindow: pick("maxReviewsPerAuthorPerWindow"),
    reviewWindowMinutes: pick("reviewWindowMinutes"),
  };
}

/** Bounds of a proposal's text; the database refuses NUL and lone surrogates. */
const MAX_NAME_LENGTH = 214;
const MAX_SKILL_TEXT_LENGTH = 200_000;
const MAX_SNAPSHOT_JSON_LENGTH = 2_000_000;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function badText(value: unknown): boolean {
  if (typeof value === "string") return value.includes("\u0000") || LONE_SURROGATE.test(value);
  if (Array.isArray(value)) return value.some(badText);
  if (value && typeof value === "object") {
    return Object.entries(value).some(([key, inner]) => badText(key) || badText(inner));
  }
  return false;
}

/**
 * A proposal the store would refuse to write is refused here, before the
 * limits and the review: a NUL character or a lone surrogate anywhere in its
 * text, or a name, skill text or snapshot over its length bound.
 */
function proposalTextRefusal(input: {
  names: Array<string | undefined>;
  snapshot: AgentCreationRequestSnapshot;
}): { error: string; code: typeof PROPOSAL_TEXT_INVALID } | null {
  const refuse = (why: string) => ({
    code: PROPOSAL_TEXT_INVALID,
    error: `The proposal cannot be saved: ${why}. Correct it and send it again; no review ran.`,
  });
  if (badText(input.names) || badText(input.snapshot)) {
    return refuse("its text holds a NUL character or an unpaired surrogate");
  }
  if (input.names.some((n) => (n?.length ?? 0) > MAX_NAME_LENGTH)) {
    return refuse(`a package slug, name or version is longer than ${MAX_NAME_LENGTH} characters`);
  }
  if ((input.snapshot.skillMd?.length ?? 0) > MAX_SKILL_TEXT_LENGTH) {
    return refuse(`its skill text is longer than ${MAX_SKILL_TEXT_LENGTH} characters`);
  }
  const json = JSON.stringify([input.snapshot.oas ?? null, input.snapshot.packageJson ?? null]);
  if (json.length > MAX_SNAPSHOT_JSON_LENGTH) {
    return refuse(`its flow and package.json are longer than ${MAX_SNAPSHOT_JSON_LENGTH} characters`);
  }
  return null;
}

type InFlight = { orgId: string; authorId: string; at: number; spent: boolean; expiresAt: number };

declare global {
  var __cinatraAgentCreationInFlight: Map<string, InFlight> | undefined;
}

function inFlight(now: number): InFlight[] {
  const map = (globalThis.__cinatraAgentCreationInFlight ??= new Map());
  for (const [id, entry] of map) if (now >= entry.expiresAt) map.delete(id);
  return [...map.values()];
}

export function reviewRunsOf(row: AgentCreationRequestRow): string[] {
  const runs = (row.reviewReport as { reviewRuns?: unknown } | null)?.reviewRuns;
  return Array.isArray(runs) ? runs.filter((r): r is string => typeof r === "string") : [row.createdAt];
}

type AgentCreationLimitRefusal = {
  error: string;
  code: typeof AGENT_CREATION_LIMIT_REACHED;
  limit: keyof Omit<AgentCreationLimits, "reviewWindowMinutes">;
  max: number;
  open?: number;
  retryAfter?: string;
};

/**
 * Refuse, by name, a propose or edit that would go over a limit; otherwise
 * hold a place for this call (`recordReviewRun` ends the hold). It reads the
 * proposal rows and the setting only; nothing is written. The handlers ask it
 * after their checks that cost nothing (input, author, text, skill text
 * placement) and before the review, any build and any write.
 */
function checkAgentCreationLimits(input: {
  orgId: string;
  authorId: string;
  now?: Date;
}): { ticket: string } | AgentCreationLimitRefusal {
  const now = input.now ?? new Date();
  const limits = readAgentCreationLimits();
  const held = inFlight(now.getTime()).filter((p) => p.orgId === input.orgId);
  const pending = held.filter((p) => !p.spent);
  const ownHeld = held.filter((p) => p.authorId === input.authorId);
  const ownPending = ownHeld.filter((p) => !p.spent);
  const setting = `the "${LIMITS_CONFIG_KEY}" setting`;

  const ownOpen = listAgentCreationRequests({
    orgId: input.orgId,
    authorId: input.authorId,
    status: "proposed",
    limit: limits.maxOpenProposalsPerAuthor,
  }).length;
  if (ownOpen + ownPending.length >= limits.maxOpenProposalsPerAuthor) {
    return {
      code: AGENT_CREATION_LIMIT_REACHED,
      limit: "maxOpenProposalsPerAuthor",
      max: limits.maxOpenProposalsPerAuthor,
      error:
        `You already have ${limits.maxOpenProposalsPerAuthor} agent proposals waiting for a decision, ` +
        "the most one person may have open. Wait until an administrator approves or rejects one of them, " +
        `then send this again. An administrator can raise the limit (maxOpenProposalsPerAuthor in ${setting}).`,
    };
  }

  const orgOpen = listAgentCreationRequests({
    orgId: input.orgId,
    status: "proposed",
    limit: limits.maxOpenProposalsPerOrganization,
  }).length;
  if (orgOpen + pending.length >= limits.maxOpenProposalsPerOrganization) {
    // Only on a refusal: the exact number, read up to the ceiling.
    const open =
      listAgentCreationRequests({
        orgId: input.orgId,
        status: "proposed",
        limit: AGENT_CREATION_LIMIT_CEILINGS.maxOpenProposalsPerOrganization,
      }).length + pending.length;
    return {
      code: AGENT_CREATION_LIMIT_REACHED,
      limit: "maxOpenProposalsPerOrganization",
      max: limits.maxOpenProposalsPerOrganization,
      open,
      error:
        `This organization has ${open} agent proposals waiting for an administrator's decision; it may have at ` +
        `most ${limits.maxOpenProposalsPerOrganization} open. A slot frees only when an administrator approves or ` +
        "rejects one of the open proposals. Ask an administrator to decide on them, then send this again. " +
        `An administrator can also raise the limit (maxOpenProposalsPerOrganization in ${setting}).`,
    };
  }

  const windowMs = limits.reviewWindowMinutes * 60_000;
  const since = now.getTime() - windowMs;
  const runs = reviewRunsInWindow({ orgId: input.orgId, authorId: input.authorId, since })
    .concat(ownHeld.map((p) => p.at).filter((t) => Number.isFinite(t) && t > since));
  if (runs.length >= limits.maxReviewsPerAuthorPerWindow) {
    const oldest = Math.min(...runs);
    const retryAfter = new Date(oldest + windowMs).toISOString();
    return {
      code: AGENT_CREATION_LIMIT_REACHED,
      limit: "maxReviewsPerAuthorPerWindow",
      max: limits.maxReviewsPerAuthorPerWindow,
      retryAfter,
      error:
        `Your agent proposals and edits already ran ${limits.maxReviewsPerAuthorPerWindow} creation reviews in the ` +
        `last ${limits.reviewWindowMinutes} minutes, the most one person may run. Each review runs the model ` +
        `reviewers. Send this again after ${retryAfter}. An administrator can raise the limit ` +
        `(maxReviewsPerAuthorPerWindow and reviewWindowMinutes in ${setting}).`,
    };
  }

  const ticket = globalThis.crypto.randomUUID();
  globalThis.__cinatraAgentCreationInFlight!.set(ticket, {
    orgId: input.orgId,
    authorId: input.authorId,
    at: now.getTime(),
    spent: false,
    expiresAt: now.getTime() + IN_FLIGHT_TTL_MS,
  });
  return { ticket };
}

/** End the call's hold when it is refused before its review ran (cinatra#6317). */
function releaseReviewHold(ticket: string): void {
  globalThis.__cinatraAgentCreationInFlight?.delete(ticket);
}

/**
 * End the call's hold without a written record: the review ran, so the hold
 * stays as a SPENT run for the review window in this process.
 */
function spendReviewRun(ticket: string): void {
  const hold = globalThis.__cinatraAgentCreationInFlight?.get(ticket);
  if (!hold) return;
  hold.spent = true;
  hold.expiresAt = Date.now() + readAgentCreationLimits().reviewWindowMinutes * 60_000;
}

/**
 * Write the row that records this call's review run, and end the call's hold:
 * removed when the write succeeded (the row now counts the run), kept as a
 * SPENT run for the review window when the write threw (then rethrown).
 */
function recordReviewRun<T>(ticket: string, write: () => T): T {
  const map = globalThis.__cinatraAgentCreationInFlight;
  let written = false;
  try {
    const result = write();
    written = true;
    return result;
  } finally {
    if (written) map?.delete(ticket);
    else spendReviewRun(ticket);
  }
}

/** The metadata entry that keeps one author's refused review runs (cinatra#6341). */
function blockedReviewRunsKey(orgId: string, authorId: string): string {
  return `agent_creation_blocked_review_runs:${JSON.stringify([orgId, authorId])}`;
}

/** cinatra#6427 — the start every refused-runs key of the organization shares. */
export function blockedReviewRunsKeyPrefix(orgId: string): string {
  return `agent_creation_blocked_review_runs:${JSON.stringify([orgId]).slice(0, -1)},`;
}

/** The author's review runs after `since` (ms) that the rows and the refused
 *  runs record: the count the limit check uses, and the administrator's screen
 *  shows (cinatra#6427). This process's holds are added by the check only. */
export function reviewRunsInWindow(input: { orgId: string; authorId: string; since: number }): number[] {
  return listAgentCreationRequests({ orgId: input.orgId, authorId: input.authorId, status: "all" })
    .flatMap(reviewRunsOf)
    .concat(blockedReviewRunsOf(input.orgId, input.authorId))
    .map((r) => Date.parse(r))
    .filter((t) => Number.isFinite(t) && t > input.since);
}

export function blockedReviewRunsOf(orgId: string, authorId: string): string[] {
  const runs = readMetadataValueFromDatabase<unknown>(blockedReviewRunsKey(orgId, authorId), []);
  return Array.isArray(runs) ? runs.filter((r): r is string => typeof r === "string") : [];
}

/** Concurrent refused runs of one author retry their compare-and-swap this often. */
const BLOCKED_RUN_WRITE_ATTEMPTS = 8;

/**
 * Add this run's time to the author's refused review runs: a compare-and-swap
 * on the shared metadata entry, so a run written by another process is kept.
 * Runs older than the review window are dropped, and no more runs are kept
 * than the limit counts.
 */
function writeBlockedReviewRun(input: { orgId: string; authorId: string }): void {
  const key = blockedReviewRunsKey(input.orgId, input.authorId);
  const limits = readAgentCreationLimits();
  writeMetadataValueIfAbsentToDatabase(key, []);
  for (let attempt = 0; attempt < BLOCKED_RUN_WRITE_ATTEMPTS; attempt++) {
    const raw = readRawMetadataStringFromDatabase(key);
    if (raw === null) {
      writeMetadataValueIfAbsentToDatabase(key, []);
      continue;
    }
    let stored: unknown;
    try {
      stored = JSON.parse(raw);
    } catch {
      stored = [];
    }
    const now = Date.now();
    const since = now - limits.reviewWindowMinutes * 60_000;
    const kept = (Array.isArray(stored) ? stored : []).filter(
      (r): r is string => typeof r === "string" && Date.parse(r) > since,
    );
    const next = [...kept, new Date(now).toISOString()].slice(-limits.maxReviewsPerAuthorPerWindow);
    if (compareAndSwapMetadataValueFromDatabase(key, next, raw)) return;
  }
  throw new Error(`the refused review run could not be recorded after ${BLOCKED_RUN_WRITE_ATTEMPTS} attempts`);
}

/**
 * End the hold of a call whose filing was refused for a blocker (cinatra#6341):
 * no row is written, so the run is written to the shared metadata entry and the
 * hold is removed. When that write fails, the hold stays as a SPENT run in this
 * process and the author still gets the blockers.
 */
function recordBlockedReviewRun(ticket: string, input: { orgId: string; authorId: string }): void {
  try {
    recordReviewRun(ticket, () => writeBlockedReviewRun(input));
  } catch (err) {
    console.error(
      "[agent-creation] the review run of a refused filing is counted in this process only:",
      err instanceof Error ? err.message : String(err),
    );
  }
}

/**
 * The review report to save: this run's time added to the runs the row already
 * had (an edit keeps the earlier ones).
 */
function withReviewRun(report: unknown, previous?: AgentCreationRequestRow): Record<string, unknown> {
  const earlier = previous ? reviewRunsOf(previous) : [];
  const runs = [...earlier, new Date().toISOString()].slice(-MAX_KEPT_RUNS);
  const base = report && typeof report === "object" && !Array.isArray(report) ? report : { review: report ?? null };
  return { ...(base as Record<string, unknown>), reviewRuns: runs };
}

// ---------------------------------------------------------------------------
// Author-facing decision notification (issue #79). The idempotency claim is
// stamped ATOMICALLY by the decide CAS itself (decideAgentCreationRequestCas
// writes notification_state = {decision, claimedAt} in the same UPDATE that
// wins proposed → decided), so this helper runs exactly when the caller owns
// the current decision cycle's notification — at-most-once, mirroring the
// workflow reconciler's `notification_state.solicitedAt` pattern. The dedupe
// key carries `decidedAt` (a fresh timestamp per decision), so a re-decision
// after an author edit mints a fresh key while a retried send of THIS
// decision collapses via the (user_id, dedupe_key) unique index.
// Best-effort: every failure (dynamic import, write) is logged and never
// blocks the decide — the decision is already committed and audited.
// ---------------------------------------------------------------------------
async function notifyAuthorOfDecision(after: AgentCreationRequestRow): Promise<void> {
  const decided = after.status === "approved" ? ("approved" as const) : ("rejected" as const);
  // Reason comes from the COMMITTED row (persisted only for rejections) —
  // never from raw caller input that may not have been stored.
  const reason = after.rejectionReason ?? undefined;
  // The claim identity stamped by the decide CAS — threaded through to the
  // sentAt stamp so a stalled notifier can only ever acknowledge ITS OWN
  // cycle's claim (never a later cycle's, after an edit + re-decision).
  const claim = after.notificationState as AgentCreationRequestNotificationState | null;
  try {
    // Register the notifications host adapters before touching the /server
    // writers (idempotent side-effect; same contract as
    // src/lib/workflow-notifier.ts). Without it a decide reached through a
    // path that never loaded the facade/boot graph would throw inside
    // createNotificationForRecipient and silently drop the notification.
    await import("@/lib/notifications-host");
    const { createNotificationForRecipient } = await import(
      "@cinatra-ai/notifications/server"
    );
    // ALIGNED AFFORDANCE (cinatra#2701, epic #2699 S2). The deep link below
    // addresses `/configuration/agents/approvals/<id>`, and E2's author-readable
    // carve-out on that page is gone — the whole segment answers only to a
    // platform-admin session now (S1, #2700). A NEW row therefore carries the
    // href only when the recipient (the author, server-derived) is themselves an
    // admin. Rows written BEFORE this keep their stored href untouched; the
    // feed's render-time suppression is what stops those from dead-ending.
    // Fail-closed: an unreadable role means no href, never a href that bounces.
    const recipientIsAdmin = await readUserIsPlatformAdmin(after.authorId).catch(
      () => false,
    );
    await createNotificationForRecipient(
      // Recipient is server-derived from the persisted author row — never
      // caller-controlled (no fanout escalation).
      { kind: "user", userId: after.authorId },
      {
        title: decided === "approved" ? "Agent proposal approved" : "Agent proposal rejected",
        body:
          `Your agent creation request '${after.packageName}' was ${decided}.` +
          (reason ? ` Reason: ${reason}` : ""),
        kind: decided === "approved" ? "success" : "warning",
        // Deep-link to the request detail route — for an ADMIN recipient only
        // (see above). A member author still receives the notification, still
        // learns the outcome and the reason from the body, and simply gets a
        // card with no link rather than one that lands on not-authorized.
        ...(recipientIsAdmin
          ? { href: `/configuration/agents/approvals/${after.id}` }
          : {}),
        dedupeKey: `agent-creation-request:${after.id}:${decided}:${after.decidedAt ?? ""}`,
      },
    );
    if (claim) {
      markAgentCreationRequestNotificationSent({
        id: after.id,
        orgId: after.orgId,
        decision: claim.decision,
        claimedAt: claim.claimedAt,
      });
    }
  } catch (err) {
    console.warn(
      "[agent_creation_request_decide] author notification failed:",
      err instanceof Error ? err.message : err,
    );
  }
}

// ---------------------------------------------------------------------------
// cinatra#6177 — is a publish PROVEN impossible on this instance? Resolves the
// PRIVATE destination in the order `agent_source_publish` does. Only a cause
// that stays until somebody changes the instance counts; a resolution that
// fails for another reason (a database read, say) proves nothing here, and the
// publish itself reports it.
// ---------------------------------------------------------------------------
type PublishBlocker = { code: string; error: string };

const CREDENTIAL_MISSING: PublishBlocker = {
  code: "publish_credential_missing",
  error:
    "This instance has no credential for its package registry, so the agent cannot be published. " +
    "An operator must set CINATRA_AGENT_REGISTRY_TOKEN, and also CINATRA_AGENT_REGISTRY_URL if no address is set, and restart Cinatra.",
};
const INSTANCE_UNNAMED: PublishBlocker = {
  code: "publish_instance_unnamed",
  error:
    "This instance has no name and namespace yet, so the agent cannot be published. " +
    "An operator must complete the setup at /setup/name.",
};
const settingsUnusable = (reason: string): PublishBlocker => ({
  code: "publish_settings_unusable",
  error: `A setting of this instance does not allow the agent to be published. An operator must correct it: ${reason}`,
});

/** The typed failures of the resolution that no later attempt can pass. */
function blockerOfResolutionFailure(err: unknown): PublishBlocker | null {
  switch ((err as { code?: unknown } | null)?.code) {
    case "VENDOR_CREDENTIALS_MISSING":
      return CREDENTIAL_MISSING;
    case "INSTANCE_NAMESPACE_NOT_CONFIGURED":
      return INSTANCE_UNNAMED;
    case "REGISTRY_SETTINGS_UNUSABLE":
    case "DEPLOYMENT_REGISTRY_CONFIG_NOT_CONFIGURED":
    case "DEPLOYMENT_REGISTRY_CONFIG_INCOHERENT":
    case "DEPLOYMENT_REGISTRY_CONFIG_NOT_AVAILABLE":
      return settingsUnusable((err as Error).message);
    default:
      return null;
  }
}

async function findPublishBlocker(): Promise<PublishBlocker | null> {
  try {
    const { resolvePublishDestination } = await import("@cinatra-ai/extensions/destination-resolver");
    const config = await resolvePublishDestination("private").catch(async (err: unknown) => {
      if ((err as { code?: unknown } | null)?.code !== "PUBLISH_DESTINATION_NOT_CONFIGURED") throw err;
      const { loadVerdaccioConfigForServer } = await import("@/lib/verdaccio-config");
      return loadVerdaccioConfigForServer({ write: true });
    });
    if (!config.token) return CREDENTIAL_MISSING;

    // The files are always written under the instance's own namespace, and the
    // publish refuses a package that is not under an active override.
    const { readEffectivePublishScopeOverride } = await import("@/lib/dev-extensions");
    const override = readEffectivePublishScopeOverride();
    if (!override) return null;
    const { resolveInstanceVendorSegment } = await import("./agent-source-paths");
    const own = resolveInstanceVendorSegment();
    return own === override
      ? null
      : settingsUnusable(
          `The publish scope override is @${override}, but agents of this instance are published under @${own}. ` +
            "Clear the override at /configuration/development?tab=extensions.",
        );
  } catch (err) {
    return blockerOfResolutionFailure(err);
  }
}

// ---------------------------------------------------------------------------
// Shared approve→publish pipeline. Performs the CAS proposed → approved, the
// STRICT audit, the author notification, then materialize + publish under the
// admin actor, then markPublished. Used by BOTH the manual reviewer decide
// path (handleAgentCreationRequestDecide, after reviewer policy — admin gate +
// self-approval guard — has passed) AND the platform_admin authoring
// "instant grant" path (handleAgentCreationRequestPropose). Extracting it
// keeps the privileged side-effects (audit parity, private-scoped publish,
// failure semantics) identical across both callers.
//
// The caller owns reviewer policy: this helper performs NO self-approval check
// (the admin-authoring instant grant is a distinct documented semantic — the
// self-approval guard exists only to stop a reviewer rubber-stamping their own
// proposal from the approvals UI, NOT to block an admin publishing their own
// authored agent).
//
// Returns the published-row envelope on success, or { error, request } when a
// materialize/publish step fails (the row stays at `approved`; the admin can
// retry via agent_creation_request_retry_publish — same recovery contract as
// the manual decide path). An error WITHOUT `request` means nothing was decided.
// ---------------------------------------------------------------------------
async function approveAndPublishCreationRequest(input: {
  current: AgentCreationRequestRow;
  adminActor: ActorEnvelope;
  orgId: string;
  decidedBy: string;
  expectedSnapshotHash: string;
  /** Distinguishes the auto instant-grant from a manual reviewer decision in
   *  the audit trail. */
  decisionOrigin: "reviewer_decide" | "admin_authoring_instant_grant";
  /** The approval-time access decision (cinatra#1327) — REQUIRED, so the
   *  publish pipeline is structurally unreachable without the caller having
   *  decided who can access the agent. It carries the chosen org/team/project
   *  target; the caller writes the access after the publish
   *  (applyAgentApprovalAccess in ../agent-approval-access), keyed by the
   *  `agentTemplateId` returned in the success envelope. */
  accessDecision: AgentApprovalAccessDecision;
}): Promise<unknown> {
  const { current: cur, adminActor, orgId, decidedBy, expectedSnapshotHash, decisionOrigin, accessDecision } = input;

  // cinatra#6302 — the review report gates the approval. Read only when the row
  // holds the snapshot this approval names: the CAS below approves exactly that
  // hash, so the report read here is the report of the approved snapshot. A row
  // with another snapshot is left to the CAS, which refuses it as stale. A
  // blocker of the fixed rule check refuses, and so does a missing report;
  // advice of the review agents never does. Nothing is decided on a refusal.
  if (cur.status === "proposed" && cur.snapshotHash === expectedSnapshotHash) {
    const refusal = reviewApprovalRefusal(cur.reviewReport);
    if (refusal) return { ...refusal };
  }

  // Before the CAS, so an approval that cannot lead to a publish is not
  // recorded: no `request` in the answer means this call decided nothing. A row
  // that already left `proposed` is left to the CAS, which names that instead.
  const blocker = cur.status === "proposed" ? await findPublishBlocker() : null;
  if (blocker) return { ...blocker };
  // cinatra#6407 — asked again at the approval: nothing is decided or fetched otherwise.
  const named = cur.status === "proposed"
    ? await refuseUnavailableNamedAgents({
        ...cur.proposalSnapshot, orgId, stage: "approval", viewer: { userId: decidedBy, admin: isPlatformAdminActor(adminActor) },
      })
    : null;
  if (named) return named;
  // cinatra#6408 — a copy the review left out as unchanged must still equal the
  // agent installed here at the version it records; otherwise its steps were
  // never reviewed against what is installed now, and the proposal is reviewed again.
  if (cur.status === "proposed") {
    const changed = await copiesChangedSinceReview(cur.proposalSnapshot.oas, cur.reviewReport, installedAgentFlowReader(orgId));
    if (changed.length > 0) {
      return {
        code: PROPOSAL_COPY_CHANGED_SINCE_REVIEW,
        agents: changed.map((c) => ({ packageName: c.packageName, reason: c.reason })),
        error:
          "This agent cannot be approved: its review left out the steps of " +
          changed.map((c) => `${c.packageName} (${c.reason})`).join(", ") +
          " as an unchanged copy of the installed agent, and that is no longer true. The proposal has to be reviewed " +
          "again: reject it with a reason; the author can then edit and resubmit it, which places the steps again " +
          "and runs the review. Nothing was decided and nothing was installed.",
      };
    }
  }
  // cinatra#6316 — a proposal saved before this rule whose skill text has no
  // place in its flow is refused here, before the approval is recorded.
  const placement = placeSkillTextIntoFlow(cur.proposalSnapshot.oas, cur.proposalSnapshot.skillMd);
  if (!placement.ok) return { error: placement.error, code: placement.code };
  // cinatra#6332 — the approval installs the version this snapshot was published
  // as. A proposal without one (filed before this rule, or a failed build) is
  // published now; a failure refuses before anything is decided. A row that left
  // `proposed` or holds another snapshot is left to the CAS below.
  let pkg = proposalPackageOf(cur, expectedSnapshotHash);
  if (pkg && cur.status === "proposed") {
    // A record whose registry write never happened (a stop between the two) is built again.
    const inRegistry = await recordedVersionPublished(pkg);
    if (typeof inRegistry === "object") return { error: inRegistry.error, code: "proposal_publish_failed" };
    if (!inRegistry) pkg = null;
  }
  if (!pkg && cur.status === "proposed" && cur.snapshotHash === expectedSnapshotHash) {
    const built = await publishProposalPackage({ request: cur, actor: adminActor, orgId });
    if ("error" in built) return refusalFor(built, true);
    pkg = built.proposalPackage;
  }
  if (pkg) {
    const taken = await packageNameTakenRefusal(pkg.packageName, {
      orgId, version: pkg.packageVersion, updateOf: cur.proposalSnapshot.updateOf,
    });
    if (taken) return refusalFor({ ...taken, code: "proposal_name_taken" }, true);
    // cinatra#6317 — the check above admits a held name only for the agent the
    // proposal was filed as a new version of; its author must still be allowed to edit it.
    const target = cur.proposalSnapshot.updateOf
      ? await installTargetRefusal({
          packageName: pkg.packageName, version: pkg.packageVersion, orgId, authorId: cur.authorId, updateOf: cur.proposalSnapshot.updateOf,
        })
      : null;
    if (target) return target;
  }

  // cinatra#6315 — the access this approval states is kept with the request, so
  // a retry of a failed publish applies exactly it. Written before the CAS: a
  // failed write decides nothing; a lost CAS leaves an entry the next approval
  // of this request overwrites.
  writeApprovedAccessTarget(orgId, cur.id, accessDecision.target);

  // CAS update proposed → approved. StaleProposalError if the snapshot hash
  // changed since this approval was prepared.
  let after: AgentCreationRequestRow;
  try {
    after = decideAgentCreationRequestCas({
      id: cur.id,
      orgId,
      decidedBy,
      decision: "approve",
      expectedSnapshotHash,
    });
  } catch (err) {
    if (err instanceof StaleProposalError || err instanceof InvalidStateTransitionError
        || err instanceof AgentCreationRequestNotFoundError) {
      return { error: err.message };
    }
    throw err;
  }

  // STRICT audit — privileged approval; propagate failures. operation:"approve"
  // for parity with the manual decide path; decisionOrigin records WHICH path.
  await logAuditEventStrict({
    organizationId: orgId,
    actorPrincipalId: decidedBy,
    actorPrincipalType: "human",
    authSource: "ui",
    resourceType: "agent_creation_request",
    resourceId: cur.id,
    operation: "approve",
    decision: "allowed",
    metadata: {
      snapshotHash: expectedSnapshotHash,
      packageName: cur.packageName,
      authorId: cur.authorId,
      decisionOrigin,
      // Record the access decision applied at approval (cinatra#1327) so the
      // audit trail shows WHO the agent was scoped to.
      accessScope: { level: accessDecision.target.level, id: accessDecision.target.id },
    },
  });

  // Author-facing decision notification — winning the decide CAS above IS the
  // notification claim. The decision stands regardless of the publish outcome
  // below (retry_publish never re-notifies).
  await notifyAuthorOfDecision(after);

  // cinatra#6332 — install exactly the published version through the install
  // pipeline. The row stays at `approved` if it fails (admin retries via
  // retry_publish; no auto-rollback — by design).
  const result = pkg
    ? await installProposalPackage({ pkg, request: after, adminActor, orgId })
    : { error: "the proposal has no published package for the approved snapshot" };
  if (result.error) {
    return { error: result.error, request: after };
  }
  const published = markAgentCreationRequestPublished({
    id: cur.id,
    orgId,
    publishResult: result.publishResult,
  });

  // Resolve the published agent_template's canonical id so the caller (the
  // approval decision in decision-helpers.ts, or the administrator's proposal
  // published at once) can persist the chosen access scope through the SAME
  // install path (applyAgentApprovalAccess → setExtensionInstallAccess, kind
  // "agent_template"); this envelope hands it the template id + the decision it
  // must apply.
  //
  // cinatra#2597 — KEY ON THE PUBLISHED NAME, NOT THE PROPOSED ONE.
  // `agent_source_write_files` rewrites `package.json#name` UNCONDITIONALLY to
  // `@<resolveInstanceVendorSegment()>/<packageSlug>` (handlers.ts), and
  // `agent_source_publish` reads the canonical name back off that same
  // package.json — so the agent_templates row publish creates is ALWAYS keyed by
  // the INSTANCE-VENDOR name. Keying this lookup on the AUTHOR's proposed
  // `cur.packageName` therefore missed for every proposal whose scope differs
  // from the instance vendor (the DEFAULT case; a matching scope only "worked"
  // because the rewrite was a no-op). `readAgentTemplateByPackageName` is an
  // exact-match query (store.ts) with no alias resolution, so the key must be
  // exactly right.
  //
  // The PUBLISHED name is the ONLY key looked up — there is deliberately NO
  // fallback to the proposed name. `readAgentTemplateByPackageName` filters on
  // `package_name` ALONE, with no org predicate, so a proposed-name fallback
  // could resolve a row owned by a DIFFERENT organization and then apply this
  // reviewer's access scope to somebody else's agent. The pre-publish collision
  // check does not guard that: it calls `readAgentTemplates()` with no options,
  // which pages at a default limit of 50 rows, so it cannot prove the proposed
  // name is unused on any real instance. Writing the scope onto the WRONG agent
  // is far worse than not writing it at all, so this fails closed — no published
  // name, or no row under it, yields no id.
  //
  // On a miss the caller REFUSES honestly: the agent is published but stays at
  // its restrictive default (fail-closed, never over-broad), and no retry is
  // offered because no retry route exists once the row is `published`.
  //
  // The resolved row is additionally checked to belong to the APPROVING org.
  // `package_name` is globally UNIQUE, so if another organization already owned
  // that exact name the publish would have adopted its row (installAgentFromPackage
  // upserts, and an `alreadyPublished` result can skip the sync entirely) and this
  // lookup would hand back a FOREIGN template id — applying this reviewer's access
  // scope to somebody else's agent. The collision gates above now reject that case
  // before publishing; this is the defence-in-depth that makes a miss harmless.
  const agentTemplateId = await approvedTemplateIdOf(result.publishResult, orgId, cur);
  return toEnvelope(published, {
    agentTemplateId,
    accessDecision,
  });
}

/** The access target an approval of this request stated (cinatra#6315). */
function approvedAccessTargetKey(orgId: string, requestId: string): string {
  return `agent_creation_approved_access:${JSON.stringify([orgId, requestId])}`;
}

function writeApprovedAccessTarget(orgId: string, requestId: string, target: AgentApprovalAccessTarget): void {
  writeMetadataValueToDatabase(approvedAccessTargetKey(orgId, requestId), { level: target.level, id: target.id });
}

function readApprovedAccessTarget(orgId: string, requestId: string): AgentApprovalAccessTarget | null {
  const parsed = AgentApprovalAccessTargetSchema.safeParse(
    readMetadataValueFromDatabase<unknown>(approvedAccessTargetKey(orgId, requestId), null),
  );
  return parsed.success ? parsed.data : null;
}

/**
 * The id of the agent_template the install of an approved request wrote, or
 * null (fail-closed). See the comment at its call in the approval pipeline.
 */
async function approvedTemplateIdOf(
  publishResult: unknown,
  orgId: string,
  cur: AgentCreationRequestRow,
): Promise<string | null> {
  const publishedPackageName =
    (publishResult as { packageName?: string | null } | undefined)?.packageName ?? null;
  let agentTemplateId: string | null = null;
  if (publishedPackageName) {
    try {
      const { readAgentTemplateByPackageName } = await import("../store");
      const tmpl = await readAgentTemplateByPackageName(publishedPackageName);
      // Fail closed on a foreign or org-less row — never scope another org's agent.
      agentTemplateId = tmpl?.id && tmpl.orgId === orgId ? tmpl.id : null;
      if (tmpl?.id && tmpl.orgId !== orgId) {
        console.warn(
          `[agent_creation_request_approve] refusing to scope agent_template '${tmpl.id}' — ` +
            `it belongs to org '${tmpl.orgId ?? "<none>"}', not the approving org '${orgId}'.`,
        );
      }
    } catch {
      agentTemplateId = null;
    }
  }
  if (!agentTemplateId) {
    // Loud, because this is the state in which a scoped approval publishes an
    // agent WITHOUT applying the requested scope. Name both identities so the
    // operator can see which one the row was expected under; only the published
    // name is ever used as a key.
    console.warn(
      `[agent_creation_request_approve] agent_template unresolved after publish for request '${cur.id}' — ` +
        `the requested access scope will NOT be applied. ` +
        `Looked up published='${publishedPackageName ?? "<none>"}' (proposed was '${cur.packageName}').`,
    );
  }
  return agentTemplateId;
}

// ---------------------------------------------------------------------------
// agent_creation_request_decide — admin-only. CAS-guarded. Approve dispatches
// the existing gated publish under the approving admin's actor frame.
// State machine: proposed → approved (durable intermediate) → published
// (after publish succeeds).
// ---------------------------------------------------------------------------
export async function handleAgentCreationRequestDecide(req: PrimitiveReq): Promise<unknown> {
  const input = DecideInput.parse(req.input);
  const userId = actorUserIdOrThrow(req.actor);
  const orgId = actorOrgIdOrThrow(req.actor as ActorEnvelope & { organizationId?: string });
  if (!isPlatformAdminActor(req.actor)) {
    return { error: "Unauthorized — admin session required to decide an agent creation request." };
  }

  // cinatra#1327 — fail-closed: an APPROVE must carry the access scope (who can
  // access the agent once published). Enforced BEFORE any state read / CAS /
  // publish, so no approve-publish path can bypass the access decision. A
  // reject needs no scope. The approvals UI also requires the selection
  // client-side; this is the server-side structural guarantee for EVERY caller
  // of the primitive.
  if (input.decision === "approve" && !input.accessTarget) {
    return {
      error:
        "An access scope is required to approve and publish this agent — choose who can access it (organization, team, or project).",
    };
  }

  const cur = readAgentCreationRequestById(input.id, orgId);
  if (!cur) {
    return { error: `agent_creation_request '${input.id}' not found` };
  }
  // Self-approval guard. Reviewer-UI rubber-stamp protection: an admin acting
  // as reviewer must not approve a proposal they themselves authored — the
  // approvals UI exists for segregation of duties between author and reviewer.
  // (The admin-authoring instant grant in handleAgentCreationRequestPropose is
  // a distinct path and is NOT subject to this guard.)
  //
  // Single-admin exception (issue #392): on an instance where the approving
  // admin is the ONLY platform_admin, there is no second reviewer who could
  // ever clear their proposal, so an unconditional guard is a permanent
  // deadlock for any request already sitting at `proposed` (e.g. one created
  // before the #382 propose-path instant grant existed). When no OTHER
  // platform_admin exists, SoD is impossible and the only admin is allowed to
  // approve their own request — the same documented "admin publishes the agent
  // they authored" semantic #382 established on the propose path. The
  // connector_config override remains a global escape hatch for orgs that want
  // self-approval even with multiple admins. countOtherPlatformAdmins fails
  // CLOSED (returns ≥1 on a read error), so an error keeps the guard on.
  if (input.decision === "approve" && cur.authorId === userId && !readAllowSelfApproval()) {
    const otherAdmins = await countOtherPlatformAdmins(userId);
    if (otherAdmins > 0) {
      return {
        error:
          "self-approval is disallowed (set connector_config.agent_creation.allowSelfApproval=true to override).",
      };
    }
    // No other admin can review → fall through and allow the self-approval.
  }

  if (input.decision === "reject") {
    // Reject path: CAS proposed → rejected, audit, notify. No publish.
    let after: AgentCreationRequestRow;
    try {
      after = decideAgentCreationRequestCas({
        id: input.id,
        orgId,
        decidedBy: userId,
        decision: "reject",
        reason: input.reason,
        expectedSnapshotHash: input.expectedSnapshotHash,
      });
    } catch (err) {
      if (err instanceof StaleProposalError || err instanceof InvalidStateTransitionError
          || err instanceof AgentCreationRequestNotFoundError) {
        return { error: err.message };
      }
      throw err;
    }
    await logAuditEventStrict({
      organizationId: orgId,
      actorPrincipalId: userId,
      actorPrincipalType: "human",
      authSource: "ui",
      resourceType: "agent_creation_request",
      resourceId: input.id,
      operation: "reject",
      decision: "allowed",
      metadata: {
        snapshotHash: input.expectedSnapshotHash,
        packageName: cur.packageName,
        authorId: cur.authorId,
        ...(input.reason ? { reason: input.reason } : {}),
      },
    });
    await notifyAuthorOfDecision(after);
    return toEnvelope(after);
  }

  // Approve path — delegate to the shared approve→publish pipeline. Presence of
  // accessTarget was enforced above (fail-closed); re-assert here so the
  // scoped decision is well-typed for the pipeline.
  if (!input.accessTarget) {
    return {
      error:
        "An access scope is required to approve and publish this agent — choose who can access it (organization, team, or project).",
    };
  }
  return approveAndPublishCreationRequest({
    current: cur,
    adminActor: req.actor,
    orgId,
    decidedBy: userId,
    expectedSnapshotHash: input.expectedSnapshotHash,
    decisionOrigin: "reviewer_decide",
    accessDecision: { mode: "scoped", target: input.accessTarget },
  });
}

// ---------------------------------------------------------------------------
// agent_creation_request_retry_publish — admin retry for a stuck `approved`
// row. If publish failed after the CAS to approved, the row stays
// at `approved` and the UI surfaces a Retry button that calls this primitive
// to re-attempt materialize + publish (no second decide / no second CAS).
// ---------------------------------------------------------------------------
export async function handleAgentCreationRequestRetryPublish(req: PrimitiveReq): Promise<unknown> {
  const input = GetInput.parse(req.input);
  const userId = actorUserIdOrThrow(req.actor);
  const orgId = actorOrgIdOrThrow(req.actor as ActorEnvelope & { orgId?: string; organizationId?: string });
  if (!isPlatformAdminActor(req.actor)) {
    return { error: "Unauthorized — admin session required to retry a publish." };
  }
  const cur = readAgentCreationRequestById(input.id, orgId);
  if (!cur) return { error: `agent_creation_request '${input.id}' not found` };
  if (cur.status !== "approved") {
    return { error: `request is in status '${cur.status}'; retry-publish is only valid for 'approved'` };
  }
  const blocker = await findPublishBlocker();
  if (blocker) return { ...blocker, request: cur };
  // cinatra#6315 — the retry applies exactly the access the approval stated,
  // checked again as the approval decision checks it. A request without one is
  // not published by a retry.
  const accessTarget = readApprovedAccessTarget(orgId, input.id);
  if (!accessTarget) {
    return {
      code: "access_scope_missing",
      error:
        "This approved request has no recorded access scope, so a retry cannot publish it with the access " +
        "its approval chose. Nothing was published.",
      request: cur,
    };
  }
  const { agentApprovalAccessTargetRefusal, applyAgentApprovalAccess } = await import("../agent-approval-access");
  const targetRefusal = await agentApprovalAccessTargetRefusal({ userId, orgId, isAdmin: true, target: accessTarget });
  if (targetRefusal) return { error: targetRefusal.message, code: targetRefusal.code, request: cur };
  // cinatra#6408 — the retry asks the approval's named-agent question again
  // before anything is installed: an agent it names may have been removed or
  // moved to another version since the approval.
  const named = await refuseUnavailableNamedAgents({
    ...cur.proposalSnapshot, orgId, stage: "retry", viewer: { userId, admin: true },
  });
  if (named) return { ...named, request: cur };
  // The approval's copy question too: a copy the review left out as unchanged
  // must still equal the agent installed here now, or its steps were never
  // reviewed against what would run.
  const changed = await copiesChangedSinceReview(cur.proposalSnapshot.oas, cur.reviewReport, installedAgentFlowReader(orgId));
  if (changed.length > 0) {
    return {
      code: PROPOSAL_COPY_CHANGED_SINCE_REVIEW,
      agents: changed.map((c) => ({ packageName: c.packageName, reason: c.reason })),
      error:
        "This agent cannot be installed: its review left out the steps of " +
        changed.map((c) => `${c.packageName} (${c.reason})`).join(", ") +
        " as an unchanged copy of the installed agent, and that is no longer true. Its steps have to be reviewed " +
        "again: the agent is proposed again, which places the steps again and runs the review. Nothing was installed.",
      request: cur,
    };
  }
  await logAuditEventStrict({
    organizationId: orgId,
    actorPrincipalId: userId,
    actorPrincipalType: "human",
    authSource: "ui",
    resourceType: "agent_creation_request",
    resourceId: input.id,
    operation: "retry_publish",
    decision: "allowed",
    metadata: { snapshotHash: cur.snapshotHash, packageName: cur.packageName },
  });
  // cinatra#6332 — the recorded version (if the registry holds it), else a build
  // now; a row approved by the one-step approval of before installs the version
  // that approval recorded for the trust check.
  let pkg = proposalPackageOf(cur, cur.snapshotHash);
  if (pkg) {
    const inRegistry = await recordedVersionPublished(pkg);
    if (typeof inRegistry === "object") return { error: inRegistry.error, code: "proposal_publish_failed", request: cur };
    if (!inRegistry) pkg = null;
  }
  if (!pkg) {
    const built = await publishProposalPackage({ request: cur, actor: req.actor, orgId });
    if ("error" in built) {
      pkg = built.code === "proposal_version_taken" ? await previouslyRecordedPackage(cur) : null;
      if (!pkg) return { ...refusalFor(built, true), request: cur };
    } else {
      pkg = built.proposalPackage;
    }
  }
  // cinatra#6317 — what holds the name now, asked again before the install.
  const target = await installTargetRefusal({
    packageName: pkg.packageName, version: pkg.packageVersion, orgId, authorId: cur.authorId, updateOf: cur.proposalSnapshot.updateOf,
  });
  if (target) return { ...target, request: cur };
  const result = await installProposalPackage({ pkg, request: cur, adminActor: req.actor, orgId });
  if (result.error) return { error: result.error, request: cur };
  // The stated access is on the agent before the request is marked published;
  // if it cannot be applied the request stays `approved` and can be retried.
  const accessRefusal = await applyAgentApprovalAccess({
    agentTemplateId: await approvedTemplateIdOf(result.publishResult, orgId, cur),
    target: accessTarget,
    userId,
  });
  if (accessRefusal) {
    return {
      code: accessRefusal.code,
      error:
        "The agent is installed, but its access scope could not be applied, so the request stays approved. " +
        "Retry the publish when this is solved.",
      request: cur,
    };
  }
  const published = markAgentCreationRequestPublished({
    id: input.id,
    orgId,
    publishResult: result.publishResult,
  });
  return toEnvelope(published, { accessDecision: { mode: "scoped", target: accessTarget } });
}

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
async function untagProposalVersion(version: ProposalVersion): Promise<{ untagged: boolean; error?: string }> {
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
  const userId = actorUserIdOrThrow(req.actor);
  const orgId = actorOrgIdOrThrow(req.actor as ActorEnvelope & { organizationId?: string });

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

// ---------------------------------------------------------------------------
// cinatra#6332 — a proposal is published to the instance's local registry when
// it is filed or edited; nothing is installed or written to the source tree.
// The row records the version it was published as (name, version, the sha512
// integrity of the bytes this instance sent), bound to the snapshot it was
// built from, under the dist-tag `proposed`. The admin's approval
// installs exactly that version through the install pipeline: only then is the
// publish recorded for the trust check (`recordInstanceLocalPublish`), and the
// pipeline admits nothing but those bytes; `latest` moves to it then. Until then (and after a rejection)
// the version carries no record, so the pipeline refuses it for any install.
// A version the registry already holds is never adopted: its bytes may be other
// content (a rejected proposal's), so an edit must carry a new version.
// ---------------------------------------------------------------------------
type ProposalPackage = {
  stage: "proposal";
  snapshotHash: string;
  packageName: string;
  packageVersion: string;
  integrity: string;
  origin: { destinationId: string | null; scope: string; registryUrl: string };
};

/** The published package the row records for this snapshot, or null. */
function proposalPackageOf(row: AgentCreationRequestRow, snapshotHash: string): ProposalPackage | null {
  const p = row.publishResult as Partial<ProposalPackage> | null;
  if (!p || p.stage !== "proposal" || p.snapshotHash !== snapshotHash || row.snapshotHash !== snapshotHash) return null;
  if (!p.packageName || !p.packageVersion || !/^sha512-/.test(p.integrity ?? "") || !p.origin) return null;
  return p as ProposalPackage;
}

/** The version of a proposal must be an exact semantic version, and its
 *  package.json and the proposal must name the same one. */
function proposalVersionRefusal(packageJson: Record<string, unknown>, packageVersion: string): { error: string; code: string } | null {
  const version = packageJson.version;
  if (typeof version === "string" && semver.valid(version) === version && version === packageVersion) return null;
  return {
    error: `The version must be an exact semantic version and the same in package.json and the proposal (package.json: ${JSON.stringify(version ?? null)}, proposal: ${JSON.stringify(packageVersion)}).`,
    code: "proposal_version_invalid",
  };
}

/** A refusal of the build. `error` may be shown to the author; `adminDetail`
 *  (operator settings, registry answers) only to an administrator. */
type BuildRefusal = { error: string; code: string; adminDetail?: string };

function refusalFor(refusal: BuildRefusal, admin: boolean): { error: string; code: string } {
  const { adminDetail, ...shown } = refusal;
  return admin && adminDetail ? { ...shown, error: `${shown.error} (${adminDetail})` } : shown;
}

/** The bounds of one proposal build (cinatra#6332): the whole build, each
 *  registry request, and the tarball. A build past its time limit is stopped
 *  and releases the queue. Changed by tests only. */
export const proposalBuildLimits = { buildMs: 120_000, registryMs: 60_000, tarballBytes: 5 * 1024 * 1024 };
/** The dist-tag a proposal is published under: `latest` (what an install or an
 *  update by name resolves to) moves only at the approval. */
const PROPOSAL_DIST_TAG = "proposed";

let proposalBuildQueue: Promise<unknown> = Promise.resolve();

/** cinatra#6427 — run a registry change of a proposal's version (a withdrawal's
 *  tag removal) in the proposal build queue, so no build of this process writes
 *  the registry between its read and its write. */
function withProposalBuildQueue<T>(run: () => Promise<T>): Promise<T> {
  const next = proposalBuildQueue.then(run);
  proposalBuildQueue = next.catch(() => undefined);
  return next;
}

/** Build and publish (only) the row's snapshot, one build at a time in this
 *  process; the record lands on the row before the registry write. */
function publishProposalPackage(input: {
  request: AgentCreationRequestRow;
  actor: ActorEnvelope;
  orgId: string;
}): Promise<{ proposalPackage: ProposalPackage } | BuildRefusal> {
  const stop = new AbortController();
  const folder: { dir?: string } = {};
  const removeFolder = () => (folder.dir ? rm(folder.dir, { recursive: true, force: true }).catch(() => undefined) : undefined);
  const run = proposalBuildQueue.then(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<BuildRefusal>((resolve) => {
      timer = setTimeout(() => {
        // The stop aborts the registry requests; the in-process compile cannot
        // be interrupted, so the abandoned build runs on to its next abort
        // point. Its folder goes now, and again when that build settles.
        stop.abort();
        void removeFolder();
        resolve({ error: "The package build took too long and was stopped.", code: "proposal_build_timeout" });
      }, proposalBuildLimits.buildMs);
    });
    const build = buildProposalPackage({ ...input, signal: stop.signal, folder }).finally(removeFolder);
    return Promise.race([build, limit]).finally(() => clearTimeout(timer));
  });
  proposalBuildQueue = run.catch(() => undefined);
  return run;
}

/**
 * The proposal build (cinatra#6332). It writes nothing into the source tree
 * and no database row but the proposal's own: the package is assembled in a
 * private temporary folder (random name, mode 0700, removed at the end) and
 * published from there by the publisher, under the dist-tag `proposed`. The
 * rules are the ones the source tools apply (the definition and manifest
 * normalization, the fixed review rules, the license and name-claim gates, the
 * publisher's own secret scan and compile); no template row is synced.
 */
async function buildProposalPackage(input: {
  request: AgentCreationRequestRow;
  actor: ActorEnvelope;
  orgId: string;
  signal: AbortSignal;
  /** Where the build's folder is named, so a stop can remove it. */
  folder: { dir?: string };
}): Promise<{ proposalPackage: ProposalPackage } | BuildRefusal> {
  const { request, orgId, signal } = input;
  // A proposal whose creation review found a blocker of its fixed rule check
  // (or did not run) is not built.
  const reviewed = reviewApprovalRefusal(request.reviewReport);
  if (reviewed) return { error: reviewed.error, code: reviewed.code };
  const blocker = await findPublishBlocker();
  if (blocker) {
    return {
      error: "This instance cannot publish agents yet; an administrator has to finish its package registry setup.",
      code: blocker.code,
      adminDetail: blocker.error,
    };
  }
  const slug = request.packageSlug;
  const { isSafePathSegment } = await import("@cinatra-ai/registries");
  const { isSlugOfAnotherKind, assertNotReservedAgentPackageName } = await import("../reserved-workspace-slugs");
  if (!isSafePathSegment(slug) || isSlugOfAnotherKind(slug)) {
    return {
      error: `'${slug}' cannot name an agent: it is reserved or names another kind of package. Agent names usually end in "-agent".`,
      code: "proposal_slug_refused",
    };
  }
  const packageName = `@${resolveInstanceVendorSegment()}/${slug}`;
  try {
    assertNotReservedAgentPackageName(packageName);
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err), code: "proposal_slug_refused" };
  }
  const taken = await packageNameTakenRefusal(packageName, {
    orgId, version: request.packageVersion, updateOf: request.proposalSnapshot.updateOf,
  });
  if (taken) return { ...taken, code: "proposal_name_taken" };
  // The version the row shows is the version the registry holds.
  const versionRefusal = proposalVersionRefusal(request.proposalSnapshot.packageJson, request.packageVersion);
  if (versionRefusal) return versionRefusal;
  const version = request.packageVersion;
  const placement = placeSkillTextIntoFlow(request.proposalSnapshot.oas, request.proposalSnapshot.skillMd);
  if (!placement.ok) return { error: placement.error, code: placement.code };
  const oas = structuredClone(placement.oas) as Record<string, unknown>;
  const { validateOasAgentJson } = await import("../validate-agent-json");
  const invalid = validateOasAgentJson(oas, { toolReadings: await (await import("../validate-oas-runtime-invariants")).readOptionalStepToolReadingsFor(oas) });
  if (invalid.length > 0) return { error: `The flow is not valid: ${invalid.join("; ")}`, code: "proposal_build_failed" };
  stripLegacyOasCinatraKeys(oas);
  const { runDeterministicReview } = await import("./agent-source-review-checks");
  const review = runDeterministicReview(oas);
  if (review.blockers.length > 0) {
    return { error: `The flow failed review: ${review.blockers.map((b) => b.message).join("; ")}`, code: "review_blocked" };
  }

  // The destination resolver (resolvePublishDestination) with the local registry fallback.
  const resolved = await resolveAgentPublishConfig("private");
  if ("error" in resolved) {
    return { error: "The package registry of this instance is not available.", code: "publish_settings_unusable", adminDetail: resolved.error };
  }
  const { config } = resolved;
  // cinatra#6400 — a proposal stays unlisted and uninstallable until its
  // approval only where the approved-versions rule applies. On the
  // marketplace's host it does not (the listing and the installers follow the
  // marketplace's rules there), so nothing is built into that registry.
  let sharedWithMarketplace: boolean;
  try {
    const { isMarketplaceRegistryHost } = await import("@/lib/extension-trust-config");
    sharedWithMarketplace = isMarketplaceRegistryHost(config.registryUrl);
  } catch (err) {
    return {
      error: "The package registry of this instance is not available.",
      code: "publish_settings_unusable",
      adminDetail: `the marketplace registry setting could not be read: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (sharedWithMarketplace) {
    return {
      error:
        "This instance's package registry is the marketplace's, so a proposal cannot be published there before an " +
        "administrator approves it. An administrator has to give the instance a registry of its own.",
      code: "proposal_registry_shared_with_marketplace",
      adminDetail: "the publish destination and the marketplace registry are on the same host",
    };
  }
  const packageJson = {
    ...request.proposalSnapshot.packageJson,
    name: packageName,
    cinatra: normalizeCinatraBlockForKind(request.proposalSnapshot.packageJson.cinatra, "agent").block,
  };
  const origin = {
    destinationId: (config as { destinationId?: string }).destinationId ?? null,
    scope: originScopeOfPublishedAgent(packageName, config.packageScope),
    registryUrl: config.registryUrl,
  };
  const dir = await mkdtemp(join(tmpdir(), "cinatra-proposal-"));
  input.folder.dir = dir;
  const scrub = (text: string) => text.split(dir).join("<package>");
  try {
    await chmod(dir, 0o700);
    await mkdir(join(dir, "cinatra"), { mode: 0o700 });
    await writeFile(join(dir, "package.json"), `${JSON.stringify(packageJson, null, 2)}\n`, { mode: 0o600 });
    await writeFile(join(dir, "cinatra", "oas.json"), `${JSON.stringify(oas, null, 2)}\n`, { mode: 0o600 });
    const { detectSpdxLicense } = await import("@cinatra-ai/extensions/license-detection");
    const license = await detectSpdxLicense(dir);
    if (license.tier === "reject" || license.tier === "copyleft") {
      let why = license.tier === "reject" ? license.message : undefined;
      if (license.tier === "reject" && license.reason === "no-text") {
        why =
          'A proposal cannot carry a license file, so "UNLICENSED" and "SEE LICENSE IN <file>" cannot be used here. ' +
          'Write the name of the license in package.json instead, for example "Acme Commercial License" or "MIT".';
      }
      return { error: why ?? "package.json#license must name a license that needs no copyleft acknowledgement (for example MIT).", code: "proposal_license_refused" };
    }
    const { preflightAgentPublishClaim } = await import("../agent-template-identity");
    const claim = await preflightAgentPublishClaim({ agentDir: dir, publisherOrgId: orgId, registry: config });
    if (claim) return { error: claim.error, code: claim.code ?? "proposal_name_taken" };

    let recorded: ProposalPackage | null = null;
    let changed = false;
    const { publishAgentPackageFromGitDir } = await import("../verdaccio/client");
    try {
      const result = await publishAgentPackageFromGitDir(
        {
          agentDir: dir,
          distTag: PROPOSAL_DIST_TAG,
          maxTarballBytes: proposalBuildLimits.tarballBytes,
          signal: AbortSignal.any([signal, AbortSignal.timeout(proposalBuildLimits.registryMs)]),
          beforeRegistryWrite: async (p) => {
            if (signal.aborted) throw new Error("the build was stopped");
            const pkg: ProposalPackage = { stage: "proposal", snapshotHash: request.snapshotHash, ...p, origin };
            if (!recordAgentCreationRequestProposalPackage({ id: request.id, orgId, snapshotHash: request.snapshotHash, proposalPackage: pkg })) {
              changed = true;
              throw new Error("the proposal changed during the build");
            }
            recorded = pkg;
          },
        },
        config,
      );
      if (result.alreadyPublished || !recorded) {
        return {
          error: `${packageName}@${version} is already in the registry, so this proposal cannot be published under that version. Give it a new version.`,
          code: "proposal_version_taken",
        };
      }
    } catch (err) {
      // No half state: a record whose bytes did not reach the registry is cleared.
      if (recorded) {
        recordAgentCreationRequestProposalPackage({ id: request.id, orgId, snapshotHash: request.snapshotHash, proposalPackage: null });
      }
      if (changed) return { error: "The proposal changed while it was built; it was not published.", code: "proposal_changed" };
      const message = scrub(err instanceof Error ? err.message : String(err));
      // The publisher's own refusals (compile, manifest, secrets, size) are the author's to fix.
      return message.startsWith("publishAgentPackageFromGitDir")
        ? { error: `The package could not be built: ${message}`, code: "proposal_build_failed" }
        : { error: "The registry did not take the package.", code: "proposal_publish_failed", adminDetail: message };
    }
    const proposalPackage = recorded as ProposalPackage;
    // cinatra#6427 — the author may have withdrawn the proposal between the
    // record and the registry write (from any process): the version this build
    // just tagged is then taken back here, so it is not offered.
    if (readAgentCreationRequestById(request.id, orgId)?.status === "withdrawn") {
      await untagProposalVersion(proposalPackage);
      return { error: "The proposal was withdrawn while it was built; its version is not offered.", code: "proposal_withdrawn" };
    }
    await logAuditEventStrict({
      organizationId: orgId,
      actorPrincipalId: input.actor.userId,
      actorPrincipalType: "human",
      authSource: "ui",
      resourceType: "agent_creation_request",
      resourceId: request.id,
      operation: "publish_proposal",
      decision: "allowed",
      metadata: { snapshotHash: request.snapshotHash, packageName, packageVersion: version },
    });
    return { proposalPackage };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** A name an agent template or a live installed package already holds is
 *  refused before a proposal build and before an approval, except a higher
 *  version of an installed agent this organization created through the chat,
 *  filed as a new version of exactly that agent (cinatra#6317): that installs
 *  as an update of it. */
async function packageNameTakenRefusal(
  packageName: string,
  update: { orgId: string; version: string; updateOf: RecordedUpdate | null | undefined },
): Promise<{ error: string; adminDetail?: string } | null> {
  try {
    const { readAgentTemplateByPackageName } = await import("../store");
    const { readInstalledExtensionsByPackageName } = await import("@cinatra-ai/extensions/canonical-store");
    const installed = (await readInstalledExtensionsByPackageName(packageName)).some(
      (row) => row.status === "active" || row.status === "locked",
    );
    if (!installed && !(await readAgentTemplateByPackageName(packageName))) return null;
    const chatAgent = await readInstalledChatAgent(packageName, update.orgId);
    if (
      chatAgent && update.updateOf && chatAgent.template.id === update.updateOf.templateId
      && isNewerVersion(update.version, chatAgent)
    ) return null;
    return { error: `package-name collision: '${packageName}' is already used by an installed package or agent_template.` };
  } catch (err) {
    // The read's own text stays in the server log and with an administrator.
    const detail = err instanceof Error ? err.message : String(err);
    console.warn(`[agent_creation_request] package-name collision check for ${packageName} failed:`, detail);
    return { error: "package-name collision check failed, so the package was not published.", adminDetail: detail };
  }
}

/** Whether the recorded version is in the registry (a build that stopped
 *  between the record and the registry write leaves a record without it). */
async function recordedVersionPublished(pkg: ProposalPackage): Promise<boolean | { error: string }> {
  const resolved = await resolveAgentPublishConfig("private");
  if ("error" in resolved) return { error: resolved.error };
  try {
    const { isVersionPublished } = await import("../verdaccio/client");
    return await isVersionPublished(resolved.config, pkg.packageName, pkg.packageVersion, {
      signal: AbortSignal.timeout(proposalBuildLimits.registryMs),
    });
  } catch (err) {
    return { error: `the registry could not be read: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * Install the recorded version through the install pipeline, then: record its
 * origin, move the registry's `latest` to it, mark the namespace as published,
 * and write the approved source into the source tree under the approving
 * administrator (as the approval did before; never for an unapproved proposal).
 */
async function installProposalPackage(input: {
  pkg: ProposalPackage;
  request: AgentCreationRequestRow;
  adminActor: ActorEnvelope;
  orgId: string;
}): Promise<{ error?: string; publishResult?: unknown }> {
  const { pkg, request, adminActor, orgId } = input;
  try {
    await installPublishedAgentThroughPipeline({
      packageName: pkg.packageName,
      packageVersion: pkg.packageVersion,
      integrity: pkg.integrity,
      publisherUserId: adminActor.userId,
      publisherOrgId: orgId,
    });
  } catch (err) {
    return {
      error: `${pkg.packageName}@${pkg.packageVersion} could not be installed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const afterInstall: Array<[string, () => Promise<unknown>]> = [
    ["origin", async () => {
      const { updateAgentTemplateOrigin } = await import("../store");
      const { claimOfAuthorizedTemplate } = await import("../agent-template-identity");
      await updateAgentTemplateOrigin(
        pkg.packageName,
        { packageName: pkg.packageName, version: pkg.packageVersion, ...pkg.origin, visibility: "private", importedFrom: { source: "github", updatePolicy: "manual" } },
        claimOfAuthorizedTemplate({ orgId }),
      );
    }],
    ["latest", async () => {
      const resolved = await resolveAgentPublishConfig("private");
      if ("error" in resolved) throw new Error(resolved.error);
      const { setRegistryDistTag } = await import("../verdaccio/client");
      await setRegistryDistTag({ packageName: pkg.packageName, tag: "latest", version: pkg.packageVersion }, resolved.config);
    }],
    ["namespace", async () => {
      const { markFirstPublishedIfCurrentScope } = await import("@/lib/instance-identity-store");
      markFirstPublishedIfCurrentScope(pkg.packageName);
    }],
    ["source", async () => {
      const placement = placeSkillTextIntoFlow(request.proposalSnapshot.oas, request.proposalSnapshot.skillMd);
      if (!placement.ok) throw new Error(placement.error);
      const { createAgentBuilderPrimitiveHandlers } = await import("./handlers");
      const tools = createAgentBuilderPrimitiveHandlers() as Record<string, (r: PrimitiveReq) => Promise<unknown>>;
      for (const [name, toolInput] of [
        ["agent_source_write", { packageSlug: request.packageSlug, content: JSON.stringify(placement.oas) }],
        ["agent_source_write_files", { packageSlug: request.packageSlug, packageJson: JSON.stringify(request.proposalSnapshot.packageJson) }],
      ] as const) {
        const out = (await tools[name]({ primitiveName: name, input: toolInput, actor: adminActor, mode: "deterministic" })) as { error?: string };
        if (out?.error) throw new Error(`${name}: ${out.error}`);
      }
    }],
  ];
  for (const [step, run] of afterInstall) {
    try {
      await run();
    } catch (err) {
      console.warn(`[agent_creation_request] ${pkg.packageName}@${pkg.packageVersion} is installed; the ${step} step failed:`, err);
    }
  }
  return {
    publishResult: {
      packageName: pkg.packageName,
      packageVersion: pkg.packageVersion,
      integrity: pkg.integrity,
      published: true,
      installed: true,
    },
  };
}

/** A row approved by the one-step approval of before cinatra#6332, whose
 *  version that approval published and recorded for the trust check, but
 *  whose install failed: its retry installs that recorded version. The record
 *  binds name and version, not this row's snapshot: where two rows share slug
 *  and version, it installs the bytes an administrator approved for either of
 *  them (both were approved). */
async function previouslyRecordedPackage(row: AgentCreationRequestRow): Promise<ProposalPackage | null> {
  const packageName = `@${resolveInstanceVendorSegment()}/${row.packageSlug}`;
  const version = (row.proposalSnapshot.packageJson as { version?: unknown }).version;
  if (typeof version !== "string") return null;
  const { readInstanceLocalPublishIntegrity } = await import("@/lib/extension-trust-config");
  const integrity = await readInstanceLocalPublishIntegrity(packageName, version);
  const resolved = await resolveAgentPublishConfig("private");
  if (!integrity || "error" in resolved) return null;
  return {
    stage: "proposal",
    snapshotHash: row.snapshotHash,
    packageName,
    packageVersion: version,
    integrity,
    origin: {
      destinationId: (resolved.config as { destinationId?: string }).destinationId ?? null,
      scope: originScopeOfPublishedAgent(packageName, resolved.config.packageScope),
      registryUrl: resolved.config.registryUrl,
    },
  };
}

// ---------------------------------------------------------------------------
// cinatra#6316 — two rules of the agent source road, kept out of handlers.ts
// (which is at its size ceiling); agent_source_write_files and
// agent_source_publish call them.
//
// 1. An agent package carries no skill (#2086 / #2089: the install pipeline
//    refuses an agent that ships a SKILL.md). Its instructions live in its
//    flow, in the model step's system_prompt; knowledge belongs in its own
//    skill package.
// 2. A package published to the instance's own registry (the private
//    destination) installs through the shared install road, like every other
//    package: the pipeline stores it, writes its install record and runs the
//    install gates, then the agent handler writes the template row from the
//    stored bytes. A direct install left no install record, so the boot rebuild
//    could not restore the agent on a new data volume.
// ---------------------------------------------------------------------------

/**
 * The refusal of the SKILL.md text a write sends, or null. A kind that writes
 * one (skill, artifact) requires it; an agent package refuses any non-blank text.
 */
export function refuseSkillMdInAgentPackage(
  skillMd: unknown,
  writesSkillMd = false,
): { error: string; code?: "skill_md_in_agent_package" } | null {
  if (writesSkillMd) return skillMd ? null : { error: "skillMd is required (Markdown string)." };
  if (typeof skillMd !== "string" || skillMd.trim() === "") return null;
  return {
    error:
      "An agent package carries no SKILL.md. Put the agent's instructions into the system_prompt of its " +
      "model step in the flow (agent_source_write) and call agent_source_write_files without skillMd; " +
      "knowledge the agent needs belongs in its own skill package, declared as a dependency.",
    code: "skill_md_in_agent_package",
  };
}

/**
 * cinatra#6407: the refusal of the install guard (`agentDependencies:
 * "refuse"`: an agent this package depends on is not installed at the planned
 * version) in a tool's error form, or null for any other error.
 */
export function agentDependencyRefusalOf(err: unknown): { error: string; code: string } | null {
  const code = (err as { code?: unknown } | null)?.code;
  return code === "AGENT_DEPENDENCY_NOT_INSTALLED" && err instanceof Error ? { error: err.message, code } : null;
}

/**
 * Install a package just published to the private destination through the
 * shared install road, then give its template the publisher and the published
 * status the direct install gave it. Throws what the road throws (an identity
 * conflict included).
 *
 * Before the install it records the publish (name, version, the integrity of
 * the bytes this instance sent): the install pipeline admits an unsigned
 * package from the local registry only when it resolves exactly those bytes
 * (`recordInstanceLocalPublish` in `@/lib/extension-trust-config`). With no integrity nothing is recorded and
 * the pipeline refuses the unsigned package, as it refuses any other.
 *
 * A package that already has a live install row is installed as an UPDATE
 * (the edit-and-republish case): a plain install over a live row is "already
 * installed" to the dispatcher and would keep the old version.
 *
 * cinatra#6407: it installs nothing but this package's own agent. An agent it
 * depends on must already be installed at the planned version; otherwise the
 * install is refused before any work and that agent is not fetched. Other
 * kinds of dependency install as before.
 */
export async function installPublishedAgentThroughPipeline(input: {
  packageName: string;
  packageVersion: string;
  integrity: string | undefined;
  publisherUserId: string | undefined;
  publisherOrgId: string | undefined;
}): Promise<void> {
  const { packageName, packageVersion, integrity, publisherUserId, publisherOrgId } = input;
  if (integrity) {
    const { recordInstanceLocalPublish } = await import("@/lib/extension-trust-config");
    await recordInstanceLocalPublish({ packageName, version: packageVersion, integrity });
  }
  const { readInstalledExtensionsByPackageName } = await import("@cinatra-ai/extensions/canonical-store");
  const live = (await readInstalledExtensionsByPackageName(packageName)).some(
    (row) => row.status === "active" || row.status === "locked",
  );
  await import("@cinatra-ai/extensions/handler-bootstrap");
  const { installExtensionWithDependencies } = await import("@/lib/extension-install-batch");
  await installExtensionWithDependencies({
    packageName,
    version: packageVersion,
    ...(live ? { rootAction: "update" as const } : {}),
    actor: {
      actorType: "human",
      source: "ui",
      ...(publisherUserId ? { userId: publisherUserId } : {}),
      orgId: publisherOrgId ?? null,
    },
    ...(publisherOrgId
      ? { rowOwnership: { ownerLevel: "organization" as const, ownerId: publisherOrgId, organizationId: publisherOrgId } }
      : {}),
    allowedRootKinds: ["agent"],
    // cinatra#6407 — this install installs no other agent (and updates none).
    agentDependencies: "refuse",
  });
  const { readAgentTemplateByPackageName, updateAgentTemplate } = await import("../store");
  const { claimOfAuthorizedTemplate } = await import("../agent-template-identity");
  const installed = await readAgentTemplateByPackageName(packageName);
  if (installed) {
    await updateAgentTemplate(
      installed.id,
      { ...(publisherUserId ? { creatorId: publisherUserId } : {}), status: "published" },
      claimOfAuthorizedTemplate({ orgId: publisherOrgId ?? null }),
    );
  }
}

// ---------------------------------------------------------------------------
// cinatra#6407 — a new agent may name only agents that are installed here and
// approved (maintainer decision of 2026-12-19).
//
// A new agent's flow can name another agent in two places:
//   - a subflow that carries the other agent's steps: a `FlowNode` whose
//     `metadata.cinatra.packageName` names it (the compiler makes that name the
//     step's `childAgent.packageName`), and an `A2AAgent` component whose
//     `metadata.cinatra.packageName` names it;
//   - its package.json: a `cinatra.dependencies` entry of `kind: "agent"`, or an
//     entry of the legacy `cinatra.agentDependencies` map (read through the
//     shared manifest reader, `parseManifestDependencyEdges`).
// Every agent named there must be installed on this instance at a version that
// passed the install's trust check (`readInstalledAgentTrust`), or that shipped
// with the instance: an agent from the instance's own local registry, one from
// the marketplace, and one shipped in the image or synced from the development
// lock (`shippedRowImage`) all count; a
// proposal that waits for a decision or was rejected, an agent that is not
// installed and an invented name do not. The two lists must agree: an agent a
// subflow uses is declared as an agent dependency, and a declared agent
// dependency is used by a subflow.
//
// The proposal is refused with each agent named and the reason; the approval
// asks the same question again before anything is decided. The approval itself
// installs nothing but the new agent (`installPublishedAgentThroughPipeline`
// refuses to install or update any other agent), so a named agent that is not
// installed is never fetched. Dependencies of other kinds keep their behaviour.
// ---------------------------------------------------------------------------

export const PROPOSAL_NAMES_UNAVAILABLE_AGENT = "proposal_names_unavailable_agent" as const;
export const PROPOSAL_AGENT_LISTS_DISAGREE = "proposal_agent_lists_disagree" as const;
export const PROPOSAL_DEPENDENCIES_INVALID = "proposal_dependencies_invalid" as const;
export const PROPOSAL_COPY_CHANGED_SINCE_REVIEW = "proposal_copy_changed_since_review" as const;
export const PROPOSAL_AGENT_VERSION_NOT_INSTALLED = "proposal_agent_version_not_installed" as const;

export type NamedAgentRefusal = {
  error: string;
  code:
    | typeof PROPOSAL_NAMES_UNAVAILABLE_AGENT
    | typeof PROPOSAL_AGENT_LISTS_DISAGREE
    | typeof PROPOSAL_DEPENDENCIES_INVALID
    | typeof PROPOSAL_AGENT_VERSION_NOT_INSTALLED;
  agents?: Array<{ packageName: string; reason: string }>;
};

type InstalledAgentTrust = import("@/lib/extension-install-anchor").InstalledAgentTrust;

type DependencyEdge = {
  packageName: string;
  kind?: string;
  requirement?: string;
  edgeType?: string;
  versionConstraint?: { kind: string; range?: string; version?: string; ref?: string };
};

export type NamedAgentDeps = {
  readInstalled: (packageName: string, orgId: string) => Promise<InstalledAgentTrust>;
  /** The organization's agent proposals: the names each is known by (the
   *  proposed name and the name it is published under here) and its state. */
  listProposals: (orgId: string) => Promise<Array<{ names: string[]; status: string; authorId: string }>>;
  parseEdges: (packageJson: unknown) => Promise<DependencyEdge[]>;
  /** The installer's own rule for the edges it resolves and installs
   *  (`isAutoInstallableEdge`: required, not peer); only those are pinned by the
   *  install, so only those have their version checked here. */
  isAutoInstallableEdge: (edge: DependencyEdge) => Promise<boolean>;
  /**
   * The version the install road takes for an agent dependency's constraint
   * (an exact version or a range), by the planner's own rule: the registry's
   * answer (the highest version it lists in the range); when it lists none in
   * a range, the installed version if that satisfies the range and the registry
   * still carries it (cinatra#6400). `version: null` when the install can take
   * no version. `notKnown` on the gatekept install road: there the version comes
   * from the marketplace's exact-pinned closure of the install batch's root,
   * which does not exist before the approval's install, so it is not refused
   * here (the install guard still refuses another version). Throws when the
   * registry cannot be read.
   */
  resolveVersion: (
    packageName: string,
    constraint: string,
    installed: string | null,
  ) => Promise<{ version: string | null } | "notKnown">;
};

/**
 * The agents a flow's subflows name. `own` collects the new agent's own steps
 * only: a copy of an installed agent's steps (a Flow below the root that
 * records its source, cinatra#6408) names that agent's subflows, not this
 * agent's. Without `own`, the names inside copies are collected too.
 */
function collectFlowNames(node: unknown, out: Set<string>, own = false, root = true): void {
  if (Array.isArray(node)) {
    for (const item of node) collectFlowNames(item, out, own, false);
    return;
  }
  if (!node || typeof node !== "object") return;
  if (own && !root && isEmbeddedCopy(node)) return;
  const record = node as Record<string, unknown>;
  if (record.component_type === "FlowNode" || record.component_type === "A2AAgent") {
    const cinatra = (record.metadata as { cinatra?: { packageName?: unknown } } | undefined)?.cinatra;
    if (typeof cinatra?.packageName === "string" && cinatra.packageName.trim() !== "") out.add(cinatra.packageName);
  }
  for (const value of Object.values(record)) collectFlowNames(value, out, own, false);
}

function cinatraBlockOf(packageJson: unknown): Record<string, unknown> | null {
  const parsed = typeof packageJson === "string" ? safeParse(packageJson) : packageJson;
  const cinatra = (parsed as { cinatra?: unknown } | null | undefined)?.cinatra;
  return cinatra && typeof cinatra === "object" ? (cinatra as Record<string, unknown>) : null;
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** The agents a proposal names: in its flow (subflows) and in its package.json. */
export async function namedAgentsOf(
  oas: unknown,
  packageJson: unknown,
  parseEdges: NamedAgentDeps["parseEdges"],
  isAutoInstallableEdge: NamedAgentDeps["isAutoInstallableEdge"] = async () => false,
): Promise<{
  subflows: string[];
  dependencies: string[];
  inCopies: string[];
  /** Per declared agent dependency the install resolves (`isAutoInstallableEdge`),
   *  its constraint as the install reads it (the range, or the exact version);
   *  null for a git reference. */
  constraints: Record<string, string | null>;
  /** cinatra.dependencies entries without a `kind` (the legacy map's names excepted). */
  withoutKind: string[];
}> {
  const flow = new Set<string>();
  collectFlowNames(oas, flow, true);
  const everywhere = new Set<string>();
  collectFlowNames(oas, everywhere);
  const cinatra = cinatraBlockOf(packageJson);
  const declares = cinatra !== null && (cinatra.dependencies !== undefined || cinatra.agentDependencies !== undefined);
  const dependencies = new Set<string>();
  const constraints: Record<string, string | null> = {};
  const withoutKind: string[] = [];
  if (declares) {
    const parsed = typeof packageJson === "string" ? safeParse(packageJson) : packageJson;
    const legacy = cinatra!.agentDependencies;
    const legacyNames =
      legacy && typeof legacy === "object" && !Array.isArray(legacy) ? Object.keys(legacy as object) : [];
    for (const edge of await parseEdges(parsed)) {
      if (edge.kind === "agent" || legacyNames.includes(edge.packageName)) {
        dependencies.add(edge.packageName);
        if (!(await isAutoInstallableEdge(edge))) continue;
        const vc = edge.versionConstraint;
        constraints[edge.packageName] =
          vc?.kind === "semver-range" ? (vc.range ?? null) : vc?.kind === "exact" ? (vc.version ?? null) : null;
      } else if (edge.kind === undefined) {
        // cinatra#6408: the install reads the kind of such an entry from the
        // package itself, so it may be an agent; this check cannot tell.
        withoutKind.push(edge.packageName);
      }
    }
  }
  return {
    subflows: [...flow].sort(),
    dependencies: [...dependencies].sort(),
    inCopies: [...everywhere].filter((n) => !flow.has(n)).sort(),
    constraints,
    withoutKind: withoutKind.sort(),
  };
}

async function defaultNamedAgentDeps(): Promise<NamedAgentDeps> {
  return {
    readInstalled: async (packageName, orgId) => {
      const { readInstalledAgentTrust } = await import("@/lib/extension-install-anchor");
      const { isShippedRowSource, shippedRowImage } = await import("../install-from-package");
      return readInstalledAgentTrust(packageName, orgId, {
        isShippedRow: isShippedRowSource,
        shippedImage: async (row) => (await shippedRowImage(row, "agent")) !== null,
      });
    },
    listProposals: async (orgId) => {
      const { listAgentCreationRequests } = await import("@/lib/agent-creation-requests-store");
      let vendor: string | null = null;
      try {
        const { resolveInstanceVendorSegment } = await import("./agent-source-paths");
        vendor = resolveInstanceVendorSegment();
      } catch {
        vendor = null;
      }
      return listAgentCreationRequests({ orgId, status: "all", limit: 1000 }).map((row) => ({
        names: [row.packageName, ...(vendor ? [`@${vendor}/${row.packageSlug}`] : [])],
        status: row.status,
        authorId: row.authorId,
      }));
    },
    parseEdges: async (packageJson) => {
      // Dynamic import: @cinatra-ai/agents -> @cinatra-ai/extensions is a static cycle.
      const { parseManifestDependencyEdges } = await import("@cinatra-ai/extensions/manifest-dependencies");
      return parseManifestDependencyEdges(packageJson).edges;
    },
    isAutoInstallableEdge: async (edge) => {
      const { isAutoInstallableEdge } = await import("@cinatra-ai/extensions/dependency-closure");
      return isAutoInstallableEdge(edge as Parameters<typeof isAutoInstallableEdge>[0]);
    },
    resolveVersion: async (packageName, constraint, installed) => {
      // The gatekept road pins members from the marketplace closure of the
      // batch's root, read under its grant: not known before that install.
      const { isGatekeptInstallEnabled } = await import("@/lib/gatekept-install");
      if (isGatekeptInstallEnabled()) return "notKnown";
      // The planner's registry read (`fetchSummary` of the install batch) and
      // its cinatra#6400 fallback, so the proposal and the install agree.
      const { fetchRegistryExtensionSummary } = await import("@/lib/extension-install-batch");
      const { NO_SATISFYING_VERSION_CODE } = await import("@/lib/extension-dependency-plan");
      try {
        return { version: (await fetchRegistryExtensionSummary(packageName, constraint)).resolvedVersion };
      } catch (err) {
        if ((err as { code?: unknown } | null)?.code !== NO_SATISFYING_VERSION_CODE) throw err;
        const { maxSatisfyingVersion } = await import("@cinatra-ai/registries");
        if (installed === null || maxSatisfyingVersion([installed], constraint) !== installed) return { version: null };
        try {
          const exact = await fetchRegistryExtensionSummary(packageName, installed);
          return { version: exact.resolvedVersion === installed ? installed : null };
        } catch {
          return { version: null };
        }
      }
    },
  };
}

/** The detailed reason an agent is not available, and whether it comes from a
 *  proposal (a member may read that only about a proposal of their own). */
function reasonOf(
  trust: InstalledAgentTrust,
  proposal: { status: string } | undefined,
): { detail: string; fromProposal: boolean } | null {
  if (trust.state === "installed-trusted") return null;
  if (trust.state === "installed-untrusted") return { detail: `not approved: ${trust.reason}`, fromProposal: false };
  if (proposal && (proposal.status === "proposed" || proposal.status === "draft")) {
    return { detail: "not approved: it is a proposal that waits for a decision", fromProposal: true };
  }
  if (proposal && proposal.status === "rejected") {
    return { detail: "not approved: its proposal was rejected", fromProposal: true };
  }
  return { detail: "not installed on this instance", fromProposal: false };
}

/** What a member who is not an administrator reads about a named agent: the
 *  install state and the trust check's reason carry operator settings and read
 *  errors, and another member's proposal is not theirs to see. */
const NAMED_AGENT_MEMBER_REASON = "not installed on this instance at an approved version";

/**
 * The refusal of a proposal (or of its approval) that names an agent which is
 * not installed here at an approved version, or whose two lists of agents
 * disagree; null when it names none or all of them are available. Reads
 * nothing when the proposal names no agent.
 */
export async function refuseUnavailableNamedAgents(input: {
  oas: unknown;
  packageJson: unknown;
  orgId: string;
  /** `retry`: the retry of an approved proposal's failed install asks the
   *  approval's question again (cinatra#6408). */
  stage: "proposal" | "approval" | "retry";
  /** Who asks: an administrator reads every detail; a member reads, per named
   *  agent, its name and one generic reason, or the state of a proposal of
   *  their own (the proposal list and get tools show a member only their own). */
  viewer: { userId: string; admin: boolean };
  deps?: NamedAgentDeps;
}): Promise<NamedAgentRefusal | null> {
  const verb = input.stage === "approval" ? "approved" : input.stage === "retry" ? "installed" : "proposed";
  const after =
    input.stage === "approval"
      ? " Nothing was decided and nothing was installed."
      : input.stage === "retry"
        ? " Nothing was installed."
        : " The proposal was not saved.";
  const flow = new Set<string>();
  collectFlowNames(input.oas, flow);
  const cinatra = cinatraBlockOf(input.packageJson);
  if (flow.size === 0 && (cinatra === null || (cinatra.dependencies === undefined && cinatra.agentDependencies === undefined))) {
    return null;
  }
  const deps = input.deps ?? (await defaultNamedAgentDeps());
  let named: Awaited<ReturnType<typeof namedAgentsOf>>;
  try {
    named = await namedAgentsOf(input.oas, input.packageJson, deps.parseEdges, deps.isAutoInstallableEdge);
  } catch (err) {
    return {
      code: PROPOSAL_DEPENDENCIES_INVALID,
      error:
        `This agent cannot be ${verb}: the dependencies in its package.json cannot be read ` +
        `(${err instanceof Error ? err.message : String(err)}).${after}`,
    };
  }
  // cinatra#6408: an entry without a kind is not guessed to be or not to be an
  // agent; it is refused, and the author declares its kind.
  if (named.withoutKind.length > 0) {
    return {
      code: PROPOSAL_DEPENDENCIES_INVALID,
      agents: named.withoutKind.map((packageName) => ({ packageName, reason: "declared without a kind" })),
      error:
        `This agent cannot be ${verb}: its package.json declares ${named.withoutKind.join(", ")} in ` +
        "cinatra.dependencies without a kind, so this check cannot tell whether it names an agent. Declare the " +
        'kind of each dependency: "agent" for an installed agent the flow uses in a subflow, otherwise the kind ' +
        `of that package (skill, connector, artifact).${after}`,
    };
  }
  // The agents the copies of installed agents name are checked too; only the
  // new agent's own subflows have to agree with its declared dependencies.
  const all = [...new Set([...named.subflows, ...named.dependencies, ...named.inCopies])].sort();
  if (all.length === 0) return null;

  let proposals: Array<{ names: string[]; status: string; authorId: string }> = [];
  try {
    proposals = await deps.listProposals(input.orgId);
  } catch {
    proposals = [];
  }
  const proposalFor = (name: string) => proposals.find((p) => p.names.includes(name));

  const unavailable: Array<{ packageName: string; reason: string; detail: string }> = [];
  const installedVersions = new Map<string, string | null>();
  for (const packageName of all) {
    const proposal = proposalFor(packageName);
    const trust = await deps.readInstalled(packageName, input.orgId);
    if (trust.state === "installed-trusted") installedVersions.set(packageName, trust.version);
    const reason = reasonOf(trust, proposal);
    if (!reason) continue;
    const own = reason.fromProposal && proposal?.authorId === input.viewer.userId;
    unavailable.push({
      packageName,
      reason: input.viewer.admin || own ? reason.detail : NAMED_AGENT_MEMBER_REASON,
      detail: reason.detail,
    });
  }
  if (unavailable.length > 0) {
    const details = unavailable.map((a) => `${a.packageName}: ${a.detail}`).join("; ");
    // The detail always reaches the server log; the answer carries it for an
    // administrator only (refusalFor, as for a build refusal).
    console.warn(`[agent_creation_request] ${input.stage} refused, named agents not available: ${details}`);
    const shown = refusalFor(
      {
        code: PROPOSAL_NAMES_UNAVAILABLE_AGENT,
        error:
          `This agent cannot be ${verb}: it names ${unavailable.length === 1 ? "an agent" : "agents"} that ` +
          `${unavailable.length === 1 ? "is" : "are"} not available here. A new agent may use only agents that are ` +
          "installed on this instance at an approved version. " +
          unavailable.map((a) => `${a.packageName}: ${a.reason}.`).join(" ") +
          " An administrator has to install or approve it first, or the flow has to do without it." +
          after,
        ...(unavailable.some((a) => a.reason !== a.detail) ? { adminDetail: details } : {}),
      },
      input.viewer.admin,
    );
    return {
      code: PROPOSAL_NAMES_UNAVAILABLE_AGENT,
      error: shown.error,
      agents: unavailable.map(({ packageName, reason }) => ({ packageName, reason })),
    };
  }

  const declared = new Set(named.dependencies);
  const used = new Set(named.subflows);
  const undeclared = named.subflows.filter((n) => !declared.has(n));
  const unused = named.dependencies.filter((n) => !used.has(n));
  if (undeclared.length > 0 || unused.length > 0) {
    return {
      code: PROPOSAL_AGENT_LISTS_DISAGREE,
      agents: [
        ...undeclared.map((packageName) => ({ packageName, reason: "used in a subflow, not declared as an agent dependency" })),
        ...unused.map((packageName) => ({ packageName, reason: "declared as an agent dependency, used in no subflow" })),
      ],
      error:
        `This agent cannot be ${verb}: the agents its flow uses and the agents its package.json declares must be ` +
        "the same." +
        (undeclared.length > 0
          ? ` Used in a subflow but not declared in cinatra.dependencies with kind "agent": ${undeclared.join(", ")}.`
          : "") +
        (unused.length > 0 ? ` Declared as an agent dependency but used in no subflow: ${unused.join(", ")}.` : "") +
        after,
    };
  }

  // cinatra#6408: the install of the new agent takes each agent dependency at
  // the version the install road resolves for its declared range (the highest
  // the registry lists in it), and it installs or updates no other agent. So
  // the version installed here must be that version; otherwise the approval's
  // install would be refused after the decision. An installed row without a
  // registry version (a development checkout's own) is present for any range,
  // as the planner reads it. Only the edges the install resolves are checked
  // (required, not peer); on the gatekept road the version is not known before
  // the install, and nothing is refused here.
  const mismatched: Array<{ packageName: string; reason: string; detail: string }> = [];
  for (const packageName of named.dependencies) {
    const installed = installedVersions.get(packageName) ?? null;
    // Not resolved by the install (optional or peer): any installed version stays.
    if (installed === null || !(packageName in named.constraints)) continue;
    const constraint = named.constraints[packageName] ?? null;
    if (constraint === null) {
      const reason = "its declared version is not a registry version or range; the install takes registry versions only";
      mismatched.push({ packageName, reason, detail: reason });
      continue;
    }
    let takes: string | null;
    try {
      const resolved = await deps.resolveVersion(packageName, constraint, installed);
      if (resolved === "notKnown") continue;
      takes = resolved.version;
    } catch (err) {
      mismatched.push({
        packageName,
        reason: `the version the install takes for ${constraint} cannot be read now`,
        detail: `the version the install takes for ${constraint} cannot be read (${err instanceof Error ? err.message : String(err)})`,
      });
      continue;
    }
    if (takes === installed) continue;
    const reason =
      takes === null
        ? `installed at ${installed}, and the registry has no version in ${constraint} that the install can take`
        : `installed at ${installed}, but the install takes ${takes} for ${constraint} (the highest version the registry has in it)`;
    mismatched.push({ packageName, reason, detail: reason });
  }
  if (mismatched.length > 0) {
    const details = mismatched.map((a) => `${a.packageName}: ${a.detail}`).join("; ");
    console.warn(`[agent_creation_request] ${input.stage} refused, agent versions: ${details}`);
    const shown = refusalFor(
      {
        code: PROPOSAL_AGENT_VERSION_NOT_INSTALLED,
        error:
          `This agent cannot be ${verb}: its install would take another version of an agent it uses than the one ` +
          "installed here, and that install installs or updates no other agent. " +
          mismatched.map((a) => `${a.packageName}: ${a.reason}.`).join(" ") +
          " Declare a range that admits only the installed version, or an administrator updates the installed " +
          "agent to that version first." +
          after,
        ...(mismatched.some((a) => a.reason !== a.detail) ? { adminDetail: details } : {}),
      },
      input.viewer.admin,
    );
    return {
      code: PROPOSAL_AGENT_VERSION_NOT_INSTALLED,
      error: shown.error,
      agents: mismatched.map(({ packageName, reason }) => ({ packageName, reason })),
    };
  }
  return null;
}

/** The answer of a proposal whose installed agents' steps the host cannot place (cinatra#6408). */
function placementRefusalOf(refusal: PlacementRefusal): PlacementRefusal {
  console.warn(`[agent_creation_request] proposal refused, ${refusal.code}: ${refusal.agents.map((a) => `${a.packageName}: ${a.reason}`).join("; ")}`);
  return { error: refusal.error, code: refusal.code, agents: refusal.agents };
}

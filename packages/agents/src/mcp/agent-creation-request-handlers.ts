import "server-only";

import { z } from "zod";
import {
  createAgentCreationRequest,
  readAgentCreationRequestById,
  listAgentCreationRequests,
  editRejectedRequest,
  decideAgentCreationRequestCas,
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
  readConnectorConfigFromDatabase,
} from "@/lib/database";
import { countOtherPlatformAdmins, readUserIsPlatformAdmin } from "@/lib/better-auth-db";
import { logAuditEventStrict } from "@/lib/authz/audit";
import {
  AgentApprovalAccessTargetSchema,
  type AgentApprovalAccessDecision,
} from "../auth-policy-types";
import { reviewApprovalRefusal } from "../review-merge";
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

function collectAgentComponents(node: unknown, out: Record<string, unknown>[]): void {
  if (Array.isArray(node)) {
    for (const item of node) collectAgentComponents(item, out);
    return;
  }
  if (!node || typeof node !== "object") return;
  const record = node as Record<string, unknown>;
  if (record.component_type === "Agent") out.push(record);
  for (const value of Object.values(record)) collectAgentComponents(value, out);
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
});

const EditInput = z.object({
  id: z.string().min(1),
  packageVersion: z.string().min(1).optional(),
  oas: z.unknown().optional(),
  packageJson: z.unknown().optional(),
  skillMd: z.string().nullable().optional(),
});

const ListInput = z.object({
  status: z.enum(["draft", "proposed", "approved", "rejected", "published", "all"]).optional(),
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
// For a platform_admin author the documented "instant grant" fires (issue
// #382): the proposal is immediately auto-approved + published under the admin
// actor via the SAME gated approve→publish pipeline the reviewer decide path
// uses — the admin publishes directly rather than waiting on the approvals UI.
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
  // cinatra#6316 — refused before anything is saved when the skill text has no
  // unambiguous place in the flow.
  const placement = placeSkillTextIntoFlow(snapshot.oas, snapshot.skillMd);
  if (!placement.ok) return { error: placement.error, code: placement.code };
  // cinatra#6332 — the version the row shows is the version that is published.
  const versionRefusal = proposalVersionRefusal(snapshot.packageJson, input.packageVersion);
  if (versionRefusal) return versionRefusal;

  // Early collision feedback (best-effort UX — the hard block runs at publish).
  // Importing readAgentTemplates lazily avoids a circular handlers.ts dep.
  let collisionWarning: string | undefined;
  try {
    const { readAgentTemplates } = await import("../store");
    const templates = await readAgentTemplates();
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
        oasJson: JSON.stringify(input.oas),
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
    } as any)) as Record<string, unknown>;
    reviewReport = { ...reviewResult, ...(collisionWarning ? { collisionWarning } : {}) };
  } catch (err) {
    // Non-fatal — admins can still decide on the proposal; surface the failure.
    reviewReport = {
      ...(collisionWarning ? { collisionWarning } : {}),
      reviewError: err instanceof Error ? err.message : String(err),
    };
  }

  const saved = createAgentCreationRequest({
    orgId,
    authorId: userId,
    packageSlug: input.packageSlug,
    packageName: input.packageName,
    packageVersion: input.packageVersion,
    proposalSnapshot: snapshot,
    reviewReport,
  });
  // cinatra#6332 — the proposal is published to the local registry now, not
  // installed; a build error is answered here, before an admin decides. (The
  // instant grant below publishes it before its approval is recorded.)
  let row = saved;
  if (!isPlatformAdminActor(req.actor) || req.actor.delegatedRestricted === true) {
    const built = await publishProposalPackage({ request: saved, actor: req.actor, orgId });
    if ("error" in built) {
      return toEnvelope(saved, {
        ...(collisionWarning ? { collisionWarning } : {}),
        buildError: refusalFor(built, isPlatformAdminActor(req.actor)),
      });
    }
    row = { ...saved, publishResult: built.proposalPackage };
  }

  // Admin "instant grant" (issue #382): when the authoring actor is a
  // platform_admin, the documented design is that the admin publishes DIRECTLY
  // — they do not queue behind a manual approval step (the approvals UI exists
  // for NON-admin proposals). Since the live agent_source_* tools are
  // intentionally NOT chat-reachable (prompt-injection boundary), the faithful
  // way to honor "admin publishes directly" from the chat-authoring surface is
  // to auto-approve+publish the freshly-created proposal under the admin actor,
  // reusing the SAME gated approve→publish pipeline the reviewer decide path
  // uses (collision checks, private-scoped publish, strict audit). This does
  // NOT widen who can publish: only platform_admin — exactly the role
  // agent_creation_request_decide already authorizes — reaches this branch.
  //
  // The reviewer self-approval guard is deliberately NOT applied here: it
  // protects the approvals-UI reviewer from rubber-stamping their own
  // proposal, which is a different concern from an admin publishing the agent
  // they authored. A NON-admin actor falls through and returns the `proposed`
  // row unchanged (the proposal still queues for admin review).
  //
  // EXCEPTION (cinatra#538): the instant grant is withheld for delegated-CHAT
  // callers. The chat model can call `agent_creation_request_propose`
  // repeatedly in a single turn; with instant-publish ON that produced N
  // auto-published versions per "create" confirmation. From chat we always
  // return a `proposed` row; the admin then publishes deliberately via the
  // Approvals UI (agent_creation_request_decide — which permits single-admin
  // self-approval when there is no other reviewer, so this does NOT reintroduce
  // the #382/#392 deadlock). Non-delegated admin authoring (UI) keeps the
  // instant grant.
  if (isPlatformAdminActor(req.actor) && req.actor.delegatedRestricted !== true) {
    const grant = (await approveAndPublishCreationRequest({
      current: row,
      adminActor: req.actor,
      orgId,
      decidedBy: userId,
      expectedSnapshotHash: row.snapshotHash,
      decisionOrigin: "admin_authoring_instant_grant",
      // cinatra#1327 fork: a chat surface cannot show the access-scope dialog,
      // so the documented platform_admin instant grant (cinatra#382) keeps its
      // pre-existing default access — no explicit org/team/project scope is
      // written here. Behavior is deliberately UNCHANGED; the required
      // access-scope step is added to the approvals-UI reviewer path only.
      accessDecision: { mode: "instant_grant_default" },
    })) as {
      error?: string;
      code?: string;
      request?: unknown;
      structuredContent?: Record<string, unknown>;
    };
    // Refused before the approval (cinatra#6177): the proposal above is saved
    // and stays `proposed`, so name it. The answer keeps no `request`, which
    // means an approval that is recorded.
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
    // Success: the proposal was auto-approved + published. Re-attach the
    // collisionWarning meta (best-effort) so the chat surface keeps parity
    // with the non-admin propose response shape.
    if (collisionWarning && grant.structuredContent) {
      grant.structuredContent = { ...grant.structuredContent, collisionWarning };
    }
    return grant;
  }

  return toEnvelope(row, collisionWarning ? { collisionWarning } : undefined);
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
  const editedVersion = newSnapshot.packageJson.version;
  const editVersionRefusal = proposalVersionRefusal(newSnapshot.packageJson, typeof editedVersion === "string" ? editedVersion : "");
  if (editVersionRefusal) return editVersionRefusal;
  const editPlacement = placeSkillTextIntoFlow(newSnapshot.oas, newSnapshot.skillMd);
  if (!editPlacement.ok) return { error: editPlacement.error, code: editPlacement.code };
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
    } as any)) as unknown;
  } catch {
    editReviewReport = { reviewError: "edit-time review failed; admin should decide based on the snapshot." };
  }
  try {
    const row = editRejectedRequest({
      id: input.id,
      orgId,
      authorId: userId,
      newSnapshot,
      newReviewReport: editReviewReport,
      packageVersion: editedVersion as string,
    });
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
   *  decided who can access the agent. `scoped` carries the reviewer's chosen
   *  org/team/project target; the actual access WRITE happens in the app layer
   *  (decision-helpers.ts, via setExtensionInstallAccess — the agents package
   *  cannot import @cinatra-ai/extensions), keyed by the `agentTemplateId`
   *  returned in the success envelope. `instant_grant_default` is the
   *  documented platform_admin chat instant grant, which keeps the pre-existing
   *  default access unchanged (a chat surface cannot show the scope dialog). */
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
    const taken = await packageNameTakenRefusal(pkg.packageName);
    if (taken) return refusalFor({ ...taken, code: "proposal_name_taken" }, true);
  }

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
      // audit trail shows WHO the agent was scoped to (or that the documented
      // instant-grant default was kept).
      accessScope:
        accessDecision.mode === "scoped"
          ? { level: accessDecision.target.level, id: accessDecision.target.id }
          : "instant_grant_default",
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

  // Resolve the published agent_template's canonical id so the app-layer caller
  // (decision-helpers.ts) can persist the chosen access scope through the SAME
  // install path (setExtensionInstallAccess, kind "agent_template"). The agents
  // package cannot import @cinatra-ai/extensions (it would create a package
  // cycle — extensions depends on agents), so the persistence is performed one
  // layer up; this envelope hands it the template id + the decision it must
  // apply. `instant_grant_default` needs no scope write.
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
  const publishedPackageName =
    (result.publishResult as { packageName?: string | null } | undefined)?.packageName ?? null;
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
  if (!agentTemplateId && accessDecision.mode === "scoped") {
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
  return toEnvelope(published, {
    agentTemplateId,
    accessDecision,
  });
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
  const result = await installProposalPackage({ pkg, request: cur, adminActor: req.actor, orgId });
  if (result.error) return { error: result.error, request: cur };
  const published = markAgentCreationRequestPublished({
    id: input.id,
    orgId,
    publishResult: result.publishResult,
  });
  return toEnvelope(published);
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
  const taken = await packageNameTakenRefusal(packageName);
  if (taken) return { ...taken, code: "proposal_name_taken" };
  // The version the row shows is the version the registry holds.
  const versionRefusal = proposalVersionRefusal(request.proposalSnapshot.packageJson, request.packageVersion);
  if (versionRefusal) return versionRefusal;
  const version = request.packageVersion;
  const placement = placeSkillTextIntoFlow(request.proposalSnapshot.oas, request.proposalSnapshot.skillMd);
  if (!placement.ok) return { error: placement.error, code: placement.code };
  const oas = structuredClone(placement.oas) as Record<string, unknown>;
  const { validateOasAgentJson } = await import("../validate-agent-json");
  const invalid = validateOasAgentJson(oas);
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
    if (license.tier !== "permissive") {
      return { error: "package.json#license must name one permissive license (for example MIT).", code: "proposal_license_refused" };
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
 *  refused before a proposal build and before an approval. */
async function packageNameTakenRefusal(packageName: string): Promise<{ error: string; adminDetail?: string } | null> {
  try {
    const { readAgentTemplateByPackageName } = await import("../store");
    const { readInstalledExtensionsByPackageName } = await import("@cinatra-ai/extensions/canonical-store");
    const installed = (await readInstalledExtensionsByPackageName(packageName)).some(
      (row) => row.status === "active" || row.status === "locked",
    );
    if (!installed && !(await readAgentTemplateByPackageName(packageName))) return null;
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

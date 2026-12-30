/**
 * MCP boundary enforcement.
 *
 * Wraps every MCP `tools/call` dispatch with a registry-driven
 * deny-by-default check. Three outcomes per call:
 *
 *   1. `allowed: true`  — call proceeds.
 *   2. `allowed: false, shouldBlock: false` — audit emitted, call proceeds
 *      (shadow mode). Used for `status: "unenforced" | "partial"`
 *      classifications until they are enforced.
 *   3. `allowed: false, shouldBlock: true` — call rejected, audit emitted,
 *      MCP returns an error envelope.
 *
 * A typed `CarveOut` matching the primitive's name + boundary perimeter
 * short-circuits to `allowed: true` (audit notes the bypass).
 */
import "server-only";

import { lookupPrimitiveClassification, type EnforcementStatus, type PrimitiveClassification } from "./inventory-augment";
import { lookupClassification } from "./registry";
import {
  effectiveExtensionToolAccessClass,
  extensionToolChatClass,
  extensionToolRegistrationFor,
  getEffectiveExtensionMcpTool,
  type ExtensionToolTarget,
} from "@/lib/extension-mcp-registry";
import {
  evaluateDelegatedChatAdmission,
  type DelegatedChatAdmissionSnapshot,
} from "@cinatra-ai/mcp-server/delegated-chat-admission";
import type { PlannedPrimitive } from "@cinatra-ai/mcp-server/capability-plan";
import { findCarveOut, type BoundaryPerimeter } from "./carve-out";
import { logAuditEvent } from "./audit";
import { can } from "./enforce";
import type { ActorContext } from "./actor-context";
import type { OboCeilingChain, OboCeilingTier } from "@cinatra-ai/mcp-server/obo-ceiling";
import { PENDING_CONFIRMATION_MESSAGE_PREFIX } from "@/lib/connector-instance-mcp-transport";
import {
  parkPendingToolCall,
  takeBoundOutwardRelease,
  markOutwardHoldReleaseRefused,
  pendingToolCallOwner,
} from "@/lib/connector-instance-pending-call-store";

// ---------------------------------------------------------------------------
// Agent OBO "cannot-express" surface classifier (epic #1049 / W4 #1053).
//
// Some MCP surfaces never resolve a target resource's owner (ownerType/ownerId),
// so they cannot honor a sub-organization OBO scope ceiling. For an AGENT-RUN
// OBO token whose ceiling chain is narrower than the org floor, those surfaces
// deny fail-closed (see enforceMcpBoundary). Kept INLINE in this boundary
// module — its sole consumer — rather than a separate leaf module, so it adds
// no node to any route's reachable first-party graph (the /sign-in route-graph
// ratchet). Exported for unit tests.
// ---------------------------------------------------------------------------

/** The cannot-express W4 surface classes (epic #1049 surface class 3), plus
 *  the P5.5 assistant surface (cinatra#1037) which joined the class at birth. */
export type CannotExpressSurface =
  | "connector"
  | "trigger"
  | "metrics"
  | "permissions"
  | "notifications"
  | "dashboard_cube"
  | "assistant";

// The standalone trigger-config primitives (the trigger module's own tools).
// The sibling agent_run_trigger_* primitives share resourceType "trigger" but
// resolve run ownership (kernel wave W2) and MUST be excluded — hence trigger is
// matched by NAME here, not by resourceType.
const TRIGGER_CONFIG_PRIMITIVES: ReadonlySet<string> = new Set([
  "trigger_config_get",
  "trigger_config_set",
  "trigger_config_delete",
]);

// Dashboard-cube name prefix — matched by name so the shared resourceType
// "dashboard" does not drag in the dashboards_* proper tools (ad-hoc wave W3).
const DASHBOARD_CUBE_PREFIX = "dashboards_cube_";

// The generalized assistant MCP surface (cinatra#1037 P5.5). assistant_threads
// rows carry ORG scoping only (no team/project/workspace column), and a sent
// turn runs with the target user's FULL server-resolved context — so the
// surface structurally cannot honor a sub-organization ceiling. Matched by
// NAME because the classification resourceType "object" is shared with the
// objects_* kernel wave (W2), which resolves real ownership and must NOT be
// captured. The module's resolveCaller() refuses the same callers as
// defense-in-depth.
const ASSISTANT_MCP_PRIMITIVES: ReadonlySet<string> = new Set([
  "assistant_send",
  "assistant_thread_list",
  "assistant_thread_get",
]);

/**
 * Which cannot-express W4 surface a primitive belongs to, or `null` when it is
 * not a W4 cannot-express surface. The five resource types matched by type are
 * EXCLUSIVELY W4 surfaces; the trigger/dashboard/assistant members are matched
 * by name because those resource types are shared with sibling waves.
 */
export function cannotExpressSurface(args: {
  primitiveName: string;
  resourceType: string;
}): CannotExpressSurface | null {
  const { primitiveName, resourceType } = args;
  if (resourceType === "connector_instance") return "connector";
  if (resourceType === "administration") return "permissions";
  if (resourceType === "metric_cost" || resourceType === "metric_usage") return "metrics";
  if (resourceType === "notification") return "notifications";
  if (TRIGGER_CONFIG_PRIMITIVES.has(primitiveName)) return "trigger";
  if (primitiveName.startsWith(DASHBOARD_CUBE_PREFIX)) return "dashboard_cube";
  if (ASSISTANT_MCP_PRIMITIVES.has(primitiveName)) return "assistant";
  return null;
}

/**
 * The NON-organization ceiling tiers present in a chain (deduped, order-stable).
 * Empty ⇒ the chain is org-only (only the mandatory org floor), which these
 * surfaces CAN express. A `null`/`undefined` chain yields `[]` — the caller
 * gates on the ceiling's PRESENCE (⟺ agent-run OBO) separately, never treating
 * absence as a non-org bound.
 */
export function oboCeilingNonOrgTiers(
  chain: OboCeilingChain | null | undefined,
): OboCeilingTier[] {
  if (!chain || chain.length === 0) return [];
  const seen = new Set<OboCeilingTier>();
  const out: OboCeilingTier[] = [];
  for (const c of chain) {
    if (c.tier !== "organization" && !seen.has(c.tier)) {
      seen.add(c.tier);
      out.push(c.tier);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Outward-effect tools and the person's recorded decision (cinatra#3745).
//
// A tool acts outward on a person's behalf when it sends a message (a mail
// through a connected mailbox, a campaign send, a test send, a member
// invitation), publishes (a social post, an agent, artifact or skill package to
// a registry), or answers a person's pending gate in a run. The tool states that
// itself, with `outward` on its own registration; the caller hands the statement
// over as `declaresOutward`, read from the tool's planned entry. This module
// holds no list of such tools (cinatra#6473). Called on an agent run's frame (a
// frame that carries a run id), such a tool is served only together with the
// person's recorded decision for the run's action. A caller that names the
// tool's planned owner gets the guarded outward run action (the step proof, the
// owner's loaded identity, then the single-use consumption of the decision, see
// `enforceMcpBoundary`); a caller that names no owner is answered with
// `outward_effect_requires_recorded_decision`. A call on a frame without a run
// id, and every tool that does not state that it acts outward, take the
// boundary's other rules. That each outward tool of core and of the pinned
// connectors states it is held by name in
// __tests__/send-tools-carry-recorded-decision.test.ts.
// ---------------------------------------------------------------------------

/** The reason `enforceMcpBoundary` answers an outward call on a run frame with. */
export const RECORDED_DECISION_REQUIRED_REASON = "outward_effect_requires_recorded_decision";

/**
 * cinatra#3745: an outward tool belongs here when it decides for a person,
 * grants access, or runs an organization-wide job; a person's publish release
 * never covers such a call, which takes arbitrary arguments and no subject.
 * These tools never take the guarded outward run action: on a run frame they
 * stay refused exactly as before it.
 */
const NEVER_ADMITTED_ON_RUN_FRAME: ReadonlySet<string> = new Set([
  // Decides for a person: answers a pending gate, decides an approval, or
  // approves or rejects an agent creation request (approving starts a publish).
  "agent_run_resume",
  "approvals_decide",
  "agent_creation_request_decide",
  // Grants membership and a role to any address.
  "permissions_members_invite",
]);

/**
 * True when the call is on an agent run's frame and the tool's registration
 * states that it acts outward, so it is served only together with the person's
 * recorded decision for the run's action. False for every other call, which
 * this rule leaves to the boundary's other rules.
 */
export function needsRecordedDecision(
  ctx: McpBoundaryRequest["ctx"] | null,
  declaresOutward: boolean,
): boolean {
  return declaresOutward === true && ctx?.runId !== undefined && ctx?.runId !== null;
}

export type McpBoundaryDecision =
  | {
      allowed: true;
      reason?: never;
      shouldBlock?: never;
      /** cinatra#6324: set when this is the one confirmed call of a parked record. */
      releasedPendingCallId?: string;
    }
  | {
      allowed: false;
      reason: string;
      shouldBlock: boolean;
      /** cinatra#6324: the text the caller answers a HELD call with (the tool
       * did not run; a confirmation card is shown). Absent on every refusal. */
      message?: string;
      /** As above: a refusal that does not block leaves the confirmed call to run. */
      releasedPendingCallId?: string;
    };

export type McpBoundaryRequest = {
  primitiveName: string;
  /** mcpRequestContextStorage frame at call time. */
  ctx?: {
    orgId?: string | null;
    userId?: string | null;
    platformRole?: "platform_admin" | "member" | null;
    /**
     * Org-membership role carried natively on the MCP request context —
     * resolved once at transport context-build time for the SAME
     * orgId/userId pair in this frame (see McpRequestContext.orgRole).
     * When present, the boundary's synthetic actor uses it instead of the
     * coarse "member" default so org-admin-gated classifications evaluate
     * correctly at the boundary. Absent → existing member default.
     */
    orgRole?: "org_owner" | "org_admin" | "member" | null;
    delegatedRestricted?: boolean;
    /** The verified delegated actor the transport wrote (cinatra#6324 reads only
     * its `delegation` discriminant, to know a chat request). */
    delegatedActor?: { delegation?: string | null; assistant?: string } | null;
    /**
     * Agent run id from the signed delegated-actor token (when the
     * caller is an agent-run-OBO delegation) or the X-Cinatra-Run-Id
     * header (legacy). Forwarded to `logAuditEvent` so every
     * cross-service MCP call is traceable back to the dispatching run.
     */
    runId?: string;
    projectContext?: { projectId?: string | null };
    /**
     * Agent-run OBO scope-ceiling chain forwarded from the delegated actor
     * (`McpRequestContext.oboCeiling`). Carried onto the synthetic actor so the
     * enforcement wave can consult it; no boundary decision reads it yet.
     */
    oboCeiling?: OboCeilingChain;
    /** The run frame's verified step, executing-source proof and run write
     * authority (cinatra#3745), read by the guarded outward run action only. */
    verifiedStepId?: string;
    verifiedExecutedSource?: unknown;
    orgWriteAuthority?: unknown;
  };
  /** When true, dispatch is via the chat-bridge token (delegated_chat_token perimeter). */
  delegatedRestricted: boolean;
  /**
   * True when the tool's registration declares that it acts outward on a
   * person's behalf, as its planned entry carries it. Absent reads as not
   * declared.
   */
  declaresOutward?: boolean;
  /**
   * cinatra#3745: the owner of the tool as its planned entry resolved it (the
   * dispatch target), or null when the entry's identity failed. Given, an
   * outward call on a run frame takes the guarded outward run action; absent,
   * it is refused with `outward_effect_requires_recorded_decision`.
   */
  outwardOwner?: Readonly<{ kind: string; packageName: string; version: string }> | null;
  /**
   * cinatra#3745: the names of the tool's two input fields that carry the item
   * the call acts on and its revision (the planned `outward.subject`), or null
   * when the tool declares none, or `"malformed"` when its declared subject is
   * present but unreadable (the guarded action refuses that call). Read by the
   * guarded outward run action only.
   */
  outwardSubject?: Readonly<{ artifactId: string; representationRevisionId: string }> | "malformed" | null;
  /**
   * cinatra#3745: a flow step calls a tool whose registration declares
   * `passthroughStep`, without a model. Set by the host's own invoker of that
   * road only. A tool the host inventory does not classify is then judged as an
   * extension's tool (`platform/execute`), so core names no such tool; a
   * classified one keeps its own row.
   */
  declaredPassthroughStep?: boolean;
  /** cinatra#3745: the call's prepared arguments, read only for the subject fields.
   * cinatra#6324: also the arguments a held chat call is parked with. */
  toolArguments?: unknown;
  /**
   * cinatra#6324: the tool's planned outward declaration and its planned owner
   * (the dispatch target, with the tool's own name), so a held chat call parks
   * with exactly what the resume checks again. Read only by the chat hold.
   */
  outwardDeclaration?: unknown;
  heldCallOwner?: Readonly<{
    kind: string;
    packageName: string;
    version: string;
    name?: string;
    loadedIdentity?: unknown;
    registration?: unknown;
  }> | null;
  /**
   * cinatra#6324: the activation generation of the host primitive map the
   * declaration, owner and handler of this call were read from. A confirmed
   * call runs only on the registration its release is bound to.
   */
  registrationGeneration?: number;
  /**
   * cinatra#5365: where the call goes, as its planned entry resolved it (the
   * dispatch target: kind, owner package, exact version), or null when the
   * entry's identity failed. An extension tool's class is read off the
   * registration of exactly this version; on the delegated-chat perimeter its
   * admission is looked up for exactly this version. Absent: the default
   * version's registration, and nothing is admitted on that perimeter.
   */
  dispatchTarget?: ExtensionToolTarget | null;
  /**
   * cinatra#5365: the one admission snapshot the delegated-chat request decides
   * against. Read only on that perimeter; absent there, nothing is admitted.
   */
  delegatedChatAdmissionSnapshot?: DelegatedChatAdmissionSnapshot;
};

function statusShouldBlock(status: EnforcementStatus): boolean {
  return status === "enforced";
}

function synthActor(ctx: McpBoundaryRequest["ctx"], extraRoles?: string[]): ActorContext {
  // an authenticated user with an active org is, at minimum,
  // a `member`. The kernel's `resolveRoles` only pushes the member role when
  // `orgRole` is set, so we default it here for the coarse boundary check
  // (the per-handler authz still does the fine-grained ownership lookup).
  // When the transport carried the resolved membership role (ctx.orgRole,
  // coherent with ctx.orgId/ctx.userId by construction), prefer it over the
  // coarse default so org_admin/org_owner boundary decisions are native.
  const isMember = !!ctx?.userId && !!ctx?.orgId;
  return {
    principalType: "HumanUser",
    principalId: ctx?.userId ?? "anonymous",
    authSource: "mcp",
    policyVersion: "current",
    organizationId: ctx?.orgId ?? undefined,
    orgRole:
      ctx?.platformRole === "platform_admin"
        ? undefined
        : ctx?.orgRole ?? (isMember ? "member" : undefined),
    platformRole: ctx?.platformRole ?? undefined,
    // Carry the agent-run OBO ceiling onto the synthetic actor (carrier only —
    // no boundary decision consults it yet). Undefined for non-agent-run callers.
    ...(ctx?.oboCeiling ? { oboCeiling: ctx.oboCeiling } : {}),
    ...(extraRoles && extraRoles.length > 0 ? ({ roles: extraRoles } as Partial<ActorContext>) : {}),
  } as ActorContext;
}

/**
 * The boundary decision for one MCP tool call.
 *
 * cinatra#3745: an outward call on a run frame whose caller names the tool's
 * planned owner is admitted for exactly this one call, in this order: the
 * frame's step proof and the owner's loaded identity are checked; the
 * boundary's other rules decide; only when they let the call proceed is the
 * person's recorded decision for this run, step and tool consumed (once,
 * before the effect), and then the call is admitted. A refusal of the guarded
 * action, and any failure in it, is audited and answered with
 * `outward_effect_requires_recorded_decision:<code>`, the code being the
 * refusal's fixed code (`action_admission_unavailable` for any other failure);
 * it never carries store text. Every other outward call on a run frame stays
 * refused.
 */
export async function enforceMcpBoundary(req: McpBoundaryRequest): Promise<McpBoundaryDecision> {
  const decideByRules = async (): Promise<McpBoundaryDecision> => {
    // cinatra#6459: a package job queued from an agent run runs later, on no run
    // frame; its outward call is decided on the decision the job carries.
    const jobRun = req.ctx?.runId ? undefined : packageJobAgentRun();
    if (jobRun !== undefined) return decideJobCarriedDecision(req, jobRun);
    if (req.outwardOwner === undefined || NEVER_ADMITTED_ON_RUN_FRAME.has(req.primitiveName) ||
        !needsRecordedDecision(req.ctx, req.declaresOutward === true)) {
      return decideMcpBoundary(req, false);
    }
    const perimeter = req.delegatedRestricted ? "delegated_chat_token" : "mcp_handler_dispatch";
    let refusalCodeOf: (err: unknown) => string | null = () => null;
    const refused = async (err: unknown): Promise<McpBoundaryDecision> => {
      let code: string | null = null;
      try { code = refusalCodeOf(err); } catch { code = null; }
      const reason = `${RECORDED_DECISION_REQUIRED_REASON}:${code ?? "action_admission_unavailable"}`;
      await audit(req, "agent_run", "denied", { mode: "enforced", boundary: perimeter, reason });
      return { allowed: false, reason, shouldBlock: true };
    };
    try {
      const host = await import("@/lib/extension-host-context");
      refusalCodeOf = host.runActionRefusalClassCode;
      // 1 + 2: the step proof from the frame, the owner's loaded identity.
      const checked = host.checkOutwardRunAction({ frame: req.ctx, toolName: req.primitiveName, owner: req.outwardOwner,
        subject: req.outwardSubject ?? null, args: req.toolArguments });
      // The boundary's other rules; a call they refuse never uses the decision up.
      const decision = await decideMcpBoundary(req, true);
      if (!decision.allowed && decision.shouldBlock) return decision;
      // cinatra#6470: a held call of this run that a person confirmed carries its own release, for exactly this tool
      // and these arguments, once. It stands in the place of the recorded decision below.
      const { takeOutwardHoldRelease } = await import("@/lib/connector-instance-pending-call-store");
      const releasedCallId = takeOutwardHoldRelease(req.primitiveName, req.toolArguments, req.ctx?.runId ?? undefined);
      if (releasedCallId !== null) {
        await audit(req, "agent_run", "allowed", {
          mode: "enforced", boundary: perimeter, via: "held_call_release", pendingCallId: releasedCallId,
        });
        return decision;
      }
      // 3: the person's decision, consumed once before the effect.
      const consumption = await host.consumeOutwardRunAction(checked);
      // 4: this one call is admitted.
      await audit(req, "agent_run", "allowed", {
        mode: "enforced", boundary: perimeter, via: "recorded_decision",
        consumptionKey: consumption.consumptionKey, stepId: consumption.stepId,
      });
      return decision;
    } catch (err) {
      return refused(err);
    }
  };
  const decision = await decideByRules();
  // A call the rules refuse is refused; only a call that would run is held.
  if (!decision.allowed && decision.shouldBlock) return decision;
  // The resume executor's one confirmed call, on the registration it was parked
  // and checked against. Asked whether or not the call still declares an outward
  // effect: a replacement that dropped the statement is refused here too.
  const released = takeReleaseFor(req);
  if (released.kind === "released") return { ...decision, releasedPendingCallId: released.pendingCallId };
  if (released.kind === "registration_changed") return refuseChangedRegistration(req, released.pendingCallId);
  if (!isHeldOutwardChatCall(req)) return decision;
  return holdOutwardChatCall(req);
}

// ---------------------------------------------------------------------------
// The chat hold of an outward tool call (cinatra#6324).
//
// A call in a delegated chat request (the transport's verified chat delegation,
// never caller data) of a tool whose registration declares that it acts
// outward is HELD: it is parked in the pending-call record and answered with
// the pending-confirmation text, and the tool does not run. Only the person's
// confirmation runs it, once, through the resume executor, which runs the
// parked arguments inside a single-use release; that one call is let through
// here. The confirmed call runs as the person's own call, so only a call the
// default registration serves is held: one that rests on an extension's own
// kept version cannot be run that way and gets no card (`isHeldOutwardChatCall`).
// The rule reads the declaration only: it names no tool and no package.
// A tool without the declaration, and every other surface, are decided by the
// rules above exactly as before. Fail closed: a call that cannot be parked
// does not run. The hold sits at this boundary because every road a delegated
// chat request reaches a tool by passes it: the transport's tool wrapper
// (`createMcpRuntimeServer`) and the in-process `callHostPrimitive` (a tool's
// `ctx.mcp.callPrimitive` inside the same request).
// ---------------------------------------------------------------------------

/** The reason of a held chat call (its card is shown; the tool did not run). */
export const OUTWARD_CHAT_CALL_HELD_REASON = "pending_confirmation";
/** The reason of a held chat call that could not be parked (fail closed). */
export const OUTWARD_CHAT_HOLD_UNAVAILABLE_REASON = "outward_hold_unavailable";
/** The reason of a confirmed call refused because the tool's registration
 * changed after the park or the resume's identity check. */
export const OUTWARD_HOLD_RELEASE_CHANGED_REASON = "outward_hold_registration_changed";

/** A call's arguments when they are an object. A call that passed none is not one: for a tool that takes no
 * arguments both roads hand `{}`, and a tool with an input schema must not be given `{}` that nobody passed. */
function argumentsRecord(args: unknown): Record<string, unknown> | null {
  return args !== null && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : null;
}

/** The release in scope for this call, checked against the registration the
 * call is about to run (the request's planned owner, declaration and map
 * generation). */
function takeReleaseFor(req: McpBoundaryRequest) {
  const owner = req.heldCallOwner;
  return takeBoundOutwardRelease(req.primitiveName, argumentsRecord(req.toolArguments), {
    owner: owner ? pendingToolCallOwner(owner, req.primitiveName) : null,
    declaredOutward: req.declaresOutward === true ? req.outwardDeclaration ?? null : null,
    generation: req.registrationGeneration ?? null,
  });
}

/** The confirmed call was released, and an activation happened before its
 * dispatch: what was checked is no longer what is registered, so nothing runs. */
export async function refuseOvertakenRelease(req: McpBoundaryRequest, pendingCallId: string): Promise<McpBoundaryDecision> {
  markOutwardHoldReleaseRefused();
  return refuseChangedRegistration(req, pendingCallId);
}

async function refuseChangedRegistration(req: McpBoundaryRequest, pendingCallId: string): Promise<McpBoundaryDecision> {
  await audit(req, "outward_tool_call", "denied", {
    mode: "enforced", boundary: "delegated_chat_token", reason: OUTWARD_HOLD_RELEASE_CHANGED_REASON, pendingCallId,
  }).catch(() => undefined);
  return {
    allowed: false,
    reason: OUTWARD_HOLD_RELEASE_CHANGED_REASON,
    shouldBlock: true,
    message:
      `the tool "${req.primitiveName}" was NOT executed: its registration changed after the user's ` +
      `confirmation was asked for, so that confirmation does not cover it.`,
  };
}

/** True for a call the chat hold applies to: a verified delegated chat request
 * (no run frame) calling a tool whose registration declares an outward effect.
 * A call served by a kept version of a pack is none: it rests on the calling
 * extension's own dependency edges, which a confirmation does not carry, so a
 * card for it could never run it. The rules above decide it alone. */
export function isHeldOutwardChatCall(req: McpBoundaryRequest): boolean {
  if (req.declaresOutward !== true || req.heldCallOwner?.kind === "extension-versioned") return false;
  const ctx = req.ctx;
  if (!ctx || ctx.runId !== undefined && ctx.runId !== null) return false;
  return ctx.delegatedRestricted === true && ctx.delegatedActor?.delegation === "chat";
}

/**
 * The arguments as JSON writes and reads them. A parked call is stored as JSON and run from what was stored, so
 * this copy is what is parked: the person is asked about it, and it is what runs. Null when JSON cannot write
 * the arguments as an object.
 */
function jsonCopy(args: unknown): Record<string, unknown> | null {
  const record = argumentsRecord(args);
  try {
    return record && argumentsRecord(JSON.parse(JSON.stringify(record)));
  } catch {
    return null;
  }
}

async function holdOutwardChatCall(req: McpBoundaryRequest): Promise<McpBoundaryDecision> {
  const record = jsonCopy(req.toolArguments);

  const refuse = async (detail: string): Promise<McpBoundaryDecision> => {
    await audit(req, "outward_tool_call", "denied", {
      mode: "enforced", boundary: "delegated_chat_token", reason: OUTWARD_CHAT_HOLD_UNAVAILABLE_REASON, detail,
    }).catch(() => undefined);
    return {
      allowed: false,
      reason: OUTWARD_CHAT_HOLD_UNAVAILABLE_REASON,
      shouldBlock: true,
      message:
        `the tool "${req.primitiveName}" was NOT executed: it needs the user's confirmation and the ` +
        `confirmation could not be prepared (${detail}). Tell the user the action needs their ` +
        `confirmation and could not be offered right now.`,
    };
  };
  const owner = req.heldCallOwner;
  const userId = req.ctx?.userId;
  const orgId = req.ctx?.orgId;
  // The assistant of the turn: the confirmed call asks what it may start under this name.
  const assistant = req.ctx?.delegatedActor?.assistant;
  if (!record) return refuse("arguments_unreadable");
  if (!owner || !userId || !orgId) return refuse("caller_or_owner_unresolved");
  try {
    const parked = await parkPendingToolCall({
      toolName: req.primitiveName,
      args: record,
      owner: pendingToolCallOwner(owner, req.primitiveName),
      declaredOutward: req.outwardDeclaration ?? null,
      surface: "chat",
      userId,
      orgId,
      ...(assistant ? { context: { assistant } } : {}),
    });
    if (parked.outcome === "args_too_large") return refuse("arguments_too_large");
    if (parked.outcome === "cap_exceeded") return refuse("too_many_pending_confirmations");
    await audit(req, "outward_tool_call", "denied", {
      mode: "enforced", boundary: "delegated_chat_token", reason: OUTWARD_CHAT_CALL_HELD_REASON,
      pendingCallId: parked.id, reused: parked.reused,
    });
    // A reused confirmation has only the time it has left.
    const minutes = Math.max(1, Math.ceil((Date.parse(parked.expiresAt) - Date.now()) / 60_000));
    return {
      allowed: false,
      reason: OUTWARD_CHAT_CALL_HELD_REASON,
      shouldBlock: true,
      message:
        `${PENDING_CONFIRMATION_MESSAGE_PREFIX} the tool "${req.primitiveName}" was NOT executed. It acts ` +
        `on the user's behalf and requires the user's explicit confirmation; it has been parked as ` +
        `pending call ${parked.id} (expires in ${minutes} minutes). A confirmation card is shown to ` +
        `the user in their cinatra chat. Do NOT retry or re-issue this call — a retry returns this ` +
        `same pending call. Tell the user briefly what the call will do and that they can confirm ` +
        `or deny it on the card.`,
    };
  } catch {
    return refuse("park_failed");
  }
}

type PackageJobAgentRun = Readonly<{ runId: string; orgId: string; publishDecisionId: string | null }>;

/**
 * cinatra#6459: the agent run the running package job was queued from, read
 * from the package-job worker frame (`extension-job-dispatch.ts`) by its
 * globalThis key, with no import edge; undefined when no package job runs or
 * the job was not queued from a run.
 */
function packageJobAgentRun(): PackageJobAgentRun | undefined {
  const frame = (globalThis as unknown as Record<symbol, { getStore(): unknown } | undefined>)[
    Symbol.for("@cinatra-ai/host:package-job-worker-frame")
  ]?.getStore() as { agentRun?: PackageJobAgentRun } | undefined;
  return frame?.agentRun;
}

/**
 * cinatra#6459 (maintainer decision of 2026-12-22): a call of a package job
 * queued from an agent run. A call that is not outward keeps today's decision.
 * An outward call is admitted only on the person's decision the
 * job carries (`assertJobCarriedDecision`: of the run's visit when the job was
 * queued, released, of the run's current attempt and organisation), and then
 * takes the boundary's other rules. Without such a decision, and for a tool that
 * a run never gets (`NEVER_ADMITTED_ON_RUN_FRAME`), it is refused with
 * `outward_effect_requires_recorded_decision:<code>` and the refusal is audited
 * with the run. The decision is not used up: the run's own calls keep it.
 */
async function decideJobCarriedDecision(req: McpBoundaryRequest, jobRun: PackageJobAgentRun): Promise<McpBoundaryDecision> {
  const auditReq: McpBoundaryRequest = { ...req, ctx: { ...req.ctx, runId: jobRun.runId } };
  // A call that the job's run would not need a decision for keeps today's decision.
  if (!needsRecordedDecision(auditReq.ctx, req.declaresOutward === true)) {
    return decideMcpBoundary(req, false);
  }
  const refuse = async (code: string): Promise<McpBoundaryDecision> => {
    const reason = `${RECORDED_DECISION_REQUIRED_REASON}:${code}`;
    await audit(auditReq, "agent_run", "denied", { mode: "enforced", boundary: "package_job", reason });
    return { allowed: false, reason, shouldBlock: true };
  };
  if (NEVER_ADMITTED_ON_RUN_FRAME.has(req.primitiveName)) return refuse("job_tool_never_admitted");
  if (!jobRun.publishDecisionId) return refuse("job_decision_missing");
  const code = await (async (): Promise<string | null> => {
    let host: typeof import("@/lib/extension-host-context");
    try {
      host = await import("@/lib/extension-host-context");
    } catch {
      return "action_admission_unavailable";
    }
    try {
      await host.assertJobCarriedDecision(jobRun);
      return null;
    } catch (err) {
      return host.runActionRefusalClassCode(err) ?? "action_admission_unavailable";
    }
  })();
  if (code !== null) return refuse(code);
  const decision = await decideMcpBoundary(req, false);
  if (decision.allowed) {
    await audit(auditReq, "agent_run", "allowed", {
      mode: "enforced", boundary: "package_job", via: "job_carried_decision",
      publishDecisionId: jobRun.publishDecisionId,
    });
  }
  return decision;
}

/**
 * cinatra#5365: on the delegated-chat perimeter, is the effective extension tool
 * of `packageName` admitted to chat at exactly the version the call runs? The
 * call names its target (owner package and version), the registration of that
 * version gives the chat class (`extensionToolChatClass`, never looser than its
 * markings, as the install wrote it), and the request's admission snapshot
 * must hold the record for that tuple: the same evaluator, with the same rules,
 * as the transport's registration filter. Anything missing (no target, another
 * owner, no registration, no snapshot) is not admitted.
 */
function admittedToDelegatedChat(req: McpBoundaryRequest, packageName: string): boolean {
  const target = req.dispatchTarget;
  const snapshot = req.delegatedChatAdmissionSnapshot;
  if (!target || target.kind === "host" || target.packageName !== packageName || !snapshot) return false;
  // The transport's canonical-name rule: a name served unlike its normalized form is refused.
  if (req.primitiveName !== req.primitiveName.toLowerCase()) return false;
  const registration = extensionToolRegistrationFor(req.primitiveName, packageName, target);
  if (!registration) return false;
  // cinatra#6880: an admission is an install's. The image's copy of the package has no installed version, so the
  // record an install of the same version wrote never covers it.
  if (target.kind === "extension-default" &&
      (registration as { resolvedVersion?: string | null }).resolvedVersion !== target.version) return false;
  const planned = {
    name: req.primitiveName,
    registeredName: req.primitiveName,
    declarationMalformed: false,
    // The class the install admitted: never looser than the markings (a tool
    // not marked read-only that declares `read` or `discovery` is `dispatch`).
    declaredClass: extensionToolChatClass(registration),
    identityFailure: null,
    ownerPackage: packageName,
    resolvedVersion: target.version,
  } as unknown as PlannedPrimitive;
  return evaluateDelegatedChatAdmission(planned, snapshot).allowed;
}

async function decideMcpBoundary(req: McpBoundaryRequest, outwardAdmitted: boolean): Promise<McpBoundaryDecision> {
  let classification = lookupPrimitiveClassification(req.primitiveName);

  // Extension-registered MCP tools (register(ctx) → ctx.mcp.registerTool) are not
  // in the host's static PRIMITIVE_CLASSIFICATIONS inventory. When the host has NO
  // classification AND the name is an EFFECTIVELY-registered extension tool,
  // synthesize an ENFORCED `platform/<class>` classification, the class read off
  // the registration (cinatra#5365, below; `execute` unless marked read-only), so the coarse
  // deny-by-default boundary applies (platform_admin allowed; an unauthenticated /
  // org-less caller is blocked; an authenticated org member is allowed through with
  // the fine-grained permission audited-but-deferred to the extension's own
  // handler — execute-effect semantics). This closes the prior shadow-allow posture
  // where an extension tool that does not self-gate executed for ANY caller the
  // transport let through: extension tools are now no weaker than the host's own
  // enforced tools. NOT an unknown-tool bypass: it keys on the EFFECTIVE set (tools
  // the server build actually replayed, EXCLUDING names skipped due to a
  // static/reserved host collision), so an extension cannot unlock a host tool
  // (e.g. an unclassified built-in like `system_screen_lookup`) by registering its
  // name. Host classifications always win (the static lookup above). On the
  // delegated-chat perimeter it is synthesized only for a tool admitted to chat
  // at exactly the version the call runs (cinatra#5365, `admittedToDelegatedChat`).
  let extensionClassificationPackage: string | undefined;
  if (!classification) {
    const effTool = getEffectiveExtensionMcpTool(req.primitiveName);
    if (effTool && (!req.delegatedRestricted || admittedToDelegatedChat(req, effTool.packageName))) {
      // cinatra#5365: the class comes from the markings and declared class of
      // the registration the call runs (`effectiveExtensionToolAccessClass`):
      // `read` for a read-only-marked tool, `execute` otherwise, a stricter
      // declared class wins. A read or list class hard-enforces its permission below.
      classification = {
        resourceType: "platform",
        action: effectiveExtensionToolAccessClass(req.primitiveName, effTool.packageName, req.dispatchTarget),
        status: "enforced",
      } satisfies PrimitiveClassification;
      extensionClassificationPackage = effTool.packageName;
    } else if (!req.delegatedRestricted && req.declaredPassthroughStep === true) {
      classification = { resourceType: "platform", action: "execute", status: "enforced" };
    }
  }
  // Owning-package provenance for extension-tool audit rows, threaded into the
  // enforced-path audit metadata below (empty for host primitives).
  const extProvenance: Record<string, string> = extensionClassificationPackage
    ? { classificationSource: "extension_mcp_registry", packageName: extensionClassificationPackage }
    : {};

  if (!classification) {
    // Unclassified primitives are blocked in enforce mode (static checks cover
    // the inventory side; this is the defense-in-depth runtime hit).
    await logAuditEvent({
      organizationId: req.ctx?.orgId ?? undefined,
      actorPrincipalId: req.ctx?.userId ?? undefined,
      actorPrincipalType: "human",
      authSource: "mcp",
      resourceType: "platform",
      operation: req.primitiveName,
      decision: "denied",
      policyVersion: "current",
      ...(req.ctx?.runId ? { runId: req.ctx.runId } : {}),
      metadata: { reason: "unclassified_primitive" },
    });
    return { allowed: false, reason: "unclassified_primitive", shouldBlock: true };
  }

  // Outward-effect tools (cinatra#3745): a tool that sends or publishes on a
  // person's behalf, or answers a person's pending gate, called on an agent
  // run's frame, is served only together with the person's recorded decision
  // for the run's action. This rule runs before the cannot-express gate, the
  // carve-outs, the unenforced shadow step and every role short-circuit, so it
  // holds whatever the caller's role, the tool's classification status, a
  // carve-out or the enforcement mode.
  if (!outwardAdmitted && needsRecordedDecision(req.ctx, req.declaresOutward === true)) {
    await audit(req, classification.resourceType, "denied", {
      mode: "enforced",
      boundary: req.delegatedRestricted ? "delegated_chat_token" : "mcp_handler_dispatch",
      reason: RECORDED_DECISION_REQUIRED_REASON,
    });
    return { allowed: false, reason: RECORDED_DECISION_REQUIRED_REASON, shouldBlock: true };
  }

  // ── W4 (#1053): cannot-express surfaces under agent-run OBO ───────────────
  // Surfaces that never resolve a target's owner (`ownerType/ownerId`) cannot
  // honor a sub-organization scope ceiling (epic #1049 surface class 3). For an
  // AGENT-RUN OBO token whose ceiling chain is NARROWER than the org floor, deny
  // fail-closed HERE — before the carve-out, the unenforced-status shadow-skip,
  // and the owner/platform-admin short-circuits below — so a platform-admin
  // invoker can never nullify the ceiling for a delegated run (the same ordering
  // the kernel-wave ceiling uses). `req.ctx.oboCeiling` is present iff the caller
  // is an agent-run OBO delegation (the transport stamps it only for
  // `delegation === "agent_run"`); session / dev-bypass / A2A / chat-delegated
  // callers carry no chain here, so this gate is a no-op for them. A dashboard-
  // cube ORG-only ceiling is intentionally allowed through and instead confined
  // at the cube SecurityContext (`accessibleOrgIds` pinned to the run org) — the
  // coarse boundary can only deny, not pin.
  const cannotExpress = cannotExpressSurface({
    primitiveName: req.primitiveName,
    resourceType: classification.resourceType,
  });
  if (cannotExpress && req.ctx?.oboCeiling) {
    const unhonoredCeilingTiers = oboCeilingNonOrgTiers(req.ctx.oboCeiling);
    // Most cannot-express surfaces deny only a NARROWER-than-org ceiling — an
    // org-only ceiling is honored elsewhere (e.g. the dashboard-cube pins
    // `accessibleOrgIds` to the run org). The ASSISTANT surface is stricter: a
    // sent turn runs with the target's FULL server-resolved context AND drives a
    // NESTED turn under a fresh ceiling-less delegation token (the runtime mints
    // `delegation:"chat"`), so it can honor NEITHER a sub-org bound NOR the org
    // floor itself. It therefore denies on the ceiling's PRESENCE — agent-run
    // OBO delegations do not use this surface until the ceiling can be expressed
    // AND propagated (cinatra#1037; the module's resolveCaller() enforces the
    // same, handler-side defense-in-depth).
    const denyForSurface =
      cannotExpress === "assistant" ? true : unhonoredCeilingTiers.length > 0;
    if (denyForSurface) {
      await audit(req, classification.resourceType, "denied", {
        mode: "enforced",
        boundary: "mcp_handler_dispatch",
        reason: "agent_run_obo_scope_unsupported",
        oboSurface: cannotExpress,
        unhonoredCeilingTiers,
      });
      return {
        allowed: false,
        reason: `agent_run_obo_scope_unsupported:${cannotExpress}`,
        shouldBlock: true,
      };
    }
  }

  const perimeter: BoundaryPerimeter = req.delegatedRestricted
    ? "delegated_chat_token"
    : "mcp_handler_dispatch";

  const carve = findCarveOut({ primitiveName: req.primitiveName, boundary: perimeter });
  if (carve) {
    await logAuditEvent({
      organizationId: req.ctx?.orgId ?? undefined,
      actorPrincipalId: req.ctx?.userId ?? undefined,
      actorPrincipalType: "human",
      authSource: "mcp",
      resourceType: classification.resourceType,
      operation: req.primitiveName,
      decision: "allowed",
      policyVersion: "current",
      ...(req.ctx?.runId ? { runId: req.ctx.runId } : {}),
      metadata: { carveOut: true, risk: carve.risk, boundary: perimeter },
    });
    return { allowed: true };
  }

  // Skip the kernel check entirely for primitives still classified as
  // "unenforced". The per-handler legacy authz path remains in force; the
  // boundary just emits a shadow audit event.
  if (classification.status === "unenforced") {
    await logAuditEvent({
      organizationId: req.ctx?.orgId ?? undefined,
      actorPrincipalId: req.ctx?.userId ?? undefined,
      actorPrincipalType: "human",
      authSource: "mcp",
      resourceType: classification.resourceType,
      operation: req.primitiveName,
      decision: "allowed",
      policyVersion: "current",
      ...(req.ctx?.runId ? { runId: req.ctx.runId } : {}),
      metadata: {
        mode: "shadow",
        boundary: perimeter,
        status: classification.status,
        // Provenance when this is an extension-registered tool.
        ...(extensionClassificationPackage
          ? { classificationSource: "extension_mcp_registry", packageName: extensionClassificationPackage }
          : {}),
      },
    });
    return { allowed: true };
  }

  const reg = lookupClassification(classification.resourceType, classification.action);
  if (!reg) {
    // Drift between augment + registry. Block in enforce-strict mode; static
    // consistency tests should have already failed CI.
    await audit(req, classification.resourceType, "denied", { reason: "registry_drift" });
    return { allowed: false, reason: "registry_drift", shouldBlock: true };
  }

  const block = statusShouldBlock(classification.status);

  // Coarse boundary semantics.
  //
  // The MCP boundary is a deny-by-default *org-membership + role + read-perm*
  // gate. Owner-sensitive WRITE/EXECUTE/ADMIN authorization stays in the
  // per-handler authz (which does the real owner + cross-tenant record
  // lookup) until the resolver matrix proves fine-grained correctness.
  // Concretely, the boundary hard-blocks (when status=enforced):
  //   1. platform_admin → always allowed.
  //   2. unauthenticated / org-less callers → blocked (deny-by-default).
  //   3. requireRole mismatch → blocked (e.g. marketplace publish needs
  //      release_manager). Role grants resolved lazily — only for the ~2
  //      requireRole primitives — so the hot path takes no DB hit.
  //   4. READ/LIST effect → the base permission is enforced via can().
  //   5. WRITE/ADMIN/EXECUTE effect → membership-gated; the specific
  //      permission result is AUDITED but not hard-blocked (per-handler
  //      authz owns ownership).

  // (1) platform admin bypass.
  if (req.ctx?.platformRole === "platform_admin") {
    await audit(req, classification.resourceType, "allowed", { mode: "enforced", boundary: perimeter, via: "platform_admin", ...extProvenance });
    return { allowed: true };
  }

  // (2) deny-by-default: authenticated org member required.
  if (!req.ctx?.userId || !req.ctx?.orgId) {
    await audit(req, classification.resourceType, "denied", { mode: "enforced", boundary: perimeter, reason: "not_org_member", ...extProvenance });
    return { allowed: false, reason: "not_org_member", shouldBlock: block };
  }

  // (3) role gate — lazy-resolve role grants only for requireRole primitives.
  let extraRoles: string[] | undefined;
  if (reg.requiredAccess.requireRole) {
    try {
      const { resolveEffectiveRoleNamesForUser } = await import("./role-grant-store");
      extraRoles = await resolveEffectiveRoleNamesForUser(req.ctx.userId, req.ctx.orgId);
    } catch {
      extraRoles = [];
    }
    if (!extraRoles.includes(reg.requiredAccess.requireRole)) {
      await audit(req, classification.resourceType, "denied", {
        mode: "enforced",
        boundary: perimeter,
        reason: "missing_role",
        required: reg.requiredAccess.requireRole,
      });
      return { allowed: false, reason: `missing_role:${reg.requiredAccess.requireRole}`, shouldBlock: block };
    }
  }

  const actor = synthActor(req.ctx, extraRoles);
  const resource = {
    resourceType: classification.resourceType,
    resourceId: req.primitiveName,
    organizationId: req.ctx.orgId,
    ownerType: "organization" as const,
    ownerId: req.ctx.orgId,
  };
  const permitted = can(actor, reg.requiredAccess.requiredPermission, resource);

  // (4) read/list effect: the base permission is hard-enforced.
  if (reg.effect === "read") {
    if (!permitted) {
      await audit(req, classification.resourceType, "denied", {
        mode: "enforced",
        boundary: perimeter,
        requiredPermission: reg.requiredAccess.requiredPermission,
      });
      return { allowed: false, reason: `denied:${reg.requiredAccess.requiredPermission}`, shouldBlock: block };
    }
    await audit(req, classification.resourceType, "allowed", {
      mode: "enforced",
      boundary: perimeter,
      requiredPermission: reg.requiredAccess.requiredPermission,
    });
    return { allowed: true };
  }

  // (5) write/admin/execute: membership-gated; per-handler authz owns
  // ownership. Audit the permission result for forensics, then allow the call
  // through to the handler.
  await audit(req, classification.resourceType, "allowed", {
    mode: "enforced",
    boundary: perimeter,
    effect: reg.effect,
    requiredPermission: reg.requiredAccess.requiredPermission,
    permittedAtBoundary: permitted,
    deferredToHandler: !permitted,
    ...extProvenance,
  });
  return { allowed: true };
}

// ---------------------------------------------------------------------------
// Audit helper — collapses the repeated logAuditEvent boilerplate.
// ---------------------------------------------------------------------------
async function audit(
  req: McpBoundaryRequest,
  resourceType: string,
  decision: "allowed" | "denied",
  metadata: Record<string, unknown>,
): Promise<void> {
  await logAuditEvent({
    organizationId: req.ctx?.orgId ?? undefined,
    actorPrincipalId: req.ctx?.userId ?? undefined,
    actorPrincipalType: "human",
    authSource: "mcp",
    resourceType,
    operation: req.primitiveName,
    decision,
    policyVersion: "current",
    // Runs originated by an agent-run-OBO delegation carry the run id in
    // the request store (signed-token claim). Propagate so every audit
    // row links back to the dispatching run.
    ...(req.ctx?.runId ? { runId: req.ctx.runId } : {}),
    metadata,
  });
}

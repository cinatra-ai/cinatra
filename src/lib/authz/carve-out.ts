/**
 * Typed `CarveOut` records for authorized boundary-enforcement exceptions.
 *
 * Every authorized bypass of deny-by-default boundary enforcement declares a
 * typed CarveOut entry here. The coverage check is bidirectional:
 *   (a) enforcement bypass without a registered CarveOut → CI fails.
 *   (b) registered CarveOut without a matching bypass → CI fails (stale).
 *
 * The delegated-chat draft-authoring exceptions (e.g. `dashboards_create`) are
 * represented here so the token-policy bypass has a single typed source of truth.
 */

import type { Action } from "./registry";
import type { ResourceType } from "./resource-ref";

/**
 * Eight boundary perimeters where access must be checked:
 * MCP handler dispatch, server actions, RSC loaders, deterministic clients,
 * delegated chat tokens, delegated PUBLIC-SITE-WIDGET tokens, route handlers,
 * and BullMQ run-start triggers.
 *
 * THE WIDGET PERIMETER IS ITS OWN (cinatra#2935, lifecycle-b W5d). The two
 * delegated tool policies are separate modules with separate allowlists and
 * separate backstops — `delegated-chat-tool-policy.ts` is broad, and
 * `delegated-widget-tool-policy.ts` is CLOSED and kind-keyed — so an exception
 * granted on one is not an exception on the other. Recording a widget-only
 * exception as `delegated_chat_token` would have said, in the one typed ledger
 * that is supposed to be readable, that the chat surface holds a permission it
 * does not. The chat parity check reads the chat policy's own override block;
 * the widget one reads the widget policy's, and each now has a boundary to be
 * checked against.
 *
 * WHAT THIS PERIMETER IS, AND WHAT IT IS NOT (convergence round 1, finding 3).
 * It is the DECLARATION half: the typed twin of an exception written in a tool
 * policy, kept in lockstep with that policy by a parity check. It is NOT a
 * runtime bypass selector — `enforceMcpBoundary` chooses between
 * `delegated_chat_token` and `mcp_handler_dispatch` and is unchanged by this
 * value, deliberately: a widget-reachable primitive should still take the
 * ordinary kernel check, and `findCarveOut` returning nothing for it is the
 * correct outcome, not a gap. Nothing here opens a runtime door.
 */
export type BoundaryPerimeter =
  | "mcp_handler_dispatch"
  | "server_action"
  | "rsc_loader"
  | "deterministic_client"
  | "delegated_chat_token"
  | "delegated_widget_token"
  | "route_handler"
  | "bullmq_trigger";

export type CarveOutRisk = "low" | "medium" | "high";

export type CarveOut = {
  primitiveName: string;
  resourceType: ResourceType;
  action: Action;
  boundary: BoundaryPerimeter;
  reason: string;
  risk: CarveOutRisk;
  /** Optional explicit replacement target. Coverage checks flag stale entries. */
  replacementPhase?: string;
  expiresAt?: string;
  reviewBy?: string;
  owningTeam: string;
  reviewedAt: string;
  reviewerId: string;
};

export type CarveOutRef = Pick<CarveOut, "primitiveName" | "boundary">;

// ---------------------------------------------------------------------------
// CARVE_OUTS — current list. Each entry is reviewed and signed off. Adding
// or removing entries flips the authorization coverage test.
// ---------------------------------------------------------------------------

export const CARVE_OUTS: readonly CarveOut[] = [
  // Delegated-chat exception. The chat-bridge token policy grants the
  // delegated assistant a write capability to author proposal drafts inside a
  // project context the user can write. The MCP boundary (perimeter 1) still
  // enforces the per-handler authorization that the token resolves to; this
  // carve-out gates ONLY the token policy (perimeter 5).
  {
    primitiveName: "dashboards_create",
    resourceType: "dashboard",
    action: "create",
    boundary: "delegated_chat_token",
    reason:
      "Delegated chat assistant authors dashboard drafts in user-writable scope. The dashboards_create handler enforces actor + canWrite + config validation + audit row in one transaction (mutation-service.ts:154-214). Token-policy gate only; MCP dispatch re-checks per-handler authz.",
    risk: "medium",
    owningTeam: "platform-authz",
    reviewedAt: "2026-05-23",
    reviewerId: "platform-authz-reviewer",
  },
  {
    primitiveName: "dashboards_update",
    resourceType: "dashboard",
    action: "update",
    boundary: "delegated_chat_token",
    reason:
      "Same as dashboards_create — config-validated update authored by delegated chat under user-writable scope. Token-policy gate only.",
    risk: "medium",
    owningTeam: "platform-authz",
    reviewedAt: "2026-05-23",
    reviewerId: "platform-authz-reviewer",
  },
  {
    primitiveName: "agent_run_stop",
    resourceType: "agent_run",
    action: "cancel",
    boundary: "delegated_chat_token",
    reason:
      "User-directed run cancellation from chat ('cancel that run'). 'stop' is a denied verb token, so this carve-out gates the token policy (perimeter 5) only; the agent_run_stop handler re-checks run access via enforceRunAccess (perimeter 1). Low blast radius: halts processing of a run the caller can already access; no data deletion, no external side effect. agent_run_resume is intentionally NOT carved out — resume is often HITL approval and must stay on the rendered approval surface so a prompt-injected chat cannot auto-approve a gate.",
    risk: "low",
    owningTeam: "platform-authz",
    reviewedAt: "2026-05-23",
    reviewerId: "platform-authz-reviewer",
  },
  // Agent-Creation Approval Workflow — chat authoring path. The 4
  // primitives below write into the ISOLATED agent_creation_request store;
  // for a NON-admin author propose/edit NEVER reach the live agent_source_*
  // tree (the proposal queues for admin review); list/get are author-or-admin
  // reads of their own requests. agent_creation_request_decide + retry_publish
  // remain admin-only and INTENTIONALLY not in this carve-out (admin acts via
  // the /configuration/agents/approvals UI). A prompt-injected NON-admin chat
  // still cannot auto-approve — mirrors the agent_run_resume rule. The ONLY
  // chat path that auto-publishes is the platform_admin instant-grant inside
  // propose (issue #382), gated to platform_admin (a role that already holds
  // full publish authority via decide + the live tools), so the publish
  // surface is not widened for non-admins.
  {
    primitiveName: "agent_creation_request_propose",
    resourceType: "agent",
    action: "create",
    boundary: "delegated_chat_token",
    reason:
      "Chat authoring entry. Writes into the isolated agent_creation_request store at status 'proposed' and runs agent_creation_review for the report. For a NON-ADMIN author it NEVER touches agent_source_* or agent_templates (the proposal queues for admin review). For a platform_admin author the handler additionally fires the documented admin instant-grant (issue #382): auto-approve + publish via the SAME gated approve→publish pipeline the admin-only decide path uses, under the admin actor — only platform_admin (already publish-authorized via agent_creation_request_decide) reaches that branch, so the chat publish surface is NOT widened for non-admins. The 'create' verb token is denied at the policy boundary; this carve-out gates the token policy only — the handler enforces actor + author binding internally.",
    risk: "low",
    owningTeam: "platform-authz",
    reviewedAt: "2026-05-24",
    reviewerId: "platform-authz-reviewer",
  },
  {
    primitiveName: "agent_creation_request_edit",
    resourceType: "agent",
    action: "update",
    boundary: "delegated_chat_token",
    reason:
      "Author re-snapshot of a REJECTED request. Reruns review and transitions back to 'proposed'. Author-bound at the handler. Token-policy gate only.",
    risk: "low",
    owningTeam: "platform-authz",
    reviewedAt: "2026-05-24",
    reviewerId: "platform-authz-reviewer",
  },
  {
    primitiveName: "agent_creation_request_withdraw",
    resourceType: "agent",
    action: "update",
    boundary: "delegated_chat_token",
    reason:
      "cinatra#6427: the author takes their own OPEN proposal back (proposed -> withdrawn, final). Writes only that row of the isolated request store and removes the proposal's own 'proposed' registry tag; it approves, publishes and installs nothing. Author-bound at the handler: any other member, an administrator included, is refused. Token-policy gate only.",
    risk: "low",
    owningTeam: "platform-authz",
    reviewedAt: "2026-12-22",
    reviewerId: "platform-authz-reviewer",
  },
  {
    primitiveName: "agent_creation_request_list",
    resourceType: "agent",
    action: "list",
    boundary: "delegated_chat_token",
    reason:
      "Read of own proposal queue (non-admin) or all org requests (admin). Token-policy gate only; the handler scopes by org + filters non-admin to their own author_id.",
    risk: "low",
    owningTeam: "platform-authz",
    reviewedAt: "2026-05-24",
    reviewerId: "platform-authz-reviewer",
  },
  // cinatra#2932 (lifecycle-b W5a) — THE LENT ACTION. The one lifecycle
  // DECISION primitive reachable from a delegated perimeter, and the typed twin
  // of the disclosed override entries in both delegated tool policies.
  {
    primitiveName: "lifecycle_bound_card_decide",
    resourceType: "agent_run",
    action: "update",
    boundary: "delegated_chat_token",
    reason:
      "The card lends the assistant ONE of its own controls, once, for ONE message (PLAN: Agents Lifecycle (B) section 4). The token-policy gate (perimeter 5) is what this entry opens; NOTHING about the decision is relaxed. The handler (src/lib/lifecycle/lent-action-mcp.ts) refuses unless the request frame carries a server-minted, signed, single-use grant naming the person, the message, the bound card ref and the ONE allowed control, matched against the frame's own identity, spent by one atomic DELETE before any effect. It then resolves the person's OWN live standing (never the delegated token's weaker hints), re-resolves the bound card under it, refuses a control the card does not offer, and runs the card's own path — submitReviewDecisionAction for the review card's Comment/Approve/Reject, approveReviewTaskInternal for a waiting screen's Continue — which enforce run access, the gate CAS and the audit row exactly as a button press does. A prompt-injected model holds no grant and the primitive does nothing for it. agent_run_resume and approvals_decide stay unreachable: this is one named primitive, not a lifted backstop.",
    risk: "high",
    owningTeam: "platform-authz",
    reviewedAt: "2026-08-25",
    reviewerId: "platform-authz-reviewer",
  },
  // cinatra#2935 (lifecycle-b W5d) — THE ONE NARROW START. The typed twin of the
  // disclosed exception in the delegated-WIDGET tool policy. There is no chat
  // entry to pair with: chat reaches the same road through `agent_run`.
  {
    primitiveName: "agent_named_start",
    resourceType: "agent_run",
    action: "create",
    boundary: "delegated_widget_token",
    reason:
      "DECLARATION ONLY — this entry is the typed twin of the exact-name exception in the delegated-WIDGET tool policy, kept in lockstep with it by a structural parity test; it opens no runtime bypass (enforceMcpBoundary never selects this perimeter, so the ordinary kernel check still runs, which is what this primitive wants). A person inside a third-party application names an agent and their own assistant starts it (PLAN: Agents Lifecycle (B) section 4). It replaces the server-side sentence-matcher that until this slice was the widget's ONLY way to start an agent, and it is strictly narrower: a package name and the inputs the person gave, never a template id, a timeout or a polling surface. The token-policy gate (perimeter 5) is what this entry opens; NOTHING about starting a run is relaxed. The handler (src/lib/lifecycle/named-agent-start-mcp.ts) places the caller from the transport-verified frame only, resolves that person's LIVE standing at the call (never the delegated token's weaker hints), and then invokes agent_run in process, which runs the runnable and readiness gates, the creation preflight, enforceRunAccess(execute) and the project binding under that credential and launches through the coordinator — so an agent the person may not start is refused and the platform's own refusal is relayed word for word. It creates no run itself: the run-creation fence still sees one producer. agent_run stays OFF the widget allowlist (cinatra#2790).",
    risk: "high",
    owningTeam: "platform-authz",
    reviewedAt: "2026-08-25",
    reviewerId: "platform-authz-reviewer",
  },
  // cinatra#2934 (lifecycle-b W5c) — THE FILL. The other half of what a waiting
  // screen lends, and the typed twin of the disclosed entries in both delegated
  // tool policies.
  {
    primitiveName: "lifecycle_bound_screen_fill",
    resourceType: "agent_run",
    action: "update",
    boundary: "delegated_chat_token",
    reason:
      "The screen lends the assistant its FILL (PLAN: Agents Lifecycle (B) section 4: \"the assistant returns the filled values, the screen writes them into its own fields, and nothing is submitted until you press the button\"). It RESOLVES NOTHING: no gate is touched, no run is resumed, no form value the run reads is written — the values are recorded beside the run\u2019s own window conversation and the screen writes them into the fields in front of the person, who presses the button. The token-policy gate (perimeter 5) is what this entry opens. The handler (src/lib/lifecycle/bound-screen-fill-mcp.ts) refuses unless the request frame carries a server-minted, signed grant matching the person, the organization and that card \u2014 verified but NEVER spent and never matched on its control, because filling is not a press and consuming would make \u201cfill, then submit when asked\u201d impossible in one message. It then resolves the person\u2019s OWN live standing (never the delegated token\u2019s weaker hints), re-resolves the screen under it through the read-only actor-checked bound-reference resolver, refuses anything that is not a screen lending `fill`, and drops every key the form does not declare. A prompt-injected model holds no grant and the primitive does nothing for it.",
    risk: "medium",
    owningTeam: "platform-authz",
    reviewedAt: "2026-08-25",
    reviewerId: "platform-authz-reviewer",
  },
  {
    primitiveName: "agent_creation_request_get",
    resourceType: "agent",
    action: "read",
    boundary: "delegated_chat_token",
    reason:
      "Read of one proposal — author OR admin. Token-policy gate only; the handler refuses if the actor is neither admin nor author.",
    risk: "low",
    owningTeam: "platform-authz",
    reviewedAt: "2026-05-24",
    reviewerId: "platform-authz-reviewer",
  },
];

const CARVE_OUT_INDEX = (() => {
  const idx = new Map<string, CarveOut>();
  for (const c of CARVE_OUTS) {
    const key = `${c.primitiveName}::${c.boundary}`;
    if (idx.has(key)) {
      throw new Error(`Duplicate CarveOut entry for ${key}`);
    }
    idx.set(key, c);
  }
  return idx;
})();

export function findCarveOut(ref: CarveOutRef): CarveOut | undefined {
  return CARVE_OUT_INDEX.get(`${ref.primitiveName}::${ref.boundary}`);
}

export function listCarveOuts(): readonly CarveOut[] {
  return CARVE_OUTS;
}

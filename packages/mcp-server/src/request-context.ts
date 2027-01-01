import { AsyncLocalStorage } from "node:async_hooks";
import type { VerifiedExecutedRunSource } from "@cinatra-ai/sdk-extensions";
import { parseVerifiedExecutedRunSource } from "@cinatra-ai/sdk-extensions";
import type { OboCeilingChain } from "./obo-ceiling";
import type { DelegatedChatAdmissionSnapshot } from "./delegated-chat-admission";

/**
 * Discriminated union of the two delegated MCP actor flavors.
 *
 * - `chat`: a human chat user calling via OpenAI's hosted MCP relay. The
 *   transport applies the version- and declaration-bound admission decision
 *   (`evaluateDelegatedChatAdmission`) — read + discovery + dispatch only.
 * - `agent_run`: an agent dispatched by the chat, running its work via the
 *   bridge → orchestration → cinatra-mcp tool. The transport leaves the
 *   tool policy UNRESTRICTED because the dispatched agent's job is to
 *   perform REAL operations (the dispatcher's design intent). Per-handler
 *   authz still gates mutations.
 * - `public_site_widget`: an authenticated end user driving the S5
 *   WordPress/Drupal public-site widget through `/api/assistants/chat`. The
 *   transport maps this to a dedicated CLOSED, kind-keyed `delegated-widget`
 *   tool policy (NOT the broad chat allowlist) that caps the token to the one
 *   CMS-edit primitive for its bound `kind`. `platformRole` is union-narrowed
 *   to `"member"` (NEVER `platform_admin`): the widget OBO token omits the role
 *   claim and the verifier hard-codes `member`, so the platform-admin
 *   immediate-allow can't trigger for a widget delegation. `instanceId` is the
 *   SERVER-DERIVED canonical row (verified-origin re-pin) the boundary asserts
 *   the tool-arg instance against. The token's two seals — its parent `cwu_`
 *   row and its turn's run id — are checked by the HOST's authorization layer
 *   before this actor is ever built (cinatra#2687) and deliberately do not
 *   appear here: they are what earned the frame, not something the frame grants.
 *
 * Existing callers that only read `userId`, `orgId`, `platformRole` are
 * union-compatible; discriminating callsites must check `actor.delegation`.
 */
export type DelegatedMcpActor =
  | {
      delegation: "chat";
      userId: string;
      orgId: string | null;
      platformRole: "platform_admin" | "member";
      /**
       * The assistant that answers the turn (cinatra#7915): the signed `asst`
       * claim of the token, never a tool argument. The transport is the only
       * writer. A frame without it names no assistant, and a start of an agent
       * in it is refused.
       */
      assistant?: string;
    }
  | {
      delegation: "agent_run";
      userId: string;
      orgId: string;
      runId: string;
      platformRole: "platform_admin" | "member";
      /**
       * The agent's anchored scope-ceiling CHAIN, minted into the OBO token and
       * re-derived + validated (containment) at mint. Carried here so the
       * transport can stamp it onto the request frame; no surface enforces it
       * yet. Always present on a valid agent-run token — a missing chain fails
       * closed at the verifier (never reconstructs this actor).
       */
      oboCeiling: OboCeilingChain;
      /**
       * The NORMALIZED connector-instance pin (cinatra#2017 S2 / B1), from the
       * agent-run token's signed `pin:{ck,iid}` claim. OPTIONAL — absent ⇒ org
       * scope. The governed invoker reads THIS one field regardless of token type
       * (the widget branch normalizes its `inst`/`knd` into the same shape). The
       * transport boundary is the only writer.
       */
      connectorInstancePin?: { connectorKey: string; instanceId: string };
      /**
       * The run's execution attempt id at token-mint time (the `att` claim,
       * cinatra#1939 S3). OPTIONAL: pre-claim tokens verify without it through
       * their TTL — but the org-write run authority NEVER mints without it
       * (the mint matches it against the run row's CURRENT attempt; stale →
       * refused). Absence only ever means an unstamped frame.
       */
      executionAttemptId?: string;
      /**
       * The verified step of the calling model step (the token's `stp` claim,
       * cinatra#3745): the executing step's id the flow runtime signed and the
       * bridge verified before minting. OPTIONAL — a token without it carries
       * no step. The transport stamps it on the frame as `verifiedStepId`.
       */
      verifiedStepId?: string;
      verifiedExecutedSource?: VerifiedExecutedRunSource;
      /** The token's `pdc` claim (cinatra#3745): the publish decision the call was made under, only beside a proof. */
      verifiedPublishDecisionId?: string;
      /** The token's `sci` claim (cinatra#6469): the visit of the model step that made the call, only beside a proof. */
      verifiedStepCallId?: string;
    }
  | {
      delegation: "public_site_widget";
      /** The authenticated end user (cwu_ claim). */
      userId: string;
      /** The end user's org — REQUIRED (the widget path is org-scoped). */
      orgId: string;
      /**
       * The SERVER-DERIVED canonical instance id (the verified-origin re-pin).
       * The boundary asserts the model-supplied `*_content_editor_run`
       * `instanceId` arg equals THIS value (fail-closed `instance_pin_mismatch`),
       * re-imposing the OLD route's origin pin across the model-chosen-instance
       * seam. Never a forgeable body/tool field.
       */
      instanceId: string;
      /**
       * The connector KIND (from the token's `knd` claim). Binds the token to
       * its editor primitive — a `wordpress` widget token can never drive a
       * `drupal_content_editor_run` and vice versa.
       */
      kind: "wordpress" | "drupal";
      /**
       * Per-turn nonce (the token's `jti`) — the audit handle that distinguishes
       * two tokens minted for the same turn. The TURN BINDING itself is the
       * token's `run` seal, checked against the live `assistant_turns` row by
       * the host before this actor exists (cinatra#2687); this field never was
       * that binding, and reading it as one is the defect #2687 closed.
       */
      jti: string;
      /** The assistant that answers the turn (the token's `asst` claim); see the chat branch. */
      assistant?: string;
      /**
       * The end user's REAL platform tier (cinatra#2674, epic #2564 S8e).
       *
       * It used to be union-narrowed to `"member"` — a floor whose ONE
       * justification was that the embedding site possessed the widget bearer.
       * S8e ends that possession: the credential is minted for the Cinatra frame
       * and is never held by the CMS backend or the parent page. So the widget
       * carries the person's real standing here, exactly as their in-app session
       * does, which is the epic's parity rule with no floored axis.
       *
       * `member` remains the default in every uncertain case: the claim is
       * absent on a token minted before this slice and on any token whose claim
       * is not the exact elevated literal.
       */
      platformRole: "platform_admin" | "member";
      /**
       * Did the `cwu_` that authorized this turn carry the `lifecycle.read`
       * grant (cinatra#2577, epic #2564 S8d)? A signed claim on the widget OBO
       * token, never caller input. OPTIONAL and FAIL-CLOSED: absent (an older
       * token, a turn whose consent predates the grant) reads as no grant, and
       * the read-only lifecycle handlers refuse generically without it.
       *
       * It is the GRANT and nothing more. The reader's actual standing — org
       * role, teams, project grants — is resolved live at read time, and every
       * row is access-checked, so this flag can widen nothing on its own.
       */
      lifecycleRead?: boolean;
      /**
       * The NORMALIZED connector-instance pin (cinatra#2017 S2 / B1), composed at
       * the transport boundary from the widget token's native `inst` (instanceId)
       * + `knd` (connectorKey) — a widget turn is ALWAYS instance-pinned. The
       * governed invoker reads this same field for both token types. The transport
       * boundary is the only writer.
       */
      connectorInstancePin?: { connectorKey: string; instanceId: string };
    };

/**
 * Fail-closed tool-policy dispatch over the VERIFIED delegation type. The
 * `public_site_widget` actor maps to the CLOSED, kind-keyed `delegated-widget`
 * policy and NEVER falls through to "unrestricted"; `chat` maps to the narrow
 * chat allowlist; `agent_run` / no delegation stay unrestricted at registration
 * (per-handler authz + `enforceMcpBoundary` still gate mutations).
 * `widgetDelegationKind` is the VERIFIED `knd` (never caller input) and is
 * undefined for every non-widget mode.
 */
export function selectDelegatedToolPolicy(
  delegatedActor: DelegatedMcpActor | null | undefined,
): {
  toolPolicyMode: "unrestricted" | "delegated-chat" | "delegated-widget";
  widgetDelegationKind: "wordpress" | "drupal" | undefined;
} {
  if (delegatedActor?.delegation === "chat") {
    return { toolPolicyMode: "delegated-chat", widgetDelegationKind: undefined };
  }
  if (delegatedActor?.delegation === "public_site_widget") {
    return { toolPolicyMode: "delegated-widget", widgetDelegationKind: delegatedActor.kind };
  }
  return { toolPolicyMode: "unrestricted", widgetDelegationKind: undefined };
}

/**
 * Session-mint eligibility for the org-write authority (cinatra#1939 S3).
 * The transport mints a MEMBERSHIP-grounded authority ONLY for callers whose
 * identity IS the human's session: a cookie session (no delegation) or a
 * chat-OBO token (the chat relay acting as that human). An `agent_run`
 * delegation is grounded in the RUN's live attempt — its authority comes from
 * the host run verifier, never this mint (minting here would skip the
 * live-attempt check) — and a `public_site_widget` delegation never receives
 * one. All three identity fields must be present: `orgRole` proves the
 * membership row existed at context-build time for the exact (userId, orgId)
 * pair stamped on this same frame. Anything else → false, frame unstamped,
 * org-write-seam writers refuse — fail-closed.
 */
export function shouldMintSessionOrgWriteAuthority(input: {
  delegatedActor: DelegatedMcpActor | null | undefined;
  userId: string | null | undefined;
  orgId: string | null | undefined;
  orgRole: "org_owner" | "org_admin" | "member" | undefined;
}): boolean {
  const { delegatedActor, userId, orgId, orgRole } = input;
  if (delegatedActor && delegatedActor.delegation !== "chat") return false;
  return Boolean(userId && orgId && orgRole);
}

/** A person who calls for themselves, and the organization the call names for them. */
export type PersonOfCall = { userId: string; organizationId: string | null };

/**
 * Read by tool registries (e.g. chat registry, objects layer) to build the actor
 * context. Includes `runId`, `agentId`, `packageVersion`, and `agentSpecVersion`
 * so the objects layer's `getActorExt` can stamp full agent run-context
 * provenance on every saved object. The values are forwarded by `/api/llm-bridge`
 * as `X-Cinatra-*` headers and extracted in the transport handler (see index.tsx).
 */
export type McpRequestContext = {
  clientId?: string;
  orgId?: string | null;
  userId?: string | null;
  runId?: string;
  agentId?: string;
  packageVersion?: string;
  agentSpecVersion?: string;
  /**
   * Derived from the better-auth session role at the transport boundary.
   * When `"platform_admin"`, agent-side registries stamp the
   * platform_admin hint on the actor envelope so admin-gated handlers can
   * authorise the call without re-reading cookies. Set to `"member"` when a
   * session is present but the user is not admin; left undefined for
   * cookieless transports (Bearer-only Claude Code, A2A), where the stored
   * role of the caller's own user id decides (see `userIsCaller`).
   */
  platformRole?: "platform_admin" | "member";
  /**
   * False when `userId` above is not the caller's own: a service account
   * carries its creator's id and the local development fallback the first
   * administrator's. Such a caller holds no platform role of that user, so the
   * registries that look a role up by user id state `member` for it.
   */
  userIsCaller?: boolean;
  /**
   * The person who makes this call, in their own session or with their own verified
   * token. Absent or null for every other caller. Only the transport writes it, for the
   * tool that the request calls. A call that this tool makes by name inside the host
   * (`callHostPrimitive`) and a run that starts in the request do not get it.
   */
  personOfCall?: PersonOfCall | null;
  /**
   * The caller's role in the active organization (`orgId` above), resolved
   * ONCE at transport context-build time from the better-auth membership row
   * for the (resolved orgId, resolved userId) pair — owner → `"org_owner"`,
   * admin → `"org_admin"`, member → `"member"` (same mapping as
   * `cachedResolveOrgRole` in src/lib/auth-session.ts). Left undefined when
   * either id is missing, the membership row does not exist, or the lookup
   * fails — downstream gates keep their existing on-demand
   * `resolveOrgRoleForUser` fallback, so absence never widens access.
   *
   * Trust boundary: only the transport handler writes this field, after the
   * request has been authenticated (cookie session, delegated OBO token, or
   * dev-bypass identity). Coherent with `orgId`/`userId` in the same store
   * frame by construction; consumers must not pair it with an orgId from any
   * other source.
   */
  orgRole?: "org_owner" | "org_admin" | "member";
  /**
   * Set when the request authenticated via a chat-delegated on-behalf-of token.
   * `delegatedRestricted` gates the call-time tool guard
   * in `createMcpRuntimeServer` (defense-in-depth on top of registration-time
   * filtering). `delegatedActor` carries the resolved human chat user.
   */
  delegatedActor?: DelegatedMcpActor | null;
  delegatedRestricted?: boolean;
  /**
   * The ONE immutable admission snapshot this request is deciding against
   * (cinatra#2817 slice 3).
   *
   * Written by `createMcpRuntimeServer`'s policed wrapper onto the frame it
   * re-enters around the user handler, so anything the handler calls IN-PROCESS
   * — notably the self-invoker's `callHostPrimitive` — decides against the
   * SAME snapshot the transport already used to filter registration and to
   * guard this call, instead of loading a fresher one of its own.
   *
   * That mattered: a snapshot loaded mid-request could carry an admission the
   * request's own perimeter had refused, and a nested self-invocation would
   * then reach a primitive the very same request had declined to advertise.
   *
   * ABSENT MEANS "LOAD ONE", not "admit": a self-invocation off the transport
   * (worker / cookie path) has no request snapshot to inherit and loads its own,
   * which denies when the store is unreadable.
   */
  delegatedChatAdmissionSnapshot?: DelegatedChatAdmissionSnapshot;
  /**
   * A2A actor context injected by src/app/api/a2a/route.ts after
   * `verifyA2AAccessToken` succeeds. Trust boundary: only the A2A route
   * handler may write this field (see auth-policy.ts:15 trust-boundary note).
   * When present, registry.ts builds actorType:"a2a" with the scopes/teams/projects
   * from the originating user's verified token, not the bot's model identity.
   */
  a2aActorContext?: {
    userId?: string;
    orgId?: string | null;
    tokenScopes?: string[];
    teamIds?: string[];
    projectIds?: string[];
    // Propagate the canonical project-grant axis alongside the binary
    // `projectIds`. Carrier shape includes grants so every forwarder
    // (packages/agents/src/mcp/registry.ts, src/lib/artifacts/mcp.ts) sees and
    // can forward them; `projectIds` stays for back-compat consumers
    // (auth-policy.ts binary shortcuts at :198 / :490-491). Trust boundary:
    // both fields are ONLY written by src/app/api/a2a/route.ts after
    // verifyA2AAccessToken succeeds.
    projectGrants?: Array<{
      projectId: string;
      effectiveRole: "read" | "write" | "admin" | "owner";
      accessSource: "owner" | "user" | "team" | "organization" | "workspace";
    }>;
    clientId?: string;
  } | null;
  /**
   * Project inheritance frame for the lifetime of a single MCP call OR an
   * agent run. Two distinct producers:
   *
   *   1. Transport-boundary set: the chat surface attaches `projectId` for
   *      a chat-driven invocation BEFORE the request hits `agent_run`. The
   *      MCP `agent_run` handler reads this to populate
   *      `CreateAgentRunInput.projectId` so the run row is tagged at insert.
   *
   *   2. Run-worker entry set: `runAgentBuilderExecutionJob` reads
   *      `run.projectId` from the DB row and wraps the execution body in
   *      `mcpRequestContextStorage.run({ ..., projectContext: { projectId } })`.
   *      Every artifact/object write inside the run reads this frame and
   *      inherits the projectId on its row; substrate-excluded types stay NULL.
   *
   * `null` projectId means an ambient (non-project) execution — writes do
   * NOT auto-tag.
   */
  projectContext?: { projectId: string | null };
  /**
   * The attempt of the run this frame executes (cinatra#4762): the run's
   * reset_generation, read ONCE by the run-worker entry
   * (`runAgentBuilderExecutionJob`) when the attempt starts executing. A
   * produced event written inside the frame for this run records THIS value,
   * never a later read of the run row, so output a delayed writer of an ended
   * attempt writes after a retry's reset never belongs to the next attempt.
   * Only the run-worker entry writes it; never from request input.
   */
  runAttempt?: { runId: string; resetGeneration: number };
  /**
   * The publishing call claim this frame runs under (cinatra#4762): the id of
   * the released publish decision the passthrough route's call check claimed
   * (`publishCallAllowed`) for this run before the call's tool runs. A
   * produced-event write of this run inside the frame passes the in-flight
   * fence of exactly that claim; a claim of any other decision still refuses
   * it. Only the passthrough route writes it, from the claim the server took;
   * never from request input.
   */
  publishCallClaim?: { runId: string; decisionId: string };
  /**
   * cinatra#5196: uses up, once, the released publish decision this frame's sending call was claimed under. Written
   * only by the passthrough route, for a call of a sending tool whose handler uses its release itself
   * (`usesPublishReleaseItself`); the route uses up the release of every other sending call before its tool runs. The
   * handler calls it at the last moment before it sends, after every check of its own; it throws the consumption's
   * refusal, and the handler then sends nothing. Never from request input. `answeredFromRecord`: asked only when the
   * use is refused as already made; true when the handler holds the record of this same submission and answers from
   * it (an identical retry), so the refusal is not the call's answer. It still throws, and the handler sends nothing.
   */
  spendPublishRelease?: (options?: { answeredFromRecord?: () => Promise<boolean> }) => Promise<void>;
  /**
   * The agent-run OBO scope-ceiling chain for this frame, forwarded from the
   * delegated `agent_run` actor (the signed token claim). Present only for
   * agent-run-OBO delegations; undefined for chat / session / machine callers.
   * Carried so the boundary can read it; no surface enforces it yet.
   */
  oboCeiling?: OboCeilingChain;
  /**
   * Host-minted org-write authority for this frame (cinatra#1939 S3): the
   * capability witness `guardOrgMutation` checks INDEPENDENTLY of the org
   * lifecycle table before any org-scoped write. Trust boundary: ONLY
   * authenticated context-build sites write this — session callers minted by
   * the host org-write resolvers (src/lib/org-write/authority.ts), agent-run
   * OBO callers by `verifyRunAuthority`; never from request input. Typed
   * OPAQUELY so this transport package takes no kernel dependency —
   * structurally the kernel's `OrgWriteAuthority`; consumers narrow
   * fail-closed at their seam (a malformed value reads as "no authority").
   */
  orgWriteAuthority?: unknown;
  /**
   * A run id VERIFIED by a trusted server-side run-bound seam (e.g.
   * `/api/agents/passthrough` after `bindBridgeRunId` proves the executing run
   * from the auth-injected context-id). Run-scoped primitives read THIS — never
   * the ambient `runId` above. (Since the #1195 fail-closed cutover the ambient
   * `runId` can only come from a VERIFIED channel — a header-only claim is
   * refused at the transport — but the separation is kept: it is the invariant,
   * not a consequence of one call site.) The transport NEVER writes this field
   * from any request input; only in-process seam code that has itself verified
   * the run may set it. Undefined for every ordinary request. (An OBO
   * `delegation:"agent_run"` actor is the OTHER verified run source — its runId
   * is a signed token claim — so a run-scoped primitive trusts that too.)
   */
  verifiedRunScopeId?: string;
  /**
   * A per-gate-resume submission id VERIFIED by a trusted server-side run-bound
   * seam (#1625). Stamped ONLY alongside `verifiedRunScopeId` by the
   * same seam (`/api/agents/passthrough` after `bindBridgeRunId`), resolved
   * server-side from the AUTHORITATIVE Redis latest-task map
   * (`resolveLatestWayflowGateTaskId`), written unconditionally at each WayFlow
   * input-required interrupt BEFORE the interrupt is published — a fresh task id
   * distinct per gate re-entry (F1). This is NOT read from `agent_runs.a2aTaskId`:
   * that column's best-effort persist can lose a "tuple concurrently updated"
   * race and go stale, whereas the Redis SET never races a Postgres row. A
   * handler that sends keys its record of one submission by THIS id — never a
   * caller-supplied value. The seam fails CLOSED (omits this field) when the Redis value is
   * absent or unreadable. The transport NEVER writes this field from request
   * input; undefined for every ordinary request.
   */
  verifiedSubmissionId?: string;
  /**
   * The step of the run that made this call, VERIFIED (cinatra#3745): the id of
   * the executing compiled step, signed by the flow runtime with its dedicated
   * key over the run's context id and verified by the application. Stamped by
   * the transport ONLY from the channel that served the verified run id — the
   * agent-run on-behalf-of token's signed `stp` claim, else the durable
   * binding's `stepId` (see `resolveRequestRunContext`) — and by a run-bound
   * seam (`/api/agents/passthrough`) alongside `verifiedRunScopeId`. Never
   * present without a verified run id. The transport NEVER writes this field
   * from request input (a header, a tool argument or a body field); undefined
   * for every call that carries no verified step.
   */
  verifiedStepId?: string;
  verifiedExecutedSource?: VerifiedExecutedRunSource;
  /**
   * The publish decision this call was made under, VERIFIED (cinatra#3745): the
   * decision id the flow runtime signed beside the executing-source proof, from
   * the on-behalf-of token's `pdc` claim. Present only with
   * `verifiedExecutedSource` from the same token; never from request input.
   * It names which decision a use of a decision may take; it grants nothing.
   */
  verifiedPublishDecisionId?: string;
  /**
   * The ONE visit of the model step that made this call, VERIFIED
   * (cinatra#6469): the id the flow runtime signed beside the executing-source
   * proof, from the on-behalf-of token's `sci` claim. Present only with
   * `verifiedExecutedSource` from the same token; never from request input.
   * Calls of a repeated request share it, calls of a later visit do not. It
   * grants nothing.
   */
  verifiedStepCallId?: string;
  /**
   * The LENT-ACTION GRANT this turn presented (cinatra#2932, lifecycle-b W5a).
   *
   * WHAT IT IS. A server-minted, signed, single-use authority naming the person,
   * the message, the ONE bound card and the ONE control the assistant may press
   * on it. It is minted at SEND time for a message typed under a bound card and
   * relayed here on a header of the hosted self-MCP reference.
   *
   * WHAT IT IS NOT. It is not the actor token: the actor token says WHO is
   * calling and carries no message and no card, so it can never say what THIS
   * turn may press. Both must be present, and the grant is matched against the
   * frame's own identity by its consumer — holding a grant is not being its
   * subject.
   *
   * TRUST BOUNDARY. ONLY the transport boundary writes this field, and only
   * through `resolveRequestLentActionGrant` below, which admits it for the two
   * delegations a PERSON types under and drops it everywhere else. It is never
   * read from a tool argument: an argument is something a model can invent.
   *
   * IT IS AN OPAQUE STRING HERE, ON PURPOSE. This package holds no app secret
   * and takes no dependency on the codec; the app-layer consumer verifies the
   * signature, the life and the four claims. A malformed value therefore reads
   * as "a grant that will not verify", which is the same fail-closed outcome as
   * no grant at all.
   */
  lentActionGrant?: string;
};

/**
 * The canonical MCP request-context AsyncLocalStorage. Public consumers import
 * this from the package facade (`@cinatra-ai/mcp-server`); package-internal
 * files import it relatively from THIS module (the same backing instance — no
 * `Symbol.for` global, no duplicate ALS). The transport boundary in index.tsx
 * is the only writer of an authenticated frame; downstream registries read it.
 */
export const mcpRequestContextStorage = new AsyncLocalStorage<McpRequestContext>();

/** cinatra#5196: the mark of a primitive handler that uses up its sending call's release itself, through the frame's
 *  `spendPublishRelease`, at the last moment before it sends. A registered symbol, so a copy of the module reads it. */
const USES_PUBLISH_RELEASE_ITSELF = Symbol.for("cinatra.primitive.usesPublishReleaseItself");

/** Marks `handler` as one that uses up its sending call's release itself, and returns it. */
export function markUsesPublishReleaseItself<T extends (...args: never[]) => unknown>(handler: T): T {
  Object.defineProperty(handler, USES_PUBLISH_RELEASE_ITSELF, { value: true });
  return handler;
}

/** True only for a handler `markUsesPublishReleaseItself` marked (an own property, never inherited or written). */
export function usesPublishReleaseItself(handler: unknown): boolean {
  if (typeof handler !== "function") return false;
  return Object.getOwnPropertyDescriptor(handler, USES_PUBLISH_RELEASE_ITSELF)?.value === true;
}

// ---------------------------------------------------------------------------
// The LENT-ACTION GRANT header, admitted (cinatra#2932, lifecycle-b W5a).
//
// PURE AND SYNCHRONOUS so the admission rule is directly unit-testable, and in
// THIS module — the request-context frame it fills — rather than a new file, so
// the locked route graphs do not grow (route-graph ratchet), exactly as
// `resolveRequestRunContext` above states for itself.
//
// THREE RULES, ALL FAIL-CLOSED:
//
//   1. ONLY WHERE A PERSON TYPED. A grant is the authority of a human who sent a
//      message under a bound card, so it is admitted for the two delegations
//      that carry one — the browser chat's `chat` OBO and the site widget's
//      `public_site_widget` OBO — and DROPPED for every other frame. An
//      `agent_run` delegation is a machine acting inside a run: it has no
//      message, no composer and nobody to be the subject of a grant, so a header
//      on that frame is discarded rather than honoured. A frame with no
//      delegation at all is the machine/session transport and is likewise not a
//      typed message.
//   2. SHAPE BEFORE SUBSTANCE. Bounded length and the codec's own base64url
//      alphabet. This is not verification — that needs the app secret and
//      happens app-side — it is refusing to carry an obvious non-grant onto the
//      frame.
//   3. ONE HEADER, ONE GRANT. A repeated or list-valued header is refused
//      outright rather than split, because "which of these did you mean" is not
//      a question an authority may answer for a caller.
// ---------------------------------------------------------------------------

/** The header the hosted self-MCP reference carries a lent-action grant on. */
export const LENT_ACTION_GRANT_HEADER = "x-cinatra-lent-grant";

/** The codec's bound. Kept in step with the app-side codec by its own test. */
const LENT_ACTION_GRANT_MAX_LENGTH = 512;

export function resolveRequestLentActionGrant(input: {
  /** The raw header value, or null/undefined when absent. */
  headerValue?: string | null;
  /** The VERIFIED delegation this request authenticated as. */
  delegatedActor?: DelegatedMcpActor | null;
}): string | undefined {
  const raw = input.headerValue;
  if (typeof raw !== "string") return undefined;
  const value = raw.trim();
  if (value.length === 0 || value.length > LENT_ACTION_GRANT_MAX_LENGTH) return undefined;
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return undefined;
  const delegation = input.delegatedActor?.delegation;
  if (delegation !== "chat" && delegation !== "public_site_widget") return undefined;
  return value;
}

// ---------------------------------------------------------------------------
// Run-context precedence for one MCP request (#1195).
//
// Pure and synchronous so the contract is directly unit-testable; the MCP
// transport handler (index.tsx) resolves the durable binding ONCE per request
// (an immutable result — no second read may race the first) and feeds every
// channel in here. Lives in THIS module (the request-context frame it fills)
// rather than a new file so the locked route graphs don't grow (route-graph
// ratchet): request-context.ts is already reachable wherever index.tsx is.
//
// Channel precedence for the run id:
//   1. "obo"      — a delegated agent-run OBO token (signed at mint; carries
//                   the run id). Independent of redis state: it survives a
//                   durable "invalid" outcome.
//   2. "durable"  — the durable binding resolved through the run row
//                   (readAgentRunByTokenHash) — verified run identity.
//   3. "header"   — the caller-controlled x-cinatra-* headers. The ONLY
//                   remaining legacy/forgeable channel, and it no longer
//                   SERVES: see the retirement note below.
//
// RETIRED (cinatra#1195, this change): the in-process registry channel. The
// module (src/lib/agent-run-context-registry.ts), its shared per-provider
// clientId fallback key, and the `getRunContext` transport wiring are DELETED,
// so `registry` is no longer an input, a precedence step, or a servedBy value.
//
// FAIL-CLOSED SUPPRESSION: a durable outcome of "invalid" (present-but-
// malformed value, token-miss, or verification error after a binding was
// found) suppresses the header channel entirely — the run id AND every
// provenance field. A positive stale/corrupt-credential signal is never
// downgraded into a weaker, forgeable channel. Provenance metadata (agentId /
// packageVersion / agentSpecVersion) is UNTRUSTED tagging input on every
// channel — never an authorization input.
//
// Suppression and DENIAL compose: a present-invalid durable binding is
// refused even without a header claim. It is authoritative evidence that this
// bearer was run-bound; dropping it must not bypass the run policy. An
// independently verified OBO run still wins over stale durable state.
//
// FAIL-CLOSED CUTOVER DENIAL (`failClosed`, now ACTIVE in production wiring):
// a run id that ONLY a legacy/forgeable channel could supply is REFUSED
// (`denied` + the `deniedChannel`), never tagged. Verified channels
// (obo/durable) are untouched. Dropping the run id WITHOUT a paired
// enforcement point would be fail-OPEN (an unattributed run-scoped write,
// worse than a denied one), so the switch and its enforcement point landed
// TOGETHER: the transport (index.tsx) passes `failClosed: true` AND refuses the
// request outright when `denied` is set, so no write can proceed unattributed
// off a refused claim.
// ---------------------------------------------------------------------------

export type DurableRunContextResolution =
  | {
      outcome: "resolved";
      ctx: {
        runId: string;
        agentId?: string;
        packageVersion?: string;
        agentSpecVersion?: string;
        /** The binding's verified step (cinatra#3745), when it carries one. */
        stepId?: string;
        verifiedExecutedSource?: VerifiedExecutedRunSource;
      };
    }
  | { outcome: "invalid" }
  | { outcome: "absent" };

/** The channels that can serve a run id. `"registry"` was removed with the
 *  in-process registry (cinatra#1195) and can no longer be emitted. */
export type RunContextServedBy = "obo" | "durable" | "header" | "none";

/** The remaining legacy/forgeable run-id channel (the raw x-cinatra-* headers)
 *  after the in-process registry was deleted. obo and durable are the VERIFIED
 *  channels. */
export type LegacyRunContextChannel = "header";

export type ResolvedRequestRunContext = {
  runId?: string;
  agentId?: string;
  packageVersion?: string;
  agentSpecVersion?: string;
  /**
   * The verified step of the calling run step (cinatra#3745), taken ONLY from
   * the channel that served the verified run id: the on-behalf-of actor's step
   * when the actor served it, else the durable binding's. Absent without a
   * verified run id and never read from a header.
   */
  stepId?: string;
  verifiedExecutedSource?: VerifiedExecutedRunSource;
  /** The on-behalf-of token's publish decision (cinatra#3745), only beside that token's served proof. */
  publishDecisionId?: string;
  /** The on-behalf-of token's step call id (cinatra#6469), only beside that token's served proof. */
  stepCallId?: string;
  /** Which channel supplied the run id (the cutover metric dimension). */
  servedBy: RunContextServedBy;
  /** True when a durable "invalid" outcome suppressed the legacy channels. */
  suppressed: boolean;
  /**
   * True when a present-invalid durable binding has no independently verified
   * run, or when `failClosed` REFUSED a legacy-only run id (#1195). The run id
   * and legacy provenance are dropped and `servedBy` collapses to "none"; a
   * verified channel (obo / durable) is NEVER denied. Durable-invalid refusal
   * is unconditional; `failClosed` only controls the legacy-header cutover.
   * Distinct from `suppressed`: suppression drops legacy claims; denial is
   * the refusal of known-invalid or legacy-only run authority — the enforcement point treats
   * `denied` (not merely a missing run id) as the signal to reject the request
   * before any run-scoped write can persist (see the transport in index.tsx).
   * The two are NOT mutually exclusive: a suppressed legacy claim is still a
   * claim and is also denied (see `legacyChannel` below).
   */
  denied: boolean;
  /** The legacy channel whose run id was fail-closed-refused, if any. */
  deniedChannel?: LegacyRunContextChannel;
};

/**
 * Re-check an on-behalf-of token's executing-source proof (cinatra#3745)
 * against the run store for this request. Returns undefined when the actor is
 * not an agent-run delegation or carries no proof (nothing to check), true
 * only when `verify` answers true for the token's run and org, and false when
 * `verify` is not wired, answers false, throws or rejects. The transport passes
 * the result to resolveRequestRunContext as `delegatedSourceCurrent`.
 */
export async function verifyDelegatedExecutedSource(
  actor: DelegatedMcpActor | null | undefined,
  verify?: (runId: string, orgId: string, source: VerifiedExecutedRunSource) => Promise<boolean>,
): Promise<boolean | undefined> {
  if (actor?.delegation !== "agent_run" || actor.verifiedExecutedSource === undefined) return undefined;
  if (!verify) return false;
  try {
    return (await verify(actor.runId, actor.orgId, actor.verifiedExecutedSource)) === true;
  } catch {
    return false;
  }
}

export function resolveRequestRunContext(input: {
  /** delegatedActor.runId when delegation === "agent_run"; else undefined. */
  delegatedRunId?: string;
  /** delegatedActor.verifiedStepId when delegation === "agent_run"; else
   *  undefined (cinatra#3745). Used only when the delegated run id serves. */
  delegatedStepId?: string;
  delegatedExecutedSource?: VerifiedExecutedRunSource;
  /** The result of verifyDelegatedExecutedSource for THIS request: true only
   *  when the run store found delegatedExecutedSource current for the token's
   *  run and org. Anything else (false, not checked) refuses a delegated
   *  proof: the token's own claims are fixed at mint and cannot show that the
   *  run is still on that attempt. */
  delegatedSourceCurrent?: boolean;
  /** delegatedActor.verifiedPublishDecisionId when delegation === "agent_run" (cinatra#3745). Used only when the
   *  delegated run id serves with its proof. */
  delegatedPublishDecisionId?: string;
  /** delegatedActor.verifiedStepCallId when delegation === "agent_run" (cinatra#6469). Used only when the delegated
   *  run id serves with its proof. */
  delegatedStepCallId?: string;
  /** The ONE per-request durable resolution (undefined when not consulted —
   *  e.g. a delegated request or no bearer). */
  durable?: DurableRunContextResolution;
  headerRunId?: string;
  headerAgentId?: string;
  headerPackageVersion?: string;
  headerAgentSpecVersion?: string;
  /**
   * Fail-closed control (#1195). When true, a run id that would be served ONLY
   * by the legacy/forgeable header channel (i.e. no verified obo/durable id is
   * available) is REFUSED rather than tagged: the run id and all legacy
   * provenance are dropped, `servedBy` becomes "none", and
   * `denied`/`deniedChannel` report the refusal. Verified channels are never
   * affected. Production wiring passes `true` (the transport also enforces the
   * refusal); the parameter stays explicit so the pure contract is directly
   * testable in both postures.
   */
  failClosed?: boolean;
}): ResolvedRequestRunContext {
  const suppressed = input.durable?.outcome === "invalid";
  const durableCtx =
    input.durable?.outcome === "resolved" ? input.durable.ctx : undefined;

  // The legacy channel is gated by suppression as a UNIT (run id + provenance).
  const headerRunId = suppressed ? undefined : input.headerRunId;
  const headerAgentId = suppressed ? undefined : input.headerAgentId;
  const headerPackageVersion = suppressed
    ? undefined
    : input.headerPackageVersion;
  const headerAgentSpecVersion = suppressed
    ? undefined
    : input.headerAgentSpecVersion;

  // A verified run id (signed OBO token, or the durable binding resolved
  // through the run row) is authoritative and is NEVER fail-closed-denied.
  // An empty string is NOT a run identity: normalize it to absent so a
  // degenerate "" verified id can neither win the run id nor (its real
  // hazard) suppress the fail-closed refusal of a genuine legacy channel.
  const nonEmpty = (v: string | undefined): string | undefined =>
    typeof v === "string" && v.length > 0 ? v : undefined;
  const verifiedRunId =
    nonEmpty(input.delegatedRunId) ?? nonEmpty(durableCtx?.runId);

  // The legacy channel that CLAIMED a run id on this request.
  //
  // Read from the RAW input, DELIBERATELY before the durable-"invalid"
  // suppression above (convergence round 1 finding, #1195 flip). A suppressed claim is
  // still a claim: computing this from the post-suppression value would make
  // `durable:"invalid"` + a header run id resolve to suppressed-but-NOT-denied,
  // so the transport would serve the request with the run id merely dropped —
  // an UNATTRIBUTED run-scoped write off a request that did claim run identity
  // through a retired channel. That is precisely the fail-OPEN outcome this
  // posture exists to prevent, so a claim is refused whether it was dropped by
  // suppression or by denial.
  const legacyChannel: LegacyRunContextChannel | undefined = input.headerRunId
    ? "header"
    : undefined;

  // A present-invalid binding is known run-bound state, not genuine absence.
  // Never downgrade its bearer to an ordinary runless call after authoritative
  // verification fails. Signed OBO retains precedence; truly absent ordinary
  // callers retain their existing behavior. The header cutover flag cannot
  // disable this durable refusal.
  const denied =
    verifiedRunId === undefined &&
    (suppressed || (input.failClosed === true && legacyChannel !== undefined));
  const deniedChannel = denied ? legacyChannel : undefined;

  // Under denial the legacy channel is dropped as a UNIT (run id + provenance),
  // exactly like suppression — never a partial downgrade.
  const effHeaderRunId = denied ? undefined : headerRunId;
  const effHeaderAgentId = denied ? undefined : headerAgentId;
  const effHeaderPackageVersion = denied ? undefined : headerPackageVersion;
  const effHeaderAgentSpecVersion = denied ? undefined : headerAgentSpecVersion;

  const runId = verifiedRunId ?? effHeaderRunId;

  // The verified step (cinatra#3745) rides with the verified run id of the SAME
  // channel: the on-behalf-of actor's step when its run id serves, else the
  // durable binding's when the binding's run id serves. Never a header's, and
  // never without a verified run id.
  const stepId = nonEmpty(input.delegatedRunId)
    ? nonEmpty(input.delegatedStepId)
    : nonEmpty(durableCtx?.runId)
      ? nonEmpty(durableCtx?.stepId)
      : undefined;

  const sourceCandidate = nonEmpty(input.delegatedRunId)
    ? input.delegatedExecutedSource : nonEmpty(durableCtx?.runId) ? durableCtx?.verifiedExecutedSource : undefined;
  const source = sourceCandidate === undefined ? undefined : parseVerifiedExecutedRunSource(sourceCandidate);
  // Refuse any corrupt/mixed-channel proof before dispatch; never borrow another channel's proof.
  if (sourceCandidate !== undefined && (!source || source.stepId !== stepId)) {
    return { servedBy: "none", suppressed: true, denied: true };
  }
  // A delegated proof serves only when it was re-checked current on this
  // request (a token minted under attempt A and replayed after a re-dispatch
  // to attempt B is refused, never served with or without its proof).
  if (source && nonEmpty(input.delegatedRunId) && input.delegatedSourceCurrent !== true) {
    return { servedBy: "none", suppressed: true, denied: true };
  }
  const servedBy: RunContextServedBy = input.delegatedRunId
    ? "obo"
    : durableCtx?.runId
      ? "durable"
      : effHeaderRunId
        ? "header"
        : "none";

  return {
    runId,
    agentId: durableCtx?.agentId ?? effHeaderAgentId,
    packageVersion: durableCtx?.packageVersion ?? effHeaderPackageVersion,
    agentSpecVersion: durableCtx?.agentSpecVersion ?? effHeaderAgentSpecVersion,
    ...(stepId ? { stepId } : {}),
    ...(source ? { verifiedExecutedSource: source } : {}),
    // The publish decision (cinatra#3745) and the step call id (cinatra#6469) ride only with the on-behalf-of proof
    // they were signed beside.
    ...(source && nonEmpty(input.delegatedRunId) && nonEmpty(input.delegatedPublishDecisionId)
      ? { publishDecisionId: input.delegatedPublishDecisionId } : {}),
    ...(source && nonEmpty(input.delegatedRunId) && nonEmpty(input.delegatedStepCallId)
      ? { stepCallId: input.delegatedStepCallId } : {}),
    servedBy,
    suppressed,
    denied,
    deniedChannel,
  };
}

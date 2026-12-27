/**
 * AgentAuthPolicy framework.
 *
 * Single source of truth for the AgentAuthPolicy contract and the bridge
 * between the MCP envelope's `PrimitiveActorContext` and the authorization
 * kernel's `ActorContext`.
 *
 * Responsibility split:
 *   - This file translates MCP actor + run inputs into the kernel's
 *     ActorContext + ResourceRef shape and asks `can()` to decide.
 *   - The authorization kernel (src/lib/authz) owns the allow/deny algorithm.
 *   - This file does NOT wrap can() in try/catch — kernel exceptions
 *     propagate to the caller's existing error handling (fail-closed).
 *
 * Trust boundary: `actor.actorType` (especially "a2a") is set by the
 * calling route after token verification — see /api/a2a hardening in
 * the route layer. This file trusts the supplied actor.
 */
import "server-only";

import { can, AuthzError, POLICY_VERSION, logAuditEvent } from "@/lib/authz";
import type { ActorContext, Permission, ResourceRef, AuditEventInput } from "@/lib/authz";
import {
  enforceResourceAccess,
  type ResourceForAccessCheck,
} from "@/lib/authz/enforce-resource-access";
import type { PrimitiveActorContext } from "@cinatra-ai/mcp-client";
import {
  listAccessibleOrgIdsForUser,
  readTeamsForUser,
  readProjectGrantsForUser,
  type ProjectGrant,
} from "@/lib/better-auth-db";
import { isPlatformAdmin, resolveOrgRoleForUser } from "@/lib/auth-session";
import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server";
import { resolveCallerPlatformRole, resolveStartProbeRoleHints } from "./frame-role-hints";
// OBO scope-ceiling helpers (pure zero-dep subpath — never the heavy facade).
//  - `resourceWithinCeiling` + `CeilingResource`: facet form used by the skills
//    gate (`requireResourceAccess`, #1052) AND the agent-template rows
//    (`agent_get` / `agent_list`, #1051).
//  - `oboCeilingContains`: run-chain ⊇ actor-chain containment for
//    `enforceRunAccess` (#1051) — the run's persisted anchor chain must contain
//    every element of the accessing agent's ceiling.
import {
  oboCeilingContains,
  resourceWithinCeiling,
  type CeilingResource,
  type OboCeilingChain,
} from "@cinatra-ai/mcp-server/obo-ceiling";
import { normalizeOwnerLevel } from "@/lib/authz/resource-ref";

// Client-safe types and schema live in auth-policy-types.ts so that client
// components can import them without pulling in this file's server-only guard.
export {
  AgentAuthPolicySchema,
  AgentAuthPolicyVisibilitySchema,
  AgentAuthPolicyVisibilitySelectionSchema,
  DEFAULT_AGENT_AUTH_POLICY,
  normalizeVisibilitySelection,
  isExactlyOwner,
} from "./auth-policy-types";
export type {
  AgentAuthPolicy,
  AgentAuthPolicyVisibility,
  AgentAuthPolicyVisibilitySelection,
  AgentTemplateVisibilityOptions,
} from "./auth-policy-types";
import { AgentAuthPolicySchema, DEFAULT_AGENT_AUTH_POLICY } from "./auth-policy-types";
import type {
  AgentAuthPolicy,
  AgentAuthPolicyVisibility,
  AgentAuthPolicyVisibilitySelection,
} from "./auth-policy-types";

// ---------------------------------------------------------------------------
// Operation → Permission mapping
//
// This mapping covers all run-access operations. The HITL operations
// (approveHitl, respondToHitl, editOutput) are mapped here so any
// call site can
// enforce by passing the operation name without re-implementing the mapping.
//
// An exhaustive `switch` with a `never` default ensures that adding a
// variant to RunAccessOperation without a matching OPERATION_PERMISSION
// entry fails tsgo typecheck.
// ---------------------------------------------------------------------------

export type RunAccessOperation =
  | "list"
  | "read"
  | "execute"
  | "approveHitl"
  | "respondToHitl"
  | "editOutput"
  // cancel + share are reachable JWT scopes (Permission enum +
  // PERMISSION_SET in src/lib/authz/scope-map.ts both include them); without
  // a corresponding RunAccessOperation literal, a token holding scope
  // "run.cancel" cannot be intersected against any operation, and a future
  // cancel handler that forgets to call enforceRunAccess silently bypasses
  // the intersection. The exhaustive `never` guards in policyAllows + the
  // future cancel/share handlers force a downstream visibility-tier
  // decision once added here.
  | "cancel"
  | "share";

export const OPERATION_PERMISSION: Record<RunAccessOperation, Permission> = {
  list: "run.list",
  read: "run.read",
  execute: "run.resume",
  approveHitl: "run.approveHitl",
  respondToHitl: "run.respondToHitl",
  editOutput: "run.editOutput",
  cancel: "run.cancel",
  share: "run.share",
};

// ---------------------------------------------------------------------------
// Bridge: PrimitiveActorContext → ActorContext
//
// `buildActorContextFromPrimitive` and `ActorRoleHints` live in
// `src/lib/authz/build-actor-context.ts` so the generic
// `enforceResourceAccess` helper can build kernel actors
// without depending on this agent-builder package. The exports below are
// thin re-exports preserving back-compat for every existing call site.
// ---------------------------------------------------------------------------

import {
  buildActorContextFromPrimitive,
  type ActorRoleHints,
} from "@/lib/authz/build-actor-context";

export { buildActorContextFromPrimitive };
export type { ActorRoleHints };

// Resource-access helpers: requireResourceAccess, actorContextFromMcpRequest,
// buildScopeReason, and SkillResourceRef
// ---------------------------------------------------------------------------

/**
 * Resource reference used by requireResourceAccess.
 * `level` mirrors SkillLevel from @cinatra-ai/skills.
 * `ownerId` is the team id / project id / user id depending on level
 * (id format varies by creation path — see src/lib/id-policy.ts, #1907).
 */
export type SkillResourceRef = {
  resourceType: "skill" | "registry";
  resourceId: string;
  level?: string; // mirrors SkillLevel: "system"|"team"|"organization"|"workspace"|"project"|"personal"|"agent"
  visibility?: AgentAuthPolicyVisibility;
  organizationId?: string;
  ownerId?: string;
  /**
   * DURABLE owner identity for user-authored (personal/custom) skills
   * (cinatra#1416, AC1). Unlike `ownerId` — which mirrors the MUTABLE
   * `(level, scope)` tuple's scope and is overwritten by the compatibility
   * projection when the skill's access is broadened — this field carries the
   * persisted `ownerUserId` and never changes with the visibility tuple.
   * When set, the owner is admitted for read AND manage BEFORE the policy
   * union runs (broadening a personal skill must never lock its owner out),
   * and `manage` on such a resource is ownership-keyed: scope grants convey
   * read/use only (the AC2/AC5 matrix). Absent for package-shipped skills —
   * every legacy branch is unchanged for those.
   */
  ownerUserId?: string;
  /**
   * CANONICAL enforcement source (multi-scope access W4, #1073). The effective
   * access-policy visibility union for this skill — the skill's own
   * `accessPolicy.runListVisibility` when set, else the parent package's
   * (resolved by the caller). When present and non-empty, `requireResourceAccess`
   * evaluates it ANY-MATCH: an actor matching ANY token is admitted. This is
   * what lets an OR-policy like `[team:t1, project:p2]` admit members of EITHER
   * scope — a projection the single `(level, scope)` tuple cannot represent.
   *
   * When OMITTED the legacy `(level, scope)` branches run instead — the
   * transitional bridge for registry refs and skill rows not yet carrying a
   * canonical policy. `level` is retained for the structural system-hidden gate,
   * the OBO ceiling facet mapping, and the workspace carve-outs (all evaluated
   * around, not replaced by, the policy union) as a label/index hint only —
   * never as the membership decision when `policy` is present.
   */
  policy?: readonly AgentAuthPolicyVisibility[];
  /**
   * AUTHORITATIVE flag: this skill is the `widget-chat.*`-capability skill of
   * an active extension, i.e. the SYSTEM PROMPT served to an UNAUTHENTICATED
   * in-CMS widget chat. Set ONLY by the skills layer from the extension
   * manifest's `cinatra.capabilities` (see `isWidgetChatSkillId`) — NEVER from
   * a slug/id naming convention. When true, the narrow roleless-internal-model
   * read carve-out in `requireResourceAccess` applies (the unauthenticated
   * widget stream has no org/user identity). Defaults to `false` for every
   * other workspace skill, which stays org-gated.
   */
  isWidgetChatSkill?: boolean;
};

/**
 * Centralized helper that builds a `SkillResourceRef` from a stored skill
 * row. Passing `organizationId: callerOrgId` at every call site is
 * tautological with the `requireResourceAccess` org check
 * (`actor.organizationId === resource.organizationId`) and can let
 * cross-org reads of `level: "organization"` skills pass undetected.
 *
 * The correct shape:
 *   - For `level: "organization"` rows: `organizationId` is the SKILL'S
 *     owning org. Persisted shape is `skill.scope` (mirrors the legacy
 *     `(level, scope)` tuple projection used across the catalog).
 *   - For `level: "workspace"`: `organizationId` is unused by the policy
 *     branch (workspace gate checks `actor.organizationId` directly);
 *     pass undefined to make the no-op explicit.
 *   - For `level: "team" | "project" | "personal"`: only `ownerId` matters
 *     for the policy check; `organizationId` is unused — pass undefined.
 *   - For `level: "system"`: only the platform_admin short-circuit
 *     applies; both fields unused.
 *
 * Callers MUST use this helper for any skill access gate to avoid the
 * tautology.
 */
export function buildSkillResourceRef(
  skill: {
    id: string;
    level?: string;
    scope?: string | null;
    /**
     * AUTHORITATIVE widget-chat marker, resolved by the skills layer from the
     * extension manifest (`isWidgetChatSkillId`). Threaded through so the
     * workspace-read carve-out is keyed on the manifest capability contract,
     * never on the skill id's shape. Omitted ⇒ `false`.
     */
    isWidgetChatSkill?: boolean;
    /**
     * EFFECTIVE access policy for this skill — the skill's own `accessPolicy`
     * when set, else the parent package's (the caller resolves the inheritance;
     * see `resolveEffectiveSkillAccessPolicy` in @cinatra-ai/skills). When
     * present its `runListVisibility` union becomes the CANONICAL enforcement
     * source (any-match) and the legacy `(level, scope)` membership branches are
     * bypassed. Omitted / null ⇒ the transitional `(level, scope)` fallback.
     */
    accessPolicy?: AgentAuthPolicy | null;
    /**
     * DURABLE owner user id for user-authored (personal/custom) skills
     * (cinatra#1416, AC1) — the persisted `ownerUserId` catalog field, NOT the
     * tuple's `scope`. Thread it for every catalog-row-backed ref so the owner
     * keeps read+manage after the skill's access is broadened (the projection
     * rewrites `scope` to the granted locus). Omit/null for package skills.
     */
    ownerUserId?: string | null;
  },
): SkillResourceRef {
  return {
    resourceType: "skill",
    resourceId: skill.id,
    level: skill.level,
    ownerId: skill.scope ?? undefined,
    ownerUserId: skill.ownerUserId ?? undefined,
    // The single non-tautological field: for org-scoped rows the policy
    // compares against the skill's owning org. For every other level the
    // policy branch ignores this field — undefined makes that explicit.
    organizationId: skill.level === "organization" ? (skill.scope ?? undefined) : undefined,
    isWidgetChatSkill: skill.isWidgetChatSkill ?? false,
    // Canonical multi-scope union (W4). `runListVisibility` is the field the
    // catalog projects to `(level, scope)` (see writeSkillAccessPolicy), so it
    // is the authoritative "who may see/use this skill" dimension. Undefined
    // when the skill carries no effective policy → the tuple fallback runs.
    policy: skill.accessPolicy?.runListVisibility,
  };
}

/**
 * Single auth-decision chokepoint for non-run resources (skills, registries).
 *
 * Resolves silently on allow, throws AuthzError on deny.
 * - 404 "hidden" when level === "system" and actor is not platform_admin.
 * - 403 "forbidden" for all other denials.
 *
 * IMPORTANT: always load the resource before calling this. Return 404 if
 * the resource is not found regardless of auth (callers must not distinguish
 * "not found" from "denied" via timing).
 */
export function requireResourceAccess(
  actor: ActorContext,
  resource: SkillResourceRef,
  // "read" = resolve / view the resource (the default — including the
  // roleless buildSkillTools model actor reading a workspace-visible chat skill);
  // "manage" =
  // mutate it (skills_installed_upsert). Workspace resources are readable
  // by EVERY workspace user ("Workspace: All" means all users) but only
  // org_admin/org_owner may MANAGE them — the blast-radius guard.
  mode: "read" | "manage" = "read",
): void {
  // OBO scope-ceiling containment — evaluated BEFORE the platform_admin bypass
  // (and before every owner/level short-circuit below), so a delegated agent run
  // stays confined to the agent's anchored scope even when the invoking user is a
  // platform admin OR the resource's own owner. `actor.oboCeiling` is set ONLY for
  // agent-run OBO delegated actors (threaded from the signed token onto the kernel
  // actor in actorContextFromMcpRequest); undefined ⇒ no-op for every human /
  // session / machine caller. Load-bearing ordering, mirrors the #1051 kernel
  // surfaces and the workflows/dashboards resolvers in this wave.
  if (
    actor.oboCeiling &&
    !resourceWithinCeiling(skillResourceToCeilingFacets(resource, actor), actor.oboCeiling)
  ) {
    throw new AuthzError({ statusCode: 403, reason: "forbidden", message: "Access denied." });
  }
  // platform_admin bypass — mirrors policyAllows shortcircuit
  if (actor.platformRole === "platform_admin") return;

  if (resource.level === "system") {
    throw new AuthzError({ statusCode: 404, reason: "hidden", message: "Not found." });
  }
  // DURABLE-owner short-circuit for user-authored skills (cinatra#1416, AC1).
  // Ownership is a persisted attribute (`ownerUserId`), independent of the
  // mutable `(level, scope)` tuple AND of the policy union below: broadening a
  // personal skill to `[team:t1]` strips the redundant `owner` token
  // (normalizeVisibilitySelection) and rewrites the tuple's scope to the
  // granted locus, so without this check the owner would be locked out of
  // their own skill. The owner is admitted for read AND manage. Runs AFTER the
  // OBO ceiling containment (a delegated actor stays confined even when the
  // invoking user owns the resource) — mirroring the platform_admin ordering.
  if (resource.ownerUserId && actor.principalId === resource.ownerUserId) return;
  // Ownership-keyed MANAGE for user-authored skills (cinatra#1416, AC2/AC5).
  // On a durable-owner skill, only the owner (returned just above) and
  // platform_admin (returned earlier) may MANAGE; every other principal —
  // members of granted scopes included — gets read/use ONLY. This runs BEFORE
  // both the canonical-policy union AND the (level, scope) tuple fallback
  // below, so a broadened personal skill that projected to level="team"/
  // "project" (and thus has no canonical `policy` on the ref) can never leak
  // `manage` to a tuple-matching scope member. Package-shipped skills (no
  // ownerUserId) keep the legacy union/tuple manage semantics untouched.
  if (mode === "manage" && resource.ownerUserId) {
    throw new AuthzError({ statusCode: 403, reason: "forbidden", message: "Access denied." });
  }
  // Canonical multi-scope enforcement (W4, #1073). When the ref carries an
  // effective access policy, the visibility union is the SOLE membership
  // decision: admit on ANY matching token (OR-visibility), else deny. This
  // supersedes the `(level, scope)` branches below, which the tuple can no
  // longer faithfully represent for an OR-policy like `[team:t1, project:p2]`.
  // A single-token policy reproduces the exact pre-array decision, so migrated
  // callers are behaviour-preserving. `level`/`ownerId`/`organizationId` remain
  // available above (system-hidden, OBO facets) and inside the workspace/owner
  // token predicates as structural hints — never as the union decision here.
  if (resource.policy && resource.policy.length > 0) {
    // (The owned-skill `manage` denial is hoisted above the policy branch so
    // it also covers the tuple-fallback path — cinatra#1416, AC2/AC5.)
    for (const token of resource.policy) {
      if (matchSkillAccessToken(token, actor, resource, mode)) return;
    }
    throw new AuthzError({ statusCode: 403, reason: "forbidden", message: "Access denied." });
  }
  if (resource.level === "organization") {
    if (!resource.organizationId || actor.organizationId !== resource.organizationId) {
      throw new AuthzError({ statusCode: 403, reason: "forbidden", message: "Access denied." });
    }
    return;
  }
  if (resource.level === "team" && resource.ownerId) {
    if (actor.teamIds?.includes(resource.ownerId)) return;
    throw new AuthzError({ statusCode: 403, reason: "forbidden", message: "Access denied." });
  }
  if (resource.level === "project" && resource.ownerId) {
    if (actor.projectIds?.includes(resource.ownerId)) return;
    throw new AuthzError({ statusCode: 403, reason: "forbidden", message: "Access denied." });
  }
  if (resource.level === "workspace") {
    if (decideWorkspaceAccess(actor, resource, mode)) return;
    throw new AuthzError({ statusCode: 403, reason: "forbidden", message: "Access denied." });
  }
  // Owner short-circuit: personal/agent/third-party/undefined levels fall here.
  if (resource.ownerId && actor.principalId === resource.ownerId) return;
  throw new AuthzError({ statusCode: 403, reason: "forbidden", message: "Access denied." });
}

/**
 * Workspace-tier read/manage decision — the SINGLE source of truth for
 * "Workspace: All" access, shared by the legacy `level === "workspace"` branch
 * and the canonical policy branch's `workspace` token predicate so the two can
 * never drift.
 *
 * Read is granted to either an authenticated workspace principal (real userId +
 * orgId — restored via the OBO bridge's transport-stamped actor.orgId in skills
 * handlers' resolveOrgIdFromSession(actor)), OR the internal roleless
 * buildSkillTools model actor reading the chat package's OWN infrastructure
 * prompts (`@cinatra-ai/chat:chat-` prefix, narrowly scoped to the MCP
 * service-account shape), OR that same roleless actor reading an
 * AUTHORITATIVELY-flagged widget-chat skill (`isWidgetChatSkill`, stamped by the
 * skills layer from the extension manifest's `widget-chat.*` capability — never
 * the id's shape, so an arbitrary look-alike skill is not exposed and the
 * cross-org workspace-read enumeration guard holds). Manage stays admin.
 */
function decideWorkspaceAccess(
  actor: ActorContext,
  resource: SkillResourceRef,
  mode: "read" | "manage",
): boolean {
  const hasWorkspacePrincipal =
    Boolean(actor.organizationId) &&
    Boolean(actor.principalId) &&
    actor.principalId !== "system";
  const isInternalModelChatSkillRead =
    mode === "read" &&
    actor.principalType === "ServiceAccount" &&
    actor.authSource === "mcp" &&
    actor.principalId === "system" &&
    resource.resourceType === "skill" &&
    typeof resource.resourceId === "string" &&
    resource.resourceId.startsWith("@cinatra-ai/chat:chat-");
  const isInternalModelWidgetChatSkillRead =
    mode === "read" &&
    actor.principalType === "ServiceAccount" &&
    actor.authSource === "mcp" &&
    actor.principalId === "system" &&
    resource.resourceType === "skill" &&
    resource.isWidgetChatSkill === true;
  if (
    mode === "read" &&
    (hasWorkspacePrincipal ||
      isInternalModelChatSkillRead ||
      isInternalModelWidgetChatSkillRead)
  )
    return true;
  if (mode === "manage") {
    return actor.orgRole === "org_admin" || actor.orgRole === "org_owner";
  }
  return false;
}

/**
 * Per-token decision for the canonical skill access-policy union (W4, #1073).
 * Folded any-match by `requireResourceAccess`: the actor is admitted iff ANY
 * token in the effective `runListVisibility` union admits them. Each token
 * reproduces the EXACT membership semantics of the legacy `(level, scope)`
 * branch it replaces, so a single-token policy is behaviour-identical to the
 * pre-array gate and a multi-token policy is their union (OR-visibility).
 *
 * Runs AFTER the platform_admin bypass, the system-hidden gate, and the OBO
 * ceiling containment check in `requireResourceAccess` — none of which this
 * predicate re-evaluates.
 *
 *   workspace    → shared decideWorkspaceAccess (principal / internal-model
 *                  carve-outs for read; org_admin/org_owner for manage)
 *   org:<id>     → actor's active org equals <id>
 *   org (legacy) → actor's active org equals the ref's owning org (fail closed
 *                  when the owning org is unknown — a bare `org` token carries
 *                  no id of its own)
 *   team:<id>    → actor is a member of team <id>
 *   project:<id> → actor holds a grant on project <id>
 *   owner        → actor is the resource owner (mirrors the owner short-circuit)
 *   admin        → deny. For SKILLS `admin` means "platform admins only" (the
 *                  picker's "Workspace: Admins only"; legacy projection was
 *                  `level:"system"`, hidden from non-platform admins). The
 *                  platform_admin bypass already returned upstream, so any
 *                  non-platform actor reaching this token is denied in BOTH
 *                  read and manage — matching the legacy system-hidden gate and
 *                  the run matcher. (NOT org_admin: that would OVER-GRANT manage
 *                  vs the tuple — a distinct token from `workspace`, whose
 *                  manage IS org_admin via decideWorkspaceAccess.)
 */
function matchSkillAccessToken(
  token: AgentAuthPolicyVisibility,
  actor: ActorContext,
  resource: SkillResourceRef,
  mode: "read" | "manage",
): boolean {
  if (token === "workspace") return decideWorkspaceAccess(actor, resource, mode);
  if (token.startsWith("org:")) {
    return actor.organizationId === token.slice("org:".length);
  }
  if (token === "org") {
    // Bare legacy `org` carries no id — bind to the ref's owning org and fail
    // closed when unknown, so it never widens to "any org member".
    return Boolean(resource.organizationId) && actor.organizationId === resource.organizationId;
  }
  if (token.startsWith("team:")) {
    return Boolean(actor.teamIds?.includes(token.slice("team:".length)));
  }
  if (token.startsWith("project:")) {
    return Boolean(actor.projectIds?.includes(token.slice("project:".length)));
  }
  if (token === "owner") {
    // Durable owner identity first (user-authored skills, cinatra#1416): the
    // tuple's `ownerId`/scope is a projection that stops naming the owner once
    // access is broadened. Fall back to the tuple for package-era refs.
    if (resource.ownerUserId) return actor.principalId === resource.ownerUserId;
    return Boolean(resource.ownerId) && actor.principalId === resource.ownerId;
  }
  // `admin` = platform-admin-only for skills (legacy `level:"system"` gate).
  // platform_admin already returned upstream, so deny here in read AND manage —
  // granting org_admin would OVER-GRANT manage vs the tuple (`workspace` is the
  // distinct token whose manage IS org_admin, via decideWorkspaceAccess above).
  // `admin` and any unrecognized token: deny.
  return false;
}

/**
 * Map a `SkillResourceRef` onto the shared `CeilingResource` facets consumed by
 * `resourceWithinCeiling`. The skill catalog's `level`
 * (system/team/organization/workspace/project/personal/agent) collapses onto the
 * ceiling's owner axis (user/team/organization/workspace) + project refinement:
 *
 *   - system                 → no tenant/owner/project ⇒ outside EVERY org-floored
 *                              ceiling (a platform-global skill is never within an
 *                              agent's org/user/team/project anchor → denied).
 *   - organization           → owner {organization, org}, orgId = the skill's REAL
 *                              owning org (`resource.organizationId`), so a
 *                              cross-org org-skill fails the ceiling's org floor.
 *   - team | workspace       → owner {tier, ownerId}.
 *   - project                → projectId = ownerId (the project id); no owner element.
 *   - personal | agent | ⊥   → owner {user, ownerId} (personal clamps to user tier).
 *
 * For the grant-scoped levels whose ref does not carry an explicit org
 * (team/workspace/project/personal), orgId falls back to the invoker's active org.
 * That is sound: these are org-scoped grants and an agent-run OBO actor shares the
 * run org that produced the chain's org floor, so the OWNER / PROJECT element does
 * the real narrowing while the org floor stays satisfied for in-org resources
 * (genuine cross-org skills are never resolved into the ref on the in-org OBO path).
 */
function skillResourceToCeilingFacets(
  resource: SkillResourceRef,
  actor: ActorContext,
): CeilingResource {
  const level = resource.level;
  if (level === "system") {
    return { orgId: null, owner: null, projectId: null };
  }
  const orgId = resource.organizationId ?? actor.organizationId ?? null;
  if (level === "project") {
    return { orgId, owner: null, projectId: resource.ownerId ?? null };
  }
  if (level === "team" || level === "workspace") {
    return resource.ownerId
      ? { orgId, owner: { tier: level, id: resource.ownerId }, projectId: null }
      : { orgId, owner: null, projectId: null };
  }
  if (level === "organization") {
    return {
      orgId,
      owner: orgId ? { tier: "organization", id: orgId } : null,
      projectId: null,
    };
  }
  // personal | agent | undefined ⇒ user-tier owner (personal-skill tools clamp to
  // the invoking user's tier).
  return resource.ownerId
    ? { orgId, owner: { tier: "user", id: resource.ownerId }, projectId: null }
    : { orgId, owner: null, projectId: null };
}

/**
 * Async adapter: resolves teamIds and projectIds from the DB, then delegates
 * to buildActorContextFromPrimitive.
 *
 * PRECONDITION: actor.userId and orgId must both be non-null for DB queries
 * to run. If either is falsy, teamIds/projectIds remain undefined and any
 * team:/project: visibility branch will deny legitimate members.
 * Callers must always resolve orgId from session first.
 *
 * NOTE: readTeamsForUser returns { id, name }[] — we map .id, NOT .teamId.
 */
export async function actorContextFromMcpRequest(
  actor: PrimitiveActorContext,
  orgId?: string | null,
): Promise<ActorContext> {
  let teamIds: string[] | undefined;
  let projectGrants: ProjectGrant[] | undefined;

  if (actor.userId && orgId) {
    const teams = await readTeamsForUser(actor.userId, orgId);
    teamIds = teams.map((t) => t.id);
    // Route through the canonical resolver
    // (owned ∪ accessed, role-by-authority, active-org-anchored). teamRoles
    // is unavailable from public."teamMember" (no role column; verified
    // better-auth-db.ts:93) — missing teamRoles degrades a team-owned
    // implicit grant to {read, team} which is safe (never over-grants) and
    // preserves the binary projectIds back-compat.
    projectGrants = await readProjectGrantsForUser(actor.userId, orgId, {
      teamIds,
    });
  }

  // The caller's own platform role: without it the kernel's `platform_admin`
  // check inside requireResourceAccess never passes for an administrator.
  const platformRole = await resolveCallerPlatformRole(actor);

  // Use the orgRole carried natively on the MCP request context (resolved
  // once at transport context-build time) instead of re-resolving the
  // membership row per gate. ORG-MATCH GUARD (fail closed): the carried role
  // is only meaningful for the transport's own (userId, orgId) identity
  // pair, but this adapter's `orgId` param is sometimes the RESOURCE's org
  // (e.g. template.orgId at handlers.ts agent_template delete) — attaching a
  // role resolved for a different org would mis-scope authority across
  // orgs. Additionally require the store userId to match the envelope's
  // actor.userId so a forwarded envelope for another principal never
  // inherits the transport caller's role. On any mismatch the hint stays
  // undefined and the kernel/gates keep their existing on-demand
  // `resolveOrgRoleForUser` fallback behavior (never widens).
  let orgRole: "org_owner" | "org_admin" | "member" | undefined;
  const requestCtx = mcpRequestContextStorage.getStore();
  if (
    requestCtx?.orgRole &&
    orgId != null &&
    requestCtx.orgId === orgId &&
    actor.userId != null &&
    requestCtx.userId === actor.userId
  ) {
    orgRole = requestCtx.orgRole;
  }

  // Pass projectGrants (canonical axis); projectIds is derived inside
  // buildActorContextFromPrimitive (single derivation).
  const built = buildActorContextFromPrimitive(actor, orgId, {
    teamIds,
    projectGrants,
    platformRole,
    orgRole,
  });

  // Thread the agent-run OBO scope-ceiling from the transport request frame onto
  // the kernel actor so `requireResourceAccess` can confine delegated skill reads
  // to the agent's anchored scope. Present ONLY for agent-run OBO delegations
  // (stamped on the frame by the MCP boundary from the signed token); undefined
  // for chat / session / machine callers, leaving their behavior unchanged.
  if (requestCtx?.oboCeiling) {
    (built as ActorContext).oboCeiling = requestCtx.oboCeiling;
  }
  return built;
}

/**
 * Resolve the admin-standing inputs the non-published agent_template visibility
 * gate (`applyAgentTemplateVisibility` in ./store, admin-parity P4 cinatra#1129)
 * needs from a Better Auth session: the acting user id, their platform role,
 * their ACTIVE-org role, and active org id. A `platform_admin` sees every
 * non-published template; an org admin/owner of a template's OWNING org sees
 * that org's non-published templates (the store gate compares this active org id
 * to the template's `orgId`, so an admin of a DIFFERENT org never gains
 * visibility). Returns `includeNonPublished: true` so callers can spread the
 * whole bag straight into `readAgentTemplateBySlug`. An anonymous session yields
 * the legacy behaviour (no admin standing, no user id).
 *
 * Lives here (not a standalone module) so it reuses this file's existing
 * `@/lib/auth-session` edge and adds no new node to the route module graph.
 * The return shape is structurally the store's `AgentTemplateVisibilityOptions`.
 */
export async function resolveTemplateVisibilityActor(
  session:
    | {
        user?: { id?: string | null; role?: string | null } | null;
        session?: { activeOrganizationId?: string | null } | null;
      }
    | null
    | undefined,
): Promise<{
  actorUserId: string | null;
  includeNonPublished: boolean;
  actorPlatformRole: "platform_admin" | "member";
  actorOrgRole: "org_owner" | "org_admin" | "member" | undefined;
  actorOrganizationId: string | null;
}> {
  const actorUserId = session?.user?.id ?? null;
  if (!actorUserId) {
    return {
      actorUserId: null,
      includeNonPublished: true,
      actorPlatformRole: "member",
      actorOrgRole: undefined,
      actorOrganizationId: null,
    };
  }
  const actorOrganizationId = session?.session?.activeOrganizationId ?? null;
  const actorPlatformRole = isPlatformAdmin(session) ? "platform_admin" : "member";
  // platform_admin bypasses the org-anchored branch; only query the membership
  // row for a non-platform-admin with an active org.
  const actorOrgRole =
    actorPlatformRole === "platform_admin" || !actorOrganizationId
      ? undefined
      : await resolveOrgRoleForUser(actorOrganizationId, actorUserId);
  return {
    actorUserId,
    includeNonPublished: true,
    actorPlatformRole,
    actorOrgRole,
    actorOrganizationId,
  };
}

/** Per-token scope-reason copy (UI-SPEC §C). Returns null for "owner" (owner
 * access is implicit) and any unrecognized token. */
function scopeReasonForToken(
  visibility: AgentAuthPolicyVisibility,
  context: { orgName?: string; teamName?: string; projectName?: string },
): string | null {
  if (visibility === "owner") return null;
  if (visibility.startsWith("team:"))
    return `You can see this because you're a member of ${context.teamName ?? "a team"}.`;
  if (visibility === "org" || visibility.startsWith("org:"))
    return `You can see this because you're a member of ${context.orgName ?? "your organization"}.`;
  if (visibility.startsWith("project:"))
    return `You can see this because you're part of ${context.projectName ?? "a project"}.`;
  if (visibility === "workspace") return "Visible to everyone in the workspace.";
  if (visibility === "admin") return "Visible to platform admins only.";
  return null;
}

/**
 * Pure helper: maps an AgentAuthPolicyVisibility value — a single token OR a
 * NON-EMPTY selection array (multi-scope W2) — to the locked UI-SPEC §C copy.
 *
 * A selection joins its DISTINCT per-token reasons (a union of grants). A
 * scalar (or single-token array) reduces to the exact pre-array single reason,
 * so existing single-token callers are unchanged. `owner` tokens contribute no
 * reason; an all-`owner`, empty, or undefined input returns null. `context`
 * carries one org/team/project name set — a multi-token selection spanning
 * several concrete loci reuses those names (richer per-token naming is the W3
 * picker's wiring).
 */
export function buildScopeReason(
  visibility:
    | AgentAuthPolicyVisibility
    | readonly AgentAuthPolicyVisibility[]
    | undefined,
  context: { orgName?: string; teamName?: string; projectName?: string },
): string | null {
  if (!visibility) return null;
  const tokens: readonly AgentAuthPolicyVisibility[] = Array.isArray(visibility)
    ? visibility
    : [visibility];
  const reasons: string[] = [];
  for (const t of tokens) {
    const r = scopeReasonForToken(t, context);
    if (r && !reasons.includes(r)) reasons.push(r);
  }
  return reasons.length > 0 ? reasons.join(" ") : null;
}

// ---------------------------------------------------------------------------
// Run-access enforcer — throws AuthzError on deny
// ---------------------------------------------------------------------------

/**
 * Structural subset of AgentRunRecord needed by enforceRunAccess. Defined here
 * (not imported from store.ts) to avoid the circular import store.ts → auth-policy.ts.
 *
 * `orgId` is populated from `agent_runs.org_id`. The cross-org guard inside
 * `can()` is fully active for run-level reads: when the actor's
 * organizationId (sourced from `session.session.activeOrganizationId` via
 * `ActorRoleHints.actorOrganizationId`) differs from `run.orgId`, the kernel
 * denies unless `actor.platformRole === "platform_admin"`. Combined with
 * the owner short-circuit, the run owner still reaches the policy gate
 * regardless of actor org; non-owners crossing orgs are denied at the kernel.
 *
 * `effectivePolicy` is the resolved AgentAuthPolicy for this run — usually
 * `run.authPolicy ?? template.agentAuthPolicy ?? DEFAULT_AGENT_AUTH_POLICY`.
 * When supplied, `enforceRunAccess` consults the policy fields;
 * when omitted, the policy gate is skipped and only the kernel `can()` call
 * is consulted. List-level probes (`runBy: null, orgId: null`) intentionally
 * do not carry a policy — list-level decisions are made via per-row policy
 * filtering at the list layer.
 */
export type RunForAccessCheck =
  | {
      id: string;
      runBy: string | null;
      orgId?: string | null;
      effectivePolicy?: AgentAuthPolicy | null;
      // Co-owners are populated by PermissionsScreen SSR and any other
      // upstream resolver that builds a RunForAccessCheck. The
      // field is OPTIONAL (undefined treated as []) to keep the existing
      // call-site surface area unchanged; callers that want the co-owner
      // branch to fire must populate it. Used by enforceRunAccess to grant
      // the full COOWNER_OPS set defined at the bottom of this file —
      // currently `list, read, execute, approveHitl, respondToHitl,
      // editOutput, cancel, share`. `run.managePermissions` stays
      // owner+admin only.
      coOwnerUserIds?: string[];
      /**
       * The run's PERSISTED OBO scope-ceiling chain (`agent_runs.obo_ceiling`,
       * derived at dispatch from the run's LOCKED template anchor + org +
       * project — W1/#1050). Surfaced onto `AgentRunRecord` by `deserializeRun`,
       * so every full-row caller (`readAgentRunById`, the run mutation handlers,
       * the per-row list filters) carries it via `{ ...run }`. The run ceiling
       * gate (`enforceRunAccess`) treats:
       *   - `undefined` (a synthetic probe that is NOT a real persisted run:
       *     the template-execute probe, the connector probe) → SKIP; those gate
       *     a capability, not access to an existing run row;
       *   - `null` (a real run whose stored chain is malformed/corrupt) → DENY
       *     (fail closed);
       *   - a chain → containment check against the accessing agent's ceiling.
       */
      oboCeiling?: OboCeilingChain | null;
      /**
       * Set ONLY by a template-execute probe (the `agent_run` start check).
       * Such a probe stands for a run that does not exist yet: its `runBy` is
       * the caller (the future run owner) and its `coOwnerUserIds` are empty,
       * so neither says anything about who may START the agent. When this is
       * set, `enforceRunAccess` skips the run owner / co-owner short-circuits
       * (they apply to real runs only) and admits directly only the agent's
       * own trusted parties listed here (its owner, installer, creator and
       * co-owners). Every other caller goes through the kernel and the
       * agent's execute policy (`runExecuteVisibility`). Absent on every real
       * run and on the connector probe.
       */
      templateExecuteProbe?: { trustedUserIds: readonly string[] };
    }
  | null
  | undefined;

/**
 * Resolve the effective AgentAuthPolicy for a run. Single source of truth
 * for the resolution order shared by `readAgentRunById`, the
 * `readAgentRunsByTemplate` post-filter loop, and the PermissionsScreen
 * surfaced source-badge.
 *
 * Order (most-specific wins):
 *   1. run.authPolicy        — per-run override stored in agent_runs.auth_policy
 *   2. template.agentAuthPolicy — template default stored in agent_templates.agent_auth_policy
 *   3. DEFAULT_AGENT_AUTH_POLICY — locked owner-only fallback
 *
 * Three sites independently computed this with
 * `run.authPolicy ?? template.agentAuthPolicy ?? DEFAULT_AGENT_AUTH_POLICY`.
 * A future change to add a fourth tier would require touching all three.
 * Centralized here.
 */
export function resolveEffectivePolicy(
  run: { authPolicy: AgentAuthPolicy | null } | null | undefined,
  template: { agentAuthPolicy: AgentAuthPolicy | null } | null | undefined,
): AgentAuthPolicy {
  return (
    run?.authPolicy ??
    template?.agentAuthPolicy ??
    DEFAULT_AGENT_AUTH_POLICY
  );
}

/**
 * Apply the configured AgentAuthPolicy as a tightening filter on top of the
 * kernel's allow decision. The four policy fields
 * (runListVisibility, runDataVisibility, runExecuteVisibility, allowRunSharing)
 * are stored and surfaced in the UI and consulted here by enforceRunAccess.
 *
 * Mapping operation -> visibility field:
 *   list           -> runListVisibility
 *   read           -> runDataVisibility
 *   execute        -> runExecuteVisibility
 *   approveHitl    -> runExecuteVisibility (HITL approval is an execute-tier op)
 *   respondToHitl  -> runExecuteVisibility (HITL response is an execute-tier op)
 *   editOutput     -> runDataVisibility    (safe default = read tier)
 *
 * Visibility -> who-can-act:
 *   "owner" -> only run owner (already short-circuited above)
 *   "org"   -> any org member (kernel cross-org guard already applied)
 *   "admin" -> only platform_admin (or org_admin where supported)
 *
 * NON-owner callers reach this path only when can() also said allow. The
 * policy tightens — never widens — the kernel's decision: a policy of
 * "admin" demotes an org member from allow to deny; a policy of "org"
 * does not block kernel-allowed admins. The owner grant short-circuits
 * this gate for owners (we never check the policy against the owner).
 *
 * `actor.actorType === "human"` non-owners with platformRole "platform_admin"
 * always satisfy the "admin" visibility tier. This mirrors the authorization
 * kernel's platform_admin-bypasses-org-guard semantics.
 */
export function policyAllows(
  policy: AgentAuthPolicy,
  op: RunAccessOperation,
  actor: ActorContext,
): boolean {
  // platform_admin bypass. The doc comment above promises platform_admin non-owners
  // always satisfy the "admin" visibility tier, and the surrounding
  // admin-override surface (PermissionsScreen canEdit, permissions-actions
  // admin gate) lets admins edit any run's policy. This mirrors the
  // kernel semantic: platform_admin bypasses org-guard and
  // resource-guard alike.
  if (actor.platformRole === "platform_admin") return true;
  // Multi-scope W2: each visibility field is a NON-EMPTY array (a union of
  // grants). The matcher is ANY-MATCH — the actor is admitted iff SOME token in
  // the selected field admits them (`matchRunVisibilityToken` is the per-token
  // decision). A single-token field (every writer until the W3 multi-select
  // picker) reduces to the exact pre-array scalar decision, so this can neither
  // over- nor under-grant an existing policy.
  let tokens: AgentAuthPolicyVisibilitySelection;
  switch (op) {
    case "list":
      tokens = policy.runListVisibility;
      break;
    case "read":
    case "editOutput":
      tokens = policy.runDataVisibility;
      break;
    case "execute":
    case "approveHitl":
    case "respondToHitl":
    case "cancel":
      // cancel is an execute-tier op (mutates run state).
      tokens = policy.runExecuteVisibility;
      break;
    case "share":
      // share is gated by allowRunSharing first; if the policy
      // forbids sharing entirely, deny regardless of visibility tier.
      // Otherwise it surfaces run data to a wider audience and follows
      // runDataVisibility (read-tier).
      if (!policy.allowRunSharing) return false;
      tokens = policy.runDataVisibility;
      break;
    default: {
      // Exhaustive guard. When RunAccessOperation gains a new variant this
      // line fails tsgo and forces an explicit decision about which visibility
      // tier governs the new op.
      const _exhaustive: never = op;
      throw new Error(
        `policyAllows: unhandled RunAccessOperation: ${String(_exhaustive)}`,
      );
    }
  }
  // Any-match: admit if ANY token in the field admits the actor. `op` is
  // forwarded so the owner-aware "admin" tier can hold the H4 doctrine — it
  // widens NON-execute ops to org admins but never an execute-tier op (see
  // matchRunVisibilityToken).
  return tokens.some((visibility) => matchRunVisibilityToken(visibility, actor, op));
}

// Execute-tier run ops (mutate run state). These map to runExecuteVisibility in
// policyAllows. The owner-aware "admin" visibility tier must NOT widen these to
// org admins: admin EXECUTE-widening, if ever wanted, belongs in the kernel's
// platform_admin DIRECT_GRANTS (H4 doctrine), never in policyAllows.
const RUN_EXECUTE_TIER_OPS: ReadonlySet<RunAccessOperation> = new Set([
  "execute",
  "approveHitl",
  "respondToHitl",
  "cancel",
]);

/**
 * Per-token run-visibility decision — the single-token predicate the any-match
 * matcher in {@link policyAllows} folds over each field's token array. Runs
 * ONLY for non-platform-admin actors (platform_admin is short-circuited in
 * policyAllows before any token is consulted) and AFTER the kernel `can()`
 * cross-org guard.
 *
 * Tiers (run path). NOTE: `"admin"` here is OWNER-AWARE (admin-parity P4,
 * cinatra#1129) — it now CONVERGES with the owner-aware `"admin"` in the
 * extension matcher (`packages/extensions/src/enforce-extension-access.ts`
 * `hasAdminStandingOverExtension`): platform_admin OR an org admin/owner of the
 * run's org. platform_admin is short-circuited in policyAllows; an
 * org_admin/org_owner is admitted here.
 *   workspace    → every same-org member (guard already passed) → allow
 *   org:<id>     → actor's active org equals <id>
 *   team:<id>    → actor is a member of <id>
 *   project:<id> → actor holds a grant on <id>
 *   admin        → org_admin/org_owner of the run's org for a NON-execute op;
 *                  execute-tier ops keep the platform-admin-only semantics
 *                  (H4 doctrine — see below). platform_admin already returned
 *                  true upstream.
 *   owner        → deny (owner is short-circuited above the policy gate)
 *   org (legacy) → allow (kernel cross-org guard already applied)
 */
function matchRunVisibilityToken(
  visibility: AgentAuthPolicyVisibility,
  actor: ActorContext,
  op: RunAccessOperation,
): boolean {
  if (visibility === "workspace") {
    // "Workspace: All" means EVERY workspace user can use the resource — not
    // just org_admin/org_owner — matching the canonical UI label
    // "Workspace: All" (cinatra#2372 audience vocabulary).
    // Safe here because policyAllows() runs AFTER enforceRunAccess() + the
    // kernel can() cross-org guard for non-owners (src/lib/authz/enforce.ts):
    // an anonymous/missing actor is already rejected upstream and a
    // different-org actor is already blocked by the org guard. Manage/grant of
    // workspace visibility stays admin-only (canGrantWorkspace +
    // requireResourceAccess mode:"manage").
    return true;
  }
  if (typeof visibility === "string" && visibility.startsWith("org:")) {
    return actor.organizationId === visibility.slice("org:".length);
  }
  if (typeof visibility === "string" && visibility.startsWith("team:")) {
    return Boolean(actor.teamIds?.includes(visibility.slice("team:".length)));
  }
  if (typeof visibility === "string" && visibility.startsWith("project:")) {
    return Boolean(
      actor.projectIds?.includes(visibility.slice("project:".length)),
    );
  }
  // "admin" tier — owner-aware (admin-parity P4, cinatra#1129). platform_admin
  // already returned true in policyAllows above; an org admin/owner of the
  // run's org is admitted here for LIST / READ / editOutput / share.
  // matchRunVisibilityToken runs ONLY after enforceRunAccess + the kernel can()
  // cross-org guard, so a non-owner actor reaching this token is same-org as the
  // run — an org_admin/org_owner here IS an admin of the run's org (mirrors
  // hasAdminStandingOverExtension). A plain member is still denied.
  //
  // H4 DOCTRINE (execute stays out of policyAllows): the "member" role already
  // carries run.resume and org_admin inherits member, so a same-org org admin
  // PASSES the kernel can() gate for execute-tier ops and would reach this
  // token. We must therefore explicitly refuse to widen an execute-tier op's
  // "admin" policy to org admins here — otherwise an admin-tier
  // runExecuteVisibility would silently grant org admins execute. Admin
  // execute-widening, if ever wanted, belongs in the kernel's platform_admin
  // DIRECT_GRANTS, never in this matcher.
  if (visibility === "admin") {
    if (RUN_EXECUTE_TIER_OPS.has(op)) return false;
    return actor.orgRole === "org_admin" || actor.orgRole === "org_owner";
  }
  // "owner" tier never allows here — owner is short-circuited above the policy
  // gate. Any non-owner reaching this code with visibility="owner" is denied.
  if (visibility === "owner") return false;
  // "org" (legacy bare token) defers to the kernel's already-passed allow
  // decision (which has applied the cross-org guard).
  return true;
}

/**
 * Enforce run-level access. Resolves silently on allow, throws AuthzError on deny.
 *
 * Status-code policy:
 *   - run is null/undefined           → 404 hidden     ("don't leak existence")
 *   - actor is null/undefined         → 403 forbidden  ("no anonymous run access")
 *   - actor present + can() === false → 403 forbidden  ("decision denial")
 *
 * The 403 vs 404 split here trades information leakage at the list layer
 * (which filters to allowed runs upstream) for the well-behaved "you can't
 * read this specific run" UX (accepted disclosure).
 */
export async function enforceRunAccess(
  run: RunForAccessCheck,
  actor: PrimitiveActorContext | null | undefined,
  op: RunAccessOperation,
  roles?: ActorRoleHints,
): Promise<void> {
  if (!run) {
    throw new AuthzError({
      statusCode: 404,
      reason: "hidden",
      message: "Not found.",
    });
  }
  if (!actor) {
    throw new AuthzError({
      statusCode: 403,
      reason: "forbidden",
      message: "Run access denied.",
    });
  }

  const permission = OPERATION_PERMISSION[op];

  // ---------------------------------------------------------------------------
  // Token-scope ceiling — enforced FIRST, BEFORE the owner / co-owner
  // short-circuits (codex Q1 "two invariants").
  //
  // A token's scope claim is a HARD upper bound that no role grant — not even
  // run ownership or co-ownership — can exceed. Previously this check ran only
  // AFTER the owner / co-owner short-circuits returned, so a token-bearing
  // owner or co-owner could perform an op its token did not grant (e.g. a
  // read-scoped A2A token resuming its own run). Moving it ahead of the
  // short-circuits closes that gap while preserving the original semantics for
  // non-token actors:
  //   - tokenScopes === undefined  -> non-token actor (HumanUser via UI,
  //     InternalWorker via BullMQ, internal model/agent): NO ceiling, skip.
  //   - tokenScopes === []         -> token issued with no / no-intersecting
  //     scopes: DENY ALL (fail-closed behavior; the
  //     producer must emit [] not undefined for A2A — see a2a-auth.ts).
  //   - tokenScopes missing `permission` -> DENY this op.
  // The post-delegation block below is now redundant for the ceiling but is
  // kept as defense-in-depth (it re-derives the same actorContext).
  const ceilingScopes = buildActorContextFromPrimitive(
    actor,
    run.orgId ?? null,
    roles,
  ).tokenScopes;
  if (
    ceilingScopes !== undefined &&
    (ceilingScopes.length === 0 || !ceilingScopes.includes(permission))
  ) {
    throw new AuthzError({
      statusCode: 403,
      reason: "forbidden",
      message: `Run access denied: token scope insufficient (required ${permission}).`,
    });
  }

  // ---------------------------------------------------------------------------
  // Agent-run OBO scope-ceiling — a SECOND hard upper bound, enforced HERE
  // (alongside the token-scope ceiling above) BEFORE the runBy owner / co-owner
  // short-circuits AND before the delegated kernel `can()` / platform-admin
  // path (W2/#1051). Otherwise a run-owner or platform-admin invoker would
  // nullify the ceiling for every delegated run, letting a narrowly-anchored
  // agent reach a run outside its scope.
  //
  // Fires ONLY for agent-run-OBO delegated actors (`actor.oboCeiling` present;
  // undefined for every human / session / A2A / machine caller → skip). The
  // run is bounded by its OWN persisted chain (`run.oboCeiling`), which was
  // derived at dispatch from the run's LOCKED template anchor + org + project —
  // NOT from `runBy`, so an agent always reads its own run (its run's anchor ==
  // the agent's anchor) while a team-anchored agent stays confined to
  // team-anchored runs. `oboCeilingContains(run.oboCeiling, actor.oboCeiling)`
  // holds iff every element of the agent's ceiling is contained in the run's
  // chain (agent ⊆ run) — the containment form of "the run is within the
  // agent's ceiling".
  //
  //   - run.oboCeiling === undefined → a synthetic probe (template-execute /
  //     connector), NOT a real persisted run — SKIP (the probe gates a
  //     capability, not access to a run row);
  //   - run.oboCeiling === null      → a real run with a corrupt stored chain
  //     — DENY (fail closed);
  //   - a chain that does not contain the agent's chain → DENY.
  if (
    actor.oboCeiling &&
    run.oboCeiling !== undefined &&
    !oboCeilingContains(run.oboCeiling, actor.oboCeiling)
  ) {
    throw new AuthzError({
      statusCode: 403,
      reason: "forbidden",
      message: "Run access denied: outside agent scope ceiling.",
    });
  }

  // Co-owner short-circuit MUST run BEFORE delegating
  // to enforceResourceAccess because runs carry a wider co-owner op set
  // (list / read / execute / approveHitl / respondToHitl / editOutput /
  // cancel / share) than the generic helper's RESOURCE_COOWNER_OPS
  // (read/update/manageMembers only). Keeping it here preserves the
  // run-specific contract.
  // Owner short-circuit. The authorization kernel does not currently
  // grant any role for "actor owns this user-owned resource" (resolveRoles in
  // src/lib/authz/enforce.ts only consults team-owned resources via
  // ownerType==="team", and org roles only fire when actor and resource share
  // an org). Without this short-circuit, every legitimate run owner whose
  // actor came through the MCP bridge would be denied — including for
  // self-owned runs. The default policy is "owner-only" across all
  // ops, so granting the owner here matches both the spec and the user's
  // expectation. NOTE: this is op-agnostic — owners can list/read/execute/
  // approveHitl/respondToHitl/editOutput their own runs. The policy
  // tightening below still tightens visibility above the owner gate (e.g.
  // runDataVisibility="admin" can hide a run from its owner if intentionally
  // configured), so the kernel's allow path is preserved for the non-owner
  // path.
  //
  // Any authenticated actor whose userId matches run.runBy is short-circuited
  // through without calling the kernel. MCP OAuth clients (actorType="model")
  // and A2A agents (actorType="a2a") also carry a userId and store it in
  // run.runBy at creation time, so they must be able to read/resume their own
  // runs — the owner short-circuit is not limited to browser-session humans.
  // The owner short-circuit runs BEFORE the delegated kernel decision AND
  // before policy tightening: owners bypass both `can()` and the
  // AgentAuthPolicy gate (policy tightening only applies to non-owner
  // callers). Functionally identical to the user-owner branch inside
  // enforceResourceAccess; duplicated here so token-scope + policy
  // tightening below are not reached for owners.
  //
  // A template-execute probe (`run.templateExecuteProbe`) is NOT a real run:
  // its runBy is the caller, so this short-circuit and the co-owner one below
  // are skipped for it. Only the agent's own trusted parties are admitted
  // directly; every other caller reaches the kernel and the agent's execute
  // policy below.
  const templateProbe = run.templateExecuteProbe;
  if (templateProbe) {
    if (actor.userId && templateProbe.trustedUserIds.includes(actor.userId)) {
      return;
    }
  } else if (
    actor.userId &&
    run.runBy &&
    run.runBy === actor.userId
  ) {
    return;
  }

  // ---------------------------------------------------------------------------
  // Co-owner short-circuit. A row in run_co_owners for this
  // run grants the actor the full COOWNER_OPS set (see the bottom of this
  // file): list, read, execute, approveHitl, respondToHitl, editOutput,
  // cancel, share. `run.managePermissions` stays owner+admin only.
  //
  // The check fires BEFORE the kernel `can()` call because `can()` only
  // grants user-owned resources to the owner (and a co-owner is, by
  // definition, NOT the owner). Without this short-circuit, the co-owner
  // would be denied at the kernel layer for any "owner"-visibility policy.
  // The co-owner branch sits AFTER the owner short-circuit and BEFORE
  // can() / token-scope / policyAllows.
  //
  // The co-owner list is populated upstream. When
  // run.coOwnerUserIds is undefined, the branch is a no-op — callers that
  // want co-owner access enforced must attach the list.
  //
  // OPERATION_PERMISSION mapping recap — co-owners get equal rights to
  // the original owner:
  //   "list"          → run.list                                   → IN
  //   "read"          → run.read                                   → IN
  //   "execute"       → run.resume                                 → IN
  //   "approveHitl"   → run.approveHitl                            → IN
  //   "respondToHitl" → run.respondToHitl                          → IN
  //   "editOutput"    → run.editOutput                             → IN
  //   "cancel"        → run.cancel                                 → IN
  //   "share"         → run.share                                  → IN
  // `run.managePermissions` is the only owner-only op and is NOT in
  // COOWNER_OPS.
  // ---------------------------------------------------------------------------
  // No `actor.actorType === "human"` guard here:
  // A2A callback actors and MCP OAuth clients carry a userId and can be
  // registered as co-owners. Excluding them would cause spurious denials on
  // approveHitl for legitimate A2A co-owners — the co-owner branch matches
  // the owner short-circuit above.
  if (
    !templateProbe &&
    actor.userId &&
    run.coOwnerUserIds &&
    run.coOwnerUserIds.length > 0 &&
    run.coOwnerUserIds.includes(actor.userId) &&
    COOWNER_OPS.has(op)
  ) {
    return;
  }

  // admin-parity P4 (cinatra#1129): resolve the actor's role in the RUN's org so
  // the owner-aware run "admin" visibility tier — and the kernel's org grant —
  // recognize an org admin/owner of the run's org on surfaces that do NOT
  // pre-resolve it (the MCP role hints). This is the run access layer deriving
  // orgRole "from userId + the run's organizationId" per the #1129 plan, so
  // those callers need not thread orgRole.
  //
  // SAFETY GUARD — the derivation fires ONLY when the caller declared the
  // actor's active org (`roles.actorOrganizationId`) AND it equals the run's
  // org. This binds the derived authority to the org the actor is ALREADY
  // acting in: it can never grant a multi-org user cross-active-org access, and
  // a session-backed caller that forgets `actorOrganizationId` degrades to the
  // pre-P4 deny (never a widening) rather than defaulting the org to run.orgId.
  // Also excludes owner/co-owner (already returned above) and platform_admin
  // (bypasses every gate). MUST run BEFORE the kernel probe so an org admin
  // actually passes `can()` for run.read/list. resolveOrgRoleForUser is
  // per-request cached, so the list path's per-row calls collapse to one query.
  let effectiveRoles = roles;
  if (
    roles?.orgRole === undefined &&
    roles?.platformRole !== "platform_admin" &&
    actor.userId &&
    run.orgId &&
    roles?.actorOrganizationId === run.orgId
  ) {
    const derivedOrgRole = await resolveOrgRoleForUser(run.orgId, actor.userId);
    if (derivedOrgRole) effectiveRoles = { ...roles, orgRole: derivedOrgRole };
  }

  // Delegate the owner-short-circuit + kernel can()
  // decision to the generic helper. coOwnerUserIds is intentionally
  // cleared on the delegated probe: runs use a wider co-owner op set
  // than the helper's RESOURCE_COOWNER_OPS, so the run-specific branch
  // above is the single source of truth for run co-ownership.
  // `permission` was resolved at the top for the token-scope ceiling.
  const probe: ResourceForAccessCheck = {
    resourceType: "run",
    resourceId: run.id,
    organizationId: run.orgId ?? null,
    ownerLevel: "user",
    ownerId: run.runBy ?? "",
    visibility: null,
  };
  try {
    await enforceResourceAccess(probe, actor, permission, effectiveRoles);
  } catch (err) {
    // Preserve the run-specific deny message contract used by existing
    // tests (handlers-auth-policy + auth-policy-token-scope) while
    // re-using the kernel decision.
    if (err instanceof AuthzError) {
      throw new AuthzError({
        statusCode: err.statusCode,
        reason: err.reason,
        message: err.statusCode === 404 ? "Not found." : "Run access denied.",
      });
    }
    throw err;
  }

  // Build the actor context for the post-delegation token-scope and
  // policy-tightening checks. Both layers operate on the kernel
  // ActorContext shape (tokenScopes + platformRole), which the helper
  // built internally but did not surface.
  const actorContext = buildActorContextFromPrimitive(
    actor,
    run.orgId ?? null,
    effectiveRoles,
  );

  // Token-scope intersection (additive to the kernel role-grant
  // check above; runs AFTER can() returned allow). If the actor was
  // authenticated via an A2A token with declared scopes, the requested
  // permission MUST be one of those scopes. This is a hard upper bound:
  // even if the actor's role grants the permission, the token does not.
  // A service_account role grants run.read AND
  // agent.execute, but a token whose scope claim is "run.read" only must
  // not be allowed to execute.
  //
  // Skip the check when tokenScopes is undefined — non-A2A actors
  // (HumanUser, InternalWorker, System) carry no token-scope restriction.
  // An empty array (length === 0) is NOT undefined; an empty array means
  // "token issued with no scopes" and denies everything (defensive).
  if (
    actorContext.tokenScopes !== undefined &&
    (actorContext.tokenScopes.length === 0 ||
      !actorContext.tokenScopes.includes(permission))
  ) {
    throw new AuthzError({
      statusCode: 403,
      reason: "forbidden",
      message: `Run access denied: token scope insufficient (required ${permission}).`,
    });
  }

  // Tighten the kernel allow decision against the configured
  // AgentAuthPolicy when one is supplied on the run probe. Without this,
  // the four AgentAuthPolicy fields the user configured in the Permissions
  // tab (runListVisibility, runDataVisibility, runExecuteVisibility) had
  // zero effect on access decisions — the UI promised "Anyone in my
  // organization" gating but the back-end was hardcoded to whatever the
  // kernel decided based on role membership.
  if (run.effectivePolicy) {
    if (!policyAllows(run.effectivePolicy, op, actorContext)) {
      throw new AuthzError({
        statusCode: 403,
        reason: "forbidden",
        message: "Run access denied.",
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Co-owners have FULL equal rights to the original owner. Adding someone as
// a co-owner is the explicit transfer of equivalent authority.
// ---------------------------------------------------------------------------
const COOWNER_OPS: ReadonlySet<RunAccessOperation> = new Set<RunAccessOperation>([
  "list",
  "read",
  "execute",
  "approveHitl",
  "respondToHitl",
  "editOutput",
  "cancel",
  "share",
]);

// ---------------------------------------------------------------------------
// Full connector use authority.
// ---------------------------------------------------------------------------

/**
 * Delegates connector use checks to the full canonical helper in
 * `@/lib/connector-authority`.
 *
 * This adapter treats the dependency as `required` because legacy call-sites
 * don't carry a requirement field. Newer call-sites should use
 * `requireConnectorAuthority` directly with their per-dep `required|optional`
 * value.
 *
 * Throws an AuthzError-shaped Error on deny.
 */
export async function checkConnectorAccess(
  connectorId: string,
  actor: PrimitiveActorContext,
): Promise<void> {
  const { requireConnectorAuthority } = await import("@/lib/connector-authority");
  const synthActor = {
    principalType: "HumanUser",
    principalId: (actor as { userId?: string }).userId ?? "anonymous",
    authSource: (actor as { source?: string }).source ?? "mcp",
    policyVersion: POLICY_VERSION,
    organizationId: (actor as { orgId?: string }).orgId,
    orgRole: (actor as { orgRole?: string }).orgRole,
    platformRole: (actor as { platformRole?: string }).platformRole,
  } as unknown as Parameters<typeof requireConnectorAuthority>[1];
  const decision = await requireConnectorAuthority(connectorId, synthActor, {
    mode: "use",
    requirement: "required",
  });
  if (!decision.allowed) {
    throw Object.assign(
      new Error(`Connector access denied: ${connectorId} (${decision.reason})`),
      { name: "AuthzError", statusCode: 403, reason: "forbidden" },
    );
  }
}

// ---------------------------------------------------------------------------
// Agent template access
// ---------------------------------------------------------------------------
/**
 * Facet-based agent-run OBO scope-ceiling test for an agent-template row
 * (W2/#1051) — shared by `agent_get` (authorizeAgentTemplateRead) and the
 * `agent_list` per-row filter. Returns `true` when no ceiling applies (a
 * non-OBO caller: `oboCeiling` undefined). Agent templates carry no project
 * refinement, so a project-anchored ceiling (a `{project,P}` element under
 * satisfy-all) always denies — the correct fail-closed confinement. A null
 * owner anchor normalizes to the organization tier (deny narrower agents).
 */
export function agentTemplateWithinOboCeiling(
  oboCeiling: OboCeilingChain | undefined,
  template: {
    orgId?: string | null;
    ownerLevel?: string | null;
    ownerId?: string | null;
  },
): boolean {
  if (!oboCeiling) return true;
  return resourceWithinCeiling(
    {
      orgId: template.orgId ?? null,
      owner: {
        tier: normalizeOwnerLevel(template.ownerLevel ?? "organization"),
        id: template.ownerId ?? "",
      },
      projectId: null,
    },
    oboCeiling,
  );
}

type TemplateActor = PrimitiveActorContext | undefined;
export type TemplateRefusal = { reason: "unreadable" | "noOrganization" | "missing" };
type TemplateAccess = import("./store-template-versions").AgentTemplateAccess | TemplateRefusal;

/**
 * Authorization reads only the template's access fields.
 * A failed stored setting or membership lookup returns an error, not a refusal,
 * and is not recorded in the audit.
 *
 * `agent_get` returns a FULL agent template (including its agentAuthPolicy +
 * input schemas). Without the cross-org gate, any authenticated MCP caller
 * who knows (or guesses) a template id could read any template across orgs.
 *
 * The extension's stored policy takes precedence over the template's copy.
 * If neither exists, the template remains readable within its organization
 * and run ceiling. With either policy, current members need read or edit
 * access. Platform administrators may read across organizations within the ceiling.
 *
 * The caller resolves organizationId and isAdmin from the server-side actor,
 * never from tool input. A non-admin needs an active organization before any
 * template read. To a non-admin, a template in another organization looks missing.
 * Only platform administrators may read templates without an organization.
 * Refusals are audited after a template is found. A non-admin's refusal for
 * lack of an organization is audited only if `agent_version_get` found the version.
 */
export async function authorizeAgentTemplateRead(
  actor: TemplateActor,
  templateId: string,
  organizationId: string | undefined,
  isAdmin: boolean,
  versionFound = false,
): Promise<TemplateAccess> {
  return authorizeAgentTemplate(actor, templateId, organizationId, isAdmin, "read", versionFound);
}

export async function authorizeAgentTemplateChange(
  actor: TemplateActor,
  templateId: string,
  organizationId: string | undefined,
  isAdmin: boolean,
): Promise<TemplateAccess> {
  return authorizeAgentTemplate(actor, templateId, organizationId, isAdmin, "rollback");
}

async function authorizeAgentTemplate(
  actor: TemplateActor,
  templateId: string,
  organizationId: string | undefined,
  isAdmin: boolean,
  operation: "read" | "rollback",
  versionFound = false,
): Promise<TemplateAccess> {
  function denied(reason: TemplateRefusal["reason"] = "missing"): TemplateRefusal {
    void logAuditEvent({
      actorPrincipalId: actor?.userId,
      actorPrincipalType: (actor?.actorType as AuditEventInput["actorPrincipalType"]) ?? "human",
      authSource: (actor?.source as AuditEventInput["authSource"]) ?? "mcp",
      resourceType: "agent_template",
      resourceId: templateId,
      operation,
      decision: "denied",
      deniedCooldown: "record_every",
      policyVersion: POLICY_VERSION,
    });
    return { reason };
  }
  if (!organizationId && !isAdmin) {
    return versionFound ? denied("noOrganization") : { reason: "noOrganization" };
  }
  if (!templateId) return { reason: "missing" };
  // Load the reader lazily to keep the store out of this module's static imports.
  const { readAgentTemplateAccess } = await import("./store-template-versions");
  const template = await readAgentTemplateAccess(templateId);
  if (!template) return { reason: "missing" };
  if (!isAdmin && template.orgId !== organizationId) return denied();
  // Agent-run OBO scope-ceiling (W2/#1051): confine a delegated agent to
  // agent-template rows within its anchored scope, checked before the row is
  // returned (and after the org-tenant guard above). Fires only for
  // agent-run-OBO actors (`actor.oboCeiling` present); a null anchor normalizes
  // to the organization tier (deny narrower agents, per the derive convention).
  // Denials are surfaced as the same 404-equivalent "not found" as the
  // cross-org guard so a confined agent cannot enumerate template ids.
  if (!agentTemplateWithinOboCeiling(actor?.oboCeiling, template)) return denied();
  if (isAdmin) return template;

  const kind = "agent_template";
  const permissions = await import("@cinatra-ai/extensions/permissions-store");
  const stored = await permissions.readStoredExtensionAccess(kind, templateId);
  const policy = stored.state === "set" ? stored.policy : template.agentAuthPolicy;
  let unreadable = stored.state === "unreadable";
  if (stored.state === "none" && policy === null) {
    unreadable = template.hasPolicyText;
    if (!unreadable && operation === "read") return template;
  }
  if (!actor?.userId || !organizationId) return denied();
  if (!(await listAccessibleOrgIdsForUser(actor.userId)).includes(organizationId)) return denied();
  if (unreadable) return denied("unreadable");

  const hints = await resolveStartProbeRoleHints({ ...actor, platformRole: "member" }, organizationId);
  const human = { ...actor, actorType: "human", platformRole: "member" } as const;
  const person = buildActorContextFromPrimitive(human, organizationId, hints);
  if (operation === "read" && policy) {
    const { evaluateExtensionAccess } = await import("@cinatra-ai/extensions/enforce-extension-access");
    const installedByUserId = await permissions.readExtensionInstalledBy(kind, templateId);
    const coOwners = await permissions.readExtensionCoOwners(kind, templateId);
    type Owner = Parameters<typeof evaluateExtensionAccess>[0]["owner"];
    const decision = evaluateExtensionAccess({
      kind,
      op: "read",
      actor: person,
      policy,
      installedByUserId,
      coOwnerUserIds: coOwners.map(({ userId }) => userId),
      owner: {
        // Template rows also carry project and legacy null levels. Preserve the stored anchor.
        ownerLevel: template.ownerLevel as Owner["ownerLevel"],
        ownerId: template.ownerId,
        organizationId: template.orgId,
      },
    });
    if (decision.allowed) return template;
  }

  const { canEditExtension, getExtensionKindHooks } = await import("@cinatra-ai/extensions/permissions-kind-hooks");
  if (await canEditExtension(kind, templateId, person, {
    ...await getExtensionKindHooks(kind),
    // Reuse the creator so broken template content cannot block repairs.
    extraEditors: async () => template.creatorId ? [template.creatorId] : [],
  })) return template;
  const { mayEditInstalledAgent } = await import("./mcp/agent-creation-update");
  const mayEdit = await mayEditInstalledAgent(human, organizationId, {
    template: { ...template, agentAuthPolicy: policy },
  });
  return mayEdit ? template : denied();
}

// ---------------------------------------------------------------------------
// Agent-template RUN SCOPE evaluator — cinatra#2485 work item C.
//
// The install (or later-set) scope of an agent template is THE run-authorization
// gate: in-scope ⇒ run, out-of-scope ⇒ refuse. There is no separate "a run must
// be approved" gate, and no universal admin bypass.
//
// PURPOSE-BUILT, deliberately NOT `evaluateExtensionAccess`
// (`packages/extensions/src/enforce-extension-access.ts`): that evaluator grants
// `platform_admin` access to EVERY extension unconditionally (its
// "platform_admin bypasses every gate" short-circuit) and admits an org
// admin at every visibility tier. The locked model for RUN authorization has no
// universal grant — an admin's standing counts at ORG scope, and nowhere else.
// Reusing it here would silently hand every platform admin the right to run
// every personal/team/project-scoped agent in the instance.
//
// The locked four-level rule (owner decisions, epic #2485):
//   personal (`owner_level='user'`)   → the owning user, and only them
//   team     (`owner_level='team'`)   → `actor.teamIds ∋ owner_id`
//   project  (`owner_level='project'`)→ `actor.projectIds` / `projectGrants ∋ owner_id`
//   organization                      → a member of the owning org;
//                                       org_owner/org_admin standing counts HERE
//   anything else (null / 'workspace' / 'platform' / corrupt) → DENY
//
// `published` is NOT an authorization tier. A published agent is runnable within
// its scope, never globally: DISCOVERY may stay public, INVOCATION is scope-
// bound. That is why this evaluator never reads `status`.
//
// PURE — no I/O, no DB, no `server-only`. The async resolution/enforcement
// wrapper lives in `./agent-template-scope-guard`.
// ---------------------------------------------------------------------------


/** The four scope levels that can authorize a run. */
export const AGENT_TEMPLATE_SCOPE_LEVELS = [
  "user",
  "team",
  "project",
  "organization",
] as const;

export type AgentTemplateScopeLevel =
  (typeof AGENT_TEMPLATE_SCOPE_LEVELS)[number];

/**
 * The minimum template projection the evaluator needs — mirrors the
 * `agent_templates` ownership columns (`organization_id` / `owner_level` /
 * `owner_id`). `status` is deliberately absent: publication is not authority.
 */
export type AgentTemplateScopeRef = {
  id: string;
  orgId: string | null;
  ownerLevel: string | null;
  ownerId: string | null;
};

export type AgentTemplateScopeDenyReason =
  /** No actor could be resolved for the run at all — fail closed. */
  | "no_actor"
  /** The actor belongs to a different organization than the template. */
  | "cross_org"
  /** `owner_level` is null / not one of the four levels, or `owner_id` is
   *  missing where the level requires one. Never guessed — always denied. */
  | "unknown_scope"
  /** personal scope, actor is not the owning user. */
  | "not_owner"
  /** team scope, actor does not hold the owning team. */
  | "not_team_member"
  /** project scope, actor holds no grant on the owning project. */
  | "not_project_member"
  /** organization scope, actor is not a member of the owning org. */
  | "not_org_member"
  /** The access a person set on the agent does not name the actor (./agent-start-access). */
  | "not_in_access_setting";

/** How an allowed decision was reached (audit/diagnostic detail). */
export type AgentTemplateScopeGrant =
  | "owner"
  | "team_member"
  | "project_member"
  | "org_member"
  | "org_admin";

export type AgentTemplateScopeDecision =
  | { allowed: true; level: AgentTemplateScopeLevel; via: AgentTemplateScopeGrant }
  | {
      allowed: false;
      reason: AgentTemplateScopeDenyReason;
      level: AgentTemplateScopeLevel | null;
    };

/**
 * THE PLATFORM'S OWN SENTENCE for a start this scope refuses (cinatra#2935,
 * lifecycle-b W5d).
 *
 * The plan (PLAN: Agents Lifecycle (B), "A refusal is the platform's own,
 * relayed"): "the platform refuses in its own words and the assistant says
 * those words back. It never decides in place of a refusal and never re-writes
 * one." The words have to exist for that to be possible. Until this change the
 * only string a refused start produced was the diagnostic below — the stage,
 * the template's id, the machine reason and the scope level — and a person in a
 * conversation was handed it verbatim.
 *
 * ONE SENTENCE FOR EVERY REASON, and that is a rule rather than a shortcut. A
 * refusal that named WHICH scope refused would tell a caller about standing
 * they do not hold, and the mere fact of a scope refusal already discloses that
 * the template exists; the two other surfaces that translate this error make
 * the same choice for the same reason, and the schedule card's single
 * authorization refusal states it outright. So a caller cannot use this door to
 * tell one denial from another.
 *
 * IT SAYS THAT NOTHING HAPPENED. A refused act settles nothing, and the drawing
 * asks for a refusal to say so rather than leave a reader guessing whether a
 * run is somewhere. It is the same shape the two fixed refusals on the widget's
 * own door already use.
 *
 * THE DIAGNOSTIC IS NOT REPLACED — it is kept where a diagnostic belongs. The
 * error below still carries the whole of it for the log and the error record;
 * only what a PERSON reads changes.
 */
export const AGENT_TEMPLATE_SCOPE_START_REFUSAL =
  "You can't start this agent. Nothing was started.";

/** What a person without a membership in the organization reads when a start is refused. */
export const AGENT_START_NO_AUTHORITY = "no run-creation authority for this organization";

/**
 * The person-facing sentence for a thrown start refusal, or null when the
 * failure is not one.
 *
 * BRANCHES ON THE CODE, never on `instanceof`, so a refusal is recognized
 * across the dynamic import boundaries the start path crosses — the same rule
 * the two existing translations of this error already follow, and for the same
 * reason.
 *
 * Anything that is NOT a scope denial answers null: a transport or store fault
 * is not a decision, and this function may not invent a reason for one.
 *
 * A person who is not a member of the organization has no authority to create a
 * run there (`verifySessionAuthority`): that is a decision too, known by its name.
 */
export function agentStartRefusalSentence(err: unknown): string | null {
  const { code, name } = (err as { code?: unknown; name?: unknown } | null | undefined) ?? {};
  if (name === "OrgWriteAuthorityError") return AGENT_START_NO_AUTHORITY;
  return code === "AGENT_TEMPLATE_SCOPE_DENIED" ? AGENT_TEMPLATE_SCOPE_START_REFUSAL : null;
}

/**
 * What a start that threw answers with — the caller-facing half of the refusal
 * above (cinatra#2935, lifecycle-b W5d).
 *
 * IT LIVES HERE, BESIDE THE REFUSAL IT TRANSLATES, and not at the call site, for
 * the same reason `authzErrorToResponse` does: turning this module's own refusal
 * into somebody else's answer shape is this module's job, and a call site that
 * did it inline would be the third place the rule is written down.
 *
 * TWO OUTCOMES, and the difference between them is a decision versus a fault.
 * A SCOPE DENIAL is a decision the platform made, so it answers in the
 * platform's own sentence and keeps its stable code for a caller that branches;
 * the diagnostic goes to the log, which is the only place it was ever for. It
 * used to go to the person instead — a conversation inside a third-party
 * application read out the enforcement stage, the template's id, the machine
 * reason and the scope level, because every thrown message was put on the wire
 * unchanged.
 *
 * ANYTHING ELSE is a fault — a transport or store failure — and keeps the
 * answer it has always had, because this module may not invent a reason for one
 * or dress it up as a decision.
 */
export function startFailureAnswer(
  err: unknown,
  identifierForError: string,
): { error: string; code?: string } {
  const message = err instanceof Error ? err.message : String(err);
  const refusal = agentStartRefusalSentence(err);
  if (!refusal) return { error: `Run failed: ${message}` };
  console.warn(
    `[agent_run] start refused for ${identifierForError} — the agent's own scope ` +
      `does not authorize it: ${message}`,
  );
  return { error: refusal, code: "AGENT_TEMPLATE_SCOPE_DENIED" };
}

/**
 * Thrown by {@link assertActorWithinAgentTemplateScope}. Carries the machine-
 * readable reason so a caller can map it to its own refusal shape (a run
 * failure, an MCP error payload, an action result) without string matching.
 *
 * ITS MESSAGE IS A DIAGNOSTIC, NOT A SENTENCE. It names the stage, the template
 * and the refusal reason because a log and an error record need all three; it
 * is never what a person reads. {@link AGENT_TEMPLATE_SCOPE_START_REFUSAL} is
 * what a person reads.
 */
export class AgentTemplateScopeError extends Error {
  readonly code = "AGENT_TEMPLATE_SCOPE_DENIED" as const;
  readonly reason: AgentTemplateScopeDenyReason;
  readonly level: AgentTemplateScopeLevel | null;
  readonly templateId: string;
  /** Which enforcement layer refused (create / dispatch / execute). */
  readonly stage: string;

  constructor(input: {
    templateId: string;
    reason: AgentTemplateScopeDenyReason;
    level: AgentTemplateScopeLevel | null;
    stage?: string;
  }) {
    super(
      `agent-template-scope: ${input.stage ?? "check"} refused for template ` +
        `${input.templateId} — ${input.reason}` +
        (input.level ? ` (scope: ${input.level})` : ""),
    );
    this.name = "AgentTemplateScopeError";
    this.reason = input.reason;
    this.level = input.level;
    this.templateId = input.templateId;
    this.stage = input.stage ?? "check";
  }
}

/**
 * Normalize a persisted `owner_level` to one of the four authorizing levels.
 *
 * `null`, `'workspace'`, `'platform'` and any unrecognized value return `null`
 * — the caller DENIES. This is the deliberate divergence from
 * `normalizeOwnerLevel` (`src/lib/authz/resource-ref.ts`), which silently
 * coerces an unknown value to `"organization"`. Coercing here would turn a
 * pre-backfill / platform-fallback row into an org-wide run grant, which is
 * exactly the widening the epic forbids.
 */
export function normalizeAgentTemplateScopeLevel(
  ownerLevel: string | null | undefined,
): AgentTemplateScopeLevel | null {
  if (!ownerLevel) return null;
  return (AGENT_TEMPLATE_SCOPE_LEVELS as readonly string[]).includes(ownerLevel)
    ? (ownerLevel as AgentTemplateScopeLevel)
    : null;
}

/**
 * The human identity an actor carries, for personal-scope matching.
 *
 * STRICT: only a `HumanUser` principal. A ServiceAccount / ExternalA2AAgent /
 * InternalWorker never satisfies personal scope even when it names a user via
 * `runAsUserId` / `delegatedBy` — a delegated token must not widen a
 * personal-scoped agent to whatever principal happens to carry the claim. The
 * delegated paths resolve the ORIGINAL human into a `HumanUser` actor before
 * calling here (see `./agent-template-scope-guard`), so no legitimate path
 * loses.
 */
function humanUserId(actor: ActorContext): string | undefined {
  return actor.principalType === "HumanUser" ? actor.principalId : undefined;
}

function holdsProject(actor: ActorContext, projectId: string): boolean {
  if (actor.projectIds?.includes(projectId)) return true;
  return Boolean(actor.projectGrants?.some((g) => g.projectId === projectId));
}

function hasOrgAdminStanding(actor: ActorContext): boolean {
  return actor.orgRole === "org_owner" || actor.orgRole === "org_admin";
}

/**
 * PURE four-level scope evaluation. Never throws.
 *
 * Order matters:
 *   1. no actor            → deny (fail closed).
 *   2. cross-org guard     → an actor outside the template's organization is
 *      denied BEFORE any level rule, so a matching owner_id / team id / project
 *      id from another tenant can never admit. This is also what keeps a
 *      PLATFORM-FALLBACK install (an org-less canonical row) from ever being
 *      read as cross-org run authority: this evaluator only ever reads the
 *      template's OWN `organization_id` / `owner_level` / `owner_id`, and an
 *      org-less template with no determinate owner level lands in (3).
 *   3. unrecognized/absent scope → deny.
 *   4. the level rule.
 */
/**
 * THE corrupt-org-anchor rule (cinatra#2485 C), shared so every admission path
 * decides it identically.
 *
 * An ORGANIZATION-scoped row carries its owning org twice — on `org_id` and on
 * `owner_id`. When both are present and DISAGREE the row has no determinate
 * owner, so there is nothing to authorize against: fail closed rather than pick
 * a winner. Exported because the run-scope guard's AUTONOMOUS org-anchored
 * allowance (`agent-run-serde.ts`) admits an ownerless run WITHOUT running the
 * evaluator — it must apply the same rule or a corrupt row would be fail-closed
 * for principal-bearing runs and fail-OPEN for autonomous ones.
 */
export function hasCorruptOrgAnchor(template: {
  orgId?: string | null;
  ownerId?: string | null;
}): boolean {
  return (
    !!template.orgId && !!template.ownerId && template.ownerId !== template.orgId
  );
}

export function evaluateActorWithinAgentTemplateScope(
  template: AgentTemplateScopeRef,
  actor: ActorContext | null | undefined,
): AgentTemplateScopeDecision {
  if (!actor) return { allowed: false, reason: "no_actor", level: null };

  const level = normalizeAgentTemplateScopeLevel(template.ownerLevel);

  // (2) Cross-org guard — evaluated before the level rule so a same-id match
  // from a foreign tenant can never admit. NO platform-admin exemption: the
  // locked model has no universal grant.
  if (template.orgId && actor.organizationId !== template.orgId) {
    return { allowed: false, reason: "cross_org", level };
  }

  // (3) Unknown / null scope → deny. Never coerced to "organization".
  if (!level) return { allowed: false, reason: "unknown_scope", level: null };

  switch (level) {
    case "user": {
      if (!template.ownerId) {
        return { allowed: false, reason: "unknown_scope", level };
      }
      return humanUserId(actor) === template.ownerId
        ? { allowed: true, level, via: "owner" }
        : { allowed: false, reason: "not_owner", level };
    }
    case "team": {
      if (!template.ownerId) {
        return { allowed: false, reason: "unknown_scope", level };
      }
      return actor.teamIds?.includes(template.ownerId)
        ? { allowed: true, level, via: "team_member" }
        : { allowed: false, reason: "not_team_member", level };
    }
    case "project": {
      if (!template.ownerId) {
        return { allowed: false, reason: "unknown_scope", level };
      }
      return holdsProject(actor, template.ownerId)
        ? { allowed: true, level, via: "project_member" }
        : { allowed: false, reason: "not_project_member", level };
    }
    case "organization": {
      // The owning org is the template's org anchor when it has one; an
      // org-less row must name the org explicitly on `owner_id` (otherwise
      // there is no determinate scope → deny, never "any org").
      const owningOrgId = template.orgId ?? template.ownerId;
      if (!owningOrgId) {
        return { allowed: false, reason: "unknown_scope", level };
      }
      // An `owner_id` that names a DIFFERENT org than the row's own anchor is
      // corrupt ownership — fail closed rather than pick a winner.
      if (hasCorruptOrgAnchor(template)) {
        return { allowed: false, reason: "unknown_scope", level };
      }
      if (actor.organizationId !== owningOrgId) {
        return { allowed: false, reason: "not_org_member", level };
      }
      // Org-admin standing counts AT ORG SCOPE (owner ruling). Recorded as its
      // own grant so the decision is legible in audit; it does NOT extend to the
      // personal / team / project levels above.
      return hasOrgAdminStanding(actor)
        ? { allowed: true, level, via: "org_admin" }
        : { allowed: true, level, via: "org_member" };
    }
  }
}

/**
 * Assert the actor may run the template. Throws {@link AgentTemplateScopeError}
 * on refusal; returns the allowing decision otherwise.
 *
 * THE single evaluator for run authorization — invoked at all three enforcement
 * layers (creation perimeter, dispatch guard, worker fire-time recheck) through
 * `./agent-template-scope-guard`.
 */
export function assertActorWithinAgentTemplateScope(
  template: AgentTemplateScopeRef,
  actor: ActorContext | null | undefined,
  opts?: { stage?: string },
): Extract<AgentTemplateScopeDecision, { allowed: true }> {
  const decision = evaluateActorWithinAgentTemplateScope(template, actor);
  if (!decision.allowed) {
    throw new AgentTemplateScopeError({
      templateId: template.id,
      reason: decision.reason,
      level: decision.level,
      stage: opts?.stage,
    });
  }
  return decision;
}

/**
 * Stamp a determinate INSTALL SCOPE on a template about to be written
 * (cinatra#2485 C). That scope is the only thing that authorizes a run, so a
 * template must never be persisted without one.
 *
 * A template anchored to an organization but given no narrower owner anchor IS
 * an organization-scoped template; applying that default at WRITE time is the
 * same rule the canonical install row already uses
 * (`install-package-with-dependencies`: `orgId ? "organization" : …`). Doing it
 * here rather than in the evaluator keeps the read path strictly fail-closed —
 * a legacy row that genuinely carries no anchor still denies, and nothing is
 * guessed at authorization time.
 *
 * This NARROWS: such a template used to be returned (and runnable) for any
 * authenticated actor in any org; now it is runnable by its own org. A template
 * created with NO org anchor at all (a registry fork, say) stays scope-less and
 * is refused at run start — the correct outcome for a row with no tenancy.
 */
export function withDeterminateInstallScope<
  T extends {
    orgId?: string;
    ownerLevel?: "user" | "team" | "organization" | "workspace" | "project";
    ownerId?: string;
  },
>(input: T): T {
  if (!input.orgId) return input;
  const hasLevel = input.ownerLevel !== undefined;
  const hasOwner = input.ownerId !== undefined;
  // A PARTIAL anchor is neither determinate nor safely derivable, so it is
  // REFUSED rather than repaired. The reinstall path (`actions.ts`:
  // `ownerLevel: existingOwnerLevel, ...(existing.ownerId ? … : {})`) forwards a
  // level with NO owner id whenever the existing row's `owner_id` is null, and
  // persisting that shape yields a row the evaluator can only ever deny
  // (`user`/`team`/`project` with no `ownerId` → `unknown_scope`) — a silently
  // bricked agent.
  //
  // Defaulting it to ORGANIZATION would be WORSE than the brick: a row whose
  // declared level is `user`/`team`/`project` is NARROW by intent, so
  // org-stamping it would hand a personal or team agent to every member of the
  // org. Nothing here is an authoritative source for the missing owner id, and
  // this gate never guesses an anchor. So it fails loudly at the WRITE boundary,
  // where the caller that built the half-tuple is still on the stack — never
  // silently, and never wider than the row asked for.
  if (hasLevel !== hasOwner) {
    throw new Error(
      "withDeterminateInstallScope: refusing to persist a PARTIAL install scope " +
        `(ownerLevel=${String(input.ownerLevel)}, ownerId=${String(input.ownerId)}). ` +
        "Supply BOTH anchors or NEITHER — a half-anchor is not a determinate scope, " +
        "and widening it to the organization would escalate a narrower scope.",
    );
  }
  if (hasLevel && hasOwner) return input;
  return { ...input, ownerLevel: "organization", ownerId: input.orgId };
}

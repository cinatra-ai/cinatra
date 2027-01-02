/**
 * Generic CRUD authorization gate.
 *
 * `enforceResourceAccess` is the single helper that gates every CRUD
 * entrypoint touching `cinatra.objects` or `cinatra.projects` (and any
 * future generic resource that follows the four-tier ownership model).
 * It subsumes the run-specific `enforceRunAccess` shape, with the
 * run-only layers (token-scope intersection + AgentAuthPolicy
 * tightening) staying in `packages/agent-builder/src/auth-policy.ts`.
 *
 * No `import "server-only"` — only
 * `enforce.ts` carries that guard inside `src/lib/authz/`.
 * always pass `resource.organizationId` even for user-owned resources
 * so the kernel cross-org guard can fire.
 *
 * Co-owner short-circuit fires only on the read /
 * update / manageMembers ops; project.delete is owner-only.
 */

// Imports go through the `@/lib/authz` barrel (not the sub-files directly)
// so test-time `vi.spyOn(authz, "can")` calls in callers like
// enforceRunAccess intercept the kernel decision.
import * as authz from "@/lib/authz";
import { AuthzError } from "./errors";
import type { ActorContext } from "./actor-context";
import { buildActorContextFromPrimitive } from "./build-actor-context";
import type { Permission } from "./permissions";
import type { ResourceRef, OwnerLevel, OwnerType, Visibility } from "./resource-ref";
import type { PrimitiveActorContext } from "@cinatra-ai/mcp-client";
import type { ActorRoleHints } from "./build-actor-context";
// Agent-run OBO scope-ceiling enforcement (W2/#1051). The helper + types come
// from the PURE `obo-ceiling` subpath (no runtime tier-restricting deps).
import {
  resourceWithinCeiling,
  type CeilingResource,
} from "@cinatra-ai/mcp-server/obo-ceiling";
import { resourceReadableInCeiling } from "@/lib/derived-store-ownership";

/**
 * Resource envelope consumed by the helper. The `resourceType` union
 * intentionally accepts `"run"` so the run-specific
 * `enforceRunAccess` can wrap this generic helper without
 * branching on a separate shape.
 *
 * `"registry"` supports installRegistryPackageAtScope; the
 * kernel does not consult resourceType for the decision (only ownerLevel +
 * ownerId via ownerLevelToType()), so this widening is behaviorally inert
 * for existing call sites — only carried as audit/observability metadata.
 */
export type ResourceForAccessCheck = {
  resourceType: "object" | "project" | "run" | "registry";
  resourceId: string;
  organizationId: string | null;
  ownerLevel: OwnerLevel;
  ownerId: string;
  visibility: Visibility | null;
  /**
   * Optional list of co-owner user ids. Populated by the caller when the
   * resource carries a co-owner table (projects, runs); absent for
   * resources that have no co-ownership concept (objects).
   */
  coOwnerUserIds?: string[];
  /**
   * Optional PROJECT-axis identity of the resource, consumed by the agent-run
   * OBO scope-ceiling gate (W2/#1051) and by the rule for a personal result.
   * This is the resource's project refinement:
   *   - objects: `objects.project_id` (nullable);
   *   - projects: the project row's OWN id (a project IS its project axis);
   *   - a create envelope / a resource with no project refinement: omit.
   * A project-tier ceiling denies any resource whose `projectId` does not
   * match (undefined never matches), which is the correct fail-closed
   * confinement for a project-anchored agent. An object of a project is not a
   * personal result, so a caller that writes an object passes it.
   */
  projectId?: string | null;
};

/**
 * Co-owner short-circuit op set for projects.
 *
 * Co-owners get equal rights to
 * READ, UPDATE, and MANAGE MEMBERS. They do NOT inherit the
 * destructive `project.delete` capability — that stays owner-only so
 * the original owner retains the final destructive say. The same set
 * applies for object-level co-ownership if that model is introduced.
 *
 * `run.*` permissions are intentionally absent here: the run helper
 * keeps its own COOWNER_OPS set in agent-builder (it includes share /
 * cancel / etc., which the projects model does not).
 */
const RESOURCE_COOWNER_OPS: ReadonlySet<Permission> = new Set<Permission>([
  "project.read",
  "project.update",
  "project.manageMembers",
  "object.read",
  "object.update",
]);

/** The visibility values with which a person has opened their result to others. */
const OPENED_TO_OTHERS: ReadonlySet<Visibility | null> = new Set<Visibility>([
  "team",
  "organization",
  "public",
]);

/**
 * Lift a `ResourceForAccessCheck` into the pure `CeilingResource` facets the
 * OBO scope-ceiling helper compares (W2/#1051). `OwnerLevel` is exactly the
 * four owner-axis tiers (user/team/organization/workspace) — the same set
 * `CeilingResource.owner.tier` accepts — so the owner element is always mapped
 * concretely. The project axis is carried separately via `resource.projectId`
 * (objects: `objects.project_id`; projects: the project's own id). A resource
 * with no project refinement leaves `projectId` null, so a project-tier ceiling
 * (which requires an exact projectId match) fails closed for it.
 */
function toCeilingResource(resource: ResourceForAccessCheck): CeilingResource {
  return {
    orgId: resource.organizationId,
    owner: { tier: resource.ownerLevel, id: resource.ownerId },
    projectId: resource.projectId ?? null,
  };
}

/**
 * Map an OwnerLevel onto the kernel's ResourceRef.ownerType.
 * The two unions intentionally diverge — OwnerLevel includes
 * `workspace` and `project` (UI-tier concepts) that the kernel does not
 * track at the role-resolution layer. Map them onto `organization` so
 * `can()` evaluates them against org-level grants; finer-grained
 * workspace/project gating is handled at the data-fetch layer.
 */
function ownerLevelToType(level: OwnerLevel): OwnerType {
  switch (level) {
    case "user":
      return "user";
    case "team":
      return "team";
    case "organization":
    case "workspace":
      return "organization";
  }
}

/**
 * Translate the loose `actor.roles` payload (string | string[] | comma-
 * separated) into ActorRoleHints. Convention:
 *   - "platform_admin"             → platformRole = platform_admin
 *   - "owner"                      → orgRole = org_owner
 *   - "admin"                      → orgRole = org_admin
 *   - "member"                     → orgRole = member
 *
 * Better Auth's admin plugin encodes platform-admin as `"admin"` inside
 * a comma-string, while test fixtures use the unambiguous
 * `"platform_admin"` literal, so the mapping above keeps the layers
 * separated.
 */
function deriveRoleHints(actor: PrimitiveActorContext): ActorRoleHints {
  const raw = (actor as unknown as { roles?: unknown }).roles;
  const rawTeamRoles = (actor as unknown as { teamRoles?: unknown }).teamRoles;

  const roles: string[] = (() => {
    if (Array.isArray(raw)) return raw.filter((r): r is string => typeof r === "string");
    if (typeof raw === "string")
      return raw
        .split(",")
        .map((r) => r.trim())
        .filter((r) => r.length > 0);
    return [];
  })();

  let platformRole: ActorRoleHints["platformRole"];
  let orgRole: ActorRoleHints["orgRole"];

  for (const r of roles) {
    if (r === "platform_admin") platformRole = "platform_admin";
    else if (r === "owner") orgRole = "org_owner";
    else if (r === "admin" && !platformRole) orgRole = "org_admin";
    else if (r === "member" && !orgRole) orgRole = "member";
  }

  // MCP-actor compatibility: actors stamped by the MCP transport (chat-OBO,
  // agent-run-OBO, OAuth bearer paths) carry `platformRole` directly on the
  // envelope rather than encoded in `roles[]`. `actorFromSession` is the
  // ONLY producer that populates `roles` (from `user.role`); every MCP
  // registry stamps `platformRole` instead. Without this fallback, every
  // non-cookie MCP path silently loses platform_admin status crossing into
  // the kernel.
  //
  // Live regression (2026-05-23, Apollo end-to-end campaign): the bridge's
  // run-scoped OBO actor had `platformRole: "platform_admin"` (resolved
  // live via `resolveAgentRunMcpActor`), userId, orgId all set — but
  // `objects_save` threw `Access denied.` on `object.create` because
  // `deriveRoleHints` returned `{platformRole: undefined}` and the kernel
  // saw no admin signal. Same hole hit every MCP-relayed agent making any
  // `*.create / *.update / *.delete` call.
  if (!platformRole) {
    const direct = (actor as unknown as { platformRole?: unknown })
      .platformRole;
    if (direct === "platform_admin" || direct === "member") {
      platformRole = direct;
    }
  }

  let teamRoles: ActorRoleHints["teamRoles"];
  if (rawTeamRoles && typeof rawTeamRoles === "object") {
    teamRoles = {};
    for (const [k, v] of Object.entries(rawTeamRoles as Record<string, unknown>)) {
      if (typeof v !== "string") continue;
      if (v === "admin" || v === "team_admin") teamRoles[k] = "team_admin";
      else if (v === "member") teamRoles[k] = "member";
    }
  }

  // The actor's own org id (for the kernel cross-org guard) — read from
  // either `actor.organizationId` or the legacy `actor.orgId` test
  // fixture field.
  const actorOrgId =
    (actor as unknown as { organizationId?: string | null }).organizationId ??
    (actor as unknown as { orgId?: string | null }).orgId ??
    undefined;

  // MCP-actor compatibility for orgRole, mirroring the direct platformRole
  // fallback above: MCP registries stamp the transport-resolved membership
  // role (`PrimitiveActorContext.orgRole`, carried natively per issue #83)
  // on the envelope rather than encoding it in `roles[]`. Gated on the
  // envelope ALSO carrying its own org id (actorOrgId) — the stamped role is
  // only meaningful for the org stamped in the SAME envelope, and the
  // kernel's cross-org guard compares that same actorOrganizationId against
  // the resource org. Roleless envelopes keep `orgRole: undefined` (existing
  // behavior; per-gate on-demand resolution still covers them).
  if (!orgRole && actorOrgId) {
    const direct = (actor as unknown as { orgRole?: unknown }).orgRole;
    if (direct === "org_owner" || direct === "org_admin" || direct === "member") {
      orgRole = direct;
    }
  }

  // Internal-read authority (cinatra#1948 (b)). A dedicated trusted boolean on
  // the envelope — read directly (never inferred from the loose `roles[]` bag),
  // so it cannot be forged by injecting an `"internal_reader"` role string.
  const internalRead =
    (actor as unknown as { internalRead?: unknown }).internalRead === true
      ? true
      : undefined;

  return {
    platformRole,
    orgRole,
    teamRoles,
    internalRead,
    actorOrganizationId: actorOrgId,
  };
}

/**
 * Structured deny returned by the sync decision core. `null` means allowed.
 * The async `enforceResourceAccess` wrapper throws it; sync surfaces (the
 * artifact service's canonical `object.*` row gates — cinatra#1428) branch on
 * it directly because the whole artifact read path is synchronous.
 */
export type ResourceAccessDenial = AuthzError;

/**
 * Actor facets consumed by the sync decision core. The split exists because
 * two producer shapes reach the gate:
 *   - MCP primitives carry a `PrimitiveActorContext` (userId / teamRoles /
 *     oboCeiling live on the envelope; the kernel actor is built from it);
 *   - the artifact service carries an already-built kernel `ActorContext`
 *     (principalId / teamRoles / oboCeiling live on the context itself).
 * Both adapt into this one shape so the DECISION (ceiling → owner → co-owner
 * → team-admin → kernel) has exactly one implementation and the two surfaces
 * cannot drift (the cinatra#1428 cross-surface invariant).
 */
export type ResourceDecisionActor = {
  /** Kernel actor consumed by `can()` (cross-org guard + role-grant union). */
  kernelActor: ActorContext;
  /** User identity for the owner / co-owner short-circuits. */
  userId?: string;
  /** Raw team-role bag for the team-admin short-circuit. */
  teamRoles?: unknown;
  /** The teams of this user; only the reading rule of a run asks them. */
  teamIds?: readonly string[];
  /** Agent-run OBO scope-ceiling chain (W2/#1051), when delegated. */
  oboCeiling?: PrimitiveActorContext["oboCeiling"];
};

/**
 * SYNC decision core shared by `enforceResourceAccess` (async wrapper for
 * primitive-actor call sites) and the artifact surfaces' canonical object
 * authorization gates (sync, ActorContext-shaped — cinatra#1428).
 *
 * Returns `null` when access is allowed, or the `AuthzError` the caller
 * should throw / treat as hidden. Never throws.
 *
 * Algorithm (order is load-bearing):
 *   0. OBO scope-ceiling gate — HARD upper bound, before every short-circuit.
 *   1. Owner short-circuit (user-owned resources only).
 *   2. Co-owner short-circuit (read/update/manageMembers only).
 *   2b. Team-admin short-circuit (team-owned resources).
 *   2c. A personal result is changed and deleted by its owner only.
 *   3. Kernel `can()` — cross-org guard + role-grant union.
 */
export function decideResourceAccess(
  resource: ResourceForAccessCheck | null | undefined,
  actor: ResourceDecisionActor | null | undefined,
  op: Permission,
): ResourceAccessDenial | null {
  if (!resource) {
    return new AuthzError({
      statusCode: 404,
      reason: "hidden",
      message: "Not found.",
    });
  }
  if (!actor) {
    return new AuthzError({
      statusCode: 403,
      reason: "forbidden",
      message: "Access denied.",
    });
  }

  // ---------------------------------------------------------------------------
  // 0. Agent-run OBO scope-ceiling gate (W2/#1051) — enforced FIRST, BEFORE the
  //    owner / co-owner / team-admin short-circuits AND the kernel `can()`
  //    call, so a delegated agent run cannot reach a resource outside its
  //    anchored scope even when the invoking user (including a platform-admin)
  //    could. The ceiling is a HARD upper bound (`invoker authority ∩ agent
  //    anchor`); no ownership short-circuit below may widen past it.
  //
  //    Fires ONLY when the actor carries `oboCeiling` — set exclusively for
  //    agent-run-OBO delegated actors. A valid agent-run token always carries a
  //    non-empty chain (the W1 verifier fails closed on a missing one), so a
  //    present value is authoritative; every human / session / machine caller
  //    has `oboCeiling === undefined` and is unaffected.
  //
  //    RUNS ARE EXCLUDED here: `enforceRunAccess` performs the authoritative run
  //    ceiling check against the run's LOCKED TEMPLATE ANCHOR at its top (before
  //    its own owner/co-owner short-circuits), then delegates to this helper
  //    with a probe whose owner is `runBy` (NOT the anchor) and no projectId —
  //    re-running the ceiling on that probe would compare the wrong facets and
  //    could false-deny/allow. `resourceType !== "run"` keeps this gate off that
  //    delegated path.
  //
  //    READING an object asks the wider reading rule the SQL filter asks too;
  //    every other operation and every other resource stays strictly inside.
  if (
    actor.oboCeiling &&
    resource.resourceType !== "run" &&
    !(resource.resourceType === "object" && op === "object.read"
      ? resourceReadableInCeiling(
          { ...toCeilingResource(resource), visibility: resource.visibility },
          actor.oboCeiling,
          actor,
        )
      : resourceWithinCeiling(toCeilingResource(resource), actor.oboCeiling))
  ) {
    // Mirror the kernel-deny status policy below: hide existence on reads so a
    // confined agent cannot enumerate ids; 403 on mutating ops.
    const hideExistence = op.endsWith(".read");
    return new AuthzError({
      statusCode: hideExistence ? 404 : 403,
      reason: hideExistence ? "hidden" : "forbidden",
      message: hideExistence ? "Not found." : "Access denied.",
    });
  }

  // 1. Owner short-circuit — user-owned resources always allow the owner.
  if (
    resource.ownerLevel === "user" &&
    actor.userId !== undefined &&
    actor.userId === resource.ownerId
  ) {
    return null;
  }

  // 2. Co-owner short-circuit — read/update/manageMembers only.
  if (
    actor.userId !== undefined &&
    resource.coOwnerUserIds &&
    resource.coOwnerUserIds.includes(actor.userId) &&
    RESOURCE_COOWNER_OPS.has(op)
  ) {
    return null;
  }

  // 2b. Team-owner short-circuit — team admins of the owning team get
  //     equal-rights authority over team-owned resources. This is the
  //     team analogue of the user-owner short-circuit above. Without it,
  //     the kernel only grants team_admin `agent.share` + `skill.assign`
  //     (plus inherited member reads), so legitimate team admins would
  //     be denied UPDATE / DELETE on their own team's projects/objects.
  if (resource.ownerLevel === "team") {
    const rawTeamRoles = actor.teamRoles;
    if (rawTeamRoles && typeof rawTeamRoles === "object") {
      const role = (rawTeamRoles as Record<string, unknown>)[resource.ownerId];
      if (role === "admin" || role === "team_admin") return null;
    }
  }

  // 2c. A personal result is changed and deleted only by its owner (cinatra#7766): no role
  //     replaces the owner, who passed step 1. Personal means owned by a person, not opened to
  //     others and not a project's. A caller that names no person (a program of the
  //     installation) keeps the decision of step 3. Refused as an unseen result is.
  if (
    actor.userId &&
    (op === "object.update" || op === "object.delete") &&
    resource.ownerLevel === "user" &&
    !resource.projectId &&
    !OPENED_TO_OTHERS.has(resource.visibility)
  ) {
    return new AuthzError({ statusCode: 404, reason: "hidden", message: "Not found." });
  }

  // 3. Kernel decision.
  // Always pass organizationId even for user-owned resources
  // so the kernel cross-org guard can fire.
  const ref: ResourceRef = {
    resourceType: resource.resourceType,
    resourceId: resource.resourceId,
    organizationId: resource.organizationId ?? undefined,
    ownerType: ownerLevelToType(resource.ownerLevel),
    ownerId: resource.ownerId,
    visibility: resource.visibility ?? undefined,
    level: resource.ownerLevel,
  };

  if (!authz.can(actor.kernelActor, op, ref)) {
    // For `*.read` permissions, downgrade the deny to a 404-hidden
    // response so a probing caller cannot enumerate which resource ids
    // exist by distinguishing 403 (exists, denied) from 404 (does not
    // exist). Mutating ops keep 403 because the caller already had to
    // discover the id via a successful read path.
    const hideExistence = op.endsWith(".read");
    return new AuthzError({
      statusCode: hideExistence ? 404 : 403,
      reason: hideExistence ? "hidden" : "forbidden",
      message: hideExistence ? "Not found." : "Access denied.",
    });
  }
  return null;
}

/**
 * ActorContext adapter for the sync decision core (cinatra#1428).
 *
 * Used by surfaces that hold an already-built kernel `ActorContext` (the
 * artifact service). Facet mapping:
 *   - `userId` ← `principalId` (the primitive bridge sets
 *     `principalId = userId` whenever a user identity exists; system/job
 *     principals never collide with `owner_id` user ids);
 *   - `teamRoles` / `oboCeiling` ← carried directly on the context.
 * This is the SAME identity the SQL ownership filter keys on
 * (`owner_id = actor.principalId` in `buildOwnershipFilter`), so the sync
 * gate and the data-layer filter agree on who "the owner" is.
 */
export function decideResourceAccessForActorContext(
  resource: ResourceForAccessCheck | null | undefined,
  actorContext: ActorContext | null | undefined,
  op: Permission,
): ResourceAccessDenial | null {
  if (!actorContext) {
    return decideResourceAccess(resource, null, op);
  }
  return decideResourceAccess(
    resource,
    {
      kernelActor: actorContext,
      userId: actorContext.principalId,
      teamRoles: actorContext.teamRoles,
      teamIds: actorContext.teamIds,
      oboCeiling: actorContext.oboCeiling,
    },
    op,
  );
}

/**
 * Build the kernel `ActorContext` used for actor-scoped canonical READS
 * (the SQL ownership filter in `getObjectById` / `listObjectsByFilter`)
 * from an MCP primitive actor. Mirrors the construction inside
 * `enforceResourceAccess` (safe-actor narrowing + derived role hints) and
 * additionally carries the primitive's `oboCeiling` so the data-layer
 * ceiling clause (`buildOwnershipFilter`) stays load-bearing for delegated
 * agent-run actors.
 *
 * Introduced for cinatra#1428: the objects read surface splices the SAME
 * ownership filter the artifact read surface uses, so neither surface can
 * return a row the other's data layer would exclude.
 */
export function kernelActorForRead(
  actor: PrimitiveActorContext,
  orgId: string | null,
): ActorContext {
  const roleHints = deriveRoleHints(actor);
  const safeActor: PrimitiveActorContext = {
    actorType: actor.actorType ?? "system",
    source: actor.source ?? "ui",
    userId: actor.userId,
    sessionId: actor.sessionId,
    requestId: actor.requestId,
    campaignId: actor.campaignId,
    provider: actor.provider,
    model: actor.model,
    jobId: actor.jobId,
    operationId: actor.operationId,
    approvedByUserId: actor.approvedByUserId,
    tokenScopes: actor.tokenScopes,
  };
  // Preserve raw ownership facets the safe-actor narrowing / role-hint
  // derivation would drop: teamIds feed the SQL team clause; projectIds /
  // projectGrants feed the SQL project clause (dropping them would
  // false-deny rows the actor holds explicit project grants for);
  // teamRoles feed the team-admin short-circuit when this context is
  // reused for a kernel decision.
  const ext = actor as unknown as {
    teamIds?: string[];
    projectIds?: string[];
    projectGrants?: ActorRoleHints["projectGrants"];
  };
  const built = buildActorContextFromPrimitive(safeActor, orgId, {
    ...roleHints,
    actorOrganizationId: roleHints.actorOrganizationId ?? orgId,
    ...(ext.teamIds ? { teamIds: ext.teamIds } : {}),
    ...(ext.projectIds ? { projectIds: ext.projectIds } : {}),
    ...(ext.projectGrants ? { projectGrants: ext.projectGrants } : {}),
  });
  const teamRoles = roleHints.teamRoles;
  return {
    ...built,
    ...(teamRoles ? { teamRoles } : {}),
    ...(actor.oboCeiling ? { oboCeiling: actor.oboCeiling } : {}),
  };
}

/**
 * Generic resource-access gate.
 *
 * Status-code policy (mirrors enforceRunAccess):
 *   - resource is null/undefined          → 404 hidden     (don't leak existence)
 *   - actor is null/undefined             → 403 forbidden  (no anonymous access)
 *   - actor present + can() === false     → 403 forbidden  (decision denial)
 *
 * Thin async wrapper over the sync `decideResourceAccess` core: builds the
 * kernel actor from the primitive envelope (+ optional role-hint override),
 * adapts the primitive facets, and throws the returned denial.
 */
export async function enforceResourceAccess(
  resource: ResourceForAccessCheck | null | undefined,
  actor: PrimitiveActorContext | null | undefined,
  op: Permission,
  /**
   * Optional pre-resolved role hints. When supplied, these win over any
   * roles inferred from `actor.roles` / `actor.teamRoles` so call sites
   * that have already resolved Better Auth admin / org / team roles
   * (e.g. `enforceRunAccess` forwarding ActorRoleHints) reach the kernel
   * with their canonical role bag intact. Without this channel,
   * platform_admin actors silently lose admin
   * status crossing the bridge.
   */
  roleHintsOverride?: ActorRoleHints,
): Promise<void> {
  if (!resource) {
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
      message: "Access denied.",
    });
  }

  const derivedHints = deriveRoleHints(actor);
  // The override merge must preserve
  // `projectGrants` (the canonical axis). When grants are present, derive
  // `projectIds` from them as the single source of truth; only fall back to
  // the explicit `projectIds` override when grants are NOT supplied (legacy
  // path). Without this, every generic authz path that hits this merge
  // silently loses the projectGrants the canonical resolver populated.
  const mergedProjectGrants = roleHintsOverride
    ? roleHintsOverride.projectGrants ?? derivedHints.projectGrants
    : undefined;
  const roleHints: ActorRoleHints = roleHintsOverride
    ? {
        platformRole: roleHintsOverride.platformRole ?? derivedHints.platformRole,
        orgRole: roleHintsOverride.orgRole ?? derivedHints.orgRole,
        teamRoles: roleHintsOverride.teamRoles ?? derivedHints.teamRoles,
        // Internal-read authority (cinatra#1948 (b)) — preserve it across the
        // override merge so a forwarding caller (e.g. enforceRunAccess) that
        // supplies role hints does not silently drop a legitimate internal read.
        internalRead: roleHintsOverride.internalRead ?? derivedHints.internalRead,
        teamIds: roleHintsOverride.teamIds,
        projectGrants: mergedProjectGrants,
        projectIds:
          mergedProjectGrants !== undefined
            ? mergedProjectGrants.map((g) => g.projectId)
            : roleHintsOverride.projectIds,
        // Only let the override replace the derived org id when it
        // has a concrete value. A `null` override means "caller did not
        // know the org" — we must NOT clobber the derived (actor-side) org
        // with null because then the kernel cross-org guard cannot fire.
        // Treat both `undefined` and `null` as "fall through to derived"
        // so the actor's authenticated org is always present when known.
        actorOrganizationId:
          roleHintsOverride.actorOrganizationId != null
            ? roleHintsOverride.actorOrganizationId
            : derivedHints.actorOrganizationId,
      }
    : derivedHints;
  const safeActor: PrimitiveActorContext = {
    // Default to the most-restrictive actor tier. A caller that
    // forgot to populate `actorType` should NOT be silently upgraded to
    // `"human"` (which carries broader trust); fall back to `"system"`
    // (InternalWorker) so the kernel applies the strictest grants.
    actorType: actor.actorType ?? "system",
    source: actor.source ?? "ui",
    userId: actor.userId,
    sessionId: actor.sessionId,
    requestId: actor.requestId,
    campaignId: actor.campaignId,
    provider: actor.provider,
    model: actor.model,
    jobId: actor.jobId,
    operationId: actor.operationId,
    approvedByUserId: actor.approvedByUserId,
    tokenScopes: actor.tokenScopes,
  };
  const actorContext = buildActorContextFromPrimitive(
    safeActor,
    resource.organizationId ?? null,
    roleHints,
  );

  const denial = decideResourceAccess(
    resource,
    {
      kernelActor: actorContext,
      userId: actor.userId,
      teamRoles: (actor as unknown as { teamRoles?: unknown }).teamRoles,
      teamIds: (actor as unknown as { teamIds?: string[] }).teamIds ?? actorContext.teamIds,
      oboCeiling: actor.oboCeiling,
    },
    op,
  );
  if (denial) throw denial;
}

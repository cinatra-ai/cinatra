"use server";

// ---------------------------------------------------------------------------
// Generic Extension Permissions server actions.
//
// Single kind-discriminated API binding the PermissionsForm widget on every
// resource kind, covering:
//   - packages/agents/src/permissions-actions.ts (run policy)
//   - packages/agents/src/run-sharing-actions.ts (run co-owners + search)
//   - packages/skills/src/permissions-actions.ts (skill_package)
//   - packages/skills/src/skill-permissions-actions.ts (skill)
//
// All call sites pass (kind, resourceId). Per-kind divergences live in
// permissions-kind-hooks.ts; this file is intentionally kind-agnostic
// beyond delegating to those hooks.
// ---------------------------------------------------------------------------

import { revalidatePath } from "next/cache";
import { and, eq, ilike, isNull, notInArray, or } from "drizzle-orm";

import { getActorContext, requireAuthSession } from "@/lib/auth-session";
import type { ActorContext } from "@/lib/authz";
import { betterAuthDb, betterAuthUsers } from "@/lib/better-auth-db";

import {
  canExtensionAccess,
  hasAdminStandingOverExtension,
} from "./enforce-extension-access";

import type { AgentAuthPolicy } from "@cinatra-ai/agents/auth-policy";
// Never trust the TS-typed `policy` argument at runtime. Every save path
// zod-parses the payload before any write or after-write hook fires.
// auth-policy.ts treats unknown visibility strings as the fallthrough
// "org" case, so malformed input could otherwise widen access rather
// than fail closed.
import { AgentAuthPolicySchema, isExactlyOwner } from "@cinatra-ai/agents/auth-policy";

import {
  type ExtensionKind,
  getExtensionKindHooks,
  isExtensionKind,
} from "./permissions-kind-hooks";
import {
  addExtensionCoOwner as addExtensionCoOwnerStore,
  readExtensionAccessPolicy,
  readExtensionCoOwners,
  readExtensionInstalledBy,
  removeExtensionCoOwner as removeExtensionCoOwnerStore,
  writeExtensionAccessPolicy,
} from "./permissions-store";

// Scope-containment validator: a pure subset rule, lookup-driven for
// team→org and project→org parentage.
import { policyContainedBy, type ContainmentLookups } from "./scope-containment";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ExtensionPermissionsResult =
  | { ok: true }
  | { ok: false; error?: string };

export type ExtensionSharingCandidate = {
  id: string;
  name: string;
  email: string;
  image: string | null;
};

export type ExtensionPermissionsSearchResult =
  | { ok: true; results: ExtensionSharingCandidate[]; hasMore: boolean }
  | { ok: false; error: string };

// ---------------------------------------------------------------------------
// Auth gate
// ---------------------------------------------------------------------------

function humanUid(actor: ActorContext): string | undefined {
  return actor.principalType === "HumanUser" ? actor.principalId : undefined;
}

/**
 * The "who can manage this extension's access" gate. Delegates to the uniform
 * evaluator's `manage` op when the kind resolves an owner context — admitting
 * platform admins, the OWNING-ORG admins (admin-parity P2), the installer, and
 * co-owners uniformly (the evaluator's cross-org guard also denies a
 * different-org admin). Kinds with no resolvable owner anchor fall back to the
 * legacy installer / co-owner / platform-admin gate (unchanged behaviour). The
 * per-kind `extraEditors` (parent-package for skills, runBy for agent_run,
 * creator for agent_template) — not modelled in the evaluator — are unioned in
 * for every kind.
 */
async function canEditExtension(
  kind: ExtensionKind,
  resourceId: string,
  actor: ActorContext,
): Promise<boolean> {
  const uid = humanUid(actor);
  const hooks = await getExtensionKindHooks(kind);

  const owner = (await hooks.resolveOwnerContext?.(resourceId)) ?? null;
  if (owner) {
    const decision = await canExtensionAccess({ kind, resourceId, owner }, actor, "manage");
    if (decision.allowed) return true;
  } else {
    // Legacy fallback for kinds without an owner anchor yet (agent/skill).
    if (actor.platformRole === "platform_admin") return true;
    if (uid != null) {
      const installedBy = await readExtensionInstalledBy(kind, resourceId);
      if (installedBy === uid) return true;
      const coOwners = await readExtensionCoOwners(kind, resourceId);
      if (coOwners.some((c) => c.userId === uid)) return true;
    }
  }

  if (uid != null) {
    const extras = (await hooks.extraEditors?.(resourceId)) ?? [];
    if (extras.includes(uid)) return true;
  }
  return false;
}

/**
 * The person whose right to change the access is looked at again behind the lock.
 * canEditExtension has let them in before it, but another change can take their
 * standing away meanwhile. Nobody can take it from a platform admin.
 */
function standsBehindTheLock(actor: ActorContext, userId: string): string | undefined {
  return actor.platformRole === "platform_admin" ? undefined : userId;
}

function assertKind(kind: string): kind is ExtensionKind {
  if (!isExtensionKind(kind)) return false;
  return true;
}

/**
 * Denial wire-shape per kind. For SKILLS the manage denial collapses to
 * "not_found" (cinatra#1416, AC2), matching the `saveSkillVisibility` posture:
 * a non-manager must not be able to probe skill existence by id through the
 * permissions actions. Other kinds keep their established "forbidden" shape.
 */
function editDeniedError(kind: ExtensionKind): string {
  return kind === "skill" ? "not_found" : "forbidden";
}

/**
 * The answer when a change could not be written, so the access is as it was. The
 * cause goes to the server log only; the screen shows its "Try again" message.
 */
function accessNotSaved(
  action: string,
  kind: ExtensionKind,
  resourceId: string,
  err: unknown,
): ExtensionPermissionsResult {
  console.error(
    "[extensions/permissions-actions] %s: the change is not in force for kind=%s id=%s:",
    action,
    kind,
    resourceId,
    err instanceof Error ? err.message : err,
  );
  return { ok: false, error: "access_not_saved" };
}

async function tryAccessChange(
  action: string,
  kind: ExtensionKind,
  resourceId: string,
  write: () => Promise<void>,
): Promise<ExtensionPermissionsResult | null> {
  try {
    await write();
    return null;
  } catch (err) {
    return accessNotSaved(action, kind, resourceId, err);
  }
}

// ---------------------------------------------------------------------------
// Revalidation — single owner so per-call-site mount paths can't drift.
// ---------------------------------------------------------------------------

const KIND_REVALIDATE_PATHS: Record<ExtensionKind, string[]> = {
  agent_run: ["/agents"],
  agent_template: ["/configuration/extensions"],
  skill_package: ["/skills"],
  skill: ["/skills"],
  // Installed-extension-anchored kinds.
  connector: ["/connectors"],
  artifact: ["/configuration/extensions"],
  workflow: ["/configuration/extensions"],
  // Per-connection grants (cinatra#951) surface on the connectors screens.
  connection: ["/connectors"],
};

// ---------------------------------------------------------------------------
// Scope-containment helpers
//
// `saveExtensionAccessPolicy` for `kind="agent_run"` must verify the
// proposed policy is ⊆ the parent agent_template's policy. Pure subset
// logic lives in scope-containment.ts; this section wires it to the
// repository-level lookups (Better Auth + projects).
// ---------------------------------------------------------------------------

async function buildContainmentLookupsForRun(runId: string): Promise<{
  lookups: ContainmentLookups;
  resolvedRunOrgId: string | null;
}> {
  const { readAgentRunById } = await import("@cinatra-ai/agents/store");
  const run = await readAgentRunById(runId);
  const runOrgId = run?.orgId ?? null;

  const lookups: ContainmentLookups = {
    async teamOrg(teamId: string): Promise<string | null> {
      const { sql } = await import("drizzle-orm");
      const result = await betterAuthDb.execute<{ organizationId: string }>(sql`
        SELECT "organizationId" FROM public."team" WHERE id = ${teamId} LIMIT 1
      `);
      const row = result.rows?.[0];
      return row?.organizationId ?? null;
    },
    async projectOrg(projectId: string): Promise<string | null> {
      // Project rows live in the cinatra schema. Use the existing readers
      // when available; for now a lightweight direct query against the
      // typed projects table.
      const { sql } = await import("drizzle-orm");
      const { db: agentsDb } = await import("@cinatra-ai/agents/db");
      const rows = await agentsDb.execute<{ owner_id: string; owner_level: string }>(sql`
        SELECT owner_id, owner_level FROM cinatra.projects WHERE id = ${projectId} LIMIT 1
      `);
      const row = rows.rows?.[0] ?? rows[0];
      if (!row) return null;
      // Project's org is the project.owner_id when owner_level='organization'.
      // For team/user-owned projects, walk up to the org via the team or user.
      if (row.owner_level === "organization") return row.owner_id;
      if (row.owner_level === "team") {
        return await lookups.teamOrg(row.owner_id);
      }
      // user-owned projects → no canonical org; return null (fail-closed).
      return null;
    },
    async resolveLegacyOrg(): Promise<string | null> {
      return runOrgId;
    },
  };

  return { lookups, resolvedRunOrgId: runOrgId };
}

/**
 * Scope-containment assertion for `agent_run` policy writes.
 *
 * Loads the run, walks to its template, fetches the template's effective
 * extension access policy (falling back to DEFAULT_AGENT_AUTH_POLICY when
 * no override exists), then verifies every visibility field of the
 * proposed run policy is ⊆ the corresponding field on the template.
 *
 * Failure modes:
 *   - Run not found / no templateId → fail-closed (caller will return
 *     not_found upstream).
 *   - Any visibility field exceeds parent → `{ ok:false, ... }`.
 */
async function assertAgentRunPolicyContainedByTemplate(
  runId: string,
  policy: AgentAuthPolicy,
): Promise<{ ok: true } | { ok: false }> {
  const { readAgentRunById, readAgentTemplateById } = await import("@cinatra-ai/agents/store");
  const run = await readAgentRunById(runId);
  if (!run?.templateId) {
    // Fail-closed: a missing template means we cannot establish the parent
    // scope, so reject any non-owner write. The caller's resourceExists
    // gate should have already short-circuited; this is defense-in-depth.
    if (
      !isExactlyOwner(policy.runListVisibility) ||
      !isExactlyOwner(policy.runDataVisibility) ||
      !isExactlyOwner(policy.runExecuteVisibility)
    ) {
      return { ok: false };
    }
    return { ok: true };
  }

  // Parent policy source unification.
  //
  // The template's effective auth policy comes from `agent_templates.
  // agent_auth_policy` (the `template.agentAuthPolicy` column). The
  // polymorphic `extension_access_policy` row for kind='agent_template' is
  // a dual-write of that same data, NOT an independent source. Reading
  // them separately can return divergent values. Unify on
  // `template.agentAuthPolicy` so the server validator and the UX
  // pre-filter (which uses the same field) cannot disagree.
  const template = await readAgentTemplateById(run.templateId);
  const parentPolicy: AgentAuthPolicy = template?.agentAuthPolicy ?? {
    runListVisibility: ["owner"],
    runDataVisibility: ["owner"],
    runExecuteVisibility: ["owner"],
    allowRunSharing: false,
  };

  const { lookups } = await buildContainmentLookupsForRun(runId);
  return policyContainedBy(policy, parentPolicy, lookups);
}

function revalidateForKind(kind: ExtensionKind): void {
  for (const path of KIND_REVALIDATE_PATHS[kind] ?? []) {
    try {
      revalidatePath(path);
    } catch {
      // Best-effort; revalidatePath throws only when called outside a
      // request scope (e.g. from a script). Not fatal.
    }
  }
}

// ---------------------------------------------------------------------------
// §V RE-ANCHOR (cinatra#2694 / S5 #2802)
//
// Owner ruling 2026-08-16 (entry 350): "§V re-anchors". For the three kinds
// whose access identity IS the canonical install row, saving the access picker
// is not a label change — it MOVES the row's anchor. Widening to "Workspace:
// All" / "Workspace: Admins only" moves the row to the app-wide workspace anchor
// (and archives the package's other organization rows, S4's supersession);
// narrowing moves it back to exactly one organization. Everything lands in ONE
// database transaction under the package lifecycle lock, so a refusal writes
// nothing.
//
// The picker's drawing is untouched (Application Design — Permissions): the same
// rows, the same copy, the same save/status state. The typed refusals ride the
// existing generic error state.
// ---------------------------------------------------------------------------

/** The kinds whose polymorphic resource_id IS an `installed_extension.id`. */
const INSTALL_ROW_ANCHORED_KINDS: readonly ExtensionKind[] = [
  "connector",
  "artifact",
  "workflow",
];

function isInstallRowAnchoredKind(kind: ExtensionKind): boolean {
  return INSTALL_ROW_ANCHORED_KINDS.includes(kind);
}

type ReanchorPlan =
  | {
      ok: true;
      destination: import("./canonical-types").InstallRowOwnership;
      anchorMoved: boolean;
    }
  | { ok: false; error: string };

/**
 * Resolve where this save re-anchors the install row, and whether the actor may
 * move it there.
 *
 * The destination comes from the SELECTION (the audience the picker yielded),
 * resolved by the one rule in `resolveReanchorDestination`. The standing rule is
 * the owner's: only a platform admin may change an anchor; a non-platform admin
 * may still make an ordinary policy edit that leaves the row where it is.
 */
async function planInstallRowReanchor(
  resourceId: string,
  policy: AgentAuthPolicy,
  actor: ActorContext,
  userId: string,
): Promise<ReanchorPlan> {
  const { readInstalledExtensionById } = await import("./canonical-store");
  const row = await readInstalledExtensionById(resourceId);
  if (!row) return { ok: false, error: "not_found" };

  // Fail-closed over the UNION of the three fields: every token the save would
  // persist has to resolve to the same destination.
  const tokens = [
    ...new Set<string>([
      ...policy.runListVisibility,
      ...policy.runDataVisibility,
      ...policy.runExecuteVisibility,
    ]),
  ];

  // The actor's OWN organizations — every locus the save names has to land
  // inside one of them, which is what makes a foreign locus unresolvable.
  //
  // The UNFILTERED reader on purpose (cinatra#1942, Decision 4): this is an
  // AUTHZ path, not a scope picker. An archived organization's membership must
  // still resolve here, or the row an archived organization already holds could
  // not even have its policy edited at its own anchor.
  const { readOrgsWithTeamsForUser } = await import("@/lib/better-auth-db");
  const orgs = await readOrgsWithTeamsForUser(userId);
  const { resolveReanchorDestination } = await import("./lifecycle-target-resolver");
  const resolution = await resolveReanchorDestination(tokens, {
    actorOrganizationIds: orgs.map((o) => o.id),
    actorActiveOrganizationId: actor.organizationId ?? null,
    lookups: {
      teamOrganization: async (teamId) =>
        orgs.find((o) => o.teams.some((t) => t.id === teamId))?.id ?? null,
      projectOrganization: async (projectId) => {
        const { readProjectById } = await import("@/lib/projects-store");
        const project = await readProjectById(projectId);
        return project?.organizationId ?? null;
      },
    },
  });
  if (!resolution.ok) return { ok: false, error: resolution.code };

  const { sameRowAnchor } = await import("./canonical-types");
  const anchorMoved = !sameRowAnchor(row, resolution.anchor);
  if (anchorMoved && actor.platformRole !== "platform_admin") {
    // Target selection is platform-admin-only across the epic; an anchor move is
    // target selection after the fact.
    return { ok: false, error: "forbidden" };
  }
  return { ok: true, destination: resolution.anchor, anchorMoved };
}

// ---------------------------------------------------------------------------
// Save access policy
// ---------------------------------------------------------------------------

export async function saveExtensionAccessPolicy(
  kind: string,
  resourceId: string,
  policy: AgentAuthPolicy,
): Promise<ExtensionPermissionsResult> {
  if (!assertKind(kind)) return { ok: false, error: "invalid_kind" };

  // Zod-validate the policy before any write or after-write hook. Server
  // actions get untyped JSON at runtime; we must not trust the call-site
  // TS type.
  const parsed = AgentAuthPolicySchema.safeParse(policy);
  if (!parsed.success) return { ok: false, error: "invalid" };
  const validatedPolicy = parsed.data;

  const actor = await getActorContext();
  const userId = actor && actor.principalType === "HumanUser" ? actor.principalId : null;
  if (!actor || !userId) return { ok: false, error: "unauthorized" };

  const hooks = await getExtensionKindHooks(kind);
  if (!(await hooks.resourceExists(resourceId))) {
    return { ok: false, error: "not_found" };
  }

  if (!(await canEditExtension(kind, resourceId, actor))) {
    return { ok: false, error: editDeniedError(kind) };
  }

  // A run's policy must be ⊆ the parent agent_template's policy. Other
  // kinds (skill_package, skill, agent_template) are the parent-scope
  // themselves and have no upper bound to contain.
  if (kind === "agent_run") {
    const containment = await assertAgentRunPolicyContainedByTemplate(
      resourceId,
      validatedPolicy,
    );
    if (!containment.ok) {
      return { ok: false, error: "scope_exceeds_parent" };
    }
  }

  // Per-kind write-time veto (cinatra#953 W3): the `connection` kind rejects
  // grants past a connector's declared `access.scope.only` ceiling
  // ("scope_locked_by_connector") and grants against loci outside the saving
  // actor's real memberships ("invalid_locus") — BEFORE any write. The UI's
  // disabled picker rows are an affordance; this veto is the enforcement.
  // For the install-row-anchored kinds the destination anchor is resolved FIRST:
  // the connector ceiling below is measured against the DESTINATION organization
  // (the anchor is what this save moves), and an anchor move by a non-platform
  // admin is refused before any veto or write runs.
  const reanchor = isInstallRowAnchoredKind(kind)
    ? await planInstallRowReanchor(resourceId, validatedPolicy, actor, userId)
    : null;
  if (reanchor && !reanchor.ok) return { ok: false, error: reanchor.error };

  const writeVeto = await hooks.validatePolicyWrite?.(resourceId, validatedPolicy, {
    userId,
    actor,
    ...(reanchor?.ok
      ? { destinationOrganizationId: reanchor.destination.organizationId }
      : {}),
  });
  if (writeVeto) return { ok: false, error: writeVeto };

  // Runs and agent templates: the stored policy and the column their readers
  // decide access from are written in one transaction. A failure leaves the old
  // access stored AND in force, so saving again is simply the same save.
  if (hooks.savePolicy) {
    const failure = await tryAccessChange("saveExtensionAccessPolicy", kind, resourceId, () =>
      hooks.savePolicy!(resourceId, validatedPolicy),
    );
    if (failure) return failure;
    revalidateForKind(kind);
    return { ok: true };
  }

  if (reanchor?.ok) {
    // ONE transaction under the package lifecycle lock: anchor + policy +
    // supersession + dependency-edge re-resolution. No activation hook, no
    // re-registration — the package bytes did not change.
    const { reanchorInstallRow, ReanchorRefusedError } = await import("./lifecycle-primitive");
    try {
      await reanchorInstallRow({
        rowId: resourceId,
        resourceKind: kind,
        destination: reanchor.destination,
        policy: validatedPolicy,
      });
    } catch (err) {
      if (err instanceof ReanchorRefusedError) return { ok: false, error: err.code };
      throw err;
    }
  } else {
    await writeExtensionAccessPolicy(kind, resourceId, validatedPolicy);
  }

  // Per-kind post-write side effects (e.g. skill's compatibility projection
  // back into (level, scope)). Never throws — wrapped to keep the canonical
  // write durable. Hook failures are logged but not surfaced via this
  // action's return; install-time callers carry their own warnings[] via
  // the import action shape.
  try {
    await hooks.afterPolicyWrite?.(resourceId, validatedPolicy);
  } catch (err) {
    console.warn(
      "[extensions/permissions-actions] afterPolicyWrite hook failed for kind=%s id=%s:",
      kind,
      resourceId,
      err instanceof Error ? err.message : err,
    );
  }

  revalidateForKind(kind);
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Set primary owner (used by install / create paths)
// ---------------------------------------------------------------------------

/**
 * Set or clear the primary owner (installed_by_user_id) for a resource.
 * Admin-standing surface (admin-parity P2): a platform admin over any resource,
 * or the OWNING-ORG admin of a resource whose owner context resolves (kinds
 * with no resolvable owner anchor stay platform-admin-only). This is a
 * privileged transfer-of-ownership surface. Callers from install / import flows
 * pass the session user as installedByUserId; admin tools may pass null to
 * release the slot.
 *
 * Self-enforces authorization and target validation instead of relying on
 * caller discipline:
 *   - admin standing (platform admin OR owning-org admin via the evaluator
 *     predicate)
 *   - hooks.resourceExists(resourceId)
 *   - betterAuth users.id existence check when installedByUserId !== null
 */
export async function setExtensionInstaller(
  kind: string,
  resourceId: string,
  installedByUserId: string | null,
): Promise<ExtensionPermissionsResult> {
  if (!assertKind(kind)) return { ok: false, error: "invalid_kind" };

  const actor = await getActorContext();
  if (!actor) return { ok: false, error: "unauthorized" };

  const hooks = await getExtensionKindHooks(kind);
  if (!(await hooks.resourceExists(resourceId))) {
    return { ok: false, error: "not_found" };
  }

  // Admin-standing gate (admin-parity P2): a platform admin over any resource,
  // or the OWNING-ORG admin of a resource whose owner context resolves. Kinds
  // without a resolvable owner anchor stay platform-admin-only (no regression).
  const owner = (await hooks.resolveOwnerContext?.(resourceId)) ?? null;
  const hasStanding =
    actor.platformRole === "platform_admin" ||
    (owner != null && hasAdminStandingOverExtension(actor, owner));
  if (!hasStanding) return { ok: false, error: "unauthorized" };

  if (installedByUserId !== null) {
    // Same humans-only predicate as addExtensionCoOwner.
    // setExtensionInstaller is admin-callable with an arbitrary user id, so
    // without this guard an admin could assign primary-owner permissions to
    // an assistant / service user (chatgpt, etc.).
    const [targetUser] = await betterAuthDb
      .select({ id: betterAuthUsers.id })
      .from(betterAuthUsers)
      .where(
        and(
          eq(betterAuthUsers.id, installedByUserId),
          or(
            isNull(betterAuthUsers.userType),
            eq(betterAuthUsers.userType, "human"),
          ),
        ),
      )
      .limit(1);
    if (!targetUser) return { ok: false, error: "user_not_found" };
  }

  const { setExtensionInstalledBy } = await import("./permissions-store");
  const failure = await tryAccessChange("setExtensionInstaller", kind, resourceId, () =>
    setExtensionInstalledBy(kind, resourceId, installedByUserId),
  );
  if (failure) return failure;

  // Mirror to the kind-specific installer projection (e.g.
  // skill_packages.payload.installedByUserId) so readers of that projection
  // stay consistent.
  try {
    await hooks.afterInstallerSet?.(resourceId, installedByUserId);
  } catch (err) {
    console.warn(
      "[extensions/permissions-actions] afterInstallerSet hook failed for kind=%s id=%s:",
      kind,
      resourceId,
      err instanceof Error ? err.message : err,
    );
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Co-owner candidate search
// ---------------------------------------------------------------------------

const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 50;

export async function searchExtensionCoOwnerCandidates(
  kind: string,
  resourceId: string | null,
  query: string,
  page?: { offset?: number; limit?: number },
): Promise<ExtensionPermissionsSearchResult> {
  if (!assertKind(kind)) return { ok: false, error: "invalid_kind" };

  const actor = await getActorContext();
  const userId = actor && actor.principalType === "HumanUser" ? actor.principalId : null;
  if (!actor || !userId) return { ok: false, error: "unauthorized" };

  const activeOrganizationId = actor.organizationId ?? null;
  if (!activeOrganizationId) return { ok: false, error: "no_active_org" };

  // When resourceId is null the caller is in the upload flow (the resource
  // doesn't exist yet); platform-admin-only gate (pre-install, no owner
  // context to anchor org-admin standing to). When set, the regular edit gate,
  // which now admits owning-org admins via canEditExtension.
  if (resourceId === null) {
    if (actor.platformRole !== "platform_admin") return { ok: false, error: "forbidden" };
  } else {
    const hooks = await getExtensionKindHooks(kind);
    if (!(await hooks.resourceExists(resourceId))) {
      return { ok: false, error: "not_found" };
    }
    if (!(await canEditExtension(kind, resourceId, actor))) {
      return { ok: false, error: editDeniedError(kind) };
    }
  }

  const requestedLimit = Math.min(
    Math.max(1, Math.floor(page?.limit ?? DEFAULT_PAGE_SIZE)),
    MAX_PAGE_SIZE,
  );
  const offset = Math.max(0, Math.floor(page?.offset ?? 0));

  // Exclude the caller + existing co-owners of THIS resource (when one
  // exists). For upload-mode the resource doesn't have any yet.
  let excludeIds: string[] = [userId];
  if (resourceId !== null) {
    const existing = await readExtensionCoOwners(kind, resourceId);
    const installedBy = await readExtensionInstalledBy(kind, resourceId);
    excludeIds = [
      userId,
      ...existing.map((c) => c.userId),
      ...(installedBy ? [installedBy] : []),
    ];
  }

  const trimmed = query.trim();
  // Escape the LIKE/ILIKE escape character (backslash) FIRST, then the `%`/`_`
  // wildcards, all via the single character class `[\\%_]`. Postgres ILIKE uses
  // backslash as the default ESCAPE char; without escaping a user-supplied `\`
  // the pattern semantics drift (e.g. `\%` would stop being a literal match).
  const like = trimmed.length > 0
    ? `%${trimmed.replace(/[\\%_]/g, "\\$&")}%`
    : null;

  const rows = await betterAuthDb
    .select({
      id: betterAuthUsers.id,
      name: betterAuthUsers.name,
      email: betterAuthUsers.email,
      image: betterAuthUsers.image,
    })
    .from(betterAuthUsers)
    .where(
      and(
        excludeIds.length > 0 ? notInArray(betterAuthUsers.id, excludeIds) : undefined,
        // Humans-only.
        or(
          isNull(betterAuthUsers.userType),
          eq(betterAuthUsers.userType, "human"),
        ),
        like !== null
          ? or(
              ilike(betterAuthUsers.name, like),
              ilike(betterAuthUsers.email, like),
            )
          : undefined,
      ),
    )
    .orderBy(betterAuthUsers.name)
    .limit(requestedLimit + 1)
    .offset(offset);

  const hasMore = rows.length > requestedLimit;
  const trimmedRows = hasMore ? rows.slice(0, requestedLimit) : rows;

  return {
    ok: true,
    results: trimmedRows.map((r) => ({
      id: r.id,
      name: r.name ?? r.email ?? "Unknown",
      email: r.email ?? "",
      image: r.image,
    })),
    hasMore,
  };
}

// ---------------------------------------------------------------------------
// Add / remove co-owner
// ---------------------------------------------------------------------------

export async function addExtensionCoOwner(
  kind: string,
  resourceId: string,
  targetUserId: string,
): Promise<ExtensionPermissionsResult> {
  if (!assertKind(kind)) return { ok: false, error: "invalid_kind" };

  const actor = await getActorContext();
  const userId = actor && actor.principalType === "HumanUser" ? actor.principalId : null;
  if (!actor || !userId) return { ok: false, error: "unauthorized" };

  const hooks = await getExtensionKindHooks(kind);
  if (!(await hooks.resourceExists(resourceId))) {
    return { ok: false, error: "not_found" };
  }

  if (!(await canEditExtension(kind, resourceId, actor))) {
    return { ok: false, error: editDeniedError(kind) };
  }

  // Per-kind sharing gate (e.g. agent_run.allowRunSharing).
  const sharingError = await hooks.allowSharing?.(resourceId);
  if (sharingError) return { ok: false, error: sharingError };

  // Same humans-only direct-add guard as installer assignment.
  const [targetUser] = await betterAuthDb
    .select({ id: betterAuthUsers.id })
    .from(betterAuthUsers)
    .where(
      and(
        eq(betterAuthUsers.id, targetUserId),
        or(
          isNull(betterAuthUsers.userType),
          eq(betterAuthUsers.userType, "human"),
        ),
      ),
    )
    .limit(1);
  if (!targetUser) return { ok: false, error: "user_not_found" };

  // Co-owner containment for agent_run: reject a co-owner add when the
  // parent template's runListVisibility is "owner" — by definition every
  // co-owner add at owner-scope widens beyond what the template allows.
  // A fuller per-user containment check would need membership lookups for
  // arbitrary user ids.
  if (kind === "agent_run") {
    const { readAgentRunById, readAgentTemplateById } = await import("@cinatra-ai/agents/store");
    const run = await readAgentRunById(resourceId);
    if (run?.templateId) {
      // The policy in force, as in assertAgentRunPolicyContainedByTemplate: an
      // install whose hand-over failed can still have stored a wider one.
      const template = await readAgentTemplateById(run.templateId);
      const parentList = template?.agentAuthPolicy?.runListVisibility ?? (["owner"] as const);
      if (isExactlyOwner(parentList)) {
        return { ok: false, error: "scope_exceeds_parent" };
      }
    }
  }

  // Runs and agent templates: the grant and its hand-over to the kind's own table
  // land together or not at all. A grant stored alone would drop the person from
  // the candidate search while the screen does not list them, so nobody could add
  // them again.
  if (hooks.savePolicy) {
    const failure = await tryAccessChange("addExtensionCoOwner", kind, resourceId, () =>
      addExtensionCoOwnerStore(
        kind,
        resourceId,
        targetUserId,
        userId,
        hooks.ownCoOwnerTable,
        standsBehindTheLock(actor, userId),
      ),
    );
    if (failure) return failure;
    revalidateForKind(kind);
    return { ok: true };
  }

  await addExtensionCoOwnerStore(kind, resourceId, targetUserId, userId);

  // Mirror to the kind-specific co-owner projection.
  try {
    await hooks.afterCoOwnerAdd?.(resourceId, targetUserId, userId);
  } catch (err) {
    console.warn(
      "[extensions/permissions-actions] afterCoOwnerAdd hook failed for kind=%s id=%s:",
      kind,
      resourceId,
      err instanceof Error ? err.message : err,
    );
  }
  revalidateForKind(kind);
  return { ok: true };
}

export async function removeExtensionCoOwner(
  kind: string,
  resourceId: string,
  targetUserId: string,
): Promise<ExtensionPermissionsResult> {
  if (!assertKind(kind)) return { ok: false, error: "invalid_kind" };

  const actor = await getActorContext();
  const userId = actor && actor.principalType === "HumanUser" ? actor.principalId : null;
  if (!actor || !userId) return { ok: false, error: "unauthorized" };

  const hooks = await getExtensionKindHooks(kind);
  if (!(await hooks.resourceExists(resourceId))) {
    return { ok: false, error: "not_found" };
  }

  if (!(await canEditExtension(kind, resourceId, actor))) {
    return { ok: false, error: editDeniedError(kind) };
  }

  // Together or not at all, as above: a co-owner who removes themselves would
  // otherwise lose the right to try again while still being let in.
  if (hooks.savePolicy) {
    const failure = await tryAccessChange("removeExtensionCoOwner", kind, resourceId, () =>
      removeExtensionCoOwnerStore(
        kind,
        resourceId,
        targetUserId,
        hooks.ownCoOwnerTable,
        standsBehindTheLock(actor, userId),
      ),
    );
    if (failure) return failure;
    revalidateForKind(kind);
    return { ok: true };
  }

  await removeExtensionCoOwnerStore(kind, resourceId, targetUserId);

  // Mirror to the kind-specific co-owner projection.
  try {
    await hooks.afterCoOwnerRemove?.(resourceId, targetUserId);
  } catch (err) {
    console.warn(
      "[extensions/permissions-actions] afterCoOwnerRemove hook failed for kind=%s id=%s:",
      kind,
      resourceId,
      err instanceof Error ? err.message : err,
    );
  }
  revalidateForKind(kind);
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Read access policy (used by page-data loaders + post-install flows)
// ---------------------------------------------------------------------------

export async function readExtensionAccessPolicyAction(
  kind: string,
  resourceId: string,
): Promise<AgentAuthPolicy | null> {
  if (!assertKind(kind)) return null;
  await requireAuthSession();
  return readExtensionAccessPolicy(kind, resourceId);
}

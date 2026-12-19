// Agent ROLE resolution (cinatra#151 Stage 5b).
//
// Host code never names a concrete agent package for a duty/lane: agents
// advertise ROLES in their manifests (`cinatra.roles`), the generator
// validates global uniqueness fail-closed and emits the role -> package map
// into the generated tree (src/lib/generated/agent-bindings.ts). This module
// is the FAIL-LOUD consumption point: every role the host requires is backed
// by a `cinatra.systemExtensions` member (present in EVERY universe by the
// required lock), so a missing role binding is a build/packaging defect —
// never a normal degraded state. The descriptive error names the role and
// the regeneration step (the Stage 1 fail-loud precedent).

import {
  GENERATED_AGENT_ROLE_BINDINGS,
  GENERATED_NEW_AGENT_REVIEWERS,
} from "@/lib/generated/agent-bindings";

/** Role names host code may require. Literal role names are HOST-NEUTRAL
 * vocabulary (a role is not a package name). */
export type KnownAgentRole = "agent-author" | "agent-lint-policy";

/**
 * The single claimant package of a role, or null when no present package
 * claims it. For a caller that keeps a fail-closed road of its own when the
 * role is not claimed (the creation review's fixed rule check, cinatra#6323).
 */
export function findAgentRole(role: KnownAgentRole): string | null {
  const pkg = GENERATED_AGENT_ROLE_BINDINGS[role];
  return typeof pkg === "string" && pkg.length > 0 ? pkg : null;
}

/**
 * Resolve the single claimant package for a role, fail-loud.
 *
 * @throws when no present package claims the role — for systemExtension-backed
 * roles this can only mean the generated bindings are stale or the system
 * set is broken (both CI-pinned states), so the error is descriptive and
 * actionable rather than a silent fallback.
 */
export function requireAgentRole(role: KnownAgentRole): string {
  const pkg = GENERATED_AGENT_ROLE_BINDINGS[role];
  if (typeof pkg === "string" && pkg.length > 0) return pkg;
  throw new Error(
    `[agent-roles] no package claims the role "${role}". Roles are declared via ` +
      `\`cinatra.roles\` in an agent's package.json and reach the host through the ` +
      `generated bindings (src/lib/generated/agent-bindings.ts). Every host-required ` +
      `role is backed by a cinatra.systemExtensions member, so this is a stale ` +
      `generation or a broken system set — re-run: node scripts/extensions/generate-extension-manifest.mjs`,
  );
}

/**
 * Directory slug of a role's package under the agent install tree
 * (`<installRoot>/<scope>/<slug>/...`) — derived from the role-bound package
 * name, replacing the retired hand-maintained slug maps.
 */
export function agentRoleDirSlug(role: KnownAgentRole): string {
  const pkg = requireAgentRole(role);
  const slug = pkg.split("/")[1];
  if (!slug) {
    throw new Error(
      `[agent-roles] role "${role}" resolves to "${pkg}", which is not a scoped package name`,
    );
  }
  return slug;
}

/** An agent that declares, in its own manifest (`cinatra.newAgentReview`),
 * that it reviews a newly created agent (cinatra#5378). */
export type NewAgentReviewer = {
  lane: string;
  packageName: string;
  skipOneStepFlow: boolean;
};

/**
 * The agents that declare that they review a newly created agent, sorted by
 * lane id, as the generator emitted them (src/lib/generated/agent-bindings.ts).
 * An empty list when no present agent declares it. The result is a fresh copy.
 */
export function declaredNewAgentReviewers(): NewAgentReviewer[] {
  return GENERATED_NEW_AGENT_REVIEWERS.map((r) => ({
    lane: r.lane,
    packageName: r.packageName,
    skipOneStepFlow: r.skipOneStepFlow === true,
  }));
}

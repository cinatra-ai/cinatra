// Extension ROLE resolution for OPTIONAL-surface roles (cinatra#151 Stage 6).
//
// Host code never names a concrete extension package for a duty: extensions
// advertise ROLES in their manifests (`cinatra.roles`, kind-agnostic), the
// generator validates global single-claimant fail-closed and emits the
// role -> package map into the generated tree
// (src/lib/generated/agent-bindings.ts).
//
// This module is the consumption point for roles whose claimants are
// guardedOptional extensions — ABSENT from reduced universes (the prod
// 8-image) as a NORMAL state:
//   - `resolveExtensionRole` returns undefined on absence (callers degrade,
//     e.g. the blog dashboard URL falls back to `/artifacts`);
//   - `requireExtensionRole` throws a DESCRIPTIVE error on absence (callers
//     whose operation is meaningless without the claimant, e.g. the blog
//     artifact materializers — better a loud, actionable failure than
//     silently writing a semantic assertion naming a non-present type).
//
// systemExtension-backed AGENT roles keep their dedicated fail-loud
// resolver in packages/agents/src/agent-roles.ts (absence there is a
// build/packaging defect, never a degraded state). A role resolves from the
// generated map (a package present at build) and, beside it, from the claims of
// packages installed at RUN TIME (cinatra#5459): the install road writes them
// from the installed manifest under the same one-claimant rule
// (src/lib/runtime-installed-declarations.ts), and uninstall removes them.

import {
  GENERATED_AGENT_ROLE_BINDINGS,
  GENERATED_ROLE_ARTIFACT_TYPES,
} from "@/lib/generated/agent-bindings";

// What packages installed at RUN TIME declare (cinatra#5459), kept by
// src/lib/runtime-installed-declarations.ts under this key. Read here by the key,
// not by importing that module, so this module's graph does not grow by it.
const RUNTIME_INSTALLED_DECLARATIONS_KEY = Symbol.for("@cinatra-ai/host:runtime-installed-declarations/v1");
function runtimeInstalledRoleClaimant(role: string): string | undefined {
  const held = (globalThis as unknown as { [k: symbol]: { roles?: Map<string, string> } | undefined })[
    RUNTIME_INSTALLED_DECLARATIONS_KEY
  ];
  return held?.roles?.get(role);
}

/** Optional-surface roles host code resolves. Literal role names are
 * HOST-NEUTRAL vocabulary (a role is not a package name). */
export type OptionalExtensionRole =
  | "artifact-blog-post-body"
  | "artifact-blog-idea-summary"
  | "artifact-blog-image"
  | "blog-operator-dashboard"
  // The artifact type that twins a core dashboard record (cinatra#4849).
  | "artifact-dashboard-twin";

/** Resolve a role's single claimant package, or undefined when no present
 * extension claims it (a NORMAL state in reduced universes). */
export function resolveExtensionRole(role: OptionalExtensionRole): string | undefined {
  const pkg = Object.hasOwn(GENERATED_AGENT_ROLE_BINDINGS, role)
    ? GENERATED_AGENT_ROLE_BINDINGS[role]
    : runtimeInstalledRoleClaimant(role);
  return typeof pkg === "string" && pkg.length > 0 ? pkg : undefined;
}

/** The object type a role's claimant owns (cinatra#4849), or undefined when no
 * present extension claims the role or its claimant owns no single type. */
export function resolveExtensionRoleArtifactType(
  role: OptionalExtensionRole,
): string | undefined {
  const type = GENERATED_ROLE_ARTIFACT_TYPES[role];
  return typeof type === "string" && type.length > 0 ? type : undefined;
}

/** Resolve a role's single claimant package, fail-loud with a descriptive,
 * actionable error when absent. */
export function requireExtensionRole(role: OptionalExtensionRole): string {
  const pkg = resolveExtensionRole(role);
  if (pkg) return pkg;
  throw new Error(
    `[extension-roles] no present extension claims the role "${role}". Roles are ` +
      `declared via \`cinatra.roles\` in an extension's package.json and reach the ` +
      `host through the generated bindings (src/lib/generated/agent-bindings.ts). ` +
      `This role's claimant is an OPTIONAL extension — it is absent from this ` +
      `universe (expected on the required-only image) or the generated bindings ` +
      `are stale — re-run: node scripts/extensions/generate-extension-manifest.mjs`,
  );
}

import "server-only";

import type { ActorContext } from "@/lib/authz/actor-context";
import { getConnectorDescriptorByPackageId } from "@cinatra-ai/connectors-catalog/descriptors.mjs";
import {
  readConnectorAccessPolicy,
  type ConnectorVisibility,
} from "@/lib/connector-policy-store";
import {
  resolveConnectorCanonicalAccessSync,
  type CanonicalConnectorAccess,
} from "@/lib/connector-access-resolver";
import {
  evaluateExtensionAccess,
  type ExtensionAccessOp,
} from "@cinatra-ai/extensions/enforce-extension-access";
import type {
  AgentAuthPolicy,
  AgentAuthPolicyVisibility,
} from "@cinatra-ai/agents/auth-policy";
import {
  connectorAccessVisibilityTier,
  type ResolvedConnectorAccessDeclaration,
} from "@cinatra-ai/sdk-extensions/access-config";
import {
  connectorCatalogAccessDeclaration,
  connectorCatalogDefaultVisibility,
} from "@/lib/connector-access-config-host";

// `enforceConnectorPolicy(packageId, actor, mode)`.
//
// Connector access flows through the UNIFORM polymorphic model. Resolves
// the canonical connector `installed_extension` + its `extension_access_policy`
// and delegates to the pure `evaluateExtensionAccess`. When no canonical row
// exists for the org (not yet migrated), it falls back to the legacy
// `connector_access_policy` read — an ABSENCE-ONLY shim (never on error) that
// is removed after production migration. `manage` always requires
// org_admin / org_owner / platform_admin (preserved by the uniform manage gate).

export type ConnectorPolicyMode = "read" | "use" | "manage";

export type ConnectorPolicyDecision = {
  allowed: boolean;
  reason?: string;
  visibility: ConnectorVisibility;
};

const CONNECTOR_MODE_TO_OP: Record<ConnectorPolicyMode, ExtensionAccessOp> = {
  read: "read",
  use: "use",
  manage: "manage",
};

let warnedLegacyFallback = false;

export function isOrgAdmin(actor: ActorContext): boolean {
  return (
    actor.orgRole === "org_owner" ||
    actor.orgRole === "org_admin" ||
    actor.platformRole === "platform_admin"
  );
}

// Map a canonical policy's data-visibility back to the 2-tier
// ConnectorVisibility surfaced in the decision (connectors only ever store
// workspace|admin).
function visibilityFromPolicy(policy: AgentAuthPolicy | null): ConnectorVisibility {
  // Connectors are 2-tier (workspace | admin) and single-token by
  // construction. Read the SELECTION defensively (multi-scope W2): admin-tier
  // iff an "admin" token is present and no broader "workspace" token overrides
  // it. Equivalent to the pre-array `[0] === "admin"` for every normalized
  // connector policy.
  const selection: readonly AgentAuthPolicyVisibility[] =
    policy?.runDataVisibility ?? [];
  return selection.includes("admin") && !selection.includes("workspace")
    ? "admin"
    : "workspace";
}

function policyFromVisibility(visibility: ConnectorVisibility): AgentAuthPolicy {
  return {
    runListVisibility: [visibility],
    runDataVisibility: [visibility],
    runExecuteVisibility: [visibility],
    allowRunSharing: false,
  };
}

function resolveEffectiveVisibility(
  packageId: string,
  orgId: string | undefined,
): ConnectorVisibility | undefined {
  const descriptor = getConnectorDescriptorByPackageId(packageId);
  if (!descriptor) return undefined;
  if (orgId) {
    try {
      const row = readConnectorAccessPolicy(orgId, packageId);
      if (row) return row.visibility;
    } catch {
      // Fall through to catalog default if the DB lookup fails (e.g. tests
      // that don't stub postgres-sync). The catalog default is the safe
      // baseline — for admin-default connectors that means stricter not
      // looser visibility.
    }
  }
  // cinatra#955: the catalog default derives from the connector's SHIPPED
  // cinatra/config.json (generated-manifest pass-through), not a hand catalog.
  return connectorCatalogDefaultVisibility(packageId);
}

/**
 * The access rule of a connector with an installed record of its own. A page
 * reads the record in `enforceConnectorPolicy`; `connector-use-access.ts` reads
 * the live one (cinatra#7121).
 */
export function decideRecordedConnectorAccess(
  packageId: string,
  access: CanonicalConnectorAccess,
  actor: ActorContext,
  mode: ConnectorPolicyMode,
): ConnectorPolicyDecision {
  // cinatra#955: the declared `only:"admin"` ceiling is SERVER-ENFORCED on
  // the connector package surface — a stored policy row cannot loosen an
  // exclusive admin declaration (the SDK contract: `only` is "the only scope
  // that may ever have access"). The full ceiling algebra exists for
  // CONNECTIONS (the W2 use-gate clamp); the package surface is 2-tier, so
  // the admin ceiling is the entire enforceable vocabulary here.
  if (
    access.accessDeclaration?.mode === "only" &&
    access.accessDeclaration.scope === "admin" &&
    !isOrgAdmin(actor)
  ) {
    return { allowed: false, reason: "admin_only_connector", visibility: "admin" };
  }
  // Policy-row fallback: the row's cached cinatra/config.json declaration
  // (2-tier projection), then the shipped catalog default for pre-reader
  // rows — never a hand-maintained catalog value (deleted, cinatra#955).
  const fallbackVisibility = access.accessDeclaration
    ? connectorAccessVisibilityTier(access.accessDeclaration)
    : connectorCatalogDefaultVisibility(packageId);
  const effectivePolicy = access.policy ?? policyFromVisibility(fallbackVisibility);
  const visibility = visibilityFromPolicy(effectivePolicy);
  // Connector `manage` stays ADMIN-ONLY (preserve the legacy rule): the
  // uniform `manage` op also admits installer/co-owners, which would broaden
  // who can manage a connector. Gate it here before delegating.
  if (mode === "manage") {
    return isOrgAdmin(actor)
      ? { allowed: true, visibility }
      : { allowed: false, reason: "manage_requires_admin", visibility };
  }
  const decision = evaluateExtensionAccess({
    kind: "connector",
    policy: effectivePolicy,
    coOwnerUserIds: access.coOwnerUserIds,
    installedByUserId: access.installedByUserId,
    owner: access.owner,
    actor,
    op: CONNECTOR_MODE_TO_OP[mode],
  });
  return decision.allowed
    ? { allowed: true, visibility }
    : { allowed: false, reason: decision.reason, visibility };
}

/**
 * The access rule of a connector that ships with the image and has no installed
 * record of an organization or the workspace: its shipped declaration, or the
 * `visibility` an organization stored for it.
 */
export function decideShippedConnectorAccess(
  declaration: ResolvedConnectorAccessDeclaration | null,
  visibility: ConnectorVisibility,
  actor: ActorContext,
  mode: ConnectorPolicyMode,
): ConnectorPolicyDecision {
  // cinatra#955: the shipped `only:"admin"` declaration is server-enforced on
  // the LEGACY fallback path too — a legacy `connector_access_policy` row
  // cannot loosen an exclusive admin declaration (codex diff-round finding 1).
  if (
    declaration?.mode === "only" &&
    declaration.scope === "admin" &&
    !isOrgAdmin(actor)
  ) {
    return { allowed: false, reason: "admin_only_connector", visibility: "admin" };
  }
  if (mode === "manage") {
    return isOrgAdmin(actor)
      ? { allowed: true, visibility }
      : { allowed: false, reason: "manage_requires_admin", visibility };
  }

  if (visibility === "admin") {
    return isOrgAdmin(actor)
      ? { allowed: true, visibility }
      : { allowed: false, reason: "admin_only_connector", visibility };
  }

  return { allowed: true, visibility };
}

export function enforceConnectorPolicy(
  packageId: string,
  actor: ActorContext | undefined,
  mode: ConnectorPolicyMode = "read",
): ConnectorPolicyDecision {
  const descriptor = getConnectorDescriptorByPackageId(packageId);
  if (!descriptor) {
    return { allowed: false, reason: "unknown_connector", visibility: "admin" };
  }
  if (!actor) {
    return {
      allowed: false,
      reason: "no_actor",
      visibility: connectorCatalogDefaultVisibility(packageId),
    };
  }

  // Canonical-first: delegate to the uniform evaluator when a migrated
  // connector install row exists for the actor's org.
  const canonical = resolveConnectorCanonicalAccessSync(actor.organizationId, packageId);
  if (canonical.status === "error") {
    // Fail closed on a canonical read error — do NOT fall back to the possibly
    // looser legacy/catalog default (that could grant access a tighter
    // canonical policy denies).
    return {
      allowed: false,
      reason: "access_read_error",
      visibility: connectorCatalogDefaultVisibility(packageId),
    };
  }
  if (canonical.status === "found") {
    return decideRecordedConnectorAccess(packageId, canonical.access, actor, mode);
  }

  // status === "absent" → absence-only legacy fallback (org not yet migrated).
  // Removed after prod migration. Warn once per process so the deprecation is
  // visible without spamming sync render paths.
  if (!warnedLegacyFallback) {
    warnedLegacyFallback = true;
    // eslint-disable-next-line no-console
    console.warn(
      "[connector-policy] using legacy connector_access_policy fallback — run the connector migration to move off it.",
    );
  }
  const visibility =
    resolveEffectiveVisibility(packageId, actor.organizationId) ??
    connectorCatalogDefaultVisibility(packageId);
  return decideShippedConnectorAccess(
    connectorCatalogAccessDeclaration(packageId),
    visibility,
    actor,
    mode,
  );
}

/**
 * Action-path policy used ONLY by the extension-action guard. Identical to
 * `enforceConnectorPolicy` except it adds a generic fallback for INFRASTRUCTURE
 * connectors that have no user-facing catalog descriptor (e.g. the Nango
 * gateway). Those surface as `unknown_connector`; their `manage` actions require
 * plain org-admin (a workspace-wide infra credential) and `read` is allowed.
 *
 * Catalog connectors are unaffected — the fallback only triggers on
 * `unknown_connector`, so every other deny reason (`no_actor`,
 * `manage_requires_admin`, `admin_only_connector`, `access_read_error`) is
 * returned unchanged. The render-time visibility path keeps the strict
 * `enforceConnectorPolicy` (unknown → not visible). Generic: no per-connector
 * host knowledge, so core never names a specific extension. `requireExtensionAction`
 * is only ever called with a connector's own static packageId, so there is no
 * untrusted-packageId path that could exploit the relaxed branch.
 */
export function enforceConnectorActionPolicy(
  packageId: string,
  actor: ActorContext | undefined,
  mode: ConnectorPolicyMode = "read",
): ConnectorPolicyDecision {
  const decision = enforceConnectorPolicy(packageId, actor, mode);
  if (decision.allowed) return decision;
  if (decision.reason === "unknown_connector" && actor && (mode !== "manage" || isOrgAdmin(actor))) {
    return { allowed: true, visibility: "admin" };
  }
  return decision;
}

export function isConnectorVisibleToActor(
  packageId: string,
  actor: ActorContext | undefined,
): boolean {
  return enforceConnectorPolicy(packageId, actor, "read").allowed;
}

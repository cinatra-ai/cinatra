import "server-only";

// ---------------------------------------------------------------------------
// Uniform install-time access contract.
//
// ONE typed entry the install / import flow calls for ANY extension kind to
// set "who can access/use this extension" at install time. Wraps the
// polymorphic writes (access policy + installer pointer + co-owner seeding)
// behind a single call so every kind configures access the same way.
//
// This is the API the live runtime extension installer MUST call
// instead of per-kind defaults. See https://docs.cinatra.ai/references/platform/extension-access-contract/.
// ---------------------------------------------------------------------------

import type { AgentAuthPolicy } from "@cinatra-ai/agents/auth-policy";

import type { ExtensionKind } from "./permissions-kind-hooks";
import { writeExtensionInstallAccessAtomic } from "./permissions-store";
import {
  connectorAccessDeclarationTier,
  isResolvedConnectorAccessDeclaration,
  type InstalledExtension,
  type InstalledForPlace,
  type InstallRowOwnership,
} from "./canonical-types";

// ---------------------------------------------------------------------------
// Per-kind install-time defaults.
//
// artifact / workflow default to "workspace" (every same-org member may use;
// the installer can tighten to "admin" at install). The agent / skill kinds
// keep an "owner"-scoped default — their existing install flows pass an
// explicit policy, this default is only the fail-safe.
//
// The CONNECTOR kind has NO static default (cinatra#955 closing wave — the
// legacy `connector → WORKSPACE_DEFAULT` entry is deleted): a connector's
// install-time access derives from its own shipped `cinatra/config.json`
// declaration, cached on the canonical registration row by the install
// pipeline / boot registration BEFORE this contract runs.
// ---------------------------------------------------------------------------

// Multi-scope W1: visibility fields are non-empty token arrays. Inner arrays
// frozen too — these are shared-by-reference defaults.
const WORKSPACE_DEFAULT: AgentAuthPolicy = Object.freeze({
  runListVisibility: Object.freeze(["workspace"]),
  runDataVisibility: Object.freeze(["workspace"]),
  runExecuteVisibility: Object.freeze(["workspace"]),
  allowRunSharing: false,
}) as unknown as AgentAuthPolicy;

const ADMIN_DEFAULT: AgentAuthPolicy = Object.freeze({
  runListVisibility: Object.freeze(["admin"]),
  runDataVisibility: Object.freeze(["admin"]),
  runExecuteVisibility: Object.freeze(["admin"]),
  allowRunSharing: false,
}) as unknown as AgentAuthPolicy;

const OWNER_DEFAULT: AgentAuthPolicy = Object.freeze({
  runListVisibility: Object.freeze(["owner"]),
  runDataVisibility: Object.freeze(["owner"]),
  runExecuteVisibility: Object.freeze(["owner"]),
  allowRunSharing: false,
}) as unknown as AgentAuthPolicy;

const KIND_DEFAULT_ACCESS_POLICY: Record<
  Exclude<ExtensionKind, "connector">,
  AgentAuthPolicy
> = {
  agent_run: OWNER_DEFAULT,
  agent_template: OWNER_DEFAULT,
  skill_package: OWNER_DEFAULT,
  skill: OWNER_DEFAULT,
  artifact: WORKSPACE_DEFAULT,
  workflow: WORKSPACE_DEFAULT,
  // A connection is owner-bound (cinatra#950): creating one NEVER auto-shares —
  // `default` in cinatra/config.json only pre-selects at connect time; the
  // grant row starts owner-scoped and widens only by an explicit owner share.
  connection: OWNER_DEFAULT,
};

/**
 * The kinds the table above actually states a default for, read from the table
 * ITSELF rather than restated. `connector` is appended because it is the one
 * kind the table deliberately excludes (cinatra#955) and it still has an
 * install default, derived from its own declaration.
 *
 * This exists so a conformance test can enumerate the CONTRACT's own keys. A
 * kind added to `ExtensionKind` and to the table but not to
 * `ALL_EXTENSION_KINDS` would otherwise be invisible to a loop over the kind
 * roster, and its owner-only default could then disagree with the pure
 * `OWNER_DEFAULT_INSTALL_KINDS` roster with nothing to report it
 * (cinatra#3785).
 */
export const KIND_INSTALL_DEFAULT_KINDS: readonly string[] = Object.freeze([
  ...Object.keys(KIND_DEFAULT_ACCESS_POLICY),
  "connector",
]);

/**
 * Does this kind's INSTALL DEFAULT reach only the owner?
 *
 * Derived from {@link KIND_DEFAULT_ACCESS_POLICY} itself rather than from a
 * second list, so re-tiering a kind's default answers this question differently
 * on the same edit. All three visibility fields must be exactly `owner`: a
 * default that is owner on one tier and wider on another is NOT owner-only, and
 * answering true for it would let a caller replace a tier it meant to keep.
 *
 * The connector kind answers FALSE rather than throwing the way
 * {@link defaultAccessPolicyForKind} does. It has no static default at all
 * (cinatra#955); the one it derives from its cached cinatra/config.json
 * declaration is admin or workspace, never owner, so the question has an honest
 * answer without the table.
 *
 * Read by the PURE target mapping, which states the same roster independently
 * as `OWNER_DEFAULT_INSTALL_KINDS` (./install-access-target.ts) because it must
 * not import this server-only module; a conformance test pins the two equal
 * (cinatra#3785).
 */
export function kindInstallDefaultIsOwnerOnly(kind: string): boolean {
  if (kind === "connector") return false;
  const policy = (
    KIND_DEFAULT_ACCESS_POLICY as Record<string, AgentAuthPolicy | undefined>
  )[kind];
  if (!policy) return false;
  return [
    policy.runListVisibility,
    policy.runDataVisibility,
    policy.runExecuteVisibility,
  ].every((field) => {
    const tokens = field as unknown as readonly string[];
    return tokens.length === 1 && tokens[0] === "owner";
  });
}

export function defaultAccessPolicyForKind(kind: ExtensionKind): AgentAuthPolicy {
  if (kind === "connector") {
    // Fail-closed: there is no static connector default (cinatra#955). The
    // connector install default derives from the package's cached
    // cinatra/config.json declaration — setExtensionInstallAccess resolves it
    // from the canonical row; nothing else may invent a connector policy.
    throw new Error(
      "[install-access-contract] the connector kind has no static access default " +
        "(cinatra#955) — its install policy derives from the cinatra/config.json " +
        "declaration cached on the canonical registration row.",
    );
  }
  return KIND_DEFAULT_ACCESS_POLICY[kind];
}

/**
 * Resolve the connector install-time default policy from the canonical row's
 * cached `cinatra/config.json` declaration (cinatra#955): the declaration's
 * 2-tier projection (`admin` scope → admin-only; every other scope →
 * workspace). FAIL-CLOSED: a connector row without a structurally valid
 * cached declaration throws — the caller must not fall back to a static
 * default that no longer exists.
 */
async function connectorInstallPolicyFromDeclaration(
  resourceId: string,
): Promise<AgentAuthPolicy> {
  const { readInstalledExtensionById } = await import("./canonical-store");
  const row = await readInstalledExtensionById(resourceId);
  if (!row || row.kind !== "connector") {
    throw new Error(
      `[install-access-contract] no canonical connector row for resource ${resourceId} — ` +
        "cannot derive the install-time access policy (cinatra#955).",
    );
  }
  const declaration = row.accessDeclaration ?? null;
  if (declaration === null || !isResolvedConnectorAccessDeclaration(declaration)) {
    throw new Error(
      `[install-access-contract] connector ${row.packageName} has no valid cached ` +
        "access declaration on its registration row — cannot derive the install-time " +
        "access policy (cinatra#955; the install pipeline caches it before access setup).",
    );
  }
  return connectorAccessDeclarationTier(declaration) === "admin"
    ? ADMIN_DEFAULT
    : WORKSPACE_DEFAULT;
}

export type ExtensionInstallAccessInput = {
  kind: ExtensionKind;
  /** Canonical resource_id (installed_extension.id for connector/artifact/workflow). */
  resourceId: string;
  /** Explicit access policy. When omitted: connector derives from the cached
   *  cinatra/config.json declaration (cinatra#955); other kinds fall back to
   *  the per-kind default. */
  policy?: AgentAuthPolicy;
  /** Additional co-owner user ids to seed at install. */
  coOwnerUserIds?: string[];
  /** The installer / primary owner. */
  installedByUserId: string | null;
  /** Audit attribution for co-owner grants; defaults to the installer. */
  grantedBy?: string | null;
  /** `agent_template` only (cinatra#7661): the place this install is made for.
   *  Kept on the install record; a later change of the access leaves it. */
  installedFor?: InstalledForPlace;
};

/**
 * Keep the place an agent is installed for on its install record
 * (cinatra#7661). Answers the record as it was before, or null when no live
 * record of the agent fits the place: the direct registry install writes none,
 * and an organization's own record does not exist while the agent is installed
 * for the workspace.
 */
export async function recordAgentInstalledFor(
  agentTemplateId: string,
  place: InstalledForPlace,
): Promise<InstalledExtension | null> {
  const { readAgentTemplateById } = await import("@cinatra-ai/agents/store");
  const template = await readAgentTemplateById(agentTemplateId);
  if (!template?.packageName) return null;
  const { readInstalledExtensionsByPackageName } = await import("./canonical-store");
  const { isWorkspaceAnchoredRow } = await import("./canonical-types");
  const forWorkspace = place.level === "workspace" || place.level === "admin";
  const row = (await readInstalledExtensionsByPackageName(template.packageName)).find(
    (r) =>
      (r.status === "active" || r.status === "locked") &&
      r.isDefault !== false &&
      (forWorkspace
        ? isWorkspaceAnchoredRow(r)
        : r.organizationId !== null && r.organizationId === template.orgId),
  );
  if (!row) return null;
  const { recordExtensionInstalledFor } = await import("./lifecycle-primitive");
  await recordExtensionInstalledFor(row.id, place, {
    actor: { source: "ui" },
    reason: "the place chosen at the install",
  });
  return row;
}

/**
 * The place a "Reinstall latest" has to carry over (cinatra#7661): it can delete
 * the install record and the template and write both again. The place on the
 * record at this anchor, else a team or project the install wrote on the template.
 */
export async function readAgentPlaceForReinstall(
  packageName: string,
  anchor: InstallRowOwnership | null,
): Promise<InstalledForPlace | null> {
  const { readInstalledExtensionsByPackageName } = await import("./canonical-store");
  const { sameRowAnchor } = await import("./canonical-types");
  const row = (await readInstalledExtensionsByPackageName(packageName)).find(
    (r) => anchor !== null && r.isDefault !== false && sameRowAnchor(r, anchor),
  );
  if (row?.installedFor) return row.installedFor;
  const { readAgentTemplateByPackageName } = await import("@cinatra-ai/agents/store");
  const template = await readAgentTemplateByPackageName(packageName);
  return (template?.ownerLevel === "team" || template?.ownerLevel === "project") && template.ownerId
    ? { level: template.ownerLevel, id: template.ownerId }
    : null;
}

/**
 * Set install-time access for an extension. The sanctioned write path for the
 * connector / artifact / workflow kinds; a thin convenience for the others
 * (whose existing install flows pass an explicit policy). Best-effort legacy
 * projection hooks fire after the canonical write so kind-specific readers
 * stay in sync — hook failures are logged, never thrown (the canonical write
 * is authoritative).
 *
 * The supplied policy is zod-validated BEFORE any write (a malformed visibility
 * string would otherwise persist and be denied at read time — defense in
 * depth). The canonical writes (access policy + installer pointer + seed
 * co-owners) run in ONE transaction via writeExtensionInstallAccessAtomic, so a
 * mid-write failure leaves NO partially-configured access. Legacy projection
 * hooks (afterPolicyWrite / afterInstallerSet / afterCoOwnerAdd) run AFTER the
 * atomic canonical write and are best-effort (logged, never thrown) — they are
 * compatibility mirrors, not part of the authoritative unit, and are no-ops for
 * the connector/artifact/workflow kinds.
 */
export async function setExtensionInstallAccess(
  input: ExtensionInstallAccessInput,
): Promise<void> {
  const requested =
    input.policy ??
    (input.kind === "connector"
      ? // cinatra#955: the connector default derives from the package's OWN
        // cinatra/config.json declaration (cached on the canonical row by the
        // install pipeline / boot registration before access setup runs).
        await connectorInstallPolicyFromDeclaration(input.resourceId)
      : defaultAccessPolicyForKind(input.kind));
  // Validate up front — reject a malformed policy rather than persisting an
  // unknown visibility value that enforceExtensionAccess would later deny.
  const { AgentAuthPolicySchema } = await import("@cinatra-ai/agents/auth-policy");
  const policy = AgentAuthPolicySchema.parse(requested);

  let placeBefore: InstalledExtension | null = null;
  if (input.kind === "agent_template" && input.installedFor) {
    // Before the access: an agent whose place is not kept stays at its restrictive default.
    placeBefore = await recordAgentInstalledFor(input.resourceId, input.installedFor);
    if (!placeBefore) throw new Error("[install-access-contract] the install record of this agent was not found.");
  }

  const grantedBy = input.grantedBy ?? input.installedByUserId;
  const coOwners = (input.coOwnerUserIds ?? [])
    .filter((userId) => userId && userId !== input.installedByUserId)
    .map((userId) => ({ userId, grantedBy: grantedBy ?? userId }));

  // Atomic canonical write — policy + installer + co-owners in one transaction.
  try {
    await writeExtensionInstallAccessAtomic({
      resourceKind: input.kind,
      resourceId: input.resourceId,
      policy,
      installedByUserId: input.installedByUserId,
      coOwners,
    });
  } catch (err) {
    // The previous access still applies, so the previous place does too.
    if (placeBefore?.installedFor) {
      await recordAgentInstalledFor(input.resourceId, placeBefore.installedFor).catch(() => null);
    }
    throw err;
  }

  // Best-effort legacy projections (lazy-import the hook chain so callers
  // needing only defaultAccessPolicyForKind don't pull skill/agent store deps).
  const { getExtensionKindHooks } = await import("./permissions-kind-hooks");
  const hooks = await getExtensionKindHooks(input.kind);
  const warn = (which: string, err: unknown) =>
    // eslint-disable-next-line no-console
    console.warn(
      `[install-access-contract] ${which} hook failed for ${input.kind}:${input.resourceId}:`,
      err instanceof Error ? err.message : String(err),
    );
  if (hooks.afterPolicyWrite) {
    try {
      await hooks.afterPolicyWrite(input.resourceId, policy);
    } catch (err) {
      warn("afterPolicyWrite", err);
    }
  }
  if (hooks.afterInstallerSet) {
    try {
      await hooks.afterInstallerSet(input.resourceId, input.installedByUserId);
    } catch (err) {
      warn("afterInstallerSet", err);
    }
  }
  for (const co of coOwners) {
    if (hooks.afterCoOwnerAdd) {
      try {
        await hooks.afterCoOwnerAdd(input.resourceId, co.userId, co.grantedBy);
      } catch (err) {
        warn("afterCoOwnerAdd", err);
      }
    }
  }
}

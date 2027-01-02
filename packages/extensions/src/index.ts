import "server-only";

// Types live in @cinatra-ai/extension-types (dep-inversion package).
// Re-exported here for backward compat so existing consumers do not break.
export type {
  PackageRef,
  ValidationResult,
  Actor,
  ExtensionTypeHandler,
} from "@cinatra-ai/extension-types";

import type {
  ExtensionTypeHandler,
  PackageRef,
  ValidationResult,
  Actor,
} from "@cinatra-ai/extension-types";

// cinatra#3204 D2 — the EXPLICIT source discriminant (the dependency-inversion
// leaf owns the one grammar; see resolveRefSourceRoad below).
import { isSuppliedPackageProvenance } from "@cinatra-ai/extension-types";

// ---------------------------------------------------------------------------
// DanglingReferences type (re-exported from audit-log)
// ---------------------------------------------------------------------------
export type { DanglingReferences } from "./audit-log";
import type { DanglingReferences } from "./audit-log";
// TYPE-ONLY (erased at compile): the hook module itself stays behind the same
// dynamic import it always had, so nothing about the load graph changes.
import type { ExtensionDataTeardownContext } from "./data-teardown-hook";
import type { InstalledExtension } from "./canonical-types";
// cinatra#2696: the planned row anchor an install writes at (PURE module — the
// dispatcher-side half of S1's target→ownership contract).
import { isWorkspaceRowAnchor, resolveInstallRowAnchor } from "./canonical-types";
import type { InstallRowOwnership } from "./canonical-types";
// cinatra#2698 (S4): the operator's explicit row choice, threaded from the
// lifecycle actions into every row-targeting op. TYPE-ONLY — the resolver module
// itself stays behind its existing dynamic imports.
import type { LifecycleRowSelector } from "./lifecycle-target-resolver";
import { assertNobodyOnlySignsInThrough } from "./sign-in-use";
import { isNonFinalizedLiveRow, isNonFinalizedLiveRowAware } from "./non-finalized-row";
import { defaultRowsForInstall, rowsAtInstallPlace, workspaceDefaultRows } from "./static-bundle-anchor";

// ---------------------------------------------------------------------------
// ActiveDependentError: thrown when an active dependent
// blocks a hard-delete uninstall. The message is user-facing copy (matches
// UI-SPEC §dependency-blocking error copy).
// ---------------------------------------------------------------------------
export class ActiveDependentError extends Error {
  constructor(public readonly dependentName: string) {
    super(
      `Cannot uninstall — ${dependentName} requires this extension. Uninstall ${dependentName} first.`,
    );
    this.name = "ActiveDependentError";
  }
}

// ---------------------------------------------------------------------------
// ExpectedInstalledVersionMismatchError: an update carrying an
// `expectedInstalledVersion` compare-and-set precondition found the live
// installed version had already moved off that value at the mutation boundary
// (inside the per-package install lock). Thrown BEFORE any mutation, so the
// refused update never double-applies over the concurrent winner. Its stable
// `code` lets a caller (the auto-update loop) classify the benign lost-race as
// a clean skip instead of a failure. See `runHostInstallLocked`'s CAS gate.
// ---------------------------------------------------------------------------
export class ExpectedInstalledVersionMismatchError extends Error {
  readonly code = "EXPECTED_VERSION_MISMATCH" as const;
  constructor(
    public readonly packageName: string,
    public readonly expectedVersion: string,
    public readonly actualVersion: string | null,
  ) {
    super(
      `expected-version CAS refused the update of ${packageName}: expected the installed ` +
        `version to be ${expectedVersion} but it is ${actualVersion ?? "(no single live row)"} ` +
        `at the mutation boundary — a concurrent update won; not applying the stale target.`,
    );
    this.name = "ExpectedInstalledVersionMismatchError";
  }
}

/**
 * FAIL-CLOSED resolver for the expected-version CAS: given ALL canonical rows
 * for a package and the actor's scope, return the SINGLE live installed version
 * at that scope, or `null` when the precondition cannot be proven (zero or more
 * than one live row at the scope — a CAS against `null` always refuses). Pure +
 * exported for direct testing. A `locked` row still counts as live/updatable
 * (aligned with the LIVE set elsewhere). The version is read from the canonical
 * `version` field, falling back to the source's own version.
 */
export function resolveLiveInstalledVersionForCas(
  // `source` is `unknown` so a full `InstalledExtension` (whose `source` is the
  // ExtensionSource union) is assignable directly; the version is read
  // structurally below. `version` is the canonical derived field.
  rows: {
    organizationId: string | null;
    ownerLevel?: string;
    status: string;
    version?: string;
    source?: unknown;
  }[],
  scope: string | null,
  /** cinatra#2698: the target row's anchor TIER. Omitted → the pre-S4 scope-only
   *  match (every existing caller and every org-anchored install: an org scope
   *  carries one tier). Supplied → the org-NULL scope is disambiguated, so a
   *  workspace row's CAS is never proven against a bundled platform anchor
   *  sitting at the same scope (and vice versa). */
  ownerLevel?: string,
): string | null {
  const live = rows.filter(
    (r) =>
      (r.organizationId ?? null) === scope &&
      (ownerLevel === undefined || r.ownerLevel === undefined || r.ownerLevel === ownerLevel) &&
      (r.status === "active" || r.status === "locked"),
  );
  if (live.length !== 1) return null; // 0 or >1 → cannot prove → fail closed
  const r = live[0]!;
  return r.version ?? (r.source as { version?: string } | null | undefined)?.version ?? null;
}

// ---------------------------------------------------------------------------
// extensionHasBeenUsed predicate
// Returns true when the extension's agent template has one or more agent_runs.
// Lives at the dispatcher layer (never inside handlers) per architecture spec.
// Dynamic import avoids circular dep: @cinatra-ai/agents -> @cinatra-ai/extensions.
// ---------------------------------------------------------------------------
export async function extensionHasBeenUsed(ref: PackageRef): Promise<boolean> {
  const { readAgentTemplateByPackageName, countRunsForTemplate } = await import("@cinatra-ai/agents");
  const template = await readAgentTemplateByPackageName(ref.packageName);
  if (!template) return false;
  return (await countRunsForTemplate(template.id)) > 0;
}

// Batch variant: single SQL join replaces N per-row round-trips.
// Dynamic import preserves the same circular-dep avoidance as extensionHasBeenUsed.
export async function extensionHasBeenUsedBatch(
  packageNames: string[],
): Promise<Set<string>> {
  if (packageNames.length === 0) return new Set();
  const { countRunsForTemplates } = await import("@cinatra-ai/agents");
  const counts = await countRunsForTemplates(packageNames);
  return new Set([...counts.entries()].filter(([, n]) => n > 0).map(([name]) => name));
}

// ---------------------------------------------------------------------------
// checkDependents (module-private)
// Reads all agent_templates that depend on ref.packageName.
// - Active dep → throws ActiveDependentError (hard block)
// - Archived dep only → returns { archivedDependentExists: true } (forces archive)
// - No deps → returns { archivedDependentExists: false } (permits hard-delete)
// ---------------------------------------------------------------------------
type DependentCascade = { archivedDependentExists: boolean };

async function checkDependents(ref: PackageRef): Promise<DependentCascade> {
  const { readAgentTemplatesDependingOn } = await import("@cinatra-ai/agents");
  const dependents = await readAgentTemplatesDependingOn(ref.packageName);
  if (dependents.length === 0) return { archivedDependentExists: false };

  // Resolve each dependent's status from the canonical manifest. An absent
  // canonical row defaults to "active" (fail-safe — over-block a destructive
  // uninstall rather than risk dropping a live dependent).
  const { readEffectiveStatusByPackageNames } = await import("./canonical-store");
  const depNames = dependents
    .map((d) => d.packageName)
    .filter((n): n is string => typeof n === "string" && n.length > 0);
  const statusMap = await readEffectiveStatusByPackageNames(depNames);
  const effective = (d: { packageName?: string | null }): "active" | "archived" =>
    (d.packageName ? statusMap.get(d.packageName) : undefined) ?? "active";

  const activeDep = dependents.find((d) => effective(d) === "active");
  if (activeDep) {
    throw new ActiveDependentError(
      activeDep.name ?? activeDep.packageName ?? "an active extension",
    );
  }
  const archivedDep = dependents.find((d) => effective(d) === "archived");
  return { archivedDependentExists: archivedDep !== undefined };
}

// ---------------------------------------------------------------------------
// Locked-row dispatcher guard.
//
// `assertNoLockedCanonicalRow` is a kind-agnostic pre-flight check invoked
// from every destructive entry point on the dispatcher (archive/uninstall/
// forceDelete). It refuses the op when ANY installed_extension row for the
// package name is currently `locked`. Per-org callers that hold an identity
// SHOULD call `enforceCanonicalManifest` directly for the richer structured
// error; this is the safety net for callers that don't.
// ---------------------------------------------------------------------------
export async function assertNoLockedCanonicalRow(
  packageName: string,
  op: "archive" | "uninstall" | "force_delete" | "purge" | "registry_remove",
): Promise<void> {
  // System extensions: the canonical, typed refusal (cinatra#1036). Delegated to
  // the single membership choke-point so EVERY removal surface — this dispatcher
  // backstop and the user-facing actions — throws the SAME message. Runs BEFORE
  // the canonical-store read, so a system package is refused regardless of the
  // store's reachability or the row's current status (fail-closed: the inventory
  // is read fail-loud at module load). This is the safety net for callers that
  // reach the primitive directly (MCP / CLI / install-batch compensation); the
  // user-facing actions gate the same intent up front.
  const { assertCanRemoveExtension } = await import("./system-extension-inventory");
  assertCanRemoveExtension(packageName, op);
  // DECLARATION-DRIVEN protection (cinatra#1927): an extension whose OWN
  // `cinatra/config.json` declares `protected: true` refuses every destructive
  // op here — the GENERIC pipeline's kind-agnostic choke-point, so a forged
  // request that reaches the dispatcher directly (MCP / CLI / a hand-crafted
  // server-action POST) is refused exactly like the UI path. Runs alongside the
  // host-declared system-extension refusal above and BEFORE the canonical-store
  // read: protection is a property of the shipped package, not of the row, so it
  // holds even when the manifest row is unreadable. Core names NO package —
  // the package declares, the host enforces.
  const { assertExtensionNotProtected } = await import("./protected-extension");
  await assertExtensionNotProtected(packageName, op);
  const { readInstalledExtensionsByPackageName } = await import("./canonical-store");
  let rows: Awaited<ReturnType<typeof readInstalledExtensionsByPackageName>> | null = null;
  try {
    rows = await readInstalledExtensionsByPackageName(packageName);
  } catch {
    // Canonical store not reachable (e.g. canonical table not yet provisioned
    // for this schema). A system package was already refused above; a non-system
    // package with no readable manifest row takes the legacy path (nothing to
    // enforce).
    return;
  }
  // Non-system locked rows (e.g. a required-in-prod lock) are refused too.
  const locked = rows.find((r) => r.status === "locked");
  if (locked) {
    const requiredInProd = locked.requiredInProd ?? false;
    throw new Error(
      `Cannot ${op} ${packageName} — extension is locked${requiredInProd ? " (required-in-prod)" : ""}. Update is permitted; archive/uninstall is not.`,
    );
  }
}

// ---------------------------------------------------------------------------
// Canonical manifest transition (P5, cinatra#1130) — ROW-SCOPED.
//
// The old identity-agnostic `syncCanonicalManifestTransition(packageName, ...)`
// looped EVERY canonical row for the package (all orgs + the platform NULL-org
// row). That was the keystone cross-org destructive-auth hole once standing
// widened past platform-admin: one org admin's call fanned out over every org's
// row. The fan-out is RETIRED. Two replacements:
//   - `syncCanonicalRowTransition` transitions EXACTLY the resolved row (the
//     org-admin parity ops: archive / restore-as-activate / soft-uninstall, and
//     a platform admin's row-scoped archive/restore);
//   - `syncCanonicalPackageGlobalTransition` is the EXPLICIT, platform-admin-
//     ONLY, per-row-audited canonical cleanup for a package-GLOBAL destruction
//     (hard-delete uninstall / force_delete), whose handler + data-teardown
//     delete by package name across orgs — so no sibling org row is left active
//     pointing at a now-deleted package backing. It is NOT the retired fan-out:
//     it is only ever reached AFTER an `isPlatformAdminActor` gate.
// ---------------------------------------------------------------------------
// NON-best-effort transition. The canonical manifest is the only status store,
// so a failed canonical write must surface (no swallow). The durable per-
// transition audit is best-effort (a reversible op is never aborted by a
// transient audit-write error). assertNoLockedCanonicalRow already ran upstream
// for destructive ops, so a LOCKED_REJECTS_OP here would be a genuine invariant
// violation worth raising.
async function syncCanonicalRowTransition(
  row: InstalledExtension,
  op: "archive" | "activate" | "uninstall",
  actor: Actor,
): Promise<void> {
  const { transitionExtensionLifecycle } = await import("./lifecycle-primitive");
  const { lifecycleTransitionLabel, resolvedRowIdentity } = await import(
    "./lifecycle-target-resolver"
  );
  const label = lifecycleTransitionLabel(actor, op, row);
  await transitionExtensionLifecycle(row.id, op, {
    actor: { source: actor.source ?? "dispatcher", userId: actor.userId },
    reason: label,
  });
  // One durable audit row per resolved-row transition: standing-verified actor
  // + resolved-row identity (so an org-A admin audit row can be proven to never
  // carry an org-B / NULL-org row id).
  const { writeExtensionLifecycleTransitionAudit } = await import("./audit-log");
  await writeExtensionLifecycleTransitionAudit({
    actor,
    operation: op,
    packageRef: {
      registryUrl: "",
      packageName: row.packageName,
      version: (row.source as { version?: string } | null)?.version ?? undefined,
    },
    resolvedRow: resolvedRowIdentity(row),
    standingReason: label,
  });
}

// ---------------------------------------------------------------------------
// PLATFORM-SCOPE artifact lifecycle refusal (OWNER RULING 2026-07-22, groganz —
// resolves the deferred platform legs of cinatra#1454 / cinatra#1837).
//
// A platform-wide (NULL-org) archive of a `kind:"artifact"` extension REFUSES —
// fail-closed — while ANY organization still has the extension installed. The
// platform-scope claim archival is a package-GLOBAL, cross-org sweep (the
// "platform" claim scope applies NO org filter, unlike the scope-exact
// "org:<id>" path), so archiving it while an org still runs it would wipe that
// org's live assertions. The refusal hands the administrator the migration list
// — the organizations, id + name where resolvable — and each org archives its
// own org-scoped install first. Once NO org install remains, the cross-org sweep
// has nothing coexisting to wipe and the archive proceeds at platform scope.
// Restore is symmetric with the ruled archive (the SAME org-install refusal,
// then the platform-scope reactivation).
//
// "Installed" = an org-scoped canonical row in the LIVE set (`active`|`locked`);
// an `archived` org row is a migrated-off org and never blocks.
//
// LOCKED sub-state asymmetry (honest): a `locked` org row is in the LIVE set and
// SHOULD be named, but on the ARCHIVE path the package-wide locked-row guard
// (`assertNoLockedCanonicalRow`, cinatra#1130) runs BEFORE this enumeration and
// refuses first with its own fail-closed error — so the structured migration list
// here covers the `active` installs (the common case) and a locked org surfaces
// via that guard instead. RESTORE has no locked-row guard, so a locked org row
// reaches this enumeration and IS named. Both paths refuse (fail-closed); only
// which refusal message surfaces differs. Narrowing the set to `active` would be
// LESS safe (a genuinely-installed locked org would stop blocking), so `locked`
// stays in the set.
//
// TOCTOU (honest scope): archive/restore hold the per-package install lifecycle
// lock (cinatra#1837 R4a) — the SAME lock every org install/update/archive takes,
// re-entrant via AsyncLocalStorage — so no org row can be created between this
// enumeration and the platform commit; the read is consistent with the transition
// it gates. The lock covers every server on the database (an advisory lock);
// the refusal stays fail-closed for the overwhelmingly-common single-writer admin
// action, matching the guarantee the shipped org-scoped R3/R4 path already relies
// on.
// ---------------------------------------------------------------------------

/** Structured refusal of a platform-scope artifact archive/restore while orgs
 *  still have the extension installed. The stable `code` lets a caller (UI action
 *  / MCP handler) classify the refusal; `organizations` is the migration list. */
export class PlatformArtifactLifecycleOrgInstallsError extends Error {
  readonly code = "PLATFORM_ARTIFACT_ORG_INSTALLS_PRESENT" as const;
  constructor(
    public readonly packageName: string,
    public readonly operation: "archive" | "restore",
    public readonly organizations: ReadonlyArray<{ id: string; name?: string }>,
  ) {
    super(
      `Cannot ${operation} "${packageName}" at platform scope — ` +
        `${organizations.length} organization(s) still have it installed: ` +
        `${organizations
          .map((o) => (o.name ? `${o.name} (${o.id})` : o.id))
          .join(", ")}. Each must archive its org-scoped install first.`,
    );
    this.name = "PlatformArtifactLifecycleOrgInstallsError";
  }
}

/**
 * PURE: the distinct org ids that still have the package INSTALLED (an org-scoped
 * `active`|`locked` canonical row), sorted for a deterministic refusal list. A
 * null/empty organizationId is the platform row (never an org install); an
 * `archived` org row is a migrated-off org and never blocks. Exported so the
 * enumeration decision can be pinned directly, without a store.
 */
export function enumerateOrgScopedInstallsBlockingPlatformArchive(
  rows: ReadonlyArray<{ organizationId: string | null; status: string }>,
): string[] {
  const blocking = new Set<string>();
  for (const r of rows) {
    if (!r.organizationId) continue; // platform / null / empty — not an org install
    if (r.status !== "active" && r.status !== "locked") continue; // installed = LIVE set
    blocking.add(r.organizationId);
  }
  return [...blocking].sort();
}

/**
 * Enumerate the org-scoped installs of the package (the REAL canonical store) and
 * REFUSE the platform-scope `operation` while any remain — the fail-closed owner
 * ruling. Runs inside the archive/restore install lock, so the enumeration is
 * consistent with the platform commit (see the header note). Org names are enriched
 * best-effort via the host
 * resolver; an unresolved name falls back to id-only.
 */
async function assertNoOrgScopedInstallsBlockPlatformArtifactLifecycle(
  ref: PackageRef,
  operation: "archive" | "restore",
): Promise<void> {
  const { readInstalledExtensionsByPackageName } = await import("./canonical-store");
  const rows = await readInstalledExtensionsByPackageName(ref.packageName);
  // FAIL-CLOSED on a live MALFORMED SIBLING row (empty-string org id). The pure
  // enumeration below treats "" as "not an org install" and SKIPS it — but a live
  // "" row is neither a platform install (null) nor a scope-exact org install, and
  // the cross-org "platform" sweep cannot safely reason about it. `assertWellFormed
  // LifecycleOrgId` only guards the RESOLVED target row, so a valid NULL-org target
  // with a live "" SIBLING would otherwise slip the gate and permit an ungated
  // sweep. Refuse over the whole set here.
  const malformed = rows.filter(
    (r) => r.organizationId === "" && (r.status === "active" || r.status === "locked"),
  );
  if (malformed.length > 0) {
    throw new Error(
      `[artifact-claim-lifecycle] cannot ${operation} "${ref.packageName}" at platform scope — ` +
        `${malformed.length} live canonical row(s) carry a malformed empty organizationId ` +
        `(${malformed.map((r) => r.id).join(", ")}). Refusing rather than running an ungated ` +
        `cross-org platform sweep past a malformed live install.`,
    );
  }
  const blockingOrgIds = enumerateOrgScopedInstallsBlockingPlatformArchive(rows);
  if (blockingOrgIds.length === 0) return;
  const { resolveExtensionArchiveOrgNames } = await import("./artifact-claim-lifecycle-hook");
  const names = await resolveExtensionArchiveOrgNames(blockingOrgIds);
  throw new PlatformArtifactLifecycleOrgInstallsError(
    ref.packageName,
    operation,
    blockingOrgIds.map((id) => {
      const name = names.get(id);
      return name ? { id, name } : { id };
    }),
  );
}

// FAIL-CLOSED artifact CLAIM-ARCHIVAL fire for a committed archive of a
// `kind:"artifact"` extension (cinatra#1454). A no-op for every other kind. Ties
// the archive/uninstall dispatch to the durable claim lifecycle: retire the
// extension's `objectTypes` claims + archive its eligible governed rows via the
// host-injected `fireExtensionArtifactClaimArchival` seam. Fired BEFORE the
// durable row transition commits, and NON-swallowing — so a hook failure (or an
// unwired host, which is itself a fail-closed error) aborts the whole
// archive/uninstall rather than leaving the extension archived while its type
// claims / governed rows stay live ("reports, never silently drops").
//
// SCOPE: the "org:<id>" path archives EXACTLY that org's assertions
// (`scopeOrgFilter` → org_id = $2). The PLATFORM (NULL-org) path is the cross-org
// "platform" sweep — gated by the OWNER-RULING refusal above: it fires only once
// no organization still has the extension installed (else the whole archive is
// refused with the migration list). The package-GLOBAL destructive paths
// (platform-admin hard-delete, forceDelete, purge) use the separate ALL-SCOPES
// retirement primitive (remainder R2) and are not wired here.
/**
 * FAIL-CLOSED guard against a MIS-DISPATCHED artifact row. A `kind:"artifact"`
 * canonical row MUST be processed under the artifact typeId. The typeId is
 * resolved separately from the row (`resolveExtensionTypeId` → `deriveTypeId`,
 * which floors an UNRESOLVED kind to "agent" when both registry reads fail), so a
 * registry-read outage can mis-derive an artifact package's typeId to "agent".
 * Were that to reach here, the `typeId !== "artifact"` early-return below would
 * silently skip BOTH the artifact claim gate AND the platform org-install refusal
 * — archiving/restoring the artifact at platform scope with NO gate and NO
 * cross-org protection (the exact harm the owner ruling 2026-07-22 (groganz)
 * prevents). Refuse loudly instead. Fires before the durable transition, so the
 * whole op aborts. (Only the dangerous direction — an artifact row under a
 * non-artifact typeId — is guarded; a non-artifact row keeps its no-op path.)
 */
function assertArtifactDispatchConsistent(
  typeId: string,
  row: InstalledExtension,
  gate: "archival" | "reactivation",
): void {
  if (row.kind === "artifact" && typeId !== "artifact") {
    throw new Error(
      `[artifact-claim-${gate}] canonical row ${row.id} ("${row.packageName}") is kind:"artifact" ` +
        `but was dispatched under typeId="${typeId}" — refusing. The artifact claim ${gate} gate and ` +
        `the platform org-install refusal would be silently skipped (live claims / an ungated cross-org ` +
        `platform sweep). This is a typeId-resolution bug at the call site, not a valid no-op.`,
    );
  }
}

/**
 * FAIL-CLOSED guard against a MALFORMED empty-string organizationId. A canonical
 * row is either a genuine PLATFORM install (`organizationId === null`) or a
 * scope-exact ORG install (a non-empty id). An empty string is NEITHER: the
 * pre-hardening `!row.organizationId` test conflated `""` with `null` and would
 * run the cross-org "platform" sweep off a malformed row (the wiring's own
 * `=== ""` refusal is bypassed because the dispatcher passes `null`, not `""`).
 * Refuse — symmetric across archive + restore, consistent with the wiring guard.
 */
function assertWellFormedLifecycleOrgId(
  row: InstalledExtension,
  ref: PackageRef,
  operation: "archive" | "restore",
): void {
  if (row.organizationId === "") {
    throw new Error(
      `[artifact-claim-lifecycle] cannot ${operation} "${ref.packageName}" — canonical row ${row.id} ` +
        `has a malformed empty organizationId (neither a platform install (null) nor a scope-exact org ` +
        `install). Refusing rather than running an ungated cross-org platform sweep off a malformed row.`,
    );
  }
}

async function fireArtifactClaimArchivalForRow(
  typeId: string,
  row: InstalledExtension,
  ref: PackageRef,
  actor: Actor,
): Promise<void> {
  assertArtifactDispatchConsistent(typeId, row, "archival");
  if (typeId !== "artifact") return;
  assertWellFormedLifecycleOrgId(row, ref, "archive");
  // `organizationId === null` is the genuine PLATFORM row (the cross-org sweep,
  // gated by the ruling); a non-empty id is the scope-exact org path. The
  // malformed `""` case is already refused above.
  if (row.organizationId == null) {
    // OWNER RULING 2026-07-22 (groganz): refuse the platform archive while any org
    // still has it installed; else proceed with the platform-scope archival.
    await assertNoOrgScopedInstallsBlockPlatformArtifactLifecycle(ref, "archive");
    await firePlatformOrOrgArtifactClaimArchival(row, ref, actor, null);
    return;
  }
  await firePlatformOrOrgArtifactClaimArchival(row, ref, actor, row.organizationId);
}

async function firePlatformOrOrgArtifactClaimArchival(
  row: InstalledExtension,
  ref: PackageRef,
  actor: Actor,
  organizationId: string | null,
): Promise<void> {
  const { fireExtensionArtifactClaimArchival } = await import("./artifact-claim-lifecycle-hook");
  await fireExtensionArtifactClaimArchival({
    packageName: ref.packageName,
    organizationId,
    // Provenance precedence mirrors the install anchor: the pipeline rewrites
    // `source.version` on the row (the trusted identity), while the separate
    // `version` column can lag — so prefer `source.version`, then the column,
    // then the version-less floor.
    extensionVersion:
      (row.source as { version?: string } | null)?.version ?? row.version ?? "0.0.0",
    installId: row.id,
    ...(actor.userId !== undefined ? { actorPrincipalId: actor.userId } : {}),
  });
}

// FAIL-CLOSED artifact CLAIM-REACTIVATION fire for a committed restore of a
// `kind:"artifact"` extension — the MIRROR of `fireArtifactClaimArchivalForRow`.
// A no-op for every other kind. The ORG-SCOPED path (cinatra#1837 R3) is the
// shipped substrate and is UNTOUCHED here. The PLATFORM (NULL-org) path is
// symmetric with the ruled archive: the SAME org-install refusal, then the
// platform-scope reactivation. Fired BEFORE the durable `activate` transition,
// non-swallowing, so a failed reactivation (or the ruled refusal) aborts the
// whole restore (the row stays archived) rather than marking it active with dead
// claims.
async function fireArtifactClaimReactivationForRow(
  typeId: string,
  row: InstalledExtension,
  ref: PackageRef,
  actor: Actor,
): Promise<void> {
  assertArtifactDispatchConsistent(typeId, row, "reactivation");
  if (typeId !== "artifact") return;
  assertWellFormedLifecycleOrgId(row, ref, "restore");
  if (row.organizationId == null) {
    // OWNER RULING 2026-07-22 (groganz): restore is symmetric with the ruled
    // archive — refuse while any org still has it installed; else proceed with
    // the platform-scope reactivation.
    await assertNoOrgScopedInstallsBlockPlatformArtifactLifecycle(ref, "restore");
    await firePlatformOrOrgArtifactClaimReactivation(row, ref, actor, null);
    return;
  }
  await firePlatformOrOrgArtifactClaimReactivation(row, ref, actor, row.organizationId);
}

async function firePlatformOrOrgArtifactClaimReactivation(
  row: InstalledExtension,
  ref: PackageRef,
  actor: Actor,
  organizationId: string | null,
): Promise<void> {
  const { fireExtensionArtifactClaimReactivation } = await import(
    "./artifact-claim-lifecycle-hook"
  );
  await fireExtensionArtifactClaimReactivation({
    packageName: ref.packageName,
    organizationId,
    extensionVersion:
      (row.source as { version?: string } | null)?.version ?? row.version ?? "0.0.0",
    installId: row.id,
    ...(actor.userId !== undefined ? { actorPrincipalId: actor.userId } : {}),
  });
}

// FAIL-CLOSED ALL-SCOPES artifact claim-archival fire for a package-GLOBAL
// destruction (hard-delete / forceDelete) of a `kind:"artifact"` extension
// (cinatra#1837 R2). A no-op for every other kind. Fired BEFORE the destructive
// backing removal, non-swallowing, so an incomplete retirement aborts the destroy
// (no orphaned live claim). Retires across every ORG scope; the platform leg is
// diagnosed + deferred (R1) inside the host primitive.
async function fireArtifactClaimArchivalAllScopesForPackage(
  typeId: string,
  ref: PackageRef,
  actor: Actor,
): Promise<void> {
  if (typeId !== "artifact") return;
  const { fireExtensionArtifactClaimArchivalAllScopes } = await import(
    "./artifact-claim-lifecycle-hook"
  );
  await fireExtensionArtifactClaimArchivalAllScopes({
    packageName: ref.packageName,
    extensionVersion: ref.version ?? "0.0.0",
    ...(actor.userId !== undefined ? { actorPrincipalId: actor.userId } : {}),
  });
}

// PLATFORM-ADMIN-ONLY explicit per-row canonical cleanup for a package-GLOBAL
// destruction. Reached ONLY behind an `isPlatformAdminActor` gate (org admins
// are routed to the soft/archive path / refused before this). Transitions EVERY
// canonical row for the package so nothing is left dangling once the package
// backing (agent template / skill package / data rows) is globally deleted.
async function syncCanonicalPackageGlobalTransition(
  packageName: string,
  op: "uninstall" | "force_delete",
  actor: Actor,
): Promise<void> {
  const { readInstalledExtensionsByPackageName } = await import("./canonical-store");
  const { transitionExtensionLifecycle } = await import("./lifecycle-primitive");
  const rows = await readInstalledExtensionsByPackageName(packageName);
  if (rows.length === 0) {
    // Data-quality signal: a legacy template without a backfilled row does not
    // hard-fail the (already committed) package-global destruction.
    // eslint-disable-next-line no-console
    console.warn(
      `[extensions] syncCanonicalPackageGlobalTransition('${packageName}', '${op}') — no canonical installed_extension row to ${op}.`,
    );
    return;
  }
  for (const row of rows) {
    const scope =
      row.organizationId == null ? "platform (NULL-org)" : `org ${row.organizationId}`;
    await transitionExtensionLifecycle(row.id, op, {
      actor: { source: actor.source ?? "dispatcher", userId: actor.userId },
      reason: `platform_admin ${op} (package-global) of ${scope} row ${row.id}`,
    });
  }
}

// Dependency-closure gate at the dispatcher.
// Refuses archive/uninstall when an ACTIVE canonical dependent requires the
// target. Resilient mid-migration (skips when the store is unreachable).
async function assertCanonicalArchiveClosure(packageName: string): Promise<void> {
  let allRows: Awaited<ReturnType<typeof import("./canonical-store").listInstalledExtensions>>;
  try {
    const { listInstalledExtensions } = await import("./canonical-store");
    allRows = await listInstalledExtensions({});
  } catch {
    // cinatra#1061: FAIL-CLOSED. The canonical store is the authoritative
    // installed-extension status store; if it is unreachable we cannot prove
    // that no ACTIVE dependent requires this package, so a destructive
    // archive/uninstall is REFUSED — not silently permitted, as the retired
    // "closure check is opportunistic" mid-migration allowance did. Aligns with
    // #1036's fail-closed direction for the system set.
    const { ClosureCheckUnavailableError } = await import("./dependency-closure");
    throw new ClosureCheckUnavailableError(packageName);
  }
  if (!allRows.some((r) => r.packageName === packageName)) return;
  const { assertArchivePackageDoesNotBreakClosure } = await import("./dependency-closure");
  // PACKAGE-LEVEL gate (cinatra#1040 S2): this dispatcher archives by package
  // name (the exact actor-scoped row is resolved later), so EVERY row of the
  // package is gated — the per-row resolved-edge narrowing must not let a
  // dependent pinned to a sibling row slip through an arbitrary first row.
  // Throws DependencyClosureError naming the blocking dependents; let it
  // propagate as the structured refusal.
  assertArchivePackageDoesNotBreakClosure(packageName, allRows);
}

// Dependency-closure gate at the dispatcher for RESTORE.
// A restore re-activates an EXISTING canonical row whose `.dependencies` are
// already materialized (unlike a fresh dispatcher install, whose row starts
// with dependencies:[]), so a FORWARD closure check is meaningful: refuse the
// restore when the restored extension's REQUIRED deps are archived/missing.
// Mirrors assertCanonicalArchiveClosure — same opportunistic try/catch (skips
// when the manifest store is unreachable mid-migration).
async function assertCanonicalRestoreClosure(packageName: string): Promise<void> {
  let allRows: Awaited<ReturnType<typeof import("./canonical-store").listInstalledExtensions>>;
  try {
    const { listInstalledExtensions } = await import("./canonical-store");
    allRows = await listInstalledExtensions({});
  } catch {
    return; // manifest unreachable — closure check is opportunistic
  }
  // Restore re-activates the ARCHIVED rows for this package (a package may have
  // multiple canonical rows across org scopes). Validate the forward closure of
  // EACH row that will be re-activated — not just the first match — so we neither
  // miss a broken archived row nor block a valid restore because of an unrelated
  // same-package row.
  const targets = allRows.filter(
    (r) => r.packageName === packageName && r.status === "archived",
  );
  if (targets.length === 0) return; // nothing being re-activated
  // Each restored row's deps resolve through the SCOPE-AWARE lookup (own org
  // row, then platform row — a foreign org's live row never satisfies the
  // edge); an archived/missing dep is NOT "present" and counts as missing.
  const { assertInstallClosure, makeScopedManifestLookup, optionalMissingBehaviorForKind } =
    await import("./dependency-closure");
  // assertInstallClosure throws DependencyClosureError(REQUIRED_MISSING) naming
  // the missing deps for the first broken row; let it propagate as the refusal.
  // Its returned ClosureResult carries the missing OPTIONAL deps — restore
  // never blocks on those, but each is surfaced with the restored row's
  // per-kind optional-missing behavior so the operator knows what the run
  // layer will do about it (the behavior table in dependency-closure.ts).
  for (const target of targets) {
    const result = assertInstallClosure(
      target,
      makeScopedManifestLookup(allRows, target.organizationId),
      allRows,
    );
    if (result.missingOptional.length > 0) {
      const behavior = optionalMissingBehaviorForKind(target.kind);
      // eslint-disable-next-line no-console
      console.warn(
        `[extensions] restore of ${target.packageName} (kind=${target.kind}): optional ` +
          `dependencies missing/archived [${result.missingOptional
            .map((d) => `${d.packageName} (${d.status})`)
            .join(", ")}] — per-kind optional-missing behavior is "${behavior}".`,
      );
    }
  }
}

// The non-finalized-row predicates (`isNonFinalizedLiveRow` /
// `isNonFinalizedLiveRowAware`) + the placeholder-integrity set live in
// `./non-finalized-row` so the canonical lifecycle primitive can self-enforce its
// rollback-only delete contract against the SAME authoritative signal the
// dispatcher uses, without an import cycle.

/** Puts every taken-over archived row back; throws when one of them stays as it is. */
type TakeBack = () => Promise<void>;

type CanonicalInstallEnsure = {
  /** A canonical row now exists and the real-integrity pipeline MUST run for it
   *  (a new install OR a previously-broken non-finalized row being retried). */
  needsPipeline: boolean;
  /** The row id the pipeline targets — present whenever a row was ensured. Used
   *  by the dispatcher to ROLL BACK a never-finalized placeholder row if the
   *  pipeline does not finalize, so nothing is left active-but-non-anchorable. */
  rowId: string | null;
  /** True when THIS call owns the undo of the row: it created the row, retried a
   *  non-finalized one, or took over an archived one. A rollback deletes a created
   *  or retried row and archives a taken-over one again (`takeBack`); it never
   *  deletes a healthy finalized row. */
  ownsRollback: boolean;
  /** Set when this call took over an ARCHIVED row: puts the row back as it was,
   *  archived and with its own source. Runs instead of the deletion. */
  takeBack?: TakeBack;
  /** The live row, as it stood, whose version an uploaded package replaces
   *  (cinatra#5567): a failure puts this version back, never removes the row. */
  replaced?: InstalledExtension;
};

// ---------------------------------------------------------------------------
// WHERE DID THIS PACKAGE COME FROM? (cinatra#3204 D2)
//
// Three answers, and the dispatcher routes on which one it gets:
//
//   "registry"  — a published package. The real-integrity pipeline drives it and
//                 the canonical row records verdaccio provenance.
//   "supplied"  — a package the OPERATOR supplied (a file, or a repository),
//                 carrying the content digest over the delivered tree. The
//                 pipeline drives it too, through the host's supplied entry, and
//                 the canonical row records LOCAL or GITHUB provenance with that
//                 digest. It is never dressed up as a registry row.
//   "handler-owned" — the legacy carve-out: a ref that declares NO provenance and
//                 whose NAME does not look registry-backed. The per-kind handler
//                 resolves and persists it, exactly as before; no canonical row,
//                 no pipeline, no rollback.
//
// The carve-out used to be the ONLY non-registry answer, and it was decided by a
// name-shape guess (`@scope/pkg` or a version present ⇒ registry). That guess
// reads how a package is NAMED, not where it came from, so a scoped package
// supplied as a file — or any supplied ref carrying a version — was classified
// registry-backed and driven down a road it did not come from. `ref.provenance`
// is the discriminator now; the guess survives ONLY for refs that declare
// nothing, where its behaviour is unchanged byte for byte.
// ---------------------------------------------------------------------------
type RefSourceRoad = "registry" | "supplied" | "handler-owned";

/**
 * LEGACY name-shape guess. Consulted ONLY when a ref declares no provenance.
 * Agents / connectors / artifacts are always published, so they classify
 * registry here (scoped name + version) and the carve-out keeps firing only for
 * the github/local skill path it was written for.
 */
function guessRegistryBackedFromName(ref: PackageRef): boolean {
  if (typeof ref.packageName === "string" && ref.packageName.startsWith("@")) return true;
  if (typeof ref.version === "string" && ref.version.length > 0) return true;
  return false;
}

/** The road a ref takes, from DECLARED provenance first and the name only after. */
function resolveRefSourceRoad(ref: PackageRef): RefSourceRoad {
  const declared = ref.provenance;
  if (declared) {
    if (declared.type === "verdaccio") return "registry";
    // A supplied source is only a supplied ROAD when its provenance is complete
    // — the content digest included. Without a checkable digest there is nothing
    // for the supplied entry to verify against, so the ref falls back to the
    // legacy classification rather than entering the pipeline on an unverifiable
    // claim. Fail closed: a malformed declaration never widens anything.
    if (isSuppliedPackageProvenance(declared)) return "supplied";
  }
  return guessRegistryBackedFromName(ref) ? "registry" : "handler-owned";
}

/**
 * The canonical `source` a SUPPLIED ref's row records — honest provenance, with
 * the content digest — or null for every other road (which keeps the registry
 * shape below).
 *
 * `resolvedCommitOrTreeHash` is required by the local source shape and is a
 * REVISION identifier, so it is filled from the snapshot's own revision when the
 * caller had one and otherwise from the content digest: a supplied file that
 * never lived in Git has no revision, and the content digest is the only true
 * thing that can stand there. The two fields never mean the same thing, which is
 * exactly why `contentDigest` exists alongside it.
 */
function suppliedRowSource(ref: PackageRef): InstalledExtension["source"] | null {
  const declared = ref.provenance;
  if (!declared || !isSuppliedPackageProvenance(declared)) return null;
  if (declared.type === "git") {
    return {
      type: "git",
      host: declared.host,
      repo: declared.repo,
      ref: declared.ref,
      resolvedSha: declared.resolvedSha,
      ...(declared.path ? { path: declared.path } : {}),
      contentDigest: declared.contentDigest,
    };
  }
  return {
    type: "local",
    path: declared.path,
    resolvedCommitOrTreeHash: declared.resolvedCommitOrTreeHash ?? declared.contentDigest,
    contentDigest: declared.contentDigest,
  };
}

// ---------------------------------------------------------------------------
// The UPDATE path's anchor (cinatra#2694 / S4 #2698, change 2).
//
// An update never creates an install identity — it rewrites an EXISTING row's
// version in place. So its anchor is the EXISTING row's own tuple, resolved
// through the SAME addressing rule (and the SAME operator row selector) every
// other lifecycle op uses. Deriving it from the actor instead — what the
// dispatcher did before this slice — silently RE-ANCHORS: a "Workspace: All"
// install updated from an org-scoped platform-admin session would fork into an
// org-anchored row carrying the new version, while the app-wide row stayed
// behind at the old one.
//
// Deliberately TOTAL (never throws) and NOT standing-gated:
//   - a read failure or an unresolvable target yields `null`, and the caller
//     falls back to the actor-derived anchor — byte-identically to the
//     pre-#2698 behaviour, so an update of a package the actor has no row for
//     still installs into the actor's scope exactly as it always did;
//   - destructive standing lives on archive/uninstall/restore (which DO gate),
//     and adding a new refusal to the update path is not this slice's business.
// ---------------------------------------------------------------------------
async function readRowsAndAnchorForUpdate(
  packageName: string,
  actor: Actor,
  selector?: LifecycleRowSelector | null,
): Promise<{ rows: InstalledExtension[] | null; anchor: InstallRowOwnership | null }> {
  try {
    const { readInstalledExtensionsByPackageName } = await import("./canonical-store");
    const { resolveLifecycleScope, lifecycleRowAnchor } = await import(
      "./lifecycle-target-resolver"
    );
    // ONE read, SHARED with the expected-version CAS below it (which used to
    // make its own) — so the auto-update path's read count is unchanged, and a
    // manual update pays one extra canonical read on a path that is already
    // holding the per-package install lock and about to read again.
    const rows = await readInstalledExtensionsByPackageName(packageName);
    const resolution = resolveLifecycleScope(rows, actor, selector);
    return { rows, anchor: resolution.ok ? lifecycleRowAnchor(resolution.row) : null };
  } catch {
    // The canonical read is the dispatcher's own concern one step later
    // (syncCanonicalManifestInstall re-reads and fails loud for the
    // store-pipeline kinds). Degrading to the actor-derived anchor here keeps
    // this helper from turning a store outage into a NEW failure mode.
    return { rows: null, anchor: null };
  }
}

/** Throws, and writes nothing, when only copies are left at the place of an install
 *  (cinatra#8353): there is no row it could work on. */
function assertNotOnlyCopies(
  packageName: string,
  all: readonly InstalledExtension[],
  rowAnchor: { organizationId: string | null; ownerLevel: string },
): void {
  const copies = rowsAtInstallPlace(all, rowAnchor).length;
  if (copies === 0 || defaultRowsForInstall(all, rowAnchor).length > 0) return;
  const kept = copies === 1 ? "a version that was" : "versions that were";
  throw new Error(
    `"${packageName}" is here only in ${kept} kept beside the main one, and the main version ` +
      (archivedForWorkspace(all, rowAnchor)
        ? `is archived for the workspace — refusing to install it. Install it for the workspace instead.`
        : `is gone — refusing to install it. Force-delete the extension, then ` +
          `install it again; that removes it everywhere in Cinatra.`),
  );
}

/** An install without an organization, where the workspace's default is there but archived. */
const archivedForWorkspace = (all: readonly InstalledExtension[], rowAnchor: { ownerLevel: string }): boolean =>
  rowAnchor.ownerLevel === "platform" && workspaceDefaultRows(all).length > 0;

/** Where every row at the place of an install is a live copy that never finished, there
 *  is nothing to keep, and a refusal would leave no way on: the copies are removed. It
 *  still throws, so the next install is the one that works. "Never finished" is read from
 *  the row alone: the journal is kept by package and could name a finished copy. */
async function removeOnlyUnfinishedCopies(
  packageName: string,
  all: readonly InstalledExtension[],
  rowAnchor: { organizationId: string | null; ownerLevel: string },
): Promise<void> {
  const rows = rowsAtInstallPlace(all, rowAnchor);
  if (rows.length === 0 || !rows.every((r) => r.isDefault === false && isNonFinalizedLiveRow(r))) return;
  if (defaultRowsForInstall(all, rowAnchor).length > 0) return;
  const one = rows.length === 1;
  const only = `only in ${one ? "a version" : "versions"} that never finished installing`;
  try {
    const { deleteNonFinalizedCanonicalRow } = await import("./lifecycle-primitive");
    for (const row of rows) await deleteNonFinalizedCanonicalRow(row.id);
  } catch (err) {
    throw new Error(
      `"${packageName}" is here ${only}, and ${one ? "it could not" : "they could not all"} be removed ` +
        `(${err instanceof Error ? err.message : String(err)}). Install it again to retry the removal.`,
      { cause: err },
    );
  }
  throw new Error(
    `"${packageName}" was here ${only}. ${one ? "That version was" : "These versions were"} removed. ` +
      (archivedForWorkspace(all, rowAnchor) ? "Install it for the workspace instead." : "Install it again."),
  );
}

/** A reinstall is an uninstall and then an install. Before an uninstall that only
 *  archives `row`, this asks whether the install would be refused at its place:
 *  otherwise a working row is archived for nothing. */
async function assertInstallCanFollow(packageName: string, row: InstalledExtension): Promise<void> {
  const { readInstalledExtensionsByPackageName } = await import("./canonical-store");
  const { lifecycleRowAnchor } = await import("./lifecycle-target-resolver");
  assertNotOnlyCopies(packageName, await readInstalledExtensionsByPackageName(packageName), lifecycleRowAnchor(row));
}

// Ensure EXACTLY ONE canonical row (at the install's RESOLVED ROW ANCHOR) before
// the native handler + the real pipeline run (the host installer owns this
// ordering). The anchor is the actor's org scope UNLESS the caller threaded a
// planned row-ownership tuple (cinatra#2696): a "Workspace: All" / "Workspace:
// Admins only" install anchors at the WORKSPACE tuple (`owner_level='workspace'`,
// `organization_id NULL`, `owner_id='__platform__'`), which is what gives the row
// app-wide reach. Every existing caller passes no tuple and keeps the exact
// actor-derived anchor. Cases:
//   - archived row(s) only → re-activate the exact archived row + RUN the
//     pipeline against it. needsPipeline:true, ownsRollback:true, with a takeBack
//     that archives the row again as it was.
//   - a live row with PLACEHOLDER integrity (a fresh row from a prior call, or a
//     broken/never-finalized prior attempt) → RE-RUN the pipeline against it.
//     needsPipeline:true, ownsRollback:true.
//   - op:"update" + a live FINALIZED row → re-run the pipeline to materialize the
//     new version against the SAME row. needsPipeline:true, ownsRollback:FALSE (a
//     failed update must not delete the previously-working install).
//   - op:"install" + a live FINALIZED row → already installed; NO pipeline re-run.
//     needsPipeline:false.
//   - no row → create the placeholder row AT THE RESOLVED ANCHOR (org-scoped,
//     else platform, else — when the install-access target says so — the
//     workspace anchor) + RUN the pipeline. needsPipeline:true, ownsRollback:true.
async function syncCanonicalManifestInstall(
  packageName: string,
  kind: string,
  ref: PackageRef,
  actor: Actor,
  rowAnchor: InstallRowOwnership,
  op: "install" | "update",
  replaceInstalledRowId?: string,
): Promise<CanonicalInstallEnsure> {
  // The anchor's org is the scope EVERY row read/write below operates at — the
  // pipeline (`fireExtensionActivate`) resolves the same (package, org) row, so
  // the two must agree. For every caller that threads no tuple this is exactly
  // `actor.orgId ?? null`, unchanged. `rowsAtInstallPlace` reads it.
  //
  // Carve-out: a HANDLER-OWNED install (a ref declaring no provenance whose name
  // does not look registry-backed — the GitHub/local skill ref this carve-out was
  // written for) is NOT pipeline-driven; the handler resolves + persists it. Do
  // NOT ensure a placeholder canonical row for it (it would never finalize and
  // would strand an active non-anchorable row). No row, no pipeline, no rollback.
  //
  // cinatra#3204 D2: a ref that DECLARES supplied provenance with a content
  // digest does NOT ride this carve-out. It gets a real canonical row recording
  // its honest local/git provenance, and the host's supplied pipeline entry
  // drives it through the same gate set a registry install runs.
  const road = resolveRefSourceRoad(ref);
  if (road === "handler-owned") {
    return { needsPipeline: false, rowId: null, ownsRollback: false };
  }
  // Read the existing rows OUTSIDE the create/transition logic so we can
  // distinguish a genuine store-unreachable read failure (legacy mid-migration —
  // swallow, the legacy path ran) from a real row-creation/provenance failure
  // (must NOT be swallowed into a false `needsPipeline:false`).
  let all: Awaited<ReturnType<typeof import("./canonical-store").readInstalledExtensionsByPackageName>>;
  try {
    const { readInstalledExtensionsByPackageName } = await import("./canonical-store");
    all = await readInstalledExtensionsByPackageName(packageName);
  } catch (err) {
    // Canonical store unreachable (canonical table not yet provisioned for this
    // schema). For every store-pipeline-routed kind (connector + the cinatra#793
    // metadata-only kinds) this is fatal — the install REQUIRES a finalized
    // canonical row + the real-integrity pipeline (the handler consumes the
    // finalized store payload), so a swallowed read failure here would no-op the
    // dispatcher into a false success (no row, no pipeline, no store payload).
    // Fail loud. For the remaining kinds (workflow's saga path) the per-handler
    // path still ran, so skip the manifest sync (grandfather mid-migration).
    if (KINDS_ROUTED_THROUGH_STORE_PIPELINE.has(kind)) {
      throw new Error(
        `install of ${packageName} could not ensure its canonical install row ` +
          `(canonical store unreachable: ${err instanceof Error ? err.message : String(err)}) — ` +
          `a kind:"${kind}" install requires a finalized canonical row + the real-integrity ` +
          `pipeline; refusing to report a placeholder success.`,
      );
    }
    return { needsPipeline: false, rowId: null, ownsRollback: false };
  }

  // cinatra#2698 (S4, change 3) — THE SERVER INSTALL BOUNDARY. While a live
  // workspace row exists the package is already installed for every
  // organization, so an ORGANIZATION-anchored install of it is refused here:
  // both a fresh organization row and the re-activation of an archived one (the
  // very rows the workspace install superseded) are creations of a second,
  // redundant copy. The refusal is typed and it is deliberately placed ABOVE the
  // ensure/transition block, so a refused install mutates nothing at all. The
  // marketplace never offers the action (the card reads "Installed (Workspace:
  // All)" / "Installed (Workspace: Admins only)"), so reaching this line means a
  // caller went around the screen.
  //
  // OUTSIDE the try/catch below on purpose: that catch classifies STORE failures
  // and must not swallow a policy refusal into a placeholder success.
  {
    const { assertNoWorkspaceSupersession } = await import("./lifecycle-target-resolver");
    assertNoWorkspaceSupersession(packageName, all, rowAnchor);
  }
  // Outside the try/catch for the reason given above.
  if (op === "install") {
    await removeOnlyUnfinishedCopies(packageName, all, rowAnchor);
    assertNotOnlyCopies(packageName, all, rowAnchor);
  }

  try {
    const { installExtensionManifest, transitionExtensionLifecycle } = await import(
      "./lifecycle-primitive"
    );
    const { isPackageRequiredInProd } = await import("./required-in-prod");
    const existing = rowsAtInstallPlace(all, rowAnchor);
    // The row an install works on is the default row, never a copy that stands
    // beside it (cinatra#8353). An update still looks at every row.
    const own = op === "install" ? defaultRowsForInstall(all, rowAnchor) : existing;
    if (replaceInstalledRowId !== undefined) {
      // cinatra#5567: the person confirmed the replacement of THIS installation.
      // Another one, or none, is not what was confirmed.
      const replaced = existing.find((r) => r.id === replaceInstalledRowId && r.status !== "archived");
      if (!replaced || replaced.kind !== kind || road !== "supplied") {
        throw new Error("the installation to be replaced is no longer there");
      }
      return { needsPipeline: true, rowId: replaced.id, ownsRollback: false, replaced };
    }
    if (existing.length > 0) {
      // Re-activate any archived rows (locked rows are left as-is; transition
      // refuses them). Track the re-activated row: archive tore down the package's
      // in-memory register(ctx) registrations, so a RESTORE must RE-REGISTER the
      // package in-process (via the activate hook) — it is NOT enough to flip the
      // status. The activate path is idempotent + does not re-record a new
      // version's provenance (it re-runs the SRI-checked materialize against the
      // already-finalized digest + hot-activates).
      const takenOver: { id: string; putBack: () => Promise<void> }[] = [];
      const takeBack: TakeBack = async () => {
        const failed: CanonicalRowCompensationFailedError[] = [];
        for (const { id, putBack } of takenOver) {
          await putBack().catch((err) => failed.push(new CanonicalRowCompensationFailedError(id, err, true)));
        }
        if (failed[0]) throw failed[0];
      };
      const giveUp = async (err: unknown): Promise<never> => {
        await takeBack().catch((undo: Error) => {
          throw new Error(`${err instanceof Error ? err.message : String(err)}. Afterwards ${undo.message}`, { cause: err });
        });
        throw err;
      };
      // A supplied install carries its own bytes, so an archived row it takes over
      // names THEM from here on. With the old source left in place the pipeline
      // installed the old upload again, and a corrected package could never be
      // installed under the same name.
      const suppliedSource = op === "install" ? suppliedRowSource(ref) : null;
      let refused: unknown;
      for (const row of existing) {
        if (row.status === "archived") {
          const { prepareArchivedExtensionUndo } = await import("./lifecycle-primitive");
          try {
            const putBack = await prepareArchivedExtensionUndo(row);
            takenOver.push({ id: row.id, putBack });
            if (suppliedSource) {
              const { sourceSwitchExtension } = await import("./lifecycle-primitive");
              await sourceSwitchExtension(row.id, suppliedSource, {
                actor: { source: actor.source ?? "dispatcher", userId: actor.userId },
                reason: "supplied install over an archived row",
                version: ref.version || undefined,
              });
            }
            try {
              await transitionExtensionLifecycle(row.id, "activate", {
                actor: { source: actor.source ?? "dispatcher", userId: actor.userId },
                reason: "dispatcher re-install",
              });
            } catch (err) {
              // Only a refused transition (a lock, a race) is passed over: the row is still
              // archived, and another one may be live. A source written above goes back.
              const { LifecycleTransitionError } = await import("./lifecycle-primitive");
              if (!(err instanceof LifecycleTransitionError)) throw err;
              if (suppliedSource) await putBack();
              takenOver.pop();
              refused = err;
            }
          } catch (err) {
            await giveUp(err);
          }
        }
      }
      const isUp = (r: (typeof existing)[number]) => r.status !== "archived" || takenOver.some(({ id }) => id === r.id);
      if (refused && !own.some(isUp)) {
        await giveUp(new Error("its main version is archived and could not be brought back", { cause: refused }));
      }
      // A live row the pipeline never finalized is a broken prior attempt — RE-RUN
      // the pipeline against it. ownsRollback:true: it was never a healthy install,
      // so a failed retry may drop it. JOURNAL-AWARE: catches not only placeholder
      // integrity but also the provenance-before-finalize window (real integrity
      // recorded, journal NOT finalized) — otherwise such a row reads as healthy
      // and the re-install wrongly short-circuits it (leaving it non-anchorable).
      let broken: (typeof existing)[number] | undefined;
      // A copy that just came back here is still the row of this run, not the default
      // of the workspace: a failed run must not delete that one.
      const mayRetry = takenOver.length > 0 ? own.filter((r) => existing.includes(r)) : own;
      for (const r of mayRetry) {
        if (await isNonFinalizedLiveRowAware(r)) {
          broken = r;
          break;
        }
      }
      if (broken) {
        return { needsPipeline: true, rowId: broken.id, ownsRollback: true };
      }
      // A restored archived row needs the activate hook to RE-REGISTER in-process
      // (Finding 5 — archive torn down its registrations). A failure must NEVER
      // delete it (it is restorable) nor leave it live: takeBack archives it again
      // as it was, whether the package came from the registry or was supplied.
      const reactivated = takenOver.at(-1);
      if (reactivated) {
        return {
          needsPipeline: true,
          rowId: reactivated.id,
          ownsRollback: true,
          takeBack,
        };
      }
      // An UPDATE of a healthy (finalized, real-provenance) live row MUST re-run
      // the pipeline to materialize the NEW version (new digest), record its new
      // provenance against the SAME row, finalize, and hot-activate (GC'ing the
      // superseded digest). ownsRollback:false — a failed update must NEVER delete
      // the previously-working install; the hot-update path leaves the old digest
      // intact on a non-finalizing new digest.
      const live = own.find((r) => r.status === "active" || r.status === "locked");
      if (op === "update" && live) {
        return { needsPipeline: true, rowId: live.id, ownsRollback: false };
      }
      // INSTALL of an already-finalized live row.
      //
      // Finding 1: a fresh connector install can FINALIZE (the row is real +
      // anchorable) yet FAIL in-process hot-activation this call (anchor-refused /
      // activate-threw / no-host-hook). That throws — but leaves a real active
      // finalized row. Without this branch a RETRY (`install` again) would hit
      // "already installed" and return needsPipeline:false, NEVER re-firing the
      // activate hook → the connector stays anchorable-but-not-loaded in this
      // process until a restart, and "retry re-runs the pipeline / hot-activates"
      // is violated. For a hot-loadable-module kind (connector) an install of a
      // healthy finalized live row therefore RE-FIRES the activate hook (which is
      // idempotent: it re-runs the SRI-checked materialize against the already-
      // finalized digest + replace-in-place re-registers in-process). ownsRollback
      // is FALSE — the row is healthy + finalized, so a re-activation failure must
      // NEVER delete it (it is restorable + the boot loader is the durable path).
      if (live && KINDS_USING_ACTIVATE_HOOK.has(kind)) {
        return { needsPipeline: true, rowId: live.id, ownsRollback: false };
      }
      // INSTALL of an already-finalized live row for a NON-hot-loadable kind —
      // already installed; no runtime module to re-activate. No pipeline re-run (a
      // restore handled archived rows above). ownsRollback:false.
      return { needsPipeline: false, rowId: null, ownsRollback: false };
    }
    // New install — create the placeholder canonical row AT THE RESOLVED ANCHOR:
    // the actor's org scope (platform-scoped when the actor has no active org)
    // for every caller that threads no tuple, or the planned tuple — for the two
    // workspace install targets, the org-NULL workspace anchor (cinatra#2696).
    // Required-in-prod implies locked in non-dev mode.
    const requiredInProd = isPackageRequiredInProd(packageName);
    const isDev = process.env.CINATRA_RUNTIME_MODE === "development";
    const { randomUUID } = await import("node:crypto");
    const id = `iext_${randomUUID().slice(0, 12)}`;
    await installExtensionManifest(
      {
        id,
        packageName,
        // cinatra#2696: the RESOLVED tuple — never re-derived from the actor
        // here. `resolveInstallRowAnchor` produced it (actor-derived default, or
        // the install-access target's planned anchor threaded end-to-end).
        ownerLevel: rowAnchor.ownerLevel,
        ownerId: rowAnchor.ownerId,
        organizationId: rowAnchor.organizationId,
        kind: kind as never,
        // Supplied local/git provenance has no source.version. Carry the
        // resolved package version independently; versionless references keep
        // the canonical store's existing source-derived floor (cinatra#3693).
        version: ref.version || undefined,
        // HONEST PROVENANCE (cinatra#3204 D2). A supplied package records where
        // it actually came from — `local` or `git`, carrying the content
        // digest over the delivered tree — instead of the synthetic registry row
        // this seam used to write for EVERY install. That row claimed a registry
        // URL the package was never on and an `integrity:"dispatcher-install"`
        // that attests nothing; writing it for a supplied package would state
        // something untrue about where the bytes came from, and every consumer
        // reading provenance would inherit the lie.
        //
        // A registry install is unchanged, placeholder integrity included: the
        // pipeline overwrites it with the real sha512 SRI at its finalize seam.
        source: suppliedRowSource(ref) ?? {
          type: "verdaccio",
          registryUrl: ref.registryUrl || "http://localhost:4873",
          packageName,
          // ref.version is the resolved install version; fall back to 0.0.0
          // (a real, non-placeholder version) so provenance validation passes.
          version: ref.version || "0.0.0",
          integrity: "dispatcher-install",
        },
        requiredInProd,
        // SEED ONLY (#180): the manifest is not readable pre-materialize, so
        // the row starts with no edges. Every MATERIALIZING install path
        // (runtime pipeline, workflow saga, agent installer) persists the
        // manifest's REAL `cinatra.dependencies` edges at its finalize seam
        // via `recordExtensionDependencies` — a finalized install implies
        // persisted edges; this `[]` only ever survives on rows the pipeline
        // never finalized.
        dependencies: [],
        manifestHash: null,
        status: requiredInProd && !isDev ? "locked" : "active",
      },
      {
        actor: { source: actor.source ?? "dispatcher", userId: actor.userId },
        reason: "dispatcher install",
      },
    );
    return { needsPipeline: true, rowId: id, ownsRollback: true };
  } catch (err) {
    if ((err as { code?: unknown }).code === "EXTENSION_CATEGORY_REFUSED") throw err;
    // A failure ROW-CREATING / RE-ACTIVATING the canonical row (e.g.
    // installExtensionManifest provenance validation throws, transition throws).
    // For every store-pipeline-routed kind (connector + the cinatra#793
    // metadata-only kinds) this must NOT be swallowed into a false
    // `needsPipeline:false` — that would no-op the dispatcher into a silent
    // placeholder-as-success with no row, no pipeline, no store payload
    // (Finding 1). Fail loud so the dispatch reports the truth + rolls nothing
    // back (no row was ensured). For the remaining kinds (workflow's saga path)
    // the per-handler path still ran, so swallow (grandfather mid-migration).
    if (KINDS_ROUTED_THROUGH_STORE_PIPELINE.has(kind)) {
      throw new Error(
        `install of ${packageName} could not ensure its canonical install row ` +
          `(${err instanceof Error ? err.message : String(err)}) — a kind:"${kind}" install ` +
          `requires a finalized canonical row + the real-integrity pipeline; refusing to ` +
          `report a placeholder success.`,
      );
    }
    // canonical store unreachable mid-migration — skip (legacy path ran). No row
    // ensured → no pipeline, no rollback.
    return { needsPipeline: false, rowId: null, ownsRollback: false };
  }
}

// Roll back a never-finalized placeholder canonical row when the real-integrity
// pipeline did NOT finalize — so the dispatch never leaves a live-but-non-
// anchorable row that a later install would skip. Deletes via the internal store
// (bypasses the lifecycle lock guard: this is a rollback of a row the SAME
// install attempt just created/retried and that NEVER became anchorable — never
// a healthy install). A failure is thrown, so the operator learns of the row that is
// left. Re-reads the row first so a row another path finalized concurrently is
// NEVER dropped. A taken-over archived row is put back instead (`takeBack`).
//
// Answers what became of the row, as the end of a sentence.
async function rollbackNonFinalizedCanonicalRow(rowId: string, takeBack?: TakeBack): Promise<string> {
  if (takeBack) {
    await takeBack();
    return "the install record is archived again, as it was before";
  }
  const rolledBack = "the placeholder install row was rolled back so a re-install re-runs the pipeline";
  try {
    const { readInstalledExtensionById } = await import("./canonical-store");
    const { deleteNonFinalizedCanonicalRow } = await import("./lifecycle-primitive");
    const row = await readInstalledExtensionById(rowId);
    if (!row) return rolledBack;
    // Defense: only drop a row that is STILL non-finalized. JOURNAL-AWARE — a row
    // whose REAL provenance was recorded but whose install-op journal never
    // finalized (the provenance-before-finalize window) is non-anchorable and MUST
    // be rollbackable; the integrity check alone would wrongly skip it as healthy.
    // If something genuinely finalized it (journal `finalized`) between the pipeline
    // result and here, leave it.
    const nonFinalized = await isNonFinalizedLiveRowAware({
      status: row.status,
      source: row.source,
      packageName: row.packageName,
      organizationId: row.organizationId,
    });
    if (!nonFinalized) return rolledBack;
    await deleteNonFinalizedCanonicalRow(rowId);
    return rolledBack;
  } catch (err) {
    // LOUD, not best-effort. A placeholder row this attempt created and could not
    // remove is exactly the state the shadow defect is made of: a live canonical
    // row for a package that never committed, competing with the working bundled
    // implementation for the same identity. Swallowing it here is what let that
    // row survive silently. The caller re-throws it as a recovery-required
    // failure, so the operator is told the row needs removing instead of finding
    // out when every action starts to 404.
    throw new CanonicalRowCompensationFailedError(rowId, err);
  }
}

/** What the files just installed on a row declare about the assistant they are. */
type InstalledAssistant = NonNullable<import("./activate-hook").ExtensionActivateResult["assistant"]> & {
  rowId: string;
};

async function recordInstalledAssistant(
  packageName: string,
  op: "install" | "update",
  { rowId, ...installed }: InstalledAssistant,
  actor: Actor,
): Promise<void> {
  try {
    const { recordExtensionAssistantDeclaration } = await import("./lifecycle-primitive");
    await recordExtensionAssistantDeclaration(rowId, installed, {
      actor: { source: actor.source ?? "dispatcher", userId: actor.userId },
      reason: `last step of the ${op}`,
    });
  } catch (err) {
    // It does not say what is left: the write is also refused when the record was archived,
    // replaced or removed meanwhile, and a batch takes back what it added after this error.
    throw new Error(
      `The last step of the ${op} of ${packageName} failed: what the package declares about its assistant ` +
        `could not be recorded on install record '${rowId}' (${err instanceof Error ? err.message : String(err)}). ` +
        `If the package is still installed, update or reinstall it to record the declaration.`,
      { cause: err },
    );
  }
}

/** The stable code a failed canonical-row compensation carries. */
export const CANONICAL_ROW_COMPENSATION_FAILED = "CANONICAL_ROW_COMPENSATION_FAILED" as const;

/**
 * The compensating removal of a placeholder canonical row FAILED. The install
 * itself did not commit, but a live row this attempt created is still present
 * and an operator has to remove it. Reported loudly rather than logged, because
 * the leftover row is what makes a package unserveable.
 *
 * `tookOver`: the row held an earlier, archived installation. It has to be archived
 * again and never removed: removing it would lose that installation.
 */
export class CanonicalRowCompensationFailedError extends Error {
  readonly code = CANONICAL_ROW_COMPENSATION_FAILED;
  constructor(
    public readonly rowId: string,
    public readonly cause?: unknown,
    tookOver = false,
  ) {
    super(
      tookOver
        ? `the install did not commit, but install record '${rowId}', which held an earlier archived ` +
          `installation, could not be archived again (${cause instanceof Error ? cause.message : String(cause)}). ` +
          `RECOVERY REQUIRED: the record may be live. Archive it; do not remove it.`
        : `the install did not commit, but its placeholder install row '${rowId}' could not be ` +
        `removed (${cause instanceof Error ? cause.message : String(cause)}). RECOVERY REQUIRED: ` +
        `that row is live for a package that has nothing behind it and will keep the bundled ` +
        `version from serving until it is removed.`,
    );
    this.name = "CanonicalRowCompensationFailedError";
  }
}

// ---------------------------------------------------------------------------
// cinatra#793 COMPENSATION: a native-handler failure AFTER the store pipeline
// FINALIZED must never strand an ACTIVE canonical row with no run surface (the
// pipeline committed the store payload + provenance, but the handler never
// projected the kind's run surface). Two branches:
//   - fresh install (or a re-activated/retried row): ARCHIVE the row (the
//     restorable lifecycle primitive — NOT a delete: the payload/provenance are
//     real). A retry re-activates it, re-fires the (idempotent) pipeline, and
//     re-runs the handler.
//   - update of a previously-healthy install: RE-FIRE the pipeline for the
//     CAPTURED PRIOR version — a forward re-install of OLD (re-materializes the
//     OLD digest, re-records provenance/activeDigest, re-pins `current`,
//     finalizes a new journal op) so the canonical row again matches the run
//     surface the native store still holds.
// Returns `{ ok:false, detail }` instead of throwing so the caller can surface
// BOTH the original handler error and the compensation failure.
// ---------------------------------------------------------------------------
async function compensateHandlerFailureAfterFinalize(input: {
  packageName: string;
  orgId: string | null;
  /** cinatra#2698: the target row's anchor TIER, so the compensating re-install
   *  re-pins the SAME row identity the failed attempt wrote — at the org-NULL
   *  scope a workspace row and a bundled platform anchor are two rows. */
  ownerLevel?: string;
  op: "install" | "update";
  rowId: string;
  ownsRollback: boolean;
  capturedPriorVersion: string | null;
  takeBack?: TakeBack;
  replaced?: InstalledExtension;
  /** Registers the replaced version with its kind again, where the kind's handler
   *  does not put it back itself. */
  registerReplaced?: () => Promise<void>;
  actor: Actor;
}): Promise<{ ok: true } | { ok: false; detail: string }> {
  // An uploaded package that replaced a version (cinatra#5567) → install the
  // replaced version's own upload again, from the source the row held.
  if (input.replaced) {
    const { version, source } = input.replaced;
    try {
      const { fireExtensionActivate } = await import("./activate-hook");
      const res = await fireExtensionActivate(input.packageName, input.orgId, version ?? "0.0.0", {
        ...(input.ownerLevel === undefined ? {} : { ownerLevel: input.ownerLevel }),
        suppliedSource: source,
      });
      if (res.finalized !== true || res.rolledBack === true) {
        return {
          ok: false,
          detail: `re-install of the replaced version ${version} did not finalize (${res.reason ?? "unknown"})`,
        };
      }
      await input.registerReplaced?.();
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        detail: `re-install of the replaced version ${version} threw (${err instanceof Error ? err.message : String(err)})`,
      };
    }
  }
  // UPDATE of a previously-healthy install → forward re-install of OLD.
  if (input.op === "update" && !input.ownsRollback) {
    if (!input.capturedPriorVersion) {
      return {
        ok: false,
        detail:
          "the prior version could not be captured before the pipeline ran, so the OLD install " +
          "cannot be re-pinned",
      };
    }
    try {
      const { fireExtensionActivate } = await import("./activate-hook");
      const res =
        input.ownerLevel === undefined
          ? await fireExtensionActivate(
              input.packageName,
              input.orgId,
              input.capturedPriorVersion,
            )
          : await fireExtensionActivate(
              input.packageName,
              input.orgId,
              input.capturedPriorVersion,
              { ownerLevel: input.ownerLevel },
            );
      if (res.finalized !== true) {
        return {
          ok: false,
          detail: `re-install of the prior version ${input.capturedPriorVersion} did not finalize (${res.reason ?? "unknown"})`,
        };
      }
      await input.registerReplaced?.();
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        detail: `re-install of the prior version ${input.capturedPriorVersion} threw (${err instanceof Error ? err.message : String(err)})`,
      };
    }
  }
  // FRESH install / retried broken row / re-activated archived row → archive
  // the finalized row so nothing ACTIVE is left without a run surface.
  try {
    if (input.takeBack) {
      await input.takeBack();
      return { ok: true };
    }
    const { transitionExtensionLifecycle } = await import("./lifecycle-primitive");
    await transitionExtensionLifecycle(input.rowId, "archive", {
      actor: { source: input.actor.source ?? "dispatcher", userId: input.actor.userId },
      reason: "native handler failed after store-pipeline finalize (cinatra#793 compensation)",
    });
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      detail: `archiving the finalized row failed (${err instanceof Error ? err.message : String(err)})`,
    };
  }
}

// ---------------------------------------------------------------------------
// POST-COMMIT ACTIVATION COMPENSATION.
//
// The pipeline finalized but the package did not register in this process. The
// row is real, but it serves nothing, and while it is live it holds the
// package identity away from the implementation bundled in the image. Leaving
// it is the shadow: every UI action 404s and the working bundled version is
// unreachable through the product.
//
// So the row is ARCHIVED (the restorable lifecycle primitive, never a delete:
// the payload and provenance are real and an operator may want them for
// diagnosis) and the bundled implementation is put back in service through the
// dedicated reactivation seam. Both steps are reported in the returned sentence
// so the caller's error states exactly what is now true.
//
// Never throws: the caller is already reporting a failure and must be able to
// surface the activation reason AND what compensation achieved.
// ---------------------------------------------------------------------------
async function compensatePostCommitActivationFailure(
  packageName: string,
  rowId: string | null,
  actor: Actor,
  takeBack?: TakeBack,
): Promise<string> {
  const notes: string[] = [];
  let archived = false;
  if (rowId) {
    try {
      const { transitionExtensionLifecycle } = await import("./lifecycle-primitive");
      if (takeBack) await takeBack();
      else await transitionExtensionLifecycle(rowId, "archive", {
        actor: { source: actor.source ?? "dispatcher", userId: actor.userId },
        reason: "install committed but could not activate in-process",
      });
      archived = true;
      notes.push("The install was archived, so it no longer shadows the bundled version");
    } catch (err) {
      notes.push(
        `RECOVERY REQUIRED: the committed row '${rowId}' could not be archived ` +
          `(${err instanceof Error ? err.message : String(err)}), so it still holds the ` +
          `package identity and must be archived by hand`,
      );
    }
  }
  // Put the bundled implementation back only once the override row is out of the
  // way. Reactivating underneath a live override would leave two registrations
  // racing for the same global names.
  if (archived) {
    try {
      const { reactivateBundledFallbackInProcess } = await import(
        "@/lib/static-bundle-loader"
      );
      const restored = await reactivateBundledFallbackInProcess(packageName);
      notes.push(
        restored.ok
          ? "and the version bundled in the image is serving again"
          : `but the bundled version could not be put back in service ` +
            `(${restored.reason}); it returns on the next restart`,
      );
    } catch (err) {
      notes.push(
        `but restoring the bundled version threw ` +
          `(${err instanceof Error ? err.message : String(err)}); it returns on the next restart`,
      );
    }
  }
  return notes.length > 0 ? `${notes.join(" ")}.` : "No install row was created.";
}

// The kinds that ship a HOT-LOADABLE `register(ctx)` server module, whose
// install/update success is gated on BOTH pipeline `finalized` AND in-process
// hot-activation (the owner-locked no-restart invariant). Today that is
// `connector` (model-B / schema-config). For these kinds the pipeline hook
// fires AFTER the native handler (the handler is the requires-rebuild gate — a
// refused bundled-react connector must refuse BEFORE anything materializes).
const KINDS_USING_ACTIVATE_HOOK = new Set(["connector"]);

// cinatra#793: the METADATA-ONLY kinds routed through the SHARED content-
// addressed store pipeline. Their verdaccio install/update fires the SAME host
// activate hook (= the real-integrity pipeline: materialize → provenance →
// finalize into the unified store) but BEFORE the native handler, so the
// handler consumes the finalized store payload as its source of truth (skill →
// catalog rows, agent → agent_templates + runtime mount, artifact → object-type
// rescan inside the hook). Success gates on `finalized` ONLY — these kinds ship
// no hot-loadable server module, so the in-process activation half is
// meaningless for them (the native handler IS their run-surface projection).
// `workflow` stays saga-owned (its handler runs the pipeline itself); the
// handler-owned github/local skill carve-out never reaches this path
// (resolveRefSourceRoad -> "handler-owned").
const KINDS_WITH_STORE_PIPELINE_BEFORE_HANDLER = new Set(["agent", "skill", "artifact"]);

// Every kind whose verdaccio install REQUIRES the canonical row + the shared
// store pipeline (fail-loud when the canonical row cannot be ensured): the
// hot-loadable kind (connector) plus the metadata-only store-routed kinds.
const KINDS_ROUTED_THROUGH_STORE_PIPELINE = new Set([
  ...KINDS_USING_ACTIVATE_HOOK,
  ...KINDS_WITH_STORE_PIPELINE_BEFORE_HANDLER,
]);

// Kinds whose canonical `installed_extension` provenance (source.version + dep
// edges) is rewritten by the kind's OWN materialize path, NOT by the dispatcher.
// `connector` rewrites it via the real-integrity install pipeline
// (sourceSwitchExtension); `workflow`'s host-injected saga rewrites it itself;
// agent/skill/artifact (cinatra#793) now route through the SAME pipeline, which
// rewrites the source at its tail. The hot-swap canonical reconcile (cinatra#670)
// is therefore SKIPPED for all of these kinds (the dispatcher would otherwise
// double-write the source row). The reconcile block below is retained for any
// future native-store-only kind.
const KINDS_OWNING_CANONICAL_PROVENANCE = new Set([
  "connector",
  "workflow",
  "agent",
  "skill",
  "artifact",
]);

// ---------------------------------------------------------------------------
// Extension type registry
// ---------------------------------------------------------------------------

class ExtensionRegistryImpl {
  private handlers: Map<string, ExtensionTypeHandler> = new Map();

  register(handler: ExtensionTypeHandler): void {
    this.handlers.set(handler.typeId, handler);
  }

  /** True if a handler for this typeId is already registered. */
  has(typeId: string): boolean {
    return this.handlers.has(typeId);
  }

  /** Non-throwing handler lookup — returns null when no handler is registered.
   *  Used by the runtime-discovery dispatcher, which treats an unknown kind in an
   *  active manifest as a skipped/unmigrated kind, never a fatal error. */
  tryResolve(typeId: string): ExtensionTypeHandler | null {
    return this.handlers.get(typeId) ?? null;
  }

  /** Register only if absent — preserves a previously-registered handler (e.g. a
   *  deps-injected one from the app boot path) regardless of module load order. */
  registerIfAbsent(handler: ExtensionTypeHandler): void {
    if (!this.handlers.has(handler.typeId)) this.handlers.set(handler.typeId, handler);
  }

  private resolve(typeId: string): ExtensionTypeHandler {
    const handler = this.handlers.get(typeId);
    if (!handler) {
      throw new Error(
        `No extension handler registered for typeId: "${typeId}"`,
      );
    }
    return handler;
  }

  /** options.destination selects the publish registry ("private" | "public").
   *  Forwarded to the handler; each concrete handler owns its routing.
   *
   *  `options.rowOwnership` (cinatra#2696) is the PLANNED canonical row anchor
   *  the install-access target resolved (S1's `accessTargetToRowOwnership`),
   *  threaded here by the dependency batch. ABSENT — every pre-#2696 caller —
   *  keeps the actor-derived anchor exactly as before. */
  async install(
    typeId: string,
    ref: PackageRef,
    actor: Actor,
    options?: {
      destination?: "private" | "public";
      rowOwnership?: InstallRowOwnership;
      /** The live row whose version this uploaded package replaces in place
       *  (cinatra#5567). Absent, another version over a live row is refused. */
      replaceInstalledRowId?: string;
    },
  ): Promise<void> {
    await this.runHostInstall(typeId, ref, actor, "install", options);
  }

  /**
   * `options.expectedInstalledVersion` is an optional compare-and-set
   * precondition: the update applies ONLY if the live installed version at the
   * actor's scope still equals it at the mutation boundary (checked under the
   * per-package install lock). A drift throws
   * `ExpectedInstalledVersionMismatchError` BEFORE any mutation — the caller's
   * cached target is stale and never overwrites the concurrent winner. Omitted
   * (every manual-update caller) → the update is byte-unchanged. The in-app
   * auto-update loop sets it to close the pre-dispatch-recheck lock-window
   * residue (see `src/lib/extension-auto-update.ts`).
   */
  async update(
    typeId: string,
    ref: PackageRef,
    actor: Actor,
    options?: {
      expectedInstalledVersion?: string;
      /** cinatra#2698 (S4): the operator's explicit anchor-tier choice, where a
       *  package carries more than one addressable row. The update RESOLVES the
       *  existing row through it and rewrites THAT row's version in place —
       *  never re-anchoring the install to the actor's scope. */
      rowSelector?: LifecycleRowSelector | null;
      /** cinatra#9267: the place of the row to update, where the caller has found the
       *  row and checked the right over it. The actor then stays who it is: its
       *  organization is not the place. Without it the row is found with the actor. */
      rowOwnership?: InstallRowOwnership;
    },
  ): Promise<void> {
    await this.runHostInstall(typeId, ref, actor, "update", options);
  }

  // ---------------------------------------------------------------------------
  // The host installer OWNS the install/update sequence (NOT a per-handler
  // post-hook). For a verdaccio-source install or update it:
  //   1.   ensures EXACTLY ONE canonical row (idempotent; a never-finalized prior
  //        row is RETRIED, not skipped) — at the actor's org scope so the native
  //        handler/saga + the pipeline resolve the SAME row;
  //   1.5. (cinatra#793) for the METADATA-ONLY store-routed kinds (agent/skill/
  //        artifact), fires the host activate hook = the REAL-integrity pipeline
  //        (materialize → provenance → finalize into the unified store) BEFORE
  //        the native handler, gated on `finalized` ONLY — so the handler
  //        consumes the finalized store payload;
  //   2.   runs the native per-kind handler (`install`/`update`) — for workflow
  //        the host-injected saga (which itself materializes + records provenance
  //        + finalizes against the row from step 1) runs here; for connector the
  //        handler is a model-B no-op / requires-rebuild gate. A handler throw
  //        AFTER a finalized step-1.5 pipeline triggers the COMPENSATION
  //        (archive a fresh row / re-fire the pipeline at the captured prior
  //        version) so no ACTIVE row is left without a run surface;
  //   3.   for a kind that ships a hot-loadable runtime module (connector), fires
  //        the host activate hook = the REAL-integrity pipeline (materialize →
  //        provenance → finalize → in-process activate); and
  //   4.   if the pipeline did NOT finalize the row THIS attempt created/retried,
  //        ROLLS BACK that placeholder row — so nothing is left active-but-non-
  //        anchorable and a re-install re-runs the pipeline. The in-process
  //        activation half stays best-effort (the boot loader is the durable
  //        path); only the FINALIZE gate is authoritative for success.
  //
  // Carve-outs preserved: restore/re-install (archived row re-activated; for a
  // store-routed kind the idempotent pipeline re-fires against the finalized
  // digest); a proposed, not yet resolved source (proposal-only, never reaches this dispatch);
  // handler-owned github/local skill installs (resolved INSIDE the handler from
  // the ref source — no canonical row, no pipeline: the "handler-owned" road in
  // syncCanonicalManifestInstall). A ref DECLARING supplied provenance with a
  // content digest is NOT carved out (cinatra#3204 D2) — it gets a real row with
  // honest local/git provenance and rides the pipeline.
  // ---------------------------------------------------------------------------
  private async runHostInstall(
    typeId: string,
    ref: PackageRef,
    actor: Actor,
    op: "install" | "update",
    options?: {
      destination?: "private" | "public";
      expectedInstalledVersion?: string;
      rowOwnership?: InstallRowOwnership;
      rowSelector?: LifecycleRowSelector | null;
      replaceInstalledRowId?: string;
    },
  ): Promise<void> {
    // Serialize the WHOLE direct-install path (ensure-row → native handler →
    // real-integrity pipeline finalize → rollback) under the per-package install
    // lock — the SAME lock the workflow saga + extension-handler hold. Without it
    // two concurrent installs/retries of the same package can interleave: one
    // attempt finalizes the row's install-op journal while the other's rollback
    // reads it as still-non-finalized and hard-deletes the now-healthy row. The
    // lock is re-entrant via ALS, so the workflow saga's nested withInstallLock
    // acquire (same package, same async context) runs inline — no deadlock.
    // Dynamic import: @cinatra-ai/agents → @cinatra-ai/extensions is a static cycle.
    const { withInstallLock } = await import("@cinatra-ai/agents");
    return withInstallLock(ref.packageName, async () => {
      const declared = await this.runHostInstallLocked(typeId, ref, actor, op, options);
      // cinatra#2698 (S4, change 2) — SUPERSESSION ON INSTALL. A "Workspace:
      // All" / "Workspace: Admins only" install has now FINALIZED, so the
      // package's organization rows are redundant: archive them IN PLACE. It
      // runs HERE — inside the same per-package install lock, after the whole
      // install sequence succeeded (any failure above threw and left the
      // organization rows untouched) — so no concurrent install can interleave
      // and a failed install never supersedes anything. The primitive
      // compensates its own partial work, so the package is never left
      // half-superseded.
      //
      // `install` only: an UPDATE rewrites an existing row's version, it does
      // not widen anything's reach, so it has nothing to supersede.
      const anchor = resolveInstallRowAnchor(actor.orgId ?? null, options?.rowOwnership);
      if (op === "install" && isWorkspaceRowAnchor(anchor)) {
        const { supersedeOrganizationRowsForWorkspaceInstall } = await import(
          "./lifecycle-primitive"
        );
        await supersedeOrganizationRowsForWorkspaceInstall(ref.packageName, {
          source: actor.source ?? "dispatcher",
          userId: actor.userId,
        });
      }
      // THE LAST STEP (cinatra#1927): what the installed files declare about the
      // assistant. Nothing in the dispatcher can fail after it, so none of its undo code knows it.
      if (declared) await recordInstalledAssistant(ref.packageName, op, declared, actor);
    });
  }

  private async runHostInstallLocked(
    typeId: string,
    ref: PackageRef,
    actor: Actor,
    op: "install" | "update",
    options?: {
      destination?: "private" | "public";
      expectedInstalledVersion?: string;
      rowOwnership?: InstallRowOwnership;
      rowSelector?: LifecycleRowSelector | null;
      replaceInstalledRowId?: string;
    },
  ): Promise<InstalledAssistant | undefined> {
    const handler = this.resolve(typeId);

    // 0. REQUIRED-PIN GATE (the host → extension half of the compatibility
    //    contract). A package PINNED in the host's `cinatra.extensions`
    //    may only be installed/updated at a CONCRETE version satisfying the
    //    pinned range — so an update can never silently move a required
    //    extension outside the host's declared compatibility intent, on ANY
    //    kind's path (connector pipeline, workflow saga, agent/skill/artifact
    //    handlers — they all dispatch through here). Pure read of the host's
    //    own package.json, BEFORE the row-ensure/handler/pipeline mutations, so
    //    a refused op leaves nothing to roll back. The MCP install/update
    //    handlers already dispatch the registry-RESOLVED concrete version, so a
    //    dist-tag input never reaches a pinned package's gate unresolved.
    {
      const { checkRequiredExtensionVersionPin } = await import("./required-in-prod");
      const pin = checkRequiredExtensionVersionPin({
        packageName: ref.packageName,
        version: ref.version,
        op,
      });
      if (!pin.ok) throw new Error(pin.reason);
    }

    // 0.6 UPDATE GATE (#180 item 6): an UPDATE may not move a package to a
    //    version that VIOLATES any live dependent's install-blocking edge —
    //    refused HERE, before the row-ensure/handler/pipeline mutations, so
    //    the refusal is fully inert on EVERY kind's path. Pure read over the
    //    canonical snapshot; the error NAMES the dependents + constraints.
    if ((op === "update" || options?.replaceInstalledRowId) && ref.version) {
      // (The MCP/action surfaces always dispatch a registry-RESOLVED concrete
      // version; a versionless ref has nothing to evaluate.)
      const { listInstalledExtensions } = await import("./canonical-store");
      const { assertUpdateDoesNotBreakDependents } = await import("./dependency-closure");
      const allRows = await listInstalledExtensions({});
      assertUpdateDoesNotBreakDependents(ref.packageName, ref.version, allRows, {
        organizationId:
          (op === "update" && options?.rowOwnership ? options.rowOwnership.organizationId : actor.orgId) ?? null,
      });
    }

    // 0.7 EXPECTED-VERSION CAS (compare-and-set precondition). When the caller
    //    supplies `options.expectedInstalledVersion`, the update applies ONLY if
    //    the live installed version at the actor's scope still equals it RIGHT
    //    HERE — inside the per-package install lock, before the first mutation.
    //    This closes the auto-update loop's pre-dispatch-recheck lock-window
    //    residue: the recheck runs BEFORE acquiring the lock, so a manual update
    //    holding the lock can advance the package after the recheck; by reading
    //    under the SAME lock (a concurrent manual update has already released it
    //    by the time we run) the CAS observes that advance and refuses, so the
    //    loop's cached (now-stale) target never overwrites the winner. Omitted
    //    (every manual-update caller) → no CAS, byte-unchanged. FAIL-CLOSED:
    //    zero or more-than-one live rows at the scope also refuse — the
    //    precondition cannot be proven, so the update does not proceed. The CAS
    //    itself now runs just BELOW the anchor resolution (0.75) so it reads the
    //    row the update rewrites; nothing else about it changed.

    // 0.75 THE ROW ANCHOR (cinatra#2696 + cinatra#2698). Resolved BEFORE the CAS
    //    so the compare-and-set proves its precondition against the row the
    //    update will actually rewrite.
    //
    //    cinatra#2696: the anchor is the actor's org for every caller that
    //    threads no tuple (unchanged), and the PLANNED tuple when the
    //    install-access target resolved one — for the two workspace targets an
    //    org-NULL workspace anchor.
    //
    //    cinatra#2698 (S4, change 2): an UPDATE is a RECREATE against an
    //    EXISTING row, so it takes that row's OWN anchor. Deriving the anchor
    //    from the actor was the defect: updating a workspace-anchored install
    //    from an org-scoped platform-admin session would have written the new
    //    version against an ORG-anchored row, silently forking the app-wide
    //    install into one organization's copy and leaving the workspace row
    //    stranded at the old version. `readRowsAndAnchorForUpdate` is
    //    NON-THROWING and NON-STANDING-GATED on purpose: it only ever REPLACES
    //    the anchor when a row this actor may address actually resolves. An
    //    update of a package with no addressable row keeps the actor-derived
    //    anchor — exactly today's behaviour (the update installs into the
    //    actor's scope), and the standing gates on the destructive ops are
    //    untouched.
    //
    //    `rowOrgId` is therefore the ROW's org, which is the scope every row
    //    read/write below must use; `actor.orgId` stays the ACTOR's scope and
    //    keeps driving the actor-scoped gates above.
    const updateTarget =
      op === "update" && !options?.rowOwnership
        ? await readRowsAndAnchorForUpdate(ref.packageName, actor, options?.rowSelector)
        : null;
    const rowAnchor =
      updateTarget?.anchor ??
      resolveInstallRowAnchor(actor.orgId ?? null, options?.rowOwnership);
    const rowOrgId = rowAnchor.organizationId ?? null;
    // The anchor TIER handed to the host activate hook. Forwarded ONLY where it
    // can change WHICH row the host resolves — the org-NULL WORKSPACE anchor,
    // the one scope where two rows (a product-installed workspace row and a
    // bundled platform anchor) share an `organization_id`.
    //
    // `pickSingleActiveRow` no longer fails closed on THAT pair: it applies the
    // shared source precedence, so the product install outranks the bundled
    // fallback (cinatra#2762). The tier is still forwarded, and still preferred,
    // because it selects the workspace row DIRECTLY by identity rather than via a
    // policy that reads a source discriminant — so a row whose provenance is
    // neither bundled nor marketplace (a legacy or fixture row, which precedence
    // deliberately leaves alone) still resolves here.
    //
    // Every other install — org-anchored, or the platform tier itself — keeps the
    // pre-#2698 call exactly as it was, so "byte-identical to today" holds down
    // to the hook invocation.
    const tierAnchor =
      rowOrgId === null && rowAnchor.ownerLevel === "workspace"
        ? { ownerLevel: rowAnchor.ownerLevel }
        : undefined;

    // 0.7 EXPECTED-VERSION CAS — see the block comment above; it reads the live
    //    version AT THE ROW'S OWN ANCHOR (cinatra#2698), which for every
    //    org-anchored install is the actor's org exactly as before.
    if (op === "update" && options?.expectedInstalledVersion !== undefined) {
      let rows = updateTarget?.rows ?? null;
      if (rows === null) {
        const { readInstalledExtensionsByPackageName } = await import("./canonical-store");
        rows = await readInstalledExtensionsByPackageName(ref.packageName);
      }
      const liveVersion = resolveLiveInstalledVersionForCas(
        rows,
        rowOrgId,
        rowAnchor.ownerLevel,
      );
      if (liveVersion !== options.expectedInstalledVersion) {
        throw new ExpectedInstalledVersionMismatchError(
          ref.packageName,
          options.expectedInstalledVersion,
          liveVersion,
        );
      }
    }

    // 1. Ensure exactly one canonical row BEFORE the native handler (so the
    //    workflow saga's recordProvenance + the pipeline both resolve it — the
    //    Finding-4 ordering fix). Scoped to the install's RESOLVED ROW ANCHOR so
    //    the saga and the activate hook (passed the same anchor) bind the SAME
    //    row.
    const ensure = await syncCanonicalManifestInstall(
      ref.packageName,
      typeId,
      ref,
      actor,
      rowAnchor,
      op,
      options?.replaceInstalledRowId,
    );
    // cinatra#5567: a replacement names the uploaded bytes to the pipeline; the
    // row still names the installed ones.
    const activateAnchor = ensure.replaced
      ? { ...tierAnchor, suppliedSource: suppliedRowSource(ref) ?? undefined }
      : tierAnchor;

    // 1.5 (cinatra#793) METADATA-ONLY STORE-PIPELINE KINDS (agent/skill/
    //    artifact): fire the host activate hook (= the real-integrity pipeline:
    //    materialize → provenance → finalize into the unified content-addressed
    //    store) BEFORE the native handler, so the handler consumes the FINALIZED
    //    store payload as its source of truth. Success gates on `finalized`
    //    ONLY — these kinds ship no hot-loadable server module, so the
    //    in-process activation half is meaningless (the native handler in step 2
    //    IS their run-surface projection; the artifact object-type rescan runs
    //    inside the hook). The connector keeps its handler-first order (step 3)
    //    — its handler is the requires-rebuild refusal gate, which must refuse
    //    BEFORE anything materializes.
    let pipelineFinalizedBeforeHandler = false;
    let declared: InstalledAssistant | undefined;
    let capturedPriorVersion: string | null = null;
    if (ensure.needsPipeline && KINDS_WITH_STORE_PIPELINE_BEFORE_HANDLER.has(typeId)) {
      // Capture the HEALTHY prior install's version BEFORE the pipeline rewrites
      // the row's provenance — the basis of the handler-failure compensation
      // (forward re-install of OLD). Only meaningful for an update of a healthy
      // live row (ownsRollback:false); a fresh/retried row has no prior version.
      if (op === "update" && !ensure.ownsRollback && ensure.rowId) {
        try {
          const { readInstalledExtensionById } = await import("./canonical-store");
          const prior = await readInstalledExtensionById(ensure.rowId);
          const src = prior?.source as { type?: string; version?: string } | null | undefined;
          if (src?.type === "verdaccio" && typeof src.version === "string" && src.version) {
            capturedPriorVersion = src.version;
          }
        } catch {
          /* capture is best-effort — compensation degrades to the loud manual-recovery signal */
        }
      }

      const { fireExtensionActivate } = await import("./activate-hook");
      // `ref.version` = the REQUESTED install/target version (see step 3's
      // comment — on an UPDATE the row still carries the OLD version).
      const result =
        activateAnchor === undefined
          ? await fireExtensionActivate(ref.packageName, rowOrgId, ref.version)
          : await fireExtensionActivate(ref.packageName, rowOrgId, ref.version, activateAnchor);

      if (result.finalized === false) {
        // The pipeline did NOT finalize — the store payload does not exist, so
        // the native handler must not run. Same rollback semantics as the
        // connector gate: a row THIS attempt owns is rolled back so a re-install
        // re-runs the pipeline; an update's previously-working install is left
        // intact (the pipeline's own compensation already restored it).
        if (ensure.ownsRollback && ensure.rowId) {
          const undone = await rollbackNonFinalizedCanonicalRow(ensure.rowId, ensure.takeBack);
          throw new Error(
            `${op} of ${ref.packageName} did not finalize the store install pipeline ` +
              `(${result.reason ?? "unknown"}) — no store payload was materialized; ${undone}.`,
          );
        }
        throw new Error(
          `${op} of ${ref.packageName} did not finalize the store install pipeline ` +
            `(${result.reason ?? "unknown"}) — the new digest is not anchorable; the previous ` +
            `install (if any) was left intact.`,
        );
      }

      if (result.finalized === undefined) {
        if (result.reason === "non-verdaccio-source") {
          // Defensive carve-out: the resolved row is github/local-sourced — the
          // handler owns that install entirely; nothing to gate here.
        } else {
          // No host hook wired in this worker (or the row could not resolve):
          // fail CLOSED — without the pipeline there is no store payload for the
          // native handler to consume, so proceeding would re-open the
          // placeholder-as-success hole for these kinds.
          const undone =
            ensure.ownsRollback && ensure.rowId
              ? ` Afterwards ${await rollbackNonFinalizedCanonicalRow(ensure.rowId, ensure.takeBack)}.`
              : "";
          throw new Error(
            `${op} of ${ref.packageName} could not run the store install pipeline ` +
              `(${result.reason ?? "no-host-hook"}) — the runtime activate hook is not wired in ` +
              `this worker, so no store payload exists for the ${typeId} handler to consume. Run ` +
              `the op through a context that wires the host activate hook (the MCP / app-boot path).${undone}`,
          );
        }
      } else {
        // Defensive: the metadata-only pipeline deps never take the hot-update
        // rollback path, but honor a rolledBack verdict truthfully if one ever
        // surfaces — the update did NOT take.
        if (result.rolledBack === true) {
          const undone =
            ensure.takeBack && ensure.rowId
              ? `; ${await rollbackNonFinalizedCanonicalRow(ensure.rowId, ensure.takeBack)}`
              : "";
          throw new Error(
            `${op} of ${ref.packageName} did NOT take — the new digest was rolled back ` +
              `(${result.reason ?? "unknown"})${result.rollbackComplete === true ? "; the previous version is retained" : " and the durable rollback is INCOMPLETE — manual recovery required"}${undone}.`,
          );
        }
        pipelineFinalizedBeforeHandler = true;
        if (result.assistant && ensure.rowId) declared = { ...result.assistant, rowId: ensure.rowId };
      }
    }

    // 2. Native per-kind handler. For workflow this is the host-injected saga,
    //    which materializes + records provenance + finalizes against the row from
    //    step 1; for the cinatra#793 store-routed kinds it consumes the FINALIZED
    //    store payload from step 1.5. A handler throw propagates — but first:
    //    - if the store pipeline ALREADY FINALIZED (step 1.5), run the
    //      COMPENSATION: a finalized canonical row must never be left ACTIVE with
    //      no run surface (fresh install → archive the row; update → re-fire the
    //      pipeline for the captured PRIOR version);
    //    - otherwise roll back a placeholder row THIS attempt owns, so a failed
    //      handler never leaves a live-but-non-anchorable row.
    try {
      if (op === "update") {
        await handler.update(ref, actor, { rowOwnership: rowAnchor });
      } else {
        await handler.install(ref, actor, options);
      }
    } catch (err) {
      if (pipelineFinalizedBeforeHandler && ensure.rowId) {
        const comp = await compensateHandlerFailureAfterFinalize({
          packageName: ref.packageName,
          orgId: rowOrgId,
          ownerLevel: tierAnchor?.ownerLevel,
          op,
          rowId: ensure.rowId,
          ownsRollback: ensure.ownsRollback,
          capturedPriorVersion,
          takeBack: ensure.takeBack,
          replaced: ensure.replaced,
          // The agent handler put its own agent back before it threw; the skill
          // handler may have registered the new version's skills already.
          registerReplaced:
            typeId === "skill" && ensure.replaced
              ? () =>
                  handler.install(
                    { ...ref, version: ensure.replaced?.version, provenance: ensure.replaced?.source as never },
                    actor,
                    options,
                  )
              : typeId === "skill" && capturedPriorVersion
                ? () => handler.update({ ...ref, version: capturedPriorVersion! }, actor, { rowOwnership: rowAnchor })
                : undefined,
          actor,
        });
        if (!comp.ok) {
          throw new Error(
            `${op} of ${ref.packageName} failed in the ${typeId} handler AFTER the store ` +
              `pipeline finalized (${err instanceof Error ? err.message : String(err)}) — AND the ` +
              `dispatcher compensation ALSO failed (${comp.detail}); manual recovery required: the ` +
              `canonical row may be ACTIVE with no run surface.`,
          );
        }
      } else if (ensure.ownsRollback && ensure.rowId) {
        await rollbackNonFinalizedCanonicalRow(ensure.rowId, ensure.takeBack);
      }
      throw err;
    }

    // HOT-SWAP canonical reconcile (cinatra#670). For an UPDATE of a healthy live
    // row whose kind is NOT pipeline-owned (connector) and NOT saga-owned
    // (workflow) — i.e. agent / skill / any future native-store kind — the native
    // `handler.update` above already upserted the NATIVE store (and, for agent,
    // refreshed dep edges) to the NEW version, but NOTHING has flipped the
    // canonical `installed_extension.source.version`, leaving the source-of-truth
    // row on the OLD version (a half-swapped surface). Flip it here, under the SAME
    // per-package install lock, AFTER the native swap succeeded. A reconcile WRITE
    // failure THROWS (the dispatcher surfaces a truthful "swap did not reconcile"
    // failure rather than a silent half-swap) — the native NEW version stays
    // materialized + the old row is still present (recoverable). Connector +
    // workflow already flip the canonical row themselves (pipeline / saga), so they
    // are excluded to avoid a double-write. needsPipeline is true for an update of a
    // healthy live row (ensure.rowId is that row), so we have the row id.
    if (op === "update" && !KINDS_USING_ACTIVATE_HOOK.has(typeId) && !KINDS_OWNING_CANONICAL_PROVENANCE.has(typeId) && ensure.rowId) {
      const { readInstalledExtensionById } = await import("./canonical-store");
      const { reconcileCanonicalVersionAfterNativeSwap } = await import("./swap-reconcile");
      const row = await readInstalledExtensionById(ensure.rowId);
      if (row) {
        const outcome = await reconcileCanonicalVersionAfterNativeSwap({
          row,
          newVersion: ref.version,
          actorSource: actor.source ?? "dispatcher",
        });
        if (!outcome.reconciled && outcome.reason.startsWith("non-concrete-version")) {
          // A non-concrete update version reached the canonical write — the
          // native store swapped but we refuse to taint the source-of-truth row
          // with a moving tag / placeholder. Surface the truth (the MCP/action
          // surfaces always dispatch a registry-resolved concrete version, so this
          // is a defensive guard, not the normal path).
          throw new Error(
            `update of ${ref.packageName} swapped the native store but could not reconcile the ` +
              `canonical source-of-truth version (${outcome.reason}) — dispatch a registry-resolved ` +
              `concrete version so the canonical row can flip deterministically.`,
          );
        }
      }
    }

    // 3 + 4. For a hot-loadable-module kind (connector), run the REAL-integrity
    //    pipeline via the host activate hook and gate success on its `finalized`.
    //    Workflow/agent/skill/artifact do NOT use this path (workflow's saga
    //    already finalized in step 2; the others ship no runtime module).
    if (!ensure.needsPipeline || !KINDS_USING_ACTIVATE_HOOK.has(typeId)) return declared;

    const { fireExtensionActivate } = await import("./activate-hook");
    // Pass `ref.version` as the REQUESTED install/target version. On an UPDATE the
    // canonical row still carries the OLD version (provenance is rewritten only at
    // the tail of the pipeline), so the host hook MUST use the requested version —
    // otherwise the pipeline re-installs the old version and the new one is never
    // materialized. A fresh install already has `row.source.version === ref.version`.
    const result =
      activateAnchor === undefined
        ? await fireExtensionActivate(ref.packageName, rowOrgId, ref.version)
        : await fireExtensionActivate(ref.packageName, rowOrgId, ref.version, activateAnchor);

    // The activate hook reports two distinct signals from the real pipeline:
    //   - `finalized`: the install committed (real provenance recorded + journal
    //     finalized → the row is trusted-anchorable);
    //   - `activated`: the package was hot-loaded (register(ctx)) in THIS process.
    //
    // For a hot-loadable-module kind (connector) the owner-locked invariant is
    // "install AND update must hot-activate in-process with NO restart". So BOTH
    // signals must be true for the op to report success — a finalized-but-not-
    // activated result is NOT success here (that is the placeholder-as-success
    // regression Findings 1/3 name).
    //
    // finalized === false (a host hook ran but the pipeline did NOT finalize):
    //   the package is NOT anchorable, so the op must report a TRUTHFUL failure
    //   (never a silent success on a non-materialized package). When THIS attempt
    //   owns the row (a fresh install OR a retried broken row), roll it back so a
    //   re-install re-runs the pipeline. For an UPDATE of a previously-healthy row
    //   (ownsRollback:false) we do NOT roll back — the old finalized digest
    //   survives intact (the hot-update path left it in place) — but we still THROW
    //   so update does not report success.
    if (result.finalized === false) {
      if (ensure.ownsRollback && ensure.rowId) {
        const undone = await rollbackNonFinalizedCanonicalRow(ensure.rowId, ensure.takeBack);
        throw new Error(
          `${op} of ${ref.packageName} did not finalize the real-integrity pipeline ` +
            `(${result.reason ?? "unknown"}) — the package is not anchorable; ${undone}.`,
        );
      }
      throw new Error(
        `${op} of ${ref.packageName} did not finalize the real-integrity pipeline ` +
          `(${result.reason ?? "unknown"}) — the new digest is not anchorable; the previous ` +
          `install (if any) was left intact.`,
      );
    }

    // finalized === undefined (no host hook ran — e.g. a worker that never wired
    //   the activate hook): for a connector this is the fail-closed regression
    //   Finding 3 names. The dispatcher reached the hot-loadable-module path
    //   (needsPipeline + a connector kind), so a NEW install MUST hot-activate; a
    //   missing host hook means the running process will NOT pick the package up
    //   without a restart, violating the invariant. Roll back a row THIS attempt
    //   owns (a placeholder the trust anchor refuses anyway) and THROW so the op
    //   reports the truth (the placeholder-as-success path is closed).
    if (result.finalized === undefined) {
      const undone =
        ensure.ownsRollback && ensure.rowId
          ? ` Afterwards ${await rollbackNonFinalizedCanonicalRow(ensure.rowId, ensure.takeBack)}.`
          : "";
      throw new Error(
        `${op} of ${ref.packageName} could not hot-activate in-process ` +
          `(${result.reason ?? "no-host-hook"}) — the runtime activate hook is not wired in this ` +
          `worker, so the package would not load without a restart. Run the op through a context ` +
          `that wires the host activate hook (the MCP / app-boot path).${undone}`,
      );
    }

    // Design B (ATOMIC HOT-UPDATE WITH DURABLE-ROLLBACK-FIRST): rolledBack === true
    //   means this was an UPDATE whose NEW digest failed live activation and the
    //   install was rolled back to the previous version. THROW so the op reports the
    //   truthful "update did not take" failure (never a silent success).
    //
    //   HIGH 3 — the rollback may be CLEAN or only PARTIAL:
    //     - rollbackComplete === true: EVERY durable restore step (OLD provenance +
    //       journal + grant) succeeded → the previous version is fully retained +
    //       remains anchorable. Calm "previous version retained, re-attempt later".
    //     - rollbackComplete !== true: ≥1 durable restore step FAILED → the durable
    //       state is only PARTIALLY restored. We must NOT calmly claim the previous
    //       version is retained. Throw a LOUD manual-recovery error (the OLD digest
    //       is still quarantined/restorable on disk + boot-recoverable, but the
    //       durable anchor is inconsistent and an operator must reconcile it).
    if (result.rolledBack === true) {
      const undone =
        ensure.takeBack && ensure.rowId
          ? await rollbackNonFinalizedCanonicalRow(ensure.rowId, ensure.takeBack)
          : null;
      if (result.rollbackComplete !== true) {
        throw new Error(
          `${op} of ${ref.packageName} FAILED and the durable rollback is INCOMPLETE — ` +
            `manual recovery required (the previous digest is quarantined/restorable on disk and ` +
            `boot-recoverable, but at least one durable restore step did not complete: ` +
            `${result.reason ?? "unknown"}). Reconcile the install's durable anchor (provenance / ` +
            `install-op journal / host-port grant) before re-attempting the update.` +
            (undone ? ` Afterwards ${undone}.` : ""),
        );
      }
      throw new Error(
        `${op} of ${ref.packageName} did NOT take — the new digest failed live activation ` +
          `(${result.reason ?? "unknown"}) and the install was durably rolled back to the ` +
          `previous version${undone ? `; ${undone}` : ", which is retained and remains active"}. ` +
          `Re-attempt the ${op} once the new version is fixed.`,
      );
    }

    // finalized === true but NOT activated. The pipeline committed, so the row is
    // real and anchorable, yet the package did not register in THIS process.
    //
    // There is no such thing as an acceptable committed-but-unactivated install.
    // Hot install is the platform contract: a marketplace install must be usable
    // in the running process. A live row that serves nothing does not merely
    // fail to work, it takes the identity of the package away from the version
    // bundled in the image, so the operator loses the working implementation too.
    //
    // The pre-finalize probe now proves activation for fresh installs as well as
    // updates, so reaching here means activation failed AFTER the commit. That is
    // compensated, never described: archive the row this install created and put
    // the bundled implementation back in service. Then report the failure, naming
    // the exact reason the activation was refused.
    if (!result.activated) {
      const compensation = await compensatePostCommitActivationFailure(
        ref.packageName,
        ensure.rowId,
        actor,
        ensure.takeBack,
      );
      throw new Error(
        `${op} of ${ref.packageName} committed but could not activate in this process ` +
          `(${result.reason ?? "unknown"}). ${compensation}`,
      );
    }
  }

  // Uninstall (P5, cinatra#1130 — ROW-SCOPED + standing-gated):
  //   0. resolve the SINGLE actor-org row + gate destructive-write standing
  //      over it (fail-closed; NoAddressableRowError never falls through).
  //   1. ORG-ADMIN parity → the SOFT (archive) path ONLY: canonical-row-scoped,
  //      preserves the row, fires NONE of the package-global destructive hooks
  //      (handler.uninstall / removeReferencingRunRows / fireExtensionDataTeardown).
  //   2. PLATFORM ADMIN → today's predicate-driven behavior:
  //      a. checkDependents may throw ActiveDependentError (active dep blocks)
  //      b. archived dep exists / extensionHasBeenUsed → archive (row-scoped)
  //      c. otherwise → package-global hard-delete (platform-admin-only).
  async uninstall(
    typeId: string,
    ref: PackageRef,
    actor: Actor,
    options?: {
      rowSelector?: LifecycleRowSelector | null;
      /** An install follows: archive nothing when that install would be refused. */
      reinstall?: boolean;
    },
  ): Promise<void> {
    // cinatra#1837 R4a: hold the install-lifecycle lock over the WHOLE
    // uninstall (soft-archive + hard-delete branches) so a concurrent
    // install/update cannot interleave with claim retirement. Re-entrant via ALS
    // (the nested handler.archive / handler.uninstall acquire is a no-op).
    const { withInstallLock } = await import("@cinatra-ai/agents");
    return withInstallLock(ref.packageName, () =>
      this._uninstallLocked(typeId, ref, actor, options),
    );
  }

  private async _uninstallLocked(
    typeId: string,
    ref: PackageRef,
    actor: Actor,
    options?: {
      rowSelector?: LifecycleRowSelector | null;
      /** An install follows: archive nothing when that install would be refused. */
      reinstall?: boolean;
    },
  ): Promise<void> {
    // Locked-row protection is enforced at the dispatcher layer.
    await assertNoLockedCanonicalRow(ref.packageName, "uninstall");
    // Closure: refuse uninstall if an active dependent requires this package
    // (package-wide over-block — the safe direction across every scope).
    await assertCanonicalArchiveClosure(ref.packageName);
    const handler = this.resolve(typeId);
    const { resolveLifecycleTargetRow, isPlatformAdminActor } = await import(
      "./lifecycle-target-resolver"
    );
    // Resolve to the single TARGET row + gate standing FIRST — an org admin can
    // only ever reach their own org's row (the primary bound; the standing check
    // is the safety net under it). cinatra#2698: `rowSelector` is the operator's
    // explicit anchor-tier choice where more than one row is addressable; absent
    // it, a multi-row scope refuses rather than guessing.
    const row = await resolveLifecycleTargetRow(
      ref.packageName,
      actor,
      options?.rowSelector,
    );
    await assertNobodyOnlySignsInThrough(
      ref.packageName, "uninstall", isPlatformAdminActor(actor) ? undefined : row.id,
    );
    const { fireExtensionCapabilityTeardown } = await import("./capability-teardown-hook");

    // ORG-ADMIN parity: uninstall routes to the SOFT (archive) path only. The
    // hard-delete branch's handler.uninstall (deletes the agent template / skill
    // package by NAME) + fireExtensionDataTeardown are package-global, so an org
    // admin never reaches them — their uninstall archives their org's row.
    if (!isPlatformAdminActor(actor)) {
      if (options?.reinstall) await assertInstallCanFollow(ref.packageName, row);
      await handler.archive(ref, actor);
      // cinatra#1454: FAIL-CLOSED artifact claim archival BEFORE the durable row
      // transition — an archive that cannot retire the extension's type claims /
      // governed rows aborts here rather than archiving the row and leaving them
      // live. A no-op for non-artifact kinds.
      await fireArtifactClaimArchivalForRow(typeId, row, ref, actor);
      await syncCanonicalRowTransition(row, "archive", actor);
      // cinatra#1628 (S11a): archive this (package, org)'s extension dashboards on
      // the committed archive transition (re-homes the step W5/#1035 dropped).
      // Org-scoped via `row.organizationId` — never the org-less teardown hook.
      // Awaited + idempotent + best-effort (the reader gate + migration sweep
      // backstop it).
      {
        const { fireExtensionDashboardLifecycle } = await import("./dashboard-lifecycle-hook");
        await fireExtensionDashboardLifecycle({
          packageName: ref.packageName,
          organizationId: row.organizationId,
          transition: "archive",
          actorPrincipalId: actor.userId,
        });
      }
      // F9 (cinatra#1277): NO package-global capability teardown on the
      // org-admin SOFT path. `fireExtensionCapabilityTeardown` deregisters the
      // package's in-memory register(ctx) registrations PACKAGE-GLOBALLY (the
      // registries are keyed by package name with no org dimension — per-org
      // in-process registration is not modelled), so firing it here would drop
      // the package's MCP tools / capability providers / ctx.ui / object-types /
      // cubes/portlets for EVERY org in the running worker on an org-X admin's
      // ordinary soft action — a cross-org runtime-availability bleed. The
      // durable row transition above is correctly org-X-scoped; the surviving
      // orgs' rows keep the package live in-process, and org-X's archived row
      // gates its own availability at the serve/resolve boundary + re-establishes
      // from surviving rows on the next boot/activate. The package-global
      // teardown stays reserved for platform-admin standing (the platform-admin
      // archive / hard-delete branches below) and the genuine full-removal paths
      // (forceDelete / purge).
      return;
    }

    // PLATFORM ADMIN — predicate-driven (retains today's reach).
    const cascade = await checkDependents(ref); // throws ActiveDependentError if active dep
    const used = await extensionHasBeenUsed(ref);
    if (used || cascade.archivedDependentExists) {
      if (options?.reinstall) await assertInstallCanFollow(ref.packageName, row);
      await handler.archive(ref, actor);
      // cinatra#1454: FAIL-CLOSED artifact claim archival before the durable row
      // transition (see the org-admin branch above). A no-op for non-artifact kinds.
      await fireArtifactClaimArchivalForRow(typeId, row, ref, actor);
      await syncCanonicalRowTransition(row, "archive", actor);
      // cinatra#1628 (S11a): org-scoped dashboard archival on the committed
      // archive transition (see the org-admin branch above for rationale).
      {
        const { fireExtensionDashboardLifecycle } = await import("./dashboard-lifecycle-hook");
        await fireExtensionDashboardLifecycle({
          packageName: ref.packageName,
          organizationId: row.organizationId,
          transition: "archive",
          actorPrincipalId: actor.userId,
        });
      }
      // Process-local deregistration (in-memory only; DB rows preserved,
      // archive is restorable). Best-effort + host-injected (no-op in workers).
      fireExtensionCapabilityTeardown(ref.packageName);
      return;
    }
    // HARD-DELETE (platform-admin-only): handler.uninstall + data-teardown are
    // package-global, so the canonical cleanup is the EXPLICIT platform-admin-
    // only per-row bulk (not the retired fan-out).
    //
    // Pre-destruction provenance parity with forceDelete (cinatra#1276): this
    // package-global hard-delete tears down the handler backing AND fires
    // durable teardown of org-scoped rows below, so it records the SAME richer
    // provenance entry forceDelete writes — destroyed-row snapshot + computed
    // dangling references + the resolved-row identities of every canonical row
    // removed — written BEFORE the destructive calls so a provenance-write
    // failure aborts the destroy (no silent deletion without a provenance
    // trail). Unlike forceDelete, this branch is reached only when the extension
    // was never used (no run history), so there are no RESTRICT-FK source rows
    // to pre-clean here.
    const { readAgentTemplateByPackageName } = await import("@cinatra-ai/agents");
    const snapshot = await readAgentTemplateByPackageName(ref.packageName);
    const { computeDanglingReferences, writeExtensionLifecycleAuditEntry } =
      await import("./audit-log");
    const danglingReferences = await computeDanglingReferences(ref);
    const { readInstalledExtensionsByPackageName } = await import("./canonical-store");
    const { resolvedRowIdentity } = await import("./lifecycle-target-resolver");
    const affectedRows = (
      await readInstalledExtensionsByPackageName(ref.packageName)
    ).map(resolvedRowIdentity);
    await writeExtensionLifecycleAuditEntry({
      actor,
      operation: "uninstall",
      packageRef: ref,
      destroyedRowSnapshot: snapshot ?? null,
      danglingReferences,
      resolvedRows: affectedRows,
    });
    // cinatra#1837 R2: FAIL-CLOSED ALL-SCOPES artifact claim retirement BEFORE
    // the package-global backing destruction — retire claims + archive governed
    // rows across every ORG scope (platform deferred, R1), or abort the destroy
    // (no orphaned live claim). A no-op for non-artifact kinds.
    await fireArtifactClaimArchivalAllScopesForPackage(typeId, ref, actor);
    await handler.uninstall(ref, actor);
    // The settings and secrets go BEFORE the install records, and must go: a step
    // that fails or is interrupted leaves a record, so a second uninstall can
    // delete what is left. The backing goes first: a refused one leaves the
    // settings of a package that stays.
    const { fireExtensionDataTeardown } = await import("./data-teardown-hook");
    const { dataDeleted } = await fireExtensionDataTeardown(ref.packageName);
    if (!dataDeleted) {
      throw new Error(`The stored settings of ${ref.packageName} could not be deleted. Uninstall it again.`);
    }
    await syncCanonicalPackageGlobalTransition(ref.packageName, "uninstall", actor);
    // Process-local deregistration — fires for the HARD-DELETE branch too (then
    // the durable teardown below removes DB rows).
    fireExtensionCapabilityTeardown(ref.packageName);
    // Durable teardown of this package's org-scoped settings/secrets rows, once
    // more: for what was saved since the first one above. Fires
    // ONLY in this HARD-DELETE branch — NOT the archive branch above, which
    // preserves run history and is restorable. Awaited + idempotent + best-effort.
    //
    // NO teardown context is passed, deliberately: this branch is reached only
    // when the extension was never USED (the predicate above routes anything
    // with run history to archive), so there are no run rows and therefore no
    // sandbox jobs or workspaces bound to them — see the FK note above.
    await fireExtensionDataTeardown(ref.packageName);
  }

  // Explicit archive (no predicate/cascade — user-initiated). ROW-SCOPED +
  // standing-gated (P5): resolve the single actor-org row, gate write standing
  // over it, then transition exactly that row (never the package-wide fan-out).
  async archive(
    typeId: string,
    ref: PackageRef,
    actor: Actor,
    options?: { rowSelector?: LifecycleRowSelector | null },
  ): Promise<void> {
    // cinatra#1837 R4a: hold the install-lifecycle lock over the WHOLE explicit
    // archive so a concurrent install/update cannot interleave with claim
    // retirement. Re-entrant via ALS.
    const { withInstallLock } = await import("@cinatra-ai/agents");
    return withInstallLock(ref.packageName, () =>
      this._archiveLocked(typeId, ref, actor, options),
    );
  }

  private async _archiveLocked(
    typeId: string,
    ref: PackageRef,
    actor: Actor,
    options?: { rowSelector?: LifecycleRowSelector | null },
  ): Promise<void> {
    // Locked-row protection is enforced at the dispatcher layer:
    // reject archive if ANY canonical row for this package is locked
    // (package-wide over-block — standing-agnostic, the safe direction).
    await assertNoLockedCanonicalRow(ref.packageName, "archive");
    // Closure: refuse archive if an active dependent requires this package.
    await assertCanonicalArchiveClosure(ref.packageName);
    const { resolveLifecycleTargetRow, isPlatformAdminActor } = await import(
      "./lifecycle-target-resolver"
    );
    const row = await resolveLifecycleTargetRow(
      ref.packageName,
      actor,
      options?.rowSelector,
    );
    // A platform archive drops registrations even when another row survives.
    await assertNobodyOnlySignsInThrough(
      ref.packageName, "archive", isPlatformAdminActor(actor) ? undefined : row.id,
    );
    await this.resolve(typeId).archive(ref, actor);
    // cinatra#1454: FAIL-CLOSED artifact claim archival before the durable row
    // transition — retire the extension's type claims + archive its governed rows,
    // or abort the archive. A no-op for non-artifact kinds.
    await fireArtifactClaimArchivalForRow(typeId, row, ref, actor);
    await syncCanonicalRowTransition(row, "archive", actor);
    // cinatra#1628 (S11a): archive this (package, org)'s extension dashboards on
    // the committed explicit-archive transition. Org-scoped, awaited, idempotent,
    // best-effort (the reader gate + migration sweep backstop it).
    {
      const { fireExtensionDashboardLifecycle } = await import("./dashboard-lifecycle-hook");
      await fireExtensionDashboardLifecycle({
        packageName: ref.packageName,
        organizationId: row.organizationId,
        transition: "archive",
        actorPrincipalId: actor.userId,
      });
    }
    // Process-local deregistration of the package's in-memory register(ctx)
    // registrations so an explicitly-archived extension stops being
    // listable/invocable/resolvable in the running process without a restart.
    // DB rows are PRESERVED (archive is restorable). Best-effort + host-injected.
    //
    // F9 (cinatra#1277): GATED on platform-admin standing. The teardown is
    // package-global (the in-memory registries are keyed by package name with no
    // org dimension — per-org in-process registration is not modelled), so an
    // org-admin's row-scoped archive of THEIR org's row must NOT fire it, or it
    // would drop the package's capability surfaces for every OTHER org in the
    // running worker (cross-org runtime-availability bleed). The org-X row
    // transition above is correctly scoped; surviving orgs keep the package live
    // in-process and org-X re-establishes from surviving rows on boot/activate.
    // A platform admin retains instance-wide reach, so their archive still fires
    // the package-global teardown.
    if (isPlatformAdminActor(actor)) {
      const { fireExtensionCapabilityTeardown } = await import("./capability-teardown-hook");
      fireExtensionCapabilityTeardown(ref.packageName);
    }
  }

  // Explicit restore. Re-activates the archived canonical row AND — for a hot-
  // loadable-module kind (connector) — RE-REGISTERS the package in-process via
  // the activate hook (Finding 5). Archive/uninstall tears down the package's
  // in-memory register(ctx) registrations, so flipping the status back to active
  // is NOT enough: without re-registering, a restored connector stays
  // non-listable/non-invocable in the running process until the next boot. The
  // activate path is idempotent (re-materialize is SRI-checked against the already-
  // finalized digest; the in-memory registries replace by id/name) and does NOT
  // re-record a new version's provenance.
  async restore(
    typeId: string,
    ref: PackageRef,
    actor: Actor,
    options?: { rowSelector?: LifecycleRowSelector | null },
  ): Promise<void> {
    // cinatra#1837 R4a: hold the install-lifecycle lock over the WHOLE restore —
    // the same lock install/update/uninstall/archive/forceDelete take — so no
    // concurrent install/update can interleave with the claim reactivation.
    // Re-entrant via ALS (a nested handler acquire is a no-op).
    const { withInstallLock } = await import("@cinatra-ai/agents");
    return withInstallLock(ref.packageName, () =>
      this._restoreLocked(typeId, ref, actor, options),
    );
  }

  private async _restoreLocked(
    typeId: string,
    ref: PackageRef,
    actor: Actor,
    options?: { rowSelector?: LifecycleRowSelector | null },
  ): Promise<void> {
    // Closure: refuse restore if the restored extension's required deps are
    // archived/missing (a restore operates on a row whose .dependencies are
    // already materialized, so a forward closure check is meaningful).
    await assertCanonicalRestoreClosure(ref.packageName);
    // ROW-SCOPED + standing-gated (P5): resolve the single actor-org row + gate
    // write standing before re-activating exactly that row.
    const { resolveLifecycleTargetRow } = await import("./lifecycle-target-resolver");
    const row = await resolveLifecycleTargetRow(
      ref.packageName,
      actor,
      options?.rowSelector,
    );
    await this.resolve(typeId).restore(ref, actor);
    // cinatra#1837 R3: FAIL-CLOSED artifact claim REACTIVATION before the durable
    // `activate` transition — reactivate the retired `objectTypes` claims + re-
    // register the type surface so the restored type is live + bindable the
    // instant the row flips active (no boot cycle). A failed reactivation THROWS
    // and aborts the restore (the row stays archived). A no-op for non-artifact
    // kinds; a NULL-org (platform) restore defers with a diagnostic (R1).
    await fireArtifactClaimReactivationForRow(typeId, row, ref, actor);
    await syncCanonicalRowTransition(row, "activate", actor);
    // cinatra#1628 (S11a): un-archive this (package, org)'s extension dashboards on
    // the committed restore transition — the symmetric inverse of the archive
    // fires above. Org-scoped, awaited, idempotent, best-effort.
    {
      const { fireExtensionDashboardLifecycle } = await import("./dashboard-lifecycle-hook");
      await fireExtensionDashboardLifecycle({
        packageName: ref.packageName,
        organizationId: row.organizationId,
        transition: "restore",
        actorPrincipalId: actor.userId,
      });
    }

    // Only a hot-loadable-module kind re-registers in-process; other kinds ship no
    // runtime module (their handler.restore already re-surfaced them).
    if (!KINDS_USING_ACTIVATE_HOOK.has(typeId)) return;
    // cinatra#2698 (S4, change 2): the re-activation binds the RESOLVED ROW's
    // OWN ANCHOR — never `actor.orgId`. The two agreed only while the resolver
    // was org-equality-only; now that a platform admin addresses an org-NULL
    // workspace row from an org-scoped session, the actor's org would send the
    // host hook looking for a row in THAT organization — it would find none (or,
    // worse, that org's unrelated row) and the restore would re-activate the
    // canonical row while re-registering nothing, or the wrong thing. The anchor
    // is the full identity: the row's org AND its `owner_level`, which is what
    // separates a product-installed workspace row from a bundled platform anchor
    // at the same org-NULL scope.
    const orgId = row.organizationId ?? null;
    const { fireExtensionActivate } = await import("./activate-hook");
    // A restore re-activates the EXISTING finalized digest (no version change), so
    // `ref.version` matches the row's recorded version — pass it for consistency
    // with the install/update path (the host hook falls back to the row's version).
    // Same narrow rule as the install/update path: the tier is forwarded only
    // where it can change which row the host resolves — and never as a trailing
    // `undefined`, so a restore of an org row makes the byte-identical 3-arg call.
    const restoreAnchor =
      orgId === null && row.ownerLevel === "workspace"
        ? { ownerLevel: row.ownerLevel }
        : undefined;
    const result =
      restoreAnchor === undefined
        ? await fireExtensionActivate(ref.packageName, orgId, ref.version)
        : await fireExtensionActivate(ref.packageName, orgId, ref.version, restoreAnchor);
    // A restore must surface a re-registration failure (so the user is not told
    // "restored" when the package did not load in-process). We never roll the row
    // back — a restored healthy install stays active (the boot loader is the
    // durable path); we THROW so the op reports the truth. `finalized:undefined`
    // (no host hook wired in this worker) is also a failure for a connector — the
    // package would not load without a restart.
    if (result.finalized === false || result.finalized === undefined || !result.activated) {
      throw new Error(
        `restore of ${ref.packageName} re-activated the canonical row but did NOT re-register ` +
          `in-process (${result.reason ?? "unknown"}) — the package will load on the next boot but ` +
          `did not load without a restart this call. The restored install was left active.`,
      );
    }
  }

  // forceDelete: capture snapshot + dangling refs,
  // write audit row BEFORE destructive op (failure aborts destruction),
  // then hard-delete via handler.uninstall (bypasses cascade — by design).
  //
  // The agent_templates table is the target of five RESTRICT
  // FKs (agent_runs, agent_versions, agent_template_versions,
  // agent_registry_entries, agent_forks). The handler.uninstall() path
  // calls deleteAgentTemplate() which would raise 23503 foreign_key_violation
  // for any template that has run history — exactly the rows force_delete is
  // meant to handle. Pre-clean the FK sources here at the dispatcher layer
  // (NOT inside the handler — handlers stay pure mechanics) so the
  // destructive escape hatch actually destructs. Provenance is preserved by
  // the audit row written above (destroyed_row_snapshot + dangling_references).
  async forceDelete(
    typeId: string,
    ref: PackageRef,
    actor: Actor,
    reason?: string,
  ): Promise<{ danglingReferences: DanglingReferences }> {
    // Locked-row protection is enforced at the dispatcher layer.
    await assertNoLockedCanonicalRow(ref.packageName, "force_delete");
    // PLATFORM-ADMIN-ONLY (P5, F8): removeReferencingRunRows, handler.uninstall
    // (deletes the agent template / skill package by NAME), and
    // fireExtensionDataTeardown are ALL package-global. An org admin is refused
    // with ZERO row changes — BEFORE the audit write / FK pre-clean / any
    // mutation. (System-extension protection above already ran.)
    const {
      isPlatformAdminActor,
      PlatformAdminRequiredError,
      resolvedRowIdentity,
    } = await import("./lifecycle-target-resolver");
    if (!isPlatformAdminActor(actor)) {
      throw new PlatformAdminRequiredError("force_delete");
    }
    const handler = this.resolve(typeId);
    const { readAgentTemplateByPackageName, removeReferencingRunRows, withInstallLock } =
      await import("@cinatra-ai/agents");
    // Hold the per-package install lock around the WHOLE forceDelete
    // transaction (audit + FK pre-clean + uninstall).
    // The pre-clean must not race a concurrent install of the same package
    // that could recreate referencing rows between pre-clean and the delete
    // inside handler.uninstall. handler.uninstall acquires the same lock
    // re-entrantly via AsyncLocalStorage — no deadlock.
    return withInstallLock(ref.packageName, async () => {
      await assertNobodyOnlySignsInThrough(ref.packageName, "force_delete");
      const snapshot = await readAgentTemplateByPackageName(ref.packageName);
      const { computeDanglingReferences, writeExtensionLifecycleAuditEntry } =
        await import("./audit-log");
      const danglingReferences = await computeDanglingReferences(ref);
      // Capture the resolved-row identities (every canonical row this package-
      // global destruction removes) for audit provenance.
      const { readInstalledExtensionsByPackageName } = await import("./canonical-store");
      const affectedRows = (
        await readInstalledExtensionsByPackageName(ref.packageName)
      ).map(resolvedRowIdentity);
      // Audit BEFORE destruction — a write failure aborts the op (no silent destruction).
      await writeExtensionLifecycleAuditEntry({
        actor,
        operation: "force_delete",
        packageRef: ref,
        destroyedRowSnapshot: snapshot ?? null,
        danglingReferences,
        resolvedRows: affectedRows,
        ...(reason !== undefined ? { reason } : {}),
      });
      // Pre-clean the FK source rows so the RESTRICT FKs do not block
      // deleteAgentTemplate() inside handler.uninstall. Skip when no template
      // row exists (snapshot === null) — there is nothing to dereference.
      // The deleted run ids travel to the data-teardown hook below: the
      // execution plane needs them to cancel queued sandbox work and collect
      // retained run workspaces, and by the time that hook fires these rows no
      // longer exist to be looked up (cinatra#1705 AC9).
      let teardownContext: ExtensionDataTeardownContext | undefined;
      if (snapshot) {
        const removed = await removeReferencingRunRows(snapshot.id);
        if (removed.runIds.length > 0) {
          teardownContext = {
            runIds: removed.runIds,
            runIdsTruncated: removed.runIdsTruncated,
          };
        }
      }
      // cinatra#1837 R2: FAIL-CLOSED ALL-SCOPES artifact claim retirement BEFORE
      // the package-global backing destruction (see the hard-delete branch) —
      // retire across every ORG scope (platform deferred, R1) or abort. A no-op
      // for non-artifact kinds. Inside the held install lock (package serialized).
      await fireArtifactClaimArchivalAllScopesForPackage(typeId, ref, actor);
      await handler.uninstall(ref, actor, { force: true }); // hard-delete; cascade bypassed by design
      // Drop the canonical manifest row(s) — EXPLICIT platform-admin-only per-row
      // cleanup (this method is platform-admin-gated above), so no sibling org
      // row is left active pointing at the now-deleted package backing.
      await syncCanonicalPackageGlobalTransition(ref.packageName, "force_delete", actor);
      // Process-local deregistration of the package's in-memory register(ctx)
      // registrations so a force-deleted extension stops being
      // listable/invocable/resolvable without a restart. Best-effort + host-injected.
      const { fireExtensionCapabilityTeardown } = await import("./capability-teardown-hook");
      fireExtensionCapabilityTeardown(ref.packageName);
      // Durable teardown of org-scoped settings/secrets rows.
      const { fireExtensionDataTeardown } = await import("./data-teardown-hook");
      await fireExtensionDataTeardown(ref.packageName, teardownContext);
      return { danglingReferences };
    });
  }

  async validate(typeId: string, spec: unknown): Promise<ValidationResult> {
    const handler = this.resolve(typeId);
    if (!handler.validate) return { valid: true };
    return handler.validate(spec);
  }

  /** For use in tests only — resets all registered handlers. */
  _resetForTesting(): void {
    this.handlers.clear();
  }
}

export const extensionRegistry = new ExtensionRegistryImpl();

// Cross-kind dependency lifecycle machinery (pure; consumed by install/uninstall
// lifecycle callers and acceptance tests).
export {
  buildCrossKindGraph,
  resolveInstall,
  decideUninstall,
  detectCycles,
  checkAuthoringRecursionBudget,
  DEFAULT_AUTHORING_RECURSION_BUDGET,
} from "./cross-kind-dep-graph";
export type {
  CrossKindNode,
  CrossKindGraph,
  InstallResolution,
  UninstallDecision,
  RecursionCheck,
} from "./cross-kind-dep-graph";

// NOTE: the declared-vs-used dependency closure VALIDATOR (engineering#422,
// `./dependency-declaration-validator`) is deliberately NOT re-exported from
// this barrel. It is a pure leaf consumed DIRECTLY by a plain-node CI gate
// (PR-3) and the central pre-promotion sweep (PR-2) — adding it to the
// server-only barrel would pull it into every host route's reachable graph
// (the route-graph ratchet). Import it from its module path instead.

// True-IoC split-brain guard.
// Host-injected in-memory capability teardown hook (purge fires it after the DB
// delete commits) + the effective-status reader used by the StaticBundleLoader
// explicit-retired-row gate.
export {
  setExtensionCapabilityTeardownHook,
  fireExtensionCapabilityTeardown,
} from "./capability-teardown-hook";
export type { ExtensionCapabilityTeardownHook } from "./capability-teardown-hook";
// Hot-activate seam (symmetric to the capability teardown hook above).
// Host-injected in-process activator; the dispatcher fires it after a
// verdaccio-source NEW install commits (no restart needed).
export {
  setExtensionActivateHook,
  fireExtensionActivate,
} from "./activate-hook";
export type {
  ExtensionActivateHook,
  ExtensionActivateAnchor,
  ExtensionActivateResult,
} from "./activate-hook";
// Install-op JOURNAL-phase reader seam. Host-injected; the dispatcher
// consults it so the rollback + re-run decisions catch the provenance-before-
// finalize window (real integrity recorded, journal not yet finalized) — not just
// placeholder integrity.
export {
  setExtensionInstallOpPhaseReader,
  readExtensionInstallOpPhase,
} from "./install-op-phase-hook";
export type { ExtensionInstallOpPhaseReader } from "./install-op-phase-hook";
export {
  setExtensionDataTeardownHook,
  fireExtensionDataTeardown,
} from "./data-teardown-hook";
export type {
  ExtensionDataTeardownContext,
  ExtensionDataTeardownHook,
} from "./data-teardown-hook";
// Org-scoped dashboard archive/restore seam (cinatra#1628, S11a). Host-injected;
// the dispatcher fires it after a ROW-SCOPED archive/restore transition commits,
// re-homing the dashboard-archival step W5/#1035 dropped — with exact
// (install, org) identity, NOT the org-less capability teardown hook.
export {
  setExtensionDashboardLifecycleHook,
  fireExtensionDashboardLifecycle,
} from "./dashboard-lifecycle-hook";
export type {
  ExtensionDashboardLifecycleHook,
  ExtensionDashboardLifecycleTransition,
} from "./dashboard-lifecycle-hook";
// FAIL-CLOSED artifact claim-archival seam (cinatra#1454). Host-injected; the
// dispatcher fires it for `kind:"artifact"` BEFORE it commits the archive/uninstall
// row transition, so a failure (or an unwired host) aborts the archive rather than
// leaving the extension's `objectTypes` claims / governed rows live. Retirement is
// the durable half of the claim lifecycle (`retireArtifactExtensionClaims`).
export {
  setExtensionArtifactClaimArchivalHook,
  fireExtensionArtifactClaimArchival,
} from "./artifact-claim-lifecycle-hook";
export type {
  ExtensionArtifactClaimArchivalHook,
  ExtensionArtifactClaimArchivalInput,
} from "./artifact-claim-lifecycle-hook";
// FAIL-CLOSED artifact claim-REACTIVATION seam (cinatra#1837 R3). Host-injected;
// the dispatcher fires it for `kind:"artifact"` in restore() BEFORE the row flips
// active, so a failed reactivation aborts the restore rather than leaving the row
// active with dead claims.
export {
  setExtensionArtifactClaimReactivationHook,
  fireExtensionArtifactClaimReactivation,
} from "./artifact-claim-lifecycle-hook";
export type {
  ExtensionArtifactClaimReactivationHook,
  ExtensionArtifactClaimReactivationInput,
} from "./artifact-claim-lifecycle-hook";
// FAIL-CLOSED ALL-SCOPES artifact claim-archival seam (cinatra#1837 R2). Fired for
// `kind:"artifact"` on a package-global destruction (hard-delete / forceDelete)
// BEFORE the backing is destroyed, so an incomplete retirement aborts the destroy.
export {
  setExtensionArtifactClaimArchivalAllScopesHook,
  fireExtensionArtifactClaimArchivalAllScopes,
} from "./artifact-claim-lifecycle-hook";
export type {
  ExtensionArtifactClaimArchivalAllScopesHook,
  ExtensionArtifactClaimArchivalAllScopesInput,
} from "./artifact-claim-lifecycle-hook";
// OPTIONAL, BEST-EFFORT org-name resolver (OWNER RULING 2026-07-22, groganz).
// Host-injected; used to enrich the platform-scope archive/restore refusal's
// migration list with org names. Unwired / failing → id-only (never fails closed).
export {
  setExtensionArchiveOrgNameResolver,
  resolveExtensionArchiveOrgNames,
} from "./artifact-claim-lifecycle-hook";
export type { ExtensionArchiveOrgNameResolver } from "./artifact-claim-lifecycle-hook";
export { readEffectiveStatusByPackageNames } from "./canonical-store";

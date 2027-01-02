import "server-only";

// ---------------------------------------------------------------------------
// Extension settings page (design §V "Extension settings") — data loader.
//
// Opened from an installed card's Settings action. Resolves the SAME installed
// row the card renders (loadInstalledCardRows), so displayName / vendor /
// version / status never disagree with the card, binds the lifecycle server
// actions, computes the locked / system disabled-action reasons (#1036), loads
// the marketplace vendor status + the access policy, then hands everything to
// the presentational ExtensionSettingsView. Admin-only.
// ---------------------------------------------------------------------------

import type { ReactNode } from "react";
import { notFound, redirect } from "next/navigation";
import { requireAdminSession } from "@/lib/auth-session";
import { connectorCatalogDefaultVisibility } from "@/lib/connector-access-config-host";
import { readOrgsWithTeamsForUserActiveOnly, readProjectsForUser } from "@/lib/better-auth-db";
import type { AvailableScopes } from "@/components/access-scope";
import { readMarketplaceVendorStatus } from "@/app/configuration/environment/marketplace-publish-actions";
import type { AgentAuthPolicyVisibility } from "@cinatra-ai/agents/auth-policy";
import { normalizeVisibilitySelection } from "@cinatra-ai/agents/auth-policy-types";
import { loadInstalledCardRows } from "./installed-rows";
import type { ExtensionKind } from "../canonical-types";
import type { ExtensionKind as PermissionResourceKind } from "../permissions-kind-hooks";
import { readExtensionAccessPolicy } from "../permissions-store";
import { saveExtensionAccessPolicy } from "../permissions-actions";
import { DEFAULT_EXTENSION_ACCESS_POLICY } from "../enforce-extension-access";
import {
  ACCESS_POLICY_KINDS,
  VALID_SETTINGS_KINDS,
  canPublishToMarketplace,
  isRegisteredMarketplaceVendor,
  resolveServingState,
  resolveSettingsAffordances,
  resolveShownAccessVisibility,
  resolveUpdateRow,
} from "./extension-settings-model";
// §V Maintenance · Update — the SAME state derivation the §III card chip uses
// (cached update read model → chip state), so the settings row and the card
// can never disagree on an extension's update status.
import { deriveExtensionCompatState } from "@/lib/extension-compat-badge";
import { readInstalledUpdateReadouts } from "@/lib/extension-update-read-model-store";
import { deriveInstalledUpdateChipState, registryComparableVersion } from "./installed-update-chip";
import {
  archiveExtensionPackageFormAction,
  forceDeleteExtensionPackageFormAction,
  reinstallLatestFormAction,
  retryExtensionActivationFormAction,
  rollBackExtensionToBundledFormAction,
  restoreExtensionPackageFormAction,
  updateExtensionPackageFormAction,
} from "../actions";
// cinatra#2416 — the per-affordance capability comes from the module that
// ENFORCES it, evaluated against the actor built by the SAME builder the form
// actions use. Nothing about the addressing rule is re-derived here or shipped
// to the client.
import { buildLifecycleActorFromSession } from "../lifecycle-actor";
import { canSubmitInstalledContents } from "../marketplace-submit";
import { submitExtensionForReviewAction } from "../marketplace-submit-action";
import {
  describeLifecycleCapabilities,
  lifecycleRowSelectorFor,
} from "../lifecycle-target-resolver";
import { readUpdateTarget } from "../update-target";
import { ExtensionAccessControl } from "./extension-access-control";
import { ExtensionSettingsView } from "./extension-settings-view";

/** My extension submissions, where the pending review is followed. */
const MARKETPLACE_SUBMISSIONS_PATH = "/configuration/marketplace/submissions";

export async function ExtensionSettingsScreen({
  kind,
  packageName,
}: {
  kind: string;
  packageName: string;
}) {
  const session = await requireAdminSession();
  if (!VALID_SETTINGS_KINDS.includes(kind as ExtensionKind)) notFound();
  const extKind = kind as ExtensionKind;

  const { active, archived } = await loadInstalledCardRows(session);
  const row = [...active, ...archived].find(
    (r) => r.kind === extKind && r.packageName === packageName,
  );
  if (!row) notFound();

  const canonical = row.canonical;
  const rawVersion = row.rawVersion;
  const versionKnown = Boolean(rawVersion);
  const packageVersion = rawVersion ?? "";

  // §V Maintenance · Update row: derive the update state EXACTLY as the §III
  // card chip does (cached read model + the newer version's ABI compat), then
  // spell it out as the row's description (resolveUpdateRow). This page is
  // where the explanatory wording lives — the card carries at most the chip
  // (owner direction 2026-07-12). Best-effort: a read failure degrades to the
  // fail-quiet stale readout (button greyed), never blanking the page.
  const updateReadout =
    (
      await readInstalledUpdateReadouts([packageName]).catch((err: unknown) => {
        console.warn(
          "[extension-settings] could not read the update model (row degrades):",
          err instanceof Error ? err.message : err,
        );
        return [];
      })
    ).find((r) => r.packageName === packageName) ?? null;
  const latestVersion = updateReadout?.entry?.latestVersion ?? null;
  const updateRowInput = {
    state: deriveInstalledUpdateChipState({
      installedVersion: registryComparableVersion(row),
      latestVersion,
      latestCompat: deriveExtensionCompatState(updateReadout?.entry?.latestSdkAbiRange),
      stale: updateReadout?.stale ?? true,
    }),
    installedVersion: rawVersion,
    latestVersion,
  };

  const isArchived = row.status === "archived";

  // cinatra#2416 — SERVER-DERIVED per-affordance capability.
  //
  // The page used to render Archive / Activate / Reinstall / Force-delete
  // enabled whatever the session was, and let the server refuse. For a
  // PLATFORM-ANCHORED row (organization_id NULL) an org-active session is
  // refused by the row resolver every time ("No addressable installed_extension
  // row … in scope org … — refusing"), so the page offered controls that could
  // not succeed — the #2400 defect class, here for row scope.
  //
  // The fix keeps the enforcement untouched and asks the ENFORCING module for
  // its verdict, against the actor built by the SAME builder the form actions
  // below will build on submit. No addressing rule is re-implemented, and none
  // of the scope facts (row ids, org ids, actor scope) reach the client — only
  // `allowed` + human copy.
  const lifecycleActor = await buildLifecycleActorFromSession(
    session,
    "settings-capability",
    packageName,
  );
  const {
    resolution,
    lockedRow,
    byOp: capabilities,
  } = await describeLifecycleCapabilities(packageName, lifecycleActor);

  // The row the lifecycle actions will TARGET. The card row above is the
  // collapsed locked>active>archived winner across every identity visible to
  // this session, so for a package installed at BOTH platform and org scope it
  // can carry a different status than the row the action acts on. Describe the
  // affordances from the TARGET row whenever one resolves; fall back to the
  // card row (the historical behaviour, and identical whenever a package has a
  // single row — the overwhelmingly common case).
  const lifecycleRow = resolution.ok ? resolution.row : canonical;
  const lifecycleIsArchived = resolution.ok
    ? resolution.row.status === "archived"
    : isArchived;

  // cinatra#2762: which implementation this package is ACTUALLY serving from,
  // and at which version. `installed_extension.status` is the LIFECYCLE fact —
  // it says an operator has not archived the row, never that the row's code
  // registered — so a live install that activation refused reads "active" here
  // while the image's copy serves every request. The activation seams record the
  // runtime fact; this reads it.
  //
  // Whether the addressed row is a PRODUCT INSTALL at all is the first gate: a
  // bundled anchor IS the image's copy and can never disagree with it. Both
  // facts are derived server-side, never from a client hint.
  const effectiveSource = (lifecycleRow ?? canonical)?.source as
    | { type?: string }
    | null
    | undefined;
  const isProductInstall = effectiveSource?.type === "verdaccio";
  // Best-effort by design: a read failure or a process that never ran a loader
  // leaves this null, and `resolveServingState` then names nothing rather than
  // accusing a healthy install. Never blanks the page.
  const servingProvenance = isProductInstall
    ? await (async () => {
        try {
          const { readServingRecord } = await import(
            "@/lib/extension-capabilities-registry"
          );
          return readServingRecord(packageName);
        } catch {
          return null;
        }
      })()
    : null;
  const servingState = resolveServingState({
    installedVersion: lifecycleRow?.version ?? rawVersion,
    serving: servingProvenance,
    isProductInstall,
    isArchived: lifecycleIsArchived,
  });

  // The PACKAGE-WIDE locked/system invariant, which is a different row from the
  // target: `assertNoLockedCanonicalRow` refuses when ANY canonical row for the
  // package is locked, in any scope. `lockedRow` is that row (scope-blind, from
  // the same read the capability used); when the capability read failed we fall
  // back to the card row, which the installed-rows collapse already ranks
  // locked-first among the identities visible to this session.
  const lifecycleLockedRow =
    lockedRow ?? (canonical?.status === "locked" ? canonical : null);

  // cinatra#2762: the Update row stops calling the installed version "current"
  // when it is not the version in service, and says both instead.
  // Whether an update can run is the question that its own action asks (cinatra#9267).
  const updateTarget =
    updateRowInput.state === "update-available"
      ? await readUpdateTarget(packageName, lifecycleActor)
      : null;
  const updateRow = resolveUpdateRow({
    ...updateRowInput,
    servingVersion: servingState.named ? servingState.servingVersion : null,
    refusal: updateTarget?.ok === false ? updateTarget.reason : null,
  });

  // Locked / system disabled-action reasons (#1036 mechanism) → the capability
  // verdict → status/version fallbacks (complementary Archive/Activate;
  // version-requiring actions).
  const {
    archiveDisabled,
    activateDisabled,
    reinstallDisabled,
    forceDeleteDisabled,
    capabilityReasons,
  } = resolveSettingsAffordances({
    canonical: lifecycleRow,
    lockedRow: lifecycleLockedRow,
    isArchived: lifecycleIsArchived,
    versionKnown,
    capabilities,
    // cinatra#2762: "Already active" is a statement about the lifecycle row. When
    // that row is live but is NOT what is serving, it is the wrong statement.
    activateNotInServiceReason: servingState.named ? servingState.activateReason : null,
  });

  // Server actions — identity baked into the closure, each returning void so
  // they satisfy the native `<form action>` / confirm-dialog contract (the
  // underlying form-actions redirect on success and throw on failure).
  // cinatra#2762: which recovery affordances this package can offer.
  //
  // Retry activation only means something for a PRODUCT install: the copy that
  // ships in the image has no install row to re-activate. Roll back additionally
  // needs the image to actually carry a version to fall back to, which is what
  // the generated static manifest records. Both are derived server-side from
  // facts, never from a client hint.
  const bundledFallbackAvailable = await (async () => {
    if (!isProductInstall) return false;
    try {
      const { STATIC_EXTENSION_MANIFEST } = await import("@/lib/generated/extensions.server");
      return Boolean(STATIC_EXTENSION_MANIFEST[packageName]);
    } catch {
      return false;
    }
  })();
  const recovery = {
    showRetryActivation: isProductInstall && !lifecycleIsArchived,
    showRollBackToBundled: isProductInstall && !lifecycleIsArchived && bundledFallbackAvailable,
  };

  // cinatra#9267: the version is the one that the Update row names. It is read
  // and checked against this Cinatra above, on the server.
  async function updateAction() {
    "use server";
    return updateExtensionPackageFormAction({
      packageName,
      packageVersion: latestVersion ?? "",
      returnTo: "settings",
    });
  }
  async function archiveAction() {
    "use server";
    // cinatra#1061: RETURN (not await-and-drop) so the classified removal
    // refusal — which NAMES the blocking dependents — reaches the client, which
    // renders it instead of a Next.js-masked thrown error.
    return archiveExtensionPackageFormAction({ packageName, packageVersion });
  }
  async function activateAction() {
    "use server";
    await restoreExtensionPackageFormAction({ packageName });
  }
  async function reinstallAction() {
    "use server";
    await reinstallLatestFormAction({ packageName });
  }
  // cinatra#2762 recovery pair. Both RETURN on failure (like archive) so the
  // client renders what actually happened instead of a masked thrown error.
  //
  // ROW-BOUND (round 5). Both carry the anchor TIER of the row this page just
  // described, so the action addresses the row the operator was LOOKING AT.
  // Without it the actions re-resolved from the package name alone, and a
  // package holding a bundled anchor beside an install — which is every package
  // that ships in the image and was then installed from the marketplace, and is
  // exactly what a completed rollback leaves behind — could resolve differently
  // than the page did.
  //
  // The selector is MINTED HERE, server-side, from `resolution.row` and closed
  // over: it never crosses to the client, and no client can name a row. It names
  // a TIER, not an id, and it cannot widen reach — the resolver recomputes the
  // addressable set from the actor and only then filters by the tier. When the
  // page could not resolve a row at all (`resolution.ok === false`) there is no
  // row to name, so the actions fall back to the unselected addressing and
  // report the resolver's own refusal, exactly as before.
  const lifecycleRowSelector = resolution.ok
    ? lifecycleRowSelectorFor(resolution.row)
    : null;
  async function retryActivationAction() {
    "use server";
    return retryExtensionActivationFormAction({
      packageName,
      rowSelector: lifecycleRowSelector,
    });
  }
  async function rollBackToBundledAction() {
    "use server";
    return rollBackExtensionToBundledFormAction({
      packageName,
      rowSelector: lifecycleRowSelector,
    });
  }
  // cinatra#6601: Publish on marketplace sends this version to the
  // marketplace for review. The marketplace records a pending submission; the
  // extension stays private here until a reviewer approves it there. Nothing
  // on this instance publishes to the public registry or changes visibility.
  async function publishAction() {
    "use server";
    const result = await submitExtensionForReviewAction({ packageName, packageVersion });
    if (!result.ok) {
      const error = "message" in result
        ? result.message
        : `The marketplace submission of ${packageName} failed: ${result.code}`;
      return { ok: false as const, error };
    }
    redirect(MARKETPLACE_SUBMISSIONS_PATH);
  }
  async function forceDeleteAction(formData: FormData) {
    "use server";
    const reason = String(formData.get("reason") ?? "").trim();
    await forceDeleteExtensionPackageFormAction({
      packageName,
      packageVersion,
      reason,
      confirmDestructive: true,
    });
  }

  // cinatra#1061 req 4: pre-compute the ACTIVE dependents that would block an
  // archive/uninstall of this extension, for the pre-submit preview under the
  // Archive affordance. Uses the SAME predicate the closure gate refuses on
  // (`listArchiveClosureBlockers`) so the preview and the refusal never
  // disagree. Best-effort for the PREVIEW only — a read failure just omits the
  // hint; the server gate is still fail-closed and authoritative.
  let archiveDependents: string[] = [];
  try {
    const { listInstalledExtensions } = await import("../canonical-store");
    const { listArchiveClosureBlockers } = await import("../dependency-closure");
    const allRows = await listInstalledExtensions({});
    const target = allRows.find((r) => r.packageName === packageName);
    if (target) archiveDependents = listArchiveClosureBlockers(target, allRows);
  } catch {
    // preview omitted — the gate still refuses on the real removal.
  }

  // Marketplace vendor status (best-effort — a marketplace read failure must
  // not blank the page; the publish action stays muted behind the register
  // affordance).
  //
  // cinatra#3447: the §V Marketplace group draws the publish action in one of
  // its three drawn states for EVERY installed extension, chosen by the vendor
  // status and whether this extension can be published. §V draws no "already
  // published" state, so the row's stored visibility never draws a state of
  // its own. It enters only `canPublishToMarketplace`, which refuses a row
  // its store already records as public.
  const vendorStatus = await readMarketplaceVendorStatus().catch(() => null);
  const isRegisteredVendor = isRegisteredMarketplaceVendor(vendorStatus?.state);
  const canPublish = canPublishToMarketplace({
    isPublic: row.visibility === "public",
    isRegisteredVendor,
    kind: extKind,
    versionKnown,
    packageVersion,
  }) && (extKind === "agent" || await canSubmitInstalledContents({ packageName, packageVersion }));

  // Permissions control (connector / artifact / workflow — the canonical-row
  // access identity). Agent / skill manage access on their own surfaces.
  let permissions: ReactNode;
  if (ACCESS_POLICY_KINDS.includes(extKind) && canonical) {
    const resourceId = canonical.id;
    const userId = session.user.id;
    const activeOrgId = session.session?.activeOrganizationId ?? null;
    const orgs = await readOrgsWithTeamsForUserActiveOnly(userId);
    const projects = activeOrgId ? await readProjectsForUser(userId, activeOrgId) : [];
    const scopes: AvailableScopes = {
      orgs: orgs.map((org) => ({
        id: org.id,
        name: org.name,
        teams: org.teams.map((t) => ({ id: t.id, name: t.name })),
      })),
      projects: projects.map((p) => ({ id: p.id, name: p.name })),
      canGrantWorkspace: true,
    };
    const stored = await readExtensionAccessPolicy(
      extKind as PermissionResourceKind,
      resourceId,
    );
    const effective = stored ?? DEFAULT_EXTENSION_ACCESS_POLICY;
    const allowRunSharing = effective.allowRunSharing;
    async function saveAccess(next: string[]): Promise<{ ok: boolean; error?: string }> {
      "use server";
      // Multi-scope W3 (#1069/#1072): each run-access field holds a NON-EMPTY
      // array of visibility tokens. The checkbox multi-select picker yields the
      // full token array; normalize it to the canonical form before the write.
      const selection = normalizeVisibilitySelection(next as AgentAuthPolicyVisibility[]);
      const result = await saveExtensionAccessPolicy(extKind, resourceId, {
        runListVisibility: selection,
        runDataVisibility: selection,
        runExecuteVisibility: selection,
        allowRunSharing,
      });
      return result.ok ? { ok: true } : { ok: false, error: result.error };
    }
    permissions = (
      <ExtensionAccessControl
        initialValue={resolveShownAccessVisibility(
          extKind,
          stored?.runListVisibility ?? null,
          DEFAULT_EXTENSION_ACCESS_POLICY.runListVisibility,
          canonical.accessDeclaration,
          () => connectorCatalogDefaultVisibility(packageName),
        )}
        scopes={scopes}
        save={saveAccess}
      />
    );
  } else {
    const note =
      extKind === "agent"
        ? "Manage who can access this agent from the Agents page."
        : extKind === "skill"
          ? "Manage who can access this skill from the Skills configuration page."
          : "Access is managed from this extension's own configuration page.";
    permissions = (
      <div className="flex flex-col gap-1.5">
        <p className="text-sm text-foreground">Who can access this extension?</p>
        <p className="text-xs text-muted-foreground">{note}</p>
      </div>
    );
  }

  // §V Execution (exec-plane S3 slice B, cinatra#1708) — the per-agent
  // execution config: on/off, the declared L1 environment, and the promotion
  // affordance. AGENT kind only (the sole allowlisted carrier of
  // `cinatra.execution.environment`). Imported LAZILY so no non-agent settings
  // page pulls the execution slice, and best-effort: a failure here omits the
  // section rather than blanking the whole settings page.
  let ExecutionSection:
    | ((props: { packageName: string; displayName: string }) => Promise<ReactNode>)
    | null = null;
  if (extKind === "agent") {
    try {
      ({ AgentExecutionConfigSection: ExecutionSection } = await import(
        "@/components/execution/agent-execution-config-section"
      ));
    } catch (err) {
      console.warn(
        "[extension-settings] could not load the execution config section:",
        err instanceof Error ? err.message : err,
      );
    }
  }
  const execution: ReactNode = ExecutionSection ? (
    <ExecutionSection packageName={packageName} displayName={row.displayName} />
  ) : null;

  return (
    <ExtensionSettingsView
      kind={extKind}
      packageName={packageName}
      displayName={row.displayName}
      vendor={row.vendor}
      updateRow={updateRow}
      servingState={servingState}
      archiveDisabled={archiveDisabled}
      activateDisabled={activateDisabled}
      reinstallDisabled={reinstallDisabled}
      forceDeleteDisabled={forceDeleteDisabled}
      lifecycleCapabilityReasons={capabilityReasons}
      recovery={recovery}
      archiveDependents={archiveDependents}
      isRegisteredVendor={isRegisteredVendor}
      canPublish={canPublish}
      permissions={permissions}
      execution={execution}
      actions={{
        update: updateAction,
        archive: archiveAction,
        activate: activateAction,
        retryActivation: retryActivationAction,
        rollBackToBundled: rollBackToBundledAction,
        reinstall: reinstallAction,
        publish: publishAction,
        forceDelete: forceDeleteAction,
      }}
    />
  );
}

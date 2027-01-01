// Canonical lifecycle primitive.
//
// `transitionExtensionLifecycle` is the ONLY function permitted to write
// `installed_extension.status`. Every code path — UI server actions, MCP
// handlers, CLI/install adapters, boot/reload, direct helpers — must call
// this primitive (or be routed through `enforceCanonicalManifest` first).
//
// The canonical-gate reach test enforces this by scanning for any direct
// .status write outside this module.
//
// Lifecycle invariants:
//   - locked rejects destructive removal paths
//   - primitive NEVER yanks/deletes from Verdaccio; only the local manifest
//     row changes. (Verdaccio yank is not a lifecycle op.)
import "server-only";

import {
  _internalDeleteInstalledExtension as deleteRow,
  _internalFollowSourceVersion as followRowVersion,
  _internalInsertInstalledExtension as insertRow,
  _internalReanchorInstallRowAtomic as reanchorRow,
  _internalUpdateInstalledExtensionMetadata as updateRowMetadata,
  _internalUpdateInstalledExtensionSource as updateRowSource,
  _internalUpdateInstalledExtensionStatus as updateRowStatus,
  _internalUpdateInstalledExtensionStatusAndContent as putRowBack,
  readInstalledExtensionById,
  readInstalledExtensionsByPackageName,
  readStoredContent,
} from "./canonical-store";
import { deleteExtensionPermissions } from "./permissions-store";
import { isNonFinalizedLiveRowAware } from "./non-finalized-row";
import { isStaticBundleAnchorSource } from "./static-bundle-anchor";
import {
  isWorkspaceAnchoredRow,
  isWorkspaceRowAnchor,
  sameRowAnchor,
} from "./canonical-types";
import {
  PLATFORM_OWNER_SENTINEL,
  DESTRUCTIVE_OPS,
  LOCKED_REJECTED_OPS,
  isResolvedConnectorAccessDeclaration,
  isSuppliedDigestSource,
  validateExtensionSource,
  type ExtensionDependency,
  type ExtensionLifecycleStatus,
  type ExtensionSource,
  type InstallRowOwnership,
  type InstalledExtension,
  type LifecycleTransitionOp,
  type ResolvedConnectorAccessDeclaration,
} from "./canonical-types";
import { validateExtensionDependencyShape } from "./manifest-dependencies";
import {
  safeParseAssistantDeclaration,
  type ResolvedAssistantDeclaration,
} from "@cinatra-ai/sdk-extensions/assistant-declaration";
import { connectorConnectionProblems } from "../../../scripts/extensions/lib/connector-connection-fields.mjs";

// THE INSTALL-RECORD CHANGE SIGNAL (cinatra#5317, step 1). Every store write of
// this primitive — install, uninstall, archive, restore, provenance switch,
// metadata stamp — is followed by a signal, so an in-memory view of the install
// records (the installed-connector view in src/lib/static-bundle-lifecycle.ts)
// reloads. The signal is local to this process; another process learns of a
// change by its own read-through. The listener set hangs on `globalThis` under a
// registry symbol, so separate copies of this module (one per bundle) share it.
// A listener that throws is ignored: a signal never fails the write it follows.
export type InstalledExtensionChange = {
  /** The package written, or `null` when the writer does not know it (a delete by row id). */
  packageName: string | null;
};
type InstalledExtensionChangeListener = (change: InstalledExtensionChange) => void;
const CHANGE_LISTENERS_KEY = Symbol.for("cinatra.installed-extension-change-listeners");
function changeListeners(): Set<InstalledExtensionChangeListener> {
  const g = globalThis as typeof globalThis & { [CHANGE_LISTENERS_KEY]?: Set<InstalledExtensionChangeListener> };
  g[CHANGE_LISTENERS_KEY] ??= new Set();
  return g[CHANGE_LISTENERS_KEY];
}

/** Listen to every install-record write of this process; returns the unsubscribe. */
export function onInstalledExtensionChanged(listener: InstalledExtensionChangeListener): () => void {
  changeListeners().add(listener);
  return () => {
    changeListeners().delete(listener);
  };
}

/** Signal one install-record write to every listener (never throws). */
export function notifyInstalledExtensionChanged(change: InstalledExtensionChange): void {
  for (const listener of [...changeListeners()]) {
    try {
      listener(change);
    } catch (err) {
      console.warn(
        "[lifecycle-primitive] an install-record change listener failed; the write stands:",
        err instanceof Error ? err.message : err,
      );
    }
  }
}

/** Await one store write and follow it, whether it succeeds or fails, with the change signal. */
async function signalAfter<R>(write: Promise<R>, packageNameOf: (result: R) => string | null = () => null): Promise<R> {
  let result: R;
  try {
    result = await write;
  } catch (err) {
    notifyInstalledExtensionChanged({ packageName: null });
    throw err;
  }
  notifyInstalledExtensionChanged({ packageName: packageNameOf(result) });
  return result;
}

// The store bindings are read at call time, never at load (a test may mock the store partially).
const rowPackage = (row: { packageName: string }) => row.packageName;
const _internalInsertInstalledExtension: typeof insertRow = (...a) => signalAfter(insertRow(...a), rowPackage);
const _internalUpdateInstalledExtensionStatus: typeof updateRowStatus = (...a) => signalAfter(updateRowStatus(...a), rowPackage);
const _internalFollowSourceVersion: typeof followRowVersion = (...a) =>
  signalAfter(followRowVersion(...a), (row) => row?.packageName ?? null);
const _internalUpdateInstalledExtensionSource: typeof updateRowSource = (...a) => signalAfter(updateRowSource(...a), rowPackage);
const _internalUpdateInstalledExtensionMetadata: typeof updateRowMetadata = (...a) => signalAfter(updateRowMetadata(...a), rowPackage);
const _internalUpdateInstalledExtensionStatusAndContent: typeof putRowBack = (...a) => signalAfter(putRowBack(...a), rowPackage);
const _internalReanchorInstallRowAtomic: typeof reanchorRow = (...a) => signalAfter(reanchorRow(...a));
const _internalDeleteInstalledExtension: typeof deleteRow = (...a) => signalAfter(deleteRow(...a));

/**
 * Structured error returned when a lifecycle transition is refused.
 * Callers check `code` to decide whether to surface a UI message or
 * abort hard.
 */
export class LifecycleTransitionError extends Error {
  constructor(
    public readonly code:
      | "LOCKED_REJECTS_OP"
      | "ILLEGAL_TRANSITION"
      | "DEP_CLOSURE_BREAK"
      | "EXT_NOT_FOUND"
      | "INVALID_INPUT",
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "LifecycleTransitionError";
  }
}

export type TransitionOpts = {
  actor: { source: string; orgId?: string; userId?: string; roles?: string[] };
  reason: string;
  closureCheck?: boolean;
  /**
   * `unlock` is policy-gated. Callers MUST pass `allowUnlock: true` (along
   * with a platform_admin actor) to demote a locked row back to active. Lacking
   * this flag, `unlock` is refused to protect against accidental drift through
   * general transition call sites.
   */
  allowUnlock?: boolean;
};

/**
 * The canonical transition matrix. Returns the new status, or throws.
 *
 *  active   ↔ archived      (via archive / activate)
 *  archived → active        (via activate)
 *  *        → locked        (via lock)            — admin/required-in-prod only
 *  locked   → active        (via unlock)          — admin only
 *  locked   ⊘  destructive  (archive/uninstall/force_delete/purge/registry_remove)
 *  update preserves current status (lock survives update).
 */
function transitionMatrix(
  current: ExtensionLifecycleStatus,
  op: LifecycleTransitionOp,
): ExtensionLifecycleStatus {
  if (op === "update") return current;

  // Locked is unmovable for destructive paths.
  if (current === "locked" && LOCKED_REJECTED_OPS.has(op)) {
    throw new LifecycleTransitionError(
      "LOCKED_REJECTS_OP",
      `Cannot ${op} — extension is locked. Update is allowed; archive is not.`,
      { from: current, op },
    );
  }

  if (op === "install") {
    if (current !== "active") {
      throw new LifecycleTransitionError(
        "ILLEGAL_TRANSITION",
        `install op cannot be applied to an existing ${current} row; use activate/unlock/source_switch`,
        { from: current, op },
      );
    }
    return "active";
  }

  if (op === "archive") return "archived";
  // `activate` re-surfaces an archived row but must PRESERVE a `locked` row's
  // lock — only the admin-gated `unlock` op may demote locked→active. Without
  // this, a package-wide restore (which fires `activate` across same-package
  // rows) could silently unlock a required-in-prod locked row.
  if (op === "activate") return current === "locked" ? "locked" : "active";
  if (op === "lock") return "locked";
  if (op === "unlock") {
    // Unlock is platform-admin only. The matrix is invoked from
    // `transitionExtensionLifecycle` which gates on opts.allowUnlock + a
    // platform_admin role before reaching here.
    return current === "locked" ? "active" : current;
  }
  if (op === "source_switch") return current; // preserves status

  // Destructive ops on non-locked rows: row is removed from the manifest
  // (the caller is responsible for actually invoking per-kind cleanup).
  if (DESTRUCTIVE_OPS.has(op)) return "archived"; // sentinel — caller decides delete vs archive

  throw new LifecycleTransitionError(
    "ILLEGAL_TRANSITION",
    `unknown lifecycle op '${op}'`,
    { from: current, op },
  );
}

/**
 * Install — creates a new manifest row at `active` (or `locked`) status; a
 * static-bundle ANCHOR row may also start `archived` (tombstone seed — see the
 * inline note below).
 */
export async function installExtensionManifest(
  // version / isDefault are OPTIONAL (cinatra#1040 S1): the canonical store
  // derives version from the source and defaults isDefault to true, so existing
  // install-row writers need no change (the version-aware write path is a later
  // slice).
  row: Omit<InstalledExtension, "createdAt" | "updatedAt" | "status" | "version" | "isDefault"> & {
    status?: ExtensionLifecycleStatus;
    version?: string;
    isDefault?: boolean;
  },
  opts: TransitionOpts,
): Promise<InstalledExtension> {
  if (!row.id) throw new LifecycleTransitionError("INVALID_INPUT", "id is required");
  if (!row.packageName) {
    throw new LifecycleTransitionError("INVALID_INPUT", "packageName is required");
  }
  let initialStatus: ExtensionLifecycleStatus = row.status ?? "active";
  // A static-bundle ANCHOR row (bundled-in-image provenance) may start
  // `archived`: the boot seeder writes the tombstone DIRECTLY when it anchors a
  // package that was retired before it was anchor-tracked, so there is never a
  // live-row window (or a fallible install-then-archive two-step) that could
  // resurrect the retired state. Every other source keeps the strict
  // active|locked start contract.
  const archivedAnchorStart =
    initialStatus === "archived" && isStaticBundleAnchorSource(row.source as ExtensionSource);
  if (initialStatus !== "active" && initialStatus !== "locked" && !archivedAnchorStart) {
    throw new LifecycleTransitionError(
      "ILLEGAL_TRANSITION",
      `install row cannot start at '${initialStatus}'; only active or locked allowed`,
    );
  }
  // required-in-prod → locked at the lowest write point. In production an
  // active required-in-prod install is coerced to `locked` here (so the row can
  // never start unlocked under prod); in dev we leave the chosen status alone
  // but emit a one-line advisory that prod would lock it. No new top-level
  // imports — this module is dynamically imported + concurrency-sensitive re
  // permissions-store resolution, so we read process.env + console.warn inline.
  if (row.requiredInProd === true) {
    const isDev = process.env.CINATRA_RUNTIME_MODE === "development";
    if (!isDev) {
      if (initialStatus === "active") initialStatus = "locked";
    } else if (initialStatus !== "locked") {
      // eslint-disable-next-line no-console
      console.warn(
        `[extensions] ADVISORY: required-in-prod package ${row.packageName} installed unlocked in dev mode; in production this would be locked.`,
      );
    }
  }
  // Provenance is verified, not asserted. Reject an install whose source block
  // is missing required provenance fields.
  const sourceErrors = validateExtensionSource(row.source);
  if (sourceErrors.length > 0) {
    throw new LifecycleTransitionError(
      "INVALID_INPUT",
      `install refused — source provenance invalid/missing: ${sourceErrors.join(", ")}`,
      { sourceErrors },
    );
  }
  // Connector anchor invariant (cinatra#1125, RELAXED by cinatra#2697/S3).
  //
  // #1125: connector installs were organization-owned by invariant — the
  // canonical connector resolvers (connector-access-resolver.ts /
  // extension-resource-identity.ts) read a connector ONLY at
  // owner_level='organization' with owner_id = organization_id, so a connector
  // row at any other anchor was resolver-INVISIBLE. That is why this chokepoint
  // refused every non-bundled non-org connector: the row would have been
  // unreachable, not merely unusual.
  //
  // #2697 (S3) removes the premise for exactly ONE more shape. Both canonical
  // resolvers (and the runtime card record's trust anchor + discovery query)
  // now resolve ORG-ROW-FIRST WITH A WORKSPACE FALLBACK, so a row at the
  // PRODUCT-INSTALL workspace anchor — the exact S1 (#2695) contract tuple
  // owner_level='workspace' / organization_id NULL / owner_id='__platform__',
  // which the DB's platform-invariant CHECK already admits — is fully visible
  // and serves every organization. It is therefore admitted here regardless of
  // source type: a "Workspace: All" marketplace install of a connector is a
  // verdaccio source, not a static bundle.
  //
  // UNCHANGED: bundled/system rows keep their existing path (a platform/
  // workspace STATIC-BUNDLE anchor — the boot seeder's bundled-provenance
  // anchor/tombstone rows), and every OTHER non-org anchor is still refused —
  // notably a non-bundled owner_level='platform' connector, and a 'workspace'
  // row carrying an owning org or a non-sentinel owner (neither is the S1
  // contract, and neither is a shape the resolvers' fallback arm keys on).
  if (row.kind === "connector") {
    const isBundleAnchor =
      (row.ownerLevel === "platform" || row.ownerLevel === "workspace") &&
      isStaticBundleAnchorSource(row.source as ExtensionSource);
    const isOrgAnchor =
      row.ownerLevel === "organization" &&
      row.organizationId != null &&
      row.ownerId === row.organizationId;
    const isWorkspaceProductAnchor = isWorkspaceAnchoredRow(row);
    if (!isBundleAnchor && !isOrgAnchor && !isWorkspaceProductAnchor) {
      throw new LifecycleTransitionError(
        "INVALID_INPUT",
        `connector install must be organization-anchored (owner_level='organization', ` +
          `owner_id = organization_id), workspace-anchored (owner_level='workspace', ` +
          `organization_id NULL, owner_id='${PLATFORM_OWNER_SENTINEL}'), or a static-bundle ` +
          `platform/workspace anchor; got ` +
          `owner_level='${row.ownerLevel}', owner_id='${row.ownerId}', ` +
          `organization_id='${row.organizationId ?? "null"}', source.type='${
            (row.source as { type?: string } | null)?.type ?? "null"
          }'`,
      );
    }
  }
  return _internalInsertInstalledExtension({ ...row, status: initialStatus });
}

/**
 * Generic status transition.
 *
 * The lifecycle primitive returns the new row; for `force_delete` / `purge`
 * / `registry_remove` / `uninstall` of a non-used non-locked row the row IS
 * removed and the function returns `null` — EXCEPT `uninstall` of a
 * static-bundle ANCHOR row (bundled-in-image provenance, see
 * static-bundle-anchor.ts), which writes an archived tombstone and returns the
 * archived row so the bundled package stays lifecycle-tracked. The primitive
 * never yanks/deletes from Verdaccio — only the local manifest row.
 */
export async function transitionExtensionLifecycle(
  id: string,
  op: LifecycleTransitionOp,
  opts: TransitionOpts,
): Promise<InstalledExtension | null> {
  const ext = await readInstalledExtensionById(id);
  if (!ext) {
    throw new LifecycleTransitionError(
      "EXT_NOT_FOUND",
      `installed_extension '${id}' not found`,
    );
  }

  // Unlock is platform-admin only. Without an explicit opts.allowUnlock +
  // platform_admin role, the op is refused so general-purpose call sites cannot
  // silently demote a lock.
  if (op === "unlock") {
    const isPlatformAdmin = (opts.actor.roles ?? []).includes("platform_admin");
    if (!opts.allowUnlock || !isPlatformAdmin) {
      throw new LifecycleTransitionError(
        "LOCKED_REJECTS_OP",
        "unlock requires opts.allowUnlock=true AND actor.roles must include 'platform_admin'",
        { from: ext.status, op, actorSource: opts.actor.source },
      );
    }
  }

  const newStatus = transitionMatrix(ext.status, op);

  // Hard-delete paths: remove the row from the manifest. Verdaccio is NOT
  // touched here.
  if (op === "uninstall" || op === "force_delete" || op === "purge" || op === "registry_remove") {
    if (ext.status === "locked") {
      // already thrown above, but defense-in-depth
      throw new LifecycleTransitionError("LOCKED_REJECTS_OP", `Cannot ${op} locked extension`);
    }
    // Static-bundle anchor TOMBSTONE: `uninstall` of the bundled lifecycle
    // anchor row (see static-bundle-anchor.ts) ARCHIVES it instead of deleting.
    // A bundled package's bytes ship in the image, so "uninstall" can only ever
    // mean "do not activate" — the archived tombstone makes that durable:
    // archive and uninstall converge on the same observable end-state, the
    // StaticBundleLoader's strict allow-list gate skips the package on the next
    // boot, and the boot seeder (which only creates an anchor when NONE exists)
    // can never resurrect the decision. Access-policy rows are preserved,
    // mirroring archive semantics. The deeper destructive ops
    // (`force_delete` / `purge` / `registry_remove`) intentionally KEEP
    // hard-delete semantics as the admin-grade factory reset: removing the
    // anchor row erases the lifecycle memory, so the next boot re-seeds the
    // package as live.
    if (op === "uninstall" && isStaticBundleAnchorSource(ext.source)) {
      if (ext.status === "archived") return ext; // idempotent re-uninstall
      return _internalUpdateInstalledExtensionStatus(id, "archived");
    }
    await _internalDeleteInstalledExtension(id);
    // Clean the polymorphic access rows for installed-extension-anchored
    // kinds (connector / artifact / workflow), whose resource_id IS this row's
    // id. agent / skill are NOT cleaned here — their permission resources are
    // keyed by agent_template / skill_package ids and are cleaned in their own
    // teardown paths (deleteAgentTemplate / uninstallSkillPackage); cleaning
    // here would be wrong-keyed. Best-effort: the row is already gone, so a
    // cleanup failure is logged, never thrown. Archive/restore (non-destructive)
    // intentionally PRESERVE access rows.
    if (ext.kind === "connector" || ext.kind === "artifact" || ext.kind === "workflow") {
      try {
        await deleteExtensionPermissions(ext.kind, id);
      } catch (err) {
        // eslint-disable-next-line no-console
        console.warn(
          `[lifecycle] deleteExtensionPermissions failed for ${ext.kind}:${id} (row already removed):`,
          err instanceof Error ? err.message : String(err),
        );
      }
    }
    return null;
  }

  if (newStatus === ext.status && op !== "update") return ext;
  // cinatra#7137: a record made live again is asked for the category of the version it serves,
  // with the write, in the one turn for extension changes.
  if (ext.status === "archived" && newStatus !== "archived" && ext.kind === "connector") {
    const { withInstallLock } = await import("@cinatra-ai/agents/materialize-agent-package");
    return withInstallLock(ext.packageName, async () => {
      const { recordCategoryProblem, CategoryRefusedError } = await import("./dependency-closure");
      const now = await readInstalledExtensionById(id);
      // A record that changed while the change waited is judged again from the start: a lock stays.
      if (now?.status !== ext.status) return transitionExtensionLifecycle(id, op, opts);
      const problem = await recordCategoryProblem(now, now.organizationId);
      if (problem) throw new CategoryRefusedError(`Cannot restore ${ext.packageName}: ${problem}`);
      return _internalUpdateInstalledExtensionStatus(id, newStatus);
    });
  }
  return _internalUpdateInstalledExtensionStatus(id, newStatus);
}

// ---------------------------------------------------------------------------
// SUPERSESSION ON INSTALL (cinatra#2694 / S4 #2698, change 2) — owner ruling
// 2026-08-16.
//
// After a "Workspace: All" / "Workspace: Admins only" install FINALIZES, the
// package's existing organization rows are redundant: the workspace row already
// reaches every organization. They are archived IN PLACE — a plain row lifecycle
// TRANSITION, `status → archived`, and nothing else.
//
// What "in place" rules out, and why each matters:
//
//  - NOT `registry.archive()` / `registry.uninstall()`. Those are the operator's
//    package-level operations: they fire the per-kind handler, retire artifact
//    claims, tear down capabilities, and on the hard-delete branch drop the row
//    (cascading its dependency edges) and run the data teardown that removes
//    EVERY organization's package settings and secrets. Supersession must lose
//    none of that — the organization's row keeps its id, so its permissions and
//    co-owners (keyed on `installed_extension.id`) survive; its dependency
//    provenance survives; its settings, secrets, connections and artifact claims
//    survive. Archiving is a status change, so it preserves all of it by
//    construction.
//  - NOT a supersession bookkeeping table. There is no backward-compatibility
//    obligation and nothing to reconcile later: the archived row IS the record,
//    and an authorized admin restores one through the ordinary guarded path once
//    the workspace install is gone (change 4 — no automatic revival).
//
// COMPENSATION: the archives are applied one row at a time and every applied
// row is remembered. If any row refuses (a `locked` row is a legitimate refusal)
// or the store fails mid-way, the rows already archived by THIS call are
// transitioned back to `active` and the error propagates — so the caller never
// observes a half-superseded package. A compensation that itself fails is
// reported in the thrown error rather than swallowed.
//
// Callers MUST hold the per-package install lock (the dispatcher does), which is
// what makes the read-then-archive sequence safe against a concurrent install.
// ---------------------------------------------------------------------------

export class WorkspaceSupersessionError extends Error {
  public readonly code = "WORKSPACE_SUPERSESSION_FAILED";
  constructor(
    public readonly packageName: string,
    message: string,
    public readonly compensated: boolean,
  ) {
    super(message);
    this.name = "WorkspaceSupersessionError";
  }
}

/**
 * Archive, in place, every live organization-anchored row of `packageName` —
 * the supersession a finalized workspace install performs.
 *
 * Returns the ids of the rows archived by this call (empty when the package had
 * no organization rows, which is the ordinary case). Idempotent: an
 * already-archived organization row is left exactly as it is.
 */
export async function supersedeOrganizationRowsForWorkspaceInstall(
  packageName: string,
  actor: { source: string; orgId?: string; userId?: string; roles?: string[] },
): Promise<string[]> {
  const rows = await readInstalledExtensionsByPackageName(packageName);
  // `active` only. A `locked` organization row is the required-in-prod / admin
  // lock, which the transition matrix refuses every destructive op on — including
  // this one — and the lock is deliberately stronger than any automatic
  // rewrite. Refusing the whole supersession over it would fail an install that
  // has ALREADY finalized, so a locked row is left exactly as it is; the
  // effective-row rule still makes the workspace row the one in force, and the
  // lock stays the administrator's explicit decision to unwind by hand.
  const targets = rows.filter(
    (r) => (r.organizationId ?? null) !== null && r.status === "active",
  );
  if (targets.length === 0) return [];

  const archived: string[] = [];
  try {
    for (const row of targets) {
      await transitionExtensionLifecycle(row.id, "archive", {
        actor,
        reason:
          `superseded by the workspace install of ${packageName} ` +
          `(cinatra#2698 — archived in place; row, permissions, dependency ` +
          `provenance, settings, secrets, connections and claims retained)`,
      });
      archived.push(row.id);
    }
    return archived;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    let compensated = true;
    for (const id of archived) {
      try {
        await transitionExtensionLifecycle(id, "activate", {
          actor,
          reason: `supersession compensation for ${packageName} (cinatra#2698)`,
        });
      } catch {
        compensated = false;
      }
    }
    throw new WorkspaceSupersessionError(
      packageName,
      compensated
        ? `The workspace install of ${packageName} could not supersede an existing ` +
          `organization install (${detail}); every row this attempt archived was ` +
          `restored, so no package is half-superseded.`
        : `The workspace install of ${packageName} could not supersede an existing ` +
          `organization install (${detail}) AND the compensation did not fully ` +
          `complete — at least one organization row is still archived. An ` +
          `administrator must restore it through the normal restore path.`,
      compensated,
    );
  }
}

// ---------------------------------------------------------------------------
// THE §V RE-ANCHOR (cinatra#2694 / S5 #2802) — the SANCTIONED primitive.
//
// Owner ruling 2026-08-16 (entry 350): "§V re-anchors". The settings page's
// access picker is the widening AND narrowing surface, and saving it must move
// the canonical row's ANCHOR — not just relabel its audience. Before S5 a save
// wrote a `workspace` audience onto an organization-anchored row, which the
// cross-org guard still fenced to that organization: the picker promised
// app-wide reach and delivered organization reach.
//
// This primitive is the ONE sanctioned way that move happens. It holds the
// package lifecycle lock (so no install/update/uninstall of the package
// interleaves), then delegates the whole mutation to the store's single
// transaction, which takes the row locks, decides the destination slot, moves
// the anchor, applies the S4 supersession, re-resolves the affected dependency
// edges and writes the audience policy — atomically. Every refusal writes
// nothing.
//
// What it deliberately does NOT do (owner ruling): it never runs the install
// ACTIVATION hook and never re-registers the package. The package bytes and the
// in-process capabilities did not change — only which row identity owns the
// install — so re-running activation would be a second install of something
// already installed. It also never restores, relocates or deletes a row that
// occupies the destination: an occupied slot is a refusal, full stop.
// ---------------------------------------------------------------------------

/** Why a re-anchor was refused. Typed, transport-independent, no-write. */
export class ReanchorRefusedError extends Error {
  constructor(
    public readonly code: "not_found" | "anchor_conflict" | "closure_broken" | "category_taken",
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "ReanchorRefusedError";
  }
}

export type ReanchorOutcome = {
  /** The moved row, re-read post-commit. Its `id` is the id it always had. */
  row: InstalledExtension;
  /** Organization rows archived in place by the supersession, if any. */
  supersededRowIds: string[];
  /** Did the anchor actually change, or was this an ordinary policy edit? */
  anchorMoved: boolean;
};

/**
 * Re-anchor an install row to `destination` and persist `policy`, atomically.
 *
 * `destination` is the anchor the audience selection resolved to — the
 * workspace anchor for a widening selection, the destination organization's
 * tuple for a narrowing one. When it already equals the row's own anchor this
 * is an ordinary policy edit: the same transaction runs, the anchor UPDATE is a
 * no-op rewrite of the same tuple, and nothing is superseded.
 *
 * The SUPERSESSION applies only to a genuine widening — moving TO the workspace
 * anchor. Re-saving the same audience on a row already at that anchor archives
 * nothing new (the organization rows were archived when it first landed there),
 * because only `active` organization rows are targets.
 *
 * Callers own the authorization decision (only a platform admin may change an
 * anchor) and the audience validation (the connector ceiling, the locus rules);
 * this primitive owns the lock, the atomicity and the row-identity arithmetic.
 */
export async function reanchorInstallRow(args: {
  rowId: string;
  resourceKind: string;
  destination: InstallRowOwnership;
  policy: unknown;
}): Promise<ReanchorOutcome> {
  const { rowId, resourceKind, destination, policy } = args;
  const current = await readInstalledExtensionById(rowId);
  if (!current) {
    throw new ReanchorRefusedError("not_found", `installed_extension '${rowId}' not found`);
  }
  const anchorMoved = !sameRowAnchor(current, destination);

  // The per-package install lock — the SAME lock the install dispatcher, the
  // workflow saga and the extension handler hold, so a re-anchor can never
  // interleave with an install/update/uninstall of the same package. It is
  // re-entrant via AsyncLocalStorage, so a caller that already holds it (none
  // today) would run inline rather than deadlock.
  //
  // Imported from the lock's OWN module rather than the agents barrel: the
  // barrel would drag the whole agents graph onto every route that can reach a
  // §V save, and the lock module itself imports only node builtins and the Postgres client. Dynamic
  // import because @cinatra-ai/agents → @cinatra-ai/extensions is a static
  // cycle (the same reason the dispatcher imports it this way).
  const { withInstallLock } = await import("@cinatra-ai/agents/materialize-agent-package");
  return withInstallLock(current.packageName, async () => {
    // cinatra#7137: a move serves the version somewhere else, so the category is asked there, from
    // where the record stands in the turn: an earlier move may have taken it elsewhere.
    const now = (await readInstalledExtensionById(rowId)) ?? current;
    if (!sameRowAnchor(now, destination) && now.status !== "archived") {
      const { recordCategoryProblem } = await import("./dependency-closure");
      const problem = await recordCategoryProblem(now, destination.organizationId);
      if (problem) throw new ReanchorRefusedError("category_taken", `Cannot move ${now.packageName}: ${problem}`);
    }
    const result = await _internalReanchorInstallRowAtomic({
      rowId,
      destination,
      // Only a move TO the workspace anchor supersedes; a narrowing supersedes
      // nothing (S4's rule is about a workspace install being in force).
      supersedeOrganizationRows: anchorMoved && isWorkspaceRowAnchor(destination),
      policy: { resourceKind, value: policy },
    });
    if (!result.ok) {
      if (result.code === "anchor_conflict") {
        throw new ReanchorRefusedError(
          "anchor_conflict",
          `"${current.packageName}" already occupies the destination ` +
            `${result.conflict.reason === "default" ? "default" : "identity"} slot ` +
            `(an archived row occupies it just as a live one does) — refusing to ` +
            `re-anchor; nothing was written.`,
          { conflictRowId: result.conflict.rowId, reason: result.conflict.reason },
        );
      }
      if (result.code === "closure_broken") {
        throw new ReanchorRefusedError(
          "closure_broken",
          `Re-anchoring "${current.packageName}" would leave a required dependency ` +
            `unresolved for ${result.brokenBy.join(", ")} — refusing; nothing was written.`,
          { brokenBy: result.brokenBy },
        );
      }
      throw new ReanchorRefusedError(
        "not_found",
        `installed_extension '${rowId}' not found`,
      );
    }
    return {
      row: result.row,
      supersededRowIds: result.supersededRowIds,
      anchorMoved,
    };
  });
}

/**
 * Rollback-only canonical delete of a NON-finalized install row.
 *
 * Used by the dispatcher's hot-install rollback to revert a placeholder /
 * half-install row that the SAME attempt just created and that the
 * real-integrity pipeline never finalized (never anchorable, never a healthy
 * install). It deliberately BYPASSES the lifecycle lock-via-transition matrix +
 * dependent-closure guards that `transitionExtensionLifecycle` applies to
 * destructive ops on HEALTHY rows — those guards protect live installs, and a
 * never-finalized placeholder is not a live install.
 *
 * The "non-finalized only" contract is SELF-ENFORCED here, not trusted from the
 * call site: this is a package-exported primitive, so any server-side workspace
 * code could import it. It therefore re-reads the row and refuses to delete
 * anything that is NOT genuinely non-finalized, where "non-finalized" is decided
 * SOLELY by the journal-aware signal (`isNonFinalizedLiveRowAware`) — the SAME
 * authoritative signal the dispatcher uses to pick rollbackable rows:
 *   - a missing row → no-op (idempotent; nothing to roll back);
 *   - an `archived` row → refused (the signal returns false — not a live
 *     placeholder the pipeline owns);
 *   - a finalized/healthy `active` row → refused (the signal returns false —
 *     deleting it would strand a real install; that is what the lifecycle
 *     lock/dependent guards exist to prevent);
 *   - a finalized/healthy `locked` row → refused (the signal returns false — a
 *     genuine admin/required-in-prod lock carrying real, finalized integrity is
 *     never a rollbackable placeholder).
 * Status is NOT a standalone discriminator here: `locked` is BOTH a legitimate
 * dispatcher placeholder state (a required-in-prod new install is created
 * `locked` while still carrying placeholder integrity — see
 * `syncCanonicalManifestInstall`) AND a healthy admin-lock state. Only the
 * journal-aware signal can tell the two apart, so a non-finalized `locked`
 * placeholder IS rollbackable (byte-equivalent to the pre-primitive caller, which
 * deleted any row this signal classed as non-finalized) while a finalized
 * `locked` row is protected. Refusals throw `LifecycleTransitionError`.
 *
 * CONCURRENCY CONTRACT: the read-guard-then-delete is NOT atomic on its own, so
 * the caller MUST hold the per-package install lock (`withInstallLock(packageName)`)
 * across the finalize/rollback decision — the dispatcher's `runHostInstall` does.
 * That lock serializes this rollback against the real-integrity pipeline's finalize
 * for the SAME package, so a row cannot be concurrently finalized between the guard
 * and the delete here (a concurrently-finalized row is NEVER dropped). The only
 * caller is that lock-held dispatcher path.
 *
 * Keeping the `_internal*` writer call inside the canonical primitive preserves
 * the drift-gate invariant (only this file + canonical-store touch the direct
 * writers).
 */
/**
 * Hard-delete a SIDE-BY-SIDE (non-default) version row (cinatra#1040 S3) — the
 * version-scoped teardown the dependency-batch compensation and the boot
 * sweeper use. NOT a general uninstall:
 *
 *  - refuses a DEFAULT row (`isDefault !== false`) — the package-scoped
 *    uninstall path owns those;
 *  - refuses a `locked` row (removal protection, as everywhere);
 *  - refuses when any OTHER row's persisted dependency edge still RESOLVES to
 *    this row (`resolvedInstallId`), REGARDLESS of that dependent's status —
 *    compensation runs in inverse install order, so dependents are gone
 *    first; a still-bound dependent (even an archived one, which a concurrent
 *    restore could re-activate) means this is NOT a safe teardown;
 *  - refuses when NO sibling live row of the same (package, scope) remains —
 *    a sole surviving row is not "side by side" (fail closed rather than
 *    orphaning the package's last install).
 *
 * The row's own edge rows cascade with the delete (FK); inbound resolved edges
 * are SET NULL by the FK (dependents, if any survived a partial compensation,
 * heal through the scoped name-lookup fallback). The content-store digest dir
 * is deliberately NOT touched — the store legitimately holds multiple digests
 * and the retention GC (#796) owns reaping. Callers MUST hold the per-package
 * install lock. Keeping the `_internal*` writer call inside the canonical
 * primitive preserves the single-writer rule the static reach checks enforce.
 */
export async function deleteSideBySideVersionRow(rowId: string): Promise<void> {
  const ext = await readInstalledExtensionById(rowId);
  if (!ext) return; // idempotent — already gone
  if (ext.isDefault !== false) {
    throw new LifecycleTransitionError(
      "ILLEGAL_TRANSITION",
      `deleteSideBySideVersionRow refused — extension '${rowId}' is the DEFAULT row for ` +
        `${ext.packageName}; route a default-row removal through transitionExtensionLifecycle`,
      { id: rowId, status: ext.status },
    );
  }
  if (ext.status === "locked") {
    throw new LifecycleTransitionError(
      "LOCKED_REJECTS_OP",
      `deleteSideBySideVersionRow refused — extension '${rowId}' is locked`,
      { id: rowId, status: ext.status },
    );
  }
  const siblings = await readInstalledExtensionsByPackageName(ext.packageName);
  const scopeOrg = ext.organizationId ?? null;
  const liveSiblings = siblings.filter(
    (r) =>
      r.id !== rowId &&
      (r.status === "active" || r.status === "locked") &&
      (r.organizationId ?? null) === scopeOrg,
  );
  if (liveSiblings.length === 0) {
    throw new LifecycleTransitionError(
      "ILLEGAL_TRANSITION",
      `deleteSideBySideVersionRow refused — '${rowId}' is the only live row for ` +
        `${ext.packageName} in its scope (not side-by-side); route through ` +
        `transitionExtensionLifecycle`,
      { id: rowId, status: ext.status },
    );
  }
  // Still-bound dependents: any row whose persisted edge resolves to this row
  // — REGARDLESS of its status (an archived dependent could be concurrently
  // restored; codex round-2) — refuses the teardown (fail closed —
  // inverse-order compensation should have removed them first). Check + delete
  // run ATOMICALLY in the guarded writer: the target row is locked FOR UPDATE
  // (conflicting with concurrent edge inserts' FK KEY SHARE locks), so a
  // dependent bound between check and delete is impossible (codex round-1).
  const { _internalDeleteSideBySideRowIfUnbound } = await import("./canonical-store");
  const result = await signalAfter(_internalDeleteSideBySideRowIfUnbound(rowId));
  if (!result.deleted && result.boundDependents.length > 0) {
    throw new LifecycleTransitionError(
      "ILLEGAL_TRANSITION",
      `deleteSideBySideVersionRow refused — live dependent(s) still resolve to '${rowId}': ` +
        result.boundDependents.join(", "),
      { id: rowId, status: ext.status },
    );
  }
}

/**
 * ROW-SCOPED canonical delete for batch compensation (cinatra#1042 slice-2).
 * Removes EXACTLY the given row — the freshly-installed (package, scope) row a
 * failed install batch must roll back — WITHOUT the package-global hard-delete
 * branch of `extensionRegistry.uninstall` (`handler.uninstall` by name +
 * `syncCanonicalPackageGlobalTransition` + package-global data teardown), which
 * would tear down same-package rows in OTHER scopes. UNLIKE
 * `deleteSideBySideVersionRow`, it accepts the DEFAULT / only-in-scope row —
 * compensation must remove the fresh default row. It uses the SAME atomic
 * unbound-checked writer (`_internalDeleteSideBySideRowIfUnbound`: locks the
 * target FOR UPDATE; a dependent bound between check and delete is impossible),
 * failing closed if a live dependent still resolves to the row (inverse-order
 * compensation removes dependents first, so this should not happen). The
 * polymorphic access rows keyed by THIS row id are cleaned (row-scoped, for the
 * installed-extension-anchored kinds); the package's by-name handler backing +
 * OTHER-scope rows are deliberately untouched — the whole point of the
 * row-scoped inverse. This is why an org-multi-tenant instance's rows are
 * provably safe and the auto-update loop can lift its org-rows fence.
 */
export async function deleteScopedCanonicalRow(rowId: string): Promise<void> {
  const ext = await readInstalledExtensionById(rowId);
  if (!ext) return; // idempotent — already gone
  if (ext.status === "locked") {
    throw new LifecycleTransitionError(
      "LOCKED_REJECTS_OP",
      `deleteScopedCanonicalRow refused — extension '${rowId}' is locked`,
      { id: rowId, status: ext.status },
    );
  }
  const { _internalDeleteSideBySideRowIfUnbound } = await import("./canonical-store");
  const result = await signalAfter(_internalDeleteSideBySideRowIfUnbound(rowId));
  if (!result.deleted && result.boundDependents.length > 0) {
    throw new LifecycleTransitionError(
      "ILLEGAL_TRANSITION",
      `deleteScopedCanonicalRow refused — live dependent(s) still resolve to '${rowId}': ` +
        result.boundDependents.join(", "),
      { id: rowId, status: ext.status },
    );
  }
  // Row-scoped access-row cleanup for the installed-extension-anchored kinds
  // (connector / artifact / workflow), whose `resource_id` IS this row id.
  // agent / skill permission resources are keyed by agent_template /
  // skill_package ids (package-global backing) and are NOT cleaned here — that
  // by-name teardown is exactly what the row-scoped inverse must avoid.
  // Best-effort: the row is already gone, so a cleanup failure is logged.
  if (ext.kind === "connector" || ext.kind === "artifact" || ext.kind === "workflow") {
    try {
      await deleteExtensionPermissions(ext.kind, rowId);
    } catch (err) {
      console.warn(
        `[lifecycle] deleteScopedCanonicalRow access-row cleanup failed for ${ext.kind}:${rowId} (row already removed):`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }
}

export async function deleteNonFinalizedCanonicalRow(rowId: string): Promise<void> {
  const ext = await readInstalledExtensionById(rowId);
  // Missing row → nothing to roll back. Idempotent: a concurrent finalize/delete
  // may have already removed it.
  if (!ext) return;
  // Only a NON-finalized row may be hard-deleted by this rollback primitive. A
  // finalized/healthy live row (active OR a genuine admin/required-in-prod lock),
  // or an archived/restorable one, is protected by the ILLEGAL_TRANSITION refusal —
  // callers wanting to remove a healthy row MUST route through
  // `transitionExtensionLifecycle` (which applies the lock + dependent-closure
  // guards). The journal-aware signal is the SOLE discriminator: it already
  // distinguishes a non-finalized `locked` placeholder (rollbackable) from a
  // finalized `locked` admin-lock (protected), so a blanket status check here would
  // wrongly strand the former. Consults the SAME signal the dispatcher uses; the
  // `non-finalized-row` module is standalone (it never imports this file), so the
  // static import is cycle-free.
  const nonFinalized = await isNonFinalizedLiveRowAware({
    status: ext.status,
    source: ext.source,
    packageName: ext.packageName,
    organizationId: ext.organizationId,
  });
  if (!nonFinalized) {
    throw new LifecycleTransitionError(
      "ILLEGAL_TRANSITION",
      `deleteNonFinalizedCanonicalRow refused — extension '${rowId}' is not a non-finalized placeholder (status='${ext.status}'); route a healthy-row removal through transitionExtensionLifecycle`,
      { id: rowId, status: ext.status },
    );
  }
  await _internalDeleteInstalledExtension(rowId);
}

/**
 * The actor sources of the DEVELOPMENT version record (cinatra#3788): the dev
 * compile step and the live-reload watcher. Every other caller is unaffected by
 * the provenance defence in `sourceSwitchExtension`.
 */
const DEV_RECORD_ACTOR_SOURCES: ReadonlySet<string> = new Set(["dev-compile", "dev-watcher"]);

/** The version column follows the record's source, or stays: see the store's writer. */
export async function followSourceVersion(
  id: string,
  version: string,
): Promise<InstalledExtension | null> {
  return _internalFollowSourceVersion(id, version);
}

/**
 * Source-switch — explicit reinstall-with-provenance.
 * Identity (package name + scope) preserved; lifecycle status preserved;
 * provenance replaced. A supplied source names no version of its own, so a
 * caller that replaces one by another version passes it as `opts.version`.
 */
export async function sourceSwitchExtension(
  id: string,
  newSource: ExtensionSource,
  opts: TransitionOpts & { version?: string },
): Promise<InstalledExtension> {
  const ext = await readInstalledExtensionById(id);
  if (!ext) {
    throw new LifecycleTransitionError(
      "EXT_NOT_FOUND",
      `installed_extension '${id}' not found`,
    );
  }
  // Re-verify provenance on the NEW source before switching.
  const sourceErrors = validateExtensionSource(newSource);
  if (sourceErrors.length > 0) {
    throw new LifecycleTransitionError(
      "INVALID_INPUT",
      `source-switch refused — new source provenance invalid/missing: ${sourceErrors.join(", ")}`,
      { sourceErrors },
    );
  }
  // Connector anchor invariant (cinatra#1125) — enforced on source-switch too,
  // not just install. A source-switch preserves the row's ANCHOR (owner_level /
  // owner_id / organization_id) but REPLACES its provenance, so switching an
  // existing platform static-bundle connector to a non-bundle source
  // (verdaccio / local / github) would recreate exactly the resolver-invisible
  // non-bundled connector the install chokepoint rejects. Evaluate the SAME
  // invariant against {existing anchor + NEW source}: the result must remain an
  // organization anchor, the #2697 workspace product anchor, or a platform/
  // workspace static-bundle anchor. Legitimate connector switches pass — the
  // boot seeder refreshes a platform anchor to another bundled source (still a
  // bundle anchor), and recordProvenance / dev-recompile switch an ORG-anchored
  // connector's provenance (the org anchor is preserved). A bundled-connector→
  // verdaccio/local switch is the invariant break and is refused here.
  //
  // cinatra#2697 (S3): the workspace PRODUCT anchor is admitted for the same
  // reason the install chokepoint now admits it — it is resolver-VISIBLE via
  // the org-first/workspace-fallback arm. This is not an extra allowance but a
  // REQUIREMENT of the relaxed install: the install pipeline records provenance
  // through this very function (`recordProvenance` → sourceSwitchExtension, the
  // only sanctioned provenance writer), so refusing here would leave every
  // "Workspace: All" connector install failing one step after the row landed.
  //
  // A product row and a BUNDLED workspace anchor are indistinguishable by tuple
  // (both are workspace / NULL / '__platform__'), so the discriminator is the
  // row's EXISTING provenance: a row that is currently a static-bundle anchor is
  // a bundled/system row and keeps the #1125 rule verbatim (it may only switch
  // to another bundle source — a bundled-connector→verdaccio/local rewrite is
  // still the invariant break). A workspace row whose current source is a real
  // pipeline source is a product install and may re-record its provenance.
  if (ext.kind === "connector") {
    const isBundleAnchor =
      (ext.ownerLevel === "platform" || ext.ownerLevel === "workspace") &&
      isStaticBundleAnchorSource(newSource);
    const isOrgAnchor =
      ext.ownerLevel === "organization" &&
      ext.organizationId != null &&
      ext.ownerId === ext.organizationId;
    const isWorkspaceProductAnchor =
      isWorkspaceAnchoredRow(ext) && !isStaticBundleAnchorSource(ext.source);
    if (!isBundleAnchor && !isOrgAnchor && !isWorkspaceProductAnchor) {
      throw new LifecycleTransitionError(
        "INVALID_INPUT",
        `connector source-switch would break the connector-anchor invariant — a connector must ` +
          `remain organization-anchored (owner_level='organization', owner_id = organization_id), ` +
          `workspace-anchored (owner_level='workspace', organization_id NULL, ` +
          `owner_id='${PLATFORM_OWNER_SENTINEL}'), or a ` +
          `static-bundle platform/workspace anchor; row is owner_level='${ext.ownerLevel}', ` +
          `owner_id='${ext.ownerId}', organization_id='${ext.organizationId ?? "null"}' and the new ` +
          `source.type='${
            (newSource as { type?: string } | null)?.type ?? "null"
          }' is not a static-bundle anchor`,
        {
          kind: ext.kind,
          ownerLevel: ext.ownerLevel,
          ownerId: ext.ownerId,
          organizationId: ext.organizationId,
          newSourceType: (newSource as { type?: string } | null)?.type ?? null,
        },
      );
    }
  }
  // DEVELOPMENT-RECORD provenance defence (cinatra#3788), a second layer under
  // the guard the development version record applies for itself.
  //
  // The development record exists for in-tree edits: the live-reload watcher
  // sees a folder under the extension scan root and records that folder as the
  // package's source. When an upload materializes INTO that scan root, the
  // watcher sees it too, and a switch to a digest-less checkout source erases
  // the one fact the install road needs back (`contentDigest` for a supplied
  // install, the registry identity for a marketplace one). The next upload of
  // the package is then refused and no control repairs the row.
  //
  // The refusal reads the ACTOR, so it binds the development road alone: the
  // install pipeline's own provenance write (`recordProvenance`, actor
  // `runtime-installer`) keeps its road byte for byte, and so does every other
  // caller. Nothing here widens what a source-switch may do.
  if (DEV_RECORD_ACTOR_SOURCES.has(opts.actor.source)) {
    const currentIsSupplied = isSuppliedDigestSource(ext.source);
    const currentIsRegistry = (ext.source as { type?: string } | null)?.type === "verdaccio";
    const newIsCheckout =
      (newSource.type === "local" || newSource.type === "git") &&
      !isSuppliedDigestSource(newSource);
    if ((currentIsSupplied || currentIsRegistry) && newIsCheckout) {
      throw new LifecycleTransitionError(
        "INVALID_INPUT",
        `the development version record may not rewrite this row's provenance: extension ` +
          `'${id}' (${ext.packageName}, kind='${ext.kind}') currently carries ` +
          `${currentIsSupplied ? "supplied (uploaded)" : "registry"} provenance ` +
          `(source.type='${(ext.source as { type?: string } | null)?.type ?? "null"}'), and a ` +
          `development record only ever records a source checkout or a static bundle; ` +
          `actor.source='${opts.actor.source}'`,
        {
          id,
          kind: ext.kind,
          currentSourceType: (ext.source as { type?: string } | null)?.type ?? null,
          newSourceType: (newSource as { type?: string } | null)?.type ?? null,
          actorSource: opts.actor.source,
        },
      );
    }
  }
  // status preserved (locked stays locked, archived stays archived).
  const updated = await _internalUpdateInstalledExtensionSource(id, newSource, opts.version);
  return updated;
}

/**
 * The undo of an install that is about to take an archived record over: archived again,
 * with the source, version, declarations and dependencies the record has now. The caller
 * holds the install lock from this reading to the undo, so nobody else writes in between.
 */
export async function prepareArchivedExtensionUndo(row: InstalledExtension): Promise<() => Promise<void>> {
  const stored = await readStoredContent(row.id);
  if (!stored) throw new LifecycleTransitionError("EXT_NOT_FOUND", `installed_extension '${row.id}' not found`);
  return async () => {
    await _internalUpdateInstalledExtensionStatusAndContent({ ...row, status: "archived" }, stored);
  };
}

/**
 * Record the manifest-declared dependency edges on a canonical row — the
 * EDGE-PERSISTENCE writer (#180). The dispatcher's install seed is
 * deliberately `dependencies: []` (the manifest is not readable before
 * materialize), so every MATERIALIZING install path calls this at its
 * finalize seam with the edges the dual-read helper
 * (`manifest-dependencies.ts`) read from the verified manifest. Status /
 * provenance are untouched (this is a metadata write, not a lifecycle
 * transition); each entry is re-validated structurally so a malformed edge
 * can never reach the row, no matter the caller.
 */
export async function recordExtensionDependencies(
  id: string,
  dependencies: ExtensionDependency[],
  opts: TransitionOpts,
): Promise<InstalledExtension> {
  const ext = await readInstalledExtensionById(id);
  if (!ext) {
    throw new LifecycleTransitionError(
      "EXT_NOT_FOUND",
      `installed_extension '${id}' not found`,
    );
  }
  for (const dep of dependencies) {
    const problems = validateExtensionDependencyShape(dep, ext.packageName);
    if (problems.length > 0) {
      throw new LifecycleTransitionError(
        "INVALID_INPUT",
        `recordExtensionDependencies refused for ${ext.packageName} — malformed edge ` +
          `${JSON.stringify(dep)}: ${problems.join("; ")} (actor: ${opts.actor.source}, reason: ${opts.reason})`,
        { dep, problems },
      );
    }
  }
  return _internalUpdateInstalledExtensionMetadata(id, { dependencies });
}

/**
 * Record the RESOLVED connector access declaration on a canonical row — the
 * DECLARATION-PERSISTENCE writer (cinatra#951). The host config reader
 * validates `cinatra/config.json` (fail-closed) at registration/materialize
 * and calls this at the same finalize seam as `recordExtensionDependencies`,
 * so a finalized connector install implies a cached declaration. Status /
 * provenance are untouched (a metadata write, not a lifecycle transition);
 * the value is re-validated structurally so a malformed declaration can never
 * reach the row, no matter the caller. `null` explicitly clears the cache
 * (non-connector kinds never set it).
 */
export async function recordExtensionAccessDeclaration(
  id: string,
  declaration: ResolvedConnectorAccessDeclaration | null,
  opts: TransitionOpts,
): Promise<InstalledExtension> {
  const ext = await readInstalledExtensionById(id);
  if (!ext) {
    throw new LifecycleTransitionError(
      "EXT_NOT_FOUND",
      `installed_extension '${id}' not found`,
    );
  }
  if (declaration !== null && !isResolvedConnectorAccessDeclaration(declaration)) {
    throw new LifecycleTransitionError(
      "INVALID_INPUT",
      `recordExtensionAccessDeclaration refused for ${ext.packageName} — malformed ` +
        `declaration ${JSON.stringify(declaration)} (actor: ${opts.actor.source}, reason: ${opts.reason})`,
      { declaration },
    );
  }
  return _internalUpdateInstalledExtensionMetadata(id, { accessDeclaration: declaration });
}

/**
 * Record the connection fields a connector's own manifest DECLARES on its
 * canonical row (cinatra#5317, step 1): `cinatra.mcpPrimitivePrefixes`,
 * `cinatra.consumesConnectionFrom`, `cinatra.connectionConfigurationOnly` (and
 * whatever further field the one shared rule names), values as written. Called
 * where the access declaration is recorded: the install finalize seam, the boot
 * registration of the built-in connectors and the dev setup. Status / provenance
 * are untouched (a metadata write). The value is judged again by the shared rule
 * (scripts/extensions/lib/connector-connection-fields.mjs), so a wrong
 * declaration never reaches the row, whoever calls. `null` records "declares
 * none"; a row of another kind is refused a non-null value.
 */
export async function recordExtensionConnectorConnectionDeclaration(
  id: string,
  declaration: Record<string, unknown> | null,
  opts: TransitionOpts,
): Promise<InstalledExtension> {
  const ext = await readInstalledExtensionById(id);
  if (!ext) {
    throw new LifecycleTransitionError(
      "EXT_NOT_FOUND",
      `installed_extension '${id}' not found`,
    );
  }
  const problems =
    declaration === null
      ? []
      : typeof declaration !== "object" || Array.isArray(declaration)
        ? ["the declaration is not an object"]
        : ext.kind !== "connector"
          ? [`a package of kind ${ext.kind} declares no connection fields`]
          : connectorConnectionProblems(declaration, ext.packageName);
  if (problems.length > 0) {
    throw new LifecycleTransitionError(
      "INVALID_INPUT",
      `recordExtensionConnectorConnectionDeclaration refused for ${ext.packageName} — ` +
        `${problems.join(" ")} (actor: ${opts.actor.source}, reason: ${opts.reason})`,
      { declaration },
    );
  }
  return _internalUpdateInstalledExtensionMetadata(id, {
    connectorConnectionDeclaration: declaration === null ? null : { ...declaration },
  });
}

/**
 * Record what an agent package declares about the assistant it is, or that it declares
 * none (cinatra#1927). The dispatcher calls it as the last step of an install or update,
 * for the files just installed (`activeDigest`). It creates no user, handle or audience.
 */
export async function recordExtensionAssistantDeclaration(
  id: string,
  installed: { activeDigest: string; declaration: ResolvedAssistantDeclaration | null },
  opts: TransitionOpts,
): Promise<void> {
  const ext = await readInstalledExtensionById(id);
  if (!ext) throw new LifecycleTransitionError("EXT_NOT_FOUND", `installed_extension '${id}' not found`);
  const { activeDigest, declaration } = installed;
  let judged: ResolvedAssistantDeclaration | null = null;
  if (declaration !== null) {
    // Judged again here, so nothing but the shared parser's own result reaches the row.
    const parsed = safeParseAssistantDeclaration(
      { formatVersion: declaration.formatVersion, assistant: declaration.block },
      { packageName: ext.packageName },
    );
    if (ext.kind !== "agent" || !parsed.ok || !parsed.declaration) {
      const why = ext.kind !== "agent" ? `a package of kind ${ext.kind} declares no assistant`
        : parsed.ok ? "it has no assistant block" : parsed.error;
      throw new LifecycleTransitionError(
        "INVALID_INPUT",
        `recordExtensionAssistantDeclaration refused for ${ext.packageName} — ${why} ` +
          `(actor: ${opts.actor.source}, reason: ${opts.reason})`,
      );
    }
    judged = parsed.declaration;
  }
  await _internalUpdateInstalledExtensionMetadata(
    id, { assistantDeclaration: judged }, { installedFiles: activeDigest },
  );
}

/**
 * Record the widget-auth token keys the SRI-verified manifest DECLARES on a
 * canonical row (owner ruling 2026-07-23 — widget-auth delivery fix, path B).
 * The install pipeline computes the declared keys from the integrity-verified
 * materialized manifest and calls this at the ownership-grant seam, so the
 * marketplace-install-PROVENANCE owner arm (arm (c)) reads its P5 declaration
 * from THIS tamper-proof canonical column rather than re-reading the mutable
 * `/data/extensions` store. Always writes the CURRENT declaration (including the
 * empty array) so a re-install that DROPS a key clears a stale non-empty value.
 * Status / provenance are untouched (a metadata write, not a lifecycle
 * transition); the value is re-validated structurally (an array of non-empty
 * strings) so a malformed declaration can never reach the row, no matter the
 * caller.
 */
export async function recordExtensionWidgetAuthTokenKeys(
  id: string,
  tokenKeys: readonly string[],
  opts: TransitionOpts,
): Promise<InstalledExtension> {
  const ext = await readInstalledExtensionById(id);
  if (!ext) {
    throw new LifecycleTransitionError(
      "EXT_NOT_FOUND",
      `installed_extension '${id}' not found`,
    );
  }
  if (
    !Array.isArray(tokenKeys) ||
    tokenKeys.some((k) => typeof k !== "string" || k.trim().length === 0)
  ) {
    throw new LifecycleTransitionError(
      "INVALID_INPUT",
      `recordExtensionWidgetAuthTokenKeys refused for ${ext.packageName} — malformed ` +
        `token keys ${JSON.stringify(tokenKeys)} (actor: ${opts.actor.source}, reason: ${opts.reason})`,
      { tokenKeys },
    );
  }
  // Normalize (trim + de-dup + sort) so the recorded declaration is canonical
  // regardless of manifest ordering — the resolver's `includes` check is
  // order-insensitive, but a stable value avoids spurious write churn.
  const normalized = Array.from(new Set(tokenKeys.map((k) => k.trim()))).sort();
  return _internalUpdateInstalledExtensionMetadata(id, { widgetAuthTokenKeys: normalized });
}

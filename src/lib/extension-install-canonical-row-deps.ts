import "server-only";

// The CANONICAL-ROW slice of the install pipeline's default deps — every dep
// here reads or writes the ONE `installed_extension` row of the install's exact
// (package, org) scope (canonical source / dependency edges):
//
//  - `chooseInstallRow`        — chooses that row, once, before anything else;
//  - `undoInstallRow`          — the writes that follow are the rollback;
//  - `recordProvenance`        — the outcome-seam provenance write (the ONLY
//                                sanctioned writer, `sourceSwitchExtension`) +
//                                the `current` mirror (cinatra#792);
//  - `readActiveDigest`        — the finalize-time cross-check basis (#792);
//  - `readCurrentSource`       — the rollback capture of the prior source;
//  - `readCurrentDependencies` — the rollback capture of the prior edges (#180);
//  - `persistDependencyEdges`  — the finalize-seam edge write (#180).
//
// Extracted VERBATIM from `extension-install-pipeline.ts`'s default factory
// (the pipeline is a baselined file-size-ratchet bottleneck: vertical slices
// move OUT; ceilings only shrink). Behavior-identical: same fail-closed
// single-row resolution, same write order, same dynamic imports.

import { readFile } from "node:fs/promises";
import path from "node:path";

import type { InstalledExtension } from "@cinatra-ai/extensions/canonical-types";
import type { ResolvedAssistantDeclaration } from "@/lib/assistant-declaration-host";
import type { InstallPipelineDeps } from "@/lib/extension-install-pipeline";
import { connectorConnectionDeclarationOf } from "../../scripts/extensions/lib/connector-connection-fields.mjs";

/**
 * Canonical-row install deps for the widget-auth DECLARED token keys (owner
 * ruling 2026-07-23 — the widget-auth delivery fix, path B). Records the
 * SRI-verified manifest's declared `cinatra.widgetStream[.auth].tokenConfigKey`
 * set onto the SAME canonical row the provenance/edges/access-declaration writes
 * bind (boundRowId-aware), so the marketplace-install-PROVENANCE owner arm
 * (arm (c)) reads its P5 declaration from the tamper-proof canonical column
 * instead of re-reading the mutable `/data/extensions` store. Written at the
 * FINALIZE SEAM (after `recordProvenance`) so the column is crash-consistent
 * with the row's source: a crash between the source write and journal-finalize
 * leaves the row un-anchorable (`selectActiveDigest` mismatch), so an OLD
 * finalized anchor can never pair with NEW-version keys.
 */
export type WidgetAuthTokenKeysInstallDeps = {
  /** Persist the CURRENT declared token keys (incl. `[]` — a re-install that
   * DROPS a key clears the stale non-empty value) onto the SAME (package, org)
   * row the provenance write binds. */
  persistWidgetAuthTokenKeys?: (input: {
    packageName: string;
    orgId: string | null;
    tokenKeys: string[];
  }) => Promise<void>;
  /** Capture the row's CURRENT `widget_auth_token_keys` for the (package, org)
   * BEFORE the finalize seam overwrites it — restored on a failed UPDATE
   * (`null` = legacy/absent, restored as the explicit clear). */
  readCurrentWidgetAuthTokenKeys?: (
    packageName: string,
    orgId: string | null,
  ) => Promise<string[] | null>;
};

type CanonicalRowInstallDeps = Pick<
  InstallPipelineDeps,
  | "chooseInstallRow"
  | "undoInstallRow"
  | "recordProvenance"
  | "readActiveDigest"
  | "readCurrentSource"
  | "readCurrentDependencies"
  | "persistDependencyEdges"
  | "readCurrentAccessDeclaration"
  | "persistAccessDeclaration"
  | "persistWidgetAuthTokenKeys"
  | "readCurrentWidgetAuthTokenKeys"
  | "persistConnectorConnectionDeclaration"
  | "readCurrentConnectorConnectionDeclaration"
  | "persistAssistantDeclaration"
  | "readCurrentAssistantDeclaration"
>;

/** The one `installed_extension` row an install reads, writes and rolls back. */
export type InstallRow = {
  /** Choose the row, once per install: a later lookup could answer with another one, because
   *  archiving a marketplace row leaves the built-in row beneath it as the package's live row.
   *  A caller that already picked the row passes its id: the install then works on that row or
   *  is refused, when the row is archived by now or is not the package's one live row. */
  choose: (packageName: string, orgId: string | null, pickedRowId?: string) => Promise<void>;
  /** The chosen row as it is now, archived or not; without a choice, the single live row. */
  read: (packageName: string, orgId: string | null) => Promise<InstalledExtension | null>;
  /** From now on the writes put back what the row held, also when it was archived meanwhile. */
  undo: () => void;
  /** Whether a write must be refused when the row is archived. */
  liveOnly: () => boolean;
};

export function makeInstallRow(boundRowId?: string): InstallRow {
  // `undefined`: nothing chosen yet; `null`: there was no single live row to choose.
  let rowId: string | null | undefined = boundRowId;
  let undoing = false;
  const lookUp = async (packageName: string, orgId: string | null) => {
    const { readInstalledExtensionsByPackageName } = await import(
      "@cinatra-ai/extensions/canonical-store"
    );
    const { pickSingleActiveRow } = await import("@/lib/extension-install-anchor");
    return pickSingleActiveRow(await readInstalledExtensionsByPackageName(packageName), orgId);
  };
  const read = async (packageName: string, orgId: string | null) => {
    if (rowId === undefined) return lookUp(packageName, orgId);
    if (rowId === null) return null; // fail closed at the call sites, same as ambiguous scope
    const { readInstalledExtensionById } = await import("@cinatra-ai/extensions/canonical-store");
    const row = await readInstalledExtensionById(rowId);
    return row && row.packageName === packageName && (row.organizationId ?? null) === orgId ? row : null;
  };
  return {
    choose: async (packageName, orgId, pickedRowId) => {
      undoing = false;
      // A bound row is a version beside the default one, so the lookup never answers with it.
      const row = await (boundRowId ? read : lookUp)(packageName, orgId);
      const live = row?.status === "active" || row?.status === "locked";
      const expected = boundRowId ?? pickedRowId;
      if (expected && (!live || row.id !== expected)) {
        throw new Error(
          `install of ${packageName} refused: installed_extension row ${expected} is no longer ` +
            `the live row to install on — nothing was written`,
        );
      }
      rowId = row?.id ?? null;
    },
    read,
    undo: () => {
      undoing = true;
    },
    liveOnly: () => !undoing,
  };
}

/**
 * Build the canonical-row deps for `makeDefaultInstallPipelineDeps`.
 *
 * `provenanceRegistryUrl` maps the install request's registry URL to the FINAL
 * provenance identity: a gatekept install fetches through the marketplace
 * broker read-proxy but must record the real `registry.cinatra.ai` identity,
 * NEVER the broker URL — the loader classifies trust on the recorded registry
 * URL, so recording the delivery mechanism would corrupt the trust anchor.
 * When gatekeeping is OFF the mapper returns the input unchanged.
 */
export function makeCanonicalRowInstallDeps(opts: {
  provenanceRegistryUrl: (requestRegistryUrl: string) => string;
  /**
   * BIND every canonical-row read/write to this EXACT row id instead of the
   * (package, org) single-default-row resolution (cinatra#1040 S3 — the
   * side-by-side installer targets its own NON-DEFAULT version row; the
   * default resolution would bind the DEFAULT row and clobber its provenance/
   * edges). The bound row must still match the requested (package, org) scope
   * — a mismatch fails closed.
   */
  boundRowId?: string;
  /** The row of this install, when further writers share it (the supplied road). */
  installRow?: InstallRow;
  /**
   * Whether `recordProvenance` mirrors the digest into the plain-text
   * per-PACKAGE `current` store file (default true). The side-by-side
   * installer passes FALSE: `current` is package-scoped shared state owned by
   * the DEFAULT version — a non-default install must never repoint it.
   */
  mirrorCurrentDigest?: boolean;
}): CanonicalRowInstallDeps {
  const installRow = opts.installRow ?? makeInstallRow(opts.boundRowId);
  const resolveTarget = installRow.read;

  return {
    chooseInstallRow: installRow.choose,
    undoInstallRow: installRow.undo,
    recordProvenance: async (p) => {
      // The ONLY sanctioned provenance writer is sourceSwitchExtension (it
      // re-validates the source then writes via the lifecycle path). Resolve the
      // canonical row for the SAME (package, org) scope the journal + grant use,
      // so a multi-org package never records one org's source against another
      // org's finalized journal/grant (the trust gate must resolve ONE row).
      // Exactly ONE active row must match this (package, org) scope; 0 or >1
      // (ambiguous owner scope) fails closed — provenance must bind the single
      // row the anchor will later resolve, never an arbitrary owner's install.
      const target = await resolveTarget(p.packageName, p.orgId);
      if (!target) {
        throw new Error(
          `recordProvenance: expected exactly 1 active installed_extension row for ${p.packageName} in org ${p.orgId ?? "(global)"} (0 or ambiguous owner scope) — fail closed`,
        );
      }
      const { sourceSwitchExtension } = await import("@cinatra-ai/extensions/lifecycle-primitive");
      await sourceSwitchExtension(
        target.id,
        {
          type: "verdaccio",
          registryUrl: opts.provenanceRegistryUrl(p.registryUrl),
          packageName: p.packageName,
          version: p.version,
          integrity: p.integrity,
          contentHash: p.contentHash,
          ...(p.attestedSha256 ? { attestedSha256: p.attestedSha256 } : {}),
          ...(p.signature ? { signature: p.signature } : {}),
          ...(p.closureHash ? { closureHash: p.closureHash } : {}),
          // cinatra#792: the DB-authoritative active digest, written at the
          // outcome seam (forward install AND durable-rollback re-record).
          // Absent when the caller carried none (legacy prior source) — read-
          // time selection then falls back to the journal digest.
          ...(p.digest ? { activeDigest: p.digest } : {}),
        },
        { actor: { source: "runtime-installer" }, liveOnly: installRow.liveOnly(), reason: `runtime install provenance @ ${p.version}` },
      );
      // Mirror the digest into the plain-text `current` store file (cinatra#792)
      // on EVERY activeDigest write — best-effort, never a selector/trust input.
      // SKIPPED for a bound non-default row (cinatra#1040 S3): `current` is
      // package-scoped shared state owned by the default version.
      if (opts.mirrorCurrentDigest !== false) {
        const { mirrorCurrentDigestBestEffort } = await import("@/lib/extension-store-io");
        await mirrorCurrentDigestBestEffort({
          ...(p.storeRoot ? { dataRoot: p.storeRoot } : {}),
          kind: target.kind,
          packageName: p.packageName,
          digest: p.digest,
        });
      }
    },
    // FINALIZE-TIME CROSS-CHECK basis (cinatra#792): the canonical row's
    // just-written activeDigest at the SAME (package, org) scope.
    readActiveDigest: async (packageName, orgId) => {
      const target = await resolveTarget(packageName, orgId);
      const src = target?.source;
      if (!src || (src as { type?: string }).type !== "verdaccio") return null;
      return (src as { activeDigest?: string }).activeDigest ?? null;
    },
    // CAPTURE: read the CURRENT canonical verdaccio source for the EXACT
    // (package, org) scope the journal + grant use — captured BEFORE
    // recordProvenance overwrites it, so the post-commit rollback can re-record
    // the OLD source.
    readCurrentSource: async (packageName, orgId) => {
      const target = await resolveTarget(packageName, orgId);
      const src = target?.source;
      if (!src || (src as { type?: string }).type !== "verdaccio") return null;
      const v = src as {
        registryUrl: string;
        version: string;
        integrity: string;
        contentHash?: string;
        attestedSha256?: string;
        signature?: string;
        closureHash?: string;
        activeDigest?: string;
      };
      return {
        registryUrl: v.registryUrl,
        version: v.version,
        integrity: v.integrity,
        ...(v.contentHash ? { contentHash: v.contentHash } : {}),
        ...(v.attestedSha256 ? { attestedSha256: v.attestedSha256 } : {}),
        ...(v.signature ? { signature: v.signature } : {}),
        ...(v.closureHash ? { closureHash: v.closureHash } : {}),
        // cinatra#792: the prior install's DB-authoritative digest — re-pinned
        // (row + `current` mirror) by the durable rollback.
        ...(v.activeDigest ? { activeDigest: v.activeDigest } : {}),
      };
    },
    // CAPTURE (#180): the prior canonical row's persisted dependency edges —
    // restored by both unwind paths when an UPDATE fails after the finalize
    // seam overwrote them with the new manifest's edges.
    readCurrentDependencies: async (packageName, orgId) => {
      const target = await resolveTarget(packageName, orgId);
      return target ? target.dependencies : null;
    },
    // EDGE PERSISTENCE at the finalize seam (#180): the sanctioned canonical
    // writer, bound to the SAME single (package, org) row the provenance write
    // resolved.
    persistDependencyEdges: async (p) => {
      const target = await resolveTarget(p.packageName, p.orgId);
      if (!target) {
        throw new Error(
          `persistDependencyEdges: expected exactly 1 active installed_extension row for ${p.packageName} in org ${p.orgId ?? "(global)"} (0 or ambiguous owner scope) — fail closed`,
        );
      }
      const { recordExtensionDependencies } = await import(
        "@cinatra-ai/extensions/lifecycle-primitive"
      );
      await recordExtensionDependencies(target.id, p.dependencies, {
        actor: { source: "runtime-installer" }, liveOnly: installRow.liveOnly(),
        reason: `manifest dependency edges @ install`,
      });
    },
    // CAPTURE (cinatra#951): the prior canonical row's cached connector access
    // DECLARATION — restored by both unwind paths when an UPDATE fails after
    // the finalize seam overwrote it (mirrors readCurrentDependencies).
    readCurrentAccessDeclaration: async (packageName, orgId) => {
      const target = await resolveTarget(packageName, orgId);
      return target?.accessDeclaration ?? null;
    },
    // DECLARATION PERSISTENCE at the finalize seam (cinatra#951): the
    // sanctioned canonical writer, bound to the SAME single (package, org)
    // row the provenance write resolved.
    persistAccessDeclaration: async (p) => {
      const target = await resolveTarget(p.packageName, p.orgId);
      if (!target) {
        throw new Error(
          `persistAccessDeclaration: expected exactly 1 active installed_extension row for ${p.packageName} in org ${p.orgId ?? "(global)"} (0 or ambiguous owner scope) — fail closed`,
        );
      }
      const { recordExtensionAccessDeclaration } = await import(
        "@cinatra-ai/extensions/lifecycle-primitive"
      );
      await recordExtensionAccessDeclaration(target.id, p.declaration, {
        actor: { source: "runtime-installer" }, liveOnly: installRow.liveOnly(),
        reason: `connector access declaration @ install`,
      });
    },
    // WIDGET-AUTH DECLARED TOKEN KEYS at the finalize seam (owner ruling
    // 2026-07-23): the SRI-verified manifest's declared token keys land on the
    // SAME single (package, org) row the provenance write resolved (boundRowId-
    // aware, so a non-default side-by-side install writes to its OWN row, never
    // clobbering the default's declaration). The tamper-proof P5 source arm (c)
    // reads.
    persistWidgetAuthTokenKeys: async (p) => {
      const target = await resolveTarget(p.packageName, p.orgId);
      if (!target) {
        throw new Error(
          `persistWidgetAuthTokenKeys: expected exactly 1 active installed_extension row for ${p.packageName} in org ${p.orgId ?? "(global)"} (0 or ambiguous owner scope) — fail closed`,
        );
      }
      const { recordExtensionWidgetAuthTokenKeys } = await import(
        "@cinatra-ai/extensions/lifecycle-primitive"
      );
      await recordExtensionWidgetAuthTokenKeys(target.id, p.tokenKeys, {
        actor: { source: "runtime-installer" }, liveOnly: installRow.liveOnly(),
        reason: `widget-auth declared token keys @ install (owner ruling 2026-07-23)`,
      });
    },
    // CAPTURE (owner ruling 2026-07-23): the prior canonical row's recorded
    // widget-auth token keys — restored by both unwind paths when an UPDATE fails
    // after the finalize seam overwrote it (mirrors readCurrentAccessDeclaration).
    readCurrentWidgetAuthTokenKeys: async (packageName, orgId) => {
      const target = await resolveTarget(packageName, orgId);
      return target?.widgetAuthTokenKeys ?? null;
    },
    readCurrentAssistantDeclaration: async (packageName, orgId) =>
      (await resolveTarget(packageName, orgId))?.assistantDeclaration ?? null,
    persistAssistantDeclaration: async (p) => {
      const target = await resolveTarget(p.packageName, p.orgId);
      if (!target) {
        throw new Error(
          `persistAssistantDeclaration: expected exactly 1 active installed_extension row for ${p.packageName} in org ${p.orgId ?? "(global)"} (0 or ambiguous owner scope) — fail closed`,
        );
      }
      const { recordExtensionAssistantDeclaration } = await import("@cinatra-ai/extensions/lifecycle-primitive");
      await recordExtensionAssistantDeclaration(target.id, p.declaration, {
        actor: { source: "runtime-installer" }, liveOnly: installRow.liveOnly(),
        reason: "assistant declaration at install",
      });
    },
    // THE DECLARED CONNECTION FIELDS at the finalize seam (cinatra#5317, step 1):
    // the connector's own declaration lands on the SAME single (package, org) row
    // the provenance write resolved; captured first and restored by both unwind
    // paths (captureConnectorConnectionDeclaration, below).
    persistConnectorConnectionDeclaration: async (p) => {
      const target = await resolveTarget(p.packageName, p.orgId);
      if (!target) {
        throw new Error(
          `persistConnectorConnectionDeclaration: expected exactly 1 active installed_extension row for ${p.packageName} in org ${p.orgId ?? "(global)"} (0 or ambiguous owner scope) — fail closed`,
        );
      }
      const { recordExtensionConnectorConnectionDeclaration } = await import(
        "@cinatra-ai/extensions/lifecycle-primitive"
      );
      await recordExtensionConnectorConnectionDeclaration(target.id, p.declaration, {
        actor: { source: "runtime-installer" }, liveOnly: installRow.liveOnly(),
        reason: "declared connection fields @ install (cinatra#5317)",
      });
    },
    readCurrentConnectorConnectionDeclaration: async (packageName, orgId) => {
      const target = await resolveTarget(packageName, orgId);
      return target?.connectorConnectionDeclaration ?? null;
    },
  };
}

/**
 * WIDGET-AUTH TOKEN-KEYS PERSISTENCE at the FINALIZE SEAM (owner ruling
 * 2026-07-23): record the SRI-verified manifest's declared token keys on the
 * canonical row, with the same crash-consistency guarantees as the dependency
 * edges / access declaration. Written UNCONDITIONALLY (including `[]`) so a
 * re-install that DROPS a key clears a stale non-empty declaration and a null
 * column reliably means "legacy row" (arm (c) fails closed on it). A pure no-op
 * when unwired (older pipeline unit tests). A throw aborts the finalize (the
 * pipeline's existing unwind handles it).
 */
export async function persistWidgetAuthTokenKeysAtFinalize(
  deps: Pick<WidgetAuthTokenKeysInstallDeps, "persistWidgetAuthTokenKeys">,
  input: { packageName: string; orgId: string | null; tokenKeys: readonly string[] },
): Promise<void> {
  if (!deps.persistWidgetAuthTokenKeys) return;
  await deps.persistWidgetAuthTokenKeys({
    packageName: input.packageName,
    orgId: input.orgId,
    tokenKeys: [...input.tokenKeys],
  });
}

/**
 * Restore the OLD recorded token keys on a failed UPDATE (owner ruling
 * 2026-07-23) — the finalize seam may have overwritten them with the NEW
 * manifest's declaration; with the OLD install still live, leaving them would let
 * arm (c) honor the OLD provider for the NEW version's keys. Keyed on `isUpdate`
 * (a fresh install's placeholder row is dropped by the dispatcher — nothing to
 * restore); a captured NULL prior (legacy/absent column) restores to `[]`, never
 * re-manufacturing a stale non-empty value. Best-effort: a failed restore reports
 * through `onFailure` and never throws.
 */
export async function restorePriorWidgetAuthTokenKeys(
  deps: Pick<WidgetAuthTokenKeysInstallDeps, "persistWidgetAuthTokenKeys">,
  input: { packageName: string; orgId: string | null; isUpdate: boolean; prior: string[] | null },
  onFailure: (reason: string) => void,
): Promise<void> {
  if (!input.isUpdate || !deps.persistWidgetAuthTokenKeys) return;
  const persist = deps.persistWidgetAuthTokenKeys;
  try {
    await persist({ packageName: input.packageName, orgId: input.orgId, tokenKeys: input.prior ?? [] });
  } catch (restoreErr) {
    // FAIL CLOSED on a restore-write failure (owner ruling 2026-07-23, codex
    // round-4). If we cannot re-pin the OLD keys, the column must NOT be left
    // holding the failed NEW-version keys — a re-anchored OLD source paired with
    // NEW keys would let arm (c) honor a provider for a store its manifest never
    // declared. Clearing to [] makes arm (c) resolve NO owner (fail-closed) for
    // whatever source ends up anchored. This is a SECOND best-effort write; if it
    // ALSO fails the rollback is doubly non-clean (both errors reported) — the
    // operator-recovery path every durable-restore axis shares. Either way the
    // step is marked failed (a NON-clean rollback), never a silent success.
    const rMsg = restoreErr instanceof Error ? restoreErr.message : String(restoreErr);
    try {
      await persist({ packageName: input.packageName, orgId: input.orgId, tokenKeys: [] });
      onFailure(`token-keys restore failed (${rMsg}); column FAIL-CLOSED to [] instead`);
    } catch (clearErr) {
      const cMsg = clearErr instanceof Error ? clearErr.message : String(clearErr);
      onFailure(`token-keys restore AND fail-closed clear both failed (${rMsg}; ${cMsg})`);
    }
  }
}

// ---------------------------------------------------------------------------
// THE DECLARED CONNECTION FIELDS of a connector on its install record
// (cinatra#5317, step 1): the reading from a materialized package (also used by
// the dev setup) and the finalize-seam write with its rollback. What the
// connector's own manifest declares about its tools and its connection is
// stamped where the access declaration is stamped: the install finalize seam
// (here), the boot registration of the built-in connectors
// (static-bundle-lifecycle.ts) and the dev setup (dev-auto-setup.ts). The writer
// is the lifecycle primitive's `recordExtensionConnectorConnectionDeclaration`,
// which judges the value again. No reader uses the column yet.
// ---------------------------------------------------------------------------

/**
 * The declared connection fields of the package materialized at `storeDir`:
 * `undefined` when it is no connector (or has no readable manifest), `null` for
 * a connector that declares none of the fields, else the fields as written.
 * The kind is the manifest's own `cinatra.kind`.
 */
export async function readConnectorConnectionDeclarationFromStore(
  storeDir: string,
): Promise<Record<string, unknown> | null | undefined> {
  let manifest: { cinatra?: { kind?: unknown } } | null;
  try {
    manifest = JSON.parse(await readFile(path.join(storeDir, "package.json"), "utf8"));
  } catch {
    return undefined;
  }
  const cinatra = manifest?.cinatra;
  if (!cinatra || cinatra.kind !== "connector") return undefined;
  return connectorConnectionDeclarationOf("connector", cinatra) ?? null;
}

/** The install pipeline deps of the declared connection fields (all optional: a no-op when unwired). */
export type ConnectorConnectionDeclarationInstallDeps = {
  /** Read the declared fields of the materialized package (see readConnectorConnectionDeclarationFromStore). */
  readConnectorConnectionDeclaration?: (storeDir: string) => Promise<Record<string, unknown> | null | undefined>;
  /** Stamp the fields on the SAME (package, org) row the provenance write binds. */
  persistConnectorConnectionDeclaration?: (input: {
    packageName: string;
    orgId: string | null;
    declaration: Record<string, unknown> | null;
  }) => Promise<void>;
  /** The row's CURRENT value, captured before the finalize seam overwrites it. */
  readCurrentConnectorConnectionDeclaration?: (
    packageName: string,
    orgId: string | null,
  ) => Promise<Record<string, unknown> | null>;
};

export type ConnectorConnectionDeclarationAtInstall = {
  /** Stamp the NEW declaration at the finalize seam (no-op for another kind or when unwired). */
  persist(): Promise<void>;
  /** On a failed UPDATE, put the captured prior value back; a failure reports through `onFailure`, never throws. */
  restore(onFailure: (reason: string) => void): Promise<void>;
};

/**
 * Read the NEW declaration of the materialized package and, for an update,
 * capture the row's prior value — BEFORE the finalize seam writes. The result
 * carries the finalize-seam write and the rollback, so the pipeline holds one
 * value for both.
 */
export async function captureConnectorConnectionDeclaration(
  deps: object,
  input: { packageName: string; orgId: string | null; storeDir: string; isUpdate: boolean },
): Promise<ConnectorConnectionDeclarationAtInstall> {
  const d = deps as ConnectorConnectionDeclarationInstallDeps;
  const read = d.readConnectorConnectionDeclaration ?? readConnectorConnectionDeclarationFromStore;
  const declaration = d.persistConnectorConnectionDeclaration ? await read(input.storeDir) : undefined;
  const prior =
    declaration !== undefined && input.isUpdate
      ? ((await d.readCurrentConnectorConnectionDeclaration?.(input.packageName, input.orgId)) ?? null)
      : null;
  let written = false;
  return {
    async persist() {
      if (declaration === undefined || !d.persistConnectorConnectionDeclaration) return;
      await d.persistConnectorConnectionDeclaration({ packageName: input.packageName, orgId: input.orgId, declaration });
      written = true;
    },
    async restore(onFailure) {
      if (!written || !input.isUpdate || !d.persistConnectorConnectionDeclaration) return;
      try {
        await d.persistConnectorConnectionDeclaration({
          packageName: input.packageName,
          orgId: input.orgId,
          declaration: prior,
        });
      } catch (err) {
        onFailure(err instanceof Error ? err.message : String(err));
      }
    },
  };
}

/**
 * Keep each declaration's rollback independent so a failed restore cannot skip the other.
 * The assistant declaration's earlier value is read from the row on every install: a retry
 * of a broken install and the first update of a built-in package have no finalized journal,
 * and their row can hold a declaration all the same.
 */
export async function captureInstallDeclarations(
  deps: InstallPipelineDeps,
  input: { packageName: string; orgId: string | null; storeDir: string; isUpdate: boolean },
  declaration: ResolvedAssistantDeclaration | null,
) {
  const connection = await captureConnectorConnectionDeclaration(deps, input);
  const { packageName, orgId } = input;
  const persist = deps.persistAssistantDeclaration;
  const prior = persist
    ? (await deps.readCurrentAssistantDeclaration?.(packageName, orgId)) ?? null
    : null;
  let written = false;
  return {
    async persist() {
      await connection.persist();
      if (!persist || (declaration === null && prior === null)) return;
      await persist({ packageName, orgId, declaration });
      written = true;
    },
    async restore(report: (step: "connection-declaration" | "assistant-declaration", reason: string) => void) {
      await connection.restore((reason) => report("connection-declaration", reason));
      if (!written || !persist) return;
      try {
        await persist({ packageName, orgId, declaration: prior });
      } catch (err) {
        report("assistant-declaration", err instanceof Error ? err.message : String(err));
      }
    },
  };
}

import "server-only";

// One in-memory view of the INSTALLED connectors (cinatra#5317, step 1).
//
// Core learns of a connector only from what is installed, on every installation
// type and road. Readers that need an answer at once (a synchronous check, a
// list on every request) read this view instead of a list in core: the live
// (`active` | `locked`) installed_extension rows of kind `connector`, each with
// the connection fields its own manifest declares (the
// `connector_connection_declaration` column, stamped at install finalize, boot
// registration and dev setup).
//
//   - Loaded at boot (`loadInstalledConnectorView`, after the static-bundle
//     anchors are ensured).
//   - Refreshed in this process on every install-record write — install,
//     uninstall, archive, restore, provenance switch, metadata stamp — through
//     the lifecycle primitive's change signal
//     (@cinatra-ai/extensions/installed-extension-changes).
//   - Another process does not see that signal: a reader that misses a package
//     reads it through from the database (`readInstalledConnector`).
//
// NO READER USES THE VIEW YET (step 3 moves them); the hand list stays their
// source, so behaviour is unchanged.

import type { InstalledExtension } from "@cinatra-ai/extensions/canonical-types";

/** One live install record of a connector, as the view holds it. */
export type InstalledConnectorEntry = {
  rowId: string;
  packageName: string;
  version: string;
  status: "active" | "locked";
  ownerLevel: string;
  organizationId: string | null;
  isDefault: boolean;
  /** The fields the connector's own manifest declares; `null` = declares none, or not stamped yet. */
  connectionDeclaration: Record<string, unknown> | null;
};

type ViewState = {
  byPackage: Map<string, InstalledConnectorEntry[]>;
  loaded: boolean;
  /** The reload in flight; a change during it schedules one more. */
  reloading: Promise<void> | null;
  again: boolean;
  unsubscribe: (() => void) | null;
};

const VIEW_KEY = Symbol.for("cinatra.installed-connector-view");
type GlobalWithView = typeof globalThis & { [VIEW_KEY]?: ViewState };

function state(): ViewState {
  const g = globalThis as GlobalWithView;
  g[VIEW_KEY] ??= { byPackage: new Map(), loaded: false, reloading: null, again: false, unsubscribe: null };
  return g[VIEW_KEY];
}

/** The view's entry of one live connector row; `null` for any other row. */
export function toInstalledConnectorEntry(row: InstalledExtension): InstalledConnectorEntry | null {
  if (row.kind !== "connector") return null;
  if (row.status !== "active" && row.status !== "locked") return null;
  return {
    rowId: row.id,
    packageName: row.packageName,
    version: row.version ?? "0.0.0",
    status: row.status,
    ownerLevel: row.ownerLevel,
    organizationId: row.organizationId,
    isDefault: row.isDefault ?? true,
    connectionDeclaration: row.connectorConnectionDeclaration ?? null,
  };
}

function group(rows: readonly InstalledExtension[]): Map<string, InstalledConnectorEntry[]> {
  const byPackage = new Map<string, InstalledConnectorEntry[]>();
  for (const row of rows) {
    const entry = toInstalledConnectorEntry(row);
    if (!entry) continue;
    const bucket = byPackage.get(entry.packageName);
    if (bucket) bucket.push(entry);
    else byPackage.set(entry.packageName, [entry]);
  }
  return byPackage;
}

async function readAllConnectorRows(): Promise<InstalledExtension[]> {
  const { listInstalledExtensions } = await import("@cinatra-ai/extensions/canonical-store");
  return listInstalledExtensions({ kind: "connector" });
}

async function readPackageRows(packageName: string): Promise<InstalledExtension[]> {
  const { readInstalledExtensionsByPackageName } = await import("@cinatra-ai/extensions/canonical-store");
  return readInstalledExtensionsByPackageName(packageName);
}

/** Reload the whole view now; a reload already running is joined, and run once more after it. */
async function reloadAll(): Promise<void> {
  const s = state();
  if (s.reloading) {
    s.again = true;
    return s.reloading;
  }
  s.reloading = (async () => {
    try {
      do {
        s.again = false;
        s.byPackage = group(await readAllConnectorRows());
        s.loaded = true;
      } while (s.again);
    } finally {
      s.reloading = null;
    }
  })();
  return s.reloading;
}

async function reloadPackage(packageName: string): Promise<void> {
  const entries = group(await readPackageRows(packageName)).get(packageName) ?? [];
  const s = state();
  if (entries.length > 0) s.byPackage.set(packageName, entries);
  else s.byPackage.delete(packageName);
}

async function listen(): Promise<void> {
  if (state().unsubscribe) return;
  const { onInstalledExtensionChanged } = await import("@cinatra-ai/extensions/installed-extension-changes");
  if (state().unsubscribe) return;
  state().unsubscribe = onInstalledExtensionChanged(({ packageName }) => {
    const refresh = packageName === null ? reloadAll() : reloadPackage(packageName);
    refresh.catch((err) =>
      console.warn(
        `[installed-connector-view] refresh after a change of ${packageName ?? "an install record"} failed; ` +
          "the next change or a read-through corrects it:",
        err instanceof Error ? err.message : err,
      ),
    );
  });
}

/**
 * Load the view from the install records and start listening to their changes.
 * Called at boot; safe to call again (it reloads). Throws when the records cannot
 * be read — the caller logs it, and readers then read through.
 */
export async function loadInstalledConnectorView(): Promise<void> {
  await listen();
  await reloadAll();
}

/** Whether the view has been loaded in this process. */
export function isInstalledConnectorViewLoaded(): boolean {
  return state().loaded;
}

/** Every live connector install record of the view (a copy). */
export function listInstalledConnectors(): InstalledConnectorEntry[] {
  return [...state().byPackage.values()].flat().map((e) => ({ ...e }));
}

/** The live install records of one connector package from the view (a copy); `[]` when the view holds none. */
export function getInstalledConnector(packageName: string): InstalledConnectorEntry[] {
  return (state().byPackage.get(packageName) ?? []).map((e) => ({ ...e }));
}

/**
 * The live install records of one connector package, read through from the
 * database when the view holds none (another process may have installed it).
 * A found package joins the view.
 */
export async function readInstalledConnector(packageName: string): Promise<InstalledConnectorEntry[]> {
  const held = getInstalledConnector(packageName);
  if (held.length > 0) return held;
  await reloadPackage(packageName);
  return getInstalledConnector(packageName);
}

/** Test seam: forget the view and stop listening. */
export function __resetInstalledConnectorViewForTests(): void {
  const s = state();
  s.unsubscribe?.();
  (globalThis as GlobalWithView)[VIEW_KEY] = undefined;
}

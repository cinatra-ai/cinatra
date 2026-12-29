/**
 * Stores the newest version of each package of the registry, with the SDK range
 * that this version needs. The update notice on the extension pages and the
 * automatic updates read what is stored here.
 *
 * It sends nothing to the marketplace and needs no login for it (cinatra#8007):
 * the marketplace describes a product from the package that it got at the
 * submission.
 */

export interface NewestVersion {
  packageName: string;
  latestVersion: string | null;
  latestSdkAbiRange: string | null;
}

/** Mirrors `ExtensionUpdateEntry` of `@cinatra-ai/registries`; the host brings the store. */
export interface NewestVersionEntry extends NewestVersion {
  refreshedAt: string;
}

export interface SyncWorkerDeps {
  /** The packages this instance may see. Exactly what this answers is stored: nothing is read again. */
  newestVersions: () => Promise<NewestVersion[]>;
  store: (entry: NewestVersionEntry) => Promise<void>;
}

export interface SyncRunSummary {
  total: number;
  stored: number;
  failures: Array<{ packageName: string; reason: string }>;
}

/** One package that cannot be stored does not stop the others. */
export async function runMarketplaceSync(deps: SyncWorkerDeps): Promise<SyncRunSummary> {
  const newest = await deps.newestVersions();
  const failures: SyncRunSummary["failures"] = [];
  for (const entry of newest) {
    try {
      await deps.store({ ...entry, refreshedAt: new Date().toISOString() });
    } catch (error) {
      failures.push({ packageName: entry.packageName, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return { total: newest.length, stored: newest.length - failures.length, failures };
}

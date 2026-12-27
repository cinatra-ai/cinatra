/**
 * Stores the newest version of each package of the registry, with the SDK range
 * that this version needs. The update notice on the extension pages and the
 * automatic updates read what is stored here.
 *
 * It sends nothing to the marketplace and needs no login for it (cinatra#8007):
 * the marketplace describes a product from the package that it got at the
 * submission.
 */

/** The fields of a published `package.json` that are read. */
export interface PublishedManifest {
  version?: unknown;
  cinatra?: { sdkAbiRange?: unknown };
}

/** Mirrors `ExtensionUpdateEntry` of `@cinatra-ai/registries`; the host brings the store. */
export interface NewestVersionEntry {
  packageName: string;
  latestVersion: string | null;
  latestSdkAbiRange: string | null;
  refreshedAt: string;
}

export interface NewestVersionsDeps {
  packageNames: () => Promise<string[]>;
  /** The manifest of the newest version of a package. */
  readNewestManifest: (packageName: string) => Promise<PublishedManifest>;
  store: (entry: NewestVersionEntry) => Promise<void>;
}

export interface NewestVersionsSummary {
  total: number;
  stored: number;
  failures: Array<{ packageName: string; reason: string }>;
}

const textOrNull = (value: unknown): string | null =>
  typeof value === "string" && value.trim() !== "" ? value : null;

/** One package that cannot be read or stored does not stop the others. */
export async function refreshNewestVersions(deps: NewestVersionsDeps): Promise<NewestVersionsSummary> {
  const packageNames = await deps.packageNames();
  const failures: NewestVersionsSummary["failures"] = [];
  for (const packageName of packageNames) {
    try {
      const manifest = await deps.readNewestManifest(packageName);
      await deps.store({
        packageName,
        latestVersion: textOrNull(manifest.version),
        latestSdkAbiRange: textOrNull(manifest.cinatra?.sdkAbiRange),
        refreshedAt: new Date().toISOString(),
      });
    } catch (error) {
      failures.push({ packageName, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return { total: packageNames.length, stored: packageNames.length - failures.length, failures };
}

// The one decision whether this instance may act on an extension package
// (cinatra#4920). The dependency batch applies it to the requested package of
// every install and update it runs; the lifecycle tools that do not go through
// the batch (uninstall, archive, restore, force delete) apply it themselves.
//
// SOURCE: the `cinatra.origin` block of the package's published manifest.
// LIMIT: publishing does not write that block today (see `isPackageVisible` in
// packages/registries/src/verdaccio/client.ts), so for a package without it
// there is nothing to read and the package passes. On a gatekept install the
// marketplace decides visibility when it authorizes the package.

export type PackageOrigin = { visibility?: string; scope?: string };

/** The publisher-set `cinatra.origin` block of a published manifest, or null. */
export function readManifestOrigin(manifest: unknown): PackageOrigin | null {
  const cinatraBlock = (manifest as { cinatra?: Record<string, unknown> } | null)?.cinatra;
  const originRaw = cinatraBlock?.origin as
    | { visibility?: unknown; scope?: unknown }
    | undefined;
  return originRaw
    ? {
        visibility: typeof originRaw.visibility === "string" ? originRaw.visibility : undefined,
        scope: typeof originRaw.scope === "string" ? originRaw.scope : undefined,
      }
    : null;
}

export const PACKAGE_NOT_VISIBLE_CODE = "PACKAGE_NOT_VISIBLE" as const;

export class PackageNotVisibleError extends Error {
  readonly code = PACKAGE_NOT_VISIBLE_CODE;
  constructor(readonly packageName: string) {
    super(`Package ${packageName} is private and not accessible from this instance.`);
    this.name = "PackageNotVisibleError";
  }
}

/** Refuse a private package of a scope other than this instance's own vendor scope. */
export async function assertPackageVisible(
  origin: PackageOrigin | null,
  packageName: string,
): Promise<void> {
  if (origin?.visibility !== "private") return;
  const { readInstanceIdentity } = await import("@/lib/instance-identity-store");
  const { getEffectiveViewerScope } = await import("@/lib/marketplace-credentials");
  const vendorScope = getEffectiveViewerScope(readInstanceIdentity());
  if (!vendorScope || origin.scope !== vendorScope) {
    throw new PackageNotVisibleError(packageName);
  }
}

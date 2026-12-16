// THE ONE RULE for deleting a just-materialized store directory (cinatra#6094).
//
// A store directory is keyed by kind, package and digest, never by organization:
// every organization that installs the same bytes uses the same directory. So an
// attempt that is refused or rolled back may delete the directory only when
//   - this attempt PLACED it (the materializer did not reuse an existing one), and
//   - no live install row names the digest. This covers a second organization that
//     reused the directory and recorded its install while this attempt still ran.
// Otherwise the directory is KEPT ON PURPOSE. That is not a failed cleanup, and
// nobody should clear it, so a caller can tell the two apart (`keptShared`).
//
// A directory this attempt placed and nobody uses is still deleted. It must not
// stay beside a live digest: the run environment reads every digest of an agent,
// and the store reaper would count it as one of the retained prior versions.

/** The part of the materializer's result the rule reads. */
export type MaterializedStoreDir = {
  digest: string;
  /** True when the directory was in the store before this attempt. */
  reused?: boolean;
};

type StoreDirDisposalDeps = {
  gcStoreDir: (storeDir: string) => Promise<void>;
  isStoreDigestInUse?: (packageName: string, digest: string) => Promise<boolean>;
};

/**
 * The same deps with a `gcStoreDir` that follows the rule above, for one install
 * attempt. Every refusal and the hot-update rollback delete through it.
 */
export function withOwnStoreDirDisposal<D extends StoreDirDisposalDeps>(
  deps: D,
  packageName: string,
  mat: MaterializedStoreDir,
): { deps: D; keptShared: () => boolean } {
  let kept = false;
  if (!deps.gcStoreDir) return { deps, keptShared: () => kept };
  const gcStoreDir = async (storeDir: string): Promise<void> => {
    kept = mat.reused === true || (await inUse(deps, packageName, mat.digest));
    if (kept) {
      console.info(
        "[extension-install-pipeline] kept the store dir of %s on purpose (another installation may use it): %s",
        packageName,
        storeDir,
      );
      return;
    }
    await deps.gcStoreDir(storeDir);
  };
  return { deps: { ...deps, gcStoreDir }, keptShared: () => kept };
}

async function inUse(deps: StoreDirDisposalDeps, packageName: string, digest: string): Promise<boolean> {
  try {
    return (await deps.isStoreDigestInUse?.(packageName, digest)) ?? false;
  } catch {
    return true; // The install rows could not be read: never delete on a guess.
  }
}

/** Whether a live install row of ANY organization names this digest. */
export async function isStoreDigestInUse(packageName: string, digest: string): Promise<boolean> {
  const { readInstalledExtensionsByPackageName } = await import("@cinatra-ai/extensions/canonical-store");
  const rows = await readInstalledExtensionsByPackageName(packageName);
  return rows.some(
    (row) =>
      (row.status === "active" || row.status === "locked") &&
      (row.source as { activeDigest?: string } | null)?.activeDigest === digest,
  );
}

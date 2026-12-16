// THE ONE RULE for deleting a just-materialized store directory (cinatra#6094).
//
// A store directory is keyed by kind, package and digest, never by organization:
// every organization that installs the same bytes uses the same directory. So an
// attempt that is refused or rolled back may delete the directory only when
//   - this attempt PLACED it (the materializer did not reuse an existing one), and
//   - no live install row uses the directory. This covers a second organization that
//     reused the directory and recorded its install while this attempt still ran.
// Otherwise the directory is KEPT ON PURPOSE. That is not a failed cleanup, and
// nobody should clear it, so a caller can tell the two apart (`keptShared`).
//
// A directory this attempt placed and nobody uses is still deleted. It must not
// stay beside a live digest: the run environment reads every digest of an agent,
// and the store reaper would count it as one of the retained prior versions.

import path from "node:path";

import {
  isExtensionStoreKind,
  isStoreDigestSegment,
  storeDigestDirV2,
  storeSlugSegments,
} from "@/lib/extension-package-store-core";

/** The directory in question, and the package and organization of the attempt. */
export type StoreDirUse = { packageName: string; orgId: string | null; storeDir: string };

/** The part of the materializer's result the rule reads. */
export type MaterializedStoreDir = {
  /** True when the directory was in the store before this attempt. */
  reused?: boolean;
};

type StoreDirDisposalDeps = {
  gcStoreDir: (storeDir: string) => Promise<void>;
  isStoreDirInUse?: (input: StoreDirUse) => Promise<boolean>;
};

/**
 * The same deps with a `gcStoreDir` that follows the rule above, for one install
 * attempt. Every refusal and the hot-update rollback delete through it.
 */
export function withOwnStoreDirDisposal<D extends StoreDirDisposalDeps>(
  deps: D,
  attempt: { packageName: string; orgId: string | null },
  mat: MaterializedStoreDir,
): { deps: D; keptShared: () => boolean } {
  const { packageName, orgId } = attempt;
  let kept = false;
  if (!deps.gcStoreDir) return { deps, keptShared: () => kept };
  const gcStoreDir = async (storeDir: string): Promise<void> => {
    kept = mat.reused === true || (await inUse(deps, { packageName, orgId, storeDir }));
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

async function inUse(deps: StoreDirDisposalDeps, use: StoreDirUse): Promise<boolean> {
  try {
    return (await deps.isStoreDirInUse?.(use)) ?? false;
  } catch {
    return true; // The install rows could not be read: never delete on a guess.
  }
}

/**
 * Whether a live install row of ANY organization uses exactly this directory.
 *
 * The directory's identity is its whole path: kind, package and digest. So each
 * row is judged by the path the store computes for it (`storeDigestDirV2`), under
 * the store root the directory itself stands in. The same bytes installed as
 * another kind are another directory.
 *
 * A row whose path cannot be computed may use any directory, so it keeps this
 * one. The only exception is a row of the attempt's own organization: it is the
 * unfinished install itself, or an older install without a recorded digest, and
 * neither can use a directory this attempt placed just now.
 */
export async function isStoreDirInUse(input: StoreDirUse): Promise<boolean> {
  const { readInstalledExtensionsByPackageName } = await import("@cinatra-ai/extensions/canonical-store");
  const { readInstallOp } = await import("@/lib/extension-install-ops");
  const storeDir = path.resolve(input.storeDir);
  // `<root>/<kind>/<slug>/<digest>`: the slug is one or two segments.
  const root = path.resolve(storeDir, ...storeSlugSegments(input.packageName).map(() => ".."), "..", "..");
  for (const row of await readInstalledExtensionsByPackageName(input.packageName)) {
    if (row.status !== "active" && row.status !== "locked") continue;
    const orgId = row.organizationId ?? null;
    let digest = (row.source as { activeDigest?: string } | null)?.activeDigest ?? null;
    if (digest === null) {
      // A row from before the digest was recorded: the finalized journal names it.
      const op = await readInstallOp(row.packageName, orgId);
      digest = op?.phase === "finalized" ? op.digest : null;
    }
    const rowDir =
      digest !== null && isStoreDigestSegment(digest) && isExtensionStoreKind(row.kind)
        ? path.resolve(storeDigestDirV2(root, row.kind, row.packageName, digest))
        : null;
    if (rowDir === null ? orgId !== input.orgId : rowDir === storeDir) return true;
  }
  return false;
}

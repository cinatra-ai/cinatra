import "server-only";

import { join, resolve } from "node:path";
import { STATIC_EXTENSION_MANIFEST } from "@/lib/generated/extensions.server";
import type { InstalledExtension } from "@cinatra-ai/extensions/canonical-types";

// ---------------------------------------------------------------------------
// A SHIPPED row: a package that came with the instance itself, not through the
// install pipeline. Two writers make one:
//   - the image: the boot seeder's static-bundle anchor (`source.type`
//     "bundled", platform scope), for a package compiled into the image
//     (required lock, or the development fleet of a preview image);
//   - a development checkout: the boot heal's `local` row of the in-tree
//     folder (`in-tree@<version>`), later rewritten by the development version
//     record to the current Git commit, for a package synced from the
//     development lock under `extensions/<vendor>/<slug>`.
// Such a row has no install journal, so `resolveInstallAnchor` never anchors
// it. The product instead binds it to the generated image inventory
// (`STATIC_EXTENSION_MANIFEST`) and, for the image, to the digest recorded at
// image build. This judgement is the one `readInstalledClaimManifest`
// (./install-from-package.ts) has applied to shipped artifact rows; it moved
// here unchanged (cinatra#6407) and takes the kind its caller expects.
// ---------------------------------------------------------------------------

/** Is the row of a shipped kind (bundled, or a development checkout's own
 *  `local` row with none of the keys a supplied store install records)? */
export function isShippedRowSource(row: InstalledExtension): boolean {
  if (row.source.type === "bundled") return true;
  return (
    process.env.CINATRA_RUNTIME_MODE === "development" &&
    row.source.type === "local" &&
    !["contentDigest", "contentHash", "integrity", "activeDigest"].some((key) => key in row.source)
  );
}

/**
 * The image's own folder and version for a shipped row of `kind`, or null
 * when the row is not exactly the package the instance shipped.
 */
export async function shippedRowImage(
  row: InstalledExtension,
  kind: "agent" | "artifact",
): Promise<{ sourceDir: string; version: string } | null> {
  if (!isShippedRowSource(row)) return null;
  const { realpath } = await import("node:fs/promises");
  let sourceDir: string;
  let expectedVersion: string;
  if (row.source.type === "bundled") {
    // Bundled rows have no install journal. The generated image inventory,
    // rather than a row-supplied sourceDir, owns the metadata read address.
    const { readRecordedBundledDigests } = await import("@/lib/bundled-digests");
    const image = STATIC_EXTENSION_MANIFEST[row.packageName];
    const recorded = readRecordedBundledDigests().get(row.packageName);
    if (row.organizationId !== null || row.kind !== kind || !image ||
        image.packageName !== row.packageName || image.kind !== row.kind ||
        row.source.packageName !== row.packageName || !row.source.version ||
        image.version !== row.source.version || row.version !== image.version ||
        (recorded && (recorded.version !== image.version || recorded.kind !== row.kind || recorded.digest !== row.source.digest)) ||
        (row.source.digest && !recorded)) return null;
    sourceDir = image.sourceDir;
    expectedVersion = image.version;
  } else if (row.source.type === "local") {
    // The boot heal records in-tree@version; the development recorder may
    // replace it with the current core Git SHA without changing row.version.
    // Neither owns a finalized digest. The generated in-tree address, never
    // an arbitrary row path, owns this metadata-only read in development.
    const image = STATIC_EXTENSION_MANIFEST[row.packageName];
    if (row.kind !== kind || !image || image.kind !== row.kind ||
        image.packageName !== row.packageName || !/^@[^/]+\/[^/]+$/.test(row.packageName) ||
        image.sourceDir !== `extensions/${row.packageName.slice(1)}` ||
        image.sourceDir.includes("\\") || image.sourceDir.split("/").some((part) => part === "." || part === "..") ||
        !image.version || row.version !== image.version) return null;
    sourceDir = resolve(process.cwd(), image.sourceDir);
    if (row.source.path !== sourceDir ||
        await realpath(sourceDir) !== resolve(await realpath(process.cwd()), image.sourceDir) ||
        await realpath(join(sourceDir, "package.json")) !== join(await realpath(sourceDir), "package.json")) return null;
    if (row.source.resolvedCommitOrTreeHash === `in-tree@${image.version}`) {
      // This exact heal writer always creates a platform row.
      if (row.organizationId !== null || row.ownerLevel !== "platform" ||
          (row.ownerId !== null && row.ownerId !== "__platform__")) return null;
    } else {
      const { currentGitSha } = await import("@cinatra-ai/extensions/dev-version");
      if (!/^[0-9a-f]{7,40}$/.test(row.source.resolvedCommitOrTreeHash) ||
          row.source.resolvedCommitOrTreeHash !== currentGitSha()) return null;
    }
    expectedVersion = image.version;
  } else {
    return null;
  }
  return { sourceDir, version: expectedVersion };
}

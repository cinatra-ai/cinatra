import "server-only";

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { makeDefaultInstallPipelineDeps } from "@/lib/extension-install-pipeline-deps";
import { withPackageRead } from "@/lib/extension-kind-role-install-gate";
import { isExtensionStoreKind } from "@/lib/extension-package-store-core";
import { acquireRegistryPackage } from "@/lib/extension-registry-package";

/**
 * Reads the package that a reinstall will install, and then runs `reinstall`. It throws what the
 * installation would throw for a refused package, before anything of the installed one is removed.
 * The files go to a folder of their own, which is removed again before `reinstall` starts.
 */
export async function withPackageReadBeforeReinstall<T>(input: { packageName: string; version: string; kind: string; orgId: string | null }, reinstall: () => Promise<T>): Promise<T> {
  const { packageName, version, kind, orgId } = input;
  const expectedKind = isExtensionStoreKind(kind) ? kind : undefined;
  const storeRoot = await mkdtemp(path.join(tmpdir(), "cinatra-reinstall-"));
  const removeFolder = () => rm(storeRoot, { recursive: true, force: true }).catch(() => undefined);
  try {
    const { mat, resolvedVersion } = await acquireRegistryPackage({ packageName, version, storeRoot, expectedKind }, await makeDefaultInstallPipelineDeps());
    const read = { storeDir: mat.storeDir, contentHash: mat.contentHash, packageName, packageVersion: resolvedVersion, expectedKind, orgId };
    return await withPackageRead(read, async () => {
      await removeFolder();
      return reinstall();
    });
  } finally {
    await removeFolder();
  }
}

import "server-only";

/**
 * What `refreshNewestVersions` needs from this instance: the packages of its
 * registry and the store that the update notice and the automatic updates read.
 * No login for the marketplace is asked for or used (cinatra#8007).
 */

import { getPublishedExtensionSummary, listExtensionPackages, type VerdaccioConfig } from "@cinatra-ai/registries";
// Deep path: the read-model leaf is not part of the registries barrel (route-graph ratchet).
import { buildUpdateEntry, type ExtensionUpdateReadModelStore } from "@cinatra-ai/registries/src/update-read-model";
import type { NewestVersionsDeps } from "@cinatra-ai/marketplace-sync";
import { getExtensionUpdateReadModelStore } from "@/lib/extension-update-read-model-store";
import { loadVerdaccioConfigForReads } from "@/lib/verdaccio-config";

/** `null` when this instance has no usable registry settings, for example before its setup. */
export async function buildNewestVersionsDeps(
  input: { updateReadModelStore?: ExtensionUpdateReadModelStore } = {},
): Promise<NewestVersionsDeps | null> {
  let registry: VerdaccioConfig;
  try {
    registry = await loadVerdaccioConfigForReads();
  } catch {
    return null;
  }
  const updateReadModelStore = input.updateReadModelStore ?? getExtensionUpdateReadModelStore();

  return {
    packageNames: async () => {
      // Every package the registry shows, of any vendor and kind, in one listing without an end: each
      // page of the listing would read all packages before it again.
      const summaries = await listExtensionPackages({ limit: Number.MAX_SAFE_INTEGER }, registry);
      return summaries.map((s) => s.packageName);
    },
    readNewestManifest: async (packageName) => {
      const { manifest } = await getPublishedExtensionSummary({ packageName }, registry);
      if (manifest === null) throw new Error(`${packageName}: no resolvable version in the registry`);
      return manifest;
    },
    store: ({ refreshedAt, ...entry }) => updateReadModelStore.upsert([buildUpdateEntry({ ...entry, now: refreshedAt })]),
  };
}

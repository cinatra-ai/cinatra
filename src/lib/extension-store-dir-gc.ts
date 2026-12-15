import "server-only";

/**
 * The store-directory deletion of a refused install, limited to a directory this
 * attempt placed (cinatra#3828). A store directory is keyed by kind, package and
 * digest, with no organization, and the store REUSES an integrity-valid directory
 * it finds in place (`reused: true`, extension-package-store.ts); such a directory
 * may be another organization's live payload, and a refusal checks only its own
 * organization. So a refusal deletes the directory only when the materializer
 * reported `reused: false` for this attempt. A reused directory, or one whose
 * origin was not reported, is kept, and the deletion answers with
 * StoreDirKeptError, so every caller that reports what it removed reports that
 * nothing was removed.
 */
export class StoreDirKeptError extends Error {
  constructor(storeDir: string) {
    super(`[install-pipeline] the store directory ${storeDir} was not placed by this install attempt (it may be another organization's live payload); it is kept, not removed.`);
    this.name = "StoreDirKeptError";
  }
}

/** `deps` whose `gcStoreDir` deletes only the directory this attempt placed (see StoreDirKeptError). */
export function withGcOfPlacedDirOnly<D extends { gcStoreDir: (storeDir: string) => Promise<void> }>(deps: D, mat: { storeDir: string; reused?: boolean }): D {
  const gc = deps.gcStoreDir;
  return {
    ...deps,
    gcStoreDir: async (storeDir: string) => {
      if (storeDir !== mat.storeDir || mat.reused !== false) throw new StoreDirKeptError(storeDir);
      await gc(storeDir);
    },
  };
}

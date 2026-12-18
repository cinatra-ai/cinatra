// Change signal of the canonical `installed_extension` rows (cinatra#5317, step 1).
//
// Every write to an install record goes through the lifecycle primitive
// (lifecycle-primitive.ts), which signals here after each write of the store:
// an install, an uninstall, an archive or restore, a provenance switch, a
// metadata stamp. A reader that keeps an in-memory view of the install records
// (src/lib/installed-connector-view.ts) listens and reloads. The signal is local
// to this process; another process learns of a change by its own read-through
// on a miss.
//
// A listener that throws is ignored: a signal never fails the write it follows.

export type InstalledExtensionChange = {
  /** The package written, or `null` when the writer does not know it (a delete by row id). */
  packageName: string | null;
};

type Listener = (change: InstalledExtensionChange) => void;

const listeners = new Set<Listener>();

/** Listen to every install-record write of this process; returns the unsubscribe. */
export function onInstalledExtensionChanged(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Signal one install-record write to every listener (never throws). */
export function notifyInstalledExtensionChanged(change: InstalledExtensionChange): void {
  for (const listener of [...listeners]) {
    try {
      listener(change);
    } catch (err) {
      console.warn(
        "[installed-extension-changes] a listener failed; the write stands:",
        err instanceof Error ? err.message : err,
      );
    }
  }
}

/**
 * Await one store write and follow it, whether it succeeds or fails, with the
 * change signal. `packageNameOf` reads the package from the write's result when
 * it carries one.
 */
export async function signalAfter<R>(
  write: Promise<R>,
  packageNameOf: (result: R) => string | null = () => null,
): Promise<R> {
  let result: R;
  try {
    result = await write;
  } catch (err) {
    notifyInstalledExtensionChanged({ packageName: null });
    throw err;
  }
  notifyInstalledExtensionChanged({ packageName: packageNameOf(result) });
  return result;
}

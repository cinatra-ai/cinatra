/**
 * What one Playwright worker remembers about the surfaces a design driver waits
 * for (contract.ts `awaitingMount`, cinatra#6974). A surface the harness does
 * not draw is looked for twice, on two fresh page loads, and its other tests are
 * then skipped without a load. No browser here: the looks are passed in, so the
 * rule has its own unit test (tests/e2e/__tests__/design-absent-surfaces.test.ts).
 */
export type SurfaceLooks = {
  /** Loads the page again, so that the second look is on a fresh load. */
  reload: () => Promise<void>;
  /** Rejects when the harness itself did not render. Never read as absence. */
  anchor: () => Promise<void>;
  /** Rejects when the surface did not attach in time. */
  surface: () => Promise<void>;
};

/** One entry per pack and route: a surface drawn in one of them only is still looked for in the other. */
export function surfaceKey(pack: string, path: string, surfaceId: string): string {
  return JSON.stringify([pack, path, surfaceId]);
}

/** What a skipped test prints: the surface it waits for and why. */
export function surfaceSkipReason(surfaceId: string, reason: string): string {
  return `${surfaceId}: ${reason}`;
}

export function createSurfaceMemory() {
  const absent = new Set<string>();
  const present = new Set<string>();
  return {
    /** True once two fresh loads showed no surface: no further load is needed. */
    isAbsent: (key: string): boolean => absent.has(key),

    /** True when the surface is on the page now. */
    async lookFor(key: string, looks: SurfaceLooks): Promise<boolean> {
      if (absent.has(key)) return false;
      for (const again of [false, true]) {
        if (again) await looks.reload();
        await looks.anchor();
        try {
          await looks.surface();
        } catch {
          continue;
        }
        present.add(key);
        return true;
      }
      // A surface that was seen once is drawn: a later slow load never hides it.
      if (!present.has(key)) absent.add(key);
      return false;
    },
  };
}

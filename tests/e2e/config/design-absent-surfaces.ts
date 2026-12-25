/**
 * What one Playwright worker remembers about the surfaces a design driver waits
 * for (contract.ts `awaitingMount`, cinatra#6974).
 *
 * The harness shows all the surfaces it draws on one page. So the first awaited
 * surface that two fresh loads do not show also leaves a list of every surface
 * those loads did show, and another awaited surface that is not on the list is
 * skipped without a load. A surface known to be drawn (a testid contract entry,
 * or a mount written in the harness source) is never skipped: two loads without
 * it are a failure.
 *
 * No browser here: the looks are passed in, so the rule has its own unit test
 * (tests/e2e/__tests__/design-absent-surfaces.test.ts).
 */
import { errors } from "@playwright/test";

export type SurfaceLooks = {
  /** Loads the page again, so that the second look is on a fresh load. */
  reload: () => Promise<void>;
  /** Rejects when the harness itself did not render. Never read as absence. */
  anchor: () => Promise<void>;
  /**
   * Rejects with Playwright's TimeoutError when the surface did not attach in
   * time. Any other rejection is a failure of the look, never an absence.
   */
  surface: () => Promise<void>;
  /** Every surface id the page shows now. */
  shown: () => Promise<string[]>;
};

export type AwaitedSurface = {
  /** The pack and route the surface is looked for on (`pageKey`). */
  page: string;
  id: string;
  /** The repository shows that the harness draws it (`drawnSurfaces`). */
  drawn: boolean;
};

/** One list per pack and route: a surface drawn in one of them only is still looked for in the other. */
export function pageKey(pack: string, path: string): string {
  return JSON.stringify([pack, path]);
}

/**
 * The surfaces known to be drawn: the entries of conformance/testid-contract.json
 * and every `data-surface-id` written as text in the harness source. A mount
 * whose id is built from a variable is not read from the source.
 */
export function drawnSurfaces(
  contract: { surfaces: Record<string, unknown> },
  harnessSources: readonly string[] = [],
): ReadonlySet<string> {
  const written = harnessSources.flatMap((source) =>
    Array.from(source.matchAll(/data-surface-id=\{?"([a-z0-9-]+)"/g), (mount) => mount[1]!),
  );
  return new Set([...Object.keys(contract.surfaces), ...written]);
}

/** What a skipped test prints: the surface it waits for and why. */
export function surfaceSkipReason(surfaceId: string, reason: string): string {
  return `${surfaceId}: ${reason}`;
}

export function createSurfaceMemory() {
  const lists = new Map<string, ReadonlySet<string>>();
  const present = new Set<string>();
  const keyOf = ({ page, id }: AwaitedSurface): string => JSON.stringify([page, id]);

  /** True when no further load is needed: the surface is not drawn and no load showed it. */
  const isAbsent = (awaited: AwaitedSurface): boolean => {
    if (awaited.drawn || present.has(keyOf(awaited))) return false;
    const list = lists.get(awaited.page);
    return list !== undefined && !list.has(awaited.id);
  };

  return {
    isAbsent,

    /** True when the surface is on the page now. */
    async lookFor(awaited: AwaitedSurface, looks: SurfaceLooks): Promise<boolean> {
      if (isAbsent(awaited)) return false;
      const shown: string[] = [];
      for (const again of [false, true]) {
        if (again) await looks.reload();
        await looks.anchor();
        try {
          await looks.surface();
        } catch (error) {
          // A page that closed or crashed says nothing about the surface: the
          // test fails, and neither an absence nor a list is remembered.
          if (!(error instanceof errors.TimeoutError)) throw error;
          shown.push(...(await looks.shown()));
          continue;
        }
        present.add(keyOf(awaited));
        return true;
      }
      if (awaited.drawn) {
        throw new Error(
          `${awaited.id}: the repository records this surface as drawn, and two fresh loads of the harness did not show it`,
        );
      }
      if (!lists.has(awaited.page)) lists.set(awaited.page, new Set(shown));
      return false;
    },
  };
}

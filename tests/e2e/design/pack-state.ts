/**
 * The theme pack a design-suite page opens in (cinatra#4728, cinatra#5614).
 *
 * The application reads the person's pack from one cookie (src/lib/mode.ts,
 * THEME_PACK_COOKIE) and writes it to `<html data-theme="<pack>">`. The suite
 * opens every page in the default pack, `neutral`, the pack the product ships
 * as its default (src/lib/mode.ts, DEFAULT_THEME_PACK): the configuration sets
 * the cookie for every project (tests/e2e/config/design.config.ts).
 *
 * The retro pack stays graded. A spec whose readings were drawn from a retro
 * page names that pack with `openInPack(test, "retro")`, so its readings hold
 * against the pack they were drawn in. functional-acceptance.spec.ts grades
 * each manifest under the state of the pack the manifest names, and
 * design-fixtures.spec.ts takes its baselines in both packs. All of them build
 * the cookie through `designSuitePackState`, so the configuration and the specs
 * name the cookie the same way.
 */
import type { test as playwrightTest } from "@playwright/test";

import { THEME_PACK_COOKIE } from "../../../src/lib/mode";
import type { ManifestPack } from "./conformance/manifest-loader";

/** The pack the suite opens in unless a spec or a manifest names another. */
export const DESIGN_SUITE_DEFAULT_PACK: ManifestPack = "neutral";

/** A Playwright storage state whose one cookie selects `pack` on `baseURL`'s host. */
export function designSuitePackState(pack: ManifestPack, baseURL: string) {
  return {
    cookies: [
      {
        name: THEME_PACK_COOKIE,
        value: pack,
        domain: new URL(baseURL).hostname,
        path: "/",
        expires: -1,
        httpOnly: false,
        secure: false,
        sameSite: "Lax" as const,
      },
    ],
    origins: [],
  };
}

/**
 * Open every page of the calling file (or describe) in `pack`. A spec calls it
 * once, at the top level or inside a describe, when its readings belong to a
 * pack other than the suite's default.
 */
export function openInPack(test: typeof playwrightTest, pack: ManifestPack): void {
  test.use({
    storageState: async ({ baseURL }, use) => {
      await use(designSuitePackState(pack, baseURL!));
    },
  });
}

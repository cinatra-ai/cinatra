/**
 * The theme pack a design-suite page opens in (cinatra#4728).
 *
 * The application reads the person's pack from one cookie (src/lib/mode.ts,
 * THEME_PACK_COOKIE) and writes it to `<html data-theme="<pack>">`. The suite's
 * drawings, computed-style readings and committed PNG baselines are the retro
 * pack's, so every project starts in retro (tests/e2e/config/design.config.ts).
 * A conformance manifest graded in another pack (design#277) runs its battery
 * under that pack's state instead: functional-acceptance.spec.ts sets it per
 * pack with `test.use`, through this one function, so the configuration and the
 * suite name the cookie the same way.
 */
import { THEME_PACK_COOKIE } from "../../../src/lib/mode";
import type { ManifestPack } from "./conformance/manifest-loader";

/** The pack the suite opens in unless a manifest names another. */
export const DESIGN_SUITE_DEFAULT_PACK: ManifestPack = "retro";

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

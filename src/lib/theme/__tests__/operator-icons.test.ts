/**
 * The favicon of the branding slot (cinatra#4730): the root layout gives Next
 * the slot's favicon as `metadata.icons`; without one it gives no `icons`, and
 * Next keeps the static Cinatra icons, so a fresh install renders as shipped.
 *
 *   pnpm exec vitest run src/lib/theme/__tests__/operator-icons.test.ts
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { emptyOperatorTheme, hasOperatorBranding, operatorIconsOf } from "../operator-theme";

describe("operatorIconsOf", () => {
  it("gives no icons when the slot holds no favicon, so the static icons stay", () => {
    expect(operatorIconsOf(undefined)).toBeUndefined();
    expect(operatorIconsOf(null)).toBeUndefined();
    expect(operatorIconsOf({})).toBeUndefined();
    expect(operatorIconsOf({ name: "Nordlicht", markUrl: "/mark.svg", darkMarkUrl: "/mark-dark.svg" })).toBeUndefined();
  });

  it("gives the favicon as the icon of the page", () => {
    expect(operatorIconsOf({ faviconUrl: "/branding/favicon.svg" })).toEqual({ icon: "/branding/favicon.svg" });
    expect(operatorIconsOf({ faviconUrl: "https://cdn.example.test/favicon.png" })).toEqual({
      icon: "https://cdn.example.test/favicon.png",
    });
  });
});

describe("hasOperatorBranding", () => {
  it("counts the favicon and the dark logos as branding", () => {
    const set = emptyOperatorTheme();
    expect(hasOperatorBranding(set)).toBe(false);
    for (const branding of [{ faviconUrl: "/f.svg" }, { darkMarkUrl: "/m.svg" }, { darkWordmarkUrl: "/w.svg" }]) {
      expect(hasOperatorBranding({ ...set, branding })).toBe(true);
    }
  });
});

describe("the root layout", () => {
  const layout = readFileSync(join(process.cwd(), "src/app/layout.tsx"), "utf8");
  const metadata = layout.slice(layout.indexOf("export async function generateMetadata"), layout.indexOf("export default"));

  it("reads the icons from the slot and sets `icons` only when the slot holds a favicon", () => {
    expect(metadata).toContain("operatorIconsOf(branding)");
    expect(metadata).toMatch(/\.\.\.\(icons \? \{ icons \} : \{\}\)/);
  });
});

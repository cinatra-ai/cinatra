/**
 * The operator's font choice (cinatra#6708).
 *
 *   pnpm exec vitest run src/lib/theme/__tests__/operator-fonts.test.ts
 *
 * The allowlist holds only families the application bundles and serves from
 * its own origin: each one is a `next/font/local` variable in the root layout,
 * with its file in the repository, and `fonts.css` names it. No source this
 * feature adds names a third-party font host.
 */
import { describe, expect, it } from "vitest";

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import {
  FONT_FAMILIES,
  FONT_ROLE_FAMILIES,
  FONT_ROLE_PACK_FACE,
  FONT_ROLE_TOKENS,
  fontFaceDeclaration,
  fontFamiliesFor,
  fontFamilyOf,
  fontValueProblem,
} from "../operator-fonts";

const ROOT = path.resolve(__dirname, "../../../..");
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");

describe("the allowlist", () => {
  const layout = read("src/app/layout.tsx");
  const fontsCss = read("packages/design/src/fonts.css");
  const themeCss = read("packages/design/src/theme.css");

  it("names only families the root layout bundles with next/font/local", () => {
    for (const family of FONT_FAMILIES) {
      const variable = family.value.match(/^var\((--font-[a-z-]+)\)$/)?.[1];
      expect(variable, family.id).toBeTruthy();
      expect(layout, `${family.id}: the layout sets ${variable}`).toContain(`variable: "${variable}"`);
      expect(fontsCss, `${family.id}: fonts.css names ${variable}`).toMatch(new RegExp(`${variable}:\\s*'${family.label}'`));
    }
  });

  it("has every bundled font file in the repository", () => {
    const files = [...layout.matchAll(/src:\s*"\.\/(fonts\/[^"]+)"/g)].map((match) => match[1]);
    expect(files.length).toBeGreaterThanOrEqual(FONT_FAMILIES.length);
    for (const file of files) expect(existsSync(path.join(ROOT, "src/app", file)), file).toBe(true);
  });

  it("gives each role a pack face that theme.css binds the role to", () => {
    for (const token of FONT_ROLE_TOKENS) {
      expect(themeCss).toContain(`${token}: var(${FONT_ROLE_PACK_FACE[token]})`);
      expect(fontFamiliesFor(token).length).toBe(FONT_ROLE_FAMILIES[token].length);
    }
  });

  it("names no third-party font host", () => {
    const source = read("src/lib/theme/operator-fonts.ts");
    expect(source).not.toMatch(/https?:\/\//);
    expect(layout).not.toMatch(/fonts\.googleapis|fonts\.gstatic|use\.typekit|fonts\.bunny/);
  });
});

describe("the checks", () => {
  it("accepts an allowed family and refuses everything else", () => {
    expect(fontValueProblem("--font-sans", "var(--font-inter)")).toBeNull();
    expect(fontValueProblem("--font-mono", "var(--font-geist-mono)")).toBeNull();
    expect(fontValueProblem("--font-sans", "var(--font-geist-mono)")).toMatch(/not a family/);
    expect(fontValueProblem("--font-sans", "Inter")).toMatch(/not a family/);
    expect(fontValueProblem("--radius", "var(--font-inter)")).toMatch(/not a font role/);
  });

  it("finds the family of a stored value, and none for a value off the list", () => {
    expect(fontFamilyOf("--font-display", "var(--font-archivo)")?.label).toBe("Archivo");
    expect(fontFamilyOf("--font-display", undefined)).toBeUndefined();
    expect(fontFamilyOf("--font-display", "var(--font-roboto)")).toBeUndefined();
  });

  it("writes the declaration on the pack face", () => {
    expect(fontFaceDeclaration("--font-display", "var(--font-archivo)")).toEqual(["--font-pack-display", "var(--font-archivo)"]);
    expect(fontFaceDeclaration("--font-display", "var(--font-roboto)")).toBeNull();
  });
});

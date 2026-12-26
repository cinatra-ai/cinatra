// The fonts come from files in this repository, and the pack picks the faces
// (cinatra#4729).
//
// 1. No source file under src/, packages/ or extensions/ imports
//    `next/font/google`: that loader downloads the files from a font host at
//    build time. The application loads its fonts with `next/font/local`.
// 2. Every file that the root layout loads exists, and a licence text lies
//    beside it.
// 3. `packages/design/src/fonts.css` sets Geist and Geist Mono in the default
//    pack and Inter, Archivo and JetBrains Mono in the retro pack, and
//    `theme.css` binds the three roles to the pack's faces.
//
// This test reads the real files; the root unit suite carries it.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const LAYOUT = "src/app/layout.tsx";
const FONTS_CSS = "packages/design/src/fonts.css";
const THEME_CSS = "packages/design/src/theme.css";
const CODE_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"];

const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
const stripCssComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, "");

/** A reference to the Google font loader in code: an import, a require or a mock. */
export function googleFontLoaderReferences(code) {
  return code.match(/["'`]next\/font\/google(?:\/[^"'`]*)?["'`]/g) ?? [];
}

function trackedCodeFiles() {
  const out = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "src", "packages", "extensions"],
    { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  return out
    .split("\0")
    .filter((p) => p.length > 0)
    .filter((p) => !p.includes("/node_modules/"))
    .filter((p) => CODE_EXTENSIONS.some((ext) => p.endsWith(ext)))
    .filter((p) => existsSync(join(ROOT, p)));
}

/** The declarations of the top-level rule whose selector is exactly `selector`. */
function ruleBody(css, selector) {
  const stripped = stripCssComments(css);
  const out = {};
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let found = false;
  for (const m of stripped.matchAll(re)) {
    if (m[1].trim() !== selector) continue;
    found = true;
    for (const decl of m[2].split(";")) {
      const d = /^\s*(--[A-Za-z0-9-]+)\s*:\s*([\s\S]+)$/.exec(decl);
      if (d) out[d[1]] = d[2].replace(/\s+/g, " ").trim();
    }
  }
  expect(found, `${FONTS_CSS} must carry a rule for ${selector}`).toBe(true);
  return out;
}

describe("the fonts load from local files", () => {
  it("the reader finds an import, a require and a mock of the Google loader", () => {
    expect(googleFontLoaderReferences(`import { Inter } from "next/font/google";`)).toHaveLength(1);
    expect(googleFontLoaderReferences(`const f = require('next/font/google');`)).toHaveLength(1);
    expect(googleFontLoaderReferences("vi.mock(`next/font/google`, () => ({}));")).toHaveLength(1);
    expect(googleFontLoaderReferences(`import localFont from "next/font/local";`)).toEqual([]);
  });

  it("no source file under src/, packages/ or extensions/ uses next/font/google", () => {
    const files = trackedCodeFiles();
    expect(files, "the scan finds the root layout").toContain(LAYOUT);
    const offenders = files.filter((rel) => googleFontLoaderReferences(read(rel)).length > 0);
    expect(offenders, "load the font with next/font/local from a file in the repository").toEqual([]);
  });

  it("the root layout loads every font with next/font/local, and each file and its licence exist", () => {
    const layout = read(LAYOUT);
    expect(layout).toContain('from "next/font/local"');
    const sources = [...layout.matchAll(/src:\s*"(\.\/fonts\/[^"]+\.woff2)"/g)].map((m) => m[1]);
    expect(sources.length, "the layout names its font files").toBeGreaterThanOrEqual(5);
    for (const src of sources) {
      const file = join(ROOT, "src/app", src);
      expect(existsSync(file), `${src} must exist`).toBe(true);
      expect(existsSync(join(dirname(file), "LICENSE.txt")), `${src} needs a LICENSE.txt beside it`).toBe(true);
    }
    for (const variable of ["--font-geist", "--font-geist-mono", "--font-inter", "--font-archivo", "--font-jetbrains-mono"]) {
      expect(layout, `the layout sets ${variable}`).toContain(`variable: "${variable}"`);
    }
  });
});

describe("the pack picks the font faces", () => {
  it("theme.css binds each role to the pack's face", () => {
    const theme = stripCssComments(read(THEME_CSS));
    expect(theme).toMatch(/--font-sans:\s*var\(--font-pack-sans\)/);
    expect(theme).toMatch(/--font-display:\s*var\(--font-pack-display\)/);
    expect(theme).toMatch(/--font-mono:\s*var\(--font-pack-mono\)/);
  });

  it("the default pack sets Geist and Geist Mono", () => {
    expect(ruleBody(read(FONTS_CSS), ":root")).toEqual({
      "--font-pack-sans": "var(--font-geist)",
      "--font-pack-display": "var(--font-geist)",
      "--font-pack-mono": "var(--font-geist-mono)",
    });
  });

  it("the retro pack keeps Inter, Archivo and JetBrains Mono", () => {
    expect(ruleBody(read(FONTS_CSS), ':root[data-theme="retro"]')).toEqual({
      "--font-pack-sans": "var(--font-inter)",
      "--font-pack-display": "var(--font-archivo)",
      "--font-pack-mono": "var(--font-jetbrains-mono)",
    });
  });

  it("the family fallbacks have no specificity, so the loader's variable on the root wins", () => {
    const fallbacks = ruleBody(read(FONTS_CSS), ":where(:root)");
    expect(Object.keys(fallbacks).sort()).toEqual(
      ["--font-archivo", "--font-geist", "--font-geist-mono", "--font-inter", "--font-jetbrains-mono"],
    );
  });

  it("the application imports fonts.css", () => {
    expect(read("src/app/globals.css")).toContain('@import "../../packages/design/src/fonts.css";');
  });
});

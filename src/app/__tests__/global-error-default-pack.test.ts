import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { DEFAULT_PACK_DARK } from "../../../packages/design/src/brand/colors";

// ---------------------------------------------------------------------------
// The crash page paints the default pack's dark values (cinatra#4729).
//
// `global-error.tsx` replaces the root layout, so the app style sheet is not
// there and the page paints its colours inline. They come from ONE constant,
// `DEFAULT_PACK_DARK` in `packages/design/src/brand/colors.ts`, which
// `packages/design/scripts/generate-brand-colors.mjs` writes from tokens.css.
// This test fails when the constant and the token source differ, and when the
// crash page carries a colour literal of its own again.
// ---------------------------------------------------------------------------

const REPO_ROOT = path.join(__dirname, "..", "..", "..");
const read = (rel: string) => readFileSync(path.join(REPO_ROOT, rel), "utf-8");

const SELECTOR = ':root[data-theme="neutral"][data-mode="dark"]';

/** The declarations of every top-level rule whose selector list names SELECTOR. */
function declarations(css: string, selector: string): Map<string, string> {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const out = new Map<string, string>();
  let seen = 0;
  for (const m of text.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const parts = m[1].split(",").map((p) => p.trim().replace(/\s+/g, " "));
    if (!parts.includes(selector)) continue;
    seen += 1;
    for (const decl of m[2].split(";")) {
      const d = /^\s*(--[A-Za-z0-9-]+)\s*:\s*([\s\S]+)$/.exec(decl);
      if (d) out.set(d[1], d[2].replace(/\s+/g, " ").trim());
    }
  }
  expect(seen, `no ${selector} block in tokens.css`).toBeGreaterThan(0);
  return out;
}

const TOKENS = declarations(read("packages/design/src/tokens.css"), SELECTOR);

function resolve(token: string, depth = 0): string {
  const raw = TOKENS.get(token);
  expect(raw, `${token} is not declared in ${SELECTOR}`).toBeDefined();
  const alias = /^var\(\s*(--[A-Za-z0-9-]+)\s*\)$/.exec(raw as string);
  if (alias && depth < 10) return resolve(alias[1], depth + 1);
  return raw as string;
}

const TOKEN_OF: Record<keyof typeof DEFAULT_PACK_DARK, string> = {
  background: "--background",
  foreground: "--foreground",
  card: "--card",
  border: "--border",
  mutedForeground: "--muted-foreground",
  destructive: "--destructive",
  primary: "--primary",
  primaryForeground: "--primary-foreground",
};

describe("crash page colours", () => {
  it("DEFAULT_PACK_DARK equals the default pack's dark tokens in tokens.css", () => {
    expect(Object.keys(DEFAULT_PACK_DARK).sort()).toEqual(Object.keys(TOKEN_OF).sort());
    for (const [key, token] of Object.entries(TOKEN_OF)) {
      expect(DEFAULT_PACK_DARK[key as keyof typeof DEFAULT_PACK_DARK], `${key} (${token})`).toBe(resolve(token));
    }
  });

  it("global-error.tsx takes its colours from DEFAULT_PACK_DARK", () => {
    const source = read("src/app/global-error.tsx");
    expect(source).toMatch(
      /import\s*\{\s*DEFAULT_PACK_DARK\s*\}\s*from\s*["']\.\.\/\.\.\/packages\/design\/src\/brand\/colors["']/,
    );
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(code).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(code).not.toMatch(/\b(?:rgba?|hsla?|oklch|oklab)\s*\(/);
  });

  it("global-error.tsx is not on the raw-colour allowlist", () => {
    const allowlist = JSON.parse(read("scripts/design/allowlist-raw-colors.json")) as {
      files: Array<{ path: string }>;
    };
    expect(allowlist.files.map((entry) => entry.path)).not.toContain("src/app/global-error.tsx");
  });
});

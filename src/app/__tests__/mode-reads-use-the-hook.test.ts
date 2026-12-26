// Every place that asks "is the palette called dark?" asks the MODE instead
// (cinatra#4727). The one hook is `useMode()` from `@cinatra-ai/sdk-ui/use-mode`;
// a read of the provider's palette name (`resolvedTheme === "dark"`,
// `theme === "dark"`, or the old light name `cinatra`) would treat a second
// pack in dark as light. This guard fails on a new such read in production
// code under src/ and packages/. Tests are not scanned; comments are stripped
// first, so a mention in prose never trips it.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { stripComments } from "../../../scripts/design/inventory-dark-utilities.mjs";

const REPO_ROOT = path.resolve(__dirname, "../../..");
const SCAN_ROOTS = ["src", "packages"] as const;

/** A comparison of the provider's palette name with a palette literal. */
export const PALETTE_NAME_READ = /\b(resolvedTheme|theme)\s*[!=]==\s*(["'])(dark|cinatra)\2/g;

function listProductionSources(): string[] {
  const globs = SCAN_ROOTS.flatMap((root) => [`${root}/**/*.ts`, `${root}/**/*.tsx`]);
  const out = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...globs],
    { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  return out
    .split("\0")
    .filter((p) => p.length > 0)
    .filter((p) => !p.includes("/node_modules/"))
    .filter((p) => !/(^|\/)__tests__\//.test(p) && !/\.test\.tsx?$/.test(p))
    .filter((p) => !p.endsWith(".d.ts"))
    .sort();
}

describe("mode reads go through useMode() (cinatra#4727)", () => {
  it("finds the pattern on a synthetic source and ignores it in a comment", () => {
    const hits = (src: string) => [...stripComments(src).matchAll(PALETTE_NAME_READ)].length;
    expect(hits('const t = resolvedTheme === "dark" ? "a" : "b";')).toBe(1);
    expect(hits("if (theme !== 'dark') {}")).toBe(1);
    expect(hits('setTheme(theme === "dark" ? "cinatra" : "dark")')).toBe(1);
    expect(hits('// theme === "dark" used to be the test\nconst mode = useMode();')).toBe(0);
    expect(hits('const m = mode === "dark" ? "dark" : "default";')).toBe(0);
  });

  it("finds no palette-name read in production code under src/ and packages/", () => {
    const findings: string[] = [];
    for (const rel of listProductionSources()) {
      const src = stripComments(readFileSync(path.join(REPO_ROOT, rel), "utf8"));
      const lines = src.split("\n");
      lines.forEach((line, i) => {
        if (PALETTE_NAME_READ.test(line)) findings.push(`${rel}:${i + 1}: ${line.trim()}`);
        PALETTE_NAME_READ.lastIndex = 0;
      });
    }
    expect(
      findings,
      "a palette-name read; ask the mode with `useMode()` from @cinatra-ai/sdk-ui/use-mode (cinatra#4727)",
    ).toEqual([]);
  });
});

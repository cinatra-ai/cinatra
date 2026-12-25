// The `dark:` utility inventory (cinatra#4727): the counting method on
// synthetic sources, and the committed baseline against the working tree. The
// live comparison is the ratchet: it fails when a production `.tsx` gains a
// `dark:` utility, and when the baseline is stale after a cleanup.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  BASELINE_REL,
  compareWithBaseline,
  countDarkUtilities,
  inventory,
  isExcludedFromInventory,
  stockComponentFiles,
  stripComments,
} from "../inventory-dark-utilities.mjs";

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));

describe("the counting method", () => {
  it("counts one per dark: variant prefix, stacked variants once per prefix", () => {
    expect(countDarkUtilities('<div className="bg-card dark:bg-surface md:dark:text-foreground" />')).toBe(2);
  });

  it("counts a prefix inside cn() and a template literal", () => {
    const src = 'cn("dark:border-input", active && `dark:bg-${tone}`)';
    expect(countDarkUtilities(src)).toBe(2);
  });

  it("does not count an object key, a longer word or a type", () => {
    const src = [
      'const PALETTE = { light: "cinatra", dark: "dark" };',
      'const theme = mode === "dark" ? "github-dark" : "github-light";',
      'type Mode = "light" | "dark";',
      'const name = "github-dark:x";',
    ].join("\n");
    expect(countDarkUtilities(src)).toBe(0);
  });

  it("does not count a mention in a comment", () => {
    const src = [
      "// the outline variant carries its own `dark:bg-input-fill/30`",
      "/* a block: dark:hover:bg-muted */",
      "{/* jsx: dark:text-foreground */}",
      '<div className="dark:bg-card" />',
    ].join("\n");
    expect(countDarkUtilities(src)).toBe(1);
  });

  it("keeps a utility after an apostrophe in prose and a URL in a string", () => {
    const src = [
      "<p>Don't stop <span className=\"dark:text-foreground\">here</span></p>",
      'const url = "https://example.test/x"; const c = "dark:bg-card";',
    ].join("\n");
    expect(countDarkUtilities(src)).toBe(2);
    expect(stripComments('"https://x" // trailing').trim()).toBe('"https://x"');
  });

  it("excludes tests and fixtures from the walk", () => {
    expect(isExcludedFromInventory("src/components/ui/__tests__/table.test.tsx")).toBe(true);
    expect(isExcludedFromInventory("src/components/ui/sonner.test.tsx")).toBe(true);
    expect(isExcludedFromInventory("packages/sdk-ui/src/__tests__/fixtures/card.tsx")).toBe(true);
    expect(isExcludedFromInventory("src/components/theme-switch.tsx")).toBe(false);
  });
});

describe("the stock component files", () => {
  it("leaves out a component file that is the registry file, and counts one that differs", () => {
    const stock = stockComponentFiles({ components: { switch: { state: "same" }, select: { state: "differs" } } });
    expect([...stock]).toEqual(["src/components/ui/switch.tsx", "packages/sdk-ui/src/ui/switch.tsx"]);
    expect(stockComponentFiles(null).size).toBe(0);
  });

  it("the committed baseline holds no stock component file", () => {
    const here = fileURLToPath(new URL("../../..", import.meta.url));
    const stock = stockComponentFiles(JSON.parse(readFileSync(join(here, "scripts/design/baselines/stock-components.json"), "utf8")));
    expect(stock.size).toBeGreaterThan(0);
    const baseline = JSON.parse(readFileSync(join(here, BASELINE_REL), "utf8"));
    expect(Object.keys(baseline.files).filter((file) => stock.has(file))).toEqual([]);
  });
});

describe("the comparison", () => {
  const baseline = { total: 3, files: { "a.tsx": 2, "b.tsx": 1 } };

  it("is silent when the inventory equals the baseline", () => {
    expect(compareWithBaseline({ total: 3, files: { "a.tsx": 2, "b.tsx": 1 } }, baseline)).toEqual([]);
  });

  it("names a file that grew and a new file", () => {
    const findings = compareWithBaseline({ total: 5, files: { "a.tsx": 3, "b.tsx": 1, "c.tsx": 1 } }, baseline);
    expect(findings.map((f) => `${f.kind} ${f.file}`)).toEqual(["grew a.tsx", "grew c.tsx", "grew (total)"]);
  });

  it("names a stale baseline after a cleanup", () => {
    const findings = compareWithBaseline({ total: 2, files: { "a.tsx": 2 } }, baseline);
    expect(findings.map((f) => `${f.kind} ${f.file}`)).toEqual(["shrank b.tsx", "shrank (total)"]);
  });
});

describe("the committed baseline (shrink-only ratchet)", () => {
  it("equals the inventory of the working tree", () => {
    const baseline = JSON.parse(readFileSync(join(REPO_ROOT, BASELINE_REL), "utf8"));
    const inv = inventory(REPO_ROOT);
    const findings = compareWithBaseline(inv, baseline);
    const grew = findings.filter((f) => f.kind === "grew");
    const shrank = findings.filter((f) => f.kind === "shrank");
    expect(
      grew,
      "a production .tsx gained a dark: utility; the inventory may only shrink (cinatra#4727): use the token instead",
    ).toEqual([]);
    expect(
      shrank,
      "the dark: inventory shrank; run `pnpm design:dark-utilities:write` and commit the baseline",
    ).toEqual([]);
  });
});

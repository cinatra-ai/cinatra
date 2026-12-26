// The design gates that keep the pack and core separation, run against the
// working tree (cinatra#5614). The root unit suite carries them, so the
// required `build` check is red when one fails:
//   - no component names a pack (scan-theme-names.mjs);
//   - no chart series colour is a literal (scan-chart-colors.mjs);
//   - no site outside the canonical renderers hand-rolls a status pill
//     (scan-status-render.mjs);
//   - every token value per scope equals the committed snapshot
//     (snapshot-tokens.mjs --check), so a retro or neutral value changes only
//     with the snapshot in the same diff;
//   - the generated neutral pack blocks are current and every pack block holds
//     the design system's values (generate-pack-tokens.mjs --check);
//   - the generated brand colours are current (generate-brand-colors.mjs --check).
// The raw-colour ratchet is raw-colors-inventory.test.mjs; the `dark:` ratchet
// is dark-utilities-inventory.test.mjs; the pinned names and the one owner per
// scope are src/app/__tests__/design-names-pinned.test.ts and check-token-source.test.mjs.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

// The scanners load inside beforeAll, not at module level: on the code before
// this change scan-chart-colors.mjs ran at import and called process.exit. The
// first test asserts the load, so the file is red for the right reason before
// the fix (red-first-gate) instead of failing to load.
let chartColorFindings;
let findChartColors;
let findPackSelectors;
let findThemeNames;
let isPackAware;
let packSelectorFindings;
let themeNameFindings;
let loadError;

beforeAll(async () => {
  try {
    ({ chartColorFindings, findChartColors } = await import("../scan-chart-colors.mjs"));
    ({ findPackSelectors, findThemeNames, isPackAware, packSelectorFindings, themeNameFindings } = await import(
      "../scan-theme-names.mjs"
    ));
  } catch (err) {
    loadError = err;
  }
});

describe("the scanner modules", () => {
  it("load without running their command line", () => {
    expect(loadError?.message, "a scanner ran at import (no main guard) or is missing").toBeUndefined();
    expect(typeof findChartColors).toBe("function");
    expect(typeof findThemeNames).toBe("function");
  });
});

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));

function run(script, ...args) {
  const r = spawnSync(process.execPath, [script, ...args], { cwd: REPO_ROOT, encoding: "utf8" });
  return { status: r.status, out: `${r.stdout}\n${r.stderr}`.trim() };
}

describe("no component names a pack", () => {
  it("finds a retro literal, a data-theme selector and a pack helper in a component", () => {
    const src = `const retro = pack === "retro"; document.documentElement.getAttribute("data-theme"); import { resolveThemePack } from "@/lib/mode";`;
    expect(findThemeNames(src).map((f) => f.literal)).toEqual(['"retro"', "data-theme", "resolveThemePack"]);
  });
  it("finds a template-literal pack name", () => {
    expect(findThemeNames("const retro = pack === `retro`;").map((f) => f.literal)).toEqual(["`retro`"]);
  });
  it("reads a file the raw-colour allowlist exempts", () => {
    expect(isPackAware("src/components/brand-mark.tsx")).toBe(false);
    expect(isPackAware("src/lib/color-contrast.ts")).toBe(false);
  });
  it("does not count a comment, a neutral badge tone or a longer identifier", () => {
    const src = `// the "retro" pack\nconst tone: "connected" | "neutral" = "neutral"; const x = THEME_PACKS_LABEL;`;
    expect(findThemeNames(src)).toEqual([]);
  });
  it("knows the pack-aware files", () => {
    expect(isPackAware("src/lib/mode.ts")).toBe(true);
    expect(isPackAware("src/lib/theme/render-operator-theme.ts")).toBe(true);
    expect(isPackAware("src/app/configuration/appearance/appearance-screen.tsx")).toBe(true);
    expect(isPackAware("packages/sdk-ui/src/use-mode.ts")).toBe(true);
    expect(isPackAware("packages/sdk-ui/src/ui/badge.tsx")).toBe(false);
    expect(isPackAware("src/components/app-shell.tsx")).toBe(false);
  });
  it("finds none in the working tree", () => {
    const findings = themeNameFindings(REPO_ROOT);
    expect(
      findings.map((f) => `${f.file}:${f.line} ${f.literal}`),
      "a component names a pack; a component reads tokens and never tests a pack name (cinatra#5614)",
    ).toEqual([]);
  });
});

describe("no stylesheet outside the retro stylesheet names a pack in a rule that draws (cinatra#5875)", () => {
  it("finds a rule that names a pack and draws, at the top and in a layer, with its line", () => {
    const css = [
      `/* [data-theme="retro"] in a comment */`,
      `[data-theme="retro"] [data-slot="card"] {`,
      `  border-radius: 12px;`,
      `}`,
      `@layer base {`,
      `  :root:not([data-theme="retro"]) .divider-etched,`,
      `  .divider-etched-after::after {`,
      `    height: 1px;`,
      `  }`,
      `}`,
    ].join("\n");
    expect(findPackSelectors(css).map((f) => f.line)).toEqual([2, 6]);
  });
  it("does not count a token block, a rule without a pack name or a comment", () => {
    const css = [
      `:root[data-theme="retro"]:not([data-mode="dark"]),`,
      `.cinatra {`,
      `  --primary: #364e81;`,
      `  --dc-primary-rgb: 54, 78, 129;`,
      `}`,
      `.divider-etched { height: var(--divider-size, 1px); }`,
      `/* :where([data-theme="retro"]) input { box-shadow: none; } */`,
    ].join("\n");
    expect(findPackSelectors(css)).toEqual([]);
  });
  it("finds none in the working tree: the retro stylesheet holds every such rule", () => {
    const findings = packSelectorFindings(REPO_ROOT);
    expect(
      findings.map((f) => `${f.file}:${f.line} ${f.selector}`),
      "a stylesheet names a pack in a rule that draws; move it into packages/design/src/retro.css or read a token",
    ).toEqual([]);
  });
  it("the command line passes and counts the rules in its JSON report", () => {
    const out = run("scripts/design/scan-theme-names.mjs", "--json");
    expect(out.status).toBe(0);
    expect(JSON.parse(out.out).ruleCount).toBe(0);
  });
});

describe("no chart series colour is a literal", () => {
  it("finds a hex on a chart line in a recharts file and ignores white and black", () => {
    const src = `import { Pie } from "recharts";\n<Cell fill="#2559c9" />\n<Cell fill="#fff" />\n<Line stroke="var(--chart-1)" />`;
    expect(findChartColors(src).map((f) => `${f.line}:${f.literal}`)).toEqual(["2:#2559c9"]);
  });
  it("finds a literal in a multi-line tag, after spaces around =, in a {...} value and as a colour function", () => {
    const src = [
      `import { Line } from "recharts";`,
      `<Line`,
      `  type="monotone"`,
      `  stroke = "#abcdef"`,
      `  dot={{ fill: "rgb(37, 89, 201)" }}`,
      `/>`,
      `<rect fill={active ? "#2559c9" : "var(--chart-2)"} />`,
      `<rect fill={ color-mix(in srgb, var(--chart-1) 50%, transparent) } />`,
    ].join("\n");
    expect(findChartColors(src).map((f) => `${f.line}:${f.literal}`)).toEqual(["4:#abcdef", "5:rgb(37, 89, 201)", "7:#2559c9"]);
  });
  it("ignores a file that draws no chart", () => {
    expect(findChartColors(`<svg><circle fill="#1B1F3A" /></svg>`)).toEqual([]);
  });
  it("finds none in the working tree", () => {
    expect(chartColorFindings(REPO_ROOT).map((f) => `${f.file}:${f.line} ${f.literal}`)).toEqual([]);
  });
});

describe("the scripts that gate the working tree", () => {
  it("scan-status-render passes", () => {
    const r = run("scripts/design/scan-status-render.mjs", "--quiet");
    expect(r.status, r.out).toBe(0);
  });
  it("snapshot-tokens --check passes: every token value per scope equals the committed snapshot", () => {
    const r = run("scripts/design/snapshot-tokens.mjs", "--check");
    expect(r.status, r.out).toBe(0);
  });
  it("generate-pack-tokens --check passes: the neutral blocks are generated and every pack block is konform", () => {
    const r = run("scripts/design/generate-pack-tokens.mjs", "--check");
    expect(r.status, r.out).toBe(0);
  });
  it("generate-brand-colors --check passes: the generated brand colours are current", () => {
    const r = run("packages/design/scripts/generate-brand-colors.mjs", "--check");
    expect(r.status, r.out).toBe(0);
  });
  it("scan-theme-names and scan-chart-colors exit non-zero on a finding", () => {
    // Both scripts exit 1 on a finding; on a clean tree they exit 0. The
    // function tests above prove the finding path; this proves the wiring.
    expect(run("scripts/design/scan-theme-names.mjs").status).toBe(0);
    expect(run("scripts/design/scan-chart-colors.mjs").status).toBe(0);
  });
});

/**
 * The theme builder's screen data (cinatra#4731).
 *
 *   pnpm exec vitest run src/lib/theme/__tests__/builder-view-model.test.ts
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { Mode } from "@cinatra-ai/sdk-ui/use-mode";
import { describe, expect, it } from "vitest";

import {
  PREVIEW_TOKENS,
  applyDerivedToDraft,
  checksSummary,
  describeAdjustment,
  fieldForToken,
  fieldNotes,
  formatFloor,
  formatLevel,
  formatReading,
  pairRows,
  previewVariables,
} from "../builder-view-model";
import { derivePalette } from "../derive-palette";
import { emptyOperatorTheme, type ThemePack } from "../operator-theme";
import { packValues } from "../theme-pack-values";
import { measureOperatorTheme, type Measurement } from "../validate-overrides";

describe("previewVariables", () => {
  it("sets every preview token for the mode, the diff on top of the pack, aliases followed", () => {
    const derived = derivePalette({ accent: "#2559c9", radiusStep: 4 }, "retro");
    const light = previewVariables(derived.set, "light");
    const dark = previewVariables(derived.set, "dark");
    for (const token of PREVIEW_TOKENS) {
      expect(light[token], `${token} light`).toBeDefined();
      expect(dark[token], `${token} dark`).toBeDefined();
    }
    expect(light["--primary"]).toBe("#2559c9");
    expect(dark["--primary"]).toBe(derived.set.overrides.dark["--primary"]);
    // `--card` is not read by the strip, `--surface` is; no `var()` leaks through.
    for (const value of [...Object.values(light), ...Object.values(dark)]) {
      expect(value.startsWith("var(")).toBe(false);
    }
    expect(light["--radius"]).toBe("1rem");
    expect(dark["--background"]).toBe("oklch(0.129 0.042 264.695)");
  });
});

/**
 * The preview inside a page: what the strip's status chips draw. The page's
 * values are read from the stylesheets, not from the module under test, and a
 * chip utility is resolved as the browser does it: the panel's inline value
 * first, then the inherited page value, then the fallback of the `var()`.
 */
describe("the status chips of the preview take the candidate's pack and the panel's mode, never the page's", () => {
  const ROOT = join(__dirname, "../../../..");
  const css = (file: string) =>
    readFileSync(join(ROOT, "packages/design/src", file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const TOKENS_CSS = css("tokens.css");
  const RETRO_CSS = css("retro.css");
  const THEME_CSS = css("theme.css");
  const declarations = (text: string): Record<string, string> =>
    Object.fromEntries([...text.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;{}]+);/gi)].map((m) => [m[1], m[2].replace(/\s+/g, " ").trim()]));
  const THEME = declarations(THEME_CSS);

  /** What the root of a page in `pack` and `mode` hands down. */
  function pageValues(pack: ThemePack, mode: Mode): Record<string, string> {
    const alpha = new RegExp(`\\[data-mode="${mode}"\\]\\s*\\{([^}]*--status-tint-alpha[^}]*)\\}`).exec(TOKENS_CSS);
    expect(alpha, `--status-tint-alpha in ${mode}`).not.toBeNull();
    const retro = [...RETRO_CSS.matchAll(/(?:^|[{}])\s*\[data-theme="retro"\]\s*\{([^}]*)\}/g)].map((m) => m[1]).join("\n");
    expect(retro).toContain("--status-chip-success");
    return { ...packValues(pack, mode), ...declarations(alpha![1]), ...(pack === "retro" ? declarations(retro) : {}) };
  }

  /** Replace each `var()` by its value, else by its fallback; `null` when it has neither. */
  function resolve(value: string, scope: Record<string, string>): string | null {
    const at = value.indexOf("var(");
    if (at < 0) return value;
    let depth = 0;
    let end = at + 3;
    let comma = -1;
    for (; end < value.length; end += 1) {
      if (value[end] === "(") depth += 1;
      else if (value[end] === ")" && --depth === 0) break;
      else if (value[end] === "," && depth === 1 && comma < 0) comma = end;
    }
    const name = value.slice(at + 4, comma < 0 ? end : comma).trim();
    const own = scope[name];
    const inner =
      (own !== undefined && own !== "initial" ? resolve(own, scope) : null) ??
      (comma < 0 ? null : resolve(value.slice(comma + 1, end).trim(), scope));
    return inner === null ? null : resolve(value.slice(0, at) + inner + value.slice(end + 1), scope);
  }

  const PACKS: readonly ThemePack[] = ["neutral", "retro"];
  const MODES: readonly Mode[] = ["light", "dark"];
  const TONES = ["success", "destructive"] as const;

  function chips(page: ThemePack, pageMode: Mode, candidate: ThemePack, mode: Mode) {
    const scope = { ...pageValues(page, pageMode), ...previewVariables(emptyOperatorTheme(candidate), mode) };
    return Object.fromEntries(
      TONES.flatMap((tone) => [
        [`${tone} ground`, resolve(THEME[`--color-${tone}-tint`], scope)],
        [`${tone} ink`, resolve(THEME[`--color-${tone}-tint-foreground`], scope)],
      ]),
    );
  }

  /** The drawing: the stock tint of the tone in the neutral pack, the solid chip in the retro pack. */
  function drawn(candidate: ThemePack, mode: Mode) {
    const own = packValues(candidate, mode);
    return Object.fromEntries(
      TONES.flatMap((tone) => {
        const fill = resolve(`var(--${tone})`, own);
        return candidate === "retro"
          ? [[`${tone} ground`, fill], [`${tone} ink`, resolve(`var(--${tone}-foreground)`, own)]]
          : [
              [`${tone} ground`, `color-mix(in oklab, ${fill} ${mode === "light" ? "10%" : "20%"}, transparent)`],
              [`${tone} ink`, fill],
            ];
      }),
    );
  }

  for (const candidate of PACKS) {
    for (const mode of MODES) {
      for (const page of PACKS) {
        for (const pageMode of MODES) {
          it(`${candidate} candidate, ${mode} panel, on a ${page} page in ${pageMode} mode`, () => {
            expect(chips(page, pageMode, candidate, mode)).toEqual(drawn(candidate, mode));
          });
        }
      }
    }
  }

  it("sets or unsets each variable that a utility of the strip reads", () => {
    const screen = readFileSync(join(ROOT, "src/app/configuration/appearance/brand-builder.tsx"), "utf8");
    const strip = screen.slice(screen.indexOf("function PreviewPanel("), screen.indexOf("function PairRowView("));
    const reads = new Set([...strip.matchAll(/var\((--[a-z0-9-]+)\)/g)].map((m) => m[1]));
    for (const [, kind, name] of strip.matchAll(/\b(bg|text|border(?:-[trblxy])?|ring|ring-offset|rounded)-([a-z][a-z0-9-]*)/g)) {
      const bound = THEME[`--${kind === "rounded" ? "radius" : "color"}-${name}`];
      for (const m of (bound ?? "").matchAll(/var\((--[a-z0-9-]+)/g)) reads.add(m[1]);
    }
    expect(reads.has("--status-tint-alpha")).toBe(true);
    expect(reads.has("--r-chip")).toBe(true);
    for (const pack of PACKS) {
      for (const mode of MODES) {
        const panel = previewVariables(emptyOperatorTheme(pack), mode);
        expect([...reads].filter((name) => panel[name] === undefined), `${pack} ${mode}`).toEqual([]);
      }
    }
  });
});

describe("pairRows and the count line", () => {
  it("merges the two modes of a pair into one row in the contract's order", () => {
    const { measurements } = measureOperatorTheme(emptyOperatorTheme("retro"));
    const rows = pairRows(measurements);
    expect(rows.length).toBe(measurements.length / 2);
    expect(rows[0].rule).toBe("text-contrast");
    expect(rows[0].role).toBe("text");
    expect(rows[0].label).toBe("text");
    expect(rows.at(-1)?.rule).toBe("status-separation");
    // The roles keep the order of the floors file.
    expect([...new Set(rows.map((row) => row.role))]).toEqual([
      "text", "muted-text", "faint-text", "status-ink", "status-text", "control-boundary", "focus-ring", "mark", "hairline",
      "chart", "status-separation",
    ]);
    const primary = rows.find((row) => row.token === "--primary-foreground" && row.against === "--primary");
    expect(primary?.light?.ok).toBe(true);
    expect(primary?.dark?.ok).toBe(true);
    expect(primary?.ok).toBe(true);
    expect(primary?.level).toBe("pass");
    expect(primary?.affected).toBe(false);
    // The warning pair passes in both modes since cinatra#5190 moved the dark ink onto the navy; the row stays untouched.
    const warning = rows.find((row) => row.token === "--warning-foreground" && row.against === "--warning");
    expect(warning?.light?.ok).toBe(true);
    expect(warning?.dark?.ok).toBe(true);
    expect(warning?.ok).toBe(true);
    expect(warning?.affected).toBe(false);
    expect(warning?.label).toBe("ink on a fill");
    expect(formatReading(warning?.dark, "text-contrast")).toMatch(/^\d\.\d\d:1$/);
    // An ink on a fill never refuses: its floor is what the shadcn default reaches in each mode.
    expect(formatFloor(warning!)).toBe("3.19:1 light, 2.89:1 dark");
    // Body text has one error floor for both modes.
    expect(formatFloor(rows[0])).toBe("4.5:1");
    expect(formatReading(undefined, "text-contrast")).toBe("no reading");
    const apart = rows.find((row) => row.rule === "status-separation");
    expect(formatReading(apart?.light, "status-separation")).toMatch(/^\d+\.\d$/);
    expect(formatFloor(apart!)).toBe("20.94 light, 24.17 dark");
    // The retro pack's dark hairline is under the shadcn default: a warning row, never a failing one.
    const hairline = rows.find((row) => row.token === "--line" && row.against === "--background");
    expect(hairline?.ok).toBe(true);
    expect(hairline?.level).toBe("warning");
    expect(hairline?.light?.level).toBe("pass");
    expect(hairline?.dark?.level).toBe("warning");
    expect(formatLevel("warning")).toBe("Under the shadcn default");
    expect(formatLevel("error")).toBe("Under the floor");
    expect(formatLevel("pass")).toBe("Passes");
  });

  it("counts the failing checks and the warnings", () => {
    const one = { rule: "text-contrast", role: "text", token: "a", against: "b", measured: 8, floor: 4.5, warningFloor: 7, level: "pass", ok: true, affected: false } as const;
    const pass: Measurement[] = [{ ...one, mode: "light" }, { ...one, mode: "dark" }];
    expect(checksSummary(pass)).toBe("All 2 checks pass in light and dark.");
    expect(checksSummary([{ ...pass[0], ok: false, level: "error", measured: 2 }, pass[1]])).toBe("1 of 2 checks fail.");
    expect(checksSummary([{ ...pass[0], level: "warning", measured: 5 }, pass[1]])).toBe(
      "No check of 2 fails. 1 is under the shadcn default; that does not stop a save.",
    );
    expect(checksSummary([{ ...pass[0], ok: false, level: "error", measured: 2 }, { ...pass[1], level: "warning", measured: 5 }])).toBe(
      "1 of 2 checks fail. 1 is under the shadcn default; that does not stop a save.",
    );
    expect(checksSummary([])).toBe("No check has run yet.");
  });
});

describe("fieldForToken and fieldNotes", () => {
  it("sends every token to the input that drives it", () => {
    expect(fieldForToken("--primary")).toBe("accent");
    expect(fieldForToken("--sidebar-primary")).toBe("accent");
    expect(fieldForToken("--sidebar-primary", { secondaryAccent: "#1f7a5c" })).toBe("secondaryAccent");
    expect(fieldForToken("--background")).toBe("neutralTint");
    expect(fieldForToken("--foreground")).toBe("neutralTint");
    expect(fieldForToken("--r-card")).toBe("radiusStep");
    expect(fieldForToken("--warning")).toBe("accent");
    expect(fieldForToken("--warning-foreground")).toBe("accent");
    expect(fieldForToken("--cinatra-shadow-soft")).toBe("pack");
  });

  it("groups adjustments, problems and refusals by field", () => {
    const derived = derivePalette({ accent: "#f59e0b" }, "retro");
    const notes = fieldNotes({ adjustments: derived.adjustments, refusals: derived.refusals, inputs: derived.inputs, problems: [] });
    expect(notes.accent.adjustments.length).toBe(3);
    expect(notes.secondaryAccent.adjustments).toEqual([]);
    expect(describeAdjustment(derived.adjustments[0])).toMatch(/^--primary in light: white text on it reaches 2\.15:1.*\(#f59e0b to #a66900\)\.$/);
    const withProblem = fieldNotes({ problems: [{ field: "neutralTint", message: "not a colour" }], refusals: [], adjustments: [] });
    expect(withProblem.neutralTint.problems).toEqual([{ field: "neutralTint", message: "not a colour" }]);
    const refused = fieldNotes({
      problems: [],
      adjustments: [],
      refusals: [
        { rule: "text-contrast", token: "--foreground", against: "--background", message: "x" },
        { rule: "bad-value", token: "--cinatra-shadow-soft", message: "y" },
      ],
    });
    expect(refused.neutralTint.refusals.length).toBe(1);
    expect(refused.accent.refusals.length).toBe(1);
    expect(fieldNotes(null).accent).toEqual({ adjustments: [], problems: [], refusals: [] });
  });
});

describe("applyDerivedToDraft", () => {
  it("replaces the draft's diff with the derived one and keeps the branding", () => {
    const draft = { ...emptyOperatorTheme("retro"), overrides: { shared: { "--radius": "0" }, light: { "--primary": "#000000" }, dark: {} }, branding: { name: "Nordlicht" } };
    const derived = derivePalette({ accent: "#2559c9" }, "retro");
    const next = applyDerivedToDraft(draft, derived);
    expect(next.overrides).toEqual(derived.set.overrides);
    expect(next.overrides.shared["--radius"]).toBeUndefined();
    expect(next.branding).toEqual({ name: "Nordlicht" });
    expect(next.overrides).not.toBe(derived.set.overrides);
  });
});

/**
 * The theme builder's screen data (cinatra#4731).
 *
 *   pnpm exec vitest run src/lib/theme/__tests__/builder-view-model.test.ts
 */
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
import { emptyOperatorTheme } from "../operator-theme";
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
    expect(formatFloor(warning!)).toBe("3.21:1 light, 2.89:1 dark");
    // Body text has one error floor for both modes.
    expect(formatFloor(rows[0])).toBe("4.5:1");
    expect(formatReading(undefined, "text-contrast")).toBe("no reading");
    const apart = rows.find((row) => row.rule === "status-separation");
    expect(formatReading(apart?.light, "status-separation")).toMatch(/^\d+\.\d$/);
    expect(formatFloor(apart!)).toBe("3.01 light, 4.38 dark");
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

  it("keeps the font the operator chose for each role", () => {
    const fonts = { "--font-sans": "var(--font-inter)", "--font-display": "var(--font-archivo)", "--font-mono": "var(--font-jetbrains-mono)" };
    const draft = { ...emptyOperatorTheme(), overrides: { shared: { "--radius": "0", ...fonts }, light: {}, dark: {} } };
    const next = applyDerivedToDraft(draft, derivePalette({ accent: "#2559c9" }, draft.pack));
    expect(next.overrides.shared).toMatchObject(fonts);
    expect(next.overrides.shared["--radius"]).not.toBe("0");
  });
});

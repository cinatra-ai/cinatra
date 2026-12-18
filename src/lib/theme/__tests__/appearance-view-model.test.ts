/**
 * The appearance screen's data mapping (cinatra#4730).
 *
 *   pnpm exec vitest run src/lib/theme/__tests__/appearance-view-model.test.ts
 */
import { describe, expect, it } from "vitest";

import { appearanceRows, appearanceSummary, formatMeasured } from "../appearance-view-model";
import { emptyOperatorTheme, type OperatorThemeSet } from "../operator-theme";
import { measureOperatorTheme, validateOperatorTheme } from "../validate-overrides";

const stored: OperatorThemeSet = {
  pack: "retro",
  overrides: {
    shared: { "--radius": "14px" },
    light: { "--primary": "#2559c9", "--primary-foreground": "#ffffff" },
    dark: { "--primary": "#9db6ff" },
  },
  branding: {},
};

describe("appearanceRows", () => {
  it("lists one row per overridden token with the pack value per mode, the override per scope and the worst reading", () => {
    const { measurements } = measureOperatorTheme(stored);
    const rows = appearanceRows(stored, measurements);
    expect(rows.map((r) => r.token)).toEqual(["--primary", "--primary-foreground", "--radius"]);

    const primary = rows.find((r) => r.token === "--primary")!;
    expect(primary.kind).toBe("colour");
    // The pack's `--primary` is `#364e81` in light and `var(--accent)` in dark, resolved.
    expect(primary.pack.light).toBe("#364e81");
    expect(primary.pack.dark).toBe("oklch(0.929 0.013 255.508)");
    expect(primary.override).toEqual({ light: "#2559c9", dark: "#9db6ff" });
    expect(primary.measured.light?.ok).toBe(true);
    expect(primary.measured.dark?.ok).toBe(true);
    expect(primary.state).toBe("ok");

    const radius = rows.find((r) => r.token === "--radius")!;
    expect(radius.kind).toBe("radius");
    expect(radius.pack).toEqual({ light: "0.5rem", dark: "0.625rem" });
    expect(radius.override).toEqual({ shared: "14px" });
    expect(radius.measured).toEqual({});
    expect(radius.state).toBe("unchecked");
    expect(formatMeasured(radius.measured.light)).toBe("no check");
  });

  it("picks the failing or tightest pair as the row's reading", () => {
    const { measurements } = measureOperatorTheme(stored);
    const rows = appearanceRows(stored, measurements);
    const primary = rows.find((r) => r.token === "--primary")!;
    const light = measurements.filter((m) => m.mode === "light" && (m.token === "--primary" || m.against === "--primary"));
    const tightest = Math.min(...light.map((m) => m.measured / m.floor));
    expect(primary.measured.light!.measured / primary.measured.light!.floor).toBeCloseTo(tightest, 6);
    expect(formatMeasured(primary.measured.light)).toMatch(/^\d+\.\d\d:1 on --[a-z-]+ \(floor \d+(\.\d+)?:1\)$/);
  });

  it("shows a stored value under the shadcn default as a warning row, with the value the default reaches", () => {
    const set = { ...stored, overrides: { ...stored.overrides, light: { ...stored.overrides.light, "--ring": "#e3e8ee" } } };
    const result = validateOperatorTheme(set);
    expect(result.ok).toBe(true);
    const rows = appearanceRows(set, result.measurements, result.refusals);
    const ring = rows.find((r) => r.token === "--ring")!;
    expect(ring.state).toBe("warning");
    expect(ring.refusals).toEqual([]);
    expect(ring.measured.light?.level).toBe("warning");
    expect(ring.measured.light?.ok).toBe(true);
    expect(formatMeasured(ring.measured.light)).toMatch(/^1\.\d\d:1 on --[a-z-]+ \(the shadcn default reaches 2\.48:1\)$/);
  });

  it("adds a refused row for a token the last write refused, even when it is not stored", () => {
    const attempt = {
      ...stored,
      overrides: { ...stored.overrides, light: { ...stored.overrides.light, "--muted-foreground": "#c0c0c0" } },
    };
    const result = validateOperatorTheme(attempt);
    expect(result.ok).toBe(false);
    const rows = appearanceRows(stored, result.measurements, result.refusals, attempt);
    const refused = rows.find((r) => r.token === "--muted-foreground")!;
    expect(refused.state).toBe("refused");
    expect(refused.override).toEqual({ light: "#c0c0c0" });
    expect(refused.refusals.length).toBeGreaterThan(0);
    expect(refused.refusals[0].message).toMatch(/the floor is 4\.5:1/);
    expect(refused.measured.light?.ok).toBe(false);
    // The stored tokens keep their rows and stay ok.
    expect(rows.find((r) => r.token === "--primary")!.state).toBe("ok");
    expect(appearanceSummary(rows, stored)).toBe("3 stored, 1 refused");
  });

  it("is empty for the empty set", () => {
    const empty = emptyOperatorTheme();
    expect(appearanceRows(empty, measureOperatorTheme(empty).measurements)).toEqual([]);
    expect(appearanceSummary([], empty)).toBe("0 stored");
  });
});

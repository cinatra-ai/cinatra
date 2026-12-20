/**
 * The shipped packs against the contrast floors (cinatra#5874).
 *
 *   pnpm exec vitest run src/lib/theme/__tests__/pack-contrast-ratchet.test.ts
 *
 * Two levels, one per question:
 *
 *   THE RATCHET. For every role and mode, the lowest reading a shipped pack has
 *   today, floored to two decimals. A pack value cannot fall under it silently:
 *   the retro dark control boundary stays at 3.72:1, although the floors file
 *   itself asks for much less. The default pack is the reference pack of the
 *   file plus one action colour (Steel on `--primary` and `--ring`), so its
 *   ratchet is the file's own floors, and more on the focus ring. To lower a
 *   value on purpose, lower its number here in the same change.
 *
 *   THE FLOORS FILE. Its error floors (WCAG AA on body text) hold for every
 *   pack. Its warning floors are what the shadcn default reaches; a reading
 *   under one is a warning, never a failure of this suite. The pairs each pack
 *   has under a warning floor are pinned in validate-overrides.test.ts.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { emptyOperatorTheme, THEME_PACKS, type ThemePack } from "../operator-theme";
import { FLOOR_ROLES, measureOperatorTheme, rolePairs } from "../validate-overrides";

type Mode = "light" | "dark";

/** The lowest reading of each role, per mode, floored to two decimals. */
const RATCHET: Record<ThemePack, Record<string, Record<Mode, number>>> = {
  // The default pack holds the shadcn neutral values and one action colour
  // (cinatra#5902). Its lowest readings are the warning floors of the file,
  // except the focus ring: the Steel ring reads higher than the shadcn one.
  neutral: {
    text: { light: 18.14, dark: 14.47 },
    "muted-text": { light: 4.53, dark: 6.9 },
    "status-ink": { light: 3.19, dark: 2.89 },
    "control-boundary": { light: 1.25, dark: 1.47 },
    "focus-ring": { light: 5.89, dark: 7.89 },
    mark: { light: 4.76, dark: 6.84 },
    hairline: { light: 1.2, dark: 1.25 },
    chart: { light: 1.48, dark: 1.3 },
    "status-separation": { light: 20.94, dark: 24.17 },
  },
  retro: {
    text: { light: 11.71, dark: 14 },
    "muted-text": { light: 5.1, dark: 6.74 },
    "status-ink": { light: 5.74, dark: 5.24 },
    "control-boundary": { light: 14.15, dark: 3.72 },
    "focus-ring": { light: 7.01, dark: 15.65 },
    mark: { light: 5.61, dark: 3.16 },
    hairline: { light: 1.31, dark: 1.23 },
    chart: { light: 2.37, dark: 2.95 },
    "status-separation": { light: 24.8, dark: 36.58 },
  },
};

/**
 * The values shadcn ships for the names that carry the action colour of the
 * default pack. The design source holds them in the group `stock` of its pack
 * file and measures the warning floors with them.
 */
const STOCK: Record<Mode, Record<string, string>> = {
  light: {
    "--primary": "oklch(0.205 0 0)",
    "--primary-foreground": "oklch(0.985 0 0)",
    "--ring": "oklch(0.708 0 0)",
    "--sidebar-primary-foreground": "oklch(0.985 0 0)",
    "--sidebar-ring": "oklch(0.708 0 0)",
  },
  dark: {
    "--primary": "oklch(0.922 0 0)",
    "--primary-foreground": "oklch(0.205 0 0)",
    "--ring": "oklch(0.556 0 0)",
    "--sidebar-primary-foreground": "oklch(0.205 0 0)",
    "--sidebar-ring": "oklch(0.556 0 0)",
  },
};

const lowest = (pack: ThemePack, overrides?: Record<Mode, Record<string, string>>) => {
  const out: Record<string, Partial<Record<Mode, number>>> = {};
  const theme = emptyOperatorTheme(pack);
  if (overrides) {
    theme.overrides.light = { ...overrides.light };
    theme.overrides.dark = { ...overrides.dark };
  }
  for (const m of measureOperatorTheme(theme).measurements) {
    const role = (out[m.role] ??= {});
    role[m.mode] = Math.min(role[m.mode] ?? Infinity, m.measured);
  }
  return out;
};

describe("the shipped packs against the contrast floors", () => {
  it("has a ratchet for every shipped pack and every role the application measures", () => {
    expect(Object.keys(RATCHET).sort()).toEqual([...THEME_PACKS].sort());
    const measured = Object.keys(FLOOR_ROLES).filter((role) => rolePairs(role).length > 0);
    for (const pack of THEME_PACKS) expect(Object.keys(RATCHET[pack]), pack).toEqual(measured);
  });

  for (const pack of THEME_PACKS) {
    it(`${pack}: no role falls under the lowest reading the pack has today`, () => {
      const readings = lowest(pack);
      for (const [role, modes] of Object.entries(RATCHET[pack])) {
        for (const mode of ["light", "dark"] as const) {
          const reading = readings[role]?.[mode];
          expect(reading, `${pack} ${role} ${mode} has no reading`).toBeDefined();
          expect(
            reading as number,
            `${pack} ${role} ${mode}: the lowest reading is ${(reading as number).toFixed(2)}, the ratchet is ${modes[mode]}`,
          ).toBeGreaterThanOrEqual(modes[mode]);
        }
      }
    });

    it(`${pack}: every body text pair is over its error floor`, () => {
      const { measurements } = measureOperatorTheme(emptyOperatorTheme(pack));
      const body = measurements.filter((m) => FLOOR_ROLES[m.role].error !== null);
      expect(body.length).toBe(32);
      for (const m of body) {
        expect(m.measured, `${pack} ${m.mode} ${m.token} on ${m.against}`).toBeGreaterThanOrEqual(FLOOR_ROLES[m.role].error as number);
      }
    });
  }

  it("keeps the retro dark control boundary the pack reaches today: 3.72:1, far over the floors file", () => {
    expect(RATCHET.retro["control-boundary"].dark).toBe(3.72);
    expect(RATCHET.retro["control-boundary"].dark).toBeGreaterThan(FLOOR_ROLES["control-boundary"].warning.dark);
  });

  it("the default pack with the stock values is the reference: the warning floors computed again from it are the floors of the file", () => {
    // The design source computes each warning floor as the lowest reading of
    // the reference pack on the role's pairs, floored to two decimals and
    // capped at 7:1 for a contrast role. It measures the reference with the
    // values shadcn ships, so the action colour does not move a floor. The
    // application holds the same pack (the default) and its own maths. Equal
    // floors, on every role whose pairs the application measures in full,
    // hold the two maths together.
    const readings = lowest("neutral", STOCK);
    const full = Object.entries(FLOOR_ROLES).filter(([name, role]) => rolePairs(name).length === role.pairs.length);
    expect(full.map(([name]) => name)).toEqual([
      "text", "muted-text", "status-ink", "control-boundary", "focus-ring", "mark", "hairline", "chart", "status-separation",
    ]);
    for (const [name, role] of full) {
      for (const mode of ["light", "dark"] as const) {
        const floored = Math.floor((readings[name]?.[mode] as number) * 100) / 100;
        const computed = role.kind === "contrast" ? Math.min(floored, 7) : floored;
        expect(computed, `${name} ${mode}`).toBe(role.warning[mode]);
      }
    }
  });

  it("the action colour sits on the three names the stock values replace, and nowhere else", () => {
    const css = readFileSync(join(__dirname, "../../../../packages/design/src/tokens.css"), "utf8");
    const steel = css.split("\n").filter((line) => /#44657f|#8fb0cc|#0b1620/i.test(line) && /^\s*--/.test(line)).map((line) => line.trim().split(":")[0]);
    expect([...new Set(steel)].sort()).toEqual(["--info-foreground", "--primary", "--primary-foreground", "--ring", "--sidebar-primary-foreground", "--sidebar-ring"]);
  });

  it("the default pack gets no warning: a theme as good as the shadcn default is under no floor", () => {
    const { measurements } = measureOperatorTheme(emptyOperatorTheme("neutral"));
    expect(measurements.filter((m) => m.level !== "pass")).toEqual([]);
  });
});

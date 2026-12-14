/**
 * The shipped packs against the contrast floors (cinatra#5874).
 *
 *   pnpm exec vitest run src/lib/theme/__tests__/pack-contrast-ratchet.test.ts
 *
 * Two levels, one per question:
 *
 *   THE RATCHET. For every role and mode, the lowest reading a shipped pack has
 *   today, floored to two decimals. A pack value cannot fall under it silently:
 *   the retro dark control boundary stays at 3.72:1 and the neutral light one
 *   at 3.06:1, although the floors file itself asks for much less. To lower a
 *   value on purpose, lower its number here in the same change.
 *
 *   THE FLOORS FILE. Its error floors (WCAG AA on body text) hold for every
 *   pack. Its warning floors are what the shadcn default reaches; a reading
 *   under one is a warning, never a failure of this suite. The pairs each pack
 *   has under a warning floor are pinned in validate-overrides.test.ts.
 */
import { describe, expect, it } from "vitest";

import { emptyOperatorTheme, THEME_PACKS, type ThemePack } from "../operator-theme";
import { FLOOR_ROLES, measureOperatorTheme, rolePairs } from "../validate-overrides";

type Mode = "light" | "dark";

/** The lowest reading of each role, per mode, floored to two decimals. */
const RATCHET: Record<ThemePack, Record<string, Record<Mode, number>>> = {
  neutral: {
    text: { light: 13.56, dark: 13.43 },
    "muted-text": { light: 4.51, dark: 7.29 },
    "status-ink": { light: 4.92, dark: 5.02 },
    "control-boundary": { light: 3.06, dark: 1.55 },
    "focus-ring": { light: 5.38, dark: 8.05 },
    mark: { light: 4.9, dark: 3.67 },
    hairline: { light: 1.18, dark: 1.25 },
    chart: { light: 4.58, dark: 3.84 },
    "status-separation": { light: 11.96, dark: 11.96 },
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

const lowest = (pack: ThemePack) => {
  const out: Record<string, Partial<Record<Mode, number>>> = {};
  for (const m of measureOperatorTheme(emptyOperatorTheme(pack)).measurements) {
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

  it("keeps the two control boundaries the packs reach today: retro dark 3.72:1, neutral light 3.06:1", () => {
    expect(RATCHET.retro["control-boundary"].dark).toBe(3.72);
    expect(RATCHET.neutral["control-boundary"].light).toBe(3.06);
    // Both are far over what the floors file asks for, so neither is a warning.
    expect(RATCHET.retro["control-boundary"].dark).toBeGreaterThan(FLOOR_ROLES["control-boundary"].warning.dark);
    expect(RATCHET.neutral["control-boundary"].light).toBeGreaterThan(FLOOR_ROLES["control-boundary"].warning.light);
  });
});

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
 *
 *   THE SAME MATHS. The design source measures the reference pack with its own
 *   port of `src/lib/color-contrast.ts` and `src/lib/theme/color-difference.ts`
 *   and prints every reading. The default pack holds the same values, so the
 *   application's readings of the default pack must be the reference column of
 *   the design source, pair by pair, to two decimals. The retro pack holds the
 *   design source's retro values, so its readings must be the retro column of
 *   the same table, compared the same way.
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
  // except two roles: the Steel ring reads higher than the shadcn one, and
  // the Steel primary is further from the status colours than the shadcn
  // primary (status-separation). The body text, status ink and status text
  // values follow the design-system build v0.4.0 of the pack.
  neutral: {
    text: { light: 16.42, dark: 14.47 },
    "muted-text": { light: 4.53, dark: 6.9 },
    "faint-text": { light: 4.73, dark: 6.9 },
    "status-ink": { light: 3.21, dark: 2.89 },
    "status-text": { light: 2.87, dark: 5.3 },
    "control-boundary": { light: 1.25, dark: 1.47 },
    "focus-ring": { light: 5.89, dark: 7.89 },
    mark: { light: 4.76, dark: 6.84 },
    hairline: { light: 1.2, dark: 1.25 },
    chart: { light: 1.48, dark: 1.3 },
    "status-separation": { light: 30.42, dark: 22.81 },
  },
  retro: {
    text: { light: 11.71, dark: 14 },
    "muted-text": { light: 5.1, dark: 6.74 },
    "faint-text": { light: 5.26, dark: 7.33 },
    "status-ink": { light: 3.78, dark: 5.24 },
    "status-text": { light: 3.44, dark: 2.3 },
    "control-boundary": { light: 14.15, dark: 3.72 },
    "focus-ring": { light: 7.01, dark: 15.65 },
    mark: { light: 5.61, dark: 3.16 },
    hairline: { light: 1.31, dark: 1.23 },
    chart: { light: 3.73, dark: 2.95 },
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

/**
 * The reference column of the design source's measurement table, for every
 * pair of the floors file (the application declares every key it names):
 * mode, role, ink on ground, reading. The design source's port of the maths wrote these values; the
 * application's maths must read the default pack to the same two decimals.
 * A change of a default pack value changes a reading here, and the design
 * source must show the same reading.
 */
const REFERENCE_READINGS = [
    "light text foreground on background 19.79",
    "light text foreground on surface 19.79",
    "light text foreground on surface-strong 19.79",
    "light text foreground on surface-muted 18.15",
    "light text foreground on toolbar 18.15",
    "light text foreground on sidebar 18.96",
    "light text card-foreground on card 19.79",
    "light text popover-foreground on popover 19.79",
    "light text secondary-foreground on secondary 16.42",
    "light text sidebar-foreground on sidebar 18.96",
    "light text sidebar-accent-foreground on sidebar-accent 16.42",
    "light text accent-foreground on accent-soft 16.42",
    "light muted-text muted-foreground on background 4.73",
    "light muted-text muted-foreground on surface 4.73",
    "light muted-text muted-foreground on surface-strong 4.73",
    "light muted-text muted-foreground on sidebar 4.53",
    "light faint-text faint on background 4.73",
    "light faint-text faint on surface 4.73",
    "light status-ink primary-foreground on primary 5.89",
    "light status-ink destructive-foreground on destructive 4.76",
    "light status-ink success-foreground on success 3.22",
    "light status-ink warning-foreground on warning 19.79",
    "light status-ink info-foreground on info 5.89",
    "light status-ink attention-foreground on cinatra-red 4.76",
    "light status-ink sidebar-primary-foreground on sidebar-primary 5.89",
    "light status-text accent-text on background 6.15",
    "light status-text destructive-text on background 4.76",
    "light status-text destructive-text on destructive-soft 3.99",
    "light status-text success on success-soft 2.87",
    "light status-text warning on warning-soft 18.15",
    "light status-text mustard-ink on warning-soft 18.15",
    "light control-boundary line-control on background 1.26",
    "light control-boundary line-control on surface 1.26",
    "light control-boundary line-control on surface-strong 1.26",
    "light focus-ring ring on background 6.15",
    "light focus-ring ring on surface 6.15",
    "light focus-ring ring on sidebar 5.89",
    "light mark primary on background 6.15",
    "light mark primary on surface 6.15",
    "light mark destructive on background 4.76",
    "light hairline line on background 1.26",
    "light hairline line on surface 1.26",
    "light hairline line-strong on background 2.59",
    "light hairline sidebar-border on sidebar 1.21",
    "light chart chart-1 on background 1.48",
    "light chart chart-2 on background 4.73",
    "light chart chart-3 on background 7.80",
    "light chart chart-4 on background 10.39",
    "light chart chart-5 on background 15.12",
    "light status-separation success on warning 52.46",
    "light status-separation success on destructive 74.79",
    "light status-separation success on primary 44.01",
    "light status-separation warning on destructive 45.16",
    "light status-separation warning on primary 30.43",
    "light status-separation destructive on primary 45.04",
    "dark text foreground on background 18.96",
    "dark text foreground on surface 17.16",
    "dark text foreground on surface-strong 17.16",
    "dark text foreground on surface-muted 14.48",
    "dark text foreground on toolbar 14.48",
    "dark text foreground on sidebar 17.16",
    "dark text card-foreground on card 17.16",
    "dark text popover-foreground on popover 17.16",
    "dark text secondary-foreground on secondary 14.48",
    "dark text sidebar-foreground on sidebar 17.16",
    "dark text sidebar-accent-foreground on sidebar-accent 14.48",
    "dark text accent-foreground on accent-soft 14.48",
    "dark muted-text muted-foreground on background 7.63",
    "dark muted-text muted-foreground on surface 6.91",
    "dark muted-text muted-foreground on surface-strong 6.91",
    "dark muted-text muted-foreground on sidebar 6.91",
    "dark faint-text faint on background 7.63",
    "dark faint-text faint on surface 6.91",
    "dark status-ink primary-foreground on primary 8.04",
    "dark status-ink destructive-foreground on destructive 2.89",
    "dark status-ink success-foreground on success 11.15",
    "dark status-ink warning-foreground on warning 18.96",
    "dark status-ink info-foreground on info 8.04",
    "dark status-ink attention-foreground on cinatra-red 6.19",
    "dark status-ink sidebar-primary-foreground on sidebar-primary 8.04",
    "dark status-text accent-text on background 8.72",
    "dark status-text destructive-text on background 6.84",
    "dark status-text destructive-text on destructive-soft 5.30",
    "dark status-text success on success-soft 7.71",
    "dark status-text warning on warning-soft 14.48",
    "dark status-text mustard-ink on warning-soft 14.48",
    "dark control-boundary line-control on background 1.47",
    "dark control-boundary line-control on surface 1.57",
    "dark control-boundary line-control on surface-strong 1.57",
    "dark focus-ring ring on background 8.72",
    "dark focus-ring ring on surface 7.89",
    "dark focus-ring ring on sidebar 7.89",
    "dark mark primary on background 8.72",
    "dark mark primary on surface 7.89",
    "dark mark destructive on background 6.84",
    "dark hairline line on background 1.25",
    "dark hairline line on surface 1.32",
    "dark hairline line-strong on background 1.91",
    "dark hairline sidebar-border on sidebar 1.32",
    "dark chart chart-1 on background 13.36",
    "dark chart chart-2 on background 4.18",
    "dark chart chart-3 on background 2.54",
    "dark chart chart-4 on background 1.91",
    "dark chart chart-5 on background 1.31",
    "dark status-separation success on warning 31.25",
    "dark status-separation success on destructive 77.85",
    "dark status-separation success on primary 39.74",
    "dark status-separation warning on destructive 36.31",
    "dark status-separation warning on primary 22.82",
    "dark status-separation destructive on primary 41.89",
];

/**
 * The retro column of the same measurement table of the design source, for
 * every pair of the floors file, in the order of the reference column above.
 * The design source's port of the maths wrote these values; the application's
 * maths must read the retro pack to the same two decimals. A change of a retro
 * pack value changes a reading here, and the design source must show the same
 * reading.
 */
const RETRO_READINGS = [
    "light text foreground on background 14.15",
    "light text foreground on surface 14.92",
    "light text foreground on surface-strong 16.02",
    "light text foreground on surface-muted 13.04",
    "light text foreground on toolbar 11.71",
    "light text foreground on sidebar 13.72",
    "light text card-foreground on card 14.92",
    "light text popover-foreground on popover 16.02",
    "light text secondary-foreground on secondary 13.04",
    "light text sidebar-foreground on sidebar 13.72",
    "light text sidebar-accent-foreground on sidebar-accent 12.94",
    "light text accent-foreground on accent-soft 13.45",
    "light muted-text muted-foreground on background 5.26",
    "light muted-text muted-foreground on surface 5.55",
    "light muted-text muted-foreground on surface-strong 5.96",
    "light muted-text muted-foreground on sidebar 5.10",
    "light faint-text faint on background 5.26",
    "light faint-text faint on surface 5.55",
    "light status-ink primary-foreground on primary 8.19",
    "light status-ink destructive-foreground on destructive 6.36",
    "light status-ink success-foreground on success 5.75",
    "light status-ink warning-foreground on warning 3.79",
    "light status-ink info-foreground on info 8.19",
    "light status-ink attention-foreground on cinatra-red 6.36",
    "light status-ink sidebar-primary-foreground on sidebar-primary 8.19",
    "light status-text accent-text on background 7.23",
    "light status-text destructive-text on background 5.62",
    "light status-text destructive-text on destructive-soft 5.18",
    "light status-text success on success-soft 4.68",
    "light status-text warning on warning-soft 3.44",
    "light status-text mustard-ink on warning-soft 5.16",
    "light control-boundary line-control on background 14.15",
    "light control-boundary line-control on surface 14.92",
    "light control-boundary line-control on surface-strong 16.02",
    "light focus-ring ring on background 7.23",
    "light focus-ring ring on surface 7.63",
    "light focus-ring ring on sidebar 7.02",
    "light mark primary on background 7.23",
    "light mark primary on surface 7.63",
    "light mark destructive on background 5.62",
    "light hairline line on background 1.32",
    "light hairline line on surface 1.32",
    "light hairline line-strong on background 14.15",
    "light hairline sidebar-border on sidebar 1.31",
    "light chart chart-1 on background 7.23",
    "light chart chart-2 on background 5.08",
    "light chart chart-3 on background 3.74",
    "light chart chart-4 on background 8.14",
    "light chart chart-5 on background 5.62",
    "light status-separation success on warning 31.69",
    "light status-separation success on destructive 44.96",
    "light status-separation success on primary 24.81",
    "light status-separation warning on destructive 34.56",
    "light status-separation warning on primary 44.66",
    "light status-separation destructive on primary 33.24",
    "dark text foreground on background 19.27",
    "dark text foreground on surface 18.43",
    "dark text foreground on surface-strong 16.94",
    "dark text foreground on surface-muted 14.00",
    "dark text foreground on toolbar 14.00",
    "dark text foreground on sidebar 18.58",
    "dark text card-foreground on card 18.43",
    "dark text popover-foreground on popover 16.94",
    "dark text secondary-foreground on secondary 14.00",
    "dark text sidebar-foreground on sidebar 18.58",
    "dark text sidebar-accent-foreground on sidebar-accent 16.56",
    "dark text accent-foreground on accent-soft 14.00",
    "dark muted-text muted-foreground on background 7.68",
    "dark muted-text muted-foreground on surface 7.34",
    "dark muted-text muted-foreground on surface-strong 6.75",
    "dark muted-text muted-foreground on sidebar 7.40",
    "dark faint-text faint on background 7.68",
    "dark faint-text faint on surface 7.34",
    "dark status-ink primary-foreground on primary 14.49",
    "dark status-ink destructive-foreground on destructive 6.08",
    "dark status-ink success-foreground on success 5.35",
    "dark status-ink warning-foreground on warning 6.31",
    "dark status-ink info-foreground on info 5.24",
    "dark status-ink attention-foreground on cinatra-red 6.36",
    "dark status-ink sidebar-primary-foreground on sidebar-primary 16.37",
    "dark status-text accent-text on background 16.37",
    "dark status-text destructive-text on background 3.17",
    "dark status-text destructive-text on destructive-soft 2.30",
    "dark status-text success on success-soft 4.90",
    "dark status-text warning on warning-soft 5.77",
    "dark status-text mustard-ink on warning-soft 8.88",
    "dark control-boundary line-control on background 3.72",
    "dark control-boundary line-control on surface 3.78",
    "dark control-boundary line-control on surface-strong 3.79",
    "dark focus-ring ring on background 16.37",
    "dark focus-ring ring on surface 15.66",
    "dark focus-ring ring on sidebar 15.79",
    "dark mark primary on background 16.37",
    "dark mark primary on surface 15.66",
    "dark mark destructive on background 3.17",
    "dark hairline line on background 1.23",
    "dark hairline line on surface 1.27",
    "dark hairline line-strong on background 19.27",
    "dark hairline sidebar-border on sidebar 1.27",
    "dark chart chart-1 on background 2.96",
    "dark chart chart-2 on background 8.19",
    "dark chart chart-3 on background 9.40",
    "dark chart chart-4 on background 4.90",
    "dark chart chart-5 on background 5.37",
    "dark status-separation success on warning 42.29",
    "dark status-separation success on destructive 74.65",
    "dark status-separation success on primary 39.30",
    "dark status-separation warning on destructive 45.90",
    "dark status-separation warning on primary 36.58",
    "dark status-separation destructive on primary 49.85",
];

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
    expect(full.map(([name]) => name)).toEqual(Object.keys(FLOOR_ROLES));
    expect(full.map(([name]) => name)).toEqual([
      "text", "muted-text", "faint-text", "status-ink", "status-text", "control-boundary", "focus-ring", "mark", "hairline",
      "chart", "status-separation",
    ]);
    for (const [name, role] of full) {
      for (const mode of ["light", "dark"] as const) {
        const floored = Math.floor((readings[name]?.[mode] as number) * 100) / 100;
        const computed = role.kind === "contrast" ? Math.min(floored, 7) : floored;
        expect(computed, `${name} ${mode}`).toBe(role.warning[mode]);
      }
    }
  });

  it("the two ports of the maths agree: the default pack reads every pair as the design source's reference column", () => {
    const { measurements } = measureOperatorTheme(emptyOperatorTheme("neutral"));
    const readings = measurements.map(
      (m) => `${m.mode} ${m.role} ${m.token.slice(2)} on ${m.against.slice(2)} ${m.measured.toFixed(2)}`,
    );
    expect(REFERENCE_READINGS.length).toBe(110);
    expect(new Set(REFERENCE_READINGS).size, "the table lists each pair once").toBe(REFERENCE_READINGS.length);
    expect([...readings].sort()).toEqual([...REFERENCE_READINGS].sort());
  });

  it("the two ports of the maths agree: the retro pack reads every pair as the design source's retro column", () => {
    const { measurements } = measureOperatorTheme(emptyOperatorTheme("retro"));
    const readings = measurements.map(
      (m) => `${m.mode} ${m.role} ${m.token.slice(2)} on ${m.against.slice(2)} ${m.measured.toFixed(2)}`,
    );
    expect(RETRO_READINGS.length).toBe(110);
    expect(new Set(RETRO_READINGS).size, "the table lists each pair once").toBe(RETRO_READINGS.length);
    // The two columns name the same pairs, in the same order.
    const pair = (line: string) => line.replace(/ [0-9.]+$/, "");
    expect(RETRO_READINGS.map(pair)).toEqual(REFERENCE_READINGS.map(pair));
    expect([...readings].sort()).toEqual([...RETRO_READINGS].sort());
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

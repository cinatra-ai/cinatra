/**
 * The validator, the only road to a stored override (cinatra#4730).
 *
 *   pnpm exec vitest run src/lib/theme/__tests__/validate-overrides.test.ts
 *
 * One test per rule: the pinned names, the token kinds, the value notations,
 * the floors of the floors file (an error floor refuses, a warning floor
 * warns), both modes together, the refusal message, the pairs each shipped
 * pack has under a floor, expert mode, and the branding slot.
 */
import { describe, expect, it } from "vitest";

import { contrastAgainst } from "@/lib/color-contrast";
import packMap from "../../../../scripts/design/pack-map.json";
import { emptyOperatorTheme } from "../operator-theme";
import { PINNED_TOKEN_NAMES, RAW_TOKEN_NAMES, packValues, resolveTokenValue, tokenKind } from "../theme-pack-values";
import {
  FLOOR_ROLES,
  TEXT_CONTRAST_FLOOR,
  measureOperatorTheme,
  rolePairs,
  ruleOfRole,
  validateOperatorTheme,
  valueProblem,
  type Measurement,
  type Refusal,
} from "../validate-overrides";

const candidate = (overrides: Partial<Record<"shared" | "light" | "dark", Record<string, string>>>, branding = {}) => ({
  pack: "retro",
  overrides,
  branding,
});

const rulesOf = (refusals: Refusal[]) => refusals.map((r) => r.rule);

describe("the pinned names", () => {
  it("reads the 248 pinned names and knows every raw token's kind", () => {
    expect(PINNED_TOKEN_NAMES.size).toBe(248);
    for (const name of RAW_TOKEN_NAMES) {
      expect(["colour", "radius", "shadow", "type"]).toContain(tokenKind(name));
    }
    expect(tokenKind("--accent")).toBe("colour");
    expect(tokenKind("--radius")).toBe("radius");
    expect(tokenKind("--r-card")).toBe("radius");
    expect(tokenKind("--cinatra-shadow-soft")).toBe("shadow");
    expect(tokenKind("--page-title-md")).toBe("type");
    expect(tokenKind("--kicker-tracking")).toBe("type");
    expect(tokenKind("--color-accent")).toBe("binding");
    expect(tokenKind("--text-base")).toBe("binding");
    expect(tokenKind("--font-sans")).toBe("font");
    expect(tokenKind("--font-display")).toBe("font");
    expect(tokenKind("--font-mono")).toBe("font");
    expect(tokenKind("--font-weight-bold")).not.toBe("font");
    expect(tokenKind("--brand-gold")).toBe("unknown");
  });

  it("refuses a key that is not a pinned token name and names the key", () => {
    const result = validateOperatorTheme(candidate({ shared: { "--brand-gold": "#9c7434" } }));
    expect(result.ok).toBe(false);
    expect(result.refusals).toEqual([
      expect.objectContaining({ rule: "unknown-token", token: "--brand-gold", scope: "shared" }),
    ]);
    expect(result.refusals[0].message).toContain("248 pinned token names");
  });

  it("refuses a Tailwind binding name and points at the raw token", () => {
    const result = validateOperatorTheme(candidate({ light: { "--color-accent": "#000" } }));
    expect(rulesOf(result.refusals)).toEqual(["not-settable"]);
    expect(result.refusals[0].message).toContain("set the raw token");
  });

  it("refuses the derived status tint names, in expert mode too", () => {
    for (const token of [
      "--color-success-tint",
      "--color-success-tint-foreground",
      "--color-destructive-tint",
      "--color-destructive-tint-foreground",
      "--color-destructive-tint-border",
    ]) {
      expect(PINNED_TOKEN_NAMES.has(token), token).toBe(true);
      expect(tokenKind(token), token).toBe("binding");
      const result = validateOperatorTheme(candidate({ shared: { [token]: "#000000" } }), { expert: true });
      expect(result.ok, token).toBe(false);
      expect(rulesOf(result.refusals), token).toEqual(["not-settable"]);
    }
  });

  it("refuses the type scale in every scope, in expert mode too", () => {
    for (const token of ["--page-title-md", "--listing-title-size", "--badge-tracking", "--text-base", "--tracking-kicker"]) {
      const result = validateOperatorTheme(candidate({ shared: { [token]: "12px" } }), { expert: true });
      expect(result.ok, token).toBe(false);
      expect(result.refusals[0].rule, token).toBe("not-settable");
    }
  });
});

describe("the font roles (cinatra#6708)", () => {
  it("accepts each bundled family the role allows, in shared", () => {
    const cases: Array<[string, string]> = [
      ["--font-sans", "var(--font-geist)"],
      ["--font-sans", "var(--font-inter)"],
      ["--font-sans", "var(--font-archivo)"],
      ["--font-display", "var(--font-geist)"],
      ["--font-display", "var(--font-inter)"],
      ["--font-display", "var(--font-archivo)"],
      ["--font-mono", "var(--font-geist-mono)"],
      ["--font-mono", "var(--font-jetbrains-mono)"],
    ];
    for (const [token, value] of cases) {
      const result = validateOperatorTheme(candidate({ shared: { [token]: value } }));
      expect(result.ok, `${token}: ${value}`).toBe(true);
      expect(result.value?.overrides.shared[token]).toBe(value);
    }
  });

  it("accepts all three roles in one write, without expert mode", () => {
    const result = validateOperatorTheme(
      candidate({ shared: { "--font-sans": "var(--font-inter)", "--font-display": "var(--font-archivo)", "--font-mono": "var(--font-jetbrains-mono)" } }),
    );
    expect(result.ok).toBe(true);
  });

  it("refuses a family the instance does not bundle", () => {
    for (const value of ["Comic Sans MS", "var(--font-roboto)", "serif", "ui-sans-serif", "var(--font-pack-sans)"]) {
      const result = validateOperatorTheme(candidate({ shared: { "--font-sans": value } }));
      expect(result.ok, value).toBe(false);
      expect(rulesOf(result.refusals), value).toEqual(["bad-value"]);
      expect(result.refusals[0].message, value).toContain("Inter (var(--font-inter))");
    }
  });

  it("refuses a bundled family on a role that does not allow it", () => {
    expect(validateOperatorTheme(candidate({ shared: { "--font-sans": "var(--font-jetbrains-mono)" } })).ok).toBe(false);
    expect(validateOperatorTheme(candidate({ shared: { "--font-display": "var(--font-geist-mono)" } })).ok).toBe(false);
    expect(validateOperatorTheme(candidate({ shared: { "--font-mono": "var(--font-inter)" } })).ok).toBe(false);
  });

  it("refuses a font host, a URL and a value that could leave the declaration", () => {
    for (const value of [
      "url(https://fonts.googleapis.com/css2?family=Inter)",
      "var(--font-inter);color:red",
      "var(--font-inter)}</style><script>alert(1)</script>",
      "'Inter', sans-serif",
      "",
    ]) {
      const result = validateOperatorTheme(candidate({ shared: { "--font-sans": value } }));
      expect(result.ok, value).toBe(false);
      expect(result.refusals[0].rule, value).toBe("bad-value");
    }
  });

  it("refuses a font role in one mode only: a font holds in both modes", () => {
    for (const scope of ["light", "dark"] as const) {
      const result = validateOperatorTheme(candidate({ [scope]: { "--font-sans": "var(--font-inter)" } }));
      expect(result.refusals).toEqual([expect.objectContaining({ rule: "not-settable", token: "--font-sans", scope })]);
    }
  });

  it("still refuses the other font tokens of the type scale", () => {
    const result = validateOperatorTheme(candidate({ shared: { "--font-pack-sans": "var(--font-inter)" } }));
    expect(result.ok).toBe(false);
  });
});

describe("the value notations", () => {
  it("accepts hex, rgb(a) and oklch for a colour token", () => {
    expect(valueProblem("colour", "#2559c9")).toBeNull();
    expect(valueProblem("colour", "rgb(37, 89, 201)")).toBeNull();
    expect(valueProblem("colour", "rgba(37, 89, 201, 0.5)")).toBeNull();
    expect(valueProblem("colour", "oklch(0.5 0.15 260)")).toBeNull();
    expect(valueProblem("colour", "oklch(1 0 0 / 40%)")).toBeNull();
  });

  it("refuses a colour that is not a colour, a reference or a mix", () => {
    expect(valueProblem("colour", "blue")).toMatch(/not a colour/);
    expect(valueProblem("colour", "var(--accent)")).toMatch(/not a colour/);
    expect(valueProblem("colour", "color-mix(in oklab, red, blue)")).toMatch(/not a colour/);
    expect(valueProblem("colour", "14px")).toMatch(/not a colour/);
  });

  it("refuses a value that could leave the declaration", () => {
    expect(valueProblem("colour", "#000}</style><script>alert(1)</script>")).toMatch(/character/);
    expect(valueProblem("colour", "rgb(1, 2, 3;}")).toMatch(/character/);
    expect(valueProblem("radius", "8px; color: red")).toMatch(/character/);
    expect(valueProblem("colour", "")).toMatch(/character/);
  });

  it("accepts a length for a radius token only", () => {
    expect(valueProblem("radius", "14px")).toBeNull();
    expect(valueProblem("radius", "0.5rem")).toBeNull();
    expect(valueProblem("radius", ".5em")).toBeNull();
    expect(valueProblem("radius", "0")).toBeNull();
    expect(valueProblem("radius", "14")).toMatch(/length/);
    expect(valueProblem("radius", "50%")).toMatch(/length/);
    expect(valueProblem("radius", "#fff")).toMatch(/length/);
    const result = validateOperatorTheme(candidate({ shared: { "--accent": "14px" } }));
    expect(result.refusals[0].rule).toBe("bad-value");
  });

  it("refuses a bad value and echoes the value in the message", () => {
    const result = validateOperatorTheme(candidate({ dark: { "--radius": "round" } }));
    expect(result.refusals).toEqual([
      expect.objectContaining({ rule: "bad-value", token: "--radius", scope: "dark" }),
    ]);
    expect(result.refusals[0].message).toContain("(round)");
  });
});

/** `mode role ink on ground reading`, the reading to two decimals as the design document prints it. */
const line = (m: Measurement) => `${m.mode} ${m.role} ${m.token} on ${m.against} ${m.measured.toFixed(2)}`;

describe("the floors file", () => {
  it("gives an error floor to the two body text roles only: WCAG AA, 4.5:1", () => {
    const withError = Object.entries(FLOOR_ROLES).filter(([, role]) => role.error !== null).map(([name]) => name);
    expect(withError).toEqual(["text", "muted-text"]);
    expect(FLOOR_ROLES.text.error).toBe(4.5);
    expect(FLOOR_ROLES["muted-text"].error).toBe(4.5);
    expect(TEXT_CONTRAST_FLOOR).toBe(4.5);
    for (const role of Object.values(FLOOR_ROLES)) {
      expect(role.warning.light).toBeGreaterThan(0);
      expect(role.warning.dark).toBeGreaterThan(0);
    }
  });

  it("measures every pair of every role: the application declares every key the file names", () => {
    const counts = Object.fromEntries(Object.keys(FLOOR_ROLES).map((role) => [role, rolePairs(role).length]));
    // The faint ink, `accent-text`, `destructive-text` and the soft grounds are
    // tokens of the application since cinatra#5874, so their pairs are measured.
    expect(counts).toEqual(Object.fromEntries(Object.entries(FLOOR_ROLES).map(([role, { pairs }]) => [role, pairs.length])));
    expect(counts).toEqual({
      text: 12,
      "muted-text": 4,
      "faint-text": 2,
      "status-ink": 7,
      "status-text": 6,
      "control-boundary": 3,
      "focus-ring": 3,
      mark: 3,
      hairline: 4,
      chart: 5,
      "status-separation": 6,
    });
    expect(rolePairs("control-boundary")).toEqual([
      ["--line-control", "--background"],
      ["--line-control", "--surface"],
      ["--line-control", "--surface-strong"],
    ]);
    expect(ruleOfRole("text")).toBe("text-contrast");
    expect(ruleOfRole("status-ink")).toBe("text-contrast");
    expect(ruleOfRole("hairline")).toBe("non-text-contrast");
    expect(ruleOfRole("focus-ring")).toBe("focus-ring");
    expect(ruleOfRole("status-separation")).toBe("status-separation");
  });
});

describe("the contrast floors", () => {
  it("accepts a well-formed diff that clears every floor in both modes, with no warning", () => {
    const result = validateOperatorTheme(
      candidate({
        shared: { "--radius": "14px" },
        light: { "--primary": "#2559c9", "--ring": "#2559c9" },
        dark: { "--primary": "#9db6ff", "--ring": "#9db6ff" },
      }),
    );
    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(result.value?.overrides.light["--primary"]).toBe("#2559c9");
    expect(result.measurements.some((m) => m.affected && m.token === "--primary")).toBe(true);
    expect(result.measurements.filter((m) => m.affected).every((m) => m.level === "pass")).toBe(true);
  });

  it("refuses a text ink under 4.5:1 and names the token, the measured value and the floor", () => {
    // Pale ink on the light page ground.
    const result = validateOperatorTheme(candidate({ light: { "--muted-foreground": "#9aa3b2" } }));
    expect(result.ok).toBe(false);
    const refusal = result.refusals.find((r) => r.token === "--muted-foreground" && r.against === "--background");
    expect(refusal).toBeDefined();
    expect(refusal!.rule).toBe("text-contrast");
    expect(refusal!.mode).toBe("light");
    expect(refusal!.floor).toBe(TEXT_CONTRAST_FLOOR);
    expect(refusal!.measured).toBeLessThan(TEXT_CONTRAST_FLOOR);
    expect(refusal!.message).toMatch(/--muted-foreground on --background in light reaches \d\.\d\d:1, the floor is 4\.5:1/);
  });

  it("measures an ink through the ground it sits on: a new ground refuses the inks it no longer carries", () => {
    // A dark page ground under the light palette's navy ink.
    const result = validateOperatorTheme(candidate({ light: { "--background": "#15213a" } }));
    expect(result.ok).toBe(false);
    expect(result.refusals.map((r) => `${r.token}/${r.against}`)).toContain("--foreground/--background");
  });

  it("refuses text on the hover ground under 4.5:1: the pair is part of the body text role", () => {
    const result = validateOperatorTheme(candidate({ light: { "--accent": "#2559c9" } }));
    expect(result.ok).toBe(false);
    expect(result.refusals).toEqual([
      expect.objectContaining({ rule: "text-contrast", token: "--accent-foreground", against: "--accent-soft", mode: "light", floor: 4.5 }),
    ]);
  });

  it("stores a control boundary under the shadcn default and warns about it: only body text refuses", () => {
    // 3:1 was the refusal floor before cinatra#5874. The shadcn default reaches 1.26:1.
    const stored = validateOperatorTheme(candidate({ light: { "--line-control": "#d0d0cc" } }));
    expect(stored.ok).toBe(true);
    expect(stored.warnings).toEqual([]);
    const reading = stored.measurements.find((m) => m.mode === "light" && m.token === "--line-control" && m.against === "--background")!;
    expect(reading.measured).toBeLessThan(3);
    expect(reading.level).toBe("pass");
    // Nearly the page ground: under what the shadcn default reaches.
    const warned = validateOperatorTheme(candidate({ light: { "--line-control": "#ecece6" } }));
    expect(warned.ok).toBe(true);
    expect(warned.refusals).toEqual([]);
    expect(warned.warnings.map((w) => `${w.role} ${w.mode} ${w.token} on ${w.against}`)).toEqual([
      "control-boundary light --line-control on --background",
      "control-boundary light --line-control on --surface",
      "control-boundary light --line-control on --surface-strong",
    ]);
    expect(warned.warnings[0].floor).toBe(FLOOR_ROLES["control-boundary"].warning.light);
    expect(warned.warnings[0].message).toMatch(
      /^--line-control on --background in light reaches 1\.\d\d:1, the shadcn-neutral default reaches 1\.25:1$/,
    );
    const m = warned.measurements.find((x) => x.mode === "light" && x.token === "--line-control" && x.against === "--background")!;
    expect(m).toEqual(expect.objectContaining({ level: "warning", ok: true, affected: true, floor: 1.25, warningFloor: 1.25 }));
  });

  it("warns about a focus ring under the shadcn default on the grounds a control sits on", () => {
    const result = validateOperatorTheme(candidate({ light: { "--ring": "#e3e8ee" } }));
    expect(result.ok).toBe(true);
    expect(result.warnings.length).toBe(3);
    for (const warning of result.warnings) {
      expect(warning.role).toBe("focus-ring");
      expect(warning.against).toMatch(/--background|--surface|--sidebar/);
      expect(warning.floor).toBe(FLOOR_ROLES["focus-ring"].warning.light);
    }
  });

  it("composites a translucent value over its ground before it measures", () => {
    // 40% white over the dark page is the pack's own dark boundary (3.72:1).
    const pass = validateOperatorTheme(candidate({ dark: { "--line-control": "oklch(1 0 0 / 40%)" } }));
    expect(pass.ok).toBe(true);
    expect(pass.warnings).toEqual([]);
    // 10% white is the hairline: under the dark warning floor of the boundary.
    const low = validateOperatorTheme(candidate({ dark: { "--line-control": "oklch(1 0 0 / 10%)" } }));
    expect(low.ok).toBe(true);
    expect(low.warnings.length).toBe(3);
    expect(low.warnings[0].measured).toBeLessThan(FLOOR_ROLES["control-boundary"].warning.dark);
  });

  it("keeps the status colours apart: a warning that drifts onto the red gets a warning", () => {
    const result = validateOperatorTheme(candidate({ light: { "--warning": "#a6384f", "--warning-foreground": "#ffffff" } }));
    expect(result.ok).toBe(true);
    const warning = result.warnings.find((w) => w.role === "status-separation");
    expect(warning).toBeDefined();
    expect(warning!.rule).toBe("status-separation");
    expect(warning!.floor).toBe(FLOOR_ROLES["status-separation"].warning.light);
    expect(warning!.measured).toBeLessThan(warning!.floor);
    expect([warning!.token, warning!.against].sort()).toEqual(["--destructive", "--warning"]);
    expect(warning!.message).toContain("CIEDE2000");
  });

  it("checks both modes together: a dark failure refuses a write whose light half passes", () => {
    const result = validateOperatorTheme(
      candidate({ light: { "--muted-foreground": "#4a5568" }, dark: { "--muted-foreground": "#4a5568" } }),
    );
    expect(result.ok).toBe(false);
    expect(result.refusals.length).toBe(4);
    expect(result.refusals.every((r) => r.mode === "dark" && r.token === "--muted-foreground")).toBe(true);
  });

  it("returns every refusal, not only the first, and the warnings beside them", () => {
    const result = validateOperatorTheme(
      candidate({ light: { "--muted-foreground": "#c0c0c0", "--ring": "#eeeeee", "--not-here": "#000" } }),
    );
    // A shape or key failure stops before the measurement, so here: one key refusal.
    expect(result.refusals).toHaveLength(1);
    const measured = validateOperatorTheme(candidate({ light: { "--muted-foreground": "#c0c0c0", "--ring": "#eeeeee" } }));
    expect(measured.refusals.length).toBeGreaterThan(2);
    expect(new Set(measured.refusals.map((r) => r.token))).toEqual(new Set(["--muted-foreground"]));
    expect(new Set(measured.warnings.map((w) => w.token))).toEqual(new Set(["--ring"]));
  });

  it("measures a value in oklch notation on the pair the diff touches", () => {
    const result = validateOperatorTheme(candidate({ light: { "--primary": "oklch(0.5 0.1 260)", "--primary-foreground": "oklch(1 0 0)" } }));
    expect(result.measurements.some((m) => m.token === "--primary-foreground" && m.affected)).toBe(true);
  });
});

// THE PAIRS EACH SHIPPED PACK HAS UNDER A FLOOR. The design source measures
// every pack on the same pairs and prints these lists ("Where each pack
// sits"); the list here is the same one, pair for pair, since the application
// declares every key the file names. The readings agree to two decimals. The
// default pack is the reference pack of the file and has no pair under a floor.
describe("the retro pack against the floors", () => {
  it("is under no error floor, and under a warning floor on six pairs in dark", () => {
    const { measurements, refusals, warnings } = measureOperatorTheme(emptyOperatorTheme("retro"));
    expect(refusals).toEqual([]);
    expect(warnings).toEqual([]);
    expect(measurements.filter((m) => m.level === "error")).toEqual([]);
    expect(measurements.filter((m) => m.level === "warning").map(line).sort()).toEqual([
      "dark hairline --line on --background 1.23",
      "dark mark --destructive on --background 3.17",
      "dark muted-text --muted-foreground on --surface-strong 6.75",
      "dark status-text --destructive-text on --background 3.17",
      "dark status-text --destructive-text on --destructive-soft 2.30",
      "dark status-text --success on --success-soft 4.90",
    ]);
    // The three dark status inks stay over 4.5:1 (cinatra#5190).
    for (const token of ["--success-foreground", "--warning-foreground", "--info-foreground"]) {
      const m = measurements.find((x) => x.mode === "dark" && x.token === token);
      expect(m, `dark ${token}`).toBeDefined();
      expect(m!.measured, `dark ${token} on ${m!.against}`).toBeGreaterThanOrEqual(4.5);
    }
    expect(measurements.every((m) => !m.affected)).toBe(true);
    expect(measurements.length).toBe(110);
  });

  it("gives an operator who writes a pair the pack has under a warning floor that warning, and stores the value", () => {
    // The pack's own dark hairline, written as an override.
    const result = validateOperatorTheme(candidate({ dark: { "--line": "oklch(1 0 0 / 10%)" } }));
    expect(result.ok).toBe(true);
    expect(result.warnings).toContainEqual(
      expect.objectContaining({ role: "hairline", token: "--line", against: "--background", mode: "dark", floor: 1.25 }),
    );
  });
});

describe("the default pack against the floors (cinatra#5902)", () => {
  it("is under no floor at all: it holds the shadcn neutral values, the reference of the floors file", () => {
    const { measurements, refusals, warnings } = measureOperatorTheme(emptyOperatorTheme("neutral"));
    expect(refusals).toEqual([]);
    expect(warnings).toEqual([]);
    expect(measurements.filter((m) => m.level !== "pass").map(line)).toEqual([]);
    expect(measurements.length).toBe(110);
  });

  it("the light muted ink meets its error floor on every ground; the control boundary is at the shadcn value", () => {
    const { measurements } = measureOperatorTheme(emptyOperatorTheme("neutral"));
    const of = (mode: string, token: string) => measurements.filter((m) => m.mode === mode && m.token === token);
    expect(of("light", "--muted-foreground").length).toBeGreaterThan(0);
    for (const m of of("light", "--muted-foreground")) expect(m.measured, `muted on ${m.against}`).toBeGreaterThanOrEqual(4.5);
    for (const mode of ["light", "dark"]) {
      expect(of(mode, "--line-control").length).toBe(3);
      for (const m of of(mode, "--line-control")) expect(m.level, `${mode} line-control on ${m.against}`).toBe("pass");
    }
  });

  it("measures an override against the pack the set names", () => {
    const override = { light: { "--muted": "#8a8f99" } };
    const onRetro = validateOperatorTheme({ pack: "retro", overrides: override });
    const onNeutral = validateOperatorTheme({ pack: "neutral", overrides: override });
    const reading = (r: typeof onRetro) =>
      r.measurements.find((m) => m.mode === "light" && m.token === "--muted-foreground" && m.against === "--sidebar")?.measured;
    expect(reading(onRetro)).toBeDefined();
    expect(reading(onNeutral)).toBeDefined();
    // The two packs carry different sidebar grounds, so one ink reads differently on each.
    expect(reading(onRetro)).not.toBeCloseTo(reading(onNeutral) as number, 3);
  });
});

// THE PAIRS LEFT OUT BY NAME (cinatra#5874, item 2). The validator leaves out
// a pair that names a key the application does not declare as a token. The
// pack map lists those keys (`contract.notInTheApplication`). Since the token
// source declares the faint ink, the status text keys and the soft grounds, no
// pair of the floors file is left out; a key the file adds later that the
// application does not declare must be on that list.
const NOT_IN_THE_APPLICATION = new Set(
  Object.keys(packMap.contract.notInTheApplication).flatMap((list) => list.split(",").map((key) => key.trim())),
);

describe("the pairs the validator leaves out", () => {
  it("leaves out no pair: only a pair that names a key the application does not declare could be left out", () => {
    const leftOut: string[] = [];
    for (const [name, role] of Object.entries(FLOOR_ROLES)) {
      const measured = new Set(rolePairs(name).map(([ink, ground]) => `${ink.slice(2)} ${ground.slice(2)}`));
      for (const [ink, ground] of role.pairs) {
        if (measured.has(`${ink} ${ground}`)) continue;
        leftOut.push(`${name} ${ink} on ${ground}`);
        expect(
          NOT_IN_THE_APPLICATION.has(ink) || NOT_IN_THE_APPLICATION.has(ground),
          `${name}: ${ink} on ${ground} is left out, but the pack map does not list its keys as keys the application does not declare`,
        ).toBe(true);
      }
    }
    expect(leftOut).toEqual([]);
  });

  it("no key that the pack map lists as not declared is a token of the application", () => {
    const declared = [...NOT_IN_THE_APPLICATION].filter((key) => RAW_TOKEN_NAMES.has(`--${key}`));
    expect(declared, "the token source declares these keys: remove them from the list, and the validator measures their pairs").toEqual([]);
  });
});

// THE RECORDED PAIR OF THE DEFAULT PACK. The ink of the stock avatar fallback,
// `muted-foreground` on the grey accent ground `muted`, reads 4.34:1 in light
// mode and 5.83:1 in dark mode. The light reading is under 4.5:1; the owners
// decided to keep it (2026-12-18). It is a recorded value, not a floor: no
// role with an error floor lists the pair, so it never refuses a write.
describe("the recorded pair of the default pack: muted-foreground on muted", () => {
  const RECORDED = { light: 4.34, dark: 5.83 } as const;

  it("is in no role with an error floor", () => {
    for (const [name, role] of Object.entries(FLOOR_ROLES)) {
      if (role.error === null) continue;
      const listed = role.pairs.some(([ink, ground]) => ink === "muted-foreground" && ground === "muted");
      expect(listed, `${name} would refuse the recorded pair under ${role.error}:1`).toBe(false);
    }
  });

  it("reads 4.34:1 in light mode and 5.83:1 in dark mode", () => {
    for (const mode of ["light", "dark"] as const) {
      const values = packValues("neutral", mode);
      const ink = resolveTokenValue(values, "--muted-foreground");
      const ground = resolveTokenValue(values, "--muted");
      expect(ink, `${mode} --muted-foreground`).not.toBeNull();
      expect(ground, `${mode} --muted`).not.toBeNull();
      expect(contrastAgainst(ink as string, ground as string), mode).toBeCloseTo(RECORDED[mode], 2);
    }
    expect(RECORDED.light).toBeLessThan(TEXT_CONTRAST_FLOOR);
  });

  it("stores the pack's own grey ground, written as an override, with no refusal and no warning", () => {
    const light = resolveTokenValue(packValues("neutral", "light"), "--muted") as string;
    const dark = resolveTokenValue(packValues("neutral", "dark"), "--muted") as string;
    const result = validateOperatorTheme({ pack: "neutral", overrides: { light: { "--muted": light }, dark: { "--muted": dark } } });
    expect(result.refusals).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.ok).toBe(true);
  });
});

describe("expert mode", () => {
  it("admits the shadow tokens that standard mode refuses", () => {
    const standard = validateOperatorTheme(candidate({ shared: { "--cinatra-shadow-soft": "0 1px 2px rgba(0, 0, 0, 0.2)" } }));
    expect(standard.ok).toBe(false);
    expect(standard.refusals[0].rule).toBe("expert-only");
    const expert = validateOperatorTheme(candidate({ shared: { "--cinatra-shadow-soft": "0 1px 2px rgba(0, 0, 0, 0.2)" } }), { expert: true });
    expect(expert.ok).toBe(true);
  });

  it("never skips a floor: the same failing ink is refused in expert mode", () => {
    const result = validateOperatorTheme(candidate({ light: { "--muted-foreground": "#9aa3b2" } }), { expert: true });
    expect(result.ok).toBe(false);
    expect(result.refusals[0].rule).toBe("text-contrast");
  });

  it("refuses a shadow that references a resource", () => {
    const result = validateOperatorTheme(candidate({ shared: { "--cinatra-shadow-soft": "url(x)" } }), { expert: true });
    expect(result.ok).toBe(false);
    expect(result.refusals[0].rule).toBe("bad-value");
  });
});

describe("the branding slot", () => {
  it("accepts a name and https or root-relative URLs", () => {
    const result = validateOperatorTheme(
      candidate({}, { name: "Nordlicht Workspace", markUrl: "https://cdn.example.test/mark.svg", wordmarkUrl: "/branding/wordmark.svg" }),
    );
    expect(result.ok).toBe(true);
    expect(result.value?.branding).toEqual({
      name: "Nordlicht Workspace",
      markUrl: "https://cdn.example.test/mark.svg",
      wordmarkUrl: "/branding/wordmark.svg",
    });
  });

  it("drops empty fields instead of storing them", () => {
    const result = validateOperatorTheme(candidate({}, { name: "  ", markUrl: "" }));
    expect(result.ok).toBe(true);
    expect(result.value?.branding).toEqual({});
  });

  it("refuses a name that carries Cinatra, the trademark rule of the slot", () => {
    const result = validateOperatorTheme(candidate({}, { name: "Cinatra Pro" }));
    expect(result.ok).toBe(false);
    expect(result.refusals[0]).toEqual(expect.objectContaining({ rule: "branding", token: "name" }));
  });

  it("refuses a URL the slot cannot load safely", () => {
    for (const bad of ["javascript:alert(1)", "http://insecure.example.test/x.png", "data:image/svg+xml;base64,AAAA", "//cdn.example.test/x.svg", "mark.svg", "https://a.test/x.svg\" onerror=\"x"]) {
      const result = validateOperatorTheme(candidate({}, { markUrl: bad }));
      expect(result.ok, bad).toBe(false);
      expect(result.refusals[0].rule, bad).toBe("branding");
    }
  });

  it("refuses a name with angle brackets or over 80 characters", () => {
    expect(validateOperatorTheme(candidate({}, { name: "<b>x</b>" })).ok).toBe(false);
    expect(validateOperatorTheme(candidate({}, { name: "x".repeat(81) })).ok).toBe(false);
  });

  it("accepts a favicon, a dark mark and a dark wordmark under the URL rules of the mark", () => {
    const result = validateOperatorTheme(
      candidate(
        {},
        {
          faviconUrl: "/branding/favicon.svg",
          darkMarkUrl: "https://cdn.example.test/mark-dark.svg",
          darkWordmarkUrl: " https://cdn.example.test/wordmark-dark.svg ",
        },
      ),
    );
    expect(result.ok).toBe(true);
    expect(result.value?.branding).toEqual({
      faviconUrl: "/branding/favicon.svg",
      darkMarkUrl: "https://cdn.example.test/mark-dark.svg",
      darkWordmarkUrl: "https://cdn.example.test/wordmark-dark.svg",
    });
  });

  it("drops an empty favicon or dark logo instead of storing it", () => {
    const result = validateOperatorTheme(candidate({}, { faviconUrl: "", darkMarkUrl: "  ", darkWordmarkUrl: null }));
    expect(result.ok).toBe(true);
    expect(result.value?.branding).toEqual({});
  });

  it("refuses a favicon or a dark logo the slot cannot load safely, with the field in the message", () => {
    const bad = ["javascript:alert(1)", "http://insecure.example.test/x.png", "data:image/png;base64,AAAA", "//cdn.example.test/x.svg", "x.ico", `https://a.test/${"x".repeat(2048)}`];
    for (const field of ["faviconUrl", "darkMarkUrl", "darkWordmarkUrl"]) {
      for (const value of bad) {
        const result = validateOperatorTheme(candidate({}, { [field]: value }));
        expect(result.ok, `${field}: ${value}`).toBe(false);
        expect(result.refusals[0], `${field}: ${value}`).toEqual(
          expect.objectContaining({ rule: "branding", token: field, message: expect.stringContaining(`branding.${field}`) }),
        );
      }
    }
  });

  it("returns a refusal for each bad branding URL, not only the first", () => {
    const result = validateOperatorTheme(candidate({}, { faviconUrl: "http://a.test/f.ico", darkMarkUrl: 3 }));
    expect(result.ok).toBe(false);
    expect(result.refusals.map((r) => r.token).sort()).toEqual(["darkMarkUrl", "faviconUrl"]);
    expect(result.refusals.find((r) => r.token === "darkMarkUrl")?.message).toBe("branding.darkMarkUrl must be a string");
    expect(result.refusals.find((r) => r.token === "faviconUrl")?.message).toBe("branding.faviconUrl must be https or a path on this instance");
  });
});

describe("the shape", () => {
  it("refuses a non-object set, an unknown pack and a non-string value", () => {
    expect(validateOperatorTheme(null).refusals[0].rule).toBe("shape");
    expect(validateOperatorTheme(candidate({})).ok).toBe(true);
    // Two packs ship (cinatra#4728): neutral and retro. Any other name is refused.
    expect(validateOperatorTheme({ pack: "neutral" }).ok).toBe(true);
    expect(validateOperatorTheme({ pack: "sepia" }).refusals[0]).toEqual(
      expect.objectContaining({ rule: "shape", token: "pack", message: "pack must be one of: neutral, retro" }),
    );
    expect(validateOperatorTheme({ overrides: { light: { "--accent": 1 } } }).refusals[0].rule).toBe("shape");
    expect(validateOperatorTheme({ overrides: { light: [] } }).refusals[0].rule).toBe("shape");
  });

  it("trims values and accepts a set with no overrides at all", () => {
    const result = validateOperatorTheme({ overrides: { shared: { "--radius": " 12px " } } });
    expect(result.ok).toBe(true);
    expect(result.value?.overrides.shared["--radius"]).toBe("12px");
    expect(validateOperatorTheme({}).ok).toBe(true);
  });
});

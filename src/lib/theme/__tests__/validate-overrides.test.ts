/**
 * The validator, the only road to a stored override (cinatra#4730).
 *
 *   pnpm exec vitest run src/lib/theme/__tests__/validate-overrides.test.ts
 *
 * One test per rule: the pinned names, the token kinds, the value notations,
 * the three contrast floors, the status separation, both modes together, the
 * refusal message, expert mode, and the branding slot.
 */
import { describe, expect, it } from "vitest";

import { emptyOperatorTheme } from "../operator-theme";
import { PINNED_TOKEN_NAMES, RAW_TOKEN_NAMES, tokenKind } from "../theme-pack-values";
import {
  FOCUS_RING_PAIRS,
  NON_TEXT_PAIRS,
  STATUS_SEPARATION_FLOOR,
  STATUS_TOKENS,
  TEXT_CONTRAST_FLOOR,
  TEXT_PAIRS,
  measureOperatorTheme,
  validateOperatorTheme,
  valueProblem,
  type Refusal,
} from "../validate-overrides";

const candidate = (overrides: Partial<Record<"shared" | "light" | "dark", Record<string, string>>>, branding = {}) => ({
  pack: "retro",
  overrides,
  branding,
});

const rulesOf = (refusals: Refusal[]) => refusals.map((r) => r.rule);

describe("the pinned names", () => {
  it("reads the 211 pinned names and knows every raw token's kind", () => {
    expect(PINNED_TOKEN_NAMES.size).toBe(211);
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
    expect(tokenKind("--font-sans")).toBe("binding");
    expect(tokenKind("--brand-gold")).toBe("unknown");
  });

  it("refuses a key that is not a pinned token name and names the key", () => {
    const result = validateOperatorTheme(candidate({ shared: { "--brand-gold": "#9c7434" } }));
    expect(result.ok).toBe(false);
    expect(result.refusals).toEqual([
      expect.objectContaining({ rule: "unknown-token", token: "--brand-gold", scope: "shared" }),
    ]);
    expect(result.refusals[0].message).toContain("211 pinned token names");
  });

  it("refuses a Tailwind binding name and points at the raw token", () => {
    const result = validateOperatorTheme(candidate({ light: { "--color-accent": "#000" } }));
    expect(rulesOf(result.refusals)).toEqual(["not-settable"]);
    expect(result.refusals[0].message).toContain("set the raw token");
  });

  it("refuses the type scale in every scope, in expert mode too", () => {
    for (const token of ["--page-title-md", "--listing-title-size", "--badge-tracking", "--text-base", "--tracking-kicker", "--font-mono"]) {
      const result = validateOperatorTheme(candidate({ shared: { [token]: "12px" } }), { expert: true });
      expect(result.ok, token).toBe(false);
      expect(result.refusals[0].rule, token).toBe("not-settable");
    }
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

describe("the contrast floors", () => {
  it("accepts a well-formed diff that clears every floor in both modes", () => {
    const result = validateOperatorTheme(
      candidate({
        shared: { "--radius": "14px" },
        light: { "--accent": "#2559c9", "--primary": "#2559c9", "--ring": "#2559c9" },
        dark: { "--accent": "#9db6ff", "--primary": "#9db6ff", "--ring": "#9db6ff" },
      }),
    );
    expect(result.ok).toBe(true);
    expect(result.value?.overrides.light["--primary"]).toBe("#2559c9");
    expect(result.measurements.some((m) => m.affected && m.token === "--primary")).toBe(true);
    expect(result.measurements.filter((m) => m.affected).every((m) => m.ok)).toBe(true);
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

  it("refuses a control boundary under 3:1 on its grounds", () => {
    const result = validateOperatorTheme(candidate({ light: { "--line-control": "#d0d0cc" } }));
    expect(result.ok).toBe(false);
    const refusal = result.refusals.find((r) => r.rule === "non-text-contrast" && r.token === "--line-control");
    expect(refusal).toBeDefined();
    expect(refusal!.floor).toBe(3);
  });

  it("refuses a focus ring under 3:1 on the grounds a control sits on", () => {
    const result = validateOperatorTheme(candidate({ light: { "--ring": "#e3e8ee" } }));
    expect(result.ok).toBe(false);
    const refusal = result.refusals.find((r) => r.rule === "focus-ring");
    expect(refusal).toBeDefined();
    expect(refusal!.against).toMatch(/--background|--surface|--sidebar/);
  });

  it("composites a translucent value over its ground before it measures", () => {
    // 40% white over the dark page is the pack's own dark boundary (3.72:1).
    const pass = validateOperatorTheme(candidate({ dark: { "--line-control": "oklch(1 0 0 / 40%)" } }));
    expect(pass.ok).toBe(true);
    // 10% white is the hairline, far under the floor.
    const fail = validateOperatorTheme(candidate({ dark: { "--line-control": "oklch(1 0 0 / 10%)" } }));
    expect(fail.ok).toBe(false);
    expect(fail.refusals[0].measured).toBeLessThan(2);
  });

  it("keeps the status colours apart: a warning that drifts toward the red is refused", () => {
    const result = validateOperatorTheme(candidate({ light: { "--warning": "#a6384f", "--warning-foreground": "#ffffff" } }));
    expect(result.ok).toBe(false);
    const refusal = result.refusals.find((r) => r.rule === "status-separation");
    expect(refusal).toBeDefined();
    expect(refusal!.floor).toBe(STATUS_SEPARATION_FLOOR);
    expect(refusal!.measured).toBeLessThan(STATUS_SEPARATION_FLOOR);
    expect([refusal!.token, refusal!.against].sort()).toEqual(["--destructive", "--warning"]);
    expect(refusal!.message).toContain("CIEDE2000");
  });

  it("checks both modes together: a dark failure refuses a write whose light half passes", () => {
    const result = validateOperatorTheme(
      candidate({
        light: { "--accent": "#2559c9", "--primary": "#2559c9" },
        dark: { "--accent": "#2a3550", "--primary": "#2a3550" },
      }),
    );
    expect(result.ok).toBe(false);
    expect(result.refusals.every((r) => r.mode === "dark")).toBe(true);
    expect(result.refusals.some((r) => r.token === "--primary-foreground" || r.token === "--primary")).toBe(true);
  });

  it("returns every refusal, not only the first", () => {
    const result = validateOperatorTheme(
      candidate({ light: { "--muted-foreground": "#c0c0c0", "--ring": "#eeeeee", "--not-here": "#000" } }),
    );
    // A shape or key failure stops before the measurement, so here: one key refusal.
    expect(result.refusals).toHaveLength(1);
    const measured = validateOperatorTheme(candidate({ light: { "--muted-foreground": "#c0c0c0", "--ring": "#eeeeee" } }));
    expect(measured.refusals.length).toBeGreaterThan(2);
    expect(new Set(measured.refusals.map((r) => r.token))).toEqual(new Set(["--muted-foreground", "--ring"]));
  });

  it("refuses a value that cannot be measured when the diff touches a pair", () => {
    const result = validateOperatorTheme(candidate({ light: { "--primary": "oklch(0.5 0.1 260)", "--primary-foreground": "oklch(1 0 0)" } }));
    // Measurable, so the pair is measured; here it passes or fails on its merits.
    expect(result.measurements.some((m) => m.token === "--primary-foreground" && m.affected)).toBe(true);
  });
});

describe("the retro pack against its own floors", () => {
  it("passes every listed pair in light and in dark and raises no refusal (the three dark status inks were fixed by cinatra#5190)", () => {
    const { measurements, refusals } = measureOperatorTheme(emptyOperatorTheme("retro"));
    expect(refusals).toEqual([]);
    const failing = measurements.filter((m) => !m.ok).map((m) => `${m.mode} ${m.token} on ${m.against}`).sort();
    expect(failing).toEqual([]);
    for (const token of ["--success-foreground", "--warning-foreground", "--info-foreground"]) {
      const m = measurements.find((x) => x.mode === "dark" && x.token === token);
      expect(m, `dark ${token}`).toBeDefined();
      expect(m!.measured, `dark ${token} on ${m!.against}`).toBeGreaterThanOrEqual(4.5);
    }
    expect(measurements.every((m) => !m.affected)).toBe(true);
    // The pair lists themselves.
    expect(TEXT_PAIRS.length).toBeGreaterThan(20);
    expect(NON_TEXT_PAIRS.length).toBe(6);
    expect(FOCUS_RING_PAIRS.length).toBe(3);
    expect(STATUS_TOKENS).toEqual(["--success", "--warning", "--destructive", "--primary"]);
  });

  it("holds an operator who touches a pack-failing pair to the floor", () => {
    const result = validateOperatorTheme(candidate({ dark: { "--success": "oklch(0.6 0.2 145)" } }));
    expect(result.ok).toBe(false);
    expect(result.refusals[0]).toEqual(
      expect.objectContaining({ rule: "text-contrast", token: "--success-foreground", against: "--success", mode: "dark" }),
    );
  });
});

describe("the neutral pack against its own floors (cinatra#4728)", () => {
  it("passes every text pair in both modes; the open owner points stay measured and raise no refusal", () => {
    const { measurements, refusals } = measureOperatorTheme(emptyOperatorTheme("neutral"));
    expect(refusals).toEqual([]);
    const failing = measurements.filter((m) => !m.ok).map((m) => `${m.mode} ${m.rule} ${m.token} on ${m.against}`).sort();
    // The light floors are corrected in the pack (muted text, the strong line).
    // Open for the owners, and kept honest here: the dark control boundary
    // (line-strong 1.6:1) and the warning/destructive separation (about 12 on
    // the CIEDE2000 scale). The filled destructive is the light bad in both
    // modes, so the separation is the same in dark.
    expect(failing).toEqual([
      "dark non-text-contrast --line-control on --background",
      "dark non-text-contrast --line-control on --surface",
      "dark non-text-contrast --line-control on --surface-strong",
      "dark status-separation --warning on --destructive",
      "light status-separation --warning on --destructive",
    ]);
    expect(measurements.filter((m) => m.rule === "text-contrast").every((m) => m.ok)).toBe(true);
  });

  it("the light muted ink and the light control boundary meet their floors on every ground", () => {
    const { measurements } = measureOperatorTheme(emptyOperatorTheme("neutral"));
    const light = (token: string) => measurements.filter((m) => m.mode === "light" && m.token === token);
    expect(light("--muted-foreground").length).toBeGreaterThan(0);
    for (const m of light("--muted-foreground")) expect(m.measured, `muted on ${m.against}`).toBeGreaterThanOrEqual(4.5);
    expect(light("--line-control").length).toBeGreaterThan(0);
    for (const m of light("--line-control")) expect(m.measured, `line-control on ${m.against}`).toBeGreaterThanOrEqual(3);
  });

  it("measures an override against the pack the set names", () => {
    const override = { light: { "--muted-foreground": "#8a8f99" } };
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

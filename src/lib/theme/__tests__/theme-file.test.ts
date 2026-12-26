/**
 * Import and export of the operator layer as JSON (cinatra#4731).
 *
 *   pnpm exec vitest run src/lib/theme/__tests__/theme-file.test.ts
 *
 * The file module only parses; the checks are the validator's. So every test
 * that asks "does this file pass" runs the parsed candidate through
 * `validateOperatorTheme`, the function the preview road and the save road call.
 */
import { describe, expect, it } from "vitest";

import { derivePalette } from "../derive-palette";
import { TOKEN_NAMES_VERSION, emptyOperatorTheme, type OperatorThemeSet } from "../operator-theme";
import {
  THEME_FILE_MAX_BYTES,
  importOutcome,
  parseThemeFile,
  serializeThemeFile,
  themeFileOf,
} from "../theme-file";
import { validateOperatorTheme } from "../validate-overrides";

const branded = (): OperatorThemeSet => {
  const derived = derivePalette({ accent: "#2559c9", radiusStep: 4 }, "retro");
  return { ...derived.set, branding: { name: "Nordlicht Workspace", markUrl: "https://cdn.example.com/mark.svg" } };
};

function parsed(text: string): Record<string, unknown> {
  const result = parseThemeFile(text);
  if (!result.ok) throw new Error(result.message);
  return result.candidate;
}

describe("export", () => {
  it("writes the stored record's shape: pack, overrides per scope, branding and the token-names version", () => {
    const file = themeFileOf(branded());
    expect(Object.keys(file).sort()).toEqual(["branding", "overrides", "pack", "tokenNames"]);
    expect(Object.keys(file.overrides).sort()).toEqual(["dark", "light", "shared"]);
    expect(file.pack).toBe("retro");
    expect(file.tokenNames).toBe(TOKEN_NAMES_VERSION);
    expect(file.branding).toEqual({ name: "Nordlicht Workspace", markUrl: "https://cdn.example.com/mark.svg" });
  });

  it("carries the favicon and the dark logos, and drops the ones that are empty", () => {
    const set: OperatorThemeSet = {
      ...emptyOperatorTheme("retro"),
      branding: { faviconUrl: "/favicon.svg", darkMarkUrl: "https://cdn.example.com/mark-dark.svg", darkWordmarkUrl: "" },
    };
    expect(themeFileOf(set).branding).toEqual({ faviconUrl: "/favicon.svg", darkMarkUrl: "https://cdn.example.com/mark-dark.svg" });
  });

  it("sorts the tokens of each scope and drops empty branding fields, so two exports of one set are equal", () => {
    const set: OperatorThemeSet = {
      ...emptyOperatorTheme("retro"),
      overrides: { shared: { "--radius": "1rem", "--r-card": "14px" }, light: {}, dark: {} },
      branding: { name: "", markUrl: undefined },
    };
    const file = themeFileOf(set);
    expect(Object.keys(file.overrides.shared)).toEqual(["--r-card", "--radius"]);
    expect(file.branding).toEqual({});
    expect(serializeThemeFile(set)).toBe(serializeThemeFile({ ...set, overrides: { ...set.overrides } }));
    expect(serializeThemeFile(set).endsWith("}\n")).toBe(true);
  });

  it("round-trips: an exported passing set imports and passes the validator unchanged", () => {
    const set = branded();
    const result = validateOperatorTheme(parsed(serializeThemeFile(set)));
    expect(result.ok).toBe(true);
    expect(result.value).toEqual(set);
  });

  it("round-trips the empty set of a fresh install", () => {
    const set = emptyOperatorTheme();
    const result = validateOperatorTheme(parsed(serializeThemeFile(set)));
    expect(result.ok).toBe(true);
    expect(result.value).toEqual(set);
  });
});

describe("import: parsing", () => {
  it("refuses text that is not JSON", () => {
    expect(parseThemeFile("{ pack: retro")).toEqual({ ok: false, message: "The file is not valid JSON." });
  });

  it("refuses JSON that is not one object", () => {
    for (const text of ["[]", "null", "42", '"retro"']) {
      const result = parseThemeFile(text);
      expect(result.ok, text).toBe(false);
    }
  });

  it("refuses a file above the size limit before it parses it", () => {
    const text = `{"pack":"retro","pad":"${"x".repeat(THEME_FILE_MAX_BYTES)}"}`;
    const result = parseThemeFile(text);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toMatch(/larger than/);
  });

  it("refuses a token-names version that is not a whole number, or newer than the instance knows", () => {
    for (const tokenNames of ["5", 0, 1.5, -1]) {
      expect(parseThemeFile(JSON.stringify({ tokenNames })).ok, String(tokenNames)).toBe(false);
    }
    const newer = parseThemeFile(JSON.stringify({ tokenNames: TOKEN_NAMES_VERSION + 1 }));
    expect(newer.ok).toBe(false);
    if (!newer.ok) expect(newer.message).toMatch(/Update the instance first/);
  });

  it("moves a file in older token names to the current names, as the store does", () => {
    const candidate = parsed(
      JSON.stringify({ pack: "retro", tokenNames: 2, overrides: { shared: {}, light: { "--accent": "#2559c9" }, dark: {} }, branding: {} }),
    );
    expect(candidate).not.toHaveProperty("tokenNames");
    expect((candidate.overrides as OperatorThemeSet["overrides"]).light).toEqual({ "--primary": "#2559c9" });
  });

  it("reads a file with no version in the current names: nothing moves", () => {
    const candidate = parsed(JSON.stringify({ pack: "retro", overrides: { light: { "--accent": "#f0f0f0" } } }));
    expect(candidate.overrides).toEqual({ light: { "--accent": "#f0f0f0" } });
  });
});

describe("import: the validator decides", () => {
  it("refuses a file whose text ink is under the floor, and the refusal names the pair", () => {
    const text = JSON.stringify({ pack: "retro", overrides: { shared: {}, light: { "--muted-foreground": "#9aa3b2" }, dark: {} }, branding: {} });
    const result = validateOperatorTheme(parsed(text));
    expect(result.ok).toBe(false);
    expect(result.refusals.some((r) => r.token === "--muted-foreground" && r.rule === "text-contrast")).toBe(true);
  });

  it("refuses the same failing file in expert mode: an import never skips a floor", () => {
    const text = JSON.stringify({ pack: "retro", overrides: { light: { "--muted-foreground": "#9aa3b2" } } });
    expect(validateOperatorTheme(parsed(text), { expert: true }).ok).toBe(false);
  });

  it("refuses an unknown token and a value that is not CSS", () => {
    const text = JSON.stringify({ pack: "retro", overrides: { shared: { "--not-a-token": "#000000", "--radius": "url(x)" } } });
    const result = validateOperatorTheme(parsed(text));
    expect(result.ok).toBe(false);
    expect(result.refusals.map((r) => r.rule).sort()).toEqual(["bad-value", "unknown-token"]);
  });
});

describe("importOutcome", () => {
  it("hands the checked set to the draft when the preview road passes it", () => {
    const set = branded();
    expect(importOutcome({ ok: true, set, refusals: [] })).toEqual({ ok: true, set });
  });

  it("returns every refusal message when the preview road refuses the file", () => {
    const text = JSON.stringify({ pack: "retro", overrides: { light: { "--muted-foreground": "#9aa3b2" } } });
    const checked = validateOperatorTheme(parsed(text));
    const outcome = importOutcome({ ok: checked.ok, set: checked.value, refusals: checked.refusals });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.messages).toEqual(checked.refusals.map((r) => r.message));
      expect(outcome.messages.length).toBeGreaterThan(0);
    }
  });

  it("never passes a set that carries refusals, and says why when the road gave no message", () => {
    expect(importOutcome({ ok: false, set: null, refusals: [] })).toEqual({ ok: false, messages: ["The file did not pass the checks."] });
  });
});

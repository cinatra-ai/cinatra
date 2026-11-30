// @vitest-environment jsdom
//
// Mode and theme are two axes (cinatra#4727, epic #4725).
//
// The root carries `data-mode="light|dark"`, written by next-themes from the
// stored preference, and `data-theme="<pack>"`, set by the layout. A stored
// `cinatra` (the old name for light) reads as light; `light`, `dark` and
// `system` stay, and `system` follows the OS. The legacy classes `.cinatra` /
// `.dark` stay on the root in step with the mode until #4728.
//
// The provider under test is the real next-themes with the exact props the
// application passes. jsdom does not run inline scripts, so the two inline
// scripts the application ships are executed here by hand against the same
// document, which is the road the browser takes before hydration.
import { readFileSync } from "node:fs";
import path from "node:path";
import { useEffect } from "react";
import { ThemeProvider, useTheme } from "next-themes";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LegacyModeClasses } from "../../components/legacy-mode-classes";
import {
  CURRENT_THEME_PACK,
  LEGACY_MODE_CLASS,
  LEGACY_MODE_CLASS_SYNC_SCRIPT,
  MODE_STORAGE_KEY,
  MODE_THEME_PROVIDER_PROPS,
  STORED_MODE_MIGRATION_SCRIPT,
  applyLegacyModeClasses,
  migrateStoredModePreference,
} from "../../lib/mode";
import { themePackOf } from "../../lib/theme/render-operator-theme";

const ROOT = path.resolve(__dirname, "../../..");
const root = () => document.documentElement;

/** A Web Storage the test owns: Node's own global `localStorage` has no file behind it here. */
function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => [...map.keys()][index] ?? null,
    removeItem: (key: string) => void map.delete(key),
    setItem: (key: string, value: string) => void map.set(key, String(value)),
  } as Storage;
}
let storage: Storage;

/** Run an inline script the way the browser does: as a classic script against the document. */
function runInlineScript(source: string): void {
  new Function(source)();
}

function stubOs(dark: boolean): void {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: dark && query.includes("dark"),
    media: query,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
  }));
}

/** The provider's setter, captured by the probe so a test can press the switch. */
let setStoredTheme: ((theme: string) => void) | null = null;

/** The sdk-ui hook, loaded inside a test: without the `use-mode` entry the
 *  test fails by an assertion that names the entry, not the file at load. */
let useModeHook: (() => string) | null = null;
async function loadUseMode(): Promise<void> {
  let loaded: unknown = null;
  let reason = "";
  try {
    loaded = (await import("@cinatra-ai/sdk-ui/use-mode")).useMode;
  } catch (err) {
    reason = ` (${String(err)})`;
  }
  expect(typeof loaded, `@cinatra-ai/sdk-ui/use-mode exports useMode${reason}`).toBe("function");
  useModeHook = loaded as () => string;
}

function Probe() {
  const mode = useModeHook!();
  const { setTheme } = useTheme();
  useEffect(() => {
    setStoredTheme = setTheme;
  }, [setTheme]);
  return <output data-testid="mode">{mode}</output>;
}

/** Boot the application's mode road: the stored preference, the head script, the provider. */
async function boot(stored: string | null, { osDark = false } = {}) {
  await loadUseMode();
  if (stored !== null) storage.setItem(MODE_STORAGE_KEY, stored);
  stubOs(osDark);
  runInlineScript(STORED_MODE_MIGRATION_SCRIPT);
  const view = render(
    <ThemeProvider {...MODE_THEME_PROVIDER_PROPS} disableTransitionOnChange>
      <LegacyModeClasses />
      <Probe />
    </ThemeProvider>,
  );
  // The provider writes the root in an effect; the class sync follows the
  // root through a MutationObserver one microtask later.
  await settle();
  return view;
}

async function settle(): Promise<void> {
  for (let i = 0; i < 3; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function resetRoot(): void {
  root().removeAttribute("data-mode");
  root().removeAttribute("data-theme");
  root().className = "";
  root().style.colorScheme = "";
}

beforeEach(() => {
  storage = memoryStorage();
  vi.stubGlobal("localStorage", storage);
  resetRoot();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  resetRoot();
});

describe("the provider props", () => {
  it("make next-themes own the mode axis only", () => {
    expect(MODE_THEME_PROVIDER_PROPS.attribute).toBe("data-mode");
    expect([...MODE_THEME_PROVIDER_PROPS.themes]).toEqual(["light", "dark"]);
    expect(MODE_THEME_PROVIDER_PROPS.enableSystem).toBe(true);
    expect(MODE_THEME_PROVIDER_PROPS.defaultTheme).toBe("light");
    // The storage key stays, so a person's stored preference survives.
    expect(MODE_THEME_PROVIDER_PROPS.storageKey).toBe("theme");
  });

  it("are the props the application passes, and the legacy sync sits inside the provider", () => {
    const src = readFileSync(path.join(ROOT, "src/app/providers.tsx"), "utf8");
    expect(src).toMatch(/<ThemeProvider \{\.\.\.MODE_THEME_PROVIDER_PROPS\}/);
    expect(src).toContain("<LegacyModeClasses />");
    expect(src).not.toMatch(/attribute="class"/);
    expect(src).not.toMatch(/"cinatra"/);
  });
});

describe("the stored preference, one test per value", () => {
  it("`cinatra` reads as light", async () => {
    const { getByTestId } = await boot("cinatra");
    expect(storage.getItem(MODE_STORAGE_KEY)).toBe("light");
    expect(root().getAttribute("data-mode")).toBe("light");
    expect(getByTestId("mode").textContent).toBe("light");
  });

  it("`light` stays light", async () => {
    const { getByTestId } = await boot("light", { osDark: true });
    expect(storage.getItem(MODE_STORAGE_KEY)).toBe("light");
    expect(root().getAttribute("data-mode")).toBe("light");
    expect(getByTestId("mode").textContent).toBe("light");
  });

  it("`dark` stays dark", async () => {
    const { getByTestId } = await boot("dark");
    expect(storage.getItem(MODE_STORAGE_KEY)).toBe("dark");
    expect(root().getAttribute("data-mode")).toBe("dark");
    expect(getByTestId("mode").textContent).toBe("dark");
  });

  it("`system` follows the OS: a dark OS gives dark", async () => {
    const { getByTestId } = await boot("system", { osDark: true });
    expect(storage.getItem(MODE_STORAGE_KEY)).toBe("system");
    expect(root().getAttribute("data-mode")).toBe("dark");
    expect(getByTestId("mode").textContent).toBe("dark");
  });

  it("`system` follows the OS: a light OS gives light", async () => {
    const { getByTestId } = await boot("system", { osDark: false });
    expect(storage.getItem(MODE_STORAGE_KEY)).toBe("system");
    expect(root().getAttribute("data-mode")).toBe("light");
    expect(getByTestId("mode").textContent).toBe("light");
  });

  it("no stored preference opens light, whatever the OS", async () => {
    const { getByTestId } = await boot(null, { osDark: true });
    expect(root().getAttribute("data-mode")).toBe("light");
    expect(getByTestId("mode").textContent).toBe("light");
  });

  it("the pure migration maps only `cinatra`", () => {
    expect(migrateStoredModePreference("cinatra")).toBe("light");
    expect(migrateStoredModePreference("light")).toBe("light");
    expect(migrateStoredModePreference("dark")).toBe("dark");
    expect(migrateStoredModePreference("system")).toBe("system");
    expect(migrateStoredModePreference(null)).toBeNull();
  });
});

describe("the root carries both attributes", () => {
  it("`data-mode` from the provider and `data-theme` from the layout, the pack being `retro`", async () => {
    expect(CURRENT_THEME_PACK).toBe("retro");
    const layout = readFileSync(path.join(ROOT, "src/app/layout.tsx"), "utf8");
    // Since #4730 the layout reads the pack from the instance's stored set and
    // falls back to the constant: `themePackOf(null)` is `CURRENT_THEME_PACK`.
    expect(layout).toMatch(/<html[\s\S]*?data-theme=\{themePackOf\(operatorTheme\)\}[\s\S]*?>/);
    expect(themePackOf(null)).toBe(CURRENT_THEME_PACK);
    expect(layout).toContain("STORED_MODE_MIGRATION_SCRIPT");
    await boot("dark");
    expect(root().getAttribute("data-mode")).toBe("dark");
    // The provider never touches the pack attribute.
    root().setAttribute("data-theme", CURRENT_THEME_PACK);
    await settle();
    expect(root().getAttribute("data-theme")).toBe("retro");
    expect(root().getAttribute("data-mode")).toBe("dark");
  });
});

describe("the legacy classes stay in step with the mode (until #4728)", () => {
  it("the inline script paints the class from the root's data-mode before hydration", () => {
    root().setAttribute("data-mode", "dark");
    runInlineScript(LEGACY_MODE_CLASS_SYNC_SCRIPT);
    expect(root().classList.contains("dark")).toBe(true);
    expect(root().classList.contains("cinatra")).toBe(false);
    root().setAttribute("data-mode", "light");
    runInlineScript(LEGACY_MODE_CLASS_SYNC_SCRIPT);
    expect(root().classList.contains("cinatra")).toBe(true);
    expect(root().classList.contains("dark")).toBe(false);
  });

  it("the script and the effect apply the same rule", () => {
    const probe = document.createElement("div");
    applyLegacyModeClasses(probe, "dark");
    expect([...probe.classList]).toEqual([LEGACY_MODE_CLASS.dark]);
    applyLegacyModeClasses(probe, "light");
    expect([...probe.classList]).toEqual([LEGACY_MODE_CLASS.light]);
    expect(LEGACY_MODE_CLASS).toEqual({ light: "cinatra", dark: "dark" });
  });

  it("after hydration the effect follows the provider: light opens as `.cinatra`, dark as `.dark`", async () => {
    await boot("cinatra");
    expect(root().classList.contains("cinatra")).toBe(true);
    expect(root().classList.contains("dark")).toBe(false);
    cleanup();
    resetRoot();
    await boot("dark");
    expect(root().classList.contains("dark")).toBe(true);
    expect(root().classList.contains("cinatra")).toBe(false);
  });

  it("a switch repaints the attribute, the class and the hook together", async () => {
    const { getByTestId } = await boot("light");
    await act(async () => {
      setStoredTheme?.("dark");
    });
    await settle();
    expect(storage.getItem(MODE_STORAGE_KEY)).toBe("dark");
    expect(root().getAttribute("data-mode")).toBe("dark");
    expect(root().classList.contains("dark")).toBe(true);
    expect(root().classList.contains("cinatra")).toBe(false);
    expect(getByTestId("mode").textContent).toBe("dark");
    await act(async () => {
      setStoredTheme?.("light");
    });
    await settle();
    expect(root().getAttribute("data-mode")).toBe("light");
    expect(root().classList.contains("cinatra")).toBe(true);
    expect(root().classList.contains("dark")).toBe(false);
    expect(getByTestId("mode").textContent).toBe("light");
  });
});

describe("the dark variant reads the mode", () => {
  it("`@custom-variant dark` matches `[data-mode=\"dark\"]` and, during the transition, `.dark`", () => {
    const css = readFileSync(path.join(ROOT, "src/app/globals.css"), "utf8");
    const m = /@custom-variant\s+dark\s+\(([^;]*)\)\s*;/.exec(css);
    expect(m, "no `@custom-variant dark` in globals.css").not.toBeNull();
    expect(m![1]).toContain('[data-mode="dark"] *');
    expect(m![1]).toContain(".dark *");
  });

  it("the dashboards' dark token block keys on the mode too", () => {
    const css = readFileSync(path.join(ROOT, "packages/dashboards/src/components/dashboard-theme.css"), "utf8");
    expect(css).toMatch(/\.dark,\s*html\.dark,\s*\[data-mode="dark"\],\s*html\[data-mode="dark"\]\s*\{/);
  });
});

// @vitest-environment jsdom
//
// Mode and theme are two axes (cinatra#4727, epic #4725).
//
// The root carries `data-mode="light|dark"`, written by next-themes from the
// stored preference, and `data-theme="<pack>"`, set by the layout. A stored
// `cinatra` (the old name for light) reads as light; `light`, `dark` and
// `system` stay, and `system` follows the OS. Since cinatra#4728 no class on
// the root follows the mode: the token blocks read the two attributes, and the
// pack is the person's choice, else the instance's, else neutral.
//
// The provider under test is the real next-themes with the exact props the
// application passes. jsdom does not run inline scripts, so the two inline
// scripts the application ships are executed here by hand against the same
// document, which is the road the browser takes before hydration.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { useEffect } from "react";
import { ThemeProvider, useTheme } from "next-themes";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as modeModule from "../../lib/mode";
import {
  EMBED_MODE_STORAGE_KEY,
  MODE_STORAGE_KEY,
  MODE_THEME_PROVIDER_PROPS,
  STORED_MODE_MIGRATION_SCRIPT,
  migrateStoredModePreference,
  modeThemeProviderPropsFor,
} from "../../lib/mode";
import { themePackOf } from "../../lib/theme/render-operator-theme";

const ROOT = path.resolve(__dirname, "../../..");
// The stylesheets of the dashboards, read as one: the token block sits beside the
// read-only composition (cinatra#3092), the home's own rules in the second file.
const DASHBOARD_SHEETS = [
  "packages/sdk-dashboard/src/components/dashboard-tokens.css",
  "packages/dashboards/src/components/dashboard-theme.css",
].filter((rel) => existsSync(path.join(ROOT, rel)));
const DASHBOARDS = DASHBOARD_SHEETS.join(" + ");
const readSheets = (rels: string) =>
  rels.split(" + ").map((rel) => readFileSync(path.join(ROOT, rel), "utf8")).join("\n");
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
async function boot(stored: string | null, { osDark = false, pathname = "/" } = {}) {
  await loadUseMode();
  if (stored !== null) storage.setItem(MODE_STORAGE_KEY, stored);
  stubOs(osDark);
  runInlineScript(STORED_MODE_MIGRATION_SCRIPT);
  const view = render(
    <ThemeProvider {...modeThemeProviderPropsFor(pathname)} disableTransitionOnChange>
      <Probe />
    </ThemeProvider>,
  );
  // The provider writes the root in an effect; the hook follows the root
  // through a MutationObserver one microtask later.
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

  it("are the props the application passes, and no legacy class sync is left (cinatra#4728)", () => {
    const src = readFileSync(path.join(ROOT, "src/app/providers.tsx"), "utf8");
    expect(src).toMatch(/<ThemeProvider \{\.\.\.modeThemeProviderPropsFor\(pathname\)\}/);
    expect(src).toMatch(/const pathname = usePathname\(\);/);
    expect(src).not.toContain("LegacyModeClasses");
    expect(existsSync(path.join(ROOT, "src/components/legacy-mode-classes.tsx"))).toBe(false);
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

describe("the embedded conversation follows the browser's colour scheme", () => {
  it("gives every other pathname the application's props, light by default", () => {
    for (const pathname of ["/", "/chat", "/embed", "/embed/assistantx", "/embed/widget-theme.css", "/sign-in", null]) {
      expect(modeThemeProviderPropsFor(pathname)).toBe(MODE_THEME_PROVIDER_PROPS);
    }
  });

  it("gives /embed/assistant the system default and a storage key of its own", () => {
    const props = modeThemeProviderPropsFor("/embed/assistant");
    expect(props.defaultTheme).toBe("system");
    expect(props.enableSystem).toBe(true);
    expect(props.attribute).toBe("data-mode");
    expect([...props.themes]).toEqual(["light", "dark"]);
    expect(props.storageKey).toBe(EMBED_MODE_STORAGE_KEY);
    expect(EMBED_MODE_STORAGE_KEY).not.toBe(MODE_STORAGE_KEY);
    // The application's own default is unchanged.
    expect(MODE_THEME_PROVIDER_PROPS.defaultTheme).toBe("light");
  });

  it("opens dark on a dark OS", async () => {
    const { getByTestId } = await boot(null, { osDark: true, pathname: "/embed/assistant" });
    expect(root().getAttribute("data-mode")).toBe("dark");
    expect(getByTestId("mode").textContent).toBe("dark");
  });

  it("opens light on a light OS", async () => {
    const { getByTestId } = await boot(null, { osDark: false, pathname: "/embed/assistant" });
    expect(root().getAttribute("data-mode")).toBe("light");
    expect(getByTestId("mode").textContent).toBe("light");
  });

  it("does not take the mode a person stored in the application", async () => {
    const { getByTestId } = await boot("light", { osDark: true, pathname: "/embed/assistant" });
    expect(root().getAttribute("data-mode")).toBe("dark");
    expect(getByTestId("mode").textContent).toBe("dark");
    expect(storage.getItem(MODE_STORAGE_KEY)).toBe("light");
  });

  it("the code highlight of the frame follows the mode when the page pins no theme", () => {
    const client = readFileSync(path.join(ROOT, "src/app/embed/assistant/embed-assistant-client.tsx"), "utf8");
    expect(client).toMatch(/theme=\{props\.theme \?\? \(mode === "dark" \? "github-dark" : "github-light"\)\}/);
    // The `mode` it reads is the mode of the provider: one declaration, from useMode(), never set
    // again. A mode fixed to light would fail here, not only the text of the highlight rule.
    expect(client.match(/\b(?:const|let|var)\s+mode\b/g)).toEqual(["const mode"]);
    expect(client).toMatch(/const mode = useMode\(\);/);
    expect(client.match(/(?<![.\w])mode\s*=(?![=>])/g)).toEqual(["mode ="]);
    const page = readFileSync(path.join(ROOT, "src/app/embed/assistant/page.tsx"), "utf8");
    // Outside the render-parity seam the page hands the client no theme.
    expect(page).toMatch(/const theme: ThemeName \| undefined = seamOn\s*\?[^;]*:\s*undefined;/);
  });
});

describe("the root carries both attributes", () => {
  it("`data-mode` from the provider and `data-theme` from the layout, the default pack being `neutral`", async () => {
    expect(modeModule.DEFAULT_THEME_PACK).toBe("neutral");
    const layout = readFileSync(path.join(ROOT, "src/app/layout.tsx"), "utf8");
    // The layout reads the person's pack cookie and the instance's stored set;
    // with neither the root carries the default pack (cinatra#4728).
    expect(layout).toMatch(/<html[\s\S]*?data-theme=\{themePackOf\(operatorTheme, personThemePack\)\}[\s\S]*?>/);
    expect(layout).toContain("THEME_PACK_COOKIE");
    expect(themePackOf(null)).toBe("neutral");
    expect(themePackOf(null, "retro")).toBe("retro");
    expect(layout).toContain("STORED_MODE_MIGRATION_SCRIPT");
    await boot("dark");
    expect(root().getAttribute("data-mode")).toBe("dark");
    // The provider never touches the pack attribute.
    root().setAttribute("data-theme", "neutral");
    await settle();
    expect(root().getAttribute("data-theme")).toBe("neutral");
    expect(root().getAttribute("data-mode")).toBe("dark");
  });
});

describe("no class on the root follows the mode (cinatra#4728)", () => {
  it("the legacy class sync is gone from the mode module", () => {
    const exported = modeModule as Record<string, unknown>;
    expect(exported.LEGACY_MODE_CLASS).toBeUndefined();
    expect(exported.LEGACY_MODE_CLASS_SYNC_SCRIPT).toBeUndefined();
    expect(exported.applyLegacyModeClasses).toBeUndefined();
  });

  it("the layout's head ships the mode migration script only, no class script", () => {
    const layout = readFileSync(path.join(ROOT, "src/app/layout.tsx"), "utf8");
    expect(layout).toContain("STORED_MODE_MIGRATION_SCRIPT");
    expect(layout).not.toContain("LEGACY_MODE_CLASS_SYNC_SCRIPT");
    expect(layout).not.toMatch(/classList\.(add|toggle)/);
  });

  it("light opens without `.cinatra` and dark without `.dark`; the attribute alone carries the mode", async () => {
    await boot("cinatra");
    expect(root().getAttribute("data-mode")).toBe("light");
    expect(root().classList.contains("cinatra")).toBe(false);
    expect(root().classList.contains("dark")).toBe(false);
    cleanup();
    resetRoot();
    await boot("dark");
    expect(root().getAttribute("data-mode")).toBe("dark");
    expect(root().classList.contains("dark")).toBe(false);
    expect(root().classList.contains("cinatra")).toBe(false);
  });
  it("a switch repaints the attribute and the hook together, and sets no class", async () => {
    const { getByTestId } = await boot("light");
    await act(async () => {
      setStoredTheme?.("dark");
    });
    await settle();
    expect(storage.getItem(MODE_STORAGE_KEY)).toBe("dark");
    expect(root().getAttribute("data-mode")).toBe("dark");
    expect(root().classList.contains("dark")).toBe(false);
    expect(getByTestId("mode").textContent).toBe("dark");
    await act(async () => {
      setStoredTheme?.("light");
    });
    await settle();
    expect(root().getAttribute("data-mode")).toBe("light");
    expect(root().classList.contains("cinatra")).toBe(false);
    expect(getByTestId("mode").textContent).toBe("light");
  });
});

describe("the dark variant reads the mode", () => {
  it("`@custom-variant dark` matches `[data-mode=\"dark\"]`, and `.dark` for the review island's frame", () => {
    const css = readFileSync(path.join(ROOT, "src/app/globals.css"), "utf8");
    const m = /@custom-variant\s+dark\s+\(([^;]*)\)\s*;/.exec(css);
    expect(m, "no `@custom-variant dark` in globals.css").not.toBeNull();
    expect(m![1]).toContain('[data-mode="dark"] *');
    expect(m![1]).toContain(".dark *");
  });

  it("the dashboards' token block and its dark RGB rule key on the mode too", () => {
    // cinatra#4641: the colour tokens are declared once for both modes under
    // selectors that out-rank drizzle-cube's `html.dark`; only the RGB triple
    // keeps a dark rule. Both carry the mode attribute next to the class form.
    const css = readSheets(DASHBOARDS);
    expect(css).toMatch(
      /:root,\s*:root\.dark,\s*:root\[data-mode="dark"\],\s*\.light,\s*\.dark,\s*\[data-mode="light"\],\s*\[data-mode="dark"\]\s*\{/,
    );
    expect(css).toMatch(/:root\[data-theme="retro"\]\[data-mode="dark"\],\s*\[data-theme="retro"\] \[data-mode="dark"\],\s*\.dark\s*\{\s*--dc-primary-rgb:/);
    expect(css).toMatch(/:root\[data-theme="neutral"\]\[data-mode="dark"\],\s*:root:not\(\[data-theme="retro"\]\)\[data-mode="dark"\],\s*:root:not\(\[data-theme="retro"\]\) \[data-mode="dark"\]\s*\{\s*--dc-primary-rgb:/);
  });
});

describe("the structure of a pack is a token or a rule of the retro stylesheet, never a pack test of the host (cinatra#5875)", () => {
  const css = (rel: string) => readSheets(rel).replace(/\/\*[\s\S]*?\*\//g, "");

  /** Each rule of a stylesheet: its selector and its declarations, nested rules flattened. */
  function rulesOf(text: string): { selector: string; body: string }[] {
    return [...text.matchAll(/([^{};]+)\{([^{}]*)\}/g)].map((m) => ({
      selector: m[1]!.trim().replace(/\s+/g, " "),
      body: m[2]!.trim(),
    }));
  }
  const drawsAnything = (body: string) =>
    body
      .split(";")
      .map((line) => line.split(":")[0]!.trim())
      .filter(Boolean)
      .some((name) => !name.startsWith("--"));

  it("the host stylesheet and the utilities of the design package name no pack", () => {
    for (const rel of ["src/app/globals.css", "packages/design/src/utilities.css"]) {
      const named = rulesOf(css(rel)).filter((rule) => rule.selector.includes("data-theme"));
      expect(named.map((rule) => rule.selector), `${rel} tests the pack name`).toEqual([]);
    }
  });

  it("a rule of the token source or the dashboards that names a pack is a token block: it sets custom properties only", () => {
    for (const rel of ["packages/design/src/tokens.css", DASHBOARDS]) {
      const named = rulesOf(css(rel)).filter((rule) => rule.selector.includes("data-theme"));
      expect(named.length, `${rel} holds its pack blocks`).toBeGreaterThan(0);
      const drawing = named.filter((rule) => drawsAnything(rule.body)).map((rule) => rule.selector);
      expect(drawing, `${rel} draws under a pack name`).toEqual([]);
    }
  });

  // The structure keys of the design system (cinatra#5875): the token source
  // declares them per pack and mode, in blocks of their own.
  const STRUCTURE = {
    retro: {
      light: ':root[data-theme="retro"]:not([data-mode="dark"])',
      dark: ':root[data-theme="retro"][data-mode="dark"]',
    },
    neutral: {
      light: ':root:not([data-theme="retro"]):not([data-mode="dark"])',
      dark: ':root:not([data-theme="retro"])[data-mode="dark"]',
    },
  } as const;
  const VALUES = {
    retro: { "--divider-style": "etched", "--table-band": "banded", "--kicker-display": "block" },
    // The kicker shows in both packs (owner decision of 2026-12-23).
    neutral: { "--divider-style": "hairline", "--table-band": "flat", "--kicker-display": "block" },
  } as const;
  const declarationsOf = (body: string) =>
    Object.fromEntries(
      body
        .split(";")
        .map((line) => line.split(":").map((part) => part.trim()))
        .filter(([name, value]) => name?.startsWith("--") && value)
        .map(([name, value]) => [name, value]),
    );

  it("the token source declares the structure keys per pack and mode", () => {
    const rules = rulesOf(css("packages/design/src/tokens.css"));
    for (const [pack, modes] of Object.entries(STRUCTURE) as [keyof typeof STRUCTURE, Record<string, string>][]) {
      for (const [mode, first] of Object.entries(modes)) {
        const blocks = rules.filter((rule) => rule.selector.startsWith(`${first},`) && rule.body.includes("--divider-style"));
        expect(blocks.length, `one structure block for ${pack} ${mode}`).toBe(1);
        expect(declarationsOf(blocks[0]!.body), `${pack} ${mode}`).toEqual(VALUES[pack]);
      }
    }
  });

  it("the divider, the table band and the kicker read the keys through a style query", () => {
    const raw = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    for (const rel of ["src/app/globals.css", "packages/design/src/utilities.css"]) {
      const text = raw(rel);
      expect(text, `${rel}: the etched divider reads divider-style`).toMatch(
        /@container style\(--divider-style: etched\) \{\s*\.divider-etched,\s*\.divider-etched-after::after \{[^}]*--divider-size: 7px;/,
      );
      expect(text, `${rel}: the kicker reads kicker-display`).toMatch(
        /@container style\(--kicker-display: none\) \{\s*\.section-kicker,\s*\[data-slot="kicker"\] \{\s*display: none;\s*\}/,
      );
    }
    // The SDK SectionHeader draws its kicker with the `Kicker` part, which
    // carries the slot that the style query above selects.
    const sdk = readFileSync(path.join(ROOT, "packages/sdk-ui/src/section-header.tsx"), "utf8");
    expect(sdk, "the SDK Kicker carries the kicker slot").toMatch(/<p\s+data-slot="kicker"/);
    expect(sdk, "the SectionHeader kicker is the SDK Kicker").toMatch(/\{kicker != null && \(\s*<Kicker /);
    const retro = raw("packages/design/src/retro.css");
    expect(retro, "the band of the table body reads table-band").toMatch(
      /@container style\(--table-band: banded\) \{\s*:where\(\[data-theme="retro"\] \[data-slot="table-body"\]\)[^{]*tr:nth-child\(even\) \{/,
    );
    // The PACK rule of the retro stylesheet holds no divider value any more.
    const pack = rulesOf(css("packages/design/src/retro.css")).find((rule) => rule.selector === '[data-theme="retro"]');
    expect(pack, "the PACK rule of the retro stylesheet").toBeDefined();
    expect(pack!.body).not.toContain("--divider-");
  });

  it("the headings and the sidebar brand read the heading role of the pack", () => {
    const LIGHT = ':is(.cinatra, :where(:root[data-theme="retro"]:not([data-mode="dark"])))';
    const rules = rulesOf(css("packages/design/src/retro.css"));
    for (const target of ["h3", ".sidebar-brand"]) {
      const rule = rules.find((r) => r.selector.endsWith(`${LIGHT} ${target}`));
      expect(rule, target).toBeDefined();
      expect(rule!.body, target).toContain("font-family: var(--font-display);");
    }
  });

  it("the retro typography of light mode keeps its mode scope in the retro stylesheet", () => {
    // The heading face and the sidebar brand held in light mode only in the
    // host; the HOST rules of the retro stylesheet keep that scope.
    const LIGHT = ':is(.cinatra, :where(:root[data-theme="retro"]:not([data-mode="dark"])))';
    const selectors = rulesOf(css("packages/design/src/retro.css")).map((rule) => rule.selector);
    for (const target of ["h2", "h3", ".sidebar-brand"]) {
      const part = `${LIGHT} ${target}`;
      expect(selectors.some((selector) => selector === part || selector.endsWith(`, ${part}`) || selector.includes(`${part},`)), part).toBe(true);
    }
  });
});

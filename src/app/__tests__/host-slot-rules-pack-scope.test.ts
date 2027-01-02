/**
 * A host rule on a component slot names its pack (cinatra#5927).
 *
 *   pnpm exec vitest run src/app/__tests__/host-slot-rules-pack-scope.test.ts
 *
 * `src/app/globals.css` holds rules outside every cascade layer. Such a rule
 * wins against each utility, so it also wins against the classes of a stock
 * shadcn component. A rule of that kind on a component slot drew the retro
 * look in every pack: the default pack showed a stock input with no ground
 * and no focus ring, and a table cell with the retro padding.
 *
 * So a rule outside a layer that selects a slot of a registry component in
 * `src/components/ui` names the retro pack in its selector. Since cinatra#5875
 * such a rule is a HOST rule of the retro stylesheet
 * (`packages/design/src/retro.css`), outside every layer as it was here, and
 * no rule of the host stylesheet names a pack. The list below holds the rules that do not,
 * each for a component that is not the stock file. A component that
 * becomes the stock file leaves the list: its rules get the retro scope in the
 * same change, or they move into the retro stylesheet. An own component of the
 * application (state `own` in the baseline) can stay in the list: its file is
 * the application's, so the host can give it a rule in each pack.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const ROOT = process.cwd();
const HOST = "src/app/globals.css";
const UI = "src/components/ui";
const STOCK = "scripts/design/baselines/stock-components.json";

/** Slots that a host rule still selects in every pack, with the component file. */
const UNSCOPED: Record<string, string> = {};

/**
 * A region class of the host. A rule below it gives one region of one screen
 * its own treatment of each field in it (the dashed baseline of the
 * subordinate fields), in each pack and with `!important`. It does not draw
 * the component elsewhere, so it needs no pack scope.
 */
const REGIONS = [".lifecycle-fields-subordinate"];

/**
 * The overlay layers of the host. The app chrome has layers above the stock
 * layer of an overlay, so the host gives each overlay its layer in each pack.
 * The layer order is not a look: such a rule holds a `z-index` and nothing
 * more, and a test below holds that.
 */
const LAYERS = [
  '[data-slot="tooltip-content"]',
  '[data-slot="popover-content"]:not([class*="z-["])',
  '[data-slot="dropdown-menu-content"]:not([class*="z-["])',
  '[data-slot="dropdown-menu-sub-content"]:not([class*="z-["])',
  '[data-slot="select-content"]:not([class*="z-["])',
  '[data-slot="sidebar-container"]',
  '[data-slot="dialog-overlay"]',
  '[data-slot="dialog-content"]',
  '[data-slot="alert-dialog-overlay"]',
  '[data-slot="alert-dialog-content"]',
  '[data-slot="sheet-overlay"]',
  '[data-slot="sheet-content"]',
  '[data-slot="sidebar"][data-mobile="true"]',
];

/**
 * Header band rules of the host: the scrim and a side panel start below the
 * app header. That is geometry of the application, so it holds in each pack.
 */
const HEADER_BAND = [
  '[data-slot="dialog-overlay"]:where([data-state])',
  '[data-slot="alert-dialog-overlay"]:where([data-state])',
  '[data-slot="sheet-overlay"]:where([data-state])',
  '[data-slot="sheet-content"]:where([data-side="left"], [data-side="right"])',
  '[data-slot="sidebar"][data-mobile="true"]:where([data-side="left"], [data-side="right"])',
];

/**
 * The banner rule of the host: the fixed panel of the sidebar starts below the
 * impersonation banner. That is geometry of the application, so it holds in
 * each pack.
 */
const BANNER = '[data-slot="sidebar-container"]:where([data-side])';

/**
 * The header edge of the host: a page with the app shell has the header, so its
 * lower edge is a value of the root. The rule sets that value and draws nothing
 * on the slot.
 */
const HEADER_EDGE = ':root:has([data-slot="sidebar-inset"])';

/**
 * The sidebar edge of the host: the state of the shell's sidebar sets the edge
 * on the root, and the scrims start at it. That is geometry of the application,
 * so it holds in each pack.
 */
const SIDEBAR_EDGE = (state: string) => `:root:has([data-slot="sidebar"][data-state="${state}"] + [data-slot="sidebar-inset"])`;
const SCRIMS = '[data-slot="dialog-overlay"], [data-slot="alert-dialog-overlay"], [data-slot="sheet-overlay"]';

/**
 * The centre rules of the host: a dialog and an alert dialog stand in the
 * middle of the ground. That is geometry of the application, so it holds in
 * each pack. The vertical rule selects the class that centres a dialog on the
 * window: `top-1/2` in the stock files, `top-[50%]` in the dialogs of the auth
 * library. A dialog with its own top edge keeps it.
 */
const DIALOGS = '[data-slot="dialog-content"], [data-slot="alert-dialog-content"]';
const DIALOGS_CENTRED = ["dialog", "alert-dialog"]
  .map((name) => `[data-slot="${name}-content"]:is([class~="top-1/2"], [class~="top-[50%]"])`)
  .join(", ");
/** The command dialog (`top-1/3` in the stock file) keeps its own top edge, below the header. */
const DIALOG_COMMAND = '[data-slot="dialog-content"][class~="top-1/3"]';
/**
 * The same dialogs without a height limit of their own: they get the limit of
 * the ground. A box that scrolls cuts what a child draws outside it, so a
 * dialog with no padding, whose children touch its edge, is left out: a focus
 * ring at its edge stays whole. One that clips by itself loses nothing.
 */
const DIALOGS_LIMITED = parts(DIALOGS_CENTRED)
  .map((part) => `${part}:not([class^="max-h-"], [class*=" max-h-"], [class~="p-0"]:not([class~="overflow-hidden"]))`)
  .join(", ");

/** The rules of the host for these dialogs: each selector list with its one allowed body. */
const DIALOG_RULES: [string, string][] = [
  [DIALOGS, "left: calc(50% + var(--app-sidebar-edge, 0px) / 2); transition: left 200ms linear, width 200ms linear; overflow-wrap: break-word;"],
  [DIALOGS_CENTRED, "top: calc(50% + var(--app-header-edge) / 2);"],
  [
    DIALOG_COMMAND,
    "top: max(100% / 3, var(--app-header-edge) + 1rem); max-height: calc(100% - max(100% / 3, var(--app-header-edge) + 1rem) - 1rem); overflow-y: auto;",
  ],
  [DIALOGS_LIMITED, "max-height: calc(100% - var(--app-header-edge) - 2rem); overflow-y: auto;"],
];

/**
 * What the host stylesheet gives the ground in one state of the window and the
 * sidebar: its left edge, its width, and whether the edge moves. The edge
 * moves only between two lengths: `auto` does not interpolate, so a change
 * from or to it is drawn at once.
 */
function ground(screen: "wide" | "narrow", state: "expanded" | "collapsed") {
  const css = read(HOST).replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s+/g, " ");
  const blocks = css.match(/@media \(width >= 48rem\) \{(?: [^{}]+\{[^{}]*\})+ \}/g) ?? [];
  const block = blocks.find((text) => text.includes("--app-sidebar-edge:")) ?? "";
  const applied = screen === "wide" ? css : css.replace(block, "");
  const declarations = (selector: string): Record<string, string | undefined> =>
    Object.fromEntries(
      applied
        .split(` ${selector} {`)
        .slice(1)
        .flatMap((rest) => rest.slice(0, rest.indexOf("}")).split(";"))
        .map((line) => line.split(":").map((part) => part.trim())),
    );
  const values = declarations(SIDEBAR_EDGE(state));
  const rule = declarations(SCRIMS);
  const resolved = (value?: string) =>
    value?.replace(/^var\((--[\w-]+), ([^()]+)\)$/, (_, name: string, fallback: string) => values[name] ?? fallback);
  const left = resolved(rule.left);
  return { left, width: resolved(rule.width), moves: rule.transition === "left 200ms linear" && left !== "auto" };
}

/**
 * The placement rules of the host: the sign-in form of the auth library
 * renders the link "Forgot your password?" in the label row, and the host
 * places the link below the field before the script moves it. Each rule
 * selects the link by its host class and holds `display` or `order` and
 * nothing more. That is the order of one screen, so it holds in each pack.
 */
const PLACED = "a.cinatra-forgot-password-link";

const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

/** Each rule outside a cascade layer and outside an at-rule: its selector list and its body. */
function unlayeredRules(css: string): { selector: string; body: string }[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const found: { selector: string; body: string }[] = [];
  let open = 0;
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === "{") {
      if (depth === 0) {
        found.push({ selector: text.slice(start, i).trim().replace(/\s+/g, " "), body: "" });
        open = i + 1;
      }
      depth += 1;
    } else if (c === "}") {
      depth -= 1;
      if (depth === 0) {
        found[found.length - 1].body = text.slice(open, i).trim().replace(/\s+/g, " ");
        start = i + 1;
      }
    } else if (c === ";" && depth === 0) {
      start = i + 1;
    }
  }
  return found.filter(({ selector }) => selector !== "" && !selector.startsWith("@"));
}

const unlayeredSelectors = (css: string) => unlayeredRules(css).map(({ selector }) => selector);

/** The parts of a selector list: split at the commas outside every bracket. */
function parts(selector: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < selector.length; i += 1) {
    if ("([".includes(selector[i])) depth += 1;
    if (")]".includes(selector[i])) depth -= 1;
    if (selector[i] === "," && depth === 0) {
      out.push(selector.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(selector.slice(start).trim());
  return out;
}

/** A selector part without its `:not(...)` groups: what it selects, not what it leaves out. */
function positive(part: string): string {
  let text = part;
  for (let at = text.indexOf(":not("); at !== -1; at = text.indexOf(":not(")) {
    let depth = 0;
    let end = at + 4;
    for (; end < text.length; end += 1) {
      if (text[end] === "(") depth += 1;
      if (text[end] === ")") depth -= 1;
      if (depth === 0) break;
    }
    text = text.slice(0, at) + text.slice(end + 1);
  }
  return text;
}

/** Slot name to component file, read from the `data-slot` attributes of the ui files. */
function slotOwners(): Map<string, string> {
  const owners = new Map<string, string>();
  for (const file of readdirSync(path.join(ROOT, UI)).filter((name) => name.endsWith(".tsx"))) {
    for (const slot of read(`${UI}/${file}`).matchAll(/data-slot=["']([a-z-]+)["']/g)) {
      if (!owners.has(slot[1])) owners.set(slot[1], file.replace(/\.tsx$/, ""));
    }
  }
  return owners;
}

describe("a host rule outside a layer on a component slot", () => {
  const owners = slotOwners();
  const stock = JSON.parse(read(STOCK)) as { components: Record<string, { state: string }> };

  /** The slots that a stylesheet draws in each pack, with the selectors that do it. */
  function unscopedSlots(css: string): Map<string, string[]> {
    const unscoped = new Map<string, string[]>();
    for (const { selector, body } of unlayeredRules(css)) {
      // A dialog rule is left out with its allowed body only, never by its selector.
      if (DIALOG_RULES.some((rule) => rule[0] === selector && rule[1] === body)) continue;
      for (const part of parts(selector)) {
        if (part.includes('[data-theme="retro"]')) continue;
        if (REGIONS.some((region) => part.startsWith(`${region} `) || part.startsWith(`${region}\n`))) continue;
        if (part === BANNER || part === HEADER_EDGE) continue;
        if (part.includes(PLACED)) continue;
        if ((LAYERS.includes(part) && (!parts(DIALOGS).includes(part) || /^z-index: \d+;$/.test(body))) || HEADER_BAND.some((rule) => rule.split(/,\s*(?![^(]*\))/).includes(part))) continue;
        for (const slot of positive(part).matchAll(/\[data-slot=["']([a-z-]+)["']\]/g)) {
          // A ui file that the registry does not hold is a Cinatra file in
          // each pack: no stock component stands behind its slots.
          const owner = owners.get(slot[1]);
          if (!owner || !(owner in stock.components)) continue;
          unscoped.set(slot[1], [...(unscoped.get(slot[1]) ?? []), part]);
        }
      }
    }
    return unscoped;
  }

  const unscoped = unscopedSlots(read(HOST));

  it("reads the host stylesheet and the slots of the components", () => {
    expect(owners.size).toBeGreaterThan(50);
    expect(unlayeredSelectors(read(HOST)).length).toBeGreaterThan(50);
  });

  it("names no pack: a retro rule on a slot is a HOST rule of the retro stylesheet (cinatra#5875)", () => {
    const named = unlayeredSelectors(read(HOST))
      .flatMap(parts)
      .filter((part) => part.includes("data-theme"));
    expect(named, `${HOST} names a pack: move the rule into packages/design/src/retro.css`).toEqual([]);
  });

  it("names the retro pack, or its slot is on the list of components that are not stock yet", () => {
    const found = [...unscoped.entries()]
      .filter(([slot]) => !(slot in UNSCOPED))
      .map(([slot, where]) => `${slot}: ${where[0]}`);
    expect(found, `${HOST} draws these slots in every pack`).toEqual([]);
  });

  it.each(DIALOG_RULES)("a second rule that draws the dialog in each pack is named: %s", (selector) => {
    const second = `${read(HOST)}\n${selector} { border-radius: 4px; }\n`;
    expect([...unscopedSlots(second).keys()]).toContain("dialog-content");
  });

  it("each region class is the first part of a host rule", () => {
    const all = unlayeredSelectors(read(HOST)).flatMap(parts);
    for (const region of REGIONS) {
      expect(all.some((part) => part.startsWith(`${region} `)), `no host rule starts with ${region}: remove the entry`).toBe(true);
    }
  });

  it("holds no list entry for a stock component, and no entry without a rule", () => {
    // One list of faults and one comparison: the test asserts also when the
    // list of entries is empty.
    const faults: string[] = [];
    for (const [slot, file] of Object.entries(UNSCOPED)) {
      if (owners.get(slot) !== file) faults.push(`the slot ${slot} belongs to ${owners.get(slot)}, not to ${file}`);
      if (!["differs", "own"].includes(stock.components[file]?.state)) faults.push(`${file} is the stock file: give its host rules the retro scope`);
      if (!unscoped.has(slot)) faults.push(`no unscoped host rule selects ${slot}: remove the entry`);
    }
    expect(faults).toEqual([]);
  });

  // red-first-expect: holds no rule for
  it("the lower edge of the app header is a value of the root, and a page without the app shell has no header in it", () => {
    const css = read(HOST).replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s+/g, " ");
    for (const rule of [
      "@layer base { :where(:root) { --app-header-edge: var(--banner-height, 0px); } }",
      `${HEADER_EDGE} { --app-header-edge: calc(4rem + var(--banner-height, 0px)); }`,
    ]) {
      expect(css, `${HOST} holds no rule for ${rule}`).toContain(` ${rule}`);
    }
  });

  // red-first-expect: Object.is equality
  it("a header band rule of the host holds the top offset, the height of a panel, and nothing more", () => {
    const css = read(HOST).replace(/\/\*[\s\S]*?\*\//g, "");
    for (const rule of HEADER_BAND) {
      const at = css.indexOf(`\n${rule} {`);
      expect(at, `${HOST} holds no rule for ${rule}`).toBeGreaterThan(-1);
      const body = css.slice(css.indexOf("{", at) + 1, css.indexOf("}", at)).replace(/\s+/g, " ").trim();
      expect(body, rule).toBe(
        rule.includes("-overlay")
          ? "top: var(--app-header-edge);"
          : "top: var(--app-header-edge); height: auto;",
      );
    }
  });

  it("the banner rule of the host holds the top offset and the height below the banner, and nothing more", () => {
    const css = read(HOST).replace(/\/\*[\s\S]*?\*\//g, "");
    const at = css.indexOf(`\n${BANNER} {`);
    expect(at, `${HOST} holds no rule for ${BANNER}`).toBeGreaterThan(-1);
    const body = css.slice(css.indexOf("{", at) + 1, css.indexOf("}", at)).replace(/\s+/g, " ").trim();
    expect(body).toBe(
      "top: var(--banner-height, 0px) !important; height: calc(100svh - var(--banner-height, 0px)) !important;",
    );
  });

  // red-first-expect: holds no rule for
  it("the sidebar edge rules of the host hold the edge and the width, and the ground takes its left edge, width and transition from one rule", () => {
    const css = read(HOST).replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s+/g, " ");
    for (const [rule, body] of [
      [SIDEBAR_EDGE("expanded"), "--app-sidebar-edge: var(--app-sidebar-width); --app-sidebar-ground-width: auto;"],
      [SIDEBAR_EDGE("collapsed"), "--app-sidebar-edge: var(--app-sidebar-width-icon); --app-sidebar-ground-width: auto;"],
      [
        SCRIMS,
        "left: var(--app-sidebar-edge, auto); width: var(--app-sidebar-ground-width, 100%); transition: left 200ms linear;",
      ],
    ]) {
      expect(css, `${HOST} holds no rule for ${rule}`).toContain(` ${rule} { ${body} }`);
    }
  });

  // The browser reading of the centre is in tests/e2e/design/app-shell-conformance.spec.ts.
  // red-first-expect: holds no rule for
  it("the centre rules of the host hold the centre, the width beside the sidebar and the height limit, and nothing more", () => {
    const css = read(HOST).replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s+/g, " ");
    for (const [rule, body] of [
      ...DIALOG_RULES,
      [
        `@media (width >= 48rem) { :root:has([data-slot="sidebar"][data-state] + [data-slot="sidebar-inset"]) :is(${DIALOGS})`,
        "width: calc(100% - var(--app-sidebar-edge) - 2rem);",
      ],
    ]) {
      expect(css, `${HOST} holds no rule for ${rule}`).toContain(` ${rule} { ${body} }`);
    }
    // The stock files centre with the class that the vertical rule selects.
    for (const file of ["dialog", "alert-dialog"]) {
      expect(read(`${UI}/${file}.tsx`)).toMatch(/fixed top-1\/2 left-1\/2 [^"]*-translate-x-1\/2 -translate-y-1\/2/);
    }
    expect(read(`${UI}/command.tsx`)).toContain('"top-1/3 translate-y-0 overflow-hidden');
    // The one dialog that is left out for its padding scrolls inside by itself.
    const upload = read("src/components/artifacts/library-upload.tsx");
    expect(upload).toMatch(/<DialogContent className="flex max-h-\[calc\(100%-var\(--app-header-edge,0px\)-2rem\)\] max-w-xl flex-col gap-0 p-0">\s*\{dialog === "marketplace" \? <MarketplaceTabPanel \/>/);
    expect(upload).toContain('<div className="max-h-[50vh] overflow-y-auto">');
    // The auth library draws its dialogs from its own file, in the same slot.
    const library = "node_modules/@daveyplate/better-auth-ui/dist";
    const drawn = readdirSync(path.join(ROOT, library))
      .filter((name) => name.endsWith(".js"))
      .map((name) => read(`${library}/${name}`))
      .filter((source) => source.includes('"data-slot": "dialog-content"'));
    expect(drawn.length).toBeGreaterThan(0);
    for (const source of drawn) {
      expect(source).toMatch(/fixed top-\[50%\] left-\[50%\] [^"]*translate-x-\[-50%\] translate-y-\[-50%\]/);
    }
  });

  // red-first-expect: gives the widths no value on the root
  it("the sidebar and the ground read the two widths from the root, and the two edge rules stand in the block for a wide screen", () => {
    const css = read(HOST).replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s+/g, " ");
    const sidebar = read(`${UI}/sidebar.tsx`);
    const stockWidth = (name: string) => sidebar.match(new RegExp(`const ${name} = "([^"]+)"`))?.[1];
    expect(css, `${HOST} gives the widths no value on the root`).toContain(
      `@layer base { :where(:root) { --app-sidebar-width: ${stockWidth("SIDEBAR_WIDTH")}; ` +
        `--app-sidebar-width-icon: ${stockWidth("SIDEBAR_WIDTH_ICON")}; } }`,
    );
    expect(css, `${HOST} holds no block for a wide screen with the two edge rules`).toContain(
      `@media (width >= 48rem) { ${SIDEBAR_EDGE("expanded")} { --app-sidebar-edge: var(--app-sidebar-width); ` +
        `--app-sidebar-ground-width: auto; } ${SIDEBAR_EDGE("collapsed")} { ` +
        `--app-sidebar-edge: var(--app-sidebar-width-icon); --app-sidebar-ground-width: auto; } }`,
    );
    const provider = read("src/components/app-shell.tsx").match(/<SidebarProvider\b[\s\S]*?<AppSidebar\b/)?.[0];
    expect(provider).toContain('"--sidebar-width": "var(--app-sidebar-width)"');
    expect(provider).toContain('"--sidebar-width-icon": "var(--app-sidebar-width-icon)"');
  });

  // One case for each state of the window and the sidebar. In a narrow window
  // the stored state of the sidebar does not place the ground, and a change
  // across the 48rem line goes from or to `auto`, so it is drawn at once.
  it.each([
    ["wide", "expanded", "var(--app-sidebar-width)", "auto", true],
    ["wide", "collapsed", "var(--app-sidebar-width-icon)", "auto", true],
    ["narrow", "expanded", "auto", "100%", false],
    ["narrow", "collapsed", "auto", "100%", false],
  ] as const)(
    "in a %s window with the sidebar %s the ground has the left edge %s and the width %s, and the edge moves: %s",
    (screen, state, left, width, moves) => {
      expect(ground(screen, state)).toEqual({ left, width, moves });
    },
  );

  it("a placement rule of the host holds the display or the order, and nothing more", () => {
    const css = read(HOST).replace(/\/\*[\s\S]*?\*\//g, "");
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((rule) => rule[1].includes(PLACED) && rule[1].includes("[data-slot="));
    expect(rules.length, `${HOST} holds no placement rule: remove the exception`).toBeGreaterThan(0);
    for (const rule of rules) {
      expect(rule[2].trim(), rule[1].trim().replace(/\s+/g, " ")).toMatch(/^(display: contents|order: \d+);$/);
    }
  });

  it("a layer rule of the host holds a z-index and nothing more", () => {
    const css = read(HOST).replace(/\/\*[\s\S]*?\*\//g, "");
    for (const layer of LAYERS) {
      const at = css.indexOf(`\n${layer} {`);
      expect(at, `${HOST} holds no rule for ${layer}`).toBeGreaterThan(-1);
      const body = css.slice(css.indexOf("{", at) + 1, css.indexOf("}", at)).trim();
      expect(body, layer).toMatch(/^z-index: \d+;$/);
    }
  });
});

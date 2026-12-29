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
];

/**
 * Header band rules of the host: the scrim and a side panel start below the
 * app header. That is geometry of the application, so it holds in each pack.
 */
const HEADER_BAND = [
  '[data-slot="dialog-overlay"]:where([data-state])',
  '[data-slot="alert-dialog-overlay"]:where([data-state])',
  '[data-slot="sheet-overlay"]:where([data-state])',
  '[data-slot="sheet-overlay"]:has(+ [data-mobile="true"])',
  '[data-slot="sheet-content"]:where([data-side="left"], [data-side="right"])',
];

/**
 * The banner rule of the host: the fixed panel of the sidebar starts below the
 * impersonation banner. That is geometry of the application, so it holds in
 * each pack.
 */
const BANNER = '[data-slot="sidebar-container"]:where([data-side])';

/**
 * The sidebar edge of the host: the state of the shell's sidebar sets the edge
 * on the root, and the scrims start at it. That is geometry of the application,
 * so it holds in each pack.
 */
const SIDEBAR_EDGE = (state: string) => `:root:has([data-slot="sidebar"][data-state="${state}"] + [data-slot="sidebar-inset"])`;
const SCRIMS = '[data-slot="dialog-overlay"], [data-slot="alert-dialog-overlay"], [data-slot="sheet-overlay"]';

/**
 * The placement rules of the host: the sign-in form of the auth library
 * renders the link "Forgot your password?" in the label row, and the host
 * places the link below the field before the script moves it. Each rule
 * selects the link by its host class and holds `display` or `order` and
 * nothing more. That is the order of one screen, so it holds in each pack.
 */
const PLACED = "a.cinatra-forgot-password-link";

const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

/** The stylesheets of the application: the host stylesheet and each design sheet that it imports. */
const SHEETS = [
  HOST,
  ...[...read(HOST).matchAll(/@import "\.\.\/\.\.\/(packages\/design\/src\/[a-z-]+\.css)"/g)].map((sheet) => sheet[1]),
];

/** Each rule of a stylesheet, in a layer or not: its selector and its declarations, as one line each. */
function rulesOf(file: string): { file: string; selector: string; body: string }[] {
  return [...read(file).replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((rule) => ({
    file,
    selector: rule[1].replace(/\s+/g, " ").trim(),
    body: rule[2].replace(/\s+/g, " ").trim(),
  }));
}

/** A declaration that moves an element or changes its size. */
const PLACES =
  /(?:^|;)\s*(?:top|right|bottom|left|inset[a-z-]*|position|display|(?:min-|max-)?(?:width|height|inline-size|block-size)|margin[a-z-]*|translate|transform|scale|rotate)\s*:/;

/** Each rule outside a cascade layer and outside an at-rule: its selector list. */
function unlayeredSelectors(css: string): string[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const found: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === "{") {
      if (depth === 0) found.push(text.slice(start, i).trim().replace(/\s+/g, " "));
      depth += 1;
    } else if (c === "}") {
      depth -= 1;
      if (depth === 0) start = i + 1;
    } else if (c === ";" && depth === 0) {
      start = i + 1;
    }
  }
  return found.filter((selector) => selector !== "" && !selector.startsWith("@"));
}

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

  const unscoped = new Map<string, string[]>();
  for (const selector of unlayeredSelectors(read(HOST))) {
    for (const part of parts(selector)) {
      if (part.includes('[data-theme="retro"]')) continue;
      if (REGIONS.some((region) => part.startsWith(`${region} `) || part.startsWith(`${region}\n`))) continue;
      if (part === BANNER) continue;
      if (part.includes(PLACED)) continue;
      if (LAYERS.includes(part) || HEADER_BAND.some((rule) => rule.split(/,\s*(?![^(]*\))/).includes(part))) continue;
      for (const slot of positive(part).matchAll(/\[data-slot=["']([a-z-]+)["']\]/g)) {
        // A ui file that the registry does not hold is a Cinatra file in
        // each pack: no stock component stands behind its slots.
        const owner = owners.get(slot[1]);
        if (!owner || !(owner in stock.components)) continue;
        unscoped.set(slot[1], [...(unscoped.get(slot[1]) ?? []), part]);
      }
    }
  }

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

  // red-first-expect: Object.is equality
  it("a header band rule of the host holds the top offset, the height of a panel, and nothing more", () => {
    const css = read(HOST).replace(/\/\*[\s\S]*?\*\//g, "");
    for (const rule of HEADER_BAND) {
      const at = css.indexOf(`\n${rule} {`);
      expect(at, `${HOST} holds no rule for ${rule}`).toBeGreaterThan(-1);
      const body = css.slice(css.indexOf("{", at) + 1, css.indexOf("}", at)).replace(/\s+/g, " ").trim();
      expect(body, rule).toBe(
        rule.includes("data-mobile")
          ? "top: 4rem;"
          : rule.includes("-overlay")
            ? "top: calc(4rem + var(--banner-height, 0px));"
            : "top: 4rem; height: auto;",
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
  it("the sidebar edge rules of the host hold the edge and the left offset, and nothing more", () => {
    const css = read(HOST).replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s+/g, " ");
    for (const [rule, body] of [
      [SIDEBAR_EDGE("expanded"), "--app-sidebar-edge: var(--app-sidebar-width);"],
      [SIDEBAR_EDGE("collapsed"), "--app-sidebar-edge: var(--app-sidebar-width-icon);"],
      [SCRIMS, "left: var(--app-sidebar-edge, 0px); transition: left 200ms linear;"],
    ]) {
      expect(css, `${HOST} holds no rule for ${rule}`).toContain(` ${rule} { ${body} }`);
    }
  });

  // red-first-expect: gives the widths no value on the root
  it("the sidebar and the ground read the two widths from the root, and the edge exists beside a drawn sidebar only", () => {
    const css = read(HOST).replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s+/g, " ");
    const sidebar = read(`${UI}/sidebar.tsx`);
    const stockWidth = (name: string) => sidebar.match(new RegExp(`const ${name} = "([^"]+)"`))?.[1];
    expect(css, `${HOST} gives the widths no value on the root`).toContain(
      `@layer base { :where(:root) { --app-sidebar-width: ${stockWidth("SIDEBAR_WIDTH")}; ` +
        `--app-sidebar-width-icon: ${stockWidth("SIDEBAR_WIDTH_ICON")}; } }`,
    );
    expect(css, "an edge rule stands outside the width at which the sidebar is drawn").toContain(
      `@media (width >= 48rem) { ${SIDEBAR_EDGE("expanded")} { --app-sidebar-edge: var(--app-sidebar-width); } ` +
        `${SIDEBAR_EDGE("collapsed")} { --app-sidebar-edge: var(--app-sidebar-width-icon); } }`,
    );
    const provider = read("src/components/app-shell.tsx").match(/<SidebarProvider\b[\s\S]*?<AppSidebar\b/)?.[0];
    expect(provider).toContain('"--sidebar-width": "var(--app-sidebar-width)"');
    expect(provider).toContain('"--sidebar-width-icon": "var(--app-sidebar-width-icon)"');
  });

  // An edge set elsewhere would also hold on a phone and on a page without a
  // sidebar. A width set elsewhere would draw the sidebar apart from the ground.
  // red-first-expect: to deeply equal
  it("no other rule of a stylesheet sets the edge or a width of the sidebar, or places the sidebar", () => {
    expect(SHEETS).toEqual(expect.arrayContaining(["packages/design/src/tokens.css", "packages/design/src/retro.css"]));
    const rules = SHEETS.flatMap(rulesOf);
    const values = rules.flatMap(({ selector, body }) =>
      [...body.matchAll(/--(?:app-)?sidebar-(?:edge|width|width-icon)\s*:[^;]*/g)].map((value) => `${selector} { ${value[0]} }`),
    );
    expect(values.sort()).toEqual(
      [
        ":where(:root) { --app-sidebar-width: 16rem }",
        ":where(:root) { --app-sidebar-width-icon: 3rem }",
        `${SIDEBAR_EDGE("expanded")} { --app-sidebar-edge: var(--app-sidebar-width) }`,
        `${SIDEBAR_EDGE("collapsed")} { --app-sidebar-edge: var(--app-sidebar-width-icon) }`,
        '[data-theme="retro"] { --app-sidebar-width-icon: 3.5rem }',
        '[data-theme="retro"] [data-slot="sidebar-wrapper"] { --sidebar-width-icon: var(--app-sidebar-width-icon) !important }',
      ].sort(),
    );
    // The slot in the last part of a selector: a rule for something inside the sidebar does not place the sidebar.
    const sidebar = /\[data-slot[^\]]*sidebar-(?:wrapper|gap|container)[^\]]*\][^\s>+~]*(?:,|$)/;
    const placed = rules.filter(({ selector, body }) => sidebar.test(selector) && PLACES.test(body));
    expect(placed.map(({ selector }) => selector), "only the banner rule places the sidebar").toEqual([BANNER]);
  });

  // red-first-pin: the header has the height and the top that the offset of the ground is made of
  it("the header has the height and the top that the offset of the ground is made of", () => {
    const header = read("src/components/app-shell.tsx").match(/data-testid="app-shell-topbar"[\s\S]*?\n\s*>/)?.[0] ?? "";
    expect(header).toContain('style={{ top: "var(--banner-height, 0px)" }}');
    expect(header.match(/[\w:[\]-]*\bh-[\w.[\]()-]+/g)).toEqual(["h-16"]);
  });

  // red-first-expect: to deeply equal
  it("no other rule places the ground of a dialog: a later one would win against the edge or the header offset", () => {
    const rules = (file: string) => rulesOf(file).filter(({ selector }) => /\[data-slot[^\]]*overlay/.test(selector));
    const below = "top: calc(4rem + var(--banner-height, 0px));";
    expect(rules(HOST).map(({ selector, body }) => `${selector} { ${body} }`).sort()).toEqual(
      [
        `[data-slot="dialog-overlay"] { z-index: 145; }`,
        `[data-slot="alert-dialog-overlay"] { z-index: 145; }`,
        `[data-slot="sheet-overlay"] { z-index: 75; }`,
        `[data-slot="dialog-overlay"]:where([data-state]) { ${below} }`,
        `[data-slot="alert-dialog-overlay"]:where([data-state]) { ${below} }`,
        `[data-slot="sheet-overlay"]:where([data-state]) { ${below} }`,
        `[data-slot="sheet-overlay"]:has(+ [data-mobile="true"]) { top: 4rem; }`,
        `${SCRIMS} { left: var(--app-sidebar-edge, 0px); transition: left 200ms linear; }`,
      ].sort(),
    );
    // A design sheet may draw the ground in its own colour, but it does not place it.
    const design = SHEETS.filter((sheet) => sheet !== HOST);
    expect(design.flatMap(rules).filter(({ body }) => PLACES.test(body))).toEqual([]);
  });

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

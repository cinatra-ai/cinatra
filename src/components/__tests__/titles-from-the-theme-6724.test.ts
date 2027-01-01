// cinatra#6724: the theme sets the type of a title, not the component. The
// components hold the upright type of the default theme; retro.css draws the
// display face, italic, at weight 800.
//
// The first tests read every .ts, .tsx and .css file under src and packages,
// without tests, declaration files, build output and retro.css. They look for
// italic type, a weight of 800 or more, the display face and a font stretch:
//   - as a class token in each string and template text, also in a cn() or
//     cva() list over several lines and in an @apply;
//   - as a style property: in a style object, as an attribute of an svg text,
//     and as a declaration in a stylesheet or in a text that holds CSS. The
//     short form `font` counts too.
// They do not know which element is a title, so they hold for every element.
// ALLOWED names the exceptions. The text of a JSX attribute that is not a class
// list (a description, a label) is not read, in quotes or as an expression. A
// value that the code puts together from parts is not seen.

import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();
const SKIP_DIRS = new Set(["node_modules", "__tests__", "tests", "dist", "build", "out", ".next", ".turbo", "coverage"]);
const RETRO = "packages/design/src/retro.css";

/** What a file may hold, and how often. */
const ALLOWED: Record<string, { finds: Record<string, number>; why: string }> = {
  "packages/agents/src/markdown-render-core.ts": {
    finds: { italic: 2 },
    why: "emphasis (em) and the quote of markdown text",
  },
  "packages/extensions/src/screens/marketplace-listing-card.tsx": {
    finds: { "font-display": 1 },
    why: "the price of a card: upright, no title",
  },
  "src/app/globals.css": {
    finds: { "font-style: italic": 1 },
    why: "emphasis (em) in markdown text",
  },
};

/** The class tokens of a text. A `=`, a quote or a `>` in brackets belongs to its token. */
function tokensOf(text: string): string[] {
  const tokens = [""];
  let depth = 0;
  for (const sign of text) {
    if (/\s/.test(sign) || (depth === 0 && /["'`<>=;]/.test(sign))) {
      tokens.push("");
      depth = 0;
      continue;
    }
    if (sign === "[" || sign === "(") depth += 1;
    else if (sign === "]" || sign === ")") depth = Math.max(0, depth - 1);
    tokens[tokens.length - 1] += sign;
  }
  return tokens.filter(Boolean);
}

/** The class without its variants (`md:`, `[&_h1]:`) and without `!`. */
function bareClass(token: string): string {
  let depth = 0;
  let start = 0;
  for (let i = 0; i < token.length; i += 1) {
    const sign = token[i];
    if (sign === "[" || sign === "(") depth += 1;
    else if (sign === "]" || sign === ")") depth -= 1;
    else if (sign === ":" && depth === 0 && token[i + 1] !== "/") start = i + 1;
  }
  return token.slice(start).replace(/^!|!$/g, "");
}

const HEAVY = /^(?:[89]\d\d|1000|bolder)$/;
const DISPLAY = /--font-(?:pack-)?display\b/;

/** True when a declaration sets the type that belongs to the theme. */
function isThemeDeclaration(property: string, value: string): boolean {
  const words = value.replace(/!important/, "").split(/[\s_/,]+/).filter(Boolean);
  if (property === "font-style") return words.some((word) => /^(?:italic|oblique)$/.test(word));
  if (property === "font-weight") return words.some((word) => HEAVY.test(word));
  if (property === "font-family") return DISPLAY.test(value);
  if (property === "font") return DISPLAY.test(value) || words.some((word) => /^(?:italic|oblique)$/.test(word) || HEAVY.test(word));
  return property === "font-stretch" || property === "font-variation-settings";
}

function isThemeClass(token: string): boolean {
  const name = bareClass(token);
  const declaration = /^\[([a-z-]+):(.*)\]$/.exec(name);
  return (
    /^(?:italic|oblique|font-display|font-extrabold|font-black|font-stretch-.+)$/.test(name) ||
    /^font-\[(?:weight:)?(?:[89]\d\d|1000)\]$/.test(name) ||
    (/^font-[[(]/.test(name) && DISPLAY.test(name)) ||
    (declaration !== null && isThemeDeclaration(declaration[1]!, declaration[2]!))
  );
}

/** Each find of a stylesheet, as `property: value` or as the class of an @apply. */
function findsOfCss(css: string): string[] {
  return css
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split(/[{};]/)
    .flatMap((part) => {
      const apply = /^\s*@apply\s+([\s\S]+)$/.exec(part);
      if (apply) return tokensOf(apply[1]!).filter(isThemeClass).map(bareClass);
      const declaration = /^\s*(font[a-z-]*)\s*:\s*([\s\S]+?)\s*$/.exec(part);
      return declaration && isThemeDeclaration(declaration[1]!, declaration[2]!) ? [`${declaration[1]}: ${declaration[2]}`] : [];
    });
}

const cssName = (name: string) => name.replace(/^["']|["']$/g, "").replace(/[A-Z]/g, (sign) => `-${sign.toLowerCase()}`);
const isFontProperty = (name: string) => /^font(?:-(?:style|weight|family|stretch|variation-settings))?$/.test(name);

/** Each find of one source text, by its class token or style property. */
function findsOf(source: string, fileName: string): string[] {
  const finds: string[] = [];
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);

  /** The value of a style property: each text and number in it, so both sides of a condition. */
  const readValue = (property: string, node: ts.Node): void => {
    const value = ts.isStringLiteralLike(node) || ts.isNumericLiteral(node) || ts.isTemplateLiteralToken(node) ? node.text : null;
    if (value !== null && isThemeDeclaration(property, value)) finds.push(property);
    ts.forEachChild(node, (child) => readValue(property, child));
  };

  /** `reads` is false in an attribute that holds no class list: a text there is words for a person. */
  const visit = (node: ts.Node, reads: boolean): void => {
    let inside = reads;
    if (ts.isJsxAttribute(node)) {
      const name = cssName(node.name.getText(file));
      if (isFontProperty(name) && node.initializer) return readValue(name, node.initializer);
      inside = /class/i.test(name);
    } else if (ts.isPropertyAssignment(node) && !ts.isComputedPropertyName(node.name)) {
      const name = cssName(node.name.getText(file));
      if (isFontProperty(name)) return readValue(name, node.initializer);
      if (/class/i.test(name)) inside = true;
    } else if (ts.isBinaryExpression(node) && ts.isPropertyAccessExpression(node.left)) {
      const name = cssName(node.left.name.text);
      if (isFontProperty(name) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) return readValue(name, node.right);
    } else if (ts.isFunctionLike(node) || ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node)) {
      inside = true;
    } else if (ts.isCallExpression(node) && /^(?:cn|cx|clsx|cva|tv|twMerge|twJoin)$/.test(node.expression.getText(file))) {
      inside = true;
    }
    if (reads && (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node))) {
      const css = node.text.replace(/style="([^"]*)"/g, "{$1}");
      finds.push(...findsOfCss(css));
      // A declaration is counted above; its words are no class tokens.
      const words = css.replace(/(^|[\s{;])font[a-z-]*\s*:[^;{}]*/g, "$1");
      finds.push(...tokensOf(words).filter(isThemeClass).map(bareClass));
    }
    ts.forEachChild(node, (child) => visit(child, inside));
  };
  visit(file, true);
  return finds;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return SKIP_DIRS.has(entry.name) ? [] : sourceFiles(path);
    return /\.(?:tsx?|css)$/.test(entry.name) && !/\.(?:test|spec|d)\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

const count = (finds: string[]) =>
  finds.reduce<Record<string, number>>((all, find) => ({ ...all, [find]: (all[find] ?? 0) + 1 }), {});

describe("the source files and stylesheets of src and packages", () => {
  it("write no italic type, no weight of 800 or more, no display face and no font stretch, except in the files of ALLOWED", () => {
    const files = ["src", "packages"].flatMap((dir) => sourceFiles(join(ROOT, dir))).filter((path) => relative(ROOT, path) !== RETRO);
    expect(files.length).toBeGreaterThan(1000);
    expect(files.filter((path) => path.endsWith(".css")).length).toBeGreaterThan(5);
    const found: Record<string, Record<string, number>> = {};
    for (const path of files) {
      const source = readFileSync(path, "utf8");
      if (!/italic|oblique|font/i.test(source)) continue;
      const finds = path.endsWith(".css") ? findsOfCss(source) : findsOf(source, path);
      if (finds.length > 0) found[relative(ROOT, path)] = count(finds);
    }
    expect(found).toEqual(Object.fromEntries(Object.entries(ALLOWED).map(([path, { finds }]) => [path, finds])));
  }, 60_000);

  it.each([
    ["a class list", '<h1 className="font-display text-lg" />', ["font-display"]],
    ["a cn() list over several lines", 'const a = <h2 className={cn(\n  "min-w-0",\n  open &&\n    "font-extrabold italic",\n)} />;', ["font-extrabold", "italic"]],
    ["a constant", 'const TITLE = "text-lg md:italic";', ["italic"]],
    ["a template text", "const a = `<h1 class=\"${size} font-black\">`;", ["font-black"]],
    ["a bracket class", 'const a = cn("font-[850] [font-style:italic] [&_h1]:font-[family-name:var(--font-display)]");', ["font-[850]", "[font-style:italic]", "font-[family-name:var(--font-display)]"]],
    ["the short form in a bracket class", 'const a = cn("[font:italic_600_1rem/1_serif]");', ["[font:italic_600_1rem/1_serif]"]],
    ["a variant with a =", 'const a = cn("data-[state=active]:font-extrabold aria-[sort=\'up\']:italic [&>h1]:font-black");', ["font-extrabold", "italic", "font-black"]],
    ["a style object", 'const a = <h1 style={{ fontStyle: "italic", fontWeight: 800 }} />;', ["font-style", "font-weight"]],
    ["both sides of a condition", "const a = { fontWeight: open ? 600 : 900 };", ["font-weight"]],
    ["the short form in a style object", 'const a = { font: "italic 600 1rem serif" };', ["font"]],
    ["a style that the code sets", 'title.style.fontStyle = "italic";', ["font-style"]],
    ["an svg text", '<text fontStyle="italic" fontWeight={800} />', ["font-style", "font-weight"]],
    ["a text that holds CSS", 'const a = `h1 { font-weight: 800 } <p style="font-style: italic">`;', ["font-weight: 800", "font-style: italic"]],
    ["a class list in the object of another attribute", '<Card titleProps={{ className: "italic" }} icon={<b className="font-black" />} draw={() => cn("oblique")} />', ["italic", "font-black", "oblique"]],
    ["not: other type", '<h1 className="font-sans font-semibold not-italic italic-overhang-safe" style={{ fontWeight: 600, fontFamily: "var(--font-sans)" }} />', []],
    ["not: words in quotes", '<h1 title="burgundy italic 800" />', []],
    ["not: words in an expression", '<h1 title={"burgundy italic"} aria-label={open ? `italic ${name}` : "oblique"} />', []],
  ])("the reader finds the type in %s", (_name, source, finds) => {
    expect(findsOf(source, "sample.tsx")).toEqual(finds);
  });

  it("the reader finds the type in a stylesheet", () => {
    const css = `
      /* font-style: italic */
      h1 { font-style: italic; font-weight: 800 }
      @media (width > 1px) { h2 { font: oblique 1rem serif; &:hover { font-weight: bolder } } }
      h3 { font-family: var(--font-display, serif); font-stretch: 110%; @apply text-lg md:italic; }
      h4 { font-weight: 600; font-family: var(--font-sans); --font-display: serif }`;
    expect(findsOfCss(css)).toEqual([
      "font-style: italic",
      "font-weight: 800",
      "font: oblique 1rem serif",
      "font-weight: bolder",
      "font-family: var(--font-display, serif)",
      "font-stretch: 110%",
      "italic",
    ]);
  });
});

const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

/** Each element of a file that has the attribute, with the classes of its list that set the type. */
function typeOfElements(path: string, attribute: string, value: string): string[] {
  const file = ts.createSourceFile(path, read(path), ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const attributes = new Map(node.attributes.properties.filter(ts.isJsxAttribute).map((entry) => [entry.name.getText(file), entry.initializer]));
      const mark = attributes.get(attribute);
      if (mark && ts.isStringLiteral(mark) && mark.text === value) {
        const classes: string[] = [];
        const collect = (part: ts.Node): void => {
          if (ts.isStringLiteralLike(part)) classes.push(...tokensOf(part.text));
          ts.forEachChild(part, collect);
        };
        const list = attributes.get("className");
        if (list) collect(list);
        found.push(classes.filter((name) => /^(?:font|leading|tracking)-|^(?:not-)?italic$|^text-(?!(?:muted-)?foreground$|center$|balance$)/.test(bareClass(name))).join(" "));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/** Each title outside the page header: its file, and the type of each element that draws it. An empty text is the type of the stock part (the title of a dialog, the initials of an avatar). */
const TITLES: Array<[mark: string, path: string, type: string[]]> = [
  ['data-slot="chat-greeting"', "packages/chat/src/chat-page.tsx", ["font-sans font-semibold text-hero-title"]],
  ['data-slot="extension-card-chip-name"', "src/components/extension-card.tsx", ["font-sans text-page-title-sm font-semibold leading-tight tracking-tight"]],
  ['data-slot="extension-card-chip-name"', "packages/sdk-ui/src/extension-card.tsx", ["font-sans text-[20px] font-semibold leading-tight tracking-tight"]],
  ['data-slot="extension-card-name"', "src/components/extension-card.tsx", ["font-sans text-listing-title font-semibold"]],
  ['data-slot="extension-card-name"', "packages/sdk-ui/src/extension-card.tsx", ["font-sans text-listing-title font-semibold"]],
  ['data-slot="extension-settings-name"', "packages/extensions/src/screens/extension-settings-view.tsx", ["font-sans text-page-title-md font-semibold tracking-normal"]],
  ['data-slot="fixture-wordmark"', "src/app/design-fixtures/sidebar-fixture.tsx", ["font-sans text-base font-semibold tracking-tight", "font-sans text-sm font-semibold", "font-sans text-base font-semibold tracking-tight"]],
  ['data-slot="marketplace-modal-name"', "packages/extensions/src/screens/marketplace-detail-modal.tsx", ["font-sans text-page-title-md font-semibold tracking-normal"]],
  // 36px, line height 1, weight 600.
  ['data-slot="marketplace-rating-average"', "packages/extensions/src/screens/marketplace-detail-modal.tsx", ["font-sans text-4xl leading-none font-semibold"]],
  ['data-slot="marketplace-review-initials"', "packages/extensions/src/screens/marketplace-detail-modal.tsx", [""]],
  ['data-slot="scope-assignment-name"', "src/components/scope-assignment/scope-assignment-page.tsx", ["font-sans text-page-title-md font-semibold tracking-normal"]],
  ['data-title="connector-confirm"', "src/components/extensions/schema-config-connector-form.tsx", [""]],
];

/** The files that draw a hint in a list ("No results", "Loading"), and how many. */
const HINTS: Array<[path: string, hints: number]> = [
  ["packages/metric-cost-api/src/components/cost-by-provider-table.tsx", 1],
  ["packages/metric-cost-api/src/components/legacy-cost-list.tsx", 1],
  ["packages/sdk-ui/src/access-combobox.tsx", 1],
  ["packages/sdk-ui/src/permissions-panel.tsx", 2],
  ["src/components/entity-search-combobox.tsx", 2],
  ["src/components/permissions-form-draft.tsx", 2],
  ["src/components/resource-ownership-panel.tsx", 1],
];

describe("retro.css", () => {
  const css = read(RETRO).replace(/\/\*[\s\S]*?\*\//g, "");
  const [, selectors, body] = css.match(/\[data-theme="retro"\] :is\(([^()]*data-slot="chat-greeting"[^()]*)\)\s*\{([^}]*)\}/) ?? ["", "", ""];

  it("draws exactly the marks of TITLES in the display face, italic, at weight 800", () => {
    expect(selectors.split(",").map((selector) => selector.trim())).toEqual([...new Set(TITLES.map(([mark]) => `[${mark}]`))]);
    expect(body.trim().split(/;\s*/).filter(Boolean)).toEqual([
      "font-family: var(--font-display)",
      "font-style: italic",
      "font-weight: 800",
    ]);
  });

  it("draws the hints of the lists in italic type; they hold the mark data-hint", () => {
    expect(css).toMatch(/\[data-theme="retro"\] \[data-hint\] \{\s*font-style: italic;\s*\}/);
    for (const [path, hints] of HINTS) expect(typeOfElements(path, "data-hint", ""), path).toHaveLength(hints);
  });
});

describe("the titles in the default theme", () => {
  it.each(TITLES)("%s in %s has its type", (mark, path, type) => {
    const [, attribute, value] = /^([a-z-]+)="([a-z-]+)"$/.exec(mark)!;
    expect(typeOfElements(path, attribute!, value!)).toEqual(type);
  });
});

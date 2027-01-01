// cinatra#6724: the theme sets the type of a title, not the component. The
// components hold the upright type of the default theme; retro.css draws the
// display face, italic, at weight 800.
//
// The first tests read the .ts, .tsx and .css files under src and packages,
// without tests, declaration files, build output and retro.css. They read type
// only where it is written:
//   - in a class list: className and class, the arguments of cn(), cva() and
//     classList.add(), class="..." in HTML text, and @apply;
//   - in a style property: fontStyle, fontWeight, font, fontFamily,
//     fontStretch and fontVariationSettings, and a declaration of a stylesheet.
// A constant of the same file counts where it is used. No other string is read.
// ALLOWED names the exceptions.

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

/** True when a style property has a value that belongs to the theme. */
function isThemeType(property: string, value: string): boolean {
  const style = /(?<![\w-])(?:italic|oblique)(?![\w-])/.test(value);
  const weight = /(?<![\w.-])(?:[89]\d\d|1000|bolder)(?![\w.%-])|--font-weight-(?:extrabold|black)\b/.test(value);
  const face = /--font-(?:pack-)?display\b/.test(value);
  if (property === "font-style") return style;
  if (property === "font-weight") return weight;
  if (property === "font-family") return face;
  return property === "font" ? style || weight || face : /^font-(?:stretch|variation-settings)$/.test(property);
}

/** The classes of a list that set such a type, without their variants (`md:`, `[&_h1]:`). */
function findsOfClasses(list: string): string[] {
  return list.split(/\s+/).flatMap((token) => {
    const [, name, value, property, text] =
      /(?:^|:)!?(italic|oblique|font-(?:display|extrabold|black)|font-stretch-\S+|font-[[(](\S+)[\])]|\[(font[a-z-]*):(\S+)\])!?$/.exec(token) ?? [];
    if (!name) return [];
    const bracket = value ?? text;
    return bracket === undefined || isThemeType(property ?? "font", bracket.replaceAll("_", " ")) ? [name] : [];
  });
}

/** The finds of a stylesheet: `property: value`, or the class of an @apply. A @font-face names a file, no type. */
function findsOfCss(css: string): string[] {
  return css.replace(/\/\*[\s\S]*?\*\/|@font-face\s*\{[^}]*\}/g, "").split(/[{};]/).flatMap((part) => {
    const [, name, value] = /^\s*(@apply|font[a-z-]*)\s*:?\s*([\s\S]+?)\s*$/.exec(part) ?? [];
    if (!name || !value) return [];
    if (name === "@apply") return findsOfClasses(value);
    return isThemeType(name, value) ? [`${name}: ${value}`] : [];
  });
}

const CLASS_CALL = /^(?:cn|cx|clsx|cva|tv|twMerge|twJoin)$|\.classList\.(?:add|toggle|replace)$/;

/** All nodes of a source text, and a function that gives the strings that a value can be. */
function parse(source: string, fileName: string) {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const nameOf = (node: ts.Node | undefined) => node?.getText(file).replace(/["']/g, "") ?? "";
  const nodes: ts.Node[] = [];
  // The constants of the file: `TITLE`, and `SIZE.lg` for each entry of an object.
  const constants = new Map<string, ts.Node[]>();
  const keep = (name: string, node: ts.Node) => constants.set(name, [...(constants.get(name) ?? []), node]);
  const collect = (node: ts.Node): void => {
    nodes.push(node);
    if (ts.isVariableDeclaration(node) && node.initializer) {
      let value = node.initializer;
      while (ts.isAsExpression(value) || ts.isSatisfiesExpression(value)) value = value.expression;
      keep(nameOf(node.name), value);
      const entries = ts.isObjectLiteralExpression(value) ? value.properties.filter(ts.isPropertyAssignment) : [];
      for (const entry of entries) keep(`${nameOf(node.name)}.${nameOf(entry.name)}`, entry.initializer);
    }
    ts.forEachChild(node, collect);
  };
  collect(file);

  /** `seen` holds the nodes that are read already. */
  const stringsOf = (node: ts.Node | undefined, seen: Set<ts.Node>): string[] => {
    if (!node || seen.has(node) || ts.isTypeNode(node) || ts.isBlock(node)) return [];
    seen.add(node);
    const all = (parts: readonly (ts.Node | undefined)[]) => parts.flatMap((part) => stringsOf(part, seen));
    if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) return [node.text];
    if (ts.isTemplateExpression(node)) return [textOf(node), ...all(node.templateSpans.map((span) => span.expression))];
    if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) return all(constants.get(nameOf(node)) ?? []);
    if (ts.isElementAccessExpression(node)) return all([node.expression]);
    if (ts.isPropertyAssignment(node)) return /^(?:default|compound)Variants$/.test(nameOf(node.name)) ? [] : all([node.initializer]);
    // A condition and a comparison are no value.
    if (ts.isConditionalExpression(node)) return all([node.whenTrue, node.whenFalse]);
    if (ts.isBinaryExpression(node)) {
      const sign = nameOf(node.operatorToken);
      return sign === "&&" ? all([node.right]) : ["||", "??", "+"].includes(sign) ? all([node.left, node.right]) : [];
    }
    if (ts.isCallExpression(node)) {
      // In cn({ italic: open }) the name is the class. In [...].join(" ") the list is before the dot.
      const names = node.arguments.filter(ts.isObjectLiteralExpression).flatMap((part) => part.properties.map((entry) => nameOf(entry.name)));
      if (CLASS_CALL.test(nameOf(node.expression))) return [...all(node.arguments), ...names];
      return ts.isPropertyAccessExpression(node.expression) ? all([node.expression.expression]) : [];
    }
    return all(node.getChildren(file));
  };
  return { nodes, nameOf, stringsOf };
}

/** The text of a string. In a template the number of each expression is in its place. */
const textOf = (node: ts.Node) =>
  ts.isTemplateExpression(node)
    ? node.head.text + node.templateSpans.map((span, at) => `\${${at}}${span.literal.text}`).join("")
    : ts.isStringLiteralLike(node) ? node.text : "";

/** The finds of a source text, by class or by style property. */
function findsOf(source: string, fileName: string): string[] {
  const { nodes, nameOf, stringsOf } = parse(source, fileName);
  const seen = new Set<ts.Node>();
  const classes = (node: ts.Node | undefined) => stringsOf(node, seen).flatMap(findsOfClasses);
  return nodes.flatMap((node) => {
    if (ts.isCallExpression(node)) return CLASS_CALL.test(nameOf(node.expression)) ? classes(node) : [];
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
      const spans = ts.isTemplateExpression(node) ? node.templateSpans : [];
      return [...textOf(node).matchAll(/\bclass="([^"]*)"/g)].flatMap(([, list]) => [
        ...findsOfClasses(list!),
        ...[...list!.matchAll(/\$\{(\d+)\}/g)].flatMap(([, at]) => classes(spans[Number(at)]?.expression)),
      ]);
    }
    const assigns = ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(node.left);
    const [name, value] =
      ts.isJsxAttribute(node) || ts.isPropertyAssignment(node) || ts.isParameter(node) ? [nameOf(node.name), node.initializer]
      : ts.isBindingElement(node) ? [nameOf(node.propertyName ?? node.name), node.initializer]
      : ts.isShorthandPropertyAssignment(node) ? [nameOf(node.name), node.name]
      : assigns ? [(node.left as ts.PropertyAccessExpression).name.text, node.right]
      : [""];
    if (/class(?:names?|es)?$/i.test(name)) return classes(value);
    const property = name.replace(/[A-Z]/g, (sign) => `-${sign.toLowerCase()}`);
    if (!/^font(?:-(?:style|weight|family|stretch|variation-settings))?$/.test(property)) return [];
    return stringsOf(value, seen).filter((text) => isThemeType(property, text)).map(() => property);
  });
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

  it.each<[source: string, finds: string[]]>([
    // Class lists.
    ['<h1 className="font-display text-lg" />', ["font-display"]],
    ['<Card titleClassName="italic" parts={{ className: "font-black" }} />', ["italic", "font-black"]],
    ['cn(\n  "min-w-0",\n  open &&\n    "font-extrabold italic",\n)', ["font-extrabold", "italic"]],
    ['const title = "text-lg font-black"; const a = <h1 className={cn("min-w-0", title)} />;', ["font-black"]],
    ['const SIZE = { sm: "text-sm", lg: "font-extrabold" } as const; cn(SIZE[size]);', ["font-extrabold"]],
    ['cva("oblique", { variants: { size: { lg: "font-black" } }, defaultVariants: { size: "italic" } })', ["oblique", "font-black"]],
    ["cn({ italic: open })", ["italic"]],
    ['<Link className={({ isActive }) => (isActive ? "italic" : "")} />', ["italic"]],
    ['<h1 className={["text-lg", "italic"].join(" ")} />', ["italic"]],
    ['const Title = ({ className = "font-black", titleClassName: title = "italic" }) => <h1 className={cn(className, title)} />;', ["font-black", "italic"]],
    ['title.classList.add("text-lg", "italic");', ["italic"]],
    ['<h1 className={`text-lg italic ${open ? "font-black" : ""}`} />', ["italic", "font-black"]],
    ['const LIST = "italic"; const a = `<h1 class="${LIST} font-black">`;', ["font-black", "italic"]],
    ['cn("md:italic [&>h1]:font-black data-[state=active]:font-extrabold aria-[sort=\'up\']:oblique")', ["italic", "font-black", "font-extrabold", "oblique"]],
    ['cn("font-[900] font-[var(--font-weight-black)] font-(--font-weight-extrabold)")', ["font-[900]", "font-[var(--font-weight-black)]", "font-(--font-weight-extrabold)"]],
    ['cn("[font-style:italic] [font:italic_600_1rem/1_serif]")', ["[font-style:italic]", "[font:italic_600_1rem/1_serif]"]],
    ['cn("[&_h1]:font-[family-name:var(--font-display)]")', ["font-[family-name:var(--font-display)]"]],
    // Style properties.
    ['<h1 style={{ fontStyle: "italic", fontWeight: 800 }} />', ["font-style", "font-weight"]],
    ['<h1 style={{ fontWeight: open ? 600 : "var(--font-weight-extrabold)" }} />', ["font-weight"]],
    ['const TITLE = { fontWeight: "var(--font-weight-black)" }; const a = <h1 style={{ ...TITLE, color }} />;', ["font-weight"]],
    ['const fontWeight = "bolder"; const a = { fontWeight };', ["font-weight"]],
    ['const a = { font: "italic 600 1rem serif" };', ["font"]],
    ['<text fontStyle="oblique" fontWeight={900} />', ["font-style", "font-weight"]],
    ['title.style.fontStyle = "italic";', ["font-style"]],
    // Correct code: other type, and the words in other strings.
    ['<h1 className="font-sans font-semibold not-italic italic-overhang-safe font-[650]" />', []],
    ['<h1 style={{ font: "600 1rem serif", fontWeight: "var(--font-weight-semibold)", fontFamily: "var(--font-sans)" }} />', []],
    ['const a = { value: "italic", label: "italic text" };', []],
    ['type Mark = "bold" | "italic";', []],
    ['editor.isActive("italic")', []],
    ['<b className={editor.isActive("italic") ? "bg-muted" : ""} />', []],
    ['const MARK = { value: "italic", list: "underline" }; cn(MARK.list, MARK.value === mark ? "px-1" : "px-2");', []],
    ['cn(mark === "italic" && "underline", toggleVariants({ mark: "italic" }))', []],
    ['<h1 title="burgundy italic 800" aria-label={open ? `italic ${name}` : "oblique"} />', []],
  ])("%s", (source, finds) => {
    expect(findsOf(source, "sample.tsx")).toEqual(finds);
  });

  it.each<[css: string, finds: string[]]>([
    ["h1 { font-style: italic; font-weight: 800 }", ["font-style: italic", "font-weight: 800"]],
    ["h1 { font-weight: var(--font-weight-extrabold); &:hover { font-weight: var(--font-weight-black) } }", ["font-weight: var(--font-weight-extrabold)", "font-weight: var(--font-weight-black)"]],
    ["@media (width > 1px) { h2 { font: oblique 1rem serif; font-weight: bolder } }", ["font: oblique 1rem serif", "font-weight: bolder"]],
    ["h3 { font-family: var(--font-display, serif); font-stretch: 110%; @apply text-lg md:italic; }", ["font-family: var(--font-display, serif)", "font-stretch: 110%", "italic"]],
    ["@font-face { font-family: Geist; font-style: italic; font-weight: 100 900 } h4 { font-weight: 900 }", ["font-weight: 900"]],
    ["/* font-style: italic */ h4 { font-style: normal; font-weight: 600; font-family: var(--font-sans); --font-display: serif }", []],
  ])("%s", (css, finds) => {
    expect(findsOfCss(css)).toEqual(finds);
  });
});

const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

const TYPE_CLASS = /^(?:font|leading|tracking)-|^(?:not-)?italic$|^text-(?!(?:muted-)?foreground$|center$|balance$)/;

/** Each element of a file that has the attribute, with the classes of its list that set the type. */
function typeOfElements(path: string, attribute: string, value: string): string[] {
  const { nodes, nameOf, stringsOf } = parse(read(path), path);
  return nodes.filter(ts.isJsxAttributes).flatMap((node) => {
    const attributes = new Map(node.properties.filter(ts.isJsxAttribute).map((entry) => [nameOf(entry.name), entry.initializer]));
    const mark = attributes.get(attribute);
    if (!mark || !ts.isStringLiteral(mark) || mark.text !== value) return [];
    const classes = stringsOf(attributes.get("className"), new Set()).flatMap((list) => list.split(/\s+/));
    return [classes.filter((name) => TYPE_CLASS.test(name.replace(/^.*:/, ""))).join(" ")];
  });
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

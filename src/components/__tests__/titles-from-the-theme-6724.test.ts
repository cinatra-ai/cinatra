// cinatra#6724: the theme sets the type of a title, not the component. The
// components hold the upright type of the default theme; retro.css draws the
// display face, italic, at weight 800.
//
// The first test reads the text of every .ts and .tsx file under src and
// packages, without tests, declaration files and build output. It looks at two
// things:
//   - each string and template text, also in a cn() or cva() list over several
//     lines: no class token for italic type, for a weight of 800 or more, for
//     the display face or for a font stretch;
//   - each style property (fontStyle, fontWeight, fontFamily, fontStretch):
//     no such value.
// It does not know which element is a title, so it holds for every element.
// ALLOWED names the exceptions. A text of a JSX attribute that is not a class
// list (a description, a label) is not read. A value that the code computes is
// not seen.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();
const SKIP_DIRS = new Set(["node_modules", "__tests__", "tests", "dist", "build", "out", ".next", ".turbo", "coverage"]);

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
};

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

function isThemeType(token: string): boolean {
  const name = bareClass(token);
  return (
    /^(?:italic|oblique|font-display|font-extrabold|font-black|font-stretch-.+)$/.test(name) ||
    /^font-\[(?:weight:)?(?:[89]\d\d|1000)\]$/.test(name) ||
    /^font-(?:\[|\().*--font-(?:pack-)?display/.test(name) ||
    /^\[font-style:(?:italic|oblique)/.test(name) ||
    /^\[font-weight:(?:[89]\d\d|1000|bolder)\]$/.test(name) ||
    /^\[font-stretch:/.test(name) ||
    /^\[font-family:.*--font-(?:pack-)?display/.test(name)
  );
}

function themeTypeOfStyle(name: string, value: string): boolean {
  const text = value.replace(/^["'`]|["'`]$/g, "");
  if (name === "fontStyle") return /^(?:italic|oblique)/.test(text);
  if (name === "fontWeight") return /^(?:[89]\d\d|1000|bolder)$/.test(text);
  if (name === "fontFamily") return /--font-(?:pack-)?display/.test(text);
  return name === "fontStretch";
}

/** Each find of one source text, by its class token or style property. */
function findsOf(source: string, fileName: string): string[] {
  const finds: string[] = [];
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const readText = (text: string) => {
    for (const token of text.split(/[\s"'`<>=]+/)) if (isThemeType(token)) finds.push(bareClass(token));
  };
  const visit = (node: ts.Node): void => {
    if (ts.isJsxAttribute(node) && node.initializer && ts.isStringLiteral(node.initializer)) {
      if (/class/i.test(node.name.getText(file))) readText(node.initializer.text);
      return;
    }
    if (ts.isPropertyAssignment(node) && !ts.isComputedPropertyName(node.name)) {
      const name = node.name.getText(file).replace(/^["']|["']$/g, "");
      if (themeTypeOfStyle(name, node.initializer.getText(file))) finds.push(name);
      if (/^font(?:Style|Weight|Family|Stretch)$/.test(name)) return;
    }
    if (
      ts.isStringLiteralLike(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      readText(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return finds;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return SKIP_DIRS.has(entry.name) ? [] : sourceFiles(path);
    return /\.tsx?$/.test(entry.name) && !/\.(?:test|spec|d)\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

const count = (finds: string[]) =>
  finds.reduce<Record<string, number>>((all, find) => ({ ...all, [find]: (all[find] ?? 0) + 1 }), {});

describe("the source files of src and packages", () => {
  it("write no italic type, no weight of 800 or more, no display face and no font stretch, except in the files of ALLOWED", () => {
    const files = ["src", "packages"].flatMap((dir) => sourceFiles(join(ROOT, dir)));
    expect(files.length).toBeGreaterThan(1000);
    const found: Record<string, Record<string, number>> = {};
    for (const path of files) {
      const source = readFileSync(path, "utf8");
      if (!/italic|oblique|display|extrabold|font-black|font-\[|font-stretch|\[font-|font(?:Style|Weight|Family|Stretch)/.test(source)) continue;
      const finds = findsOf(source, path);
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
    ["a style property", 'const a = <h1 style={{ fontStyle: "italic", fontWeight: 800 }} />;', ["fontStyle", "fontWeight"]],
    ["not: other type and other names", 'const a = <h1 title="burgundy italic 800" className="font-sans font-semibold not-italic italic-overhang-safe" style={{ fontWeight: 600 }} />;', []],
  ])("the reader finds the type in %s", (_name, source, finds) => {
    expect(findsOf(source, "sample.tsx")).toEqual(finds);
  });
});

const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const withoutComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");

describe("src/app/globals.css", () => {
  it("sets italic type for the em of markdown text only, and no display face and no weight of 800 or more", () => {
    const css = withoutComments(read("src/app/globals.css"));
    const italic = [...css.matchAll(/([^{}]*)\{[^{}]*font-style:\s*(?:italic|oblique)[^{}]*\}/g)].map((rule) => rule[1].trim().replace(/\s+/g, " "));
    expect(italic).toEqual([".markdown-body em, [data-markdown-body] em, .prose em"]);
    expect(css).not.toContain("var(--font-display)");
    expect(css).not.toMatch(/font-weight:\s*(?:[89]\d\d|1000|bolder)/);
  });
});

/** Each title outside the page header, and the files that draw it. */
const TITLES: Array<[mark: string, files: string[]]> = [
  ['data-slot="chat-greeting"', ["packages/chat/src/chat-page.tsx"]],
  ['data-slot="extension-card-chip-name"', ["src/components/extension-card.tsx", "packages/sdk-ui/src/extension-card.tsx"]],
  ['data-slot="extension-card-name"', ["src/components/extension-card.tsx", "packages/sdk-ui/src/extension-card.tsx"]],
  ['data-slot="extension-settings-name"', ["packages/extensions/src/screens/extension-settings-view.tsx"]],
  ['data-slot="fixture-wordmark"', ["src/app/design-fixtures/sidebar-fixture.tsx"]],
  ['data-slot="marketplace-detail-title"', ["src/components/marketplace-detail-header.tsx"]],
  ['data-slot="marketplace-modal-name"', ["packages/extensions/src/screens/marketplace-detail-modal.tsx"]],
  ['data-slot="marketplace-rating-average"', ["packages/extensions/src/screens/marketplace-detail-modal.tsx"]],
  ['data-slot="marketplace-review-initials"', ["packages/extensions/src/screens/marketplace-detail-modal.tsx"]],
  ['data-slot="scope-assignment-name"', ["src/components/scope-assignment/scope-assignment-page.tsx"]],
  ['data-title="connector-confirm"', ["src/components/extensions/schema-config-connector-form.tsx"]],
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
  const css = withoutComments(read("packages/design/src/retro.css"));
  const [, selectors, body] = css.match(/\[data-theme="retro"\] :is\(([^()]*data-slot="chat-greeting"[^()]*)\)\s*\{([^}]*)\}/) ?? ["", "", ""];

  it("draws exactly the marks of TITLES in the display face, italic, at weight 800", () => {
    expect(selectors.split(",").map((selector) => selector.trim())).toEqual(TITLES.map(([mark]) => `[${mark}]`));
    expect(body.trim().split(/;\s*/).filter(Boolean)).toEqual([
      "font-family: var(--font-display)",
      "font-style: italic",
      "font-weight: 800",
    ]);
  });

  it("draws the hints of the lists in italic type; they hold the mark data-hint", () => {
    expect(css).toMatch(/\[data-theme="retro"\] \[data-hint\] \{\s*font-style: italic;\s*\}/);
    for (const [path, hints] of HINTS) expect(read(path).split('data-hint=""').length - 1, path).toBe(hints);
  });

  it.each(TITLES)("%s stands in each file that draws the title", (mark, files) => {
    for (const path of files) {
      expect(existsSync(join(ROOT, path)), path).toBe(true);
      expect(read(path), path).toContain(mark);
    }
  });
});

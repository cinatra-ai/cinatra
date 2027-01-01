// One look for each text link of the application: the action colour and a line
// at 70% of it, full under the pointer and on keyboard focus. The look is the
// utility `link-text` of packages/design/src/theme.css.
//
// This test compiles the classes with Tailwind and compares the declarations, and
// it reads each link of the source files (see `faults`). It does not measure what a
// browser draws.
//
//   pnpm exec vitest run src/components/__tests__/one-link-look.test.ts

import { readFileSync } from "node:fs";

import { compile } from "tailwindcss";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { AUTH_VIEW_CLASS_NAMES, AUTH_VIEW_CLASS_NAMES_BELOW_FIELD } from "@/lib/password-toggle-a11y";

import { listSourceFiles } from "../../../scripts/design/scan-raw-colors.mjs";

const read = (file: string) => readFileSync(file, "utf8");

/** The class names of a file: each word of a text that stands on one line, without the comments. */
const classNames = (file: string) =>
  read(file)
    .split("\n")
    .filter((line) => !/^\s*(\/\/|\/?\*)/.test(line))
    .flatMap((line) => line.match(/"[^"]*"|'[^']*'|`[^`]*`/g) ?? [])
    .flatMap((text) => text.slice(1, -1).split(/\s+/));

/** What the class gives to a link, as `state property: value`. */
async function look(className: string): Promise<string[]> {
  const sheets = ["node_modules/tailwindcss/theme.css", "packages/design/src/theme.css"].map(read);
  const { build } = await compile(`${sheets.join("\n")}\n@tailwind utilities;`);
  // The value for a browser without color-mix() stands before the block.
  const css = build([className]).split("@layer theme")[0]!.replace(/[^;{}]+;\s*(@supports[^{]+\{)/g, "$1");
  const rule = css.slice(css.indexOf("{", css.lastIndexOf("}\n.") + 1));
  const found: string[] = [];
  let state = "rest";
  for (const [, selector, declaration] of rule.matchAll(/&:(hover|focus-visible)|([\w-]+: [^;{}]+);/g)) {
    if (selector) state = selector;
    else found.push(`${state} ${declaration}`);
  }
  return found;
}

const LOOK = [
  "rest font-weight: inherit",
  "rest color: var(--primary)",
  "rest text-decoration-line: underline",
  "rest text-decoration-color: color-mix(in oklab, currentcolor 70%, transparent)",
  "rest text-underline-offset: auto",
  "hover text-decoration-color: currentcolor",
  "focus-visible text-decoration-color: currentcolor",
];

const STOCK = ["src/components/ui", "packages/sdk-ui/src/ui"];

/** Each kind of text link, the files that give it the look, how often, and the class. */
const KINDS: [kind: string, files: string[], times: number, className: string][] = [
  ["a link with its own class", ["packages/extensions/src/screens/vendor-text-link.tsx"], 1, "link-text"],
  ["a link in an alert", STOCK.map((ui) => `${ui}/alert.tsx`), 2, "[&_a:not([data-slot=button])]:link-text"],
  ["a link in an accordion", ["src/components/ui/accordion.tsx"], 1, "[&_a:not([data-slot=button])]:link-text"],
  ["a link in a dialog", STOCK.flatMap((ui) => [`${ui}/dialog.tsx`, `${ui}/alert-dialog.tsx`]), 1, "*:[a]:link-text"],
  ["a link in an empty state or a field", STOCK.flatMap((ui) => [`${ui}/empty.tsx`, `${ui}/field.tsx`]), 1, "[&>a]:link-text"],
  ["a link in a readme", ["src/components/marketplace-readme-section.tsx"], 2, "[&_a]:link-text"],
  ["a link in an answer", ["packages/agents/src/markdown-render-core.ts"], 1, "link-text"],
  ["the links of the sign-in library", ["src/lib/password-toggle-a11y.ts"], 1, "link-text!"],
];

/** Each line that is not the one of a text link: how often, and what it stands on. */
const NO_TEXT_LINK: Record<string, [times: number, what: string]> = {
  "packages/agents/src/agent-page-layout.tsx": [1, "the line above the title of a page, in the place of a breadcrumb"],
  "packages/agents/src/integration/renderers.tsx": [2, "the name that opens a row, and the title of a card"],
  "packages/agents/src/review-gate-states.tsx": [1, "a button (Refresh)"],
  "packages/agents/src/run-made-step-surface.tsx": [1, "a button with the look of a link (Open)"],
  "packages/chat/src/chat-messages-view.tsx": [1, "the name above a message"],
  "packages/chat/src/renderable-views/artifact-preview-card.tsx": [1, "the title of a card"],
  "packages/dashboards/src/components/cinatra-linked-table.tsx": [1, "the name that opens a row"],
  "packages/extensions/src/screens/marketplace-detail-modal.tsx": [2, "a button with the look of a link (More details)"],
  "packages/extensions/src/screens/marketplace-listing-card.tsx": [1, "the vendor in white on a coloured banner"],
  "packages/sdk-ui/src/ui/badge.tsx": [1, "the variant link of the stock part"],
  "packages/sdk-ui/src/ui/button.tsx": [1, "the variant link of the stock part"],
  "packages/skills/src/plugin-pages.tsx": [1, "the name that opens a row"],
  "packages/skills/src/skills-catalog-rows.tsx": [1, "the title of a card"],
  "src/app/configuration/permissions/page.tsx": [1, "the heads of a table"],
  "src/app/notifications/notifications-feed.tsx": [1, "a button (Try again)"],
  "src/components/artifacts/merge-proposals-mode.tsx": [1, "the name that opens a row"],
  "src/components/extensions/agent-all-card.tsx": [1, "a button with the look of a link (Settings)"],
  "src/components/scope-surfaces/scope-assistants-tab.tsx": [1, "a button with the look of a link (Settings)"],
  "src/components/sidebar-nav.tsx": [1, "a menu"],
  "src/components/ui/accordion.tsx": [1, "the trigger of an accordion"],
  "src/components/ui/badge.tsx": [1, "the variant link of the stock part"],
  "src/components/ui/button.tsx": [1, "the variant link of the stock part"],
};

/** The stock parts that give the look to a link inside them (KINDS). */
const PARTS = /^(Alert|AlertDialog|Dialog|Empty|Field)(Title|Description|Error)$|^AccordionContent$/;

/**
 * The one rule for a link that is written in a source file, and what breaks it.
 *
 * A link around words has `link-text`, or it stands in a stock part that gives
 * the look, or it shows another look under the pointer (a button, a menu, the name
 * that opens a row). Nothing beside `link-text` changes its colour, line or weight,
 * and an arrow in a text link stands in an inline-block, so it has no line.
 */
function faults(source: string): string[] {
  const file = ts.createSourceFile("x.tsx", source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX);
  const found: string[] = [];
  type Open = { tag: string; classes: string | null; names: string[] };
  const open = (node: ts.JsxElement): Open => {
    const { tagName, attributes } = node.openingElement;
    const props = attributes.properties.filter(ts.isJsxAttribute);
    const value = props.find((prop) => prop.name.getText(file) === "className")?.initializer;
    return {
      tag: tagName.getText(file),
      // null: the class is not a plain text, or it can come from outside.
      classes: value ? (ts.isStringLiteral(value) ? value.text : null) : attributes.properties.some(ts.isJsxSpreadAttribute) ? null : "",
      names: props.map((prop) => prop.name.getText(file)),
    };
  };
  const visit = (node: ts.Node, above: Open[], link: string | null) => {
    if (ts.isJsxElement(node)) {
      const own = open(node);
      if (/^(a|Link|AppRouteLink)$/.test(own.tag)) {
        const tokens = own.classes?.split(/\s+/) ?? [];
        const words = node.children.some((child) => (ts.isJsxText(child) ? /[\p{L}\p{N}]/u.test(child.text) : ts.isJsxExpression(child)));
        const at = `line ${file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1}`;
        const styled = tokens.includes("link-text") || above.some(({ tag }) => PARTS.test(tag));
        const other = tokens.some((name) => name.startsWith("hover:") && !(tokens.includes("text-primary") && name.startsWith("hover:text-")));
        if (styled) {
          const beside = tokens.filter((name) => /^(.+:)?(font-|(no-)?underline|decoration-|text-(?!(xs|sm)$))/.test(name));
          if (beside.length > 0) found.push(`${at}: ${beside.join(" ")} beside link-text`);
          link = at;
        } else if (own.classes !== null && words && !other && !above.at(-1)?.names.includes("asChild")) {
          found.push(`${at}: no link-text`);
        }
      } else if (own.classes?.split(/\s+/).includes("inline-block")) {
        link = null;
      }
      above = [...above, own];
    }
    if (link && (ts.isJsxText(node) || ts.isStringLiteral(node)) && /[\u2190-\u21ff]/.test(node.text)) found.push(`${link}: a line under the arrow`);
    ts.forEachChild(node, (child) => visit(child, above, link));
  };
  visit(file, [], null);
  return found;
}

describe("the one look of a text link", () => {
  it.each(KINDS)("%s", async (_kind, files, times, className) => {
    const important = className.endsWith("!") ? " !important" : "";
    expect(await look(className)).toEqual(LOOK.map((line) => line + important));
    for (const file of files) {
      expect([file, classNames(file).filter((name) => name === className).length]).toEqual([file, times]);
    }
  });

  it("a link in a document", () => {
    expect(read("src/app/globals.css")).toMatch(
      /\.markdown-body a,\s+\[data-markdown-body\] a,\s+\.prose a \{\s+@apply link-text;\s+\}/,
    );
  });

  it.each([
    ['<p>See <Link href="/a" className="link-text text-sm">the page</Link></p>', []],
    ['<Link href="/a" className="link-text">Back<span className="inline-block"> →</span></Link>', []],
    ['<AlertDescription><p><a href="/a">the page</a></p></AlertDescription>', []],
    ['<Button asChild><Link href="/a">Open</Link></Button>', []],
    ['<Link href="/a" className="hover:underline">A name in a row</Link>', []],
    ['<Link href="/a" className="text-primary">the page</Link>', ["line 1: no link-text"]],
    ['<Link href="/a" className="text-primary hover:text-primary/80">the page</Link>', ["line 1: no link-text"]],
    ['<Link href="/a" className="w-fit text-xs">the page</Link>', ["line 1: no link-text"]],
    ['<Link href="/a">{name}</Link>', ["line 1: no link-text"]],
    ['<Link href="/a" className="link-text font-semibold">the page</Link>', ["line 1: font-semibold beside link-text"]],
    ['<Link href="/a" className="link-text text-muted-foreground no-underline">the page</Link>', ["line 1: text-muted-foreground no-underline beside link-text"]],
    ['<FieldDescription><a href="/a" className="font-medium">the page</a></FieldDescription>', ["line 1: font-medium beside link-text"]],
    ['<Link href="/a" className="link-text">the page →</Link>', ["line 1: a line under the arrow"]],
    ['<Link href="/a" className="link-text"><span>{"← "}</span>Back</Link>', ["line 1: a line under the arrow"]],
  ])("the rule reads %s", (source, expected) => {
    expect(faults(source)).toEqual(expected);
  });

  it("every link of the application follows the rule", () => {
    // The name of a submission opens its page. The drawing of that table gives it no look.
    const plain = "src/app/configuration/extensions/submissions/page.tsx";
    const found = listSourceFiles()
      .filter((file: string) => /\.tsx$/.test(file) && /^(src|packages)\//.test(file) && !/\/design-fixtures\//.test(file) && file !== plain)
      .flatMap((file: string) => faults(read(file)).map((fault) => `${file}, ${fault}`));
    expect(found).toEqual([]);
  });

  it("the sign-in pages give the look to the links of the library", () => {
    expect(AUTH_VIEW_CLASS_NAMES).toEqual({ footerLink: "link-text!", form: { forgotPasswordLink: "link-text" } });
    expect(AUTH_VIEW_CLASS_NAMES_BELOW_FIELD).toEqual({ footerLink: "link-text!", form: { forgotPasswordLink: "cinatra-forgot-password-link link-text" } });
    // Only a page with ForgotPasswordBelowField moves the link below the field.
    const used = (file: string) => [...read(file).matchAll(/<AuthView\b[^>]*?(?:classNames=\{(\w+)\} )?\/>/g)].map(([, name]) => name);
    expect(used("packages/mcp-server/src/index.tsx")).toEqual(["AUTH_VIEW_CLASS_NAMES"]);
    expect(used("src/components/widget-auth/widget-auth-login.tsx")).toEqual(["AUTH_VIEW_CLASS_NAMES"]);
    expect(used("packages/permissions/src/pages.tsx")).toEqual(["AUTH_VIEW_CLASS_NAMES_BELOW_FIELD", "AUTH_VIEW_CLASS_NAMES_BELOW_FIELD"]);
  });

  it("the retro theme never takes the line away", () => {
    expect(read("packages/design/src/retro.css")).not.toMatch(/\btext-decoration(-line)?\s*:|no-underline/);
  });

  it("no other text link draws a line of its own", () => {
    const found = listSourceFiles()
      .filter((file: string) => /\.tsx?$/.test(file) && /^(src|packages)\//.test(file) && !/\/design-fixtures\//.test(file))
      .map((file: string) => [file, classNames(file).filter((name) => /^(.+:)?underline$/.test(name)).length] as const)
      .filter(([, times]: readonly [string, number]) => times > 0);
    expect(Object.fromEntries(found)).toEqual(
      Object.fromEntries(Object.entries(NO_TEXT_LINK).map(([file, [times]]) => [file, times])),
    );
  });
});

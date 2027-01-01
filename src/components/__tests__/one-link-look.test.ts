// One look for each text link of the application: the action colour and a line
// at 70% of it, full under the pointer and on keyboard focus. The look is the
// utility `link-text` of packages/design/src/theme.css.
//
// This test compiles the classes with Tailwind and compares the declarations. It
// does not measure what a browser draws.
//
//   pnpm exec vitest run src/components/__tests__/one-link-look.test.ts

import { readFileSync } from "node:fs";

import { compile } from "tailwindcss";
import { describe, expect, it } from "vitest";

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

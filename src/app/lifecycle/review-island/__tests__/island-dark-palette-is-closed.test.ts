// THE DARK PALETTE OF THE REVIEW FRAME IS CLOSED (cinatra#2931, epic #2926 W4).
//
// The frame names its mode on a WRAPPER inside its own document, and that
// document can be in the other mode. A custom property that the wrapper's block
// does not declare is inherited from the document root with the value it was
// COMPUTED to there. So a token that only the light block declares, or an alias
// that `:root` declares over a token of the theme (`--border: var(--line)`),
// would bring a light value into a dark frame. The dark block therefore has to
// declare each of them itself.
//
// This suite reads the declarations in the stylesheets and nothing else. It
// resolves no value: jsdom computes no custom property, so which colour is
// drawn, and whether it can be seen on its ground, is shown only by a picture
// from a browser. That the wrapper matches the dark block at all is the subject
// of `island-reads-the-mode-attribute.test.tsx`.

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

/** The stylesheets that declare tokens for the frame: the one token source
 *  (the design package, cinatra#4726), then the host's own rules. */
const STYLES = ["packages/design/src/tokens.css", "packages/design/src/theme.css", "src/app/globals.css"]
  .map((rel) => readFileSync(join(process.cwd(), rel), "utf8"))
  .join("\n")
  .replace(/\/\*[\s\S]*?\*\//g, "");

/** Every token that a block with exactly this selector in its list declares. */
function tokensOf(selector: string): Map<string, string> {
  const tokens = new Map<string, string>();
  for (const [, selectors, body] of STYLES.matchAll(/([^{};]+)\{([^{}]*)\}/g)) {
    const list = selectors!.split(",").map((part) => part.trim().replace(/\s+/g, " "));
    if (!list.includes(selector)) continue;
    for (const [, name, value] of body!.matchAll(/(--[\w-]+)\s*:\s*([^;]+)/g)) tokens.set(name!, value!);
  }
  if (tokens.size === 0) throw new Error(`no block \`${selector}\` declares a token`);
  return tokens;
}

/** The selectors by which the blocks of each theme take a light document, and
 *  the one by which they take a dark frame inside it. */
const BLOCKS = {
  neutral: {
    lightDocument: [':root[data-theme="neutral"]:not([data-mode="dark"])', ':root:not([data-theme="retro"]):not([data-mode="dark"])'],
    darkFrame: ':root:not([data-theme="retro"]) [data-mode="dark"]',
  },
  retro: {
    lightDocument: [':root[data-theme="retro"]:not([data-mode="dark"])'],
    darkFrame: '[data-theme="retro"] [data-mode="dark"]',
  },
} as const;

// red-first-pin: neutral: the dark block declares every token
// red-first-pin: retro: the dark block declares every token
describe("the dark palette is closed, so a dark frame inherits no light token", () => {
  it.each(["neutral", "retro"] as const)("%s: the dark block declares every token that the light block gives the document", (pack) => {
    const light = BLOCKS[pack].lightDocument.flatMap((selector) => [...tokensOf(selector).keys()]);
    const dark = tokensOf(BLOCKS[pack].darkFrame);
    expect(light.filter((name) => !dark.has(name)), "tokens of the light block only").toEqual([]);

    const aliases = [...tokensOf(":root")].filter(([, value]) =>
      [...value.matchAll(/var\(\s*(--[\w-]+)/g)].some(([, source]) => dark.has(source!)),
    );
    expect(aliases.map(([name]) => name).filter((name) => !dark.has(name)), "aliases of the root over a theme token").toEqual([]);
  });
});

// red-first-pin: imports no component beside the mount and the floor view
describe("the panel imports the mount and the floor view as its only named components (cinatra#3862 leg 8)", () => {
  // The pinned before/after pictures that the panel used to draw under the mount
  // painted their own frame in the island's document. They are not drawn
  // anywhere now (lifecycle cards, section III), so the panel imports the mount
  // and the floor view as its only components.
  it("imports no component beside the mount and the floor view", () => {
    const source = readFileSync(
      join(
        process.cwd(),
        "src/app/agents/[vendor]/[packageName]/[instanceId]/review/[reviewTaskId]/review-target-panel.tsx",
      ),
      "utf8",
    );
    const components = [...source.matchAll(/^import \{([^}]*)\} from "[^"]+";$/gm)]
      .flatMap((m) => m[1]!.split(","))
      .map((name) => name.trim())
      .filter((name) => /^[A-Z]/.test(name))
      .sort();
    expect(components).toEqual(["ArtifactStructuredDataView", "ReviewTargetMount"]);
  });
});

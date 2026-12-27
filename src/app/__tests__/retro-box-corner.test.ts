// cinatra#6747: a box that is not a card (`data-corner="box"`) writes its own
// 14px corner. The scale of the retro theme draws that step at 12px, so the
// retro stylesheet gives the box the corner of the retro card.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const CSS = readFileSync(join(process.cwd(), "packages/design/src/retro.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const RULE = /\[data-theme="retro"\] \[data-corner="box"\] \{\s*border-radius: var\(--radius-card\);\s*\}/;

describe("the corner of a box that is not a card, in the retro theme", () => {
  it("is the corner of the retro card", () => {
    expect(CSS).toMatch(RULE);
  });

  it("wins over the radius utility: the rule stands outside every layer", () => {
    const before = CSS.slice(0, CSS.search(RULE));
    expect(before.split("{").length).toBe(before.split("}").length);
  });
});

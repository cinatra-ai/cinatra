// @vitest-environment jsdom
/**
 * cinatra#3035 - THE SUBORDINATE LABEL RULE LEAVES A LABEL THAT WRAPS ITS CONTROL ALONE.
 *
 * On a conversation host the card wraps its fields in the subordinate scope
 * (`.lifecycle-fields-subordinate`, src/app/globals.css). That scope draws a
 * field's label in the mono, uppercase, letter-spaced treatment, and it leaves
 * alone a label that WRAPS its own control. The idea rows were such labels
 * (the pipeline's own chooser, now retired: the pinned pipeline declares the idea
 * step as a choice that Cinatra draws), and the rule's selector is read from the
 * stylesheet, not copied, so this test follows the rule as it is shipped. A field
 * label drawn BESIDE its control must still take the treatment.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const GLOBAL_STYLESHEET = join(REPO_ROOT, "src", "app", "globals.css");

/**
 * The selector of the subordinate scope's label rule: the one rule in the
 * stylesheet that sets the mono face on a label inside the scope.
 */
function subordinateLabelSelector(): string {
  const css = readFileSync(GLOBAL_STYLESHEET, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const rules = css
    .split("}")
    .map((chunk) => chunk.split("{"))
    .filter(([selector, body]) =>
      selector !== undefined &&
      body !== undefined &&
      selector.includes(".lifecycle-fields-subordinate") &&
      /\blabel\b/.test(selector) &&
      /font-family:\s*var\(--font-mono\)/.test(body),
    )
    .map(([selector]) => selector!.replace(/\s+/g, " ").trim());
  expect(rules, "exactly one subordinate label rule").toHaveLength(1);
  return rules[0]!;
}

describe("the subordinate label rule (cinatra#3035)", () => {
  it("the rule still reaches a field label drawn beside its control", () => {
    const selector = subordinateLabelSelector();
    document.body.innerHTML =
      '<div class="lifecycle-fields-subordinate">' +
      '<label for="note-3035">Note</label><input id="note-3035" type="text" />' +
      "</div>";
    const label = document.body.querySelector("label")!;
    expect(label.matches(selector)).toBe(true);
    document.body.innerHTML = "";
  });
});

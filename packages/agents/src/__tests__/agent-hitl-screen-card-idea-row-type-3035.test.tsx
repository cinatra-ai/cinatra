// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const GLOBAL_STYLESHEET = join(REPO_ROOT, "src", "app", "globals.css");

describe("conversation field and option labels", () => {
  const css = readFileSync(GLOBAL_STYLESHEET, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const selectors = css
    .split("}")
    .map((block) => block.split("{")[0]!.trim())
    .filter((selector) => selector.includes(".lifecycle-fields-subordinate"));

  const takes = (markup: string): boolean => {
    const region = document.createElement("div");
    region.className = "lifecycle-fields-subordinate";
    region.innerHTML = markup;
    const label = region.querySelector("label")!;
    return selectors.some((selector) => label.matches(selector));
  };

  it("leaves a field label beside its control alone", () => {
    expect(takes('<label for="note-3035">Note</label><input id="note-3035" type="text" />')).toBe(false);
  });

  it.each([
    ["a radio drawn as a button with the radio role", '<label><button type="button" role="radio" aria-checked="false"></button><span>Title</span><span>Detail</span></label>'],
    ["a checkbox drawn as a button with the checkbox role", '<label><button type="button" role="checkbox" aria-checked="false"></button><span>Title</span><span>Detail</span></label>'],
    ["a switch drawn as a button with the switch role", '<label><button type="button" role="switch" aria-checked="false"></button><span>Title</span></label>'],
    ["a native radio input", '<label><input type="radio" name="pick" /><span>Title</span><span>Detail</span></label>'],
    ["a native checkbox input", '<label><input type="checkbox" /><span>Title</span><span>Detail</span></label>'],
  ])("a label that WRAPS %s is not restyled, so its title and detail keep their own type", (_name, markup) => {
    expect(takes(markup)).toBe(false);
  });

  it("a label that wraps a text control is left alone too", () => {
    expect(takes('<label>Note<input type="text" /></label>')).toBe(false);
  });
});

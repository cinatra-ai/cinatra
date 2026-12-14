// The retro stylesheet (cinatra#5902, decision B): the form of its rules.
// The pictures of `/design-fixtures` hold the result; this file holds the method.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const read = (rel) => readFileSync(join(REPO_ROOT, rel), "utf8");

const CSS = read("packages/design/src/retro.css").replace(/\/\*[\s\S]*?\*\//g, "");

/** The top-level `@layer <name> { ... }` blocks of the stylesheet. */
function layers(css) {
  const found = [];
  const open = /@layer\s+([a-z]+)\s*\{/g;
  let match;
  while ((match = open.exec(css))) {
    let depth = 1;
    let at = open.lastIndex;
    while (depth > 0 && at < css.length) {
      if (css[at] === "{") depth += 1;
      if (css[at] === "}") depth -= 1;
      at += 1;
    }
    found.push({ name: match[1], body: css.slice(open.lastIndex, at - 1) });
    open.lastIndex = at;
  }
  return found;
}

/** The rules of one layer body: selector list and declarations. */
function rules(body) {
  return [...body.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((rule) => ({
    selector: rule[1].trim().replace(/\s+/g, " "),
    declarations: rule[2].trim(),
  }));
}

const LAYERS = layers(CSS);
const REMAP = /^:where\(((?:\[data-theme="retro"\] \[data-slot="[a-z-]+"\](?:, )?)+)\)\.((?:[a-z0-9-]|\\[:/.])+)((?::[a-z-]+(?:\([^)]*\))?)*)$/;

describe("the retro stylesheet", () => {
  it("holds rules in the components layer and the utilities layer only", () => {
    expect(LAYERS.map((layer) => layer.name).sort()).toEqual(["components", "utilities"]);
    const outside = LAYERS.reduce((rest, layer) => rest.replace(layer.body, ""), CSS).replace(/@layer\s+[a-z]+\s*\{\s*\}/g, "");
    expect(outside.trim()).toBe("");
  });

  it("matches under the retro pack only", () => {
    for (const layer of LAYERS) {
      for (const rule of rules(layer.body)) {
        for (const part of rule.selector.split(/,\s*(?![^()]*\))/)) {
          expect(part, `${part} matches outside the retro pack`).toMatch(/^(:where\()?\[data-theme="retro"\] \[data-slot="/);
        }
      }
    }
  });

  it("a REMAP rule is one stock class on a slot, at the specificity of that class", () => {
    const remap = rules(LAYERS.find((layer) => layer.name === "utilities").body);
    expect(remap.length).toBeGreaterThan(0);
    for (const rule of remap) {
      expect(rule.selector, `${rule.selector} is not a REMAP rule`).toMatch(REMAP);
    }
  });

  it("a REMAP rule names a class that the stock component holds", () => {
    const remap = rules(LAYERS.find((layer) => layer.name === "utilities").body);
    for (const rule of remap) {
      const [, slots, escaped] = REMAP.exec(rule.selector);
      const stockClass = escaped.replace(/\\/g, "");
      for (const slot of slots.matchAll(/\[data-slot="([a-z-]+)"\]/g)) {
        const source = read(`src/components/ui/${slot[1]}.tsx`);
        const classes = [...source.matchAll(/"([^"]*)"/g)].flatMap((text) => text[1].split(/\s+/));
        expect(classes, `${slot[1]}.tsx does not hold ${stockClass}`).toContain(stockClass);
      }
    }
  });

  it("an ADDITIVE rule holds no class, so every utility wins against it", () => {
    const additive = rules(LAYERS.find((layer) => layer.name === "components").body);
    expect(additive.length).toBeGreaterThan(0);
    for (const rule of additive) {
      expect(rule.selector).not.toMatch(/\.[a-z]/);
      expect(rule.selector).not.toContain(":where(");
    }
  });

  it("holds no colour literal: each colour comes from a token", () => {
    expect(CSS).not.toMatch(/#[0-9a-fA-F]{3,8}\b|\b(?:rgb|hsl|oklch)a?\(/);
  });

  it("the host and the design package both load it, after the theme layer", () => {
    const host = read("src/app/globals.css");
    expect(host.indexOf("packages/design/src/retro.css")).toBeGreaterThan(host.indexOf("packages/design/src/theme.css"));
    expect(read("packages/design/src/index.css")).toContain('@import "./retro.css";');
    expect(JSON.parse(read("packages/design/package.json")).exports["./retro.css"]).toBe("./src/retro.css");
  });
});

// The rules of the repository's style sheets as PostCSS parses them, for the
// tests that ask which rules hold for an element. PostCSS is the parser of the
// build; it is reached through the build plugin, which carries it.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

type CssNode = { type: string; name?: string; params?: string; selectors?: string[]; prop?: string; value?: string; important?: boolean; nodes?: CssNode[] };

const fromHere = createRequire(import.meta.url);
const postcss = createRequire(fromHere.resolve("@tailwindcss/postcss"))("postcss") as { parse(css: string): CssNode };

export type CssRule = {
  selectors: string[];
  declarations: Map<string, string>;
  /** The properties that the rule declares with `!important`. */
  important: string[];
  /** The at-rules around the rule, outermost first, for example `layer utilities`. */
  within: string[];
};

/** The style rules of these files (paths from the repository root). */
export const cssRules = (...files: string[]): CssRule[] =>
  files.flatMap((file) => cssRulesOf(readFileSync(path.join(import.meta.dirname, "../../..", file), "utf8")));

/** The style rules of a stylesheet that declare something, at any depth; a
 *  nested rule carries its parent. Left out: a rule that only applies
 *  utilities, and the bodies of `@utility` and `@theme`. */
export function cssRulesOf(css: string): CssRule[] {
  const rules: CssRule[] = [];
  const visit = (node: CssNode, within: string[], parents: string[]) => {
    const declarations = (node.nodes ?? []).filter((part) => part.type === "decl");
    if (parents.length > 0 && declarations.length > 0) {
      const important = declarations.filter((part) => part.important).map((part) => part.prop!);
      rules.push({ selectors: parents, declarations: new Map(declarations.map((part) => [part.prop!, part.value!])), important, within });
    }
    for (const child of node.nodes ?? []) {
      if (child.type === "atrule" && !child.name!.endsWith("keyframes")) visit(child, [...within, `${child.name} ${child.params}`.trim()], parents);
      if (child.type !== "rule") continue;
      const own = child.selectors!.map((selector) => selector.replace(/\s+/g, " "));
      const parent = `:is(${parents.join(", ")})`;
      const nested = own.map((selector) => (selector.includes("&") ? selector.replaceAll("&", parent) : `${parent} ${selector}`));
      visit(child, within, parents.length > 0 ? nested : own);
    }
  };
  visit(postcss.parse(css), [], []);
  return rules;
}

/** The state itself, not a class name that contains the word (`.hover\:bg-muted`). */
const HOVER = /:not\(:hover\)|(?<!\\):hover(?![\w-])/g;

/** Does the rule hold for the element itself, at rest or under the pointer? The
 *  conditions of the at-rules around it are not evaluated; `within` names them. */
export const holdsFor = (rule: CssRule, element: Element): boolean =>
  rule.selectors.some((selector) => !selector.includes("::") && element.matches(selector.replace(HOVER, "")));

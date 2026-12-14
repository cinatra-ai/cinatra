// The rules of the retro stylesheet, for the drawing conformance tests.
//
// The component files are the stock shadcn files (cinatra#5902). A retro shape
// is no longer a class on the component: it is a rule of
// `packages/design/src/retro.css` on the component's slot. A conformance test
// reads the rule here and the stock class on the rendered element.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const CSS = readFileSync(resolve(process.cwd(), "packages/design/src/retro.css"), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  "",
);

const RULES = [...CSS.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((rule) => ({
  selector: rule[1].trim().replace(/\s+/g, " "),
  declarations: rule[2].trim().replace(/\s+/g, " "),
}));

/** The selector part of a rule that holds in dark mode only. */
export const RETRO_DARK = ':is(.dark *, [data-mode="dark"] *)';

/**
 * The declarations of the REMAP rule for one stock class of one slot.
 * `state` is the selector part after the class: "" for the rule itself,
 * ":disabled", RETRO_DARK, or both in the order the stylesheet writes them.
 */
export function retroRemap(slot: string, stockClass: string, state = ""): string {
  const wanted = `.${stockClass.replace(/[:/.]/g, "\\$&")}${state}`;
  for (const rule of RULES) {
    if (!rule.selector.startsWith(":where(")) continue;
    const close = rule.selector.indexOf(")");
    const slots = rule.selector.slice(":where(".length, close);
    if (slots.includes(`[data-theme="retro"] [data-slot="${slot}"]`) && rule.selector.slice(close + 1) === wanted) {
      return rule.declarations;
    }
  }
  throw new Error(`retro.css holds no REMAP rule for ${wanted} on the slot ${slot}`);
}

/** The declarations of every ADDITIVE rule for one slot (`pseudo` as "::selection", or ""). */
export function retroAdditive(slot: string, pseudo = ""): string {
  const wanted = `[data-theme="retro"] [data-slot="${slot}"]${pseudo}`;
  return RULES.filter((rule) => rule.selector.split(/,\s*/).includes(wanted))
    .map((rule) => rule.declarations)
    .join(" ");
}

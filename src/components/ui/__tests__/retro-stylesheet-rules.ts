// The rules of the retro stylesheet, for the drawing conformance tests.
//
// The component files are the stock shadcn files (cinatra#5902). A retro shape
// is no longer a class on the component: it is a rule of
// `packages/design/src/retro.css` on the component's slot. A conformance test
// reads the rule here and the stock class on the rendered element.
import { AssertionError } from "node:assert";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

// A tree without the stylesheet reads as an empty one, so a test fails on its
// own assertion there. A rule that a test asks for and the stylesheet does not
// hold is an assertion failure too: the test states that the rule is there.
const STYLESHEET = resolve(process.cwd(), "packages/design/src/retro.css");
const CSS = (existsSync(STYLESHEET) ? readFileSync(STYLESHEET, "utf8") : "").replace(/\/\*[\s\S]*?\*\//g, "");

const RULES = [...CSS.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((rule) => ({
  selector: rule[1].trim().replace(/\s+/g, " "),
  declarations: rule[2].trim().replace(/\s+/g, " "),
}));

/**
 * Every rule of the stylesheet, in source order: the selector and the
 * declarations as one line each. For a test that resolves the cascade itself
 * (the band of the table).
 */
export const RETRO_RULES: readonly { selector: string; declarations: string }[] = RULES;

/** The selector part of a rule that holds in dark mode only. */
export const RETRO_DARK = ':is(.dark *, [data-mode="dark"] *)';

/**
 * The declarations of the REMAP rule for one stock class of one slot.
 * `state` is the selector part after the class: "" for the rule itself,
 * ":disabled", RETRO_DARK, or both in the order the stylesheet writes them.
 */
export function retroRemap(slot: string, stockClass: string, state = ""): string {
  return retroRemapOn(`[data-slot="${slot}"]`, stockClass, state);
}

/** The key of the button rules: the marker class that each button element holds. */
export const BUTTON_KEY = ".group\\/button";

/** The key of the toggle rules: a toggle and each item of a toggle group hold it. */
export const TOGGLE_KEY = ".group\\/toggle";

/** The class selector of one stock class, as the stylesheet writes it. */
function retroClass(stockClass: string): string {
  return `.${stockClass.replace(/[^a-zA-Z0-9_-]/g, "\\$&")}`;
}

/**
 * The same for a key that is not a plain slot. `key` is the selector part
 * after the retro scope, with its condition: BUTTON_KEY, or
 * `${BUTTON_KEY}:not(a)`.
 */
export function retroRemapOn(key: string, stockClass: string, state = ""): string {
  const wanted = `${retroClass(stockClass)}${state}`;
  const opening = `:where([data-theme="retro"] ${key})`;
  for (const rule of RULES) {
    if (rule.selector === `${opening}${wanted}`) return rule.declarations;
    // A rule for several slots lists them inside one `:where()`.
    if (!rule.selector.startsWith(":where(") || !rule.selector.endsWith(wanted)) continue;
    const keys = rule.selector.slice(":where(".length, rule.selector.length - wanted.length - 1).split(/, (?=\[data-theme)/);
    if (rule.selector[rule.selector.length - wanted.length - 1] === ")" && keys.includes(`[data-theme="retro"] ${key}`)) {
      return rule.declarations;
    }
  }
  throw new AssertionError({ message: `retro.css holds no REMAP rule for ${wanted} on ${key}` });
}

/**
 * The REMAP rule for one stock class of one slot, where the rule matches a
 * stock run of classes only (the table head cell). `runs` holds the runs that
 * the key names as `[class*="..."]`: the rule matches an element whose class
 * list holds one of them. A call site that sets the class itself moves it out
 * of each run, so the rule does not match there.
 */
export function retroRemapOnRun(slot: string, stockClass: string): { runs: string[]; declarations: string } {
  const wanted = `)${retroClass(stockClass)}`;
  const opening = `:where([data-theme="retro"] [data-slot="${slot}"]:is(`;
  for (const rule of RULES) {
    if (!rule.selector.startsWith(opening) || !rule.selector.endsWith(wanted)) continue;
    // A run holds no parenthesis, so the first one closes the list of runs.
    // A `:not()` condition may follow it (the avatar: no height or width of a call site).
    const close = rule.selector.indexOf(")", opening.length);
    const rest = rule.selector.slice(close + 1, rule.selector.length - wanted.length);
    if (!/^(?::not\([^()]*\))*$/.test(rest)) continue;
    const terms = rule.selector.slice(opening.length, close).split(", ");
    const runs = terms.map((term) => /^\[class\*="([^"]+)"\]$/.exec(term)?.[1]);
    if (runs.every((run): run is string => run !== undefined)) return { runs, declarations: rule.declarations };
  }
  throw new AssertionError({ message: `retro.css holds no REMAP rule on a stock run for ${stockClass} on ${slot}` });
}

/**
 * The declarations of the STATE rule for one slot. `state` is the selector
 * part after the key: `:where(:disabled)`, `:where(${RETRO_DARK})`, or
 * `:disabled:where(${RETRO_DARK})`.
 */
export function retroState(slot: string, state: string): string {
  const scope = ':where([data-theme="retro"]) ';
  for (const rule of RULES) {
    if (!rule.selector.startsWith(scope) || !rule.selector.endsWith(state)) continue;
    const key = rule.selector.slice(scope.length, rule.selector.length - state.length);
    const slots = key.startsWith(":is(") ? key.slice(4, -1).split(", ") : [key];
    if (slots.includes(`[data-slot="${slot}"]`)) return rule.declarations;
  }
  throw new AssertionError({ message: `retro.css holds no STATE rule for ${state} on ${slot}` });
}

/** The declarations of the PACK rule: the values that the retro root sets. */
export function retroPack(): string {
  return RULES.filter((rule) => rule.selector === '[data-theme="retro"]')
    .map((rule) => rule.declarations)
    .join(" ");
}

/** The declarations of every ADDITIVE rule for one slot (`pseudo` as "::selection", or ""). */
export function retroAdditive(slot: string, pseudo = ""): string {
  return retroAdditiveOn(`[data-slot="${slot}"]${pseudo}`);
}

/** The same for a key that is not a plain slot (BUTTON_KEY). */
export function retroAdditiveOn(key: string): string {
  const wanted = `[data-theme="retro"] ${key}`;
  // A selector list splits at a comma outside each pair of parentheses: the
  // dark qualifier holds a comma of its own.
  return RULES.filter((rule) => rule.selector.split(/,\s*(?![^()]*\))/).includes(wanted))
    .map((rule) => rule.declarations)
    .join(" ");
}

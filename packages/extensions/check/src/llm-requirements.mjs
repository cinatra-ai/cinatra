// `cinatra.llmRequirements` of an agent package (cinatra#7022): the provider and
// the capability its flow needs, so that they can be read without the flow. The
// packaging steps write it with this module. It states a need only: a model name
// is not copied, and nothing picks a model from it.
import { forEachRunStep, isModelBridgeApiNode, isPlainObject } from "./agent-flow.mjs";
import { builtInRules } from "./constants.mjs";

/** The keys of a need, in the order in which an item holds them. */
const KEYS = Object.freeze(/** @type {const} */ (["preferredProvider", "capabilityRequired"]));

/** The form of each value, as the check of a written entry asks it. A name that a template fills in at run time has none. */
function hasForm(/** @type {string} */ key, /** @type {unknown} */ value) {
  const { llmProviderIdPattern, llmCapabilities } = builtInRules();
  if (typeof value !== "string") return false;
  return key === "preferredProvider" ? new RegExp(llmProviderIdPattern).test(value) : llmCapabilities.includes(value);
}

/** The flow states a need that cannot be read. It is never left out in silence. */
export class UnreadableNeed extends Error {}

/** Whether a template fills in or picks a text anywhere in the settings, or does not end there. A comment does neither in a value; a name is written out. */
function hasTemplate(/** @type {unknown} */ settings) {
  const open = [settings];
  while (open.length > 0) {
    const value = open.pop();
    if (typeof value === "string") {
      const parts = partsOf(value);
      if (!parts || parts.rest.includes(FILLED) || parts.statements.length) return true;
    }
    if (value !== null && typeof value === "object") for (const [key, held] of Object.entries(value)) {
      if (TEMPLATE.test(key)) return true;
      open.push(held);
    }
  }
  return false;
}

/** The need that one block of model settings states. One rule for every form it is written in: a template anywhere in it stops it. */
function needOf(/** @type {unknown} */ block, /** @type {string} */ place) {
  if (block === undefined) return {};
  if (!isPlainObject(block)) throw new UnreadableNeed(`the model settings at ${place} are not an object`);
  const stated = KEYS.filter((key) => block[key] !== undefined);
  for (const key of stated) if (!hasForm(key, block[key])) throw new UnreadableNeed(`${place}.${key} is none of the values it can have`);
  if (hasTemplate(block)) throw new UnreadableNeed(`the model settings at ${place} are not certain before the run, because a template stands in them`);
  return Object.fromEntries(stated.map((key) => [key, block[key]]));
}

// What stands for a placeholder and for a statement while the text is read.
const FILLED = "{{}}";
const STATEMENT = "{%%}";
const SETTINGS_KEY = '"cinatra_llm"';
const TEMPLATE = /\{[{%#]/;
// A part of a template that writes the key: in an object, also with escaped quotes, or as the name of an argument.
const WRITES_KEY = /(\\?["'])cinatra_llm\1\s*:|\bcinatra_llm\s*=(?!=)/;
const ENDS = { "{{": "}}", "{%": "%}", "{#": "#}" };

/** Where a part of a template ends that begins at `from`, as the template language reads it: a comment at the next closing sign, a placeholder or a statement at the one outside of quotes and brackets. -1 when it does not end. */
function endOfPart(/** @type {string} */ text, /** @type {number} */ from) {
  const closing = ENDS[/** @type {keyof typeof ENDS} */ (text.slice(from, from + 2))];
  if (closing === "#}") {
    const at = text.indexOf(closing, from + 2);
    if (at >= 0) return at + 2;
    // At the very end of a text the sign alone is a comment, too.
    return /^\{#[-+]?(?:\r\n|\r|\n)?$/.test(text.slice(from)) ? text.length : -1;
  }
  let depth = 0;
  let quote = "";
  for (let i = from + 2; i < text.length; i += 1) {
    const sign = text[i];
    if (quote) {
      if (sign === "\\") i += 1;
      else if (sign === quote) quote = "";
    } else if (depth === 0 && text.startsWith(closing, i)) return i + 2;
    else if (sign === '"' || sign === "'") quote = sign;
    else if ("([{".includes(sign)) depth += 1;
    else if (")]}".includes(sign)) depth -= 1;
  }
  return -1;
}

/**
 * A text with its comments left out, `{{}}` for each placeholder and `{%%}` for each
 * statement; the statements of it; and whether a part writes the key of the settings.
 * White space that a `-` takes away is gone. What stands in a raw block stays, without
 * its opening signs. `null` when a part does not end.
 */
function partsOf(/** @type {string} */ text) {
  const statements = [];
  let rest = "";
  let writesKey = false;
  let at = 0;
  const behind = (/** @type {string} */ part, /** @type {number} */ end) => (part.length > 5 && part.at(-3) === "-" ? text.length - text.slice(end).trimStart().length : end);
  const before = (/** @type {number} */ from) => (text[from + 2] === "-" ? text.slice(at, from).trimEnd() : text.slice(at, from));
  for (;;) {
    const from = text.slice(at).search(TEMPLATE) + at;
    if (from < at) return { rest: rest + text.slice(at), statements, writesKey };
    const end = endOfPart(text, from);
    // The one rule of the walk: a step ends behind the start of its part, or the walk stops.
    if (end <= from) return null;
    const opening = text.slice(from, from + 2);
    const part = text.slice(from, end);
    rest += before(from) + (opening === "{{" ? FILLED : opening === "{%" ? STATEMENT : "");
    if (opening === "{%") statements.push(part);
    if (opening !== "{#") writesKey ||= WRITES_KEY.test(part);
    at = behind(part, end);
    if (/^\{%[-+]?\s*raw\s*-?%\}$/.test(part)) {
      const closing = /\{%[-+]?\s*endraw\s*[-+]?%\}/.exec(text.slice(at));
      if (!closing) return null;
      const to = at + closing.index;
      rest += before(to).replace(/\{(?=[{%#])/g, "(");
      at = behind(closing[0], to + closing[0].length);
    }
  }
}

/**
 * The settings among the members of the data. A name that a template fills in can be
 * theirs: it is refused beside settings, and above an object or a value that is not known.
 */
function settingsAmong(/** @type {Record<string, unknown>} */ members, /** @type {string} */ place) {
  const isBeside = members.cinatra_llm !== undefined;
  for (const [name, value] of Object.entries(members)) {
    if (TEMPLATE.test(name) && (isBeside || isPlainObject(value) || isWholeValue(value))) {
      throw new UnreadableNeed(`a template fills in the name of a member of ${place}, so the model settings are not certain before the run. Write the name out`);
    }
  }
  return members.cinatra_llm;
}

/**
 * A text as JSON, with a text in the place of each placeholder. Each place has a number,
 * so that two names stay two; `{{=` marks a placeholder that stands for a whole value.
 * A quoted text that does not end is taken to the end, so that it is walked once.
 */
function asJson(/** @type {string} */ rest) {
  let n = 0;
  return rest.replace(/"(?:[^"\\]|\\.)*(?:"|\\?$)|\{\{\}\}|\{%%\}/gs, (part) => {
    if (part === STATEMENT) return "";
    n += 1;
    return part === FILLED ? `"{{=${n}}}"` : part.replace(FILLED, `{{${n}}}`);
  });
}
const isWholeValue = (/** @type {unknown} */ value) => typeof value === "string" && value.startsWith("{{=");
/** Whether a name that a template fills in stands above an object or a placeholder, in a text that is no JSON. */
const hasFilledName = (/** @type {string} */ rest) =>
  [...rest.matchAll(/("(?:[^"\\]|\\.)*(?:"|\\?$)|\{\{\}\})(\s*:\s*\{)?/gs)].some(([, name, above]) => above && /\{\{|\{%/.test(name));

/**
 * The model settings in data that is written as a text. A template is not
 * interpreted. When the text has the key of the settings, a statement anywhere
 * in it is refused; a part can write the key, too. A placeholder may
 * stand for one whole value or in a text; the rest has to be JSON then, so it can
 * neither change the settings nor what they stand in. A text without the key
 * states no settings, whatever its prompts say, unless a template fills in a name
 * that can be theirs.
 */
function settingsInText(/** @type {string} */ text, /** @type {string} */ place) {
  const refuse = () => {
    throw new UnreadableNeed(`${place} is a text in which the model settings are not certain before the run. State the model settings outside the template: write the data as an object`);
  };
  const parts = partsOf(text);
  if (!parts) return text.includes(SETTINGS_KEY) ? refuse() : undefined;
  const { statements, writesKey } = parts;
  const rest = parts.rest.replaceAll(STATEMENT, "");
  const hasKey = writesKey || rest.includes(SETTINGS_KEY);
  if (hasKey && statements.length) refuse();
  let value;
  try {
    value = JSON.parse(asJson(parts.rest));
  } catch {
    return hasKey || (text.includes("cinatra_llm") && hasFilledName(parts.rest)) ? refuse() : undefined;
  }
  // A placeholder for the whole text can write the settings; one for a member writes them below that member only.
  if (!isPlainObject(value)) return writesKey ? refuse() : undefined;
  const settings = settingsAmong(value, place);
  // The key can be spelled with an escaped sign, so that it is seen only now.
  return settings !== undefined && statements.length ? refuse() : settings;
}

/** The model settings in the data of a step. */
function settingsIn(/** @type {unknown} */ data, /** @type {string} */ place) {
  if (typeof data === "string") return settingsInText(data, place);
  return isPlainObject(data) ? settingsAmong(data, place) : undefined;
}

/**
 * One item for each different need at the root of the flow and at its model
 * steps, subflows included, sorted. Which steps a flow has and which of them call
 * a model is the reading of the run (agent-flow.mjs). An empty list means that
 * the flow states no need; the package then has no entry.
 *
 * @param {unknown} flow
 * @returns {Array<{ preferredProvider?: string, capabilityRequired?: "media_input" | "function_tools" | "native_mcp" }>}
 * @throws {UnreadableNeed}
 */
export function llmRequirementsFromFlow(flow) {
  if (!isPlainObject(flow)) return [];
  /** @type {Map<string, Record<string, unknown>>} */
  const found = new Map();
  const add = (/** @type {unknown} */ block, /** @type {string} */ place) => {
    const need = needOf(block, place);
    if (Object.keys(need).length > 0) found.set(JSON.stringify(need), need);
  };
  const cinatra = isPlainObject(flow.metadata) ? flow.metadata.cinatra : undefined;
  if (isPlainObject(cinatra)) add(cinatra.llm, "$.metadata.cinatra.llm");
  forEachRunStep(flow, ({ node, path }) => {
    if (isModelBridgeApiNode(node)) add(settingsIn(node.data, `${path}.data`), `${path}.data.cinatra_llm`);
  });
  return [...found.keys()].sort().map((key) => found.get(key) ?? {});
}

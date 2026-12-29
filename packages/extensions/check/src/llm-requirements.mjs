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

/** Whether a template fills in or picks a text anywhere in the settings. A comment does neither. */
function hasTemplate(/** @type {unknown} */ settings) {
  const open = [settings];
  while (open.length > 0) {
    const value = open.pop();
    if (typeof value === "string" && /\{\{|\{%/.test(value.replace(/\{#.*?#\}/gs, ""))) return true;
    if (value !== null && typeof value === "object") for (const [key, held] of Object.entries(value)) open.push(key, held);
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

// What stands for a placeholder: a text to parse, and still a template inside the settings.
const FILLED = "{{}}";
const SETTINGS_KEY = '"cinatra_llm"';
// A part of a template that writes the key: in an object, or as the name of an argument.
const WRITES_KEY = /(["'])cinatra_llm\1\s*:|\bcinatra_llm\s*=(?!=)/;
const ENDS = { "{{": "}}", "{%": "%}" };

/** Where a placeholder or a statement ends that begins at `from`: at its closing sign outside of quotes and brackets, as the template language reads it. -1 when it does not end. */
function endOfPart(/** @type {string} */ text, /** @type {number} */ from, /** @type {string} */ closing) {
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

/** A text with its comments left out and `{{}}` for each placeholder; the statements of it; and whether a part writes the key of the settings. `null` when a part does not end. */
function partsOf(/** @type {string} */ text) {
  const statements = [];
  let rest = "";
  let writesKey = false;
  let at = 0;
  for (;;) {
    const from = text.slice(at).search(/\{[{%#]/) + at;
    if (from < at) return { rest: rest + text.slice(at), statements, writesKey };
    const opening = text.slice(from, from + 2);
    const end = opening === "{#" ? text.indexOf("#}", from + 2) + 2 : endOfPart(text, from, ENDS[/** @type {keyof typeof ENDS} */ (opening)]);
    if (end < from) return null;
    const part = text.slice(from, end);
    rest += text.slice(at, from) + (opening === "{{" ? FILLED : "");
    if (opening === "{%") statements.push(part);
    if (opening !== "{#") writesKey ||= WRITES_KEY.test(part);
    at = end;
  }
}

/**
 * The model settings in data that is written as a text. A template is not
 * interpreted. When the text has the key of the settings, a statement anywhere
 * in it is refused; a part can write the key, too. A placeholder may
 * stand for one whole value or in a text; the rest has to be JSON then, so it can
 * neither change the settings nor what they stand in. A text without the key
 * states no settings, whatever its prompts say.
 */
function settingsInText(/** @type {string} */ text, /** @type {string} */ place) {
  const refuse = () => {
    throw new UnreadableNeed(`${place} is a text in which the model settings are not certain before the run. State the model settings outside the template: write the data as an object`);
  };
  const parts = partsOf(text);
  if (!parts) return text.includes(SETTINGS_KEY) ? refuse() : undefined;
  const { rest, statements, writesKey } = parts;
  // In a raw block a comment is no comment.
  const isRaw = statements.some((part) => /^\{%[-+]?\s*raw\b/.test(part));
  const hasKey = writesKey || rest.includes(SETTINGS_KEY) || (isRaw && text.includes(SETTINGS_KEY));
  if (hasKey && statements.length) refuse();
  let value;
  try {
    value = JSON.parse(rest.replace(/"(?:[^"\\]|\\.)*"|\{\{\}\}/gs, (part) => (part === FILLED ? `"${FILLED}"` : part)));
  } catch {
    return hasKey ? refuse() : undefined;
  }
  // A placeholder for the whole text can write the settings; one for a member writes them below that member only.
  if (!isPlainObject(value)) return writesKey ? refuse() : undefined;
  if (hasKey && Object.keys(value).some((key) => key.includes(FILLED))) refuse();
  return value.cinatra_llm;
}

/** The model settings in the data of a step. */
function settingsIn(/** @type {unknown} */ data, /** @type {string} */ place) {
  if (typeof data === "string") return settingsInText(data, place);
  return isPlainObject(data) ? data.cinatra_llm : undefined;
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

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

// The parts of a template: a placeholder, with the texts and objects written in it; a statement; and a comment.
const PARTS = /\{\{(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\{(?:"(?:[^"\\]|\\.)*"|[^{}"]|\{(?:"(?:[^"\\]|\\.)*"|[^{}"])*\})*\}|[^"'{}])*\}\}|\{%.*?%\}|\{#.*?#\}/gs;
// What stands for a placeholder: a text to parse, and still a template inside the settings.
const FILLED = "{{}}";
const SETTINGS_KEY = '"cinatra_llm"';

/**
 * The model settings in data that is written as a text. A template is not
 * interpreted. When the text holds the key of the settings, a statement anywhere
 * in it is refused, and so is a part that writes the key itself. A placeholder may
 * stand for one whole value or in a text; the rest has to be JSON then, so it can
 * neither change the settings nor what they stand in. A text without the key
 * states no settings, whatever its prompts say.
 */
function settingsInText(/** @type {string} */ text, /** @type {string} */ place) {
  let isWritten = false;
  const rest = text.replace(PARTS, (part) => {
    if (part.startsWith("{#")) return "";
    isWritten ||= part.includes("cinatra_llm");
    return part.startsWith("{{") ? FILLED : part;
  });
  const holdsKey = rest.includes(SETTINGS_KEY) || (text.includes("{%") && text.includes(SETTINGS_KEY));
  const refuse = () => {
    throw new UnreadableNeed(`${place} is a text in which the model settings are not certain before the run. State the model settings outside the template: write the data as an object`);
  };
  if (isWritten || (holdsKey && text.includes("{%"))) refuse();
  let value;
  try {
    value = JSON.parse(rest.replace(/"(?:[^"\\]|\\.)*"|\{\{\}\}/gs, (part) => (part === FILLED ? `"${FILLED}"` : part)));
  } catch {
    return holdsKey ? refuse() : undefined;
  }
  if (!isPlainObject(value)) return undefined;
  if (holdsKey && Object.keys(value).some((key) => key.includes(FILLED))) refuse();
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

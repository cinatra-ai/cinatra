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

// A place that a template fills in at run time, with the texts and objects written in it; a tag that steers it; and a comment, which is white space.
const PLACES = /\{\{(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\{(?:[^{}]|\{[^{}]*\})*\}|[^"'{}])*\}\}|\{%.*?%\}|\{#.*?#\}/gs;
const MARK = "\ue000";

/**
 * The model settings in a text whose templates are not filled in yet. Their key
 * is looked for at the top of the object, so a text that only speaks of it states
 * none. The settings have to be certain before the run: written once, whole, and
 * without a template in them. Anything else is refused.
 */
function templatedSettings(/** @type {string} */ text, /** @type {string} */ place) {
  const marked = text.replace(PLACES, (tag) => (tag.startsWith("{#") ? " ".repeat(tag.length) : MARK));
  /** @type {Array<{ from: number, to?: number }>} */
  const found = [];
  let depth = 0;
  let keys = 0;
  for (const { 0: token, 1: string, 2: colon, index } of marked.matchAll(/("(?:[^"\\]|\\.)*")([\s\ue000]*:)?|[{}[\]]/gs)) {
    const last = found.at(-1);
    if (string !== undefined) {
      if (string !== '"cinatra_llm"' || colon === undefined) continue;
      keys += 1;
      if (depth === 1) found.push({ from: index + string.length });
    } else if (token === "{" || token === "[") depth += 1;
    else {
      depth -= 1;
      if (depth === 1 && last && last.to === undefined) last.to = index + 1;
    }
  }
  // Without an end that fits, a depth says nothing.
  if (keys === 0 || (depth === 0 && found.length === 0)) return undefined;
  const settings = depth === 0 && found.length === 1 ? marked.slice(found[0].from, found[0].to) : MARK;
  try {
    if (!settings.includes(MARK)) return JSON.parse(settings.replace(/^\s*:/, ""));
  } catch {
    // Refused below.
  }
  throw new UnreadableNeed(`${place} is a text whose model settings are not certain before the run`);
}

/** The model settings in the data of a step. Data can be written as a text, also with templates in it. */
function settingsIn(/** @type {unknown} */ data, /** @type {string} */ place) {
  let value = data;
  if (typeof data === "string") {
    try {
      value = JSON.parse(data);
    } catch {
      return templatedSettings(data, place);
    }
  }
  return isPlainObject(value) ? value.cinatra_llm : undefined;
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

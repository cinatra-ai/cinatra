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

const TEMPLATE = /\{[{%#]/;

/** Each text in a value, with whether it is the name of a member. */
function* textsOf(/** @type {unknown} */ value) {
  const open = [value];
  while (open.length > 0) {
    const held = open.pop();
    if (typeof held === "string") yield { text: held, isName: false };
    else if (held !== null && typeof held === "object") for (const [name, below] of Object.entries(held)) {
      if (!Array.isArray(held)) yield { text: name, isName: true };
      open.push(below);
    }
  }
}

/** Whether a sign of a template stands anywhere in the settings. */
const hasTemplate = (/** @type {unknown} */ settings) => [...textsOf(settings)].some(({ text }) => TEMPLATE.test(text));

/** The need that one block of model settings states. One rule for every form it is written in: a template anywhere in it stops it. */
function needOf(/** @type {unknown} */ block, /** @type {string} */ place) {
  if (block === undefined) return {};
  if (!isPlainObject(block)) throw new UnreadableNeed(`the model settings at ${place} are not an object`);
  const stated = KEYS.filter((key) => block[key] !== undefined);
  for (const key of stated) if (!hasForm(key, block[key])) throw new UnreadableNeed(`${place}.${key} is none of the values it can have`);
  if (hasTemplate(block)) throw new UnreadableNeed(`the model settings at ${place} are not certain before the run, because a template stands in them`);
  return Object.fromEntries(stated.map((key) => [key, block[key]]));
}

/** Whether the only templates in a text are placeholders (`{{ … }}`) that also end in it: at the closing sign outside of quotes and brackets. */
function hasOnlyPlaceholders(/** @type {string} */ text) {
  let depth = 0;
  let quote = "";
  let isInside = false;
  for (let i = 0; i < text.length; i += 1) {
    const sign = text[i];
    if (!isInside) {
      if (sign !== "{" || !"{%#".includes(text[i + 1] ?? " ")) continue;
      if (text[i + 1] !== "{") return false;
      isInside = true;
      i += 1;
    } else if (quote) {
      if (sign === "\\") i += 1;
      else if (sign === quote) quote = "";
    } else if (depth === 0 && text.startsWith("}}", i)) {
      isInside = false;
      i += 1;
    } else if (sign === '"' || sign === "'") quote = sign;
    else if ("([{".includes(sign)) depth += 1;
    else if (")]}".includes(sign)) depth -= 1;
  }
  return !isInside;
}

/**
 * The data of a step that is written as a text, when it is written down there: the text is JSON
 * as it stands, no name in it has a sign of a template, and each value has placeholders at most.
 * Any other text is built only at the run. What it states is not judged here.
 */
function writtenDown(/** @type {string} */ text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  for (const { text: held, isName } of textsOf(value)) if (isName ? TEMPLATE.test(held) : !hasOnlyPlaceholders(held)) return undefined;
  return value;
}

/**
 * The model settings in the data of a step. In data that is an object the run fills in names,
 * too: a name with a template can be the one of the settings, so it is refused beside settings
 * and above an object.
 */
function settingsIn(/** @type {unknown} */ data, /** @type {string} */ place) {
  const members = typeof data === "string" ? writtenDown(data) : data;
  if (!isPlainObject(members)) return undefined;
  for (const [name, value] of Object.entries(members)) {
    if (TEMPLATE.test(name) && (members.cinatra_llm !== undefined || isPlainObject(value))) {
      throw new UnreadableNeed(`a template fills in the name of a member of ${place}, so the model settings are not certain before the run. Write the name out`);
    }
  }
  return members.cinatra_llm;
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

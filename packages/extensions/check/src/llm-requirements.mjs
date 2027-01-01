// `cinatra.llmRequirements` of an agent package (cinatra#7022): the provider and
// the capability its flow needs, so that they can be read without the flow. The
// packaging steps write it with this module. It states a need only: a model name
// is not copied, and nothing picks a model from it.
import { forEachRunStep, isModelBridgeApiNode, isPlainObject } from "./agent-flow.mjs";
import { builtInRules } from "./constants.mjs";

/** The keys of a need, in the order in which an item holds them. */
const KEYS = Object.freeze(/** @type {const} */ (["preferredProvider", "capabilityRequired"]));

/** @typedef {{ llmProviderIdPattern: string, llmCapabilities: readonly string[] }} NeedForms */

/** The form of each value, as the check of a written entry asks it. A name that a template fills in at run time has none. */
function hasForm(/** @type {string} */ key, /** @type {unknown} */ value, /** @type {NeedForms} */ { llmProviderIdPattern, llmCapabilities }) {
  if (typeof value !== "string") return false;
  return key === "preferredProvider" ? new RegExp(llmProviderIdPattern).test(value) : llmCapabilities.includes(value);
}

/** Whether two lists state the same needs; the order, and an item that stands there twice, say nothing. */
export function sameNeeds(/** @type {ReadonlyArray<Record<string, unknown>>} */ one, /** @type {ReadonlyArray<Record<string, unknown>>} */ other) {
  const [a, b] = [one, other].map((list) => new Set(list.map((item) => JSON.stringify(KEYS.map((key) => item[key] ?? null)))));
  return a.size === b.size && [...a].every((need) => b.has(need));
}

/** The flow states a need that cannot be read. It is never left out in silence. */
export class UnreadableNeed extends Error {}

const TEMPLATE = /\{[{%#]/;

/** Whether a sign of a template stands anywhere in the settings, in a name or in a text. */
function hasTemplate(/** @type {unknown} */ settings) {
  const open = [settings];
  while (open.length > 0) {
    const value = open.pop();
    if (typeof value === "string" && TEMPLATE.test(value)) return true;
    if (value !== null && typeof value === "object") for (const [name, held] of Object.entries(value)) {
      if (TEMPLATE.test(name)) return true;
      open.push(held);
    }
  }
  return false;
}

/** The need that one block of model settings states. One rule for every form it is written in: a template anywhere in it stops it. */
function needOf(/** @type {unknown} */ block, /** @type {string} */ place, /** @type {NeedForms} */ forms) {
  if (block === undefined) return {};
  if (!isPlainObject(block)) throw new UnreadableNeed(`the model settings at ${place} are not an object`);
  const stated = KEYS.filter((key) => block[key] !== undefined);
  for (const key of stated) if (!hasForm(key, block[key], forms)) throw new UnreadableNeed(`${place}.${key} is none of the values it can have`);
  if (hasTemplate(block)) throw new UnreadableNeed(`the model settings at ${place} are not certain before the run, because a template stands in them`);
  return Object.fromEntries(stated.map((key) => [key, block[key]]));
}

/**
 * The model settings in the data of a step. Data that is written as a text is read only when it
 * has no sign of a template and is JSON: any other text is built only at the run, and what it
 * states is not judged here. In data that is an object the run fills in names, too: a name with a
 * template can be the one of the settings, so it is refused beside settings and above an object.
 */
function settingsIn(/** @type {unknown} */ data, /** @type {string} */ place) {
  if (typeof data === "string") {
    if (TEMPLATE.test(data)) return undefined;
    try {
      const written = JSON.parse(data);
      return isPlainObject(written) ? written.cinatra_llm : undefined;
    } catch {
      return undefined;
    }
  }
  if (!isPlainObject(data)) return undefined;
  for (const [name, value] of Object.entries(data)) {
    if (TEMPLATE.test(name) && (data.cinatra_llm !== undefined || isPlainObject(value))) {
      throw new UnreadableNeed(`a template fills in the name of a member of ${place}, so the model settings are not certain before the run. Write the name out`);
    }
  }
  return data.cinatra_llm;
}

/**
 * The places of the model steps whose data is written as a text with a sign of a template, which
 * `settingsIn` does not read.
 * @param {unknown} flow
 * @returns {string[]}
 */
export function templateTextDataPlaces(flow) {
  /** @type {string[]} */
  const places = [];
  forEachRunStep(flow, ({ node, path }) => {
    if (isModelBridgeApiNode(node) && typeof node.data === "string" && TEMPLATE.test(node.data)) places.push(`${path}.data`);
  });
  return places;
}

/**
 * One item for each different need at the root of the flow and at its model
 * steps, subflows included, sorted. Which steps a flow has and which of them call
 * a model is the reading of the run (agent-flow.mjs). An empty list means that
 * the flow states no need; the package then has no entry.
 *
 * @param {unknown} flow
 * @param {NeedForms} [forms] the values a need can have; the written ones by default
 * @returns {Array<{ preferredProvider?: string, capabilityRequired?: "media_input" | "function_tools" | "native_mcp" }>}
 * @throws {UnreadableNeed}
 */
export function llmRequirementsFromFlow(flow, forms = builtInRules()) {
  if (!isPlainObject(flow)) return [];
  /** @type {Map<string, Record<string, unknown>>} */
  const found = new Map();
  const add = (/** @type {unknown} */ block, /** @type {string} */ place) => {
    const need = needOf(block, place, forms);
    if (Object.keys(need).length > 0) found.set(JSON.stringify(need), need);
  };
  const cinatra = isPlainObject(flow.metadata) ? flow.metadata.cinatra : undefined;
  if (isPlainObject(cinatra)) add(cinatra.llm, "$.metadata.cinatra.llm");
  forEachRunStep(flow, ({ node, path }) => {
    if (isModelBridgeApiNode(node)) add(settingsIn(node.data, `${path}.data`), `${path}.data.cinatra_llm`);
  });
  return [...found.keys()].sort().map((key) => found.get(key) ?? {});
}

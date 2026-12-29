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

/** The need that one block of model settings states. */
function needOf(/** @type {unknown} */ block, /** @type {string} */ place) {
  if (block === undefined) return {};
  if (!isPlainObject(block)) throw new UnreadableNeed(`the model settings at ${place} are not an object`);
  const stated = KEYS.filter((key) => block[key] !== undefined);
  for (const key of stated) if (!hasForm(key, block[key])) throw new UnreadableNeed(`${place}.${key} is none of the values it can have`);
  return Object.fromEntries(stated.map((key) => [key, block[key]]));
}

/** The model settings in the data of a step. Data can be written as a text; one that is no JSON is refused only when it names them. */
function settingsIn(/** @type {unknown} */ data, /** @type {string} */ place) {
  let value = data;
  if (typeof data === "string") {
    try {
      value = JSON.parse(data);
    } catch {
      if (data.includes("cinatra_llm")) throw new UnreadableNeed(`${place} is a text with model settings that is no JSON`);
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

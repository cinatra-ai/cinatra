// `cinatra.llmRequirements` of an agent package (cinatra#7022): the provider and
// the capability its flow needs, readable without the flow. The entry states a
// need only; nothing picks a model from it, so a model and an effort are not
// copied. The two packaging steps write it from the flow with this module, and
// the shared check compares the written entry with the same reading.
import { forEachRunStep, isModelBridgeApiNode } from "./run-steps.mjs";

// The provider is copied as the flow names it: core holds no list of the
// connectors, and the flow's own validator refuses a name it does not know.
const CAPABILITIES = Object.freeze(["media_input", "function_tools", "native_mcp"]);

const KEYS = Object.freeze(["preferredProvider", "capabilityRequired"]);

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function holds(key, value) {
  if (key === "capabilityRequired") return CAPABILITIES.includes(value);
  return typeof value === "string" && value.length > 0;
}

/** The flow holds a need this module cannot read. It is never left out in silence: the packaging step stops, the check says so. */
export class UnreadableNeed extends Error {}

/** The item of one well formed block: its need keys, in a fixed order. */
function item(block) {
  return Object.fromEntries(KEYS.filter((key) => block[key] !== undefined).map((key) => [key, block[key]]));
}

/** The need that one `llm` block of the flow states; a template is filled at run time, so its value is not known here. */
function needOf(block, place) {
  if (block === undefined) return {};
  if (!isObject(block)) throw new UnreadableNeed(`the model settings at ${place} are not an object`);
  for (const key of KEYS) {
    const value = block[key];
    if (value === undefined) continue;
    if (!holds(key, value) || value.includes("{{")) throw new UnreadableNeed(`${place}.${key} is none of the values it can have`);
  }
  return item(block);
}

/** The `data` of a step: an object as it is, a text that holds a JSON object as that object; a step without data states no need. */
function stepData(data, place) {
  if (data === undefined) return {};
  let value = data;
  if (typeof data === "string") {
    try {
      value = JSON.parse(data);
    } catch {
      value = undefined;
    }
  }
  if (!isObject(value)) throw new UnreadableNeed(`${place} is no JSON object`);
  return value;
}

/**
 * One item per different block at the flow root and at the model steps, the
 * subflows included, sorted and without duplicates. An empty list means the flow
 * declares none, and then the package holds no entry.
 *
 * Which steps a flow has and which of them call a model is the run's own reading
 * (run-steps.mjs), so a step of any depth and of an inline subflow counts, and a
 * property, a default or an example is no step.
 *
 * @param {unknown} flow
 * @returns {Array<{ preferredProvider?: string, capabilityRequired?: "media_input" | "function_tools" | "native_mcp" }>}
 * @throws {UnreadableNeed} when a block states a need that cannot be read
 */
export function llmRequirementsFromFlow(flow) {
  const found = new Map();
  const add = (block, place) => {
    const need = needOf(block, place);
    if (Object.keys(need).length > 0) found.set(JSON.stringify(need), need);
  };
  add(flow?.metadata?.cinatra?.llm, "$.metadata.cinatra.llm");
  forEachRunStep(flow, ({ node, path }) => {
    if (isModelBridgeApiNode(node)) add(stepData(node.data, `${path}.data`).cinatra_llm, `${path}.data.cinatra_llm`);
  });
  return [...found.keys()].sort().map((key) => found.get(key));
}

/** Why a written entry is badly formed, or `undefined` when it is well formed. */
export function llmRequirementsProblem(written) {
  if (!Array.isArray(written)) return "it is not a list";
  if (written.length === 0) return "it is an empty list";
  for (const [index, entry] of written.entries()) {
    if (!isObject(entry)) return `item ${index} is not an object`;
    const keys = Object.keys(entry);
    if (keys.length === 0) return `item ${index} holds no key`;
    for (const key of keys) {
      if (!KEYS.includes(key)) return `item ${index} holds a key other than ${KEYS.join(" and ")}`;
      if (!holds(key, entry[key])) return `item ${index} holds a ${key} that is none of the values it can have`;
    }
  }
  return undefined;
}

/** True when a well formed entry says the same as the flow. */
export function llmRequirementsMatch(written, expected) {
  return JSON.stringify(written.map(item)) === JSON.stringify(expected);
}

// `cinatra.llmRequirements` of an agent package (cinatra#7022): the provider and
// the capability its flow needs, readable without the flow. The entry states a
// need only; nothing picks a model from it, so a model and an effort are not
// copied. The two packaging steps write it from the flow with this module, and
// the shared check compares the written entry with the same reading.

// The provider is copied as the flow names it: core holds no list of the
// connectors, and the flow's own validator refuses a name it does not know.
const CAPABILITIES = Object.freeze(["media_input", "function_tools", "native_mcp"]);

const KEYS = Object.freeze(["preferredProvider", "capabilityRequired"]);

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function holds(key, value) {
  if (key === "capabilityRequired") return CAPABILITIES.includes(value);
  return typeof value === "string" && value.length > 0;
}

/** The item of one `llm` block: its two need keys, in a fixed order. */
function item(block) {
  const out = {};
  if (!isObject(block)) return out;
  for (const key of KEYS) {
    if (holds(key, block[key])) out[key] = block[key];
  }
  return out;
}

/**
 * One item per different block at the flow root and at the model steps, the
 * subflows included, sorted and without duplicates. An empty list means the flow
 * declares none, and then the package holds no entry.
 *
 * @param {unknown} flow
 * @returns {Array<{ preferredProvider?: string, capabilityRequired?: "media_input" | "function_tools" | "native_mcp" }>}
 */
export function llmRequirementsFromFlow(flow) {
  const found = new Map();
  const open = [flow];
  while (open.length > 0) {
    const node = open.pop();
    if (node === null || typeof node !== "object") continue;
    for (const block of [node.metadata?.cinatra?.llm, node.data?.cinatra_llm]) {
      const need = item(block);
      if (Object.keys(need).length > 0) found.set(JSON.stringify(need), need);
    }
    for (const child of Object.values(node)) open.push(child);
  }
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

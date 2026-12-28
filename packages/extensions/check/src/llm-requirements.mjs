// `cinatra.llmRequirements` of an agent package (cinatra#7022): the provider and
// the capability its flow needs, readable without the flow. The entry states a
// need only; nothing picks a model from it, so a model and an effort are not
// copied. The two packaging steps write it from the flow with this module, and
// the shared check compares the written entry with the same reading.

const LLM_REQUIREMENT_VALUES = Object.freeze({
  preferredProvider: Object.freeze(["openai", "anthropic", "gemini"]),
  capabilityRequired: Object.freeze(["media_input", "function_tools", "native_mcp"]),
});

const KEYS = Object.keys(LLM_REQUIREMENT_VALUES);

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** The item of one `llm` block: its two need keys, in a fixed order. */
function item(block) {
  const out = {};
  if (!isObject(block)) return out;
  for (const key of KEYS) {
    if (LLM_REQUIREMENT_VALUES[key].includes(block[key])) out[key] = block[key];
  }
  return out;
}

/**
 * One item per different block at the flow root and at the model steps, the
 * subflows included, sorted and without duplicates. An empty list means the flow
 * declares none, and then the package holds no entry.
 *
 * @param {unknown} flow
 * @returns {Array<{ preferredProvider?: "openai" | "anthropic" | "gemini", capabilityRequired?: "media_input" | "function_tools" | "native_mcp" }>}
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
      if (!LLM_REQUIREMENT_VALUES[key].includes(entry[key])) {
        return `item ${index} holds a ${key} that is none of ${LLM_REQUIREMENT_VALUES[key].join(", ")}`;
      }
    }
  }
  return undefined;
}

/** True when a well formed entry says the same as the flow. */
export function llmRequirementsMatch(written, expected) {
  return JSON.stringify(written.map(item)) === JSON.stringify(expected);
}

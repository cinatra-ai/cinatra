// What an agent's context slots may say: the list `metadata.cinatra.contextSlots`
// of its flow file (cinatra#7743).
//
// The check of an extension package, core's reader
// (packages/extensions/src/agent-context-slots-reader.ts) and the install gate
// judge a list with this one function. The flow loader is Python
// (docker/wayflow/context_subflow_injection.py); both are tested on one table,
// docker/wayflow/tests/fixtures/context_slot_entries.json. Of an id, only that it is
// a text is judged here: how it is spelled (an empty one included), and an id declared
// twice, are judged by the loader alone. Only here, a count beyond the safe whole
// numbers is refused.

const SLOT_KEYS = new Set([
  "slotId",
  "acceptedArtifactExtensions",
  "selectionMode",
  "resolutionMode",
  "minItems",
  "maxItems",
  "readableOnly",
]);
const SELECTION_MODES = ["interactive", "autonomous"];
const RESOLUTION_MODES = ["override", "accumulate"];

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isFilledText = (value) => typeof value === "string" && value.length > 0;

/**
 * Whether a node of a flow file is a flow of its own, as the loader reads it
 * (`_is_flow_definition`). Only such a node, or the file itself, declares slots.
 * @param {any} node
 * @returns {boolean}
 */
export function isFlowDefinition(node) {
  return (
    isObject(node) &&
    typeof node.id === "string" &&
    (isObject(node.$referenced_components) ||
      typeof node.start_node === "string" ||
      isObject(node.start_node) ||
      Array.isArray(node.nodes))
  );
}

/** @param {any} slot @returns {string | null} what is wrong with one slot */
function slotProblem(slot) {
  if (!isObject(slot)) return "must be an object";
  if (typeof slot.slotId !== "string") return "slotId must be a text";
  const unknown = Object.keys(slot).filter((key) => !SLOT_KEYS.has(key));
  if (unknown.length > 0) return `has the unknown key ${unknown.join(", ")}`;
  const accepted = slot.acceptedArtifactExtensions;
  if (!Array.isArray(accepted) || accepted.length === 0) {
    return "acceptedArtifactExtensions must be a list with at least one entry";
  }
  // The name of a package, or a text that an artifact package has in its `satisfies`.
  const wrong = accepted.findIndex((entry) => !isFilledText(entry));
  if (wrong !== -1) return `acceptedArtifactExtensions[${wrong}] must be a text that is not empty`;
  if (!SELECTION_MODES.includes(slot.selectionMode)) return `selectionMode must be ${SELECTION_MODES.join(" or ")}`;
  if (!RESOLUTION_MODES.includes(slot.resolutionMode)) return `resolutionMode must be ${RESOLUTION_MODES.join(" or ")}`;
  const { minItems, maxItems, readableOnly } = slot;
  if (minItems !== undefined && !(Number.isSafeInteger(minItems) && minItems >= 0)) {
    return "minItems must be a whole number from 0";
  }
  if (maxItems !== undefined && !(Number.isSafeInteger(maxItems) && maxItems >= 1)) {
    return "maxItems must be a whole number from 1";
  }
  if (minItems !== undefined && maxItems !== undefined && minItems > maxItems) return "minItems must be ≤ maxItems";
  // Such a slot takes one selection at most, so a second required one never comes.
  if (slot.resolutionMode === "override" && minItems > 1) return "minItems must be 0 or 1 when resolutionMode is override";
  if (readableOnly !== undefined && typeof readableOnly !== "boolean") return "readableOnly must be true or false";
  return null;
}

/**
 * The first problem of a `contextSlots` list, with the slot it is in, or null.
 * @param {unknown} slots
 * @returns {string | null}
 */
export function contextSlotsProblem(slots) {
  if (!Array.isArray(slots)) return "contextSlots must be a list";
  for (const [index, slot] of slots.entries()) {
    const problem = slotProblem(slot);
    if (problem) return `context slot ${isFilledText(slot?.slotId) ? `"${slot.slotId}"` : `number ${index + 1}`}: ${problem}`;
  }
  return null;
}

/**
 * The problems of every `contextSlots` list in a flow file: the file's own, and
 * those of the flows inside it.
 * @param {unknown} oas
 * @returns {string[]}
 */
export function contextSlotProblemsInFlow(oas) {
  const problems = [];
  /** @type {any[]} */
  const open = [oas];
  while (open.length > 0) {
    const node = open.pop();
    if (node === null || typeof node !== "object") continue;
    const slots = node === oas || isFlowDefinition(node) ? node.metadata?.cinatra?.contextSlots : null;
    const problem = slots === undefined || slots === null ? null : contextSlotsProblem(slots);
    if (problem) problems.push(problem);
    for (const value of Object.values(node)) open.push(value);
  }
  return problems;
}

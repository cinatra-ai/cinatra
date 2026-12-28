// What an agent's context slots may say: the list `metadata.cinatra.contextSlots`
// of its flow file, and above all `acceptedArtifactExtensions` (cinatra#7743).
//
// An entry of `acceptedArtifactExtensions` is a package name, or an object with a
// package (`artifact`), file forms (`mimeTypes`), or both. Each entry is an
// alternative; inside an entry both conditions must be true. The check of an
// extension package, core's reader (packages/extensions/src/agent-context-slots-reader.ts)
// and the install gate judge a list with this one function. The flow loader is
// Python (docker/wayflow/context_subflow_injection.py); both are tested on one
// table, docker/wayflow/tests/fixtures/context_slot_entries.json.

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

/** `application/pdf`, or a whole family: `image/*`. Lower case, no parameters. */
const FILE_FORM = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/(?:\*|[a-z0-9][a-z0-9!#$&^_.+-]*)$/;

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isName = (value) => typeof value === "string" && value.length > 0;

/** @param {any} entry @returns {string | null} what is wrong with one entry */
function entryProblem(entry) {
  if (isName(entry)) return null;
  if (!isObject(entry)) return "must be a package name, or an object with artifact, mimeTypes or both";
  const unknown = Object.keys(entry).filter((key) => key !== "artifact" && key !== "mimeTypes");
  if (unknown.length > 0) return `has the unknown key ${unknown.join(", ")}`;
  const hasArtifact = "artifact" in entry;
  const hasForms = "mimeTypes" in entry;
  if (!hasArtifact && !hasForms) return "names neither a package (artifact) nor a file form (mimeTypes)";
  if (hasArtifact && !isName(entry.artifact)) return "artifact must be a package name";
  if (!hasForms) return null;
  if (!Array.isArray(entry.mimeTypes) || entry.mimeTypes.length === 0) {
    return "mimeTypes must be a list with at least one file form";
  }
  for (const form of entry.mimeTypes) {
    if (typeof form !== "string" || !FILE_FORM.test(form)) {
      return `${JSON.stringify(form)} is no file form: write one like application/pdf, or a family like image/*`;
    }
  }
  return null;
}

/** @param {any} slot @returns {string | null} what is wrong with one slot */
function slotProblem(slot) {
  if (!isObject(slot)) return "must be an object";
  if (!isName(slot.slotId)) return "slotId must be a text";
  const unknown = Object.keys(slot).filter((key) => !SLOT_KEYS.has(key));
  if (unknown.length > 0) return `has the unknown key ${unknown.join(", ")}`;
  const accepted = slot.acceptedArtifactExtensions;
  if (!Array.isArray(accepted) || accepted.length === 0) {
    return "acceptedArtifactExtensions must be a list with at least one entry";
  }
  for (const [index, entry] of accepted.entries()) {
    const problem = entryProblem(entry);
    if (problem) return `acceptedArtifactExtensions[${index}] ${problem}`;
  }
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
    if (problem) return `context slot ${isName(slot?.slotId) ? `"${slot.slotId}"` : `number ${index + 1}`}: ${problem}`;
  }
  return null;
}

/**
 * The problems of every `contextSlots` list in a flow file, also in the flows
 * inside it.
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
    const slots = node.metadata?.cinatra?.contextSlots;
    const problem = slots === undefined || slots === null ? null : contextSlotsProblem(slots);
    if (problem) problems.push(problem);
    for (const value of Object.values(node)) open.push(value);
  }
  return problems;
}

/** @typedef {string | { artifact?: string, mimeTypes: string[] }} ContextSlotEntry */

/**
 * Whether the parent's entries accept everything this entry of a child's slot
 * accepts.
 * @param {ReadonlyArray<ContextSlotEntry>} parent
 * @param {ContextSlotEntry} child
 * @returns {boolean}
 */
export function contextEntriesCover(parent, child) {
  if (typeof child === "string") return parent.includes(child);
  return child.mimeTypes.every((form) =>
    parent.some((entry) =>
      typeof entry === "string"
        ? entry === child.artifact
        : (entry.artifact === undefined || entry.artifact === child.artifact) &&
          entry.mimeTypes.some((wide) => wide === form || (wide.endsWith("/*") && form.startsWith(wide.slice(0, -1)))),
    ),
  );
}

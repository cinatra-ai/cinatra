// What an agent's context slots may say: the list `metadata.cinatra.contextSlots`
// of its flow file (cinatra#7743).
//
// The check of an extension package, core's reader
// (packages/extensions/src/agent-context-slots-reader.ts) and the install gate
// judge a list with this one function. The flow loader is Python
// (docker/wayflow/context_subflow_injection.py); both are tested on one table,
// docker/wayflow/tests/fixtures/context_slot_entries.json. Only here, a count beyond the
// safe whole numbers is refused.

import { NESTING_KEYS } from "./agent-flow.mjs";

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

// The loader puts the id into titles, step names and a request header, and fills it into a
// template in place of `__SLOT__`.
const SLOT_ID_RE = /^[A-Za-z][A-Za-z0-9]*(?:[-_][A-Za-z0-9]+)*$/;

/** A package name `@<vendor>/<slug>`. */
export const SCOPED_PACKAGE_NAME_RE = /^@[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/;

/** A file form: `application/pdf`, or a whole family, `image/*`. Lower case, no parameters. */
const FILE_FORM_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/(?:\*|[a-z0-9][a-z0-9!#$&^_.+-]*)$/;

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isFilledText = (value) => typeof value === "string" && value.length > 0;

/**
 * Whether a node has the shape of a flow, as the loader reads it (`_is_flow_definition`).
 * The loader reads this shape for a component without a kind only (see `flowIndex`).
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

/** The kinds of a flow (`_FLOW_KINDS` of the loader). */
export const FLOW_KINDS = Object.freeze(["Flow", "ExtendedFlow"]);
/** @param {any} component @returns {boolean} */
export const isFlowKind = (component) => FLOW_KINDS.includes(component?.component_type);
/** A flow (`_is_flow`): by its kind, or by its shape when it has none. */
const isFlow = (component) =>
  isFlowKind(component) ||
  ((component.component_type === undefined || component.component_type === null) && isFlowDefinition(component));
/**
 * Where a component holds another one, besides its `$referenced_components` table
 * (`_HOLDING_KEYS` of the loader). Every other key is data and is not read.
 */
export const HOLDING_KEYS = Object.freeze([
  ...NESTING_KEYS.filter((key) => key !== "$referenced_components"),
  "flows",
  "context_providers",
]);
/** A name (`_is_reference`): a bare one, or `{ "$component_ref": … }` whatever stands beside it. */
export const isReference = (value) => typeof value === "string" || (isObject(value) && "$component_ref" in value);
/** The name a reference gives (`_component_ref`). @returns {string | undefined} */
export function componentRef(value) {
  if (typeof value === "string") return value;
  const name = isObject(value) ? value["$component_ref"] : undefined;
  return typeof name === "string" ? name : undefined;
}

const MARKER_PREFIXES = ["author-placed-context-resolution-for-", "loader-injected-context-resolution-for-"];
/** The slot a component's context marker names, whatever kind it is (`_purpose_slot`). @returns {string | undefined} */
export function markerOf(component) {
  const purpose = component?.metadata?.cinatra?.purpose;
  if (typeof purpose !== "string") return undefined;
  for (const prefix of MARKER_PREFIXES) {
    if (purpose.startsWith(prefix) && purpose.length > prefix.length) return purpose.slice(prefix.length);
  }
  return undefined;
}

/** Two parsed JSON values that hold the same, in whatever order their keys are written. */
function sameData(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  const keys = Object.keys(a);
  return Array.isArray(a) === Array.isArray(b) && keys.length === Object.keys(b).length &&
    keys.every((key) => Object.hasOwn(b, key) && sameData(a[key], b[key]));
}

const tableOf = (component) =>
  isObject(component["$referenced_components"]) ? component["$referenced_components"] : {};

/**
 * The tables a name in `component` is looked up in (`_within` of the loader): its own in front of those around it. No
 * entry is copied, and a component that brings no table of its own keeps the scope around it.
 */
function within(around, component) {
  const table = tableOf(component);
  return Object.keys(table).length === 0 ? around : Object.create(around, Object.getOwnPropertyDescriptors(table));
}

/**
 * Every table entry by name, and the tables around the place where each component is written (`_survey`).
 * @param {any} doc
 */
function survey(doc) {
  const everywhere = new Map();
  const home = new Map();
  const inner = new Map();
  const pending = [[doc, Object.create(null)]];
  while (pending.length > 0) {
    const [value, around] = pending.pop();
    if (Array.isArray(value)) for (const item of value) pending.push([item, around]);
    if (!isObject(value)) continue;
    home.set(value, around);
    const scope = within(around, value);
    inner.set(value, scope);
    for (const [name, entry] of Object.entries(tableOf(value))) {
      everywhere.set(name, [...(everywhere.get(name) ?? []), entry]);
      pending.push([entry, scope]);
    }
    if (!isReference(value)) {
      for (const key of HOLDING_KEYS) if (Object.hasOwn(value, key)) pending.push([value[key], scope]);
    }
  }
  return { everywhere, home, inner };
}

/**
 * The components of one flow file, as the loader's `_FlowIndex` reads them: only
 * where the format puts them. `flows` starts with the file itself; a name is looked
 * up in the tables around the place where it is written, then in the whole file
 * when it stands there once. `placed` holds the context steps of each flow,
 * `strays` the marked components that are no step, `unreadable` the names that
 * cannot be told apart, `referrers` the components that hold a flow by name.
 *
 * @param {any} doc
 * @returns {{
 *   flows: Record<string, unknown>[],
 *   components: Record<string, unknown>[],
 *   placed: Map<Record<string, unknown>, Set<Record<string, unknown>>>,
 *   strays: Record<string, unknown>[],
 *   unreadable: string[],
 *   referrers: Map<Record<string, unknown>, Record<string, unknown>[]>,
 * }}
 */
export function flowIndex(doc) {
  const flows = [];
  const components = [];
  const placed = new Map();
  const unresolved = [];
  const referrers = new Map();
  if (!isObject(doc)) return { flows, components, placed, strays: [], unreadable: [], referrers };
  const { everywhere, home, inner } = survey(doc);
  const seen = new Set();
  // The nodes the flow being read writes in full in `nodes`, by id. An equal copy at its start or at an end of its
  // edges is that node, as the loader reads it, and not another one.
  let written = new Map();
  const isCopy = (component) => {
    const node = written.get(component.id);
    return node !== undefined && node !== component && sameData(node, component);
  };

  const named = (value, scope) => {
    let entry = value;
    let around = scope;
    const names = new Set();
    while (isReference(entry)) {
      around = (isObject(entry) ? home.get(entry) : undefined) ?? around;
      const name = componentRef(entry);
      if (name === undefined || names.has(name)) return undefined;
      names.add(name);
      if (name in around) {
        entry = around[name];
        continue;
      }
      const kept = everywhere.get(name) ?? [];
      if (kept.length !== 1) {
        if (kept.length > 0) unresolved.push(name);
        return undefined;
      }
      entry = kept[0];
    }
    return isObject(entry) ? entry : undefined;
  };
  const scopeIn = (component) => inner.get(component);
  const enter = (component) => {
    seen.add(component);
    components.push(component);
    return scopeIn(component);
  };
  const refer = (to, holder) => void referrers.set(to, [...(referrers.get(to) ?? []), holder]);
  const hold = (value, scope, holder) => {
    if (Array.isArray(value)) {
      for (const item of value) hold(item, scope, holder);
      return;
    }
    const component = named(value, scope);
    if (!component) {
      // The file's own flow stands in no table; a node can name it.
      const name = isReference(value) ? componentRef(value) : undefined;
      if (name !== undefined && name === doc.id) refer(doc, holder);
      return;
    }
    if (isReference(value) && isFlow(component)) refer(component, holder);
    if (seen.has(component) || isCopy(component)) return;
    if (isFlow(component)) {
      flow(component);
      return;
    }
    const here = enter(component);
    for (const entry of Object.values(tableOf(component))) hold(entry, here, component);
    children(component, here);
  };
  const children = (component, scope) => {
    for (const key of HOLDING_KEYS) {
      if (Object.hasOwn(component, key)) hold(component[key], scope, component);
    }
  };
  const flow = (definition) => {
    flows.push(definition);
    const here = enter(definition);
    const listed = Array.isArray(definition.nodes) ? definition.nodes : [];
    const around = written;
    written = new Map(listed.filter((node) => isObject(node) && !isReference(node) && typeof node.id === "string")
      .map((node) => [node.id, node]));
    for (const entry of [...Object.values(tableOf(definition)), ...listed]) {
      const component = named(entry, here);
      if (!component) continue;
      if (component.component_type === "FlowNode" && markerOf(component) !== undefined) {
        placed.set(definition, (placed.get(definition) ?? new Set()).add(component));
      }
      hold(component, here, definition);
    }
    children(definition, here);
    written = around;
  };
  flow(doc);

  const steps = new Set([...placed.values()].flatMap((set) => [...set]));
  return {
    flows,
    components,
    placed,
    strays: components.filter((component) => markerOf(component) !== undefined && !steps.has(component)),
    unreadable: [...new Set(unresolved)].sort(),
    referrers,
  };
}

const isPackageName = (value) => typeof value === "string" && SCOPED_PACKAGE_NAME_RE.test(value);

/**
 * What is wrong with one entry of `acceptedArtifactExtensions`, or null. An entry is a package
 * name, or an object with a package (`artifact`), file forms (`mimeTypes`), or both. The
 * entries are alternatives; inside an object both conditions must be true.
 * @param {any} entry
 * @returns {string | null}
 */
function entryProblem(entry) {
  if (isPackageName(entry)) return null;
  if (!isObject(entry)) return "must be a package name such as @vendor/name, or an object with artifact, mimeTypes or both";
  const unknown = Object.keys(entry).filter((key) => key !== "artifact" && key !== "mimeTypes");
  if (unknown.length > 0) return `has the unknown key ${unknown.join(", ")}`;
  const { artifact, mimeTypes } = entry;
  if (artifact === undefined && mimeTypes === undefined) return "names neither a package (artifact) nor a file form (mimeTypes)";
  if (artifact !== undefined && !isPackageName(artifact)) return "artifact must be a package name such as @vendor/name";
  if (mimeTypes === undefined) return null;
  if (!Array.isArray(mimeTypes) || mimeTypes.length === 0) return "mimeTypes must be a list with at least one file form";
  const wrong = mimeTypes.findIndex((form) => typeof form !== "string" || !FILE_FORM_RE.test(form));
  return wrong === -1 ? null : `mimeTypes[${wrong}] must be a file form such as application/pdf, or a family such as image/*`;
}

/**
 * The same text for two entries that name the same package and forms; the order of the forms does not count.
 * @param {string | { artifact?: string, mimeTypes: string[] }} entry an entry as core's reader gives it
 * @returns {string}
 */
export function contextSlotEntryKey(entry) {
  return typeof entry === "string" ? entry : JSON.stringify([entry.artifact ?? null, [...new Set(entry.mimeTypes)].sort()]);
}

/** @param {any} slot @returns {string | null} what is wrong with one slot */
function slotProblem(slot) {
  if (!isObject(slot)) return "must be an object";
  if (typeof slot.slotId !== "string") return "slotId must be a text";
  if (!SLOT_ID_RE.test(slot.slotId)) {
    return "slotId must be letters and digits, start with a letter and have single - or _ only between letters or digits";
  }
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
  const ids = new Set();
  for (const [index, slot] of slots.entries()) {
    const problem = slotProblem(slot) ?? (ids.has(slot.slotId) ? "slotId is declared twice" : null);
    if (problem) return `context slot ${isFilledText(slot?.slotId) ? `"${slot.slotId}"` : `number ${index + 1}`}: ${problem}`;
    ids.add(slot.slotId);
  }
  return null;
}

/**
 * The problems of every `contextSlots` list the loader reads in a flow file: the
 * file's own, and those of the flows `flowIndex` finds in it.
 * @param {unknown} oas
 * @returns {string[]}
 */
export function contextSlotProblemsInFlow(oas) {
  const problems = [];
  for (const flow of flowIndex(oas).flows) {
    const slots = /** @type {any} */ (flow).metadata?.cinatra?.contextSlots;
    const problem = slots === undefined || slots === null ? null : contextSlotsProblem(slots);
    if (problem) problems.push(problem);
  }
  return problems;
}

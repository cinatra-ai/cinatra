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
    if (seen.has(component)) return;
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
    for (const entry of [...Object.values(tableOf(definition)), ...listed]) {
      const component = named(entry, here);
      if (!component) continue;
      if (component.component_type === "FlowNode" && markerOf(component) !== undefined) {
        placed.set(definition, (placed.get(definition) ?? new Set()).add(component));
      }
      hold(component, here, definition);
    }
    children(definition, here);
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

// ---------------------------------------------------------------------------
// Parent-satisfied context slots (plan (C) item 0.29, cinatra#3032): a composite
// agent declares which of its own slots satisfy which slots of the agents it
// embeds, one line per child slot, in `metadata.cinatra.parentSatisfiedContextSlots`.
//
// A line removes the child's own pause: at run time the child no longer asks, it
// receives. A line that promises the child something the parent's slot cannot
// deliver — a kind of artifact the child accepts and the parent does not, more
// references than the child's bounds admit, another resolution, or a writable
// reference into a read-only slot — would show up only as a run that quietly
// worked on the wrong material. So the installation refuses it
// (src/lib/extension-install-pipeline.ts), and the check of a package says the
// same (cinatra#7704), both with these functions.
//
// "The child receives the pinned revisions the parent's selection finalized" is
// not judged: no manifest can get it wrong, as the loader hands the parent's
// finalized selection down as it is.
// ---------------------------------------------------------------------------

/**
 * @typedef {string | { artifact?: string, mimeTypes: string[] }} SlotEntry
 * @typedef {{ slotId: string, acceptedArtifactExtensions: SlotEntry[], selectionMode: "interactive" | "autonomous", resolutionMode: "override" | "accumulate", minItems?: number, maxItems?: number, readableOnly?: boolean }} ContextSlot
 * @typedef {{ parentSlotId: string, childPackage: string, childSlotId: string }} SlotLine
 * @typedef {{ packageName: string | null, slots: ContextSlot[], lines?: SlotLine[] }} SlotCarrier
 * @typedef {{ packageName: string | null, parentSlots: ContextSlot[], lines: SlotLine[], children: SlotCarrier[], carriers?: SlotCarrier[], malformed?: string[] }} SlotComposition
 */

/** An object that names only a package is that package's name. @param {any} entry @returns {SlotEntry} */
function readEntry(entry) {
  if (typeof entry === "string") return entry;
  const { artifact, mimeTypes } = entry;
  if (!mimeTypes) return artifact;
  return { ...(artifact === undefined ? {} : { artifact }), mimeTypes: [...mimeTypes] };
}

/**
 * The `contextSlots` an agent's flow declares; `[]` when it declares none. A list
 * that is wrong is refused: this throws, and the message names the slot.
 * @param {unknown} oas
 * @returns {ContextSlot[]}
 */
export function readContextSlots(oas) {
  const slots = /** @type {any} */ (oas)?.metadata?.cinatra?.contextSlots;
  if (slots === undefined || slots === null) return [];
  const problem = contextSlotsProblem(slots);
  if (problem) throw new Error(problem);
  return /** @type {any[]} */ (slots).map((s) => ({
    slotId: s.slotId,
    acceptedArtifactExtensions: s.acceptedArtifactExtensions.map(readEntry),
    selectionMode: s.selectionMode,
    resolutionMode: s.resolutionMode,
    ...(typeof s.minItems === "number" ? { minItems: s.minItems } : {}),
    ...(typeof s.maxItems === "number" ? { maxItems: s.maxItems } : {}),
    ...(typeof s.readableOnly === "boolean" ? { readableOnly: s.readableOnly } : {}),
  }));
}

const LINE_KEYS = ["parentSlotId", "childPackage", "childSlotId"];

/** @param {any} line @returns {string | null} what is wrong with one line */
function lineProblem(line) {
  if (!isObject(line)) return "must be an object";
  // A key "__proto__" is passed over: the schema this reading replaced did not count it either.
  const unknown = Object.keys(line).filter((key) => !LINE_KEYS.includes(key) && key !== "__proto__");
  if (unknown.length > 0) return `has the unknown key ${unknown.join(", ")}`;
  const missing = LINE_KEYS.find((key) => !isFilledText(line[key]));
  return missing ? `${missing} must be a text that is not empty` : null;
}

/**
 * The lines a flow declares, read strictly: a declaration that is present and
 * wrong is never "nothing to check".
 * @param {unknown} oas
 * @returns {{ ok: true, lines: SlotLine[] } | { ok: false, error: string }}
 */
export function readParentSlotLines(oas) {
  const lines = /** @type {any} */ (oas)?.metadata?.cinatra?.parentSatisfiedContextSlots;
  if (lines === undefined || lines === null) return { ok: true, lines: [] };
  const wrong = (problem) => /** @type {const} */ ({ ok: false, error: `parentSatisfiedContextSlots is malformed: ${problem}` });
  if (!Array.isArray(lines)) return wrong("it must be a list");
  for (const [index, line] of lines.entries()) {
    const problem = lineProblem(line);
    if (problem) return wrong(`line number ${index + 1}: ${problem}`);
  }
  return { ok: true, lines: lines.map(({ parentSlotId, childPackage, childSlotId }) => ({ parentSlotId, childPackage, childSlotId })) };
}

/**
 * Read a composed agent document into the shape the fit check reads. The composite
 * agent is the root flow; the agents it embeds are the nested flows the document
 * carries, each naming its own package — the traversal the loader makes when it
 * decides where to inject.
 * @param {unknown} oas
 * @returns {SlotComposition}
 */
export function readContextSlotComposition(oas) {
  if (!isObject(oas)) return { packageName: null, parentSlots: [], lines: [], children: [] };
  const root = /** @type {any} */ (oas);
  /** @type {SlotCarrier[]} */
  const children = [];
  /** @type {SlotCarrier[]} */
  const carriers = [];
  /** @type {string[]} */
  const malformed = [];

  // A slot list that is wrong is a conflict of its own, never "no slots".
  const slotsOf = (flow, owner) => {
    try {
      return readContextSlots(flow);
    } catch (err) {
      malformed.push(`${owner}: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
  };

  const index = flowIndex(root);
  // A flow's slots are owned as the loader's injection resolves it: by its own name and the name of each component
  // that holds it by name. Two different names are a conflict where a line has to name one.
  /** @type {string[]} */
  const ambiguous = [];
  const packageNameOf = (component) => {
    const value = component?.metadata?.cinatra?.packageName;
    return typeof value === "string" && value.length > 0 ? value : null;
  };
  const ownerOf = (flow) => {
    const own = packageNameOf(flow);
    const names = new Set([own, ...(index.referrers.get(flow) ?? []).map(packageNameOf)].filter((n) => n !== null));
    const name = own ?? (names.size === 1 ? [...names][0] : null);
    const problem = names.size > 1 ? `ambiguous owner package for declared contextSlots: ${[...names].sort().join(", ")}` : null;
    return { name, problem };
  };

  // The flows the loader reads, from the one reading the package check asks too.
  for (const record of index.flows.slice(1)) {
    const { name, problem } = ownerOf(record);
    const slots = slotsOf(record, name ?? "an embedded agent");
    const read = readParentSlotLines(record);
    if (read.ok === false) malformed.push(`${name ?? "an embedded agent"}: ${read.error}`);
    const lines = read.ok === true ? read.lines : [];
    if (slots.length > 0 && problem) ambiguous.push(problem);
    if (slots.length > 0) children.push({ packageName: name, slots, lines });
    if (slots.length > 0 || lines.length > 0) carriers.push({ packageName: name, slots, lines });
  }

  const { name, problem } = ownerOf(root);
  const rootSlots = slotsOf(root, name ?? "this agent");
  const rootRead = readParentSlotLines(root);
  if (rootRead.ok === false) malformed.push(`${name ?? "this agent"}: ${rootRead.error}`);
  const rootLines = rootRead.ok === true ? rootRead.lines : [];
  if (rootSlots.length > 0 && problem) ambiguous.push(problem);
  if ([rootLines, ...carriers.map((c) => c.lines ?? [])].some((lines) => lines.length > 0)) malformed.push(...ambiguous);
  return {
    packageName: name,
    parentSlots: rootSlots,
    lines: rootLines,
    children,
    carriers: [{ packageName: name, slots: rootSlots, lines: rootLines }, ...carriers],
    malformed,
  };
}

/** @param {SlotLine} line */
function describeLine(line) {
  return `"${line.parentSlotId}" -> ${line.childPackage} "${line.childSlotId}"`;
}

/** The bounds a slot admits, with the schema's own defaults made explicit. @param {ContextSlot} slot */
function bounds(slot) {
  return {
    min: typeof slot.minItems === "number" ? slot.minItems : 0,
    max: typeof slot.maxItems === "number" ? slot.maxItems : Number.POSITIVE_INFINITY,
  };
}

/**
 * Check every declared line against the children's own slots. A composition with
 * no lines fits by definition: a child with no line keeps its own pause, and a
 * child with no slot receives nothing.
 * @param {SlotComposition} composition
 * @returns {{ compatible: true } | { compatible: false, conflicts: string[] }}
 */
export function checkParentSatisfiedContextSlots(composition) {
  /** @type {string[]} */
  const conflicts = [...(composition.malformed ?? [])];

  // Every declaration carrier, not only the root (the loader reads the lines off every carrier and enforces them at
  // mount). A composition handed in without a carrier list is read as the single root carrier it used to be.
  const carriers = composition.carriers ?? [
    { packageName: composition.packageName, slots: composition.parentSlots, lines: composition.lines },
    ...composition.children,
  ];
  const declaring = carriers.filter((c) => (c.lines ?? []).length > 0);
  if (declaring.length === 0 && conflicts.length === 0) return { compatible: true };

  for (const carrier of declaring) checkOneCarrier(carrier, carriers, composition, conflicts);

  return conflicts.length === 0 ? { compatible: true } : { compatible: false, conflicts };
}

/**
 * One carrier's lines against the agents that carrier embeds.
 * @param {SlotCarrier} carrier
 * @param {SlotCarrier[]} carriers
 * @param {SlotComposition} composition
 * @param {string[]} conflicts
 */
function checkOneCarrier(carrier, carriers, composition, conflicts) {
  const parentBySlot = new Map(carrier.slots.map((s) => [s.slotId, s]));
  /** @type {Map<string, ContextSlot[]>} */
  const childrenByPackage = new Map();
  const embedded = composition.carriers === undefined ? composition.children : carriers.filter((c) => c !== carrier);
  for (const child of embedded) {
    if (child.packageName === null) continue;
    const existing = childrenByPackage.get(child.packageName) ?? [];
    childrenByPackage.set(child.packageName, [...existing, ...child.slots]);
  }

  // One line per child slot (item 0.29). Two lines for one child slot are two
  // answers to "which pick does this child receive".
  const seen = new Set();
  for (const line of carrier.lines ?? []) {
    const key = `${line.childPackage} ${line.childSlotId}`;
    if (seen.has(key)) {
      conflicts.push(`${describeLine(line)}: declared twice — one line per child slot, or the child ` + "receives two answers to one question");
      continue;
    }
    seen.add(key);

    const parent = parentBySlot.get(line.parentSlotId);
    if (!parent) {
      conflicts.push(`${describeLine(line)}: this agent declares no context slot "${line.parentSlotId}" ` + "— a slot cannot satisfy a child with a pick it never makes");
      continue;
    }
    const childSlots = childrenByPackage.get(line.childPackage);
    if (!childSlots) {
      conflicts.push(`${describeLine(line)}: this agent embeds no agent "${line.childPackage}" that ` + "declares context slots");
      continue;
    }
    // Two agents that fit: the line does not say which one gets the pick. The same sentence as the loader's.
    const targets = embedded.filter((c) => c.packageName === line.childPackage && c.slots.some((s) => s.slotId === line.childSlotId)).length;
    if (targets > 1) {
      conflicts.push(
        `${describeLine(line)}: ${targets} different embedded agents declare ${line.childPackage} slot ` +
          `"${line.childSlotId}", so the line does not say which one receives the pick. Embed one of them.`,
      );
      continue;
    }
    const child = childSlots.find((s) => s.slotId === line.childSlotId);
    if (!child) {
      conflicts.push(`${describeLine(line)}: ${line.childPackage} declares no context slot ` + `"${line.childSlotId}"`);
      continue;
    }

    // "the parent slot accepts every extension the child slot accepts"
    const show = (entries) => entries.map((e) => (typeof e === "string" ? e : JSON.stringify(e))).join(", ");
    const missingIn = (other, own) => {
      const known = new Set(other.acceptedArtifactExtensions.map(contextSlotEntryKey));
      return own.acceptedArtifactExtensions.filter((e) => !known.has(contextSlotEntryKey(e)));
    };
    const unaccepted = missingIn(parent, child);
    // The parent's pick is handed down as it is, and with a file form it could be a file the child does not take. Which
    // form covers which is not compared here: with one in either list, the two have to name the same entries.
    const withForms = [parent, child].some((slot) => slot.acceptedArtifactExtensions.some((e) => typeof e !== "string"));
    if (withForms && (unaccepted.length > 0 || missingIn(child, parent).length > 0)) {
      conflicts.push(
        `${describeLine(line)}: this agent's slot accepts [${show(parent.acceptedArtifactExtensions)}] and the child's ` +
          `[${show(child.acceptedArtifactExtensions)}] — with a file form in one of them, both must name the same entries`,
      );
    } else if (unaccepted.length > 0) {
      conflicts.push(
        `${describeLine(line)}: the child accepts [${show(unaccepted)}], which this ` +
          `agent's slot does not (it accepts [${show(parent.acceptedArtifactExtensions)}]) ` +
          "— it could hand down nothing for those",
      );
    }

    // "its cardinality fits the child's bounds"
    const p = bounds(parent);
    const c = bounds(child);
    if (p.min < c.min || p.max > c.max) {
      const count = (n) => (Number.isFinite(n) ? String(n) : "unbounded");
      conflicts.push(
        `${describeLine(line)}: this agent's slot selects ${count(p.min)}..${count(p.max)} ` +
          `references and the child admits ${count(c.min)}..${count(c.max)} — a pick outside ` +
          "the child's bounds could be handed down",
      );
    }

    // "the resolution mode matches"
    if (parent.resolutionMode !== child.resolutionMode) {
      conflicts.push(
        `${describeLine(line)}: this agent's slot resolves "${parent.resolutionMode}" and the ` +
          `child expects "${child.resolutionMode}" — the child would read a differently ` +
          "ordered set from the one it was written for",
      );
    }

    // "a read-only child slot receives read-only references"
    if (child.readableOnly === true && parent.readableOnly !== true) {
      conflicts.push(`${describeLine(line)}: the child's slot is read-only and this agent's slot is not ` + "— a writable reference may not be handed into a read-only slot");
    }
  }
}

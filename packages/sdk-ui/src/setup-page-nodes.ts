// The setup page set as data (cinatra#6005).
//
// A connector that is installed at run time describes its setup page as a tree
// of plain nodes. This module holds the closed list of components, the node
// types and the checker. It draws nothing.
//
// It has no React and no import. It ships from the subpath
// `@cinatra-ai/sdk-ui/setup-page-nodes`; `./setup-page` draws a checked page. An
// extension's server entry takes the types only (they are erased, so the
// host-peer value import ban holds), and the host imports the checker as a
// value.
//
// The set is for connector setup pages. An agent step screen is A2UI.

/** The closed list of component names. `tab` stands only inside `tabs`. */
export const SETUP_PAGE_COMPONENTS = [
  "page",
  "columns",
  "tabs",
  "tab",
  "text",
  "field",
  "secret-field",
  "status-card",
  "action-button",
] as const;

export type SetupPageComponent = (typeof SETUP_PAGE_COMPONENTS)[number];

/** The size limits of one tree. A tree over a limit is refused. */
export const SETUP_PAGE_LIMITS = {
  /** Nodes on the longest path from the page to a leaf, both included. */
  depth: 8,
  /** Nodes in the tree. */
  nodes: 200,
  /** Options of one select field. */
  options: 200,
  /** Properties and list items of the whole page together, the undefined ones included. */
  values: 5_000,
  /** Characters in all strings of the props together. */
  characters: 50_000,
} as const;

// Every text in the types below must be non-empty. An absent text is left out.

/** A paragraph, with an optional heading. It is drawn as text, never as markup. */
export type SetupPageTextNode = {
  component: "text";
  props: { text: string; title?: string };
};

type SetupPageFieldBase = {
  /** The key under which an action receives the value. Unique on the page. */
  name: string;
  label: string;
  description?: string;
  defaultValue?: string;
};

export type SetupPageSelectOption = { value: string; label: string };

export type SetupPageFieldNode = {
  component: "field";
  props:
    | (SetupPageFieldBase & { kind: "text" | "url"; placeholder?: string; required?: boolean })
    | (SetupPageFieldBase & { kind: "select"; options: readonly SetupPageSelectOption[] });
};

/** A masked field. It never carries a value: a stored secret is not sent back. */
export type SetupPageSecretFieldNode = {
  component: "secret-field";
  props: { name: string; label: string; description?: string; required?: boolean };
};

/**
 * The connection status card of the right column. `checkActionId` is the id of
 * a registered action; without it, the card has no Check button.
 */
export type SetupPageStatusCardNode = {
  component: "status-card";
  props: { status: "connected" | "disconnected"; label?: string; checkActionId?: string };
};

/**
 * A button that runs a registered action. With a `role` it is the Connect or
 * the Disconnect button of the design. The drawer shows only those that work
 * now: Connect while nothing is connected, then Disconnect and, for the connect
 * action, Save. The buttons with a role that stand in the same list of children
 * share one row below all else in that list. Disconnect has its own confirmation.
 * So a button with a role takes no `confirm` and no `description`.
 */
export type SetupPageActionButtonNode = {
  component: "action-button";
  props:
    | { actionId: string; label: string; confirm?: string; description?: string; role?: undefined }
    | {
        actionId: string;
        label: string;
        role: "connect" | "disconnect";
        confirm?: undefined;
        description?: undefined;
      };
};

export type SetupPageLeafNode =
  | SetupPageTextNode
  | SetupPageFieldNode
  | SetupPageSecretFieldNode
  | SetupPageActionButtonNode;

/** Two columns: the one status card is the right column, every other child the left. */
export type SetupPageColumnsNode = {
  component: "columns";
  props?: Record<string, never>;
  children: readonly (SetupPageLeafNode | SetupPageStatusCardNode)[];
};

export type SetupPageTabNode = {
  component: "tab";
  props: { id: string; label: string };
  children: readonly (SetupPageLeafNode | SetupPageColumnsNode)[];
};

export type SetupPageTabsNode = {
  component: "tabs";
  props?: Record<string, never>;
  children: readonly SetupPageTabNode[];
};

/** The root of a setup page. */
export type SetupPageNode = {
  component: "page";
  props: { title: string; label?: string; description?: string };
  children: readonly (SetupPageLeafNode | SetupPageColumnsNode | SetupPageTabsNode)[];
};

export type SetupPageAnyNode =
  | SetupPageNode
  | SetupPageColumnsNode
  | SetupPageTabsNode
  | SetupPageTabNode
  | SetupPageStatusCardNode
  | SetupPageLeafNode;

export type SetupPageRefusalCode =
  | "unknown-component"
  | "function"
  | "react-element"
  | "raw-html"
  | "class-or-style"
  | "secret-value"
  | "action-without-id"
  | "too-deep"
  | "too-large"
  | "not-plain-data"
  | "invalid-node"
  | "wrong-children"
  | "unknown-prop"
  | "invalid-prop"
  | "duplicate-name";

/** `path` is the place in the tree. A message never repeats the value of a prop. */
export type SetupPageRefusal = { code: SetupPageRefusalCode; path: string; message: string };

export type SetupPageCheck =
  | { ok: true; page: SetupPageNode }
  | { ok: false; refusals: SetupPageRefusal[] };

const MAX_REFUSALS = 50;
/** Characters in one property name. No name of the set comes near it. */
const MAX_KEY_LENGTH = 60;
/** The grammar of field keys and action ids in a declared form. */
const ID_RE = /^[a-zA-Z][a-zA-Z0-9_-]*$/;
const CLASS_OR_STYLE_RE = /^(?:style|class)$|class_?name$/i;
const RAW_HTML_RE = /html$/i;
const SECRET_VALUE_RE = /value$/i;

/** Returns what is wrong with a value, or null. */
type Rule = (value: unknown) => string | null;
const text: Rule = (v) => (typeof v === "string" && v.length > 0 ? null : "must be a non-empty text");
const flag: Rule = (v) => (typeof v === "boolean" ? null : "must be true or false");
const id: Rule = (v) =>
  typeof v === "string" && ID_RE.test(v)
    ? null
    : "must start with a letter and hold only letters, digits, _ and -";
const oneOf =
  (...allowed: string[]): Rule =>
  (v) =>
    typeof v === "string" && allowed.includes(v) ? null : `must be one of: ${allowed.join(", ")}`;
const options: Rule = (v) => {
  if (!Array.isArray(v) || v.length === 0) return "must be a list of at least one option";
  const seen = new Set<string>();
  for (const option of v) {
    const isOption =
      option !== null &&
      typeof option === "object" &&
      Object.keys(option).every((key) => key === "value" || key === "label") &&
      text(option.value) === null &&
      text(option.label) === null;
    if (!isOption) return "must hold only options with a value and a label, both non-empty texts";
    if (seen.has(option.value)) return "must not hold the same option value twice";
    seen.add(option.value);
  }
  return null;
};

type Spec = {
  required: Record<string, Rule>;
  optional: Record<string, Rule>;
  /** The components allowed as children; absent for a component without children. */
  children?: readonly SetupPageComponent[];
};
const LEAVES = ["text", "field", "secret-field", "action-button"] as const;

const SPECS: Record<SetupPageComponent, Spec> = {
  page: {
    required: { title: text },
    optional: { label: text, description: text },
    children: ["columns", "tabs", ...LEAVES],
  },
  columns: { required: {}, optional: {}, children: ["status-card", ...LEAVES] },
  tabs: { required: {}, optional: {}, children: ["tab"] },
  tab: { required: { id, label: text }, optional: {}, children: ["columns", ...LEAVES] },
  text: { required: { text }, optional: { title: text } },
  field: {
    required: { kind: oneOf("text", "url", "select"), name: id, label: text },
    optional: { description: text, defaultValue: text, placeholder: text, required: flag, options },
  },
  "secret-field": {
    required: { name: id, label: text },
    optional: { description: text, required: flag },
  },
  "status-card": {
    required: { status: oneOf("connected", "disconnected") },
    optional: { label: text, checkActionId: id },
  },
  "action-button": {
    required: { actionId: id, label: text },
    optional: { confirm: text, description: text, role: oneOf("connect", "disconnect") },
  },
};
const ACTION_ID_PROPS = new Set(["actionId", "checkActionId"]);

type CheckState = {
  refusals: SetupPageRefusal[];
  /** True when the check ended itself, after its last refusal was recorded. */
  ended: boolean;
  nodes: number;
  values: number;
  characters: number;
  fieldNames: Set<string>;
  tabIds: Set<string>;
};

type PlainNode = {
  component: SetupPageComponent;
  props: Record<string, unknown>;
  children?: PlainNode[];
};

/**
 * The name of a node key or of a prop in printable ASCII, so that no line break,
 * terminal code or text direction mark gets out. Never given a value, nor a key
 * inside a value.
 */
function quoted(key: string): string {
  return JSON.stringify(key).replace(
    /[^\x20-\x7e]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/** The path of a node key or of a prop. */
function pathOf(path: string, key: string): string {
  return ID_RE.test(key) ? `${path}.${key}` : `${path}[${quoted(key)}]`;
}

function refuse(state: CheckState, code: SetupPageRefusalCode, path: string, message: string): void {
  if (state.refusals.length >= MAX_REFUSALS - 1) endCheck(state, code, path, message);
  state.refusals.push({ code, path, message });
}

function endCheck(state: CheckState, code: SetupPageRefusalCode, path: string, message: string): never {
  state.refusals.push({ code, path, message });
  state.ended = true;
  throw new Error("The check of the setup page ended.");
}

const readBufferLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength")?.get;

/** True for an ArrayBuffer, whatever its prototype: the getter throws for all else. */
function isArrayBuffer(value: object): boolean {
  try {
    return readBufferLength !== undefined && Reflect.apply(readBufferLength, value, []) !== undefined;
  } catch {
    return false;
  }
}

/**
 * The admission rule: what counts as a plain list or a plain object. It is
 * decided before any key is listed, and by tests that a changed prototype or a
 * `Symbol.toStringTag` cannot fool.
 *
 * - A plain list is a real array (`Array.isArray`) whose prototype is
 *   `Array.prototype`. An array of a subclass or of another realm is none.
 * - A plain object is no array, its prototype is `Object.prototype` or null, and
 *   it is none of the built-in objects that only look like one: a typed array or
 *   a DataView (`ArrayBuffer.isView`), an ArrayBuffer (its internal slot), a
 *   String object or an arguments object (each has a hidden own `length`; the
 *   one of a String object cannot be removed). A typed array and a String object
 *   make their index keys only when they are listed, so a small object would
 *   fill the memory.
 *
 * What stays possible, as a limit of this check:
 * - The keys of an object cannot be counted without listing them. An admitted
 *   object holds each of its keys in memory already, so the list costs time and
 *   memory in proportion to what the connector itself built, once: a count over
 *   the limit ends the check before any property is read.
 * - Script cannot detect a proxy. It is code, not data: its traps run and can
 *   take any time or memory. What it answers goes through the same rules, and
 *   what it throws is a refusal.
 * - Another built-in object with a changed prototype (a Map, a Date) reads as an
 *   object with its own properties only. The copy never has its inner content.
 */
function isPlain(value: object): boolean {
  const proto: unknown = Object.getPrototypeOf(value);
  if (Array.isArray(value)) return proto === Array.prototype;
  if (proto !== Object.prototype && proto !== null) return false;
  if (ArrayBuffer.isView(value) || isArrayBuffer(value)) return false;
  return Object.getOwnPropertyDescriptor(value, "length")?.enumerable !== false;
}

/**
 * The own properties of a plain object or list, or null after a refusal. It is
 * the only place that reads something a connector gave. Each property must be
 * plain data: a text key, enumerable, no getter and no setter. It reads
 * descriptors, so a getter never runs. It counts what it reads, for the whole
 * page, so many short lists and objects cannot pass a limit together. Each limit
 * is checked before the step that it bounds. `maxNodes` is set for a list of
 * nodes.
 */
function ownData(
  value: object,
  path: string,
  state: CheckState,
  maxNodes = Infinity,
): [string, unknown][] | null {
  const isList = Array.isArray(value);
  const notPlain = () => {
    refuse(state, "not-plain-data", path, `This ${isList ? "list" : "object"} is not plain data.`);
    return null;
  };
  if (!isPlain(value)) return notPlain();
  const max = SETUP_PAGE_LIMITS.values - state.values;
  const length = isList ? value.length : 0;
  if (length > maxNodes) tooManyNodes(path, state);
  if (length > max) tooManyValues(path, state);
  const keys = Reflect.ownKeys(value);
  // A list has its length as one more key.
  const count = isList ? keys.length - 1 : keys.length;
  if (count > max) tooManyValues(path, state);
  state.values += count;
  if (keys.some((key) => typeof key === "string" && key.length > MAX_KEY_LENGTH)) {
    endCheck(state, "too-large", path, `A property name has at most ${MAX_KEY_LENGTH} characters.`);
  }
  if (!isList && keys.includes("$$typeof")) {
    refuse(state, "react-element", path, "A setup page names components; this is a React element.");
    return null;
  }
  const entries: [string, unknown][] = [];
  for (const key of keys) {
    if (isList && key === "length") continue;
    const property = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== "string" || !property?.enumerable || !Object.hasOwn(property, "value")) return notPlain();
    entries.push([key, property.value]);
  }
  // No hole and no key beside the items.
  if (isList && (length !== entries.length || entries.some(([key], i) => key !== String(i)))) return notPlain();
  return entries;
}

/** The entries of a plain object, or null after a refusal. */
function plainEntries(value: unknown, path: string, state: CheckState): [string, unknown][] | null {
  if (typeof value === "function") {
    refuse(state, "function", path, "A setup page holds data only; this is a function.");
    return null;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    refuse(state, "invalid-node", path, "This must be a plain object.");
    return null;
  }
  return ownData(value, path, state);
}

function tooManyValues(path: string, state: CheckState): never {
  return endCheck(state, "too-large", path, `A setup page holds at most ${SETUP_PAGE_LIMITS.values} properties and list items.`);
}

/** Refuse a key that carries markup or a look, at any place of the tree. */
function isForbiddenKey(key: string, path: string, state: CheckState): boolean {
  if (CLASS_OR_STYLE_RE.test(key)) {
    refuse(state, "class-or-style", path, "A class name or a style is refused: the SDK decides how a component looks.");
    return true;
  }
  if (RAW_HTML_RE.test(key)) {
    refuse(state, "raw-html", path, "HTML is refused: a setup page carries none.");
    return true;
  }
  return false;
}

/** A plain copy of one prop value; undefined after a refusal. */
function copyValue(value: unknown, path: string, nesting: number, state: CheckState): unknown {
  if (typeof value === "string") {
    state.characters += value.length;
    if (state.characters > SETUP_PAGE_LIMITS.characters) {
      endCheck(state, "too-large", path, `A setup page holds at most ${SETUP_PAGE_LIMITS.characters} characters.`);
    }
    return value;
  }
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "object" && typeof value !== "function") {
    refuse(state, "not-plain-data", path, `This ${typeof value} is not plain data.`);
    return undefined;
  }
  if (nesting >= SETUP_PAGE_LIMITS.depth) {
    endCheck(state, "too-deep", path, `A prop is nested deeper than ${SETUP_PAGE_LIMITS.depth} levels.`);
  }
  const before = state.refusals.length;
  if (Array.isArray(value)) {
    const items = ownData(value, path, state) ?? [];
    const copy = items.map(([, item], i) => copyValue(item, `${path}[${i}]`, nesting + 1, state));
    return state.refusals.length === before ? copy : undefined;
  }
  const copy: [string, unknown][] = [];
  for (const [key, item] of plainEntries(value, path, state) ?? []) {
    if (item === undefined || isForbiddenKey(key, path, state)) continue;
    // A key inside a value is a part of the value, so the path does not name it.
    copy.push([key, copyValue(item, `${path}.*`, nesting + 1, state)]);
  }
  return state.refusals.length === before ? Object.fromEntries(copy) : undefined;
}

function checkProps(
  component: SetupPageComponent,
  raw: unknown,
  path: string,
  state: CheckState,
): Record<string, unknown> {
  const spec = SPECS[component];
  const rules: Record<string, Rule> = { ...spec.required, ...spec.optional };
  const props: Record<string, unknown> = {};
  const given = new Set<string>();
  const entries = raw === undefined ? [] : (plainEntries(raw, `${path}.props`, state) ?? []);
  for (const [key, value] of entries) {
    if (value === undefined) continue;
    given.add(key);
    if (isForbiddenKey(key, path, state)) continue;
    if (component === "secret-field" && SECRET_VALUE_RE.test(key)) {
      refuse(state, "secret-value", path, `${quoted(key)} is refused: a secret field never carries a value.`);
      continue;
    }
    const before = state.refusals.length;
    const copy = copyValue(value, pathOf(path, key), 0, state);
    if (state.refusals.length > before) continue;
    if (!Object.hasOwn(rules, key)) {
      refuse(state, "unknown-prop", path, `${component} has no prop ${quoted(key)}.`);
      continue;
    }
    if (key === "options" && Array.isArray(copy) && copy.length > SETUP_PAGE_LIMITS.options) {
      refuse(state, "too-large", path, `A select field holds at most ${SETUP_PAGE_LIMITS.options} options.`);
      continue;
    }
    const problem = rules[key](copy);
    if (problem) {
      refuse(state, ACTION_ID_PROPS.has(key) ? "action-without-id" : "invalid-prop", path, `${key} ${problem}.`);
      continue;
    }
    props[key] = copy;
  }
  for (const key of Object.keys(spec.required)) {
    if (given.has(key)) continue;
    if (key === "actionId") {
      refuse(state, "action-without-id", path, "An action button needs the id of a registered action.");
    } else {
      refuse(state, "invalid-prop", path, `${component} needs the prop ${key}.`);
    }
  }
  if (props.kind === "select" && !given.has("options")) {
    refuse(state, "invalid-prop", path, "A select field needs options.");
  }
  return props;
}

/** The rules that read more than one prop, or the whole page. */
function checkTogether({ component, props }: PlainNode, path: string, state: CheckState): void {
  const invalid = (message: string) => refuse(state, "invalid-prop", path, message);
  if (component === "field" && props.kind === "select") {
    const list = props.options as SetupPageSelectOption[] | undefined;
    if (list && props.defaultValue !== undefined && !list.some((o) => o.value === props.defaultValue)) {
      invalid("defaultValue must be the value of one of the options.");
    }
    for (const key of ["placeholder", "required"]) {
      if (key in props) invalid(`A select field has no ${key}.`);
    }
  } else if (component === "field" && props.kind && "options" in props) {
    invalid("Only a select field has options.");
  }
  if (component === "action-button" && props.role) {
    for (const key of ["confirm", "description"]) {
      if (key in props) invalid(`A button with a role has no ${key}.`);
    }
  }
  if (component === "field" || component === "secret-field") {
    checkUnique(state.fieldNames, props.name, "The name of this field", path, state);
  }
  if (component === "tab") checkUnique(state.tabIds, props.id, "The id of this tab", path, state);
}

function checkUnique(seen: Set<string>, name: unknown, what: string, path: string, state: CheckState): void {
  if (typeof name !== "string") return;
  if (seen.has(name)) refuse(state, "duplicate-name", path, `${what} is used twice on this page.`);
  seen.add(name);
}

function tooManyNodes(path: string, state: CheckState): never {
  return endCheck(state, "too-large", path, `A setup page holds at most ${SETUP_PAGE_LIMITS.nodes} nodes.`);
}

function checkChildren(
  component: SetupPageComponent,
  raw: unknown,
  path: string,
  depth: number,
  state: CheckState,
): PlainNode[] | undefined {
  const allowed = SPECS[component].children;
  if (raw === undefined && !allowed) return undefined;
  if (raw !== undefined && !Array.isArray(raw)) {
    // Read it for a function or a React element, which have codes of their own.
    if (plainEntries(raw, `${path}.children`, state)) {
      refuse(state, "invalid-node", path, "children must be a list of nodes.");
    }
    return undefined;
  }
  const left = SETUP_PAGE_LIMITS.nodes - state.nodes;
  const list = ownData(raw ?? [], `${path}.children`, state, left);
  if (!list) return undefined;
  const children: PlainNode[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const childPath = `${path}.children[${i}]`;
    const child = checkNode(list[i][1], childPath, depth + 1, state);
    if (!child) continue;
    if (!allowed?.includes(child.component)) {
      refuse(state, "wrong-children", childPath, `${component} cannot hold ${child.component}.`);
    }
    children.push(child);
  }
  if (allowed && list.length === 0) {
    refuse(state, "wrong-children", path, `${component} needs at least one child.`);
  } else if (
    component === "columns" &&
    children.length === list.length &&
    children.filter((child) => child.component === "status-card").length !== 1
  ) {
    refuse(state, "wrong-children", path, "columns needs exactly one status-card, for its right column.");
  }
  return allowed ? children : undefined;
}

function checkNode(raw: unknown, path: string, depth: number, state: CheckState): PlainNode | null {
  if (depth > SETUP_PAGE_LIMITS.depth) {
    endCheck(state, "too-deep", path, `A setup page is at most ${SETUP_PAGE_LIMITS.depth} nodes deep.`);
  }
  // The count of the whole tree: the lists of one page are each short enough.
  state.nodes += 1;
  if (state.nodes > SETUP_PAGE_LIMITS.nodes) tooManyNodes(path, state);
  const entries = plainEntries(raw, path, state);
  if (!entries) return null;
  let name: unknown;
  let rawProps: unknown;
  let rawChildren: unknown;
  for (const [key, value] of entries) {
    if (key === "component") name = value;
    else if (key === "props") rawProps = value;
    else if (key === "children") rawChildren = value;
    else if (value !== undefined && !isForbiddenKey(key, path, state)) {
      const before = state.refusals.length;
      copyValue(value, pathOf(path, key), 0, state);
      if (state.refusals.length === before) {
        refuse(state, "invalid-node", path, `A node has component, props and children, not ${quoted(key)}.`);
      }
    }
  }
  if (typeof name === "function") {
    refuse(state, "function", path, "component must be a name; this is a function.");
    return null;
  }
  if (typeof name !== "string") {
    refuse(state, "invalid-node", path, "A node needs the name of its component.");
    return null;
  }
  // The length first: a lookup reads the whole name.
  if (name.length > MAX_KEY_LENGTH || !Object.hasOwn(SPECS, name)) {
    const known = SETUP_PAGE_COMPONENTS.join(", ");
    refuse(state, "unknown-component", path, `This is not a setup page component. The list is: ${known}.`);
    return null;
  }
  const component = name as SetupPageComponent;
  const node: PlainNode = { component, props: checkProps(component, rawProps, path, state) };
  checkTogether(node, path, state);
  const children = checkChildren(component, rawChildren, path, depth, state);
  if (children) node.children = children;
  return node;
}

/**
 * Check a setup page that a connector returned. It never throws and runs no
 * getter; only a proxy can run code of its own while it is read (see `isPlain`). An
 * accepted page is a new plain copy, so a later change of the connector's own
 * object does not reach it. A refused page comes with every refusal
 * found (at most 50); a limit ends the check at once.
 */
export function checkSetupPage(raw: unknown): SetupPageCheck {
  const state: CheckState = {
    refusals: [],
    ended: false,
    nodes: 0,
    values: 0,
    characters: 0,
    fieldNames: new Set(),
    tabIds: new Set(),
  };
  try {
    const page = checkNode(raw, "page", 1, state);
    if (page && page.component !== "page") {
      refuse(state, "invalid-node", "page", "The first node of a setup page must be a page.");
    }
    if (page && state.refusals.length === 0) {
      return { ok: true, page: page as unknown as SetupPageNode };
    }
  } catch {
    if (!state.ended) {
      // A proxy threw while it was read. What it threw is not touched: reading
      // it can throw again.
      const message = "The setup page could not be read as plain data.";
      state.refusals.push({ code: "not-plain-data", path: "page", message });
    }
  }
  return { ok: false, refusals: state.refusals };
}

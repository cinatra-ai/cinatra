// The setup page set as data (cinatra#6005).
//
// A connector that is installed at run time describes its setup page as a tree
// of plain nodes. This module holds the closed list of components, the node
// types and the checker. `./setup-page-tree` draws a checked tree with the
// SDK's existing components.
//
// It has no React and no import, and ships only from its own subpath:
//   import type { SetupPageNode } from "@cinatra-ai/sdk-ui/setup-page-nodes";
// An extension's server entry takes the types only (they are erased, so the
// host-peer value import ban holds). The host imports the checker as a value.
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
  /** Values in all props together (each list, object, string, number, flag). */
  values: 5_000,
  /** Characters in all strings of the props together. */
  characters: 50_000,
} as const;

/** The tab with this id is always drawn last. */
export const SETUP_PAGE_HELP_TAB_ID = "help";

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
 * the Disconnect button of the design. Disconnect has its own confirmation, and
 * the pair stands in one row, so a button with a role takes no `confirm` and no
 * `description`.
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

/** Two columns: the one status card stands right, every other child left. */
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

declare const checked: unique symbol;
/** A page that `checkSetupPage` accepted. The drawer takes no other page. */
export type CheckedSetupPage = SetupPageNode & { readonly [checked]: true };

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
  | { ok: true; page: CheckedSetupPage }
  | { ok: false; refusals: SetupPageRefusal[] };

const MAX_REFUSALS = 50;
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

/** The name of a node key or of a prop, cut. Never given a value, nor a key inside a value. */
function quoted(key: string): string {
  return JSON.stringify(key.length > 60 ? `${key.slice(0, 60)}…` : key);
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

/**
 * The own properties of an object or a list, or null after a refusal. It is the
 * only place that reads something a connector gave. Each property must be plain
 * data: a text key, enumerable, no getter and no setter. It reads descriptors,
 * so a getter never runs. More than `max` properties end the check.
 */
function ownData(
  value: object,
  max: number,
  tooLarge: () => never,
  path: string,
  state: CheckState,
): [string, unknown][] | null {
  const isList = Array.isArray(value);
  const notPlain = () => {
    refuse(state, "not-plain-data", path, `This ${isList ? "list" : "object"} is not plain data.`);
    return null;
  };
  // The kind and the length come first: the keys of a huge buffer or list would fill the memory.
  const proto: unknown = Object.getPrototypeOf(value);
  if (isList ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) return notPlain();
  const length: unknown = isList ? Object.getOwnPropertyDescriptor(value, "length")?.value : undefined;
  if (typeof length === "number" && length > max) tooLarge();
  const keys = Reflect.ownKeys(value);
  if (!isList && keys.includes("$$typeof")) {
    refuse(state, "react-element", path, "A setup page names components; this is a React element.");
    return null;
  }
  // A list has its length as one more key.
  if (keys.length > (isList ? max + 1 : max)) tooLarge();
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
  return ownData(value, SETUP_PAGE_LIMITS.values, () => tooManyValues(path, state), path, state);
}

function tooManyValues(path: string, state: CheckState): never {
  return endCheck(state, "too-large", path, `A setup page holds at most ${SETUP_PAGE_LIMITS.values} values.`);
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
  state.values += 1;
  if (state.values > SETUP_PAGE_LIMITS.values) tooManyValues(path, state);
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
    const items = ownData(value, SETUP_PAGE_LIMITS.values, () => tooManyValues(path, state), path, state) ?? [];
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
    const copy = copyValue(value, `${path}.${key.slice(0, 60)}`, 0, state);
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
  const list = ownData(raw ?? [], left, () => tooManyNodes(path, state), `${path}.children`, state);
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
      copyValue(value, `${path}.${key.slice(0, 60)}`, 0, state);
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
  if (!Object.hasOwn(SPECS, name)) {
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
 * getter; only a proxy can run code of its own while it is read. An
 * accepted page is a new plain copy, so a later change of the connector's own
 * object does not reach the drawer. A refused page comes with every refusal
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
      return { ok: true, page: page as unknown as CheckedSetupPage };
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

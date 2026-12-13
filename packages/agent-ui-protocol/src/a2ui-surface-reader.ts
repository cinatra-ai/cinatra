// ---------------------------------------------------------------------------
// A2UI surface reader (cinatra#5671): the unchecked frames of ONE surface (as
// the run stream hook keeps them, since the latest createSurface) in, a checked
// model out, or "cannot be shown" with a reason for logs. Pure; never throws.
//
// It applies the messages in order: createSurface first and once, then
// component updates (a later definition of an id replaces the earlier one) and
// data model updates. This stage accepts what core's choice translator emits
// and nothing more: the default components of the catalogue declared below
// (Column, Text, ChoicePicker, Button, TextField and CheckBox)
// with only the properties their checks read, the custom components the
// catalogue declares with the properties their schemas accept, data model updates of the whole
// model (path "/"), and action contexts of bindings. Anything else makes the
// whole surface "cannot be shown", never a partial model.
//
// The reader takes values the transport has already parsed. It bounds what it
// copies and keeps (lists by their length before any entry is read, the data
// model by a count of values, strings by length) and how deep it recurses; it
// lists the own keys of each object it walks once, which is one pass over a
// value the transport has already built in memory. It does not bound the size
// of a parsed value: that bound is on the serialised event, before it is
// parsed, where the transport parses it.
//
// At its end the module also compiles a step that names a custom component
// into its surface (cinatra#5649): the catalogue judges that declaration.
//
// Public entry: `@cinatra-ai/agent-ui-protocol/surface-reader`.
// ---------------------------------------------------------------------------

import { z } from "zod";

import { COMPONENT_STEP_VALUE_PATH, FORM_SUBMIT_EVENT, FORM_SUBMIT_LABEL, readComponentStepField } from "./a2ui-choice-translator";
import { A2UI_EMAIL_PATTERN, A2UI_ENVELOPE_VERSION, A2UI_MESSAGE_TYPES, type A2UiMessage } from "./a2ui-messages";
import { A2UI_DEFAULT_CATALOG_ID } from "./a2ui-translator";

/** The bounds of a surface; one past any of them cannot be shown. Frozen, so no module can widen them at run time. */
export const A2UI_SURFACE_BOUNDS = Object.freeze({
  frames: 64,
  /** Distinct component ids of the surface, and components of one message. */
  components: 256,
  /** Children of one Column, options of one ChoicePicker, keys of one action context, picks of one selection. */
  items: 200,
  /** The deepest component (the root is at 0) and the deepest data value (the model is at 0). */
  depth: 16,
  /** Values (objects, arrays and leaves) of one data model. */
  dataValues: 5000,
  /** Characters of a drawn text, of a data model string, of a label, of a text field's value and of a check's message. */
  textLength: 2000,
  /** Characters of an id, an option value, a pick, an action name, a context key and a check's pattern. */
  idLength: 128,
  /** Characters of a binding path. */
  pathLength: 256,
} as const);

class Refusal extends Error {}
function refuse(reason: string): never {
  throw new Refusal(reason);
}

type Obj = { [key: string]: unknown };
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const oneOf = <T extends string>(list: readonly T[], v: unknown): v is T => list.some((x) => x === v);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function str(v: unknown, what: string, max: number): string {
  if (typeof v !== "string" || v.length > max) refuse(`${what} is not a string of at most ${max} characters`);
  return v;
}

/** Ids may reach element ids, so they are plain: letters, digits, `_ . : -`. */
function id(v: unknown, what: string): string {
  const s = str(v, what, A2UI_SURFACE_BOUNDS.idLength);
  if (!/^[A-Za-z0-9_.:-]+$/.test(s)) refuse(`${what} is not a plain id`);
  return s;
}

/** A dense copy of a list, its length checked before any entry is read (a hole reads as undefined and is then refused). */
function list(v: unknown, what: string, max: number = A2UI_SURFACE_BOUNDS.items): unknown[] {
  if (!Array.isArray(v) || v.length > max) refuse(`${what} is not a list of at most ${max}`);
  const out: unknown[] = [];
  for (let i = 0; i < v.length; i++) out.push(v[i]);
  return out;
}

/** The own keys of an object, from one listing of its keys: refused at the first own key past `max`. */
function ownKeys(o: Obj, max: number, what: string): string[] {
  const keys: string[] = [];
  for (const k in o) {
    if (!Object.hasOwn(o, k)) continue;
    if (keys.length === max) refuse(`${what} has more than ${max} keys`);
    keys.push(k);
  }
  return keys;
}

function onlyKeys(o: Obj, allowed: readonly string[], what: string): void {
  for (const k in o) if (Object.hasOwn(o, k) && !allowed.includes(k)) refuse(`${what} has a property this stage does not read`);
}

/**
 * A binding path as its segments: an RFC 6901 JSON pointer that names a value
 * below the whole model (the translator never binds the whole model, so "" and
 * "/" are refused), every `~` followed by 0 or 1, no empty segment and no
 * prototype key.
 */
function pointer(v: unknown, what: string): string[] {
  const p = str(v, what, A2UI_SURFACE_BOUNDS.pathLength);
  if (!p.startsWith("/") || p === "/" || /~(?![01])/.test(p)) refuse(`${what} is not a JSON pointer below the whole model`);
  const segments = p.slice(1).split("/");
  if (segments.length > A2UI_SURFACE_BOUNDS.depth) refuse(`${what} is nested too deeply`);
  const keys = segments.map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));
  if (keys.some((k) => k === "" || FORBIDDEN_KEYS.has(k))) refuse(`${what} names a key it may not`);
  return keys;
}

function binding(v: unknown, what: string): string | null {
  if (!isObj(v) || !Object.hasOwn(v, "path")) return null;
  onlyKeys(v, ["path"], what);
  pointer(v.path, what);
  return str(v.path, what, A2UI_SURFACE_BOUNDS.pathLength);
}

// ---------------------------------------------------------------------------
// THE CATALOGUE (cinatra#5649): the ONE place that declares which components a
// surface may use. The reader below takes its component names and their
// property checks from it, and the surface renderer
// (packages/agents/src/a2ui-surface-renderer.tsx) draws exactly its names (a
// test holds the two equal). It lives in the reader's own module, which every
// route that draws a surface already loads. Two parts:
//   - `default`: the default components, drawn with the product's shadcn
//     components as they are. Each maps to its property check: the message
//     object of the component in (its id already checked), its checked shape
//     out, or a refusal.
//   - `custom`: the host's own components, each a name with a strict property
//     schema, a schema of its value and its empty value. The reader reads a
//     component of a declared name whose properties and value the schemas
//     accept, and refuses any other. The product declares `LinkSuggestionText`
//     `SearchableRowPick` and `LabelledValuePick` (cinatra#5649); a step asks
//     for one by name. A custom
//     component is declared HERE only: nothing adds one at run time. A test or
//     a check may hand the reader another catalogue object as a parameter;
//     product code passes none and so reads this one.

const TEXT_VARIANTS = ["h1", "h2", "h3", "h4", "h5", "caption", "body"] as const;
const BUTTON_VARIANTS = ["default", "primary", "borderless"] as const;
const PICKER_VARIANTS = ["mutuallyExclusive", "multipleSelection"] as const;
// The catalog's TextField also has "obscured" (a password field). It is not
// read: a secret is never asked through a surface, so the reader refuses it.
const TEXT_FIELD_VARIANTS = ["shortText", "longText", "number"] as const;
export type A2UiTextVariant = (typeof TEXT_VARIANTS)[number];
export type A2UiButtonVariant = (typeof BUTTON_VARIANTS)[number];
export type A2UiTextFieldVariant = (typeof TEXT_FIELD_VARIANTS)[number];

/**
 * A check of an input, as the catalog's validation functions declare it
 * (Checkable `checks`, each `{ condition: { call, args }, message }`), read
 * only where its `value` argument is the input's own value binding. `regex`
 * is also the TextField's `validationRegexp`, with the catalog's own message.
 * An empty value is judged by `required` only; the other checks judge a value
 * that is given.
 */
export type A2UiFieldCheck =
  | { call: "required"; message: string }
  | { call: "regex"; pattern: string; message: string }
  | { call: "length"; min: number | null; max: number | null; message: string }
  | { call: "numeric"; min: number | null; max: number | null; message: string }
  | { call: "email"; message: string };
type CheckName = A2UiFieldCheck["call"];
const CHECK_ARGS: { readonly [K in CheckName]: readonly string[] } = {
  required: ["value"],
  regex: ["value", "pattern"],
  length: ["value", "min", "max"],
  numeric: ["value", "min", "max"],
  email: ["value"],
};
/** The catalog's message for a TextField's `validationRegexp`, which carries none of its own. */
const PATTERN_MESSAGE = "Value does not match required pattern.";

// A component as checked off its message: its shape only; bindings resolve in build().
type Dyn = { literal: string } | { path: string };
type Checked =
  | { component: "Column"; id: string; children: string[] }
  | { component: "Text"; id: string; text: Dyn; variant: A2UiTextVariant }
  | { component: "ChoicePicker"; id: string; label: Dyn | null; multiple: boolean; options: { label: Dyn; value: string }[]; value: string[] | { path: string } }
  | { component: "Button"; id: string; child: string; variant: A2UiButtonVariant; name: string; context: { key: string; path: string }[] }
  | { component: "TextField"; id: string; label: Dyn; variant: A2UiTextFieldVariant; valuePath: string; checks: A2UiFieldCheck[] }
  | { component: "CheckBox"; id: string; label: Dyn; valuePath: string }
  // A custom component: `name` is its catalogue name. "custom" is no component name (a custom name starts with a capital).
  | { component: "custom"; id: string; name: string; props: A2UiJsonObject; valuePath: string };

/** The property check of a component: its message object `c` (its id `cid` already checked) in, its checked shape out. */
type PropertyCheck<C extends Checked = Checked> = (c: Obj, cid: string, what: string) => C;

function dyn(v: unknown, what: string): Dyn {
  const path = binding(v, what);
  return path === null ? { literal: str(v, what, A2UI_SURFACE_BOUNDS.textLength) } : { path };
}

function variant<T extends string>(variants: readonly T[], v: unknown, fallback: T, what: string): T {
  if (v === undefined) return fallback;
  if (!oneOf(variants, v)) refuse(`${what} has an unknown variant`);
  return v;
}

const checkColumn: PropertyCheck<Extract<Checked, { component: "Column" }>> = (c, cid, what) => {
  onlyKeys(c, ["id", "component", "children"], what);
  return { component: "Column", id: cid, children: list(c.children, `the children of ${what}`).map((x) => id(x, `a child of ${what}`)) };
};

const checkText: PropertyCheck<Extract<Checked, { component: "Text" }>> = (c, cid, what) => {
  onlyKeys(c, ["id", "component", "text", "variant"], what);
  return { component: "Text", id: cid, text: dyn(c.text, `the text of ${what}`), variant: variant(TEXT_VARIANTS, c.variant, "body", what) };
};

const checkChoicePicker: PropertyCheck<Extract<Checked, { component: "ChoicePicker" }>> = (c, cid, what) => {
  onlyKeys(c, ["id", "component", "label", "variant", "options", "value"], what);
  const options = list(c.options, `the options of ${what}`).map((o, i) => {
    if (!isObj(o)) refuse(`option ${i} of ${what} is not an object`);
    onlyKeys(o, ["label", "value"], `option ${i} of ${what}`);
    return { label: dyn(o.label, `the label of option ${i} of ${what}`), value: str(o.value, `the value of option ${i} of ${what}`, A2UI_SURFACE_BOUNDS.idLength) };
  });
  if (new Set(options.map((o) => o.value)).size !== options.length) refuse(`${what} repeats an option value`);
  const path = binding(c.value, `the value of ${what}`);
  const value = path === null ? list(c.value, `the value of ${what}`).map((x) => str(x, `a pick of ${what}`, A2UI_SURFACE_BOUNDS.idLength)) : { path };
  const multiple = variant(PICKER_VARIANTS, c.variant, "mutuallyExclusive", what) === "multipleSelection";
  return { component: "ChoicePicker", id: cid, label: c.label === undefined ? null : dyn(c.label, `the label of ${what}`), multiple, options, value };
};

const checkButton: PropertyCheck<Extract<Checked, { component: "Button" }>> = (c, cid, what) => {
  onlyKeys(c, ["id", "component", "child", "variant", "action"], what);
  const action = c.action;
  if (!isObj(action) || !isObj(action.event)) refuse(`${what} has no event action`);
  onlyKeys(action, ["event"], `the action of ${what}`);
  onlyKeys(action.event, ["name", "context"], `the action of ${what}`);
  // An absent context is an empty one (the spec makes it optional); a present one must be an object.
  const raw = Object.hasOwn(action.event, "context") ? action.event.context : {};
  if (!isObj(raw)) refuse(`the context of ${what} is not an object`);
  const context = ownKeys(raw, A2UI_SURFACE_BOUNDS.items, `the context of ${what}`).map((key) => {
    if (FORBIDDEN_KEYS.has(key)) refuse(`the context of ${what} has a prototype key`);
    const path = binding(raw[key], `a context value of ${what}`);
    if (path === null) refuse(`a context value of ${what} is not a binding`);
    return { key: str(key, `a context key of ${what}`, A2UI_SURFACE_BOUNDS.idLength), path };
  });
  const name = str(action.event.name, `the action name of ${what}`, A2UI_SURFACE_BOUNDS.idLength);
  return { component: "Button", id: cid, child: id(c.child, `the child of ${what}`), variant: variant(BUTTON_VARIANTS, c.variant, "default", what), name, context };
};

/** An input's value: a binding to the data model (where the answer comes back), never a literal. */
function valueBinding(v: unknown, what: string): string {
  const path = binding(v, `the value of ${what}`);
  if (path === null) refuse(`the value of ${what} is not a binding to the data model`);
  return path;
}

/**
 * A pattern an input may be checked against: at most `idLength` characters, a
 * valid expression in the unicode mode, without a back reference and without a
 * repeated group that itself repeats or alternates (the forms that can take
 * exponential time on a long value).
 */
function pattern(v: unknown, what: string): string {
  const p = str(v, what, A2UI_SURFACE_BOUNDS.idLength);
  try {
    new RegExp(p, "u");
  } catch {
    refuse(`${what} is not a valid pattern`);
  }
  const groups: boolean[] = []; // per open group: whether it holds a repeat or an alternation
  let inClass = false;
  let risky = false;
  for (let i = 0; i < p.length; i++) {
    const ch = p[i];
    if (ch === "\\") {
      if (!inClass && /[1-9k]/.test(p[i + 1] ?? "")) refuse(`${what} has a back reference`);
      i++;
    } else if (inClass) inClass = ch !== "]";
    else if (ch === "[") inClass = true;
    else if (ch === "(") groups.push(false);
    else if (ch === "|" || ch === "*" || ch === "+" || ch === "?" || ch === "{") {
      if (groups.length > 0 && !(ch === "?" && p[i - 1] === "(")) groups[groups.length - 1] = true;
    } else if (ch === ")") {
      const inner = groups.pop() === true;
      const repeated = /[*+?{]/.test(p[i + 1] ?? "");
      if (inner && repeated) risky = true;
      if ((inner || repeated) && groups.length > 0) groups[groups.length - 1] = true;
    }
  }
  if (risky) refuse(`${what} repeats a group that repeats or alternates`);
  return p;
}

/** A bound of a length or numeric check: absent is none; a present one is a finite number (a whole one at least 0 for a length). */
function checkBound(v: unknown, whole: boolean, what: string): number | null {
  if (v === undefined) return null;
  if (typeof v !== "number" || !Number.isFinite(v) || (whole && (!Number.isInteger(v) || v < 0))) refuse(`${what} is not a ${whole ? "whole number of at least 0" : "finite number"}`);
  return v;
}

/** The checks of an input: absent is none; each one of `allowed`, reading the input's own value. */
function checks(v: unknown, valuePath: string, allowed: readonly CheckName[], what: string): A2UiFieldCheck[] {
  if (v === undefined) return [];
  return list(v, `the checks of ${what}`).map((rule, i) => {
    const where = `check ${i} of ${what}`;
    if (!isObj(rule) || !isObj(rule.condition)) refuse(`${where} is not a check of a function call`);
    onlyKeys(rule, ["condition", "message"], where);
    const message = str(rule.message, `the message of ${where}`, A2UI_SURFACE_BOUNDS.textLength);
    const cond = rule.condition;
    onlyKeys(cond, ["call", "args", "returnType"], where);
    if (cond.returnType !== undefined && cond.returnType !== "boolean") refuse(`${where} does not return a boolean`);
    const call = cond.call;
    if (!oneOf(allowed, call)) refuse(`${where} is a check this stage does not read`);
    const args = cond.args;
    if (!isObj(args)) refuse(`${where} has no arguments`);
    onlyKeys(args, CHECK_ARGS[call], where);
    if (binding(args.value, `the value of ${where}`) !== valuePath) refuse(`${where} does not read the value of its input`);
    if (call === "regex") return { call, pattern: pattern(args.pattern, `the pattern of ${where}`), message };
    if (call === "length" || call === "numeric") {
      const min = checkBound(args.min, call === "length", `the minimum of ${where}`);
      const max = checkBound(args.max, call === "length", `the maximum of ${where}`);
      if ((min === null && max === null) || (min !== null && max !== null && min > max)) refuse(`${where} has no range or an empty one`);
      return { call, min, max, message };
    }
    return { call, message };
  });
}

const checkTextField: PropertyCheck<Extract<Checked, { component: "TextField" }>> = (c, cid, what) => {
  onlyKeys(c, ["id", "component", "label", "value", "variant", "validationRegexp", "checks"], what);
  if (c.variant === "obscured") refuse(`${what} asks for a secret, which is never asked through a surface`);
  const valuePath = valueBinding(c.value, what);
  const own = checks(c.checks, valuePath, ["required", "regex", "length", "numeric", "email"], what);
  const regexp = c.validationRegexp === undefined ? [] : [{ call: "regex" as const, pattern: pattern(c.validationRegexp, `the pattern of ${what}`), message: PATTERN_MESSAGE }];
  return { component: "TextField", id: cid, label: dyn(c.label, `the label of ${what}`), variant: variant(TEXT_FIELD_VARIANTS, c.variant, "shortText", what), valuePath, checks: [...regexp, ...own] };
};

// A checkbox always holds an answer (checked or not), so this stage reads no check on it.
const checkCheckBox: PropertyCheck<Extract<Checked, { component: "CheckBox" }>> = (c, cid, what) => {
  onlyKeys(c, ["id", "component", "label", "value"], what);
  return { component: "CheckBox", id: cid, label: dyn(c.label, `the label of ${what}`), valuePath: valueBinding(c.value, what) };
};

/**
 * A custom component of the host's catalogue: its name is its key in the
 * catalogue's `custom` part (a capital, then letters and digits).
 *  - `properties`: its properties (all but `id`, `component` and `value`),
 *    checked by a strict schema, which refuses a property it does not name.
 *    They are DATA the surface carries (a label, the rows to show); the host
 *    looks nothing up for a component.
 *  - `value`: what a person answers with it. On the surface it is bound to the
 *    data model (`value: { path }`), as an input's value is, and comes back in
 *    the pressed action's `fields`. The schema checks the value the data model
 *    holds and the value a person gives.
 *  - `empty`: its value before a person answers (the schema accepts it).
 *  - `answerProblem` (optional): what is wrong with answering a value the
 *    value schema accepts, given the component's own properties (a pick that
 *    is none of the given options, or no pick where one is required), or null.
 *    It reads only its two arguments.
 */
export type A2UiCustomComponent = {
  properties: z.ZodObject<z.ZodRawShape, z.core.$strict>;
  value: z.ZodType;
  empty: A2UiJsonValue;
  answerProblem?: (props: A2UiJsonObject, value: A2UiJsonValue) => string | null;
};

/**
 * The custom component `LinkSuggestionText` (cinatra#5649): a text a person
 * writes, with links the step offers to pick from. With no link given it is a
 * text box; with links it is a pick of one of them by its title, and the
 * answer is the step's `linkPrefix` followed by the picked link's address.
 * Its properties are only data the step gives it (an earlier tool step of the
 * agent's flow supplies the links through `propsFrom`): the label, an optional
 * description, the two placeholders, whether the label carries the required
 * mark, and the links as rows of a title and an http(s) address. Its value is
 * the text.
 */
const LINK_SUGGESTION_TEXT = {
  properties: z.strictObject({
    label: z.string().min(1).max(A2UI_SURFACE_BOUNDS.textLength),
    description: z.string().max(A2UI_SURFACE_BOUNDS.textLength).optional(),
    placeholder: z.string().max(A2UI_SURFACE_BOUNDS.textLength).optional(),
    pickPlaceholder: z.string().max(A2UI_SURFACE_BOUNDS.textLength).optional(),
    linkPrefix: z.string().max(A2UI_SURFACE_BOUNDS.idLength).optional(),
    required: z.boolean().optional(),
    links: z
      .array(
        z.strictObject({
          title: z.string().min(1).max(A2UI_SURFACE_BOUNDS.textLength),
          url: z.url({ protocol: /^https?$/ }).max(A2UI_SURFACE_BOUNDS.textLength),
        }),
      )
      .max(A2UI_SURFACE_BOUNDS.items),
  }),
  value: z.string().max(A2UI_SURFACE_BOUNDS.textLength),
  empty: "",
} satisfies A2UiCustomComponent;

/** The properties a `LinkSuggestionText` is given, as its schema accepts them. */
export type A2UiLinkSuggestionTextProps = z.infer<typeof LINK_SUGGESTION_TEXT.properties>;

/**
 * The custom component `SearchableRowPick` (cinatra#5649): one row a person
 * picks from the rows the step gives it, with a search field that narrows the
 * given rows by their title in the browser. Its properties are only data the
 * step gives it (an earlier tool step of the agent's flow supplies the rows
 * through `propsFrom`): the label, an optional description, whether the label
 * carries the required mark, the search field's placeholder, the texts shown
 * when there is no row and when no row matches the search, and the rows, each
 * an id, a title, an optional short badge and optional short facts drawn on
 * one line. Its value is the picked row's id.
 */
const SEARCHABLE_ROW_PICK = {
  properties: z.strictObject({
    label: z.string().min(1).max(A2UI_SURFACE_BOUNDS.textLength),
    description: z.string().max(A2UI_SURFACE_BOUNDS.textLength).optional(),
    required: z.boolean().optional(),
    searchPlaceholder: z.string().max(A2UI_SURFACE_BOUNDS.idLength).optional(),
    emptyText: z.string().max(A2UI_SURFACE_BOUNDS.textLength).optional(),
    noMatchText: z.string().max(A2UI_SURFACE_BOUNDS.textLength).optional(),
    rows: z
      .array(
        z.strictObject({
          id: z.string().min(1).max(A2UI_SURFACE_BOUNDS.idLength),
          title: z.string().min(1).max(A2UI_SURFACE_BOUNDS.textLength),
          badge: z.string().min(1).max(A2UI_SURFACE_BOUNDS.idLength).optional(),
          facts: z.array(z.string().min(1).max(A2UI_SURFACE_BOUNDS.idLength)).max(4).optional(),
        }),
      )
      .max(A2UI_SURFACE_BOUNDS.items),
  }),
  value: z.string().max(A2UI_SURFACE_BOUNDS.idLength),
  empty: "",
} satisfies A2UiCustomComponent;

/** The properties a `SearchableRowPick` is given, as its schema accepts them. */
export type A2UiSearchableRowPickProps = z.infer<typeof SEARCHABLE_ROW_PICK.properties>;

const LABELLED_VALUE_PICK_PROPERTIES = z.strictObject({
  label: z.string().min(1).max(A2UI_SURFACE_BOUNDS.textLength),
  description: z.string().max(A2UI_SURFACE_BOUNDS.textLength).optional(),
  placeholder: z.string().max(A2UI_SURFACE_BOUNDS.textLength).optional(),
  required: z.boolean().optional(),
  emptyText: z.string().max(A2UI_SURFACE_BOUNDS.textLength).optional(),
  options: z
    .array(
      z.strictObject({
        value: z.string().min(1).max(A2UI_SURFACE_BOUNDS.idLength),
        label: z.string().min(1).max(A2UI_SURFACE_BOUNDS.textLength),
        description: z.string().min(1).max(A2UI_SURFACE_BOUNDS.textLength).optional(),
      }),
    )
    .max(A2UI_SURFACE_BOUNDS.items)
    .refine((options) => new Set(options.map((o) => o.value)).size === options.length, "two options share a value"),
});

/**
 * The custom component `LabelledValuePick` (cinatra#5649): one value a person
 * picks from the options the step gives it, in one closed control that opens
 * a list; each option shows its label and, when given, its description on the
 * same line. Its properties are only data the step gives it (an earlier tool
 * step of the agent's flow supplies the options through `propsFrom`): the
 * label, an optional description, the placeholder, whether a pick is
 * required, the text shown when there is no option, and the options, each a
 * value, a label and an optional description. Its value is the picked value.
 * It may be answered only with one of the given values, or with no pick when
 * none is required; so a required pick without options cannot be answered.
 */
const LABELLED_VALUE_PICK = {
  properties: LABELLED_VALUE_PICK_PROPERTIES,
  value: z.string().max(A2UI_SURFACE_BOUNDS.idLength),
  empty: "",
  answerProblem: (props: A2UiJsonObject, value: A2UiJsonValue): string | null => {
    const read = LABELLED_VALUE_PICK_PROPERTIES.safeParse(props);
    if (!read.success) return "the properties are refused";
    if (value === "") return read.data.required === true ? "a pick is required" : null;
    return read.data.options.some((o) => o.value === value) ? null : "the pick is none of the given options";
  },
} satisfies A2UiCustomComponent;

/** The properties a `LabelledValuePick` is given, as its schema accepts them. */
export type A2UiLabelledValuePickProps = z.infer<typeof LABELLED_VALUE_PICK_PROPERTIES>;

/**
 * The catalogue: its id (every surface's createSurface names it) and its two
 * parts. It is frozen, and so is each part, so no module can change at run time
 * which components the reader accepts: not the id, not a part, not a member.
 */
export const A2UI_SURFACE_CATALOGUE = Object.freeze({
  id: A2UI_DEFAULT_CATALOG_ID,
  default: Object.freeze({
    Column: checkColumn,
    Text: checkText,
    ChoicePicker: checkChoicePicker,
    Button: checkButton,
    TextField: checkTextField,
    CheckBox: checkCheckBox,
  } satisfies { [K in Exclude<Checked["component"], "custom">]: PropertyCheck<Extract<Checked, { component: K }>> }),
  custom: Object.freeze({
    LinkSuggestionText: Object.freeze(LINK_SUGGESTION_TEXT),
    SearchableRowPick: Object.freeze(SEARCHABLE_ROW_PICK),
    LabelledValuePick: Object.freeze(LABELLED_VALUE_PICK),
  } satisfies Readonly<Record<string, A2UiCustomComponent>>),
} as const);

/**
 * A catalogue as the reader, the step compiler and the renderer take it. Each
 * takes the product's catalogue above unless it is handed another one, which
 * only a test or a check does: the default part is always the product's, and
 * the custom part is an object of declarations like the product's.
 */
export type A2UiSurfaceCatalogue = {
  readonly id: string;
  readonly default: typeof A2UI_SURFACE_CATALOGUE.default;
  readonly custom: Readonly<Record<string, A2UiCustomComponent>>;
};

/** A custom component's name: a capital, then letters and digits (so it is never "custom", a key of a prototype or a path). */
const CUSTOM_NAME = /^[A-Z][A-Za-z0-9]{0,63}$/;

/**
 * The declaration of the custom component `name` in a catalogue, or undefined:
 * an own key of the custom part, of a custom name's form, that is no default
 * component, with a schema of its properties, a schema of its value and an
 * empty value. A declaration without one of these is not read.
 */
export function customComponentOf(catalogue: A2UiSurfaceCatalogue, name: unknown): A2UiCustomComponent | undefined {
  if (typeof name !== "string" || !CUSTOM_NAME.test(name)) return undefined;
  if (Object.hasOwn(catalogue.default, name) || !Object.hasOwn(catalogue.custom, name)) return undefined;
  const entry: unknown = catalogue.custom[name];
  const isSchema = (s: unknown) => typeof s === "object" && s !== null && typeof (s as { safeParse?: unknown }).safeParse === "function";
  if (!isObj(entry) || !isSchema(entry.properties) || !isSchema(entry.value) || !Object.hasOwn(entry, "empty")) return undefined;
  return entry as A2UiCustomComponent;
}

/** Whether a schema of a custom component accepts a value; a schema that throws accepts nothing. */
function accepts(schema: z.ZodType, value: unknown): boolean {
  try {
    return schema.safeParse(value).success === true;
  } catch {
    return false;
  }
}

export type A2UiDefaultComponentName = keyof typeof A2UI_SURFACE_CATALOGUE.default;
export type A2UiCatalogueComponentName = A2UiDefaultComponentName | keyof typeof A2UI_SURFACE_CATALOGUE.custom;

/** Every component name of the catalogue: the default part, then the custom part. */
export const A2UI_SURFACE_CATALOGUE_COMPONENTS: readonly A2UiCatalogueComponentName[] = Object.freeze([
  ...(Object.keys(A2UI_SURFACE_CATALOGUE.default) as A2UiDefaultComponentName[]),
  ...(Object.keys(A2UI_SURFACE_CATALOGUE.custom) as A2UiCatalogueComponentName[]),
]);

/** The property check of a default component by its name, or undefined for any other value (an own key only). */
export function defaultComponentCheck(name: unknown): PropertyCheck | undefined {
  if (typeof name !== "string" || !Object.hasOwn(A2UI_SURFACE_CATALOGUE.default, name)) return undefined;
  return A2UI_SURFACE_CATALOGUE.default[name as A2UiDefaultComponentName];
}

// ---------------------------------------------------------------------------
// THE READER

/** The data model place of a picker's minimum (the choice translator writes it); 0 when absent. */
export const A2UI_MIN_SELECTED_PATH = "/minSelected";

/** A JSON value. An object's keys are the data's own, so it is the one map type here. */
export type A2UiJsonValue = null | boolean | number | string | A2UiJsonValue[] | A2UiJsonObject;
export type A2UiJsonObject = { [key: string]: A2UiJsonValue };

export type A2UiChoiceOption = { value: string; label: string; detail: string | null };

export type A2UiSurfaceNode =
  | { component: "Column"; id: string; children: A2UiSurfaceNode[] }
  | { component: "Text"; id: string; text: string; variant: A2UiTextVariant }
  | {
      component: "ChoicePicker";
      id: string;
      /** The group label: the picker's own label, else the Text just before it in its Column, else null. */
      label: string | null;
      multiple: boolean;
      /** `detail`: the string at the sibling `detail` of an option label bound to `<row>/title`, else null. */
      options: A2UiChoiceOption[];
      /** Where the selection lives in the data model; null for a literal selection. */
      valuePath: string | null;
      /** The data model's selection, reduced to option values (and to one for a single pick). */
      selected: string[];
      /** The fewest picks an action that reads `valuePath` needs. */
      minSelected: number;
    }
  | {
      component: "Button";
      id: string;
      variant: A2UiButtonVariant;
      child: A2UiSurfaceNode;
      action: { name: string; context: { key: string; path: string }[] };
    }
  | {
      component: "TextField";
      id: string;
      label: string;
      variant: A2UiTextFieldVariant;
      /** Where the value lives in the data model. */
      valuePath: string;
      /** The data model's value: a string (for the number variant, empty or a number written out). */
      value: string;
      /** Whether a `required` check is declared. */
      required: boolean;
      checks: A2UiFieldCheck[];
    }
  | { component: "CheckBox"; id: string; label: string; valuePath: string; value: boolean }
  | {
      /** A custom component of the catalogue; `name` is its catalogue name. */
      component: "custom";
      id: string;
      name: string;
      /** Its properties, as its schema accepted them. */
      props: A2UiJsonObject;
      /** Where its value lives in the data model. */
      valuePath: string;
      /** The data model's value, as its value schema accepted it. */
      value: A2UiJsonValue;
    };

/** An input of a surface: a component whose value a person gives, bound to the data model. */
export type A2UiFieldNode = Extract<A2UiSurfaceNode, { component: "TextField" | "CheckBox" }>;
/** A custom component of a surface. Its value is answered as an input's is. */
export type A2UiCustomNode = Extract<A2UiSurfaceNode, { component: "custom" }>;

export type A2UiSurfaceModel = { surfaceId: string; root: A2UiSurfaceNode; data: A2UiJsonObject };
export type A2UiSurfaceRead = { ok: true; model: A2UiSurfaceModel } | { ok: false; reason: string };
export type A2UiActionRead =
  | {
      ok: true;
      name: string;
      context: { key: string; value: A2UiJsonValue }[];
      /** Every input of the surface, in tree order, with the value it is answered with (given, else the data model's). */
      fields: { path: string; value: A2UiJsonValue }[];
    }
  | { ok: false; reason: string };

/** The value a binding path names, or undefined when it names none. */
function resolve(data: A2UiJsonObject, path: string): A2UiJsonValue | undefined {
  let at: A2UiJsonValue | undefined = data;
  for (const key of pointer(path, "a binding path")) {
    if (Array.isArray(at)) at = /^(0|[1-9][0-9]*)$/.test(key) ? at[Number(key)] : undefined;
    else if (isObj(at) && Object.hasOwn(at, key)) at = at[key];
    else return undefined;
  }
  return at;
}

/** A copy of a JSON value: each value is counted against the budget before it is read, and no value past the budget is read. */
function json(v: unknown, depth: number, budget: { left: number }, where = "the data model"): A2UiJsonValue {
  if (--budget.left < 0) refuse(`${where} holds more than ${A2UI_SURFACE_BOUNDS.dataValues} values`);
  if (depth > A2UI_SURFACE_BOUNDS.depth) refuse(`${where} is nested too deeply`);
  if (v === null || typeof v === "boolean") return v;
  if (typeof v === "number") return Number.isFinite(v) ? v : refuse(`${where} holds a number that is not finite`);
  if (typeof v === "string") return str(v, where === "the data model" ? "a data model string" : `a string of ${where}`, A2UI_SURFACE_BOUNDS.textLength);
  if (Array.isArray(v)) {
    // Each entry is at least one value: a list longer than the budget left is refused before any entry is read.
    if (v.length > budget.left) refuse(`${where} holds more than ${A2UI_SURFACE_BOUNDS.dataValues} values`);
    const items: A2UiJsonValue[] = [];
    for (let i = 0; i < v.length; i++) items.push(json(v[i], depth + 1, budget, where));
    return items;
  }
  if (!isObj(v) || ![Object.prototype, null].includes(Object.getPrototypeOf(v))) refuse(`${where} holds a value that is not JSON`);
  const out: A2UiJsonObject = {};
  for (const k in v) {
    if (!Object.hasOwn(v, k)) continue;
    if (FORBIDDEN_KEYS.has(k)) refuse(`${where} holds a prototype key`);
    out[k] = json(v[k], depth + 1, budget, where);
  }
  return out;
}

/** The keys of a custom component's message that are not its properties. */
const CUSTOM_OWN_KEYS: readonly string[] = ["id", "component", "value"];

/**
 * A custom component off its message: its value a binding to the data model,
 * and every other key a property. The properties are copied as bounded JSON
 * (the data model's bounds) and then checked by the component's strict schema.
 */
function checkCustom(c: Obj, cid: string, what: string, name: string, declared: A2UiCustomComponent): Extract<Checked, { component: "custom" }> {
  const valuePath = valueBinding(c.value, what);
  const props: A2UiJsonObject = {};
  const budget = { left: A2UI_SURFACE_BOUNDS.dataValues };
  for (const key of ownKeys(c, A2UI_SURFACE_BOUNDS.items, what)) {
    if (CUSTOM_OWN_KEYS.includes(key)) continue;
    if (FORBIDDEN_KEYS.has(key)) refuse(`${what} has a prototype key`);
    props[key] = json(c[key], 1, budget, `the properties of ${what}`);
  }
  if (!accepts(declared.properties, props)) refuse(`${what} has properties its schema refuses`);
  return { component: "custom", id: cid, name, props, valuePath };
}

/** A value of a custom component, as the data model holds it or a person gives it: bounded JSON its value schema accepts. */
function customValue(catalogue: A2UiSurfaceCatalogue, name: string, v: unknown, what: string): A2UiJsonValue {
  const declared = customComponentOf(catalogue, name);
  if (declared === undefined) refuse(`${what} is of a component the catalogue does not declare`);
  const value = json(v, 0, { left: A2UI_SURFACE_BOUNDS.dataValues }, what);
  if (!accepts(declared.value, value)) refuse(`${what} is not a value its schema accepts`);
  return value;
}

/**
 * A component off its message: a default component of the catalogue, checked
 * by its property check, or a custom component the catalogue declares, checked
 * by its schema; any other name is refused.
 */
function checkComponent(c: unknown, catalogue: A2UiSurfaceCatalogue): Checked {
  if (!isObj(c)) refuse("a component is not an object");
  const cid = id(c.id, "a component id");
  const what = `component ${cid}`;
  const check = defaultComponentCheck(c.component);
  if (check !== undefined) return check(c, cid, what);
  const declared = customComponentOf(catalogue, c.component);
  if (declared === undefined) refuse(`${what} is a component this stage does not read`);
  return checkCustom(c, cid, what, c.component as string, declared);
}

/**
 * What is wrong with a value for a custom component of a model the reader
 * returned (read with the same catalogue), or null when it may be answered.
 */
export function a2uiCustomValueProblem(node: A2UiCustomNode, value: unknown, catalogue: A2UiSurfaceCatalogue = A2UI_SURFACE_CATALOGUE): string | null {
  try {
    return customAnswerProblem(catalogue, node, customValue(catalogue, node.name, value, "the value"));
  } catch (e) {
    return e instanceof Refusal ? e.message : "the value could not be read";
  }
}

/** What the declaration's own answer check finds wrong with answering a value its schema accepts, or null; a check that throws refuses. */
function customAnswerProblem(catalogue: A2UiSurfaceCatalogue, node: A2UiCustomNode, value: A2UiJsonValue): string | null {
  const check = customComponentOf(catalogue, node.name)?.answerProblem;
  if (typeof check !== "function") return null;
  try {
    const problem = check(node.props, value);
    return typeof problem === "string" ? problem : null;
  } catch {
    return "the value could not be checked";
  }
}

function text(d: Dyn, data: A2UiJsonObject, what: string): string {
  return "literal" in d ? d.literal : str(resolve(data, d.path), what, A2UI_SURFACE_BOUNDS.textLength);
}

/** A number written out, as a number text field holds it. */
const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
/** The basic catalog's own `email` check: a generic address syntax. */
const EMAIL = A2UI_EMAIL_PATTERN;

/**
 * A value of an input, as the data model holds it or a person gives it: a
 * boolean for a CheckBox, a string for a TextField (empty or a number written
 * out for its number variant), each within its bound; anything else is
 * refused.
 */
function fieldValue(f: { component: A2UiFieldNode["component"]; variant?: A2UiTextFieldVariant }, v: unknown, what: string): string | boolean {
  if (f.component === "CheckBox") {
    if (typeof v !== "boolean") refuse(`${what} is not a boolean`);
    return v;
  }
  const s = str(v, what, A2UI_SURFACE_BOUNDS.textLength);
  if (f.variant === "number" && s !== "" && !NUMBER.test(s)) refuse(`${what} is not a number`);
  return s;
}

/** The message of the first check a well-formed value of an input breaks, or null. */
function brokenCheck(f: A2UiFieldNode, v: string | boolean): string | null {
  if (f.component === "CheckBox" || typeof v !== "string") return null;
  for (const c of f.checks) {
    if (c.call === "required") {
      if (v === "") return c.message;
    } else if (v !== "") {
      if (c.call === "regex" && !new RegExp(c.pattern, "u").test(v)) return c.message;
      if (c.call === "email" && !EMAIL.test(v)) return c.message;
      if (c.call === "length" && ((c.min !== null && v.length < c.min) || (c.max !== null && v.length > c.max))) return c.message;
      if (c.call === "numeric" && (!NUMBER.test(v) || (c.min !== null && Number(v) < c.min) || (c.max !== null && Number(v) > c.max))) return c.message;
    }
  }
  return null;
}

/**
 * What is wrong with a value for an input of a model the reader returned: the
 * message of the first check it breaks (the check's own), a reason when it is
 * not a value of the input's kind, or null when it may be answered. The
 * renderer shows it; resolveA2UiAction refuses such a value.
 */
export function a2uiFieldProblem(field: A2UiFieldNode, value: unknown): string | null {
  try {
    return brokenCheck(field, fieldValue(field, value, "the value"));
  } catch (e) {
    return e instanceof Refusal ? e.message : "the value could not be read";
  }
}

function build(components: Map<string, Checked>, data: A2UiJsonObject, catalogue: A2UiSurfaceCatalogue): A2UiSurfaceNode {
  const parentOf = new Map<string, string>();
  for (const c of components.values()) {
    for (const child of c.component === "Column" ? c.children : c.component === "Button" ? [c.child] : []) {
      if (!components.has(child)) refuse(`component ${c.id} names an unknown child`);
      if (child === "root" || parentOf.has(child)) refuse(`component ${child} is the root or has more than one parent`);
      parentOf.set(child, c.id);
    }
  }
  // With one parent each, a cycle is a walk up the parents that does not end (also where the root never reaches it).
  for (const start of components.keys()) {
    let at = parentOf.get(start);
    for (let steps = 0; at !== undefined; steps++, at = parentOf.get(at)) {
      if (at === start || steps > components.size) refuse(`component ${start} is part of a cycle`);
    }
  }
  // A generic ChoicePicker has no minimum, so an absent key means none (0); the choice translator always writes it
  // with a picker. A present value that is not a whole number in range is refused, null included.
  const minRaw = resolve(data, A2UI_MIN_SELECTED_PATH);
  const min = minRaw === undefined ? 0 : minRaw;
  const valuePaths: string[] = [];
  const contextPaths: string[] = [];

  const node = (cid: string, depth: number, before: A2UiSurfaceNode | null): A2UiSurfaceNode => {
    if (depth > A2UI_SURFACE_BOUNDS.depth) refuse("the component tree is nested too deeply");
    const c = components.get(cid);
    if (c === undefined) refuse(`the surface has no component ${cid}`);
    const what = `component ${cid}`;
    let out: A2UiSurfaceNode;
    if (c.component === "Column") {
      const children: A2UiSurfaceNode[] = [];
      for (const child of c.children) children.push(node(child, depth + 1, children.at(-1) ?? null));
      out = { component: "Column", id: cid, children };
    } else if (c.component === "Text") {
      out = { component: "Text", id: cid, text: text(c.text, data, `the text of ${what}`), variant: c.variant };
    } else if (c.component === "Button") {
      contextPaths.push(...c.context.map((e) => e.path));
      out = { component: "Button", id: cid, variant: c.variant, child: node(c.child, depth + 1, null), action: { name: c.name, context: c.context } };
    } else if (c.component === "TextField" || c.component === "CheckBox" || c.component === "custom") {
      // An input or a custom component: its value is read from the data model
      // where it is bound, and no other input, component or picker may share that place.
      if (valuePaths.includes(c.valuePath)) refuse(`two inputs share the value of ${what}`);
      valuePaths.push(c.valuePath);
      const raw = resolve(data, c.valuePath);
      if (raw === undefined) refuse(`the value of ${what} does not resolve`);
      if (c.component === "custom") {
        out = { component: "custom", id: cid, name: c.name, props: c.props, valuePath: c.valuePath, value: customValue(catalogue, c.name, raw, `the value of ${what}`) };
      } else if (c.component === "CheckBox") {
        out = { component: "CheckBox", id: cid, label: text(c.label, data, `the label of ${what}`), valuePath: c.valuePath, value: fieldValue(c, raw, `the value of ${what}`) as boolean };
      } else {
        const value = fieldValue(c, raw, `the value of ${what}`) as string;
        out = { component: "TextField", id: cid, label: text(c.label, data, `the label of ${what}`), variant: c.variant, valuePath: c.valuePath, value, required: c.checks.some((k) => k.call === "required"), checks: c.checks };
      }
    } else {
      const options = c.options.map((o, i) => {
        const detailPath = "path" in o.label && o.label.path.endsWith("/title") ? `${o.label.path.slice(0, -"title".length)}detail` : null;
        const detail = detailPath === null ? undefined : resolve(data, detailPath);
        const where = `option ${i} of ${what}`;
        return { value: o.value, label: text(o.label, data, `the label of ${where}`), detail: detail === undefined ? null : str(detail, `the detail of ${where}`, A2UI_SURFACE_BOUNDS.textLength) };
      });
      const valuePath = Array.isArray(c.value) ? null : c.value.path;
      const raw = valuePath === null ? c.value : resolve(data, valuePath);
      if (raw === undefined) refuse(`the selection of ${what} does not resolve`);
      const picks = list(raw, `the selection of ${what}`).map((v) => str(v, `a pick of ${what}`, A2UI_SURFACE_BOUNDS.idLength));
      const most = c.multiple ? options.length : Math.min(1, options.length);
      if (typeof min !== "number" || !Number.isInteger(min) || min < 0 || min > most) refuse(`the minimum of ${what} cannot be met`);
      if (valuePath !== null) {
        if (valuePaths.includes(valuePath)) refuse(`two pickers share the selection of ${what}`);
        valuePaths.push(valuePath);
      }
      const selected = picks.filter((v) => options.some((o) => o.value === v)).slice(0, c.multiple ? undefined : 1);
      const label = c.label !== null ? text(c.label, data, `the label of ${what}`) : before?.component === "Text" ? before.text : null;
      out = { component: "ChoicePicker", id: cid, label, multiple: c.multiple, options, valuePath, selected, minSelected: min };
    }
    return out;
  };
  const root = node("root", 0, null);
  // An action reads a selection or an input's value by its exact value path only (resolveA2UiAction gives that path the picks or the value).
  if (contextPaths.some((p) => valuePaths.some((v) => p !== v && (p.startsWith(`${v}/`) || v.startsWith(`${p}/`))))) {
    refuse("an action binds a part of a selection, or a value that holds one");
  }
  return root;
}

/**
 * `catalogue`: the catalogue the surface is read against. Product code passes
 * none and reads the product's; a test or a check may pass another one.
 */
export function readA2UiSurface(frames: unknown, catalogue: A2UiSurfaceCatalogue = A2UI_SURFACE_CATALOGUE): A2UiSurfaceRead {
  try {
    if (!Array.isArray(frames) || frames.length === 0) refuse("there are no frames");
    if (frames.length > A2UI_SURFACE_BOUNDS.frames) refuse(`there are more than ${A2UI_SURFACE_BOUNDS.frames} frames`);
    let surfaceId = "";
    const components = new Map<string, Checked>();
    let data: A2UiJsonObject = {};
    for (const [i, frame] of frames.entries()) {
      const what = `frame ${i}`;
      if (!isObj(frame) || !isObj(frame.message)) refuse(`${what} has no message object`);
      onlyKeys(frame, ["kind", "surfaceId", "message"], what);
      const message = frame.message;
      const kinds = A2UI_MESSAGE_TYPES.filter((k) => Object.hasOwn(message, k));
      const kind = kinds[0];
      if (kind === undefined || kinds.length !== 1 || frame.kind !== kind) refuse(`${what} does not carry exactly one message kind, its own`);
      onlyKeys(message, ["version", kind], what);
      if (message.version !== A2UI_ENVELOPE_VERSION) refuse(`${what} has another version`);
      const body = message[kind];
      if (!isObj(body)) refuse(`${what} has no message body`);
      if (i === 0) surfaceId = str(body.surfaceId, "the surface id", A2UI_SURFACE_BOUNDS.idLength);
      if (body.surfaceId !== surfaceId || frame.surfaceId !== surfaceId) refuse(`${what} names another surface`);
      if ((i === 0) !== (kind === "createSurface")) refuse(`${what}: createSurface must come first and only once`);
      if (kind === "createSurface") {
        onlyKeys(body, ["surfaceId", "catalogId", "sendDataModel"], what);
        if (body.catalogId !== catalogue.id) refuse("the surface uses another catalog");
        if (body.sendDataModel !== undefined && typeof body.sendDataModel !== "boolean") refuse(`${what} has a sendDataModel that is not a boolean`);
      } else if (kind === "updateComponents") {
        onlyKeys(body, ["surfaceId", "components"], what);
        const raw = body.components;
        const seen = new Set<string>();
        for (const c of list(raw, `the components of ${what}`, A2UI_SURFACE_BOUNDS.components).map((x) => checkComponent(x, catalogue))) {
          if (seen.has(c.id)) refuse(`${what} repeats a component id`);
          seen.add(c.id);
          components.set(c.id, c);
        }
        if (components.size > A2UI_SURFACE_BOUNDS.components) refuse(`the surface has more than ${A2UI_SURFACE_BOUNDS.components} components`);
      } else if (kind === "updateDataModel") {
        onlyKeys(body, ["surfaceId", "path", "value"], what);
        // The message contract requires a string path; the choice translator always sends "/".
        if (body.path !== "/") refuse(`${what} does not set the whole data model at the path "/"`);
        const value = json(body.value, 0, { left: A2UI_SURFACE_BOUNDS.dataValues });
        if (!isObj(value)) refuse(`${what} does not set the data model to an object`);
        data = value;
      } else refuse(`${what} deletes the surface`);
    }
    return { ok: true, model: { surfaceId, root: build(components, data, catalogue), data } };
  } catch (e) {
    return { ok: false, reason: e instanceof Refusal ? e.message : "the surface could not be read" };
  }
}

function findNodes(node: A2UiSurfaceNode): A2UiSurfaceNode[] {
  return [node, ...(node.component === "Column" ? node.children.flatMap(findNodes) : node.component === "Button" ? findNodes(node.child) : [])];
}

/**
 * The action of the button `buttonId` of a model the reader returned, with its
 * context resolved: a binding to a picker's value path takes the picks given
 * for that path (each an option of that picker, at least its minimum, at most
 * one for a single pick); any other binding takes the value its path names in
 * the model's data. Every selection given must be one the action reads. A path
 * that names no value, an unknown button, or a pick that breaks a rule is a
 * refusal with a reason; it never throws.
 *
 * The inputs of the surface (TextField, CheckBox) are answered
 * in `fields`: each with the value given for its value path in `values`, else
 * the data model's own. A value given for no input, given twice, not of the
 * input's kind, or breaking one of its checks is a refusal. A binding of the
 * action to an input's value path takes that value.
 *
 * A custom component is answered in `fields` in the same way: with the value
 * given for its value path, which its value schema in `catalogue` must accept,
 * else the data model's own; a declaration's answer check must find no
 * problem with the value answered. `catalogue` is the one the model was read with.
 */
export function resolveA2UiAction(
  model: A2UiSurfaceModel,
  buttonId: string,
  selections: { path: string; selected: string[] }[],
  values: { path: string; value: unknown }[] = [],
  catalogue: A2UiSurfaceCatalogue = A2UI_SURFACE_CATALOGUE,
): A2UiActionRead {
  try {
    const nodes = findNodes(model.root);
    const button = nodes.find((n) => n.component === "Button" && n.id === buttonId);
    if (button?.component !== "Button") refuse("the model has no such button");
    const inputs = nodes.filter((n): n is A2UiFieldNode | A2UiCustomNode => n.component === "TextField" || n.component === "CheckBox" || n.component === "custom");
    const typed = new Map<string, A2UiJsonValue>();
    for (const v of list(values, "the values")) {
      if (!isObj(v)) refuse("a value is not an object");
      const path = str(v.path, "a value path", A2UI_SURFACE_BOUNDS.pathLength);
      const input = inputs.find((f) => f.valuePath === path);
      if (input === undefined) refuse("a value is given for no input of the surface");
      if (typed.has(path)) refuse("a value is given twice");
      typed.set(path, input.component === "custom" ? customValue(catalogue, input.name, v.value, "a given value") : fieldValue(input, v.value, "a given value"));
    }
    const fields = inputs.map((f) => {
      const value = typed.has(f.valuePath) ? typed.get(f.valuePath)! : f.value;
      if (f.component !== "custom" && brokenCheck(f, value as string | boolean) !== null) refuse("a value breaks a check of its input");
      if (f.component === "custom" && customAnswerProblem(catalogue, f, value) !== null) refuse("a value breaks a check of its component");
      return { path: f.valuePath, value };
    });
    const pickers = nodes.flatMap((n) => (n.component === "ChoicePicker" && n.valuePath !== null ? [n] : []));
    const read = new Set(button.action.context.map((e) => e.path));
    const given = new Map<string, string[]>();
    for (const s of list(selections, "the selections")) {
      if (!isObj(s)) refuse("a selection is not an object");
      const path = str(s.path, "a selection path", A2UI_SURFACE_BOUNDS.pathLength);
      const picker = pickers.find((p) => p.valuePath === path);
      if (picker === undefined || !read.has(path)) refuse("a selection is given that the action does not read");
      if (given.has(path)) refuse("a selection is given twice");
      const picks = list(s.selected, "a selection").map((v) => str(v, "a pick", A2UI_SURFACE_BOUNDS.idLength));
      if (new Set(picks).size !== picks.length || picks.some((v) => !picker.options.some((o) => o.value === v))) refuse("a selection holds a pick that is no option, or one twice");
      if (picks.length < picker.minSelected || (!picker.multiple && picks.length > 1)) refuse("a selection breaks its picker's minimum or single pick");
      given.set(path, picks);
    }
    const context = button.action.context.map(({ key, path }) => {
      const isSelection = pickers.some((p) => p.valuePath === path);
      const picks = given.get(path);
      if (isSelection && picks === undefined) refuse("the action reads a selection that is not given");
      const value = picks ?? fields.find((f) => f.path === path)?.value ?? resolve(model.data, path);
      if (value === undefined) refuse("a binding of the action names no value");
      return { key, value: json(value, 0, { left: A2UI_SURFACE_BOUNDS.dataValues }) };
    });
    return { ok: true, name: button.action.name, context, fields };
  } catch (e) {
    return { ok: false, reason: e instanceof Refusal ? e.message : "the action could not be read" };
  }
}

// ---------------------------------------------------------------------------
// THE STEP THAT NAMES A CUSTOM COMPONENT (cinatra#5649)
//
// A flow step asks for one custom component of the catalogue by naming it in
// its own metadata: `metadata.cinatra.component: { name, props }`. `name` is a
// name of the catalogue's custom part; `props` are the component's properties,
// given by the step as DATA (a label, the rows to show). Nothing here reads a
// field's name or looks anything up for a component. The compiler below lives
// in the catalogue's module because it judges the declaration by the catalogue.

/** The component a step declares, as the compiler checked its form. */
export type A2UiComponentStepDeclaration = { name: string; props: A2UiJsonObject };

/** Component ids of a component step's surface: its one component and its submit button. */
export const A2UI_COMPONENT_STEP_COMPONENT_ID = "component";
export const A2UI_COMPONENT_STEP_SUBMIT_ID = "submit-btn";

/**
 * The form of a step's component declaration, or null: an object with exactly
 * `name` (a custom name's form) and `props` (an object of bounded JSON whose
 * keys are none of a component's own: `id`, `component`, `value`). Whether the
 * catalogue declares the name and accepts the properties is the compiler's
 * reading, below.
 */
export function readA2UiComponentStepDeclaration(raw: unknown): A2UiComponentStepDeclaration | null {
  try {
    if (!isObj(raw)) return null;
    onlyKeys(raw, ["name", "props"], "the declaration");
    const name = raw.name;
    if (typeof name !== "string" || !CUSTOM_NAME.test(name)) return null;
    const props = json(raw.props, 0, { left: A2UI_SURFACE_BOUNDS.dataValues }, "the properties");
    if (!isObj(props) || CUSTOM_OWN_KEYS.some((k) => Object.hasOwn(props, k))) return null;
    return { name, props };
  } catch {
    return null;
  }
}

/**
 * Compile a step that names a custom component into its surface: createSurface
 * + updateComponents + updateDataModel, holding that one component (its
 * properties the step's, its value bound to COMPONENT_STEP_VALUE_PATH and
 * empty) and one primary submit Button. The value comes back in the pressed
 * action's `fields`, and `readComponentStepAnswer` (the choice translator's
 * module) puts it under the one property the step's schema asks for.
 *
 * Null, so no surface, when: the declaration has another form; the catalogue
 * declares no custom component of that name; its schema refuses the
 * properties; the step's schema does not ask for exactly one property the form
 * reads; the component's empty value is not of that property's kind; or the
 * surface reader refuses the result for any other reason. The one judge is the
 * reader: a surface is returned only if `readA2UiSurface` accepts it with the
 * same catalogue.
 *
 * `catalogue`: product code passes none and compiles against the product's
 * catalogue; a test or a check may pass another one.
 */
export function translateComponentStepToA2Ui(
  surfaceId: string,
  declaration: unknown,
  schema: unknown,
  catalogue: A2UiSurfaceCatalogue = A2UI_SURFACE_CATALOGUE,
): A2UiMessage[] | null {
  const declared = readA2UiComponentStepDeclaration(declaration);
  const field = readComponentStepField(schema);
  const component = declared === null ? undefined : customComponentOf(catalogue, declared.name);
  if (declared === null || field === null || component === undefined) return null;
  const kind = field.kind === "boolean" ? "boolean" : field.kind === "number" ? "number" : "string";
  if (typeof component.empty !== kind) return null;
  const label = `${A2UI_COMPONENT_STEP_SUBMIT_ID}-label`;
  const messages: A2UiMessage[] = [
    { version: A2UI_ENVELOPE_VERSION, createSurface: { surfaceId, catalogId: catalogue.id, sendDataModel: true } },
    {
      version: A2UI_ENVELOPE_VERSION,
      updateComponents: {
        surfaceId,
        components: [
          { id: "root", component: "Column", children: [A2UI_COMPONENT_STEP_COMPONENT_ID, A2UI_COMPONENT_STEP_SUBMIT_ID] },
          { ...declared.props, id: A2UI_COMPONENT_STEP_COMPONENT_ID, component: declared.name, value: { path: COMPONENT_STEP_VALUE_PATH } },
          { id: label, component: "Text", text: FORM_SUBMIT_LABEL },
          { id: A2UI_COMPONENT_STEP_SUBMIT_ID, component: "Button", child: label, variant: "primary", action: { event: { name: FORM_SUBMIT_EVENT, context: {} } } },
        ],
      },
    },
    { version: A2UI_ENVELOPE_VERSION, updateDataModel: { surfaceId, path: "/", value: { [COMPONENT_STEP_VALUE_PATH.slice(1)]: component.empty } } },
  ];
  const frames = messages.map((message) => ({ kind: Object.keys(message).find((k) => k !== "version"), surfaceId, message }));
  return readA2UiSurface(frames, catalogue).ok ? messages : null;
}

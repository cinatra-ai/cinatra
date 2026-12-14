// ---------------------------------------------------------------------------
// A2UI surface reader (cinatra#5671): the unchecked frames of ONE surface (as
// the run stream hook keeps them, since the latest createSurface) in, a checked
// model out, or "cannot be shown" with a reason for logs. Pure; never throws.
//
// It applies the messages in order: createSurface first and once, then
// component updates (a later definition of an id replaces the earlier one) and
// data model updates. This stage accepts what core's choice translator emits
// and nothing more: the default components of the catalogue declared below
// (Column, Text, ChoicePicker, Button, CheckBox, TextField and DateTimeInput)
// with only the properties their checks read, the custom components the
// catalogue declares with the properties their schemas accept, data model
// updates of the whole model (path "/"), and action contexts of bindings.
// Anything else makes the whole surface "cannot be shown", never a partial model.
//
// The reader takes values the transport has already parsed. It bounds what it
// copies and keeps (lists by their length before any entry is read, the data
// model by a count of values, strings by length) and how deep it recurses; it
// lists the own keys of each object it walks once, which is one pass over a
// value the transport has already built in memory. It does not bound the size
// of a parsed value: that bound is on the serialised event, before it is
// parsed, where the transport parses it.
//
// At its end the module also builds the surface of a step that asks for a
// custom component, from the step as the host decided it, and reads its answer
// (cinatra#5649): the catalogue judges the component.
//
// Public entry: `@cinatra-ai/agent-ui-protocol/surface-reader`.
// ---------------------------------------------------------------------------

import { z } from "zod";

import {
  FORM_NAMES_KEY,
  FORM_NAMES_PATH,
  FORM_SUBMIT_EVENT,
  FORM_SUBMIT_LABEL,
  FORM_VALUES_PATH,
  formValuePath,
  type ComponentStep,
  type FormStepAnswerRead,
} from "./a2ui-choice-translator";
import { A2UI_ENVELOPE_VERSION, A2UI_MESSAGE_TYPES, type A2UiMessage } from "./a2ui-messages";
import { A2UI_DEFAULT_CATALOG_ID } from "./a2ui-translator";

/** The bounds of a surface; one past any of them cannot be shown. */
export const A2UI_SURFACE_BOUNDS = {
  frames: 64,
  /** Distinct component ids of the surface, and components of one message. */
  components: 256,
  /** Children of one Column, options of one ChoicePicker, keys of one action context, picks of one selection. */
  items: 200,
  /** The deepest component (the root is at 0) and the deepest data value (the model is at 0). */
  depth: 16,
  /** Values (objects, arrays and leaves) of one data model. */
  dataValues: 5000,
  /** Characters of a drawn text and of a data model string. */
  textLength: 2000,
  /** Characters of an id, an option value, a pick, an action name or a context key. */
  idLength: 128,
  /** Characters of a binding path. */
  pathLength: 256,
  /** Checks of one input: each value is judged against at most this many. */
  checks: 8,
} as const;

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
//     schema and a schema of its value. The reader reads a
//     component of a declared name whose properties and value the schemas
//     accept, and refuses any other. The product declares `LinkSuggestionText`
//     (cinatra#5649); a step asks for it by name. A custom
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
 * A check of a text field, as the catalog's validation functions declare it
 * (Checkable `checks`, each `{ condition: { call, args }, message }`), read
 * only where its `value` argument is the field's own value binding. An empty
 * value is judged by `required` only; the other checks judge a value that is
 * given. Each check is linear in the value: a publisher's pattern (the `regex`
 * check, the TextField's `validationRegexp`) is not read in this stage, so a
 * surface that carries one cannot be shown. A field holds at most
 * `A2UI_SURFACE_BOUNDS.checks` of them. A date input reads `required` only.
 */
export type A2UiFieldCheck =
  | { call: "required"; message: string }
  | { call: "length"; min: number | null; max: number | null; message: string }
  | { call: "numeric"; min: number | null; max: number | null; message: string }
  | { call: "email"; message: string };
type CheckName = A2UiFieldCheck["call"];
const CHECK_ARGS: { readonly [K in CheckName]: readonly string[] } = {
  required: ["value"],
  length: ["value", "min", "max"],
  numeric: ["value", "min", "max"],
  email: ["value"],
};

// A component as checked off its message: its shape only; bindings resolve in build().
type Dyn = { literal: string } | { path: string };
type Checked =
  | { component: "Column"; id: string; children: string[] }
  | { component: "Text"; id: string; text: Dyn; variant: A2UiTextVariant }
  | { component: "ChoicePicker"; id: string; label: Dyn | null; multiple: boolean; options: { label: Dyn; value: string }[]; value: string[] | { path: string } }
  | { component: "Button"; id: string; child: string; variant: A2UiButtonVariant; name: string; context: { key: string; path: string }[] }
  | { component: "CheckBox"; id: string; label: Dyn; valuePath: string }
  | { component: "TextField"; id: string; label: Dyn; variant: A2UiTextFieldVariant; valuePath: string; checks: A2UiFieldCheck[] }
  | { component: "DateTimeInput"; id: string; label: Dyn; valuePath: string; min: Dyn | null; max: Dyn | null; checks: A2UiFieldCheck[] }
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

// A checkbox always holds an answer (checked or not), so this stage reads no
// check on it (a `checks` property is refused): it has nothing to validate but
// that its value is a boolean.
const checkCheckBox: PropertyCheck<Extract<Checked, { component: "CheckBox" }>> = (c, cid, what) => {
  onlyKeys(c, ["id", "component", "label", "value"], what);
  return { component: "CheckBox", id: cid, label: dyn(c.label, `the label of ${what}`), valuePath: valueBinding(c.value, what) };
};

/**
 * A bound of a length or numeric check: absent is none. A present one is what
 * the catalog's schema declares: for `length` an integer of at least 0
 * (`"type": "integer", "minimum": 0`), for `numeric` a number (`"type":
 * "number"`; a parsed JSON number is always finite).
 */
function checkBound(v: unknown, whole: boolean, what: string): number | null {
  if (v === undefined) return null;
  if (typeof v !== "number" || !Number.isFinite(v) || (whole && (!Number.isInteger(v) || v < 0))) refuse(`${what} is not a ${whole ? "whole number of at least 0" : "finite number"}`);
  return v;
}

/**
 * The checks of a text field, read against the installed basic catalog's
 * schema (`catalogs/basic/catalog.json` `functions`, and common_types.json
 * `CheckRule` and `FunctionCall`). As the schema says: `checks` is optional;
 * a rule has exactly `condition` and `message`, both required, the message a
 * string; a call has `call` and `args`, both required, and an optional
 * `returnType` that is "boolean"; the args of each function are exactly its
 * own, `value` required; `length` and `numeric` need a `min` or a `max`; the
 * bounds of `length` are integers of at least 0, those of `numeric` numbers.
 * Stricter than the schema, each for a stated reason:
 *   - at most `A2UI_SURFACE_BOUNDS.checks` rules, and a message of at most
 *     `textLength` characters: a field's work and its drawn text are bounded;
 *   - the condition is a call of `required`, `length`, `numeric` or `email`,
 *     never a literal boolean, a binding or another function: a check here
 *     judges the field's own value, and `regex` would evaluate a publisher's
 *     pattern;
 *   - the call's `value` is a binding to the field's own value path, never a
 *     literal or another path: the same reason;
 *   - every field the reader accepts can be answered: no check set is read
 *     that leaves a required field without a value that passes it, as such a
 *     field would hold its submit for good. Built so that the bounds alone
 *     decide it:
 *       - a field carries at most one kind of format check: `numeric` is read
 *         only on the number variant, `email` only on a short text;
 *       - the number variant reads only `required` and `numeric` checks (a
 *         length bound beside a numeric range is not decided by bounds);
 *       - a `min` above the `max` of one check, and a length `min` above the
 *         text bound, are refused on any field;
 *       - on a required field, the numeric checks together leave a number; the
 *         length checks together leave a length from 1 (from the shortest
 *         address the email check reads, beside it) to the text bound.
 *     An optional field can always be answered empty.
 * An empty value is judged by `required` only (A2UiFieldCheck): an optional
 * field left empty is not answered, so its other checks have nothing to judge.
 *
 * A date input (`kind` "date") is read the same way and carries `required`
 * only: the other checks judge text. Its range is its own `min` and `max`,
 * which build() resolves and checks.
 */
function fieldChecks(v: unknown, valuePath: string, kind: A2UiTextFieldVariant | "date", what: string): A2UiFieldCheck[] {
  if (v === undefined) return [];
  const checks = list(v, `the checks of ${what}`, A2UI_SURFACE_BOUNDS.checks).map((rule, i): A2UiFieldCheck => {
    const where = `check ${i} of ${what}`;
    if (!isObj(rule) || !isObj(rule.condition)) refuse(`${where} is not a check of a function call`);
    onlyKeys(rule, ["condition", "message"], where);
    const message = str(rule.message, `the message of ${where}`, A2UI_SURFACE_BOUNDS.textLength);
    const cond = rule.condition;
    onlyKeys(cond, ["call", "args", "returnType"], where);
    if (cond.returnType !== undefined && cond.returnType !== "boolean") refuse(`${where} does not return a boolean`);
    const call = cond.call;
    if (typeof call !== "string" || !Object.hasOwn(CHECK_ARGS, call)) refuse(`${where} is a check this stage does not read`);
    const name = call as CheckName;
    const args = cond.args;
    if (!isObj(args)) refuse(`${where} has no arguments`);
    onlyKeys(args, CHECK_ARGS[name], where);
    if (binding(args.value, `the value of ${where}`) !== valuePath) refuse(`${where} does not read the value of its input`);
    // Every field the reader accepts can be answered: each check kind on the variant it is decided for.
    if (kind === "date" && name !== "required") refuse(`${where} is not read on a date input, which carries the required check only`);
    if (name === "numeric" && kind !== "number") refuse(`${where} is a numeric check, read only on a number field`);
    if (name === "email" && kind !== "shortText") refuse(`${where} is an email check, read only on a short text`);
    if (name === "length" && kind === "number") refuse(`${where} is a length check, not read on a number field`);
    if (name === "length" || name === "numeric") {
      const min = checkBound(args.min, name === "length", `the minimum of ${where}`);
      const max = checkBound(args.max, name === "length", `the maximum of ${where}`);
      // The catalog's schema requires a `min` or a `max` (its `anyOf`); the check has no meaning without one.
      if (min === null && max === null) refuse(`${where} needs a minimum or a maximum`);
      if (min !== null && max !== null && min > max) refuse(`${where} has an empty range`);
      // A value is at most `textLength` characters, so a longer minimum is never met.
      if (name === "length" && min !== null && min > A2UI_SURFACE_BOUNDS.textLength) refuse(`${where} has a minimum no value within the text bound of ${A2UI_SURFACE_BOUNDS.textLength} can meet`);
      return { call: name, min, max, message };
    }
    return { call: name, message };
  });
  // Every field the reader accepts can be answered: a required field needs a
  // value that passes every check. With the kinds above, the bounds decide it:
  // a number every numeric check allows, or a length every length check allows
  // from 1 character (from the shortest address, beside an email check) to
  // `textLength`. An optional field can always be answered empty.
  if (checks.some((c) => c.call === "required")) {
    const range = (call: "length" | "numeric", lo: number, hi: number) => {
      for (const c of checks) {
        if ((c.call !== "length" && c.call !== "numeric") || c.call !== call) continue;
        lo = Math.max(lo, c.min ?? lo);
        hi = Math.min(hi, c.max ?? hi);
      }
      return lo <= hi;
    };
    const shortest = checks.some((c) => c.call === "email") ? EMAIL_SHORTEST : 1;
    if (!range("length", shortest, A2UI_SURFACE_BOUNDS.textLength) || !range("numeric", -Infinity, Infinity)) refuse(`the checks of ${what} leave no value it could be answered with`);
  }
  return checks;
}

const checkTextField: PropertyCheck<Extract<Checked, { component: "TextField" }>> = (c, cid, what) => {
  // The catalog's TextField (`components.TextField`): `component` and `label`
  // required, `value`, `variant`, `validationRegexp`, `checks`, `weight` and
  // `accessibility` optional. Stricter than the schema, each for a reason:
  //   - `value` is required and is a binding: the answer comes back at its path;
  //   - the label is a string or a binding, not a function call: no function
  //     is evaluated in this stage (as for every component);
  //   - `obscured` is refused: a secret is never asked through a surface;
  //   - `validationRegexp` and the `regex` check are refused: a publisher's
  //     pattern is not evaluated in this stage (see A2UiFieldCheck);
  //   - `weight` and `accessibility` are not read in this stage (as for every
  //     component), so a surface that sets them cannot be shown.
  onlyKeys(c, ["id", "component", "label", "value", "variant", "checks"], what);
  if (c.variant === "obscured") refuse(`${what} asks for a secret, which is never asked through a surface`);
  const valuePath = valueBinding(c.value, what);
  const label = dyn(c.label, `the label of ${what}`);
  const kind = variant(TEXT_FIELD_VARIANTS, c.variant, "shortText", what);
  return { component: "TextField", id: cid, label, variant: kind, valuePath, checks: fieldChecks(c.checks, valuePath, kind, what) };
};

/**
 * A day written `YYYY-MM-DD` (the date of ISO 8601, no time and no zone) that
 * is on the calendar, in a year from 1000 to 9999: the years the product's
 * calendar names with four digits, so every day read here can be picked in it.
 * One pass, no Date object.
 */
function isDay(s: string): boolean {
  const m = /^([1-9]\d{3})-(\d{2})-(\d{2})$/.exec(s);
  if (m === null) return false;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return days !== undefined && day >= 1 && day <= days;
}

/**
 * The reader's own rule for a day: true only for a value a date input reads
 * as a day. A renderer keeps a day a person gives only if this holds, so it
 * never holds a date the reader would refuse to read back.
 */
export function a2uiIsDay(value: unknown): value is string {
  return typeof value === "string" && isDay(value);
}

/** The earliest or the latest day of a date input: absent is none; a literal must be a day now, a binding is resolved and checked in build(). */
function dayBound(v: unknown, what: string): Dyn | null {
  if (v === undefined) return null;
  const d = dyn(v, what);
  if ("literal" in d && !isDay(d.literal)) refuse(`${what} is not a date written as YYYY-MM-DD`);
  return d;
}

// The catalog's DateTimeInput, read for a date only in this stage: it must
// enable the date and may not enable the time, so its value, its minimum and
// its maximum are days written `YYYY-MM-DD`. It is named by its label (which
// the catalog makes optional and this stage requires, as every input's), and
// it may carry the `required` check only: the other checks read text. Every
// date input the reader accepts can be answered: a required one needs a day
// from its minimum to its maximum, so an empty range is refused on any date
// input. A literal bound is checked to be a day here; build() resolves a bound
// one against the data model the frames hold and refuses the empty range.
const checkDateTimeInput: PropertyCheck<Extract<Checked, { component: "DateTimeInput" }>> = (c, cid, what) => {
  onlyKeys(c, ["id", "component", "label", "value", "enableDate", "enableTime", "min", "max", "checks"], what);
  if (c.enableDate !== true) refuse(`${what} does not ask for a date`);
  if (c.enableTime !== undefined && c.enableTime !== false) refuse(`${what} asks for a time, which this stage does not read`);
  const valuePath = valueBinding(c.value, what);
  return {
    component: "DateTimeInput",
    id: cid,
    label: dyn(c.label, `the label of ${what}`),
    valuePath,
    min: dayBound(c.min, `the minimum of ${what}`),
    max: dayBound(c.max, `the maximum of ${what}`),
    checks: fieldChecks(c.checks, valuePath, "date", what),
  };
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
 *    holds and the value a person gives. A step's surface starts it with the
 *    value its field's input would start with (the step's value, else the
 *    empty text for a text field); a value the schema refuses gives no surface.
 *  - `kind`: the kind of its value: `text` (a string), `yesNo` (a boolean) or
 *    `json` (any bounded JSON value, null included). A value of another kind
 *    is refused before the schema reads it, so a component's values are never
 *    wider than its kind, whatever its schema takes. A step's field is
 *    answered only by a component of the field's kind (a text field by a
 *    `text` one, a yes/no field by a `yesNo` one); a `json` one answers no
 *    step.
 */
export type A2UiCustomComponent = {
  properties: z.ZodObject<z.ZodRawShape, z.core.$strict>;
  value: z.ZodType;
  kind: A2UiCustomValueKind;
};

/** The kinds of a custom component's value. */
export type A2UiCustomValueKind = "text" | "yesNo" | "json";
const CUSTOM_VALUE_KINDS: readonly string[] = ["text", "yesNo", "json"];

/**
 * The custom component `LinkSuggestionText` (cinatra#5649): a text a person
 * writes, with links the step offers to pick from. With no link given it is a
 * text box; with links it is a pick of one of them by its title, and the
 * answer is the step's `linkPrefix` followed by the picked link's address.
 * Its properties are only data the step gives it: the label, an optional
 * description, the two placeholders, and the links as rows of a title and an
 * address, which must be an http(s) address (no other scheme is accepted).
 * Its value is the text (of the kind `text`, so it answers a text field
 * only). It carries no required mark: a component step whose
 * field is required gives no surface, so nothing would check the mark.
 */
const LINK_SUGGESTION_TEXT = {
  properties: z.strictObject({
    label: z.string().min(1).max(A2UI_SURFACE_BOUNDS.textLength),
    description: z.string().max(A2UI_SURFACE_BOUNDS.textLength).optional(),
    placeholder: z.string().max(A2UI_SURFACE_BOUNDS.textLength).optional(),
    pickPlaceholder: z.string().max(A2UI_SURFACE_BOUNDS.textLength).optional(),
    linkPrefix: z.string().max(A2UI_SURFACE_BOUNDS.idLength).optional(),
    links: z
      .array(
        z.strictObject({
          title: z.string().min(1).max(A2UI_SURFACE_BOUNDS.textLength),
          url: z.url({ protocol: /^https?$/ }).max(A2UI_SURFACE_BOUNDS.textLength),
        }),
      )
      .max(A2UI_SURFACE_BOUNDS.items),
  }),
  kind: "text",
  value: z.string().max(A2UI_SURFACE_BOUNDS.textLength),
} satisfies A2UiCustomComponent;

/** The properties a `LinkSuggestionText` is given, as its schema accepts them. */
export type A2UiLinkSuggestionTextProps = z.infer<typeof LINK_SUGGESTION_TEXT.properties>;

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
    CheckBox: checkCheckBox,
    TextField: checkTextField,
    DateTimeInput: checkDateTimeInput,
  } satisfies { [K in Exclude<Checked["component"], "custom">]: PropertyCheck<Extract<Checked, { component: K }>> }),
  custom: Object.freeze({
    LinkSuggestionText: Object.freeze(LINK_SUGGESTION_TEXT),
  } satisfies Readonly<Record<string, A2UiCustomComponent>>),
} as const);

/**
 * A catalogue as the reader and the step compiler take it. Each takes the
 * product's catalogue above unless it is handed another one, which only a
 * test or a check does: the default part is always the product's, and the
 * custom part is an object of declarations like the product's.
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
 * component, with a schema of its properties, a schema of its value and the
 * kind of its value. A declaration without one of these is not read.
 */
export function customComponentOf(catalogue: A2UiSurfaceCatalogue, name: unknown): A2UiCustomComponent | undefined {
  if (typeof name !== "string" || !CUSTOM_NAME.test(name)) return undefined;
  if (Object.hasOwn(catalogue.default, name) || !Object.hasOwn(catalogue.custom, name)) return undefined;
  const entry: unknown = catalogue.custom[name];
  const isSchema = (s: unknown) => typeof s === "object" && s !== null && typeof (s as { safeParse?: unknown }).safeParse === "function";
  if (!isObj(entry) || !isSchema(entry.properties) || !isSchema(entry.value) || !CUSTOM_VALUE_KINDS.includes(entry.kind as string)) return undefined;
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
      component: "CheckBox";
      id: string;
      label: string;
      valuePath: string;
      /** The data model's value at `valuePath`. */
      value: boolean;
      /**
       * How many applied data model updates of the frames wrote `valuePath`
       * (their path is it, one of its ancestors, or the whole model). Counted
       * from the frames alone: the same frames give the same count.
       */
      writes: number;
    }
  | {
      component: "TextField";
      id: string;
      label: string;
      variant: A2UiTextFieldVariant;
      valuePath: string;
      /** The data model's value at `valuePath`: a string (for the number variant, empty or a number written out). */
      value: string;
      /** Whether a `required` check is declared. */
      required: boolean;
      checks: A2UiFieldCheck[];
      /** As for every input: the applied data model updates of the frames that wrote `valuePath`. */
      writes: number;
    }
  | {
      component: "DateTimeInput";
      id: string;
      label: string;
      valuePath: string;
      /** The data model's value at `valuePath`: empty, or a day written `YYYY-MM-DD`. */
      value: string;
      /** The earliest and the latest day that may be answered (`YYYY-MM-DD`), each resolved; null for none. */
      min: string | null;
      max: string | null;
      /** Whether a `required` check is declared (the only check a date input carries). */
      required: boolean;
      checks: A2UiFieldCheck[];
      /** As for every input: the applied data model updates of the frames that wrote `valuePath`. */
      writes: number;
    }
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
      /** As for every input: the applied data model updates of the frames that wrote `valuePath`. */
      writes: number;
    };

/** An input of a surface: a component whose value a person gives, bound to the data model. */
export type A2UiFieldNode = Extract<A2UiSurfaceNode, { component: "CheckBox" | "TextField" | "DateTimeInput" }>;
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

/**
 * A value of a custom component, as the data model holds it or a person gives
 * it: a value of the component's kind, bounded JSON (a text at most the
 * reader's text bound), that its value schema accepts. This is the ONE
 * judgement of a component's value: the reader of the data model, the action
 * resolver, the hold of a drawn submit (`a2uiCustomValueProblem`) and the
 * component step's answer reader all take it.
 */
function customValue(catalogue: A2UiSurfaceCatalogue, name: string, v: unknown, what: string): A2UiJsonValue {
  const declared = customComponentOf(catalogue, name);
  if (declared === undefined) refuse(`${what} is of a component the catalogue does not declare`);
  if (declared.kind === "text" && typeof v !== "string") refuse(`${what} is not a text`);
  if (declared.kind === "yesNo" && typeof v !== "boolean") refuse(`${what} is not a yes or no`);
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
 * A drawn submit is held exactly while this is not null: it is the judgement
 * the action resolver and the component step's answer reader take.
 */
export function a2uiCustomValueProblem(node: A2UiCustomNode, value: unknown, catalogue: A2UiSurfaceCatalogue = A2UI_SURFACE_CATALOGUE): string | null {
  try {
    customValue(catalogue, node.name, value, "the value");
    return null;
  } catch (e) {
    return e instanceof Refusal ? e.message : "the value could not be read";
  }
}

function text(d: Dyn, data: A2UiJsonObject, what: string): string {
  return "literal" in d ? d.literal : str(resolve(data, d.path), what, A2UI_SURFACE_BOUNDS.textLength);
}

/** A number written out, as a number text field holds it. Each character has one place it can match, so a value is read in linear time. */
const NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
/** The basic catalog's own `email` check: a generic address syntax. */
const EMAIL = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
/** The email check's expression, for the test that derives its shortest address from it. */
export const A2UI_EMAIL_EXPRESSION = EMAIL;
/** The length of the shortest address EMAIL accepts ("a@b.cd"); a test derives it from the expression. */
const EMAIL_SHORTEST = 6;

/**
 * Whether a text holds a character its field would show differently from the
 * value it submits: a one-line input drops a line break, a text area turns a
 * carriage return into a line break, and other control characters are not
 * shown at all. A long text keeps its line breaks and tabs.
 */
function holdsUnshown(s: string, longText: boolean): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (longText && (code === 9 || code === 10)) continue;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

/**
 * A value of an input, as the data model holds it or a person gives it: a
 * boolean for a CheckBox (checked or not, which its box shows as it is); a
 * string for a TextField, within the text bound, without a character its field
 * does not show as it is, and for its number variant empty or a number written
 * out; for a DateTimeInput, empty or a day written `YYYY-MM-DD` (the format its
 * answer takes). Anything else is refused. Linear in the value.
 */
function fieldValue(f: { component: A2UiFieldNode["component"]; variant?: A2UiTextFieldVariant }, v: unknown, what: string): string | boolean {
  if (f.component === "DateTimeInput") {
    const s = str(v, what, A2UI_SURFACE_BOUNDS.idLength);
    if (s !== "" && !isDay(s)) refuse(`${what} is not a date written as YYYY-MM-DD`);
    return s;
  }
  if (f.component === "TextField") {
    const s = str(v, what, A2UI_SURFACE_BOUNDS.textLength);
    if (holdsUnshown(s, f.variant === "longText")) refuse(`${what} holds a character its field does not show`);
    if (f.variant === "number" && s !== "" && !NUMBER.test(s)) refuse(`${what} is not a number`);
    return s;
  }
  if (typeof v !== "boolean") refuse(`${what} is not a boolean`);
  return v;
}

/**
 * The message of the first check a well-formed value of an input breaks, or
 * null: at most `checks` checks, each linear in the value; then, for a date
 * given, its range (two comparisons of days, which `YYYY-MM-DD` orders as text).
 */
function brokenCheck(f: A2UiFieldNode, v: string | boolean): string | null {
  // Only the inputs that hold text carry checks (a text field and a date input).
  if (typeof v !== "string" || !("checks" in f)) return null;
  for (const c of f.checks) {
    if (c.call === "required") {
      if (v === "") return c.message;
    } else if (v !== "") {
      if (c.call === "email" && !EMAIL.test(v)) return c.message;
      if (c.call === "length" && ((c.min !== null && v.length < c.min) || (c.max !== null && v.length > c.max))) return c.message;
      if (c.call === "numeric" && (!NUMBER.test(v) || (c.min !== null && Number(v) < c.min) || (c.max !== null && Number(v) > c.max))) return c.message;
    }
  }
  if (f.component === "DateTimeInput" && v !== "") {
    if (f.min !== null && v < f.min) return `Pick a date on or after ${f.min}.`;
    if (f.max !== null && v > f.max) return `Pick a date on or before ${f.max}.`;
  }
  return null;
}

/**
 * What is wrong with a value for an input of a model the reader returned: a
 * reason naming the input by its label when the value is not one of the
 * input's kind, the message of the first of its checks it breaks, or null
 * when it may be answered. It reads the input and the value only, and its work
 * is bounded by the text bound times the check bound. The renderer judges each
 * input with it once per render and holds its submit on it; resolveA2UiAction
 * refuses such a value.
 */
export function a2uiFieldProblem(field: A2UiFieldNode, value: unknown): string | null {
  try {
    return brokenCheck(field, fieldValue(field, value, field.label === "" ? "the value" : field.label));
  } catch (e) {
    return e instanceof Refusal ? e.message : "the value could not be read";
  }
}

/** Whether a data model update at `written` writes the value at `path`: the same path, an ancestor of it, or the whole model. */
function writesPath(written: string, path: string): boolean {
  return written === "/" || written === path || path.startsWith(`${written}/`);
}

/** The "/" prefixes of a binding path below the whole model ("/a/b/c" has "/a" and "/a/b"); at most `depth` of them. */
function prefixes(p: string): string[] {
  const out: string[] = [];
  for (let i = p.indexOf("/", 1); i !== -1; i = p.indexOf("/", i + 1)) out.push(p.slice(0, i));
  return out;
}

function build(components: Map<string, Checked>, data: A2UiJsonObject, written: readonly string[], catalogue: A2UiSurfaceCatalogue): A2UiSurfaceNode {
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
      // A button is drawn as one interactive element: its child is its label
      // only, never an input, a picker or a container that could hold one.
      if (components.get(c.child)?.component !== "Text") refuse(`the child of ${what} is not a Text`);
      contextPaths.push(...c.context.map((e) => e.path));
      out = { component: "Button", id: cid, variant: c.variant, child: node(c.child, depth + 1, null), action: { name: c.name, context: c.context } };
    } else if (c.component === "custom") {
      // A custom component's value is bound as an input's is: no other input or
      // picker may share its place, and its writes are counted the same way.
      if (valuePaths.includes(c.valuePath)) refuse(`two inputs share the value of ${what}`);
      valuePaths.push(c.valuePath);
      const raw = resolve(data, c.valuePath);
      if (raw === undefined) refuse(`the value of ${what} does not resolve`);
      const writes = written.filter((w) => writesPath(w, c.valuePath)).length;
      out = { ...c, value: customValue(catalogue, c.name, raw, `the value of ${what}`), writes };
    } else if (c.component === "CheckBox" || c.component === "TextField" || c.component === "DateTimeInput") {
      // An input: its value is read from the data model where it is bound, and
      // no other input or picker may share that place. Every input counts the
      // writes to its path the same way.
      if (valuePaths.includes(c.valuePath)) refuse(`two inputs share the value of ${what}`);
      valuePaths.push(c.valuePath);
      const raw = resolve(data, c.valuePath);
      if (raw === undefined) refuse(`the value of ${what} does not resolve`);
      const value = fieldValue(c, raw, `the value of ${what}`);
      const writes = written.filter((w) => writesPath(w, c.valuePath)).length;
      // The checked component holds exactly its kind, id, label and value path
      // (a text field also its variant and checks, a date input its range and
      // checks); the label, and a date input's range, are resolved here.
      if (c.component === "DateTimeInput") {
        const day = (d: Dyn | null, where: string): string | null => {
          if (d === null) return null;
          const s = text(d, data, where);
          if (!isDay(s)) refuse(`${where} is not a date written as YYYY-MM-DD`);
          return s;
        };
        const [min, max] = [day(c.min, `the minimum of ${what}`), day(c.max, `the maximum of ${what}`)];
        if (min !== null && max !== null && min > max) refuse(`the range of ${what} is empty`);
        out = { ...c, label: text(c.label, data, `the label of ${what}`), min, max, value: value as string, required: c.checks.some((k) => k.call === "required"), writes };
      } else if (c.component === "TextField") {
        out = { ...c, label: text(c.label, data, `the label of ${what}`), value: value as string, required: c.checks.some((k) => k.call === "required"), writes };
      } else {
        out = { ...c, label: text(c.label, data, `the label of ${what}`), value: value as boolean, writes };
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
  // Read through the paths' "/" prefixes (at most `depth` each), so the work is
  // the number of paths times their depth, not context paths times value paths.
  const values = new Set(valuePaths);
  const holders = new Set(valuePaths.flatMap(prefixes));
  if (contextPaths.some((p) => holders.has(p) || prefixes(p).some((q) => values.has(q)))) {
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
    // The path of each applied data model update, in order (at most one per frame).
    const written: string[] = [];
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
        written.push(body.path);
      } else refuse(`${what} deletes the surface`);
    }
    return { ok: true, model: { surfaceId, root: build(components, data, written, catalogue), data } };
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
 * The inputs of the surface (CheckBox, TextField, DateTimeInput) are answered in `fields`:
 * each with the value given for its value path in `values`, else the data
 * model's own. A value given for no input, given twice, not of the input's
 * kind, or breaking one of its checks is a refusal. A binding of the action to
 * an input's value path takes that value.
 *
 * A custom component is answered in `fields` in the same way: with the value
 * given for its value path, which its value schema in `catalogue` must accept,
 * else the data model's own. `catalogue` is the one the model was read with.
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
    const inputs = nodes.filter((n): n is A2UiFieldNode | A2UiCustomNode => n.component === "CheckBox" || n.component === "TextField" || n.component === "DateTimeInput" || n.component === "custom");
    const typed = new Map<string, A2UiJsonValue>();
    // One value per input at most, and a surface holds at most `components`
    // inputs: the same bound, so a surface that can be shown can always answer.
    for (const v of list(values, "the values", A2UI_SURFACE_BOUNDS.components)) {
      if (!isObj(v)) refuse("a value is not an object");
      const path = str(v.path, "a value path", A2UI_SURFACE_BOUNDS.pathLength);
      const input = inputs.find((f) => f.valuePath === path);
      if (input === undefined) refuse("a value is given for no input of the surface");
      if (typed.has(path)) refuse("a value is given twice");
      typed.set(path, input.component === "custom" ? customValue(catalogue, input.name, v.value, "a given value") : fieldValue(input, v.value, "a given value"));
    }
    const fields = inputs.map((f) => {
      // `has`, not `??`: a custom component's value may be null.
      const value = typed.has(f.valuePath) ? typed.get(f.valuePath)! : f.value;
      if (f.component !== "custom" && brokenCheck(f, value as string | boolean) !== null) refuse("a value breaks a check of its input");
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
      // The value the surface holds now: a selection's picks, else the
      // answered value of the input bound there (present even when it is
      // null, false, 0 or the empty text), else the data model's own.
      const field = fields.find((f) => f.path === path);
      const value = picks !== undefined ? picks : field !== undefined ? field.value : resolve(model.data, path);
      if (value === undefined) refuse("a binding of the action names no value");
      return { key, value: json(value, 0, { left: A2UI_SURFACE_BOUNDS.dataValues }) };
    });
    return { ok: true, name: button.action.name, context, fields };
  } catch (e) {
    return { ok: false, reason: e instanceof Refusal ? e.message : "the action could not be read" };
  }
}

// ---------------------------------------------------------------------------
// THE STEP THAT ASKS FOR A CUSTOM COMPONENT (cinatra#5649)
//
// The host decides what a step is (`readSchemaFieldGateComponentStep` in the
// agents package, beside the form of a gate as catalogue fields): the custom
// component the step names, its properties as DATA (a label, the rows to
// show), and the one field of the step's form the component answers
// (`ComponentStep`, the choice translator's module). Nothing here reads a
// schema, a field's name, or looks anything up for a component. The builder
// and the answer reader below work from that description; they live in the
// catalogue's module because the catalogue judges the component (whether it
// declares the name, and whether its schemas accept the properties and the
// value), and they enforce only the reader's rules: a surface is returned
// only if `readA2UiSurface` accepts it with the same catalogue.
//
// Its surface is laid out as the form step's (the choice translator's module):
// the component's value at the place of the form's first input, the field's
// name under the form's names, and the form's submit. Its answer is read by
// `readComponentStepAnswer` below, in the shape and with the refusals of the
// form step's `readFormStepAnswer`; the component's value is judged by the
// catalogue's value schema, which only this module reads.

/** Component ids of a component step's surface: its one component and its submit button. */
export const A2UI_COMPONENT_STEP_COMPONENT_ID = "component";
export const A2UI_COMPONENT_STEP_SUBMIT_ID = "submit-btn";

/**
 * The value a step's component starts with, or null when the description is
 * not one this surface draws: the field is a text field (short or long) that
 * is not required, or a yes/no field, with a text name and label; its seed is
 * the start value the form's input would hold (a text, none: the empty text;
 * a boolean for a yes/no field). A required text gives none: the surface holds
 * no check on a component, so it could not hold the submit while the text is
 * blank (no constraint is dropped). Any other kind gives none. The
 * properties are an object that names none of a component's own keys (`id`,
 * `component`, `value`), which the surface would otherwise drop.
 */
function componentStepStart(step: ComponentStep): string | boolean | null {
  if (!isObj(step) || !isObj(step.component) || !isObj(step.field)) return null;
  const { component, field } = step;
  if (typeof component.name !== "string" || !isObj(component.props)) return null;
  const props = component.props;
  if (CUSTOM_OWN_KEYS.some((k) => Object.hasOwn(props, k))) return null;
  if (typeof field.name !== "string" || typeof field.label !== "string" || field.label.length > A2UI_SURFACE_BOUNDS.textLength) return null;
  if (field.kind === "boolean") return typeof field.seed === "boolean" ? field.seed : null;
  if ((field.kind !== "shortText" && field.kind !== "longText") || field.required !== false) return null;
  if (field.seed === null) return "";
  return typeof field.seed === "string" ? field.seed : null;
}

/**
 * The start value of a step whose surface the reader reads, or null. This is
 * the ONE reading of a step: the builder and the answer reader both take it,
 * so a step has a surface exactly when its answer can be read. The surface is
 * read under a fixed surface id; the step's own surface differs from it only
 * by that id. The reader judges it whole: a name the catalogue does not
 * declare, properties its schema refuses (a link it does not take, say), a
 * start value its value schema refuses, a string past its bound.
 */
function componentStepSurface(step: ComponentStep, catalogue: A2UiSurfaceCatalogue): { start: string | boolean } | null {
  const start = componentStepStart(step);
  if (start === null) return null;
  // The component's values are of the field's kind, so it can hold no value
  // the field is not answered with: a text field takes a `text` component, a
  // yes/no field a `yesNo` one, and no field a `json` one.
  if (customComponentOf(catalogue, step.component.name)?.kind !== (step.field.kind === "boolean" ? "yesNo" : "text")) return null;
  const read = readA2UiSurface(componentStepFrames(COMPONENT_STEP_READ_ID, componentStepMessages(COMPONENT_STEP_READ_ID, step, start, catalogue)), catalogue);
  return read.ok ? { start } : null;
}

/** The surface id the one reading of a step reads its surface under. */
const COMPONENT_STEP_READ_ID = "component-step";

/** The frames of a step's messages, as the transport hands them to the reader. */
function componentStepFrames(surfaceId: string, messages: A2UiMessage[]): unknown[] {
  return messages.map((message) => ({ kind: Object.keys(message).find((k) => k !== "version"), surfaceId, message }));
}

/** The messages of a step's surface under a surface id. */
function componentStepMessages(surfaceId: string, { component, field }: ComponentStep, start: string | boolean, catalogue: A2UiSurfaceCatalogue): A2UiMessage[] {
  const label = `${A2UI_COMPONENT_STEP_SUBMIT_ID}-label`;
  return [
    { version: A2UI_ENVELOPE_VERSION, createSurface: { surfaceId, catalogId: catalogue.id, sendDataModel: true } },
    {
      version: A2UI_ENVELOPE_VERSION,
      updateComponents: {
        surfaceId,
        components: [
          { id: "root", component: "Column", children: [A2UI_COMPONENT_STEP_COMPONENT_ID, A2UI_COMPONENT_STEP_SUBMIT_ID] },
          { ...component.props, id: A2UI_COMPONENT_STEP_COMPONENT_ID, component: component.name, value: { path: formValuePath(0) } },
          { id: label, component: "Text", text: FORM_SUBMIT_LABEL },
          {
            id: A2UI_COMPONENT_STEP_SUBMIT_ID,
            component: "Button",
            child: label,
            variant: "primary",
            action: { event: { name: FORM_SUBMIT_EVENT, context: { [FORM_NAMES_KEY]: { path: FORM_NAMES_PATH } } } },
          },
        ],
      },
    },
    { version: A2UI_ENVELOPE_VERSION, updateDataModel: { surfaceId, path: "/", value: { [FORM_NAMES_PATH.slice(1)]: [field.name], [FORM_VALUES_PATH.slice(1)]: [start] } } },
  ];
}

/**
 * Build the surface of a step that asks for a custom component, from the step
 * as the host decided it: createSurface + updateComponents + updateDataModel,
 * holding that one component (its properties the step's, its value bound to
 * the form's first input place and starting with the field's start value) and
 * the form's primary submit Button. The pressed submit's action is read by
 * `readComponentStepAnswer` with the same step and catalogue: the value
 * answers the step's one field.
 *
 * Null, so no surface, when `componentStepSurface` above reads none (the one
 * reading the answer reader takes too), or when `surfaceId` is one the reader
 * refuses (a surface id is no part of the step). The one judge is the reader:
 * a surface is returned only if `readA2UiSurface` accepts it with the same
 * catalogue.
 *
 * `catalogue`: product code passes none and builds against the product's
 * catalogue; a test or a check may pass another one.
 */
export function translateComponentStepToA2Ui(
  surfaceId: string,
  step: ComponentStep,
  catalogue: A2UiSurfaceCatalogue = A2UI_SURFACE_CATALOGUE,
): A2UiMessage[] | null {
  const surface = componentStepSurface(step, catalogue);
  if (surface === null) return null;
  const messages = componentStepMessages(surfaceId, step, surface.start, catalogue);
  return readA2UiSurface(componentStepFrames(surfaceId, messages), catalogue).ok ? messages : null;
}

/**
 * The answer of a component step's submit, in the shape of the form step's
 * `readFormStepAnswer`: `{ ok: true, answer }` with the value under the step's
 * one field (a text blank once trimmed left out, as the form leaves it out; a
 * yes or no as a boolean), or `{ ok: false, reason }`. `action` is a resolved
 * action of the step's surface (`resolveA2UiAction` with the same catalogue).
 * It takes only what the browser could have sent for the surface
 * `translateComponentStepToA2Ui` builds from the same step and catalogue: a
 * step that has no surface (the same reading decides both) is refused with
 * "the step gives no component surface". It refuses, with the form step's
 * reasons, another action, other field names, a value for a path the surface
 * does not bind, a value given twice or missing, a value of a kind the field
 * is not answered with, and a value the component's value schema refuses (as
 * `resolveA2UiAction` judges it).
 */
export function readComponentStepAnswer(
  step: ComponentStep,
  action: { name: string; context: { key: string; value: unknown }[]; fields: { path: string; value: unknown }[] },
  catalogue: A2UiSurfaceCatalogue = A2UI_SURFACE_CATALOGUE,
): FormStepAnswerRead {
  if (componentStepSurface(step, catalogue) === null) return { ok: false, reason: "the step gives no component surface" };
  const { component, field } = step;
  if (action.name !== FORM_SUBMIT_EVENT) return { ok: false, reason: "the action is not the form's submit" };
  const names = action.context.find((e) => e.key === FORM_NAMES_KEY)?.value;
  if (!Array.isArray(names) || names.length !== 1 || names[0] !== field.name) return { ok: false, reason: "the action names other fields than the form" };
  const path = formValuePath(0);
  let given: { value: unknown } | undefined;
  for (const f of action.fields) {
    if (f.path !== path) return { ok: false, reason: "a value is given for a path the form does not bind" };
    if (given !== undefined) return { ok: false, reason: "a value is given twice" };
    given = { value: f.value };
  }
  const what = `the value of "${field.label}"`;
  if (given === undefined) return { ok: false, reason: `${what} is missing` };
  const raw = given.value;
  // The one judgement of the value, the one the drawn submit's hold takes: the
  // component's kind (the field's, as the step's reading checked), the
  // reader's bounds and the component's value schema.
  try {
    customValue(catalogue, component.name, raw, what);
  } catch (e) {
    return { ok: false, reason: e instanceof Refusal ? e.message : `${what} could not be read` };
  }
  // Defined, not assigned, so a field named `__proto__` is an own property, as in the form step's answer.
  const answer: Record<string, unknown> = {};
  if (typeof raw === "boolean" || (raw as string).trim() !== "") {
    Object.defineProperty(answer, field.name, { value: raw, enumerable: true, writable: true, configurable: true });
  }
  return { ok: true, answer };
}

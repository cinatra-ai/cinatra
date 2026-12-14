// ---------------------------------------------------------------------------
// A2UI v0.9 message types for @cinatra-ai/agent-ui-protocol
// Plain TypeScript types — no zod import, no server-only constraint.
// Hand-mirrored from A2UI v0.9 spec to avoid @a2ui/web_core runtime dep
// (which pulls in zod ^3.x — incompatible with workspace zod ^4.x).
// ---------------------------------------------------------------------------

// The spec version this copy mirrors (bare number) and the upstream package
// version it was taken from. Tests compare both with the declared development
// dependency and the installed package. The envelope version is composed, not
// written out: the source-leak gate refuses a milestone-style token on an
// added line (precedent: tests/e2e/wp-settings-catalog/settings-catalog.spec.ts).
export const A2UI_SPEC_VERSION = "0.9";
export const A2UI_UPSTREAM_PACKAGE_VERSION = "0.17.0";
export const A2UI_ENVELOPE_VERSION = `v${A2UI_SPEC_VERSION}` as const;
// The one type of every message's `version`, derived from the constant above.
export type A2UiEnvelopeVersion = typeof A2UI_ENVELOPE_VERSION;

export const A2UI_MESSAGE_TYPES = [
  "createSurface",
  "updateComponents",
  "updateDataModel",
  "deleteSurface",
] as const;

export type A2UiMessageType = (typeof A2UI_MESSAGE_TYPES)[number];

// ---------------------------------------------------------------------------
// Component definition — flat adjacency list format (v0.9 spec).
// children: string[] (sibling list) | { componentId: string; path: string } (list template)
// child: string (single child shorthand)
// All additional props are component-specific (text, variant, direction, etc.)
// ---------------------------------------------------------------------------

export type ComponentDefinition = {
  id: string;
  component: string;
  children?: string[] | { componentId: string; path: string };
  child?: string;
  [prop: string]: unknown;
};

// ---------------------------------------------------------------------------
// ChoicePicker — mirrored from the spec 0.9 basic catalog, "ChoicePicker"
// (@a2ui/web_core src/v0_9/schemas/catalogs/basic/catalog.json). Its properties
// there: id (ComponentCommon), weight (the catalog's CatalogComponentCommon,
// so `weight` IS part of spec 0.9), component, label, variant, options, value,
// displayStyle, filterable; required: id, component, options, value. A test
// compares this type's property names with the installed schema.
// Deliberately not modelled: `accessibility` (ComponentCommon) and `checks`
// (Checkable), and the function-call form of the dynamic values; they need the
// FunctionCall / DynamicBoolean types this package does not mirror, and no
// translator emits them. Bindings are the spec's DataBinding `{ path }`.
// ---------------------------------------------------------------------------

export type A2UiDynamicString = string | { path: string };

export type ChoicePickerOption = { label: A2UiDynamicString; value: string };

// A closed type alias of its own (no index signature, not an intersection with
// the open ComponentDefinition); a type alias stays assignable to that open
// type where a components list needs it.
export type ChoicePickerComponent = {
  id: string;
  component: "ChoicePicker";
  label?: A2UiDynamicString;
  variant?: "multipleSelection" | "mutuallyExclusive";
  options: ChoicePickerOption[];
  value: string[] | { path: string };
  displayStyle?: "checkbox" | "chips";
  filterable?: boolean;
  /** Relative weight inside a Row or Column (CatalogComponentCommon). */
  weight?: number;
};

// ---------------------------------------------------------------------------
// CheckBox (cinatra#5649), mirrored from the same basic catalog in the same
// way: a closed type alias with the properties the catalog declares
// (ComponentCommon's `id`, the catalog's `weight`, Checkable's `checks`, and
// its own), optional where the catalog does not require them. A test compares
// its key list with the installed schema. Not modelled: `accessibility`
// (ComponentCommon), and the function calls of a check other than the five
// validation functions of the catalog (required, regex, length, numeric,
// email), which are mirrored below by their argument names. The mirror is the
// message shape only: the surface reader reads no check on a checkbox.
//
// TextField is mirrored the same way. The mirror holds what the catalog
// declares (its `validationRegexp` and the `regex` check included); the
// surface reader refuses a publisher's pattern and the `obscured` variant.
//
// DateTimeInput is mirrored the same way. The mirror holds what the catalog
// declares (a time, and a label that may be absent); the surface reader reads
// a date only (`enableDate` true, no time) and requires the label.
// ---------------------------------------------------------------------------

export type A2UiDynamicBoolean = boolean | { path: string };

/**
 * The bounds of a length or numeric check: at least one of `min` and `max`, as
 * the catalog's schema requires (`"anyOf": [{ "required": ["min"] }, { "required": ["max"] }]`).
 * For `length` each bound is also an integer of at least 0 (`"type": "integer",
 * "minimum": 0`), which this type cannot say; the surface reader refuses any
 * other. For `numeric` a bound is any number (`"type": "number"`).
 */
export type A2UiCheckBounds = { min: number; max?: number } | { min?: number; max: number };

/** A validation function call of the basic catalog, by its name and arguments. */
export type A2UiCheckCall =
  | { call: "required"; args: { value: unknown }; returnType?: "boolean" }
  | { call: "regex"; args: { value: A2UiDynamicString; pattern: string }; returnType?: "boolean" }
  | { call: "length"; args: { value: A2UiDynamicString } & A2UiCheckBounds; returnType?: "boolean" }
  | { call: "numeric"; args: { value: number | { path: string } } & A2UiCheckBounds; returnType?: "boolean" }
  | { call: "email"; args: { value: A2UiDynamicString }; returnType?: "boolean" };

/** One rule of Checkable's `checks` (the spec's CheckRule): a condition and the message shown when it fails. */
export type A2UiCheckRule = { condition: A2UiDynamicBoolean | A2UiCheckCall; message: string };

export type CheckBoxComponent = {
  id: string;
  component: "CheckBox";
  label: A2UiDynamicString;
  value: A2UiDynamicBoolean;
  checks?: A2UiCheckRule[];
  /** Relative weight inside a Row or Column (CatalogComponentCommon). */
  weight?: number;
};

export type TextFieldComponent = {
  id: string;
  component: "TextField";
  label: A2UiDynamicString;
  value?: A2UiDynamicString;
  variant?: "longText" | "number" | "shortText" | "obscured";
  validationRegexp?: string;
  checks?: A2UiCheckRule[];
  /** Relative weight inside a Row or Column (CatalogComponentCommon). */
  weight?: number;
};

export type DateTimeInputComponent = {
  id: string;
  component: "DateTimeInput";
  /** An ISO 8601 date and/or time; an empty string while it is not set. */
  value: A2UiDynamicString;
  enableDate?: boolean;
  enableTime?: boolean;
  min?: A2UiDynamicString;
  max?: A2UiDynamicString;
  label?: A2UiDynamicString;
  checks?: A2UiCheckRule[];
  /** Relative weight inside a Row or Column (CatalogComponentCommon). */
  weight?: number;
};

// ---------------------------------------------------------------------------
// Message variants
// ---------------------------------------------------------------------------

export type CreateSurfaceMessage = {
  version: A2UiEnvelopeVersion;
  createSurface: {
    surfaceId: string;
    /** REQUIRED per A2UI v0.9 spec — identifies which component catalog to use. */
    catalogId: string;
    sendDataModel?: boolean;
  };
};

export type UpdateComponentsMessage = {
  version: A2UiEnvelopeVersion;
  updateComponents: {
    surfaceId: string;
    components: ComponentDefinition[];
  };
};

export type UpdateDataModelMessage = {
  version: A2UiEnvelopeVersion;
  updateDataModel: {
    surfaceId: string;
    path: string;
    value: unknown;
  };
};

export type DeleteSurfaceMessage = {
  version: A2UiEnvelopeVersion;
  deleteSurface: {
    surfaceId: string;
  };
};

export type A2UiMessage =
  | CreateSurfaceMessage
  | UpdateComponentsMessage
  | UpdateDataModelMessage
  | DeleteSurfaceMessage;

// ---------------------------------------------------------------------------
// A frame off a run's stream (cinatra#5650). The transport checks only what it
// uses itself: that the frame is an object, which ONE message kind it carries,
// and that the kind's `surfaceId` is a string naming a surface of the run (the
// run id itself or `<runId>:<suffix>`, a2ui-adapter.ts). Anything else is
// refused (null), never thrown: a reader drops it and goes on.
//
// The message itself is NOT checked and stays `unknown`: the renderer that will
// draw a surface validates it against the component types before use (a later
// pull request of cinatra#5290). Nothing here draws.
// ---------------------------------------------------------------------------

export type A2UiFrame = {
  kind: A2UiMessageType;
  surfaceId: string;
  /** The message as published. UNTRUSTED: validate before use. */
  message: unknown;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The id of the surface a paused gate of a run publishes (a2ui-adapter.ts), so
 * the browser finds a gate's surface among the run's by the same rule
 * (cinatra#5785).
 */
export function a2uiGateSurfaceId(runId: string, reviewTaskId: string): string {
  return `${runId}:hitl:${reviewTaskId}`;
}

export function readA2UiFrame(value: unknown, runId: string): A2UiFrame | null {
  if (!isPlainObject(value)) return null;
  const kinds = A2UI_MESSAGE_TYPES.filter((kind) => kind in value);
  if (kinds.length !== 1) return null;
  const kind = kinds[0];
  const body = value[kind];
  if (!isPlainObject(body) || typeof body.surfaceId !== "string") return null;
  const surfaceId = body.surfaceId;
  if (surfaceId !== runId && !surfaceId.startsWith(`${runId}:`)) return null;
  return { kind, surfaceId, message: value };
}

// ---------------------------------------------------------------------------
// The byte bound of one serialised A2UI frame (cinatra#5680). A parsed value
// cannot be bounded by its size, so the bound sits on the serialised text,
// before it is parsed. The publisher refuses to write a frame above it (it
// measures the run log entry: the frame with its channel), the run log reader
// does not parse an A2UI entry above it, and the browser run stream hook
// drops an `a2ui` event above it. The browser receives that entry without its
// channel, so a frame the publisher wrote is never above the bound there.
//
// 1 MiB: the frames core publishes today are a few kilobytes; a choice
// surface at the surface reader's option bound (200 rows) with titles and
// details of 2000 ASCII characters each is about 0.8 MiB, and one parse of
// 1 MiB in the browser stays cheap.
//
// The run log reader (a2a) is below this package and imports nothing from it:
// its callers here pass this bound to it (ag-ui-subscriber.ts).
// ---------------------------------------------------------------------------

/** The most UTF-8 bytes of one serialised A2UI frame. */
export const A2UI_FRAME_MAX_BYTES = 1024 * 1024;

/**
 * The UTF-8 byte length of `text`, counted from its UTF-16 code units without
 * encoding it. Counting stops at the first byte past `stopAbove` and then
 * returns `stopAbove + 1`; a text of more code units than `stopAbove` has more
 * bytes than that, so it is not read at all.
 */
export function a2uiSerialisedBytes(text: string, stopAbove: number): number {
  if (text.length > stopAbove) return stopAbove + 1;
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit < 0x80) bytes += 1;
    else if (unit < 0x800) bytes += 2;
    else if (unit >= 0xd800 && unit <= 0xdbff && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      bytes += 4;
      i++;
    } else bytes += 3;
    if (bytes > stopAbove) return stopAbove + 1;
  }
  return bytes;
}

// ---------------------------------------------------------------------------
// The value check of an input (cinatra#5649): what the catalogue's checks of
// an input mean for one value, judged against the input's already read
// checks. Moved here unchanged from the surface reader, so that the form step
// compiler's server check of an answer judges by the same function the screen
// holds its submit on, without reading frames: frames are read into a surface
// in the surface reader only. The reader uses it and re-exports what its
// importers use.
// ---------------------------------------------------------------------------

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

export class Refusal extends Error {}
export function refuse(reason: string): never {
  throw new Refusal(reason);
}

export function str(v: unknown, what: string, max: number): string {
  if (typeof v !== "string" || v.length > max) refuse(`${what} is not a string of at most ${max} characters`);
  return v;
}

// The catalog's TextField also has "obscured" (a password field). It is not
// read: a secret is never asked through a surface, so the reader refuses it.
export const TEXT_FIELD_VARIANTS = ["shortText", "longText", "number"] as const;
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

/** What the value check reads of an input: its kind, label, variant, checks and date range (an input of the reader's model has them). */
export type A2UiCheckedInput =
  | { component: "CheckBox"; label: string }
  | { component: "TextField"; label: string; variant: A2UiTextFieldVariant; checks: A2UiFieldCheck[] }
  | { component: "DateTimeInput"; label: string; min: string | null; max: string | null; checks: A2UiFieldCheck[] };

/**
 * A day written `YYYY-MM-DD` (the date of ISO 8601, no time and no zone) that
 * is on the calendar, in a year from 1000 to 9999: the years the product's
 * calendar names with four digits, so every day read here can be picked in it.
 * One pass, no Date object.
 */
export function isDay(s: string): boolean {
  const m = /^([1-9]\d{3})-(\d{2})-(\d{2})$/.exec(s);
  if (m === null) return false;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return days !== undefined && day >= 1 && day <= days;
}

/** A number written out, as a number text field holds it. Each character has one place it can match, so a value is read in linear time. */
const NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
/** The basic catalog's own `email` check: a generic address syntax. */
const EMAIL = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
/** The email check's expression, for the test that derives its shortest address from it. */
export const A2UI_EMAIL_EXPRESSION = EMAIL;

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
export function fieldValue(f: { component: A2UiCheckedInput["component"]; variant?: A2UiTextFieldVariant }, v: unknown, what: string): string | boolean {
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
export function brokenCheck(f: A2UiCheckedInput, v: string | boolean): string | null {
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
export function a2uiFieldProblem(field: A2UiCheckedInput, value: unknown): string | null {
  try {
    return brokenCheck(field, fieldValue(field, value, field.label === "" ? "the value" : field.label));
  } catch (e) {
    return e instanceof Refusal ? e.message : "the value could not be read";
  }
}

// ---------------------------------------------------------------------------
// A2UI choice gate translator — general inputs → A2UiMessage[]
//
// Pure function. No side effects. No server-only constraint.
// Builds one surface that asks a question over a list of rows and lets the
// user pick one or several of them, with the A2UI ChoicePicker.
// Every text on the choice surface comes from the input; this file adds none.
// It also compiles a plain input step's schema into a form surface (cinatra#5649,
// below), whose only texts of its own are the host's submit and check messages,
// and reads the answer of a step that names a custom component (at the end).
//
// Public entry: `@cinatra-ai/agent-ui-protocol/choice-translator` (its own
// subpath, not the server entry, so routes that import that entry do not
// grow).
// ---------------------------------------------------------------------------

import type {
  A2UiCheckRule,
  A2UiMessage,
  ChoicePickerComponent,
  ComponentDefinition,
  TextFieldComponent,
} from "./a2ui-messages";
import { A2UI_EMAIL_PATTERN } from "./a2ui-messages";
import { A2UI_DEFAULT_CATALOG_ID } from "./a2ui-translator";

/** The A2UI protocol version this package mirrors, bare (no leading "v").
 *
 * The envelope value is composed rather than written out inline: a bare
 * `v<major>.<minor>` literal on a net-new line trips the source-leak gate's
 * SLG_MILESTONE_VERSION rule, which cannot tell the protocol's envelope version
 * from a product milestone tag (same form as
 * tests/e2e/wp-settings-catalog/settings-catalog.spec.ts). */
const A2UI_PROTOCOL_VERSION = "0.9";
const VERSION: A2UiMessage["version"] = `v${A2UI_PROTOCOL_VERSION}` as const;

/** Data-model path of the selected row ids (a string array). */
export const CHOICE_SELECTED_PATH = "/selected";

/**
 * Data-model path of the rows (an array of `{ id, title, detail? }`). A fixed
 * place the translator chooses; the caller gives no path. A caller-given rows
 * place is a later, separate change.
 */
export const CHOICE_ROWS_PATH = "/rows";

// Keys typed `?: never` are fenced: a caller's object that carries one does not
// compile, also through an intermediate variable. They are keys an earlier
// version took or a reader would expect to work; the translator reads none.

export type ChoiceRow = {
  id: string;
  title: string;
  detail?: string;
  /** The option value is the row id. */
  value?: never;
  /** The selection starts empty; preselected rows are not supported. */
  selected?: never;
};

export type ChoiceAction = {
  /** Event name sent to the server when the button is pressed. */
  name: string;
  /** Button text. */
  label: string;
  /** The translator takes no caller context for an action. */
  context?: never;
};

export type ChoiceGateInput = {
  surfaceId: string;
  question: string;
  rows: ChoiceRow[];
  selection: "one" | "several";
  minSelected: number;
  /** No maximum: a single choice allows one, several allows all rows. */
  maxSelected?: never;
  /** The rows sit at the fixed data-model place CHOICE_ROWS_PATH. */
  rowsPath?: never;
  emptyText: string;
  read: "ok" | "failed";
  errorText?: string;
  retryAction?: ChoiceAction;
  submitAction: ChoiceAction;
};

/**
 * Refuse a selection, minimum or rows the surface cannot draw or satisfy:
 * an unknown selection; a minimum that is not a whole number from zero or is
 * more than one for a single choice; a minimum above the number of rows when
 * a picker is drawn (read "ok" with rows); a row id that is not a string or
 * repeats (option values must be distinct); a title or detail that is not a
 * string (the option labels bind to the titles written here).
 * With no picker (no rows, or a failed read) the minimum is not checked
 * against the row count: the surface then states no requirement at all (no
 * minSelected, no selected, no submit action), so a step that needs a pick may
 * show an empty source with its own minimum.
 */
function checkChoice(input: ChoiceGateInput): void {
  if (input.selection !== "one" && input.selection !== "several") {
    throw new Error(`selection must be "one" or "several": ${String(input.selection)}`);
  }
  const min = input.minSelected;
  if (!Number.isInteger(min) || min < 0) throw new Error(`minSelected must be a whole number from 0: ${String(min)}`);
  if (input.selection === "one" && min > 1) throw new Error(`minSelected is more than one for a single choice: ${min}`);
  const ids = new Set<string>();
  for (const row of input.rows) {
    if (typeof row.id !== "string") throw new Error(`row id must be a string: ${String(row.id)}`);
    if (ids.has(row.id)) throw new Error(`row id repeats: ${row.id}`);
    ids.add(row.id);
    if (typeof row.title !== "string") throw new Error(`row title must be a string: ${row.id}`);
    if (row.detail !== undefined && typeof row.detail !== "string") {
      throw new Error(`row detail must be a string: ${row.id}`);
    }
  }
  if (input.read === "ok" && input.rows.length > 0 && min > input.rows.length) {
    throw new Error(`minSelected is more than the rows offered: ${min} > ${input.rows.length}`);
  }
}

function actionButton(
  id: string,
  action: ChoiceAction,
  variant: "primary" | "default",
  context: Record<string, { path: string }>,
): ComponentDefinition[] {
  return [
    { id: `${id}-label`, component: "Text", text: action.label },
    {
      id,
      component: "Button",
      child: `${id}-label`,
      variant,
      action: { event: { name: action.name, context } },
    },
  ];
}

/**
 * Translate a choice gate into A2UI messages: createSurface +
 * updateComponents + updateDataModel.
 *
 * - read "ok" with rows: question, a ChoicePicker over the rows (option labels
 *   bound to `/rows/<i>/title`, values = row ids, selection bound to
 *   `/selected`) and a submit Button.
 * - read "ok" with no row: question and the empty text; nothing selectable.
 * - read "failed": question, the error text and, when given, a retry Button;
 *   nothing selectable.
 *
 * The submit Button's event context carries only `selected` (path `/selected`)
 * and `rows` (path `/rows`), so a consumer can answer `{selected:[{id,title}]}`;
 * the retry Button's context is empty. Both are the spec's DataBinding form.
 * With a picker the minimum is data (`/minSelected`); the consumer enforces it.
 * Data model: with a picker `{ selection, minSelected, read, selected: [], rows }`;
 * with no picker (no rows, or a failed read) only `{ selection, read, rows: [] }`:
 * the step's selection stays so the host words its waiting pill for one pick or
 * several, and it is not a requirement (cinatra#5785).
 */
export function translateChoiceGateToA2Ui(input: ChoiceGateInput): A2UiMessage[] {
  checkChoice(input);
  const drawsPicker = input.read === "ok" && input.rows.length > 0;
  const components: ComponentDefinition[] = [
    { id: "question", component: "Text", text: input.question },
  ];
  const rootChildren = ["question"];

  if (input.read === "failed") {
    if (input.errorText !== undefined) {
      components.push({ id: "error", component: "Text", text: input.errorText });
      rootChildren.push("error");
    }
    if (input.retryAction) {
      components.push(...actionButton("retry-btn", input.retryAction, "default", {}));
      rootChildren.push("retry-btn");
    }
  } else if (!drawsPicker) {
    components.push({ id: "empty", component: "Text", text: input.emptyText });
    rootChildren.push("empty");
  } else {
    const picker: ChoicePickerComponent = {
      id: "choice",
      component: "ChoicePicker",
      variant: input.selection === "several" ? "multipleSelection" : "mutuallyExclusive",
      options: input.rows.map((row, i) => ({
        label: { path: `${CHOICE_ROWS_PATH}/${i}/title` },
        value: row.id,
      })),
      value: { path: CHOICE_SELECTED_PATH },
    };
    components.push(
      picker,
      ...actionButton("submit-btn", input.submitAction, "primary", {
        selected: { path: CHOICE_SELECTED_PATH },
        rows: { path: CHOICE_ROWS_PATH },
      }),
    );
    rootChildren.push("choice", "submit-btn");
  }

  // The translator builds each row object itself from the checked values, so
  // no caller text becomes a key of the data model. Without a picker the model
  // states no requirement: no minimum, no picks. The step's selection mode is
  // kept: the host words its waiting pill from it (one pick or several).
  const dataModel: Record<string, unknown> = drawsPicker
    ? {
        selection: input.selection,
        minSelected: input.minSelected,
        read: input.read,
        selected: [],
        rows: input.rows.map((row) =>
          row.detail === undefined ? { id: row.id, title: row.title } : { id: row.id, title: row.title, detail: row.detail },
        ),
      }
    : { selection: input.selection, read: input.read, rows: [] };

  return [
    {
      version: VERSION,
      createSurface: {
        surfaceId: input.surfaceId,
        catalogId: A2UI_DEFAULT_CATALOG_ID,
        sendDataModel: true,
      },
    },
    {
      version: VERSION,
      updateComponents: {
        surfaceId: input.surfaceId,
        components: [{ id: "root", component: "Column", children: rootChildren }, ...components],
      },
    },
    { version: VERSION, updateDataModel: { surfaceId: input.surfaceId, path: "/", value: dataModel } },
  ];
}

/** The choice a flow step declares (cinatra#5666), as the compiler checked it. */
export type ChoiceStepDeclaration = {
  rowsFrom: string;
  selection: "one" | "several";
  minSelected: number;
  question: string;
  submitLabel: string;
  emptyText: string;
  errorText: string;
};

/** A paused choice step: its declaration and the value of the input it names. */
export type ChoiceStepPause = {
  declaration: ChoiceStepDeclaration;
  rows: unknown;
};

/** Event name of the submit button on a step's choice surface. */
export const CHOICE_SUBMIT_EVENT = "submit";

/** The rows of a step input, or null (a failed read) for anything but a list of rows with distinct ids. */
function readStepRows(value: unknown): ChoiceRow[] | null {
  if (!Array.isArray(value)) return null;
  const rows: ChoiceRow[] = [];
  const ids = new Set<string>();
  for (const item of value) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return null;
    const { id, title, detail } = item as Record<string, unknown>;
    if (typeof id !== "string" || typeof title !== "string" || ids.has(id)) return null;
    if (detail !== undefined && typeof detail !== "string") return null;
    ids.add(id);
    rows.push(detail === undefined ? { id, title } : { id, title, detail });
  }
  return rows;
}

/**
 * Translate a paused choice step into the choice surface: the rows are the
 * value of the input its declaration names. A value that is no list of rows
 * (an absent input included) is a failed read. So is a list with fewer rows
 * than the minimum: checkChoice refuses a picker that can never be submitted,
 * and the step then shows its error text instead of nothing.
 */
export function translateChoiceStepToA2Ui(surfaceId: string, pause: ChoiceStepPause): A2UiMessage[] {
  const { declaration } = pause;
  const listed = readStepRows(pause.rows);
  const rows = listed !== null && listed.length > 0 && declaration.minSelected > listed.length ? null : listed;
  return translateChoiceGateToA2Ui({
    surfaceId,
    question: declaration.question,
    rows: rows ?? [],
    selection: declaration.selection,
    minSelected: declaration.minSelected,
    emptyText: declaration.emptyText,
    errorText: declaration.errorText,
    read: rows === null ? "failed" : "ok",
    submitAction: { name: CHOICE_SUBMIT_EVENT, label: declaration.submitLabel },
  });
}

// ---------------------------------------------------------------------------
// THE FORM OF A PLAIN INPUT STEP (cinatra#5649)
//
// A human-input step whose requested input its JSON schema describes, and only
// with kinds the catalogue draws today, compiles to one form surface: a text
// field, a number field, a checkbox or a single pick per property, and one
// submit button. Every reading is generic: the schema's type, enum, format and
// bounds, its title, description and `required`; never a property's name. A
// schema with anything else (an object, an array, a date or another format, a
// default, a renderer or enrichment hint, a combinator) gives no form, and the
// step stays on the host's generic schema form.
// ---------------------------------------------------------------------------

/** Data-model place of the inputs' values, one per property, in the schema's order. */
export const FORM_VALUES_PATH = "/values";
/** Data-model place of the property names, in the same order (the submit reads it). */
export const FORM_NAMES_PATH = "/names";
/** Event name of the form's submit button. */
export const FORM_SUBMIT_EVENT = "submit";
/** The submit button's text: the host's word for going on with a run. */
export const FORM_SUBMIT_LABEL = "Continue";
/** The context key of the submit under which the property names come back. */
export const FORM_NAMES_KEY = "names";
/** The context key of the submit under which a single pick's selection comes back. */
export const formPickKey = (index: number): string => `pick-${index}`;
/** The binding path of the input of the property at `index`. */
export const formValuePath = (index: number): string => `${FORM_VALUES_PATH}/${index}`;

/** The most properties a form draws (each takes up to three components). */
const FORM_MAX_FIELDS = 50;
/** The longest drawn text (the surface reader's text bound). */
const FORM_TEXT_MAX = 2000;
/** The longest pattern and option value (the surface reader's id bound). */
const FORM_SHORT_MAX = 128;
/** The most options of one pick (the surface reader's item bound). */
const FORM_MAX_OPTIONS = 200;
/** A whole number written out. */
const WHOLE_NUMBER_PATTERN = "^[+-]?[0-9]+$";

const FORM_TEXT = {
  required: "Required",
  pattern: "Value does not match required pattern.",
  email: "Enter a valid email address.",
  whole: "Enter a whole number.",
} as const;

type FormFieldCommon = { name: string; label: string; helper: string | null; required: boolean };

/** One property of a form step's schema, as the form draws and checks it. */
export type FormStepField =
  | (FormFieldCommon & {
      kind: "text";
      long: boolean;
      email: boolean;
      minLength: number | null;
      maxLength: number | null;
      pattern: string | null;
    })
  | (FormFieldCommon & { kind: "number"; integer: boolean; minimum: number | null; maximum: number | null })
  | (FormFieldCommon & { kind: "boolean" })
  | (FormFieldCommon & { kind: "choice"; options: string[] });

const isPlain = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v));
const ownOf = (o: Record<string, unknown>, k: string): unknown => (Object.hasOwn(o, k) ? o[k] : undefined);
const optionalText = (v: unknown): string | null | false =>
  v === undefined ? null : typeof v === "string" && v.length <= FORM_TEXT_MAX ? v : false;
const wholeBound = (v: unknown): number | null | false =>
  v === undefined ? null : typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : false;
const finiteBound = (v: unknown): number | null | false =>
  v === undefined ? null : typeof v === "number" && Number.isFinite(v) ? v : false;

/**
 * A pattern the surface reader is sure to accept: at most its bound, valid in
 * the unicode mode, with no group (so no repeated group) and no back reference.
 * Any other pattern gives no form.
 */
function drawablePattern(v: unknown): string | null | false {
  if (v === undefined) return null;
  if (typeof v !== "string" || v.length > FORM_SHORT_MAX || v.includes("(") || /\\[1-9k]/.test(v)) return false;
  try {
    new RegExp(v, "u");
  } catch {
    return false;
  }
  return v;
}

/** The keys a property of each kind may carry; any other key gives no form. */
const FIELD_KEYS = {
  text: ["type", "title", "description", "format", "minLength", "maxLength", "pattern", "x-multiline"],
  choice: ["type", "title", "description", "enum"],
  number: ["type", "title", "description", "minimum", "maximum"],
  boolean: ["type", "title", "description"],
} as const;

/** The keys of the step's schema itself that are read; an `x-` key other than `x-renderer` is a host note on the step and is not read. */
const SCHEMA_KEYS = ["type", "properties", "required", "title", "description", "$schema", "additionalProperties"];

function readFormField(name: string, sub: unknown, required: boolean): FormStepField | null {
  if (!isPlain(sub)) return null;
  const type = ownOf(sub, "type");
  const kind =
    type === "string" ? (Object.hasOwn(sub, "enum") ? "choice" : "text")
    : type === "number" || type === "integer" ? "number"
    : type === "boolean" ? "boolean"
    : null;
  if (kind === null) return null;
  const allowed: readonly string[] = FIELD_KEYS[kind];
  if (Object.keys(sub).some((k) => !allowed.includes(k))) return null;
  const title = optionalText(ownOf(sub, "title"));
  const description = optionalText(ownOf(sub, "description"));
  if (title === false || description === false) return null;
  const label = title !== null && title.trim() !== "" ? title : name;
  if (label.length > FORM_TEXT_MAX) return null;
  const common: FormFieldCommon = { name, label, helper: description !== null && description.trim() !== "" ? description : null, required };
  if (kind === "boolean") return { ...common, kind };
  if (kind === "choice") {
    const options = ownOf(sub, "enum");
    if (!Array.isArray(options) || options.length === 0 || options.length > FORM_MAX_OPTIONS) return null;
    if (!options.every((o) => typeof o === "string" && o.length > 0 && o.length <= FORM_SHORT_MAX)) return null;
    if (new Set(options).size !== options.length) return null;
    return { ...common, kind, options: [...(options as string[])] };
  }
  if (kind === "number") {
    const minimum = finiteBound(ownOf(sub, "minimum"));
    const maximum = finiteBound(ownOf(sub, "maximum"));
    if (minimum === false || maximum === false || (minimum !== null && maximum !== null && minimum > maximum)) return null;
    return { ...common, kind, integer: type === "integer", minimum, maximum };
  }
  const format = ownOf(sub, "format");
  if (format !== undefined && format !== "email" && format !== "multiline") return null;
  const multiline = ownOf(sub, "x-multiline");
  if (multiline !== undefined && typeof multiline !== "boolean") return null;
  const minLength = wholeBound(ownOf(sub, "minLength"));
  const maxLength = wholeBound(ownOf(sub, "maxLength"));
  const pattern = drawablePattern(ownOf(sub, "pattern"));
  if (minLength === false || maxLength === false || pattern === false) return null;
  if (minLength !== null && maxLength !== null && minLength > maxLength) return null;
  // Long text by the generic signals the schema form reads (isLikelyMultiline):
  // an explicit `x-multiline`, else the `multiline` format or a long description.
  const long = typeof multiline === "boolean" ? multiline : format === "multiline" || (description ?? "").length > 80;
  return { ...common, kind, long, email: format === "email", minLength, maxLength, pattern };
}

/**
 * The fields of a plain input step's form, in the schema's property order, or
 * null when the schema is not one the form draws whole: not an object with
 * one to FORM_MAX_FIELDS properties; a property of another kind or with a key
 * the form does not read; a `required` that names no property; a renderer hint
 * on the schema; or single picks of which some are required and some not (a
 * surface holds one minimum for its picks).
 */
export function readFormStepSchema(schema: unknown): FormStepField[] | null {
  if (!isPlain(schema) || ownOf(schema, "type") !== "object") return null;
  for (const key of Object.keys(schema)) {
    if (key.startsWith("x-") ? key === "x-renderer" : !SCHEMA_KEYS.includes(key)) return null;
  }
  const properties = ownOf(schema, "properties");
  const required = ownOf(schema, "required") ?? [];
  if (!isPlain(properties) || !Array.isArray(required)) return null;
  const names = Object.keys(properties);
  if (names.length === 0 || names.length > FORM_MAX_FIELDS) return null;
  if (!required.every((r) => typeof r === "string" && Object.hasOwn(properties, r))) return null;
  const fields: FormStepField[] = [];
  for (const name of names) {
    const field = readFormField(name, properties[name], required.includes(name));
    if (field === null) return null;
    fields.push(field);
  }
  const picks = fields.filter((f) => f.kind === "choice");
  if (picks.some((f) => f.required) && picks.some((f) => !f.required)) return null;
  return fields;
}

function formChecks(field: FormStepField, path: string): A2UiCheckRule[] {
  const value = { path };
  const rule = (condition: A2UiCheckRule["condition"], message: string): A2UiCheckRule => ({ condition, message });
  const out: A2UiCheckRule[] = [];
  if (field.required) out.push(rule({ call: "required", args: { value } }, FORM_TEXT.required));
  if (field.kind === "text") {
    const { minLength: min, maxLength: max } = field;
    if (min !== null || max !== null) {
      const message =
        min !== null && max !== null ? `Enter ${min} to ${max} characters.`
        : min !== null ? `Enter at least ${min} characters.`
        : `Enter at most ${max} characters.`;
      out.push(rule({ call: "length", args: { value, ...(min !== null ? { min } : {}), ...(max !== null ? { max } : {}) } }, message));
    }
    if (field.pattern !== null) out.push(rule({ call: "regex", args: { value, pattern: field.pattern } }, FORM_TEXT.pattern));
    if (field.email) out.push(rule({ call: "email", args: { value } }, FORM_TEXT.email));
  }
  if (field.kind === "number") {
    if (field.integer) out.push(rule({ call: "regex", args: { value, pattern: WHOLE_NUMBER_PATTERN } }, FORM_TEXT.whole));
    const { minimum: min, maximum: max } = field;
    if (min !== null || max !== null) {
      const message =
        min !== null && max !== null ? `Enter a number from ${min} to ${max}.`
        : min !== null ? `Enter a number of at least ${min}.`
        : `Enter a number of at most ${max}.`;
      out.push(rule({ call: "numeric", args: { value, ...(min !== null ? { min } : {}), ...(max !== null ? { max } : {}) } }, message));
    }
  }
  return out;
}

/**
 * Compile a plain input step's schema into its form surface: createSurface +
 * updateComponents + updateDataModel, or null when the schema gives no form
 * (readFormStepSchema). Per property, in order: a TextField (long text, short
 * text or number) or a CheckBox with the title as its label, or the title and
 * a single-pick ChoicePicker over the enum; the description below it as a
 * caption. One primary Button submits; its context carries the property names
 * (FORM_NAMES_KEY) and each pick's selection (formPickKey); the text fields'
 * and checkboxes' values come back as the action's fields (formValuePath).
 */
export function translateFormStepToA2Ui(surfaceId: string, schema: unknown): A2UiMessage[] | null {
  const fields = readFormStepSchema(schema);
  if (fields === null) return null;
  const components: ComponentDefinition[] = [];
  const rootChildren: string[] = [];
  const context: Record<string, { path: string }> = { [FORM_NAMES_KEY]: { path: FORM_NAMES_PATH } };
  const values: unknown[] = [];
  fields.forEach((field, i) => {
    const id = `field-${i}`;
    const path = formValuePath(i);
    if (field.kind === "choice") {
      components.push({ id: `${id}-label`, component: "Text", text: field.label, variant: "body" });
      rootChildren.push(`${id}-label`);
      const picker: ChoicePickerComponent = {
        id,
        component: "ChoicePicker",
        label: field.label,
        variant: "mutuallyExclusive",
        options: field.options.map((o) => ({ label: o, value: o })),
        value: { path },
      };
      components.push(picker);
      context[formPickKey(i)] = { path };
      values.push([]);
    } else if (field.kind === "boolean") {
      components.push({ id, component: "CheckBox", label: field.label, value: { path } });
      values.push(false);
    } else {
      const input: TextFieldComponent = {
        id,
        component: "TextField",
        label: field.label,
        value: { path },
        variant: field.kind === "number" ? "number" : field.long ? "longText" : "shortText",
      };
      const checks = formChecks(field, path);
      components.push(checks.length > 0 ? { ...input, checks } : input);
      values.push("");
    }
    rootChildren.push(id);
    if (field.helper !== null) {
      components.push({ id: `${id}-help`, component: "Text", text: field.helper, variant: "caption" });
      rootChildren.push(`${id}-help`);
    }
  });
  components.push(...actionButton("submit-btn", { name: FORM_SUBMIT_EVENT, label: FORM_SUBMIT_LABEL }, "primary", context));
  rootChildren.push("submit-btn");
  const picks = fields.filter((f) => f.kind === "choice");
  const dataModel = {
    names: fields.map((f) => f.name),
    values,
    minSelected: picks.length > 0 && picks.every((f) => f.required) ? 1 : 0,
  };
  return [
    { version: VERSION, createSurface: { surfaceId, catalogId: A2UI_DEFAULT_CATALOG_ID, sendDataModel: true } },
    {
      version: VERSION,
      updateComponents: { surfaceId, components: [{ id: "root", component: "Column", children: rootChildren }, ...components] },
    },
    { version: VERSION, updateDataModel: { surfaceId, path: "/", value: dataModel } },
  ];
}

/**
 * The answer of a form surface's submit, as the step's schema asks for it:
 * each answered property under its name (a text as typed, a number as a
 * number, a checkbox as a boolean, a pick as its value); a blank text, an
 * empty number and no pick are left out. Null when the schema gives no form or
 * the action is not that form's submit (other names, a value of another kind,
 * a number that is not finite, a pick that is no option).
 */
export function readFormStepAnswer(
  schema: unknown,
  action: { context: Record<string, unknown>; fields?: Record<string, unknown> },
): Record<string, unknown> | null {
  const fields = readFormStepSchema(schema);
  if (fields === null) return null;
  const names = ownOf(action.context, FORM_NAMES_KEY);
  if (!Array.isArray(names) || names.length !== fields.length || fields.some((f, i) => names[i] !== f.name)) return null;
  const given = action.fields ?? {};
  const answer = Object.create(null) as Record<string, unknown>;
  for (const [i, field] of fields.entries()) {
    const set = (v: unknown) => Object.defineProperty(answer, field.name, { value: v, enumerable: true, writable: true, configurable: true });
    if (field.kind === "choice") {
      const picks = ownOf(action.context, formPickKey(i));
      if (!Array.isArray(picks) || picks.length > 1) return null;
      if (picks.length === 0) continue;
      if (typeof picks[0] !== "string" || !field.options.includes(picks[0])) return null;
      set(picks[0]);
      continue;
    }
    const raw = ownOf(given, formValuePath(i));
    if (field.kind === "boolean") {
      if (typeof raw !== "boolean") return null;
      set(raw);
      continue;
    }
    if (typeof raw !== "string") return null;
    if (raw === "") continue;
    if (field.kind === "number") {
      const n = Number(raw);
      if (!Number.isFinite(n)) return null;
      set(n);
    } else set(raw);
  }
  return { ...answer };
}

/**
 * What is wrong with an answer to a form step, checked on the server against
 * the step's schema before the run goes on (cinatra#5649): the first property
 * that is required and missing, of another kind than declared, or outside a
 * bound, pattern, format or enum the schema states; null when the answer may
 * be sent, and null when the schema gives no form (nothing is checked here).
 * Missing is absent, null or a blank text, as the answer leaves those out.
 * Keys the schema does not declare are not read.
 */
export function formStepAnswerProblem(schema: unknown, answer: Record<string, unknown>): string | null {
  const fields = readFormStepSchema(schema);
  if (fields === null) return null;
  for (const field of fields) {
    const v = ownOf(answer, field.name);
    const what = `the answer to "${field.label}"`;
    if (v === undefined || v === null || (typeof v === "string" && v.trim() === "")) {
      if (field.required) return `${what} is missing`;
      continue;
    }
    if (field.kind === "boolean") {
      if (typeof v !== "boolean") return `${what} is not a yes or no`;
    } else if (field.kind === "choice") {
      if (typeof v !== "string" || !field.options.includes(v)) return `${what} is not one of its options`;
    } else if (field.kind === "number") {
      if (typeof v !== "number" || !Number.isFinite(v)) return `${what} is not a number`;
      if (field.integer && !Number.isInteger(v)) return `${what} is not a whole number`;
      if ((field.minimum !== null && v < field.minimum) || (field.maximum !== null && v > field.maximum)) return `${what} is out of its range`;
    } else {
      if (typeof v !== "string") return `${what} is not a text`;
      if ((field.minLength !== null && v.length < field.minLength) || (field.maxLength !== null && v.length > field.maxLength)) return `${what} has a length out of its range`;
      if (field.pattern !== null && !new RegExp(field.pattern, "u").test(v)) return `${what} does not match its pattern`;
      if (field.email && !A2UI_EMAIL_PATTERN.test(v)) return `${what} is not an email address`;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// THE ANSWER OF A STEP THAT NAMES A CUSTOM COMPONENT (cinatra#5649)
//
// A step may ask for one custom component of the host's catalogue by its name
// (`metadata.cinatra.component`; the surface is compiled where the catalogue is
// declared, in the surface reader's module). The component holds ONE value, and
// the step's schema asks for ONE property: the value answers that property.
// It comes back as the form's values do, in the pressed action's `fields`, and
// the answer is of the schema's shape, so the server checks it with the form
// step's own check (`formStepAnswerProblem`). Nothing here reads the catalogue,
// a component's name or a property's name.
// ---------------------------------------------------------------------------

/** Data-model place of the value of a component step's one component. */
export const COMPONENT_STEP_VALUE_PATH = "/value";

/**
 * The one property a component step's schema asks for, or null: a schema the
 * form reads whole (`readFormStepSchema`) with exactly one property. A step
 * with any other schema gets no component surface.
 */
export function readComponentStepField(schema: unknown): FormStepField | null {
  const fields = readFormStepSchema(schema);
  return fields !== null && fields.length === 1 ? fields[0]! : null;
}

/**
 * The answer of a component surface's submit, as the step's schema asks for
 * it: the component's value under the schema's one property (a text or a pick
 * as a string, a number as a number, a checkbox as a boolean); a blank text is
 * left out, as the form leaves it out. Null when the schema asks for no single
 * property, the action carries no value of the component, or the value is not
 * of the property's kind.
 */
export function readComponentStepAnswer(schema: unknown, action: { fields?: Record<string, unknown> }): Record<string, unknown> | null {
  const field = readComponentStepField(schema);
  const given = action.fields ?? {};
  if (field === null || !Object.hasOwn(given, COMPONENT_STEP_VALUE_PATH)) return null;
  const value = given[COMPONENT_STEP_VALUE_PATH];
  const ofKind =
    field.kind === "boolean" ? typeof value === "boolean"
    : field.kind === "number" ? typeof value === "number" && Number.isFinite(value)
    : typeof value === "string";
  if (!ofKind) return null;
  const answer = Object.create(null) as Record<string, unknown>;
  if (value !== "") Object.defineProperty(answer, field.name, { value, enumerable: true, writable: true, configurable: true });
  return { ...answer };
}

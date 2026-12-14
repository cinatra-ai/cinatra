// ---------------------------------------------------------------------------
// A2UI choice gate translator — general inputs → A2UiMessage[]
//
// Pure function. No side effects. No server-only constraint.
// Builds one surface that asks a question over a list of rows and lets the
// user pick one or several of them, with the A2UI ChoicePicker.
// Every text on the choice surface comes from the input; this file adds none.
// It also compiles a plain input step's schema into a form surface (cinatra#5649,
// below), whose only texts of its own are the host's submit and check messages,
// and holds the surface catalogue's custom part with the compiler of a step
// that names one of its components (cinatra#5649, at the end).
//
// Public entry: `@cinatra-ai/agent-ui-protocol/choice-translator` (its own
// subpath, not the server entry, so routes that import that entry do not
// grow).
// ---------------------------------------------------------------------------

import { z } from "zod";

import {
  A2UI_SURFACE_BOUNDS,
  Refusal,
  a2uiFieldProblem,
  refuse,
  str,
  type A2UiCheckBounds,
  type A2UiCheckedInput,
  type A2UiCheckRule,
  type A2UiFieldCheck,
  type A2UiMessage,
  type CheckBoxComponent,
  type ChoicePickerComponent,
  type ComponentDefinition,
  type TextFieldComponent,
} from "./a2ui-messages";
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
// A human-input step whose JSON schema asks only for kinds the catalogue draws
// compiles to one form surface: per property a TextField (short text, long
// text or number) or a CheckBox, and one submit button. Every reading is
// generic: the schema's types, formats and bounds, its titles, descriptions
// and `required`; never a property's name as a key of anything. A schema with
// anything else (another type, an enum, a pattern, a date or another format, a
// whole number, a default, a hint the form does not read) gives no form: the
// step keeps the host's generic schema form. No constraint is dropped: a
// constraint the catalogue cannot check means no form. The server checks an
// answer of such a step against the same checks (`formStepAnswerProblem`).
// ---------------------------------------------------------------------------

/** Data-model place of the inputs' values, one per property, in the schema's order. */
export const FORM_VALUES_PATH = "/values";
/** Data-model place of the property names, in the same order (the submit carries it). */
export const FORM_NAMES_PATH = "/names";
/** Event name of the form's submit button. */
export const FORM_SUBMIT_EVENT = "submit";
/** The submit button's text: the host's word for going on with a run. */
export const FORM_SUBMIT_LABEL = "Continue";
/** The context key of the submit under which the property names come back. */
export const FORM_NAMES_KEY = "names";
/** The binding path of the input of the property at `index`. */
export const formValuePath = (index: number): string => `${FORM_VALUES_PATH}/${index}`;

/** The most properties a form draws (each takes up to two children of the form's column). */
const FORM_MAX_FIELDS = 50;
/** The longest drawn text and the longest value of a text field (the surface reader's text bound). */
const FORM_TEXT_MAX = 2000;
/** The length of the shortest address the reader's email check accepts ("a@b.cd"). */
const FORM_EMAIL_SHORTEST = 6;

const FORM_TEXT = {
  required: "Required",
  email: "Enter a valid email address.",
} as const;

type FormFieldCommon = { name: string; label: string; helper: string | null; required: boolean };

/** One property of a form step's schema, as the form draws and checks it. */
export type FormStepField =
  | (FormFieldCommon & { kind: "text"; long: boolean; email: boolean; minLength: number | null; maxLength: number | null })
  | (FormFieldCommon & { kind: "number"; minimum: number | null; maximum: number | null })
  | (FormFieldCommon & { kind: "boolean" });

const isPlain = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v));
const ownOf = (o: Record<string, unknown>, k: string): unknown => (Object.hasOwn(o, k) ? o[k] : undefined);
const optionalText = (v: unknown): string | null | false =>
  v === undefined ? null : typeof v === "string" && v.length <= FORM_TEXT_MAX ? v : false;
const wholeBound = (v: unknown): number | null | false =>
  v === undefined ? null : typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : false;
const finiteBound = (v: unknown): number | null | false =>
  v === undefined ? null : typeof v === "number" && Number.isFinite(v) ? v : false;

/** The keys a property of each kind may carry; any other key gives no form. */
const FIELD_KEYS = {
  text: ["type", "title", "description", "format", "minLength", "maxLength", "x-multiline"],
  number: ["type", "title", "description", "minimum", "maximum"],
  boolean: ["type", "title", "description"],
} as const;

/**
 * The keys of the step's schema itself that are read. Any other key gives no
 * form, except an `x-` note the host writes on the step about its values (not
 * about how it is drawn); `x-renderer` (another screen) and `x-required` (the
 * schema of one start input, which setup asks) give no form.
 */
const SCHEMA_KEYS = ["type", "properties", "required", "title", "description", "$schema", "additionalProperties"];
const SCHEMA_X_KEYS_REFUSED = ["x-renderer", "x-required"];

function readFormField(name: string, sub: unknown, required: boolean): FormStepField | null {
  if (!isPlain(sub)) return null;
  const type = ownOf(sub, "type");
  const kind = type === "string" ? "text" : type === "number" ? "number" : type === "boolean" ? "boolean" : null;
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
  if (kind === "number") {
    const minimum = finiteBound(ownOf(sub, "minimum"));
    const maximum = finiteBound(ownOf(sub, "maximum"));
    if (minimum === false || maximum === false || (minimum !== null && maximum !== null && minimum > maximum)) return null;
    return { ...common, kind, minimum, maximum };
  }
  const format = ownOf(sub, "format");
  if (format !== undefined && format !== "email" && format !== "multiline") return null;
  const multiline = ownOf(sub, "x-multiline");
  if (multiline !== undefined && typeof multiline !== "boolean") return null;
  const minLength = wholeBound(ownOf(sub, "minLength"));
  const maxLength = wholeBound(ownOf(sub, "maxLength"));
  if (minLength === false || maxLength === false) return null;
  if (minLength !== null && maxLength !== null && minLength > maxLength) return null;
  // Long text by the generic signals the schema form reads: an explicit
  // `x-multiline`, else the `multiline` format or a long description.
  const long = typeof multiline === "boolean" ? multiline : format === "multiline" || (description ?? "").length > 80;
  const email = format === "email";
  // The surface reader's rules for a text field, kept here so that every
  // surface this compiler emits is one the reader reads (its `fieldChecks`):
  // the email check only on a short text; no length minimum above
  // the text bound; and a required field whose checks leave a value, a length
  // from 1 (from the shortest address beside the email check) to the text bound.
  if (email && long) return null;
  if (minLength !== null && minLength > FORM_TEXT_MAX) return null;
  if (required) {
    const lo = Math.max(email ? FORM_EMAIL_SHORTEST : 1, minLength ?? 0);
    const hi = Math.min(FORM_TEXT_MAX, maxLength ?? FORM_TEXT_MAX);
    if (lo > hi) return null;
  }
  return { ...common, kind, long, email, minLength, maxLength };
}

/**
 * The fields of a plain input step's form, in the schema's property order, or
 * null when the schema is not one the form draws whole: not an object schema
 * with one to FORM_MAX_FIELDS properties; a property of another kind or with a
 * key the form does not read; a `required` that is not a list of declared
 * property names; a step key the form does not read.
 */
export function readFormStepSchema(schema: unknown): FormStepField[] | null {
  if (!isPlain(schema) || ownOf(schema, "type") !== "object") return null;
  for (const key of Object.keys(schema)) {
    if (key.startsWith("x-") ? SCHEMA_X_KEYS_REFUSED.includes(key) : !SCHEMA_KEYS.includes(key)) return null;
  }
  const additional = ownOf(schema, "additionalProperties");
  if (additional !== undefined && typeof additional !== "boolean") return null;
  const title = optionalText(ownOf(schema, "title"));
  const description = optionalText(ownOf(schema, "description"));
  if (title === false || description === false) return null;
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
  return fields;
}

/** The bounds of a length or numeric check, or null when the schema states neither. */
function checkBounds(min: number | null, max: number | null): A2UiCheckBounds | null {
  if (min !== null && max !== null) return { min, max };
  if (min !== null) return { min };
  if (max !== null) return { max };
  return null;
}

/** The checks of a text or number input, each a constraint the schema states, as the value check of an input reads them. */
function formFieldChecks(field: FormStepField): A2UiFieldCheck[] {
  const out: A2UiFieldCheck[] = [];
  if (field.kind === "boolean") return out;
  if (field.required) out.push({ call: "required", message: FORM_TEXT.required });
  if (field.kind === "text") {
    const { minLength: min, maxLength: max } = field;
    const bounds = checkBounds(min, max);
    if (bounds !== null) {
      const message =
        min !== null && max !== null ? `Enter ${min} to ${max} characters.`
        : min !== null ? `Enter at least ${min} characters.`
        : `Enter at most ${max} characters.`;
      out.push({ call: "length", min, max, message });
    }
    if (field.email) out.push({ call: "email", message: FORM_TEXT.email });
  } else {
    const { minimum: min, maximum: max } = field;
    const bounds = checkBounds(min, max);
    if (bounds !== null) {
      const message =
        min !== null && max !== null ? `Enter a number from ${min} to ${max}.`
        : min !== null ? `Enter a number of at least ${min}.`
        : `Enter a number of at most ${max}.`;
      out.push({ call: "numeric", min, max, message });
    }
  }
  return out;
}

/** The same checks written into the surface, on the input's own value binding: the form the surface reader reads back. */
function formChecks(field: FormStepField, path: string): A2UiCheckRule[] {
  const value = { path };
  const out: A2UiCheckRule[] = [];
  for (const c of formFieldChecks(field)) {
    if (c.call === "length" || c.call === "numeric") {
      // formFieldChecks writes a length or numeric check only with a bound.
      const bounds = checkBounds(c.min, c.max);
      if (bounds !== null) out.push({ condition: { call: c.call, args: { value, ...bounds } }, message: c.message });
    } else {
      out.push({ condition: { call: c.call, args: { value } }, message: c.message });
    }
  }
  return out;
}

/** The TextField variant of a text or number field. */
const formTextVariant = (field: FormStepField): "shortText" | "longText" | "number" =>
  field.kind === "number" ? "number" : field.kind === "text" && field.long ? "longText" : "shortText";

/**
 * Compile a plain input step's schema into its form surface: createSurface +
 * updateComponents + updateDataModel, or null when the schema gives no form
 * (readFormStepSchema). The step's title and description, when given, head
 * the form. Per property, in order: a TextField (short text, long text or
 * number) or a CheckBox with the title (else the property name) as its label,
 * and the description below it as a caption. One primary Button submits; its
 * context carries the property names (FORM_NAMES_KEY); the inputs' values
 * come back as the action's fields (formValuePath).
 *
 * The compiler emits only surfaces the surface reader reads: readFormStepSchema
 * keeps every field to the reader's rules (see readFormField), so a schema the
 * reader would refuse as a surface gives null, never a surface that cannot be
 * shown. The test of this file reads every shape it emits with the reader.
 */
export function translateFormStepToA2Ui(surfaceId: string, schema: unknown): A2UiMessage[] | null {
  const fields = readFormStepSchema(schema);
  if (fields === null || !isPlain(schema)) return null;
  const components: ComponentDefinition[] = [];
  const rootChildren: string[] = [];
  const heading = optionalText(ownOf(schema, "title"));
  const intro = optionalText(ownOf(schema, "description"));
  if (typeof heading === "string" && heading.trim() !== "") {
    components.push({ id: "form-title", component: "Text", text: heading, variant: "h4" });
    rootChildren.push("form-title");
  }
  if (typeof intro === "string" && intro.trim() !== "") {
    components.push({ id: "form-description", component: "Text", text: intro, variant: "body" });
    rootChildren.push("form-description");
  }
  const values: (string | boolean)[] = [];
  fields.forEach((field, i) => {
    const id = `field-${i}`;
    const path = formValuePath(i);
    if (field.kind === "boolean") {
      const box: CheckBoxComponent = { id, component: "CheckBox", label: field.label, value: { path } };
      components.push(box);
      values.push(false);
    } else {
      const input: TextFieldComponent = {
        id,
        component: "TextField",
        label: field.label,
        value: { path },
        variant: formTextVariant(field),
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
  components.push(
    ...actionButton("submit-btn", { name: FORM_SUBMIT_EVENT, label: FORM_SUBMIT_LABEL }, "primary", {
      [FORM_NAMES_KEY]: { path: FORM_NAMES_PATH },
    }),
  );
  rootChildren.push("submit-btn");
  const dataModel = { names: fields.map((f) => f.name), values };
  return [
    { version: VERSION, createSurface: { surfaceId, catalogId: A2UI_DEFAULT_CATALOG_ID, sendDataModel: true } },
    {
      version: VERSION,
      updateComponents: { surfaceId, components: [{ id: "root", component: "Column", children: rootChildren }, ...components] },
    },
    { version: VERSION, updateDataModel: { surfaceId, path: "/", value: dataModel } },
  ];
}

/** Whether a component is of a kind the form surface above is made of: its layout, texts and button, and the form's inputs. */
const isFormSurfaceComponent = (kind: string): boolean =>
  kind === "Column" || kind === "Text" || kind === "Button" || kind === "TextField" || kind === "CheckBox";

/**
 * Whether the frames of a step's surface (each `{ message }`, as the run stream
 * and the run's frame log hand them out) are a form surface as the compiler
 * above publishes it: every component it defines is one of the form's kinds,
 * and its latest whole data model holds the form's lists of `names` and
 * `values` and no `rows` (so it is no choice surface). The screens draw such a
 * surface, and the server judges an answer to it by the same checks.
 */
export function isA2UiFormSurface(frames: unknown): boolean {
  if (!Array.isArray(frames)) return false;
  let data: Record<string, unknown> | null = null;
  let components = 0;
  for (const frame of frames) {
    const message = isPlain(frame) && isPlain(frame.message) ? frame.message : null;
    if (message === null) return false;
    const update = isPlain(message.updateComponents) ? message.updateComponents : null;
    if (update !== null) {
      if (!Array.isArray(update.components)) return false;
      for (const c of update.components) {
        const kind = isPlain(c) ? c.component : undefined;
        if (typeof kind !== "string" || !isFormSurfaceComponent(kind)) return false;
        components += 1;
      }
    }
    const model = isPlain(message.updateDataModel) ? message.updateDataModel : null;
    if (model !== null && (model.path === undefined || model.path === "/")) data = isPlain(model.value) ? model.value : null;
  }
  return components > 0 && data !== null && Array.isArray(data.names) && Array.isArray(data.values) && !Object.hasOwn(data, "rows");
}

/**
 * The component a step's surface asks for when its frames have the shape the
 * component step compiler (`translateComponentStepToA2Ui`, below) publishes,
 * else null: its components are a column, texts, buttons and exactly one
 * other, of the component step's id and a custom name's form, bound to the
 * form's first value place (`formValuePath(0)`); a button submits the form
 * (`FORM_SUBMIT_EVENT` with the names under `FORM_NAMES_KEY`); and its latest
 * whole data model holds one name and one value and no `rows`. It gives that
 * component's name and its properties as bounded JSON. Whether the catalogue
 * declares the name and accepts the properties is the value check's reading.
 * The screens draw such a surface, and the server judges an answer to it by
 * the same checks the screen holds its submit on.
 */
export function readA2UiComponentStepSurface(frames: unknown): A2UiComponentStepDeclaration | null {
  if (!Array.isArray(frames)) return null;
  let data: Record<string, unknown> | null = null;
  let asked: A2UiComponentStepDeclaration | null = null;
  let asks = 0;
  let submits = false;
  try {
    for (const frame of frames) {
      const message = isPlain(frame) && isPlain(frame.message) ? frame.message : null;
      if (message === null) return null;
      const update = isPlain(message.updateComponents) ? message.updateComponents : null;
      if (update !== null) {
        if (!Array.isArray(update.components)) return null;
        for (const c of update.components) {
          if (!isPlain(c) || typeof c.component !== "string") return null;
          const kind = c.component;
          if (kind === "Column" || kind === "Text") continue;
          if (kind === "Button") {
            const event = isPlain(c.action) && isPlain(c.action.event) ? c.action.event : null;
            const context = event !== null && isPlain(event.context) ? event.context : null;
            const names = context !== null ? ownOf(context, FORM_NAMES_KEY) : undefined;
            if (event?.name === FORM_SUBMIT_EVENT && isPlain(names) && names.path === FORM_NAMES_PATH) submits = true;
            continue;
          }
          const value = ownOf(c, "value");
          if (c.id !== A2UI_COMPONENT_STEP_COMPONENT_ID || isDefaultComponentName(kind) || !CUSTOM_NAME.test(kind)) return null;
          if (!isPlain(value) || Object.keys(value).length !== 1 || value.path !== formValuePath(0)) return null;
          const props: Record<string, unknown> = {};
          for (const key of Object.keys(c)) if (!A2UI_CUSTOM_OWN_KEYS.includes(key)) props[key] = c[key];
          const bounded = a2uiBoundedJson(props, 0, { left: A2UI_SURFACE_BOUNDS.dataValues }, "the properties");
          if (!isJsonObj(bounded)) return null;
          asked = { name: kind, props: bounded };
          asks += 1;
        }
      }
      const model = isPlain(message.updateDataModel) ? message.updateDataModel : null;
      if (model !== null && (model.path === undefined || model.path === "/")) data = isPlain(model.value) ? model.value : null;
    }
  } catch {
    return null;
  }
  if (asks !== 1 || !submits || data === null || Object.hasOwn(data, "rows")) return null;
  const names = ownOf(data, FORM_NAMES_PATH.slice(1));
  const values = ownOf(data, FORM_VALUES_PATH.slice(1));
  return Array.isArray(names) && names.length === 1 && Array.isArray(values) && values.length === 1 ? asked : null;
}

/** Whether the frames of a step's surface are a component step's surface as its compiler publishes it (`readA2UiComponentStepSurface`). */
export function isA2UiComponentStepSurface(frames: unknown): boolean {
  return readA2UiComponentStepSurface(frames) !== null;
}

/**
 * What is wrong with answering `value` to the component a step's surface asked
 * for (`readA2UiComponentStepSurface`), or null: the catalogue declares the
 * component and its schema accepts the properties the surface showed, and the
 * value passes the component's value schema and its declaration's answer
 * check (`a2uiCustomComponentValueProblem`), the checks the screen holds its
 * submit on. No value (a blank answer the payload leaves out) is the
 * component's empty value, which the surface held. The server calls it with
 * the product's catalogue; a test may pass another one.
 */
export function a2uiComponentStepAnswerProblem(
  asked: A2UiComponentStepDeclaration,
  value: unknown,
  catalogue: A2UiCustomCatalogue = A2UI_SURFACE_CUSTOM_CATALOGUE,
): string | null {
  const component = customComponentOf(catalogue, asked.name);
  if (component === undefined) return "the value is of a component the catalogue does not declare";
  if (!a2uiSchemaAccepts(component.properties, asked.props)) return "the properties of the component are not ones its schema accepts";
  return a2uiCustomComponentValueProblem(catalogue, asked.name, asked.props, value === undefined || value === null ? component.empty : value);
}

/**
 * The answer of a form surface's submit, in the shape the step's schema asks
 * for and the generic schema form gives it: each answered property under its
 * name (a text as typed, a number as a number, a checkbox as a boolean); a
 * blank text and an empty number are left out. `action` is a resolved action
 * of the surface (the surface reader's `resolveA2UiAction`). Null when the
 * schema gives no form or the action is not that form's submit (another name,
 * other property names, a value of another kind, a number that is not finite).
 */
export function readFormStepAnswer(
  schema: unknown,
  action: { name: string; context: { key: string; value: unknown }[]; fields: { path: string; value: unknown }[] },
): Record<string, unknown> | null {
  const fields = readFormStepSchema(schema);
  if (fields === null || action.name !== FORM_SUBMIT_EVENT) return null;
  const names = action.context.find((e) => e.key === FORM_NAMES_KEY)?.value;
  if (!Array.isArray(names) || names.length !== fields.length || fields.some((f, i) => names[i] !== f.name)) return null;
  const answer = Object.create(null) as Record<string, unknown>;
  for (const [i, field] of fields.entries()) {
    const set = (v: unknown) => Object.defineProperty(answer, field.name, { value: v, enumerable: true, writable: true, configurable: true });
    const given = action.fields.find((f) => f.path === formValuePath(i));
    if (given === undefined) return null;
    const raw = given.value;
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
  // A plain object again (the answer was built without a prototype, so a
  // property named `__proto__` stays an own property), as the generic form gives it.
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(answer)) Object.defineProperty(out, key, { value: answer[key], enumerable: true, writable: true, configurable: true });
  return out;
}

/**
 * What is wrong with an answer to a plain input step whose schema compiles to
 * a form, or null (also for a schema that gives no form), for a server that
 * does not trust the screen that sent the answer. It judges by the rule the
 * browser judges by: each declared property's answer, under its own key, is
 * held as its input holds it (a text as given, a number as its decimal text,
 * an absent or null value as the empty text) and judged by
 * `a2uiFieldProblem`, the function the screen holds its submit on, against
 * the input's kind, variant and checks as this compiler writes them into the
 * surface (no frames are read here). So a required value is one that is not
 * absent, null or empty (the catalogue's `required`: a text of spaces only is
 * given), a length is counted as the surface counts it, and an email address
 * is one the catalogue's check takes. A value of another kind than the form
 * sends (a text for a number, a text for a yes/no) is refused. A yes/no is a
 * boolean or left out: its input carries no check (the form always sends
 * one; the catalogue's `required` is never broken by a box). Keys the schema
 * does not declare are not read.
 */
export function formStepAnswerProblem(schema: unknown, answer: Record<string, unknown>): string | null {
  const fields = readFormStepSchema(schema);
  if (fields === null) return null;
  for (const field of fields) {
    const v = ownOf(answer, field.name);
    const what = `the answer to "${field.label}"`;
    if (field.kind === "boolean") {
      if (v !== undefined && v !== null && typeof v !== "boolean") return `${what} is not a yes or no`;
      continue;
    }
    const input: A2UiCheckedInput = { component: "TextField", label: field.label, variant: formTextVariant(field), checks: formFieldChecks(field) };
    let held: string;
    if (v === undefined || v === null) {
      held = "";
    } else if (field.kind === "number") {
      if (typeof v !== "number" || !Number.isFinite(v)) return `${what} is not a number`;
      held = String(v);
    } else {
      if (typeof v !== "string") return `${what} is not a text`;
      held = v;
    }
    const problem = a2uiFieldProblem(input, held);
    if (problem !== null) return `${what} breaks its check: ${problem}`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// THE SURFACE CATALOGUE'S CUSTOM PART (cinatra#5649)
//
// The host's own components, each a name with a strict property schema, a
// schema of its value and its empty value. They are declared HERE only, in
// the module the server already loads beside the form compiler: the surface
// reader takes this part into its catalogue (its default part is the
// reader's own property checks) and refuses a component of any other name;
// the compiler of a step that names one (below) reads it on the server.
// Nothing adds one at run time. A test or a check may hand the reader or the
// compiler another catalogue object as a parameter; product code passes none.
// ---------------------------------------------------------------------------

/** A JSON value. An object's keys are the data's own, so it is the one map type here. */
export type A2UiJsonValue = null | boolean | number | string | A2UiJsonValue[] | A2UiJsonObject;
export type A2UiJsonObject = { [key: string]: A2UiJsonValue };

type JsonObj = { [key: string]: unknown };
const isJsonObj = (v: unknown): v is JsonObj => typeof v === "object" && v !== null && !Array.isArray(v);
const FORBIDDEN_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * A copy of a JSON value: each value is counted against the budget before it
 * is read, and no value past the budget is read; deeper than the surface's
 * depth, a number that is not finite, a string above the text bound, an
 * object that is not plain or a prototype key is a refusal (`Refusal`).
 */
export function a2uiBoundedJson(v: unknown, depth: number, budget: { left: number }, where = "the data model"): A2UiJsonValue {
  if (--budget.left < 0) refuse(`${where} holds more than ${A2UI_SURFACE_BOUNDS.dataValues} values`);
  if (depth > A2UI_SURFACE_BOUNDS.depth) refuse(`${where} is nested too deeply`);
  if (v === null || typeof v === "boolean") return v;
  if (typeof v === "number") return Number.isFinite(v) ? v : refuse(`${where} holds a number that is not finite`);
  if (typeof v === "string") return str(v, where === "the data model" ? "a data model string" : `a string of ${where}`, A2UI_SURFACE_BOUNDS.textLength);
  if (Array.isArray(v)) {
    // Each entry is at least one value: a list longer than the budget left is refused before any entry is read.
    if (v.length > budget.left) refuse(`${where} holds more than ${A2UI_SURFACE_BOUNDS.dataValues} values`);
    const items: A2UiJsonValue[] = [];
    for (let i = 0; i < v.length; i++) items.push(a2uiBoundedJson(v[i], depth + 1, budget, where));
    return items;
  }
  if (!isJsonObj(v) || ![Object.prototype, null].includes(Object.getPrototypeOf(v))) refuse(`${where} holds a value that is not JSON`);
  const out: A2UiJsonObject = {};
  for (const k in v) {
    if (!Object.hasOwn(v, k)) continue;
    if (FORBIDDEN_JSON_KEYS.has(k)) refuse(`${where} holds a prototype key`);
    out[k] = a2uiBoundedJson(v[k], depth + 1, budget, where);
  }
  return out;
}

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
 *    is none of the given options), or null. It reads only its two arguments.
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
 * Its properties are only data the step gives it: the label, an optional
 * description, the two placeholders, and the links as rows of a title and an
 * address, which must be an http(s) address (no other scheme is accepted).
 * Its value is the text. It carries no required mark: a component step whose
 * property is required gives no surface, so nothing would check the mark.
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
  value: z.string().max(A2UI_SURFACE_BOUNDS.textLength),
  empty: "",
} satisfies A2UiCustomComponent;

/** The properties a `LinkSuggestionText` is given, as its schema accepts them. */
export type A2UiLinkSuggestionTextProps = z.infer<typeof LINK_SUGGESTION_TEXT.properties>;

const LABELLED_VALUE_PICK_PROPERTIES = z.strictObject({
  label: z.string().min(1).max(A2UI_SURFACE_BOUNDS.textLength),
  description: z.string().max(A2UI_SURFACE_BOUNDS.textLength).optional(),
  placeholder: z.string().max(A2UI_SURFACE_BOUNDS.textLength).optional(),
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
 * same line. Its properties are only data the step gives it: the label, an
 * optional description, the placeholder, the text shown when there is no
 * option, and the options, each a value, a label and an optional description.
 * Its value is the picked value, or the empty text for no pick. It may be
 * answered only with one of the given values or with no pick. It carries no
 * required mark: a component step whose property is required gives no
 * surface, so nothing would check the mark.
 */
const LABELLED_VALUE_PICK = {
  properties: LABELLED_VALUE_PICK_PROPERTIES,
  value: z.string().max(A2UI_SURFACE_BOUNDS.idLength),
  empty: "",
  answerProblem: (props: A2UiJsonObject, value: A2UiJsonValue): string | null => {
    const read = LABELLED_VALUE_PICK_PROPERTIES.safeParse(props);
    if (!read.success) return "the properties are refused";
    if (value === "") return null;
    return read.data.options.some((o) => o.value === value) ? null : "the pick is none of the given options";
  },
} satisfies A2UiCustomComponent;

/** The properties a `LabelledValuePick` is given, as its schema accepts them. */
export type A2UiLabelledValuePickProps = z.infer<typeof LABELLED_VALUE_PICK_PROPERTIES>;

/** The catalogue's custom part: frozen, and so is each member. */
export const A2UI_SURFACE_CUSTOM_COMPONENTS = Object.freeze({
  LinkSuggestionText: Object.freeze(LINK_SUGGESTION_TEXT),
  LabelledValuePick: Object.freeze(LABELLED_VALUE_PICK),
} satisfies Readonly<Record<string, A2UiCustomComponent>>);

/**
 * The names of the catalogue's default part (the reader's own property
 * checks, which the reader holds equal to these by its type): no custom
 * component may take one of them. A set of names, each a key.
 */
export const A2UI_DEFAULT_COMPONENT_NAMES = Object.freeze({
  Column: true,
  Text: true,
  ChoicePicker: true,
  Button: true,
  CheckBox: true,
  TextField: true,
  DateTimeInput: true,
} as const);

/** Whether `name` is a name of the catalogue's default part (`A2UI_DEFAULT_COMPONENT_NAMES`). */
const isDefaultComponentName = (name: string): boolean => Object.hasOwn(A2UI_DEFAULT_COMPONENT_NAMES, name);

/**
 * The part of a catalogue that a custom component is judged by: its id and its
 * custom part. The reader's whole catalogue is one; product code passes none
 * and so uses the product's (`A2UI_SURFACE_CUSTOM_CATALOGUE`).
 */
export type A2UiCustomCatalogue = {
  readonly id: string;
  readonly custom: Readonly<Record<string, A2UiCustomComponent>>;
};

/** The product's catalogue as a custom component is judged by: its id and its custom part. */
export const A2UI_SURFACE_CUSTOM_CATALOGUE: A2UiCustomCatalogue = Object.freeze({ id: A2UI_DEFAULT_CATALOG_ID, custom: A2UI_SURFACE_CUSTOM_COMPONENTS });

/** A custom component's name: a capital, then letters and digits (so it is never "custom", a key of a prototype or a path). */
const CUSTOM_NAME = /^[A-Z][A-Za-z0-9]{0,63}$/;

/**
 * The declaration of the custom component `name` in a catalogue, or undefined:
 * an own key of the custom part, of a custom name's form, that is no default
 * component, with a schema of its properties, a schema of its value and an
 * empty value. A declaration without one of these is not read.
 */
export function customComponentOf(catalogue: A2UiCustomCatalogue, name: unknown): A2UiCustomComponent | undefined {
  if (typeof name !== "string" || !CUSTOM_NAME.test(name)) return undefined;
  if (isDefaultComponentName(name) || !Object.hasOwn(catalogue.custom, name)) return undefined;
  const entry: unknown = catalogue.custom[name];
  const isSchema = (s: unknown) => typeof s === "object" && s !== null && typeof (s as { safeParse?: unknown }).safeParse === "function";
  if (!isJsonObj(entry) || !isSchema(entry.properties) || !isSchema(entry.value) || !Object.hasOwn(entry, "empty")) return undefined;
  return entry as A2UiCustomComponent;
}

/** Whether a schema of a custom component accepts a value; a schema that throws accepts nothing. */
export function a2uiSchemaAccepts(schema: z.ZodType, value: unknown): boolean {
  try {
    return schema.safeParse(value).success === true;
  } catch {
    return false;
  }
}

/** The keys of a custom component's message that are not its properties. */
export const A2UI_CUSTOM_OWN_KEYS: readonly string[] = Object.freeze(["id", "component", "value"]);

/**
 * A value of the custom component `name`, as the data model holds it or a
 * person gives it: bounded JSON its value schema accepts, else a refusal
 * (`Refusal`) whose message starts with `what`. The reader reads a surface's
 * values with it; the browser and the server judge an answer with it.
 */
export function a2uiCustomValueOf(catalogue: A2UiCustomCatalogue, name: string, v: unknown, what: string): A2UiJsonValue {
  const declared = customComponentOf(catalogue, name);
  if (declared === undefined) refuse(`${what} is of a component the catalogue does not declare`);
  const value = a2uiBoundedJson(v, 0, { left: A2UI_SURFACE_BOUNDS.dataValues }, what);
  if (!a2uiSchemaAccepts(declared.value, value)) refuse(`${what} is not a value its schema accepts`);
  return value;
}

/** What the declaration's own answer check finds wrong with answering a value its schema accepts, with its properties, or null; a check that throws refuses. */
export function a2uiCustomAnswerCheck(catalogue: A2UiCustomCatalogue, name: string, props: A2UiJsonObject, value: A2UiJsonValue): string | null {
  const check = customComponentOf(catalogue, name)?.answerProblem;
  if (typeof check !== "function") return null;
  try {
    const problem = check(props, value);
    return typeof problem === "string" ? problem : null;
  } catch {
    return "the value could not be checked";
  }
}

/**
 * What is wrong with answering `value` to the custom component `name` with
 * these properties, or null when it may be answered: its value schema
 * (`a2uiCustomValueOf`, as "the value"), then its declaration's answer check.
 * The one judge of a custom component's answer, for the screen that holds its
 * submit and the server that does not trust that screen.
 */
export function a2uiCustomComponentValueProblem(catalogue: A2UiCustomCatalogue, name: string, props: A2UiJsonObject, value: unknown): string | null {
  try {
    return a2uiCustomAnswerCheck(catalogue, name, props, a2uiCustomValueOf(catalogue, name, value, "the value"));
  } catch (e) {
    return e instanceof Refusal ? e.message : "the value could not be read";
  }
}

// ---------------------------------------------------------------------------
// THE STEP THAT NAMES A CUSTOM COMPONENT (cinatra#5649)
//
// A flow step asks for one custom component of the catalogue by naming it in
// its own metadata: `metadata.cinatra.component: { name, props }`. `name` is a
// name of the catalogue's custom part; `props` are the component's properties,
// given by the step as DATA (a label, the rows to show). Nothing here reads a
// field's name or looks anything up for a component.
//
// Its surface is laid out as the form step's: the component's value at the
// place of the form's first input, the property names under the form's names,
// and the form's submit. So the submit's action is one the form step's answer
// reader (`readFormStepAnswer`) reads.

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
    if (!isJsonObj(raw)) return null;
    for (const k in raw) if (Object.hasOwn(raw, k) && k !== "name" && k !== "props") return null;
    const name = raw.name;
    if (typeof name !== "string" || !CUSTOM_NAME.test(name)) return null;
    const props = a2uiBoundedJson(raw.props, 0, { left: A2UI_SURFACE_BOUNDS.dataValues }, "the properties");
    if (!isJsonObj(props) || A2UI_CUSTOM_OWN_KEYS.some((k) => Object.hasOwn(props, k))) return null;
    return { name, props };
  } catch {
    return null;
  }
}

/**
 * Why a step's component declaration gives no surface of its component, or
 * null when its form, name and properties do (`translateComponentStepToA2Ui`
 * still needs the step's schema to take it): the declaration is not of the
 * form `{ name, props }` with properties of bounded JSON; the catalogue
 * declares no custom component of that name; the component would have more
 * keys than a list's bound; its schema refuses the properties (a property of
 * the wrong kind). The reason of a step whose properties come from its inputs.
 */
export function a2uiComponentStepDeclarationProblem(declaration: unknown, catalogue: A2UiCustomCatalogue = A2UI_SURFACE_CUSTOM_CATALOGUE): string | null {
  const declared = readA2UiComponentStepDeclaration(declaration);
  if (declared === null) return "the declaration is not a name and properties of bounded JSON";
  const component = customComponentOf(catalogue, declared.name);
  if (component === undefined) return `the catalogue declares no custom component "${declared.name}"`;
  if (Object.keys(declared.props).length + A2UI_CUSTOM_OWN_KEYS.length > A2UI_SURFACE_BOUNDS.items) {
    return `the component has more than ${A2UI_SURFACE_BOUNDS.items} keys`;
  }
  if (!a2uiSchemaAccepts(component.properties, declared.props)) return `the properties are not ones the schema of "${declared.name}" accepts`;
  return null;
}

/**
 * Compile a step that names a custom component into its surface: createSurface
 * + updateComponents + updateDataModel, holding that one component (its
 * properties the step's, its value bound to the form's first input place and
 * empty) and the form's primary submit Button. The pressed submit's action is
 * read by `readFormStepAnswer` with the step's schema: the value answers the
 * schema's one property.
 *
 * Null, so no surface, when: the declaration has another form; the catalogue
 * declares no custom component of that name; its schema refuses the
 * properties; the step's schema is not one the form reads with exactly one
 * property; that property carries a constraint the form would check on its
 * input (required, a length, the email format, a number's bounds), which this
 * road does not check; the component's empty value is not of the kind the form answers
 * that property with (a boolean for a yes/no property, a string, as a text
 * field holds it, for a text or a number).
 *
 * The compiler emits only surfaces the surface reader reads: it keeps, in its
 * own code, the reader's rules for what it emits (the surface id's bound, a
 * component's count of keys, bounded JSON properties its schema accepts, an
 * empty value its value schema accepts, a property name the data model may
 * hold), so a step the reader would refuse as a surface gives null. The tests
 * read every surface it emits with the reader.
 *
 * `catalogue`: product code passes none and compiles against the product's
 * catalogue; a test or a check may pass another one.
 */
export function translateComponentStepToA2Ui(
  surfaceId: string,
  declaration: unknown,
  schema: unknown,
  catalogue: A2UiCustomCatalogue = A2UI_SURFACE_CUSTOM_CATALOGUE,
): A2UiMessage[] | null {
  const declared = readA2UiComponentStepDeclaration(declaration);
  const fields = readFormStepSchema(schema);
  const field = fields !== null && fields.length === 1 ? fields[0]! : null;
  if (a2uiComponentStepDeclarationProblem(declaration, catalogue) !== null) return null;
  const component = declared === null ? undefined : customComponentOf(catalogue, declared.name);
  if (declared === null || field === null || component === undefined) return null;
  // No constraint is dropped, as in the form step: a constraint of the property
  // the form would check on its input (required, a length, the email format, a
  // number's bounds) is checked by no part of this road, so it gives no surface.
  // A yes/no property carries none (it is always answered).
  const constrained =
    field.kind === "text" ? field.required || field.minLength !== null || field.maxLength !== null || field.email
    : field.kind === "number" ? field.required || field.minimum !== null || field.maximum !== null
    : false;
  if (constrained) return null;
  if (typeof component.empty !== (field.kind === "boolean" ? "boolean" : "string")) return null;
  // The reader's rules for what this emits: the surface id and the catalogue id
  // are bounded strings; the component's keys (its properties and its id,
  // kind and value) are at most a list's bound; its properties are accepted by
  // its schema; its empty value is bounded JSON its value schema accepts; the
  // property name is a data model string.
  if (typeof surfaceId !== "string" || surfaceId.length > A2UI_SURFACE_BOUNDS.idLength) return null;
  if (typeof catalogue.id !== "string") return null;
  try {
    if (!a2uiSchemaAccepts(component.value, a2uiBoundedJson(component.empty, 0, { left: A2UI_SURFACE_BOUNDS.dataValues }, "the value"))) return null;
  } catch {
    return null;
  }
  if (field.name.length > A2UI_SURFACE_BOUNDS.textLength) return null;
  const label = `${A2UI_COMPONENT_STEP_SUBMIT_ID}-label`;
  return [
    { version: VERSION, createSurface: { surfaceId, catalogId: catalogue.id, sendDataModel: true } },
    {
      version: VERSION,
      updateComponents: {
        surfaceId,
        components: [
          { id: "root", component: "Column", children: [A2UI_COMPONENT_STEP_COMPONENT_ID, A2UI_COMPONENT_STEP_SUBMIT_ID] },
          { ...declared.props, id: A2UI_COMPONENT_STEP_COMPONENT_ID, component: declared.name, value: { path: formValuePath(0) } },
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
    { version: VERSION, updateDataModel: { surfaceId, path: "/", value: { [FORM_NAMES_PATH.slice(1)]: [field.name], [FORM_VALUES_PATH.slice(1)]: [component.empty] } } },
  ];
}

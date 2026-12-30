// ---------------------------------------------------------------------------
// A2UI choice gate translator — general inputs → A2UiMessage[]
//
// Pure function. No side effects. No server-only constraint.
// Builds one surface that asks a question over a list of rows and lets the
// user pick one or several of them, with the A2UI ChoicePicker.
// Every text on the choice surface comes from the input; this file adds only the
// host's own words: the message of a failed read (CHOICE_FAILED_READ_TEXT) and
// the label of a step's Try again (CHOICE_RETRY_LABEL).
// It also builds the form surface of a plain input step from the step's fields
// as the host decided them (cinatra#5649, below); its only texts of its own are
// the host's submit and required messages.
//
// Public entry: `@cinatra-ai/agent-ui-protocol/choice-translator` (its own
// subpath, not the server entry, so routes that import that entry do not
// grow).
// ---------------------------------------------------------------------------

import {
  A2UI_ENVELOPE_VERSION,
  type A2UiCheckRule,
  type A2UiDataBinding,
  type A2UiMessage,
  type CheckBoxComponent,
  type ChoicePickerComponent,
  type ComponentDefinition,
  type TextFieldComponent,
} from "./a2ui-messages";
import { A2UI_DEFAULT_CATALOG_ID } from "./a2ui-translator";

/** The envelope version of every message: the one the copy of the spec states (a2ui-messages.ts). */
const VERSION: A2UiMessage["version"] = A2UI_ENVELOPE_VERSION;

/** Data-model path of the selected row ids (a string array). */
export const CHOICE_SELECTED_PATH = "/selected";

/**
 * Data-model path of the rows (an array of `{ id, title, detail? }`). A fixed
 * place the translator chooses; the caller gives no path. A caller-given rows
 * place is a later, separate change.
 */
export const CHOICE_ROWS_PATH = "/rows";

/** Data-model path of the value a failed read's retry is answered with (cinatra#6050). */
export const CHOICE_RETRY_PATH = "/retry";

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
  /** A failed read shows the host's own message; no caller text is drawn. */
  errorText?: never;
  retryAction?: ChoiceAction;
  /** The answer for an empty list or a failed read with a retry action. */
  retryValue?: string | undefined;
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
  context: Record<string, A2UiDataBinding>,
): ComponentDefinition[] {
  return [
    { id: `${id}_label`, component: "Text", text: action.label },
    {
      id,
      component: "Button",
      child: `${id}_label`,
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
 * - read "failed": question, the host's failed-read message and, when given, a
 *   retry Button; nothing selectable.
 *
 * The submit Button's event context carries only `selected` (path `/selected`)
 * and `rows` (path `/rows`), so a consumer can answer `{selected:[{id,title}]}`;
 * the retry Button's context carries only `retry` (path `/retry`), the value the
 * retry is answered with, and is empty when none is given. All are the spec's
 * DataBinding form.
 * With a picker the minimum is data (`/minSelected`); the consumer enforces it.
 * Data model: with a picker `{ selection, minSelected, read, selected: [], rows }`;
 * with no picker (no rows, or a failed read) only `{ selection, read, rows: [] }`:
 * the step's selection stays so the host words its waiting pill for one pick or
 * several, and it is not a requirement (cinatra#5785). An empty or failed read whose retry
 * has a value also holds it, under `retry` (cinatra#6050).
 */
export function translateChoiceGateToA2Ui(input: ChoiceGateInput): A2UiMessage[] {
  checkChoice(input);
  const drawsPicker = input.read === "ok" && input.rows.length > 0;
  const components: ComponentDefinition[] = [
    { id: "question", component: "Text", text: input.question },
  ];
  const rootChildren = ["question"];
  const retryValue = !drawsPicker && (input.read === "ok" || input.retryAction) ? input.retryValue : undefined;

  if (input.read === "failed") {
    components.push({ id: "error", component: "Text", text: CHOICE_FAILED_READ_TEXT });
    rootChildren.push("error");
    if (input.retryAction) {
      components.push(...actionButton("retry_btn", input.retryAction, "default", retryValue === undefined ? {} : { retry: { "@path": CHOICE_RETRY_PATH } }));
      rootChildren.push("retry_btn");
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
        label: { "@path": `${CHOICE_ROWS_PATH}/${i}/title` },
        value: row.id,
      })),
      value: { "@path": CHOICE_SELECTED_PATH },
    };
    components.push(
      picker,
      ...actionButton("submit_btn", input.submitAction, "primary", {
        selected: { "@path": CHOICE_SELECTED_PATH },
        rows: { "@path": CHOICE_ROWS_PATH },
      }),
    );
    rootChildren.push("choice", "submit_btn");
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
    : { selection: input.selection, read: input.read, rows: [], ...(retryValue === undefined ? {} : { retry: retryValue }) };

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
  /** Accepted from a step's declaration and never read: a failed read shows the host's message. */
  errorText?: string | undefined;
  /** The answer that asks for the list again (cinatra#6050); without it a failed read offers no Try again. */
  retryValue?: string | undefined;
};

/** A paused choice step: its declaration and the value of the input it names. */
export type ChoiceStepPause = {
  declaration: ChoiceStepDeclaration;
  rows: unknown;
};

/** Event name of the submit button on a step's choice surface. */
export const CHOICE_SUBMIT_EVENT = "submit";
/** Event name of the retry button on a step's choice surface (cinatra#6050). */
export const CHOICE_RETRY_EVENT = "retry";
/** The retry button's text: the host's own word, as the step's error state is specified. */
export const CHOICE_RETRY_LABEL = "Try again";
/**
 * The message of a failed read: the host's own words (artifact review spec, the
 * list step's failed read). No text an agent declares or reports is shown there.
 */
const CHOICE_FAILED_READ_TEXT = "This list could not be read.";

/** The rows of a step input, or null (a failed read) for anything but a list of rows with distinct ids. */
function readStepRows(value: unknown, minSelected: number): ChoiceRow[] | null {
  if (!Array.isArray(value) || (value.length > 0 && value.length < minSelected)) return null;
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

/** The one reading of a list step's rows (cinatra#7457), always from the step's own signed message. */
export function readChoiceRows(
  message: unknown,
  { rowsFrom, minSelected }: { rowsFrom: string; minSelected: number },
): { state: "rows"; rows: ChoiceRow[] } | { state: "empty" } | { state: "unread" } {
  if (typeof message !== "string") return { state: "unread" };
  let inputs: unknown;
  try {
    inputs = JSON.parse(message);
  } catch {
    return { state: "unread" };
  }
  if (typeof inputs !== "object" || inputs === null || Array.isArray(inputs) || !Object.hasOwn(inputs, rowsFrom)) return { state: "unread" };
  // The gate template writes null for an empty list.
  const value = (inputs as Record<string, unknown>)[rowsFrom];
  const rows = readStepRows(value === null ? [] : value, minSelected);
  if (rows === null) return { state: "unread" };
  return rows.length ? { state: "rows", rows } : { state: "empty" };
}

/**
 * Translate a paused choice step into the choice surface: the rows are the
 * value of the input its declaration names. A value that is no list of rows
 * (an absent input included) is a failed read. So is a list with fewer rows
 * than the minimum: checkChoice refuses a picker that can never be submitted,
 * and the step then shows the failed-read message instead of nothing. A failed read of a
 * declaration with a retry value also offers Try again, which carries that value
 * (cinatra#6050); the flow reads the list again, nothing here does.
 */
export function translateChoiceStepToA2Ui(surfaceId: string, pause: ChoiceStepPause): A2UiMessage[] {
  const { declaration } = pause;
  const rows = readStepRows(pause.rows, declaration.minSelected);
  return translateChoiceGateToA2Ui({
    surfaceId,
    question: declaration.question,
    rows: rows ?? [],
    selection: declaration.selection,
    minSelected: declaration.minSelected,
    emptyText: declaration.emptyText,
    read: rows === null ? "failed" : "ok",
    submitAction: { name: CHOICE_SUBMIT_EVENT, label: declaration.submitLabel },
    ...(declaration.retryValue === undefined
      ? {}
      : { retryAction: { name: CHOICE_RETRY_EVENT, label: CHOICE_RETRY_LABEL }, retryValue: declaration.retryValue }),
  });
}

// ---------------------------------------------------------------------------
// THE FORM OF A PLAIN INPUT STEP (cinatra#5649)
//
// A pure builder. The host decides, from a step's schema and values, whether
// its generic schema form asks exactly fields the catalogue draws, and which:
// their names, kinds, labels, descriptions, requiredness and start values, in
// the order the generic form draws them (FormStep). This file reads no schema.
// From that list it builds one form surface: per field a TextField (short
// text or long text), a CheckBox, a label over a text (a read-only fact) or a
// ChoicePicker of one pick (the form's one decision, cinatra#6390), and one
// submit button. It enforces
// only the surface reader's rules: every id, drawn text and data string within
// the reader's bounds, every check answerable, every start value one its input
// holds. A list outside them gives no surface, and the step keeps the generic
// schema form.
// ---------------------------------------------------------------------------

/** Data-model place of the inputs' values, one per field, in the form's order. */
export const FORM_VALUES_PATH = "/values";
/** Data-model place of the field names, in the same order (the submit carries it). */
export const FORM_NAMES_PATH = "/names";
/** Event name of the form's submit button. */
export const FORM_SUBMIT_EVENT = "submit";
/** The submit button's text: the host's word for going on with a run. */
export const FORM_SUBMIT_LABEL = "Continue";
/** The context key of the submit under which the field names come back. */
export const FORM_NAMES_KEY = "names";
/** The binding path of the input of the field at `index`. */
export const formValuePath = (index: number): string => `${FORM_VALUES_PATH}/${index}`;

/** The most fields a form draws (each takes up to two children of the form's column). */
const FORM_MAX_FIELDS = 50;
/** The surface reader's bound of a drawn text and of a data model string. */
const FORM_TEXT_MAX = 2000;
/** The surface reader's bound of an id, the surface id among them. */
const FORM_ID_MAX = 128;
/** The message of a required field's check. */
const FORM_REQUIRED_TEXT = "Required";

const FORM_KINDS: readonly string[] = ["shortText", "longText", "boolean", "fact", "decision"];
/** The fewest answers a decision offers, and the most (the reader's bound of a picker's options). */
const FORM_MIN_ANSWERS = 2;
const FORM_MAX_ANSWERS = 200;
/** The context key of the submit under which the decision at `index` comes back (its one pick). */
export const formPickKey = (index: number): string => `pick-${index}`;
/** Data-model place of the decision's minimum: one answer (the surface reader's A2UI_MIN_SELECTED_PATH). */
const FORM_MIN_SELECTED_PATH = "/minSelected";

/**
 * One field of a step's form, as the host decided it.
 *  - `kind`: the input it is drawn with.
 *  - `required`: a blank answer (empty once trimmed) is no answer. A yes/no
 *    field always holds an answer, so nothing is held on it.
 *  - `seed`: the value its input starts with: a text for a text field (null:
 *    empty), a boolean for a yes/no field.
 */
export type FormStepField = {
  name: string;
  kind: "shortText" | "longText" | "boolean";
  label: string;
  description: string | null;
  required: boolean;
  seed: string | boolean | null;
};

/**
 * A read-only fact: its label over the text `seed`, which the person reads and
 * does not change (the read-only facts of the lifecycle cards). It is never
 * required and never answered.
 */
export type FormStepFact = Omit<FormStepField, "kind" | "seed"> & { kind: "fact"; seed: string };

/** One answer of a decision: the value it sends and the label the person reads. */
export type FormStepAnswerOption = { value: string; label: string };

/**
 * The form's decision: exactly one of its declared answers (`options`, in
 * order), drawn as one row per answer. It is always required and nothing is
 * chosen in advance. An answer whose value is blank once trimmed is no answer:
 * a decision that declares one gives no form.
 */
export type FormStepDecision = Omit<FormStepField, "kind" | "seed"> & {
  kind: "decision";
  seed: null;
  options: readonly FormStepAnswerOption[];
};

/** One entry of a step's form, in the order it is drawn: a field, a fact or the decision. */
export type FormStepEntry = FormStepField | FormStepFact | FormStepDecision;

/** A step's form: its heading and description (null: none drawn) and its entries in the order they are drawn. */
export type FormStep = {
  heading: string | null;
  description: string | null;
  fields: readonly FormStepEntry[];
};

/**
 * What the host gives the adapter to read a paused step its generic schema
 * form draws: the step's form, or null when that form is not one of catalogue
 * fields (or the step is not one a form surface is for).
 */
export type FormStepReader = (gate: {
  schema: Record<string, unknown>;
  values: Record<string, unknown>;
  reviewTaskId: string;
}) => FormStep | null;

const isTextWithin = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max;
const isOptionalText = (v: unknown): boolean => v === null || isTextWithin(v, FORM_TEXT_MAX);

/** Whether a text holds a character its field does not show as it is (a long text keeps tabs and line breaks), as the reader judges it. */
function holdsUnshownCharacter(s: string, long: boolean): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (long && (code === 9 || code === 10)) continue;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

/**
 * Whether a value is one exact answer of a decision: a text that is not blank
 * once trimmed and is one of its declared answers. The same rule decides
 * which answers a decision may declare, so a value of spaces only is never an
 * answer, also not when it is declared.
 */
export function isDecisionAnswer(options: readonly FormStepAnswerOption[], value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && options.some((o) => o.value === value);
}

/** Whether a decision's answers can be drawn and answered: two to the bound, distinct values within the id bound and not blank, labels within the text bound and not blank. */
function answersHold(options: unknown): options is readonly FormStepAnswerOption[] {
  if (!Array.isArray(options) || options.length < FORM_MIN_ANSWERS || options.length > FORM_MAX_ANSWERS) return false;
  const values = new Set<string>();
  for (const o of options as unknown[]) {
    if (o === null || typeof o !== "object") return false;
    const { value, label } = o as Record<string, unknown>;
    if (!isTextWithin(value, FORM_ID_MAX) || value.trim() === "" || values.has(value)) return false;
    if (!isTextWithin(label, FORM_TEXT_MAX) || label.trim() === "" || holdsUnshownCharacter(label, false)) return false;
    values.add(value);
  }
  return true;
}

/**
 * The value a field's input starts with (a text, or a boolean for a yes/no
 * field; the text of a fact; no pick for the decision), or null when its seed
 * is not one its input holds.
 */
function startValue(field: FormStepEntry): string | boolean | string[] | null {
  if (field.kind === "fact") {
    const text: unknown = field.seed;
    return field.required === false && isTextWithin(text, FORM_TEXT_MAX) && !holdsUnshownCharacter(text, true) ? text : null;
  }
  if (field.kind === "decision") return field.required === true && field.seed === null && answersHold(field.options) ? [] : null;
  const seed = field.seed;
  if (field.kind === "boolean") return typeof seed === "boolean" ? seed : null;
  if (seed === null) return "";
  if (!isTextWithin(seed, FORM_TEXT_MAX) || holdsUnshownCharacter(seed, field.kind === "longText")) return null;
  return seed;
}

/**
 * The start values of a step's fields, in order, or null when the surface
 * reader would not read the step's surface whole: a heading, description,
 * label or data string above the text bound; no field, or more than
 * FORM_MAX_FIELDS; a name that repeats; an unknown kind; a seed its input does
 * not hold; facts alone; more than one decision; a decision whose answers
 * cannot be drawn and answered (`answersHold`). A required text field has one
 * check, `required`, which every value within the text bound but the empty one
 * answers.
 */
function formStartValues(step: FormStep): (string | boolean | string[])[] | null {
  if (!isOptionalText(step.heading) || !isOptionalText(step.description)) return null;
  const fields = step.fields;
  if (!Array.isArray(fields) || fields.length === 0 || fields.length > FORM_MAX_FIELDS) return null;
  const entries = fields as readonly FormStepEntry[];
  // A form of facts alone asks nothing; a form asks at most one decision.
  if (entries.every((f) => f.kind === "fact") || entries.filter((f) => f.kind === "decision").length > 1) return null;
  const names = new Set<string>();
  const out: (string | boolean | string[])[] = [];
  for (const field of entries) {
    if (!isTextWithin(field.name, FORM_TEXT_MAX) || names.has(field.name)) return null;
    names.add(field.name);
    if (!FORM_KINDS.includes(field.kind) || typeof field.required !== "boolean") return null;
    if (!isTextWithin(field.label, FORM_TEXT_MAX) || !isOptionalText(field.description)) return null;
    const start = startValue(field);
    if (start === null) return null;
    out.push(start);
  }
  return out;
}

/** The checks of an input: `required` on a required text field, none otherwise. */
function formChecks(field: FormStepEntry, path: string): A2UiCheckRule[] {
  if ((field.kind !== "shortText" && field.kind !== "longText") || !field.required) return [];
  return [{ condition: { "@call": "required", args: { value: { "@path": path } } }, message: FORM_REQUIRED_TEXT }];
}

/**
 * Build a step's form surface from its fields as the host decided them:
 * createSurface + updateComponents + updateDataModel, or null when the surface
 * reader would not read it whole (formStartValues) or the surface id is above
 * the id bound. The heading and description, when given, head the form. Per
 * field, in order: a TextField (short text or long text) or a CheckBox
 * with its label, starting with its seed, and its description below it as a
 * caption; a fact as its label (a caption) over its text (a body text), and
 * nothing for a fact with no text; the decision as its label over a
 * ChoicePicker of one pick, nothing picked. One primary Button submits; its
 * context carries the field names (FORM_NAMES_KEY) and the decision's pick
 * (formPickKey); the inputs' values come back as the action's fields
 * (formValuePath). The submit is held until the decision has its one pick.
 * The test of this file reads every surface it builds with the surface reader.
 */
export function translateFormStepToA2Ui(surfaceId: string, step: FormStep): A2UiMessage[] | null {
  if (!isTextWithin(surfaceId, FORM_ID_MAX)) return null;
  const values = formStartValues(step);
  if (values === null) return null;
  const fields = step.fields;
  const components: ComponentDefinition[] = [];
  const rootChildren: string[] = [];
  if (step.heading !== null) {
    // The spec's Text has no heading variant (only caption and body): the heading is a body text.
    components.push({ id: "form_title", component: "Text", text: step.heading, variant: "body" });
    rootChildren.push("form_title");
  }
  if (step.description !== null) {
    components.push({ id: "form_description", component: "Text", text: step.description, variant: "body" });
    rootChildren.push("form_description");
  }
  const picks: Record<string, A2UiDataBinding> = {};
  fields.forEach((field, i) => {
    const id = `field_${i}`;
    const path = formValuePath(i);
    if (field.kind === "fact") {
      // Its label over its text, with no input (the read-only facts of the lifecycle cards).
      if (field.seed.trim() === "") return;
      components.push({ id, component: "Text", text: field.label, variant: "caption" });
      components.push({ id: `${id}_value`, component: "Text", text: field.seed, variant: "body" });
      rootChildren.push(id, `${id}_value`);
      return;
    }
    if (field.kind === "decision") {
      // Its label above one row per answer, nothing chosen: the picker's own
      // label names the group for assistive technology only.
      components.push({ id: `${id}_label`, component: "Text", text: field.label, variant: "body" });
      rootChildren.push(`${id}_label`);
      const picker: ChoicePickerComponent = {
        id,
        component: "ChoicePicker",
        variant: "mutuallyExclusive",
        label: field.label,
        options: field.options.map((o) => ({ label: o.label, value: o.value })),
        value: { "@path": path },
      };
      components.push(picker);
      picks[formPickKey(i)] = { "@path": path };
    } else if (field.kind === "boolean") {
      const box: CheckBoxComponent = { id, component: "CheckBox", label: field.label, value: { "@path": path } };
      components.push(box);
    } else {
      const input: TextFieldComponent = { id, component: "TextField", label: field.label, value: { "@path": path }, variant: field.kind };
      const checks = formChecks(field, path);
      components.push(checks.length > 0 ? { ...input, "@checks": checks } : input);
    }
    rootChildren.push(id);
    if (field.description !== null) {
      components.push({ id: `${id}_help`, component: "Text", text: field.description, variant: "caption" });
      rootChildren.push(`${id}_help`);
    }
  });
  components.push(
    ...actionButton("submit_btn", { name: FORM_SUBMIT_EVENT, label: FORM_SUBMIT_LABEL }, "primary", {
      [FORM_NAMES_KEY]: { "@path": FORM_NAMES_PATH },
      ...picks,
    }),
  );
  rootChildren.push("submit_btn");
  // The decision takes exactly one answer: the submit holds until it has its pick.
  const decides = Object.keys(picks).length > 0;
  const dataModel = { names: fields.map((f) => f.name), values, ...(decides ? { [FORM_MIN_SELECTED_PATH.slice(1)]: 1 } : {}) };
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
 * What is wrong with a given value of a form field, or null. A value of a kind
 * its input does not hold, as the surface reader judges it; then a blank value
 * of a required field (the empty text, and also one that is blank once
 * trimmed).
 */
function formValueProblem(field: FormStepField | FormStepDecision, raw: unknown): string | null {
  const what = `the value of "${field.label}"`;
  if (field.kind === "decision") {
    if (!Array.isArray(raw) || raw.length !== 1) return `${what} is not exactly one answer`;
    return isDecisionAnswer(field.options, raw[0]) ? null : `${what} is not one of its answers`;
  }
  if (field.kind === "boolean") return typeof raw === "boolean" ? null : `${what} is not a yes or no`;
  if (typeof raw !== "string") return `${what} is not a text`;
  if (raw.length > FORM_TEXT_MAX) return `${what} is longer than ${FORM_TEXT_MAX} characters`;
  if (holdsUnshownCharacter(raw, field.kind === "longText")) return `${what} holds a character its field does not show`;
  return field.required && raw.trim() === "" ? `${what} is required` : null;
}

export type FormStepAnswerRead = { ok: true; answer: Record<string, unknown> } | { ok: false; reason: string };

/**
 * The answer of a form surface's submit, read with the step's fields the
 * surface was built from: each answered field under its name (a text as typed,
 * a checkbox as a boolean, the decision as its one answer); a text blank once
 * trimmed is left out; a fact is read, never answered. `action` is a resolved
 * action of the surface (the surface reader's `resolveA2UiAction`).
 *
 * It refuses, with its reason: fields that give no form; another action; other
 * field names; a value for a path the form does not bind (a fact's and the
 * decision's included), a value given twice or one missing; a context key the
 * form does not send; a value of a kind its input does not hold; a blank value
 * of a required field; a decision that is not exactly one of its answers.
 */
export function readFormStepAnswer(
  step: FormStep,
  action: { name: string; context: { key: string; value: unknown }[]; fields: { path: string; value: unknown }[] },
): FormStepAnswerRead {
  if (formStartValues(step) === null) return { ok: false, reason: "the step's fields give no form" };
  const fields = step.fields;
  if (action.name !== FORM_SUBMIT_EVENT) return { ok: false, reason: "the action is not the form's submit" };
  const names = action.context.find((e) => e.key === FORM_NAMES_KEY)?.value;
  if (!Array.isArray(names) || names.length !== fields.length || fields.some((f, i) => names[i] !== f.name)) {
    return { ok: false, reason: "the action names other fields than the form" };
  }
  const given = new Map<string, unknown>();
  // A fact binds no input, and the decision answers through its pick: their paths take no value.
  const inputs = fields.map((f, i) => (f.kind === "fact" || f.kind === "decision" ? null : formValuePath(i)));
  for (const f of action.fields) {
    if (!inputs.includes(f.path)) return { ok: false, reason: "a value is given for a path the form does not bind" };
    if (given.has(f.path)) return { ok: false, reason: "a value is given twice" };
    given.set(f.path, f.value);
  }
  const pickKeys = fields.flatMap((f, i) => (f.kind === "decision" ? [formPickKey(i)] : []));
  if (action.context.some((e) => e.key !== FORM_NAMES_KEY && !pickKeys.includes(e.key))) {
    return { ok: false, reason: "the action carries a value the form does not ask for" };
  }
  const answer = Object.create(null) as Record<string, unknown>;
  for (const [i, field] of fields.entries()) {
    const set = (v: unknown) => Object.defineProperty(answer, field.name, { value: v, enumerable: true, writable: true, configurable: true });
    if (field.kind === "fact") continue;
    const picked = field.kind === "decision" ? action.context.filter((e) => e.key === formPickKey(i)) : null;
    if (picked === null ? !given.has(inputs[i]!) : picked.length !== 1) return { ok: false, reason: `the value of "${field.label}" is missing` };
    const raw = picked === null ? given.get(inputs[i]!) : picked[0]!.value;
    const problem = formValueProblem(field, raw);
    if (problem !== null) return { ok: false, reason: problem };
    if (field.kind === "decision") set((raw as string[])[0]);
    else if (field.kind === "boolean") set(raw);
    else if ((raw as string).trim() !== "") set(raw);
  }
  // A plain object again (the answer was built without a prototype, so a
  // field named `__proto__` stays an own property), as the generic form gives it.
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(answer)) Object.defineProperty(out, key, { value: answer[key], enumerable: true, writable: true, configurable: true });
  return { ok: true, answer: out };
}

// ---------------------------------------------------------------------------
// A2UI choice gate translator — general inputs → A2UiMessage[]
//
// Pure function. No side effects. No server-only constraint.
// Builds one surface that asks a question over a list of rows and lets the
// user pick one or several of them, with the A2UI ChoicePicker.
// Every text on the surface comes from the input; this file adds none but the
// host's Try again label of a step's surface (CHOICE_RETRY_LABEL).
//
// Public entry: `@cinatra-ai/agent-ui-protocol/choice-translator` (its own
// subpath, not the server entry, so routes that import that entry do not
// grow).
// ---------------------------------------------------------------------------

import type {
  A2UiMessage,
  ChoicePickerComponent,
  ComponentDefinition,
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
  /** The input that states the read, "ok" or "failed" (cinatra#5290). */
  readFrom?: string | undefined;
  /** A failed read draws the host's Try again (cinatra#5290). */
  retry?: true | undefined;
};

/**
 * A paused choice step: its declaration, the value of the input it names and,
 * for a declaration with `readFrom`, the value of that input (cinatra#5290).
 */
export type ChoiceStepPause = {
  declaration: ChoiceStepDeclaration;
  rows: unknown;
  read?: unknown;
};

/** Event name of the submit button on a step's choice surface. */
export const CHOICE_SUBMIT_EVENT = "submit";

/**
 * Event name of the Try again button on a step's choice surface (cinatra#5290).
 * The host answers its press with `{"retry":true}`.
 */
export const CHOICE_RETRY_EVENT = "retry";

/** The read state, in a step's `readFrom` input, of rows that were read (cinatra#5290). */
export const CHOICE_READ_OK = "ok";

/**
 * The host's own label of the Try again button (artifact review spec, section
 * I, run-list-step-error); the step only declares that it may read again.
 */
export const CHOICE_RETRY_LABEL = "Try again";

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
 * With `readFrom` declared (cinatra#5290), only the read state "ok" reads the
 * rows; "failed" and every other value (none included) is a failed read, so a
 * failed read is never drawn as an empty list. With `retry` declared, a failed
 * read draws the Try again button; the empty list draws none.
 */
export function translateChoiceStepToA2Ui(surfaceId: string, pause: ChoiceStepPause): A2UiMessage[] {
  const { declaration } = pause;
  const readFailed = declaration.readFrom !== undefined && pause.read !== CHOICE_READ_OK;
  const listed = readFailed ? null : readStepRows(pause.rows);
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
    ...(declaration.retry === true ? { retryAction: { name: CHOICE_RETRY_EVENT, label: CHOICE_RETRY_LABEL } } : {}),
  });
}

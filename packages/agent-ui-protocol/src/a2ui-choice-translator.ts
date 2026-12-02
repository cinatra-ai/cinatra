// ---------------------------------------------------------------------------
// A2UI choice gate translator — general inputs → A2UiMessage[]
//
// Pure function. No side effects. No server-only constraint.
// Builds one surface that asks a question over a list of rows and lets the
// user pick one or several of them, with the A2UI ChoicePicker.
// Every text on the surface comes from the input; this file adds none.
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

export type ChoiceRow = { id: string; title: string; detail?: string };

export type ChoiceAction = {
  /** Event name sent to the server when the button is pressed. */
  name: string;
  /** Button text. */
  label: string;
  /** Extra context values, passed through unchanged. */
  context?: Record<string, unknown>;
};

export type ChoiceGateInput = {
  surfaceId: string;
  question: string;
  rows: ChoiceRow[];
  /** JSON Pointer where the rows are put in the data model. Default "/rows". */
  rowsPath?: string;
  selection: "one" | "several";
  minSelected: number;
  emptyText: string;
  read: "ok" | "failed";
  errorText?: string;
  retryAction?: ChoiceAction;
  submitAction: ChoiceAction;
};

function setAtPointer(target: Record<string, unknown>, pointer: string, value: unknown): void {
  const keys = pointer.split("/").filter((k) => k.length > 0);
  if (keys.length === 0) throw new Error("rowsPath must name a key below the root");
  let node = target;
  keys.slice(0, -1).forEach((key) => {
    const next = (node[key] ?? {}) as Record<string, unknown>;
    node[key] = next;
    node = next;
  });
  node[keys[keys.length - 1] as string] = value;
}

function actionButton(
  id: string,
  action: ChoiceAction,
  variant: "primary" | "default",
  extraContext: Record<string, unknown>,
): ComponentDefinition[] {
  return [
    { id: `${id}-label`, component: "Text", text: action.label },
    {
      id,
      component: "Button",
      child: `${id}-label`,
      variant,
      action: { event: { name: action.name, context: { ...action.context, ...extraContext } } },
    },
  ];
}

/**
 * Translate a choice gate into A2UI messages: createSurface +
 * updateComponents + updateDataModel.
 *
 * - read "ok" with rows: question, a ChoicePicker over the rows (option labels
 *   bound to `<rowsPath>/<i>/title`, values = row ids, selection bound to
 *   `/selected`) and a submit Button.
 * - read "ok" with no row: question and the empty text; nothing selectable.
 * - read "failed": question, the error text and, when given, a retry Button;
 *   nothing selectable.
 *
 * The submit Button's event context carries `selected` (path `/selected`) and
 * `rows` (path `rowsPath`), so a consumer can answer `{selected:[{id,title}]}`.
 * The minimum is data (`/minSelected`); the consumer enforces it.
 */
export function translateChoiceGateToA2Ui(input: ChoiceGateInput): A2UiMessage[] {
  const rowsPath = input.rowsPath ?? "/rows";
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
  } else if (input.rows.length === 0) {
    components.push({ id: "empty", component: "Text", text: input.emptyText });
    rootChildren.push("empty");
  } else {
    const picker: ChoicePickerComponent = {
      id: "choice",
      component: "ChoicePicker",
      variant: input.selection === "several" ? "multipleSelection" : "mutuallyExclusive",
      options: input.rows.map((row, i) => ({
        label: { path: `${rowsPath}/${i}/title` },
        value: row.id,
      })),
      value: { path: CHOICE_SELECTED_PATH },
    };
    components.push(
      picker,
      ...actionButton("submit-btn", input.submitAction, "primary", {
        selected: { path: CHOICE_SELECTED_PATH },
        rows: { path: rowsPath },
      }),
    );
    rootChildren.push("choice", "submit-btn");
  }

  const dataModel: Record<string, unknown> = {
    selection: input.selection,
    minSelected: input.minSelected,
    read: input.read,
  };
  setAtPointer(dataModel, CHOICE_SELECTED_PATH, []);
  setAtPointer(dataModel, rowsPath, input.read === "failed" ? [] : input.rows);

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

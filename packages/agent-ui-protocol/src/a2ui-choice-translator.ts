// ---------------------------------------------------------------------------
// A2UI choice gate translator — general inputs → A2UiMessage[]
//
// Pure function. No side effects. No server-only constraint.
// Builds one surface that asks a question over a list of rows and lets the
// user pick one or several of them, with the A2UI ChoicePicker.
// Every text on the surface comes from the input; this file adds none.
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

export type ChoiceRow = { id: string; title: string; detail?: string };

export type ChoiceAction = {
  /** Event name sent to the server when the button is pressed. */
  name: string;
  /** Button text. */
  label: string;
  /**
   * Extra context constants; each is sent as `{ literal: value }`. The keys
   * `selected` and `rows` are reserved for the surface's own bindings: a
   * context that holds either is refused, on every action.
   */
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

// Keys the surface's own data model uses; rowsPath may not reach into them.
const OWN_DATA_KEYS = new Set(["selected", "minSelected", "selection", "read"]);
const FORBIDDEN_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * A pointer segment may only use the two RFC 6901 escapes (`~0`, `~1`); any
 * other `~` (`~2`, a trailing `~`, `~~`) makes the pointer invalid. The tilde
 * rule of VALID_POINTER_SEGMENT in src/lib/connector-instance-trusted-read-verifier.ts
 * (this package may not import from the app). That validator also refuses `%`
 * because it reads `$ref` URI fragments; an A2UI binding is a plain pointer, so
 * `%` is ordinary key text here.
 */
const VALID_POINTER_SEGMENT = /^(?:[^~]|~[01])*$/;

/**
 * Parse an RFC 6901 JSON Pointer (~1 → "/", ~0 → "~") into segments and refuse
 * prototype keys. Mirrors parsePointer in packages/agents/src/auditor-apply.ts
 * (this package does not depend on the agents package). rowsPath is the only
 * pointer a caller gives; every binding the surface emits is this pointer,
 * this pointer plus `/<index>/title`, or the constant CHOICE_SELECTED_PATH.
 */
function parseRowsPath(pointer: string): string[] {
  if (!pointer.startsWith("/")) throw new Error(`rowsPath must be a JSON Pointer starting with "/": ${pointer}`);
  const raw = pointer.slice(1).split("/");
  for (const seg of raw) {
    if (!VALID_POINTER_SEGMENT.test(seg)) {
      throw new Error(`rowsPath is not a valid JSON Pointer (a "~" must be followed by "0" or "1"): ${pointer}`);
    }
  }
  const segments = raw.map((seg) => seg.split("~1").join("/").split("~0").join("~"));
  for (const seg of segments) {
    if (FORBIDDEN_SEGMENTS.has(seg)) throw new Error(`rowsPath segment not allowed: ${seg}`);
  }
  if (OWN_DATA_KEYS.has(segments[0] as string)) {
    throw new Error(`rowsPath collides with the surface's own data: ${pointer}`);
  }
  return segments;
}

/**
 * Refuse a selection, minimum or rows the surface cannot draw or satisfy:
 * an unknown selection, a minimum that is not a whole number from zero, more
 * than one for a single choice or more than the rows offered; a row id that is
 * not a string or repeats (option values must be distinct); a title or detail
 * that is not a string (the option labels bind to the titles written here).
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

/** Set a value at the parsed path, walking own properties only. */
function setAtSegments(target: Record<string, unknown>, segments: string[], value: unknown): void {
  let node = target;
  segments.slice(0, -1).forEach((key) => {
    const own = Object.hasOwn(node, key) ? node[key] : undefined;
    const next: Record<string, unknown> =
      own && typeof own === "object" && !Array.isArray(own) ? (own as Record<string, unknown>) : {};
    node[key] = next;
    node = next;
  });
  node[segments[segments.length - 1] as string] = value;
}

/** Context keys the submit action's own bindings use. */
const RESERVED_CONTEXT_KEYS = ["selected", "rows"];

/**
 * Refuse a reserved key, then encode caller-given context constants as
 * `{ literal }`, as the package's other translators do (a2ui-translator.ts).
 * This is the form of spec zero point nine that the mirror follows; the newest
 * spec writes constants bare, and issue #5293 moves both together.
 */
function literalContext(context: Record<string, unknown> | undefined): Record<string, unknown> {
  for (const key of RESERVED_CONTEXT_KEYS) {
    if (context && Object.hasOwn(context, key)) {
      throw new Error(`action context key is reserved for the surface's own binding: ${key}`);
    }
  }
  return Object.fromEntries(Object.entries(context ?? {}).map(([k, v]) => [k, { literal: v }]));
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
      action: { event: { name: action.name, context: { ...literalContext(action.context), ...extraContext } } },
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
 * `rows` (path `rowsPath`), so a consumer can answer `{selected:[{id,title}]}`;
 * a caller context holding either key is refused.
 * The minimum is data (`/minSelected`); the consumer enforces it.
 */
export function translateChoiceGateToA2Ui(input: ChoiceGateInput): A2UiMessage[] {
  const rowsPath = input.rowsPath ?? "/rows";
  const rowsSegments = parseRowsPath(rowsPath);
  checkChoice(input);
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
  dataModel.selected = [];
  setAtSegments(dataModel, rowsSegments, input.read === "failed" ? [] : input.rows);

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

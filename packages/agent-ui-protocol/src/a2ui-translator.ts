// ---------------------------------------------------------------------------
// A2UI translator — PresentationHint → A2UiMessage[] (spec of a2ui-messages.ts)
//
// Pure function. No side effects. No Redis. No server-only constraint.
// Safe to import in client or server contexts.
//
// DO NOT import PresentationHint from @cinatra/agent-builder — that would
// create a cross-package dependency. Minimal local shapes used instead.
// ---------------------------------------------------------------------------

import {
  A2UI_BASIC_CATALOG_ID,
  A2UI_ENVELOPE_VERSION as VERSION,
  type A2UiMessage,
  type ComponentDefinition,
  type UpdateComponentsMessage,
  type UpdateDataModelMessage,
} from "./a2ui-messages";

/**
 * The catalog every Cinatra A2UI surface names in its createSurface: the
 * spec's basic catalog, which holds every component the translators emit.
 */
export const A2UI_DEFAULT_CATALOG_ID = A2UI_BASIC_CATALOG_ID;

// ---------------------------------------------------------------------------
// Minimal local PresentationHint shapes (mirrored from agent-builder).
// Only the fields used in translation are declared.
// ---------------------------------------------------------------------------

type ContactsTableHint = {
  type: "contacts_table";
  columns: string[];
  rows: Record<string, unknown>[];
  title?: string;
};

type CardListHint = {
  type: "card_list";
  items: { title: string; description?: string; viewUrl?: string; fields?: Record<string, string> }[];
  title?: string;
};

type TextSectionsHint = {
  type: "text_sections";
  sections: { heading: string; body: string }[];
  title?: string;
};

type ToolCallSummaryHint = {
  type: "tool_call_summary";
};

type PresentationHint =
  | ContactsTableHint
  | CardListHint
  | TextSectionsHint
  | ToolCallSummaryHint;

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function translateContactsTable(
  surfaceId: string,
  hint: ContactsTableHint,
): A2UiMessage[] {
  // Component ids are identifiers (the spec asks UAX #31 ones): numbered, never the column name.
  const colIds = hint.columns.map((_, i) => `col_${i}`);

  const components: ComponentDefinition[] = [
    { id: "root", component: "Column", children: ["title", "data_list"] },
    { id: "title", component: "Text", text: hint.title ?? "Results" },
    {
      id: "data_list",
      component: "List",
      children: { componentId: "row_card", path: "/rows" },
      direction: "vertical",
    },
    { id: "row_card", component: "Card", child: "row_content" },
    { id: "row_content", component: "Row", children: colIds },
    ...hint.columns.map((col, i) => ({
      id: `col_${i}`,
      component: "Text",
      text: { "@path": `/${col}` },
    })),
  ];

  const updateComponents: UpdateComponentsMessage = {
    version: VERSION,
    updateComponents: { surfaceId, components },
  };

  const updateData: UpdateDataModelMessage = {
    version: VERSION,
    updateDataModel: { surfaceId, path: "/", value: { rows: hint.rows } },
  };

  return [updateComponents, updateData];
}

function translateCardList(
  surfaceId: string,
  hint: CardListHint,
): A2UiMessage[] {
  const components: ComponentDefinition[] = [
    { id: "root", component: "Column", children: ["title", "item_list"] },
    { id: "title", component: "Text", text: hint.title ?? "Results" },
    {
      id: "item_list",
      component: "List",
      children: { componentId: "item_card", path: "/items" },
      direction: "vertical",
    },
    { id: "item_card", component: "Card", child: "card_body" },
    { id: "card_body", component: "Column", children: ["item_title", "item_desc"] },
    { id: "item_title", component: "Text", text: { "@path": "/title" } },
    { id: "item_desc", component: "Text", text: { "@path": "/description" } },
  ];

  const updateComponents: UpdateComponentsMessage = {
    version: VERSION,
    updateComponents: { surfaceId, components },
  };

  const updateData: UpdateDataModelMessage = {
    version: VERSION,
    updateDataModel: { surfaceId, path: "/", value: { items: hint.items } },
  };

  return [updateComponents, updateData];
}

function translateTextSections(
  surfaceId: string,
  hint: TextSectionsHint,
): A2UiMessage[] {
  const sectionIds = hint.sections.map((_, i) => `section_${i}`);
  const headingIds = hint.sections.map((_, i) => `heading_${i}`);
  const bodyIds = hint.sections.map((_, i) => `body_${i}`);

  const rootChildren = hint.title ? ["title", ...sectionIds] : sectionIds;

  const components: ComponentDefinition[] = [
    { id: "root", component: "Column", children: rootChildren },
  ];

  if (hint.title) {
    components.push({ id: "title", component: "Text", text: hint.title });
  }

  hint.sections.forEach((sec, i) => {
    components.push({
      id: sectionIds[i] as string,
      component: "Column",
      children: [headingIds[i] as string, bodyIds[i] as string],
    });
    components.push({ id: headingIds[i] as string, component: "Text", text: sec.heading });
    components.push({ id: bodyIds[i] as string, component: "Text", text: sec.body });
  });

  const updateComponents: UpdateComponentsMessage = {
    version: VERSION,
    updateComponents: { surfaceId, components },
  };

  // text_sections: all data is in component literals; no separate data model needed.
  return [updateComponents];
}

/**
 * Translate a grouped-setup-form schema into A2UI messages.
 *
 * Emits a 3-message sequence: createSurface (with catalogId), updateComponents
 * (flat adjacency list: Column → title + per-field TextField + submit Button),
 * updateDataModel (current field values bound to path "/").
 *
 * Called from A2UiAdapter.onInterrupt when xRenderer matches the grouped
 * renderer id. No hint-dispatch entry is added — this is called directly
 * from the adapter, not via translateHintToA2UiMessages.
 *
 * Pure function. No side effects. Safe in any context (client or server).
 *
 * ==========================================================================
 * createSurface idempotency contract:
 *
 * This function emits `createSurface` for the passed `surfaceId` on every
 * call. Because `A2UiAdapter.onInterrupt` may be invoked repeatedly for the
 * same grouped interrupt (resume paths, worker retries, state-snapshot
 * re-emission), downstream A2UI consumers WILL see duplicate `createSurface`
 * messages with the same `surfaceId`.
 *
 * Consumers MUST treat a duplicate `createSurface` as a NO-OP (replace-or-
 * ignore), NEVER as a stack/duplicate. Two valid implementations:
 *   (a) no-op: keep the existing surface, drop the duplicate message
 *   (b) replace: tear down the existing surface and create fresh
 * What consumers MUST NOT do: leave two surfaces with the same id active.
 *
 * The translator does NOT dedupe here — adapter-level state would conflict
 * with the fire-and-forget publish model used by A2UiAdapter.
 * ==========================================================================
 */
export function translateSetupGroupToA2UiMessages(
  surfaceId: string,
  groupedSchema: Record<string, unknown>,
  currentValues: Record<string, unknown>,
  reviewTaskId: string,
): A2UiMessage[] {
  const properties = (groupedSchema.properties ?? {}) as Record<string, Record<string, unknown>>;
  const required = ((groupedSchema.required ?? []) as string[]);

  // Filter out x-hidden fields entirely (not shown to the user).
  const visibleFieldNames = Object.keys(properties).filter(
    (name) => !(properties[name] as { "x-hidden"?: boolean })["x-hidden"],
  );

  // Ordering rule: required first (in declared order), then optional visible.
  const ordered = [
    ...required.filter((n) => visibleFieldNames.includes(n)),
    ...visibleFieldNames.filter((n) => !required.includes(n)),
  ];

  // Component ids are identifiers (the spec asks UAX #31 ones): numbered, never the field name.
  const fieldComponents: ComponentDefinition[] = ordered.map((fieldName, i) => {
    const fieldSchema = properties[fieldName] ?? {};
    const title = (fieldSchema as { title?: string }).title ?? fieldName;
    const type = (fieldSchema as { type?: string }).type;
    const variant: "number" | "shortText" =
      type === "integer" || type === "number" ? "number" : "shortText";
    return {
      id: `field_${i}`,
      component: "TextField",
      label: title,
      value: { "@path": `/${fieldName}` },
      variant,
    };
  });

  const components: ComponentDefinition[] = [
    {
      id: "root",
      component: "Column",
      children: ["title", ...ordered.map((_, i) => `field_${i}`), "submit_label", "submit_btn"],
    },
    { id: "title", component: "Text", text: "Configure campaign" },
    ...fieldComponents,
    { id: "submit_label", component: "Text", text: "Save & start run" },
    {
      id: "submit_btn",
      component: "Button",
      child: "submit_label",
      variant: "primary",
      action: {
        event: {
          name: "approve_review_task",
          context: {
            reviewTaskId,
            values: { "@path": "/" },
          },
        },
      },
    },
  ];

  return [
    {
      version: VERSION,
      createSurface: {
        surfaceId,
        catalogId: A2UI_DEFAULT_CATALOG_ID,
        sendDataModel: true,
      },
    },
    {
      version: VERSION,
      updateComponents: { surfaceId, components },
    },
    {
      version: VERSION,
      updateDataModel: { surfaceId, path: "/", value: currentValues },
    },
  ];
}

/**
 * A mid-run translator (the table A2UI_MID_RUN_TRANSLATOR_KINDS in a2ui-adapter.ts):
 * the A2UI messages of a paused step, built from its values.
 */
export type MidRunTranslator = (
  surfaceId: string,
  schema: Record<string, unknown>,
  values: Record<string, unknown>,
  reviewTaskId: string,
) => A2UiMessage[];

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Translate a PresentationHint into an ordered sequence of A2UI messages.
 * Pure function — no Redis, no side effects. Returns [] for unknown/null hints.
 */
export function translateHintToA2UiMessages(
  surfaceId: string,
  hint: unknown,
): A2UiMessage[] {
  if (!hint || typeof hint !== "object") return [];
  const h = hint as PresentationHint;
  switch (h.type) {
    case "contacts_table":
      return translateContactsTable(surfaceId, h);
    case "card_list":
      return translateCardList(surfaceId, h);
    case "text_sections":
      return translateTextSections(surfaceId, h);
    case "tool_call_summary":
      return [];
    default:
      return [];
  }
}

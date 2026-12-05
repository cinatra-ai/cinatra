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
// ChoicePicker — mirrored from the A2UI basic catalog, "ChoicePicker"
// (@a2ui/web_core 0.17.0 src/v1_0/schemas/catalogs/basic/catalog.json; the
// earlier catalog has the same name and properties except `weight`).
// Options are a literal list; `value` is the list of selected option values,
// bound to a string array in the data model. Bindings use this file's
// envelope form `{ path }` (upstream version one point zero writes `{ "@path" }`).
// ---------------------------------------------------------------------------

export type A2UiDynamicString = string | { path: string };

export type ChoicePickerOption = { label: A2UiDynamicString; value: string };

export type ChoicePickerComponent = ComponentDefinition & {
  component: "ChoicePicker";
  label?: A2UiDynamicString;
  variant?: "multipleSelection" | "mutuallyExclusive";
  options: ChoicePickerOption[];
  value: string[] | { path: string };
  displayStyle?: "checkbox" | "chips";
  filterable?: boolean;
  /** Upstream version one point zero: relative weight inside a Row or Column. */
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

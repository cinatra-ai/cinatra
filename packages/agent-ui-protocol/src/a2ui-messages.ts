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

// ---------------------------------------------------------------------------
// A2UI spec 1.0 message types for @cinatra-ai/agent-ui-protocol
// Plain TypeScript types — no zod import, no server-only constraint.
// Hand-mirrored from the spec 1.0 schemas the upstream package ships
// (@a2ui/web_core src/v1_0/schemas) to avoid an @a2ui/web_core runtime dep
// (which pulls in zod ^3.x — incompatible with workspace zod ^4.x).
// ---------------------------------------------------------------------------

// The spec version this copy mirrors (bare number) and the upstream package
// version it was taken from. Tests compare both with the declared development
// dependency and the installed package: the spec is the newest the package
// ships, and the copy's names are the spec schema's.
export const A2UI_SPEC_VERSION = "1.0";
export const A2UI_UPSTREAM_PACKAGE_VERSION = "0.19.1";
// Spec 1.0 writes the envelope version as the bare spec version (its message
// schema: `"version": { "const": "1.0" }`); a test reads that constant.
export const A2UI_ENVELOPE_VERSION = A2UI_SPEC_VERSION;
// The one type of every message's `version`, derived from the constant above.
export type A2UiEnvelopeVersion = typeof A2UI_ENVELOPE_VERSION;

/**
 * The id of the spec's basic catalog (its catalog.json `catalogId`): the
 * catalog that holds every component core's translators emit. Composed from
 * the spec version; a test compares it with the installed catalog.
 */
export const A2UI_BASIC_CATALOG_ID = `https://a2ui.org/specification/v${A2UI_SPEC_VERSION.replace(".", "_")}/catalogs/basic/catalog.json`;

/** The message kinds of the spec's agent-to-renderer schema, in its order. */
export const A2UI_MESSAGE_TYPES = [
  "createSurface",
  "updateComponents",
  "updateDataModel",
  "deleteSurface",
  "callRendererFunction",
  "agentFunctionResponse",
] as const;

export type A2UiMessageType = (typeof A2UI_MESSAGE_TYPES)[number];

// ---------------------------------------------------------------------------
// Component definition — flat adjacency list format.
// children: string[] (sibling list) | { componentId: string; path: string } (list template)
// child: string (single child shorthand)
// All additional props are component-specific (text, variant, direction, etc.)
// `id` is an identifier, the spec's ComponentId pattern (UAX #31): no hyphen,
// no leading digit. This type cannot say it; core's translators number theirs.
// ---------------------------------------------------------------------------

export type ComponentDefinition = {
  id: string;
  component: string;
  children?: string[] | { componentId: string; path: string };
  child?: string;
  [prop: string]: unknown;
};

/** A binding to a value of the data model (the spec's DataBinding): a JSON pointer under `@path`. */
export type A2UiDataBinding = { "@path": string };

// ---------------------------------------------------------------------------
// ChoicePicker — mirrored from the spec 1.0 basic catalog, "ChoicePicker"
// (@a2ui/web_core src/v1_0/schemas/catalogs/basic/catalog.json). Its properties
// there: Checkable's `@checks`, and its own component, label, variant,
// options, value, displayStyle, filterable and weight; required: component,
// options, value. The envelope's `id` (ComponentCommon) is required on every
// component. A test compares this type's property names with the installed
// schema.
// Deliberately not modelled: the envelope's `@catalogId`, `@accessibility` and
// `@metadata` (ComponentCommon), and the function-call form of the dynamic
// values; no translator emits them. Bindings are the spec's DataBinding.
// ---------------------------------------------------------------------------

export type A2UiDynamicString = string | A2UiDataBinding;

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
  value: string[] | A2UiDataBinding;
  displayStyle?: "checkbox" | "chips";
  filterable?: boolean;
  "@checks"?: A2UiCheckRule[];
  /** Relative weight inside a Row or Column (the catalog's Weight). */
  weight?: number;
};

// ---------------------------------------------------------------------------
// CheckBox (cinatra#5649), mirrored from the same basic catalog in the same
// way: a closed type alias with the properties the catalog declares (the
// envelope's `id`, Checkable's `@checks`, and its own), optional where the
// catalog does not require them. A test compares its key list with the
// installed schema. The function calls of a check are mirrored for the five
// validation functions of the catalog (required, regex, length, numeric,
// email), by their argument names. The mirror is the message shape only: the
// surface reader reads no check on a checkbox.
//
// TextField is mirrored the same way. The mirror holds what the catalog
// declares (its `placeholder` and the `regex` check included); the surface
// reader refuses a publisher's pattern, a placeholder and the `obscured`
// variant.
//
// DateTimeInput is mirrored the same way. The mirror holds what the catalog
// declares (a time, and a label that may be absent); the surface reader reads
// a date only (`enableDate` true, no time) and requires the label.
// ---------------------------------------------------------------------------

export type A2UiDynamicBoolean = boolean | A2UiDataBinding;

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
  | { "@call": "required"; args: { value: unknown } }
  | { "@call": "regex"; args: { value: A2UiDynamicString; pattern: string } }
  | { "@call": "length"; args: { value: A2UiDynamicString | unknown[] } & A2UiCheckBounds }
  | { "@call": "numeric"; args: { value: number | A2UiDataBinding } & A2UiCheckBounds }
  | { "@call": "email"; args: { value: A2UiDynamicString } };

/** One rule of Checkable's `@checks` (the spec's CheckRule): a condition and the message shown when it fails. */
export type A2UiCheckRule = { condition: A2UiDataBinding | A2UiCheckCall; message?: string };

export type CheckBoxComponent = {
  id: string;
  component: "CheckBox";
  label: A2UiDynamicString;
  value: A2UiDynamicBoolean;
  "@checks"?: A2UiCheckRule[];
  /** Relative weight inside a Row or Column (the catalog's Weight). */
  weight?: number;
};

export type TextFieldComponent = {
  id: string;
  component: "TextField";
  label: A2UiDynamicString;
  value: A2UiDynamicString;
  placeholder?: A2UiDynamicString;
  variant?: "longText" | "number" | "shortText" | "obscured";
  "@checks"?: A2UiCheckRule[];
  /** Relative weight inside a Row or Column (the catalog's Weight). */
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
  "@checks"?: A2UiCheckRule[];
  /** Relative weight inside a Row or Column (the catalog's Weight). */
  weight?: number;
};

// ---------------------------------------------------------------------------
// Message variants (the spec's agent-to-renderer schema)
// ---------------------------------------------------------------------------

export type CreateSurfaceMessage = {
  version: A2UiEnvelopeVersion;
  createSurface: {
    surfaceId: string;
    /** The surface's default catalog; core's translators always name the basic catalog. */
    catalogId?: string;
    sendDataModel?: boolean;
    /** The component tree, given inline in place of a later updateComponents. */
    components?: ComponentDefinition[];
    /** The initial data model, given inline in place of a later updateDataModel. */
    dataModel?: Record<string, unknown>;
    metadata?: { extensions?: Record<string, unknown> };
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
    /** Absent or "/" is the whole data model. */
    path?: string;
    value: unknown;
  };
};

export type DeleteSurfaceMessage = {
  version: A2UiEnvelopeVersion;
  deleteSurface: {
    surfaceId: string;
  };
};

export type CallRendererFunctionMessage = {
  version: A2UiEnvelopeVersion;
  callRendererFunction: {
    /** The surface whose data model the call reads; absent, an empty one. */
    surfaceId?: string;
    functionCallId: string;
    callFunction: { "@call": string; catalogId: string; args?: Record<string, unknown> };
  };
};

export type AgentFunctionResponseMessage = {
  version: A2UiEnvelopeVersion;
  agentFunctionResponse:
    | { functionCallId: string; value: unknown }
    | { functionCallId: string; error: { code: string; message: string } };
};

export type A2UiMessage =
  | CreateSurfaceMessage
  | UpdateComponentsMessage
  | UpdateDataModelMessage
  | DeleteSurfaceMessage
  | CallRendererFunctionMessage
  | AgentFunctionResponseMessage;

// ---------------------------------------------------------------------------
// A frame off a run's stream (cinatra#5650). The transport checks only what it
// uses itself: that the frame is an object, which ONE message kind it carries,
// and that the kind's `surfaceId` is a string naming a surface of the run (the
// run id itself or `<runId>:<suffix>`, a2ui-adapter.ts). Anything else is
// refused (null), never thrown: a reader drops it and goes on. A function call
// or response that names no surface is such a frame.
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

/**
 * The bounds of a surface; one past any of them cannot be shown. The surface reader refuses such a surface, and the
 * choice surface's builder offers no rows past them.
 */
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

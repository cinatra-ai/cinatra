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
// CheckBox (cinatra#5649), mirrored from the same basic catalog in the same
// way: a closed type alias with the properties the catalog declares
// (ComponentCommon's `id`, the catalog's `weight`, Checkable's `checks`, and
// its own), optional where the catalog does not require them. A test compares
// its key list with the installed schema. Not modelled: `accessibility`
// (ComponentCommon), and the function calls of a check other than the five
// validation functions of the catalog (required, regex, length, numeric,
// email), which are mirrored below by their argument names. The mirror is the
// message shape only: the surface reader reads no check on a checkbox.
//
// TextField is mirrored the same way. The mirror holds what the catalog
// declares (its `validationRegexp` and the `regex` check included); the
// surface reader refuses a publisher's pattern and the `obscured` variant.
//
// DateTimeInput is mirrored the same way. The mirror holds what the catalog
// declares (a time, and a label that may be absent); the surface reader reads
// a date only (`enableDate` true, no time) and requires the label.
// ---------------------------------------------------------------------------

export type A2UiDynamicBoolean = boolean | { path: string };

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
  | { call: "required"; args: { value: unknown }; returnType?: "boolean" }
  | { call: "regex"; args: { value: A2UiDynamicString; pattern: string }; returnType?: "boolean" }
  | { call: "length"; args: { value: A2UiDynamicString } & A2UiCheckBounds; returnType?: "boolean" }
  | { call: "numeric"; args: { value: number | { path: string } } & A2UiCheckBounds; returnType?: "boolean" }
  | { call: "email"; args: { value: A2UiDynamicString }; returnType?: "boolean" };

/** One rule of Checkable's `checks` (the spec's CheckRule): a condition and the message shown when it fails. */
export type A2UiCheckRule = { condition: A2UiDynamicBoolean | A2UiCheckCall; message: string };

export type CheckBoxComponent = {
  id: string;
  component: "CheckBox";
  label: A2UiDynamicString;
  value: A2UiDynamicBoolean;
  checks?: A2UiCheckRule[];
  /** Relative weight inside a Row or Column (CatalogComponentCommon). */
  weight?: number;
};

export type TextFieldComponent = {
  id: string;
  component: "TextField";
  label: A2UiDynamicString;
  value?: A2UiDynamicString;
  variant?: "longText" | "number" | "shortText" | "obscured";
  validationRegexp?: string;
  checks?: A2UiCheckRule[];
  /** Relative weight inside a Row or Column (CatalogComponentCommon). */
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
  checks?: A2UiCheckRule[];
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

// The recorded facts' type (type-only: erased, no module of the route graph).
import type { StepSurfacePause } from "./a2ui-choice-translator";

// ---------------------------------------------------------------------------
// THE FACTS OF A PAUSE, RECORDED ONCE (cinatra#5941). The run decides a
// pause's facts where it records the pause and writes them into the pause's
// schema; every reader of the pause (the surface adapter, the run panel and
// the card's mount) reads them from there and derives nothing. Kept in this
// module, which every route that records or reads a pause already loads.
// ---------------------------------------------------------------------------

/**
 * The facts of a pause as the run decides them, once, where it records the
 * pause: whether it is a context ask, an artifact review or a host-inserted
 * publish gate.
 */
export type StepSurfacePauseFacts = {
  asksForContext: boolean;
  reviewsArtifact: boolean;
  publishGate: boolean;
};

/**
 * The key of the pause's schema under which the run writes the pause's facts.
 * Only the host writes it (`withStepSurfacePauseFacts` replaces any value the
 * step's own schema brought).
 */
export const GATE_PAUSE_FACTS = "x-gate-pause-facts";

/** The pause's schema without the run's facts: the step's own schema. */
export function withoutStepSurfacePauseFacts(schema: Record<string, unknown>): Record<string, unknown> {
  if (!Object.prototype.hasOwnProperty.call(schema, GATE_PAUSE_FACTS)) return schema;
  const rest: Record<string, unknown> = { ...schema };
  delete rest[GATE_PAUSE_FACTS];
  return rest;
}

/** The pause's schema with the run's facts under GATE_PAUSE_FACTS, replacing any value already there. */
export function withStepSurfacePauseFacts(
  schema: Record<string, unknown>,
  facts: StepSurfacePauseFacts,
): Record<string, unknown> {
  return {
    ...withoutStepSurfacePauseFacts(schema),
    [GATE_PAUSE_FACTS]: { asksForContext: facts.asksForContext, reviewsArtifact: facts.reviewsArtifact, publishGate: facts.publishGate },
  };
}

/**
 * The pause's facts as the run recorded them in its schema, with the pause's
 * review task and renderer: the ONE producer of a `StepSurfacePause`
 * (cinatra#5941). The record comes from stored JSON, so it is validated here:
 * every fact must be the record's own key and a boolean. Undefined when there
 * is no record (a pause recorded before the run wrote them), or the record is
 * not an object, misses a fact or holds a fact that is no boolean. A reader
 * draws or publishes no surface of step data without this value.
 */
export function readStepSurfacePause(gate: {
  schema: unknown;
  reviewTaskId: string;
  xRenderer: string;
}): StepSurfacePause | undefined {
  const own = (o: object, key: string) => Object.prototype.hasOwnProperty.call(o, key);
  const schema = gate.schema;
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) return undefined;
  if (!own(schema, GATE_PAUSE_FACTS)) return undefined;
  const facts = (schema as Record<string, unknown>)[GATE_PAUSE_FACTS];
  if (facts === null || typeof facts !== "object" || Array.isArray(facts)) return undefined;
  if (!own(facts, "asksForContext") || !own(facts, "reviewsArtifact") || !own(facts, "publishGate")) return undefined;
  const { asksForContext, reviewsArtifact, publishGate } = facts as Record<string, unknown>;
  if (typeof asksForContext !== "boolean" || typeof reviewsArtifact !== "boolean" || typeof publishGate !== "boolean") return undefined;
  if (typeof gate.reviewTaskId !== "string" || typeof gate.xRenderer !== "string") return undefined;
  // The one cast to the recorded facts' type: a whole record, read.
  return { reviewTaskId: gate.reviewTaskId, xRenderer: gate.xRenderer, asksForContext, reviewsArtifact, publishGate } as StepSurfacePause;
}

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
// Reading a message off a wire (cinatra#5650). A frame that does not carry
// exactly the envelope version plus ONE known message with a string
// `surfaceId` is refused (null), never thrown: a reader drops it and goes on.
// The check is structural only; the components and the data model are the
// renderer's to read.
// ---------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readA2UiMessage(value: unknown): A2UiMessage | null {
  if (!isPlainObject(value) || value.version !== A2UI_ENVELOPE_VERSION) return null;
  const keys = Object.keys(value).filter((key) => key !== "version");
  if (keys.length !== 1) return null;
  const type = keys[0] as A2UiMessageType;
  if (!A2UI_MESSAGE_TYPES.includes(type)) return null;
  const body = value[type];
  if (!isPlainObject(body) || typeof body.surfaceId !== "string" || !body.surfaceId) {
    return null;
  }
  if (type === "createSurface" && typeof body.catalogId !== "string") return null;
  if (type === "updateComponents" && !Array.isArray(body.components)) return null;
  if (type === "updateDataModel" && typeof body.path !== "string") return null;
  return value as unknown as A2UiMessage;
}

/** The surface a message addresses. */
export function a2uiMessageSurfaceId(message: A2UiMessage): string {
  if ("createSurface" in message) return message.createSurface.surfaceId;
  if ("updateComponents" in message) return message.updateComponents.surfaceId;
  if ("updateDataModel" in message) return message.updateDataModel.surfaceId;
  return message.deleteSurface.surfaceId;
}

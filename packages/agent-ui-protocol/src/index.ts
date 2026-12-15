// ---------------------------------------------------------------------------
// @cinatra-ai/agent-ui-protocol — public surface (tier-neutral)
//
// NO import "server-only" — only type exports and value constants.
// Server-only exports (AgUiAdapter class, publishAgUiEvent) live in server.ts.
// ---------------------------------------------------------------------------

export type { AgentUIAdapter } from "./adapter";

export type {
  AgUiEvent,
  AgUiEventType,
  RunStartedEvent,
  RunFinishedEvent,
  RunErrorEvent,
  TextMessageStartEvent,
  TextMessageContentEvent,
  TextMessageEndEvent,
  ToolCallStartEvent,
  ToolCallEndEvent,
  StateSnapshotEvent,
  InterruptEvent,
  ResumeEvent,
  DataPartEvent,
  LifecycleCardReplacementDataPart,
} from "./events";

export { AG_UI_EVENT_TYPES } from "./events";
export {
  LIFECYCLE_CARD_REPLACEMENT_PART_KIND,
  isLifecycleCardReplacementDataPart,
} from "./events";

export { channelFor } from "./channel";

// ---------------------------------------------------------------------------
// A2UI v0.9 — type exports (tier-neutral, safe on client)
// ---------------------------------------------------------------------------

export type {
  A2UiFrame,
  A2UiMessage,
  A2UiMessageType,
  CreateSurfaceMessage,
  UpdateComponentsMessage,
  UpdateDataModelMessage,
  DeleteSurfaceMessage,
  ComponentDefinition,
  A2UiDynamicString,
  ChoicePickerOption,
  ChoicePickerComponent,
  A2UiDynamicBoolean,
  A2UiCheckBounds,
  A2UiCheckCall,
  A2UiCheckRule,
  CheckBoxComponent,
  TextFieldComponent,
  DateTimeInputComponent,
} from "./a2ui-messages";

export {
  A2UI_MESSAGE_TYPES,
  A2UI_FRAME_MAX_BYTES,
  a2uiGateSurfaceId,
  a2uiSerialisedBytes,
  readA2UiFrame,
  // The facts of a pause, recorded once in its schema (cinatra#5941).
  GATE_PAUSE_FACTS,
  readStepSurfacePause,
  withStepSurfacePauseFacts,
  withoutStepSurfacePauseFacts,
} from "./a2ui-messages";
export type { StepSurfacePauseFacts } from "./a2ui-messages";

// ---------------------------------------------------------------------------
// Email sender field whitelist (tier-neutral, provider-neutral)
// Consumed by both the host gmail-sender condition module and the server-only
// schema enricher.
// ---------------------------------------------------------------------------
export {
  EMAIL_SENDER_FIELD_WHITELIST,
  normalizeEmailSenderFieldName,
} from "./email-sender-field-whitelist";

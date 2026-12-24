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
  GATE_DRAWING_HINT,
  gateSchemaHasDrawingHintKey,
  readDrawingHint,
  readGateDrawingHint,
} from "./events";
export type { GateDrawingHint } from "./events";

export { channelFor } from "./channel";

// ---------------------------------------------------------------------------
// The AG-UI interrupt and resume shape (AG-UI 1.1 draft, cinatra#6324)
// ---------------------------------------------------------------------------

export type {
  AgUiInterrupt,
  AgUiJsonValue,
  AgUiResumeEntry,
  ResumeRead,
  ResumeReadRefusal,
  RunFinishedOutcome,
} from "./events";

export {
  CONFIRMATION_INTERRUPT_REASON,
  buildConfirmationInterrupt,
  buildInterruptedRunFinished,
  readResumeEntries,
  readRunFinishedInterrupts,
} from "./events";

// ---------------------------------------------------------------------------
// A2UI (the spec version of a2ui-messages.ts) — type exports (tier-neutral, safe on client)
// ---------------------------------------------------------------------------

export type {
  A2UiFrame,
  A2UiMessage,
  A2UiMessageType,
  CreateSurfaceMessage,
  UpdateComponentsMessage,
  UpdateDataModelMessage,
  DeleteSurfaceMessage,
  CallRendererFunctionMessage,
  AgentFunctionResponseMessage,
  ComponentDefinition,
  A2UiDataBinding,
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
  A2UI_SPEC_VERSION,
  A2UI_ENVELOPE_VERSION,
  A2UI_BASIC_CATALOG_ID,
  A2UI_MESSAGE_TYPES,
  A2UI_FRAME_MAX_BYTES,
  a2uiGateSurfaceId,
  a2uiSerialisedBytes,
  readA2UiFrame,
} from "./a2ui-messages";

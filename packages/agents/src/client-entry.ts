/**
 * Client-side entry point for @cinatra/agent-builder.
 * Safe to import in "use client" components — does NOT pull in server-only modules.
 */
export { ensureDefaultFieldRenderersRegistered } from "./register-default-renderers";

// Schema-driven field rendering — used by the inline AgenticRunPanel (both
// the run-detail page and the chat thread's InlineAgentRunCard wrapper).
export { SchemaFieldRenderer } from "./schema-field-renderer";
export { fieldRendererRegistry, RENDERER_NAMESPACE_RE } from "./field-renderer-registry";
export type {
  FieldRendererContext,
  FieldRendererProps,
  FieldRendererEntry,
  FieldRendererCondition,
  RendererMode,
} from "./field-renderer-registry";

// AG-UI SSE subscription hook — consumed by the InlineAgentRunCard wrapper in
// the chat thread (and by AgenticRunPanel itself) to surface INTERRUPT events.
export { useAgUiRunStream } from "./use-ag-ui-run-stream";
export type {
  AgUiRunStreamOptions,
  InterruptContext,
  AgUiRunStreamResult,
} from "./use-ag-ui-run-stream";

// PresentationHint is the type of a run's results summary. The drawing itself
// is not handed on from here: the lifecycle is not to draw an item's content.
export type { PresentationHint } from "./result-renderers";

// AgenticRunPanel is re-exported so the main chat thread
// (packages/chat/src/inline-agent-run-card.tsx) can render the same run-detail
// surface inline beneath an `agent_run` tool_result.
export { AgenticRunPanel } from "./agentic-run-panel";
// SerializedAgentRunMessage shape is also needed by the inline wrapper to
// type the GET /api/agents/runs/<runId> response without `as never` casts.
export type { SerializedAgentRunMessage } from "./agentic-run-panel";
// Chat prompt-window HITL gate descriptor types.
export type { ChatGateDescriptor, ChatGateField } from "./agentic-run-panel";
// The panel's gate-context shape, so the chat wrapper can type the run API's
// `hitlContext` it forwards as the panel's first-paint seed. TYPE-only, and
// from the pure leaf `agentic-run-panel` already imports — no module joins the
// client graph for it.
export type { HitlGateContext } from "./run-surface-status";

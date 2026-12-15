// ---------------------------------------------------------------------------
// AG-UI event types for @cinatra-ai/agent-ui-protocol
// Plain TypeScript types — no zod import, no server-only constraint.
// ---------------------------------------------------------------------------

export const AG_UI_EVENT_TYPES = [
  "RUN_STARTED",
  "RUN_FINISHED",
  "RUN_ERROR",
  "TEXT_MESSAGE_START",
  "TEXT_MESSAGE_CONTENT",
  "TEXT_MESSAGE_END",
  "TOOL_CALL_START",
  "TOOL_CALL_END",
  "STATE_SNAPSHOT",
  "INTERRUPT",
  "RESUME",
  "DATA_PART", // local extension for structured JSON payloads from A2A data parts
] as const;

export type AgUiEventType = (typeof AG_UI_EVENT_TYPES)[number];

type BaseAgUiEvent = {
  timestamp?: number;
};

export type RunStartedEvent = BaseAgUiEvent & {
  type: "RUN_STARTED";
  threadId: string;
  runId: string;
};

export type RunFinishedEvent = BaseAgUiEvent & {
  type: "RUN_FINISHED";
  threadId: string;
  runId: string;
  status?: "completed" | "stopped";
};

export type RunErrorEvent = BaseAgUiEvent & {
  type: "RUN_ERROR";
  threadId: string;
  runId: string;
  message: string;
  /**
   * OPTIONAL stable machine-readable classification of the failure
   * (cinatra#2390 S5 — classified runtime recovery): a domain error code such
   * as `anthropic_skill_not_synced`, or the fallback `assistant_run_failed`.
   * Absent on producers that predate the classification; consumers must treat
   * absence as unclassified, never as success.
   */
  code?: string;
};

export type TextMessageStartEvent = BaseAgUiEvent & {
  type: "TEXT_MESSAGE_START";
  messageId: string;
};

export type TextMessageContentEvent = BaseAgUiEvent & {
  type: "TEXT_MESSAGE_CONTENT";
  messageId: string;
  delta: string;
};

export type TextMessageEndEvent = BaseAgUiEvent & {
  type: "TEXT_MESSAGE_END";
  messageId: string;
};

export type ToolCallStartEvent = BaseAgUiEvent & {
  type: "TOOL_CALL_START";
  toolCallId: string;
  toolCallName: string;
};

export type ToolCallEndEvent = BaseAgUiEvent & {
  type: "TOOL_CALL_END";
  toolCallId: string;
};

export type StateSnapshotEvent = BaseAgUiEvent & {
  type: "STATE_SNAPSHOT";
  snapshot: unknown;
};

export type InterruptEvent = BaseAgUiEvent & {
  type: "INTERRUPT";
  threadId: string;
  runId: string;
  /** JSON Schema describing the input the renderer needs. */
  schema: Record<string, unknown>;
  /** Namespaced renderer ID, e.g. "@cinatra-ai/email-delivery-agent:send-confirmation". */
  xRenderer: string;
  /**
   * Current field values pre-populated for the renderer. Empty object when none.
   *
   * DATA ONLY: these may hold the run's inputs and a step's data, keys an
   * agent's author named, so no key of them is read as an instruction. A
   * drawing hint travels in ``schema`` under ``GATE_DRAWING_HINT`` instead
   * (``readGateDrawingHint``, cinatra#5951).
   */
  values: Record<string, unknown>;
  /** Opaque identifier the client passes back on RESUME to route approveReviewTask. */
  reviewTaskId: string;
  /**
   * Setup-field name the interrupt is gated on. When present, the UI approval
   * flow forwards it back to `approveReviewTaskInternal` as the `fieldName`
   * argument so the langgraph path can merge into `agent_runs.inputParams`
   * WITHOUT re-reading `planned_action.provenance`. Optional — absent for legacy
   * paths.
   */
  fieldName?: string;
  /**
   * OPTIONAL typed lifecycle-interaction discriminator (cinatra#2568, epic
   * #2564 S4). Present ONLY on an interrupt that carries a lifecycle
   * interaction whose declared carriage is `interrupt` — today the run-start
   * `recommendation_hold`. Absent on every ordinary review-task gate, which is
   * what keeps the addition handshake-compatible: the event union gains one
   * optional key, no existing key moves, and no contract version bumps.
   *
   * ROUTING RULE: an interrupt carrying this field is NOT a review task and
   * must never be submitted to the review-task approve path; it routes by
   * `kind` to that interaction's own decision actions. An interrupt WITHOUT it
   * keeps exactly today's behaviour.
   *
   * `ref` is an OPAQUE, server-minted handle to the interaction instance — it
   * addresses a row and grants nothing; the card resolves the authoritative
   * state server-side against the reader. No state, no content, no ids ride
   * here.
   *
   * NOTE: typed structurally rather than by importing
   * `LifecycleInterruptInteraction` — this module is deliberately plain-types
   * (no zod, no server-only, no cross-module dependency), the same constraint
   * that keeps `values`' presentation hint a bare `Record`. The validator is
   * `lifecycleInterruptInteractionSchema` / `readLifecycleInterruptInteraction`
   * in `renderable-views/lifecycle-cards.ts`; consumers narrow through it and
   * never hand-read these fields.
   */
  interaction?: {
    kind: string;
    schemaVersion: number;
    ref: string;
  };
};

export type ResumeEvent = BaseAgUiEvent & {
  type: "RESUME";
  threadId: string;
  runId: string;
  /** reviewTaskId from the paired INTERRUPT event. Optional — not required by the client reducer. */
  reviewTaskId?: string;
  /**
   * The typed lifecycle-interaction discriminator of the interaction this
   * RESUME RETIRES (cinatra#2568) — same shape and same rules as the INTERRUPT
   * field above.
   *
   * PAIRING, not decoration: a RESUME that carries it retires THAT interaction
   * and nothing else, and a RESUME WITHOUT it retires only an ordinary
   * review-task gate. Without the pairing, an unrelated gate's RESUME would
   * clear a live hold's card (and a stale hold's RESUME would clear the current
   * hold), which is precisely the "the wire says the run was freed while it is
   * still waiting" failure this program refuses.
   */
  interaction?: {
    kind: string;
    schemaVersion: number;
    ref: string;
  };
};

/**
 * Local extension carrying a single structured JSON payload emitted when an
 * external A2A artifact-update contains a `{ kind: "data", data }` part.
 * Mirrors the INTERRUPT/RESUME pattern: this is NOT in the upstream AG-UI spec
 * (which uses CUSTOM for arbitrary payloads) but is the established Cinatra
 * extension idiom. Consumers narrow `data` with `typeof === "object" &&
 * !Array.isArray` before using.
 */
export type DataPartEvent = BaseAgUiEvent & {
  type: "DATA_PART";
  /** Structured JSON payload from an A2A artifact part with `kind: "data"`. */
  data: Record<string, unknown>;
  /** Zero-based index of the part within its source artifact. Optional — the bridge emits it for ordering. */
  partIndex?: number;
  /**
   * SLOT IDENTITY — the id of the tool call this part was PRODUCED BY
   * (cinatra#2827, epic #2784 S9i). Optional, and absent on every part that has
   * no producing call (a citations part, an A2A artifact part, a bridge part).
   *
   * WHY IT IS ON THE EVENT AND NOT IN `data`. A renderable-view payload is
   * validated by a `.strict()` schema whose whole point is "the wire payload is
   * a ref, never content" — a producer may not attach a field to it, and the
   * lifecycle kinds refuse one that tries. The slot is not part of the payload:
   * it says WHERE in the turn the part was produced, which is transport
   * information about the event, exactly like `partIndex` beside it. Putting it
   * here keeps the payload byte-identical to what a strict parser already
   * accepts, and lets a consumer read the slot WITHOUT parsing the payload.
   *
   * WHAT A CONSUMER DOES WITH IT. A renderable view carrying one belongs in the
   * ordered trace at that call's own position rather than appended after it, so
   * the card the person is asked to act on sits at the step that produced it. A
   * consumer that does not know this field, or receives an id matching no tool
   * call it holds, keeps EXACTLY the previous behaviour (the view is carried as
   * a turn-level adjunct) — the field adds a position, it never gates a render.
   *
   * Handshake-compatible: additive and optional, so every already-published
   * event stays valid, `isAgUiEvent` accepts both shapes, and the contract
   * version does not move (CONTRACT.md §8).
   *
   * NOT AN AUTHORIZATION. Like every other id on this wire it is an opaque
   * correlation string; forging one buys a card drawn at the wrong step of the
   * forger's own turn and nothing else, because what the card may show is
   * re-authorized server-side from its ref on every resolve.
   */
  toolCallId?: string;
};

export type AgUiEvent =
  | RunStartedEvent
  | RunFinishedEvent
  | RunErrorEvent
  | TextMessageStartEvent
  | TextMessageContentEvent
  | TextMessageEndEvent
  | ToolCallStartEvent
  | ToolCallEndEvent
  | StateSnapshotEvent
  | InterruptEvent
  | ResumeEvent
  | DataPartEvent; // local DATA_PART extension

// ---------------------------------------------------------------------------
// THE CARD-REPLACEMENT ANNOUNCEMENT (cinatra#2853).
//
// A schedule card can be CHANGED from the prompt window. The change does not
// edit the card in the store — a proposal ref IS the proposal, so an adjust
// mints a REPLACEMENT ref and leaves the old one addressable. That is the whole
// reason this payload exists: the page holds a card mounted on the old ref, and
// without a word from the server it keeps drawing the schedule the person just
// asked to change, with its own Confirm still pressable.
//
// A DATA_PART, NOT A VIEW. It carries no card and draws nothing: a renderable
// view would put a SECOND card in the transcript, which is the defect rather
// than the fix. What it says is only "the card mounted on this ref is now that
// one" — and the mounted card answers it by re-resolving the new ref under the
// reader's own access, exactly as it does on mount. So the announcement can only
// ever cost a re-resolve, and nothing that publishes it needs to be trusted.
//
// SESSION-SCOPED BY CONSTRUCTION. It is emitted on the wire and never kept in
// the turn's durable content: it describes what a MOUNTED card should do now,
// not what the turn produced. A reload re-draws whatever the transcript's own
// refs resolve to, which is exactly what the card's own Adjust button already
// leaves behind.
// ---------------------------------------------------------------------------

/** The `kind` discriminator of the card-replacement DATA_PART payload. */
export const LIFECYCLE_CARD_REPLACEMENT_PART_KIND = "lifecycle_card_replacement";

/** "The card mounted on `supersededRef` is now `ref`." Refs only, never content. */
export type LifecycleCardReplacementDataPart = {
  kind: typeof LIFECYCLE_CARD_REPLACEMENT_PART_KIND;
  /**
   * The card kind the two refs address.
   *
   * NAMED `cardViewType`, NOT `viewType`, AND THAT IS LOAD-BEARING. The chat
   * renderer classifies ANY data part carrying a non-empty string `viewType` as
   * a renderable view and sends it to the interactive dispatch, which draws it —
   * the safe fallback at worst. An announcement that draws a card is the SECOND
   * card this payload exists to prevent, so it must not carry that field at all.
   */
  cardViewType: string;
  /** The ref the mounted card is drawn from now. */
  supersededRef: string;
  /** The ref that replaced it. */
  ref: string;
};

/**
 * Narrow an arbitrary DATA_PART payload to the replacement announcement.
 * Total and never throws — an announcement missing either ref is not one.
 */
export function isLifecycleCardReplacementDataPart(
  data: unknown,
): data is LifecycleCardReplacementDataPart {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return false;
  const d = data as Record<string, unknown>;
  // A PAYLOAD THAT WOULD BE DRAWN IS NOT AN ANNOUNCEMENT. The renderer's rule is
  // "a non-empty string `viewType` is a renderable view"; refusing such a
  // payload here keeps the invariant checkable at the boundary instead of
  // resting on the emitter remembering it.
  if (typeof d.viewType === "string" && d.viewType.length > 0) return false;
  return (
    d.kind === LIFECYCLE_CARD_REPLACEMENT_PART_KIND &&
    typeof d.cardViewType === "string" &&
    d.cardViewType.length > 0 &&
    typeof d.supersededRef === "string" &&
    d.supersededRef.length > 0 &&
    typeof d.ref === "string" &&
    d.ref.length > 0 &&
    d.ref !== d.supersededRef
  );
}

// ---------------------------------------------------------------------------
// A PAUSED STEP'S DRAWING HINT TRAVELS ON A ROAD OF ITS OWN (cinatra#5951).
//
// A pause's `values` carry the run's inputs and a step's data: keys an agent's
// author named. A run input that happened to be named like the hint was read as
// an instruction to draw the step, and a question about one of the outer
// agent's inputs could no longer be answered. So the hint is never read from
// `values`. The host writes it into the pause's schema under GATE_DRAWING_HINT,
// from the step's own message only, and only for a step during the run: a
// question about one of the outer agent's inputs has none. The schema is the
// carrier because every road stores it whole (the interrupt, the durable gate
// row, the polled context, the run stream), like the host's other `x-` keys.
// Only the host writes the key: a schema source that already holds it loses it.
// On a step pause the key is always there, the hint or null, so its absence
// marks a pause written before the key existed.
// ---------------------------------------------------------------------------

/** Schema key under which the host hands a paused step's drawing hint. */
export const GATE_DRAWING_HINT = "x-gate-drawing-hint";

/** A drawing hint: an object with a text `type` (the result renderers' kinds). */
export type GateDrawingHint = Record<string, unknown> & { type: string };

/** A value read as a drawing hint, or null: an object, not a list, with a text `type`. */
export function readDrawingHint(value: unknown): GateDrawingHint | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return typeof (value as { type?: unknown }).type === "string" ? (value as GateDrawingHint) : null;
}

/**
 * `true` when a pause's schema holds GATE_DRAWING_HINT as its own key, the hint
 * or null. The host writes the key on every step pause it emits, so a step pause
 * without it was written before the key existed (`gateDrawingHint` in the agents
 * package reads such a pause the previous way).
 */
export function gateSchemaHasDrawingHintKey(schema: unknown): boolean {
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) return false;
  return Object.prototype.hasOwnProperty.call(schema, GATE_DRAWING_HINT);
}

/** The drawing hint a pause's schema carries under GATE_DRAWING_HINT, or null. */
export function readGateDrawingHint(schema: unknown): GateDrawingHint | null {
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) return null;
  if (!gateSchemaHasDrawingHintKey(schema)) return null;
  return readDrawingHint((schema as Record<string, unknown>)[GATE_DRAWING_HINT]);
}

// ---------------------------------------------------------------------------
// THE HITL SCREEN'S SHAPE — what the card is told, and nothing that tells it
// (cinatra#2930, lifecycle-b W3).
//
// PURE ON PURPOSE. The card runs in a browser bundle and the reader runs on a
// server, and the two need the same vocabulary: the state, the gate, and the
// parse that turns a transport answer back into either. Keeping that here — no
// store, no `"use server"`, no React — is what lets the transcript's leaf import
// the shape without dragging the server graph into every consumer that mounts
// the conversation column. The reader itself lives next door in
// `agent-hitl-screen-core.ts`.
// ---------------------------------------------------------------------------

import {
  LIFECYCLE_MOMENT_CARD_KIND,
  type LifecycleCardKind,
} from "@cinatra-ai/agent-ui-protocol/renderable-views";

/** The moment this card is the card OF, and the kind that moment mounts. */
export const AGENT_HITL_MOMENT = "hitl" as const;
export const AGENT_HITL_CARD_KIND: LifecycleCardKind =
  LIFECYCLE_MOMENT_CARD_KIND[AGENT_HITL_MOMENT];

/**
 * The gate the screen asks on — the four fields a renderer needs and nothing
 * else. Deliberately a projection of the run's derived HITL context rather than
 * the whole of it: `childRunId` is an execution detail no drawing reads, and a
 * card should not carry a field it cannot use.
 */
export type AgentHitlScreenGate = {
  /** The review-task identity the answer is submitted against. */
  reviewTaskId: string;
  /** Which renderer draws the fields. Empty ⇒ there is no screen to draw. */
  xRenderer: string;
  /** The schema the renderer draws from. */
  inputSchema: Record<string, unknown>;
  /** What is already filled in. */
  currentValues: Record<string, unknown>;
  /** The setup-loop field identity, or `null` for a mid-run gate. */
  fieldName: string | null;
  /**
   * The step's published surface (cinatra#5649), by surface id, as the run
   * stream carries it (`a2uiSurfaces`): present only when the cookie door read
   * one off the run's log. UNTRUSTED frames; the surface mount reads them.
   */
  a2uiSurfaces?: Readonly<Record<string, unknown>>;
  /**
   * The run log entry that created that surface (cinatra#5649): the same on
   * every read of the same creation, new for a surface created again.
   */
  a2uiSurfaceCreation?: string;
};

/** Whether two frames read from the run's log are the same frame. */
function sameFrame(a: unknown, b: unknown): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

/**
 * THE SURFACE'S FRAMES STAY THE SAME OBJECTS WHILE THE SURFACE IS THE SAME
 * (cinatra#5649). The card reads its state again on a new wire ref, a focus or
 * after a send, and each read hands over new frame objects. The surface mount
 * starts a surface again, without the person's picks, when its first frame is a
 * new object. So a read of the SAME creation keeps the earlier frames: the
 * earlier list itself when the new read holds the same frames, the earlier
 * frames followed by the new ones when the new read only appends. A read of
 * another creation, another step, or frames that do not continue the earlier
 * ones takes the new frames, and the surface starts again.
 */
export function keepGateSurfaceFrames(
  previous: AgentHitlScreenState | null,
  next: AgentHitlScreenState,
): AgentHitlScreenState {
  if (next.state !== "asking" || previous === null || previous.state !== "asking") return next;
  const was = previous.gate;
  const now = next.gate;
  if (
    now.a2uiSurfaces === undefined ||
    was.a2uiSurfaces === undefined ||
    now.a2uiSurfaceCreation === undefined ||
    now.a2uiSurfaceCreation !== was.a2uiSurfaceCreation
  ) {
    return next;
  }
  const ids = Object.keys(now.a2uiSurfaces);
  if (ids.length !== 1 || Object.keys(was.a2uiSurfaces).join() !== ids[0]) return next;
  const before = was.a2uiSurfaces[ids[0]];
  const after = now.a2uiSurfaces[ids[0]];
  if (!Array.isArray(before) || !Array.isArray(after) || after.length < before.length) return next;
  if (!before.every((frame, i) => sameFrame(frame, after[i]))) return next;
  const frames = after.length === before.length ? before : [...before, ...after.slice(before.length)];
  return { ...next, gate: { ...now, a2uiSurfaces: { [ids[0]]: frames } } };
}

/**
 * What this run's HITL screen is, including "there is none".
 *
 * Two states and only two, on the audit card's precedent: `asking` draws the
 * screen, `none` draws NO DOM AT ALL and is the collapse of every denial.
 */
export type AgentHitlScreenState =
  | { state: "none" }
  | {
      state: "asking";
      runId: string;
      /** The server-checked reference the run recorded for the screen. */
      screenRef: string | null;
      gate: AgentHitlScreenGate;
    };

export const AGENT_HITL_SCREEN_NONE: AgentHitlScreenState = Object.freeze({
  state: "none",
});

/**
 * Does the run STATE that it is at the HITL moment?
 *
 * Both halves are required. The moment says which moment the run is at; the
 * card kind says which card that moment mounts. A row carrying one without the
 * other is a half-written record, and a half-written record is not a moment.
 */
export function runStatesHitlMoment(run: {
  lifecycleMoment?: string | null;
  lifecycleCardKind?: string | null;
}): boolean {
  return (
    run.lifecycleMoment === AGENT_HITL_MOMENT &&
    run.lifecycleCardKind === AGENT_HITL_CARD_KIND
  );
}

/**
 * Parse a transport answer back into the state, or `null` for anything this
 * build cannot read.
 *
 * `null` is a FAILURE, never a state: the card keeps its last authorized answer
 * (or none at all) rather than settling on a shape it did not understand.
 */
export function parseAgentHitlScreenState(data: unknown): AgentHitlScreenState | null {
  if (data === null || typeof data !== "object") return null;
  const state = (data as { state?: unknown }).state;
  if (state === "none") return AGENT_HITL_SCREEN_NONE;
  if (state !== "asking") return null;
  const runId = (data as { runId?: unknown }).runId;
  const gate = (data as { gate?: unknown }).gate;
  if (typeof runId !== "string" || runId.length === 0) return null;
  if (gate === null || typeof gate !== "object") return null;
  const reviewTaskId = (gate as { reviewTaskId?: unknown }).reviewTaskId;
  const xRenderer = (gate as { xRenderer?: unknown }).xRenderer;
  if (typeof reviewTaskId !== "string" || reviewTaskId.length === 0) return null;
  if (typeof xRenderer !== "string" || xRenderer.length === 0) return null;
  const screenRef = (data as { screenRef?: unknown }).screenRef;
  const fieldName = (gate as { fieldName?: unknown }).fieldName;
  const asRecord = (value: unknown): Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  return {
    state: "asking",
    runId,
    screenRef: typeof screenRef === "string" ? screenRef : null,
    gate: {
      reviewTaskId,
      xRenderer,
      inputSchema: asRecord((gate as { inputSchema?: unknown }).inputSchema),
      currentValues: asRecord((gate as { currentValues?: unknown }).currentValues),
      fieldName: typeof fieldName === "string" ? fieldName : null,
    },
  };
}

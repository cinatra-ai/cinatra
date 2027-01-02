"use client";

import { useEffect, useState } from "react";
import type { PresentationHint } from "./result-renderers";
import {
  declaresLifecycleInteraction,
  readLifecycleInterruptInteraction,
  type LifecycleInterruptInteraction,
} from "@cinatra-ai/agent-ui-protocol/renderable-views/lifecycle-cards";
import {
  A2UI_FRAME_MAX_BYTES,
  a2uiSerialisedBytes,
  readA2UiFrame,
  type A2UiFrame,
} from "@cinatra-ai/agent-ui-protocol";
import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "./agent-builder-ids";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type AgUiRunStreamOptions = {
  /** Open the EventSource only when true. Pass run.agUiEnabled === true. */
  enabled: boolean;
  /** Initial status — seeded from the DB-backed REST endpoint before the SSE stream opens. Required. */
  initialStatus: string;
  /**
   * DB-seeded initial text for Results-tab hydration on page load.
   * Non-empty only for external runs that completed cleanly (persisted by
   * external-sse-proxy.ts). Empty or absent for internal runs, incomplete
   * externals, and legacy rows. When the SSE stream is open, live TEXT_MESSAGE_*
   * deltas overwrite this seed starting at the reset inside the main useEffect.
   */
  initialStreamedText?: string;
};

export type InterruptContext = {
  schema: Record<string, unknown>;
  xRenderer: string;
  /**
   * Data only: no key of it is read as an instruction. A drawing hint rides in
   * ``schema`` under GATE_DRAWING_HINT (``gateDrawingHint``, cinatra#5951).
   * The hook forwards ``values`` by reference (see INTERRUPT case below) —
   * no restructuring, no key stripping.
   */
  values: Record<string, unknown>;
  reviewTaskId: string;
  /**
   * Schema property name carried on INTERRUPT (5th arg of
   * `AgUiAdapter.onInterrupt`). Set by the setup-loop in execution.ts —
   * tells the chat-side panel which key to wrap primitive onChange values
   * into when calling `approveReviewTask({ [fieldName]: value }, fieldName)`.
   * `undefined` for non-setup-loop INTERRUPTs (WayFlow A2A gates, output
   * renderers) — those paths already operate on full schemas.
   */
  fieldName?: string;
};

/**
 * A TYPED LIFECYCLE interrupt (cinatra#2568, epic #2564 S4) — an interaction the
 * run is genuinely blocked on that is NOT a review task. Today that is the
 * run-start `recommendation_hold`.
 *
 * Kept in its OWN slot, never folded into `interruptContext`, because that slot
 * has exactly one meaning to every consumer: "a review task awaits approval",
 * submitted via `approveReviewTask`. A hold submitted there would approve
 * nothing and resume nothing — its decisions are
 * `confirmRunRecommendationAction` / `skipRunRecommendationAction`. Two slots
 * make the routing rule structural instead of a convention a later edit can
 * quietly break.
 *
 * `ref` is opaque: the card resolves the authoritative state server-side against
 * the reader. Nothing here is displayable on its own, by design.
 */
export type LifecycleInterruptContext = LifecycleInterruptInteraction & {
  /** The hold's stable per-run gate identity, off the same INTERRUPT event. */
  reviewTaskId: string;
};

export type AgUiRunStreamResult = {
  /** How many starts of the run this page has read. Each one makes an older reading of the run's row out of date. */
  starts: number;
  /** How many of them followed a stop. Counted frame by frame, so frames drawn together count too (cinatra#7462). */
  restarts: number;
  /** Live run status derived from SSE events. Seeded from options.initialStatus — never null. */
  status: string;
  /** Error message from RUN_ERROR event. Null until failure. */
  error: string | null;
  /** PresentationHint from the latest STATE_SNAPSHOT event. Null until received. */
  presentationHint: PresentationHint | null;
  /** True while status is "running", "queued", or "pending_approval". */
  isLive: boolean;
  /**
   * Active INTERRUPT context when the run is paused for HITL. Null when no
   * interrupt active. REVIEW-TASK GATES ONLY — a typed lifecycle interrupt
   * never lands here (see `lifecycleInterrupt`).
   */
  interruptContext: InterruptContext | null;
  /**
   * Active TYPED LIFECYCLE interrupt (the run-start recommendation hold). Null
   * when none. Cleared by RESUME, by a (re-)start, and by either terminal
   * event — a hold cannot outlive its run.
   */
  lifecycleInterrupt: LifecycleInterruptContext | null;
  /**
   * Accumulated text from AG-UI TEXT_MESSAGE_CONTENT deltas.
   * Empty string until the first TEXT_MESSAGE_CONTENT event with a string delta arrives.
   * External A2A runs (helloworld-style peers) surface their output here; internal
   * LangGraph runs never emit TEXT_MESSAGE_* so this stays "".
   */
  streamedText: string;
  /**
   * Structured JSON frames from AG-UI DATA_PART events. Empty
   * array until the first DATA_PART arrives. Non-object payloads are dropped
   * at ingestion (typeof !== "object" OR Array.isArray) so consumers can
   * safely JSON.stringify without a guard.
   */
  dataPartFrames: Record<string, unknown>[];
  /**
   * The run's A2UI frames (cinatra#5650), per surface id: each live surface's
   * messages in arrival order since its latest `createSurface`. A2UI applies
   * them in order (create, then component and data-model updates by id and
   * path), so a renderer rebuilds the surface by replaying the list. A repeated
   * `createSurface` starts the list again, `deleteSurface` removes the entry,
   * and an update for a surface that was never created is dropped. A terminal
   * event (RUN_FINISHED, also for a stopped run, or RUN_ERROR) ends every
   * surface of the run: the dual adapter publishes the AG-UI terminal BEFORE
   * the A2UI `deleteSurface`, and the stream closes at the terminal, so that
   * frame never arrives; a finished run has no surface left to answer.
   * Each frame is an UNTRUSTED `A2UiFrame`: its kind and surface id are
   * checked, its `message` is not. The renderer that will draw a surface
   * validates the message against the component types before use (a later
   * pull request of cinatra#5290). Nothing draws these yet.
   * An `a2ui` event above the frame byte bound is dropped before it is parsed
   * (cinatra#5680); every surface live at that moment then gets a frame with
   * no message, so it reads as "cannot be shown" until its next createSurface.
   */
  a2uiSurfaces: Record<string, A2UiFrame[]>;
};

function applyA2UiFrame(
  surfaces: Record<string, A2UiFrame[]>,
  frame: A2UiFrame,
): Record<string, A2UiFrame[]> {
  const { surfaceId, kind } = frame;
  if (kind === "createSurface") return { ...surfaces, [surfaceId]: [frame] };
  if (!surfaces[surfaceId]) return surfaces;
  if (kind === "deleteSurface") {
    const { [surfaceId]: _deleted, ...rest } = surfaces;
    void _deleted;
    return rest;
  }
  return { ...surfaces, [surfaceId]: [...surfaces[surfaceId], frame] };
}

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

type RunStreamEvent = { type: string; [key: string]: unknown };
type RunStreamListener = (event: RunStreamEvent) => void;
type A2UiFrameListener = (frame: A2UiFrame) => void;
type SharedRunStream = {
  source: EventSource | null;
  /** The last log entry read: a stream opened again goes on after it. */
  lastEntryId: string | null;
  /** The last entry read is an end of the run, and this is the entry before it (null: none). */
  end: { after: string | null } | null;
  /** How many resumes of the run are under way: an end read meanwhile may not be its last. */
  resuming: number;
  listeners: Set<RunStreamListener>;
  a2uiListeners: Set<A2UiFrameListener>;
  /** Both kinds in arrival order, so a later listener replays them in order. */
  history: Array<{ event: RunStreamEvent } | { frame: A2UiFrame }>;
  /** The surfaces created and not deleted, by the frames kept so far. */
  liveSurfaces: Set<string>;
  closed: boolean;
};

const runStreams = new Map<string, SharedRunStream>();

function closeRunStream(stream: SharedRunStream) {
  if (stream.closed) return;
  stream.closed = true;
  stream.source?.close();
}

/** Opens the run's stream after this log entry (null: from the start), and hands what arrives to the listeners. */
function connect(runId: string, shared: SharedRunStream, after: string | null) {
  closeRunStream(shared);
  const url = `/api/agents/runs/${encodeURIComponent(runId)}/stream`;
  const source = new EventSource(after ? `${url}?after=${after}` : url);
  shared.source = source;
  shared.closed = false;
  source.onmessage = (message: MessageEvent<string>) => {
    if (shared.closed) return;
    let event: RunStreamEvent;
    try {
      event = JSON.parse(message.data) as RunStreamEvent;
    } catch {
      return;
    }
    if (!event || typeof event.type !== "string") return;
    const ends = event.type === "RUN_FINISHED" || event.type === "RUN_ERROR";
    if (message.lastEventId) {
      shared.end = ends ? { after: shared.lastEntryId } : null;
      shared.lastEntryId = message.lastEventId;
    }
    shared.history.push({ event });
    for (const subscriber of [...shared.listeners]) subscriber(event);
    if (ends) {
      closeRunStream(shared);
      if (shared.resuming) connect(runId, shared, shared.lastEntryId);
    }
  };
  // The run's A2UI frames arrive as the named SSE event `a2ui` (the route
  // sends them so `onmessage` never sees them). Data that does not parse,
  // or that readA2UiFrame refuses (no object, no single known kind, no
  // surface of this run), is dropped; the message itself stays unjudged.
  const keep = (frame: A2UiFrame) => {
    shared.history.push({ frame });
    for (const subscriber of [...shared.a2uiListeners]) subscriber(frame);
  };
  source.addEventListener("a2ui", (message: MessageEvent<string>) => {
    if (shared.closed) return;
    // cinatra#5680: data above the frame byte bound is dropped unparsed. Its
    // surface id is inside the frame, and the SSE envelope carries only the
    // log entry id, so the hook cannot tell which surface lost it: every
    // live surface gets a frame with no message, which the surface reader
    // refuses, so each reads as "cannot be shown" rather than drawing
    // without the lost frame. A later createSurface starts a surface again.
    if (a2uiSerialisedBytes(message.data, A2UI_FRAME_MAX_BYTES) > A2UI_FRAME_MAX_BYTES) {
      for (const surfaceId of shared.liveSurfaces) {
        keep({ kind: "updateDataModel", surfaceId, message: null });
      }
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(message.data);
    } catch {
      return;
    }
    const frame = readA2UiFrame(parsed, runId);
    if (!frame) return;
    if (frame.kind === "createSurface") shared.liveSurfaces.add(frame.surfaceId);
    if (frame.kind === "deleteSurface") shared.liveSurfaces.delete(frame.surfaceId);
    keep(frame);
  });
  // EventSource reconnects itself on transient errors. Only a terminal
  // event or the final subscriber leaving closes the shared transport.
}

/**
 * Resumes a run whose page closed its stream at the run's end, and lets the page
 * follow it (cinatra#7462). While `resume` is under way no end is taken for the
 * last: the stream goes on after it, so the run's next start reaches the page.
 * When `resume` has answered and the last entry read is an end, the server is
 * asked again from before it. It sends that end once more when it is the run's
 * last, and passes over it when the run started after it.
 */
export async function followRunAfterItsEnd<Result>(runId: string, resume: () => Promise<Result>): Promise<Result> {
  const stream = runStreams.get(runId);
  if (!stream) return resume();
  stream.resuming += 1;
  if (stream.closed) connect(runId, stream, stream.lastEntryId);
  try {
    return await resume();
  } finally {
    stream.resuming -= 1;
    if (!stream.resuming && stream.end && runStreams.get(runId) === stream) connect(runId, stream, stream.end.after);
  }
}

function subscribeToRunStream(
  runId: string,
  listener: RunStreamListener,
  a2uiListener: A2UiFrameListener,
) {
  let stream = runStreams.get(runId);
  if (!stream) {
    stream = {
      source: null,
      lastEntryId: null,
      end: null,
      resuming: 0,
      listeners: new Set(),
      a2uiListeners: new Set(),
      history: [],
      liveSurfaces: new Set(),
      closed: false,
    };
    runStreams.set(runId, stream);
    connect(runId, stream, null);
  }

  stream.listeners.add(listener);
  stream.a2uiListeners.add(a2uiListener);
  // A panel can mount after its watcher has already received events. Preserve
  // the server's replay behavior for that panel without opening another source.
  // The history and terminal state live only as long as this run has listeners.
  for (const item of stream.history) {
    if ("event" in item) listener(item.event);
    else a2uiListener(item.frame);
  }

  return () => {
    stream.listeners.delete(listener);
    stream.a2uiListeners.delete(a2uiListener);
    if (stream.listeners.size === 0) {
      closeRunStream(stream);
      runStreams.delete(runId);
    }
  };
}

/**
 * Subscribe to the AG-UI SSE stream for a run and derive status + presentationHint.
 *
 * Scope: handles the AG-UI run lifecycle events:
 *   RUN_STARTED, STATE_SNAPSHOT, INTERRUPT, RESUME, RUN_FINISHED, RUN_ERROR.
 *
 * Does NOT build a message array — messages and HITL context come from the
 * existing polling path in AgenticRunPanel. Text/tool event handling will be
 * added in a later phase when the execution engine emits those events.
 *
 * Bootstrap contract: caller must seed options.initialStatus from the DB-backed
 * REST endpoint before this hook is called. The SSE stream is delta-only — it
 * does not replay events that occurred before subscription. status is always a
 * string (seeded from initialStatus) — callers never need a null guard on it.
 */
export function useAgUiRunStream(
  runId: string,
  options: AgUiRunStreamOptions,
): AgUiRunStreamResult {
  const { enabled, initialStatus, initialStreamedText } = options;

  const [status, setStatus] = useState<string>(initialStatus);
  const [starts, setStarts] = useState(0);
  const [restarts, setRestarts] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [presentationHint, setPresentationHint] = useState<PresentationHint | null>(null);
  const [interruptContext, setInterruptContext] = useState<InterruptContext | null>(null);
  const [lifecycleInterrupt, setLifecycleInterrupt] =
    useState<LifecycleInterruptContext | null>(null);
  const [streamedText, setStreamedText] = useState<string>(initialStreamedText ?? "");
  const [dataPartFrames, setDataPartFrames] = useState<Record<string, unknown>[]>([]);
  const [a2uiSurfaces, setA2UiSurfaces] = useState<Record<string, A2UiFrame[]>>({});
  const [streamSeed, setStreamSeed] = useState({ runId, enabled, initialStreamedText });

  // Reset before rendering a changed subscription, so another run's output
  // cannot appear while its effect is being replaced. Live and replayed events
  // then build on this DB seed through the subscriber below.
  if (
    streamSeed.runId !== runId ||
    streamSeed.enabled !== enabled ||
    streamSeed.initialStreamedText !== initialStreamedText
  ) {
    setStreamSeed({ runId, enabled, initialStreamedText });
    if (enabled) {
      setStreamedText(initialStreamedText ?? "");
      setDataPartFrames([]);
      setA2UiSurfaces({});
      setError(null);
      setPresentationHint(null);
      setInterruptContext(null);
      setLifecycleInterrupt(null);
    }
  }

  // A run whose DB-seeded status is terminally `failed` must never be
  // re-animated by replayed history (cinatra#809). The SSE route replays the
  // full event log for fresh subscribers, and a dispatch-time failure can
  // leave RUN_STARTED (and INTERRUPT) frames in the log without a terminal
  // RUN_ERROR — replaying those flipped a dead run back to "running"
  // (perpetual spinner + Pause) or re-opened a dead HITL gate. The only way
  // out of `failed` is resetAgentRun (failed → pending_input), which
  // re-renders the page with a fresh initialStatus, so pinning is safe for
  // the lifetime of this mount. Terminal events (RUN_ERROR / RUN_FINISHED)
  // and content events (TEXT_MESSAGE_* / DATA_PART) still apply.
  const seededFailed = initialStatus === "failed";

  const isLive =
    status === "running" || status === "queued" || status === "pending_approval";

  useEffect(() => {
    if (!enabled) return;

    // A terminally-failed run's surfaces are dead gates like its INTERRUPTs
    // (cinatra#809), so replayed A2UI frames are not kept for it.
    const onA2UiFrame = (frame: A2UiFrame) => {
      if (seededFailed) return;
      setA2UiSurfaces((prev) => applyA2UiFrame(prev, frame));
    };

    // Counted anew here: a new subscription reads the same frames again.
    let restartsRead = 0;
    let stopRead = false;
    return subscribeToRunStream(runId, (event) => {
      switch (event.type) {
        case "RUN_STARTED":
          // Replayed RUN_STARTED must not regress a terminally-failed run
          // back to "running" (cinatra#809 — see seededFailed above).
          if (seededFailed) break;
          setStatus("running");
          setStarts((n) => n + 1);
          if (stopRead) restartsRead += 1;
          stopRead = false;
          setRestarts(restartsRead);
          // Clear stale interrupt context when run (re-)starts — covers the setup-loop
          // path which never emits RESUME before dispatching to LangGraph.
          setInterruptContext(null);
          // A running run is not held: the hold is strictly pre-dispatch, so a
          // (re-)start is proof its question was answered.
          setLifecycleInterrupt(null);
          // A surface of before the start can be answered no more. The run's
          // end clears them too, but the log passes over an end that this start
          // follows (cinatra#7462).
          setA2UiSurfaces({});
          break;

        case "STATE_SNAPSHOT":
          // Cast is safe — DispatchRenderer has a default:return null for unknown types.
          setPresentationHint((event.snapshot as PresentationHint) ?? null);
          break;

        case "INTERRUPT": {
          // A replayed INTERRUPT on a terminally-failed run is a dead gate —
          // its review task can no longer be approved. Re-opening it would
          // both mask the failure and dead-end the user (cinatra#809).
          if (seededFailed) break;
          // TYPED LIFECYCLE INTERRUPT (cinatra#2568) — the routing fork, and it
          // comes FIRST so a lifecycle interaction can never fall through into
          // the review-task slot below.
          //
          // Two things deliberately do NOT happen on this arm:
          //   - `interruptContext` is not set. That slot's consumers submit to
          //     `approveReviewTask`; a hold's decisions are the recommendation
          //     confirm/skip actions, which are what actually release the park.
          //   - the status is NOT moved to `pending_approval`. A held run is
          //     `pending_input` — it has not been dispatched at all — and
          //     claiming otherwise would both misreport the run and hand the
          //     panel's approval chrome a gate that does not exist.
          //
          // PRESENCE GATES, VALIDITY PERMITS. Anything that DECLARES an
          // interaction leaves the review-task path here, whether or not this
          // build can parse it. A payload we cannot parse is DROPPED — it draws
          // no card (there is nothing to resolve) and it must not fall through
          // to the approval form either, because a forward version or a frame
          // minted under a rotated secret is still not a review task.
          if (declaresLifecycleInteraction(event)) {
            const lifecycle = readLifecycleInterruptInteraction(event);
            if (!lifecycle) break;
            const reviewTaskId = (event as { reviewTaskId?: unknown }).reviewTaskId;
            setLifecycleInterrupt({
              ...lifecycle,
              reviewTaskId: typeof reviewTaskId === "string" ? reviewTaskId : "",
            });
            break;
          }
          // Read the 5th INTERRUPT arg (`fieldName`) that the
          // setup-loop sets on `adapter.onInterrupt(schema, xRenderer, values,
          // reviewTaskId, fieldName)` in execution.ts. Without surfacing it
          // to InterruptCtx, the schema-field-fallback panel had no way to
          // wrap primitive onChange values (`"https://example.com"` string)
          // into the `{[fieldName]: value}` shape that approveReviewTask
          // requires. Without the wrap the setup-loop re-emits the same gate
          // forever because inputParams stays empty (review-task-actions.ts
          // setup-* branch silently no-ops when values is a primitive AND
          // fieldName is undefined).
          const interruptEvent = event as unknown as {
            schema: Record<string, unknown>;
            xRenderer: string;
            values?: Record<string, unknown>;
            reviewTaskId: string;
            fieldName?: string;
          };
          setStatus("pending_approval");
          setInterruptContext({
            schema: interruptEvent.schema,
            xRenderer: interruptEvent.xRenderer || SCHEMA_FIELD_FALLBACK_RENDERER_ID,
            values: interruptEvent.values ?? {},
            reviewTaskId: interruptEvent.reviewTaskId,
            fieldName: interruptEvent.fieldName,
          });
          break;
        }

        case "RESUME": {
          // INTERRUPT and RESUME do NOT close the stream — the run continues
          // and the next RUN_STARTED or terminal event drives the status.
          //
          // A RESUME RETIRES EXACTLY WHAT IT NAMES. A lifecycle RESUME clears
          // only the lifecycle slot; an ordinary one clears only the review-task
          // slot. Clearing both would let an unrelated gate's resume drop a live
          // hold's card — and the server already refuses to forward a lifecycle
          // RESUME the park does not agree is over, so a cleared card here means
          // the run really is no longer held.
          if (declaresLifecycleInteraction(event)) {
            setLifecycleInterrupt(null);
          } else {
            setInterruptContext(null);
          }
          break;
        }

        case "RUN_FINISHED": {
          const finishedStatus = event.status === "stopped" ? "stopped" : "completed";
          setStatus(finishedStatus);
          stopRead = finishedStatus === "stopped";
          setA2UiSurfaces({});
          setLifecycleInterrupt(null);
          break;
        }

        case "RUN_ERROR":
          setStatus("failed");
          setError(typeof event.message === "string" ? event.message : "Unknown error");
          setA2UiSurfaces({});
          setLifecycleInterrupt(null);
          break;

        case "TEXT_MESSAGE_START":
          // New message sequence. If we already have
          // accumulated text from a prior sequence, separate with a blank line.
          // On the first sequence (streamedText === ""), keep it empty so no
          // leading newlines appear.
          setStreamedText((prev) => (prev ? prev + "\n\n" : prev));
          break;

        case "TEXT_MESSAGE_CONTENT": {
          // AG-UI protocol: `delta` is the incremental chunk. Defensive narrowing
          // matches the RUN_ERROR pattern above (`typeof event.message === "string"`).
          const delta = typeof event.delta === "string" ? event.delta : "";
          if (delta.length > 0) setStreamedText((prev) => prev + delta);
          break;
        }

        case "TEXT_MESSAGE_END":
          // No-op — content is already accumulated via TEXT_MESSAGE_CONTENT.
          break;

        case "DATA_PART": {
          const data = (event as { data?: unknown }).data;
          // Narrow to plain object. Arrays, primitives, null, and undefined drop silently.
          if (data && typeof data === "object" && !Array.isArray(data)) {
            setDataPartFrames((prev) => [...prev, data as Record<string, unknown>]);
          }
          break;
        }

        default:
          // Unknown or future event types (TOOL_CALL_*) — silently skip.
          break;
      }
    }, onA2UiFrame);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runId, enabled, initialStreamedText]); // Re-seed on prop change

  return {
    starts,
    restarts,
    status,
    error,
    presentationHint,
    isLive,
    interruptContext,
    lifecycleInterrupt,
    streamedText,
    dataPartFrames,
    a2uiSurfaces,
  };
}

import "server-only";

import { readRecentRunEventsReverse, readRunEvents } from "@cinatra-ai/a2a";

import type { AgUiEvent } from "./events";
import {
  A2UI_FRAME_MAX_BYTES,
  a2uiGateSurfaceId,
  readA2UiFrame,
  type A2UiFrame,
} from "./a2ui-messages";

/**
 * Does this INTERRUPT declare a typed lifecycle interaction (cinatra#2568)?
 *
 * Deliberately a PRESENCE check rather than a call into
 * `readLifecycleInterruptInteraction`, for two reasons:
 *
 *  - SEMANTICS. This module's question is "is this an ordinary review-task
 *    gate?", and the answer must be NO for anything that declares a lifecycle
 *    interaction at all — including a malformed or forward-versioned one. The
 *    strict parser answers a different question ("which interaction is this?")
 *    and would let a payload it cannot parse fall through into the gate path,
 *    which is exactly the confusion this guard exists to prevent.
 *  - GRAPH. The strict parser lives with the zod card registry, which the four
 *    locked latency-budgeted routes reach through this subscriber but have no
 *    use for; importing it here would pull the whole renderable-view schema
 *    chain into all of them.
 *
 * The only shared knowledge is the field NAME, which the contract fixes
 * (CONTRACT.md §3.1).
 */
function declaresLifecycleInteraction(event: unknown): boolean {
  const interaction = (event as { interaction?: unknown }).interaction;
  return (
    typeof interaction === "object" &&
    interaction !== null &&
    !Array.isArray(interaction)
  );
}

/**
 * Snapshot the latest active AG-UI INTERRUPT for a run, walking the Redis
 * Streams log newest-first.
 *
 * Returns the most-recent INTERRUPT payload unless a terminal frame
 * (RUN_FINISHED / RUN_ERROR) was emitted after it - in that case the run
 * has ended and there's no active interrupt to surface. Bounded reverse
 * read; no subscription, no live-tail. Suitable for REST snapshot
 * responses (e.g. `/api/agents/runs/[runId]`).
 *
 * Used by the run-detail REST route so SSR + `page.reload()` deliver the
 * gate's `xRenderer` + `schema` + `values` on first paint without waiting
 * for the SSE INTERRUPT to re-arrive. This avoids returning an empty
 * `xRenderer` for WayFlow gates and removes dependence on SSE hydration,
 * which can race with page reload and dev-server timing.
 */
export type LatestAgUiInterrupt = {
  xRenderer: string;
  schema: Record<string, unknown>;
  values: Record<string, unknown>;
  reviewTaskId: string;
  fieldName?: string;
};

export async function readLatestAgUiInterrupt(
  runId: string,
): Promise<LatestAgUiInterrupt | null> {
  const events = await readRecentRunEventsReverse(runId, 300, {
    maxA2uiEntryBytes: A2UI_FRAME_MAX_BYTES,
  });

  for (const { event } of events) {
    if ((event as { channel?: string }).channel !== "ag-ui") continue;
    const t = (event as { type?: string }).type;

    // Newer terminal frame means the run is over -> no active interrupt.
    if (t === "RUN_FINISHED" || t === "RUN_ERROR") return null;

    if (t === "INTERRUPT") {
      // A TYPED LIFECYCLE interrupt is not a review-task gate (cinatra#2568).
      // This snapshot feeds `deriveRunHitlContext`, whose whole contract is
      // "which gate is this run paused on" — and its consumers submit the
      // answer to the review-task approve path. A run-start recommendation hold
      // is emitted BEFORE dispatch and outlives its own release in the durable
      // log, so without this skip a later `pending_approval` run whose real
      // gate emitted no interrupt (the WayFlow / setup fallback paths) would
      // pick the HOLD up as its gate and render an approval form for it. Skip
      // and keep walking: a genuine gate is always NEWER than the pre-dispatch
      // hold, so continuing can only find the right one.
      if (declaresLifecycleInteraction(event)) continue;
      const xRenderer =
        typeof (event as { xRenderer?: unknown }).xRenderer === "string"
          ? ((event as { xRenderer: string }).xRenderer)
          : "";
      if (!xRenderer) continue;
      const schema =
        typeof (event as { schema?: unknown }).schema === "object" &&
        (event as { schema?: unknown }).schema !== null
          ? ((event as { schema: Record<string, unknown> }).schema)
          : {};
      const values =
        typeof (event as { values?: unknown }).values === "object" &&
        (event as { values?: unknown }).values !== null
          ? ((event as { values: Record<string, unknown> }).values)
          : {};
      const reviewTaskId =
        typeof (event as { reviewTaskId?: unknown }).reviewTaskId === "string"
          ? ((event as { reviewTaskId: string }).reviewTaskId)
          : "";
      const fieldName =
        typeof (event as { fieldName?: unknown }).fieldName === "string"
          ? ((event as { fieldName: string }).fieldName)
          : undefined;
      return { xRenderer, schema, values, reviewTaskId, fieldName };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// AG-UI subscriber backed by the unified Redis Streams event log
// (packages/a2a/src/event-log.ts). Using the durable stream avoids the race
// window where events published during subscriber startup can be lost by
// fire-and-forget pub/sub.
//
// The unified stream (cinatra:a2a:events:{runId}) carries events from both
// A2A producers and AG-UI producers. Each payload carries a `channel`
// discriminator; this subscriber filters to `channel === "ag-ui"`.
//
// API:
//   - subscribeToAgUiEvents -> yields AgUiEvent (backwards compatible)
//   - subscribeToAgUiEventsWithId -> yields { id, event } for SSE id: frames
//   - subscribeToRunStreamWithId -> also yields the run's A2UI frames
//     (`channel === "a2ui"`) as { id, a2ui }, in log order (cinatra#5650)
//
// Terminal detection: the generator returns on RUN_FINISHED or RUN_ERROR.
// ---------------------------------------------------------------------------

const DEFAULT_INACTIVITY_TIMEOUT_MS = 2 * 60 * 1000; // 2 minutes

export type AgUiSubscribeOptions = {
  signal?: AbortSignal;
  /**
   * Inactivity guard - if no events arrive within this window the
   * generator returns without yielding a synthetic terminal. Default: 2
   * minutes.
   */
  inactivityTimeoutMs?: number;
  /**
   * Resume from a specific Redis Streams entry ID. Value must match
   * /^\d+-\d+$/ (unvalidated here; the route validates before passing
   * through). When undefined, yields from the beginning of the stream.
   */
  fromId?: string;
  /** Kept for backwards compatibility with existing callers; ignored here. */
  redisUrl?: string;
};

/**
 * Yield AG-UI events for the given run, filtered from the unified Redis
 * Streams log. Closes after terminal (RUN_FINISHED or RUN_ERROR) or
 * inactivity.
 *
 * Callers that don't supply fromId get the full history.
 */
export async function* subscribeToAgUiEvents(
  runId: string,
  options: AgUiSubscribeOptions = {},
): AsyncGenerator<AgUiEvent> {
  for await (const { event } of subscribeToAgUiEventsWithId(runId, options)) {
    yield event;
  }
}

/**
 * Variant that also yields the Redis Streams entry ID so SSE routes can emit
 * `id: <id>\n` frames and browser EventSource auto-resumes on reconnect.
 */
export async function* subscribeToAgUiEventsWithId(
  runId: string,
  options: AgUiSubscribeOptions = {},
): AsyncGenerator<{ id: string; event: AgUiEvent }> {
  for await (const item of readRunStream(runId, options, false)) {
    if ("event" in item) yield item;
  }
}

/**
 * One A2UI entry of the run's log as the frame a reader receives: the
 * published message without its channel discriminator, read by readA2UiFrame.
 * Null for a frame that is not an object, carries no single known kind, or
 * names no surface of this run; the message is passed on unjudged. The run
 * stream (`subscribeToRunStreamWithId`) and the paused step's surface read
 * (`readRunGateSurfaceFrames`) both take their frames from here.
 */
function runLogA2UiFrame(payload: Record<string, unknown>, runId: string): A2UiFrame | null {
  const { channel: _a2uiChannel, ...published } = payload;
  void _a2uiChannel;
  return readA2UiFrame(published, runId);
}

/**
 * THE PAUSED STEP'S PUBLISHED SURFACE, as a snapshot (cinatra#5649): the frames
 * of the surface `a2uiGateSurfaceId(runId, reviewTaskId)` from its newest
 * `createSurface` on, in log order, exactly as the run stream hands them to a
 * screen that holds the stream. Null when the run log holds no such surface in
 * its recent entries, when that surface was deleted after it was created, or
 * when the run ended after it (a reader ends every surface of the run at the
 * terminal). A bounded reverse read; no subscription.
 *
 * `creation` is the log entry id of that `createSurface`: two reads of the same
 * creation name the same entry, and a surface created again under the same id
 * names a new one, even when its frames are the same.
 */
export type RunGateSurfaceRead = { creation: string; frames: A2UiFrame[] };

export async function readRunGateSurfaceFrames(
  runId: string,
  reviewTaskId: string,
): Promise<RunGateSurfaceRead | null> {
  const surfaceId = a2uiGateSurfaceId(runId, reviewTaskId);
  const entries = await readRecentRunEventsReverse(runId, 300, {
    maxA2uiEntryBytes: A2UI_FRAME_MAX_BYTES,
  });
  const newestFirst: A2UiFrame[] = [];
  for (const { id, event: payload } of entries) {
    const channel = (payload as { channel?: string }).channel;
    if (channel === "ag-ui") {
      const t = (payload as { type?: string }).type;
      if (t === "RUN_FINISHED" || t === "RUN_ERROR") return null;
      continue;
    }
    if (channel !== "a2ui") continue;
    const frame = runLogA2UiFrame(payload, runId);
    if (!frame || frame.surfaceId !== surfaceId) continue;
    if (frame.kind === "deleteSurface") return null;
    newestFirst.push(frame);
    if (frame.kind === "createSurface") return { creation: id, frames: newestFirst.reverse() };
  }
  return null;
}

/** The run stream's options: those of the AG-UI subscriber it reads, each one honoured. */
export type RunStreamSubscribeOptions = Pick<
  AgUiSubscribeOptions,
  "signal" | "inactivityTimeoutMs" | "fromId"
>;

/** One item of a run's stream: an AG-UI event or one of the run's A2UI frames. */
export type RunStreamItem =
  | { id: string; event: AgUiEvent }
  | { id: string; a2ui: A2UiFrame };

/**
 * The run's AG-UI events AND its A2UI frames (cinatra#5650), in log order and
 * on the same resume cursor. A malformed A2UI frame, or one naming a surface
 * of another run, is dropped. Closes like `subscribeToAgUiEventsWithId`.
 */
export async function* subscribeToRunStreamWithId(
  runId: string,
  options: RunStreamSubscribeOptions = {},
): AsyncGenerator<RunStreamItem> {
  yield* readRunStream(runId, options, true);
}

async function* readRunStream(
  runId: string,
  options: RunStreamSubscribeOptions,
  withA2Ui: boolean,
): AsyncGenerator<RunStreamItem> {
  const inactivityMs =
    options.inactivityTimeoutMs ?? DEFAULT_INACTIVITY_TIMEOUT_MS;

  for await (const { id, event: payload } of readRunEvents(runId, {
    fromId: options.fromId,
    signal: options.signal,
    inactivityMs,
    maxA2uiEntryBytes: A2UI_FRAME_MAX_BYTES,
  })) {
    // Filter - unified stream also carries A2A-channel events from the
    // same run (e.g. when both producers emit during a single run).
    const channel = (payload as { channel?: string }).channel;
    if (channel === "a2ui" && withA2Ui) {
      const frame = runLogA2UiFrame(payload, runId);
      if (!frame) {
        console.warn("[ag-ui-subscriber] dropped a2ui frame %s for run %s", id, runId);
        continue;
      }
      yield { id, a2ui: frame };
      continue;
    }
    if (channel !== "ag-ui") continue;

    // Strip the channel discriminator before yielding so the event matches
    // the on-the-wire AgUiEvent shape.
    const { channel: _discriminator, ...rest } = payload as Record<
      string,
      unknown
    > & { channel?: string };
    void _discriminator;
    const event = rest as unknown as AgUiEvent;

    yield { id, event };

    // Terminal detection follows the AG-UI stream contract. The dual adapter
    // publishes its A2UI `deleteSurface` AFTER this terminal, as a separate
    // write with no end marker, so it is not waited for: a reader ends every
    // surface of the run at the terminal (use-ag-ui-run-stream.ts).
    if (event.type === "RUN_FINISHED" || event.type === "RUN_ERROR") {
      return;
    }
  }
}

import "server-only";
/**
 * One answer of an assistant, from its first word to its stored end (cinatra#7964).
 *
 * THE RUN OWNS ITS END. It writes what the assistant says into the durable log of the
 * run, and it stores the end: state, text and cards. The response to the page only reads
 * the log. However that reading goes, the answer is stored.
 *
 * NOBODY HEARS OF A GOOD END BEFORE IT IS STORED. The word for it goes into the log after
 * the row is written. When the row does not have it, readers hear an error in its place.
 *
 * A LOG THAT BREAKS, OR DOES NOT REPLY, ends the answer at once. Nobody waits for its
 * assistant, and what that still says is ignored.
 */
import { expireRunStream, xaddRunEvent } from "@cinatra-ai/a2a";
import type { AgUiEvent } from "@cinatra-ai/agent-ui-protocol";
import { endAnswer } from "@/lib/assistant-answer-store";
import { createAgUiSinkAdapter } from "@/lib/assistant-runtime/ag-ui-sink-adapter";
import { classifyAssistantRuntimeError } from "@/lib/assistant-runtime/ports";

/** How long the log may take for ONE event. Each event has this time from its own start:
 *  a slow log is not a broken one, however many events wait. */
const LOG_EVENT_MS = 10_000;
/** The limit is counted in steps of this length. */
const STEP_MS = 1_000;
/** How often an end is given to a database that cannot be reached, and the pause before the
 *  next time. */
const END_TRIES = 3;
const END_AGAIN_MS = 2_000;

/** ChatStreamSink-shaped producer: drives the assistant turn, emitting bespoke
 *  sink events (`text` / `thinking_*` / `tool_*` / `citations` / `error` /
 *  `done`) that the AG-UI adapter translates. Resolves when the turn is done;
 *  the run calls `ensureTerminal()` for producers that return without a
 *  `done` event, and surfaces a throw as a terminal RUN_ERROR. */
export type AnswerProducer = (
  send: (event: string, data: unknown) => void,
  signal: AbortSignal,
  /**
   * The DURABLE identity of the turn the harness just bound (cinatra#2240) —
   * the `assistant_turns` row id plus the freshly-minted AG-UI run id. Handed
   * to the producer so the assistant runtime can key its per-turn
   * skill-delivery record to the same row the resume/authorization paths use,
   * instead of the runtime inventing a second identity nothing else knows.
   */
  turnIdentity: { turnId: string; runId: string },
) => Promise<void>;

export const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Start a clock that says when the log took too long, and get the function that stops it.
 *
 * Only time in which this process ran counts. One slow query can hold up the whole process,
 * and the log cannot be heard, or asked its second question, in that time. So a step that
 * ends much too late is not counted.
 */
export function logTooLong(tooLong: () => void): () => void {
  let left = LOG_EVENT_MS;
  let from = performance.now();
  const steps = setInterval(() => {
    const now = performance.now();
    if (now - from < 2 * STEP_MS) left -= STEP_MS;
    from = now;
    if (left > 0) return;
    clearInterval(steps);
    tooLong();
  }, STEP_MS);
  return () => clearInterval(steps);
}

/** What a reader hears when the log, or the row, did not take the end of an answer. */
export const streamFailed = (threadId: string, runId: string): AgUiEvent => ({
  type: "RUN_ERROR",
  threadId,
  runId,
  message: "The assistant stream failed. Please try again.",
  timestamp: Date.now(),
});

/** Publish one AG-UI event to the durable log. FAIL-LOUD (unlike the
 *  best-effort publishAgUiEvent): the log IS the wire here — a lost append
 *  would strand every subscriber without a terminal frame, so the adapter
 *  surfaces the failure instead of swallowing it. No reply in time is a failure too. */
async function publishToRunLog(runId: string, event: AgUiEvent): Promise<void> {
  let stopClock = (): void => {};
  const limit = new Promise<never>((_, reject) => {
    stopClock = logTooLong(() => reject(new Error("The log of the run did not reply.")));
  });
  const written = xaddRunEvent(runId, { channel: "ag-ui", ...(event as unknown as Record<string, unknown>) });
  await Promise.race([written, limit]).finally(stopClock);
}

/**
 * Store the end of an answer. False: its row does not have it, because the conversation was
 * deleted, or the database refused the text, or could not be reached.
 *
 * The kind of the error decides what is next, never the time it took. Postgres refused the
 * data (class 22) or its size (54), for example a text with a zero character: it will do so
 * again. Every other error can go away, so the same end is given again. The last word is
 * the state alone: an answer must not stay open for its text.
 */
async function storeEnd(end: Parameters<typeof endAnswer>[0]): Promise<boolean> {
  const notStored = (err: unknown): string => {
    console.error(`[assistants/chat] the end of run ${end.runId} was not stored:`, err);
    return String((err as { code?: unknown } | null)?.code);
  };
  for (let tried = 1; tried <= END_TRIES; tried += 1) {
    if (tried > 1) await pause(END_AGAIN_MS);
    try {
      return await endAnswer(end);
    } catch (err) {
      if (/^(22|54)/.test(notStored(err))) break;
    }
  }
  if (end.content) await endAnswer({ runId: end.runId, status: "error" }).catch(notStored);
  return false;
}

/**
 * Let the assistant answer, for the row and the log that the caller made.
 *
 * `abort` tells the assistant to stop, for a page that went away. The answer still ends when
 * its assistant does. `ended` settles after the end is stored and in the log, and never
 * rejects. `logComplete` is false when the log broke: its readers wait for an end that will
 * not come.
 */
export function runAnswer({ threadId, turnId, runId, produce }: {
  threadId: string;
  turnId: string;
  runId: string;
  produce: AnswerProducer;
}): { ended: Promise<{ logComplete: boolean }>; abort: (reason: Error) => void } {
  const abort = new AbortController();
  let logBroke = false;
  let leaveAssistant = (): void => {};
  const left = new Promise<void>((resolve) => { leaveAssistant = resolve; });
  const breakLog = (err: unknown): void => {
    logBroke = true;
    console.error(`[assistants/chat] durable publish failed for run ${runId}:`, err);
  };
  /** The word for a complete answer. It waits here until the end is stored. */
  let goodEnd: AgUiEvent | null = null;

  const adapter = createAgUiSinkAdapter({
    runId,
    threadId,
    publish: async (event) => {
      if (event.type === "RUN_FINISHED") goodEnd = event;
      else await publishToRunLog(runId, event);
    },
    onPublishFailure: (err) => {
      // Stop the runtime (don't burn work onto a dead wire), and do not wait for it.
      breakLog(err);
      abort.abort(new Error("assistant chat durable publish failed"));
      leaveAssistant();
    },
  });

  const produced = (async () => {
    adapter.start();
    try {
      await produce(adapter.send, abort.signal, { turnId, runId });
      adapter.ensureTerminal();
    } catch (err) {
      // S5 (cinatra#2390): a producer throw — including skill-delivery /
      // provider failures raised BEFORE the runtime's own stream handling —
      // is CLASSIFIED into a stable code + sanitized actionable copy, never
      // forwarded raw.
      const classified = classifyAssistantRuntimeError(err);
      adapter.ensureTerminal(classified.message, classified.code);
      console.error(
        `[assistants/chat] runProducer threw (classified ${classified.code}):`,
        err,
      );
    }
  })();

  const ended = (async () => {
    await Promise.race([produced, left]);
    // Each event has its own limit, so this has none. The first failure ends the queue.
    await adapter.drain().catch(() => {});
    // The durable per-turn content (cinatra#1037 P5.6) goes with the state, so the
    // answer survives in Postgres, not only in the bounded Redis log. `null` (an empty
    // turn) leaves content untouched.
    const content = adapter.durableContent();
    const stored = await storeEnd({
      runId,
      status: logBroke || adapter.outcome !== "completed" ? "error" : "completed",
      ...(content !== null ? { content } : {}),
    });
    if (goodEnd !== null) {
      await publishToRunLog(runId, stored ? goodEnd : streamFailed(threadId, runId)).catch(breakLog);
    }
    // The terminal replay window, per the S1 contract. Nobody needs the reply.
    void expireRunStream(runId).catch(() => {});
    return { logComplete: !logBroke };
  })();

  return { ended, abort: (reason) => abort.abort(reason) };
}

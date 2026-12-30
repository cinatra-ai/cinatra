import "server-only";
import type { AgUiEvent } from "@cinatra-ai/agent-ui-protocol";
import { subscribeToAgUiEventsWithId } from "@cinatra-ai/agent-ui-protocol/server";
import { REPLAY_FROM_START_CURSOR } from "@cinatra-ai/agent-ui-protocol/stream";

/** How long a reader waits for the next event of a log. An answer can think or work for
 *  minutes without one, so silence is not its end: `ended` and `readFromElsewhere`
 *  (answer-run.ts) say when the reading is over. As long as the log of an ended answer is kept. */
const READER_WAITS_MS = 3_600_000;
/** How long the log may take to reply to one question. A reader without a reply ends, and
 *  its answer goes on without it. */
const LOG_REPLY_MS = 10_000;

/**
 * The log of an answer, for a page: from its beginning, or after the event `fromId`.
 *
 * A log keeps about its last thousand events. A page that comes late, or that reads more
 * slowly than the answer is written, can miss some. It gets what there is, and never the
 * word for a complete answer: its reading then ends without an end (`missingEnd`).
 *
 * An event behind such a gap has no `id`. A page goes on after the last id that it got, also
 * when its connection breaks before it hears of the missing end. So it comes back to the
 * place before the gap, and the gap is found again.
 */
export async function* readAnswerLog(
  runId: string,
  options: { signal: AbortSignal; fromId?: string },
): AsyncGenerator<{ id: string; event: AgUiEvent }> {
  let whole = true;
  let first = (options.fromId ?? REPLAY_FROM_START_CURSOR) === REPLAY_FROM_START_CURSOR;
  const onGap = (): void => { whole = false; };
  const waits = { inactivityTimeoutMs: READER_WAITS_MS, replyMs: LOG_REPLY_MS };
  for await (const item of subscribeToAgUiEventsWithId(runId, { ...options, ...waits, onGap })) {
    if (first && item.event.type !== "RUN_STARTED") whole = false;
    first = false;
    if (!whole && item.event.type === "RUN_FINISHED") return;
    yield whole ? item : { ...item, id: "" };
  }
}

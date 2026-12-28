import "server-only";
/**
 * How long an answer may take (cinatra#7964).
 *
 * Nobody has to look at an answer any more, and while it runs no other one starts in
 * its conversation. So each answer has an end, whatever its provider does. Both limits
 * hold for every provider: an adapter that does not listen to a signal is left alone.
 */
import { answerToolQuietMs, noteAnswerTool } from "@/lib/assistant-answer-store";

/** The provider said nothing for this long, and no tool of the application works. Some
 *  adapters report nothing while the model thinks or writes the input of a tool, so
 *  this is longer than such a step normally takes. A tool of a foreign MCP server does
 *  not say that it works: one that takes longer than this ends the answer. */
export const SILENCE_LIMIT_MS = 300_000;
/** The longest time of an answer, whatever happens in it. Keep it also with an adapter that
 *  listens to a signal: after a stop, such an adapter can make one more request for the result
 *  of an open tool, and that one has no limit in time. No answer may wait for it. */
export const LENGTH_LIMIT_MS = 600_000;

/** A reader of the log waits longer than any answer takes. The end of the answer ends
 *  its reading, not a tool that works for some minutes without an event. */
export const READER_WAITS_MS = LENGTH_LIMIT_MS + 60_000;

/** How often a tool notes that it still works. */
const TOOL_NOTE_MS = 30_000;
/** When to look again after the database did not reply. */
const RETRY_MS = 5_000;

const minutes = (ms: number) => `${ms / 60_000} minutes`;

/** An answer reached a limit. The person reads the text. */
export class AnswerLimitError extends Error {
  /** `unseen`: its page went away, and newer questions came. */
  constructor(limit: "silence" | "length" | "unseen") {
    super(
      {
        silence: `The assistant said nothing for ${minutes(SILENCE_LIMIT_MS)}. This answer was ended.`,
        length: `This answer took longer than ${minutes(LENGTH_LIMIT_MS)}. It was ended.`,
        unseen: "This answer was ended before it was complete.",
      }[limit],
    );
    this.name = "AnswerLimitError";
  }
}

export type AnswerWatch = {
  /** The provider said something. */
  heard: () => void;
  /** A tool starts in this process. Call the result at its end. */
  tool: () => () => void;
  stop: () => void;
};

/** Watch an answer from now on. `onLimit` comes once at most, and not after `stop`. */
export function watchAnswer(runId: string, onLimit: (limit: AnswerLimitError) => void): AnswerWatch {
  let on = true;
  let tools = 0;
  let heardAt = performance.now();
  let next: ReturnType<typeof setTimeout> | undefined;

  const stop = (): void => {
    on = false;
    clearTimeout(next);
    clearTimeout(length);
  };
  const end = (limit: "silence" | "length"): void => {
    if (!on) return;
    stop();
    onLimit(new AnswerLimitError(limit));
  };
  const length = setTimeout(() => end("length"), LENGTH_LIMIT_MS);
  length.unref();

  const heard = (): void => {
    heardAt = performance.now();
  };
  const left = (): number => (tools > 0 ? SILENCE_LIMIT_MS : heardAt + SILENCE_LIMIT_MS - performance.now());
  const lookIn = (ms: number): void => {
    if (!on) return;
    next = setTimeout(() => void look(), Math.max(1, ms));
    next.unref();
  };
  const look = async (): Promise<void> => {
    if (left() > 0) return lookIn(left());
    // A tool that the provider calls by itself works in a request of its own, perhaps
    // on another server. It notes that in the row (`toolWorks`).
    const quiet = await answerToolQuietMs(runId).catch(() => null);
    if (quiet === null) return lookIn(RETRY_MS);
    // Look again: a process that stood still finds the words of the provider only now.
    if (left() > 0) return lookIn(left());
    if (quiet < SILENCE_LIMIT_MS) return lookIn(SILENCE_LIMIT_MS - quiet);
    end("silence");
  };
  lookIn(SILENCE_LIMIT_MS);

  return {
    heard,
    tool: () => {
      tools += 1;
      let works = true;
      return () => {
        if (!works) return;
        works = false;
        tools -= 1;
        heard();
      };
    },
    stop,
  };
}

/**
 * A tool works for an answer that perhaps runs on another server: note it in the row
 * until its end. Call the result at the end of the tool. The notes stop by themselves
 * when the answer has ended.
 */
export function toolWorks(runId: string): () => void {
  const note = (): void =>
    void noteAnswerTool(runId).then(
      (runs) => {
        if (!runs) clearInterval(notes);
      },
      (err) => console.error(`[answer-limits] a tool of run ${runId} could not note that it works:`, err instanceof Error ? err.message : err),
    );
  const notes = setInterval(note, TOOL_NOTE_MS);
  notes.unref();
  note();
  return () => {
    clearInterval(notes);
    note();
  };
}

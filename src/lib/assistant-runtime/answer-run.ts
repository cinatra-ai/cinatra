import "server-only";
/**
 * One answer of an assistant, from its claim to its end (cinatra#7964).
 *
 * THE RUN OWNS THE ANSWER. It claims the place in the conversation, writes what
 * the assistant says into the durable log of the run, renews its claim, and
 * writes the end: text, state and reason. Whoever wants to read reads the log.
 * The response to the page is one such reader, and nothing here depends on it.
 *
 * A PAGE THAT GOES AWAY, OR CANNOT READ ANY MORE (`leave`): the answer gives up its place,
 * so that it holds up nobody, and goes on without it. Its assistant is not told: a page that
 * is only loaded again looks the same, and its answer must not be cut. The text and the
 * cards are stored at the end. When another request reads the answer (`readFromElsewhere`),
 * it keeps its place.
 *
 * AN ANSWER THAT WAS CLOSED, OR WHOSE LOG BROKE OR SAYS NOTHING, ends at once. Nobody waits
 * for its assistant, and what that still says is ignored.
 *
 * "STOP" ENDS IT AT ONCE. The text so far is the answer. The assistant is told,
 * and nobody waits for it: a tool that already runs goes on to its end, and what
 * the assistant still says is ignored.
 *
 * NOBODY HEARS OF A GOOD END BEFORE IT IS STORED (`closeAnswer`). A process that stood
 * still can come to the end of an answer that somebody closed meanwhile. It learns that
 * only when it writes the end, so the word for a complete answer waits for that.
 */
import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

import { expireRunStream, xaddRunEvent } from "@cinatra-ai/a2a";
import type { AgUiEvent } from "@cinatra-ai/agent-ui-protocol";
import {
  ANSWER_LEASE_MS,
  ANSWER_RENEW_MS,
  type AnswerClaim,
  type AnswerOrder,
  checkAnswer,
  CLAIM_MS,
  claimAnswer,
  CONVERSATION_SLOT,
  endAnswer,
  type EndReason,
  readAgain,
  requestAnswerStop,
  stopReading,
  storedEnd,
  within,
} from "@/lib/assistant-answer-store";
import { createAgUiSinkAdapter } from "@/lib/assistant-runtime/ag-ui-sink-adapter";
import { classifyAssistantRuntimeError } from "@/lib/assistant-runtime/ports";
import { openTurnStop, stopTurn } from "@/lib/assistant-runtime/turn-stop";

/** How often a run asks whether it has to end. */
const ORDER_MS = 1_000;
/** How long one question to the database may take. A connection that never replies is given
 *  up only after 30 s, and the lease of an answer is shorter than that. */
const LOOK_MS = 5_000;
/** How many of these questions an answer may have open at the same time. Each one keeps a
 *  connection until it is given up, and all answers share them. */
const LOOKS = 2;
/** How long an answer waits for its log: each time anew, so that a slow step does not take
 *  the time of the next one. A log that needs longer for one event counts as broken. */
const LOG_MS = 10_000;
/** How long a run tries to write its end. After that the answer ends with its lease. */
const CLOSE_MS = 20_000;
/** How long one of these tries may take: the end can be a long text. */
const CLOSE_TRY_MS = 6_000;
/** The pause after a try without a reply. */
const CLOSE_AGAIN_MS = 1_000;

/** Lets the assistant answer. `identity` names the row and the log of the answer.
 *  `signal` says that the answer has to end, whatever the reason. The runtime takes it as
 *  its `stopSignal`: with its `signal` a provider that does not listen would go on.
 *  `beforeTool` is asked before a tool starts, and `beforeModel` directly before the model
 *  is asked (see `keepAnswer`). */
export type AnswerProducer = (
  send: (event: string, data: unknown) => void,
  signal: AbortSignal,
  identity: { turnId: string; runId: string },
  beforeTool: () => Promise<void>,
  beforeModel: () => Promise<void>,
) => Promise<void>;

export type RunningAnswer = {
  kind: "started";
  runId: string;
  turnId: string;
  /** Settles when the answer is closed, and never rejects. `logComplete` is false
   *  when the log broke: its readers wait for an end that will not come. */
  ended: Promise<{ logComplete: boolean }>;
  /** The page that asked for the answer went away, or cannot read it any more. It does
   *  nothing after the last word. */
  leave: () => void;
};

/** Asks the database, with a limit for each question. No more than {@link LOOKS} of them are
 *  open at the same time; the next one waits for its turn within its limit. */
function looks<Result>(): (ask: () => Promise<Result>) => Promise<Result> {
  const open = new Set<Promise<void>>();
  return async (ask) => {
    const until = Date.now() + LOOK_MS;
    while (open.size >= LOOKS) await within(until - Date.now(), Promise.race(open), "the database");
    const asked = ask();
    const settled: Promise<void> = asked.then(() => {}, () => {}).then(() => void open.delete(settled));
    open.add(settled);
    return within(until - Date.now(), asked, "the database");
  };
}

/** The stop of an answer in the process that runs it (`turn-stop.ts`). */
const stopKey = (runId: string) => `chat-answer:${runId}`;

/**
 * Stop an answer, named by its run or by the message that shows it. The caller has
 * checked that the person may write in this conversation.
 *
 * The row carries the request to the server that runs the answer, which looks every
 * second. When that is this process, it ends now. An answer that had already ended
 * counts as stopped. False: this conversation has no such answer.
 *
 * "STOP" CAN COME FIRST, while the answer still waits for its place. Then the request
 * waits for the answer, as long as a claim can take and one look more. The page cannot do
 * that: it may be closed by now. So a look that fails does not end the waiting either, and
 * only the last one says it. Nothing is stored, and a new try of the person has a message
 * of its own, so the request can only stop the answer that it names.
 */
export async function stopAnswer(input: { threadId: string; answer: string; waitMs?: number }): Promise<boolean> {
  const until = Date.now() + (input.waitMs ?? CLAIM_MS);
  const look = looks<Awaited<ReturnType<typeof requestAnswerStop>>>();
  for (;;) {
    const last = Date.now() >= until;
    const found = await look(() => requestAnswerStop(input)).catch((err) => {
      if (last) throw err;
      return null;
    });
    if (found?.running) stopTurn(stopKey(found.runId));
    if (found || last) return found !== null;
    await delay(ORDER_MS / 2, undefined, { ref: false });
  }
}

/**
 * Renew the answer of a run, and say once when the run has to end: somebody asked
 * for it, or the answer was closed.
 *
 * The renewals begin with this call, so it stands directly behind the claim. `stop` ends
 * them. `leave` gives up the place now, and the renewals go on. `beforeTool` renews at once,
 * and rejects when the run has to end or when it cannot know. A process that stood still
 * needs this: it can wake up in front of a tool, and another answer can have the place. If
 * none has it, none gets it while the tool starts. The provider reads why a tool did not
 * start, so that text says nothing about the database.
 *
 * Each question has a limit of its own, and a renewal that failed is tried again with the
 * next one. So one dead connection does not cost a living answer its lease ({@link looks}).
 *
 * `beforeModel` is the same question, once, directly before the model is asked. The reply to a
 * claim can come later than the lease of the answer lasts, and so can the end of what comes
 * before the model: its rights, its skills, its history. Then the place, and the question too,
 * can already have another answer. Without a reply it asks again for as long as a lease lasts:
 * one dead connection does not cost an answer its start.
 */
export function keepAnswer(
  runId: string,
  onOrder: (order: Exclude<AnswerOrder, "go-on">) => void,
): { stop: () => void; leave: () => void; beforeTool: () => Promise<void>; beforeModel: () => Promise<void> } {
  let on = true;
  let left = false;
  const here = openTurnStop(stopKey(runId));
  const stop = (): void => {
    on = false;
    here.close();
  };
  const end = (order: Exclude<AnswerOrder, "go-on">): void => {
    if (!on) return;
    stop();
    onOrder(order);
  };
  addAbortListener(here.signal, () => end("stop"));
  const failed = (err: unknown): void =>
    console.error(`[answer-run] run ${runId} could not ask for its order:`, err instanceof Error ? err.message : err);
  const inTurn = looks<AnswerOrder>();
  const ask = (renew: boolean): Promise<AnswerOrder> => inTurn(() => checkAnswer(runId, { renew, left }));
  /** False: there was no reply. */
  const look = async (renew: boolean): Promise<boolean> => {
    try {
      const order = await ask(renew);
      if (order !== "go-on") end(order);
      return true;
    } catch (err) {
      // The answer goes on: the lease outlives several of these.
      failed(err);
      return false;
    }
  };
  void (async () => {
    for (let beat = 1; ; beat += 1) {
      await delay(ORDER_MS, undefined, { ref: false });
      if (!on) return;
      const renew = beat >= ANSWER_RENEW_MS / ORDER_MS;
      if (await look(renew) && renew) beat = 0;
    }
  })();
  return {
    stop,
    leave: () => {
      left = true;
      void look(true);
    },
    beforeTool: async () => {
      const order = await ask(true).catch((err) => {
        failed(err);
        throw new Error("The tool did not start: the state of this answer is not known.");
      });
      if (order !== "go-on") {
        end(order);
        throw new Error(`assistant answer ${order}`);
      }
      // Another look has heard the end while this question was open.
      if (!on) throw new Error("assistant answer ended");
    },
    beforeModel: async () => {
      const until = Date.now() + ANSWER_LEASE_MS;
      while (on && !(await look(true))) {
        if (Date.now() + ORDER_MS >= until) throw new Error("The assistant did not start. Please try again.");
        await delay(ORDER_MS, undefined, { ref: false });
      }
      if (!on) throw new Error("assistant answer ended");
    },
  };
}

/** What a reader gets when its reading has no end, so that a part of an answer never looks
 *  like a whole one. It is not in the log: only this reader needs it. */
export const missingEnd = (threadId: string, runId: string): AgUiEvent => ({
  type: "RUN_ERROR", threadId, runId, message: "The assistant stream failed. Please try again.", timestamp: Date.now(),
});

/**
 * Read an answer that another request started, here or on another server: it goes on and
 * keeps its place as long as this does. Settles after `signal`, or some seconds after the
 * answer is closed or its server is gone. A reader of its log that has no end by then waits
 * for one that will not come. A server that only stood still can renew, so it looks twice.
 * The end of a closed answer can take as long to come as the log has for it.
 */
export async function readFromElsewhere(runId: string, signal: AbortSignal, reader: string = randomUUID()): Promise<void> {
  let asked: Promise<unknown> = Promise.resolve();
  try {
    for (let silent = 0; silent < 2; ) {
      const look = readAgain(runId, reader);
      asked = Promise.allSettled([asked, look]);
      const found = await within(LOOK_MS, look, "the database").catch(() => ({ alive: true })); // Not known.
      await delay(found === null ? LOG_MS : ANSWER_RENEW_MS, undefined, { ref: false, signal }).catch(() => {});
      if (found === null || signal.aborted) return;
      silent = found.alive ? 0 : silent + 1;
    }
  } finally {
    // Nobody waits for it: a question that is still open can take long. Its last word counts a few seconds.
    void stopReading(runId, reader, asked).catch(() => {});
  }
}

/** The answer itself cannot be stored, however often: Postgres refused its data (class 22)
 *  or its size or depth (54), or it cannot become JSON. */
const refusesContent = (err: unknown): boolean =>
  err instanceof RangeError || err instanceof TypeError || /^(22|54)/.test(String((err as { code?: unknown } | null)?.code));

/** Write the end of an answer. After silence or a broken connection it writes the same text
 *  again until {@link CLOSE_MS} are over. Only an answer that cannot be stored ends without
 *  its text: one that stays open is worse. Never rejects: what cannot be written ends with
 *  its lease. Gives the end that the answer has now: "stopped" also when only its row knows
 *  of the "Stop". Null: somebody closed it before, or nothing was written, so nobody may
 *  hear of a good end. A try without a reply can have written it all the same, so the next
 *  one asks for that end. */
export async function closeAnswer(input: Parameters<typeof endAnswer>[0]): Promise<EndReason | null> {
  const { runId, reason } = input;
  const until = Date.now() + CLOSE_MS;
  const inTime = <Result>(work: Promise<Result>) => within(Math.min(CLOSE_TRY_MS, until - Date.now()), work, "the database");
  let end = input;
  let unknown = false;
  for (;;) {
    try {
      const ended = await inTime(endAnswer(end)) ?? (unknown ? await inTime(storedEnd(runId, reason)) : null);
      if (ended === null) console.warn(`[answer-run] run ${runId} was already closed when it wrote its end (${reason})`);
      return ended;
    } catch (err) {
      console.error(`[answer-run] the end of run ${runId} was not written:`, err instanceof Error ? err.message : err);
      if (end.content !== null && refusesContent(err)) {
        end = { ...input, reason: "error", content: null };
        continue;
      }
      unknown = true;
    }
    if (Date.now() + CLOSE_AGAIN_MS >= until) return null;
    await delay(CLOSE_AGAIN_MS, undefined, { ref: false });
  }
}

/** What the log gives, or an error after {@link LOG_MS}. */
export const fromLog = <Result>(work: Promise<Result>): Promise<Result> => within(LOG_MS, work, "the log of the answer");

/** Publish one event to the log of the run. It fails loud: the log IS the wire, and
 *  a lost event would leave every reader without an end. */
async function publish(runId: string, event: AgUiEvent): Promise<void> {
  await xaddRunEvent(runId, { channel: "ag-ui", ...(event as unknown as Record<string, unknown>) });
}

/**
 * Claim the answer and start it. When another answer has the place, or this one
 * was already asked for, nothing starts and the claim is returned as it is.
 */
export async function startAnswer(
  input: Omit<Parameters<typeof claimAnswer>[0], "slot"> & { produce: AnswerProducer },
): Promise<RunningAnswer | Exclude<AnswerClaim, { kind: "started" }>> {
  const { produce, ...asked } = input;
  const claim = await claimAnswer({ ...asked, slot: CONVERSATION_SLOT });
  if (claim.kind !== "started") return claim;
  const { runId, turnId } = claim;

  const abort = new AbortController();
  let left = false;
  let stopped = false;
  let logFailure: unknown = null;
  let cut = (): void => {};
  const wasCut = new Promise<void>((resolve) => { cut = resolve; });
  /** End the answer without its assistant. The end is said first: whatever the
   *  assistant says about it is ignored. */
  const end = (reason: Error): void => {
    const { message, code } = classifyAssistantRuntimeError(reason);
    adapter.ensureTerminal(message, code);
    abort.abort(reason);
    cut();
  };

  /** The word for a complete answer. It waits here until the end is stored. */
  let good: Extract<AgUiEvent, { type: "RUN_FINISHED" }> | null = null;
  const adapter = createAgUiSinkAdapter({
    runId,
    threadId: input.threadId,
    publish: async (event) => {
      if (event.type === "RUN_FINISHED") good = event;
      else await fromLog(publish(runId, event));
    },
    onPublishFailure: (err) => {
      // Do not burn work onto a dead wire.
      logFailure = err;
      end(new Error("assistant chat durable publish failed"));
    },
  });

  const keeping = keepAnswer(runId, (order) => {
    if (order === "stop" && !adapter.terminal) {
      stopped = true;
      adapter.ensureTerminal(); // The text so far is the answer, and no error.
    }
    end(new Error(`assistant answer ${order}`));
  });
  const leave = (): void => {
    if (adapter.terminal) return; // It has said its end, and is about to be closed.
    left = true;
    keeping.leave();
  };

  /** The database says that the answer has its place. It does not know that its log broke,
   *  also while it was asked: then the answer has ended all the same. */
  const unlessCut = (ask: () => Promise<void>) => async (): Promise<void> => {
    await ask();
    abort.signal.throwIfAborted();
  };

  const produced = (async () => {
    adapter.start();
    try {
      await produce(adapter.send, abort.signal, { turnId, runId }, unlessCut(keeping.beforeTool), unlessCut(keeping.beforeModel));
      // An assistant that was cut off and says nothing on its end did not finish.
      if (!adapter.terminal) abort.signal.throwIfAborted();
      adapter.ensureTerminal();
    } catch (err) {
      if (stopped) return;
      // A throw of the producer (also one before the runtime's own handling, as in
      // skill delivery) is CLASSIFIED into a stable code and safe text (cinatra#2390).
      const classified = classifyAssistantRuntimeError(err);
      adapter.ensureTerminal(classified.message, classified.code);
      console.error(`[answer-run] the assistant threw in run ${runId} (classified ${classified.code}):`, err);
    }
  })();
  const ended = (async () => {
    await Promise.race([produced, wasCut]);
    // A log can take an event and never reply. The answer must not wait for that.
    await fromLog(adapter.drain()).catch((err) => {
      logFailure = logFailure ?? err;
    });
    const closed = await closeAnswer({
      runId,
      reason: stopped ? "stopped" : logFailure !== null || adapter.outcome === "error" ? "error" : "done",
      ...(left ? { left } : {}),
      content: adapter.durableContent(),
    });
    keeping.stop();
    if (good && logFailure === null) {
      await fromLog(publish(runId, closed === "done" || closed === "stopped" ? good : notComplete(good))).catch((err) => {
        logFailure = err;
      });
    }
    if (logFailure !== null) {
      console.error(`[answer-run] the log of run ${runId} broke:`, logFailure);
    }
    void expireRunStream(runId).catch(() => {}); // Nobody needs the reply.
    return { logComplete: logFailure === null };
  })();

  return { kind: "started", runId, turnId, ended, leave };
}

/** What the readers hear when the assistant said all of its answer, and its end is not stored. */
function notComplete({ threadId, runId }: Extract<AgUiEvent, { type: "RUN_FINISHED" }>): AgUiEvent {
  const { message, code } = classifyAssistantRuntimeError(new Error("assistant answer ended"));
  return { type: "RUN_ERROR", threadId, runId, message, ...(code ? { code } : {}), timestamp: Date.now() };
}

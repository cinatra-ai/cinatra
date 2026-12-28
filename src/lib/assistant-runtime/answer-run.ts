import "server-only";
/**
 * One answer of an assistant, from its claim to its end (cinatra#7964).
 *
 * THE RUN OWNS THE ANSWER. It claims the place in the conversation, writes what
 * the assistant says into the durable log of the run, renews its claim, and
 * writes the end: text, state and reason. Whoever wants to read reads the log.
 * The response to the page is one such reader, and nothing here depends on it.
 *
 * A PAGE THAT GOES AWAY changes nothing. Only the answer of a page that could not come
 * back to it gives up its place then (`readAnswer`), so that the next question does not
 * wait: the window on a public site, and a page from before "Stop" was a request. That
 * answer goes on too and is stored.
 *
 * AN ANSWER THAT WAS CLOSED, OR WHOSE LOG BROKE, ends at once. Nobody waits for its
 * assistant, and what that still says is ignored.
 *
 * "STOP" ENDS IT AT ONCE. The text so far is the answer. The assistant is told,
 * and nobody waits for it: a tool that already runs goes on to its end, and what
 * the assistant still says is ignored.
 *
 * TWO LIMITS IN TIME end it in the same way, with an error (`answer-limits.ts`).
 */
import { addAbortListener } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

import { expireRunStream, xaddRunEvent } from "@cinatra-ai/a2a";
import type { AgUiEvent } from "@cinatra-ai/agent-ui-protocol";
import {
  ANSWER_RENEW_MS,
  type AnswerClaim,
  type AnswerOrder,
  answerRuns,
  checkAnswer,
  claimAnswer,
  CONVERSATION_SLOT,
  endAnswer,
  requestAnswerStop,
} from "@/lib/assistant-answer-store";
import { createAgUiSinkAdapter } from "@/lib/assistant-runtime/ag-ui-sink-adapter";
import { AnswerLimitError, watchAnswer } from "@/lib/assistant-runtime/answer-limits";
import { classifyAssistantRuntimeError } from "@/lib/assistant-runtime/ports";
import { openTurnStop, stopTurn } from "@/lib/assistant-runtime/turn-stop";

/** How often a run asks whether it has to end. */
const ORDER_MS = 1_000;
/** How long a request to stop waits for an answer that has no row yet. Longer than an
 *  answer waits for its place: that is the lease of the one before it, at most. */
const STOP_WAIT_MS = 25_000;
/** How long the log may take for its last events. */
const LOG_MS = 10_000;

/** Lets the assistant answer. `identity` names the row and the log of the answer.
 *  `signal` says that the answer has to end, whatever the reason. The runtime takes it as
 *  its `stopSignal`: with its `signal` a provider that does not listen would go on.
 *  `beforeTool` is asked before a tool starts, and its result is called when the tool
 *  has ended (see `keepAnswer`). */
export type AnswerProducer = (
  send: (event: string, data: unknown) => void,
  signal: AbortSignal,
  identity: { turnId: string; runId: string },
  beforeTool: () => Promise<() => void>,
) => Promise<void>;

export type RunningAnswer = {
  kind: "started";
  runId: string;
  turnId: string;
  /** Settles when the answer is closed, and never rejects. `logComplete` is false
   *  when the log broke: its readers wait for an end that will not come. */
  ended: Promise<{ logComplete: boolean }>;
};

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
 * waits for the answer. The page cannot do that: it may be closed by now. Nothing is
 * stored, and a new try of the person has a message of its own, so the request can
 * only stop the answer that it names.
 */
export async function stopAnswer(input: { threadId: string; answer: string; waitMs?: number }): Promise<boolean> {
  const until = Date.now() + (input.waitMs ?? STOP_WAIT_MS);
  for (;;) {
    const found = await requestAnswerStop(input);
    if (found?.running) stopTurn(stopKey(found.runId));
    if (found || Date.now() >= until) return found !== null;
    await delay(ORDER_MS / 2, undefined, { ref: false });
  }
}

/** The answers that run in this process, and how many pages read each of them. */
const answersHere = new Map<string, { readers: number; leave: () => void }>();

/**
 * A page reads the answer of a run. Call the result when that page goes away: the
 * last one that goes leaves the answer. Two requests can read one answer, because a
 * page repeats a request that failed before the server knows that it failed.
 *
 * It does nothing for an answer that has ended, or that another server runs.
 */
export function readAnswer(runId: string): () => void {
  const answer = answersHere.get(runId);
  if (!answer) return () => {};
  answer.readers += 1;
  let gone = false;
  return () => {
    if (gone) return;
    gone = true;
    answer.readers -= 1;
    if (answer.readers === 0) answer.leave();
  };
}

/** Why a run has to end. */
export type AnswerEnd = Exclude<AnswerOrder, "go-on" | "unseen"> | AnswerLimitError;

/** Who comes back to an answer that ended because nobody saw it must not take it for
 *  complete. The stop of a person is no error, also when the page had gone before. */
const endOf = (order: Exclude<AnswerOrder, "go-on">): AnswerEnd =>
  order === "unseen" ? new AnswerLimitError("unseen") : order;

/**
 * Renew the answer of a run, and say once when the run has to end: somebody asked
 * for it, the answer was closed, or it reached a limit in time.
 *
 * `stop` ends the renewals. `leave` gives up the place now, and the renewals go on.
 * `heard`: the provider said something. `beforeTool` looks at once, and rejects when
 * the run has to end or when it cannot know. A process that stood still needs this: it
 * can wake up in front of a tool, and another answer can have the place. The provider
 * reads why a tool did not start, so that text says nothing about the database.
 */
export function keepAnswer(
  runId: string,
  onOrder: (order: AnswerEnd) => void,
): { stop: () => void; leave: () => void; heard: () => void; beforeTool: () => Promise<() => void> } {
  let on = true;
  let left = false;
  const here = openTurnStop(stopKey(runId));
  const stop = (): void => {
    on = false;
    here.close();
    limits.stop();
  };
  const end = (order: AnswerEnd): void => {
    if (!on) return;
    stop();
    onOrder(order);
  };
  const limits = watchAnswer(runId, end);
  addAbortListener(here.signal, () => end("stop"));
  const failed = (err: unknown): void =>
    console.error(`[answer-run] run ${runId} could not ask for its order:`, err instanceof Error ? err.message : err);
  const look = async (renew: boolean): Promise<void> => {
    try {
      const order = await checkAnswer(runId, { renew, left });
      if (order !== "go-on") end(endOf(order));
    } catch (err) {
      // The answer goes on: the lease outlives several of these.
      failed(err);
    }
  };
  void (async () => {
    for (let beat = 1; ; beat += 1) {
      await delay(ORDER_MS, undefined, { ref: false });
      if (!on) return;
      await look(beat % (ANSWER_RENEW_MS / ORDER_MS) === 0);
    }
  })();
  return {
    stop,
    leave: () => {
      left = true;
      void look(true);
    },
    heard: limits.heard,
    beforeTool: async () => {
      const order = await checkAnswer(runId, { renew: false }).catch((err) => {
        failed(err);
        throw new Error("The tool did not start: the state of this answer is not known.");
      });
      // An answer that reached its limit has ended here before its row says so.
      if (order === "go-on" && on) return limits.tool();
      if (order !== "go-on") end(endOf(order));
      throw new Error(`assistant answer ${order === "go-on" ? "ended" : order}`);
    },
  };
}

/**
 * Settles after the answer of another run is closed, or its server is gone. A reader
 * of its log that has no end by then waits for one that will not come. It looks twice:
 * the last event can still be on its way, and a server that stood still can renew.
 */
export async function answerClosed(runId: string, signal: AbortSignal): Promise<void> {
  for (let looks = 0; looks < 2 && !signal.aborted; ) {
    await delay(ANSWER_RENEW_MS, undefined, { ref: false, signal }).catch(() => {});
    if (!signal.aborted) looks = (await answerRuns(runId).catch(() => true)) ? 0 : looks + 1;
  }
}

const ENDED = Symbol.for("cinatra.chat-answer-ended");
/** On `globalThis`, because Next.js bundles a route and the start of the server apart. */
const hearing = globalThis as { [ENDED]?: (runId: string) => void };

/** Be told when an answer of this process has ended. The start of the server calls this,
 *  once: messages can wait for the end (cinatra#7965). `hear` must not throw. */
export function onAnswerEnded(hear: (runId: string) => void): void {
  hearing[ENDED] = hear;
}

/** Write the end of an answer, at last without its text: an answer that stays open
 *  is worse. Never rejects: what cannot be written ends with its lease. */
export async function closeAnswer(input: Parameters<typeof endAnswer>[0]): Promise<void> {
  for (const content of [input.content, input.content, null]) {
    try {
      if (!(await endAnswer({ ...input, content }))) {
        console.warn(`[answer-run] run ${input.runId} was already closed; its end (${input.reason}) is not written`);
      }
      hearing[ENDED]?.(input.runId);
      return;
    } catch (err) {
      console.error(`[answer-run] the end of run ${input.runId} was not written:`, err instanceof Error ? err.message : err);
    }
  }
}

/** Wait for the log, but not for ever. */
const inTime = <Result>(work: Promise<Result>): Promise<Result> =>
  Promise.race([
    work,
    delay(LOG_MS, undefined, { ref: false }).then(() => {
      throw new Error("the log of the answer did not reply");
    }),
  ]);

/** A page that joins an answer reads it from its first word, so the log keeps all of a
 *  long one. It ends an hour after its last event, also when the server is gone. */
const LOG = { maxEntries: 20_000, ttlSeconds: 3_600 };

/** Publish one event to the log of the run. It fails loud: the log IS the wire, and
 *  a lost event would leave every reader without an end. */
async function publish(runId: string, event: AgUiEvent): Promise<void> {
  await xaddRunEvent(runId, { channel: "ag-ui", ...(event as unknown as Record<string, unknown>) }, LOG);
}

/**
 * Claim the answer and start it. When another answer has the place, or this one
 * was already asked for, nothing starts and the claim is returned as it is.
 */
export async function startAnswer(
  input: Omit<Parameters<typeof claimAnswer>[0], "slot"> & {
    /** Several assistants answer in this conversation at the same time. */
    several: boolean;
    produce: AnswerProducer;
  },
): Promise<RunningAnswer | Exclude<AnswerClaim, { kind: "started" }>> {
  const { produce, several, ...asked } = input;
  const claim = await claimAnswer({ ...asked, slot: several ? null : CONVERSATION_SLOT });
  return claim.kind === "started" ? runAnswer({ ...claim, threadId: input.threadId, produce }) : claim;
}

/** Give an answer that is already claimed. */
export function runAnswer(input: { runId: string; turnId: string; threadId: string; produce: AnswerProducer }): RunningAnswer {
  const { runId, turnId, produce } = input;
  const abort = new AbortController();
  let left = false;
  let stopped = false;
  let limited = false;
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

  const adapter = createAgUiSinkAdapter({
    runId,
    threadId: input.threadId,
    publish: (event) => publish(runId, event),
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
    limited = order instanceof AnswerLimitError;
    end(order instanceof AnswerLimitError ? order : new Error(`assistant answer ${order}`));
  });
  const send: typeof adapter.send = (event, data) => {
    keeping.heard();
    adapter.send(event, data);
  };
  answersHere.set(runId, {
    readers: 0,
    leave: () => {
      if (adapter.terminal) return; // It has said its end, and is about to be closed.
      left = true;
      keeping.leave();
    },
  });

  const produced = (async () => {
    adapter.start();
    try {
      await produce(send, abort.signal, { turnId, runId }, keeping.beforeTool);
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
  let closing: Promise<void> | undefined;
  /** Once, with what is known at the first call. */
  const close = () => {
    keeping.stop();
    closing ??= closeAnswer({
      runId,
      reason: stopped ? "stopped" : logFailure !== null || adapter.outcome === "error" ? "error" : "done",
      ...(left ? { left } : {}),
      content: adapter.durableContent(),
    });
    return closing;
  };
  const ended = (async () => {
    await Promise.race([produced, wasCut]);
    // The provider can call tools for as long as the row runs, and a log can hang.
    if (limited) await close();
    // A log can take an event and never reply. The answer must not wait for that.
    await inTime(adapter.drain()).catch((err) => {
      logFailure = logFailure ?? err;
    });
    answersHere.delete(runId);
    if (logFailure !== null) {
      console.error(`[answer-run] the log of run ${runId} broke:`, logFailure);
    }
    // Also when a limit came meanwhile.
    await close();
    await inTime(expireRunStream(runId)).catch(() => {});
    return { logComplete: logFailure === null };
  })();

  return { kind: "started", runId, turnId, ended };
}

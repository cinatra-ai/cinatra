// cinatra#7964: an answer that owns its own end, without a database or a log.
// `src/lib/__tests__/answer-run-7964.integration.test.ts` runs it on real ones.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({ claimAnswer: vi.fn(), checkAnswer: vi.fn(), endAnswer: vi.fn(), requestAnswerStop: vi.fn(), answerRuns: vi.fn(), answerToolQuietMs: vi.fn(), noteAnswerTool: vi.fn() }));
const log = vi.hoisted(() => ({ xaddRunEvent: vi.fn(), expireRunStream: vi.fn() }));
vi.mock("@/lib/assistant-answer-store", () => ({ ANSWER_RENEW_MS: 3_000, CONVERSATION_SLOT: "conversation", ...store }));
vi.mock("@cinatra-ai/a2a", () => log);
// The fake clock of the tests does not reach the promise timers of node.
vi.mock("node:timers/promises", () => {
  const wait = (ms: number, value?: unknown, options?: { signal?: AbortSignal }) =>
    new Promise((resolve, reject) => {
      setTimeout(() => resolve(value), ms);
      options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
    });
  return { setTimeout: wait, default: { setTimeout: wait } };
});

// Loaded here, so a missing module is a failed test and not a file that does not load.
const { startAnswer, readAnswer, answerClosed, stopAnswer } = (await import("@/lib/assistant-runtime/answer-run")
  .catch(() => ({}))) as typeof import("@/lib/assistant-runtime/answer-run");

const { toolWorks } = (await import("@/lib/assistant-runtime/answer-limits")
  .catch(() => ({}))) as typeof import("@/lib/assistant-runtime/answer-limits");

type Produce = Parameters<typeof startAnswer>[0]["produce"];

async function run(produce: Produce, several = false) {
  expect(startAnswer, "the run of an answer exists").toBeTypeOf("function");
  const answer = await startAnswer({
    threadId: "t-1", assistantUserId: null, messageId: "m-2", promptMessageId: "m-1", several, produce,
  });
  if (answer.kind !== "started") throw new Error(`expected a new answer, got ${answer.kind}`);
  // One page reads it, as on the road of the chat.
  const goes = readAnswer(answer.runId);
  return { ...answer, pageGoes: goes };
}

/** An assistant that does not listen: it says more only when the test says so. */
function deaf() {
  let more = (): void => {};
  const until = new Promise<void>((resolve) => { more = resolve; });
  const heard: { signal?: AbortSignal } = {};
  const produce: Produce = async (send, signal) => {
    heard.signal = signal;
    send("text", { content: "Half an answer" });
    await until;
    send("text", { content: ", and the rest" });
    send("done", {});
  };
  return { produce, more: () => more(), heard };
}

/** An assistant that says something and then never comes back. */
const hangs: Produce = async (send) => {
  send("text", { content: "Half an answer" });
  await new Promise(() => {});
};
const types = () => log.xaddRunEvent.mock.calls.map(([, event]) => (event as { type: string }).type);

describe("the run of an answer", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    store.claimAnswer.mockResolvedValue({ kind: "started", runId: "r-1", turnId: "turn-1" });
    store.checkAnswer.mockResolvedValue("go-on");
    store.endAnswer.mockResolvedValue(true);
    store.answerToolQuietMs.mockResolvedValue(3_600_000);
    log.xaddRunEvent.mockResolvedValue("1-0");
    log.expireRunStream.mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("writes the text and the end by itself, and only then says that it ended", async () => {
    const answer = await run(async (send) => {
      send("text", { content: "All of it" });
      send("done", {});
    });
    await expect(answer.ended).resolves.toEqual({ logComplete: true });
    expect(types().at(-1)).toBe("RUN_FINISHED");
    expect(store.endAnswer).toHaveBeenCalledExactlyOnceWith({
      runId: "r-1", reason: "done", content: expect.objectContaining({ content: "All of it" }),
    });
  });

  it("looks at its order before a tool, and ends when it has no place or cannot know", async () => {
    const asked: unknown[] = [];
    const answer = await run(async (_send, signal, _identity, beforeTool) => {
      const look = () => beforeTool().then(() => "start", (err: Error) => err.message);
      asked.push(await look());
      store.checkAnswer.mockRejectedValueOnce(new Error("no database"));
      asked.push(await look(), signal.aborted);
      store.checkAnswer.mockResolvedValue("ended");
      asked.push(await look(), signal.aborted);
    });
    await answer.ended;
    // The provider reads this text. It says nothing about the database.
    expect(asked).toEqual([
      "start", "The tool did not start: the state of this answer is not known.", false, "assistant answer ended", true,
    ]);
    expect(store.checkAnswer).toHaveBeenCalledWith("r-1", { renew: false });
    expect(types().at(-1)).toBe("RUN_ERROR");
  });

  it("takes the place of the conversation, but none when several assistants answer", async () => {
    await (await run(async () => {})).ended;
    await (await run(async () => {}, true)).ended;
    expect(store.claimAnswer.mock.calls.map(([asked]) => asked.slot)).toEqual(["conversation", null]);
  });

  it("starts nothing when another answer has the place", async () => {
    expect(startAnswer, "the run of an answer exists").toBeTypeOf("function");
    store.claimAnswer.mockResolvedValue({ kind: "taken", runId: "r-other" });
    const produce = vi.fn();
    const answer = await startAnswer({
      threadId: "t-1", assistantUserId: null, messageId: "m-2", promptMessageId: "m-1", several: false, produce,
    });
    expect(answer).toEqual({ kind: "taken", runId: "r-other" });
    expect(produce).not.toHaveBeenCalled();
    expect(log.xaddRunEvent).not.toHaveBeenCalled();
  });

  it("goes on after its page went away, gives up its place at once, and stores all of its text", async () => {
    const assistant = deaf();
    const answer = await run(assistant.produce);
    answer.pageGoes();
    expect(store.checkAnswer).toHaveBeenCalledExactlyOnceWith("r-1", { renew: true, left: true });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(store.endAnswer).not.toHaveBeenCalled();
    assistant.more();
    await answer.ended;
    // Nobody told the assistant: a page that is loaded again must not cut its answer.
    expect(assistant.heard.signal?.aborted).toBe(false);
    expect(types().at(-1)).toBe("RUN_FINISHED");
    expect(store.endAnswer).toHaveBeenCalledExactlyOnceWith({
      runId: "r-1", reason: "done", left: true, content: expect.objectContaining({ content: "Half an answer, and the rest" }),
    });
  });

  it("gives up the place with its next renewal when the first try failed", async () => {
    const assistant = deaf();
    const answer = await run(assistant.produce);
    store.checkAnswer.mockRejectedValueOnce(new Error("database away"));
    answer.pageGoes();
    await vi.advanceTimersByTimeAsync(3_100);
    expect(store.checkAnswer.mock.calls.filter(([, how]) => how.renew).map(([, how]) => how.left)).toEqual([true, true]);
    assistant.more();
    await answer.ended;
  });

  it("stays complete when its page went away after the last word", async () => {
    let stored = (): void => {};
    log.xaddRunEvent.mockImplementation(async (_run, event: { type: string }) => {
      if (event.type === "RUN_FINISHED") await new Promise<void>((resolve) => { stored = resolve; });
    });
    const answer = await run(async (send) => {
      send("text", { content: "All of it" });
      send("done", {});
    });
    await vi.advanceTimersByTimeAsync(10);
    answer.pageGoes();
    stored();
    await answer.ended;
    expect(store.endAnswer.mock.calls.map(([end]) => [end.reason, end.left])).toEqual([["done", undefined]]);
  });

  it("goes on for the other page that reads it", async () => {
    const assistant = deaf();
    const answer = await run(assistant.produce);
    const second = readAnswer("r-1");
    answer.pageGoes();
    answer.pageGoes();
    expect(store.checkAnswer).not.toHaveBeenCalled();
    second();
    expect(store.checkAnswer).toHaveBeenCalledExactlyOnceWith("r-1", { renew: true, left: true });
    assistant.more();
    await answer.ended;
    // Nobody can leave an answer that has ended.
    readAnswer("r-1")();
    expect(store.checkAnswer).toHaveBeenCalledTimes(1);
  });

  it("renews while it works, and not after its end", async () => {
    const assistant = deaf();
    const answer = await run(assistant.produce);
    await vi.advanceTimersByTimeAsync(6_100);
    expect(store.checkAnswer.mock.calls.map(([, how]) => how.renew)).toEqual([false, false, true, false, false, true]);
    assistant.more();
    await answer.ended;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(store.checkAnswer).toHaveBeenCalledTimes(6);
  });

  it("ends at once when it is stopped, and does not wait for the assistant or take its last words", async () => {
    let signal: AbortSignal | undefined;
    const answer = await run(async (send, given) => {
      signal = given;
      send("text", { content: "Half an answer" });
      await new Promise((resolve) => given.addEventListener("abort", resolve, { once: true }));
      send("error", { message: "The answer was cut off." });
      await new Promise(() => {});
    });
    expect(stopAnswer, "an answer can be stopped").toBeTypeOf("function");
    store.requestAnswerStop.mockResolvedValue({ runId: "r-1", running: true });
    await expect(stopAnswer({ threadId: "t-1", answer: "m-2" })).resolves.toBe(true);
    expect(signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(10);
    await answer.ended;
    expect(types().at(-1)).toBe("RUN_FINISHED");
    expect(types()).not.toContain("RUN_ERROR");
    expect(store.endAnswer).toHaveBeenCalledExactlyOnceWith({
      runId: "r-1", reason: "stopped", content: expect.objectContaining({ content: "Half an answer" }),
    });
    expect(console.error).not.toHaveBeenCalled();
  });

  it("stays complete when it is stopped after the last word", async () => {
    let stored = (): void => {};
    log.xaddRunEvent.mockImplementation(async (_run, event: { type: string }) => {
      if (event.type === "RUN_FINISHED") await new Promise<void>((resolve) => { stored = resolve; });
    });
    const answer = await run(async (send) => {
      send("text", { content: "All of it" });
      send("done", {});
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(stopAnswer, "an answer can be stopped").toBeTypeOf("function");
    store.requestAnswerStop.mockResolvedValue({ runId: "r-1", running: true });
    await stopAnswer({ threadId: "t-1", answer: "m-2" });
    stored();
    await answer.ended;
    expect(store.endAnswer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reason: "done" }));
  });

  it("ends the same way when the database carries the stop from another server", async () => {
    const answer = await run(hangs);
    store.checkAnswer.mockResolvedValue("stop");
    await vi.advanceTimersByTimeAsync(1_100);
    await answer.ended;
    expect(store.endAnswer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reason: "stopped" }));
  });

  it("does not look complete when it was ended because nobody sees it and newer questions came", async () => {
    const answer = await run(hangs);
    answer.pageGoes();
    store.checkAnswer.mockResolvedValue("unseen");
    await vi.advanceTimersByTimeAsync(1_100);
    await answer.ended;
    expect(store.endAnswer).toHaveBeenCalledExactlyOnceWith({
      runId: "r-1", reason: "error", left: true,
      content: expect.objectContaining({
        content: "Half an answer",
        error: expect.objectContaining({ message: "This answer was ended before it was complete." }),
      }),
    });
  });

  it("ends without an error when a person stops it after its page went away", async () => {
    // The window on a public site ends its reading first and then asks for the stop.
    const answer = await run(hangs);
    answer.pageGoes();
    store.checkAnswer.mockResolvedValue("stop");
    await vi.advanceTimersByTimeAsync(1_100);
    await answer.ended;
    expect(store.endAnswer).toHaveBeenCalledExactlyOnceWith({
      runId: "r-1", reason: "stopped", left: true, content: expect.objectContaining({ content: "Half an answer" }),
    });
    expect(store.endAnswer.mock.calls[0]![0].content).not.toHaveProperty("error");
  });

  it("waits for an answer that has not started yet, and stops it then", async () => {
    expect(stopAnswer, "an answer can be stopped").toBeTypeOf("function");
    store.requestAnswerStop.mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValue({ runId: "r-1", running: true });
    let told: boolean | undefined;
    void stopAnswer({ threadId: "t-1", answer: "m-2" }).then((found) => { told = found; });
    await vi.advanceTimersByTimeAsync(900);
    expect(told).toBeUndefined();
    await vi.advanceTimersByTimeAsync(200);
    expect(told).toBe(true);
  });

  it("says that there is nothing to stop, and stops nothing later because of it", async () => {
    expect(stopAnswer, "an answer can be stopped").toBeTypeOf("function");
    store.requestAnswerStop.mockResolvedValue(null);
    const stopping = stopAnswer({ threadId: "t-1", answer: "m-2" });
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(stopping).resolves.toBe(false);
    const answer = await run(async (send) => {
      send("text", { content: "All of it" });
      send("done", {});
    });
    await answer.ended;
    expect(store.endAnswer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reason: "done" }));
  });

  it("goes on when one renewal fails", async () => {
    store.checkAnswer.mockRejectedValueOnce(new Error("database away")).mockResolvedValue("go-on");
    const assistant = deaf();
    const answer = await run(assistant.produce);
    await vi.advanceTimersByTimeAsync(3_100);
    expect(store.checkAnswer).toHaveBeenCalledTimes(3);
    expect(assistant.heard.signal?.aborted).toBe(false);
    assistant.more();
    await answer.ended;
  });

  it("ends at once when its answer was closed, whatever its assistant does or says", async () => {
    store.checkAnswer.mockResolvedValue("ended");
    store.endAnswer.mockResolvedValue(false);
    let signal: AbortSignal | undefined;
    const answers: Produce[] = [
      hangs,
      // Ends without a word, or with the word for a complete answer.
      async (_send, given) => void (await new Promise((resolve) => given.addEventListener("abort", resolve, { once: true }))),
      async (send, given) => {
        given.addEventListener("abort", () => send("done", {}), { once: true });
        await new Promise(() => {});
      },
    ];
    for (const produce of answers) {
      vi.clearAllMocks();
      const answer = await run(async (send, given, ...rest) => {
        signal = given;
        return produce(send, given, ...rest);
      });
      await vi.advanceTimersByTimeAsync(1_100);
      await answer.ended;
      expect(signal?.aborted).toBe(true);
      expect(store.checkAnswer).toHaveBeenCalledTimes(1);
      expect(types().at(-1)).toBe("RUN_ERROR");
    }
  });

  it("does not wait for ever for a log that takes an event and never replies", async () => {
    log.xaddRunEvent.mockReturnValue(new Promise(() => {}));
    log.expireRunStream.mockReturnValue(new Promise(() => {}));
    const answer = await run(async (send) => {
      send("text", { content: "Only in the database" });
      send("done", {});
    });
    await vi.advanceTimersByTimeAsync(9_900);
    expect(store.endAnswer).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(store.endAnswer).toHaveBeenCalledExactlyOnceWith({
      runId: "r-1", reason: "error", content: expect.objectContaining({ content: "Only in the database" }),
    });
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(answer.ended).resolves.toEqual({ logComplete: false });
  });

  it("stores the text when the log breaks, and says that the log has no end", async () => {
    log.xaddRunEvent.mockRejectedValue(new Error("redis away"));
    const answer = await run(async (send) => {
      send("text", { content: "Only in the database" });
      send("done", {});
    });
    await expect(answer.ended).resolves.toEqual({ logComplete: false });
    expect(store.endAnswer).toHaveBeenCalledExactlyOnceWith({
      runId: "r-1", reason: "error", content: expect.objectContaining({ content: "Only in the database" }),
    });
  });

  it("tries again to write the end, at last without the text, and never throws", async () => {
    store.endAnswer.mockRejectedValue(new Error("database away"));
    const answer = await run(async (send) => {
      send("text", { content: "All of it" });
      send("done", {});
    });
    await expect(answer.ended).resolves.toEqual({ logComplete: true });
    const text = expect.objectContaining({ content: "All of it" });
    expect(store.endAnswer.mock.calls.map(([end]) => end.content)).toEqual([text, text, null]);
  });

  describe("has a limit in time", () => {
    const MINUTE = 60_000;
    const ended = () => store.endAnswer.mock.calls.map(([end]) => [end.reason, end.content?.error?.message ?? null]);

    it("ends with an error when the provider says nothing for five minutes, although it does not listen", async () => {
      const answer = await run(hangs);
      await vi.advanceTimersByTimeAsync(5 * MINUTE - 1_000);
      expect(store.endAnswer).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_100);
      await answer.ended;
      expect(ended()).toEqual([["error", "The assistant said nothing for 5 minutes. This answer was ended."]]);
      expect(store.endAnswer.mock.calls[0]![0].content).toMatchObject({ content: "Half an answer" });
      expect(types().at(-1)).toBe("RUN_ERROR");
    });

    it("goes on for as long as the provider says something, and ends after ten minutes", async () => {
      let further: Promise<unknown> = Promise.resolve();
      let signal: AbortSignal | undefined;
      const steps: number[] = [];
      const answer = await run(async (send, given, _identity, beforeTool) => {
        signal = given;
        for (let step = 1; ; step += 1) {
          send("thinking_start", { round: step });
          await new Promise((resolve) => setTimeout(resolve, 110_000));
          further = beforeTool().then(() => steps.push(step), () => "refused");
          await further;
        }
      });
      await vi.advanceTimersByTimeAsync(10 * MINUTE - 1_000);
      expect([steps, signal?.aborted]).toEqual([[1, 2, 3, 4, 5], false]);
      expect(store.endAnswer).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_100);
      await answer.ended;
      expect(signal?.aborted).toBe(true);
      expect(ended()).toEqual([["error", "This answer took longer than 10 minutes. It was ended."]]);
      // The row says "go on" here, as in the moment before it is closed.
      await vi.advanceTimersByTimeAsync(2 * MINUTE);
      expect([await further, steps.length]).toEqual(["refused", 5]);
    });

    it.each([4.9, 5.5])("does not count the %s minutes in which a tool of the application works, but ends after ten minutes", async (works) => {
      const answer = await run(async (send, _signal, _identity, beforeTool) => {
        const toolEnds = await beforeTool();
        await new Promise((resolve) => setTimeout(resolve, works * MINUTE));
        toolEnds();
        await new Promise((resolve) => setTimeout(resolve, 3.9 * MINUTE));
        send("text", { content: "The tool is ready." });
        await beforeTool();
        await new Promise(() => {});
      });
      await vi.advanceTimersByTimeAsync(9.9 * MINUTE);
      expect(store.endAnswer).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(0.2 * MINUTE);
      await answer.ended;
      expect(ended()).toEqual([["error", "This answer took longer than 10 minutes. It was ended."]]);
    });

    it("counts a tool that the provider calls by itself, from whichever server, and goes on when it cannot know", async () => {
      // Such a tool notes in the row that it works. Then the row is silent too.
      store.answerToolQuietMs.mockResolvedValueOnce(20_000).mockRejectedValueOnce(new Error("no database")).mockResolvedValue(305_000);
      const answer = await run(hangs);
      await vi.advanceTimersByTimeAsync(5 * MINUTE + 279_000);
      expect(store.answerToolQuietMs.mock.calls).toEqual([["r-1"]]);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(store.answerToolQuietMs).toHaveBeenCalledTimes(2);
      expect(store.endAnswer).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(5_000);
      await answer.ended;
      expect(ended()).toEqual([["error", expect.stringContaining("5 minutes")]]);
    });

    it("goes on when the provider speaks while the row is asked, as after a pause of the process", async () => {
      let speak = (): void => {};
      store.answerToolQuietMs.mockImplementationOnce(async () => {
        speak();
        return 305_000;
      });
      const answer = await run(async (send) => {
        speak = () => send("text", { content: "I am here." });
        await new Promise(() => {});
      });
      await vi.advanceTimersByTimeAsync(9.9 * MINUTE);
      expect(store.endAnswer).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(0.2 * MINUTE);
      await answer.ended;
      expect(ended()).toHaveLength(1);
    });

    it("closes its row at once, so that the provider can start no tool while the log still hangs", async () => {
      const answer = await run(hangs);
      await vi.advanceTimersByTimeAsync(4 * MINUTE);
      log.xaddRunEvent.mockReturnValue(new Promise(() => {}));
      await vi.advanceTimersByTimeAsync(MINUTE + 100);
      expect(store.endAnswer).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(20_000);
      await expect(answer.ended).resolves.toEqual({ logComplete: false });
      expect(store.endAnswer).toHaveBeenCalledOnce();
    });

    it.each([
      ["of silence", "a slow log", 5, 50],
      ["of silence", "a log that never replies", 5, Infinity],
      ["of its length", "a slow log", 10, 50],
      ["of its length", "a log that never replies", 10, Infinity],
    ])("stores a whole answer that ends at the moment of the limit %s, with %s", async (_limit, _log, limit, logMs) => {
      const answer = await run(async (send) => {
        const until = performance.now() + limit * MINUTE - 20;
        send("text", { content: "All of it" });
        for (let left = until - performance.now(); left > 0; left = until - performance.now()) {
          await new Promise((resolve) => setTimeout(resolve, Math.min(left, 4 * MINUTE)));
          // The provider still says something, except in the last minutes before the limit of silence.
          if (limit === 10 && left > MINUTE) send("thinking_start", {});
        }
        log.xaddRunEvent.mockImplementation(() => new Promise((resolve) => logMs < Infinity && setTimeout(resolve, logMs)));
      });
      await vi.advanceTimersByTimeAsync(limit * MINUTE + 10);
      // The limit has come, and the log still takes the end of the answer.
      expect(store.endAnswer).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(11_000);
      await answer.ended;
      expect(store.endAnswer).toHaveBeenCalledExactlyOnceWith({
        runId: "r-1", reason: logMs < Infinity ? "done" : "error", content: expect.objectContaining({ content: "All of it" }),
      });
    });

    it("hears from a long tool of the provider all the time until its end, not only once", async () => {
      expect(toolWorks, "a tool says that it works").toBeTypeOf("function");
      store.noteAnswerTool.mockResolvedValue(true);
      const toolEnds = toolWorks("r-1");
      await vi.advanceTimersByTimeAsync(12 * MINUTE);
      // Never silent for a time that comes near the limit.
      expect(store.noteAnswerTool.mock.calls.length).toBeGreaterThanOrEqual(12);
      toolEnds();
      const atItsEnd = store.noteAnswerTool.mock.calls.length;
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      expect(store.noteAnswerTool).toHaveBeenCalledTimes(atItsEnd);

      // Its answer has ended: nobody needs the notes.
      store.noteAnswerTool.mockClear().mockResolvedValue(false);
      toolWorks("r-1");
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      expect(store.noteAnswerTool).toHaveBeenCalledTimes(1);
    });

    it("watches no answer that has ended", async () => {
      await (await run(async (send) => { send("done", {}); })).ended;
      await vi.advanceTimersByTimeAsync(20 * MINUTE);
      expect(store.answerToolQuietMs).not.toHaveBeenCalled();
      expect(store.endAnswer).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it("tells a reader of another run when that answer is closed", async () => {
    expect(answerClosed, "a reader can wait for the end").toBeTypeOf("function");
    // It stood still once, and renewed again. Then the database did not answer.
    store.answerRuns.mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockResolvedValueOnce(true)
      .mockRejectedValueOnce(new Error("database away")).mockResolvedValue(false);
    let closed = false;
    void answerClosed("r-other", new AbortController().signal).then(() => { closed = true; });
    await vi.advanceTimersByTimeAsync(17_500);
    expect(closed).toBe(false);
    await vi.advanceTimersByTimeAsync(600);
    expect(closed).toBe(true);
    expect(store.answerRuns).toHaveBeenCalledWith("r-other");
  });
});

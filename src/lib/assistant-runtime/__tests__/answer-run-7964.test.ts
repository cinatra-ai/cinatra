// cinatra#7964: an answer that owns its own end, without a database or a log.
// `src/lib/__tests__/answer-run-7964.integration.test.ts` runs it on real ones.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({ claimAnswer: vi.fn(), checkAnswer: vi.fn(), endAnswer: vi.fn(), requestAnswerStop: vi.fn() }));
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
const { startAnswer, answerClosed, stopAnswer } = (await import("@/lib/assistant-runtime/answer-run")
  .catch(() => ({}))) as typeof import("@/lib/assistant-runtime/answer-run");

type Produce = Parameters<typeof startAnswer>[0]["produce"];

async function run(produce: Produce, several = false) {
  expect(startAnswer, "the run of an answer exists").toBeTypeOf("function");
  const answer = await startAnswer({
    threadId: "t-1", assistantUserId: null, messageId: "m-2", promptMessageId: "m-1", several, produce,
  });
  if (answer.kind !== "started") throw new Error(`expected a new answer, got ${answer.kind}`);
  return answer;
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
    expect(asked).toEqual(["start", "no database", false, "assistant answer ended", true]);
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

  it("closes an answer without an assistant that does not obey, and keeps its text", async () => {
    let signal: AbortSignal | undefined;
    const answer = await run(async (send, given, ...rest) => {
      signal = given;
      return hangs(send, given, ...rest);
    });
    answer.leave(new Error("the page went away"));
    expect(signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(4_900);
    expect(store.endAnswer).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    await answer.ended;
    expect(types().at(-1)).toBe("RUN_ERROR");
    expect(store.endAnswer).toHaveBeenCalledExactlyOnceWith({
      runId: "r-1", reason: "left", content: expect.objectContaining({ content: "Half an answer" }),
    });
  });

  it("renews while it works, and not after its page went away", async () => {
    const answer = await run(hangs);
    await vi.advanceTimersByTimeAsync(6_100);
    expect(store.checkAnswer.mock.calls.map(([, how]) => how.renew)).toEqual([false, false, true, false, false, true]);
    answer.leave(new Error("the page went away"));
    await vi.advanceTimersByTimeAsync(4_000);
    expect(store.checkAnswer).toHaveBeenCalledTimes(6);
    await vi.advanceTimersByTimeAsync(2_000);
    await answer.ended;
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

  it("ends the same way when the database carries the stop from another server", async () => {
    const answer = await run(hangs);
    store.checkAnswer.mockResolvedValue("stop");
    await vi.advanceTimersByTimeAsync(1_100);
    await answer.ended;
    expect(store.endAnswer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reason: "stopped" }));
  });

  it("says that there is nothing to stop, and stops nothing later because of it", async () => {
    expect(stopAnswer, "an answer can be stopped").toBeTypeOf("function");
    store.requestAnswerStop.mockResolvedValue(null);
    await expect(stopAnswer({ threadId: "t-1", answer: "m-2" })).resolves.toBe(false);
    const answer = await run(async (send) => {
      send("text", { content: "All of it" });
      send("done", {});
    });
    await answer.ended;
    expect(store.endAnswer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reason: "done" }));
  });

  it("goes on when one renewal fails", async () => {
    store.checkAnswer.mockRejectedValueOnce(new Error("database away")).mockResolvedValue("go-on");
    let signal: AbortSignal | undefined;
    const answer = await run(async (send, given, ...rest) => {
      signal = given;
      return hangs(send, given, ...rest);
    });
    await vi.advanceTimersByTimeAsync(3_100);
    expect(store.checkAnswer).toHaveBeenCalledTimes(3);
    expect(signal?.aborted).toBe(false);
    answer.leave(new Error("the test is over"));
    await vi.advanceTimersByTimeAsync(5_100);
    await answer.ended;
  });

  it("ends when the database says that its answer was closed", async () => {
    store.checkAnswer.mockResolvedValue("ended");
    store.endAnswer.mockResolvedValue(false);
    let signal: AbortSignal | undefined;
    const answer = await run(async (_send, given) => {
      signal = given;
      await new Promise((resolve) => given.addEventListener("abort", resolve, { once: true }));
    });
    await vi.advanceTimersByTimeAsync(1_100);
    await answer.ended;
    expect(signal?.aborted).toBe(true);
    expect(store.checkAnswer).toHaveBeenCalledTimes(1);
    // The assistant returned without a word on its end. Its reader must not take
    // the cut answer for a complete one.
    expect(types().at(-1)).toBe("RUN_ERROR");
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

  it("tells a reader of another run when that answer is closed", async () => {
    expect(answerClosed, "a reader can wait for the end").toBeTypeOf("function");
    store.checkAnswer.mockResolvedValueOnce("go-on").mockResolvedValue("ended");
    let closed = false;
    void answerClosed("r-other", new AbortController().signal).then(() => { closed = true; });
    await vi.advanceTimersByTimeAsync(6_500);
    expect(closed).toBe(false);
    await vi.advanceTimersByTimeAsync(600);
    expect(closed).toBe(true);
    expect(store.checkAnswer).toHaveBeenCalledWith("r-other", { renew: false });
  });
});

// cinatra#7964: an answer that owns its own end, without a database or a log.
// `src/lib/__tests__/answer-run-7964.integration.test.ts` runs it on real ones.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({
  claimAnswer: vi.fn(), checkAnswer: vi.fn(), endAnswer: vi.fn(), storedEnd: vi.fn(), readAgain: vi.fn(), stopReading: vi.fn(), requestAnswerStop: vi.fn(),
}));
const log = vi.hoisted(() => ({ xaddRunEvent: vi.fn(), expireRunStream: vi.fn() }));
vi.mock("@/lib/assistant-answer-store", async (importOriginal) => ({ ...(await importOriginal<object>()), ...store }));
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
const { startAnswer, readFromElsewhere, stopAnswer } = (await import("@/lib/assistant-runtime/answer-run")
  .catch(() => ({}))) as typeof import("@/lib/assistant-runtime/answer-run");

type Produce = Parameters<typeof startAnswer>[0]["produce"];

async function run(produce: Produce) {
  expect(startAnswer, "the run of an answer exists").toBeTypeOf("function");
  const answer = await startAnswer({
    threadId: "t-1", checked: { ownerUserId: "u-1", teamId: null }, askedBy: "u-1", assistantUserId: null, messageId: "m-2", promptMessageId: "m-1", produce,
  });
  if (answer.kind !== "started") throw new Error(`expected a new answer, got ${answer.kind}`);
  return answer;
}

/** An assistant of the runtime: it asks for its place directly before its model. */
const asking = (model: Produce): Produce => async (...given) => {
  await given[4]();
  await model(...given);
};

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
/** An assistant that says all of its answer at once. */
const all: Produce = async (send) => {
  send("text", { content: "All of it" });
  send("done", {});
};
/** The reason and the text of each try to write the end. */
const texts = () => store.endAnswer.mock.calls.map(([end]) => [end.reason, end.content?.content ?? null]);
/** What a promise gave, or null as long as it is open. */
function settles<Result>(work: Promise<Result>): () => Result | null {
  let result: Result | null = null;
  void work.then((given) => { result = given; });
  return () => result;
}
/** What a reader finds: its server renews the answer, or says nothing any more. */
const [alive, silent] = [{ lease: "lease-1", alive: true }, { lease: "lease-1", alive: false }];
const types = () => log.xaddRunEvent.mock.calls.map(([, event]) => (event as { type: string }).type);

describe("the run of an answer", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    store.claimAnswer.mockResolvedValue({ kind: "started", runId: "r-1", turnId: "turn-1" });
    store.checkAnswer.mockResolvedValue("go-on");
    store.endAnswer.mockImplementation(async ({ reason }: { reason: string }) => reason);
    store.storedEnd.mockResolvedValue(null);
    store.stopReading.mockResolvedValue(undefined);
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

  it.each<[string, string, string, string]>([
    ["another request got its place", "ended", "error", "RUN_ERROR"],
    ["somebody stopped it", "stop", "stopped", "RUN_FINISHED"],
  ])("asks no model when the reply to its claim came too late: %s", async (_why, order, reason, end) => {
    store.checkAnswer.mockResolvedValue(order);
    const model = vi.fn(all);
    const answer = await run(asking(model));
    await expect(answer.ended).resolves.toEqual({ logComplete: true });
    await vi.advanceTimersByTimeAsync(40_000);
    expect([model.mock.calls, store.checkAnswer.mock.calls]).toEqual([[], [["r-1", { renew: true, left: false }]]]);
    expect(texts()).toEqual([[reason, null]]);
    expect(types()).toEqual(["RUN_STARTED", end]);
  });

  it("asks no model when its log broke before", async () => {
    log.xaddRunEvent.mockRejectedValue(new Error("redis away"));
    const model = vi.fn(all);
    const answer = await run(asking(model));
    await expect(answer.ended).resolves.toEqual({ logComplete: false });
    await vi.advanceTimersByTimeAsync(40_000);
    expect(model).not.toHaveBeenCalled();
    expect(texts()).toEqual([["error", null]]);
  });

  it.each([["tool", 3], ["model", 4]] as const)("starts no %s when its log breaks while the database is asked", async (_what, before) => {
    let says: (order: string) => void = () => {};
    store.checkAnswer.mockReturnValueOnce(new Promise((resolve) => { says = resolve; }));
    // Until its end is stored, the run renews its answer. Only the process knows of the log.
    let stored: (reason: string) => void = () => {};
    store.endAnswer.mockReturnValueOnce(new Promise((resolve) => { stored = resolve; }));
    const starts = vi.fn();
    const answer = await run(async (...given) => {
      const asked = given[before]().then(starts);
      log.xaddRunEvent.mockRejectedValue(new Error("redis away"));
      given[0]("text", { content: "Half an answer" });
      await asked;
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(texts()).toEqual([["error", "Half an answer"]]);
    says("go-on");
    await vi.advanceTimersByTimeAsync(10);
    expect([starts.mock.calls, store.checkAnswer.mock.calls]).toEqual([[], [["r-1", { renew: true, left: false }]]]);
    stored("error");
    await expect(answer.ended).resolves.toEqual({ logComplete: false });
  });

  it("asks for its place once more, and only then its model", async () => {
    let says: (order: string) => void = () => {};
    store.checkAnswer.mockReturnValueOnce(new Promise((resolve) => { says = resolve; }));
    const model = vi.fn(all);
    const answer = await run(asking(model));
    await vi.advanceTimersByTimeAsync(500);
    expect([store.checkAnswer.mock.calls, model.mock.calls]).toEqual([[["r-1", { renew: true, left: false }]], []]);
    says("go-on");
    await answer.ended;
    expect(model).toHaveBeenCalledOnce();
    expect(types()).toEqual(["RUN_STARTED", "TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_END", "RUN_FINISHED"]);
  });

  it.each<[string, () => Promise<unknown>]>([
    ["never replies", () => new Promise(() => {})],
    ["breaks", () => Promise.reject(new Error("no database"))],
  ])("asks its model also when the first connection to the database %s", async (_how, first) => {
    store.checkAnswer.mockImplementationOnce(first);
    const answer = await run(asking(all));
    const ended = settles(answer.ended);
    await vi.advanceTimersByTimeAsync(6_100);
    expect(ended()).toEqual({ logComplete: true });
    expect(texts()).toEqual([["done", "All of it"]]);
    expect(types()).toEqual(["RUN_STARTED", "TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_END", "RUN_FINISHED"]);
  });

  it.each<[string, () => Promise<unknown>]>([
    ["never replies", () => new Promise(() => {})],
    ["breaks each time", () => Promise.reject(new Error("no database"))],
  ])("waits for its place as long as a lease lasts when the database %s, and then ends with words of its own", async (_how, look) => {
    store.checkAnswer.mockImplementation(look);
    const model = vi.fn(all);
    const answer = await run(asking(model));
    const ended = settles(answer.ended);
    await vi.advanceTimersByTimeAsync(18_000);
    expect(ended()).toBe(null);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(ended()).toEqual({ logComplete: true });
    expect(model).not.toHaveBeenCalled();
    expect(texts()).toEqual([["error", null]]);
    expect(log.xaddRunEvent.mock.calls.map(([, event]) => [event.type, event.message])).toEqual([
      ["RUN_STARTED", undefined], ["RUN_ERROR", "The assistant did not start. Please try again."],
    ]);
  });

  it("does not wait for its place any more when a renewal finds that it is gone", async () => {
    store.checkAnswer.mockReturnValueOnce(new Promise(() => {})).mockResolvedValue("ended");
    const model = vi.fn(all);
    const answer = await run(asking(model));
    const ended = settles(answer.ended);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(ended()).toEqual({ logComplete: true });
    await vi.advanceTimersByTimeAsync(40_000);
    expect(model).not.toHaveBeenCalled();
    expect(texts()).toEqual([["error", null]]);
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
    expect(store.checkAnswer.mock.calls).toEqual(Array(3).fill(["r-1", { renew: true, left: false }]));
    expect(types()).toEqual(["RUN_STARTED", "RUN_ERROR"]);
  });

  it("says a good end only when it is stored", async () => {
    let stored = (): void => {};
    store.endAnswer.mockReturnValue(new Promise((resolve) => { stored = () => resolve("done"); }));
    const answer = await run(async (send) => {
      send("text", { content: "All of it" });
      send("done", {});
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(store.endAnswer).toHaveBeenCalledOnce();
    expect(types().at(-1)).toBe("TEXT_MESSAGE_END");
    stored();
    await expect(answer.ended).resolves.toEqual({ logComplete: true });
    expect(types().at(-1)).toBe("RUN_FINISHED");
  });

  it("ends with an error when somebody closed the answer before its assistant came to the end", async () => {
    // The process stood still, and no renewal has seen it yet.
    store.endAnswer.mockResolvedValue(null);
    const answer = await run(async (send) => {
      send("text", { content: "All of it" });
      send("done", {});
    });
    await expect(answer.ended).resolves.toEqual({ logComplete: true });
    expect(types()).not.toContain("RUN_FINISHED");
    expect(log.xaddRunEvent.mock.calls.at(-1)?.[1]).toMatchObject({ type: "RUN_ERROR", runId: "r-1", threadId: "t-1", message: expect.any(String) });
  });

  it("starts nothing when another answer has the place", async () => {
    expect(startAnswer, "the run of an answer exists").toBeTypeOf("function");
    store.claimAnswer.mockResolvedValue({ kind: "taken", runId: "r-other" });
    const produce = vi.fn();
    const answer = await startAnswer({
      threadId: "t-1", checked: { ownerUserId: "u-1", teamId: null }, askedBy: "u-1", assistantUserId: null, messageId: "m-2", promptMessageId: "m-1", produce,
    });
    expect(answer).toEqual({ kind: "taken", runId: "r-other" });
    expect(produce).not.toHaveBeenCalled();
    expect(log.xaddRunEvent).not.toHaveBeenCalled();
  });

  it("goes on after its page went away, gives up its place at once, and stores all of its text", async () => {
    const assistant = deaf();
    const answer = await run(assistant.produce);
    answer.leave();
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
    answer.leave();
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
    answer.leave();
    stored();
    await answer.ended;
    expect(store.endAnswer.mock.calls.map(([end]) => [end.reason, end.left])).toEqual([["done", undefined]]);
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
    expect(types()).toEqual(["RUN_STARTED", "TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_END", "RUN_FINISHED"]);
    expect(store.endAnswer).toHaveBeenCalledExactlyOnceWith({
      runId: "r-1", reason: "stopped", content: { format: "assistant-turn-v1", role: "assistant", content: "Half an answer", parts: [{ type: "text", text: "Half an answer" }] },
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
    expect(texts()).toEqual([["done", "All of it"]]);
  });

  it("ends the same way when the database carries the stop from another server", async () => {
    const answer = await run(hangs);
    store.checkAnswer.mockResolvedValue("stop");
    await vi.advanceTimersByTimeAsync(1_100);
    await answer.ended;
    expect(texts()).toEqual([["stopped", "Half an answer"]]);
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
    expect(store.requestAnswerStop.mock.calls).toEqual(Array(3).fill([{ threadId: "t-1", answer: "m-2" }]));
  });

  it.each<[string, () => Promise<never>]>([
    ["fails", () => Promise.reject(new Error("database away"))],
    ["gets no reply", () => new Promise(() => {})],
  ])("waits for its answer as long as a claim can take, also when a look before that %s", async (_how, look) => {
    expect(stopAnswer, "an answer can be stopped").toBeTypeOf("function");
    // The question waited 30 s for its place, and got it.
    setTimeout(() => store.requestAnswerStop.mockResolvedValue({ runId: "r-1", running: true }), 30_000);
    store.requestAnswerStop.mockResolvedValue(null).mockImplementationOnce(look);
    const stopping = stopAnswer({ threadId: "t-1", answer: "m-2" }).catch((err: Error) => err.message);
    await vi.advanceTimersByTimeAsync(31_000);
    await expect(Promise.race([stopping, "it still waits"])).resolves.toBe(true);
  });

  it("does not wait for ever while the database says nothing, keeps few questions open, and says that it failed", async () => {
    expect(stopAnswer, "an answer can be stopped").toBeTypeOf("function");
    store.requestAnswerStop.mockReturnValue(new Promise(() => {}));
    const said = settles(stopAnswer({ threadId: "t-1", answer: "m-2" }).catch((err: Error) => err.message));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(said()).toBe(null);
    // The page gives up a try after 75 s, and the server needs up to 30 s for the rights before this.
    await vi.advanceTimersByTimeAsync(11_000);
    expect(said()).toBe("the database did not reply");
    expect(store.requestAnswerStop).toHaveBeenCalledTimes(2);
  });

  it("says that there is nothing to stop, and stops nothing later because of it", async () => {
    expect(stopAnswer, "an answer can be stopped").toBeTypeOf("function");
    store.requestAnswerStop.mockResolvedValue(null);
    const stopping = stopAnswer({ threadId: "t-1", answer: "m-2" });
    await vi.advanceTimersByTimeAsync(31_000);
    await expect(stopping).resolves.toBe(false);
    const answer = await run(async (send) => {
      send("text", { content: "All of it" });
      send("done", {});
    });
    await answer.ended;
    expect(texts()).toEqual([["done", "All of it"]]);
  });

  it("goes on when one renewal fails", async () => {
    store.checkAnswer.mockRejectedValueOnce(new Error("database away"));
    const assistant = deaf();
    const answer = await run(assistant.produce);
    await vi.advanceTimersByTimeAsync(3_100);
    expect(store.checkAnswer).toHaveBeenCalledTimes(3);
    expect(assistant.heard.signal?.aborted).toBe(false);
    assistant.more();
    await answer.ended;
  });

  it("is renewed within its lease when a connection to the database never replies", async () => {
    // One of its first questions falls silent, also the one before its model. The next ones
    // have another connection.
    for (const silentAt of [1, 2, 3]) {
      const renewed: number[] = [];
      let asked = 0;
      store.checkAnswer.mockImplementation((_run: string, { renew }: { renew: boolean }) => {
        asked += 1;
        if (asked === silentAt) return new Promise(() => {});
        if (renew) renewed.push(Date.now());
        return Promise.resolve("go-on");
      });
      const from = Date.now();
      const assistant = deaf();
      const answer = await run(asking(assistant.produce));
      await vi.advanceTimersByTimeAsync(40_000);
      // Its lease has 20 s, and the first one began with the claim.
      const pauses = renewed.map((at, n) => at - (renewed[n - 1] ?? from));
      expect(pauses.length).toBeGreaterThan(5);
      expect(Math.max(...pauses)).toBeLessThan(17_000);
      expect(assistant.heard.signal?.aborted).toBe(false);
      assistant.more();
      await answer.ended;
    }
  });

  it("has two open questions at most while the database is silent, and goes on when it replies again", async () => {
    let [open, most, asked] = [0, 0, 0];
    store.checkAnswer.mockImplementation(() => {
      open += 1;
      asked += 1;
      most = Math.max(most, open);
      // The connection is given up only after this time.
      return new Promise((_resolve, reject) => setTimeout(() => { open -= 1; reject(new Error("Query read timeout")); }, 30_000));
    });
    const assistant = deaf();
    const refused: string[] = [];
    const answer = await run(async (send, signal, identity, beforeTool, beforeModel) => {
      await Promise.all([1, 2, 3].map(() => beforeTool().catch((err: Error) => refused.push(err.message))));
      await assistant.produce(send, signal, identity, beforeTool, beforeModel);
    });
    answer.leave();
    await vi.advanceTimersByTimeAsync(29_000);
    expect(asked).toBe(2);
    expect(refused).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(most).toBe(2);
    store.checkAnswer.mockReset().mockResolvedValue("go-on");
    await vi.advanceTimersByTimeAsync(40_000);
    expect(store.checkAnswer).toHaveBeenCalledWith("r-1", { renew: true, left: true });
    expect(assistant.heard.signal?.aborted).toBe(false);
    assistant.more();
    await answer.ended;
  });

  it("lets every tool ask when many start at the same time", async () => {
    const started: number[] = [];
    store.checkAnswer.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve("go-on"), 100)));
    const answer = await run(async (_send, _signal, _identity, beforeTool) => {
      await Promise.all([1, 2, 3, 4, 5].map((n) => beforeTool().then(() => started.push(n))));
    });
    await vi.advanceTimersByTimeAsync(400);
    expect(started).toEqual([1, 2, 3, 4, 5]);
    await answer.ended;
  });

  it("starts no tool, and does not wait for long, when the database does not reply", async () => {
    let said: string | null = null;
    const answer = await run(async (_send, _signal, _identity, beforeTool) => {
      store.checkAnswer.mockReturnValue(new Promise(() => {}));
      await beforeTool().catch((err: Error) => { said = err.message; });
    });
    await vi.advanceTimersByTimeAsync(5_100);
    expect(said).toBe("The tool did not start: the state of this answer is not known.");
    await answer.ended;
  });

  it("ends at once when its answer was closed, whatever its assistant does or says", async () => {
    store.checkAnswer.mockResolvedValue("ended");
    store.endAnswer.mockResolvedValue(null);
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
    // Nobody waits for the reply to the last one, which only says how long the log is kept.
    await vi.advanceTimersByTimeAsync(100);
    let ended = false;
    void answer.ended.then(() => { ended = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(ended).toBe(true);
    await expect(answer.ended).resolves.toEqual({ logComplete: false });
  });

  it.each<[string, () => Promise<unknown>, number]>([
    ["never replies", () => new Promise(() => {}), 10_000],
    ["breaks", () => Promise.reject(new Error("redis away")), 0],
  ])("ends an answer whose assistant goes on when its log %s for one event", async (_how, reply, after) => {
    // The first event is taken, and the text is not.
    log.xaddRunEvent.mockResolvedValueOnce("1-0").mockImplementation(reply);
    const assistant = deaf();
    const answer = await run(assistant.produce);
    const ended = settles(answer.ended);
    if (after) {
      await vi.advanceTimersByTimeAsync(after - 100);
      expect([ended(), assistant.heard.signal?.aborted]).toEqual([null, false]);
    }
    await vi.advanceTimersByTimeAsync(200);
    expect([ended(), assistant.heard.signal?.aborted]).toEqual([{ logComplete: false }, true]);
    expect(texts()).toEqual([["error", "Half an answer"]]);
    // It holds up nobody any more: nothing renews it.
    store.checkAnswer.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(store.checkAnswer).not.toHaveBeenCalled();
    expect(types()).toEqual(["RUN_STARTED", "TEXT_MESSAGE_START"]);
  });

  it.each<[string, number, boolean]>([
    ["takes its time for the last words, and then for the end", 9_000, true],
    ["does not take the end", 20_000, false],
  ])("says the good end of a stored answer when the log %s", async (_how, ms, logComplete) => {
    log.xaddRunEvent.mockImplementation(async (_id, { type }) => {
      const wait = type === "TEXT_MESSAGE_CONTENT" ? 9_000 : type === "RUN_FINISHED" ? ms : 0;
      await new Promise((resolve) => setTimeout(resolve, wait));
    });
    const answer = await run(all);
    const ended = settles(answer.ended);
    await vi.advanceTimersByTimeAsync(17_900);
    expect(ended()).toBe(null);
    await vi.advanceTimersByTimeAsync(1_200);
    expect(ended()).toEqual({ logComplete });
    expect(texts()).toEqual([["done", "All of it"]]);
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

  it.each<[string, () => Error]>([
    ["Postgres does not take its data", () => Object.assign(new Error("unsupported Unicode escape sequence"), { code: "22P05" })],
    ["it is too deep for Postgres", () => Object.assign(new Error("stack depth limit exceeded"), { code: "54001" })],
    ["it cannot become JSON", () => new RangeError("Maximum call stack size exceeded")],
  ])("ends at once without its text when the answer itself cannot be stored: %s", async (_why, refusal) => {
    store.endAnswer.mockRejectedValueOnce(refusal());
    const answer = await run(all);
    await vi.advanceTimersByTimeAsync(0);
    await expect(answer.ended).resolves.toEqual({ logComplete: true });
    expect(texts()).toEqual([["done", "All of it"], ["error", null]]);
    expect(types().at(-1)).toBe("RUN_ERROR");
  });

  it("stores the whole text when the database was silent for two tries", async () => {
    store.endAnswer.mockReturnValueOnce(new Promise(() => {})).mockReturnValueOnce(new Promise(() => {}));
    const answer = await run(all);
    const ended = settles(answer.ended);
    await vi.advanceTimersByTimeAsync(13_900);
    expect(ended()).toBe(null);
    await vi.advanceTimersByTimeAsync(200);
    expect(ended()).toEqual({ logComplete: true });
    expect(texts()).toEqual([["done", "All of it"], ["done", "All of it"], ["done", "All of it"]]);
    expect(types().at(-1)).toBe("RUN_FINISHED");
  });

  it.each([["the connection is refused", "ECONNREFUSED"], ["it starts again", "57P03"], ["it has no free place", "53300"]])(
    "stores the whole text when the database refuses for a while and then comes back: %s", async (_why, code) => {
      const back = Date.now() + 15_000;
      store.endAnswer.mockImplementation(async ({ reason }: { reason: string }) => {
        if (Date.now() < back) throw Object.assign(new Error("not now"), { code });
        return reason;
      });
      const answer = await run(all);
      const ended = settles(answer.ended);
      await vi.advanceTimersByTimeAsync(14_900);
      expect(ended()).toBe(null);
      await vi.advanceTimersByTimeAsync(1_100);
      expect(ended()).toEqual({ logComplete: true });
      expect(new Set(texts().map(([, text]) => text))).toEqual(new Set(["All of it"]));
      // It waits between two tries.
      expect(store.endAnswer.mock.calls.length).toBeLessThanOrEqual(17);
      expect(types().at(-1)).toBe("RUN_FINISHED");
    });

  it("is renewed until its end is stored, and does not try for ever when nobody replies", async () => {
    store.endAnswer.mockReturnValue(new Promise(() => {}));
    const answer = await run(all);
    const ended = settles(answer.ended);
    await vi.advanceTimersByTimeAsync(19_900);
    expect(store.checkAnswer.mock.calls.filter(([, asked]) => asked.renew)).toHaveLength(6);
    expect(ended()).toBe(null);
    await vi.advanceTimersByTimeAsync(200);
    expect(ended()).toEqual({ logComplete: true });
    // One of them never drops the text: nobody said that it cannot be stored.
    expect(texts()).toEqual([["done", "All of it"], ["done", "All of it"], ["done", "All of it"]]);
    expect(types().at(-1)).toBe("RUN_ERROR");
    store.checkAnswer.mockClear();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(store.checkAnswer).not.toHaveBeenCalled();
  });

  it.each<[string, () => Promise<never>]>([
    ["the connection breaks", () => Promise.reject(new Error("Connection terminated unexpectedly"))],
    ["it says nothing any more", () => new Promise(() => {})],
  ])("says the good end when it is stored and only the reply to that was lost: %s", async (_how, noReply) => {
    // As the store does it: the first try writes, and every later one finds no running answer.
    let stored: string | null = null;
    store.endAnswer.mockImplementation(({ reason }: { reason: string }) => {
      if (stored !== null) return Promise.resolve(null);
      stored = reason;
      return noReply();
    });
    store.storedEnd.mockImplementation(async (_run: string, reason: string) => (stored === reason ? stored : null));
    // Its next look finds an answer that has ended. That was this run itself.
    store.checkAnswer.mockImplementation(async () => (stored === null ? "go-on" : "ended"));
    const answer = await run(all);
    const ended = settles(answer.ended);
    await vi.advanceTimersByTimeAsync(7_100);
    expect(ended()).toEqual({ logComplete: true });
    expect(store.checkAnswer.mock.results.length).toBeGreaterThan(0);
    expect(types().filter((type) => type.startsWith("RUN_"))).toEqual(["RUN_STARTED", "RUN_FINISHED"]);
    expect(store.storedEnd).toHaveBeenCalledExactlyOnceWith("r-1", "done");
  });

  it.each<[string, boolean]>([
    ["the first try did not write it", false],
    ["only the reply to the first try was lost", true],
  ])("ends like every stopped answer when it was stopped while its end was written again: %s", async (_how, stored) => {
    // Every try finds the "Stop" in the row, and only one of them writes.
    store.endAnswer.mockRejectedValueOnce(new Error("database away")).mockResolvedValue(stored ? null : "stopped");
    store.storedEnd.mockResolvedValue(stored ? "stopped" : null);
    const answer = await run(all);
    await vi.advanceTimersByTimeAsync(1_100);
    await expect(answer.ended).resolves.toEqual({ logComplete: true });
    expect(texts()).toEqual([["done", "All of it"], ["done", "All of it"]]);
    expect(types().filter((type) => type.startsWith("RUN_"))).toEqual(["RUN_STARTED", "RUN_FINISHED"]);
  });

  it("does not take the end of somebody else for its own when a reply was lost", async () => {
    store.endAnswer.mockRejectedValueOnce(new Error("database away")).mockResolvedValue(null);
    const answer = await run(all);
    await vi.advanceTimersByTimeAsync(1_100);
    await answer.ended;
    expect(store.storedEnd).toHaveBeenCalledExactlyOnceWith("r-1", "done");
    expect(types().at(-1)).toBe("RUN_ERROR");
  });

  it("gives up in time when the database refuses every connection, never throws, and claims no good end", async () => {
    store.endAnswer.mockRejectedValue(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }));
    const answer = await run(all);
    const ended = settles(answer.ended);
    await vi.advanceTimersByTimeAsync(20_100);
    expect(ended()).toEqual({ logComplete: true });
    expect(new Set(texts().map(([, text]) => text))).toEqual(new Set(["All of it"]));
    expect(types().at(-1)).toBe("RUN_ERROR");
  });

  it("counts as a reader of an answer that another request started, until that answer is closed", async () => {
    expect(readFromElsewhere, "a second reader is known to the answer").toBeTypeOf("function");
    store.readAgain.mockResolvedValueOnce(alive).mockRejectedValueOnce(new Error("database away")).mockResolvedValue(null);
    let closed = false;
    void readFromElsewhere("r-other", new AbortController().signal, "reader-1").then(() => { closed = true; });
    // Two looks of 3 s, and then the 10 s that the log has to take the end of a closed answer.
    await vi.advanceTimersByTimeAsync(15_900);
    expect(closed).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(closed).toBe(true);
    expect(store.readAgain.mock.calls).toEqual(Array(3).fill(["r-other", "reader-1"]));
  });

  it.each<[string, () => Promise<unknown>, (page: AbortController) => void]>([
    ["the answer was closed", async () => null, () => {}],
    ["the server of the answer is gone", async () => silent, () => {}],
    ["its page goes away", async () => alive, (page) => page.abort()],
    ["its page goes away while the database says nothing", () => new Promise(() => {}), (page) => page.abort()],
  ])("is no reader any more after its reading, however that ended: %s", async (_how, look, goes) => {
    expect(readFromElsewhere, "a second reader is known to the answer").toBeTypeOf("function");
    store.readAgain.mockImplementation(look);
    // The word that it does not read any more can fail, and can take long: nobody waits for it.
    store.stopReading.mockReturnValue(new Promise(() => {}));
    const page = new AbortController();
    const reading = settles(readFromElsewhere("r-other", page.signal, "reader-1").then(() => "over"));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(store.stopReading).not.toHaveBeenCalled();
    goes(page);
    await vi.advanceTimersByTimeAsync(11_000);
    expect(reading()).toBe("over");
    expect(store.stopReading.mock.calls).toEqual([["r-other", "reader-1", expect.any(Promise)]]);
  });

  it("ends the reading of an answer whose server is gone, and not when that server only stood still", async () => {
    expect(readFromElsewhere, "a second reader is known to the answer").toBeTypeOf("function");
    store.readAgain.mockResolvedValueOnce(alive).mockResolvedValueOnce(silent).mockResolvedValueOnce(alive).mockResolvedValue(silent);
    let closed = false;
    void readFromElsewhere("r-other", new AbortController().signal).then(() => { closed = true; });
    await vi.advanceTimersByTimeAsync(14_900);
    expect(closed).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(closed).toBe(true);
  });

  it("goes on asking for that reader when one question gets no reply", async () => {
    expect(readFromElsewhere, "a second reader is known to the answer").toBeTypeOf("function");
    store.readAgain.mockReturnValueOnce(new Promise(() => {})).mockResolvedValue(silent);
    let closed = false;
    void readFromElsewhere("r-other", new AbortController().signal).then(() => { closed = true; });
    await vi.advanceTimersByTimeAsync(13_900);
    expect(closed).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(closed).toBe(true);
  });

  it("says when that reader goes away, and nothing after it", async () => {
    expect(readFromElsewhere, "a second reader is known to the answer").toBeTypeOf("function");
    store.readAgain.mockResolvedValue(alive);
    const page = new AbortController();
    const reading = readFromElsewhere("r-other", page.signal, "reader-1");
    await vi.advanceTimersByTimeAsync(3_100);
    page.abort();
    await reading;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(store.readAgain).toHaveBeenCalledTimes(2);
    expect(store.stopReading.mock.calls).toEqual([["r-other", "reader-1", expect.any(Promise)]]);
  });

  it("goes away with every question that is still open, because a late one counts it again", async () => {
    expect(readFromElsewhere, "a second reader is known to the answer").toBeTypeOf("function");
    // The first question gets its reply after 9 s, when the reader has asked again and is gone.
    store.readAgain.mockImplementationOnce(() => new Promise((resolve) => { setTimeout(() => resolve(alive), 9_000); })).mockResolvedValue(alive);
    let over = false;
    store.stopReading.mockImplementation(async (_run: string, _reader: string, asked: Promise<unknown>) => { await asked; over = true; });
    const page = new AbortController();
    void readFromElsewhere("r-other", page.signal, "reader-1");
    await vi.advanceTimersByTimeAsync(8_100);
    page.abort();
    await vi.advanceTimersByTimeAsync(800);
    expect([store.readAgain.mock.calls.length, store.stopReading.mock.calls.length, over]).toEqual([2, 1, false]);
    await vi.advanceTimersByTimeAsync(200);
    expect(over).toBe(true);
  });
});

// cinatra#7965: the timer that looks at the messages that wait, without a database.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({ lanesToLookAt: vi.fn(), lanesOfAnswer: vi.fn() }));
const lookAtWaiting = vi.hoisted(() => vi.fn());
const run = vi.hoisted(() => ({ ended: undefined as ((runId: string) => void) | undefined }));
vi.mock("@/lib/assistant-waiting-store", () => store);
vi.mock("@/lib/assistant-runtime/waiting-messages", () => ({ lookAtWaiting }));
vi.mock("@/lib/assistant-runtime/answer-run", () => ({
  onAnswerEnded: (hear: (runId: string) => void) => { run.ended = hear; },
}));
// The fake clock of the tests does not reach the promise timers of node.
vi.mock("node:timers/promises", () => {
  const wait = (ms: number, value?: unknown) => new Promise((resolve) => void setTimeout(() => resolve(value), ms));
  return { setTimeout: wait, default: { setTimeout: wait } };
});

// Loaded here, so a missing module is a failed test and not a file that does not load.
const { watchWaitingMessages, lookSoon } = (await import("@/lib/assistant-runtime/watch-waiting-messages")
  .catch(() => ({}))) as typeof import("@/lib/assistant-runtime/watch-waiting-messages");

const lanes = (...names: string[]) => names.map((threadId) => ({ threadId, place: "conversation" }));
/** The server remembers a look that never comes back, so each test has names of its own. */
const looksAt = (threadId: string) => lookAtWaiting.mock.calls.filter(([lane]) => lane.threadId === threadId).length;
const never = () => new Promise<void>(() => {});
const seconds = async (n: number) => {
  for (let second = 0; second < n; second += 1) {
    await vi.advanceTimersByTimeAsync(1000);
    await vi.dynamicImportSettled();
  }
};

let end: AbortController;
let said: ReturnType<typeof vi.spyOn>;
const start = () => {
  expect(watchWaitingMessages, "the server looks at what waits").toBeTypeOf("function");
  watchWaitingMessages(end.signal);
};
beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  said = vi.spyOn(console, "error").mockImplementation(() => {});
  end = new AbortController();
  store.lanesOfAnswer.mockResolvedValue([]);
});
afterEach(() => {
  end.abort();
  vi.useRealTimers();
});

it("goes on with the other conversations when looks never come back, and says which", async () => {
  const hanging = ["h-1", "h-2", "h-3", "h-4", "h-5"];
  lookAtWaiting.mockImplementation(({ threadId }) => (hanging.includes(threadId) ? never() : Promise.resolve()));
  store.lanesToLookAt.mockResolvedValue(lanes(...hanging, "t-1"));
  start();
  await seconds(5);
  expect([looksAt("h-5"), looksAt("t-1")]).toEqual([1, 0]);
  await seconds(5);
  expect(looksAt("t-1")).toBe(1);
  store.lanesToLookAt.mockResolvedValue(lanes(...hanging, "t-2"));
  await seconds(10);
  expect(looksAt("t-2")).toBeGreaterThan(0);
  const lines = said.mock.calls.map((words: unknown[]) => words.join(" "));
  for (const threadId of hanging) expect(lines.filter((line: string) => line.includes(threadId)), threadId).toHaveLength(1);
});

it("looks again at a conversation after a minute, and not before", async () => {
  const back: (() => void)[] = [];
  lookAtWaiting.mockImplementation(() => new Promise<void>((resolve) => void back.push(resolve)));
  store.lanesToLookAt.mockResolvedValue(lanes("minute"));
  start();
  await seconds(60);
  expect(looksAt("minute")).toBe(1);
  await seconds(15);
  expect(looksAt("minute")).toBe(2);
  // The lost one comes back. The new one has not.
  back[0]?.();
  await seconds(15);
  expect(looksAt("minute")).toBe(2);
});

it("looks again in the next round when a slow look has come back", async () => {
  let back = (): void => {};
  lookAtWaiting.mockImplementationOnce(() => new Promise<void>((resolve) => { back = resolve; })).mockResolvedValue(undefined);
  store.lanesToLookAt.mockResolvedValue(lanes("t-1"));
  start();
  await seconds(20);
  expect(looksAt("t-1")).toBe(1);
  back();
  await seconds(5);
  expect(looksAt("t-1")).toBe(2);
});

it("looks once more after many clicks of a person, and not once for each", async () => {
  expect(lookSoon, "an action asks for a look").toBeTypeOf("function");
  const back: (() => void)[] = [];
  lookAtWaiting.mockImplementation(({ threadId }) => (threadId === "clicks" ? new Promise<void>((resolve) => void back.push(resolve)) : Promise.resolve()));
  const [lane] = lanes("clicks");
  for (let click = 0; click < 10; click += 1) lookSoon(lane!);
  await seconds(1);
  expect(looksAt("clicks")).toBe(1);
  back[0]!();
  await seconds(1);
  // This one began after the last click.
  expect(looksAt("clicks")).toBe(2);
  back[1]!();
  await seconds(1);
  expect(looksAt("clicks")).toBe(2);
  // A look that hangs keeps the next one back for a moment only.
  lookSoon(lane!);
  await seconds(1);
  lookSoon(lane!);
  await seconds(5);
  expect(looksAt("clicks")).toBe(4);
});

it("looks after the end of an answer, also when another look at the conversation has not come back", async () => {
  lookAtWaiting.mockImplementation(never);
  store.lanesToLookAt.mockResolvedValue(lanes("ended"));
  store.lanesOfAnswer.mockResolvedValue(lanes("ended"));
  start();
  await seconds(5);
  run.ended?.("run-1");
  await seconds(1);
  expect(looksAt("ended")).toBe(2);
});

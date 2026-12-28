// @vitest-environment jsdom
/**
 * cinatra#7964: the window on a public site opens on a question whose answer still
 * runs. It cannot read the log of that answer, so it shows it at its end.
 */
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useConversationColumnTurns } from "../conversation-column";
import { addLateAnswers } from "../join-running-answer";
import type { UiMessage } from "../types";

const asked: UiMessage = { id: "q2", role: "user", content: "and now?" };
const before: UiMessage[] = [{ id: "q1", role: "user", content: "hi" }, { id: "a1", role: "assistant", content: "Hello" }, asked];
const answer: UiMessage = { id: "a2", role: "assistant", content: "The whole answer." };
const running = { runId: "r-2", messageId: "a2", promptMessageId: "q2", authorUserId: null };

const transport = { authHeaders: () => ({ authorization: "Bearer window" }), credentialsMode: "omit" as const };
const reads = vi.fn<() => unknown>();

/** Open the window, and let `steps` reads happen. */
async function open(initialMessages: UiMessage[], steps: number) {
  const window = renderHook(() => useConversationColumnTurns({ threadId: "t-1", transport, initialMessages }));
  for (let step = 0; step < steps; step += 1) await act(() => vi.advanceTimersByTimeAsync(3_000));
  return window;
}

beforeEach(() => {
  vi.useFakeTimers();
  reads.mockReset();
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === "POST") return new Promise<Response>(() => {}); // an answer that takes its time
    const read = reads();
    return read === undefined ? new Response("no", { status: 503 }) : Response.json(read);
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("a window that opens while an answer runs", () => {
  it("shows the answer behind its question after it has ended, and then stops reading", async () => {
    reads.mockReturnValue({ messages: [...before, answer] });
    reads.mockReturnValueOnce({ messages: before, runningAnswers: [running] });
    reads.mockReturnValueOnce(undefined); // one read fails
    reads.mockReturnValueOnce({ messages: before }); // it ends during this read
    const window = await open(before, 2);
    expect(window.result.current.messages).toEqual(before);
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(window.result.current.messages).toEqual([...before, answer]);
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(reads).toHaveBeenCalledTimes(4);
    expect(vi.mocked(fetch).mock.calls[0]).toMatchObject([
      "/api/assistants/threads/t-1", { credentials: "omit", headers: { authorization: "Bearer window" } },
    ]);
  });

  it("completes an answer that it lost in the middle", async () => {
    const half = { ...answer, content: "The whole", error: "The connection was lost." };
    reads.mockReturnValue({ messages: [...before, answer] });
    reads.mockReturnValueOnce({ messages: [...before, half], runningAnswers: [running] });
    const window = await open([...before, half], 0);
    expect(window.result.current.messages).toEqual([...before, half]);
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(window.result.current.messages).toEqual([...before, answer]);
  });

  it("shows a late answer also when the next question already has its own", async () => {
    const next: UiMessage[] = [{ id: "q9", role: "user", content: "And then?" }, { id: "a9", role: "assistant", content: "Then this." }];
    reads.mockReturnValue({ messages: [...before, answer, ...next] });
    reads.mockReturnValueOnce({ messages: [...before, ...next], runningAnswers: [running] });
    const window = await open([...before, ...next], 0);
    expect(window.result.current.messages).toEqual([...before, ...next]);
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(window.result.current.messages).toEqual([...before, answer, ...next]);
  });

  it("does not read when each question has its answer", async () => {
    await open([...before, answer], 3);
    expect(reads).not.toHaveBeenCalled();
  });

  it("stops reading when it is closed, and when nobody replies", async () => {
    const closed = await open(before, 0);
    closed.unmount();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(reads).toHaveBeenCalledTimes(1);
    reads.mockClear();
    await open(before, 40);
    expect(reads).toHaveBeenCalledTimes(20);
  });

  it("does not read once more when it is closed between two reads", async () => {
    const window = await open(before, 1);
    expect(reads).toHaveBeenCalledTimes(2);
    window.unmount();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(reads).toHaveBeenCalledTimes(2);
  });

  it("counts only the failed reads in a row", async () => {
    for (let read = 0; read < 19; read += 1) reads.mockReturnValueOnce(undefined);
    reads.mockReturnValueOnce({ messages: before, runningAnswers: [running] });
    await open(before, 60);
    expect(reads).toHaveBeenCalledTimes(19 + 1 + 20);
  });

  it("says once that an answer has started, with the question", async () => {
    vi.useRealTimers();
    const frames = [{ type: "RUN_STARTED", threadId: "t-1", runId: "r-1" }, { type: "TEXT_MESSAGE_START", messageId: "m" },
      { type: "TEXT_MESSAGE_CONTENT", messageId: "m", delta: "Hello" }, { type: "RUN_FINISHED", threadId: "t-1", runId: "r-1" }];
    vi.stubGlobal("fetch", vi.fn(async () => new Response(frames.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""))));
    const onAnswerStarted = vi.fn();
    const window = renderHook(() => useConversationColumnTurns({ threadId: "t-1", transport, onAnswerStarted }));
    await act(async () => window.result.current.onSubmit("hi"));
    await vi.waitFor(() => expect(window.result.current.messages.at(-1)?.content).toBe("Hello"));
    expect(onAnswerStarted.mock.calls).toEqual([[[expect.objectContaining({ role: "user", content: "hi" })]]]);
  });

  it("does not put an answer behind a question that was written anew, or that has another one", async () => {
    reads.mockReturnValue({ messages: [...before.slice(0, 2), { ...asked, content: "something else" }, answer] });
    const window = await open(before, 3);
    expect(window.result.current.messages).toEqual(before);
    const other = { ...answer, id: "a2-other" };
    expect(addLateAnswers([...before, other], [...before, answer])).toEqual([...before, other]);
    // One that is shown is not touched, also when it stands in another place here.
    const elsewhere = [...before, { ...asked, id: "q3" }, { ...answer, content: "The" }];
    expect(addLateAnswers(elsewhere, [...before, answer])).toBe(elsewhere);
  });

  it("does not read while it gets an answer that it asked for", async () => {
    reads.mockReturnValue({ messages: before, runningAnswers: [running] });
    const window = await open(before, 1);
    expect(reads).toHaveBeenCalledTimes(2);
    act(() => { void window.result.current.onSubmit("one more"); });
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(reads).toHaveBeenCalledTimes(2);
  });
});

// cinatra#7964: "Stop" tells the server, and does not give up too early.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Loaded here, so a missing module is a failed test and not a file that does not load.
const { stopAnswers } = (await import("../stop-answer").catch(() => ({}))) as typeof import("../stop-answer");

const replies: Array<number | "no connection" | "no reply"> = [];
const fetchStub = vi.fn(async (_url: string, _init: RequestInit) => {
  const reply = replies.shift() ?? 204;
  if (reply === "no connection") throw new TypeError("Failed to fetch");
  if (reply === "no reply") return new Promise<Response>(() => {});
  return { status: reply } as Response;
});

type Messages = Parameters<Parameters<Parameters<typeof stopAnswers>[2]>[0]>[0];
/** The messages of the page. */
let page: Messages;
const UNCHANGED: Messages = [
  { id: "m-1", role: "assistant", content: "Half of m-1" },
  { id: "m-2", role: "assistant", content: "Half of m-2" },
];
const NOT_STOPPED: Messages = [
  { id: "m-1", role: "assistant", content: "Half of m-1" },
  { id: "m-2", role: "assistant", content: "Half of m-2", error: "The answer could not be stopped. Reload the page and try again." },
];

async function stop(threadId: string | null, messageIds: string[], transport?: Parameters<typeof stopAnswers>[3]): Promise<number> {
  expect(stopAnswers, "the request exists").toBeTypeOf("function");
  stopAnswers(threadId, messageIds, (update) => { page = update(page); }, transport);
  await vi.advanceTimersByTimeAsync(60_000);
  return fetchStub.mock.calls.length;
}

describe("the request behind Stop", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", fetchStub);
    fetchStub.mockClear();
    replies.length = 0;
    page = UNCHANGED;
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("names each answer by its message, and outlives the page", async () => {
    expect(await stop("t 1", ["m-2", "m-3"])).toBe(2);
    expect(fetchStub.mock.calls).toEqual(["m-2", "m-3"].map((answer) => ["/api/assistants/threads/t%201/stop", {
      method: "POST", headers: { "Content-Type": "application/json" }, credentials: "include", keepalive: true, body: JSON.stringify({ answer }),
    }]));
  });

  it("signs the request of a window on a public site, each time anew and without the cookie", async () => {
    let token = 0;
    replies.push(503, 204);
    await stop("t-1", ["m-2"], { authHeaders: () => ({ "X-Proof": `p${(token += 1)}` }), credentialsMode: "omit" });
    expect(fetchStub.mock.calls).toEqual(["p1", "p2"].map((proof) => ["/api/assistants/threads/t-1/stop", {
      method: "POST", headers: { "Content-Type": "application/json", "X-Proof": proof }, credentials: "omit", keepalive: true, body: JSON.stringify({ answer: "m-2" }),
    }]));
  });

  it("asks again after a failure, but not after a clear no", async () => {
    replies.push("no connection", 503, 204);
    expect(await stop("t-1", ["m-2"])).toBe(3);
    for (const no of [400, 404]) {
      fetchStub.mockClear();
      replies.push(no);
      expect(await stop("t-1", ["m-2"]), String(no)).toBe(1);
    }
    expect(page).toEqual(UNCHANGED);
  });

  it("asks again when its keys have just ended, and after the third time the answer says that it goes on", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    replies.push(401, 401, 204);
    expect(await stop("t-1", ["m-2"])).toBe(3);
    expect(page).toEqual(UNCHANGED);
    fetchStub.mockClear();
    replies.push(401, 503, 401, 401);
    expect(await stop("t-1", ["m-2"])).toBe(4);
    expect(page).toEqual(NOT_STOPPED);
  });

  it("asks again when a try gets no reply", async () => {
    replies.push("no reply", 204);
    expect(await stop("t-1", ["m-2"])).toBe(1);
    // The server itself can need 71 s.
    await vi.advanceTimersByTimeAsync(11_000);
    expect(fetchStub).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchStub).toHaveBeenCalledTimes(2);
  });

  it("gives up at last, and stops nothing without a conversation", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    replies.push(...Array<number>(40).fill(503));
    expect(await stop("t-1", ["m-2"])).toBe(30);
    expect(said.mock.calls).toEqual([["[chat] the server could not be told to stop an answer"]]);
    expect(page).toEqual(NOT_STOPPED);
    fetchStub.mockClear();
    expect(await stop(null, ["m-2"])).toBe(0);
  });
});

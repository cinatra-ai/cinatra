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

async function stop(...args: Parameters<typeof stopAnswers>): Promise<number> {
  expect(stopAnswers, "the request exists").toBeTypeOf("function");
  stopAnswers(...args);
  await vi.advanceTimersByTimeAsync(60_000);
  return fetchStub.mock.calls.length;
}

describe("the request behind Stop", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", fetchStub);
    fetchStub.mockClear();
    replies.length = 0;
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("names each answer by its message, and outlives the page", async () => {
    expect(await stop("t 1", ["m-2", "m-3"])).toBe(2);
    const [url, init] = fetchStub.mock.calls[0];
    expect(url).toBe("/api/assistants/threads/t%201/stop");
    expect(init).toMatchObject({ method: "POST", credentials: "include", keepalive: true });
    expect(fetchStub.mock.calls.map(([, { body }]) => JSON.parse(String(body)))).toEqual([{ answer: "m-2" }, { answer: "m-3" }]);
  });

  it("signs the request of a window on a public site, each time anew and without the cookie", async () => {
    let token = 0;
    replies.push(503, 204);
    await stop("t-1", ["m-2"], { authHeaders: () => ({ "X-Proof": `p${(token += 1)}` }), credentialsMode: "omit" });
    expect(fetchStub.mock.calls.map(([, init]) => [init.credentials, (init.headers as Record<string, string>)["X-Proof"]]))
      .toEqual([["omit", "p1"], ["omit", "p2"]]);
  });

  it("asks again after a failure, but not after a clear no", async () => {
    replies.push("no connection", 503, 204);
    expect(await stop("t-1", ["m-2"])).toBe(3);
    for (const no of [400, 401, 404]) {
      fetchStub.mockClear();
      replies.push(no);
      expect(await stop("t-1", ["m-2"]), String(no)).toBe(1);
    }
  });

  it("asks again when a try gets no reply", async () => {
    replies.push("no reply", 204);
    expect(await stop("t-1", ["m-2"])).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchStub).toHaveBeenCalledTimes(2);
  });

  it("gives up at last, and stops nothing without a conversation", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    replies.push(...Array<number>(40).fill(503));
    expect(await stop("t-1", ["m-2"])).toBe(30);
    expect(said).toHaveBeenCalledOnce();
    fetchStub.mockClear();
    expect(await stop(null, ["m-2"])).toBe(0);
  });
});

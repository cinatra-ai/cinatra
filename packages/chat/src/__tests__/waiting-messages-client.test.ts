// cinatra#7966: the requests for the messages that wait. That the real addresses take them
// is asked in `src/app/api/assistants/threads/[threadId]/waiting/__tests__/routes.test.ts`.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Loaded here, so a missing module is a failed test and not a file that does not load.
const client = (await import("../waiting-messages-client").catch(() => ({}))) as typeof import("../waiting-messages-client");

type Reply = [status: number, body?: unknown] | "no connection" | "no reply";
const replies: Reply[] = [];
const fetchStub = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async (_url, { signal }) => {
  const reply = replies.shift() ?? [204];
  if (reply === "no reply") await new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason)));
  if (typeof reply === "string") throw new TypeError("Failed to fetch");
  return new Response(reply[1] === undefined ? null : JSON.stringify(reply[1]), { status: reply[0] });
});
const calls = () => fetchStub.mock.calls.map(([url, init]) => ({ url, ...init, body: init.body && JSON.parse(String(init.body)) }));

async function ends<T>(work: Promise<T>): Promise<T> {
  await vi.advanceTimersByTimeAsync(50_000);
  return work;
}
const waiting = (id: string, over = {}) => ({
  message: { id, content: id }, askedByUserId: "u-1", assistant: null, beingEdited: false, refused: false, next: false, ...over,
});

describe("the requests for the messages that wait", () => {
  beforeEach(() => {
    expect(client.readWaitingMessages, "the requests exist").toBeTypeOf("function");
    vi.useFakeTimers();
    vi.stubGlobal("fetch", fetchStub);
    // The real one does not follow the clock of the test.
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const limit = new AbortController();
      setTimeout(() => limit.abort(new DOMException("too late", "TimeoutError")), ms);
      return limit.signal;
    });
    fetchStub.mockClear();
    replies.length = 0;
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("send only what the server knows of a message", async () => {
    replies.push([202, { result: "added" }]);
    const attachments = [{ artifactId: "f-1" }] as never;
    const message = { id: "m-1", content: "Hello", attachments, role: "user", mentions: [], liveStatus: "x" };
    expect(await ends(client.addWaitingMessage("t 1", { message, behind: "a-1", assistant: "writer" }))).toBe("done");
    expect(calls()).toMatchObject([{ url: "/api/assistants/threads/t%201/waiting", method: "POST" }]);
    expect(calls()[0].body).toEqual({ message: { id: "m-1", content: "Hello", attachments }, behind: "a-1", assistant: "writer" });
  });

  it("outlive the page when they are short, and not when they carry a text", async () => {
    replies.push([202]);
    await ends(client.addWaitingMessage("t-1", { message: { id: "m-1", content: "Hello" }, behind: null }));
    await ends(client.changeWaitingMessage("t-1", "m-1", "p", { text: "Other" }));
    for (const change of [{ editing: "leave" as const }, "delete" as const, { sendNow: { answer: null } }]) {
      await ends(client.changeWaitingMessage("t-1", "m-1", "p", change));
    }
    expect(calls().map(({ keepalive }) => Boolean(keepalive))).toEqual([false, false, true, true, true]);
  });

  it("are signed with the cookie, or with the keys of a window: each time anew and without the cookie", async () => {
    let key = 0;
    const transport = { authHeaders: () => ({ "X-Proof": `p${(key += 1)}` }), credentialsMode: "omit" as const };
    replies.push([503], [204], [200, { hold: null, messages: [] }], [204]);
    await ends(client.changeWaitingMessage("t-1", "m-1", "p", "delete", transport));
    await ends(client.readWaitingMessages("t-1", transport));
    await ends(client.changeWaitingMessage("t-1", "m-1", "p", "delete"));
    expect(calls().map(({ credentials, headers }) => [credentials, (headers as Record<string, string>)["X-Proof"]]))
      .toEqual([["omit", "p1"], ["omit", "p2"], ["omit", "p3"], ["include", undefined]]);
  });

  it("are sent three times when nobody replies, and once after a clear reply", async () => {
    const remove = () => ends(client.changeWaitingMessage("t-1", "m-1", "p", "delete"));
    for (const [first, said, times] of [
      ["no connection", "done", 2], ["no reply", "done", 2], [[503], "done", 2], [[401], "done", 2], [[200], "done", 2],
      [[404], "gone", 1], [[400], "failed", 1], [[409, { code: "already-sent" }], "already-sent", 1],
      [[409, { code: "a-new-one" }], "failed", 1], [[409], "failed", 1],
    ] as [Reply, string, number][]) {
      fetchStub.mockClear();
      replies.push(first);
      expect([await remove(), fetchStub.mock.calls.length], JSON.stringify(first)).toEqual([said, times]);
      replies.length = 0;
    }
    for (const reply of [[503], "no reply"] as Reply[]) {
      replies.push(reply, reply, reply);
      expect(await remove()).toBe("failed");
    }
  });

  it("read what waits, and say when they could not", async () => {
    const all = { hold: "card", messages: [waiting("m-1"), waiting("m-2", { refused: true })] };
    replies.push([200, all], [200, { hold: null }], [500, { hold: null, messages: [] }], [401], "no connection", "no reply");
    expect(await client.readWaitingMessages("t-1")).toEqual(all);
    for (let left = 5; left > 0; left -= 1) expect(await ends(client.readWaitingMessages("t-1"))).toBeNull();
    expect(replies).toEqual([]);
    expect(new Set(calls().map(({ cache }) => cache))).toEqual(new Set(["no-store"]));
  });

  it("find nothing in a conversation that is not there, or in which the person cannot write", async () => {
    replies.push([404, { error: "Not found" }]);
    expect(await client.readWaitingMessages("t-1")).toEqual({ hold: null, messages: [] });
  });

  it("do not say that refused messages wait for a card", async () => {
    replies.push([200, { hold: "card", messages: [waiting("m-1", { refused: true })] }]);
    expect(await client.readWaitingMessages("t-1")).toMatchObject({ hold: null, messages: [{ refused: true }] });
  });
});

describe("the files of the page for the messages that wait", () => {
  const folder = path.resolve(__dirname, "..");
  const files = readdirSync(folder).filter((file) => /waiting-messages.*\.tsx?$/.test(file)).sort();
  const names = (text: string) =>
    text.replaceAll(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "").split("\n")
      .filter((line) => /isBuiltin|-assistant\b|\b(handle|assistant)\s*[!=]==?\s*["'`]|["'`]@?cinatra["'`]/i.test(line));

  it("name no assistant and do not ask which one answers", () => {
    expect(files).toEqual(["use-waiting-messages.ts", "waiting-messages-client.ts"]);
    expect(files.flatMap((file) => names(readFileSync(path.join(folder, file), "utf8")))).toEqual([]);
    for (const line of ["if (a.isBuiltin) x();", 'import "@example/helper-assistant";', 'if (one.assistant === "helper") y();', 'const own = "cinatra";']) {
      expect(names(line), line).toHaveLength(1);
    }
  });
});

// @vitest-environment jsdom
/** cinatra#7966: what waits in a conversation, on one page, on two, and with a bad line. */
import { act, cleanup, renderHook } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { useWaitingMessages as Hook } from "../use-waiting-messages";

// Loaded here and by a name, so a missing module is a failed test and not a file that does
// not load.
const HOOK = "../use-waiting-messages";
const { useWaitingMessages } = (await import(/* @vite-ignore */ HOOK).catch(() => ({}))) as { useWaitingMessages: typeof Hook };

type Stored = { id: string; content: string; page?: string; refused?: boolean };
/** A small server with the rules of the real one, as far as a page can see them. */
const server = {
  messages: [] as Stored[],
  hold: null as string | null,
  sent: [] as string[],
  seen: [] as string[],
  /** What happens to the next requests: `lost`: done, but the reply does not come. */
  line: [] as ("lost" | "down")[],
  slow: null as Promise<void> | null,
  /** It cannot be reached at all. */
  down: false,
};
const json = (status: number, body: unknown) => Response.json(body, { status });
const refuse = (code: string) => json(409, { code });

function handle(method: string, address: string, body: Record<string, unknown>): Response {
  const url = new URL(address, "https://app.test");
  const [threadId, , id, send] = url.pathname.split("/").slice(4);
  if (threadId !== "t-1") return json(200, { hold: null, messages: [] });
  if (method === "GET") {
    return json(200, {
      hold: server.hold,
      messages: server.messages.map(({ id, content, page, refused }) => ({
        message: { id, content }, askedByUserId: "u-1", assistant: null, beingEdited: Boolean(page), refused: Boolean(refused), next: false,
      })),
    });
  }
  if (!id) {
    const { id: added, content } = body.message as Stored;
    const there = [...server.sent, ...server.messages.map((message) => message.id)].includes(added);
    if (!there) server.messages.push({ id: added, content });
    return json(202, { result: "added" });
  }
  const at = server.messages.findIndex((message) => message.id === id);
  const message = server.messages[at];
  if (!message) return server.sent.includes(id) ? refuse("already-sent") : json(404, {});
  const page = method === "DELETE" ? url.searchParams.get("page") : body.page;
  if (message.page && (send || message.page !== page)) return refuse("being-edited");
  if (method === "DELETE") server.messages.splice(at, 1);
  else if (send) leave(id);
  else if (body.editing === "begin") message.page = String(page);
  else if (body.editing === "leave") message.page = undefined;
  else if (message.page !== page && message.content !== body.text) return refuse("edit-lost");
  else if (typeof body.text === "string") Object.assign(message, { content: body.text, page: undefined });
  return new Response(null, { status: 204 });
}
/** The server sends it: it does not wait any more. */
function leave(id: string) {
  server.messages = server.messages.filter((message) => message.id !== id);
  server.sent.push(id);
}

const signatures = new Set<unknown>();
const fetchStub = vi.fn(async (address: string, init: RequestInit = {}) => {
  signatures.add([init.credentials, (init.headers as Record<string, string>)["X-Proof"]].join());
  const body = init.body ? JSON.parse(String(init.body)) : {};
  const what = init.method ? `${init.method} ${body.editing ?? body.text ?? body.message?.id ?? ""}`.trim() : "read";
  server.seen.push(what);
  if (server.down) throw new TypeError("Failed to fetch");
  const luck = what === "read" ? undefined : server.line.shift();
  if (luck === "down") throw new TypeError("Failed to fetch");
  const reply = handle(init.method ?? "GET", address, body);
  if (what === "read") await server.slow;
  if (luck === "lost") throw new TypeError("Failed to fetch");
  return reply;
});

const onSent = vi.fn<() => Promise<void> | void>();
type Input = Omit<Parameters<typeof useWaitingMessages>[0], "onSent">;
async function open(over: Partial<Input> = {}) {
  expect(useWaitingMessages, "the hook exists").toBeTypeOf("function");
  const page = renderHook((input: Input) => useWaitingMessages({ ...input, onSent }), {
    initialProps: { threadId: "t-1", answering: false, ...over }, wrapper: StrictMode,
  });
  await pass(0);
  const shows = () => page.result.current.messages.map(({ message }) => message.content);
  /** Do something, with the time that it needs. */
  const does = async <T,>(work: (actions: NonNullable<typeof page.result.current.actions>) => Promise<T>): Promise<T> => {
    const done = work(page.result.current.actions!);
    await pass(2_500);
    return done;
  };
  return { ...page, shows, does };
}
const pass = (time: number) => act(() => vi.advanceTimersByTimeAsync(time));
const add = (id: string, content = id) => ({ message: { id, content }, behind: "a-1" });
const looks = () => server.seen.filter((what) => what === "read").length;

describe("what waits in a conversation", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", fetchStub);
    Object.assign(server, { messages: [], hold: null, sent: [], seen: [], line: [], slow: null, down: false });
    onSent.mockReset();
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("is there when the page opens, with the reason why it waits", async () => {
    server.messages = [{ id: "one", content: "one" }, { id: "two", content: "two" }];
    server.hold = "stopped";
    const page = await open();
    expect(page.shows()).toEqual(["one", "two"]);
    expect(page.result.current.hold).toBe("stopped");
  });

  it("is asked for as long as an answer runs or something waits, and once more after that", async () => {
    const page = await open();
    await pass(30_000);
    const quiet = looks();
    await pass(30_000);
    expect(looks()).toBe(quiet);
    page.rerender({ threadId: "t-1", answering: true });
    await pass(9_000);
    expect(looks()).toBe(quiet + 3);
    page.rerender({ threadId: "t-1", answering: false });
    server.messages = [{ id: "one", content: "one" }];
    await pass(9_000);
    expect(page.shows()).toEqual(["one"]);
    expect(looks()).toBe(quiet + 6);
  });

  it("shows a message as soon as the server has it, in the order in which it was written", async () => {
    const page = await open({ answering: true });
    server.line = ["down"]; // the first one needs a second try
    expect(await page.does((actions) => Promise.all([actions.add(add("one")), actions.add(add("two"))]))).toEqual(["done", "done"]);
    expect(page.shows()).toEqual(["one", "two"]);
    expect(server.seen.filter((what) => what.startsWith("POST"))).toEqual(["POST one", "POST one", "POST two"]);
  });

  it("does not have a message that the server did not get, and has one whose reply was lost", async () => {
    const page = await open();
    server.line = ["down", "down", "down"];
    expect(await page.does((actions) => actions.add(add("one")))).toBe("failed");
    expect(page.shows()).toEqual([]);
    server.line = ["lost", "down", "down"];
    expect(await page.does((actions) => actions.add(add("one")))).toBe("done");
    expect(page.shows()).toEqual(["one"]);
  });

  it("is the same in two tabs", async () => {
    const [here, there] = [await open({ answering: true }), await open({ answering: true })];
    await here.does((actions) => actions.add(add("one")));
    await here.does((actions) => actions.add(add("two")));
    await pass(3_000);
    expect(there.shows()).toEqual(["one", "two"]);
    await there.does((actions) => actions.remove("one"));
    await pass(3_000);
    expect(here.shows()).toEqual(["two"]);
  });

  it("says when one was sent, and keeps it until the page has read the conversation", async () => {
    server.messages = [{ id: "one", content: "one" }, { id: "two", content: "two" }];
    const page = await open();
    let read = () => {};
    onSent.mockReturnValueOnce(new Promise<void>((resolve) => { read = resolve; }));
    leave("one");
    await pass(3_000);
    expect(onSent).toHaveBeenCalledOnce();
    expect(page.shows()).toEqual(["one", "two"]);
    read();
    await pass(0);
    expect(page.shows()).toEqual(["two"]);
    await pass(9_000);
    expect(onSent).toHaveBeenCalledOnce();
  });

  it("keeps it also when the page needs longer than the time between two looks, and tells the page of the next one", async () => {
    server.messages = ["one", "two", "three"].map((id) => ({ id, content: id }));
    const page = await open();
    const read: (() => void)[] = [];
    onSent.mockImplementation(() => new Promise<void>((resolve) => { read.push(resolve); }));
    leave("one");
    await pass(9_000);
    expect(onSent).toHaveBeenCalledOnce();
    expect(page.shows()).toEqual(["one", "two", "three"]);
    // The page may have read the conversation before this one was sent.
    leave("two");
    await pass(3_000);
    expect(onSent, "one read after the other").toHaveBeenCalledOnce();
    read[0]();
    await pass(0);
    expect(page.shows()).toEqual(["one", "two", "three"]);
    read[1]();
    await pass(0);
    expect(page.shows()).toEqual(["three"]);
    expect(onSent).toHaveBeenCalledTimes(2);
  });

  it("keeps it when the page could not read the conversation, and says so again", async () => {
    server.messages = [{ id: "one", content: "one" }];
    const page = await open();
    onSent.mockRejectedValueOnce(new Error("no connection"));
    leave("one");
    await pass(3_000);
    expect(page.shows()).toEqual(["one"]);
    await pass(3_000);
    expect(page.shows()).toEqual([]);
    expect(onSent).toHaveBeenCalledTimes(2);
  });

  it("is asked for until the first reply comes, also when nothing runs", async () => {
    server.messages = [{ id: "one", content: "one" }];
    server.down = true;
    const page = await open();
    await pass(30_000);
    expect(page.shows()).toEqual([]);
    server.down = false;
    await pass(3_000);
    expect(page.shows()).toEqual(["one"]);
  });

  it.each([[window, "focus"], [document, "visibilitychange"]] as const)("is asked for when the person comes back to a page on which nothing happened", async (where, event) => {
    const page = await open();
    await pass(9_000);
    server.messages = [{ id: "one", content: "one" }];
    await pass(9_000);
    expect(page.shows()).toEqual([]);
    const seen = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    where.dispatchEvent(new Event(event));
    await pass(0);
    expect(page.shows()).toEqual([]);
    seen.mockReturnValue("visible");
    where.dispatchEvent(new Event(event));
    await pass(0);
    expect(page.shows()).toEqual(["one"]);
    seen.mockRestore();
  });

  it("says so also for a message that was sent before the page ever saw it wait", async () => {
    const page = await open();
    server.sent = ["one"];
    expect(await page.does((actions) => actions.add(add("one")))).toBe("done");
    expect(onSent).toHaveBeenCalledOnce();
  });

  it("sends one now, and deletes one without a word to the conversation", async () => {
    server.messages = [{ id: "one", content: "one" }, { id: "two", content: "two" }];
    const page = await open();
    expect(await page.does((actions) => actions.remove("one"))).toBe("done");
    expect(page.shows()).toEqual(["two"]);
    expect(onSent).not.toHaveBeenCalled();
    expect(await page.does((actions) => actions.sendNow("two", "a-1"))).toBe("done");
    expect(page.shows()).toEqual([]);
    expect(onSent).toHaveBeenCalledOnce();
  });

  it("is deleted also when the first reply was lost", async () => {
    server.messages = [{ id: "one", content: "one" }];
    const page = await open();
    server.line = ["lost"];
    expect(await page.does((actions) => actions.remove("one"))).toBe("done");
    expect(onSent).not.toHaveBeenCalled();
  });

  it("does not go back to what was read before an action", async () => {
    server.messages = [{ id: "one", content: "one" }];
    const page = await open();
    let old = () => {};
    server.slow = new Promise<void>((resolve) => { old = resolve; });
    await pass(3_000); // this look has seen "one", and its reply takes long
    server.slow = null;
    await page.does((actions) => actions.remove("one"));
    old();
    await pass(0);
    expect(page.shows()).toEqual([]);
  });

  it("does not take an old look for the news, also when it replies directly after the action", async () => {
    server.messages = [{ id: "one", content: "one" }];
    const page = await open();
    const replies: (() => void)[] = [];
    const slow = () => { server.slow = new Promise<void>((resolve) => { replies.push(resolve); }); };
    slow();
    await pass(3_000); // this look has seen "one"
    slow();
    const removed = page.result.current.actions!.remove("one"); // and the look after this one has not
    await pass(0);
    replies[0]();
    await pass(0);
    replies[1]();
    await pass(0);
    expect(await removed).toBe("done");
    expect(page.shows()).toEqual([]);
    expect(onSent, "nobody sent it").not.toHaveBeenCalled();
  });

  it("shows the newest list when the page has read the conversation, and stores the next message meanwhile", async () => {
    server.messages = [{ id: "one", content: "one" }, { id: "two", content: "two" }];
    const page = await open();
    let read = () => {};
    onSent.mockReturnValueOnce(new Promise<void>((resolve) => { read = resolve; }));
    leave("one");
    await pass(3_000);
    const { actions } = page.result.current;
    const said = Promise.all([actions!.remove("two"), actions!.add(add("three")), actions!.add(add("four"))]);
    await pass(0);
    expect(server.messages.map(({ id }) => id)).toEqual(["three", "four"]);
    expect(page.shows()).toEqual(["one", "two"]);
    read();
    await pass(0);
    expect(await said).toEqual(["done", "done", "done"]);
    expect(page.shows()).toEqual(["three", "four"]);
    expect(onSent).toHaveBeenCalledOnce();
  });

  it("is deleted also by the page that changes it, and is not held any more", async () => {
    server.messages = [{ id: "one", content: "one" }];
    const page = await open();
    // A second click holds it only once.
    await page.does((actions) => Promise.all([actions.beginEdit("one"), actions.beginEdit("one")]));
    await pass(30_000);
    expect(server.seen.filter((what) => what === "PATCH renew")).toHaveLength(1);
    expect(await page.does((actions) => actions.remove("one"))).toBe("done");
    server.seen = [];
    await pass(60_000);
    expect(server.seen).not.toContain("PATCH renew");
  });

  it("holds a change as long as the page is open, and until it is saved or left", async () => {
    server.messages = [{ id: "one", content: "one" }];
    const page = await open();
    const renewals = () => server.seen.filter((what) => what === "PATCH renew").length;
    expect(await page.does((actions) => actions.beginEdit("one"))).toBe("done");
    await pass(90_000);
    expect(renewals()).toBe(3);
    expect(await page.does((actions) => actions.saveEdit("one", "other"))).toBe("done");
    expect(page.shows()).toEqual(["other"]);
    await page.does((actions) => actions.beginEdit("one"));
    await page.does((actions) => actions.leaveEdit("one"));
    expect(page.result.current.messages[0].beingEdited).toBe(false);
    await pass(90_000);
    expect(renewals()).toBe(3);
  });

  it.each([[["lost"]], [["lost", "down", "down"]]] as const)("is saved also when the replies were lost: %s", async (line) => {
    server.messages = [{ id: "one", content: "one" }];
    const page = await open();
    await page.does((actions) => actions.beginEdit("one"));
    server.line = [...line];
    expect(await page.does((actions) => actions.saveEdit("one", "other"))).toBe("done");
  });

  it("is not saved when no request came through, also when its text is the old one", async () => {
    server.messages = [{ id: "one", content: "one" }];
    const page = await open();
    await page.does((actions) => actions.beginEdit("one"));
    server.line = ["down", "down", "down"];
    expect(await page.does((actions) => actions.saveEdit("one", "one"))).toBe("failed");
  });

  it("cannot be saved by a page that slept while another one changed it", async () => {
    server.messages = [{ id: "one", content: "one" }];
    const [here, there] = [await open(), await open()];
    await here.does((actions) => actions.beginEdit("one"));
    expect(await there.does((actions) => actions.beginEdit("one"))).toBe("being-edited");
    server.messages[0].page = undefined; // the time of the first page is over
    await there.does((actions) => actions.beginEdit("one"));
    await there.does((actions) => actions.saveEdit("one", "theirs"));
    expect(await here.does((actions) => actions.saveEdit("one", "mine"))).toBe("edit-lost");
    expect(here.shows()).toEqual(["theirs"]);
    // It does not hold the message any more either.
    server.seen = [];
    await pass(90_000);
    expect(server.seen.filter((what) => what === "PATCH renew").length).toBeLessThanOrEqual(1);
  });

  it("is not held by a page that went away before it heard that it may change it", async () => {
    server.messages = [{ id: "one", content: "one" }];
    const page = await open();
    server.line = ["down"]; // the second try gets through, a second later
    const begun = page.result.current.actions!.beginEdit("one");
    page.unmount();
    await pass(2_000);
    expect(await begun).toBe("done");
    expect(server.messages[0].page).toBeUndefined();
    await pass(60_000);
    expect(server.seen).not.toContain("PATCH renew");
  });

  it("goes on holding a change when a renewal gets no reply", async () => {
    server.messages = [{ id: "one", content: "one" }];
    const page = await open();
    await page.does((actions) => actions.beginEdit("one"));
    server.line = ["down", "down", "down"];
    await pass(60_000);
    expect(server.seen.filter((what) => what === "PATCH renew").length).toBeGreaterThan(3);
  });

  it("belongs to one conversation: another one shows its own, and an open change is left", async () => {
    server.messages = [{ id: "one", content: "one" }];
    const page = await open();
    await page.does((actions) => actions.beginEdit("one"));
    page.rerender({ threadId: "t-2", answering: false });
    expect(page.shows()).toEqual([]);
    await pass(3_000);
    expect(page.shows()).toEqual([]);
    expect(server.messages[0].page).toBeUndefined();
    expect(onSent).not.toHaveBeenCalled();
  });

  it("is asked for with the keys of the window from the first look on, and never with the cookie", async () => {
    server.messages = [{ id: "one", content: "one" }];
    signatures.clear();
    const page = await open({ transport: { authHeaders: () => ({ "X-Proof": "window" }), credentialsMode: "omit" } });
    await page.does((actions) => actions.add(add("two")));
    await page.does((actions) => actions.beginEdit("one"));
    page.unmount(); // leaves the change
    await pass(0);
    expect([server.seen.at(-1), [...signatures]]).toEqual(["PATCH leave", ["omit,window"]]);
  });

  it("is nothing without a conversation, and after the page was closed", async () => {
    const start = await open({ threadId: null, answering: true });
    await pass(9_000);
    expect(start.result.current).toEqual({ hold: null, messages: [], actions: null });
    expect(server.seen).toEqual([]);
    const page = await open({ answering: true });
    page.unmount();
    const closed = looks();
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("visibilitychange"));
    await pass(30_000);
    expect(looks()).toBe(closed);
  });

  it("does not wake a page that was closed while it looked", async () => {
    server.messages = [{ id: "one", content: "one" }];
    const page = await open();
    leave("one");
    let late = () => {};
    server.slow = new Promise<void>((resolve) => { late = resolve; });
    await pass(3_000);
    page.unmount();
    late();
    await pass(0);
    expect(onSent).not.toHaveBeenCalled();
  });
});

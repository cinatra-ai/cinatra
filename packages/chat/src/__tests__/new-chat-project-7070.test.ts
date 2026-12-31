/**
 * The project of a new chat, over the events before and after the chat is stored
 * (cinatra#7070): named again by the next request, or named no more. The repeat
 * that a turn makes by itself after a network failure is not in here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Client = typeof import("../ag-ui-chat-client");
type Sent = { road: "turn" | "save"; threadId: string; projectId?: string };
type Answer = Response | Error | Promise<Response>;

let client: Client;
let sent: Sent[];
let answers: { turn: Answer[]; save: Answer[] };

const stream = (...events: object[]) =>
  new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
const finished = () => stream(
  { type: "RUN_STARTED", threadId: "oak", runId: "r", timestamp: 1 },
  { type: "RUN_FINISHED", threadId: "oak", runId: "r", timestamp: 2 },
);
const status = (code: number) => new Response("{}", { status: code });
const redirected = () => Object.defineProperty(new Response("<html>"), "redirected", { value: true });

/** One turn; how it ends for the person is not under test. */
const turn = async (threadId = "oak", signal = new AbortController().signal) => {
  await client.streamAssistantTurn({ threadId, messages: [], signal, onState: () => {} }).catch(() => {});
};
const save = async (threadId = "oak", attempts = 1, timeoutMs?: number) => {
  await client.saveChatThreadInOrder({ id: threadId, messages: [] }, { attempts, timeoutMs }).catch(() => {});
};
/** What the next turn and the next save of the chat name. */
async function next(threadId = "oak") {
  const from = sent.length;
  answers = { turn: [status(500)], save: [status(500)] };
  await turn(threadId);
  await save(threadId);
  return sent.slice(from).map(({ projectId }) => projectId);
}
const kept = ["grove", "grove"];
const cleared = [undefined, undefined];

beforeEach(async () => {
  vi.resetModules();
  client = await import("../ag-ui-chat-client");
  sent = [];
  answers = { turn: [], save: [] };
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method !== "POST") return status(404);
    const road = url === "/api/assistants/chat" ? "turn" : "save";
    const body = JSON.parse(String(init.body));
    sent.push({ road, threadId: body.threadId ?? body.id, projectId: body.projectId });
    const answer = answers[road].shift() ?? (road === "turn" ? finished() : status(200));
    if (answer instanceof Error) throw answer;
    return Promise.race([
      answer,
      new Promise<Response>((_, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted")))),
    ]);
  }));
  expect(client.openNewChatInProject).toBeTypeOf("function");
  client.openNewChatInProject("oak", "grove");
});
afterEach(() => vi.unstubAllGlobals());

describe("a chat that is stored: the project is named no more", () => {
  it("the first turn stores it while every save fails", async () => {
    answers.save = [status(503), status(404), status(404)];
    await Promise.all([save(), turn()]);
    expect(sent.map(({ projectId }) => projectId)).toEqual(kept);
    await save("oak", 2);
    expect(sent.slice(2).map(({ projectId }) => projectId)).toEqual(cleared);
    expect(await next()).toEqual(cleared);
  });

  it("the first save stores it while the turn is refused", async () => {
    answers.turn = [status(500)];
    await turn();
    await save();
    expect(await next()).toEqual(cleared);
  });

  it("the turn stores it and then ends with an error", async () => {
    answers.turn = [stream({ type: "RUN_ERROR", threadId: "oak", runId: "r", message: "no", timestamp: 1 })];
    await turn();
    expect(await next()).toEqual(cleared);
  });

  it("the turn stores it and its stream breaks off", async () => {
    answers.turn = [new Response(new ReadableStream({ start: (controller) => controller.error(new Error("cut")) }))];
    await turn();
    expect(await next()).toEqual(cleared);
  });

  it("the turn stores it and the person stops the answer", async () => {
    const stop = new AbortController();
    answers.turn = [new Response(new ReadableStream({
      start: (controller) => stop.signal.addEventListener("abort", () => controller.error(new Error("stopped"))),
    }))];
    const answer = turn("oak", stop.signal);
    await new Promise((resolve) => setTimeout(resolve, 0));
    stop.abort();
    await answer;
    expect(await next()).toEqual(cleared);
  });

  it("a save that is refused after that is not repeated with the project", async () => {
    await turn();
    answers.save = [status(404), status(404)];
    await save("oak", 2);
    expect(sent.slice(1).map(({ projectId }) => projectId)).toEqual(cleared);
    expect(await next()).toEqual(cleared);
  });

  it("the turn stores it while a save is on its way: the repeat of that save names none", async () => {
    let refuse!: (answer: Response) => void;
    answers.save = [new Promise((resolve) => { refuse = resolve; }), status(200)];
    const pending = save("oak", 2);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    await turn();
    refuse(status(404));
    await pending;
    expect(sent).toEqual([
      { road: "save", threadId: "oak", projectId: "grove" },
      { road: "turn", threadId: "oak", projectId: "grove" },
      { road: "save", threadId: "oak", projectId: undefined },
    ]);
  });
});

describe("a chat that is not known to be stored: the project is still named", () => {
  it.each([400, 401, 403, 404, 500, 502])("the turn is refused with %s", async (code) => {
    answers.turn = [status(code)];
    await turn();
    expect(await next()).toEqual(kept);
  });

  it.each([400, 401, 403, 404, 409, 500, 503])("the save is refused with %s", async (code) => {
    answers.save = [status(code)];
    await save();
    expect(await next()).toEqual(kept);
  });

  it("the network fails on both", async () => {
    answers = { turn: [new Error("offline")], save: [new Error("offline")] };
    await Promise.all([save(), turn()]);
    expect(await next()).toEqual(kept);
  });

  it("the person stops the turn before it is answered, and the save runs out of time", async () => {
    const stop = new AbortController();
    answers = { turn: [new Promise(() => {})], save: [new Promise(() => {})] };
    const both = Promise.all([save("oak", 1, 5), turn("oak", stop.signal)]);
    stop.abort();
    await both;
    expect(await next()).toEqual(kept);
  });

  it("the session ended and the request was sent on to the sign-in page", async () => {
    answers = { turn: [redirected()], save: [redirected()] };
    await Promise.all([save(), turn()]);
    expect(await next()).toEqual(kept);
  });

  it("a second message is sent before the first is answered", async () => {
    let store!: (answer: Response) => void;
    answers.turn = [new Promise((resolve) => { store = resolve; }), status(500)];
    const first = turn();
    await turn();
    expect(sent.map(({ projectId }) => projectId)).toEqual(kept);
    store(finished());
    await first;
    expect(await next()).toEqual(cleared);
  });
});

it("another chat names none, and storing it does not touch this one", async () => {
  await turn("elm");
  await save("elm");
  expect(sent.map(({ projectId }) => projectId)).toEqual(cleared);
  expect(await next("oak")).toEqual(kept);
});

it("a reloaded page names none", async () => {
  vi.resetModules();
  client = await import("../ag-ui-chat-client");
  expect(await next()).toEqual(cleared);
});

/**
 * A new chat opened in a project (cinatra#7070): only its saves name the project,
 * and its turns wait until one of them is accepted. One case for each way a save
 * can end.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Client = typeof import("../ag-ui-chat-client");
type Sent = { road: "turn" | "save"; threadId: string; projectId?: string };

let client: Client;
let sent: Sent[];
let answers: Array<Response | Error | Promise<Response>>;

const status = (code: number) => new Response("{}", { status: code });
const redirected = () => Object.defineProperty(new Response("<html>"), "redirected", { value: true });
const never = () => new Promise<Response>(() => {});
const finished = () => new Response(
  [
    { type: "RUN_STARTED", threadId: "oak", runId: "r", timestamp: 1 },
    { type: "RUN_FINISHED", threadId: "oak", runId: "r", timestamp: 2 },
  ].map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
);

/** One turn, by what the person sees of it: "answered", or the text of its failure. */
const turn = (threadId = "oak", signal = new AbortController().signal, isPromptGone?: () => boolean) =>
  client.streamAssistantTurn({ threadId, messages: [], signal, isPromptGone, onState: () => {} })
    .then(() => "answered", (error: Error) => (error.name === "AbortError" ? "stopped" : error.message));
const save = (threadId = "oak", options?: { attempts?: number; timeoutMs?: number }) =>
  client.saveChatThreadInOrder({ id: threadId, messages: [] }, options).catch(() => {});
const roads = () => sent.map(({ road, projectId }) => (projectId ? `${road} in ${projectId}` : road));

beforeEach(async () => {
  vi.resetModules();
  client = await import("../ag-ui-chat-client");
  sent = [];
  answers = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method !== "POST") return status(404);
    const road = url === "/api/assistants/chat" ? "turn" : "save";
    init.signal?.throwIfAborted(); // as the browser does
    const body = JSON.parse(String(init.body));
    sent.push({ road, threadId: body.threadId ?? body.id, projectId: body.projectId });
    if (road === "turn") return finished();
    const answer = answers.shift() ?? status(200);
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

describe("a save is accepted", () => {
  it("the turn is sent after it, and no later request names the project", async () => {
    let accept!: (answer: Response) => void;
    answers = [new Promise((resolve) => { accept = resolve; })];
    const both = Promise.all([save(), turn()]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(roads()).toEqual(["save in grove"]);
    accept(status(200));
    expect((await both)[1]).toBe("answered");
    await save();
    expect(await turn()).toBe("answered");
    expect(roads()).toEqual(["save in grove", "turn", "save", "turn"]);
  });

  it("a second message before that waits too", async () => {
    let accept!: (answer: Response) => void;
    answers = [new Promise((resolve) => { accept = resolve; })];
    const all = Promise.all([save(), turn(), save(), turn()]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(roads()).toEqual(["save in grove"]);
    accept(status(200));
    expect(await all).toEqual([undefined, "answered", undefined, "answered"]);
    expect(roads().sort()).toEqual(["save", "save in grove", "turn", "turn"]);
  });

  it("the turn does not wait for a save behind the accepted one", async () => {
    let end!: (answer: Response) => void;
    answers = [status(200), new Promise((resolve) => { end = resolve; })];
    const saves = [save(), save()];
    expect(await turn()).toBe("answered");
    end(status(200));
    await Promise.all(saves);
  });

  it("the first save fails and the one behind it is accepted", async () => {
    answers = [status(503), status(200)];
    const all = await Promise.all([save(), save(), turn()]);
    expect(all[2]).toBe("answered");
    expect(roads()).toEqual(["save in grove", "save in grove", "turn"]);
  });

  it("the repeat of a refused save is accepted: the turn is sent after the repeat", async () => {
    answers = [status(503), status(200)];
    const both = await Promise.all([save("oak", { attempts: 2 }), turn()]);
    expect(both[1]).toBe("answered");
    expect(roads()).toEqual(["save in grove", "save in grove", "turn"]);
  });

  it("a later save that fails does not stop the turns", async () => {
    await save();
    answers = [status(503)];
    const both = await Promise.all([save(), turn()]);
    expect(both[1]).toBe("answered");
    expect(roads().filter((road) => road.includes("grove"))).toEqual(["save in grove"]);
  });
});

describe("no save is accepted: the turn is not sent and fails as a refused turn does", () => {
  it.each<[string, () => Response | Error | Promise<Response>]>([
    ...[400, 401, 403, 404, 409, 500, 503].map((code): [string, () => Response] => [`refused with ${code}`, () => status(code)]),
    ["the network fails", () => new TypeError("Failed to fetch")],
    ["no answer within the time limit of a save", never],
    ["sent on to the sign-in page", redirected],
  ])("%s; the next message saves the chat again, in the project, and is answered", async (_name, answer) => {
    answers = [answer()];
    const both = await Promise.all([save("oak", { timeoutMs: 20 }), turn()]);
    expect(both[1]).toBe("Chat request failed.");
    expect(roads()).toEqual(["save in grove"]);
    const next = await Promise.all([save(), turn()]);
    expect(next[1]).toBe("answered");
    expect(roads().slice(1)).toEqual(["save in grove", "turn"]);
  });

  it("the save had failed before the turn began", async () => {
    answers = [status(503)];
    await save();
    expect(await turn()).toBe("Chat request failed.");
    expect(roads()).toEqual(["save in grove"]);
  });
});

describe("what happens to the message during the wait", () => {
  let end!: (answer: Response) => void;
  let saved: Promise<unknown>;
  beforeEach(() => {
    answers = [new Promise((resolve) => { end = resolve; })];
    saved = save();
  });

  it("stopped: the turn ends at once, while the save is still open, and is not sent", async () => {
    const stop = new AbortController();
    const answer = turn("oak", stop.signal);
    stop.abort();
    expect(await answer).toBe("stopped");
    expect(roads()).toEqual(["save in grove"]);
    end(status(200));
    await saved;
    expect(roads()).toEqual(["save in grove"]);
  });

  it.each([200, 503])("gone, and the save answers %s: the turn is not sent and shows no failure", async (code) => {
    let gone = false;
    const answer = turn("oak", undefined, () => gone);
    gone = true;
    end(status(code));
    expect(await answer).toBe("stopped");
    await saved;
    expect(roads()).toEqual(["save in grove"]);
  });

  it("still wanted: the turn is sent", async () => {
    const answer = turn("oak", undefined, () => false);
    end(status(200));
    expect(await answer).toBe("answered");
    await saved;
    expect(roads()).toEqual(["save in grove", "turn"]);
  });
});

it("a chat that was not opened in a project does not wait for its save, and names none", async () => {
  let end!: (answer: Response) => void;
  answers = [new Promise((resolve) => { end = resolve; })];
  const saved = save("elm");
  expect(await turn("elm")).toBe("answered");
  end(status(200));
  await saved;
  expect(roads().sort()).toEqual(["save", "turn"]);
});

it("a save that is sent on to the sign-in page fails for its caller, who tries it again", async () => {
  answers = [redirected(), redirected()];
  await expect(client.saveChatThreadInOrder({ id: "elm", messages: [] }, { attempts: 2 })).rejects.toThrow("after a redirect");
  expect(roads()).toEqual(["save", "save"]);
});

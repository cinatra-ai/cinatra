
// @vitest-environment jsdom
/**
 * Answers that arrive after the reader opened another conversation, on the
 * mounted page (cinatra#8212): none of them may reach that conversation.
 * After each test, every save and every turn is checked for messages of the
 * wrong conversation. What happens to the list of ONE conversation is
 * cinatra#8195.
 */
import React, { useEffect, useMemo } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";

vi.mock("next-themes", () => ({ useTheme: () => ({ resolvedTheme: "light" }) }));
vi.mock("@/lib/auth-client", () => ({
  authClient: { useSession: () => ({ data: null, isPending: false }) },
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/chat",
  useSearchParams: () => new URLSearchParams(),
}));
const resolveMessageRouting = vi.fn();
vi.mock("../actions", () => ({
  resolveMessageRouting: (...a: unknown[]) => resolveMessageRouting(...a),
  setAssistantPauseState: vi.fn(async () => undefined),
}));
vi.mock("../../../agents/src/run-recommendation-actions", () => ({
  getRunRecommendationHoldStateAction: vi.fn(async () => ({ state: "none" })),
  confirmRunRecommendationAction: vi.fn(async () => ({ ok: true, dispatched: true })),
  skipRunRecommendationAction: vi.fn(async () => ({ ok: true, dispatched: true })),
}));
const hitlScreenStateMock = vi.fn(async () => ({ state: "none" }) as Record<string, unknown>);
// The HITL screen card's own server-only entry, stubbed for the same reason
// (cinatra#2930, lifecycle-b W3): the column mounts that card beside the §V one
// now, and an unstubbed `"use server"` module fails the whole lazy chat chunk.
// The default answer is "no screen", so a suite that is not about this kind sees
// exactly what it saw before the card existed.
vi.mock("../../../agents/src/agent-hitl-screen-actions", () => ({
  getAgentHitlScreenStateAction: () => hitlScreenStateMock(),
}));
vi.mock("../../../agents/src/hitl-actions", () => ({
  approveReviewTask: vi.fn(async () => undefined),
  rejectReviewTask: vi.fn(async () => undefined),
}));

vi.mock("../../../agents/src/server-actions", () => ({
  getRunRecommendedSkillsAction: vi.fn(async () => []),
  getSkillsForAgentAction: vi.fn(async () => []),
  getFieldRendererContextForAgentBuilderAction: vi.fn(async () => ({})),
  confirmRunSkillSelectionAction: vi.fn(async () => ({ ok: true })),
}));

vi.mock("../pending-call-actions", () => ({
  listPendingToolConfirmations: async () => ({ rows: [] }),
  decidePendingToolCall: async () => ({ ok: true }),
}));

vi.mock("../undo-actions", () => ({
  recentUndoableChangeSetForRunAction: async () => ({ changeSetId: null }),
}));

vi.mock("@/components/data-safety/undo-toast", () => ({
  undoDeepLink: (id: string) => `/objects?undo=${id}`,
}));

vi.mock("../inline-agent-run-card", () => ({
  InlineAgentRunCard: ({ runId }: { runId: string }) => (
    <div data-inline-run-card={runId} />
  ),
}));

type Turn = { threadId: string; messages: unknown; ui: { updateMessages: (change: (list: unknown[]) => unknown[]) => void } };
/** What the server has stored of the conversation. */
let stored: unknown[] = [];
type Msg = { role: string; content: string };
const texts = (list: unknown) => (list as Msg[]).map((m) => m.content);
/** The other conversation, as the server has it. */
let otherStored: unknown[] = [];
/** Every save, in order. */
const saves: Array<{ id: string; said: string[] }> = [];
const savesOf = (id: string) => saves.filter((save) => save.id === id).map((save) => save.said);
/** Set: a read of this conversation that starts now answers only when this ends. */
const held: Record<string, Promise<void> | undefined> = {};
/** What the address that creates a staged thing answers. */
let create: () => Promise<unknown> = async () => new Response("{}");
/** An answer that says when the page has read it to its end. */
const read = (value: unknown, done: () => void) => ({ ok: true, json: async () => { done(); return value; } });
/** Reads of the first conversation that wait for their answer. */
let waitingReads = 0;
/** Reads of the first conversation that the page has taken. */
let ownReads = 0;
/** Reads of the other conversation that the page has taken. */
let otherReads = 0;
/** What the other conversation is stored with, beside its messages. */
let settings: Record<string, unknown> = {};
/** The same for the first one. */
let ownSettings: Record<string, unknown> = {};
/** What the last save of each conversation says beside its messages. */
const savedSettings: Record<string, unknown> = {};
/** The same for every save, each different one once. */
const allSettings: Array<{ id: string; beside: unknown }> = [];
const settingsOf = (id: string) => [...new Set(allSettings.filter((save) => save.id === id).map((save) => JSON.stringify(save.beside)))].map((beside) => JSON.parse(beside) as unknown);
/** Set: a save is answered with this status, when it ends. */
let saving: Promise<number> | undefined;
/** Set: this says whether an answer can start. */
let negotiated: Promise<boolean> | undefined;
/** How often the page asked for the connection for answers. */
let negotiations = 0;
/** Set: an answer runs until this ends. */
let answering: Promise<void> | undefined;
/** The turns that Cinatra was asked to answer. */
const turns: Turn[] = [];
/** The answers of a step that the page has taken. */
let taken = 0;
const taking = <T,>(answer: Promise<T>) => answer.then((value) => { taken += 1; return value; });
/** The conversation that the page has selected last, and every change of messages it asked for, by conversation. */
let selected: string | null = null;
const changes: Array<string | null> = [];
vi.mock("../conversation-on-page", async (importOriginal) => {
  const real = await importOriginal<typeof import("../conversation-on-page")>();
  const useConversationOnPage: typeof real.useConversationOnPage = (openedWith, recalled) => {
    const { onPage, openConversation, setMessages } = real.useConversationOnPage(openedWith, recalled);
    const watched = useMemo((): Pick<ReturnType<typeof real.useConversationOnPage>, "openConversation"> & { setMessages: typeof setMessages } => ({
      openConversation: (id) => { selected = id; openConversation(id); },
      setMessages: (id, next) => { changes.push(id); setMessages(id, next); },
    }), [openConversation, setMessages]);
    return { onPage, ...watched };
  };
  return { ...real, useConversationOnPage };
});
/** Another one in each test: the page remembers messages per person. */
let person = "";
let tests = 0;
vi.mock("../ag-ui-chat-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ag-ui-chat-client")>()),
  ensureAssistantChatWireNegotiated: vi.fn(async () => { negotiations += 1; return negotiated ? taking(negotiated) : true; }),
  driveAssistantChatTurn: vi.fn(async (turn: Turn) => {
    turns.push(turn);
    if (!answering) return;
    await answering;
    turn.ui.updateMessages((list) => [...list, { id: "a-late", role: "assistant", content: "late answer" }]);
    taken += 1;
  }),
}));

// Some Node builds expose a global `localStorage` that SHADOWS jsdom's and
// throws on use, which the composer's prompt field reads on mount.
if (typeof window !== "undefined" && typeof window.localStorage?.getItem !== "function") {
  const store = new Map<string, string>();
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
      key: (i: number) => Array.from(store.keys())[i] ?? null,
      get length() {
        return store.size;
      },
    },
  });
}

const THREAD = "thr-one";
const OTHER = "thr-other";
const realTick = setImmediate; // the clock of a test does not move it
const thread = (id: string, messages: unknown[]) => ({
  id, title: id, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z", messages,
});
/** The answer to "who answers?": Cinatra. */
const CINATRA = { shouldCallLlm: true, chatEndpoint: "/api/assistants/chat" };

/** `together`: the layout in which several assistants take part. */
async function mount(together = false, more: Record<string, unknown> = {}) {
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url);
    const json = (value: unknown) => new Response(JSON.stringify(value));
    if (path === "/api/assistants/threads" && init?.method === "POST") {
      const sent = JSON.parse(String(init.body)) as { id: string; messages: unknown[]; taggedAssistantUserIds: unknown; slackMode: unknown; activeAssistantHandle?: unknown };
      if (sent.id === THREAD) stored = sent.messages;
      savedSettings[sent.id] = { assistants: sent.taggedAssistantUserIds, several: sent.slackMode, active: sent.activeAssistantHandle ?? null };
      allSettings.push({ id: sent.id, beside: savedSettings[sent.id] });
      if (sent.id === OTHER) otherStored = sent.messages;
      saves.push({ id: sent.id, said: texts(sent.messages) });
      return new Response("{}", { status: saving ? await taking(saving) : 200 });
    }
    if (path === "/api/assistants/threads") return json([thread(THREAD, []), thread(OTHER, [])]);
    if (path === `/api/assistants/threads/${THREAD}`) { const now = stored; const waits = held[THREAD]; if (waits) waitingReads += 1; await waits; return read({ ...thread(THREAD, now), slackMode: together, ...ownSettings }, () => { ownReads += 1; if (waits) taken += 1; }); }
    if (path.startsWith("/api/demo/")) return create();
    if (path === `/api/assistants/threads/${OTHER}`) { const now = otherStored; await held[OTHER]; return read({ ...thread(OTHER, now), ...settings }, () => { otherReads += 1; }); }
    if (path.startsWith("/api/assistants/threads/")) { await held[path.split("/").at(-1)!]; return json(null); }
    if (path === "/api/assistants/list") return json({ assistants: [] });
    return json({});
  }));
  const { ChatPage } = await import("../chat-page");
  const view = render(<ChatPage initialThreadId={THREAD} userId={person} {...more} />);
  await waitFor(() => expect(view.container.querySelector('[data-testid="chat-prompt-input"]')).not.toBeNull(), { timeout: 10_000 });
  // The message list sits behind a lazy boundary.
  await act(async () => {
    await import("../chat-messages-view");
    await new Promise((done) => setTimeout(done, 50));
  });
  vi.useFakeTimers({ shouldAdvanceTime: true });
  page = view;
  return view;
}
type View = ReturnType<typeof render>;
/** The page that was mounted last. */
let page: View | undefined;

const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

function press(view: View, text: string) {
  const editor = Array.from(view.container.querySelectorAll<HTMLElement>('[data-testid="chat-prompt-input"]')).at(-1)!;
  editor.textContent = text;
  fireEvent.input(editor);
  fireEvent.keyDown(editor, { key: "Enter" });
}
async function send(view: View, text: string) {
  press(view, text);
  await pass(100);
}

/** How a step is taken: at once, or at a moment that the test chooses. */
type Take = (step: () => void) => Promise<void>;
const atOnce: Take = async (step) => {
  step();
  await pass(100);
};

/**
 * The step is taken after the answer of the other conversation has reached the
 * page, and before React draws anything by itself: both happen in one `act`.
 */
const whenItHasArrived = (view: () => View, answer: () => void, seen: string[]): Take => async (step) => {
  await act(async () => {
    answer();
    await vi.waitFor(() => expect(otherReads).toBe(1));
    for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
    seen.push(view().queryByText(ANOTHER) === null ? "not drawn" : "drawn");
    step();
    await vi.advanceTimersByTimeAsync(50);
  });
  await pass(100);
};

/** Changes the text of the message of the person at this place to "edited". */
async function editMessage(view: View, place: number, before?: () => Promise<void>, take: Take = atOnce) {
  fireEvent.click(view.container.querySelectorAll('[title="Edit message"]')[place]!);
  const draft = await waitFor(() => {
    const field = view.container.querySelector("textarea");
    expect(field).not.toBeNull();
    return field as HTMLTextAreaElement;
  });
  fireEvent.change(draft, { target: { value: "edited" } });
  await before?.();
  await take(() => void fireEvent.keyDown(draft, { key: "Enter" }));
  await pass(100);
}

async function openThread(threadId: string) {
  act(() => void window.dispatchEvent(new CustomEvent("cinatra:chat:select", { detail: { threadId } })));
  await pass(200);
}

beforeEach(() => {
  turns.length = 0;
  stored = [];
  otherStored = [{ id: "u9", role: "user", content: "another question" }];
  saves.length = 0;
  allSettings.length = 0;
  person = `u-${(tests += 1)}`;
  window.localStorage.clear(); // a text that was not sent
  for (const id of Object.keys(savedSettings)) delete savedSettings[id];
  for (const id of Object.keys(held)) delete held[id]; create = async () => new Response("{}"); taken = 0; selected = null; changes.length = 0; waitingReads = 0; ownReads = 0; otherReads = 0; answering = undefined; saving = undefined; negotiated = undefined; negotiations = 0; settings = {}; ownSettings = {};
  resolveMessageRouting.mockReset();
  resolveMessageRouting.mockResolvedValue(CINATRA);
});

/** Only the other conversation holds these. */
const ANOTHER = "another question";
const FOR_THE_OTHER = "for the other one";
/** The text of an answer: its turn says to which one it belongs. */
const LATE = "late answer";
const isOwn = (id: string) => (text: string) => (text === LATE ? turns.some((turn) => turn.threadId === id) : (id === THREAD) !== [ANOTHER, FOR_THE_OTHER].includes(text));

/** Set: what the page writes to the log as an error. */
let log: ReturnType<typeof vi.spyOn> | undefined;
afterEach(() => {
  log?.mockRestore();
  log = undefined;
  vi.useRealTimers();
  cleanup();
  vi.unstubAllGlobals();
  const sent = [...saves, ...turns.map((turn) => ({ id: turn.threadId, said: texts(turn.messages) }))];
  expect(sent.filter(({ id, said }) => !said.every(isOwn(id)))).toEqual([]);
});

const LAYOUTS = [["one assistant", false], ["several assistants", true]] as const;
const ID = "11111111-2222-4333-8444-555555555555";
const FIRST = [
  { id: "u1", role: "user", content: "first question" },
  { id: "a1", role: "assistant", content: "first answer" },
  { id: "u2", role: "user", content: "second question" },
];
const on = (view: View) => ({
  first: view.queryByText("first question") !== null,
  other: view.queryByText("another question") !== null,
});

/** What the page says after each of the two steps. */
const NOTICE = /Configuration saved\.|Created\.|Failed to create/;

describe("an answer that arrives late belongs to the conversation it was asked for", () => {
  it.each(LAYOUTS)("the load of a conversation that was left again changes nothing (%s)", async (_layout, together) => {
    // red-first-expect: to deeply equal { first: true, other: false }
    stored = FIRST;
    const view = await mount(together);
    const late = Promise.withResolvers<void>();
    held[OTHER] = late.promise;
    await openThread(OTHER);
    await openThread(THREAD);
    late.resolve();
    await pass(500);
    expect(otherReads).toBe(1);
    expect(on(view)).toEqual({ first: true, other: false });
    await send(view, "one more");
    await pass(500);
    view.unmount();
    await pass(500);
    expect(texts(stored)).toEqual([...texts(FIRST), "one more"]);
    expect(texts(otherStored)).toEqual(["another question"]);
    expect(settingsOf(THREAD)).toEqual([{ assistants: [], several: together, active: null }]);
  });

  it.each(LAYOUTS)("the regular read of the conversation just left changes nothing (%s)", async (_layout, together) => {
    // red-first-expect: to deeply equal { first: false, other: true }
    stored = FIRST;
    const view = await mount(together);
    // Away and back, so that the regular read runs on the clock of this test.
    await openThread(OTHER);
    await openThread(THREAD);
    const late = Promise.withResolvers<void>();
    held[THREAD] = late.promise;
    await pass(3_100);
    expect(waitingReads).toBe(1);
    await openThread(OTHER);
    late.resolve();
    await pass(1_000);
    expect(taken).toBe(1);
    expect(on(view)).toEqual({ first: false, other: true });
    view.unmount();
    await pass(500);
    expect(savesOf(OTHER)).toEqual([]);
    expect(texts(otherStored)).toEqual(["another question"]);
    expect(texts(stored)).toEqual(texts(FIRST));
  });

  it.each(LAYOUTS)("what is shown before a conversation has loaded is never stored in the one before (%s)", async (_layout, together) => {
    // red-first-expect: to deeply equal []
    stored = FIRST;
    const view = await mount(together);
    await openThread(OTHER);
    // The load of the first conversation does not answer, its regular read does.
    held[THREAD] = new Promise(() => {});
    await openThread(THREAD);
    delete held[THREAD];
    await pass(3_100);
    expect(on(view)).toEqual({ first: true, other: false });
    await openThread(OTHER);
    await pass(500);
    expect(on(view)).toEqual({ first: false, other: true });
    view.unmount();
    await pass(500);
    expect(savesOf(OTHER)).toEqual([]);
    expect(savesOf(THREAD)).toEqual([]);
    expect(texts(stored)).toEqual(texts(FIRST));
  });

  it("the regular read of the open conversation still brings a new message", async () => {
    // red-first-pin: the regular read of the open conversation still brings a new message
    stored = FIRST;
    const view = await mount();
    await openThread(OTHER);
    await openThread(THREAD);
    stored = [...FIRST, { id: "a2", role: "assistant", content: "from outside" }];
    await pass(3_100);
    expect(view.queryByText("from outside")).not.toBeNull();
  });

  /** Two steps in the chat that end late: a form that is saved, and a thing that is created. */
  type Before = () => Promise<void>;
  async function form(before?: Before, take: Take = atOnce, pages: string[] = []) {
    const saved = Promise.withResolvers<boolean>();
    let pressed = 0;
    const Form = ({ submitRef }: { submitRef: { current: unknown } }) => {
      useEffect(() => {
        submitRef.current = { submit: () => { pressed += 1; return taking(saved.promise); } };
      }, [submitRef]);
      return <p>demo form</p>;
    };
    stored = [...FIRST, { id: "a2", role: "assistant", content: `Please fill this in. [widget:demo.form:${ID}]` }];
    const wizard = { steps: pages.map((widgetId) => ({ widgetId })), stepLabels: {}, confirmation: { resourceType: "demo" } };
    const view = await mount(false, {
      widgets: [{ id: "demo.form", label: "Demo", component: Form }],
      ...(pages.length > 0 ? { widgetManifests: [{ id: "demo", description: "demo", wizard }] } : {}),
    });
    await before?.();
    await take(() => press(view, ""));
    return { view, started: () => pressed, end: () => saved.resolve(true) };
  }
  async function creation(answer: () => { ends: Promise<unknown>; end: () => void }, before?: Before, take: Take = atOnce) {
    const { ends, end } = answer();
    let asked = 0;
    create = async () => { asked += 1; return ends; };
    stored = [...FIRST, { id: "a2", role: "assistant", content: `Ready to create. [confirm-demo:${ID}]` }];
    const wizard = {
      steps: [], stepLabels: {},
      staging: { resourceType: "demo", createTools: [], updateTools: [], resourceIdArg: "id" },
      confirmation: { resourceType: "demo", buttonLabel: "Create demo", activateEndpoint: "/api/demo/{resourceId}", successMessage: "Created." },
    };
    const view = await mount(false, { widgetManifests: [{ id: "demo", description: "demo", wizard }] });
    await before?.();
    const button = view.getByText("Create demo");
    await take(() => void fireEvent.click(button));
    return { view, started: () => asked, end };
  }
  async function edit(together: boolean, before: Before, take: Take) {
    stored = FIRST;
    const view = await mount(together);
    await editMessage(view, 0, before, take);
    return { view, started: () => turns.length, end: () => {} };
  }
  const created = () => read({}, () => { taken += 1; });
  const refused = () => { taken += 1; return new Response("{}", { status: 500 }); };
  const answers = (response: () => unknown) => () => {
    const { promise, resolve } = Promise.withResolvers<unknown>();
    return { ends: promise, end: () => resolve(response()) };
  };
  const answersInTwoParts = () => {
    const { promise, resolve } = Promise.withResolvers<unknown>();
    return { ends: Promise.resolve({ ok: true, json: () => taking(promise) }), end: () => resolve({}) };
  };

  it.each([
    ["a form that is saved", form],
    ["a creation", () => creation(answers(created))],
    ["a creation whose answer comes in two parts", () => creation(answersInTwoParts)],
    ["a creation that fails", () => creation(answers(refused))],
  ])("%s changes nothing in the conversation that was opened meanwhile", async (_step, start) => {
    // red-first-expect: to deeply equal [ 'another question' ]
    const { view, started, end } = await start();
    expect(started()).toBe(1);
    const before = texts(stored);
    await openThread(OTHER);
    end();
    await pass(1_000);
    expect(taken).toBe(1);
    const shown = { ...on(view), notice: NOTICE.test(view.container.textContent ?? "") };
    view.unmount();
    await pass(500);
    expect(texts(otherStored)).toEqual(["another question"]);
    expect(savesOf(OTHER)).toEqual([]);
    expect(turns).toEqual([]);
    expect(texts(stored)).toEqual(before);
    expect(shown).toEqual({ first: false, other: true, notice: false });
  });

  it.each([
    ["a form", form],
    ["a creation", (before: Before) => creation(answers(created), before)],
  ])("%s of the conversation before does not start while the opened one loads", async (_step, start) => {
    // red-first-expect: to deeply equal [ 'another question' ]
    const late = Promise.withResolvers<void>();
    held[OTHER] = late.promise;
    // Opened, not loaded: the page still shows the conversation before.
    const { view, started, end } = await start(() => openThread(OTHER));
    late.resolve();
    await pass(500);
    end();
    await pass(1_000);
    const shown = { ...on(view), notice: NOTICE.test(view.container.textContent ?? "") };
    view.unmount();
    await pass(500);
    expect(texts(otherStored)).toEqual(["another question"]);
    expect(savesOf(OTHER)).toEqual([]);
    expect(turns).toEqual([]);
    expect(shown).toEqual({ first: false, other: true, notice: false });
    expect(started()).toBe(0);
  });

  it.each(LAYOUTS)("a message of the conversation before is not edited while the opened one loads (%s)", async (_layout, together) => {
    // red-first-expect: to deeply equal [ 'another question' ]
    stored = FIRST;
    const view = await mount(together);
    const late = Promise.withResolvers<void>();
    held[OTHER] = late.promise;
    await openThread(OTHER);
    await editMessage(view, 0);
    const text = () => view.container.querySelector("textarea")?.value;
    expect(text()).toBe("edited");
    fireEvent.click(view.getByText("Send"));
    await pass(100);
    // Not lost without a word: it stays in its field while its message is shown.
    expect(text()).toBe("edited");
    late.resolve();
    await pass(1_000);
    const shown = { ...on(view), edited: view.queryByText("edited") !== null };
    view.unmount();
    await pass(500);
    expect(texts(otherStored)).toEqual(["another question"]);
    expect(savesOf(OTHER)).toEqual([]);
    expect(turns).toEqual([]);
    expect(shown).toEqual({ first: false, other: true, edited: false });
    expect(texts(stored)).toEqual(texts(FIRST));
  });

  it.each([
    ["a form is sent", (before: Before, take: Take) => form(before, take)],
    ["a creation is asked for", (before: Before, take: Take) => creation(answers(created), before, take)],
    ["an edit is confirmed, one assistant", (before: Before, take: Take) => edit(false, before, take)],
    ["an edit is confirmed, several assistants", (before: Before, take: Take) => edit(true, before, take)],
  ])("%s when the messages of the opened conversation have arrived and are not drawn yet: nothing reaches it", async (_step, start) => {
    // red-first-expect: to deeply equal [ 'another question' ]
    const late = Promise.withResolvers<void>();
    held[OTHER] = late.promise;
    const seen: string[] = [];
    const { view, started, end } = await start(() => openThread(OTHER), whenItHasArrived(() => page!, () => late.resolve(), seen));
    end();
    await pass(1_000);
    const shown = { ...on(view), notice: NOTICE.test(view.container.textContent ?? ""), edited: view.queryByText("edited") !== null };
    view.unmount();
    await pass(500);
    expect(texts(otherStored)).toEqual(["another question"]);
    expect(turns).toEqual([]);
    expect(savesOf(OTHER)).toEqual([]);
    expect(shown).toEqual({ first: false, other: true, notice: false, edited: false });
    expect(started()).toBe(0);
    expect(seen).toEqual(["not drawn"]);
  });

  it.each([
    ["a form", form],
    ["a creation", () => creation(answers(created))],
  ])("%s that ends before its conversation has loaded again is never stored in the other one", async (_step, start) => {
    // red-first-expect: to deeply equal []
    const { view, end } = await start();
    await openThread(OTHER);
    held[THREAD] = new Promise(() => {});
    await openThread(THREAD);
    end();
    await pass(500);
    await openThread(OTHER);
    await pass(500);
    expect(on(view)).toEqual({ first: false, other: true });
    view.unmount();
    await pass(500);
    expect(savesOf(OTHER)).toEqual([]);
    expect(texts(otherStored)).toEqual(["another question"]);
    // It goes on in its own conversation, which was open again by then.
    expect(turns.map((turn) => turn.threadId)).toEqual([THREAD]);
  });

  it("an edit that waits for a running answer ends its wait when its conversation is left", async () => {
    // red-first-pin: an edit that waits for a running answer ends its wait
    stored = FIRST;
    const view = await mount(true);
    await openThread(OTHER);
    await openThread(THREAD);
    answering = new Promise(() => {});
    // The edit removes "third question" too, whose answer runs by then.
    await editMessage(view, 1, () => send(view, "third question"));
    expect(turns).toHaveLength(1);
    expect(texts(stored)).toEqual([...texts(FIRST), "third question"]); // it waits
    held[THREAD] = new Promise(() => {});
    await openThread(OTHER);
    await openThread(THREAD); // does not load: the page still holds the other list
    // Well before the limit of the wait itself (RUN_ID_SETTLE_TIMEOUT_MS): leaving has ended it.
    await pass(1_000);
    expect(texts(stored)).toEqual(["first question", "first answer", "edited"]);
    view.unmount();
    await pass(500);
    expect(texts(stored)).toEqual(["first question", "first answer", "edited"]);
    expect(texts(otherStored)).toEqual(["another question"]);
  });

  it("a form that is saved goes on in its own conversation", async () => {
    // red-first-pin: a form that is saved goes on in its own conversation
    const { end } = await form();
    end();
    await pass(1_000);
    expect(texts(stored)).toEqual([...texts(FIRST), expect.stringContaining("Please fill this in."), "Configuration saved."]);
    expect(texts(turns[0]!.messages)).toEqual(texts(stored));
    expect(turns.map((turn) => turn.threadId)).toEqual([THREAD]);
  });

  it("a creation goes on in its own conversation", async () => {
    // red-first-pin: a creation goes on in its own conversation
    const { end } = await creation(answers(created));
    end();
    await pass(1_000);
    expect(texts(stored)).toEqual([...texts(FIRST), expect.stringContaining("Ready to create."), expect.stringContaining("Created.")]);
    expect(texts(turns[0]!.messages)).toEqual(texts(stored));
    expect(turns.map((turn) => turn.threadId)).toEqual([THREAD]);
  });

  /**
   * Every step that began in the first conversation and changes its messages, or
   * saves them, when it ends. Each one ends in the same moment as the switch, in
   * both orders, and React draws nothing in between.
   */
  const mention = { assistantUserId: "as-1", handle: "outside" };
  async function answerThatIsWritten() {
    const done = Promise.withResolvers<void>();
    answering = done.promise;
    stored = FIRST;
    const view = await mount();
    await send(view, "one more");
    expect(turns).toHaveLength(1);
    return { view, end: () => done.resolve() };
  }
  async function answerThatCannotStart() {
    const { promise, resolve } = Promise.withResolvers<boolean>();
    negotiated = promise;
    stored = FIRST;
    const view = await mount();
    await send(view, "one more");
    expect(negotiations).toBe(1);
    return { view, end: () => resolve(false) };
  }
  async function whoAnswers() {
    const { promise, resolve } = Promise.withResolvers<unknown>();
    stored = FIRST;
    const view = await mount();
    resolveMessageRouting.mockReturnValue(taking(promise));
    await send(view, "one more");
    expect(resolveMessageRouting).toHaveBeenCalled();
    return { view, end: () => resolve({ shouldCallLlm: false, externalMentions: [mention] }) };
  }
  async function editThatIsSaved(together: boolean) {
    stored = FIRST;
    const view = await mount(together);
    const { promise, resolve } = Promise.withResolvers<number>();
    saving = promise;
    await editMessage(view, 0);
    expect(savesOf(THREAD)).toHaveLength(1);
    return { view, end: () => { saving = undefined; resolve(200); }, goesOn: true };
  }
  /** The save of an edit is tried twice; the edit has failed when both attempts have, and the page says so in the log. */
  async function editThatCannotBeSaved() {
    stored = FIRST;
    const view = await mount();
    const { promise, resolve } = Promise.withResolvers<number>();
    saving = promise;
    log = vi.spyOn(console, "error").mockImplementation(() => {});
    await editMessage(view, 0);
    expect(savesOf(THREAD)).toHaveLength(1);
    return { view, end: () => resolve(500), failed: () => {
      expect(savesOf(THREAD)).toHaveLength(2);
      expect(log!.mock.calls.filter(([what]) => String(what).includes("saveChatThread failed (edit)"))).toHaveLength(1);
    } };
  }
  async function whoAnswersTheEdit() {
    stored = FIRST;
    const view = await mount(true);
    const { promise, resolve } = Promise.withResolvers<unknown>();
    resolveMessageRouting.mockReturnValue(taking(promise));
    await editMessage(view, 0);
    expect(resolveMessageRouting).toHaveBeenCalled();
    return { view, end: () => resolve({ shouldCallLlm: false, externalMentions: [mention] }) };
  }
  async function regularRead() {
    stored = FIRST;
    const view = await mount();
    await openThread(OTHER);
    await openThread(THREAD);
    stored = [...FIRST, { id: "a2", role: "assistant", content: "from outside" }];
    const late = Promise.withResolvers<void>();
    held[THREAD] = late.promise;
    await pass(3_100);
    expect(waitingReads).toBe(1);
    return { view, end: () => { delete held[THREAD]; late.resolve(); } };
  }
  async function load() {
    stored = FIRST;
    const view = await mount();
    await openThread(OTHER);
    const late = Promise.withResolvers<void>();
    held[THREAD] = late.promise;
    await openThread(THREAD);
    expect(waitingReads).toBe(1);
    return { view, end: () => { delete held[THREAD]; late.resolve(); } };
  }
  /** A step, and the check that it has come to its end. */
  type Step = { take: () => void; ended: () => void };
  const select = (id: string): Step => ({
    take: () => void window.dispatchEvent(new CustomEvent("cinatra:chat:select", { detail: { threadId: id } })),
    ended: () => expect(selected).toBe(id),
  });
  const newChat: Step = {
    take: () => void window.dispatchEvent(new CustomEvent("cinatra:chat:new")),
    ended: () => expect(selected).toBeNull(),
  };
  /** The read of the other conversation that waits is answered. */
  const arrives = (late: { resolve: () => void }): Step => {
    const before = otherReads;
    return { take: () => late.resolve(), ended: () => expect(otherReads).toBe(before + 1) };
  };
  const ticks = async () => {
    for (let turn = 0; turn < 10; turn += 1) await new Promise<void>((next) => void realTick(next));
  };
  /** The steps, one after the other, before React draws the first of them. Each has ended when the next one begins. */
  const undrawn = async (...steps: Step[]) => {
    let wrong: unknown; // thrown when all has settled, so that the next test begins in order
    await act(async () => {
      const drawn = page!.container.textContent;
      try {
        for (const step of steps) {
          step.take();
          await ticks();
          step.ended();
          await ticks();
          expect(page!.container.textContent).toBe(drawn);
        }
      } catch (error) {
        wrong = error;
      }
    });
    await pass(1_000);
    if (wrong) throw wrong;
  };
  /** `goesOn`: Cinatra is asked next. `failed`: the page has given up. */
  type Started = { view: View; end: () => void; goesOn?: boolean; failed?: () => void };
  /**
   * The step that began in the first conversation. It has ended when the page has
   * taken its answer and, while that conversation is open (`left`: it is not), has
   * done what follows: changed the messages, asked for the next answer.
   */
  const ending = ({ end, goesOn, failed }: Started, left: boolean): Step => {
    const before = { taken, changes: changes.length, turns: turns.length };
    return {
      take: () => { before.changes = changes.length; end(); },
      ended: () => {
        expect(taken).toBeGreaterThan(before.taken);
        failed?.();
        if (left || failed) return;
        expect(changes.slice(before.changes)).toContain(THREAD);
        expect(turns).toHaveLength(before.turns + (goesOn ? 1 : 0));
      },
    };
  };
  const STEPS: ReadonlyArray<readonly [string, () => Promise<Started>]> = [
    ["the load", load],
    ["the regular read", regularRead],
    ["an answer that is written", answerThatIsWritten],
    ["an answer that cannot start", answerThatCannotStart],
    ["who answers a message", whoAnswers],
    ["a form", async () => ({ ...(await form()), goesOn: true })],
    ["a step of a form with several pages", () => form(undefined, atOnce, ["demo.form", "demo.next"])],
    ["the last step of a form with several pages", () => form(undefined, atOnce, ["demo.before", "demo.form"])],
    ["a creation", async () => ({ ...(await creation(answers(created))), goesOn: true })],
    ["a creation that fails", () => creation(answers(refused))],
    ["an edit that is saved, one assistant", () => editThatIsSaved(false)],
    ["an edit that is saved, several assistants", () => editThatIsSaved(true)],
    ["an edit that cannot be saved", editThatCannotBeSaved],
    ["who answers an edit", whoAnswersTheEdit],
  ];
  const ORDERS = [["ends, then the other one is opened", false], ["ends after the other one was opened", true]] as const;
  const onlyTheOther = async (view: View) => {
    const shown = { ...on(view), more: /first answer|one more|edited|from outside|late answer|Configuration saved|Created|Failed to create|unavailable|could not be saved/.test(view.container.textContent ?? "") };
    view.unmount();
    await pass(500);
    expect(savesOf(OTHER)).toEqual([]);
    expect(texts(otherStored)).toEqual([ANOTHER]);
    expect(turns.filter((turn) => turn.threadId === OTHER)).toEqual([]);
    expect(shown).toEqual({ first: false, other: true, more: false });
  };
  it.each(STEPS.flatMap(([step, start]) => ORDERS.map(([order, switchFirst]) => [step, order, start, switchFirst] as const)))(
    "%s %s, before either is drawn: the other one stays as it is",
    async (_step, _order, start, switchFirst) => {
      // Right before this change too, because the load of the opened one covers it:
      // red-first-pin: the load ends, then the other one is opened
      // red-first-pin: the load ends after the other one was opened
      // red-first-pin: the regular read ends, then the other one is opened
      // red-first-pin: the regular read ends after the other one was opened
      // red-first-pin: an answer that is written ends, then the other one is opened
      // red-first-pin: an answer that is written ends after the other one was opened
      // red-first-pin: an answer that cannot start ends, then the other one is opened
      // red-first-pin: an answer that cannot start ends after the other one was opened
      // red-first-pin: who answers a message ends, then the other one is opened
      // red-first-pin: who answers a message ends after the other one was opened
      // red-first-pin: a form ends, then the other one is opened
      // red-first-pin: a form ends after the other one was opened
      // red-first-pin: a step of a form with several pages ends, then the other one is opened
      // red-first-pin: a step of a form with several pages ends after the other one was opened
      // red-first-pin: the last step of a form with several pages ends, then the other one is opened
      // red-first-pin: the last step of a form with several pages ends after the other one was opened
      // red-first-pin: a creation ends, then the other one is opened
      // red-first-pin: a creation ends after the other one was opened
      // red-first-pin: a creation that fails ends, then the other one is opened
      // red-first-pin: a creation that fails ends after the other one was opened
      // red-first-pin: an edit that is saved, one assistant ends, then the other one is opened
      // red-first-pin: an edit that is saved, one assistant ends after the other one was opened
      // red-first-pin: an edit that is saved, several assistants ends, then the other one is opened
      // red-first-pin: an edit that cannot be saved ends, then the other one is opened
      // red-first-pin: an edit that is saved, several assistants ends after the other one was opened
      // red-first-pin: an edit that cannot be saved ends after the other one was opened
      // red-first-pin: who answers an edit ends, then the other one is opened
      // red-first-pin: who answers an edit ends after the other one was opened
      const started = await start();
      const ends = ending(started, switchFirst);
      await undrawn(...(switchFirst ? [select(OTHER), ends] : [ends, select(OTHER)]));
      await onlyTheOther(started.view);
    },
  );

  const LOADS = [["ends, then the messages of the opened one arrive", false], ["ends after the messages of the opened one have arrived", true]] as const;
  it.each(STEPS.flatMap(([step, start]) => LOADS.map(([order, loadFirst]) => [step, order, start, loadFirst] as const)))(
    "%s %s, before either is drawn: the opened one stays as it is",
    async (_step, _order, start, loadFirst) => {
      // Right before this change too:
      // red-first-pin: the load ends, then the messages of the opened one arrive
      // red-first-pin: the regular read ends, then the messages of the opened one arrive
      // red-first-pin: an answer that is written ends, then the messages of the opened one arrive
      // red-first-pin: an answer that cannot start ends, then the messages of the opened one arrive
      // red-first-pin: who answers a message ends, then the messages of the opened one arrive
      // red-first-pin: a step of a form with several pages ends, then the messages of the opened one arrive
      // red-first-pin: the last step of a form with several pages ends, then the messages of the opened one arrive
      // red-first-pin: a creation that fails ends, then the messages of the opened one arrive
      // red-first-pin: an edit that is saved, one assistant ends, then the messages of the opened one arrive
      // red-first-pin: an edit that is saved, several assistants ends, then the messages of the opened one arrive
      // red-first-pin: an edit that cannot be saved ends, then the messages of the opened one arrive
      // red-first-pin: who answers an edit ends, then the messages of the opened one arrive
      // red-first-pin: an answer that is written ends after the messages of the opened one have arrived
      // red-first-pin: an answer that cannot start ends after the messages of the opened one have arrived
      // red-first-pin: who answers a message ends after the messages of the opened one have arrived
      // red-first-pin: an edit that is saved, one assistant ends after the messages of the opened one have arrived
      // red-first-pin: an edit that is saved, several assistants ends after the messages of the opened one have arrived
      // red-first-pin: an edit that cannot be saved ends after the messages of the opened one have arrived
      // red-first-pin: who answers an edit ends after the messages of the opened one have arrived
      const started = await start();
      const late = Promise.withResolvers<void>();
      held[OTHER] = late.promise;
      await openThread(OTHER);
      const ends = ending(started, true);
      await undrawn(...(loadFirst ? [arrives(late), ends] : [ends, arrives(late)]));
      await onlyTheOther(started.view);
    },
  );

  it.each(STEPS)("%s ends while the opened conversation loads: the page stays as it is", async (_step, start) => {
    // red-first-pin: an answer that is written ends while the opened conversation loads
    // red-first-pin: an answer that cannot start ends while the opened conversation loads
    // red-first-pin: who answers a message ends while the opened conversation loads
    // red-first-pin: an edit that is saved, one assistant ends while the opened conversation loads
    // red-first-pin: an edit that is saved, several assistants ends while the opened conversation loads
    // red-first-pin: an edit that cannot be saved ends while the opened conversation loads
    // red-first-pin: who answers an edit ends while the opened conversation loads
    const started = await start();
    const { view } = started;
    held[OTHER] = new Promise(() => {});
    await openThread(OTHER);
    const drawn = view.container.textContent;
    const ends = ending(started, true);
    ends.take();
    await pass(1_000);
    ends.ended();
    expect(view.container.textContent).toBe(drawn);
    view.unmount();
    await pass(500);
    expect(savesOf(OTHER)).toEqual([]);
    expect(turns.filter((turn) => turn.threadId === OTHER)).toEqual([]);
  });

  /** The way back: what was read for the other one arrives as the first one is opened again. */
  const BACK = [["arrives, then the first one is opened again", false], ["arrives after the first one was opened again", true]] as const;
  it.each([["the load", 0], ["the regular read", 3_100]].flatMap(([what, wait]) => BACK.map(([order, switchFirst]) => [what, order, wait, switchFirst] as const)))(
    "%s of the opened conversation %s: nothing of it is stored in the first one",
    async (_what, _order, wait, switchFirst) => {
      // red-first-pin: the load of the opened conversation arrives, then the first one is opened again
      stored = FIRST;
      otherStored = ["b1", "b2", "b3", "b4", "b5"].map((id) => ({ id, role: "user", content: ANOTHER }));
      const view = await mount();
      const late = Promise.withResolvers<void>();
      held[OTHER] = wait ? new Promise(() => {}) : late.promise;
      await openThread(OTHER);
      if (wait) held[OTHER] = late.promise;
      await pass(Number(wait));
      held[THREAD] = new Promise(() => {}); // the first one does not load again
      await undrawn(...(switchFirst ? [select(THREAD), arrives(late)] : [arrives(late), select(THREAD)]));
      if (switchFirst) expect({ first: view.queryAllByText("first question").length, other: view.queryAllByText(ANOTHER).length }).toEqual({ first: 1, other: 0 });
      await openThread(OTHER);
      view.unmount();
      await pass(500);
      expect(savesOf(THREAD)).toEqual([]);
      expect(savesOf(OTHER)).toEqual([]);
      expect(texts(stored)).toEqual(texts(FIRST));
    },
  );

  it.each(LAYOUTS)("a message that is sent before the opened conversation has loaded stays in the field (%s)", async (_layout, together) => {
    stored = FIRST;
    const view = await mount(together);
    const late = Promise.withResolvers<void>();
    held[OTHER] = late.promise;
    await openThread(OTHER);
    await send(view, FOR_THE_OTHER);
    expect(savesOf(OTHER)).toEqual([]);
    expect(turns).toEqual([]);
    const field = () => Array.from(view.container.querySelectorAll<HTMLElement>('[data-testid="chat-prompt-input"]')).at(-1)!;
    expect(field().textContent).toBe(FOR_THE_OTHER);
    late.resolve();
    await pass(500);
    expect(field().textContent).toBe(FOR_THE_OTHER);
    fireEvent.keyDown(field(), { key: "Enter" });
    await pass(500);
    expect(texts(otherStored)).toEqual([ANOTHER, FOR_THE_OTHER]);
    expect(texts(stored)).toEqual(texts(FIRST));
  });

  it.each(LAYOUTS)("an open edit ends with its conversation, also when the opened one has a message with the same id (%s)", async (_layout, together) => {
    // red-first-expect: expected [ 'edited' ] to deeply equal [ 'another question'
    stored = FIRST;
    otherStored = [{ id: "u1", role: "user", content: ANOTHER }, { id: "b2", role: "user", content: ANOTHER }];
    settings = { slackMode: together };
    const view = await mount(together);
    await editMessage(view, 0, () => openThread(OTHER));
    const field = view.container.querySelector("textarea");
    view.unmount();
    await pass(500);
    expect(texts(otherStored)).toEqual([ANOTHER, ANOTHER]);
    expect(field).toBeNull();
    expect(savesOf(OTHER)).toEqual([]);
    expect(turns).toEqual([]);
    expect(texts(stored)).toEqual(texts(FIRST));
  });

  it.each(LAYOUTS)("a new chat and the same conversation again, before either is drawn: its messages and its layout are back (%s)", async (_layout, together) => {
    // red-first-expect: to deeply equal { assistants: [ 'as-9' ]
    // red-first-pin: its messages and its layout are back (one assistant)
    stored = FIRST;
    ownSettings = { taggedAssistantUserIds: ["as-9"], slackMode: together };
    const view = await mount(together);
    await openThread(OTHER);
    await openThread(THREAD);
    await undrawn(newChat, select(THREAD));
    await pass(3_100);
    expect(on(view)).toEqual({ first: true, other: false });
    await send(view, "one more");
    expect(texts(stored)).toEqual([...texts(FIRST), "one more"]);
    expect(savedSettings[THREAD]).toEqual({ assistants: ["as-9"], several: together, active: null });
    view.unmount();
    await pass(500);
    expect(settingsOf(THREAD)).toEqual([{ assistants: ["as-9"], several: together, active: null }]);
  });

  it("an edit that waits while its conversation is left for a new chat and opened again keeps the earlier messages", async () => {
    // red-first-expect: expected [ 'edited' ] to deeply equal [ 'first question'
    stored = FIRST;
    const view = await mount(true);
    await openThread(OTHER);
    await openThread(THREAD);
    answering = new Promise(() => {});
    await editMessage(view, 1, () => send(view, "third question"));
    expect(texts(stored)).toEqual([...texts(FIRST), "third question"]); // it waits
    await undrawn(newChat, select(THREAD));
    await pass(6_000);
    view.unmount();
    await pass(500);
    expect(texts(stored)).toEqual(["first question", "first answer", "edited"]);
  });

  it("a form that ends while its conversation loads again: the regular read does not take its line away", async () => {
    // red-first-pin: a form that ends while its conversation loads again
    const { view, end } = await form();
    await openThread(OTHER);
    held[THREAD] = new Promise(() => {});
    await openThread(THREAD);
    end();
    await pass(500);
    expect(view.queryByText("Configuration saved.")).not.toBeNull();
    delete held[THREAD];
    const before = ownReads;
    await pass(3_100);
    expect(ownReads).toBeGreaterThan(before); // it was read, and the read has answered
    expect(view.queryByText("Configuration saved.")).not.toBeNull();
    expect(on(view)).toEqual({ first: true, other: false });
  });

  it("half an answer stays when its conversation is left and opened again before the other one has loaded", async () => {
    // red-first-pin: half an answer stays when its conversation is left
    const { view } = await answerThatIsWritten();
    act(() => turns[0]!.ui.updateMessages((list) => [...list, { id: "a9", role: "assistant", content: "half an answer" }]));
    held[OTHER] = new Promise(() => {});
    await openThread(OTHER);
    held[THREAD] = new Promise(() => {});
    await openThread(THREAD);
    expect(view.queryByText("half an answer")).not.toBeNull();
    expect(texts(stored)).toEqual([...texts(FIRST), "one more", "half an answer"]);
  });

  it.each([["the load", 0], ["the regular read", 3_100]] as const)(
    "%s of the opened conversation arrives as the first one is opened again: its assistants and its layout stay with it",
    async (_what, wait) => {
      // red-first-expect: to deeply equal { Object (assistants, several
      stored = FIRST;
      const view = await mount();
      settings = { taggedAssistantUserIds: ["as-9"], slackMode: true };
      const late = Promise.withResolvers<void>();
      held[OTHER] = wait ? new Promise(() => {}) : late.promise;
      await openThread(OTHER);
      if (wait) held[OTHER] = late.promise;
      await pass(wait);
      held[THREAD] = new Promise(() => {});
      await undrawn(select(THREAD), arrives(late));
      await send(view, "one more");
      expect(savedSettings[THREAD]).toEqual({ assistants: [], several: false, active: null });
      await pass(500);
      view.unmount();
      await pass(500);
      expect(settingsOf(THREAD)).toEqual([{ assistants: [], several: false, active: null }]);
    },
  );

  it.each([["has failed", true], ["is slower than the regular read", false]] as const)(
    "the load of the opened conversation %s: a message there is stored with its own assistants and layout, and so is the answer",
    async (_what, fails) => {
      // red-first-expect: to deeply equal { first: false, other: true }
      stored = FIRST;
      ownSettings = { taggedAssistantUserIds: ["as-9"], slackMode: true, activeAssistantHandle: "outside" };
      const view = await mount();
      const never = fails ? Promise.reject(new Error("no answer")) : new Promise<void>(() => {});
      never.catch(() => {});
      held[OTHER] = never;
      await openThread(OTHER);
      delete held[OTHER];
      await pass(3_200);
      expect(on(view)).toEqual({ first: false, other: true });
      const done = Promise.withResolvers<void>();
      answering = done.promise;
      await send(view, FOR_THE_OTHER);
      expect(savedSettings[OTHER]).toEqual({ assistants: [], several: false, active: null });
      done.resolve();
      await pass(500);
      expect(savesOf(OTHER).at(-1)).toEqual([ANOTHER, FOR_THE_OTHER, "late answer"]);
      // The save that brings the answer too, and every one in between.
      expect(savedSettings[OTHER]).toEqual({ assistants: [], several: false, active: null });
      expect(settingsOf(OTHER)).toEqual([{ assistants: [], several: false, active: null }]);
      expect(turns.map((turn) => turn.threadId)).toEqual([OTHER]);
    },
  );

  it("a page that is built anew while the opened conversation loads does not show the messages of the one before", async () => {
    // red-first-pin: a page that is built anew while the opened conversation loads
    stored = FIRST;
    const view = await mount();
    held["thr-new"] = new Promise(() => {}); // no test has shown this one before
    await openThread("thr-new");
    const { ChatPage } = await import("../chat-page");
    view.rerender(<ChatPage key="new" initialThreadId="thr-new" userId={person} />);
    await pass(500);
    expect(on(view).first).toBe(false);
  });
});

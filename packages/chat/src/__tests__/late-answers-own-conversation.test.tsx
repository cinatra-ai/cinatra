
// @vitest-environment jsdom
/**
 * Answers that arrive after the reader opened another conversation, on the
 * mounted page (cinatra#8212): none of them may reach that conversation.
 */
import React, { useEffect } from "react";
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

type Turn = { threadId: string; messages: unknown };
/** What the server has stored of the conversation. */
let stored: unknown[] = [];
type Msg = { role: string; content: string };
const texts = (list: unknown) => (list as Msg[]).map((m) => m.content);
/** The other conversation, as the server has it, and every save that names it. */
let otherStored: unknown[] = [];
const otherSaves: string[][] = [];
/** Set: a read of this conversation that starts now answers only when this ends. */
const held: Record<string, Promise<void> | undefined> = {};
/** What the address that creates a staged thing answers. */
let create: () => Promise<unknown> = async () => new Response("{}");
/** Reads of the first conversation that wait for their answer. */
let waitingReads = 0;
/** Set: an answer runs until this ends. */
let answering: Promise<void> | undefined;
/** The turns that Cinatra was asked to answer. */
const turns: Turn[] = [];
vi.mock("../ag-ui-chat-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ag-ui-chat-client")>()),
  ensureAssistantChatWireNegotiated: vi.fn(async () => true),
  driveAssistantChatTurn: vi.fn(async (turn: Turn) => {
    turns.push(turn);
    await answering;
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
      const sent = JSON.parse(String(init.body)) as { id: string; messages: unknown[] };
      if (sent.id === THREAD) stored = sent.messages;
      if (sent.id === OTHER) { otherStored = sent.messages; otherSaves.push(texts(sent.messages)); }
      return json({});
    }
    if (path === "/api/assistants/threads") return json([thread(THREAD, []), thread(OTHER, [])]);
    if (path === `/api/assistants/threads/${THREAD}`) { const now = stored; if (held[THREAD]) waitingReads += 1; await held[THREAD]; return json({ ...thread(THREAD, now), slackMode: together }); }
    if (path.startsWith("/api/demo/")) return create();
    if (path === `/api/assistants/threads/${OTHER}`) { const now = otherStored; await held[OTHER]; return json(thread(OTHER, now)); }
    if (path.startsWith("/api/assistants/threads/")) return json(null);
    if (path === "/api/assistants/list") return json({ assistants: [] });
    return json({});
  }));
  const { ChatPage } = await import("../chat-page");
  const view = render(<ChatPage initialThreadId={THREAD} userId="u-1" {...more} />);
  await waitFor(() => expect(view.container.querySelector('[data-testid="chat-prompt-input"]')).not.toBeNull(), { timeout: 10_000 });
  // The message list sits behind a lazy boundary.
  await act(async () => {
    await import("../chat-messages-view");
    await new Promise((done) => setTimeout(done, 50));
  });
  vi.useFakeTimers({ shouldAdvanceTime: true });
  return view;
}
type View = Awaited<ReturnType<typeof mount>>;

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

/** Changes the text of the message of the person at this place to "edited". */
async function editMessage(view: View, place: number, before?: () => Promise<void>) {
  fireEvent.click(view.container.querySelectorAll('[title="Edit message"]')[place]!);
  const draft = await waitFor(() => {
    const field = view.container.querySelector("textarea");
    expect(field).not.toBeNull();
    return field as HTMLTextAreaElement;
  });
  fireEvent.change(draft, { target: { value: "edited" } });
  await before?.();
  fireEvent.keyDown(draft, { key: "Enter" });
  await pass(200);
}

async function openThread(threadId: string) {
  act(() => void window.dispatchEvent(new CustomEvent("cinatra:chat:select", { detail: { threadId } })));
  await pass(200);
}

beforeEach(() => {
  turns.length = 0;
  stored = [];
  otherStored = [{ id: "u9", role: "user", content: "another question" }];
  otherSaves.length = 0;
  delete held[THREAD]; delete held[OTHER]; create = async () => new Response("{}"); waitingReads = 0; answering = undefined;
  resolveMessageRouting.mockReset();
  resolveMessageRouting.mockResolvedValue(CINATRA);
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  vi.unstubAllGlobals();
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
    expect(on(view)).toEqual({ first: true, other: false });
    await send(view, "one more");
    await pass(500);
    view.unmount();
    await pass(500);
    expect(texts(stored)).toEqual([...texts(FIRST), "one more"]);
    expect(texts(otherStored)).toEqual(["another question"]);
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
    expect(on(view)).toEqual({ first: false, other: true });
    view.unmount();
    await pass(500);
    expect(otherSaves).toEqual([]);
    expect(texts(otherStored)).toEqual(["another question"]);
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
    expect(otherSaves).toEqual([]);
    expect(on(view)).toEqual({ first: false, other: true });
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
  /** Ends the first load of a page that was built anew. */
  let load: () => void = () => {};
  async function form(before?: Before) {
    const saved = Promise.withResolvers<boolean>();
    let pressed = 0;
    const Form = ({ submitRef }: { submitRef: { current: unknown } }) => {
      useEffect(() => {
        submitRef.current = { submit: () => { pressed += 1; return saved.promise; } };
      }, [submitRef]);
      return <p>demo form</p>;
    };
    stored = [...FIRST, { id: "a2", role: "assistant", content: `Please fill this in. [widget:demo.form:${ID}]` }];
    const view = await mount(false, { widgets: [{ id: "demo.form", label: "Demo", component: Form }] });
    await before?.();
    await send(view, "");
    return { view, started: () => pressed, end: () => saved.resolve(true) };
  }
  async function creation(answer: () => { ends: Promise<unknown>; end: () => void }, before?: Before, anew = false) {
    const { ends, end } = answer();
    let asked = 0;
    create = async () => { asked += 1; return ends; };
    stored = [...FIRST, { id: "a2", role: "assistant", content: `Ready to create. [confirm-demo:${ID}]` }];
    const wizard = {
      steps: [], stepLabels: {},
      staging: { resourceType: "demo", createTools: [], updateTools: [], resourceIdArg: "id" },
      confirmation: { resourceType: "demo", buttonLabel: "Create demo", activateEndpoint: "/api/demo/{resourceId}", successMessage: "Created." },
    };
    const page = () => mount(false, { widgetManifests: [{ id: "demo", description: "demo", wizard }] });
    let view = await page();
    if (anew) {
      // The next page starts with the list that this one leaves.
      view.unmount();
      vi.useRealTimers();
      held[THREAD] = new Promise((done) => { load = done; });
      stored = [...stored, OUTSIDE]; // written while no page was open
      view = await page();
    }
    await before?.();
    fireEvent.click(view.getByText("Create demo"));
    await pass(100);
    return { view, started: () => asked, end };
  }
  const answers = (response: () => Response) => () => {
    const { promise, resolve } = Promise.withResolvers<unknown>();
    return { ends: promise, end: () => resolve(response()) };
  };
  const answersInTwoParts = () => {
    const { promise, resolve } = Promise.withResolvers<unknown>();
    return { ends: Promise.resolve({ ok: true, json: () => promise }), end: () => resolve({}) };
  };

  it.each([
    ["a form that is saved", form],
    ["a creation", () => creation(answers(() => new Response("{}")))],
    ["a creation whose answer comes in two parts", () => creation(answersInTwoParts)],
    ["a creation that fails", () => creation(answers(() => new Response("{}", { status: 500 })))],
  ])("%s changes nothing in the conversation that was opened meanwhile", async (_step, start) => {
    // red-first-expect: to deeply equal [ 'another question' ]
    const { view, started, end } = await start();
    expect(started()).toBe(1);
    const before = texts(stored);
    await openThread(OTHER);
    end();
    await pass(1_000);
    const shown = { ...on(view), notice: NOTICE.test(view.container.textContent ?? "") };
    view.unmount();
    await pass(500);
    expect(texts(otherStored)).toEqual(["another question"]);
    expect(turns).toEqual([]);
    expect(texts(stored)).toEqual(before);
    expect(shown).toEqual({ first: false, other: true, notice: false });
  });

  it.each([
    ["a form", form],
    ["a creation", (before: Before) => creation(answers(() => new Response("{}")), before)],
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
    late.resolve();
    await pass(1_000);
    const shown = { ...on(view), edited: view.queryByText("edited") !== null };
    view.unmount();
    await pass(500);
    expect(texts(otherStored)).toEqual(["another question"]);
    expect(turns).toEqual([]);
    expect(shown).toEqual({ first: false, other: true, edited: false });
    expect(texts(stored)).toEqual(texts(FIRST));
  });

  it("a form that ends before its conversation has loaded again is never stored in the other one", async () => {
    // red-first-expect: to deeply equal []
    const { end } = await form();
    await openThread(OTHER);
    held[THREAD] = new Promise(() => {});
    await openThread(THREAD);
    end();
    await pass(500);
    await openThread(OTHER);
    await pass(500);
    expect(otherSaves).toEqual([]);
    expect(texts(otherStored)).toEqual(["another question"]);
    expect(turns).toEqual([]);
  });

  /** What another writer added to the first conversation. */
  const OUTSIDE = { id: "u3", role: "user", content: "from outside" };

  it.each([
    ["a form", form, "Configuration saved."],
    ["a creation", () => creation(answers(() => new Response("{}"))), "Created."],
  ])("%s goes on from what its conversation holds when the reader is back", async (_step, start, said) => {
    // red-first-expect: to deeply equal [ 'first question', …(5) ]
    const { view, end } = await start();
    const before = texts(stored);
    await openThread(OTHER);
    stored = [...stored, OUTSIDE];
    await openThread(THREAD);
    end();
    await pass(1_000);
    view.unmount();
    await pass(500);
    const now = [...before, "from outside", expect.stringContaining(said)];
    expect(texts(stored)).toEqual(now);
    expect(turns.map((turn) => texts(turn.messages))).toEqual([now]);
    expect(texts(otherStored)).toEqual(["another question"]);
  });

  it("a form keeps a message that was sent while it was saved", async () => {
    // red-first-expect: to deeply equal [ 'first question', …(5) ]
    const { view, end } = await form();
    const before = texts(stored);
    await send(view, "meanwhile");
    end();
    await pass(1_000);
    view.unmount();
    await pass(500);
    expect(texts(stored)).toEqual([...before, "meanwhile", "Configuration saved."]);
  });

  const awayAndBack = async () => {
    await openThread(OTHER);
    await openThread(THREAD);
  };
  it.each([
    ["a form", () => form(awayAndBack), "Configuration saved."],
    ["a creation", () => creation(answers(() => new Response("{}")), awayAndBack), "Created."],
    ["a message", async () => {
      const { view } = await form(awayAndBack);
      return { view, end: () => press(view, "one more") };
    }, "one more"],
  ])("%s keeps what a read has brought and the page has not drawn yet", async (_step, start, said) => {
    // red-first-expect: to deeply equal [ 'first question', …(5) ]
    const { view, end } = await start();
    const before = texts(stored);
    stored = [...stored, OUTSIDE];
    const late = Promise.withResolvers<void>();
    held[THREAD] = late.promise;
    await pass(3_100);
    expect(waitingReads).toBeGreaterThan(0);
    delete held[THREAD];
    // One act: nothing is drawn before both have happened.
    await act(async () => {
      late.resolve();
      await vi.advanceTimersByTimeAsync(50);
      end();
      await vi.advanceTimersByTimeAsync(50);
    });
    await pass(1_000);
    view.unmount();
    await pass(500);
    expect(texts(stored)).toEqual([...before, "from outside", expect.stringContaining(said)]);
  });

  // The person's own line is lost here: the first load replaces the list (cinatra#8195).
  it.each([
    ["a creation ends", async (_view: View, end: () => void) => end()],
    ["a message is sent", async (view: View) => send(view, "own line")],
  ])("the first load of a page built anew brings what others wrote, also when %s before it", async (_step, step) => {
    // red-first-pin: the first load of a page built anew brings what others wrote, also when a creation ends
    // red-first-pin: the first load of a page built anew brings what others wrote, also when a message is sent
    const { view, end } = await creation(answers(() => new Response("{}")), undefined, true);
    await step(view, end);
    await pass(100);
    load();
    delete held[THREAD];
    await pass(1_000);
    await send(view, "one more");
    view.unmount();
    await pass(500);
    expect(texts(stored)).toEqual(expect.arrayContaining(["from outside", "one more"]));
  });

  /** A regular read of the first conversation that has started and not answered. */
  async function readUnderWay(together: boolean) {
    stored = FIRST;
    const view = await mount(together);
    await openThread(OTHER);
    await openThread(THREAD);
    const late = Promise.withResolvers<void>();
    held[THREAD] = late.promise;
    await pass(3_100);
    expect(waitingReads).toBe(1);
    delete held[THREAD];
    return { view, answer: () => late.resolve() };
  }

  it.each(LAYOUTS)("an old regular read does not bring back what was removed meanwhile (%s)", async (_layout, together) => {
    // red-first-expect: to deeply equal [ 'shortened' ]
    const { view, answer } = await readUnderWay(together);
    await openThread(OTHER);
    stored = [{ id: "u4", role: "user", content: "shortened" }];
    await openThread(THREAD);
    answer();
    await pass(1_000);
    const shown = view.queryByText("first question") !== null;
    view.unmount();
    await pass(500);
    expect(texts(stored)).toEqual(["shortened"]);
    expect(shown).toBe(false);
  });

  it.each(LAYOUTS)("an old regular read does not undo an edit (%s)", async (_layout, together) => {
    // red-first-expect: to deeply equal [ 'edited' ]
    const { view, answer } = await readUnderWay(together);
    await editMessage(view, 0);
    answer();
    await pass(1_000);
    view.unmount();
    await pass(500);
    expect(texts(stored)).toEqual(["edited"]);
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
    await pass(6_000);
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
    expect(texts(stored).at(-1)).toBe("Configuration saved.");
    expect(turns.map((turn) => turn.threadId)).toEqual([THREAD]);
  });

  it("a creation goes on in its own conversation", async () => {
    // red-first-pin: a creation goes on in its own conversation
    const { end } = await creation(answers(() => new Response("{}")));
    end();
    await pass(1_000);
    expect(texts(stored).at(-1)).toContain("Created.");
    expect(turns.map((turn) => turn.threadId)).toEqual([THREAD]);
  });
});

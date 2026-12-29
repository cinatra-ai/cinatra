// @vitest-environment jsdom
// red-first-expect: to have a length of +0 but got 1
/**
 * The wait for an assistant that answers through an outside service, on the
 * mounted page (cinatra#7877): it belongs to one message in one conversation.
 */
import React from "react";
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

type Turn = { threadId: string; messages: unknown; ui: { updateMessages: (update: (prev: unknown[]) => unknown[]) => void } };
/** What the server has stored of the conversation. */
let stored: unknown[] = [];
/** Set: a save stays open until this ends. */
let saving: Promise<void> | undefined;
/** Set: a read of the conversation is answered after this, with what was stored before. */
let reading: Promise<void> | undefined;
/** Set: runs before a save is stored, and can refuse it. */
let beforeSave: ((sent: string) => Promise<void>) | undefined;
/** The test is over: a save that it left open must not hold those of the next one. */
let over = Promise.withResolvers<void>();
/** The turns that Cinatra was asked to answer. */
const turns: Turn[] = [];
/** Set: an answer of Cinatra runs until this ends. */
let answering: Promise<void> | undefined;
/** Every save of the first conversation, in the order in which they were sent. */
type Saved = { activeAssistantHandle?: string; messages: Array<{ content: string; mentionState?: Record<string, string> }> };
const saves: Saved[] = [];
vi.mock("../ag-ui-chat-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ag-ui-chat-client")>()),
  ensureAssistantChatWireNegotiated: vi.fn(async () => true),
  driveAssistantChatTurn: vi.fn(async (turn: Turn) => {
    const id = `a-cinatra-${turns.push(turn)}`;
    await answering;
    turn.ui.updateMessages((prev) => [...prev, { id, role: "assistant", content: "an answer of Cinatra" }]);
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

import { EXTERNAL_TAKEOVER_MS } from "../chat-routing";
import { RUN_ID_SETTLE_TIMEOUT_MS } from "../turn-stream-registry";

const THREAD = "thr-one";
const OTHER = "thr-other";
const thread = (id: string, messages: unknown[]) => ({
  id, title: id, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z", messages,
});
/** The answer to "who answers?": an assistant behind an outside service. */
const OUTSIDE = {
  shouldCallLlm: false,
  activeHandle: "acme",
  externalMentions: [{ handle: "acme", assistantUserId: "id-acme", offset: 0, length: 5 }],
};

/** The same while Cinatra is paused: another assistant takes part, and nobody is waited for. */
const PAUSED = { ...OUTSIDE, activeHandle: undefined, isBroadcast: true };

/** `together`: the layout in which several assistants take part. */
async function mount(together = false) {
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url);
    const json = (value: unknown) => new Response(JSON.stringify(value));
    if (path === "/api/assistants/threads" && init?.method === "POST") {
      const sent = JSON.parse(String(init.body)) as { id: string; messages: unknown[] };
      if (sent.id === THREAD) saves.push(sent as unknown as Saved);
      await Promise.race([over.promise, saving]);
      await Promise.race([over.promise, beforeSave?.(String(init.body))]);
      if (sent.id === THREAD) stored = sent.messages;
      return json({});
    }
    if (path === "/api/assistants/threads") return json([thread(THREAD, []), thread(OTHER, [])]);
    if (path === `/api/assistants/threads/${THREAD}`) {
      const answer = json({ ...thread(THREAD, stored), slackMode: together });
      await reading;
      return answer;
    }
    if (path === `/api/assistants/threads/${OTHER}`) return json(thread(OTHER, [{ id: "u9", role: "user", content: "another question" }]));
    if (path.startsWith("/api/assistants/threads/")) return json(null);
    if (path === "/api/assistants/list") return json({ assistants: [] });
    return json({});
  }));
  const { ChatPage } = await import("../chat-page");
  const view = render(<ChatPage initialThreadId={THREAD} userId="u-1" />);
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
const passTheWait = () => pass(EXTERNAL_TAKEOVER_MS + 100);

async function send(view: View, text: string) {
  const editor = Array.from(view.container.querySelectorAll<HTMLElement>('[data-testid="chat-prompt-input"]')).at(-1)!;
  editor.textContent = text;
  fireEvent.input(editor);
  fireEvent.keyDown(editor, { key: "Enter" });
  await pass(100);
}

/** The field for the edit of a message can be open before an answer starts; `meanwhile` runs between the two. */
async function submitEdit(view: View, text: string, place = 0, meanwhile?: () => Promise<void>) {
  fireEvent.click(view.container.querySelectorAll('[title="Edit message"]')[place]!);
  const draft = await waitFor(() => {
    const field = view.container.querySelector("textarea");
    expect(field).not.toBeNull();
    return field as HTMLTextAreaElement;
  });
  await meanwhile?.();
  fireEvent.change(draft, { target: { value: text } });
  fireEvent.keyDown(draft, { key: "Enter" });
  await pass(200);
}

async function editTo(view: View, text: string) {
  await submitEdit(view, text);
  expect(view.getByText(text)).toBeTruthy();
}

/** The router builds the page anew while the reader stays. */
async function rebuild(view: View) {
  const { ChatPage } = await import("../chat-page");
  await act(async () => view.rerender(<ChatPage key="rebuilt" initialThreadId={THREAD} userId="u-1" />));
  await pass(200);
}

async function openThread(threadId: string) {
  act(() => void window.dispatchEvent(new CustomEvent("cinatra:chat:select", { detail: { threadId } })));
  await pass(200);
}

beforeEach(() => {
  over = Promise.withResolvers<void>();
  turns.length = 0;
  saves.length = 0;
  answering = undefined;
  reading = undefined;
  stored = [];
  saving = undefined;
  beforeSave = undefined;
  resolveMessageRouting.mockReset();
  resolveMessageRouting.mockResolvedValue(OUTSIDE);
});

afterEach(async () => {
  vi.useRealTimers();
  cleanup();
  over.resolve();
  await new Promise((done) => setTimeout(done, 20));
  vi.unstubAllGlobals();
});

describe("the wait for an assistant behind an outside service", () => {
  it("ends with Cinatra's answer when that assistant stays silent", async () => {
    // red-first-pin: ends with Cinatra's answer when that assistant stays silent
    const view = await mount();
    await send(view, "@acme what is new?");
    expect(turns).toHaveLength(0);
    await passTheWait();
    expect(turns).toHaveLength(1);
    expect(turns[0].threadId).toBe(THREAD);
    await passTheWait();
    expect(turns).toHaveLength(1);
  });

  it("ends when the page is left", async () => {
    const view = await mount();
    await send(view, "@acme what is new?");
    view.unmount();
    await passTheWait();
    expect(turns).toHaveLength(0);
  });

  it("ends when another conversation is opened, also when the reader comes back", async () => {
    const view = await mount();
    await send(view, "@acme what is new?");
    await openThread(OTHER);
    expect(view.getByText("another question")).toBeTruthy();
    await openThread(THREAD);
    await passTheWait();
    expect(turns).toHaveLength(0);
  });

  it.each([
    ["the page is left", async (view: View) => view.unmount()],
    ["another conversation is opened", async () => openThread(OTHER)],
    ["the message is edited", async (view: View) => {
      resolveMessageRouting.mockResolvedValue(PAUSED);
      await editTo(view, "@acme never mind");
    }],
  ])("does not start when %s while it is open who answers", async (_what, leave) => {
    const asked = Promise.withResolvers<unknown>();
    resolveMessageRouting.mockReturnValueOnce(asked.promise);
    const view = await mount(true);
    await send(view, "@acme what is new?");
    await leave(view);
    asked.resolve(OUTSIDE);
    await pass(100);
    await passTheWait();
    expect(turns).toHaveLength(0);
  });

  it("ends when its message is edited, and nobody answers for a paused assistant", async () => {
    const view = await mount(true);
    await send(view, "@acme what is new?");
    resolveMessageRouting.mockResolvedValue(PAUSED);
    await editTo(view, "@acme never mind");
    await passTheWait();
    expect(turns).toHaveLength(0);
  });

  it("starts anew for the edited message, so that Cinatra answers the new text", async () => {
    const view = await mount(true);
    await send(view, "@acme what is new?");
    await pass(EXTERNAL_TAKEOVER_MS - 5_000);
    await editTo(view, "@acme what is old?");
    await pass(10_000);
    expect(turns).toHaveLength(0);
    await passTheWait();
    expect(turns).toHaveLength(1);
    expect(JSON.stringify(turns[0].messages)).toContain("what is old?");
    expect(JSON.stringify(turns[0].messages)).not.toContain("what is new?");
  });

  it("goes on in a page that is built anew while the reader stays", async () => {
    // red-first-pin: goes on in a page that is built anew while the reader stays
    const view = await mount();
    await send(view, "@acme what is new?");
    await rebuild(view);
    expect(turns).toHaveLength(0);
    await passTheWait();
    expect(turns).toHaveLength(1);
    expect(JSON.stringify(turns[0].messages)).toContain("what is new?");
    await passTheWait();
    expect(turns).toHaveLength(1);
  });

  it("starts in the page that was built anew while it was open who answers", async () => {
    // red-first-pin: starts in the page that was built anew while it was open who answers
    const asked = Promise.withResolvers<unknown>();
    resolveMessageRouting.mockReturnValueOnce(asked.promise);
    const view = await mount();
    await send(view, "@acme what is new?");
    await rebuild(view);
    asked.resolve(OUTSIDE);
    await pass(100);
    await passTheWait();
    expect(turns).toHaveLength(1);
  });

  it.each([
    ["the page is left", async (view: View) => view.unmount()],
    ["another conversation is opened", async () => openThread(OTHER)],
    ["the message is edited", async (view: View) => {
      resolveMessageRouting.mockResolvedValue(PAUSED);
      await editTo(view, "@acme never mind");
    }],
  ])("ends in the page that was built anew when %s", async (_what, leave) => {
    const view = await mount(true);
    await send(view, "@acme what is new?");
    await rebuild(view);
    await leave(view);
    await passTheWait();
    expect(turns).toHaveLength(0);
  });

  it.each([
    ["an assistant behind an outside service", OUTSIDE],
    ["Cinatra", { shouldCallLlm: true, activeHandle: "cinatra" }],
  ])("a text for %s that was edited again before it was saved is never answered", async (_who, first) => {
    const view = await mount(true);
    await send(view, "@acme what is new?");
    const save = Promise.withResolvers<void>();
    saving = save.promise;
    resolveMessageRouting.mockImplementation(async (text: string) =>
      text.includes("old") ? first : PAUSED);
    await submitEdit(view, "@acme what is old?");
    await submitEdit(view, "@acme never mind");
    saving = undefined;
    save.resolve();
    await pass(300);
    expect(view.getByText("@acme never mind")).toBeTruthy();
    await passTheWait();
    expect(turns).toHaveLength(0);
  });

  it("an edit takes back what stands in the list from there on, not an answer that runs for a kept message", async () => {
    // red-first-expect: Cannot read properties of undefined
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}")));
    const { editAndResend } = await import("../message-edit-flow");
    const list = ["kept", "edited", "below"].map((id) => ({ id, role: "user" as const, content: id }));
    const takeBack = vi.fn();
    await editAndResend({
      messages: list, currentMessages: () => list, setMessages: () => {}, isSlackMode: false, hasActiveStream: false,
      removableTurnIds: () => ["answer-to-kept"], removableRunIds: () => [], condemnedTurnIds: () => [],
      settleRemovableRunIds: async () => {}, activeThreadId: THREAD, currentThreadId: () => THREAD,
      loadedThreadCreatedAt: () => null, threads: [], setActiveAssistantHandle: () => {}, taggedAssistantUserIds: [],
      pausedParticipants: [], assistantHandleMap: new Map(), streamResponse: async () => {},
      takeBack, isTakenBack: () => false, rememberMentions: () => {}, waitForExternalReply: () => {},
    } as unknown as Parameters<typeof editAndResend>[0], "edited", "a new text");
    expect([...takeBack.mock.calls[0]![0]]).toEqual(["edited", "below"]);
  });

  it.each([
    ["one assistant is asked", OUTSIDE, false],
    ["Cinatra is paused", PAUSED, false],
    ["the message was edited", OUTSIDE, true],
  ])(
    "a page that is built anew before it is known who answers still asks the outside assistant, when %s", async (_what, routed, edited) => {
      // red-first-expect: to deeply equal { 'id-acme': 'pending' }
      const asked = Promise.withResolvers<unknown>();
      const view = await mount(true);
      if (edited) await send(view, "@acme what is old?");
      resolveMessageRouting.mockReturnValueOnce(asked.promise);
      await (edited ? editTo : send)(view, "@acme what is new?");
      await rebuild(view);
      asked.resolve(routed);
      await pass(500);
      // What the service reads: the stored message that waits for its answer.
      const [message] = stored as { mentionState?: unknown }[];
      expect(message.mentionState).toEqual({ "id-acme": "pending" });

      stored = [
        { ...message, mentionState: { "id-acme": "handled" } },
        { id: "a1", role: "assistant", content: "from outside", authorUserId: "id-acme" },
      ];
      await pass(4_000);
      expect(view.getByText("from outside")).toBeTruthy();
      await passTheWait();
      expect(turns).toHaveLength(0);
    });

  it("keeps asking the outside assistant when the page is built anew before the message was stored with it", async () => {
    // red-first-expect: to deeply equal { 'id-acme': 'pending' }
    const asked = Promise.withResolvers<unknown>();
    resolveMessageRouting.mockReturnValueOnce(asked.promise);
    const view = await mount(true);
    await send(view, "@acme what is new?");
    const save = Promise.withResolvers<void>();
    saving = save.promise;
    asked.resolve(OUTSIDE);
    await pass(100);
    await rebuild(view);
    saving = undefined;
    save.resolve();
    await pass(200);
    resolveMessageRouting.mockResolvedValue(PAUSED);
    await send(view, "@acme and this?");
    await pass(200);
    expect(stored).toHaveLength(2);
    expect((stored[0] as { mentionState?: unknown }).mentionState).toEqual({ "id-acme": "pending" });
  });

  it("a text that was edited again is not stored again when the page is left", async () => {
    // red-first-expect: to contain 'never mind'
    const view = await mount(true);
    await send(view, "@acme what is new?");
    resolveMessageRouting.mockResolvedValue(PAUSED);
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    saving = first.promise;
    await submitEdit(view, "@acme what is old?");
    await submitEdit(view, "@acme never mind");
    saving = second.promise;
    first.resolve();
    await pass(200);
    expect(JSON.stringify(stored)).toContain("what is old?");
    view.unmount();
    saving = undefined;
    second.resolve();
    await pass(200);
    expect(JSON.stringify(stored)).toContain("never mind");
    expect(JSON.stringify(stored)).not.toContain("what is old?");
  });

  it("an edit that could not be saved does not store the old text over the edit after it", async () => {
    // red-first-expect: to contain 'never mind'
    const view = await mount(true);
    await send(view, "@acme what is new?");
    resolveMessageRouting.mockResolvedValue(PAUSED);
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    beforeSave = async (sent) => {
      if (sent.includes("never mind")) return second.promise;
      if (!sent.includes("what is old?")) return;
      await first.promise;
      throw new Error("offline");
    };
    await submitEdit(view, "@acme what is old?");
    await submitEdit(view, "@acme never mind");
    first.resolve();
    await pass(200);
    view.unmount();
    second.resolve();
    await pass(200);
    expect(JSON.stringify(stored)).toContain("never mind");
  });

  /** What each save says about the message with this text: whom it asks. */
  const askedIn = (text: string) => saves.flatMap(({ messages }) => messages.filter((m) => m.content === text).map((m) => m.mentionState ?? null));
  const ASKS = { "id-acme": "pending" };
  async function answerThatRuns(view: View) {
    const answer = Promise.withResolvers<void>();
    answering = answer.promise;
    resolveMessageRouting.mockResolvedValueOnce({ shouldCallLlm: true, activeHandle: "cinatra" });
    await send(view, "a question for Cinatra");
    expect(turns).toHaveLength(1);
    return () => { answering = undefined; answer.resolve(); };
  }

  it.each([["sent", false], ["edited", true]] as const)("the wait of a message that is %s while another answer runs starts when that answer has ended and the assistant is asked", async (_what, edited) => {
    // red-first-expect: to have a length of 1 but got 2
    const view = await mount(true);
    let end = () => {};
    if (edited) {
      await send(view, "@acme an old text");
      await submitEdit(view, "@acme what is new?", 0, async () => { end = await answerThatRuns(view); });
      await pass(RUN_ID_SETTLE_TIMEOUT_MS); // the edit removes the question whose answer runs
    } else {
      end = await answerThatRuns(view);
      await send(view, "@acme what is new?");
    }
    await pass(EXTERNAL_TAKEOVER_MS + 5_000);
    expect(turns).toHaveLength(1);
    expect(new Set(askedIn("@acme what is new?"))).toEqual(new Set([null])); // not asked: its answer would be saved over
    end();
    await pass(500);
    expect(askedIn("@acme what is new?").at(-1)).toEqual(ASKS);
    await rebuild(view); // the answer to the other message is the last one there too, and does not end the wait
    await pass(EXTERNAL_TAKEOVER_MS - 1_500);
    expect(turns).toHaveLength(1);
    await pass(2_000);
    expect(turns).toHaveLength(2);
  });

  it("an assistant that is asked after another answer has ended can still answer", async () => {
    // red-first-expect: to deeply equal [ 'a question for Cinatra', …(3) ]
    const view = await mount(true);
    const end = await answerThatRuns(view);
    await send(view, "@acme what is new?");
    await pass(EXTERNAL_TAKEOVER_MS + 5_000);
    end();
    await pass(500);
    expect(askedIn("@acme what is new?").at(-1)).toEqual(ASKS);
    stored = [...stored, { id: "a-acme", role: "assistant", content: "the news" }];
    await pass(3_500); // the regular read brings it
    expect(view.getByText("the news")).toBeTruthy();
    await passTheWait();
    expect(saves.at(-1)!.messages.map((m) => m.content)).toEqual(["a question for Cinatra", "@acme what is new?", "an answer of Cinatra", "the news"]);
    expect(turns).toHaveLength(1);
  });

  it.each([["sent", false], ["edited", true]] as const)("the wait of a message that is %s counts from the moment when it is stored with the assistant that it asks", async (_what, edited) => {
    // red-first-expect: to have a length of +0 but got 1
    const view = await mount(true);
    if (edited) await send(view, "@acme an old text");
    const save = Promise.withResolvers<void>();
    beforeSave = async (sent) => { if (sent.includes("what is new?") && sent.includes("pending")) await save.promise; };
    await (edited ? editTo : send)(view, "@acme what is new?");
    await pass(10_000);
    save.resolve();
    await pass(EXTERNAL_TAKEOVER_MS - 1_000);
    expect(turns).toHaveLength(0);
    await pass(2_000);
    expect(turns).toHaveLength(1);
  });

  it.each([["during the wait", 10_000, EXTERNAL_TAKEOVER_MS], ["after it", EXTERNAL_TAKEOVER_MS + 2_000, EXTERNAL_TAKEOVER_MS + 2_000]] as const)(
    "the wait counts from its start when that save fails %s", async (_when, failsAfter, answeredAfter) => {
      // red-first-pin: the wait counts from its start when that save fails during the wait
      // red-first-expect: to have a length of +0 but got 1
      const view = await mount(true);
      const ended = Promise.withResolvers<void>();
      beforeSave = async (sent) => { if (sent.includes("pending")) await ended.promise; };
      setTimeout(() => ended.reject(new Error("offline")), failsAfter);
      await send(view, "@acme what is new?");
      await pass(answeredAfter - 1_000);
      expect(turns).toHaveLength(0);
      await pass(2_000);
      expect(turns).toHaveLength(1);
    });

  it.each([["its load before its save", false], ["its save before its load", true]] as const)(
    "the wait of a page that was built anew ends when it gets %s, and draws after both", async (_order, saveFirst) => {
      // red-first-expect: to deeply equal { 'id-acme': 'pending' }
      const asked = Promise.withResolvers<unknown>();
      const load = Promise.withResolvers<void>();
      const save = Promise.withResolvers<void>();
      const view = await mount();
      resolveMessageRouting.mockReturnValueOnce(asked.promise);
      await send(view, "@acme what is new?");
      reading = load.promise;
      beforeSave = async (sent) => { if (sent.includes("pending")) await save.promise; };
      await rebuild(view);
      asked.resolve(OUTSIDE);
      await pass(200);
      expect(askedIn("@acme what is new?").at(-1)).toEqual(ASKS); // that save is still open
      await act(async () => {
        for (const answer of saveFirst ? [save, load] : [load, save]) {
          answer.resolve();
          await vi.advanceTimersByTimeAsync(20);
        }
      });
      await passTheWait();
      expect(turns).toHaveLength(1);
      expect(askedIn("@acme what is new?").at(-1)).toEqual(ASKS);
    });

  it("an edit that waits is not saved behind a later one of a message below it", async () => {
    // red-first-expect: not to contain 'edited first'
    const asked = Promise.withResolvers<unknown>();
    const view = await mount(true);
    resolveMessageRouting.mockReturnValueOnce(asked.promise);
    await send(view, "the upper question");
    resolveMessageRouting.mockResolvedValue(PAUSED);
    await send(view, "@acme the lower one");
    // Both fields are opened before the answer to the upper one starts.
    fireEvent.click(view.container.querySelectorAll('[title="Edit message"]')[0]!);
    await pass(50);
    fireEvent.click([...view.container.querySelectorAll('[title="Edit message"]')].at(-1)!);
    await pass(50);
    const fields = [...view.container.querySelectorAll("textarea")];
    expect(fields).toHaveLength(2);
    answering = new Promise(() => {});
    asked.resolve({ shouldCallLlm: true, activeHandle: "cinatra" });
    await pass(200);
    expect(turns).toHaveLength(1); // it has no run id, so the edit of its question waits
    fireEvent.change(fields[0], { target: { value: "edited first" } });
    fireEvent.keyDown(fields[0], { key: "Enter" });
    await pass(200);
    fireEvent.change(fields[1], { target: { value: "edited later" } });
    fireEvent.keyDown(fields[1], { key: "Enter" });
    await pass(RUN_ID_SETTLE_TIMEOUT_MS + 500);
    expect(JSON.stringify(saves)).toContain("edited later");
    expect(JSON.stringify(saves)).not.toContain("edited first");
    expect(JSON.stringify(stored)).toContain("the upper question");
  });

  it.each([["is found", false], ["cannot be found", true]] as const)("a text that was edited again while it %s who answers changes nothing", async (_what, fails) => {
    // red-first-expect: to deeply equal []
    const view = await mount(true);
    resolveMessageRouting.mockResolvedValue(PAUSED);
    await send(view, "@acme what is new?");
    const asked = Promise.withResolvers<unknown>();
    resolveMessageRouting.mockReturnValueOnce(asked.promise);
    await editTo(view, "@late what is old?");
    await editTo(view, "@acme never mind");
    if (fails) asked.reject(new Error("offline")); else asked.resolve({ ...OUTSIDE, activeHandle: "late" });
    await pass(300);
    await send(view, "@acme and this?");
    await passTheWait();
    expect(saves.filter((save) => save.activeAssistantHandle === "late")).toEqual([]);
    expect(turns).toEqual([]);
  });

  it("in the ordinary layout, an edited message is answered once", async () => {
    // red-first-pin: in the ordinary layout, an edited message is answered once
    const view = await mount();
    await send(view, "@acme what is new?");
    await editTo(view, "@acme what is old?");
    await passTheWait();
    expect(turns).toHaveLength(1);
    expect(JSON.stringify(turns[0].messages)).toContain("what is old?");
  });
});

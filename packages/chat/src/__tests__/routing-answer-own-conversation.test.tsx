// @vitest-environment jsdom
/**
 * The answer to "who answers this message?", on the mounted page (cinatra#8188):
 * it belongs to one message in one conversation.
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

type Turn = { threadId: string; messages: unknown };
/** What the server has stored of the conversation. */
let stored: unknown[] = [];
/** Set: runs before a save is stored. */
let beforeSave: ((sent: string) => Promise<void>) | undefined;
/** The turns that Cinatra was asked to answer. */
const turns: Turn[] = [];
vi.mock("../ag-ui-chat-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ag-ui-chat-client")>()),
  ensureAssistantChatWireNegotiated: vi.fn(async () => true),
  driveAssistantChatTurn: vi.fn(async (turn: Turn) => {
    turns.push(turn);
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
/** The same assistant beside others: nobody is waited for. */
const TOGETHER = { ...OUTSIDE, activeHandle: undefined, isBroadcast: true };
/** The same: Cinatra. */
const CINATRA = { shouldCallLlm: true, chatEndpoint: "/api/assistants/chat" };

/** Who takes part in the first conversation, as it is stored. */
let takesPart: string[] = [];

/** `together`: the layout in which several assistants take part. */
async function mount(together = false, initialThreadId = THREAD) {
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url);
    const json = (value: unknown) => new Response(JSON.stringify(value));
    if (path === "/api/assistants/threads" && init?.method === "POST") {
      const sent = JSON.parse(String(init.body)) as { id: string; messages: unknown[] };
      await beforeSave?.(String(init.body));
      if (sent.id === THREAD) stored = sent.messages;
      return json({});
    }
    if (path === "/api/assistants/threads") return json([thread(THREAD, []), thread(OTHER, [])]);
    if (path === `/api/assistants/threads/${THREAD}`) return json({ ...thread(THREAD, stored), slackMode: together, taggedAssistantUserIds: takesPart });
    if (path === `/api/assistants/threads/${OTHER}`) return json(thread(OTHER, [{ id: "u9", role: "user", content: "another question" }]));
    if (path.startsWith("/api/assistants/threads/")) return json(null);
    if (path === "/api/assistants/list") return json({ assistants: [] });
    return json({});
  }));
  const { ChatPage } = await import("../chat-page");
  const view = render(<ChatPage initialThreadId={initialThreadId} userId="u-1" />);
  await waitFor(() => expect(view.container.querySelector('[data-testid="chat-prompt-input"]')).not.toBeNull(), { timeout: 10_000 });
  // The message list sits behind a lazy boundary.
  await act(async () => {
    await import("../chat-messages-view");
    await new Promise((done) => setTimeout(done, 50));
  });
  // Once: a second clock would drop the timers of the page before.
  if (!vi.isFakeTimers()) vi.useFakeTimers({ shouldAdvanceTime: true });
  return view;
}
type View = Awaited<ReturnType<typeof mount>>;

const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

async function send(view: View, text: string) {
  const editor = Array.from(view.container.querySelectorAll<HTMLElement>('[data-testid="chat-prompt-input"]')).at(-1)!;
  editor.textContent = text;
  fireEvent.input(editor);
  fireEvent.keyDown(editor, { key: "Enter" });
  await pass(100);
}

async function submitEdit(view: View, text: string) {
  fireEvent.click(view.container.querySelectorAll('[title="Edit message"]')[0]!);
  const draft = await waitFor(() => {
    const field = view.container.querySelector("textarea");
    expect(field).not.toBeNull();
    return field as HTMLTextAreaElement;
  });
  fireEvent.change(draft, { target: { value: text } });
  fireEvent.keyDown(draft, { key: "Enter" });
  await pass(200);
}

async function openThread(threadId: string) {
  act(() => void window.dispatchEvent(new CustomEvent("cinatra:chat:select", { detail: { threadId } })));
  await pass(200);
}

// The message list is a lazy part of the column: loaded here, its first load is inside no wait (cinatra#8802).
await import("../chat-messages-view");

beforeEach(() => {
  turns.length = 0;
  stored = [];
  takesPart = [];
  beforeSave = undefined;
  resolveMessageRouting.mockReset();
  resolveMessageRouting.mockResolvedValue(CINATRA);
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  vi.unstubAllGlobals();
});

/** Send a message, and keep it open who answers it. */
async function sendUndecided(view: View, text: string) {
  const asked = Promise.withResolvers<unknown>();
  resolveMessageRouting.mockReturnValueOnce(asked.promise);
  await send(view, text);
  return async (answer: unknown) => {
    asked.resolve(answer);
    await pass(100);
  };
}

describe("the answer to who answers a message", () => {
  it("adds nobody to the conversation that was opened meanwhile", async () => {
    // red-first-expect: to deeply equal []
    const view = await mount(true);
    const answer = await sendUndecided(view, "@acme what is new?");
    await openThread(OTHER);
    await answer(TOGETHER);
    await send(view, "and here?");
    const [text, threadId, , { taggedAssistantUserIds }] = resolveMessageRouting.mock.calls.at(-1)!;
    expect([text, threadId]).toEqual(["and here?", OTHER]);
    expect(taggedAssistantUserIds).toEqual([]);
  });

  it("does not change who answers in the conversation that was opened meanwhile", async () => {
    // red-first-expect: to be undefined
    const view = await mount(true);
    const answer = await sendUndecided(view, "@acme what is new?");
    await openThread(OTHER);
    await answer({ ...TOGETHER, activeHandle: "acme" });
    await send(view, "and here?");
    const [text, threadId, activeHandle] = resolveMessageRouting.mock.calls.at(-1)!;
    expect([text, threadId]).toEqual(["and here?", OTHER]);
    expect(activeHandle).toBeUndefined();
  });

  it("starts no turn in the conversation that was opened meanwhile", async () => {
    // red-first-expect: to deeply equal []
    const view = await mount();
    const answer = await sendUndecided(view, "what is new?");
    await openThread(OTHER);
    await answer(CINATRA);
    expect(turns).toEqual([]);
  });

  it.each([["an outside assistant", OUTSIDE], ["Cinatra", CINATRA]])(
    "does not bring back a message that was edited meanwhile, when it is %s", async (_who, who) => {
      // red-first-expect: to contain 'never mind'
      const view = await mount(true);
      const answer = await sendUndecided(view, "@acme what is new?");
      const edit = Promise.withResolvers<void>();
      beforeSave = async (sent) => {
        if (sent.includes("never mind")) await edit.promise;
      };
      await submitEdit(view, "never mind");
      await answer(who);
      expect(turns).toEqual([]);
      view.unmount();
      edit.resolve();
      await pass(200);
      expect(JSON.stringify(stored)).toContain("never mind");
      expect(JSON.stringify(stored)).not.toContain("what is new?");
    },
  );

  it.each([
    ["another conversation is opened", async () => openThread(OTHER)],
    ["the message is edited", async (view: View) => {
      resolveMessageRouting.mockResolvedValue(TOGETHER);
      await submitEdit(view, "never mind");
    }],
  ])("starts no turn after the wait for an outside assistant when %s", async (_what, leave) => {
    // red-first-expect: to deeply equal []
    const view = await mount(true);
    resolveMessageRouting.mockResolvedValueOnce(OUTSIDE);
    await send(view, "@acme what is new?");
    await leave(view);
    await pass(EXTERNAL_TAKEOVER_MS + 100);
    expect(turns).toEqual([]);
  });

  it.each([["before it is known who answers", CINATRA], ["during the wait for an outside assistant", OUTSIDE]])(
    "starts no turn when the page itself is replaced by another conversation %s", async (_when, who) => {
      // red-first-expect: to deeply equal []
      const view = await mount(true);
      const answer = await sendUndecided(view, "@acme what is new?");
      if (who === OUTSIDE) await answer(who);
      view.unmount();
      await mount(true, OTHER);
      if (who === CINATRA) await answer(who);
      await pass(EXTERNAL_TAKEOVER_MS + 100);
      expect(turns).toEqual([]);
    },
  );

  it.each([["before it is known who answers", CINATRA], ["during the wait for an outside assistant", OUTSIDE]])(
    "starts its turn when the page is built anew for the same conversation %s", async (_when, who) => {
      // red-first-pin: built anew for the same conversation before it is known who answers
      // red-first-pin: built anew for the same conversation during the wait for an outside assistant
      const view = await mount(true);
      const answer = await sendUndecided(view, "@acme what is new?");
      if (who === OUTSIDE) await answer(who);
      view.unmount();
      await mount(true);
      if (who === CINATRA) await answer(who);
      await pass(EXTERNAL_TAKEOVER_MS + 100);
      expect(turns.map((turn) => turn.threadId)).toEqual([THREAD]);
    },
  );

  it.each([["before it is known who answers", CINATRA], ["during the wait for an outside assistant", OUTSIDE]])(
    "starts no turn from a page that showed another conversation, when a new page is back in the first one %s", async (_when, who) => {
      // red-first-expect: to deeply equal []
      const view = await mount(true);
      const answer = await sendUndecided(view, "@acme what is new?");
      if (who === OUTSIDE) await answer(who);
      await openThread(OTHER);
      view.unmount();
      await mount(true);
      if (who === CINATRA) await answer(who);
      await pass(EXTERNAL_TAKEOVER_MS + 100);
      expect(turns).toEqual([]);
    },
  );

  it("lets Cinatra answer after the wait for an outside assistant when the reader stayed", async () => {
    // red-first-pin: lets Cinatra answer after the wait for an outside assistant when the reader stayed
    const view = await mount(true);
    resolveMessageRouting.mockResolvedValueOnce(OUTSIDE);
    await send(view, "@acme what is new?");
    expect(turns).toEqual([]);
    await pass(EXTERNAL_TAKEOVER_MS + 100);
    expect(turns.map((turn) => turn.threadId)).toEqual([THREAD]);
  });

  it("is applied when the reader is still there, or is back", async () => {
    // red-first-pin: is applied when the reader is still there, or is back
    const view = await mount(true);
    const answer = await sendUndecided(view, "what is new?");
    await openThread(OTHER);
    await openThread(THREAD);
    await answer(CINATRA);
    expect(turns.map((turn) => turn.threadId)).toEqual([THREAD]);
  });
});

describe("a message that asks an outside assistant", () => {
  const WAITING = "Waiting for @acme";
  /** Every question that was asked: the text, the conversation, and the message that is told on. */
  const asks = () => resolveMessageRouting.mock.calls.map((call) => [call[0], call[1], call[4]]);
  const idOf = (at: number) => (stored[at] as { id: string }).id;

  it("is stored before it is asked who answers, and names the stored message", async () => {
    // red-first-expect: expected 1 to be +0
    const view = await mount(true);
    const save = Promise.withResolvers<void>();
    beforeSave = () => save.promise;
    resolveMessageRouting.mockResolvedValueOnce(OUTSIDE);
    await send(view, "@acme what is new?");
    const asksBefore = resolveMessageRouting.mock.calls.length;
    save.resolve();
    await pass(200);
    expect(asksBefore).toBe(0);
    expect(asks()).toEqual([["@acme what is new?", THREAD, { messageId: idOf(0) }]]);
    await pass(200);
    // What the page saves has the name of the assistant, and no mark.
    expect(stored[0]).toMatchObject({ mentions: OUTSIDE.externalMentions });
    expect(stored[0]).not.toHaveProperty("mentionState");
  });

  it("is the only one that waits for its save", async () => {
    // red-first-pin: is the only one that waits for its save
    const view = await mount();
    const save = Promise.withResolvers<void>();
    beforeSave = () => save.promise;
    await send(view, "what is new?");
    expect(turns.map((turn) => turn.threadId)).toEqual([THREAD]);
    save.resolve();
    await pass(200);
  });

  it("waits for its save also when an assistant takes part and none is named", async () => {
    // red-first-expect: expected 2 to be 1
    const view = await mount(true);
    resolveMessageRouting.mockResolvedValue(TOGETHER);
    await send(view, "@acme what is new?");
    await pass(200);
    const save = Promise.withResolvers<void>();
    beforeSave = () => save.promise;
    await send(view, "and then?");
    const asksBefore = resolveMessageRouting.mock.calls.length;
    save.resolve();
    await pass(200);
    expect(asksBefore).toBe(1);
    expect(asks()).toEqual([["@acme what is new?", THREAD, { messageId: idOf(0) }], ["and then?", THREAD, { messageId: idOf(1) }]]);
  });

  // The save of the message, and whether the server is asked to tell on it.
  //   the message            | saves that fail | told on it
  //   names somebody         | 0, 1            | yes
  //   names somebody         | 2, 3            | no, also when the page's next save lands
  //   in a chat with others  | the same
  //   asks nobody outside    | 0, 1            | no: it waits for no save
  //   is stored, and an older copy of the chat takes it away or its mark cannot be written:
  //                                            told on again after each next save of the page
  //                                            that has it, until it is told, also when
  //                                            another conversation was opened meanwhile; not
  //                                            once it is edited away
  // The tests after this one: saves that hang, another conversation opened during the save,
  // and an edit that could not be saved.
  const FAILS = [0, 1, 2, 3];
  it.each([
    ...FAILS.map((fails) => ["names somebody", "@acme what is new?", [], fails, fails < 2] as const),
    ...FAILS.map((fails) => ["is in a chat where somebody takes part", "what is new?", ["id-acme"], fails, fails < 2] as const),
    ...[0, 1].map((fails) => ["asks nobody outside", "what is new?", [], fails, false] as const),
  ])("that %s (%j, with %j) and whose first saves fail, %i of them, is told on: %s", async (_what, text, tagged, fails, told) => {
    // red-first-expect: to deeply equal
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    takesPart = [...tagged];
    const view = await mount(true);
    let left = fails;
    const failed: string[] = [];
    beforeSave = async (body) => {
      if (left === 0) return;
      left -= 1;
      failed.push(body);
      throw new Error("no connection");
    };
    resolveMessageRouting.mockResolvedValueOnce(OUTSIDE);
    await send(view, text);
    await pass(400);
    const sent = (JSON.parse(failed[0] ?? JSON.stringify({ messages: stored })) as { messages: { id: string }[] }).messages[0]!;
    expect(asks()).toEqual([[text, THREAD, told ? { messageId: sent.id } : undefined]]);
    // All of them failed as often as they should, and a save of the page landed in the end.
    expect([failed.length, stored.map((m) => (m as { id: string }).id)]).toEqual([fails, [sent.id]]);
    logged.mockRestore();
  });

  it("is not told on when its saves hang, and is asked about once they are given up", async () => {
    // red-first-expect: to deeply equal []
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const view = await mount(true);
    // The page gives a save up after 30 seconds.
    beforeSave = () => new Promise<void>((_done, giveUp) => void setTimeout(() => giveUp(new Error("timed out")), 30_000));
    resolveMessageRouting.mockResolvedValueOnce(OUTSIDE);
    await send(view, "@acme what is new?");
    await pass(29_000);
    const whileItHangs = asks();
    await pass(32_000);
    beforeSave = undefined;
    await pass(31_000);
    expect(whileItHangs).toEqual([]);
    expect(asks()).toEqual([["@acme what is new?", THREAD, undefined]]);
    logged.mockRestore();
  });

  it("is told on in its own conversation when another one is opened while it is saved", async () => {
    // red-first-expect: to deeply equal
    const view = await mount(true);
    const save = Promise.withResolvers<void>();
    beforeSave = () => save.promise;
    resolveMessageRouting.mockResolvedValueOnce(OUTSIDE);
    await send(view, "@acme what is new?");
    await openThread(OTHER);
    save.resolve();
    await pass(200);
    expect(asks()).toEqual([["@acme what is new?", THREAD, { messageId: idOf(0) }]]);
    expect(turns).toEqual([]);
  });

  it.each([
    ["the first save after it", 1], ["the second", 2],
  ])("that could not be told on is told on after %s, and then no more", async (_which, untold) => {
    // red-first-expect: to deeply equal
    const view = await mount(true);
    for (let i = 0; i < untold; i += 1) resolveMessageRouting.mockResolvedValueOnce({ ...OUTSIDE, untold: true } as never);
    resolveMessageRouting.mockResolvedValueOnce(OUTSIDE);
    await send(view, "@acme what is new?");
    await pass(400);
    expect(view.container.textContent).toContain(WAITING);
    const about = ["@acme what is new?", THREAD, { messageId: idOf(0) }];
    if (untold === 1) expect(asks()).toEqual([about, about]);
    // Each further message is a save, and asks for itself.
    await send(view, "@cinatra and then?");
    await pass(400);
    const told = asks().filter(([text]) => text === about[0]);
    expect(told).toEqual(Array.from({ length: untold + 1 }, () => about));
    await send(view, "@cinatra and now?");
    await pass(400);
    expect(asks().filter(([text]) => text === about[0])).toEqual(told);
  });

  it.each(["sent", "edited"])("that was %s and could not be told on is told on after the next save also when another conversation was opened meanwhile", async (how) => {
    // red-first-expect: to deeply equal
    const view = await mount(true);
    if (how === "edited") await send(view, "what is new?");
    const answer = Promise.withResolvers<unknown>();
    resolveMessageRouting.mockClear();
    resolveMessageRouting.mockReturnValueOnce(answer.promise as never);
    if (how === "edited") await submitEdit(view, "@acme what is new?");
    else await send(view, "@acme what is new?");
    await pass(400);
    await openThread(OTHER);
    answer.resolve({ ...OUTSIDE, untold: true });
    await pass(200);
    const about = ["@acme what is new?", THREAD, { messageId: idOf(0), ...(how === "edited" && { edited: true }) }];
    const whileAway = asks();
    await openThread(THREAD);
    await send(view, "@cinatra and then?");
    await pass(400);
    expect(whileAway).toEqual([about]);
    expect(asks().filter(([text]) => text === about[0])).toEqual([about, about]);
  });

  it("that could not be told on is not asked about again once it is edited away", async () => {
    // red-first-expect: expected 1 to be greater than 1
    const view = await mount(true);
    // The first question is answered; asked again, the server says no, or does not answer.
    let tries = 0;
    resolveMessageRouting.mockImplementation((async () => {
      tries += 1;
      if (tries === 2) throw new Error("no connection");
      return { ...OUTSIDE, untold: true };
    }) as never);
    await send(view, "@acme what is new?");
    await pass(400);
    const first = asks();
    expect(first.length).toBeGreaterThan(1);
    expect(first).toEqual(first.map(() => ["@acme what is new?", THREAD, { messageId: idOf(0) }]));
    resolveMessageRouting.mockClear();
    await submitEdit(view, "@acme what is old?");
    await pass(400);
    expect(asks().length).toBeGreaterThan(1);
    expect(asks()).toEqual(asks().map(() => ["@acme what is old?", THREAD, { messageId: idOf(0), edited: true }]));
  });

  it("is not asked about when it was edited and the edit could not be saved", async () => {
    // red-first-pin: is not asked about when it was edited and the edit could not be saved
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const view = await mount(true);
    await send(view, "what is new?");
    let tries = 0;
    beforeSave = async () => { tries += 1; throw new Error("no connection"); };
    await submitEdit(view, "@acme what is new?");
    await pass(400);
    expect(tries).toBeGreaterThanOrEqual(2);
    expect(asks().map(([text]) => text)).toEqual(["what is new?"]);
    logged.mockRestore();
  });

  it("waits for that assistant, and Cinatra answers after the wait, when no save of the message lands", async () => {
    // red-first-pin: waits for that assistant, and Cinatra answers after the wait, when no save of the message lands
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const view = await mount(true);
    beforeSave = async () => { throw new Error("no connection"); };
    resolveMessageRouting.mockResolvedValueOnce(OUTSIDE);
    await send(view, "@acme what is new?");
    await pass(200);
    expect(view.container.textContent).toContain(WAITING);
    await pass(EXTERNAL_TAKEOVER_MS - 1_000);
    expect(turns).toEqual([]);
    await pass(1_100);
    expect(turns.map((turn) => turn.threadId)).toEqual([THREAD]);
    expect(view.container.textContent).not.toContain(WAITING);
    expect(stored).toEqual([]);
    logged.mockRestore();
  });

  it("says that it was edited when it was", async () => {
    // red-first-expect: to deeply equal
    const view = await mount(true);
    await send(view, "what is new?");
    resolveMessageRouting.mockResolvedValueOnce(OUTSIDE);
    await submitEdit(view, "@acme what is new?");
    await waitFor(() => expect(asks()).toHaveLength(2));
    expect(asks()).toEqual([["what is new?", THREAD, undefined], ["@acme what is new?", THREAD, { messageId: idOf(0), edited: true }]]);
    expect(stored[0]).not.toHaveProperty("mentionState");
  });
});

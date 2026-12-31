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
const wasAnsweredOutside = vi.fn();
vi.mock("../actions", () => ({
  resolveMessageRouting: (...a: unknown[]) => resolveMessageRouting(...a),
  wasAnsweredOutside: (...a: unknown[]) => wasAnsweredOutside(...a),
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
/** Every save that was sent. */
const saved: { id: string; taggedAssistantUserIds?: string[] }[] = [];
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

/** `together`: the layout in which several assistants take part. */
async function mount(together = false, initialThreadId = THREAD) {
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url);
    const json = (value: unknown) => new Response(JSON.stringify(value));
    if (path === "/api/assistants/threads" && init?.method === "POST") {
      const sent = JSON.parse(String(init.body)) as { id: string; messages: unknown[]; taggedAssistantUserIds?: string[] };
      saved.push(sent);
      await beforeSave?.(String(init.body));
      if (sent.id === THREAD) stored = sent.messages;
      return json({});
    }
    if (path === "/api/assistants/threads") return json([thread(THREAD, []), thread(OTHER, [])]);
    if (path === `/api/assistants/threads/${THREAD}`) return json({ ...thread(THREAD, stored), slackMode: together });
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
  saved.length = 0;
  stored = [];
  beforeSave = undefined;
  resolveMessageRouting.mockReset();
  wasAnsweredOutside.mockReset().mockResolvedValue(false);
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
    const view = await mount(true);
    const answer = await sendUndecided(view, "@acme what is new?");
    await openThread(OTHER);
    await answer(TOGETHER);
    await send(view, "and here?");
    const [text, threadId] = resolveMessageRouting.mock.calls.at(-1)!;
    expect([text, threadId]).toEqual(["and here?", OTHER]);
    const ofOther = saved.filter((s) => s.id === OTHER);
    expect(ofOther).not.toEqual([]);
    expect(ofOther.flatMap((s) => s.taggedAssistantUserIds)).toEqual([]);
  });

  it("does not change who answers in the conversation that was opened meanwhile", async () => {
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
    const view = await mount();
    const answer = await sendUndecided(view, "what is new?");
    await openThread(OTHER);
    await answer(CINATRA);
    expect(turns).toEqual([]);
  });

  it.each([["an outside assistant", OUTSIDE], ["Cinatra", CINATRA]])(
    "does not bring back a message that was edited meanwhile, when it is %s", async (_who, who) => {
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
    const view = await mount(true);
    resolveMessageRouting.mockResolvedValueOnce(OUTSIDE);
    await send(view, "@acme what is new?");
    await leave(view);
    await pass(EXTERNAL_TAKEOVER_MS + 100);
    expect(turns).toEqual([]);
  });

  it.each([["before it is known who answers", CINATRA], ["during the wait for an outside assistant", OUTSIDE]])(
    "starts no turn when the page itself is replaced by another conversation %s", async (_when, who) => {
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

  it("asks the server about the stored message when the page is built anew before it is known who answers, for an outside assistant too", async () => {
    // red-first-expect: to deeply equal
    let storedThen: unknown[] = [];
    const asked = Promise.withResolvers<unknown>();
    resolveMessageRouting.mockImplementationOnce(() => { storedThen = stored; return asked.promise; });
    const view = await mount(true);
    await send(view, "@acme what is new?");
    view.unmount();
    await mount(true);
    asked.resolve(OUTSIDE);
    await pass(100);
    // The mark is on this stored message when the question returns: the page that is gone has nothing to save.
    const { id } = storedThen.at(-1) as { id: string };
    expect(resolveMessageRouting.mock.calls.map((call) => [call[1], call[5]])).toEqual([[THREAD, id]]);
    expect(turns).toEqual([]);
    await pass(EXTERNAL_TAKEOVER_MS + 100);
    expect(wasAnsweredOutside.mock.calls).toEqual([[THREAD, id]]);
    expect(turns.map((turn) => turn.threadId)).toEqual([THREAD]);
  });

  it.each([["before it is known who answers", CINATRA], ["during the wait for an outside assistant", OUTSIDE]])(
    "starts no turn from a page that showed another conversation, when a new page is back in the first one %s", async (_when, who) => {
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

  it("lets Cinatra answer an edited message once when the outside assistant that it names stays silent", async () => {
    // red-first-expect: to deeply equal
    const view = await mount(true);
    resolveMessageRouting.mockResolvedValue(OUTSIDE);
    await send(view, "@acme what is new?");
    await pass(EXTERNAL_TAKEOVER_MS / 2);
    await submitEdit(view, "@acme look again");
    await pass(EXTERNAL_TAKEOVER_MS - 1_000);
    expect(turns).toEqual([]);
    await pass(1_100);
    expect(turns.map((turn) => [turn.threadId, (turn.messages as { content: string }[]).at(-1)?.content])).toEqual([[THREAD, "@acme look again"]]);
    await pass(EXTERNAL_TAKEOVER_MS);
    expect(turns).toHaveLength(1);
  });

  it.each([["another conversation is opened", true], ["it is edited again", false]])(
    "starts no turn for an edited message that waits for an outside assistant when %s", async (_what, leaves) => {
      const view = await mount(true);
      resolveMessageRouting.mockResolvedValue(OUTSIDE);
      await send(view, "@acme what is new?");
      await submitEdit(view, "@acme look again");
      if (leaves) await openThread(OTHER);
      else {
        resolveMessageRouting.mockResolvedValue(TOGETHER);
        await submitEdit(view, "never mind");
      }
      await pass(EXTERNAL_TAKEOVER_MS + 100);
      expect(turns).toEqual([]);
    },
  );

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

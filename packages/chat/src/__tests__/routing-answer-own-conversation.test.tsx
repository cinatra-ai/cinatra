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
/** Set: every read of one conversation is refused, as after a deletion elsewhere (cinatra#7807). */
let deletedElsewhere = false;
/** Set: the answer of the read of the empty conversation waits for this. */
let emptyReadHeld: Promise<unknown> | undefined;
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
/** A conversation whose read is refused, and one that is there and holds nothing yet (cinatra#7807). */
const REFUSED = "thr-refused";
const EMPTY = "thr-empty";
/** Another such one, which no case before has drawn. */
const EARLY = "thr-empty-early";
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
async function mount(together = false, initialThreadId: string | null = THREAD, more: Record<string, unknown> = {}) {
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
    if (deletedElsewhere && path.startsWith("/api/assistants/threads/")) return new Response('{"error":"Not found"}', { status: 404 });
    if (path === `/api/assistants/threads/${THREAD}`) return json({ ...thread(THREAD, stored), slackMode: together });
    if (path === `/api/assistants/threads/${OTHER}`) return json(thread(OTHER, [{ id: "u9", role: "user", content: "another question" }]));
    if (path === `/api/assistants/threads/${REFUSED}`) return new Response('{"error":"Not found"}', { status: 404 });
    if (path === `/api/assistants/threads/${EARLY}`) {
      await emptyReadHeld;
      return new Response('{"error":"Not found","empty":true}', { status: 404 });
    }
    if (path === `/api/assistants/threads/${EMPTY}`) return new Response('{"error":"Not found","empty":true}', { status: 404 });
    if (path.startsWith("/api/assistants/threads/")) return json(null);
    if (path === "/api/assistants/list") return json({ assistants: [] });
    return json({});
  }));
  const { ChatPage } = await import("../chat-page");
  const view = render(<ChatPage initialThreadId={initialThreadId ?? undefined} userId="u-1" {...more} />);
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
  deletedElsewhere = false;
  emptyReadHeld = undefined;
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

describe("a conversation that could not be read", () => {
  const saves = () => vi.mocked(fetch).mock.calls.filter(([path, init]) => path === "/api/assistants/threads" && init?.method === "POST");

  it("gets nothing sent into it after a refused read", async () => {
    const view = await mount(false, REFUSED);
    await pass(200);
    await send(view, "hello there");
    expect(saves()).toEqual([]);
    expect(turns).toEqual([]);
    expect(resolveMessageRouting).not.toHaveBeenCalled();
    expect(view.container.querySelector('[data-testid="chat-prompt-input"]')!.textContent).toBe("hello there");
  });

  it("takes a first message when it is chosen from another one and holds nothing yet", async () => {
    const view = await mount();
    await openThread(EMPTY);
    await send(view, "hello there");
    expect(turns.map((turn) => turn.threadId)).toEqual([EMPTY]);
    expect(saves()).not.toEqual([]);
  });

  /** Opened again once the clock is the test's own, so that its regular read runs on it. */
  const reopen = async () => {
    await openThread(OTHER);
    await openThread(THREAD);
    vi.mocked(fetch).mockClear();
  };

  /** A regular read of the open conversation, refused. */
  const refuseTheNextRead = async () => {
    deletedElsewhere = true;
    await pass(3_100);
    expect(vi.mocked(fetch).mock.calls.some(([path]) => String(path).startsWith("/api/assistants/threads/"))).toBe(true);
    vi.mocked(fetch).mockClear();
    turns.length = 0;
  };

  it("gets nothing sent into it when this page made it and it was deleted elsewhere", async () => {
    const view = await mount(false, null);
    await send(view, "first");
    expect(turns).toHaveLength(1);
    await refuseTheNextRead();
    await send(view, "second");
    expect(saves()).toEqual([]);
    expect(turns).toEqual([]);
  });

  it("gets no resend of an edited message into it", async () => {
    const view = await mount();
    await reopen();
    await send(view, "first");
    vi.mocked(fetch).mockClear();
    await refuseTheNextRead();
    await submitEdit(view, "first, edited");
    expect(saves()).toEqual([]);
    expect(turns).toEqual([]);
    expect(view.container.querySelector("textarea")?.value).toBe("first, edited");
  });

  it("gets no turn started when the read is refused while it is open who answers", async () => {
    const view = await mount();
    await reopen();
    const answer = await sendUndecided(view, "what is new?");
    vi.mocked(fetch).mockClear();
    await refuseTheNextRead();
    await answer(CINATRA);
    expect(turns).toEqual([]);
    expect(saves()).toEqual([]);
  });

  it("keeps a message sent before the read of an empty conversation has answered", async () => {
    const read = Promise.withResolvers<unknown>();
    emptyReadHeld = read.promise;
    const view = await mount(false, EARLY);
    await send(view, "sent early");
    read.resolve(undefined);
    await pass(200);
    await send(view, "and again");
    const [, last] = saves().at(-1)!;
    const said = (JSON.parse(String(last!.body)) as { messages: Array<{ content: string }> }).messages.map((m) => m.content);
    expect(said).toEqual(["sent early", "and again"]);
  });

  it("gets nothing of an embedded form sent into it", async () => {
    let pressed = 0;
    const Form = ({ submitRef }: { submitRef: { current: unknown } }) => {
      React.useEffect(() => {
        submitRef.current = { submit: async () => { pressed += 1; return true; } };
      }, [submitRef]);
      return <p>demo form</p>;
    };
    stored = [
      { id: "u1", role: "user", content: "set it up" },
      { id: "a1", role: "assistant", content: "Please fill this in. [widget:demo.form:0f0f4a25-6a0d-4c60-9d3a-2f1a1b1c9d20]" },
    ];
    const view = await mount(false, THREAD, { widgets: [{ id: "demo.form", label: "Demo", component: Form }] });
    await reopen();
    await refuseTheNextRead();
    await send(view, "");
    expect(pressed).toBe(1);
    expect(saves()).toEqual([]);
    expect(turns).toEqual([]);
  });

  // red-first-pin: takes a first message when it merely holds nothing yet
  it("takes a first message when it merely holds nothing yet", async () => {
    const view = await mount(false, EMPTY);
    await pass(200);
    await send(view, "hello there");
    expect(saves()).not.toEqual([]);
    expect(turns).toHaveLength(1);
  });
});

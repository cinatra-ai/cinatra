// @vitest-environment jsdom
/**
 * THE PAGE IN THE CHAT OF ANOTHER ASSISTANT (cinatra#7877): what it asks, what it
 * sends, and whose name stands at an answer. The rule itself is pinned in
 * `chat-own-assistant-routing.test.ts`; here is its wiring into the mounted page.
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

type Drive = { assistant?: string; authorUserId?: string; chatContainer?: unknown; threadId: string; messages: { content: string }[] };
const drives: Drive[] = [];
vi.mock("../ag-ui-chat-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ag-ui-chat-client")>()),
  ensureAssistantChatWireNegotiated: vi.fn(async () => true),
  driveAssistantChatTurn: vi.fn(async (req: Drive) => {
    drives.push(req);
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

import { chatBasePathForAssistant } from "../chat-client-url";
import { EXTERNAL_TAKEOVER_MS } from "../chat-routing";
import type { WidgetManifest } from "@cinatra-ai/sdk-ui";

const CONTAINER = { assistantPackage: "@acme/own-assistant", instanceId: null };
const OF_CINATRA = { assistantPackage: "@cinatra-ai/cinatra-assistant", instanceId: null };
const THREAD = "thr-own";
const SUMMARY = {
  id: THREAD, title: "Own", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z", ...CONTAINER,
};
const mention = (handle: string) => ({ handle, assistantUserId: `id-${handle}`, offset: 0, length: 0 });
const OWN = {
  shouldCallLlm: true, activeHandle: "acme", chatEndpoint: "/api/assistants/chat", hostRuntimeMention: mention("acme"),
  answersForChat: "id-acme",
};

const FORM = {
  wizard: {
    steps: [],
    confirmation: {
      resourceType: "thing", buttonLabel: "Create thing",
      activateEndpoint: "/api/things/{resourceId}/activate", successMessage: "Thing created.",
    },
  },
} as unknown as WidgetManifest;

const saves: Array<Record<string, unknown>> = [];

let paused: string[] = [];
/** Set: every save is still running until it settles. */
let savesWait: Promise<void> | null = null;

async function mount(threadId?: string, messages: unknown[] = []) {
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const u = String(url);
    if (u === "/api/assistants/threads" && init?.method === "POST") {
      saves.push(JSON.parse(String(init.body)));
      await savesWait;
      return new Response("{}");
    }
    if (u === "/api/assistants/threads") return new Response(JSON.stringify([SUMMARY, { ...SUMMARY, ...OF_CINATRA, id: "thr-cinatra" }]));
    if (u.endsWith("/thr-cinatra")) return new Response(JSON.stringify({ id: "thr-cinatra", title: "Own", createdAt: SUMMARY.createdAt, updatedAt: SUMMARY.updatedAt, messages: [{ id: "c1", role: "user", content: "a question to Cinatra" }] }));
    if (u === `/api/assistants/threads/${THREAD}`) return new Response(JSON.stringify({ ...SUMMARY, messages, pausedParticipants: paused }));
    if (u.endsWith("/thr-older")) return new Response(JSON.stringify({ id: "thr-older", title: "Own", createdAt: SUMMARY.createdAt, updatedAt: SUMMARY.updatedAt, messages: [{ id: "c1", role: "user", content: "an old question" }] }));
    if (u.startsWith("/api/assistants/threads/")) return new Response("null");
    if (u === "/api/assistants/list") {
      return new Response(JSON.stringify({ assistants: [
        { id: "id-host", handle: "cinatra-2", displayName: "cinatra", type: "assistant" },
        { id: "id-acme", handle: "acme", displayName: "acme", type: "assistant" },
      ] }));
    }
    return new Response("{}");
  }));
  const { ChatPage } = await import("../chat-page");
  const view = render(
    <ChatPage initialThreadId={threadId} initialAssistantPackage={CONTAINER.assistantPackage} userId="u-1" widgetManifests={[FORM]} />,
  );
  await waitFor(() => expect(view.container.querySelector('[data-testid="chat-prompt-input"]')).not.toBeNull(), { timeout: 10_000 });
  // The directory of names, and the list module behind its lazy boundary.
  await act(async () => {
    await import("../chat-messages-view");
    await new Promise((r) => setTimeout(r, 50));
  });
  return view;
}

async function send(view: ReturnType<typeof render>, text: string) {
  const editors = view.container.querySelectorAll('[data-testid="chat-prompt-input"]');
  const editor = editors[editors.length - 1] as HTMLElement;
  editor.textContent = text;
  fireEvent.input(editor);
  fireEvent.keyDown(editor, { key: "Enter" });
  await act(async () => {
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
  });
}

async function editTo(view: ReturnType<typeof render>, text: string) {
  const buttons = view.container.querySelectorAll('[title="Edit message"]');
  fireEvent.click(buttons[buttons.length - 1]!);
  const draft = await waitFor(() => {
    const field = view.container.querySelector("textarea");
    expect(field).not.toBeNull();
    return field as HTMLTextAreaElement;
  });
  fireEvent.change(draft, { target: { value: text } });
  fireEvent.keyDown(draft, { key: "Enter" });
  await act(async () => {
    await pass(200);
  });
}

const pass = (ms: number) => (vi.isFakeTimers() ? vi.advanceTimersByTimeAsync(ms) : new Promise((done) => setTimeout(done, ms)));
/** Each turn: its last message, and which assistant it names. */
const turns = () => drives.map((d) => [d.messages.at(-1)!.content, d.assistant]);

beforeEach(() => {
  drives.length = 0;
  saves.length = 0;
  paused = [];
  savesWait = null;
  resolveMessageRouting.mockReset();
  resolveMessageRouting.mockResolvedValue(OWN);
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  vi.unstubAllGlobals();
});

const OUTSIDE = { shouldCallLlm: false, activeHandle: "other", externalMentions: [mention("other")] };
const HOST = { shouldCallLlm: true, activeHandle: "cinatra", hostAssistantUserId: "id-host", hostSelector: "cinatra" };
const PAUSED = { shouldCallLlm: false, isBroadcast: true };
const QUESTION = { id: "u1", role: "user", content: "before" };

describe("a sent message in the chat of another assistant", () => {
  it("two quick messages, the first save still running: each asks with the assistant of the chat, is saved with it and is answered by it", async () => {
    // red-first-expect: to deeply equal
    let landed!: () => void;
    savesWait = new Promise((done) => { landed = done; });
    const view = await mount();
    await send(view, "what is new?");
    await send(view, "and now?");
    await waitFor(() => expect(drives).toHaveLength(2));
    expect(resolveMessageRouting.mock.calls.map((call) => call[4])).toEqual([CONTAINER, CONTAINER]);
    expect(saves[0]?.chatContainer).toEqual(CONTAINER);
    await act(async () => { landed(); await pass(100); });
    expect(saves.map((s) => s.chatContainer)).toEqual(saves.map(() => CONTAINER));
    expect(turns()).toEqual([["what is new?", undefined], ["and now?", undefined]]);
    expect(drives.map((d) => d.authorUserId)).toEqual(["id-acme", "id-acme"]);
  });

  it("is for the assistant in the address of a new chat, also after a chat of Cinatra was opened", async () => {
    // red-first-expect: to deeply equal
    const view = await mount(THREAD, [QUESTION]);
    const say = (name: string, detail?: unknown) => act(async () => { window.dispatchEvent(new CustomEvent(name, { detail })); await pass(200); });
    await say("cinatra:chat:select", { threadId: "thr-cinatra" });
    await say("cinatra:chat:new");
    await send(view, "what is new?");
    expect(window.location.pathname).toContain(`${chatBasePathForAssistant(CONTAINER.assistantPackage, null)}/`);
    expect([resolveMessageRouting.mock.calls.map((call) => call[4]), saves[0]?.chatContainer]).toEqual([[CONTAINER], CONTAINER]);
  });

  it("is not for the assistant of the page in an older chat that the list does not hold", async () => {
    // red-first-expect: to deeply equal
    const view = await mount(THREAD, [QUESTION]);
    await act(async () => { window.dispatchEvent(new CustomEvent("cinatra:chat:select", { detail: { threadId: "thr-older" } })); await pass(200); });
    await send(view, "and now?");
    expect([resolveMessageRouting.mock.calls.map((call) => call[4]), saves[0]?.chatContainer]).toEqual([[OF_CINATRA], OF_CINATRA]);
  });

  it("names Cinatra in the request when the message named it", async () => {
    // red-first-expect: to deeply equal
    resolveMessageRouting.mockResolvedValue(HOST);
    const view = await mount(THREAD, [QUESTION]);
    await send(view, "@cinatra look at this");
    await waitFor(() => expect(drives).toHaveLength(1));
    expect(turns()).toEqual([["@cinatra look at this", "cinatra"]]);
  });

  it("names Cinatra when it takes over for an outside assistant that stayed silent", async () => {
    // red-first-expect: to deeply equal
    resolveMessageRouting.mockResolvedValue(OUTSIDE);
    const view = await mount(THREAD, [QUESTION]);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await send(view, "@other what is new?");
    expect(drives).toHaveLength(0);
    await act(async () => { await pass(EXTERNAL_TAKEOVER_MS + 100); });
    expect(turns()).toEqual([["@other what is new?", "cinatra"]]);
    expect(drives[0].authorUserId).toBe("id-host");
  });

  it("shows at each answer the name of the assistant that gave it", async () => {
    // red-first-expect: to deeply equal
    const view = await mount(THREAD, [
      { id: "u1", role: "user", content: "first question" },
      { id: "a1", role: "assistant", content: "answer one", authorUserId: "id-acme" },
      { id: "u2", role: "user", content: "second question" },
      { id: "a2", role: "assistant", content: "answer two", authorUserId: "id-host" },
    ]);
    await waitFor(() => expect(view.getByText("answer two")).toBeTruthy());
    expect(view.queryAllByText(/^(acme|cinatra)$/i).map((e) => e.textContent?.toLowerCase())).toEqual(["acme", "cinatra"]);
  });
});

describe("an edited message in the chat of another assistant", () => {
  it.each([
    ["nobody", "again", OWN, undefined],
    ["Cinatra", "@cinatra again", HOST, "cinatra"],
  ])("that names %s follows the rule of a sent one, in the layout with one assistant", async (_whom, text, answer, selector) => {
    // red-first-expect: to deeply equal
    resolveMessageRouting.mockResolvedValue(answer);
    const view = await mount(THREAD, [QUESTION]);
    await editTo(view, text);
    expect(resolveMessageRouting.mock.calls.map((call) => [call[0], call[4]])).toEqual([[text, CONTAINER]]);
    expect(turns()).toEqual([[text, selector]]);
  });

  it("gets no answer while the assistant of the chat is paused", async () => {
    // red-first-expect: to deeply equal
    resolveMessageRouting.mockResolvedValue(PAUSED);
    const view = await mount(THREAD, [QUESTION]);
    await editTo(view, "again");
    expect(turns()).toEqual([]);
  });

  it("waits for the outside assistant that it names, and Cinatra takes over once", async () => {
    // red-first-expect: to deeply equal
    resolveMessageRouting.mockResolvedValue(OUTSIDE);
    const view = await mount(THREAD, [QUESTION]);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await editTo(view, "@other again");
    expect(turns()).toEqual([]);
    expect(saves.at(-1)).toMatchObject({ messages: [{ content: "@other again", mentions: [{ handle: "other" }] }] });
    await act(async () => { await pass(EXTERNAL_TAKEOVER_MS * 2); });
    expect(turns()).toEqual([["@other again", "cinatra"]]);
  });

  it.each([["is known", false], ["fails", true]])("and edited again before it %s who answers gets one answer, to its last text", async (_how, fails) => {
    // red-first-expect: to deeply equal
    const first = Promise.withResolvers<unknown>();
    resolveMessageRouting.mockReturnValueOnce(first.promise);
    const view = await mount(THREAD, [QUESTION]);
    await editTo(view, "first text");
    await editTo(view, "last text");
    await act(async () => {
      if (fails) first.reject(new Error("offline"));
      else first.resolve(OWN);
      await pass(100);
    });
    expect(turns()).toEqual([["last text", undefined]]);
  });

  it("and edited again before the first edit is saved gets one answer, to its last text", async () => {
    // red-first-expect: to deeply equal
    const view = await mount(THREAD, [QUESTION]);
    let landed!: () => void;
    savesWait = new Promise((done) => { landed = done; });
    await editTo(view, "first text");
    await editTo(view, "last text");
    expect(turns()).toEqual([]);
    await act(async () => { landed(); await pass(200); });
    expect(turns()).toEqual([["last text", undefined]]);
    expect(saves.at(-1)?.messages).toMatchObject([{ content: "last text" }]);
    expect(view.queryByText("first text")).toBeNull();
  });

  it("and edited again is not shown and saved once more behind the later edit", async () => {
    // red-first-expect: to deeply equal
    const view = await mount(THREAD, [QUESTION]);
    const [first, last] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    savesWait = first.promise;
    await editTo(view, "first text");
    await editTo(view, "last text");
    savesWait = last.promise;
    await act(async () => { first.resolve(); await pass(200); });
    expect(view.queryAllByText("first text")).toHaveLength(0);
    await act(async () => { last.resolve(); await pass(200); });
    const texts = saves.map((save) => (save.messages as { content: string }[]).map((m) => m.content).join());
    expect([texts.slice(0, 2), texts.slice(2).filter((text) => text !== "last text"), turns()]).toEqual([["first text", "last text"], [], [["last text", undefined]]]);
  });

  it("names nobody when it is not known who answers: the server takes the assistant of the chat", async () => {
    // red-first-expect: to have a length of 1
    resolveMessageRouting.mockRejectedValue(new Error("offline"));
    const view = await mount(THREAD, [QUESTION]);
    await editTo(view, "again");
    expect(resolveMessageRouting.mock.calls).toHaveLength(1);
    expect(turns()).toEqual([["again", undefined]]);
  });
});

describe("the page goes on by itself after a form was saved", () => {
  it.each([
    ["with the assistant of the chat", OWN, [[undefined, "id-acme"]]],
    ["with nobody while that one is paused", PAUSED, []],
  ])("%s", async (_who, answer, expected) => {
    // red-first-expect: to deeply equal
    resolveMessageRouting.mockResolvedValue(answer);
    const view = await mount(THREAD, [
      { id: "u1", role: "user", content: "make a thing" },
      { id: "a1", role: "assistant", content: "Ready. [confirm-thing:0f0f4a25-6a0d-4c60-9d3a-2f1a1b1c9d20]", authorUserId: "id-acme" },
    ]);
    fireEvent.click(await waitFor(() => view.getByRole("button", { name: "Create thing" })));
    await waitFor(() => expect(view.getByText(/Thing created\./)).toBeTruthy());
    await act(async () => { await pass(100); });
    expect(drives.map((d) => [d.assistant, d.authorUserId])).toEqual(expected);
  });
});

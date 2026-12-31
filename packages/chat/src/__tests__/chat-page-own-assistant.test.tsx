// @vitest-environment jsdom
/**
 * THE PAGE IN THE CHAT OF ANOTHER ASSISTANT (cinatra#7877): what it asks, what it
 * sends. The rule itself is pinned in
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

/** The cards that wait on the page. */
let waiting: { eligible: string[]; focused: string | null; released: boolean } | null = null;
vi.mock("@cinatra-ai/agents/lifecycle-card-runtime", async (importOriginal) => {
  const real = await importOriginal<typeof import("@cinatra-ai/agents/lifecycle-card-runtime")>();
  return {
    ...real,
    createComposerFocusStore: () => {
      const store = real.createComposerFocusStore();
      return { ...store, getSnapshot: () => waiting ?? store.getSnapshot() };
    },
  };
});

/** The run whose screen waits on the page. */
let waitingRun: string | null = null;
vi.mock("../inline-hitl-classify", async (importOriginal) => {
  const real = await importOriginal<typeof import("../inline-hitl-classify")>();
  return {
    ...real,
    createChatGateRegistry: () => {
      const registry = real.createChatGateRegistry();
      return { ...registry, getLatestOpenGate: () => (waitingRun ? { runId: waitingRun, kind: "field" } : registry.getLatestOpenGate()) };
    },
  };
});

type Drive = { slack?: boolean; ui: { updateMessages: (next: (prev: unknown[]) => unknown[]) => void }; boundCard?: unknown; assistant?: string; authorUserId?: string; chatContainer?: unknown; threadId: string };
const drives: Drive[] = [];
/** What a turn answers, when it does. */
let answer = "";
/** What the end of a turn waits for. */
let turnEnds: Promise<void> | undefined;
vi.mock("../ag-ui-chat-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ag-ui-chat-client")>()),
  ensureAssistantChatWireNegotiated: vi.fn(async () => true),
  driveAssistantChatTurn: vi.fn(async (req: Drive) => {
    drives.push(req);
    await turnEnds;
    if (answer) req.ui.updateMessages((prev) => [...prev, { id: "a-new", role: "assistant", content: answer, authorUserId: req.authorUserId }]);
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
import type { AssistantDeliveryKind } from "../dispatch-planner";
import { decideMessageRouting, type ChatOwnAssistant } from "../route-decision";
import type { WidgetDefinition, WidgetManifest, WidgetProps } from "@cinatra-ai/sdk-ui";

const CONTAINER = { assistantPackage: "@acme/own-assistant", instanceId: null };
const THREAD = "thr-own";
const SUMMARY = {
  id: THREAD, title: "Own", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z", ...CONTAINER,
};
const mention = (handle: string) => ({ handle, assistantUserId: `id-${handle}`, offset: 0, length: 0 });
const FORM = {
  wizard: {
    steps: [],
    confirmation: {
      resourceType: "thing", buttonLabel: "Create thing",
      activateEndpoint: "/api/things/{resourceId}/activate", successMessage: "Thing created.",
    },
  },
} as unknown as WidgetManifest;

/** A form in the conversation that is no step of a wizard. */
const NOTE = {
  id: "note-form", label: "Note",
  component: function NoteForm({ submitRef }: WidgetProps) {
    React.useEffect(() => {
      if (submitRef) submitRef.current = { submit: async () => true };
    }, [submitRef]);
    return <div>note form</div>;
  },
} satisfies WidgetDefinition;
const ID = "0f0f4a25-6a0d-4c60-9d3a-2f1a1b1c9d20";

/** Who is paused in the stored conversation. */
let paused: string[] = [];
/** The other assistants that take part in the conversation. */
let tagged: string[] = [];
/** What was saved. */
const saves: { messages: { content: string; mentions?: { assistantUserId: string }[]; mentionState?: unknown }[] }[] = [];
/** What a save of the conversation waits for. */
let beforeSave: ((saved: (typeof saves)[number]) => Promise<void> | undefined) | undefined;
/** Something that is open until the test, or its end, settles it: an open save holds up every later one. */
const open: (() => void)[] = [];
function held<T = void>() {
  const it = Promise.withResolvers<T>();
  open.push(() => it.resolve(undefined as T));
  return it;
}
/** Whether the page shows the conversation in the layout with several participants. */
let together = false;

const HOST = {
  kind: "assistant" as const, assistantUserId: "id-host", handle: "cinatra-2", packageName: null,
  token: { kind: "flat" as const, raw: "@cinatra", handle: "cinatra", offset: 0, length: 8 },
};
/** The real decision, from what is stored. The one name it knows is Cinatra. */
function realDecision(ownAssistant: ChatOwnAssistant | null, delivery: AssistantDeliveryKind = "host-runtime") {
  resolveMessageRouting.mockImplementation(async (...asked: unknown[]) =>
    decideMessageRouting({
      classified: String(asked[0]).includes("@cinatra") ? [HOST] : [], deliveryFor: () => delivery, cinatraHostId: "id-host",
      broadcastContext: { taggedAssistantUserIds: tagged, pausedParticipants: paused, handleMap: { "id-other": "other", "id-acme": "acme" } },
      ownAssistant, cardWaits: asked[4] as boolean | undefined,
    }));
}
const ACME: ChatOwnAssistant = { assistantUserId: "id-acme", handle: "acme", packageName: CONTAINER.assistantPackage };

async function mount(threadId?: string, messages: unknown[] = []) {
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const u = String(url);
    if (u === "/api/assistants/threads" && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      await beforeSave?.(body);
      saves.push(body);
      return new Response("{}");
    }
    if (u === "/api/assistants/threads") return new Response(JSON.stringify([SUMMARY]));
    if (u === `/api/assistants/threads/${THREAD}`) return new Response(JSON.stringify({ ...SUMMARY, messages, pausedParticipants: paused, taggedAssistantUserIds: tagged, slackMode: together }));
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
    <ChatPage initialThreadId={threadId} initialAssistantPackage={CONTAINER.assistantPackage} userId="u-1" widgets={[NOTE]} widgetManifests={[FORM]} />,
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

async function edit(view: ReturnType<typeof render>, text: string) {
  fireEvent.click((await waitFor(() => view.getAllByTitle("Edit message"))).at(-1)!);
  const draft = await waitFor(() => view.container.querySelector("textarea") ?? Promise.reject(new Error("no field")));
  fireEvent.change(draft, { target: { value: text } });
  fireEvent.keyDown(draft, { key: "Enter" });
  await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
}

beforeEach(() => {
  drives.length = 0;
  saves.length = 0;
  answer = "";
  turnEnds = undefined;
  paused = [];
  tagged = [];
  together = false;
  beforeSave = undefined;
  waiting = null;
  waitingRun = null;
  resolveMessageRouting.mockReset();
  wasAnsweredOutside.mockReset().mockResolvedValue(false);
  realDecision(ACME);
});

afterEach(async () => {
  vi.useRealTimers();
  await act(async () => { open.splice(0).forEach((settle) => settle()); await new Promise((r) => setTimeout(r, 20)); });
  cleanup();
  vi.unstubAllGlobals();
});

/** The list of chats that the server gives from now on names no home. */
async function refreshTheList() {
  const threads = [{ ...SUMMARY, assistantPackage: undefined, updatedAt: "2027-01-01T00:00:00.000Z" }];
  const real = globalThis.fetch;
  const listed = vi.fn(async () => new Response(JSON.stringify(threads)));
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => (url === "/api/assistants/threads" && init?.method !== "POST" ? listed() : real(url, init)));
  await act(async () => { await vi.advanceTimersByTimeAsync(5_100); });
  expect(listed).toHaveBeenCalled();
}

describe("the page in the chat of another assistant", () => {
  it("has the assistant of the chat answer, and asks with the place only", async () => {
    // red-first-expect: to deeply equal
    const view = await mount();
    await send(view, "what is new?");
    await waitFor(() => expect(drives).toHaveLength(1));
    expect(resolveMessageRouting.mock.calls).toEqual([["what is new?", expect.any(String), undefined, CONTAINER, false, expect.any(String)]]);
    expect(drives[0]).toMatchObject({ authorUserId: "id-acme", assistant: "acme", chatContainer: CONTAINER });
  });

  it("shows the answer under its name where others take part", async () => {
    // red-first-expect: to match object
    tagged = ["id-other"];
    together = true;
    answer = "Here is the news";
    const view = await mount(THREAD, [{ id: "u1", role: "user", content: "before", mentions: [mention("other")] }]);
    await send(view, "what is new?");
    await waitFor(() => expect(drives).toHaveLength(1));
    expect(drives[0]).toMatchObject({ slack: true, authorUserId: "id-acme", assistant: "acme" });
    await waitFor(() => expect(view.getByText("Here is the news")).toBeTruthy());
    expect(shownNames(view)).toEqual(["acme"]);
  });

  it.each([
    ["the assistant of the chat", { shouldCallLlm: true, chatEndpoint: "/api/assistants/chat", hostRuntimeMention: mention("acme") }, 50],
    ["Cinatra, for an outside assistant that stayed silent", { shouldCallLlm: false, activeHandle: "other", externalMentions: [mention("other")] }, EXTERNAL_TAKEOVER_MS + 100],
  ])("a turn keeps the place its message was sent from when the list of chats changed meanwhile: %s", async (_who, routing, after) => {
    // red-first-expect: to match object
    let decide = (_routing: unknown) => {};
    resolveMessageRouting.mockImplementation(() => new Promise((resolve) => { decide = resolve; }));
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const view = await mount(THREAD);
    await send(view, "what is new?");
    const early = after < 1_000;
    if (early) await refreshTheList();
    await act(async () => { decide(routing); await vi.advanceTimersByTimeAsync(10); });
    if (!early) await refreshTheList();
    await act(async () => { await vi.advanceTimersByTimeAsync(after); });
    expect(drives).toHaveLength(1);
    expect(drives[0]).toMatchObject({ chatContainer: CONTAINER });
  });

  it("asks who answers only when the message is stored, and also when that failed", async () => {
    // red-first-expect: not be called
    const save = Promise.withResolvers<void>();
    beforeSave = () => save.promise;
    const view = await mount(THREAD);
    await send(view, "what is new?");
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(resolveMessageRouting).not.toHaveBeenCalled();
    save.reject(new Error("offline"));
    await waitFor(() => expect(drives).toHaveLength(1), { timeout: 10_000 });
    expect(resolveMessageRouting).toHaveBeenCalledTimes(1);
  });

  it("starts no turn when the server says that nobody answers", async () => {
    // red-first-expect: to deeply equal
    paused = ["id-acme"];
    const view = await mount(THREAD, [{ id: "u1", role: "user", content: "before" }]);
    await send(view, "what is new?");
    expect(resolveMessageRouting.mock.calls.at(-1)?.[3]).toEqual(CONTAINER);
    await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
    expect(drives).toHaveLength(0);
  });
});

describe("an outside assistant that is asked", () => {
  const BEFORE = [{ id: "u1", role: "user", content: "before", mentions: [mention("other")] }];
  const ALONE = { shouldCallLlm: false, activeHandle: "other", externalMentions: [mention("other")] };
  const wait = () => act(async () => { await vi.advanceTimersByTimeAsync(EXTERNAL_TAKEOVER_MS + 100); });

  // The server puts the mark on the stored message before it says who answers, so nothing that starts then
  // hangs on a save of the page: the message is stored when it is asked, and no save of the page has a mark.
  it.each([
    ["a sent message, beside the assistant of the chat", ACME, send],
    ["a sent message, beside Cinatra", null, send],
    ["an edited message, beside the assistant of the chat", ACME, edit],
    ["an edited message, beside Cinatra", null, edit],
  ] as const)("is told by the server on the stored message, and by no save of the page: %s", async (_what, own, say) => {
    // red-first-expect: expected undefined to match object
    tagged = ["id-other"];
    together = true;
    realDecision(own);
    const decide = resolveMessageRouting.getMockImplementation()!;
    let storedThen: unknown;
    resolveMessageRouting.mockImplementation((...asked: unknown[]) => { storedThen = saves.at(-1)?.messages.at(-1); return decide(...asked); });
    const view = await mount(THREAD, BEFORE);
    await say(view, "what is new?");
    await waitFor(() => expect(drives).toHaveLength(1));
    expect(storedThen).toMatchObject({ content: "what is new?" });
    expect((storedThen as { id: string }).id).toBe(resolveMessageRouting.mock.calls.at(-1)?.[5]);
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(saves.flatMap((save) => save.messages).filter((m) => m.mentionState !== undefined)).toEqual([]);
  });

  it.each([["a sent", send, false], ["an edited", edit, true]] as const)("has its whole time for %s message, then Cinatra answers when the server has no answer to that message", async (_what, say, others) => {
    // red-first-expect: to deeply equal
    tagged = others ? ["id-other"] : [];
    together = others;
    resolveMessageRouting.mockResolvedValue(ALONE);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const view = await mount(THREAD, BEFORE);
    await say(view, "@other what is new?");
    await waitFor(() => expect(view.getByText(/Waiting for/)).toBeTruthy());
    await act(async () => { await vi.advanceTimersByTimeAsync(EXTERNAL_TAKEOVER_MS - 1_500); });
    expect([drives.length, wasAnsweredOutside.mock.calls.length]).toEqual([0, 0]);
    expect(view.getByText(/Waiting for/)).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(wasAnsweredOutside.mock.calls).toEqual([[THREAD, resolveMessageRouting.mock.calls.at(-1)?.[5]]]);
    expect(drives).toHaveLength(1);
    expect(view.queryByText(/Waiting for/)).toBeNull();
  });

  it.each([
    ["it has answered meanwhile: no second answer", () => Promise.resolve(true), 0],
    ["the server cannot be asked: the turn shows what is wrong", () => Promise.reject(new Error("offline")), 1],
  ])("at the end of the wait %s, and the waiting line goes", async (_what, says, started) => {
    // red-first-expect: to have a length of
    resolveMessageRouting.mockResolvedValue(ALONE);
    wasAnsweredOutside.mockImplementation(says);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const view = await mount(THREAD, BEFORE);
    await send(view, "@other what is new?");
    await waitFor(() => expect(view.getByText(/Waiting for/)).toBeTruthy());
    await wait();
    expect(drives).toHaveLength(started);
    expect(view.queryByText(/Waiting for/)).toBeNull();
  });

  it.each([["leaves the chat", true], ["edits the message", false]])("no turn starts when the person %s while the server is asked for an answer", async (_what, leaves) => {
    // red-first-expect: to be called 1 times
    tagged = ["id-other"];
    together = true;
    resolveMessageRouting.mockResolvedValue(ALONE);
    const said = held<boolean>();
    wasAnsweredOutside.mockReturnValueOnce(said.promise);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const view = await mount(THREAD, BEFORE);
    await send(view, "@other what is new?");
    await wait();
    expect(wasAnsweredOutside).toHaveBeenCalledTimes(1);
    if (leaves) act(() => { window.dispatchEvent(new CustomEvent("cinatra:chat:new")); });
    else await edit(view, "@other look again");
    await act(async () => { said.resolve(false); await vi.advanceTimersByTimeAsync(100); });
    expect(drives).toEqual([]);
  });
});

it.each([["could not be saved", true], ["was saved", false]])("a sent message whose edit was still being saved when it was known who answers: the edit %s", async (_how, fails) => {
  // red-first-expect: to deeply equal
  const first = Promise.withResolvers<unknown>();
  resolveMessageRouting.mockReturnValueOnce(first.promise);
  const save = held();
  beforeSave = (body) => (body.messages.at(-1)?.content === "last text" ? save.promise : undefined);
  const view = await mount(THREAD, [{ id: "u1", role: "user", content: "before" }]);
  await send(view, "first text");
  await waitFor(() => expect(resolveMessageRouting).toHaveBeenCalledTimes(1));
  await edit(view, "last text");
  await act(async () => { first.resolve({ shouldCallLlm: true }); await new Promise((r) => setTimeout(r, 20)); });
  expect(drives).toHaveLength(0);
  await act(async () => { if (fails) save.reject(new Error("offline")); else save.resolve(); await new Promise((r) => setTimeout(r, 100)); });
  expect(drives.map((d) => (d as unknown as { messages: { content: string }[] }).messages.at(-1)!.content)).toEqual([fails ? "first text" : "last text"]);
});

/** The names that stand at the answers. */
const shownNames = (view: ReturnType<typeof render>) =>
  view.queryAllByText(/^(acme|cinatra|other)$/i).map((e) => e.textContent?.toLowerCase());

/** What a turn of Cinatra asks for, in the chat of another assistant too. */
const ofCinatra = () => {
  expect(drives).toHaveLength(1);
  expect(drives[0]).toMatchObject({ chatContainer: CONTAINER });
  expect(drives[0].assistant).toBeUndefined();
  expect(drives[0].authorUserId).toBeUndefined();
};

describe("Cinatra goes on as before", () => {
  it.each([["nobody is paused", []], ["everybody is paused", ["id-acme", "id-host"]]])("after a thing was created, and nobody is asked who answers: %s", async (_when, arePaused) => {
    // red-first-expect: to match object
    paused = arePaused;
    const view = await mount(THREAD, [
      { id: "u1", role: "user", content: "make a thing" },
      { id: "a1", role: "assistant", content: `Ready. [confirm-thing:${ID}]`, authorUserId: "id-acme" },
    ]);
    fireEvent.click(await waitFor(() => view.getByRole("button", { name: "Create thing" })));
    await waitFor(() => expect(view.getByText(/Thing created\./)).toBeTruthy());
    await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
    ofCinatra();
    expect(resolveMessageRouting).not.toHaveBeenCalled();
  });

  it("after a form was saved, and nobody is asked who answers", async () => {
    // red-first-expect: to match object
    const view = await mount(THREAD, [
      { id: "u1", role: "user", content: "a note" },
      { id: "a1", role: "assistant", content: `Here. [widget:note-form:${ID}]`, authorUserId: "id-acme" },
    ]);
    await waitFor(() => expect(view.getByText("note form")).toBeTruthy());
    fireEvent.click(view.getByRole("button", { name: "Save form" }));
    await waitFor(() => expect(view.getByText("Configuration saved.")).toBeTruthy());
    await waitFor(() => expect(drives).toHaveLength(1));
    ofCinatra();
    expect(resolveMessageRouting).not.toHaveBeenCalled();
  });

  it("after an edit while nobody else takes part, and nobody is asked who answers", async () => {
    // red-first-expect: to match object
    const view = await mount(THREAD, [{ id: "u1", role: "user", content: "what is new?" }]);
    await edit(view, "what is new today?");
    ofCinatra();
    expect(resolveMessageRouting).not.toHaveBeenCalled();
    expect(view.queryByText(/Waiting for/)).toBeNull();
  });

  it.each([
    ["nobody", "what is new today?", { assistant: "acme", authorUserId: "id-acme" }, "acme", ["id-other", "id-acme"]],
    ["Cinatra", "@cinatra what is new today?", { assistant: undefined }, "cinatra", undefined],
  ] as const)("an edited message that names %s follows the rule where others take part: it shows whom it asked, and the answer who gave it", async (_whom, text, turn, shown, asked) => {
    // red-first-expect: expected undefined to deeply equal
    tagged = ["id-other"];
    together = true;
    answer = "Here is the news";
    const view = await mount(THREAD, [{ id: "u1", role: "user", content: "before", mentions: [mention("other")] }]);
    await edit(view, text);
    expect(resolveMessageRouting.mock.calls.at(-1)?.[3]).toEqual(CONTAINER);
    expect(resolveMessageRouting.mock.calls.at(-1)?.[0]).toBe(text);
    expect(drives).toHaveLength(1);
    expect({ assistant: undefined, ...drives[0] }).toMatchObject(turn);
    await waitFor(() => expect(view.getByText("Here is the news")).toBeTruthy());
    expect(shownNames(view)).toEqual([shown]);
    await waitFor(() => expect(saves.at(-1)!.messages.map((m) => m.content)).toEqual([text, "Here is the news"]));
    expect(saves.at(-1)!.messages[0].mentions?.map((m) => m.assistantUserId)).toEqual(asked);
  });

  it("an edited message goes to Cinatra when the question who answers fails, and the answer shows Cinatra", async () => {
    // red-first-expect: to match object
    tagged = ["id-other"];
    together = true;
    answer = "Here is the news";
    resolveMessageRouting.mockRejectedValue(new Error("offline"));
    const view = await mount(THREAD, [{ id: "u1", role: "user", content: "before", mentions: [mention("other")] }]);
    await edit(view, "what is new today?");
    expect(resolveMessageRouting).toHaveBeenCalledTimes(1);
    ofCinatra();
    await waitFor(() => expect(view.getByText("Here is the news")).toBeTruthy());
    expect(shownNames(view)).toEqual(["cinatra"]);
  });
});

it.each([
  ["a card", () => { waiting = { eligible: ["ref-1"], focused: null, released: false }; }, { refs: ["ref-1"] }],
  ["a screen", () => { waitingRun = "run-1"; }, { refs: [], screenRunIds: ["run-1"] }],
])("a message that is sent while %s waits goes to Cinatra with it, also in the chat of another assistant", async (_what, waits, boundCard) => {
  // red-first-expect: to match object
  waits();
  realDecision(ACME);
  const view = await mount(THREAD, [{ id: "u1", role: "user", content: "before" }]);
  await send(view, "yes, go on");
  await waitFor(() => expect(drives).toHaveLength(1));
  expect(drives[0]).toMatchObject({ authorUserId: "id-host", boundCard });
  expect(drives[0].assistant).toBeUndefined();
});

it("an answer of Cinatra keeps its name after the assistant of the chat was asked without a name", async () => {
  // red-first-pin: an answer of Cinatra keeps its name after the assistant of the chat was asked
  realDecision(ACME);
  const view = await mount(THREAD, [
    { id: "u1", role: "user", content: "write to me@example.test" },
    { id: "a1", role: "assistant", content: "An answer without an author" },
  ]);
  expect(view.getAllByText(/^cinatra$/i).length).toBeGreaterThan(0);
  await send(view, "what is new?");
  await waitFor(() => expect(drives).toHaveLength(1));
  expect(view.getAllByText(/^cinatra$/i).length).toBeGreaterThan(0);
  expect(view.queryByText(/^acme$/i)).toBeNull();
});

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

type Drive = { slack?: boolean; ui: { updateMessages: (next: (prev: unknown[]) => unknown[]) => void }; boundCard?: unknown; assistant?: string; shownAssistant?: string; authorUserId?: string; chatContainer?: unknown; threadId: string };
const drives: Drive[] = [];
/** What a turn answers, when it does. */
let answer = "";
vi.mock("../ag-ui-chat-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ag-ui-chat-client")>()),
  ensureAssistantChatWireNegotiated: vi.fn(async () => true),
  driveAssistantChatTurn: vi.fn(async (req: Drive) => {
    drives.push(req);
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
import { decideMessageRouting, type ChatOwnAssistant, type RoutingBroadcastContext } from "../route-decision";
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

let paused: string[] = [];
/** The other assistants that take part in the conversation. */
let tagged: string[] = [];
/** Whether the page shows the conversation in the layout with several participants. */
let together = false;

const HOST = {
  kind: "assistant" as const, assistantUserId: "id-host", handle: "cinatra-2", packageName: null,
  token: { kind: "flat" as const, raw: "@cinatra", handle: "cinatra", offset: 0, length: 8 },
};
/** The real decision, from what the page really asks. The one name it knows is Cinatra. */
function realDecision(ownAssistant: ChatOwnAssistant | null, delivery: AssistantDeliveryKind = "host-runtime") {
  resolveMessageRouting.mockImplementation(async (...asked: unknown[]) =>
    decideMessageRouting({
      classified: String(asked[0]).includes("@cinatra") ? [HOST] : [], deliveryFor: () => delivery, cinatraHostId: "id-host",
      broadcastContext: asked[3] as RoutingBroadcastContext, ownAssistant, cardWaits: asked[5] as boolean | undefined,
    }));
}
const ACME: ChatOwnAssistant = { kind: "assistant", assistantUserId: "id-acme", handle: "acme", packageName: CONTAINER.assistantPackage };

async function mount(threadId?: string, messages: unknown[] = []) {
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const u = String(url);
    if (u === "/api/assistants/threads" && init?.method === "POST") return new Response("{}");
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

beforeEach(() => {
  drives.length = 0;
  answer = "";
  paused = [];
  tagged = [];
  together = false;
  waiting = null;
  waitingRun = null;
  resolveMessageRouting.mockReset();
  realDecision(ACME);
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  vi.unstubAllGlobals();
});

describe("the page in the chat of another assistant", () => {
  it("says whom it is going to show also where others take part", async () => {
    // red-first-expect: to match object
    tagged = ["id-other"];
    together = true;
    const view = await mount(THREAD, [{ id: "u1", role: "user", content: "before", mentions: [mention("other")] }]);
    await send(view, "what is new?");
    await waitFor(() => expect(drives).toHaveLength(1));
    expect(drives[0]).toMatchObject({ slack: true, authorUserId: "id-acme", shownAssistant: "acme" });
    expect(drives[0].assistant).toBeUndefined();
  });

  it("asks with the assistant of the chat", async () => {
    // red-first-expect: expected undefined to deeply equal
    const view = await mount();
    await send(view, "what is new?");
    await waitFor(() => expect(drives).toHaveLength(1));
    expect(resolveMessageRouting.mock.calls[0]?.[4]).toEqual(CONTAINER);
    // Nobody was named, so the request names nobody: the server decides with the pause that is stored then.
    expect(drives[0]).toMatchObject({ authorUserId: "id-acme", shownAssistant: "acme" });
    expect(drives[0].assistant).toBeUndefined();
  });

  it("sends the home that it asked with, also when the list of chats changed meanwhile", async () => {
    let decide = (_routing: unknown) => {};
    resolveMessageRouting.mockImplementation(() => new Promise((resolve) => { decide = resolve; }));
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const view = await mount(THREAD);
    await send(view, "what is new?");
    expect(resolveMessageRouting.mock.calls[0]?.[4]).toEqual(CONTAINER);
    // The list of the server names no home.
    const threads = [{ ...SUMMARY, assistantPackage: undefined, updatedAt: "2027-01-01T00:00:00.000Z" }];
    const real = globalThis.fetch;
    const listed = vi.fn(async () => new Response(JSON.stringify(threads)));
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => (url === "/api/assistants/threads" && init?.method !== "POST" ? listed() : real(url, init)));
    await act(async () => { await vi.advanceTimersByTimeAsync(5_100); });
    expect(listed).toHaveBeenCalled();
    await act(async () => {
      decide({ shouldCallLlm: true, chatEndpoint: "/api/assistants/chat", hostRuntimeMention: mention("acme"), nobodyNamed: true });
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(drives).toHaveLength(1);
    expect(drives[0]).toMatchObject({ shownAssistant: "acme", chatContainer: CONTAINER });
  });

  it("names Cinatra in the request when the message named it", async () => {
    const view = await mount();
    await send(view, "@cinatra look at this");
    await waitFor(() => expect(drives).toHaveLength(1));
    expect(drives[0].assistant).toBe("cinatra");
  });

  it("names Cinatra when it takes over for an assistant that stayed silent", async () => {
    resolveMessageRouting.mockResolvedValue({
      shouldCallLlm: false, activeHandle: "acme", externalMentions: [mention("acme")],
    });
    const view = await mount();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await send(view, "what is new?");
    expect(drives).toHaveLength(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(EXTERNAL_TAKEOVER_MS + 100);
    });
    expect(drives).toHaveLength(1);
    expect(drives[0]).toMatchObject({ assistant: "cinatra" });
    expect(drives[0].authorUserId).toBeUndefined();
  });
});

describe("a message without a name while somebody is paused", () => {
  /** The page knows the names of those who take part from the messages that named them. */
  const before = () => [{ id: "u1", role: "user", content: "before", mentions: tagged.map((id) => mention(id.replace("id-", ""))) }];

  it.each([
    ["the assistant of the chat", ACME, [], ["id-acme"]],
    ["Cinatra, and another one takes part", null, ["id-other"], ["id-host"]],
  ] as const)("starts no turn: %s", async (_who, own, takePart, arePaused) => {
    tagged = [...takePart];
    paused = [...arePaused];
    realDecision(own);
    const view = await mount(THREAD, before());
    await send(view, "what is new?");
    // red-first-expect: expected undefined to deeply equal
    expect(resolveMessageRouting.mock.calls.at(-1)?.[4]).toEqual(CONTAINER);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 100));
    });
    expect(drives).toHaveLength(0);
  });
});

/** What a turn of Cinatra asks for, in the chat of another assistant too. */
const ofCinatra = () => {
  expect(drives).toHaveLength(1);
  expect(drives[0]).toMatchObject({ assistant: "cinatra", chatContainer: CONTAINER });
  expect(drives[0].shownAssistant).toBeUndefined();
  expect(drives[0].authorUserId).toBeUndefined();
};

describe("Cinatra goes on as before, and the request names it", () => {
  async function edit(view: ReturnType<typeof render>, text: string) {
    fireEvent.click((await waitFor(() => view.getAllByTitle("Edit message"))).at(-1)!);
    const draft = await waitFor(() => view.container.querySelector("textarea") ?? Promise.reject(new Error("no field")));
    fireEvent.change(draft, { target: { value: text } });
    fireEvent.keyDown(draft, { key: "Enter" });
    await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
  }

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
    ["nobody", "what is new today?", { assistant: undefined, shownAssistant: "acme", authorUserId: "id-acme" }, "acme"],
    ["Cinatra", "@cinatra what is new today?", { assistant: "cinatra", shownAssistant: undefined }, "cinatra"],
  ] as const)("an edited message that names %s follows the rule where others take part, and the answer shows who gave it", async (_whom, text, turn, shown) => {
    // red-first-expect: expected undefined to deeply equal
    tagged = ["id-other"];
    together = true;
    answer = "Here is the news";
    const view = await mount(THREAD, [{ id: "u1", role: "user", content: "before", mentions: [mention("other")] }]);
    await edit(view, text);
    expect(resolveMessageRouting.mock.calls.at(-1)?.[4]).toEqual(CONTAINER);
    expect(resolveMessageRouting.mock.calls.at(-1)?.[0]).toBe(text);
    expect(drives).toHaveLength(1);
    expect({ assistant: undefined, shownAssistant: undefined, ...drives[0] }).toMatchObject(turn);
    await waitFor(() => expect(view.getByText("Here is the news")).toBeTruthy());
    expect(view.queryAllByText(/^(acme|cinatra|other)$/i).map((e) => e.textContent?.toLowerCase())).toEqual([shown]);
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
    expect(view.queryAllByText(/^(acme|cinatra|other)$/i).map((e) => e.textContent?.toLowerCase())).toEqual(["cinatra"]);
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
  expect(drives[0]).toMatchObject({ authorUserId: "id-host", shownAssistant: "cinatra", boundCard });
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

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

type Drive = { assistant?: string; authorUserId?: string; chatContainer?: unknown; threadId: string };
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

import { EXTERNAL_TAKEOVER_MS } from "../chat-routing";
import type { AssistantDeliveryKind } from "../dispatch-planner";
import { decideMessageRouting, type ChatOwnAssistant, type RoutingBroadcastContext } from "../route-decision";
import type { WidgetManifest } from "@cinatra-ai/sdk-ui";

const CONTAINER = { assistantPackage: "@acme/own-assistant", instanceId: null };
const THREAD = "thr-own";
const SUMMARY = {
  id: THREAD, title: "Own", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z", ...CONTAINER,
};
const mention = (handle: string) => ({ handle, assistantUserId: `id-${handle}`, offset: 0, length: 0 });
const OWN = {
  shouldCallLlm: true, activeHandle: "acme", chatEndpoint: "/api/assistants/chat", hostRuntimeMention: mention("acme"),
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

let paused: string[] = [];
/** The other assistants that take part in the conversation. */
let tagged: string[] = [];

/** The real decision, for a message without a name, from what the page really asks. */
function realDecision(ownAssistant: ChatOwnAssistant | null, delivery: AssistantDeliveryKind = "host-runtime") {
  resolveMessageRouting.mockImplementation(async (...asked: unknown[]) =>
    decideMessageRouting({
      classified: [], deliveryFor: () => delivery, cinatraHostId: "id-host",
      broadcastContext: asked[3] as RoutingBroadcastContext, ownAssistant,
    }));
}
const ACME: ChatOwnAssistant = { kind: "assistant", assistantUserId: "id-acme", handle: "acme", packageName: CONTAINER.assistantPackage };

async function mount(threadId?: string, messages: unknown[] = []) {
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const u = String(url);
    if (u === "/api/assistants/threads" && init?.method === "POST") return new Response("{}");
    if (u === "/api/assistants/threads") return new Response(JSON.stringify([SUMMARY]));
    if (u === `/api/assistants/threads/${THREAD}`) return new Response(JSON.stringify({ ...SUMMARY, messages, pausedParticipants: paused, taggedAssistantUserIds: tagged, slackMode: false }));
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

beforeEach(() => {
  drives.length = 0;
  paused = [];
  tagged = [];
  resolveMessageRouting.mockReset();
  resolveMessageRouting.mockResolvedValue(OWN);
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  vi.unstubAllGlobals();
});

describe("the page in the chat of another assistant", () => {
  it("asks with the assistant of the chat", async () => {
    // red-first-expect: expected undefined to deeply equal
    const view = await mount();
    await send(view, "what is new?");
    await waitFor(() => expect(drives).toHaveLength(1));
    expect(resolveMessageRouting.mock.calls[0]?.[4]).toEqual(CONTAINER);
    expect(drives[0]).toMatchObject({ assistant: "acme" });
  });

  it("names Cinatra in the request when the message named it", async () => {
    resolveMessageRouting.mockResolvedValue({
      shouldCallLlm: true, activeHandle: "cinatra", hostAssistantUserId: "id-host", hostSelector: "cinatra",
    });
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
  });

  it("shows after an edit that it waits for an outside assistant, and stops when the time is over", async () => {
    // red-first-expect: to be null
    resolveMessageRouting.mockResolvedValue({ shouldCallLlm: false, activeHandle: "acme", externalMentions: [mention("acme")] });
    const view = await mount(THREAD, [{ id: "u1", role: "user", content: "what is new?" }]);
    fireEvent.click(await waitFor(() => view.getByTitle("Edit message")));
    const draft = await waitFor(() => view.container.querySelector("textarea") ?? Promise.reject(new Error("no field")));
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.change(draft, { target: { value: "what is new today?" } });
    fireEvent.keyDown(draft, { key: "Enter" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(view.queryByText("Waiting for @acme...")).not.toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(EXTERNAL_TAKEOVER_MS + 100);
    });
    expect(view.queryByText("Waiting for @acme...")).toBeNull();
    expect(drives).toHaveLength(0);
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

  it.each([
    ["it is paused", ["id-acme"], ["id-host"], 0],
    ["it is paused, and so is another one that takes part", ["id-acme", "id-other"], ["id-host", "id-other"], 0],
    ["it is paused, and another one takes part", ["id-acme", "id-other"], ["id-host"], 0],
    ["nobody is paused", ["id-acme"], [], 1],
    ["nobody is paused, and another one stays silent too", ["id-acme", "id-other"], [], 1],
  ] as const)("Cinatra takes over for a silent outside assistant only when it is not paused: %s", async (_who, takePart, arePaused, turns) => {
    tagged = [...takePart];
    paused = [...arePaused];
    realDecision(ACME, "webhook");
    const view = await mount(THREAD, before());
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await send(view, "what is new?");
    expect(view.queryByText("Waiting for @acme...")).not.toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(EXTERNAL_TAKEOVER_MS + 100);
    });
    expect(view.queryByText("Waiting for @acme...")).toBeNull();
    expect(drives).toHaveLength(turns);
  });
});

describe("the wait for the outside assistant of the chat", () => {
  const answer = (from: string) => ({ id: `new-${from}`, role: "assistant", content: `This is ${from}`, authorUserId: `id-${from}` });

  it.each([
    ["another one answers and it stays silent", ["other"], 1],
    ["it answers first and another one after it", ["acme", "other"], 0],
  ] as const)("ends only with an answer of that assistant: %s", async (_what, answers, turns) => {
    tagged = ["id-acme", "id-other"];
    realDecision(ACME, "webhook");
    const stored: unknown[] = [
      { id: "u1", role: "user", content: "before", mentions: [mention("acme"), mention("other")] },
      // An older answer of the same assistant does not count.
      { id: "a1", role: "assistant", content: "older", authorUserId: "id-acme" },
    ];
    // Before the page is there, so that its regular read runs on this clock too.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const view = await mount(THREAD, stored);
    await send(view, "what is new?");
    const saved = vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "POST").map(([, init]) => JSON.parse(String(init?.body)));
    stored.push(saved.at(-1).messages.at(-1), ...answers.map(answer));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_100);
    });
    expect(view.queryByText("This is other")).not.toBeNull();
    expect(view.queryByText("Waiting for @acme...") !== null).toBe(turns === 1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(EXTERNAL_TAKEOVER_MS);
    });
    expect(view.queryByText("Waiting for @acme...")).toBeNull();
    expect(drives.map((d) => d.assistant)).toEqual(Array(turns).fill("cinatra"));
  });
});

describe("the check of the stream before the first turn", () => {
  /** Sends a message; the check answers only when the returned function is called. */
  async function sendDuringTheCheck() {
    const checked = Promise.withResolvers<boolean>();
    const { ensureAssistantChatWireNegotiated } = await import("../ag-ui-chat-client");
    const view = await mount(THREAD, [{ id: "u1", role: "user", content: "before" }]);
    vi.mocked(ensureAssistantChatWireNegotiated).mockReturnValueOnce(checked.promise);
    await send(view, "what is new?");
    expect(drives).toHaveLength(0);
    return { view, answer: () => act(async () => { checked.resolve(true); await new Promise((r) => setTimeout(r, 50)); }) };
  }

  it("starts the turn when the conversation is still open", async () => {
    const { answer } = await sendDuringTheCheck();
    await answer();
    expect(drives).toHaveLength(1);
  });

  it("starts no turn when another conversation is open by then", async () => {
    // red-first-expect: to have a length of
    const { view, answer } = await sendDuringTheCheck();
    view.unmount();
    await mount("thr-other");
    await answer();
    expect(drives).toHaveLength(0);
  });

  it("starts no turn for a message that was edited away by then", async () => {
    const { view, answer } = await sendDuringTheCheck();
    // The edit stays in the air, so only its removal of the message counts here.
    resolveMessageRouting.mockReturnValue(new Promise(() => {}));
    fireEvent.click(view.getAllByTitle("Edit message").at(-1)!);
    const draft = await waitFor(() => view.container.querySelector("textarea") ?? Promise.reject(new Error("no field")));
    fireEvent.change(draft, { target: { value: "what is new today?" } });
    fireEvent.keyDown(draft, { key: "Enter" });
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    await answer();
    expect(drives).toHaveLength(0);
  });
});

describe("the page goes on by itself after a form was saved", () => {
  async function saveForm() {
    const view = await mount(THREAD, [
      { id: "u1", role: "user", content: "make a thing" },
      { id: "a1", role: "assistant", content: "Ready. [confirm-thing:0f0f4a25-6a0d-4c60-9d3a-2f1a1b1c9d20]", authorUserId: "id-acme" },
    ]);
    const button = await waitFor(() => view.getByRole("button", { name: "Create thing" }));
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.click(button);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(view.getByText(/Thing created\./)).toBeTruthy();
    expect(resolveMessageRouting.mock.calls.at(-1)?.[4]).toEqual(CONTAINER);
    return view;
  }
  const afterTheWait = () =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(EXTERNAL_TAKEOVER_MS + 100);
    });

  it("with the assistant of the chat", async () => {
    await saveForm();
    expect(drives).toHaveLength(1);
    expect(drives[0]).toMatchObject({ authorUserId: "id-acme" });
  });

  it("with Cinatra by name when that assistant answers through an outside service", async () => {
    // Nothing tells the outside service about the saved form, so there is nobody to wait for.
    realDecision(ACME, "webhook");
    await saveForm();
    expect(drives).toHaveLength(1);
    expect(drives[0]).toMatchObject({ assistant: "cinatra" });
    await afterTheWait();
    expect(drives).toHaveLength(1);
  });

  it.each([
    ["the assistant of the chat is paused", ACME, "host-runtime", [], ["id-acme"]],
    ["the assistant of the chat is paused and another one takes part", ACME, "host-runtime", ["id-other"], ["id-acme"]],
    ["the assistant of the chat answers through an outside service and Cinatra is paused", ACME, "webhook", [], ["id-host"]],
    ["Cinatra is paused under its id and another one takes part", null, "host-runtime", ["id-other"], ["id-host"]],
    ["Cinatra is paused under its name and another one takes part", null, "host-runtime", ["id-other"], ["cinatra"]],
  ] as const)("sends nothing while %s", async (_who, own, delivery, takePart, arePaused) => {
    // red-first-expect: expected undefined to deeply equal
    tagged = [...takePart];
    paused = [...arePaused];
    realDecision(own, delivery);
    await saveForm();
    await afterTheWait();
    expect(drives).toHaveLength(0);
  });

  it("goes on with Cinatra in its own chat without other participants, paused or not", async () => {
    paused = ["id-host"];
    realDecision(null);
    await saveForm();
    expect(drives).toHaveLength(1);
    expect(drives[0]).toMatchObject({ authorUserId: "id-host" });
    expect(drives[0].assistant).toBeUndefined();
  });

  it("sends nothing when the confirmation was edited away while it asked who goes on", async () => {
    // red-first-expect: expected undefined to deeply equal
    const asked = Promise.withResolvers<unknown>();
    resolveMessageRouting.mockReturnValueOnce(asked.promise);
    const view = await saveForm();
    // The edit stays in the air, so only its removal of the later messages counts here.
    resolveMessageRouting.mockReturnValue(new Promise(() => {}));
    fireEvent.click(view.getByTitle("Edit message"));
    const draft = await waitFor(() => view.container.querySelector("textarea") ?? Promise.reject(new Error("no field")));
    fireEvent.change(draft, { target: { value: "make another thing" } });
    fireEvent.keyDown(draft, { key: "Enter" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(view.queryByText(/Thing created\./)).toBeNull();
    await act(async () => {
      asked.resolve(OWN);
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(drives).toHaveLength(0);
  });

  it("sends nothing when the page was replaced by another conversation while it asked who goes on", async () => {
    // red-first-expect: expected undefined to deeply equal
    const asked = Promise.withResolvers<unknown>();
    resolveMessageRouting.mockReturnValueOnce(asked.promise);
    const view = await saveForm();
    view.unmount();
    await mount("thr-other");
    await act(async () => {
      asked.resolve(OWN);
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(drives).toHaveLength(0);
  });

  it("sends nothing and says so when it cannot ask while somebody is paused", async () => {
    // red-first-expect: expected undefined to deeply equal
    paused = ["id-acme"];
    resolveMessageRouting.mockRejectedValue(new Error("offline"));
    const view = await saveForm();
    await afterTheWait();
    expect(drives).toHaveLength(0);
    expect(view.getByText(/could not be checked who answers/)).toBeTruthy();
  });
});

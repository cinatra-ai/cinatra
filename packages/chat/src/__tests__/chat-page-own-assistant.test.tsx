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
import type { WidgetManifest } from "@cinatra-ai/sdk-ui";

const CONTAINER = { assistantPackage: "@acme/own-assistant", instanceId: null };
const THREAD = "thr-own";
const OTHER = "thr-other";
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

const saves: Array<Record<string, unknown>> = [];

let paused: string[] = [];
let activation: Promise<Response> | null = null;

async function mount(threadId?: string, messages: unknown[] = []) {
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const u = String(url);
    if (u === "/api/assistants/threads" && init?.method === "POST") {
      saves.push(JSON.parse(String(init.body)));
      return new Response("{}");
    }
    if (u.endsWith("/activate") && activation) return activation;
    if (u === "/api/assistants/threads") return new Response(JSON.stringify([SUMMARY]));
    if (u === `/api/assistants/threads/${THREAD}`) return new Response(JSON.stringify({ ...SUMMARY, messages, pausedParticipants: paused }));
    if (u === `/api/assistants/threads/${OTHER}`) {
      return new Response(JSON.stringify({ ...SUMMARY, id: OTHER, messages: [{ id: "u9", role: "user", content: "another question" }] }));
    }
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

async function openTheOther(view: ReturnType<typeof render>) {
  await act(async () => {
    window.dispatchEvent(new CustomEvent("cinatra:chat:select", { detail: { threadId: OTHER } }));
    await new Promise((done) => setTimeout(done, 200));
  });
  expect(view.getByText("another question")).toBeTruthy();
}

async function editTo(view: ReturnType<typeof render>, text: string) {
  fireEvent.click(view.container.querySelectorAll('[title="Edit message"]')[0]!);
  const draft = await waitFor(() => {
    const field = view.container.querySelector("textarea");
    expect(field).not.toBeNull();
    return field as HTMLTextAreaElement;
  });
  fireEvent.change(draft, { target: { value: text } });
  fireEvent.keyDown(draft, { key: "Enter" });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(200);
  });
}

/** An answer that comes only when the test says so. */
function held<T>() {
  let settle!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    settle = done;
  });
  return { promise, settle };
}

beforeEach(() => {
  drives.length = 0;
  saves.length = 0;
  paused = [];
  activation = null;
  resolveMessageRouting.mockReset();
  resolveMessageRouting.mockResolvedValue(OWN);
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  vi.unstubAllGlobals();
});

describe("the page in the chat of another assistant", () => {
  it("asks with the assistant of the chat, and the first save names it", async () => {
    // red-first-expect: expected undefined to deeply equal
    const view = await mount();
    await send(view, "what is new?");
    await waitFor(() => expect(drives).toHaveLength(1));
    expect(resolveMessageRouting.mock.calls[0]?.[4]).toEqual(CONTAINER);
    expect(saves[0]?.chatContainer).toEqual(CONTAINER);
    expect(drives[0]).toMatchObject({ assistant: "acme" });
    await send(view, "and now?");
    await waitFor(() => expect(resolveMessageRouting).toHaveBeenCalledTimes(2));
    expect(saves.slice(1).some((s) => s.chatContainer)).toBe(false);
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
    expect(drives[0]).toMatchObject({ assistant: "cinatra", authorUserId: "id-host" });
  });

  it("does not take over in another conversation that was opened while it waited", async () => {
    resolveMessageRouting.mockResolvedValue({
      shouldCallLlm: false, activeHandle: "acme", externalMentions: [mention("acme")],
    });
    const view = await mount(THREAD);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await send(view, "what is new?");
    await act(async () => {
      window.dispatchEvent(new CustomEvent("cinatra:chat:select", { detail: { threadId: OTHER } }));
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(view.getByText("another question")).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(EXTERNAL_TAKEOVER_MS + 100);
    });
    expect(drives).toHaveLength(0);
  });

  it.each([
    ["an assistant that answers itself", OWN],
    ["an assistant that answers through an outside service", {
      shouldCallLlm: false, activeHandle: "acme", externalMentions: [mention("acme")],
    }],
  ])("sends nothing into another conversation that was opened while it asked: %s", async (_name, answer) => {
    // red-first-expect: to have a length of +0 but got 1
    const asked = held<unknown>();
    resolveMessageRouting.mockReturnValue(asked.promise);
    const view = await mount(THREAD);
    await send(view, "what is new?");
    expect(resolveMessageRouting).toHaveBeenCalledTimes(1);
    await openTheOther(view);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await act(async () => {
      asked.settle(answer);
      await vi.advanceTimersByTimeAsync(EXTERNAL_TAKEOVER_MS + 100);
    });
    expect(drives).toHaveLength(0);
  });

  it("does not take over for a message that was edited while it waited", async () => {
    // red-first-expect: to have a length of +0 but got 1
    resolveMessageRouting.mockResolvedValue({
      shouldCallLlm: false, activeHandle: "acme", externalMentions: [mention("acme")],
    });
    const view = await mount(THREAD);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await send(view, "what is new?");
    // The assistant is paused by the time the message is edited.
    resolveMessageRouting.mockResolvedValue({ shouldCallLlm: false, isBroadcast: true });
    await editTo(view, "never mind");
    expect(view.getByText("never mind")).toBeTruthy();
    expect(resolveMessageRouting).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(EXTERNAL_TAKEOVER_MS + 100);
    });
    expect(drives).toHaveLength(0);
  });

  it.each([
    ["an assistant that answers itself", OWN],
    ["an assistant that answers through an outside service", {
      shouldCallLlm: false, activeHandle: "acme", externalMentions: [mention("acme")],
    }],
  ])("does not answer a message that was edited while it asked: %s", async (_name, answer) => {
    // red-first-expect: to have a length of +0 but got 1
    const asked = held<unknown>();
    resolveMessageRouting.mockReturnValueOnce(asked.promise);
    resolveMessageRouting.mockResolvedValue({ shouldCallLlm: false, isBroadcast: true });
    const view = await mount(THREAD);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await send(view, "what is new?");
    await editTo(view, "never mind");
    expect(view.getByText("never mind")).toBeTruthy();
    expect(resolveMessageRouting).toHaveBeenCalledTimes(2);
    await act(async () => {
      asked.settle(answer);
      await vi.advanceTimersByTimeAsync(EXTERNAL_TAKEOVER_MS + 100);
    });
    expect(drives).toHaveLength(0);
  });

  it("shows at each answer the name of the assistant that gave it", async () => {
    const view = await mount(THREAD, [
      { id: "u1", role: "user", content: "first question" },
      { id: "a1", role: "assistant", content: "answer one", authorUserId: "id-acme" },
      { id: "u2", role: "user", content: "@cinatra second question", mentions: [mention("cinatra")] },
      { id: "a2", role: "assistant", content: "answer two", authorUserId: "id-host" },
    ]);
    await waitFor(() => expect(view.getByText("answer two")).toBeTruthy());
    await send(view, "what is new?");
    await waitFor(() => expect(drives).toHaveLength(1));
    const nameAt = (text: string) => {
      let el: HTMLElement | null = view.getByText(text);
      while (el && !/@?(acme|cinatra)/i.test((el.textContent ?? "").replace(text, ""))) el = el.parentElement;
      return (el?.textContent ?? "").replace(text, "");
    };
    expect(nameAt("answer one")).toMatch(/acme/i);
    expect(nameAt("answer two")).toMatch(/cinatra/i);
    expect(nameAt("answer two")).not.toMatch(/acme/i);
  });
});

describe("the page goes on by itself after a form was saved", () => {
  const EXTERNAL = { shouldCallLlm: false, activeHandle: "acme", externalMentions: [mention("acme")] };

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
    resolveMessageRouting.mockResolvedValue(EXTERNAL);
    await saveForm();
    expect(drives).toHaveLength(1);
    expect(drives[0]).toMatchObject({ assistant: "cinatra", authorUserId: "id-host" });
    await afterTheWait();
    expect(drives).toHaveLength(1);
  });

  it("sends nothing while the assistant of the chat is paused", async () => {
    resolveMessageRouting.mockResolvedValue({ shouldCallLlm: false, isBroadcast: true });
    await saveForm();
    await afterTheWait();
    expect(drives).toHaveLength(0);
  });

  it("sends nothing and says so when it cannot ask while somebody is paused", async () => {
    // red-first-expect: to have a length of +0 but got 1
    paused = ["id-acme"];
    resolveMessageRouting.mockRejectedValue(new Error("offline"));
    const view = await saveForm();
    await afterTheWait();
    expect(drives).toHaveLength(0);
    expect(view.getByText(/could not be checked who answers/)).toBeTruthy();
  });

  it("writes nothing into another conversation that was opened meanwhile", async () => {
    // red-first-expect: to be null
    const created = held<Response>();
    activation = created.promise;
    const view = await mount(THREAD, [
      { id: "u1", role: "user", content: "make a thing" },
      { id: "a1", role: "assistant", content: "Ready. [confirm-thing:0f0f4a25-6a0d-4c60-9d3a-2f1a1b1c9d20]", authorUserId: "id-acme" },
    ]);
    fireEvent.click(await waitFor(() => view.getByRole("button", { name: "Create thing" })));
    await openTheOther(view);
    await act(async () => {
      created.settle(new Response("{}"));
      await new Promise((done) => setTimeout(done, 100));
    });
    expect(view.queryByText(/Thing created\./)).toBeNull();
    expect(view.getByText("another question")).toBeTruthy();
    expect(drives).toHaveLength(0);
    expect(saves.filter((s) => s.id === OTHER)).toEqual([]);
  });
});

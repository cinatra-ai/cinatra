// @vitest-environment jsdom
/**
 * A file goes only with a message from the box it was added in (cinatra#7835).
 *
 * The page is the real one, with its real prompt box and file picker. The files
 * a message carries are read from the message the page stores.
 */
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, renderHook, waitFor } from "@testing-library/react";
import { useBrokeredComposerInputs } from "../brokered-composer-inputs";
import type { ConversationServiceTransport } from "../conversation-services";

vi.mock("next-themes", () => ({ useTheme: () => ({ resolvedTheme: "light" }) }));
vi.mock("@/lib/auth-client", () => ({
  authClient: { useSession: () => ({ data: null, isPending: false }) },
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/chat",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("../actions", () => ({
  resolveMessageRouting: vi.fn(async () => ({ shouldCallLlm: true })),
  setAssistantPauseState: vi.fn(async () => undefined),
  extractHitlGateValuesAction: vi.fn(async () => ({})),
}));
// Server modules the list of messages reaches; without these it never mounts.
vi.mock("../../../agents/src/run-recommendation-actions", () => ({}));
vi.mock("../../../agents/src/agent-hitl-screen-actions", () => ({}));
vi.mock("../../../agents/src/hitl-actions", () => ({}));
vi.mock("../../../agents/src/server-actions", () => ({}));
vi.mock("../pending-call-actions", () => ({
  listPendingToolConfirmations: async () => ({ rows: [] }),
  decidePendingToolCall: async () => ({ ok: true }),
}));
vi.mock("../undo-actions", () => ({
  recentUndoableChangeSetForRunAction: async () => ({ changeSetId: null }),
}));
vi.mock("@/components/data-safety/undo-toast", () => ({ undoDeepLink: (id: string) => id }));
vi.mock("../inline-agent-run-card", () => ({ InlineAgentRunCard: () => null }));

// Some Node builds have a global `localStorage` that hides the one of jsdom.
const store = new Map<string, string>();
Object.defineProperty(window, "localStorage", {
  configurable: true,
  value: {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
  },
});

const A = "chat-a-7835";
const B = "chat-b-7835";
const summary = (id: string) => ({
  id,
  title: id,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-02T00:00:00.000Z",
});

type WireMessage = { role: string; content: string; attachments?: { filename?: string }[] };
/** The chat and its newest message of the person, once for every time the page stores a chat. */
let stored: { chat: string; message: WireMessage }[] = [];
/** Opens the uploads that are held back; `null` lets each one through at once. */
let uploadGate: Promise<void> | null = null;
let uploadsStarted = 0;

function installNetwork() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u === "/api/artifacts/upload") {
        uploadsStarted += 1;
        await uploadGate;
        const name = new Headers(init?.headers).get("X-Artifact-Filename");
        return Response.json({ ok: true, ref: { artifactId: name, mime: "text/plain" } });
      }
      if (u === "/api/assistants/threads") {
        if (init?.method !== "POST") return Response.json([summary(A), summary(B)]);
        const thread = JSON.parse(String(init.body)) as { id: string; messages: WireMessage[] };
        stored.push({ chat: thread.id, message: thread.messages.findLast((m) => m.role === "user")! });
        return new Response("{}");
      }
      const id = [A, B].find((t) => u === `/api/assistants/threads/${t}`);
      if (id)
        return Response.json({
          ...summary(id),
          messages: [{ id: `${id}-1`, role: "user", content: `the text of ${id}` }],
        });
      if (u.startsWith("/api/assistants/threads/")) return Response.json(null);
      if (u === "/api/assistants/list") return Response.json([]);
      return new Response("{}");
    }),
  );
}

async function settle() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
}

async function openPage(initialThreadId?: string) {
  const { ChatPage } = await import("../chat-page");
  const view = render(<ChatPage userId="u-1" {...(initialThreadId ? { initialThreadId } : {})} />);
  if (initialThreadId) await view.findByText(`the text of ${initialThreadId}`, {}, { timeout: 15_000 });
  await settle();
  return view;
}
type Page = Awaited<ReturnType<typeof openPage>>;

async function addFile(page: Page, name: string) {
  const before = uploadsStarted;
  const picker = page.container.querySelector<HTMLInputElement>('input[type="file"]')!;
  fireEvent.change(picker, { target: { files: [new File(["x"], name, { type: "text/plain" })] } });
  await waitFor(() => expect(uploadsStarted).toBe(before + 1));
  await settle();
}

async function openChat(page: Page, threadId: string) {
  act(() => {
    window.dispatchEvent(new CustomEvent("cinatra:chat:select", { detail: { threadId } }));
  });
  await page.findByText(`the text of ${threadId}`, {}, { timeout: 15_000 });
  await settle();
}

/** Types and sends; answers with the chat that got the message and the names of its files. */
async function send(page: Page, text: string) {
  const editor = page.getByTestId("chat-prompt-input");
  editor.textContent = text;
  fireEvent.input(editor);
  fireEvent.keyDown(editor, { key: "Enter" });
  await waitFor(() => expect(stored.at(-1)?.message.content).toBe(text), { timeout: 5_000 });
  await settle();
  const { chat, message } = stored.at(-1)!;
  return { chat, files: (message.attachments ?? []).map((file) => file.filename) };
}

beforeEach(async () => {
  const { forgetRememberedTranscripts } = await import("../thread-activity");
  forgetRememberedTranscripts();
  store.clear();
  stored = [];
  uploadGate = null;
  uploadsStarted = 0;
  installNetwork();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("a file goes only with a message from the box it was added in (cinatra#7835)", () => {
  it("a file added in one chat stays in that chat", async () => {
    const page = await openPage(A);
    await addFile(page, "price-list.txt");
    await openChat(page, B);
    expect(await send(page, "a question in B")).toEqual({ chat: B, files: [] });
    await openChat(page, A);
    expect(await send(page, "a question in A")).toEqual({ chat: A, files: ["price-list.txt"] });
    expect(await send(page, "one more question in A")).toEqual({ chat: A, files: [] });
  });

  it("a file whose upload ends in another chat goes to the chat it was added in", async () => {
    let open = () => {};
    uploadGate = new Promise((r) => (open = r));
    const page = await openPage(A);
    await addFile(page, "price-list.txt");
    await openChat(page, B);
    open();
    await settle();
    expect(await send(page, "a question in B")).toEqual({ chat: B, files: [] });
    await openChat(page, A);
    expect(await send(page, "a question in A")).toEqual({ chat: A, files: ["price-list.txt"] });
  });

  it("a file added on the start page stays there when a chat is opened", async () => {
    const page = await openPage();
    await addFile(page, "price-list.txt");
    await openChat(page, B);
    expect(await send(page, "a question in B")).toEqual({ chat: B, files: [] });
    act(() => void window.dispatchEvent(new CustomEvent("cinatra:chat:new")));
    await settle();
    const first = await send(page, "the first question");
    expect(first.files).toEqual(["price-list.txt"]);
    expect([undefined, A, B]).not.toContain(first.chat);
  });

  // red-first-pin: a file still uploading on the start page goes with the next message of the chat it opened
  it("a file still uploading on the start page goes with the next message of the chat it opened", async () => {
    let open = () => {};
    uploadGate = new Promise((r) => (open = r));
    const page = await openPage();
    await addFile(page, "price-list.txt");
    const first = await send(page, "the first question");
    expect(first.files).toEqual([]);
    expect([undefined, A, B]).not.toContain(first.chat);
    open();
    await settle();
    expect(await send(page, "the second question")).toEqual({ chat: first.chat, files: ["price-list.txt"] });
  });

  it("the chat window on a website keeps the same rule", async () => {
    const transport: ConversationServiceTransport = { authHeaders: () => ({}), credentialsMode: "omit" };
    const { result, rerender } = renderHook(
      ({ threadId }) => useBrokeredComposerInputs({ threadId, transport }),
      { initialProps: { threadId: A } },
    );
    await act(async () => {
      await result.current.onAttachmentsSelected([new File(["x"], "price-list.txt")]);
    });
    rerender({ threadId: B });
    await settle();
    expect(result.current.takePendingAttachments()).toEqual([]);
    rerender({ threadId: A });
    await settle();
    expect(result.current.takePendingAttachments()).toMatchObject([{ filename: "price-list.txt" }]);
    expect(result.current.takePendingAttachments()).toEqual([]);
  });
});

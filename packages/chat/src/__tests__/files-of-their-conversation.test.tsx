// @vitest-environment jsdom
/**
 * A chosen file belongs to the conversation that was open when it was chosen, on
 * the mounted page (cinatra#8212): it goes with the next message of that
 * conversation and of no other, also when its upload ends after the reader opened
 * another one. A refused file is reported in its own conversation only.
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

import { useBrokeredComposerInputs, type BrokeredComposerInputs } from "../brokered-composer-inputs";
import { ConversationColumn, useConversationColumnTurns } from "../conversation-column";

/** One message as it was sent to the server. A turn sends no id of a message, a save does. */
type Line = { thread: string; id?: string; text: string; files: string[] };
/** The whole history of each save and of each turn of Cinatra, as it was sent, in this order. */
const saves: Line[][] = [];
const turns: Line[][] = [];
const historyOf = (thread: string, messages: unknown): Line[] =>
  (messages as Array<{ id?: string; content: string; attachments?: Array<{ filename: string }> }>).map((m) => ({
    thread, id: m.id, text: m.content, files: (m.attachments ?? []).map((file) => file.filename),
  }));

/** A message that a case expects. Each call is another message, also with the same text. */
const message = (thread: string, text: string, ...files: string[]) => ({ thread, text, files });
type Expected = ReturnType<typeof message>;
/** The turns carried these histories and no others: one turn for each message that was sent. */
const expectAsked = (...histories: Expected[][]) => expect(turns).toEqual(histories);
/**
 * The turns and the saves carried these histories, in this order. In the saves a message has
 * an id and keeps it, and two messages have two. A save may only repeat the one directly before it.
 */
function expectSaid(...histories: Expected[][]) {
  expectAsked(...histories);
  for (const line of saves.flat()) expect(line.id).toEqual(expect.stringMatching(/\S/));
  const changes = saves.filter((history, at) => at === 0 || JSON.stringify(history) !== JSON.stringify(saves[at - 1]));
  // The page makes the ids. Here each one is the number of its message.
  const ids = [...new Set(changes.flat().map((line) => line.id))];
  const messages = [...new Set(histories.flat())];
  expect(changes.map((history) => history.map((line) => ({ ...line, id: ids.indexOf(line.id) })))).toEqual(
    histories.map((history) => history.map((line) => ({ ...line, id: messages.indexOf(line) }))),
  );
}
/** Set: an upload is answered when this ends, except that of a file named "ready". */
let uploading: Promise<void> | undefined;
vi.mock("../ag-ui-chat-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ag-ui-chat-client")>()),
  ensureAssistantChatWireNegotiated: vi.fn(async () => true),
  driveAssistantChatTurn: vi.fn(async (turn: { threadId: string; messages: unknown }) => void turns.push(historyOf(turn.threadId, turn.messages))),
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

const stored: Record<string, unknown[]> = {};
const thread = (id: string) => ({
  id, title: id, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z", messages: stored[id] ?? [],
});

function answerRequests() {
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url);
    const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
    if (path === "/api/artifacts/upload") {
      const { name } = init!.body as File;
      if (!name.startsWith("ready")) await uploading;
      return name.endsWith(".exe") ? json({ error: `${name} is refused` }, 415) : json({ ok: true, ref: { artifactId: name } });
    }
    if (path === "/api/assistants/threads" && init?.method === "POST") {
      const sent = JSON.parse(String(init.body)) as { id: string; messages: unknown[] };
      stored[sent.id] = sent.messages;
      saves.push(historyOf(sent.id, sent.messages));
      return json({});
    }
    if (path === "/api/assistants/threads") return json([thread("thr-one"), thread("thr-other")]);
    if (path === "/api/assistants/list") return json({ assistants: [] });
    if (path.startsWith("/api/assistants/threads/")) return json(thread(path.split("/").at(-1)!));
    return json({});
  }));
}

/** `initialThreadId` undefined: the page starts with a new chat. */
async function mount(initialThreadId?: string) {
  answerRequests();
  const { ChatPage } = await import("../chat-page");
  const view = render(<ChatPage initialThreadId={initialThreadId} userId={`u-${(person += 1)}`} />);
  await waitFor(() => expect(view.container.querySelector('[data-testid="chat-prompt-input"]')).not.toBeNull(), { timeout: 10_000 });
  await act(async () => {
    await import("../chat-messages-view"); // the message list sits behind a lazy boundary
    await new Promise((done) => setTimeout(done, 50));
  });
  return view;
}
type View = ReturnType<typeof render>;
/** Another one in each test: the page remembers messages per person. */
let person = 0;

const pass = (ms = 80) => act(async () => void (await new Promise((done) => setTimeout(done, ms))));
async function choose(view: View, ...names: string[]) {
  const field = view.container.querySelector<HTMLInputElement>('input[type="file"]')!;
  fireEvent.change(field, { target: { files: names.map((name) => new File(["x"], name, { type: "text/plain" })) } });
  await pass();
}
async function send(view: View, text: string) {
  const editor = Array.from(view.container.querySelectorAll<HTMLElement>('[data-testid="chat-prompt-input"]')).at(-1)!;
  editor.textContent = text;
  fireEvent.input(editor);
  fireEvent.keyDown(editor, { key: "Enter" });
  await waitFor(() => expect(turns.at(-1)?.at(-1)?.text).toBe(text));
  await pass(); // the turn ends, and the page takes the next message
}
async function open(threadId: string | null) {
  act(() => void window.dispatchEvent(threadId ? new CustomEvent("cinatra:chat:select", { detail: { threadId } }) : new CustomEvent("cinatra:chat:new")));
  await pass();
}
const notice = (view: View) => view.queryByLabelText("Attachment not added");
/** The files that the notice names. */
const refused = (view: View) => Array.from(notice(view)?.querySelectorAll("li") ?? []).map((line) => /[a-z]+\.exe/.exec(line.textContent ?? "")?.[0]);
/** The id that the first message gave the new chat. No other chat was made. */
const idOfTheNewChat = () => {
  const made = Object.keys(stored).filter((id) => id !== "thr-one" && id !== "thr-other");
  expect(made).toHaveLength(1);
  return made[0]!;
};

// The message list is a lazy part of the column: loaded here, its first load is inside no wait (cinatra#8802).
await import("../chat-messages-view");

beforeEach(() => {
  saves.length = 0;
  turns.length = 0;
  uploading = undefined;
  for (const id of Object.keys(stored)) delete stored[id];
  resolveMessageRouting.mockReset();
  resolveMessageRouting.mockResolvedValue({ shouldCallLlm: true, chatEndpoint: "/api/assistants/chat" });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** The composer inputs of the chat inside a website, over the column that it draws. */
function Embedded({ threadId }: { threadId: string }) {
  const { onAttachmentsSelected, composerNotice, takePendingAttachments } = useBrokeredComposerInputs({ threadId, transport: TRANSPORT });
  return <EmbeddedColumn key={threadId} {...{ threadId, onAttachmentsSelected, composerNotice, takePendingAttachments }} />;
}
function EmbeddedColumn({ threadId, takePendingAttachments, ...inputs }: { threadId: string } & Pick<BrokeredComposerInputs, "onAttachmentsSelected" | "composerNotice" | "takePendingAttachments">) {
  const column = useConversationColumnTurns({ threadId, transport: { ...TRANSPORT, assistant: "site" }, takePendingAttachments });
  return (
    <ConversationColumn
      {...column} {...inputs} host={HOST} theme="github-light" mentionables={[]} chatViews={{}} placeholder="Type a message..."
      promptStorageKey={`test_${threadId}`} submitAriaLabel="Send message" onActivateResource={() => {}} onActiveGateChange={() => {}}
    />
  );
}
const HOST = { lifecycleSurface: { host: "site_widget" as const } };
const TRANSPORT = { authHeaders: () => ({ Authorization: "Bearer test" }), credentialsMode: "omit" as const };

describe("a chosen file belongs to the conversation that was open when it was chosen", () => {
  it.each([["whose upload has ended", false], ["whose upload is still open", true]] as const)("a file %s when another conversation is opened stays with its own", async (_what, late) => {
    // red-first-expect: to deeply equal
    const upload = Promise.withResolvers<void>();
    const view = await mount("thr-one");
    if (late) uploading = upload.promise;
    await choose(view, "report.txt");
    await open("thr-other");
    upload.resolve();
    await pass();
    await send(view, "hello");
    await open("thr-one");
    await send(view, "here it is");
    await send(view, "and more");
    await pass();
    const here = message("thr-one", "here it is", "report.txt");
    expectSaid([message("thr-other", "hello")], [here], [here, message("thr-one", "and more")]);
  });

  it("each of two conversations keeps its own file", async () => {
    // red-first-expect: to deeply equal
    const view = await mount("thr-one");
    await choose(view, "one.txt");
    await open("thr-other");
    await choose(view, "other.txt");
    await send(view, "hello");
    await open("thr-one");
    await send(view, "here it is");
    await pass();
    expectSaid([message("thr-other", "hello", "other.txt")], [message("thr-one", "here it is", "one.txt")]);
  });

  it("a new chat keeps its files when its first message gives it an id, also one whose upload ends later", async () => {
    // red-first-expect: to deeply equal
    const upload = Promise.withResolvers<void>();
    const view = await mount();
    await choose(view, "first.txt");
    uploading = upload.promise;
    await choose(view, "late.txt");
    await send(view, "a new question");
    const id = idOfTheNewChat();
    await open("thr-other");
    upload.resolve();
    await pass();
    await send(view, "hello");
    await open(id);
    await send(view, "here it is");
    await pass();
    const first = message(id, "a new question", "first.txt");
    expectSaid([first], [message("thr-other", "hello")], [first, message(id, "here it is", "late.txt")]);
    expect(idOfTheNewChat()).toBe(id);
  });

  it.each([["a conversation", "thr-one"], ["a new chat", undefined]])("two files chosen together in %s: each goes with the first message after its own upload has ended", async (_where, id) => {
    // red-first-expect: to deeply equal
    const upload = Promise.withResolvers<void>();
    const view = await mount(id);
    uploading = upload.promise;
    await choose(view, "ready.txt", "slow.txt");
    await send(view, "with the first");
    const thread = id ?? idOfTheNewChat();
    upload.resolve();
    await pass();
    await send(view, "with the second");
    await pass();
    const first = message(thread, "with the first", "ready.txt");
    expectSaid([first], [first, message(thread, "with the second", "slow.txt")]);
  });

  it.each([["with the button", "button"], ["with the button while it is still empty", "again"], ["with the back button of the browser", "back"]] as const)("a new chat that is opened %s starts without the files of one that was left without a message", async (_how, how) => {
    // red-first-expect: to deeply equal
    const upload = Promise.withResolvers<void>();
    const view = await mount();
    await choose(view, "left.txt", "left.exe");
    expect(refused(view)).toEqual(["left.exe"]);
    uploading = upload.promise;
    await choose(view, "late.txt", "late.exe");
    if (how !== "again") {
      await open("thr-other");
      expect(notice(view)).toBeNull();
      await send(view, "hello");
    }
    if (how !== "back") await open(null);
    else {
      window.history.replaceState(null, "", "/chat");
      act(() => void window.dispatchEvent(new PopStateEvent("popstate")));
      await pass();
    }
    upload.resolve();
    await pass();
    expect(notice(view)).toBeNull();
    await send(view, "a new question");
    await pass();
    const question = [message(idOfTheNewChat(), "a new question")];
    if (how === "again") expectSaid(question);
    else expectSaid([message("thr-other", "hello")], question);
  });

  it("a refused file is reported in its own conversation only, and dismissed only there", async () => {
    // red-first-expect: to be null
    const upload = Promise.withResolvers<void>();
    const view = await mount("thr-one");
    uploading = upload.promise;
    await choose(view, "one.exe");
    await open("thr-other");
    upload.resolve();
    await pass();
    expect(notice(view)).toBeNull();
    await choose(view, "other.exe");
    expect(refused(view)).toEqual(["other.exe"]);
    await open("thr-one");
    expect(refused(view)).toEqual(["one.exe"]);
    await open("thr-other");
    expect(refused(view)).toEqual(["other.exe"]);
    fireEvent.click(notice(view)!.querySelector("button")!);
    expect(notice(view)).toBeNull();
    await open("thr-one");
    expect(refused(view)).toEqual(["one.exe"]);
    await open("thr-other");
    expect(notice(view)).toBeNull();
  });

  it("the chat inside a website follows the same rule", async () => {
    // red-first-expect: to deeply equal
    answerRequests();
    const upload = Promise.withResolvers<void>();
    const view = render(<Embedded threadId="thr-one" />);
    await pass();
    await choose(view, "one.txt", "one.exe");
    uploading = upload.promise;
    await choose(view, "late.txt");
    view.rerender(<Embedded threadId="thr-other" />);
    upload.resolve();
    await pass();
    expect(notice(view)).toBeNull();
    await send(view, "hello");
    view.rerender(<Embedded threadId="thr-one" />);
    await pass();
    expect(refused(view)).toEqual(["one.exe"]);
    await send(view, "here it is");
    await send(view, "and more");
    const here = message("thr-one", "here it is", "one.txt", "late.txt");
    expectAsked([message("thr-other", "hello")], [here], [here, message("thr-one", "and more")]);
  });
});

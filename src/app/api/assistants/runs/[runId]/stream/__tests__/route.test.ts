import { beforeEach, describe, expect, it, vi } from "vitest";

// ---------------------------------------------------------------------------
// Authorization tests for GET /api/assistants/runs/[runId]/stream
// (cinatra#1218): run_id → assistant_turns → thread, then the SAME access
// policy as the legacy thread read (owner / team / admin; legacy unowned rows
// public), with the structured row as the pre-save fallback. Denials are 404
// (existence not disclosed). Last-Event-ID cursors pass through validated.
// ---------------------------------------------------------------------------

const getAuthSession = vi.fn();
const isPlatformAdmin = vi.fn();
const findAssistantTurnByRunId = vi.fn();
const getAssistantThread = vi.fn();
const loadChatThreadForActorAccess = vi.fn();
const subscribeToAgUiEventsWithId = vi.fn();
const readFromElsewhere = vi.fn();

vi.mock("@/lib/auth-session", () => ({
  getAuthSession: () => getAuthSession(),
  isPlatformAdmin: (s: unknown) => isPlatformAdmin(s),
}));
vi.mock("@/lib/assistant-thread-store", () => ({
  findAssistantTurnByRunId: (id: string) => findAssistantTurnByRunId(id),
  getAssistantThread: (id: string) => getAssistantThread(id),
}));
vi.mock("@/lib/assistant-runtime/answer-run", async (original) => ({
  ...(await original<object>()),
  readFromElsewhere: (runId: string, signal: AbortSignal) => readFromElsewhere(runId, signal),
}));
vi.mock("@/lib/chat-thread-store", () => ({
  loadChatThreadForActorAccess: (i: unknown) => loadChatThreadForActorAccess(i),
}));
vi.mock("@cinatra-ai/agent-ui-protocol/server", () => ({
  subscribeToAgUiEventsWithId: (runId: string, opts: unknown) =>
    subscribeToAgUiEventsWithId(runId, opts),
}));

import { projectConversationMessage, streamAssistantTurn } from "../../../../../../../../packages/chat/src/ag-ui-chat-client";
import { GET } from "../route";

function req(runId: string, lastEventId?: string): [Request, { params: Promise<{ runId: string }> }] {
  return [
    new Request(`https://app.test/api/assistants/runs/${runId}/stream`, {
      headers: lastEventId ? { "last-event-id": lastEventId } : {},
    }),
    { params: Promise.resolve({ runId }) },
  ];
}

async function* oneTerminalEvent() {
  yield { id: "1-0", event: { type: "RUN_STARTED", threadId: "th1", runId: "r1" } };
  yield {
    id: "7-0",
    event: { type: "RUN_FINISHED", threadId: "th1", runId: "r1" },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  getAuthSession.mockResolvedValue({ user: { id: "user-1" }, session: {} });
  isPlatformAdmin.mockReturnValue(false);
  findAssistantTurnByRunId.mockReturnValue({ id: "turn-1", threadId: "th1", runId: "r1" });
  loadChatThreadForActorAccess.mockReturnValue({
    payload: {},
    ownerUserId: "user-1",
    teamId: null,
    isActorTeamMember: false,
  });
  getAssistantThread.mockReturnValue(null);
  subscribeToAgUiEventsWithId.mockImplementation(oneTerminalEvent);
  readFromElsewhere.mockReturnValue(new Promise(() => {}));
});

describe("GET /api/assistants/runs/[runId]/stream", () => {
  it("401s an unauthenticated caller", async () => {
    getAuthSession.mockResolvedValue(null);
    const res = await GET(...req("r1"));
    expect(res.status).toBe(401);
  });

  it("404s an unknown runId", async () => {
    findAssistantTurnByRunId.mockReturnValue(null);
    const res = await GET(...req("r-unknown"));
    expect(res.status).toBe(404);
  });

  it("404s (not 403) a cross-user personal thread — existence not disclosed", async () => {
    loadChatThreadForActorAccess.mockReturnValue({
      payload: {},
      ownerUserId: "someone-else",
      teamId: null,
      isActorTeamMember: false,
    });
    const res = await GET(...req("r1"));
    expect(res.status).toBe(404);
    expect(subscribeToAgUiEventsWithId).not.toHaveBeenCalled();
  });

  it("allows a team member on a team thread", async () => {
    loadChatThreadForActorAccess.mockReturnValue({
      payload: {},
      ownerUserId: null,
      teamId: "team-9",
      isActorTeamMember: true,
    });
    const res = await GET(...req("r1"));
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("id: 7-0");
    expect(body).toContain('"type":"RUN_FINISHED"');
  });

  it("falls back to the structured row when no legacy row exists (pre-save reconnect)", async () => {
    loadChatThreadForActorAccess.mockReturnValue(null);
    getAssistantThread.mockReturnValue({ id: "th1", ownerUserId: "user-1", orgId: null });
    const res = await GET(...req("r1"));
    expect(res.status).toBe(200);
  });

  it("404s the structured-row fallback for a non-owner", async () => {
    loadChatThreadForActorAccess.mockReturnValue(null);
    getAssistantThread.mockReturnValue({ id: "th1", ownerUserId: "someone-else", orgId: null });
    const res = await GET(...req("r1"));
    expect(res.status).toBe(404);
  });

  it("counts as a reader of the answer for as long as it reads (cinatra#7964)", async () => {
    await (await GET(...req("r1"))).text();
    expect(readFromElsewhere, "the answer hears of its reader").toHaveBeenCalledOnce();
    const [runId, signal] = readFromElsewhere.mock.calls[0] as [string, AbortSignal];
    expect([runId, signal.aborted]).toEqual(["r1", true]);

    // A reader that goes away in the middle.
    subscribeToAgUiEventsWithId.mockImplementation(async function* () { await new Promise(() => {}); });
    await (await GET(...req("r1"))).body!.cancel();
    expect((readFromElsewhere.mock.calls[1] as [string, AbortSignal])[1].aborted).toBe(true);
  });

  describe("when the reading ends without the end of the answer (cinatra#7964)", () => {
    const words = [
      { type: "RUN_STARTED", threadId: "th1", runId: "r1" },
      { type: "TEXT_MESSAGE_START", messageId: "m1", role: "assistant" },
      { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "Half" },
    ];
    /** The first words, and then the way in which the reading ends. */
    const reading = (then: (signal: AbortSignal) => Promise<unknown>) =>
      subscribeToAgUiEventsWithId.mockImplementation(async function* (_run: string, { signal }: { signal: AbortSignal }) {
        for (const [at, event] of words.entries()) yield { id: `${at + 1}-0`, event };
        await then(signal);
      });
    const closed = () => {
      readFromElsewhere.mockResolvedValue(undefined);
      reading(async (signal) => signal.aborted || new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true })));
    };

    it.each([
      ["the answer was closed, or its server is gone", closed],
      ["the answer lives, and its log says nothing any more", () => reading(async () => {})],
      ["the log cannot be read", () => reading(() => Promise.reject(new Error("Redis is gone")))],
    ])("ends with an error, and says it once: %s", async (_name, arrange) => {
      arrange();
      vi.spyOn(console, "error").mockImplementationOnce(() => {});
      const read = (await GET(...req("r1"))).text();
      const body = await Promise.race([read, new Promise<string>((resolve) => setTimeout(resolve, 1_000, "still open"))]);
      const events = body.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)));
      expect(events.slice(0, -1)).toEqual(words);
      expect(events.at(-1)).toMatchObject({ type: "RUN_ERROR", threadId: "th1", runId: "r1" });
    });

    it("shows a page that lost its connection the first words with an error, and not as a whole answer", async () => {
      closed();
      // The page of the application, with this road in place of the network.
      vi.stubGlobal("fetch", async (address: string, init?: RequestInit) => {
        if (init?.method !== "POST") return GET(new Request(`https://app.test${address}`), { params: Promise.resolve({ runId: "r1" }) });
        const frames = words.map((event) => `data: ${JSON.stringify(event)}\n\n`);
        return new Response(new ReadableStream({
          pull(controller) {
            const next = frames.shift();
            if (next) controller.enqueue(new TextEncoder().encode(next));
            else controller.error(new TypeError("the server is gone"));
          },
        }));
      });
      try {
        const state = await streamAssistantTurn({
          threadId: "th1", messages: [{ role: "user", content: "Hi" }], signal: new AbortController().signal, onState: () => {},
        });
        expect(projectConversationMessage(state, { assistantId: "a1" })).toMatchObject({ content: "Half", error: expect.any(String) });
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  it.each([
    ["the log has lost its beginning", undefined, false],
    ["the log has lost its beginning, and the page asks for all of it", "0-0", false],
    ["the log has lost what came after the last event that the page has", "4-0", true],
  ])("never calls an answer complete when a part of it is missing: %s (cinatra#7964)", async (_name, lastEventId, gap) => {
    subscribeToAgUiEventsWithId.mockImplementation(async function* (_run: string, options: { onGap?: () => void }) {
      if (gap) options.onGap?.();
      yield { id: "9-0", event: { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "the end" } };
      yield { id: "10-0", event: { type: "RUN_FINISHED", threadId: "th1", runId: "r1" } };
    });
    const body = await (await GET(...req("r1", lastEventId))).text();
    // No frame has an id: a page that went on after it would never hear that something is missing.
    expect(body.match(/^id: .*$|"type":"[A-Z_]+"/gm)).toEqual(['"type":"TEXT_MESSAGE_CONTENT"', '"type":"RUN_ERROR"']);
  });

  it("lets a page go on only from before a gap, also when its connection breaks behind it (cinatra#7964)", async () => {
    // As the log does it: the entries 3 to 8 are gone, and a reader behind them sees no gap.
    subscribeToAgUiEventsWithId.mockImplementation(async function* (_run: string, { fromId, onGap }: { fromId?: string; onGap?: () => void }) {
      const from = Number.parseInt(fromId ?? "0", 10);
      if (from < 1) yield { id: "1-0", event: { type: "RUN_STARTED", threadId: "th1", runId: "r1" } };
      if (from < 2) yield { id: "2-0", event: { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "the beginning" } };
      if (from < 9) onGap?.();
      if (from < 9) yield { id: "9-0", event: { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "the end" } };
      yield { id: "10-0", event: { type: "RUN_FINISHED", threadId: "th1", runId: "r1" } };
    });
    const read = async (lastEventId?: string) =>
      (await (await GET(...req("r1", lastEventId))).text()).match(/^id: .*$|"type":"[A-Z_]+"/gm) ?? [];
    const first = await read();
    expect(first).toEqual([
      "id: 1-0", '"type":"RUN_STARTED"', "id: 2-0", '"type":"TEXT_MESSAGE_CONTENT"', '"type":"TEXT_MESSAGE_CONTENT"', '"type":"RUN_ERROR"',
    ]);
    // Its connection broke before the last frame came.
    const last = first.slice(0, -1).filter((line) => line.startsWith("id: ")).at(-1)!.slice(4);
    expect(await read(last)).toEqual(['"type":"TEXT_MESSAGE_CONTENT"', '"type":"RUN_ERROR"']);
  });

  it("gives a page the rest after the last event that it has, with its good end (cinatra#7964)", async () => {
    subscribeToAgUiEventsWithId.mockImplementation(async function* () {
      yield { id: "5-0", event: { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "the end" } };
      yield { id: "6-0", event: { type: "RUN_FINISHED", threadId: "th1", runId: "r1" } };
    });
    const body = await (await GET(...req("r1", "4-0"))).text();
    expect(body.match(/^id: .*$|"type":"[A-Z_]+"/gm)).toEqual(["id: 5-0", '"type":"TEXT_MESSAGE_CONTENT"', "id: 6-0", '"type":"RUN_FINISHED"']);
  });

  it("says nothing about an end to a reader that went away (cinatra#7964)", async () => {
    let settle = () => {};
    readFromElsewhere.mockImplementation((_run: string, signal: AbortSignal) =>
      new Promise<void>((resolve) => { settle = resolve; signal.addEventListener("abort", () => resolve(), { once: true }); }));
    subscribeToAgUiEventsWithId.mockImplementation(async function* (_run: string, { signal }: { signal: AbortSignal }) {
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    });
    const failed = vi.spyOn(console, "error").mockImplementation(() => {});
    await (await GET(...req("r1"))).body!.cancel();
    settle();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(failed).not.toHaveBeenCalled();
    failed.mockRestore();
  });

  it("passes a VALID Last-Event-ID through as the resume cursor and drops junk", async () => {
    await (await GET(...req("r1", "42-7"))).text();
    expect(subscribeToAgUiEventsWithId).toHaveBeenCalledWith(
      "r1",
      expect.objectContaining({ fromId: "42-7" }),
    );
    vi.clearAllMocks();
    getAuthSession.mockResolvedValue({ user: { id: "user-1" }, session: {} });
    findAssistantTurnByRunId.mockReturnValue({ id: "turn-1", threadId: "th1", runId: "r1" });
    loadChatThreadForActorAccess.mockReturnValue({
      payload: {},
      ownerUserId: "user-1",
      teamId: null,
      isActorTeamMember: false,
    });
    subscribeToAgUiEventsWithId.mockImplementation(oneTerminalEvent);
    await (await GET(...req("r1", "not-a-cursor"))).text();
    expect(subscribeToAgUiEventsWithId).toHaveBeenCalledWith(
      "r1",
      expect.objectContaining({ fromId: undefined }),
    );
  });

  it("waits for a silent answer as long as an answer may take, not for the two minutes of every log", async () => {
    await (await GET(...req("r1"))).text();
    const { inactivityTimeoutMs } = subscribeToAgUiEventsWithId.mock.calls[0]![1] as { inactivityTimeoutMs?: number };
    expect(inactivityTimeoutMs ?? 0).toBeGreaterThan(600_000);
  });
});

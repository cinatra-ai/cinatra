import { beforeEach, describe, expect, it, vi } from "vitest";

// ---------------------------------------------------------------------------
// Route-handler tests for POST /api/assistants/chat (cinatra#1218):
//   - thread authorization derives from PERSISTED ownership axes (save-route
//     matrix): cross-user personal threads 403, team threads gated on
//     membership, absent threads claimed for the caller;
//   - team threads bind the structured row with a NULL org anchor (the P2b
//     mirror policy — never the caller's session org);
//   - the SSE body carries `id:`-cursored frames from the durable log, ends
//     after the terminal frame, and the turn row is finalized
//     completed/error;
//   - a done-less runtime return still yields exactly one RUN_FINISHED
//     (ensureTerminal), and a throwing runtime yields RUN_ERROR + an 'error'
//     turn status.
// ---------------------------------------------------------------------------

const getAuthSession = vi.fn();
const requireActorContext = vi.fn();
const isPlatformAdmin = vi.fn();
const describeLlmRuntimeUnavailability = vi.fn();
const runChatTurn = vi.fn();
const readChatThreadOwnershipById = vi.fn();
const isActorTeamMemberForChat = vi.fn();
const createAssistantThread = vi.fn();
const getAssistantThread = vi.fn();
const claimAnswer = vi.fn();
const endAnswer = vi.fn();
const touchAssistantThread = vi.fn();
const xaddRunEvent = vi.fn();
/** The runs whose log was read, in their order. It can say after how many events a reading hangs. */
const logReadOf = vi.fn();
const expireRunStream = vi.fn();
const resolveAssistantHandles = vi.fn();
const resolveAssistantRuntimeConfigByPrincipal = vi.fn();
const runAssistantTurn = vi.fn();
const isSelectedAssistantVisible = vi.fn();
// cinatra#2815 S3: the set-once scope freeze the stream harness runs for a row
// this request did not create.
const freezeAssistantThreadAssignmentScopeIfAbsent = vi.fn();
const bindThreadContainerIfUnbound = vi.fn((..._a: unknown[]) => ({ kind: "already-in-container" }));

vi.mock("@/lib/auth-session", () => ({
  getAuthSession: () => getAuthSession(),
  requireActorContext: () => requireActorContext(),
  isPlatformAdmin: (s: unknown) => isPlatformAdmin(s),
}));
vi.mock("@/app/api/chat/runner", () => ({
  describeLlmRuntimeUnavailability: () => describeLlmRuntimeUnavailability(),
  runChatTurn: (...a: unknown[]) => runChatTurn(...a),
}));
vi.mock("@/lib/better-auth-db", () => ({
  resolveAssistantHandles: (...a: unknown[]) => resolveAssistantHandles(...a),
  // cinatra#2674 — the widget branch resolves the person's real platform tier
  // here. `false` is the ordinary case; the elevated one is asserted in the
  // parity suites, not by re-running the whole route.
  readUserIsPlatformAdmin: async () => false,
}));
vi.mock("@/lib/assistant-registry-reader", () => ({
  // The widget branch only; this cookie-path suite never reaches it. Mock so the
  // real reader (a heavier better-auth-db graph) is not pulled into this suite.
  isBuiltinAssistantByPackage: () => Promise.resolve(false),
}));
vi.mock("@/lib/assistant-runtime/resolve-runtime-config", () => ({
  resolveAssistantRuntimeConfigByPrincipal: (...a: unknown[]) =>
    resolveAssistantRuntimeConfigByPrincipal(...a),
}));
vi.mock("@/lib/assistant-runtime/runtime", () => ({
  runAssistantTurn: (...a: unknown[]) => runAssistantTurn(...a),
}));
vi.mock("@/lib/assistant-selector-audience", () => ({
  isSelectedAssistantVisible: (...a: unknown[]) => isSelectedAssistantVisible(...a),
  sessionSelectorCaller: (userId: string, orgId: string | null, platformRole: string) => ({
    userId,
    orgId: orgId ?? "",
    platformRole,
  }),
  widgetSelectorCaller: (p: { userId: string; orgId: string }) => ({
    userId: p.userId,
    orgId: p.orgId,
    platformRole: "member",
  }),
}));
vi.mock("@/lib/chat-thread-store", () => ({
  readChatThreadOwnershipById: (id: string) => readChatThreadOwnershipById(id),
  isActorTeamMemberForChat: (t: string, u: string) => isActorTeamMemberForChat(t, u),
}));
vi.mock("@/lib/assistant-answer-store", () => ({
  ANSWER_RENEW_MS: 3_000,
  claimAnswer: (...a: unknown[]) => claimAnswer(...a),
  renewAnswer: async () => true,
  endAnswer: (...a: unknown[]) => endAnswer(...a),
}));
vi.mock("@/lib/assistant-thread-store", async (importOriginal) => ({
  // The real rule of which assistant a chat belongs to.
  CINATRA_SELECTOR: ((await importOriginal()) as typeof import("@/lib/assistant-thread-store")).CINATRA_SELECTOR,
  ownAssistantPackageOfChat: ((await importOriginal()) as typeof import("@/lib/assistant-thread-store")).ownAssistantPackageOfChat,
  createAssistantThread: (...a: unknown[]) => createAssistantThread(...a),
  getAssistantThread: (id: string) => getAssistantThread(id),
  // The route of the log finds a run only by the claim that POST made, and whose chat it is by the row of the chat.
  readRunChatAccess: (runId: string) => {
    const chat = runId === "run-1" && claimAnswer.mock.calls[0] && getAssistantThread(claimAnswer.mock.calls[0][0].threadId);
    return chat ? { ownerUserId: chat.ownerUserId, teamId: null, isActorTeamMember: false } : null;
  },
  // The route wrote the row of an answer with this before the claim. Now nobody calls it.
  appendAssistantTurn: () => ({ id: "turn-1" }),
  touchAssistantThread: (id: string) => touchAssistantThread(id),
  freezeAssistantThreadAssignmentScopeIfAbsent: (...a: unknown[]) =>
    freezeAssistantThreadAssignmentScopeIfAbsent(...a),
  bindThreadContainerIfUnbound: (...a: unknown[]) => bindThreadContainerIfUnbound(...a),
}));
vi.mock("@cinatra-ai/a2a", () => ({
  xaddRunEvent: (...a: unknown[]) => xaddRunEvent(...a),
  expireRunStream: (...a: unknown[]) => expireRunStream(...a),
}));
// The route tails the durable log; feed the subscriber from the events the
// mocked xaddRunEvent captured, with synthetic monotonic entry ids.
vi.mock("@cinatra-ai/agent-ui-protocol/server", () => ({
  subscribeToAgUiEventsWithId: async function* (runId: string) {
    const hangsAfter: number = logReadOf(runId) ?? Infinity;
    // Wait until a terminal event has been appended, then replay everything —
    // an adequate model of the durable log for a completed-turn test.
    for (let i = 0; i < 200; i++) {
      const events = xaddRunEvent.mock.calls.map((c) => c[1] as Record<string, unknown>);
      const terminalIdx = events.findIndex(
        (e) => e.type === "RUN_FINISHED" || e.type === "RUN_ERROR",
      );
      if (terminalIdx >= 0) {
        for (let j = 0; j <= terminalIdx; j++) {
          if (j === hangsAfter) await new Promise(() => {});
          const { channel: _c, ...event } = events[j];
          yield { id: `${j + 1}-0`, event };
          void _c;
        }
        return;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`no terminal event appended for ${runId}`);
  },
}));

import { streamAssistantTurn } from "@cinatra-ai/chat/ag-ui-chat-client";
import { GET as readLog } from "@/app/api/assistants/runs/[runId]/stream/route";
import { POST } from "../route";

function sessionFor(userId: string, orgId: string | null) {
  return { user: { id: userId }, session: { activeOrganizationId: orgId } };
}

function chatReq(body: unknown): Request {
  return new Request("https://app.test/api/assistants/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function readSse(res: Response): Promise<string> {
  return await res.text();
}

beforeEach(() => {
  vi.clearAllMocks();
  getAuthSession.mockResolvedValue(sessionFor("user-1", "org-1"));
  requireActorContext.mockResolvedValue({ actorType: "human", source: "route", userId: "user-1" });
  isPlatformAdmin.mockReturnValue(false);
  // cinatra#2094 F10: the guard now asks for the REASON (null = a runtime is available).
  describeLlmRuntimeUnavailability.mockResolvedValue(null);
  readChatThreadOwnershipById.mockReturnValue(null);
  getAssistantThread.mockReturnValue(null);
  createAssistantThread.mockImplementation((input: Record<string, unknown>) => input);
  claimAnswer.mockResolvedValue({ kind: "started", runId: "run-1", turnId: "turn-1" });
  endAnswer.mockResolvedValue(true);
  xaddRunEvent.mockResolvedValue("1-0");
  expireRunStream.mockResolvedValue(undefined);
  runChatTurn.mockImplementation(async (args: { send: (e: string, d: unknown) => void }) => {
    args.send("text", { content: "Hi there" });
    args.send("done", {});
  });
  // Default CMS-selector wiring: a registered handle -> a resolvable runtime.
  resolveAssistantHandles.mockResolvedValue(new Map([["wordpress", "wp-principal"]]));
  resolveAssistantRuntimeConfigByPrincipal.mockResolvedValue({
    ok: true,
    runtimeConfig: { systemSkillId: "@cinatra-ai/chat:wordpress-authoring-core" },
  });
  runAssistantTurn.mockImplementation(
    async (_cfg: unknown, args: { send: (e: string, d: unknown) => void }) => {
      args.send("text", { content: "WP reply" });
      args.send("done", {});
    },
  );
  // AC#3: the selected assistant is in the caller's audience by default.
  isSelectedAssistantVisible.mockResolvedValue(true);
});

// cinatra#1823 (epic #1037 P4.1): the OPTIONAL `assistant` selector makes a
// registered assistant (WordPress/Drupal) reachable on THIS endpoint, driven by
// its OWN persisted config resolved through assistant_user_id — under the SAME
// authorization policy as @cinatra.
describe("POST /api/assistants/chat — the assistant selector (cinatra#1823)", () => {
  // red-first-pin: ABSENT selector keeps the @cinatra binding
  it("ABSENT selector keeps the @cinatra binding (runChatTurn), never the resolver", async () => {
    const res = await POST(chatReq({ threadId: "th1", messages: [{ role: "user", content: "hi" }] }));
    expect(res.status).toBe(200);
    await readSse(res);
    expect(runChatTurn).toHaveBeenCalledTimes(1);
    expect(runAssistantTurn).not.toHaveBeenCalled();
    expect(resolveAssistantHandles).not.toHaveBeenCalled();
  });

  it("a registered selector resolves the target's OWN runtime config and drives runAssistantTurn (NOT runChatTurn)", async () => {
    const res = await POST(
      chatReq({ threadId: "th1", messages: [{ role: "user", content: "hi" }], assistant: "wordpress" }),
    );
    expect(res.status).toBe(200);
    const body = await readSse(res);
    expect(body).toContain('"type":"RUN_FINISHED"');
    expect(resolveAssistantHandles).toHaveBeenCalledWith(["wordpress"]);
    expect(resolveAssistantRuntimeConfigByPrincipal).toHaveBeenCalledWith({
      assistantUserId: "wp-principal",
      handle: "wordpress",
    });
    // Driven by the resolved runtime config, not the hardcoded Cinatra binding.
    expect(runAssistantTurn).toHaveBeenCalledTimes(1);
    expect(runAssistantTurn.mock.calls[0][0]).toEqual({
      systemSkillId: "@cinatra-ai/chat:wordpress-authoring-core",
    });
    expect(runChatTurn).not.toHaveBeenCalled();
  });

  it("404s an unknown assistant handle (fail-closed) and never starts a turn", async () => {
    resolveAssistantHandles.mockResolvedValue(new Map());
    const res = await POST(
      chatReq({ threadId: "th1", messages: [{ role: "user", content: "hi" }], assistant: "ghost" }),
    );
    expect(res.status).toBe(404);
    expect(runAssistantTurn).not.toHaveBeenCalled();
    expect(claimAnswer).not.toHaveBeenCalled();
  });

  it("404s a handle whose config is unresolvable/corrupt (fail-closed, no Cinatra fallback)", async () => {
    resolveAssistantRuntimeConfigByPrincipal.mockResolvedValue({
      ok: false,
      code: "ASSISTANT_CONFIG_UNAVAILABLE",
    });
    const res = await POST(
      chatReq({ threadId: "th1", messages: [{ role: "user", content: "hi" }], assistant: "wordpress" }),
    );
    expect(res.status).toBe(404);
    expect(runAssistantTurn).not.toHaveBeenCalled();
  });

  it("applies the SAME thread authorization regardless of selector: a cross-user personal thread 403s before any resolution", async () => {
    readChatThreadOwnershipById.mockReturnValue({ ownerUserId: "someone-else", teamId: null });
    const res = await POST(
      chatReq({ threadId: "th1", messages: [{ role: "user", content: "hi" }], assistant: "wordpress" }),
    );
    expect(res.status).toBe(403);
    expect(resolveAssistantHandles).not.toHaveBeenCalled();
    expect(runAssistantTurn).not.toHaveBeenCalled();
  });

  // AC#3 — the cookie-session selector is re-resolved actor+audience-scoped: a
  // handle the caller resolves but is NOT in-audience for 404-hides, no turn.
  it("404s an out-of-audience selected assistant (forged selection never dispatches)", async () => {
    isSelectedAssistantVisible.mockResolvedValue(false);
    const res = await POST(
      chatReq({ threadId: "th1", messages: [{ role: "user", content: "hi" }], assistant: "wordpress" }),
    );
    expect(res.status).toBe(404);
    // The gate was consulted with the resolved principal + the session caller.
    expect(isSelectedAssistantVisible).toHaveBeenCalledWith(
      "wp-principal",
      expect.objectContaining({ userId: "user-1", platformRole: "member" }),
    );
    // Fail-closed BEFORE runtime-config resolution and BEFORE any turn.
    expect(resolveAssistantRuntimeConfigByPrincipal).not.toHaveBeenCalled();
    expect(runAssistantTurn).not.toHaveBeenCalled();
  });

  it("an in-audience selected assistant dispatches unchanged (gate passes)", async () => {
    isSelectedAssistantVisible.mockResolvedValue(true);
    const res = await POST(
      chatReq({ threadId: "th1", messages: [{ role: "user", content: "hi" }], assistant: "wordpress" }),
    );
    expect(res.status).toBe(200);
    expect(runAssistantTurn).toHaveBeenCalledTimes(1);
    expect(isSelectedAssistantVisible).toHaveBeenCalledTimes(1);
  });
});

describe("POST /api/assistants/chat — authorization", () => {
  it("rejects an unauthenticated caller", async () => {
    getAuthSession.mockResolvedValue(null);
    const res = await POST(chatReq({ threadId: "th1", messages: [] }));
    expect(res.status).toBe(401);
    expect(claimAnswer).not.toHaveBeenCalled();
  });

  it("403s a cross-user personal thread and never binds a turn", async () => {
    readChatThreadOwnershipById.mockReturnValue({ ownerUserId: "someone-else", teamId: null });
    const res = await POST(chatReq({ threadId: "th1", messages: [] }));
    expect(res.status).toBe(403);
    expect(claimAnswer).not.toHaveBeenCalled();
    expect(runChatTurn).not.toHaveBeenCalled();
  });

  describe("a platform administrator and another person's chat", () => {
    const theirs = { id: "th1", ownerUserId: "someone-else", teamId: null, orgId: "org-1" };
    beforeEach(() => void isPlatformAdmin.mockReturnValue(true));

    it("403s the chat", async () => {
      readChatThreadOwnershipById.mockReturnValue(theirs);
      const res = await POST(chatReq({ threadId: "th1", messages: [] }));
      expect(res.status).toBe(403);
      expect(createAssistantThread).not.toHaveBeenCalled();
      expect(claimAnswer).not.toHaveBeenCalled();
    });

    it("403s a chat that appears between the two reads", async () => {
      getAssistantThread.mockReturnValue(theirs);
      const res = await POST(chatReq({ threadId: "th1", messages: [] }));
      expect(res.status).toBe(403);
      expect(createAssistantThread).not.toHaveBeenCalled();
      expect(claimAnswer).not.toHaveBeenCalled();
    });

    it("403s a chat that takes the id before the new one is written", async () => {
      createAssistantThread.mockImplementation(() => {
        getAssistantThread.mockReturnValue(theirs);
        throw new Error("duplicate key");
      });
      const res = await POST(chatReq({ threadId: "th1", messages: [] }));
      expect(res.status).toBe(403);
      expect(claimAnswer).not.toHaveBeenCalled();
    });

    it("still starts a turn in a chat of a team", async () => {
      readChatThreadOwnershipById.mockReturnValue({ ownerUserId: null, teamId: "team-9" });
      getAssistantThread.mockReturnValue({ id: "th1", ownerUserId: null, teamId: "team-9", orgId: null });
      const res = await POST(chatReq({ threadId: "th1", messages: [] }));
      expect(res.status).toBe(200);
      await readSse(res);
      expect(createAssistantThread).not.toHaveBeenCalled();
      expect(claimAnswer).toHaveBeenCalledTimes(1);
    });
  });

  it("403s a team thread for a non-member", async () => {
    readChatThreadOwnershipById.mockReturnValue({ ownerUserId: null, teamId: "team-9" });
    isActorTeamMemberForChat.mockReturnValue(false);
    const res = await POST(chatReq({ threadId: "th1", messages: [] }));
    expect(res.status).toBe(403);
    expect(runChatTurn).not.toHaveBeenCalled();
  });

  it("team member streams on a team thread; the structured row anchors org NULL", async () => {
    readChatThreadOwnershipById.mockReturnValue({ ownerUserId: null, teamId: "team-9" });
    isActorTeamMemberForChat.mockReturnValue(true);
    getAssistantThread.mockReturnValue(null);
    const res = await POST(chatReq({ threadId: "th1", messages: [{ role: "user", content: "hi" }] }));
    expect(res.status).toBe(200);
    await readSse(res);
    expect(createAssistantThread).toHaveBeenCalledWith(
      expect.objectContaining({ id: "th1", orgId: null }),
    );
  });

  it("claims an absent thread for the caller with the session org anchor", async () => {
    const res = await POST(chatReq({ threadId: "th-new", messages: [{ role: "user", content: "hi" }] }));
    expect(res.status).toBe(200);
    await readSse(res);
    expect(createAssistantThread).toHaveBeenCalledWith(
      expect.objectContaining({ id: "th-new", ownerUserId: "user-1", orgId: "org-1" }),
    );
  });

  it("rejects a blank thread id before starting a turn", async () => {
    const res = await POST(chatReq({ threadId: " \t ", messages: [{ role: "user", content: "hi" }] }));
    expect(res.status).toBe(400);
    expect(createAssistantThread).not.toHaveBeenCalled();
    expect(runChatTurn).not.toHaveBeenCalled();
  });

  it("rejects a malformed body (strict schema)", async () => {
    const res = await POST(chatReq({ messages: [{ role: "user", content: "hi", extra: 1 }] }));
    expect(res.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// cinatra#2094 F10 — the exact-binding failure must NAME the stored provider.
// ---------------------------------------------------------------------------
// This guard is where the S6 contract ("unavailability is a VISIBLE error, not a
// silent hop") is actually decided: it rejects the turn BEFORE the durable stream
// exists, so the producer's `BoundDefaultProviderUnavailableError` — the class
// written to name the provider — is never reached. The guard used to answer the
// fixed string "No LLM provider configured.", which is exactly the useless
// generic that error replaced, and S7's block C measured the consequence: the
// string `anthropic` appeared NOWHERE on the rendered page.
describe("POST /api/assistants/chat — bound-provider unavailability (F10)", () => {
  const reason =
    'The configured default LLM provider "anthropic" is not available (its connector is not ' +
    "installed/active, or its credentials are missing or invalid). Fix that provider's " +
    "configuration, choose a different default provider, or enable ordered failover in LLM settings.";

  it("400s with the PROVIDER-NAMING reason + its code, never the generic, and starts no turn", async () => {
    describeLlmRuntimeUnavailability.mockResolvedValue(reason);
    const res = await POST(chatReq({ threadId: "th1", messages: [{ role: "user", content: "hi" }] }));
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; code: string };
    expect(body.error).toContain("anthropic");
    expect(body.error).toBe(reason);
    expect(body.error).not.toBe("No LLM provider configured.");
    // The discriminant the chat client requires before it will render a
    // server-supplied reason at all — drift-pinned to the client's own literal.
    expect(body.code).toBe("llm-provider-unavailable");
    // No silent hop: the rejection happens before any producer runs.
    expect(runChatTurn).not.toHaveBeenCalled();
    expect(runAssistantTurn).not.toHaveBeenCalled();
    expect(claimAnswer).not.toHaveBeenCalled();
  });

  // The naming makes the body PRIVILEGED configuration, so the guard has to sit
  // behind authentication and thread authorization (codex round 1). These pin that
  // an unauthenticated / unauthorized caller cannot enumerate the stored provider.
  it("does NOT name the provider to an unauthenticated caller (401 first)", async () => {
    describeLlmRuntimeUnavailability.mockResolvedValue(reason);
    getAuthSession.mockResolvedValue(null);
    const res = await POST(chatReq({ threadId: "th1", messages: [{ role: "user", content: "hi" }] }));
    expect(res.status).toBe(401);
    expect(JSON.stringify(await res.json())).not.toContain("anthropic");
    // The availability probe never even ran for this caller.
    expect(describeLlmRuntimeUnavailability).not.toHaveBeenCalled();
  });

  it("does NOT name the provider on a thread the caller may not use (403 first)", async () => {
    describeLlmRuntimeUnavailability.mockResolvedValue(reason);
    readChatThreadOwnershipById.mockReturnValue({ ownerUserId: "someone-else", ownerOrgId: null });
    const res = await POST(chatReq({ threadId: "th1", messages: [{ role: "user", content: "hi" }] }));
    expect(res.status).toBe(403);
    expect(JSON.stringify(await res.json())).not.toContain("anthropic");
    expect(describeLlmRuntimeUnavailability).not.toHaveBeenCalled();
  });

  it("streams normally when a runtime IS available (null reason)", async () => {
    describeLlmRuntimeUnavailability.mockResolvedValue(null);
    const res = await POST(chatReq({ threadId: "th1", messages: [{ role: "user", content: "hi" }] }));
    expect(res.status).toBe(200);
    // Drain the stream inside the test: an undrained run finishes ASYNCHRONOUSLY
    // and its stream teardown would then land in the NEXT test's mock counts.
    expect(await readSse(res)).toContain('"type":"RUN_FINISHED"');
  });
});

describe("POST /api/assistants/chat — the SSE turn lifecycle", () => {
  it("streams cursored AG-UI frames ending on the terminal, finalizes the turn, TTLs the stream", async () => {
    const res = await POST(chatReq({ threadId: "th1", messages: [{ role: "user", content: "hi" }] }));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/event-stream");
    const body = await readSse(res);
    // id: cursors present (S1 resume contract) and the vocabulary is AG-UI.
    expect(body).toContain("id: 1-0");
    expect(body).toContain('"type":"RUN_STARTED"');
    expect(body).toContain('"type":"TEXT_MESSAGE_CONTENT"');
    expect(body).toContain('"type":"RUN_FINISHED"');
    // No bespoke frame names on the wire.
    expect(body).not.toContain("event: text");
    // Turn row bound with the run pointer, finalized completed, stream TTL'd.
    expect(claimAnswer).toHaveBeenCalledWith(expect.objectContaining({ threadId: "th1", assistantUserId: null }));
    // Terminal finalize now ALSO persists the durable per-turn content
    // (cinatra#1037 P5.6 drop-history PR1 EXPAND) alongside the status.
    expect(endAnswer).toHaveBeenCalledWith({
      runId: "run-1",
      status: "completed",
      content: expect.objectContaining({ format: "assistant-turn-v1", role: "assistant", content: "Hi there" }),
    });
    expect(expireRunStream).toHaveBeenCalledTimes(1);
  });

  type Owner = { ownerUserId: string | null; teamId: string | null };
  it.each<[string, Owner | null, Owner | null, Owner]>([
    ["of the caller", { ownerUserId: "user-1", teamId: null }, null, { ownerUserId: "user-1", teamId: null }],
    ["of a team", { ownerUserId: null, teamId: "team-9" }, null, { ownerUserId: null, teamId: "team-9" }],
    ["without an owner", { ownerUserId: null, teamId: null }, null, { ownerUserId: null, teamId: null }],
    ["that is new", null, null, { ownerUserId: "user-1", teamId: null }],
    ["that another request made first", null, { ownerUserId: null, teamId: "team-9" }, { ownerUserId: null, teamId: "team-9" }],
  ])("tells the claim whose conversation was checked, and who asks: one %s (cinatra#7964)", async (_name, stored, first, checked) => {
    readChatThreadOwnershipById.mockReturnValue(stored);
    getAssistantThread.mockReturnValue(stored);
    isActorTeamMemberForChat.mockReturnValue(true);
    if (first) {
      isPlatformAdmin.mockReturnValue(true);
      createAssistantThread.mockImplementation(() => {
        getAssistantThread.mockReturnValue(first);
        throw new Error("duplicate key");
      });
    }
    await readSse(await POST(chatReq({ threadId: "th1", messages: [{ role: "user", content: "hi" }] })));
    expect(claimAnswer.mock.calls.map(([asked]) => [asked.checked, asked.askedBy])).toEqual([[checked, "user-1"]]);
  });

  it("names its run in a header, and the page reads the log of that run when no event reached it", async () => {
    getAssistantThread.mockReturnValue({ id: "th1", ownerUserId: "user-1" });
    const asks: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      asks.push(url);
      const [, runId] = /^\/api\/assistants\/runs\/(.+)\/stream$/.exec(url) ?? [];
      if (runId) return await readLog(new Request(`https://app.test${url}`, init), { params: Promise.resolve({ runId }) });
      const res = await POST(chatReq({ threadId: "th1", messages: [{ role: "user", content: "hi" }] }));
      await readSse(res);
      return new Response("", { status: res.status, headers: res.headers }); // Its body is lost on the way.
    });
    const { message, status } = await streamAssistantTurn({
      threadId: "th1", messages: [], signal: new AbortController().signal, onState: () => {},
    }).finally(() => vi.unstubAllGlobals());
    expect(asks).toEqual(["/api/assistants/chat", "/api/assistants/runs/run-1/stream"]);
    expect(logReadOf.mock.calls).toEqual([["run-1"], ["run-1"]]); // The response of POST, and then the page.
    expect([message.content, status]).toEqual(["Hi there", "finished"]);
  });

  it.each([["before its first event", 0], ["after its first event", 1], ["in the middle of the answer", 3]])(
    "closes after ten silent seconds when its reading hangs %s, and the page gets the answer from the log (cinatra#7964)",
    async (_name, events) => {
      vi.useFakeTimers();
      getAssistantThread.mockReturnValue({ id: "th1", ownerUserId: "user-1" });
      logReadOf.mockReturnValueOnce(events);
      const began = Date.now();
      const asks: string[] = [];
      vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
        const [, runId] = /^\/api\/assistants\/runs\/(.+)\/stream$/.exec(url) ?? [];
        asks.push(`${Math.floor((Date.now() - began) / 1_000)} s: ${runId ? "log" : "turn"}`);
        return runId
          ? await readLog(new Request(`https://app.test${url}`, init), { params: Promise.resolve({ runId }) })
          : await POST(chatReq({ threadId: "th1", messages: [{ role: "user", content: "hi" }] }));
      });
      let gets: unknown = "nothing in eleven seconds";
      void streamAssistantTurn({ threadId: "th1", messages: [], signal: new AbortController().signal, onState: () => {} })
        .then(({ message, status }) => { gets = [message.content, status]; }, (err: unknown) => { gets = err; });
      await vi.advanceTimersByTimeAsync(11_000);
      vi.unstubAllGlobals();
      vi.useRealTimers();
      expect(asks).toEqual(["0 s: turn", "10 s: log"]);
      expect(gets).toEqual(["Hi there", "finished"]);
      expect(endAnswer.mock.calls.map(([end]) => [end.status, end.content.content])).toEqual([["completed", "Hi there"]]);
    },
  );

  it("a done-less runtime return still terminates with exactly one RUN_FINISHED", async () => {
    runChatTurn.mockImplementation(async (args: { send: (e: string, d: unknown) => void }) => {
      args.send("text", { content: "explicit dispatch path" });
      // returns WITHOUT done (the explicit-dispatch short-circuit shape)
    });
    const res = await POST(chatReq({ threadId: "th1", messages: [{ role: "user", content: "hi" }] }));
    const body = await readSse(res);
    expect(body.match(/"type":"RUN_FINISHED"/g)).toHaveLength(1);
    expect(endAnswer).toHaveBeenCalledWith({
      runId: "run-1",
      status: "completed",
      content: expect.objectContaining({ format: "assistant-turn-v1", content: "explicit dispatch path" }),
    });
  });

  it("a throwing runtime yields RUN_ERROR and an 'error' turn status", async () => {
    runChatTurn.mockRejectedValue(new Error("runtime exploded"));
    const res = await POST(chatReq({ threadId: "th1", messages: [{ role: "user", content: "hi" }] }));
    const body = await readSse(res);
    expect(body).toContain('"type":"RUN_ERROR"');
    expect(body).toContain("runtime exploded");
    expect(endAnswer).toHaveBeenCalledWith({ runId: "run-1", status: "error" });
  });

  it("a durable publish failure aborts the run, delivers a synthetic RUN_ERROR, and errors the turn", async () => {
    xaddRunEvent.mockRejectedValue(new Error("redis down"));
    let sawAbort = false;
    runChatTurn.mockImplementation(
      async (args: { send: (e: string, d: unknown) => void; stopSignal?: AbortSignal }) => {
        args.stopSignal?.addEventListener("abort", () => {
          sawAbort = true;
        });
        args.send("text", { content: "never lands" });
        args.send("done", {});
      },
    );
    const res = await POST(chatReq({ threadId: "th1", messages: [{ role: "user", content: "hi" }] }));
    const body = await readSse(res);
    expect(body).toContain('"type":"RUN_ERROR"');
    expect(body).toContain("The assistant stream failed");
    // The page did not get the text, so the row is the only place that has it (cinatra#7964).
    expect(endAnswer.mock.calls).toEqual([
      [{ runId: "run-1", status: "error", content: expect.objectContaining({ content: "never lands" }) }],
    ]);
    expect(expireRunStream).toHaveBeenCalledTimes(1);
    expect(sawAbort).toBe(true);
  });

  it("gives the answer that runs already when the conversation could not be touched (cinatra#7964)", async () => {
    touchAssistantThread.mockImplementationOnce(() => { throw new Error("database away"); });
    const res = await POST(chatReq({ threadId: "th1", messages: [{ role: "user", content: "hi" }] }));
    expect(await readSse(res)).toContain('"type":"RUN_FINISHED"');
    expect(endAnswer.mock.calls.map(([end]) => end.status)).toEqual(["completed"]);
  });

  it("an error sink event after content terminates the run as an error", async () => {
    runChatTurn.mockImplementation(async (args: { send: (e: string, d: unknown) => void }) => {
      args.send("text", { content: "partial" });
      args.send("error", { message: "provider failed" });
    });
    const res = await POST(chatReq({ threadId: "th1", messages: [{ role: "user", content: "hi" }] }));
    const body = await readSse(res);
    expect(body).toContain('"type":"RUN_ERROR"');
    // An error terminal after partial content still persists the durable content
    // produced so far (PR1 EXPAND).
    expect(endAnswer).toHaveBeenCalledWith({
      runId: "run-1",
      status: "error",
      content: expect.objectContaining({ format: "assistant-turn-v1", content: "partial" }),
    });
  });
});


// ---------------------------------------------------------------------------
// cinatra#2815 S3 (epic #2812): the two seams assigned-skill delivery depends
// on, driven through the ROUTE's real call shape.
//
// Delivery resolves a conversation's frozen assignment scopes through the
// session id it is handed. The route passed none, so the runtime minted a
// per-turn binding, delivery found no thread behind it, and every turn of every
// thread fell back to the narrowest answer, losing even the durable
// organization floor. And a new thread's insert named no scope column, so even
// the right id would have found nothing frozen.
// ---------------------------------------------------------------------------
describe("POST /api/assistants/chat: the assignment-scope seams (cinatra#2815)", () => {
  it("hands the DURABLE thread id to the @cinatra runtime as its session", async () => {
    const res = await POST(
      chatReq({ threadId: "th-durable", messages: [{ role: "user", content: "hi" }] }),
    );
    expect(res.status).toBe(200);
    await readSse(res);
    expect(runChatTurn).toHaveBeenCalledTimes(1);
    expect(runChatTurn.mock.calls[0][0].sessionId).toBe("th-durable");
  });

  it("hands the DURABLE thread id to a SELECTED assistant's runtime as its session", async () => {
    const res = await POST(
      chatReq({
        threadId: "th-durable",
        messages: [{ role: "user", content: "hi" }],
        assistant: "wordpress",
      }),
    );
    expect(res.status).toBe(200);
    await readSse(res);
    expect(runAssistantTurn).toHaveBeenCalledTimes(1);
    expect(runAssistantTurn.mock.calls[0][1].sessionId).toBe("th-durable");
  });

  it("freezes the creating human's scopes on the new thread's own insert", async () => {
    const actor = {
      actorType: "human",
      source: "route",
      userId: "user-1",
      principalType: "HumanUser",
      principalId: "user-1",
      teamIds: ["team-b", "team-a"],
    };
    requireActorContext.mockResolvedValue(actor);
    const res = await POST(
      chatReq({ threadId: "th-new", messages: [{ role: "user", content: "hi" }] }),
    );
    expect(res.status).toBe(200);
    await readSse(res);
    expect(createAssistantThread).toHaveBeenCalledTimes(1);
    const input = createAssistantThread.mock.calls[0][0] as Record<string, unknown>;
    expect(input.id).toBe("th-new");
    expect(input.orgId).toBe("org-1");
    expect(input.scopeActor).toEqual(actor);
  });

  it("freezes them SET-ONCE on a row this request did not create", async () => {
    // The legacy chat mirror usually wins the create race, and its upsert names
    // no scope column; without this the conversations people actually start
    // would take the sole legacy fallback for their whole life.
    getAssistantThread.mockReturnValue({
      id: "th-mirrored",
      ownerUserId: "user-1",
      teamId: null,
      orgId: "org-1",
    });
    const res = await POST(
      chatReq({ threadId: "th-mirrored", messages: [{ role: "user", content: "hi" }] }),
    );
    expect(res.status).toBe(200);
    await readSse(res);
    expect(createAssistantThread).not.toHaveBeenCalled();
    expect(freezeAssistantThreadAssignmentScopeIfAbsent).toHaveBeenCalledTimes(1);
    const [threadId, input] = freezeAssistantThreadAssignmentScopeIfAbsent.mock.calls[0] as [
      string,
      Record<string, unknown>,
    ];
    expect(threadId).toBe("th-mirrored");
    // Creation-time evidence ONLY. An administrator continuing somebody else's
    // conversation, or the owner with a different active organization, must not
    // be able to stamp this row's provenance from the session of a later turn,
    // so the seam is handed the row's identity and nothing else.
    expect(input).toBeUndefined();
  });
});

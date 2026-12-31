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
const checkAnswer = vi.fn();
const endAnswer = vi.fn();
/** The writers of an answer row that this endpoint called itself before cinatra#7964. */
const appendAssistantTurn = vi.fn();
const updateAssistantTurn = vi.fn();
const touchAssistantThread = vi.fn();
const xaddRunEvent = vi.fn();
const expireRunStream = vi.fn();
const resolveAssistantHandles = vi.fn();
const resolveAssistantRuntimeConfigByPrincipal = vi.fn();
const runAssistantTurn = vi.fn();
const isSelectedAssistantVisible = vi.fn();
// cinatra#2815 S3: the set-once scope freeze the stream harness runs for a row
// this request did not create.
const freezeAssistantThreadAssignmentScopeIfAbsent = vi.fn();
const bindThreadContainerIfUnbound = vi.fn();
/** How long the log says nothing before its next event. */
let silentForMs = 0;
/** The last event does not come to the reader. */
let lastEventIsLost = false;
/** How the reading of the log breaks. */
let breaks: (() => void) | null = null;
const readAgain = vi.fn();
const stopReading = vi.fn();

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
// cinatra#7964: the run of an answer claims its place and writes its end here.
vi.mock("@/lib/assistant-answer-store", async (importOriginal) => ({
  within: (await importOriginal<typeof import("@/lib/assistant-answer-store")>()).within,
  ANSWER_LEASE_MS: 20_000,
  ANSWER_RENEW_MS: 3_000,
  CONVERSATION_SLOT: "conversation",
  claimAnswer: (...a: unknown[]) => claimAnswer(...a),
  checkAnswer: (...a: unknown[]) => checkAnswer(...a),
  endAnswer: (...a: unknown[]) => endAnswer(...a),
  readAgain: (...a: unknown[]) => readAgain(...a),
  stopReading: (...a: unknown[]) => stopReading(...a),
}));
vi.mock("@/lib/assistant-thread-store", () => ({
  appendAssistantTurn: (...a: unknown[]) => appendAssistantTurn(...a),
  updateAssistantTurn: (...a: unknown[]) => updateAssistantTurn(...a),
  createAssistantThread: (...a: unknown[]) => createAssistantThread(...a),
  getAssistantThread: (id: string) => getAssistantThread(id),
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
  subscribeToAgUiEventsWithId: async function* (runId: string, options: { signal: AbortSignal; inactivityTimeoutMs?: number }) {
    if (silentForMs >= (options.inactivityTimeoutMs ?? 120_000)) return;
    if (breaks) return breaks();
    // Wait until a terminal event has been appended, then replay everything —
    // an adequate model of the durable log for a completed-turn test.
    for (let i = 0; i < 200; i++) {
      const events = xaddRunEvent.mock.calls.map((c) => c[1] as Record<string, unknown>);
      const terminalIdx = events.findIndex(
        (e) => e.type === "RUN_FINISHED" || e.type === "RUN_ERROR",
      );
      if (terminalIdx >= 0) {
        for (let j = 0; j <= terminalIdx; j++) {
          if (j === terminalIdx && lastEventIsLost) {
            await new Promise((resolve) => options.signal.addEventListener("abort", resolve, { once: true }));
            return;
          }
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
  silentForMs = 0;
  lastEventIsLost = false;
  breaks = null;
  readAgain.mockResolvedValue({ lease: "lease-1", alive: true });
  stopReading.mockResolvedValue(undefined);
  getAuthSession.mockResolvedValue(sessionFor("user-1", "org-1"));
  requireActorContext.mockResolvedValue({ actorType: "human", source: "route", userId: "user-1" });
  isPlatformAdmin.mockReturnValue(false);
  // cinatra#2094 F10: the guard now asks for the REASON (null = a runtime is available).
  describeLlmRuntimeUnavailability.mockResolvedValue(null);
  readChatThreadOwnershipById.mockReturnValue(null);
  getAssistantThread.mockReturnValue(null);
  createAssistantThread.mockImplementation((input: Record<string, unknown>) => input);
  claimAnswer.mockResolvedValue({ kind: "started", runId: "run-1", turnId: "turn-1" });
  checkAnswer.mockResolvedValue("go-on");
  endAnswer.mockImplementation(async ({ reason }: { reason: string }) => reason);
  appendAssistantTurn.mockReturnValue({ id: "turn-1" });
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
    await readSse(res);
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
      expect(claimAnswer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ threadId: "th1", checked: { ownerUserId: null, teamId: "team-9" } }));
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
    expect(claimAnswer).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: "th1", slot: "conversation", messageId: null }),
    );
    // Terminal finalize now ALSO persists the durable per-turn content
    // (cinatra#1037 P5.6 drop-history PR1 EXPAND) alongside the status.
    expect(endAnswer).toHaveBeenCalledWith({
      runId: "run-1",
      reason: "done",
      content: expect.objectContaining({ format: "assistant-turn-v1", role: "assistant", content: "Hi there" }),
    });
    expect(appendAssistantTurn).not.toHaveBeenCalled();
    expect(updateAssistantTurn).not.toHaveBeenCalled();
    expect(expireRunStream).toHaveBeenCalledTimes(1);
  });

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
      reason: "done",
      content: expect.objectContaining({ format: "assistant-turn-v1", content: "explicit dispatch path" }),
    });
  });

  it("a throwing runtime yields RUN_ERROR and an 'error' turn status", async () => {
    runChatTurn.mockRejectedValue(new Error("runtime exploded"));
    const res = await POST(chatReq({ threadId: "th1", messages: [{ role: "user", content: "hi" }] }));
    const body = await readSse(res);
    expect(body).toContain('"type":"RUN_ERROR"');
    expect(body).toContain("runtime exploded");
    expect(endAnswer).toHaveBeenCalledWith({ runId: "run-1", reason: "error", content: null });
  });

  it("a durable publish failure aborts the run, delivers a synthetic RUN_ERROR, and errors the turn", async () => {
    // It takes the word for the start, and nothing after it.
    xaddRunEvent.mockResolvedValueOnce("1-0").mockRejectedValue(new Error("redis down"));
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
    // The log broke, so the text is stored: a reload is the only way to see it.
    expect(endAnswer).toHaveBeenCalledWith({
      runId: "run-1",
      reason: "error",
      content: expect.objectContaining({ content: "never lands" }),
    });
    expect(expireRunStream).toHaveBeenCalledTimes(1);
    expect(sawAbort).toBe(true);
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
    // produced so far (PR1 EXPAND) — the wire did NOT fail, so the else-branch
    // writes both status and content.
    expect(endAnswer).toHaveBeenCalledWith({
      runId: "run-1",
      reason: "error",
      content: expect.objectContaining({ format: "assistant-turn-v1", content: "partial" }),
    });
  });
});

describe("POST /api/assistants/chat: the answer belongs to the server (cinatra#7964)", () => {
  const question = { threadId: "th1", messages: [{ role: "user", content: "hi" }] };
  const answer = { messageId: "m-2", promptMessageId: "m-1" };
  const joined = { kind: "joined", runId: "run-1", turnId: "turn-1", reader: "reader-1" };
  /** What the log of an answer from before holds. */
  const log = (...types: string[]) => { for (const type of types) xaddRunEvent.mock.calls.push(["run-1", { channel: "ag-ui", type }]); };

  it("never calls an answer complete whose log has lost its beginning", async () => {
    claimAnswer.mockResolvedValue(joined);
    log("TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_END", "RUN_FINISHED");
    const body = await readSse(await POST(chatReq({ ...question, answer })));
    expect(body.match(/"type":"[A-Z_]+"/g)).toEqual(['"type":"TEXT_MESSAGE_CONTENT"', '"type":"TEXT_MESSAGE_END"', '"type":"RUN_ERROR"']);
  });

  it.each<[string, () => void]>([
    ["breaks", () => { throw new Error("the log cannot be read"); }],
    ["ends early", () => {}],
  ])("does not count as a reader any more when its reading %s", async (_name, how) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    claimAnswer.mockResolvedValue(joined);
    breaks = how;
    expect(await readSse(await POST(chatReq({ ...question, answer })))).toContain('"type":"RUN_ERROR"');
    await vi.waitFor(() => expect(stopReading.mock.calls, "it says that it reads no more").toEqual([["run-1", "reader-1", expect.any(Promise)]]));
    vi.mocked(console.error).mockRestore();
  });

  it.each<[string, () => void]>([
    ["breaks", () => { throw new Error("the log cannot be read"); }],
    ["ends early", () => {}],
  ])("gives the page an end at once when its reading %s, and lets the answer go on without its place", async (_name, how) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    breaks = how;
    let more = (): void => {};
    runChatTurn.mockImplementation(async ({ send }: { send: (e: string, d: unknown) => void }) => {
      await new Promise<void>((resolve) => { more = resolve; });
      send("text", { content: "Later" });
      send("done", {});
    });
    const body = readSse(await POST(chatReq({ ...question, answer })));
    const open = new Promise<string>((resolve) => { setTimeout(resolve, 1_000, "still open"); });
    expect(await Promise.race([body, open])).toContain('"type":"RUN_ERROR"');
    expect(checkAnswer).toHaveBeenCalledWith("run-1", { renew: true, left: true });
    expect(endAnswer).not.toHaveBeenCalled();
    more();
    await vi.waitFor(() => expect(endAnswer.mock.calls).toEqual([[expect.objectContaining({ reason: "done", left: true, content: expect.objectContaining({ content: "Later" }) })]]));
    vi.mocked(console.error).mockRestore();
  });

  it("asks for the answer under the page's own names, and always for the place of the conversation", async () => {
    await readSse(await POST(chatReq({ ...question, answer })));
    expect(claimAnswer.mock.calls.map(([asked]) => asked)).toEqual([expect.objectContaining({ ...answer, slot: "conversation" })]);
    // Whether several assistants answer here is said by the stored conversation. A page cannot say it.
    expect((await POST(chatReq({ ...question, answer: { ...answer, several: true } }))).status).toBe(400);
    expect(claimAnswer).toHaveBeenCalledOnce();
  });

  it.each<[string, { ownerUserId: string | null; teamId: string | null } | null, { ownerUserId: string | null; teamId: string | null }]>([
    ["of the caller", { ownerUserId: "user-1", teamId: null }, { ownerUserId: "user-1", teamId: null }],
    ["of a team", { ownerUserId: null, teamId: "team-9" }, { ownerUserId: null, teamId: "team-9" }],
    ["without an owner", { ownerUserId: null, teamId: null }, { ownerUserId: null, teamId: null }],
    ["that is new", null, { ownerUserId: "user-1", teamId: null }],
  ])("tells the claim whose conversation was checked, and who asks: one %s", async (_name, stored, checked) => {
    readChatThreadOwnershipById.mockReturnValue(stored);
    getAssistantThread.mockReturnValue(stored);
    isActorTeamMemberForChat.mockReturnValue(true);
    await readSse(await POST(chatReq({ ...question, answer })));
    expect(claimAnswer.mock.calls.map(([asked]) => [asked.checked, asked.askedBy])).toEqual([[checked, "user-1"]]);
  });

  it("tells the claim whose conversation was checked when another request made it first", async () => {
    isPlatformAdmin.mockReturnValue(true);
    const first = { ownerUserId: null, teamId: "team-9" };
    createAssistantThread.mockImplementation(() => {
      getAssistantThread.mockReturnValue(first);
      throw new Error("duplicate key");
    });
    await readSse(await POST(chatReq({ ...question, answer })));
    expect(claimAnswer.mock.calls.map(([asked]) => asked.checked)).toEqual([first]);
  });

  it("409s while another answer runs, with a code and its run, and asks no assistant", async () => {
    claimAnswer.mockResolvedValue({ kind: "taken", runId: "run-other" });
    const res = await POST(chatReq({ ...question, answer }));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "answer-running", runId: "run-other" });
    expect(runChatTurn).not.toHaveBeenCalled();
    expect(xaddRunEvent).not.toHaveBeenCalled();
  });

  it("gives the stored log to a message that was asked before, and asks no assistant", async () => {
    claimAnswer.mockResolvedValue({ kind: "joined", runId: "run-1", turnId: "turn-1", reader: "reader-1" });
    log("RUN_STARTED", "RUN_FINISHED");
    const res = await POST(chatReq({ ...question, answer }));
    expect(res.status).toBe(200);
    expect(await readSse(res)).toContain('"type":"RUN_FINISHED"');
    expect(runChatTurn).not.toHaveBeenCalled();
    expect(endAnswer).not.toHaveBeenCalled();
  });

  it("closes the response only when the end is stored, so that a page that saw it finds it", async () => {
    let store = (): void => {};
    endAnswer.mockReturnValue(new Promise((resolve) => { store = () => resolve("done"); }));
    let closed = false;
    const body = readSse(await POST(chatReq({ ...question, answer }))).then((text) => { closed = true; return text; });
    await vi.waitFor(() => expect(endAnswer).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(closed).toBe(false);
    expect(JSON.stringify(xaddRunEvent.mock.calls)).not.toContain("RUN_FINISHED");
    store();
    expect(await body).toContain('"type":"RUN_FINISHED"');
  });

  it.each([
    ["started here", { kind: "started", runId: "run-1", turnId: "turn-1" }],
    ["asked for before", { kind: "joined", runId: "run-1", turnId: "turn-1", reader: "reader-1" }],
  ])("shows the whole answer also when it says nothing for three minutes: %s", async (_name, claim) => {
    claimAnswer.mockResolvedValue(claim);
    if (claim.kind === "joined") log("RUN_STARTED", "RUN_FINISHED");
    silentForMs = 180_000;
    const body = await readSse(await POST(chatReq({ ...question, answer })));
    expect(body).toContain('"type":"RUN_FINISHED"');
    expect(body).not.toContain("RUN_ERROR");
  });

  it("does not wait long for a last event that was lost on its way, and says that the end is missing", async () => {
    lastEventIsLost = true;
    const body = await readSse(await POST(chatReq({ ...question, answer })));
    expect(body).toContain("Hi there");
    expect(body.trim().split("\n").at(-1)).toContain('"type":"RUN_ERROR"');
  }, 10_000);

  it("stops waiting for its turn when the page went away, and asks no assistant", async () => {
    claimAnswer.mockImplementation(({ signal }: { signal: AbortSignal }) =>
      new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })));
    const page = new AbortController();
    const waiting = POST(new Request(chatReq({ ...question, answer }), { signal: page.signal }));
    await vi.waitFor(() => expect(claimAnswer).toHaveBeenCalled());
    page.abort();
    expect((await waiting).status).toBe(499);
    expect(runChatTurn).not.toHaveBeenCalled();
  });

  it.each([undefined, "wordpress"].flatMap((assistant) => ["its request breaks", "it closes its stream"].map((how) => [assistant, how] as const)))(
    "lets the answer go on when the page goes away, and gives up its place: chosen assistant %s, %s", async (assistant, how) => {
      const tools: string[] = [];
      let release = (): void => {};
      const until = new Promise<void>((resolve) => { release = resolve; });
      const told: boolean[] = [];
      let work = Promise.resolve();
      type Turn = { send: (e: string, d: unknown) => void; stopSignal: AbortSignal; beforeTool: () => Promise<void> };
      const turn = ({ send, stopSignal, beforeTool }: Turn) => (work = (async () => {
        const tool = (name: string) => beforeTool().then(() => tools.push(name), () => {});
        send("text", { content: "Half an answer" });
        await tool("the first tool");
        await until;
        send("text", { content: " and more" });
        await tool("a further tool");
        told.push(stopSignal.aborted);
      })());
      runChatTurn.mockImplementation(turn);
      runAssistantTurn.mockImplementation((_cfg: unknown, args: Turn) => turn(args));
      const page = new AbortController();
      const res = await POST(new Request(chatReq({ ...question, answer, ...(assistant ? { assistant } : {}) }), { signal: page.signal }));
      await vi.waitFor(() => expect(tools).toEqual(["the first tool"]));
      if (how === "its request breaks") page.abort();
      else await res.body!.cancel();
      await vi.waitFor(() => expect(checkAnswer).toHaveBeenCalledWith("run-1", { renew: true, left: true }));
      expect(endAnswer).not.toHaveBeenCalled();
      release();
      await work;
      await vi.waitFor(() => expect(endAnswer).toHaveBeenCalled());
      expect([tools, told]).toEqual([["the first tool", "a further tool"], [false]]);
      expect([runChatTurn.mock.calls.length, runAssistantTurn.mock.calls.length]).toEqual(assistant ? [0, 1] : [1, 0]);
      expect(endAnswer.mock.calls).toEqual([[{
        runId: "run-1", reason: "done", left: true,
        content: { format: "assistant-turn-v1", role: "assistant", content: "Half an answer and more", parts: [{ type: "text", text: "Half an answer and more" }] },
      }]]);
    });

  it("refuses names that are not strings of a sensible length", async () => {
    for (const messageId of ["", "x".repeat(201), 7]) {
      expect((await POST(chatReq({ ...question, answer: { messageId } }))).status).toBe(400);
    }
    expect(claimAnswer).not.toHaveBeenCalled();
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
  /** What the runtime was given to ask whether its answer still has its place (cinatra#7964):
   *  one connection breaks before a tool, and one before its model. */
  const asks = async ({ beforeTool, beforeModel }: { beforeTool: () => Promise<void>; beforeModel: () => Promise<void> }) => {
    const said: string[] = [];
    for (const look of [beforeTool, beforeModel]) {
      checkAnswer.mockRejectedValueOnce(new Error("database away"));
      await look().then(() => said.push("goes on"), (err: Error) => said.push(err.message));
    }
    return said;
  };
  const ASKED = ["The tool did not start: the state of this answer is not known.", "goes on"];

  it("hands the DURABLE thread id to the @cinatra runtime as its session", async () => {
    let said: string[] = [];
    runChatTurn.mockImplementation(async (args) => { said = await asks(args); });
    const res = await POST(
      chatReq({ threadId: "th-durable", messages: [{ role: "user", content: "hi" }] }),
    );
    expect(res.status).toBe(200);
    await readSse(res);
    expect(runChatTurn).toHaveBeenCalledTimes(1);
    expect(runChatTurn.mock.calls[0][0].sessionId).toBe("th-durable");
    // With `signal` alone the provider goes on after "Stop" (cinatra#7836).
    expect(runChatTurn.mock.calls[0][0].stopSignal).toBeInstanceOf(AbortSignal);
    expect(said).toEqual(ASKED);
  });

  it("hands the DURABLE thread id to a SELECTED assistant's runtime as its session", async () => {
    let said: string[] = [];
    runAssistantTurn.mockImplementation(async (_cfg, args) => { said = await asks(args); });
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
    expect(runAssistantTurn.mock.calls[0][1].stopSignal).toBeInstanceOf(AbortSignal);
    expect(said).toEqual(ASKED);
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

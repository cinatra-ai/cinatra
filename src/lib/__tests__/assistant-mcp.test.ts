import { describe, it, expect, vi, beforeEach } from "vitest";

// Unit tests for the generalized assistant MCP surface (cinatra#1037 P5.5).
// The composed substrate — the handle registry, the structured thread/turn
// store, the assistant runtime, the auth-session context resolver, and the
// durable event log — is mocked; their own behavior is proven by their own
// suites. What THESE tests prove is the module's own contract:
//   * caller identity is resolved EXCLUSIVELY from mcpRequestContextStorage
//     (fail-closed without one; the `.strict()` schemas REFUSE a smuggled
//     identity operand — no assistantClientId self-assertion carried forward);
//   * an unresolvable handle 404-hides BYTE-IDENTICALLY to a denied thread
//     (the sealed-room contract);
//   * the thread/grant check is the generalized G2 decision over the
//     structured store (cross-user / cross-org / ownerless / cross-bound all
//     404-hide; owner / participant / admin pass);
//   * the assistant-level mcp.enabled/restriction target policy gates
//     addressability input-time;
//   * runtime-config resolution is handle-generic (P1.3): a principal with a
//     valid LINKED assistant config resolves it; the built-in Cinatra handle
//     falls back to the reference config when no link is resolvable yet; a
//     principal with NO config (or a CORRUPT linked one) fails CLOSED as the
//     sealed-room NOT_FOUND — never a distinguishable code (no handle oracle);
//   * EVERY agent-run OBO caller (any oboCeiling on the frame, org floor
//     included, platform-admin included) is refused (defense-in-depth twin of
//     the boundary's cannot-express "assistant" class — this surface can honor
//     neither a sub-org bound nor the org floor, nor propagate the ceiling);
//   * assistant_send is REAL bounded-wait (timeout → running + runId +
//     streamRef; the turn still finalizes server-side);
//   * no raw exception text ever reaches the envelope (guarded/sanitize);
//   * the delegated-chat policy DENIES all three tools (the epic's open
//     decision, resolved as an intentional deny — no CarveOut, no rename).
// The REAL mcpRequestContextStorage carries the frame, and the REAL pure
// decision (evaluateAssistantThreadAccess) + the REAL zod schemas run unmocked.

const mocks = vi.hoisted(() => {
  const cinatraConfig = {
    persona: "You are the Cinatra AI assistant.",
    skillBundle: ["chat-assistant-core"],
    allowedTools: [] as string[],
    allowedAgents: [] as string[],
    modelPrefs: {},
    mcp: undefined as undefined | { enabled: boolean; restriction: "org-members" | "platform-admins" },
  };
  return {
    resolveAssistantHandles: vi.fn(),
    lookupAssistantHandlesByIds: vi.fn(),
    createAssistantThread: vi.fn(),
    getAssistantThread: vi.fn(),
    listAssistantThreadsForOrg: vi.fn(),
    listAssistantThreadsForOrgVisibleTo: vi.fn(),
    claimAnswer: vi.fn(),
    checkAnswer: vi.fn(),
    endAnswer: vi.fn(),
    listAssistantTurns: vi.fn(),
    touchAssistantThread: vi.fn(),
    runAssistantTurn: vi.fn(),
    getCinatraAssistantRuntimeConfig: vi.fn(),
    resolveUserContextForUserId: vi.fn(),
    xaddRunEvent: vi.fn(),
    readRecentRunEventsReverse: vi.fn(),
    expireRunStream: vi.fn(),
    readAssistantConfigByPrincipalId: vi.fn(),
    isAssistantInCallerAudience: vi.fn(),
    cinatraConfig,
  };
});

vi.mock("@/lib/better-auth-db", () => ({
  resolveAssistantHandles: mocks.resolveAssistantHandles,
  lookupAssistantHandlesByIds: mocks.lookupAssistantHandlesByIds,
}));
vi.mock("@/lib/assistant-thread-store", () => ({
  createAssistantThread: mocks.createAssistantThread,
  getAssistantThread: mocks.getAssistantThread,
  listAssistantThreadsForOrg: mocks.listAssistantThreadsForOrg,
  listAssistantThreadsForOrgVisibleTo: mocks.listAssistantThreadsForOrgVisibleTo,
  listAssistantTurns: mocks.listAssistantTurns,
  touchAssistantThread: mocks.touchAssistantThread,
}));
// The fake clock of a test does not reach the promise timers of node.
vi.mock("node:timers/promises", () => {
  const wait = (ms: number, value?: unknown) => new Promise((resolve) => { setTimeout(() => resolve(value), ms); });
  return { setTimeout: wait, default: { setTimeout: wait } };
});
// cinatra#7964: the claim and the end of the answer.
vi.mock("@/lib/assistant-answer-store", async (importOriginal) => ({
  within: (await importOriginal<typeof import("@/lib/assistant-answer-store")>()).within,
  ANSWER_LEASE_MS: 20_000,
  ANSWER_RENEW_MS: 3_000,
  CONVERSATION_SLOT: "conversation",
  claimAnswer: mocks.claimAnswer,
  checkAnswer: mocks.checkAnswer,
  endAnswer: mocks.endAnswer,
}));
vi.mock("@/lib/assistant-runtime/runtime", () => ({
  runAssistantTurn: mocks.runAssistantTurn,
}));
vi.mock("@/lib/assistant-runtime/cinatra-assistant-config", () => ({
  cinatraAssistantConfig: mocks.cinatraConfig,
  getCinatraAssistantRuntimeConfig: mocks.getCinatraAssistantRuntimeConfig,
}));
vi.mock("@/lib/auth-session", () => ({
  resolveUserContextForUserId: mocks.resolveUserContextForUserId,
}));
vi.mock("@cinatra-ai/a2a", () => ({
  xaddRunEvent: mocks.xaddRunEvent,
  readRecentRunEventsReverse: mocks.readRecentRunEventsReverse,
  expireRunStream: mocks.expireRunStream,
}));
// P1.3: the template<->principal linked-config lookup behind the handle-generic
// runtime binding (resolveTemplateLinkedAssistantConfig).
vi.mock("@cinatra-ai/agents", () => ({
  readAssistantConfigByPrincipalId: mocks.readAssistantConfigByPrincipalId,
}));
// cinatra#1875 W2 AC#6: the MCP audience closure. Mocked here (its own decision
// is proven by assistant-audience-closure.test.ts); default-allow in beforeEach
// so the existing send/thread contracts are unchanged, with a dedicated
// out-of-audience deny test below.
vi.mock("@/lib/assistant-audience-closure", () => ({
  isAssistantInCallerAudience: mocks.isAssistantInCallerAudience,
}));

import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server";
import { isCoreDelegatedChatAdmitted } from "@cinatra-ai/mcp-server/core-delegated-chat-surface";
import type { McpRuntimeToolServer } from "@cinatra-ai/mcp-server";
import { registerAssistantMcpPrimitives } from "@/lib/assistant-mcp";

// ── fixtures ─────────────────────────────────────────────────────────────────

const ORG = "org-1";
const USER = "user-1";
const CINATRA_ID = "assistant-cinatra";
const HELPER_ID = "assistant-helper";

type EnvelopeResult = { structuredContent: Record<string, unknown> };
type CapturedHandler = (input: unknown) => Promise<EnvelopeResult>;

function captureTools() {
  const tools = new Map<string, { config: { inputSchema: unknown }; handler: CapturedHandler }>();
  const server = {
    registerTool: (name: string, config: { inputSchema: unknown }, handler: CapturedHandler) => {
      tools.set(name, { config, handler });
    },
  } as unknown as McpRuntimeToolServer;
  registerAssistantMcpPrimitives(server);
  return tools;
}

type Frame = {
  userId?: string | null;
  orgId?: string | null;
  platformRole?: "platform_admin" | "member";
  delegatedRestricted?: boolean;
  oboCeiling?: Array<{ tier: string; id: string }>;
};

async function call(tool: string, input: unknown, frame: Frame | null): Promise<Record<string, unknown>> {
  const tools = captureTools();
  const entry = tools.get(tool);
  if (!entry) throw new Error(`tool ${tool} not registered`);
  const invoke = () => entry.handler(input);
  const res = frame
    ? await mcpRequestContextStorage.run(frame as never, invoke)
    : await invoke();
  return res.structuredContent;
}

type Turn = { send: (event: string, data: unknown) => void; stopSignal: AbortSignal; beforeTool: () => Promise<void>; beforeModel: () => Promise<void> };
/** What the runtime does with its model: it asks directly before it, and tells its caller what failed. */
const asking = (model: (turn: Turn) => Promise<void>) => async (_config: unknown, turn: Turn) => {
  try {
    await turn.beforeModel();
    await model(turn);
  } catch (err) {
    turn.send("error", { message: String(err) });
  }
};

const memberFrame: Frame = { userId: USER, orgId: ORG, platformRole: "member" };
/** The run of a send, as each reply names it. */
const RUN = { runId: "run-1", threadId: "thread-new", streamRef: "cinatra:a2a:events:run-1" };
/** The text of an answer as its row keeps it. */
const kept = (text: string, own = true) => ({ format: "assistant-send-v1", text, own });
const adminFrame: Frame = { userId: "admin-1", orgId: ORG, platformRole: "platform_admin" };

function thread(overrides: Record<string, unknown> = {}) {
  return {
    id: "thread-1",
    assistantUserId: CINATRA_ID,
    ownerUserId: USER,
    orgId: ORG,
    title: "t",
    contextId: null,
    createdAt: "2026-07-14T00:00:00.000Z",
    updatedAt: "2026-07-14T00:00:00.000Z",
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.cinatraConfig.mcp = undefined;
  // AC#6: default the audience closure to ALLOW so the existing contracts hold;
  // individual tests override it to prove the out-of-audience 404-hide.
  mocks.isAssistantInCallerAudience.mockResolvedValue(true);
  mocks.resolveAssistantHandles.mockImplementation(async (handles: string[]) => {
    const map = new Map<string, string>();
    for (const h of handles) {
      if (h === "cinatra") map.set(h, CINATRA_ID);
      if (h === "helper") map.set(h, HELPER_ID);
    }
    return map;
  });
  mocks.lookupAssistantHandlesByIds.mockImplementation(async (ids: string[]) => {
    const map = new Map<string, string>();
    for (const id of ids) {
      if (id === CINATRA_ID) map.set(id, "cinatra");
      if (id === HELPER_ID) map.set(id, "helper");
    }
    return map;
  });
  mocks.touchAssistantThread.mockReset();
  mocks.getAssistantThread.mockReturnValue(null);
  mocks.listAssistantThreadsForOrg.mockReturnValue([]);
  mocks.listAssistantThreadsForOrgVisibleTo.mockReturnValue([]);
  mocks.listAssistantTurns.mockReturnValue([]);
  mocks.claimAnswer.mockResolvedValue({ kind: "started", runId: "run-1", turnId: "turn-2" });
  mocks.checkAnswer.mockResolvedValue("go-on");
  mocks.endAnswer.mockImplementation(async ({ reason }: { reason: string }) => reason);
  mocks.createAssistantThread.mockImplementation((input: Record<string, unknown>) =>
    thread({ id: "thread-new", ...input }),
  );
  mocks.getCinatraAssistantRuntimeConfig.mockResolvedValue({
    skillIdNamespace: "@cinatra-ai/chat",
    skillIds: ["@cinatra-ai/chat:chat-assistant-core"],
    systemSkillId: "@cinatra-ai/chat:chat-assistant-core",
    fallbackPersona: "p",
    allowedTools: [],
    allowedAgents: [],
    modelPrefs: {},
    maxToolRounds: 24,
  });
  mocks.resolveUserContextForUserId.mockResolvedValue({
    actorContext: { actorType: "user" },
    platformRole: "member",
    sessionOrgId: ORG,
  });
  mocks.runAssistantTurn.mockImplementation(asking(async ({ send }) => {
    send("text", { content: "hello from the assistant" });
  }));
  mocks.xaddRunEvent.mockResolvedValue("1-1");
  mocks.readRecentRunEventsReverse.mockResolvedValue([]);
  mocks.expireRunStream.mockResolvedValue(undefined);
  // Default: no principal has a linked assistant template (the built-in Cinatra
  // handle then falls back to the reference config; every other principal fails
  // closed). Individual tests override for the linked-config / corrupt-config paths.
  mocks.readAssistantConfigByPrincipalId.mockResolvedValue(null);
});

// ── registration + schema pin ────────────────────────────────────────────────

describe("registration", () => {
  it("registers exactly the three assistant tools", () => {
    const tools = captureTools();
    expect([...tools.keys()].sort()).toEqual([
      "assistant_send",
      "assistant_thread_get",
      "assistant_thread_list",
    ]);
  });

  it("every advertised schema is .strict() — an unknown key is refused", async () => {
    for (const [tool, ok] of [
      ["assistant_send", { handle: "cinatra", message: "hi" }],
      ["assistant_thread_list", {}],
      ["assistant_thread_get", { threadId: "thread-1" }],
    ] as const) {
      const smuggled = await call(tool, { ...ok, orgId: "attacker-org" }, memberFrame);
      expect(smuggled.status).toBe("rejected");
      expect(smuggled.code).toBe("INVALID_INPUT");
    }
  });
});

// ── caller identity (fail-closed; never from input) ──────────────────────────

describe("caller identity", () => {
  it("refuses every tool without a transport-verified identity frame", async () => {
    for (const [tool, input] of [
      ["assistant_send", { handle: "cinatra", message: "hi" }],
      ["assistant_thread_list", {}],
      ["assistant_thread_get", { threadId: "thread-1" }],
    ] as const) {
      const out = await call(tool, input, null);
      expect(out.status).toBe("rejected");
      expect(out.code).toBe("AUTH_REQUIRED");
    }
  });

  it("refuses a userId without an orgId (and vice versa)", async () => {
    const noOrg = await call("assistant_send", { handle: "cinatra", message: "hi" }, { userId: USER });
    expect(noOrg.code).toBe("AUTH_REQUIRED");
    const noUser = await call("assistant_send", { handle: "cinatra", message: "hi" }, { orgId: ORG });
    expect(noUser.code).toBe("AUTH_REQUIRED");
  });

  it("refuses the delegated-chat restricted perimeter explicitly (defense-in-depth)", async () => {
    const out = await call(
      "assistant_send",
      { handle: "cinatra", message: "hi" },
      { ...memberFrame, delegatedRestricted: true },
    );
    expect(out.code).toBe("AUTH_REQUIRED");
  });

  it("refuses EVERY agent-run OBO caller on all three tools — sub-org AND org-only (this surface cannot honor the ceiling)", async () => {
    const ceilings: Array<Array<{ tier: string; id: string }>> = [
      // sub-org
      [
        { tier: "project", id: "p1" },
        { tier: "organization", id: ORG },
      ],
      // org-only (the mandatory floor is STILL unhonorable here: the admin
      // thread-access allow ignores it and the nested turn escapes it)
      [{ tier: "organization", id: ORG }],
    ];
    for (const oboCeiling of ceilings) {
      for (const [tool, input] of [
        ["assistant_send", { handle: "cinatra", message: "hi" }],
        ["assistant_thread_list", {}],
        ["assistant_thread_get", { threadId: "thread-1" }],
      ] as const) {
        const out = await call(tool, input, { ...memberFrame, oboCeiling });
        expect(out.status).toBe("rejected");
        expect(out.code).toBe("AUTH_REQUIRED");
      }
    }
    expect(mocks.runAssistantTurn).not.toHaveBeenCalled();
    expect(mocks.createAssistantThread).not.toHaveBeenCalled();
  });

  it("refuses an agent-run OBO platform-admin too (the admin bypass never nullifies the ceiling here)", async () => {
    const out = await call(
      "assistant_thread_get",
      { threadId: "thread-1" },
      { ...adminFrame, oboCeiling: [{ tier: "organization", id: ORG }] },
    );
    expect(out.status).toBe("rejected");
    expect(out.code).toBe("AUTH_REQUIRED");
  });

  it("REFUSES a spoofed identity operand in tool input (no self-assertion carried forward)", async () => {
    for (const spoof of [
      { assistantClientId: "attacker-client" },
      { userId: "attacker" },
      { orgId: "attacker-org" },
      { platformRole: "platform_admin" },
    ]) {
      const out = await call(
        "assistant_send",
        { handle: "cinatra", message: "hi", ...spoof },
        memberFrame,
      );
      expect(out.status).toBe("rejected");
      expect(out.code).toBe("INVALID_INPUT");
    }
    expect(mocks.runAssistantTurn).not.toHaveBeenCalled();
    expect(mocks.createAssistantThread).not.toHaveBeenCalled();
  });
});

// ── sealed-room 404-hide ─────────────────────────────────────────────────────

describe("404-hide parity", () => {
  it("an unresolvable handle and a denied thread produce BYTE-IDENTICAL envelopes", async () => {
    const unknownHandle = await call(
      "assistant_send",
      { handle: "nope", message: "hi" },
      memberFrame,
    );
    mocks.getAssistantThread.mockReturnValue(thread({ ownerUserId: "someone-else" }));
    const deniedThread = await call(
      "assistant_send",
      { handle: "cinatra", threadId: "thread-1", message: "hi" },
      memberFrame,
    );
    expect(unknownHandle).toEqual(deniedThread);
    expect(unknownHandle.status).toBe("rejected");
    expect(unknownHandle.code).toBe("NOT_FOUND");
  });

  it("denies a cross-org thread as NOT_FOUND", async () => {
    mocks.getAssistantThread.mockReturnValue(thread({ orgId: "org-2" }));
    const out = await call(
      "assistant_send",
      { handle: "cinatra", threadId: "thread-1", message: "hi" },
      memberFrame,
    );
    expect(out.code).toBe("NOT_FOUND");
  });

  it("denies a legacy ownerless thread to a non-admin, allows a platform admin", async () => {
    mocks.getAssistantThread.mockReturnValue(thread({ ownerUserId: null, assistantUserId: null }));
    const member = await call(
      "assistant_thread_get",
      { threadId: "thread-1" },
      memberFrame,
    );
    expect(member.code).toBe("NOT_FOUND");
    const admin = await call("assistant_thread_get", { threadId: "thread-1" }, adminFrame);
    expect(admin.status).toBe("ok");
  });

  it("denies a thread bound to a DIFFERENT assistant principal for the requested handle", async () => {
    mocks.getAssistantThread.mockReturnValue(thread({ assistantUserId: HELPER_ID }));
    const out = await call(
      "assistant_send",
      { handle: "cinatra", threadId: "thread-1", message: "hi" },
      memberFrame,
    );
    expect(out.code).toBe("NOT_FOUND");
  });

  // cinatra#1875 W2 AC#6: audience closure. A RESOLVED handle the caller is not
  // in the audience of 404-hides byte-identically to an unresolvable handle —
  // the platform-global registry is never a handle-existence oracle.
  it("denies an out-of-audience assistant as NOT_FOUND (audience closure)", async () => {
    mocks.isAssistantInCallerAudience.mockResolvedValue(false);
    const out = await call(
      "assistant_send",
      { handle: "helper", message: "hi" },
      memberFrame,
    );
    expect(out.status).toBe("rejected");
    expect(out.code).toBe("NOT_FOUND");
    expect(mocks.isAssistantInCallerAudience).toHaveBeenCalledWith(
      HELPER_ID,
      expect.objectContaining({ userId: USER, orgId: ORG, platformRole: "member" }),
    );
  });

  it("REVOCATION: the same handle succeeds then denies once the audience shrinks", async () => {
    // @cinatra resolves through the reference config, so a send completes when
    // the caller is in-audience...
    mocks.isAssistantInCallerAudience.mockResolvedValueOnce(true);
    const first = await call("assistant_send", { handle: "cinatra", message: "hi" }, memberFrame);
    expect(first.status).toBe("completed");
    // ...and the NEXT turn (a fresh actor-side evaluation) denies once revoked.
    mocks.isAssistantInCallerAudience.mockResolvedValue(false);
    const second = await call("assistant_send", { handle: "cinatra", message: "hi" }, memberFrame);
    expect(second.code).toBe("NOT_FOUND");
  });
});

// ── target policy (mcp.enabled/restriction) ──────────────────────────────────

describe("assistant-level MCP target policy", () => {
  it("mcp.enabled=false 404-hides the target", async () => {
    mocks.cinatraConfig.mcp = { enabled: false, restriction: "org-members" };
    const out = await call("assistant_send", { handle: "cinatra", message: "hi" }, memberFrame);
    expect(out.code).toBe("NOT_FOUND");
    expect(mocks.runAssistantTurn).not.toHaveBeenCalled();
  });

  it("restriction platform-admins hides the target from members but not admins", async () => {
    mocks.cinatraConfig.mcp = { enabled: true, restriction: "platform-admins" };
    const member = await call("assistant_send", { handle: "cinatra", message: "hi" }, memberFrame);
    expect(member.code).toBe("NOT_FOUND");
    const admin = await call("assistant_send", { handle: "cinatra", message: "hi" }, adminFrame);
    expect(admin.status).toBe("completed");
  });
});

// ── handle-generic config resolution (P1.3 LANDED — linked-config lookup) ─────

describe("runtime-config resolution", () => {
  it("404-hides a resolvable handle with no linked config, BYTE-IDENTICAL with an unresolvable one (no handle-existence oracle)", async () => {
    const noConfig = await call("assistant_send", { handle: "helper", message: "hi" }, memberFrame);
    const unknown = await call("assistant_send", { handle: "nope", message: "hi" }, memberFrame);
    expect(noConfig).toEqual(unknown);
    expect(noConfig.status).toBe("rejected");
    expect(noConfig.code).toBe("NOT_FOUND");
    expect(mocks.runAssistantTurn).not.toHaveBeenCalled();
    expect(mocks.createAssistantThread).not.toHaveBeenCalled();
  });

  it("resolves the built-in Cinatra principal through the reference config when NO link is resolvable yet", async () => {
    // readAssistantConfigByPrincipalId -> null (default) => kind:none => built-in fallback.
    const out = await call("assistant_send", { handle: "cinatra", message: "hi" }, memberFrame);
    expect(out.status).toBe("completed");
    expect(mocks.getCinatraAssistantRuntimeConfig).toHaveBeenCalledTimes(1);
  });

  it("P1.3 forward path: a NON-built-in principal with a valid LINKED config resolves (handle-generic, no reference fallback)", async () => {
    mocks.readAssistantConfigByPrincipalId.mockImplementation(async (id: string) =>
      id === HELPER_ID
        ? JSON.stringify({
            persona: "You are the Helper assistant.",
            skillBundle: ["helper-core"],
            allowedTools: [],
            allowedAgents: [],
            modelPrefs: {},
          })
        : null,
    );
    const out = await call("assistant_send", { handle: "helper", message: "hi" }, memberFrame);
    expect(out.status).toBe("completed");
    // The linked config drove the turn — the Cinatra reference builder was NOT used.
    expect(mocks.getCinatraAssistantRuntimeConfig).not.toHaveBeenCalled();
    expect(mocks.runAssistantTurn).toHaveBeenCalledTimes(1);
  });

  it("a linked-but-CORRUPT sidecar fails CLOSED (NOT_FOUND) — never a silent reference fallback", async () => {
    mocks.readAssistantConfigByPrincipalId.mockImplementation(async (id: string) =>
      id === HELPER_ID ? '{"persona":"x"}' /* missing required skillBundle => invalid */ : null,
    );
    const out = await call("assistant_send", { handle: "helper", message: "hi" }, memberFrame);
    expect(out.status).toBe("rejected");
    expect(out.code).toBe("NOT_FOUND");
    expect(mocks.runAssistantTurn).not.toHaveBeenCalled();
    expect(mocks.createAssistantThread).not.toHaveBeenCalled();
  });
});

// ── assistant_send happy path + bounded wait ─────────────────────────────────

describe("assistant_send", () => {
  it("completes within the wait window: finalMessage + runId + threadId + streamRef, turns persisted", async () => {
    const out = await call("assistant_send", { handle: "cinatra", message: "hi" }, memberFrame);
    expect(out.status).toBe("completed");
    expect(out.finalMessage).toBe("hello from the assistant");
    expect(out.threadId).toBe("thread-new");
    expect(typeof out.runId).toBe("string");
    expect(out.streamRef).toBe(`cinatra:a2a:events:${out.runId}`);

    // Thread created with SERVER-derived owner/org — never input.
    expect(mocks.createAssistantThread).toHaveBeenCalledWith(
      expect.objectContaining({ assistantUserId: CINATRA_ID, ownerUserId: USER, orgId: ORG }),
    );
    // One claim with the user turn, then finalized completed.
    expect(mocks.claimAnswer).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ threadId: "thread-new", assistantUserId: CINATRA_ID, slot: "conversation", withQuestion: true }),
    );
    expect(mocks.endAnswer).toHaveBeenCalledWith({ runId: "run-1", reason: "done", content: kept("hello from the assistant") });
    // The claim checks the owner again, so it is told what was checked, and for whom.
    expect(mocks.claimAnswer.mock.calls[0]![0]).toMatchObject({ checked: mocks.createAssistantThread.mock.results[0]!.value, askedBy: USER });
    // Durable trail: user_message then final_message on the SAME run stream.
    const types = mocks.xaddRunEvent.mock.calls.map((c) => c[1].type);
    expect(types).toEqual(["user_message", "final_message"]);
    expect(mocks.expireRunStream).toHaveBeenCalledWith(out.runId);
  });

  it("times out into status running + runId + streamRef, then STILL finalizes server-side", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    mocks.runAssistantTurn.mockImplementation(async (_cfg: unknown, args: { send: (e: string, d: unknown) => void }) => {
      await gate;
      args.send("text", { content: "late answer" });
    });

    const out = await call(
      "assistant_send",
      { handle: "cinatra", message: "hi", waitMs: 1000 },
      memberFrame,
    );
    expect(out.status).toBe("running");
    expect(typeof out.runId).toBe("string");
    expect(out.streamRef).toBe(`cinatra:a2a:events:${out.runId}`);
    expect(out.finalMessage).toBeUndefined();
    expect(mocks.endAnswer).not.toHaveBeenCalled();

    // Let the turn finish AFTER the bounded wait returned.
    release();
    await vi.waitFor(() => {
      expect(mocks.endAnswer).toHaveBeenCalledWith({ runId: "run-1", reason: "done", content: kept("late answer") });
    });
    const types = mocks.xaddRunEvent.mock.calls.map((c) => c[1].type);
    expect(types).toContain("final_message");
  });

  it("refuses while another answer runs in the thread: names its run, sends nothing (cinatra#7964)", async () => {
    mocks.getAssistantThread.mockReturnValue(thread());
    mocks.claimAnswer.mockResolvedValue({ kind: "taken", runId: "run-other" });
    const out = await call("assistant_send", { handle: "cinatra", threadId: "thread-1", message: "hi" }, memberFrame);
    expect(out.status).toBe("rejected");
    expect(out.code).toBe("ANSWER_RUNNING");
    expect(String(out.message)).toContain("run-other");
    expect(mocks.runAssistantTurn).not.toHaveBeenCalled();
    expect(mocks.xaddRunEvent).not.toHaveBeenCalled();
    expect(mocks.endAnswer).not.toHaveBeenCalled();
  });

  it("404-hides a thread that was deleted during the send (cinatra#7964)", async () => {
    mocks.getAssistantThread.mockReturnValue(thread());
    mocks.claimAnswer.mockResolvedValue({ kind: "gone" });
    const out = await call("assistant_send", { handle: "cinatra", threadId: "thread-1", message: "hi" }, memberFrame);
    expect(out.code).toBe("NOT_FOUND");
    expect(mocks.runAssistantTurn).not.toHaveBeenCalled();
  });

  it("ends the work when its answer was closed by somebody else (cinatra#7964)", async () => {
    mocks.checkAnswer.mockResolvedValueOnce("go-on").mockResolvedValue("ended");
    let reason: unknown;
    mocks.runAssistantTurn.mockImplementation(asking(async ({ stopSignal, beforeTool }) => {
      await new Promise((resolve) => stopSignal.addEventListener("abort", resolve, { once: true }));
      await expect(beforeTool()).rejects.toThrow("ended");
      reason = stopSignal.reason;
      throw stopSignal.reason;
    }));
    const out = await call("assistant_send", { handle: "cinatra", message: "hi" }, memberFrame);
    expect(out).toEqual({ status: "failed", code: "TURN_FAILED", message: "the answer was closed before its end", ...RUN });
    expect(reason).toEqual(new Error("assistant answer ended"));
  });

  it.each([
    ["it was stopped", "stop", "ANSWER_STOPPED"],
    ["its conversation was deleted", "ended", "TURN_FAILED"],
  ])("starts no tool when it hears the end while the question of that tool is open: %s (cinatra#7964)", async (_why, order, code) => {
    let says: (order: string) => void = () => {};
    mocks.checkAnswer.mockResolvedValueOnce("go-on")
      .mockReturnValueOnce(new Promise((resolve) => { says = resolve; })).mockResolvedValue(order);
    const did: string[] = [];
    let asked = Promise.resolve();
    mocks.runAssistantTurn.mockImplementation(asking(async ({ beforeTool }) => {
      asked = beforeTool().then(() => void did.push("the tool"), (err: Error) => void did.push(err.message));
      await asked;
    }));
    const out = await call("assistant_send", { handle: "cinatra", message: "hi" }, memberFrame);
    says("go-on");
    await asked;
    expect([out, did]).toEqual([{ status: "failed", code, message: expect.any(String), ...RUN }, ["assistant answer ended"]]);
  });

  it("ends as a failure when its answer was closed, although the assistant goes on and finishes (cinatra#7964)", async () => {
    mocks.checkAnswer.mockResolvedValueOnce("go-on").mockResolvedValue("ended");
    let finished = false;
    mocks.runAssistantTurn.mockImplementation(asking(async ({ send }) => {
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      send("text", { content: "Too late" });
      finished = true;
    }));
    const out = await call("assistant_send", { handle: "cinatra", message: "hi" }, memberFrame);
    expect(out).toEqual({ status: "failed", code: "TURN_FAILED", message: "the answer was closed before its end", ...RUN });
    expect(finished).toBe(false);
    await vi.waitFor(() => expect(finished).toBe(true), 4_000);
    expect(mocks.xaddRunEvent.mock.calls.map(([, frame]) => (frame as { type: string }).type)).toEqual(["user_message", "turn_error"]);
    expect(mocks.endAnswer.mock.calls).toEqual([[{ runId: "run-1", reason: "error", content: null }]]);
  });

  it("ends at once when its answer is stopped, with the text so far (cinatra#7964)", async () => {
    mocks.checkAnswer.mockResolvedValueOnce("go-on").mockResolvedValue("stop");
    const said = [["Half an answer"], []];
    const model = vi.fn(async ({ send }: Turn) => {
      for (const content of said.shift() ?? []) send("text", { content });
      // It does not obey, and says more after a while.
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      send("text", { content: " and more" });
    });
    mocks.runAssistantTurn.mockImplementation(asking(model));
    const from = Date.now();
    expect(await call("assistant_send", { handle: "cinatra", message: "hi" }, memberFrame))
      .toEqual({ status: "completed", finalMessage: "Half an answer", stopped: true, ...RUN });
    expect(Date.now() - from).toBeLessThan(2_000);
    const noText = { status: "failed", code: "ANSWER_STOPPED", message: "the answer was stopped before it had any text", ...RUN };
    mocks.checkAnswer.mockResolvedValueOnce("go-on");
    expect(await call("assistant_send", { handle: "cinatra", message: "hi" }, memberFrame)).toEqual(noText);
    // The third one is stopped before its model is asked.
    expect(await call("assistant_send", { handle: "cinatra", message: "hi" }, memberFrame)).toEqual(noText);
    expect(model).toHaveBeenCalledTimes(2);
    expect(mocks.endAnswer.mock.calls).toEqual([kept("Half an answer"), null, null].map((content) => [{ runId: "run-1", reason: "stopped", content }]));
    // What assistant_thread_get reads later.
    const question = { channel: "assistant-mcp", type: "user_message", content: "hi" };
    expect(mocks.xaddRunEvent.mock.calls.map(([, frame]) => frame)).toEqual([
      question, { channel: "assistant-mcp", type: "final_message", content: "Half an answer", stopped: true },
      question, { channel: "assistant-mcp", type: "turn_error", message: noText.message, stopped: true },
      question, { channel: "assistant-mcp", type: "turn_error", message: noText.message, stopped: true },
    ]);
  });

  it("gives the text that it stored, although the assistant says more while the end is written (cinatra#7964)", async () => {
    mocks.checkAnswer.mockResolvedValueOnce("go-on").mockResolvedValue("stop");
    let more = (): void => {};
    mocks.endAnswer.mockImplementation(async ({ reason }: { reason: string }) => { more(); return reason; });
    mocks.runAssistantTurn.mockImplementation(asking(async ({ send }) => {
      send("text", { content: "Half an answer" });
      await new Promise<void>((resolve) => { more = () => { send("text", { content: " and more" }); resolve(); }; });
    }));
    expect(await call("assistant_send", { handle: "cinatra", message: "hi" }, memberFrame))
      .toEqual({ status: "completed", finalMessage: "Half an answer", stopped: true, ...RUN });
    expect(mocks.xaddRunEvent.mock.calls.at(-1)).toEqual([
      "run-1", { channel: "assistant-mcp", type: "final_message", content: "Half an answer", stopped: true },
    ]);
  });

  it.each([
    ["its log does not reply", (slow: Promise<never[]>) => { mocks.xaddRunEvent.mockReturnValueOnce(slow); }],
    ["the history is read", (slow: Promise<never[]>) => { mocks.readRecentRunEventsReverse.mockReturnValue(slow); }],
  ])("renews its answer from the claim on, also while %s (cinatra#7964)", async (_when, waitFor) => {
    mocks.getAssistantThread.mockReturnValue(thread());
    mocks.listAssistantTurns.mockReturnValue([
      { id: "t2", threadId: "thread-1", runId: "run-old", assistantUserId: CINATRA_ID, role: "assistant", status: "completed", createdAt: "", updatedAt: "" },
      { id: "turn-2", threadId: "thread-1", runId: "run-1", assistantUserId: CINATRA_ID, role: "assistant", status: "running", createdAt: "", updatedAt: "" },
    ]);
    let replies: (events: never[]) => void = () => {};
    waitFor(new Promise((resolve) => { replies = resolve; }));
    const out = call("assistant_send", { handle: "cinatra", threadId: "thread-1", message: "hi" }, memberFrame);
    await vi.waitFor(() => expect(mocks.checkAnswer).toHaveBeenCalledWith("run-1", expect.objectContaining({ renew: true })), { timeout: 4_500 });
    expect(mocks.runAssistantTurn).not.toHaveBeenCalled();
    replies([]);
    expect((await out).status).toBe("completed");
  });

  it("does not hold the conversation for ever when its log never replies (cinatra#7964)", async () => {
    mocks.xaddRunEvent.mockReturnValue(new Promise(() => {}));
    mocks.expireRunStream.mockReturnValue(new Promise(() => {}));
    const out = call("assistant_send", { handle: "cinatra", message: "hi" }, memberFrame);
    await vi.waitFor(() => expect(mocks.endAnswer).toHaveBeenCalled(), { timeout: 12_000 });
    mocks.checkAnswer.mockClear();
    expect((await out).status).toBe("completed");
    expect(mocks.checkAnswer).not.toHaveBeenCalled();
  }, 30_000);

  it("asks once more whether the answer is still its own before it asks the model (cinatra#7964)", async () => {
    // A long read stopped the whole process, so no renewal has seen it.
    mocks.checkAnswer.mockResolvedValue("ended");
    const model = vi.fn(async () => {});
    mocks.runAssistantTurn.mockImplementation(asking(model));
    const out = await call("assistant_send", { handle: "cinatra", message: "hi" }, memberFrame);
    expect(out).toEqual({ status: "failed", code: "TURN_FAILED", message: "the answer was closed before its end", ...RUN });
    expect(model).not.toHaveBeenCalled();
    expect(mocks.checkAnswer.mock.calls).toEqual([["run-1", { renew: true, left: false }]]);
  });

  it("answers also when the first connection to the database breaks before its model (cinatra#7964)", async () => {
    mocks.checkAnswer.mockRejectedValueOnce(new Error("database away"));
    expect(await call("assistant_send", { handle: "cinatra", message: "hi" }, memberFrame))
      .toEqual({ status: "completed", finalMessage: "hello from the assistant", ...RUN });
  });

  it.each([
    ["before its end", async () => "stopped"],
    ["while its end was written again", async () => {
      if (mocks.endAnswer.mock.calls.length === 1) throw new Error("database away");
      return "stopped";
    }],
  ])("says that its answer was stopped also when only its row knows it: %s (cinatra#7964)", async (_when, end) => {
    mocks.endAnswer.mockImplementation(end);
    expect(await call("assistant_send", { handle: "cinatra", message: "hi" }, memberFrame))
      .toEqual({ status: "completed", finalMessage: "hello from the assistant", stopped: true, ...RUN });
    // Without any text there is nothing to give.
    mocks.runAssistantTurn.mockResolvedValue(undefined);
    expect(await call("assistant_send", { handle: "cinatra", message: "hi" }, memberFrame))
      .toEqual({ status: "failed", code: "ANSWER_STOPPED", message: "the answer was stopped before it had any text", ...RUN });
    // The frames say it too: `assistant_thread_get` reads them.
    expect(mocks.xaddRunEvent.mock.calls.map(([, frame]) => frame).filter(({ type }) => type !== "user_message")).toEqual([
      { channel: "assistant-mcp", type: "final_message", content: "hello from the assistant", stopped: true },
      { channel: "assistant-mcp", type: "final_message", content: "", stopped: true },
    ]);
  });

  it.each([
    ["somebody closed it", async () => null],
    ["the database does not take it", async () => {
      // The time for all of its tries is over.
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 20_000);
      throw new Error("database away");
    }],
  ])("reports no success when the end of its answer was not stored: %s (cinatra#7964)", async (_why, end) => {
    // The provider said all of its text, whatever it was told.
    mocks.endAnswer.mockImplementation(end);
    const out = await call("assistant_send", { handle: "cinatra", message: "hi" }, memberFrame);
    expect(out).toMatchObject({ status: "failed", code: "TURN_FAILED" });
    expect(JSON.stringify(out)).not.toContain("hello from the assistant");
    const said = mocks.xaddRunEvent.mock.calls.map(([, event]) => (event as { type: string }).type);
    expect(said).toEqual(["user_message", "turn_error"]);
    vi.spyOn(Date, "now").mockRestore();
  });

  // Every way in which an answer ends (cinatra#7964). `does`: its assistant, step by step;
  // "waits" is until it is told to end, and then it tries one more tool.
  const did = "The assistant completed the following actions:\n- agent_run: Started";
  const completed = (finalMessage: string, stopped = false) => ({ status: "completed", finalMessage, ...(stopped ? { stopped } : {}), ...RUN });
  const failed = (code: string, message: string) => ({ status: "failed", code, message, ...RUN });
  const said = (content: string, stopped = false) => ({ type: "final_message", content, ...(stopped ? { stopped } : {}) });
  const noAnswer = (message: string, stopped = false) => ({ type: "turn_error", message, ...(stopped ? { stopped } : {}) });
  const [STOPPED, CLOSED, CUT] = ["the answer was stopped before it had any text", "the answer was closed before its end", "the assistant turn ended before its answer was complete"];
  type Step = "a word" | "a tool" | "an error" | "waits";
  type Ends = {
    does: Step[]; order?: "stop" | "ended"; ends?: () => Promise<string | null>; logBreaks?: true;
    reply: Record<string, unknown>; writes: unknown[][]; frame: Record<string, unknown> | null; later?: string;
  };
  it.each<[string, Ends]>([
    ["by itself, with its text", { does: ["a word"], reply: completed("A word"), writes: [["done", kept("A word")]], frame: said("A word"), later: "A word" }],
    ["by itself, after a tool and without a word", { does: ["a tool"], reply: completed(did), writes: [["done", kept(did, false)]], frame: said(did), later: did }],
    ["by itself, without anything", { does: [], reply: completed(""), writes: [["done", null]], frame: said("") }],
    ["with an error, before any text", { does: ["an error"], reply: failed("TURN_FAILED", "the assistant turn failed"), writes: [["error", null]], frame: noAnswer("the assistant turn failed") }],
    ["with an error, after a tool", { does: ["a tool", "an error"], reply: failed("TURN_FAILED", "the assistant turn failed"), writes: [["error", null]], frame: noAnswer("the assistant turn failed") }],
    ["with an error, after a word", { does: ["a word", "an error"], reply: completed("A word"), writes: [["done", kept("A word")]], frame: said("A word"), later: "A word" }],
    ["with Stop, before any text", { does: ["waits"], order: "stop", reply: failed("ANSWER_STOPPED", STOPPED), writes: [["stopped", null]], frame: noAnswer(STOPPED, true) }],
    ["with Stop, after a tool", { does: ["a tool", "waits"], order: "stop", reply: failed("ANSWER_STOPPED", STOPPED), writes: [["stopped", null]], frame: noAnswer(STOPPED, true) }],
    ["with Stop, after a word", { does: ["a tool", "a word", "waits"], order: "stop", reply: completed("A word", true), writes: [["stopped", kept("A word")]], frame: said("A word", true), later: "A word" }],
    ["with a Stop that only its row knows, after a tool", { does: ["a tool"], ends: async () => "stopped", reply: failed("ANSWER_STOPPED", STOPPED), writes: [["done", kept(did, false)]], frame: said("", true) }],
    ["with a Stop that only its row knows, after a word", { does: ["a word"], ends: async () => "stopped", reply: completed("A word", true), writes: [["done", kept("A word")]], frame: said("A word", true), later: "A word" }],
    ["closed by somebody else while it works", { does: ["a word", "waits"], order: "ended", ends: async () => null, reply: failed("TURN_FAILED", CLOSED), writes: [["error", null]], frame: noAnswer(CLOSED) }],
    ["closed by somebody else just before its end", { does: ["a word"], ends: async () => null, reply: failed("TURN_FAILED", CUT), writes: [["done", kept("A word")]], frame: noAnswer(CUT) }],
    ["with a text that the database does not take", {
      does: ["a word"], ends: async () => { throw Object.assign(new Error("not this text"), { code: "22P05" }); },
      reply: failed("TURN_FAILED", CUT), writes: [["done", kept("A word")], ["error", null]], frame: noAnswer(CUT),
    }],
    ["by itself, while its log takes nothing", { does: ["a word"], logBreaks: true, reply: completed("A word"), writes: [["done", kept("A word")]], frame: null, later: "A word" }],
  ])("gives its caller, its row, its log and a later reader the same end: %s", async (_how, { does, order, ends, logBreaks, reply, writes, frame, later }) => {
    let row: Record<string, unknown> = { status: "running", content: null };
    const further: string[] = [];
    mocks.runAssistantTurn.mockImplementation(asking(async ({ send, stopSignal, beforeTool }) => {
      for (const step of does) {
        if (step === "a word") send("text", { content: "A word" });
        if (step === "a tool") send("tool_result", { name: "agent_run", resultLabel: "Started" });
        if (step === "an error") send("error", { message: "the provider broke" });
        if (step !== "waits") continue;
        mocks.checkAnswer.mockResolvedValue(order);
        await new Promise((resolve) => { stopSignal.addEventListener("abort", resolve, { once: true }); });
        await beforeTool().then(() => further.push("a further tool"), () => {});
      }
    }));
    // As the store does it: only what it takes stands in the row.
    mocks.endAnswer.mockImplementation(async ({ reason, content }: { reason: string; content: unknown }) => {
      const ended = ends && mocks.endAnswer.mock.calls.length === 1 ? await ends() : reason;
      if (ended !== null) row = { status: ended === "error" ? "error" : "completed", content, ...(ended === "stopped" ? { stopped: true } : {}) };
      return ended;
    });
    if (logBreaks) mocks.xaddRunEvent.mockRejectedValue(new Error("redis away"));
    const out = await call("assistant_send", { handle: "cinatra", message: "hi" }, memberFrame);
    expect(out).toEqual(reply);
    expect(mocks.endAnswer.mock.calls).toEqual(writes.map(([reason, content]) => [{ runId: "run-1", reason, content }]));
    const events = mocks.xaddRunEvent.mock.calls.map(([, event]) => event);
    if (frame) expect(events).toEqual([{ type: "user_message", content: "hi" }, frame].map((event) => ({ channel: "assistant-mcp", ...event })));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(further).toEqual([]);

    // One hour later its log is gone.
    mocks.getAssistantThread.mockReturnValue(thread());
    mocks.listAssistantTurns.mockReturnValue([
      { id: "turn-2", threadId: "thread-1", runId: "run-1", assistantUserId: CINATRA_ID, role: "assistant", createdAt: "", updatedAt: "", ...row },
    ]);
    const { turns } = await call("assistant_thread_get", { threadId: "thread-1" }, memberFrame) as { turns: Array<Record<string, unknown>> };
    expect(turns.map((turn) => turn.text)).toEqual([later]);
  });

  it("reconstructs prior-turn history (best-effort) for a continuation send", async () => {
    mocks.getAssistantThread.mockReturnValue(thread());
    mocks.listAssistantTurns.mockReturnValue([
      { id: "t1", threadId: "thread-1", runId: null, assistantUserId: null, role: "user", status: "completed", createdAt: "", updatedAt: "" },
      { id: "t2", threadId: "thread-1", runId: "run-old", assistantUserId: CINATRA_ID, role: "assistant", status: "completed", createdAt: "", updatedAt: "" },
      { id: "turn-2", threadId: "thread-1", runId: "run-1", assistantUserId: CINATRA_ID, role: "assistant", status: "running", createdAt: "", updatedAt: "" },
    ]);
    mocks.readRecentRunEventsReverse.mockResolvedValue([
      { id: "2-1", event: { channel: "assistant-mcp", type: "final_message", content: "old answer" } },
      { id: "1-1", event: { channel: "assistant-mcp", type: "user_message", content: "old question" } },
    ]);

    const out = await call(
      "assistant_send",
      { handle: "cinatra", threadId: "thread-1", message: "follow-up" },
      memberFrame,
    );
    expect(out.status).toBe("completed");
    const args = mocks.runAssistantTurn.mock.calls[0][1] as { messages: Array<{ role: string; content: string }> };
    expect(args.messages).toEqual([
      { role: "user", content: "old question" },
      { role: "assistant", content: "old answer" },
      { role: "user", content: "follow-up" },
    ]);
  });

  it.each<[string, string[], string[]]>([
    ["the log does not take its message", ["run-1"], ["question a", "answer a", "question b", "answer b", "question c", "answer c"]],
    ["the log gives nothing of the history", ["run-a", "run-b", "run-c"], []],
    ["the log does not give one of the turns before it", ["run-a"], ["question b", "answer b", "question c", "answer c"]],
  ])("starts its assistant, with what there is of the history, when %s (cinatra#7964)", async (_what, silent, history) => {
    vi.useFakeTimers();
    try {
      const turn = (id: string, runId: string) =>
        ({ id, threadId: "thread-1", runId, assistantUserId: null, role: "assistant", status: "completed", createdAt: "", updatedAt: "" });
      mocks.getAssistantThread.mockReturnValue(thread());
      mocks.listAssistantTurns.mockReturnValue([turn("t-a", "run-a"), turn("t-b", "run-b"), turn("t-c", "run-c"), turn("turn-2", "run-1")]);
      const never = new Promise<never>(() => {});
      mocks.xaddRunEvent.mockImplementationOnce((runId: string) => (silent.includes(runId) ? never : Promise.resolve("1-1")));
      mocks.readRecentRunEventsReverse.mockImplementation(async (runId: string) => {
        await (silent.includes(runId) ? never : new Promise((resolve) => { setTimeout(resolve, 50); }));
        return [
          { id: "2-1", event: { channel: "assistant-mcp", type: "final_message", content: `answer ${runId.at(-1)}` } },
          { id: "1-1", event: { channel: "assistant-mcp", type: "user_message", content: `question ${runId.at(-1)}` } },
        ];
      });
      const out = call("assistant_send", { handle: "cinatra", threadId: "thread-1", message: "follow-up" }, memberFrame);
      await vi.advanceTimersByTimeAsync(10_200);
      expect(mocks.runAssistantTurn).toHaveBeenCalledOnce();
      const args = mocks.runAssistantTurn.mock.calls[0][1] as { messages: Array<{ content: string }> };
      expect(args.messages.map((message) => message.content)).toEqual([...history, "follow-up"]);
      expect((await out).status).toBe("completed");
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads the history after its claim, which can have waited for the answer before it (cinatra#7964)", async () => {
    mocks.getAssistantThread.mockReturnValue(thread());
    const turn = (id: string, runId: string | null, role: string) =>
      ({ id, threadId: "thread-1", runId, assistantUserId: null, role, status: "completed", createdAt: "", updatedAt: "" });
    mocks.claimAnswer.mockImplementation(async () => {
      mocks.listAssistantTurns.mockReturnValue([
        turn("t1", null, "user"), turn("t2", "run-old", "assistant"), turn("t3", null, "user"), turn("turn-2", "run-1", "assistant"),
      ]);
      return { kind: "started", runId: "run-1", turnId: "turn-2" };
    });
    // The log of its own run already opens with the message that it sends.
    mocks.readRecentRunEventsReverse.mockImplementation(async (runId: string) => runId === "run-1"
      ? [{ id: "3-1", event: { channel: "assistant-mcp", type: "user_message", content: "follow-up" } }]
      : [
        { id: "2-1", event: { channel: "assistant-mcp", type: "final_message", content: "old answer" } },
        { id: "1-1", event: { channel: "assistant-mcp", type: "user_message", content: "old question" } },
      ]);
    await call("assistant_send", { handle: "cinatra", threadId: "thread-1", message: "follow-up" }, memberFrame);
    const args = mocks.runAssistantTurn.mock.calls[0][1] as { messages: Array<{ content: string }> };
    expect(args.messages.map((message) => message.content)).toEqual(["old question", "old answer", "follow-up"]);
  });

  it("reads no history of a conversation that is not the claimed one any more (cinatra#7964)", async () => {
    mocks.getAssistantThread.mockReturnValue(thread());
    // The turn of this answer went away with its conversation.
    mocks.listAssistantTurns.mockReturnValue([
      { id: "t9", threadId: "thread-1", runId: "run-9", assistantUserId: null, role: "assistant", status: "completed", createdAt: "", updatedAt: "" },
    ]);
    mocks.readRecentRunEventsReverse.mockResolvedValue([
      { id: "1-1", event: { channel: "assistant-mcp", type: "user_message", content: "of somebody else" } },
    ]);
    await call("assistant_send", { handle: "cinatra", threadId: "thread-1", message: "follow-up" }, memberFrame);
    const args = mocks.runAssistantTurn.mock.calls[0][1] as { messages: Array<{ content: string }> };
    expect(args.messages.map((message) => message.content)).toEqual(["follow-up"]);
  });

  it("closes its answer before it says the end, and renews nothing after it (cinatra#7964)", async () => {
    await call("assistant_send", { handle: "cinatra", message: "hi" }, memberFrame);
    const end = mocks.xaddRunEvent.mock.calls.findIndex(([, event]) => event.type === "final_message");
    expect(mocks.endAnswer.mock.invocationCallOrder[0]!).toBeLessThan(mocks.xaddRunEvent.mock.invocationCallOrder[end]!);
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    // Only the look before the assistant started.
    expect(mocks.checkAnswer.mock.calls).toEqual([["run-1", { renew: true, left: false }]]);
  });

  it("surfaces a runtime failure as a structured code with NO raw exception text", async () => {
    mocks.runAssistantTurn.mockRejectedValue(new Error("SECRET_INTERNAL_DETAIL"));
    const out = await call("assistant_send", { handle: "cinatra", message: "hi" }, memberFrame);
    expect(out.status).toBe("failed");
    expect(out.code).toBe("TURN_FAILED");
    expect(JSON.stringify(out)).not.toContain("SECRET_INTERNAL_DETAIL");
    // The turn row is finalized as an error, never left running.
    expect(mocks.endAnswer).toHaveBeenCalledWith({ runId: "run-1", reason: "error", content: null });
  });

  it("sanitizes a runtime 'error' EVENT (provider/SDK text) — envelope AND durable log get the generic message", async () => {
    mocks.runAssistantTurn.mockImplementation(async (_cfg: unknown, args: { send: (e: string, d: unknown) => void }) => {
      args.send("error", { message: "401 invalid api key sk-UPSTREAM-SECRET" });
    });
    const out = await call("assistant_send", { handle: "cinatra", message: "hi" }, memberFrame);
    expect(out.status).toBe("failed");
    expect(out.code).toBe("TURN_FAILED");
    expect(JSON.stringify(out)).not.toContain("sk-UPSTREAM-SECRET");
    // The persisted turn_error frame carries the generic message only.
    const errorFrames = mocks.xaddRunEvent.mock.calls.filter((c) => c[1].type === "turn_error");
    expect(errorFrames).toHaveLength(1);
    expect(JSON.stringify(errorFrames[0][1])).not.toContain("sk-UPSTREAM-SECRET");
    expect(mocks.endAnswer).toHaveBeenCalledWith({ runId: "run-1", reason: "error", content: null });
  });

  it("a runtime 'error' EVENT after PARTIAL text completes with the streamed text, logs the raw error server-side, and never surfaces it", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      mocks.runAssistantTurn.mockImplementation(async (_cfg: unknown, args: { send: (e: string, d: unknown) => void }) => {
        args.send("text", { content: "partial answer" });
        args.send("error", { message: "503 upstream sk-LATE-SECRET" });
      });
      const out = await call("assistant_send", { handle: "cinatra", message: "hi" }, memberFrame);
      expect(out.status).toBe("completed");
      expect(out.finalMessage).toBe("partial answer");
      expect(JSON.stringify(out)).not.toContain("sk-LATE-SECRET");
      // The raw error is NOT dropped silently: it lands in the server-side log…
      expect(warnSpy.mock.calls.some((c) => c.join(" ").includes("sk-LATE-SECRET"))).toBe(true);
      // …and never in the durable event log (the terminal frame is the final text).
      const frames = mocks.xaddRunEvent.mock.calls.map((c) => JSON.stringify(c[1])).join("|");
      expect(frames).not.toContain("sk-LATE-SECRET");
      expect(mocks.endAnswer).toHaveBeenCalledWith({ runId: "run-1", reason: "done", content: kept("partial answer") });
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("finalizes the turn row as error when a PRE-DRIVE fault occurs after the running row exists", async () => {
    mocks.touchAssistantThread.mockImplementation(() => {
      throw new Error("DB_WRITE_FAULT");
    });
    const out = await call("assistant_send", { handle: "cinatra", message: "hi" }, memberFrame);
    expect(out.status).toBe("failed");
    expect(out.code).toBe("TURN_FAILED");
    expect(JSON.stringify(out)).not.toContain("DB_WRITE_FAULT");
    // The running assistant turn (turn-2) is terminalized, never stranded.
    expect(mocks.endAnswer).toHaveBeenCalledWith({ runId: "run-1", reason: "error", content: null });
    expect(mocks.runAssistantTurn).not.toHaveBeenCalled();
  });

  it("never throws to the transport — an unexpected substrate fault is a sanitized failed envelope", async () => {
    mocks.resolveAssistantHandles.mockRejectedValue(new Error("DB_CONNECTION_SECRET"));
    const out = await call("assistant_send", { handle: "cinatra", message: "hi" }, memberFrame);
    expect(out.status).toBe("failed");
    expect(out.code).toBe("ASSISTANT_MCP_ERROR");
    expect(JSON.stringify(out)).not.toContain("DB_CONNECTION_SECRET");
  });
});

// ── assistant_thread_list / assistant_thread_get ─────────────────────────────

describe("assistant_thread_list", () => {
  it("lists via the store-side VISIBILITY predicate for non-admins and re-filters per row", async () => {
    // The store-side predicate already excludes foreign rows in production;
    // the mock returns one anyway to prove the pure decision re-filters it
    // (defense-in-depth against predicate drift).
    mocks.listAssistantThreadsForOrgVisibleTo.mockReturnValue([
      thread({ id: "mine" }),
      thread({ id: "foreign", ownerUserId: "someone-else", assistantUserId: HELPER_ID }),
    ]);
    const out = await call("assistant_thread_list", {}, memberFrame);
    expect(out.status).toBe("ok");
    const threads = out.threads as Array<Record<string, unknown>>;
    expect(threads.map((t) => t.threadId)).toEqual(["mine"]);
    expect(threads[0].assistantHandle).toBe("cinatra");
    // Non-admins page through the store-side owner/participant predicate so a
    // newer foreign thread can never crowd a visible one out of the page
    // (codex round-1 #1); admins keep the org-wide read.
    expect(mocks.listAssistantThreadsForOrgVisibleTo).toHaveBeenCalledWith(ORG, USER, 50);
    expect(mocks.listAssistantThreadsForOrg).not.toHaveBeenCalled();
  });

  it("admins list the org-wide window", async () => {
    mocks.listAssistantThreadsForOrg.mockReturnValue([thread({ id: "any" })]);
    const out = await call("assistant_thread_list", {}, adminFrame);
    expect(out.status).toBe("ok");
    expect(mocks.listAssistantThreadsForOrg).toHaveBeenCalledWith(ORG, 50);
    expect(mocks.listAssistantThreadsForOrgVisibleTo).not.toHaveBeenCalled();
  });
});

describe("assistant_thread_get", () => {
  it("returns turns with recovered text + streamRef for terminal turns", async () => {
    mocks.getAssistantThread.mockReturnValue(thread());
    mocks.listAssistantTurns.mockReturnValue([
      { id: "t1", threadId: "thread-1", runId: null, assistantUserId: null, role: "user", status: "completed", createdAt: "", updatedAt: "" },
      { id: "t2", threadId: "thread-1", runId: "run-1", assistantUserId: CINATRA_ID, role: "assistant", status: "completed", createdAt: "", updatedAt: "" },
    ]);
    mocks.readRecentRunEventsReverse.mockResolvedValue([
      { id: "2-1", event: { channel: "assistant-mcp", type: "final_message", content: "recovered" } },
    ]);
    const out = await call("assistant_thread_get", { threadId: "thread-1" }, memberFrame);
    expect(out.status).toBe("ok");
    const turns = out.turns as Array<Record<string, unknown>>;
    expect(turns).toHaveLength(2);
    expect(turns[1].text).toBe("recovered");
    expect(turns[1].streamRef).toBe("cinatra:a2a:events:run-1");
    expect((out.thread as Record<string, unknown>).assistantHandle).toBe("cinatra");
  });

  it("allows the bound assistant principal (participant axis) to read the thread", async () => {
    mocks.getAssistantThread.mockReturnValue(thread({ ownerUserId: "someone-else" }));
    const out = await call(
      "assistant_thread_get",
      { threadId: "thread-1" },
      { userId: CINATRA_ID, orgId: ORG, platformRole: "member" },
    );
    expect(out.status).toBe("ok");
  });

  it("reconciles a stranded 'running' row from the durable terminal frame (read-time repair)", async () => {
    mocks.getAssistantThread.mockReturnValue(thread());
    mocks.listAssistantTurns.mockReturnValue([
      { id: "t2", threadId: "thread-1", runId: "run-1", assistantUserId: CINATRA_ID, role: "assistant", status: "running", createdAt: "", updatedAt: "" },
    ]);
    mocks.readRecentRunEventsReverse.mockResolvedValue([
      { id: "2-1", event: { channel: "assistant-mcp", type: "final_message", content: "late but done" } },
    ]);
    const out = await call("assistant_thread_get", { threadId: "thread-1" }, memberFrame);
    const turns = out.turns as Array<Record<string, unknown>>;
    // The terminal frame is authoritative: the poller sees completed + text
    // even though the row missed its status update (codex round-1 #2)...
    expect(turns[0].status).toBe("completed");
    expect(turns[0].text).toBe("late but done");
    // ...and the row is best-effort repaired, while it still runs.
    expect(mocks.endAnswer).toHaveBeenCalledExactlyOnceWith({ runId: "run-1", reason: "done", content: kept("late but done") });
  });

  // A caller whose time ran out asks here what became of its answer (cinatra#7964).
  const asRead = { turnId: "turn-2", runId: "run-1", role: "assistant", createdAt: "", updatedAt: "", streamRef: RUN.streamRef };
  const late: Array<[string, Record<string, unknown>, boolean, boolean]> = [
    ["its row was read before its end", { status: "running" }, true, true],
    ["its row says it too", { status: "completed", stopped: true }, true, false],
    ["only its row knows it any more", { status: "completed", stopped: true }, false, false],
  ];
  it.each(["Half an answer", null].flatMap((text) => late.map((given) => [text, ...given] as const)))(
    "says that an answer was stopped, with the text %j, when %s (cinatra#7964)", async (text, _when, row, framed, repairs) => {
      mocks.checkAnswer.mockResolvedValueOnce("go-on").mockResolvedValue("stop");
      mocks.runAssistantTurn.mockImplementation(asking(async ({ send }) => {
        if (text) send("text", { content: text });
        await new Promise(() => {});
      }));
      expect((await call("assistant_send", { handle: "cinatra", message: "hi" }, memberFrame)).stopped).toBe(text ? true : undefined);
      const frames = mocks.xaddRunEvent.mock.calls.map(([, event], n) => ({ id: `${n}-0`, event }));
      const content = text ? kept(text) : null;
      expect(mocks.endAnswer.mock.calls).toEqual([[{ runId: "run-1", reason: "stopped", content }]]);
      mocks.endAnswer.mockClear();
      mocks.getAssistantThread.mockReturnValue(thread());
      mocks.listAssistantTurns.mockReturnValue([
        { id: "turn-2", threadId: "thread-1", runId: "run-1", assistantUserId: CINATRA_ID, role: "assistant", createdAt: "", updatedAt: "", content, ...row },
      ]);
      mocks.readRecentRunEventsReverse.mockResolvedValue(framed ? frames.reverse() : []);
      const out = await call("assistant_thread_get", { threadId: "thread-1" }, memberFrame);
      expect(out.turns).toEqual([{ ...asRead, status: "completed", stopped: true, ...(text ? { text } : {}) }]);
      expect(mocks.endAnswer.mock.calls).toEqual(repairs ? [[{ runId: "run-1", reason: "stopped", content }]] : []);
    });

  it("leaves a genuinely running turn as 'running' (no terminal frame yet)", async () => {
    mocks.getAssistantThread.mockReturnValue(thread());
    mocks.listAssistantTurns.mockReturnValue([
      { id: "t2", threadId: "thread-1", runId: "run-1", assistantUserId: CINATRA_ID, role: "assistant", status: "running", createdAt: "", updatedAt: "" },
    ]);
    mocks.readRecentRunEventsReverse.mockResolvedValue([
      { id: "1-1", event: { channel: "assistant-mcp", type: "user_message", content: "hi" } },
    ]);
    const out = await call("assistant_thread_get", { threadId: "thread-1" }, memberFrame);
    const turns = out.turns as Array<Record<string, unknown>>;
    expect(turns[0].status).toBe("running");
    expect(turns[0].text).toBeUndefined();
    expect(mocks.endAnswer).not.toHaveBeenCalled();
  });

  it("404-hides a missing thread and a denied thread identically", async () => {
    const missing = await call("assistant_thread_get", { threadId: "nope" }, memberFrame);
    mocks.getAssistantThread.mockReturnValue(thread({ ownerUserId: "someone-else" }));
    const denied = await call("assistant_thread_get", { threadId: "thread-1" }, memberFrame);
    expect(missing).toEqual(denied);
    expect(missing.code).toBe("NOT_FOUND");
  });
});

// ── delegated-chat policy (the epic's open decision, resolved) ───────────────

describe("delegated-chat tool policy", () => {
  it("DENIES all three assistant tools on the delegated-chat perimeter (intentional; no CarveOut, no rename)", () => {
    expect(isCoreDelegatedChatAdmitted("assistant_send")).toBe(false);
    expect(isCoreDelegatedChatAdmitted("assistant_thread_list")).toBe(false);
    expect(isCoreDelegatedChatAdmitted("assistant_thread_get")).toBe(false);
  });
});

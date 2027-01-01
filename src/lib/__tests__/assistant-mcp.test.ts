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
//     404-hide; a personal thread: its owner and its assistant pass);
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
// decision (evaluateChatThreadAccess) + the REAL zod schemas run unmocked.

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
    freezeAssistantThreadAssignmentScopeIfAbsent: vi.fn(),
    getAssistantThread: vi.fn(),
    listAssistantThreadsForOrgVisibleTo: vi.fn(),
    appendAssistantTurn: vi.fn(),
    updateAssistantTurn: vi.fn(),
    listAssistantTurns: vi.fn(),
    touchAssistantThread: vi.fn(),
    runAssistantTurn: vi.fn(),
    getCinatraAssistantRuntimeConfig: vi.fn(),
    resolveUserContextForUserId: vi.fn(),
    xaddRunEvent: vi.fn(),
    readRecentRunEventsReverse: vi.fn(),
    expireRunStream: vi.fn(),
    readAssistantRecordByPrincipalId: vi.fn(),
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
  freezeAssistantThreadAssignmentScopeIfAbsent: mocks.freezeAssistantThreadAssignmentScopeIfAbsent,
  getAssistantThread: mocks.getAssistantThread,
  listAssistantThreadsForOrgVisibleTo: mocks.listAssistantThreadsForOrgVisibleTo,
  appendAssistantTurn: mocks.appendAssistantTurn,
  updateAssistantTurn: mocks.updateAssistantTurn,
  listAssistantTurns: mocks.listAssistantTurns,
  touchAssistantThread: mocks.touchAssistantThread,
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
vi.mock("@/lib/assistant-users", () => ({
  BUILT_IN_CINATRA_ASSISTANT_USERNAME: "cinatra",
  isBuiltInCinatraAssistantUserId: async (id: string) => id === CINATRA_ID,
}));
vi.mock("@cinatra-ai/agents", () => ({
  readAssistantRecordByPrincipalId: mocks.readAssistantRecordByPrincipalId,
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

const memberFrame: Frame = { userId: USER, orgId: ORG, platformRole: "member" };
const adminFrame: Frame = { userId: "admin-1", orgId: ORG, platformRole: "platform_admin" };

/** The end of an answer as its row gets it: the state and the text. */
const ended = (text: string) => ({ status: "completed", content: { format: "assistant-send-v1", text } });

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
  mocks.getAssistantThread.mockReturnValue(null);
  mocks.listAssistantThreadsForOrgVisibleTo.mockReturnValue([]);
  mocks.listAssistantTurns.mockReturnValue([]);
  mocks.touchAssistantThread.mockReturnValue(undefined);
  mocks.updateAssistantTurn.mockReturnValue(undefined);
  let turnSeq = 0;
  mocks.appendAssistantTurn.mockImplementation((input: Record<string, unknown>) => ({
    id: `turn-${++turnSeq}`,
    threadId: input.threadId,
    runId: input.runId ?? null,
    assistantUserId: input.assistantUserId ?? null,
    role: input.role ?? "assistant",
    status: input.status ?? "running",
    createdAt: "2026-07-14T00:00:00.000Z",
    updatedAt: "2026-07-14T00:00:00.000Z",
  }));
  mocks.createAssistantThread.mockImplementation((input: Record<string, unknown>) =>
    thread({ id: "thread-new", ...input }),
  );
  mocks.getCinatraAssistantRuntimeConfig.mockResolvedValue({
    assistantPackageName: "@cinatra-ai/cinatra-assistant",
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
  mocks.runAssistantTurn.mockImplementation(async (_cfg: unknown, args: { send: (e: string, d: unknown) => void }) => {
    args.send("text", { content: "hello from the assistant" });
  });
  mocks.xaddRunEvent.mockResolvedValue("1-1");
  mocks.readRecentRunEventsReverse.mockResolvedValue([]);
  mocks.expireRunStream.mockResolvedValue(undefined);
  // Default: no principal has a linked assistant template (the built-in Cinatra
  // handle then falls back to the reference config; every other principal fails
  // closed). Individual tests override for the linked-config / corrupt-config paths.
  mocks.readAssistantRecordByPrincipalId.mockResolvedValue(null);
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

  it("rejects blank thread ids on send and read", async () => {
    const threadId = " \t ";
    const send = await call("assistant_send", { handle: "cinatra", message: "hi", threadId }, memberFrame);
    const read = await call("assistant_thread_get", { threadId }, memberFrame);
    expect(send.code).toBe("INVALID_INPUT");
    expect(read.code).toBe("INVALID_INPUT");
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

  it("a personal thread is its owner's, whatever the role of the caller", async () => {
    mocks.getAssistantThread.mockReturnValue(thread());
    for (const [tool, input, status] of [
      ["assistant_thread_get", { threadId: "thread-1" }, "ok"],
      ["assistant_send", { handle: "cinatra", threadId: "thread-1", message: "hi" }, "completed"],
    ] as const) {
      expect((await call(tool, input, memberFrame)).status).toBe(status);
      expect((await call(tool, input, adminFrame)).code).toBe("NOT_FOUND");
    }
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
  it("checks the linked policy before starting a turn", async () => {
    mocks.readAssistantRecordByPrincipalId.mockResolvedValue({
      packageName: "@acme/helper",
      assistantConfig: JSON.stringify({
        ...mocks.cinatraConfig,
        mcp: { enabled: false, restriction: "org-members" },
      }),
    });
    const out = await call("assistant_send", { handle: "helper", message: "hi" }, memberFrame);
    expect(out.code).toBe("NOT_FOUND");
    expect(mocks.createAssistantThread).not.toHaveBeenCalled();
  });

  it("runs the package checked by the access policy", async () => {
    mocks.readAssistantRecordByPrincipalId.mockResolvedValueOnce({
      packageName: "@acme/helper",
      assistantConfig: JSON.stringify(mocks.cinatraConfig),
    });
    const out = await call("assistant_send", { handle: "helper", message: "hi" }, memberFrame);
    expect(out.status).toBe("completed");
    expect(mocks.runAssistantTurn.mock.calls[0][0].assistantPackageName).toBe("@acme/helper");
    expect(mocks.readAssistantRecordByPrincipalId).toHaveBeenCalledTimes(1);
  });

  it("requires the built-in principal for the reference package", async () => {
    mocks.resolveAssistantHandles.mockResolvedValue(new Map([["cinatra", HELPER_ID]]));
    const out = await call("assistant_send", { handle: "cinatra", message: "hi" }, memberFrame);
    expect(out.code).toBe("NOT_FOUND");
    expect(mocks.createAssistantThread).not.toHaveBeenCalled();
  });

  it("requires a successful template read", async () => {
    mocks.readAssistantRecordByPrincipalId.mockRejectedValue(new Error("unavailable"));
    const out = await call("assistant_send", { handle: "cinatra", message: "hi" }, memberFrame);
    expect(out.code).toBe("NOT_FOUND");
    expect(mocks.createAssistantThread).not.toHaveBeenCalled();
  });

  it("rejects a linked template with no system skill", async () => {
    mocks.readAssistantRecordByPrincipalId.mockResolvedValue({
      packageName: "@acme/helper",
      assistantConfig: JSON.stringify({ persona: "x", skillBundle: [] }),
    });
    const out = await call("assistant_send", { handle: "helper", message: "hi" }, memberFrame);
    expect(out.code).toBe("NOT_FOUND");
    expect(mocks.createAssistantThread).not.toHaveBeenCalled();
  });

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
    // readAssistantRecordByPrincipalId -> null (default) => kind:none => built-in fallback.
    const out = await call("assistant_send", { handle: "cinatra", message: "hi" }, memberFrame);
    expect(out.status).toBe("completed");
    expect(mocks.getCinatraAssistantRuntimeConfig).toHaveBeenCalledTimes(1);
  });

  it("P1.3 forward path: a NON-built-in principal with a valid LINKED config resolves (handle-generic, no reference fallback)", async () => {
    mocks.readAssistantRecordByPrincipalId.mockImplementation(async (id: string) =>
      id === HELPER_ID
        ? {
            packageName: "@acme/helper-assistant",
            assistantConfig: JSON.stringify({
              persona: "You are the Helper assistant.",
              skillBundle: ["helper-core"],
              allowedTools: [],
              allowedAgents: [],
              modelPrefs: {},
            }),
          }
        : null,
    );
    const out = await call("assistant_send", { handle: "helper", message: "hi" }, memberFrame);
    expect(out.status).toBe("completed");
    // The linked config drove the turn — the Cinatra reference builder was NOT used.
    expect(mocks.getCinatraAssistantRuntimeConfig).not.toHaveBeenCalled();
    expect(mocks.runAssistantTurn).toHaveBeenCalledTimes(1);
    // The turn runs under the assistant's OWN package and in its own thread:
    // the two names its assigned skills are read by.
    const [config, args] = mocks.runAssistantTurn.mock.calls[0];
    expect(config.assistantPackageName).toBe("@acme/helper-assistant");
    expect(args.sessionId).toBe(out.threadId);
  });

  it("a linked-but-CORRUPT sidecar fails CLOSED (NOT_FOUND) — never a silent reference fallback", async () => {
    mocks.readAssistantRecordByPrincipalId.mockImplementation(async (id: string) =>
      id === HELPER_ID
        ? {
            packageName: "@acme/helper-assistant",
            assistantConfig: '{"persona":"x"}' /* missing required skillBundle => invalid */,
          }
        : null,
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
    // One user turn + one running assistant turn, then finalized completed.
    const roles = mocks.appendAssistantTurn.mock.calls.map((c) => c[0].role);
    expect(roles).toEqual(["user", "assistant"]);
    expect(mocks.updateAssistantTurn).toHaveBeenCalledWith("turn-2", ended("hello from the assistant"));
    // Durable trail: user_message then final_message on the SAME run stream.
    const types = mocks.xaddRunEvent.mock.calls.map((c) => c[1].type);
    expect(types).toEqual(["user_message", "final_message"]);
    expect(mocks.expireRunStream).toHaveBeenCalledWith(out.runId);
  });

  it("creates no thread when the caller's teams cannot be read, and says nothing of the cause", async () => {
    mocks.resolveUserContextForUserId.mockRejectedValue(new Error("secret store detail"));
    const out = await call("assistant_send", { handle: "cinatra", message: "hi" }, memberFrame);
    expect(out.status).toBe("failed");
    expect(JSON.stringify(out)).not.toContain("secret store detail");
    expect(mocks.createAssistantThread).not.toHaveBeenCalled();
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
    expect(mocks.updateAssistantTurn).not.toHaveBeenCalled();

    // Let the turn finish AFTER the bounded wait returned.
    release();
    await vi.waitFor(() => {
      expect(mocks.updateAssistantTurn).toHaveBeenCalledWith("turn-2", ended("late answer"));
    });
    const types = mocks.xaddRunEvent.mock.calls.map((c) => c[1].type);
    expect(types).toContain("final_message");
  });

  it("reconstructs prior-turn history (best-effort) for a continuation send", async () => {
    mocks.getAssistantThread.mockReturnValue(thread());
    mocks.listAssistantTurns.mockReturnValue([
      { id: "t1", threadId: "thread-1", runId: null, assistantUserId: null, role: "user", status: "completed", createdAt: "", updatedAt: "" },
      { id: "t2", threadId: "thread-1", runId: "run-old", assistantUserId: CINATRA_ID, role: "assistant", status: "completed", createdAt: "", updatedAt: "" },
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

  it("surfaces a runtime failure as a structured code with NO raw exception text", async () => {
    mocks.runAssistantTurn.mockRejectedValue(new Error("SECRET_INTERNAL_DETAIL"));
    const out = await call("assistant_send", { handle: "cinatra", message: "hi" }, memberFrame);
    expect(out.status).toBe("failed");
    expect(out.code).toBe("TURN_FAILED");
    expect(JSON.stringify(out)).not.toContain("SECRET_INTERNAL_DETAIL");
    // The turn row is finalized as an error, never left running.
    expect(mocks.updateAssistantTurn).toHaveBeenCalledWith("turn-2", { status: "error" });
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
    expect(mocks.updateAssistantTurn).toHaveBeenCalledWith("turn-2", { status: "error" });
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
      expect(mocks.updateAssistantTurn).toHaveBeenCalledWith("turn-2", ended("partial answer"));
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
    expect(mocks.updateAssistantTurn).toHaveBeenCalledWith("turn-2", { status: "error" });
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
  it("lists via the store-side VISIBILITY predicate and re-filters per row", async () => {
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
    // The store-side predicate keeps newer foreign threads out of the page.
    expect(mocks.listAssistantThreadsForOrgVisibleTo).toHaveBeenCalledWith(ORG, { userId: USER, isPlatformAdmin: false }, 50);
  });

  it("a platform admin lists their own threads and those without an owner", async () => {
    mocks.listAssistantThreadsForOrgVisibleTo.mockReturnValue([
      thread({ id: "own", ownerUserId: adminFrame.userId }),
      thread({ id: "ownerless", ownerUserId: null }),
      thread({ id: "personal" }),
    ]);
    const out = await call("assistant_thread_list", {}, adminFrame);
    expect(out.status).toBe("ok");
    expect((out.threads as Array<Record<string, unknown>> | undefined)?.map((t) => t.threadId)).toEqual(["own", "ownerless"]);
    expect(mocks.listAssistantThreadsForOrgVisibleTo).toHaveBeenCalledWith(ORG, { userId: adminFrame.userId, isPlatformAdmin: true }, 50);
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
    // ...and the row is best-effort repaired.
    expect(mocks.updateAssistantTurn).toHaveBeenCalledWith("t2", ended("late but done"));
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
    expect(mocks.updateAssistantTurn).not.toHaveBeenCalled();
  });

  it("404-hides a missing thread and a denied thread identically", async () => {
    const missing = await call("assistant_thread_get", { threadId: "nope" }, memberFrame);
    mocks.getAssistantThread.mockReturnValue(thread({ ownerUserId: "someone-else" }));
    const denied = await call("assistant_thread_get", { threadId: "thread-1" }, memberFrame);
    expect(missing).toEqual(denied);
    expect(missing.code).toBe("NOT_FOUND");
  });
});

// ── the text of an answer in its row (cinatra#7964) ──────────────────────────

describe("the text of an answer in its row", () => {
  type Entry = { id: string; event: Record<string, unknown> };
  const frame = (type: string, more: Record<string, unknown> = {}): Entry => ({ id: "1-1", event: { channel: "assistant-mcp", type, ...more } });

  /** One answer for each letter. The two sources give different texts, so a text says where it is from. */
  const ANSWERS: Record<string, (n: number) => { status: string; content: unknown; log: Entry[] | null; noRun?: boolean }> = {
    r: (n) => ({ ...ended(`row ${n}`), log: [] }),
    l: (n) => ({ status: "completed", content: null, log: [frame("final_message", { content: `log ${n}` })] }),
    b: (n) => ({ ...ended(`row ${n}`), log: [frame("final_message", { content: `log ${n}` })] }),
    "-": () => ({ status: "completed", content: null, log: [] }),
    e: () => ({ status: "error", content: null, log: [frame("turn_error", { message: "failed" })] }),
    w: () => ({ status: "running", content: null, log: [frame("user_message", { content: "hi" })] }),
    f: (n) => ({ status: "running", content: null, log: [frame("final_message", { content: `log ${n}` })] }),
    x: () => ({ status: "running", content: null, log: [frame("turn_error", { message: "failed" })] }),
    p: (n) => ({ status: "completed", content: { format: "assistant-turn-v1", text: `page ${n}` }, log: [] }),
    // A page saved this message: its content claims to be an answer, but its row has no run.
    c: (n) => ({ ...ended(`row ${n}`), log: [frame("final_message", { content: `log ${n}` })], noRun: true }),
    // null: the read of the log fails.
    "!": () => ({ status: "completed", content: null, log: null }),
  };
  const READS: Array<{ name: string; answers: string; gives: string; reads: number[]; stores?: unknown[] }> = [
    { name: "eleven, and every log is gone", answers: "r".repeat(11), gives: "R".repeat(11), reads: [] },
    { name: "twelve, and every log is gone", answers: "r".repeat(12), gives: "R".repeat(12), reads: [] },
    { name: "eleven only in the log: ten reads, as before", answers: "l".repeat(11), gives: "." + "L".repeat(10), reads: [2, 3, 4, 5, 6, 7, 8, 9, 10, 11] },
    { name: "three only in the log, before nine with a text", answers: "lll" + "r".repeat(9), gives: "LLL" + "R".repeat(9), reads: [1, 2, 3] },
    { name: "eleven only in the log, one before each of eleven with a text", answers: "lr".repeat(11), gives: ".R" + "LR".repeat(10), reads: [3, 5, 7, 9, 11, 13, 15, 17, 19, 21] },
    { name: "a text in both places", answers: "bb", gives: "RR", reads: [] },
    { name: "messages of a page that claim to be answers, beside two answers", answers: "crcl", gives: ".R.L", reads: [4] },
    {
      name: "one of each kind", answers: "rl-ewfxp!", gives: "RL.ewLe..", reads: [2, 3, 4, 5, 6, 7, 8, 9],
      stores: [["turn 6", ended("log 6")], ["turn 7", { status: "error" }]],
    },
  ];

  it("assistant_thread_get reads the row of every answer, and the log only of the last ten without a text", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.getAssistantThread.mockReturnValue(thread());
    const found: unknown[] = [];
    for (const { name, answers } of READS) {
      const given = [...answers].map((letter, at) => ANSWERS[letter](at + 1));
      // Each question claims to be an answer too: the first without a run, the next with one, and so on.
      mocks.listAssistantTurns.mockReturnValue(given.flatMap(({ status, content, noRun }, at) => [
        { id: `question ${at + 1}`, runId: at % 2 === 0 ? null : `run of question ${at + 1}`, role: "user", ...ended(`question ${at + 1}`) },
        { id: `turn ${at + 1}`, runId: noRun ? null : `run ${at + 1}`, role: "assistant", status, content },
      ]));
      const reads: number[] = [];
      mocks.readRecentRunEventsReverse.mockImplementation(async (runId: string) => {
        const n = Number(runId.slice("run ".length));
        reads.push(n);
        const { log } = given[n - 1];
        if (log === null) throw new Error("no log");
        return log;
      });
      mocks.updateAssistantTurn.mockClear();
      const out = await call("assistant_thread_get", { threadId: "thread-1" }, memberFrame);
      const turns = out.turns as Array<{ role: string; status: string; text?: string }>;
      const letters = turns.filter((turn) => turn.role === "assistant").map(({ status, text }, at) => {
        if (status === "completed" && text === `row ${at + 1}`) return "R";
        if (status === "completed" && text === `log ${at + 1}`) return "L";
        if (text !== undefined) return `<${status} ${text}>`;
        return { completed: ".", error: "e", running: "w" }[status];
      });
      const stores = mocks.updateAssistantTurn.mock.calls;
      expect(turns.filter((turn) => turn.role === "user" && "text" in turn)).toEqual([]);
      found.push({ name, answers, gives: letters.join(""), reads, ...(stores.length > 0 ? { stores } : {}) });
    }
    expect(found).toEqual(READS);
  });

  type Send = (event: string, data: unknown) => void;
  const says = (send: Send) => send("text", { content: "hello" });
  const ENDS: Array<{ name: string; assistant: (send: Send) => void; refuses?: (attempt: number, text: boolean) => boolean; steps: string[] }> = [
    {
      name: "a text", assistant: says,
      steps: ["stored: completed hello", "log: final_message", "read: completed hello", "log is gone", "read: completed hello"],
    },
    {
      name: "tools and no word", assistant: (send) => send("tool_result", { name: "search", resultLabel: "3 found" }),
      steps: [
        "stored: completed The assistant completed the following actions:\n- search: 3 found", "log: final_message",
        "read: completed The assistant completed the following actions:\n- search: 3 found", "log is gone",
        "read: completed The assistant completed the following actions:\n- search: 3 found",
      ],
    },
    {
      name: "a text, then an error", assistant: (send) => { says(send); send("error", { message: "late" }); },
      steps: ["stored: completed hello", "log: final_message", "read: completed hello", "log is gone", "read: completed hello"],
    },
    {
      name: "nothing at all", assistant: () => {},
      steps: ["stored: completed", "log: final_message", "read: completed ", "log is gone", "read: completed"],
    },
    {
      name: "a failure", assistant: () => { throw new Error("broken"); },
      steps: ["stored: error", "log: turn_error", "read: error", "log is gone", "read: error"],
    },
    {
      name: "the database refuses the text", assistant: says, refuses: (_attempt, text) => text,
      steps: ["refused: completed hello", "stored: completed", "log: final_message", "read: completed hello", "log is gone", "read: completed"],
    },
    {
      name: "the database refuses the end twice, and the next read stores it", assistant: says, refuses: (attempt) => attempt <= 2,
      steps: ["refused: completed hello", "refused: completed", "log: final_message", "stored: completed hello", "read: completed hello", "log is gone", "read: completed hello"],
    },
    {
      name: "the same, and the read cannot store the text", assistant: says, refuses: (attempt, text) => text || attempt <= 2,
      steps: ["refused: completed hello", "refused: completed", "log: final_message", "refused: completed hello", "stored: completed", "read: completed hello", "log is gone", "read: completed"],
    },
    {
      name: "the database refuses everything", assistant: says, refuses: () => true,
      steps: ["refused: completed hello", "refused: completed", "log: final_message", "refused: completed hello", "refused: completed", "read: completed hello", "log is gone", "read: running"],
    },
  ];

  it("assistant_send stores the text with the end, and a text that is refused never keeps an answer open", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const found: unknown[] = [];
    for (const { name, assistant, refuses = () => false } of ENDS) {
      const steps: string[] = [];
      const rows: Array<Record<string, unknown>> = [];
      let log: Entry[] = [];
      let attempt = 0;
      mocks.appendAssistantTurn.mockImplementation((input: Record<string, unknown>) => {
        const row = { id: `turn-${rows.length + 1}`, content: null, ...input };
        rows.push(row);
        return row;
      });
      mocks.updateAssistantTurn.mockImplementation((id: string, patch: { status: string; content?: { text: string } }) => {
        attempt += 1;
        const what = [patch.status, patch.content?.text].filter((part) => part !== undefined).join(" ");
        if (refuses(attempt, patch.content !== undefined)) {
          steps.push(`refused: ${what}`);
          throw new Error("refused");
        }
        Object.assign(rows.find((row) => row.id === id) as object, patch);
        steps.push(`stored: ${what}`);
      });
      mocks.xaddRunEvent.mockImplementation(async (_runId: string, event: Record<string, unknown>) => {
        if (event.type !== "user_message") steps.push(`log: ${String(event.type)}`);
        log.unshift({ id: `${log.length + 1}-1`, event });
        return "1-1";
      });
      mocks.readRecentRunEventsReverse.mockImplementation(async () => log);
      mocks.runAssistantTurn.mockImplementation(async (_config: unknown, args: { send: Send }) => assistant(args.send));
      mocks.getAssistantThread.mockReturnValue(null);
      await call("assistant_send", { handle: "cinatra", message: "hi" }, memberFrame);

      mocks.getAssistantThread.mockReturnValue(thread());
      mocks.listAssistantTurns.mockImplementation(() => rows.map((row) => ({ ...row })));
      const read = async () => {
        const out = await call("assistant_thread_get", { threadId: "thread-1" }, memberFrame);
        const { status, text } = (out.turns as Array<{ status: string; text?: string }>)[1];
        steps.push(`read: ${[status, text].filter((part) => part !== undefined).join(" ")}`);
      };
      await read();
      log = [];
      steps.push("log is gone");
      await read();
      found.push({ name, steps });
    }
    expect(found).toEqual(ENDS.map(({ name, steps }) => ({ name, steps })));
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

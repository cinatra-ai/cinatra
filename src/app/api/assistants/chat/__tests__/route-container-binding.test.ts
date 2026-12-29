// POST /api/assistants/chat — the CONTAINER a turn binds its thread to
// (cinatra#2650). The wiring proof: what reaches the store is the SERVER's
// resolution of the container, on BOTH create orderings, and no
// client-controlled field can move it.
//
// A separate file from route.test.ts so that suite stays byte-unchanged.
//
// The container gate itself runs FOR REAL here — `resolveChatContainer` is the
// shipped function, driven through the shipped route, with only its two data
// sources (the actor's audience-filtered registry, the per-instance authority)
// injected. So a refusal below is the real refusal, not a mocked one.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_ASSISTANT_PACKAGE } from "@cinatra-ai/chat/chat-path-codec";
import type { AssistantRegistryEntry } from "@/lib/assistant-registry-reader";

const getAuthSession = vi.fn();
const requireActorContext = vi.fn();
const isPlatformAdmin = vi.fn();
const describeLlmRuntimeUnavailability = vi.fn();
const runChatTurn = vi.fn();
const readChatThreadOwnershipById = vi.fn();
const createAssistantThread = vi.fn();
const getAssistantThread = vi.fn();
const listPausedParticipants = vi.fn((_id: string): string[] => []);
const bindThreadContainerIfUnbound = vi.fn();
const appendAssistantTurn = vi.fn();
const updateAssistantTurn = vi.fn();
const touchAssistantThread = vi.fn();
const xaddRunEvent = vi.fn();
const expireRunStream = vi.fn();
const resolveAssistantHandles = vi.fn();
const resolveAssistantRuntimeConfigByPrincipal = vi.fn();
const runAssistantTurn = vi.fn();
const isSelectedAssistantVisible = vi.fn();
const authorizeInstance = vi.fn();
const readVisibleRegistry = vi.fn();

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
  // The same visible registry the container gate reads below.
  findVisibleAssistantByPackage: async (packageName: string) =>
    ((await readVisibleRegistry()) as AssistantRegistryEntry[]).find(
      (e) => e.packageName === packageName,
    ) ?? null,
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
  isActorTeamMemberForChat: (teamId: string) => teamId === "team-1",
}));
vi.mock("@/lib/assistant-thread-store", async (importOriginal) => ({
  // The REAL reading of whether a stored conversation takes the container.
  classifyThreadContainerBind: (
    (await importOriginal()) as typeof import("@/lib/assistant-thread-store")
  ).classifyThreadContainerBind,
  isMalformedPartialBinding: (
    (await importOriginal()) as typeof import("@/lib/assistant-thread-store")
  ).isMalformedPartialBinding,
  // The stored conversation: who takes part, and who is paused.
  reconstructThreadPayload: (id: string) => ({
    taggedAssistantUserIds: takingPart, pausedParticipants: listPausedParticipants(id),
  }),
  createAssistantThread: (...a: unknown[]) => createAssistantThread(...a),
  getAssistantThread: (id: string) => getAssistantThread(id),
  listPausedParticipants: (id: string) => listPausedParticipants(id),
  bindThreadContainerIfUnbound: (...a: unknown[]) => bindThreadContainerIfUnbound(...a),
  // cinatra#2815 S3: the set-once scope freeze the harness runs beside the
  // bind, for a row this request did not create. Inert here; this suite is
  // about the container binding.
  freezeAssistantThreadAssignmentScopeIfAbsent: () => false,
  appendAssistantTurn: (...a: unknown[]) => appendAssistantTurn(...a),
  updateAssistantTurn: (...a: unknown[]) => updateAssistantTurn(...a),
  touchAssistantThread: (id: string) => touchAssistantThread(id),
}));
// The REAL container gate, with only its two data sources injected.
vi.mock("@/lib/chat-route-resolver", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/chat-route-resolver");
  return {
    ...actual,
    resolveChatContainerForCurrentActor: (assertion: unknown) =>
      actual.resolveChatContainer(assertion as never, {
        readVisibleRegistry: () => readVisibleRegistry(),
        authorizeInstance: (...a: unknown[]) => authorizeInstance(...a),
      }),
  };
});
vi.mock("@cinatra-ai/a2a", () => ({
  xaddRunEvent: (...a: unknown[]) => xaddRunEvent(...a),
  expireRunStream: (...a: unknown[]) => expireRunStream(...a),
}));
vi.mock("@cinatra-ai/agent-ui-protocol/server", () => ({
  subscribeToAgUiEventsWithId: async function* () {
    for (let i = 0; i < 200; i++) {
      const events = xaddRunEvent.mock.calls.map((c) => c[1] as Record<string, unknown>);
      const terminalIdx = events.findIndex(
        (e) => e.type === "RUN_FINISHED" || e.type === "RUN_ERROR",
      );
      if (terminalIdx >= 0) {
        for (let j = 0; j <= terminalIdx; j++) {
          const { channel: _c, ...event } = events[j]!;
          yield { id: `${j + 1}-0`, event };
          void _c;
        }
        return;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error("no terminal event appended");
  },
}));

import { POST } from "../route";

const LOCAL = "@acme/helper-assistant";
const REMOTE = "@cinatra-ai/wordpress-assistant";
let takingPart: string[] = [];
const THREAD_ID = "cc862657-cbad-4aa9-b815-36eb839510da";

function entry(
  over: Partial<AssistantRegistryEntry> & { packageName: string },
): AssistantRegistryEntry {
  return {
    templateId: "t",
    assistantUserId: "au",
    handle: "h",
    displayName: "N",
    origin: "extension",
    aliases: [],
    isBuiltin: false,
    delivery: "host-runtime",
    launch: { kind: "local", targetProvider: null },
    ...over,
  };
}

function chatReq(body: unknown): Request {
  return new Request("https://app.test/api/assistants/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const turn = { threadId: THREAD_ID, messages: [{ role: "user" as const, content: "hi" }] };

beforeEach(() => {
  vi.clearAllMocks();
  takingPart = [];
  listPausedParticipants.mockReturnValue([]);
  getAuthSession.mockResolvedValue({
    user: { id: "user-1" },
    session: { activeOrganizationId: "org-1" },
  });
  requireActorContext.mockResolvedValue({ actorType: "human", userId: "user-1" });
  isPlatformAdmin.mockReturnValue(false);
  describeLlmRuntimeUnavailability.mockResolvedValue(null);
  readChatThreadOwnershipById.mockReturnValue(null);
  getAssistantThread.mockReturnValue(null);
  // What is stored is there for the next reading, as in the real store.
  createAssistantThread.mockImplementation((input: Record<string, unknown>) => {
    getAssistantThread.mockReturnValue({ teamId: null, ...input });
    return input;
  });
  bindThreadContainerIfUnbound.mockImplementation((_id: string, container: Record<string, unknown>) => {
    const row = getAssistantThread(THREAD_ID) as { assistantPackage?: string | null };
    if (row.assistantPackage) return { kind: "already-in-container" };
    getAssistantThread.mockReturnValue({ ...row, ...container });
    return { kind: "bound" };
  });
  appendAssistantTurn.mockImplementation((i: Record<string, unknown>) => ({ id: "turn-1", ...i }));
  xaddRunEvent.mockResolvedValue("1-0");
  expireRunStream.mockResolvedValue(undefined);
  readVisibleRegistry.mockResolvedValue([
    entry({ packageName: DEFAULT_ASSISTANT_PACKAGE, isBuiltin: true }),
    entry({ packageName: LOCAL }),
    entry({ packageName: REMOTE, launch: { kind: "remote", targetProvider: "wordpress" } }),
  ]);
  authorizeInstance.mockResolvedValue(true);
  runChatTurn.mockImplementation(async (args: { send: (e: string, d: unknown) => void }) => {
    args.send("done", {});
  });
  // The assistant of the chat answers a turn that names nobody.
  resolveAssistantHandles.mockImplementation(async (handles: string[]) =>
    new Map(handles.map((h) => [h, `au-${h}`])));
  isSelectedAssistantVisible.mockResolvedValue(true);
  resolveAssistantRuntimeConfigByPrincipal.mockImplementation(async (who: { assistantUserId: string }) => ({
    ok: true,
    runtimeConfig: { answersAs: who.assistantUserId },
  }));
  runAssistantTurn.mockImplementation(async (_c: unknown, args: { send: (e: string, d: unknown) => void }) => {
    args.send("done", {});
  });
});

/** Drain the SSE body so the turn completes before assertions. */
async function run(body: unknown): Promise<Response> {
  const res = await POST(chatReq(body));
  if (res.body) await res.text();
  return res;
}

describe("the container a new thread is bound to", () => {
  it("NO assertion ⇒ the implicit default container is bound AT THE INSERT", async () => {
    await run(turn);
    expect(createAssistantThread).toHaveBeenCalledWith(
      expect.objectContaining({
        id: THREAD_ID,
        ownerUserId: "user-1",
        assistantPackage: DEFAULT_ASSISTANT_PACKAGE,
        instanceId: null,
      }),
    );
  });

  it("an in-audience NON-DEFAULT assertion binds that container at the insert", async () => {
    await run({ ...turn, chatContainer: { assistantPackage: LOCAL } });
    expect(createAssistantThread).toHaveBeenCalledWith(
      expect.objectContaining({ assistantPackage: LOCAL, instanceId: null }),
    );
  });

  it("an AUTHORIZED instance-scoped assertion binds both halves", async () => {
    await run({ ...turn, chatContainer: { assistantPackage: REMOTE, instanceId: "site-1" } });
    expect(authorizeInstance).toHaveBeenCalledWith("wordpress", "site-1");
    expect(createAssistantThread).toHaveBeenCalledWith(
      expect.objectContaining({ assistantPackage: REMOTE, instanceId: "site-1" }),
    );
  });

  // AC#3 — the binding cannot be moved by what the caller writes.
  it("the CANONICAL registry spelling is bound, never the caller's casing", async () => {
    await run({ ...turn, chatContainer: { assistantPackage: "@ACME/HELPER-ASSISTANT" } });
    expect(createAssistantThread).toHaveBeenCalledWith(
      expect.objectContaining({ assistantPackage: LOCAL }),
    );
  });

  it("an OUT-OF-AUDIENCE assertion 404s and persists NOTHING — never silently downgraded to the default", async () => {
    // POST directly (not the draining `run` helper) so the refusal BODY is
    // readable — the shape matters: it is the same 404-hide a forged producer
    // selection gets, disclosing nothing about the container's existence.
    const res = await POST(chatReq({ ...turn, chatContainer: { assistantPackage: "@evil/not-installed" } }));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Assistant not found" });
    expect(createAssistantThread).not.toHaveBeenCalled();
    expect(bindThreadContainerIfUnbound).not.toHaveBeenCalled();
    expect(appendAssistantTurn).not.toHaveBeenCalled();
  });

  it("an UNAUTHORIZED instance 404s and persists nothing", async () => {
    authorizeInstance.mockResolvedValue(false);
    const res = await run({
      ...turn,
      chatContainer: { assistantPackage: REMOTE, instanceId: "someone-elses-site" },
    });
    expect(res.status).toBe(404);
    expect(createAssistantThread).not.toHaveBeenCalled();
  });

  // The container is the thread's HOME; `assistant` is this turn's PRODUCER.
  // A @mention must never re-home the conversation out of the container the
  // client's own URL addresses it at.
  it("the PRODUCER selector never moves the binding — an @mentioned assistant answers the turn, the container stays", async () => {
    resolveAssistantHandles.mockResolvedValue(new Map([["wordpress", "assistant-user-9"]]));
    isSelectedAssistantVisible.mockResolvedValue(true);
    resolveAssistantRuntimeConfigByPrincipal.mockResolvedValue({ ok: true, runtimeConfig: {} });
    runAssistantTurn.mockImplementation(async (_c: unknown, args: { send: (e: string, d: unknown) => void }) => {
      args.send("done", {});
    });

    await run({ ...turn, assistant: "wordpress" });

    expect(runAssistantTurn).toHaveBeenCalled(); // the mention DID drive the turn
    expect(createAssistantThread).toHaveBeenCalledWith(
      expect.objectContaining({ assistantPackage: DEFAULT_ASSISTANT_PACKAGE }),
    );
  });

  it("an unknown `assistant` selector cannot become a container either — it 404s on its own gate", async () => {
    resolveAssistantHandles.mockResolvedValue(new Map());
    const res = await run({ ...turn, assistant: "nope" });
    expect(res.status).toBe(404);
  });
});

describe("the MIRROR-WON ordering (the field's normal one)", () => {
  beforeEach(() => {
    // The client's unawaited save already INSERTed the row, so the turn does not
    // create it — `needsStructuredRow` is false.
    readChatThreadOwnershipById.mockReturnValue({ ownerUserId: "user-1", teamId: null });
    getAssistantThread.mockReturnValue({ id: THREAD_ID, ownerUserId: "user-1" });
  });

  it("binds the resolved container through the set-once primitive instead of the insert", async () => {
    await run({ ...turn, chatContainer: { assistantPackage: LOCAL } });
    expect(createAssistantThread).not.toHaveBeenCalled();
    expect(bindThreadContainerIfUnbound).toHaveBeenCalledWith(
      THREAD_ID,
      { assistantPackage: LOCAL, instanceId: null },
      { userId: "user-1", orgId: "org-1" },
    );
  });

  it("binds BEFORE the turn row is appended — so a first turn that fails afterwards still leaves a bound thread", async () => {
    await run(turn);
    const bindOrder = bindThreadContainerIfUnbound.mock.invocationCallOrder[0]!;
    const appendOrder = appendAssistantTurn.mock.invocationCallOrder[0]!;
    expect(bindOrder).toBeLessThan(appendOrder);
  });

  it("a REFUSED bind does not fail the turn — the row stays exactly as unbound as it is today, where the #2649 backstop still reaches it", async () => {
    bindThreadContainerIfUnbound.mockReturnValue({ kind: "refused-ineligible" });
    const res = await run(turn);
    expect(res.status).toBe(200);
    expect(appendAssistantTurn).toHaveBeenCalled();
  });

  it("an ALREADY-BOUND thread is left in the home it has — a later turn is a producer change, never a re-homing", async () => {
    getAssistantThread.mockReturnValue({
      id: THREAD_ID, ownerUserId: "user-1", orgId: "org-1", assistantPackage: DEFAULT_ASSISTANT_PACKAGE, instanceId: null,
    });
    const res = await run({ ...turn, chatContainer: { assistantPackage: LOCAL } });
    expect(res.status).toBe(200);
    expect(getAssistantThread(THREAD_ID)).toMatchObject({ assistantPackage: DEFAULT_ASSISTANT_PACKAGE });
    // exactly one bind attempt, and no compensating write
    expect(bindThreadContainerIfUnbound).toHaveBeenCalledTimes(1);
  });
});

describe("the create arm does not double-write", () => {
  it("a thread this request CREATES is bound by its INSERT and never touches the set-once primitive", async () => {
    await run({ ...turn, chatContainer: { assistantPackage: LOCAL } });
    expect(createAssistantThread).toHaveBeenCalledTimes(1);
    expect(bindThreadContainerIfUnbound).not.toHaveBeenCalled();
  });

  it("a LOST create race falls through to the set-once bind against the row that won", async () => {
    createAssistantThread.mockImplementation(() => {
      getAssistantThread.mockReturnValue({ id: THREAD_ID, ownerUserId: "user-1" });
      throw new Error("duplicate key value violates unique constraint");
    });
    await run({ ...turn, chatContainer: { assistantPackage: LOCAL } });
    expect(createAssistantThread).toHaveBeenCalledTimes(1);
    expect(bindThreadContainerIfUnbound).toHaveBeenCalledWith(
      THREAD_ID,
      { assistantPackage: LOCAL, instanceId: null },
      { userId: "user-1", orgId: "org-1" },
    );
  });
});

// WHO ANSWERS (cinatra#7877). The container above is the chat's home; a turn
// that names nobody is answered by the assistant that lives there.
describe("the assistant that answers a turn", () => {
  const own = entry({ packageName: LOCAL, assistantUserId: "au-helper", handle: "helper" });
  const SECOND = "@acme/second-assistant";
  const second = entry({ packageName: SECOND, assistantUserId: "au-second", handle: "second" });
  const stored = (over: Record<string, unknown>) =>
    getAssistantThread.mockReturnValue({
      id: THREAD_ID, ownerUserId: "user-1", orgId: "org-1", teamId: null, assistantPackage: null, instanceId: null, ...over,
    });
  const answeredBy = () => (runAssistantTurn.mock.calls[0]?.[0] as { answersAs?: string } | undefined)?.answersAs;

  beforeEach(() => {
    readVisibleRegistry.mockResolvedValue([entry({ packageName: DEFAULT_ASSISTANT_PACKAGE, isBuiltin: true }), own]);
  });

  it("is the one the new chat was opened with, when nobody is named", async () => {
    // red-first-expect: expected undefined to be 'au-helper'
    await run({ ...turn, chatContainer: { assistantPackage: LOCAL } });
    expect(answeredBy()).toBe("au-helper");
    expect(runAssistantTurn).toHaveBeenCalledTimes(1);
    expect(runChatTurn).not.toHaveBeenCalled();
  });

  it("is the STORED one, whatever chat the request names", async () => {
    readVisibleRegistry.mockResolvedValue([entry({ packageName: DEFAULT_ASSISTANT_PACKAGE, isBuiltin: true }), own, second]);
    stored({ assistantPackage: LOCAL });
    for (const chatContainer of [undefined, { assistantPackage: SECOND }, { assistantPackage: DEFAULT_ASSISTANT_PACKAGE }]) {
      runAssistantTurn.mockClear();
      await run({ ...turn, ...(chatContainer ? { chatContainer } : {}) });
      expect(answeredBy(), chatContainer?.assistantPackage).toBe("au-helper");
      expect(runAssistantTurn).toHaveBeenCalledTimes(1);
    }
    expect(runChatTurn).not.toHaveBeenCalled();
  });

  it("is the one the page is going to show, or the turn is refused", async () => {
    readVisibleRegistry.mockResolvedValue([entry({ packageName: DEFAULT_ASSISTANT_PACKAGE, isBuiltin: true }), own, second]);
    // The page asked who answers while the chat had no home: the helper, or Cinatra. Then
    // another turn stored the home, and only now does the request arrive.
    stored({ assistantPackage: SECOND });
    for (const shownAssistant of ["helper", "cinatra"]) {
      const res = await run({ ...turn, chatContainer: { assistantPackage: LOCAL }, shownAssistant });
      // red-first-expect: expected 200 to be 404
      expect(res.status, shownAssistant).toBe(404);
    }
    expect(runAssistantTurn).not.toHaveBeenCalled();
    expect(runChatTurn).not.toHaveBeenCalled();
    expect(createAssistantThread).not.toHaveBeenCalled();
    expect(bindThreadContainerIfUnbound).not.toHaveBeenCalled();
    expect(appendAssistantTurn).not.toHaveBeenCalled();
    expect((await run({ ...turn, shownAssistant: "Second" })).status).toBe(200);
    expect(answeredBy()).toBe("au-second");
    // The other way round: the page shows the helper, and the chat is Cinatra's.
    runAssistantTurn.mockClear();
    stored({ assistantPackage: DEFAULT_ASSISTANT_PACKAGE });
    expect((await run({ ...turn, shownAssistant: "helper" })).status).toBe(404);
    expect((await run({ ...turn, shownAssistant: "cinatra" })).status).toBe(200);
    expect(runChatTurn).toHaveBeenCalledTimes(1);
    expect(runAssistantTurn).not.toHaveBeenCalled();
  });

  it("is nobody when the pause is stored while the turn is being prepared", async () => {
    const pausesDuring = (step: typeof describeLlmRuntimeUnavailability | typeof bindThreadContainerIfUnbound) => {
      listPausedParticipants.mockReturnValue([]);
      const does = step.getMockImplementation() as (...a: unknown[]) => unknown;
      step.mockImplementationOnce((...a: unknown[]) => {
        listPausedParticipants.mockReturnValue(["au-helper"]);
        return does(...a) as never;
      });
    };
    stored({ assistantPackage: LOCAL });
    readChatThreadOwnershipById.mockReturnValue({ ownerUserId: "user-1", teamId: null });
    for (const step of [describeLlmRuntimeUnavailability, bindThreadContainerIfUnbound]) {
      pausesDuring(step);
      expect((await run(turn)).status).toBe(404);
    }
    expect(bindThreadContainerIfUnbound).toHaveBeenCalledTimes(2);
    expect(runAssistantTurn).not.toHaveBeenCalled();
    expect(appendAssistantTurn).not.toHaveBeenCalled();
    // The pause does not hold for a turn that names the assistant.
    pausesDuring(describeLlmRuntimeUnavailability);
    expect((await run({ ...turn, assistant: "helper" })).status).toBe(200);
    expect(answeredBy()).toBe("au-helper");
  });

  describe("where others take part and Cinatra would answer", () => {
    const card = { chatContainer: { assistantPackage: LOCAL }, boundCard: { refs: ["ref-1"], focused: null } };
    it.each<[string, string, string, Record<string, unknown>]>([
      ["a chat of Cinatra", "cinatra", DEFAULT_ASSISTANT_PACKAGE, {}],
      ["a chat of Cinatra, paused as its principal", "au", DEFAULT_ASSISTANT_PACKAGE, {}],
      ["a chat of an outside assistant", "cinatra", REMOTE, {}],
      ["a chat with a waiting card", "cinatra", LOCAL, card],
    ])("is nobody once Cinatra is paused, before the turn and while it is prepared, unless it is named: %s", async (_where, paused, assistantPackage, over) => {
      readVisibleRegistry.mockResolvedValue([
        entry({ packageName: DEFAULT_ASSISTANT_PACKAGE, isBuiltin: true }), own,
        entry({ packageName: REMOTE, assistantUserId: "au-remote", delivery: "webhook" }),
      ]);
      stored({ assistantPackage });
      readChatThreadOwnershipById.mockReturnValue({ ownerUserId: "user-1", teamId: null });
      takingPart = ["au-second"];
      const pausedMeanwhile = () => describeLlmRuntimeUnavailability.mockImplementationOnce(async () => {
        listPausedParticipants.mockReturnValue([paused]);
        return null;
      });
      pausedMeanwhile();
      expect((await run({ ...turn, ...over })).status, "meanwhile").toBe(404);
      expect((await run({ ...turn, ...over })).status, "before").toBe(404);
      expect(runChatTurn).not.toHaveBeenCalled();
      expect(appendAssistantTurn).not.toHaveBeenCalled();
      expect((await run({ ...turn, ...over, assistant: "cinatra" })).status, "named").toBe(200);
      // Another one's pause is not Cinatra's, and alone Cinatra answers.
      listPausedParticipants.mockReturnValue(["au-second"]);
      expect((await run({ ...turn, ...over })).status, "another one").toBe(200);
      listPausedParticipants.mockReturnValue([paused]);
      takingPart = [];
      expect((await run({ ...turn, ...over })).status, "alone").toBe(200);
      expect(runChatTurn).toHaveBeenCalledTimes(3);
    });
  });

  it("is not the named one when this person may not use it any more once the turn is prepared", async () => {
    stored({});
    const named = { ...turn, assistant: "helper" };
    const meanwhile = (change: () => void) => describeLlmRuntimeUnavailability.mockImplementationOnce(async () => (change(), null));
    for (const change of [
      () => isSelectedAssistantVisible.mockResolvedValue(false),
      () => resolveAssistantHandles.mockResolvedValue(new Map()),
      // The name belongs to another assistant by now.
      () => resolveAssistantHandles.mockResolvedValue(new Map([["helper", "au-other"]])),
      () => resolveAssistantRuntimeConfigByPrincipal.mockResolvedValue({ ok: false }),
    ]) {
      isSelectedAssistantVisible.mockResolvedValue(true);
      resolveAssistantHandles.mockResolvedValue(new Map([["helper", "au-helper"]]));
      meanwhile(change);
      expect((await run(named)).status, String(change)).toBe(404);
    }
    expect(runAssistantTurn).not.toHaveBeenCalled();
    expect(appendAssistantTurn).not.toHaveBeenCalled();
  });

  it.each([undefined, "cinatra", "second"])("is nobody when the site that the request names closes to this person while the turn is prepared, when the turn names %s", async (assistant) => {
    stored({ assistantPackage: LOCAL });
    const asks = { ...turn, chatContainer: { assistantPackage: REMOTE, instanceId: "site-1" }, ...(assistant ? { assistant } : {}) };
    readVisibleRegistry.mockResolvedValue([entry({ packageName: DEFAULT_ASSISTANT_PACKAGE, isBuiltin: true }), own, second,
      entry({ packageName: REMOTE, launch: { kind: "remote", targetProvider: "wordpress" } })]);
    // While it stays open, the chat keeps its stored home.
    expect((await run(asks)).status).toBe(200);
    vi.clearAllMocks();
    describeLlmRuntimeUnavailability.mockImplementationOnce(async () => (authorizeInstance.mockResolvedValue(false), null));
    // red-first-expect: expected 200 to be 404
    expect((await run(asks)).status).toBe(404);
    expect(runChatTurn).not.toHaveBeenCalled();
    expect(runAssistantTurn).not.toHaveBeenCalled();
    expect(appendAssistantTurn).not.toHaveBeenCalled();
  });

  it.each([undefined, "cinatra", "helper"])("is nobody in a chat that is stored with a site and no assistant, when the turn names %s", async (assistant) => {
    stored({ instanceId: "site-1" });
    expect((await run({ ...turn, ...(assistant ? { assistant } : {}) })).status).toBe(404);
    expect(runChatTurn).not.toHaveBeenCalled();
    expect(runAssistantTurn).not.toHaveBeenCalled();
  });

  it("is not chosen by what the page shows: a pause still counts", async () => {
    stored({ assistantPackage: LOCAL });
    listPausedParticipants.mockReturnValue(["au-helper"]);
    expect((await run({ ...turn, shownAssistant: "helper" })).status).toBe(404);
    expect(runAssistantTurn).not.toHaveBeenCalled();
  });

  // Two turns give one chat a home at the same moment. The other turn, for the second
  // assistant, stores first.
  describe("when another turn stores the home first", () => {
    const visible = [entry({ packageName: DEFAULT_ASSISTANT_PACKAGE, isBuiltin: true }), own, second];
    const loses = (how: "bind" | "create", kind: string, home = SECOND) => {
      const wins = () => stored({ assistantPackage: home });
      if (how === "bind") {
        stored({});
        readChatThreadOwnershipById.mockReturnValue({ ownerUserId: "user-1", teamId: null });
      } else {
        createAssistantThread.mockImplementation(() => {
          wins();
          throw new Error("duplicate key value violates unique constraint");
        });
      }
      bindThreadContainerIfUnbound.mockImplementation(() => {
        wins();
        return { kind };
      });
    };
    const asks = { ...turn, chatContainer: { assistantPackage: LOCAL } };

    it.each([
      ["bind", "bound-elsewhere", asks],
      ["create", "bound-elsewhere", asks],
      ["bind", "refused-ineligible", asks],
      ["bind", "bound-elsewhere", turn],
    ] as const)("does not start with the assistant that lost (%s, %s)", async (how, kind, body) => {
      readVisibleRegistry.mockResolvedValue(visible);
      loses(how, kind);
      // red-first-expect: expected 200 to be 404
      expect((await run(body)).status).toBe(404);
      expect(runAssistantTurn).not.toHaveBeenCalled();
      expect(runChatTurn).not.toHaveBeenCalled();
      expect(appendAssistantTurn).not.toHaveBeenCalled();
      // Sent again, the message goes to the assistant of the chat.
      expect((await run(body)).status).toBe(200);
      expect(answeredBy()).toBe("au-second");
    });

    it.each(["refused-slug-collision", "raced"])("does not start with the assistant of a home that could not be stored (%s)", async (kind) => {
      readVisibleRegistry.mockResolvedValue(visible);
      stored({});
      readChatThreadOwnershipById.mockReturnValue({ ownerUserId: "user-1", teamId: null });
      bindThreadContainerIfUnbound.mockReturnValue({ kind });
      expect((await run(asks)).status).toBe(404);
      expect(runAssistantTurn).not.toHaveBeenCalled();
      expect(appendAssistantTurn).not.toHaveBeenCalled();
      // The chat stays one of Cinatra, and Cinatra answers in it.
      expect((await run(turn)).status).toBe(200);
      expect(runChatTurn).toHaveBeenCalledTimes(1);
      expect(runAssistantTurn).not.toHaveBeenCalled();
    });

    it("starts when the turn names who answers, or when the same assistant won", async () => {
      readVisibleRegistry.mockResolvedValue(visible);
      loses("bind", "bound-elsewhere");
      expect((await run({ ...asks, assistant: "helper" })).status).toBe(200);
      expect(answeredBy()).toBe("au-helper");
      runAssistantTurn.mockClear();
      loses("bind", "already-in-container", LOCAL);
      expect((await run(asks)).status).toBe(200);
      expect(answeredBy()).toBe("au-helper");
    });

    it("is nobody, also for a named one, when this person may not use the home that won", async () => {
      readVisibleRegistry.mockResolvedValue(visible.slice(0, 2));
      loses("bind", "bound-elsewhere");
      expect((await run({ ...asks, assistant: "helper" })).status).toBe(404);
      expect(runAssistantTurn).not.toHaveBeenCalled();
      expect(appendAssistantTurn).not.toHaveBeenCalled();
    });
  });

  // red-first-pin: stays Cinatra in a stored chat of Cinatra
  it("stays Cinatra in a stored chat of Cinatra, although the request names another chat", async () => {
    stored({ assistantPackage: DEFAULT_ASSISTANT_PACKAGE });
    await run({ ...turn, chatContainer: { assistantPackage: LOCAL } });
    expect(runChatTurn).toHaveBeenCalledTimes(1);
    expect(runAssistantTurn).not.toHaveBeenCalled();
  });

  it("is nobody while the assistant of the chat is paused there, unless the turn names it", async () => {
    stored({ assistantPackage: LOCAL });
    listPausedParticipants.mockReturnValue(["au-helper"]);
    // red-first-expect: expected 200 to be 404
    expect((await run(turn)).status).toBe(404);
    expect(runChatTurn).not.toHaveBeenCalled();
    expect(runAssistantTurn).not.toHaveBeenCalled();
    expect(appendAssistantTurn).not.toHaveBeenCalled();
    expect((await run({ ...turn, assistant: "helper" })).status).toBe(200);
    expect(answeredBy()).toBe("au-helper");
  });

  it.each([["is not paused", []], ["is paused", ["au-helper"]]])("is Cinatra when the assistant of the chat answers through an outside service and %s", async (_when, paused) => {
    readVisibleRegistry.mockResolvedValue([entry({ packageName: DEFAULT_ASSISTANT_PACKAGE, isBuiltin: true }), { ...own, delivery: "webhook" }]);
    stored({ assistantPackage: LOCAL });
    listPausedParticipants.mockReturnValue(paused);
    expect((await run({ ...turn, chatContainer: { assistantPackage: LOCAL } })).status).toBe(200);
    expect(runChatTurn).toHaveBeenCalledTimes(1);
    expect(runAssistantTurn).not.toHaveBeenCalled();
  });

  it.each([["is not paused", []], ["is paused", ["au-helper"]]])("is Cinatra, with the card, when a card waits and the assistant of the chat %s", async (_when, paused) => {
    stored({ assistantPackage: LOCAL });
    listPausedParticipants.mockReturnValue(paused);
    const boundCard = { refs: ["ref-1"], focused: null };
    expect((await run({ ...turn, chatContainer: { assistantPackage: LOCAL }, boundCard })).status).toBe(200);
    expect(runAssistantTurn).not.toHaveBeenCalled();
    expect(runChatTurn).toHaveBeenCalledTimes(1);
    expect(runChatTurn.mock.calls[0]?.[0]).toMatchObject({ boundCard: { candidateRefs: ["ref-1"], focusedRef: null } });
  });

  it("is Cinatra when it is named in the chat of another assistant", async () => {
    resolveAssistantHandles.mockResolvedValue(new Map());
    stored({ assistantPackage: LOCAL });
    const res = await run({ ...turn, assistant: "cinatra" });
    expect(res.status).toBe(200);
    expect(runChatTurn).toHaveBeenCalledTimes(1);
    expect(runAssistantTurn).not.toHaveBeenCalled();
  });

  it("is the named one for that turn, and the chat's own again for the next", async () => {
    stored({ assistantPackage: LOCAL });
    await run({ ...turn, assistant: "second" });
    expect(answeredBy()).toBe("au-second");
    runAssistantTurn.mockClear();
    await run(turn);
    expect(answeredBy()).toBe("au-helper");
  });

  // The page sends the home of the chat with every turn, also when this person
  // cannot use that assistant any more. Cinatra is what the page names for the reply
  // after a form, for an edited message and when it goes on for a silent assistant.
  it.each([
    ["that chat is stored and nobody is named", { assistantPackage: LOCAL }, {}],
    ["that chat is stored and Cinatra is named", { assistantPackage: LOCAL }, { assistant: "cinatra" }],
    ["that chat is stored and another assistant is named", { assistantPackage: LOCAL }, { assistant: "second" }],
    ["the stored chat has no assistant yet", {}, { assistant: "cinatra" }],
    ["the chat belongs to a team", { ownerUserId: null, teamId: "team-1" }, {}],
    ["the chat is new", null, { assistant: "cinatra" }],
  ])("is nobody when the chat asserts an assistant that is not available and %s", async (_when, over, named) => {
    if (over) stored(over);
    if (over && "teamId" in over) readChatThreadOwnershipById.mockReturnValue(over);
    readVisibleRegistry.mockResolvedValue([entry({ packageName: DEFAULT_ASSISTANT_PACKAGE, isBuiltin: true })]);
    const res = await run({ ...turn, chatContainer: { assistantPackage: LOCAL }, ...named });
    expect(res.status).toBe(404);
    expect(runChatTurn).not.toHaveBeenCalled();
    expect(runAssistantTurn).not.toHaveBeenCalled();
    expect(createAssistantThread).not.toHaveBeenCalled();
    expect(appendAssistantTurn).not.toHaveBeenCalled();
  });

  // The assistant is one that this person may use, the site of the chat is not.
  describe("in a stored chat whose site this person may not use any more", () => {
    const site = { assistantPackage: REMOTE, instanceId: "site-1" };
    beforeEach(() => {
      stored(site);
      authorizeInstance.mockResolvedValue(false);
      readVisibleRegistry.mockResolvedValue([
        entry({ packageName: DEFAULT_ASSISTANT_PACKAGE, isBuiltin: true }), own,
        entry({ packageName: REMOTE, assistantUserId: "au-site", handle: "site", launch: { kind: "remote", targetProvider: "wordpress" } }),
      ]);
    });

    const refuses = async (over: Record<string, unknown>) => {
      const res = await run({ ...turn, ...over });
      expect(res.status).toBe(404);
      expect(runChatTurn).not.toHaveBeenCalled();
      expect(runAssistantTurn).not.toHaveBeenCalled();
      expect(appendAssistantTurn).not.toHaveBeenCalled();
    };

    it.each([
      ["no chat", {}],
      ["another chat", { chatContainer: { assistantPackage: LOCAL } }],
    ])("is nobody when the request names %s", (_what, over) => {
      // red-first-expect: expected 200 to be 404
      return refuses(over);
    });

    it.each([
      ["the message names nobody", {}],
      ["the assistant of the chat is named", { assistant: "site" }],
      ["Cinatra is named", { assistant: "cinatra" }],
      ["another assistant is named", { assistant: "helper" }],
    ])("is nobody when the request names that chat and %s", (_what, over) => refuses({ chatContainer: site, ...over }));
  });

  it.each([
    ["a team", { ownerUserId: null, teamId: "team-1" }],
    ["a team, for a member, also when it is stored with that assistant", { ownerUserId: null, teamId: "team-1", assistantPackage: LOCAL }],
    ["another organization", { orgId: "org-2" }],
  ])("is Cinatra in a stored chat of %s, whatever assistant the page names as its home", async (_whose, over) => {
    stored(over);
    if ("teamId" in over) readChatThreadOwnershipById.mockReturnValue(over);
    expect((await run({ ...turn, chatContainer: { assistantPackage: LOCAL } })).status).toBe(200);
    expect(runChatTurn).toHaveBeenCalledTimes(1);
    expect(runAssistantTurn).not.toHaveBeenCalled();
  });

  it("is another assistant that the message names, and the chat keeps its home", async () => {
    stored({ assistantPackage: LOCAL });
    expect((await run({ ...turn, chatContainer: { assistantPackage: DEFAULT_ASSISTANT_PACKAGE }, assistant: "second" })).status).toBe(200);
    expect(answeredBy()).toBe("au-second");
    // red-first-expect: to deeply equal
    expect(bindThreadContainerIfUnbound.mock.calls.map((call) => call[1])).toEqual([{ assistantPackage: LOCAL, instanceId: null }]);
  });

  it("is nobody when the assistant of the chat is not available: the turn is refused", async () => {
    stored({ assistantPackage: LOCAL });
    readVisibleRegistry.mockResolvedValue([entry({ packageName: DEFAULT_ASSISTANT_PACKAGE, isBuiltin: true })]);
    const res = await run(turn);
    expect(res.status).toBe(404);
    expect(runChatTurn).not.toHaveBeenCalled();
    expect(runAssistantTurn).not.toHaveBeenCalled();
    expect(appendAssistantTurn).not.toHaveBeenCalled();
  });
});

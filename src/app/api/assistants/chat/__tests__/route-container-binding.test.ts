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
const bindThreadContainerIfUnbound = vi.fn();
const claimAnswer = vi.fn();
const endAnswer = vi.fn();
const touchAssistantThread = vi.fn();
const xaddRunEvent = vi.fn();
const expireRunStream = vi.fn();
const resolveAssistantHandles = vi.fn();
const resolveAssistantRuntimeConfigByPrincipal = vi.fn();
const runAssistantTurn = vi.fn();
const isSelectedAssistantVisible = vi.fn();
const authorizeInstance = vi.fn();
const readVisibleRegistry = vi.fn();

/** Who is paused in the chat. */
let paused: string[] = [];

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
  // The same visible registry that the home of a chat is looked up in below.
  findVisibleAssistantByPackage: async (packageName: string) =>
    ((await readVisibleRegistry()) as AssistantRegistryEntry[]).find((e) => e.packageName === packageName) ?? null,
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
  isActorTeamMemberForChat: () => false,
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
  listPausedParticipants: () => paused,
  createAssistantThread: (...a: unknown[]) => createAssistantThread(...a),
  getAssistantThread: (id: string) => getAssistantThread(id),
  bindThreadContainerIfUnbound: (...a: unknown[]) => bindThreadContainerIfUnbound(...a),
  // cinatra#2815 S3: the set-once scope freeze the harness runs beside the
  // bind, for a row this request did not create. Inert here; this suite is
  // about the container binding.
  freezeAssistantThreadAssignmentScopeIfAbsent: () => false,
  // The route wrote the row of an answer with this before the claim. Now nobody calls it.
  appendAssistantTurn: () => ({ id: "turn-1" }),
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
  getAuthSession.mockResolvedValue({
    user: { id: "user-1" },
    session: { activeOrganizationId: "org-1" },
  });
  requireActorContext.mockResolvedValue({ actorType: "human", userId: "user-1" });
  isPlatformAdmin.mockReturnValue(false);
  describeLlmRuntimeUnavailability.mockResolvedValue(null);
  readChatThreadOwnershipById.mockReturnValue(null);
  getAssistantThread.mockReturnValue(null);
  createAssistantThread.mockImplementation((input: Record<string, unknown>) => input);
  bindThreadContainerIfUnbound.mockReturnValue({ kind: "bound" });
  claimAnswer.mockResolvedValue({ kind: "started", runId: "run-1", turnId: "turn-1" });
  endAnswer.mockResolvedValue(true);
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
  paused = [];
  // The assistant of the chat answers a turn that names nobody.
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
    expect(claimAnswer).not.toHaveBeenCalled();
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

  it("binds BEFORE the answer is claimed — so a first turn that fails afterwards still leaves a bound thread", async () => {
    await run(turn);
    const bindOrder = bindThreadContainerIfUnbound.mock.invocationCallOrder[0]!;
    const claimOrder = claimAnswer.mock.invocationCallOrder[0]!;
    expect(bindOrder).toBeLessThan(claimOrder);
  });

  it("a REFUSED bind does not fail the turn — the row stays exactly as unbound as it is today, where the #2649 backstop still reaches it", async () => {
    bindThreadContainerIfUnbound.mockReturnValue({ kind: "refused-ineligible" });
    const res = await run(turn);
    expect(res.status).toBe(200);
    expect(claimAnswer).toHaveBeenCalled();
    expect(endAnswer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: "completed" }));
  });

  it("an ALREADY-BOUND thread is left in the home it has — a later turn is a producer change, never a re-homing", async () => {
    bindThreadContainerIfUnbound.mockReturnValue({
      kind: "bound-elsewhere",
      container: { assistantPackage: REMOTE, instanceId: null },
    });
    const res = await run({ ...turn, assistant: "cinatra", chatContainer: { assistantPackage: LOCAL } });
    expect(res.status).toBe(200);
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
      throw new Error("duplicate key value violates unique constraint");
    });
    getAssistantThread.mockReturnValue({ id: THREAD_ID, ownerUserId: "user-1" });
    await run({ ...turn, chatContainer: { assistantPackage: LOCAL } });
    expect(bindThreadContainerIfUnbound).toHaveBeenCalledWith(
      THREAD_ID,
      { assistantPackage: LOCAL, instanceId: null },
      { userId: "user-1", orgId: "org-1" },
    );
  });
});

// WHO ANSWERS (cinatra#7877). The container above is the home of the chat; a turn
// that names nobody is answered by the assistant that lives there.
describe("the assistant that answers a turn", () => {
  const OTHER = "@acme/other-assistant";
  const builtin = entry({ packageName: DEFAULT_ASSISTANT_PACKAGE, isBuiltin: true });
  const own = entry({ packageName: LOCAL, assistantUserId: "au-own", handle: "helper" });
  const other = entry({ packageName: OTHER, assistantUserId: "au-other", handle: "other" });
  const stored = (over: Record<string, unknown>) =>
    getAssistantThread.mockReturnValue({
      id: THREAD_ID, ownerUserId: "user-1", orgId: "org-1", teamId: null, assistantPackage: null, instanceId: null, ...over,
    });
  /** Everybody who answered. */
  const answered = () => [
    ...runChatTurn.mock.calls.map(() => "cinatra"),
    ...runAssistantTurn.mock.calls.map((call) => (call[0] as { answersAs: string }).answersAs),
  ];

  beforeEach(() => {
    readVisibleRegistry.mockResolvedValue([builtin, own, other]);
  });

  it("is the one a new chat was opened with, when nobody is named", async () => {
    // red-first-expect: to deeply equal
    await run({ ...turn, chatContainer: { assistantPackage: LOCAL } });
    expect(answered()).toEqual(["au-own"]);
  });

  it.each([["another assistant", { chatContainer: { assistantPackage: OTHER } }], ["Cinatra", { chatContainer: { assistantPackage: DEFAULT_ASSISTANT_PACKAGE } }], ["one that does not exist", { chatContainer: { assistantPackage: "@acme/forged" } }], ["nothing", {}]])(
    "is the stored one when the request says that it is in the chat of %s", async (_whose, place) => {
      // red-first-expect: to deeply equal
      stored({ assistantPackage: LOCAL });
      const res = await run({ ...turn, ...place });
      expect([res.status, answered()]).toEqual([200, ["au-own"]]);
    });

  it("stays Cinatra in a stored chat of Cinatra, although the request names another chat", async () => {
    // red-first-pin: stays Cinatra in a stored chat of Cinatra
    stored({ assistantPackage: DEFAULT_ASSISTANT_PACKAGE });
    await run({ ...turn, chatContainer: { assistantPackage: LOCAL } });
    expect(answered()).toEqual(["cinatra"]);
  });

  it("is Cinatra when it is named, also when the assistant of the chat is gone", async () => {
    // red-first-expect: to deeply equal
    resolveAssistantHandles.mockResolvedValue(new Map());
    stored({ assistantPackage: LOCAL });
    readVisibleRegistry.mockResolvedValue([builtin]);
    const res = await run({ ...turn, assistant: "cinatra", chatContainer: { assistantPackage: LOCAL } });
    expect([res.status, answered()]).toEqual([200, ["cinatra"]]);
  });

  it("is the named one for that turn, and the one of the chat again for the next", async () => {
    // red-first-expect: to deeply equal
    stored({ assistantPackage: LOCAL });
    resolveAssistantHandles.mockResolvedValue(new Map([["other", "au-other"]]));
    isSelectedAssistantVisible.mockResolvedValue(true);
    await run({ ...turn, assistant: "other" });
    await run(turn);
    expect(answered()).toEqual(["au-other", "au-own"]);
  });

  it.each([["is gone", () => readVisibleRegistry.mockResolvedValue([builtin])], ["is paused in the chat", () => { paused = ["au-own"]; }]])(
    "is nobody when the assistant of the chat %s: the turn is refused and nothing is stored", async (_why, away) => {
      // red-first-expect: to deeply equal
      stored({ assistantPackage: LOCAL });
      away();
      const res = await run(turn);
      expect([res.status, answered()]).toEqual([404, []]);
      expect(claimAnswer).not.toHaveBeenCalled();
    });

  it.each([["nobody", {}, 404, []], ["Cinatra", { assistant: "cinatra" }, 200, ["cinatra"]]])(
    "when another request gives the chat another home first, and the turn names %s", async (_whom, name, status, expected) => {
      // red-first-expect: to deeply equal
      stored({});
      bindThreadContainerIfUnbound.mockReturnValue({ kind: "bound-elsewhere", container: { assistantPackage: OTHER, instanceId: null } });
      const res = await run({ ...turn, ...name, chatContainer: { assistantPackage: LOCAL } });
      expect([res.status, answered(), claimAnswer.mock.calls.length]).toEqual([status, expected, expected.length]);
    });

  it("is nobody when the assistant of the chat is paused while the turn is prepared", async () => {
    // red-first-expect: to deeply equal
    stored({ assistantPackage: LOCAL });
    resolveAssistantRuntimeConfigByPrincipal.mockImplementation(async () => {
      paused = ["au-own"];
      return { ok: true, runtimeConfig: { answersAs: "au-own" } };
    });
    const res = await run(turn);
    expect([res.status, answered(), claimAnswer.mock.calls.length]).toEqual([404, [], 0]);
  });

  it("is Cinatra in the chat of an assistant that answers through an outside service, also while that one is paused", async () => {
    // red-first-pin: is Cinatra in the chat of an assistant that answers through an outside service
    stored({ assistantPackage: LOCAL });
    readVisibleRegistry.mockResolvedValue([builtin, { ...own, delivery: "webhook" }]);
    await run(turn);
    paused = ["au-own"];
    await run(turn);
    expect(answered()).toEqual(["cinatra", "cinatra"]);
  });

  it("gets the waiting card that a typed answer is for, once", async () => {
    // red-first-expect: to deeply equal
    stored({ assistantPackage: LOCAL });
    await run({ ...turn, boundCard: { refs: ["card-1"], focused: "card-1" } });
    expect(answered()).toEqual(["au-own"]);
    expect(runAssistantTurn.mock.calls[0]?.[1]).toMatchObject({ boundCard: { candidateRefs: ["card-1"], focusedRef: "card-1" } });
  });
});

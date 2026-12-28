// cinatra#7965: one turn of the signed-in chat, from data alone. The real runtime, the
// real rights and a real database are in `chat-turn-7965.integration.test.ts`; here is
// what the choice of the assistant hands to the runtime.
import { AsyncLocalStorage } from "node:async_hooks";
import { beforeEach, expect, it, vi } from "vitest";

import { getActorContext } from "@cinatra-ai/llm/actor-context";

const fakes = vi.hoisted(() => ({
  runChatTurn: vi.fn(async () => {}),
  runAssistantTurn: vi.fn(async () => {}),
  resolveAssistantHandles: vi.fn(async () => new Map([["writer", "a-1"]])),
  isSelectedAssistantVisible: vi.fn(async () => true),
  resolveConfig: vi.fn(async (): Promise<unknown> => ({ ok: true, runtimeConfig: { persona: "Writer" } })),
}));
vi.mock("next/headers", () => {
  const none = async () => { throw new Error("there is no request"); };
  return { headers: none, cookies: none };
});
vi.mock("@/app/api/chat/runner", () => ({ runChatTurn: fakes.runChatTurn }));
vi.mock("@/lib/assistant-runtime/runtime", () => ({ runAssistantTurn: fakes.runAssistantTurn }));
vi.mock("@/lib/better-auth-db", () => ({ resolveAssistantHandles: fakes.resolveAssistantHandles }));
vi.mock("@/lib/assistant-runtime/resolve-runtime-config", () => ({
  resolveAssistantRuntimeConfigByPrincipal: fakes.resolveConfig,
}));
vi.mock("@/lib/assistant-selector-audience", () => ({
  isSelectedAssistantVisible: fakes.isSelectedAssistantVisible,
  sessionSelectorCaller: (userId: string, orgId: string | null, platformRole: string) => ({ userId, orgId, platformRole }),
}));

// Loaded here, so a missing module is a failed test and not a file that does not load.
const { prepareChatTurn } = (await import("@/lib/assistant-runtime/chat-turn")
  .catch(() => ({}))) as typeof import("@/lib/assistant-runtime/chat-turn");

const { keepStartOfServer } = (await import("@/lib/outside-requests")
  .catch(() => ({}))) as typeof import("@/lib/outside-requests");

const person = {
  actorContext: { principalId: "u-1" } as never, userId: "u-1", platformRole: "member" as const, sessionOrgId: "org-1",
};
const messages = [{ role: "user" as const, content: "Hi" }];
const boundCard = { ref: "card-1" } as never;
const ofPerson = { ...person, messages, sessionId: "t-1" };

async function prepared(assistant?: string) {
  expect(prepareChatTurn, "a turn can be built without the endpoint").toBeTypeOf("function");
  return prepareChatTurn({ person, threadId: "t-1", messages, assistant, boundCard });
}
async function run(turn: Awaited<ReturnType<typeof prepared>>) {
  if (!turn.ok) throw new Error("the turn was refused");
  const own = { send: vi.fn(), stopSignal: new AbortController().signal, turnIdentity: { turnId: "turn-1", runId: "run-1" }, beforeTool: (async () => () => {}) as never };
  await turn.runProducer(own.send, own.stopSignal, own.turnIdentity, own.beforeTool);
  return own;
}

beforeEach(() => vi.clearAllMocks());

it("hands the person, the conversation, the bound card and the run to @cinatra", async () => {
  const turn = await prepared();
  expect(turn).toMatchObject({ ok: true, producerAssistantUserId: null });
  const own = await run(turn);
  expect(fakes.runChatTurn).toHaveBeenCalledExactlyOnceWith({ ...ofPerson, ...own, boundCard });
  expect(fakes.runAssistantTurn).not.toHaveBeenCalled();
});

it("hands the same to a chosen assistant with its own settings, and no bound card", async () => {
  const turn = await prepared(" Writer ");
  expect(turn).toMatchObject({ ok: true, producerAssistantUserId: "a-1" });
  const own = await run(turn);
  expect(fakes.runAssistantTurn).toHaveBeenCalledExactlyOnceWith({ persona: "Writer" }, { ...ofPerson, ...own });
  expect(fakes.runChatTurn).not.toHaveBeenCalled();
  expect(fakes.isSelectedAssistantVisible).toHaveBeenCalledWith("a-1", { userId: "u-1", orgId: "org-1", platformRole: "member" });
});

it.each([
  ["does not exist", "hidden", () => fakes.resolveAssistantHandles.mockResolvedValueOnce(new Map())],
  ["this person does not have", "hidden", () => fakes.isSelectedAssistantVisible.mockResolvedValueOnce(false)],
  ["has no usable settings", "broken", () => fakes.resolveConfig.mockResolvedValueOnce({ ok: false })],
  ["has settings that could not be read", "unread", () => fakes.resolveConfig.mockResolvedValueOnce({ ok: false, unread: true })],
])("refuses an assistant that %s, and never answers as @cinatra", async (_what, why, given) => {
  given();
  expect(await prepared("writer")).toEqual({ ok: false, why });
  expect(fakes.runChatTurn).not.toHaveBeenCalled();
  expect(fakes.runAssistantTurn).not.toHaveBeenCalled();
});

it.each([["the turn of a page", false], ["a turn that the server builds", true]])(
  "leaves the request and takes the frame of the person only when there is no session: %s",
  async (_which, withoutSession) => {
    expect(prepareChatTurn, "a turn can be built without the endpoint").toBeTypeOf("function");
    keepStartOfServer?.();
    const request = new AsyncLocalStorage<string>();
    const found: unknown[] = [];
    const look = () => void found.push([request.getStore(), getActorContext()]);
    fakes.resolveAssistantHandles.mockImplementationOnce(async () => {
      look();
      return new Map([["writer", "a-1"]]);
    });
    fakes.runChatTurn.mockImplementationOnce(async () => look());
    fakes.runAssistantTurn.mockImplementationOnce(async () => look());
    for (const assistant of [undefined, "writer"]) {
      await request.run("of another person", async () =>
        run(await prepareChatTurn({ person, threadId: "t-1", messages, assistant, boundCard: null, withoutSession })));
    }
    const [turn, choice] = withoutSession
      ? [[undefined, person.actorContext], [undefined, undefined]]
      : [["of another person", undefined], ["of another person", undefined]];
    expect(found).toEqual([turn, choice, turn]);
  },
);

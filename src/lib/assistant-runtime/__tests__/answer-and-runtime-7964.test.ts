// cinatra#7964: the run of an answer together with the real assistant runtime. Only the
// provider is a stand-in, so this sees what the runtime does with the signal of the run.
import { beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({ claimAnswer: vi.fn(), checkAnswer: vi.fn(), endAnswer: vi.fn() }));
vi.mock("@/lib/assistant-answer-store", async (importOriginal) => ({
  within: (await importOriginal<typeof import("@/lib/assistant-answer-store")>()).within,
  ANSWER_LEASE_MS: 20_000, ANSWER_RENEW_MS: 3_000, CONVERSATION_SLOT: "conversation", ...store,
}));
const log = vi.hoisted(() => ({ xaddRunEvent: vi.fn(), expireRunStream: vi.fn() }));
vi.mock("@cinatra-ai/a2a", () => log);

vi.mock("@/lib/llm-provider-surfaces", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/llm-provider-surfaces")>()),
  declaredSkillDeliveryTransport: () => ({ kind: "declared", transport: "hosted_shell" }),
}));
vi.mock("@/lib/register-host-connector-services", () => ({}));
vi.mock("@/app/api/chat/chat-user-context", () => ({ buildChatUserContextSections: async () => [] }));
vi.mock("@/app/api/chat/extension-confirmation", () => ({ buildExtensionImplementationConfirmationPolicy: () => "" }));
vi.mock("@cinatra-ai/skills/mcp-client", () => ({
  createDeterministicSkillsClient: () => ({ installed: { get: async () => ({ body: "SYSTEM" }) } }),
}));
vi.mock("@cinatra-ai/skills", () => ({
  ensureInstalledSkillsRegistered: async () => {},
  resolveInstalledSkillSourcePath: async () => null,
  retireSupersededChatSkillsOnce: async () => {},
}));
vi.mock("@/lib/wizard-staging-store", () => ({ getAllStagedByType: () => [] }));
vi.mock("@/lib/wizard-manifest-registry", () => ({ getAllManifests: async () => [] }));
vi.mock("@/lib/chat-mcp-actor-token", () => ({ issueChatMcpActorToken: vi.fn() }));
vi.mock("@/lib/instance-identity-store", () => ({ readInstanceIdentity: () => null }));
vi.mock("@/lib/artifacts/attachment-resolver-ports", () => ({ buildAttachmentResolverPorts: () => ({}) }));
// The list of connections loads the sign-in when it is asked for: that takes seconds here, and the run looks each second.
vi.mock("@/lib/connector-inventory.server", () => ({ DEFAULT_CONNECTOR_INVENTORY_DEPS: {}, buildConnectorInventory: async () => ({ connectors: [] }) }));

/** What happens while the skills get ready: the last step before the model that can take long. */
let getsReady: () => Promise<void> = async () => {};
/** What the provider does with a question. */
let provider: (input: {
  signal?: AbortSignal;
  onStepStart: (step: number) => void;
  onStepEnd: (step: number) => void;
  onTextDelta: (text: string) => void;
  onToolCall: (call: unknown) => void;
  onToolResult: (result: unknown) => void;
}) => Promise<void> = async () => {};
vi.mock("@cinatra-ai/llm", () => {
  const adapter = async () => ({ provider: "openai", defaultModel: "gpt-4o" });
  return {
    hasConfiguredLlmRuntime: async () => true,
    checkPublicMcpReachability: async () => ({ status: "reachable", url: "https://mcp.example.test/api/mcp" }),
    resolveDefaultAdapter: adapter,
    resolveBoundDefaultAdapter: adapter,
    BoundDefaultProviderUnavailableError: class extends Error {},
    selectSkillDeliveryAdapter: () => ({
      provider: "openai",
      deliver: async () => {
        await getsReady();
        return { tools: [{ type: "function", name: "shell" }], systemContext: "", exposure: [] };
      },
    }),
    resolveChatExternalMcpTools: async () => [],
    buildLlmMcpServerToolForChat: async () => ({ type: "mcp", name: "cinatra", serverLabel: "cinatra" }),
    stream: (input: Parameters<typeof provider>[0]) => provider(input),
  };
});

import { buildCinatraAssistantRuntimeConfig } from "../cinatra-assistant-config";
import { runAssistantTurn } from "../runtime";

// Loaded here, so a missing module is a failed test and not a file that does not load.
const { startAnswer } = (await import("@/lib/assistant-runtime/answer-run")
  .catch(() => ({}))) as typeof import("@/lib/assistant-runtime/answer-run");

async function ask() {
  expect(startAnswer, "the run of an answer exists").toBeTypeOf("function");
  const answer = await startAnswer({
    threadId: "t-1", checked: { ownerUserId: "u-1", teamId: null }, askedBy: "u-1", assistantUserId: null, messageId: "m-2", promptMessageId: "m-1",
    produce: (send, stopSignal, turnIdentity, beforeTool, beforeModel) =>
      runAssistantTurn(buildCinatraAssistantRuntimeConfig(), {
        messages: [{ role: "user", content: "Start the agent" }],
        actorContext: { actorType: "user", userId: "u-1" } as never,
        userId: "u-1", platformRole: "member", sessionOrgId: null, send, stopSignal, turnIdentity, beforeTool, beforeModel,
      }),
  });
  if (answer.kind !== "started") throw new Error(`expected a new answer, got ${answer.kind}`);
  return answer;
}

beforeEach(() => {
  vi.resetAllMocks();
  getsReady = async () => {};
  store.claimAnswer.mockResolvedValue({ kind: "started", runId: "r-1", turnId: "turn-1" });
  store.checkAnswer.mockResolvedValue("go-on");
  store.endAnswer.mockImplementation(async ({ reason }: { reason: string }) => reason);
  log.xaddRunEvent.mockResolvedValue("1-0");
  log.expireRunStream.mockResolvedValue(undefined);
});

describe("an answer of the real runtime asks for its place", () => {
  it("once, when all is ready, and directly before its model", async () => {
    const steps: string[] = [];
    getsReady = async () => { steps.push("ready"); };
    store.checkAnswer.mockImplementation(async () => { steps.push("look"); return "go-on"; });
    provider = async (input) => { steps.push("model"); input.onTextDelta("The answer."); };
    await (await ask()).ended;
    expect(steps).toEqual(["ready", "look", "model"]);
    expect(store.checkAnswer.mock.calls).toEqual([["r-1", { renew: true, left: false }]]);
    expect(store.endAnswer.mock.calls.map(([end]) => [end.reason, end.content.content])).toEqual([["done", "The answer."]]);
  });

  it.each(["ended", "stop"])("and asks no model when it lost it while it got ready: %s", async (order) => {
    getsReady = async () => { store.checkAnswer.mockResolvedValue(order); };
    provider = vi.fn(async () => {});
    await (await ask()).ended;
    expect(provider).not.toHaveBeenCalled();
    expect(log.xaddRunEvent.mock.calls.map(([, event]) => event.type)).toEqual(["RUN_STARTED", "RUN_ERROR"]);
    expect(store.endAnswer.mock.calls).toEqual([[{ runId: "r-1", reason: "error", content: null }]]);
  });

  it("again after a broken connection, and then asks its model", async () => {
    store.checkAnswer.mockRejectedValueOnce(new Error("database away"));
    provider = async (input) => { input.onTextDelta("The answer."); };
    await (await ask()).ended;
    expect(store.endAnswer.mock.calls.map(([end]) => [end.reason, end.content.content])).toEqual([["done", "The answer."]]);
  });
});

describe("an answer of the real runtime that its page does not read to the end", () => {
  it.each(["that listens to the signal", "that does not listen"])("is given to its end by a provider %s, with its agent, when only the reading broke", async (kind) => {
    let readingBroke = (): void => {};
    const until = new Promise<void>((resolve) => { readingBroke = resolve; });
    let speaks = (): void => {};
    const spoke = new Promise<void>((resolve) => { speaks = resolve; });
    provider = async (input) => {
      const on = () => { if (kind === "that listens to the signal") input.signal?.throwIfAborted(); };
      input.onStepStart(1);
      input.onTextDelta("I start the agent.");
      speaks();
      await until;
      on();
      input.onToolCall({ id: "c-1", name: "agent_run", arguments: {} });
      input.onToolResult({ id: "c-1", name: "agent_run", result: JSON.stringify({ runId: "agent-run-1" }) });
      input.onStepEnd(1);
      on();
      input.onStepStart(2);
      input.onTextDelta(" It runs.");
      input.onStepEnd(2);
    };
    const answer = await ask();
    await spoke;
    answer.leave();
    readingBroke();
    await answer.ended;
    expect(store.endAnswer).toHaveBeenCalledExactlyOnceWith({
      runId: "r-1", reason: "done", left: true, content: expect.objectContaining({ content: "I start the agent. It runs." }),
    });
    expect(JSON.stringify(store.endAnswer.mock.calls[0]![0].content)).toContain("agent-run-1");
  });

  it("asks a provider that does not listen for no further step after its page went away", async () => {
    const steps: number[] = [];
    let release = (): void => {};
    const until = new Promise<void>((resolve) => { release = resolve; });
    let over: Promise<void> = Promise.resolve();
    provider = (input) => (over = (async () => {
      input.onStepStart(1);
      input.onTextDelta("Half an answer.");
      steps.push(1);
      await until;
      input.onStepEnd(1);
      input.onStepStart(2);
      steps.push(2);
    })());
    const answer = await ask();
    await vi.waitFor(() => expect(steps).toEqual([1]));
    store.checkAnswer.mockImplementation(async (_run, { gone }) => (gone ? "stop" : "go-on"));
    answer.pageGone();
    await answer.ended;
    release();
    await over.catch(() => {});
    expect(steps).toEqual([1]);
    expect(store.endAnswer).toHaveBeenCalledExactlyOnceWith({
      runId: "r-1", reason: "error", gone: true, content: { format: "assistant-turn-v1", role: "assistant", content: "Half an answer.", parts: [{ type: "text", text: "Half an answer." }] },
    });
  });
});

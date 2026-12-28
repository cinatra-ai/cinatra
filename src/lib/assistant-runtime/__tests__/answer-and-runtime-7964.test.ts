// cinatra#7964: the run of an answer together with the real assistant runtime. Only the
// provider is a stand-in, so this sees what the runtime does with the signal of the run.
import { beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({ claimAnswer: vi.fn(), checkAnswer: vi.fn(), endAnswer: vi.fn() }));
vi.mock("@/lib/assistant-answer-store", () => ({ ANSWER_RENEW_MS: 3_000, CONVERSATION_SLOT: "conversation", ...store }));
vi.mock("@cinatra-ai/a2a", () => ({ xaddRunEvent: vi.fn(async () => "1-0"), expireRunStream: vi.fn(async () => {}) }));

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

/** What the provider does with a question. */
let provider: (input: {
  messages: Array<{ role: string; content: string }>;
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
      deliver: async () => ({ tools: [{ type: "function", name: "shell" }], systemContext: "", exposure: [] }),
    }),
    resolveChatExternalMcpTools: async () => [],
    buildLlmMcpServerToolForChat: async () => ({ type: "mcp", name: "cinatra", serverLabel: "cinatra" }),
    stream: (input: Parameters<typeof provider>[0]) => provider(input),
  };
});

import { buildCinatraAssistantRuntimeConfig } from "../cinatra-assistant-config";
import { runAssistantTurn } from "../runtime";

// Loaded here, so a missing module is a failed test and not a file that does not load.
const { readAnswer, startAnswer } = (await import("@/lib/assistant-runtime/answer-run")
  .catch(() => ({}))) as typeof import("@/lib/assistant-runtime/answer-run");

async function ask(messages: Array<{ role: "user" | "assistant"; content: string }> = [{ role: "user", content: "Start the agent" }]) {
  expect(startAnswer, "the run of an answer exists").toBeTypeOf("function");
  const answer = await startAnswer({
    threadId: "t-1", assistantUserId: null, messageId: "m-2", promptMessageId: "m-1", several: false,
    produce: (send, stopSignal, turnIdentity, beforeTool) =>
      runAssistantTurn(buildCinatraAssistantRuntimeConfig(), {
        messages,
        actorContext: { actorType: "user", userId: "u-1" } as never,
        userId: "u-1", platformRole: "member", sessionOrgId: null, send, stopSignal, turnIdentity, beforeTool,
      }),
  });
  if (answer.kind !== "started") throw new Error(`expected a new answer, got ${answer.kind}`);
  return { ...answer, pageGoes: readAnswer(answer.runId) };
}

describe("an answer of the real runtime whose page goes away", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    store.claimAnswer.mockResolvedValue({ kind: "started", runId: "r-1", turnId: "turn-1" });
    store.checkAnswer.mockResolvedValue("go-on");
    store.endAnswer.mockResolvedValue(true);
  });

  it.each(["that listens to the signal", "that does not listen"])("is given to its end by a provider %s, with its agent", async (kind) => {
    let pageHasGone = (): void => {};
    const until = new Promise<void>((resolve) => { pageHasGone = resolve; });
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
    answer.pageGoes();
    pageHasGone();
    await answer.ended;
    expect(store.endAnswer).toHaveBeenCalledExactlyOnceWith({
      runId: "r-1", reason: "done", left: true, content: expect.objectContaining({ content: "I start the agent. It runs." }),
    });
    expect(JSON.stringify(store.endAnswer.mock.calls[0]![0].content)).toContain("agent-run-1");
  });

  it("is asked for without the earlier answers that have no word", async () => {
    let asked: string[] = [];
    provider = async (input) => { asked = input.messages.map((message) => `${message.role}: ${message.content}`); };
    const { ended } = await ask([
      { role: "user", content: "Save it" },
      { role: "assistant", content: "" },
      { role: "user", content: "Is it saved?" },
      { role: "assistant", content: "Yes." },
      { role: "user", content: "Good" },
    ]);
    await ended;
    expect(asked).toEqual(["user: Save it", "user: Is it saved?", "assistant: Yes.", "user: Good"]);
  });

  it("asks a provider that does not listen for no further step after the answer has to end", async () => {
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
    store.checkAnswer.mockResolvedValue("stop");
    await answer.ended;
    release();
    await over.catch(() => {});
    expect(steps).toEqual([1]);
    expect(store.endAnswer).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ runId: "r-1", reason: "stopped", content: expect.objectContaining({ content: "Half an answer." }) }),
    );
  });
});

// cinatra#7964: the run of an answer together with the real assistant runtime. Only the
// provider is a stand-in, so this sees what the runtime does with the signal of the run.
import { beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({ claimAnswer: vi.fn(), renewAnswer: vi.fn(), endAnswer: vi.fn() }));
vi.mock("@/lib/assistant-answer-store", () => ({ ANSWER_RENEW_MS: 3_000, ...store }));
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
// The list of connections loads the sign-in when it is asked for: that takes seconds here.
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
import { startAnswer } from "../answer-run";
import { runAssistantTurn } from "../runtime";

type Provider = typeof provider;

/** Plays an answer of the real runtime. `page` says when its page goes away. Gives each step in its order. */
async function play({ page, says }: { page: "stays" | "goes while the model is asked for" | "goes while the model speaks"; says: Provider }): Promise<string[]> {
  const steps: string[] = [];
  let leaves = (): void => {};
  let over: Promise<void> = Promise.resolve();
  getsReady = async () => { steps.push("ready"); };
  store.claimAnswer.mockResolvedValue({ kind: "started", runId: "r-1", turnId: "turn-1" });
  store.renewAnswer.mockImplementation(async (_run: string, { left }: { left: boolean }) => {
    steps.push(left ? "gives up its place" : "asks");
    if (page === "goes while the model is asked for" && !left) leaves();
    return true;
  });
  store.endAnswer.mockImplementation(async ({ status, content }: { status: string; content?: { content: string } }) =>
    steps.push(`row ${status}: ${content?.content}`) > 0);
  log.xaddRunEvent.mockResolvedValue("1-0");
  log.expireRunStream.mockResolvedValue(undefined);
  provider = (input) => (over = (async () => {
    steps.push("model");
    await says({ ...input, onStepStart: (step) => { input.onStepStart(step); steps.push(`step ${step}`); },
      onTextDelta: (text) => { input.onTextDelta(text); if (page === "goes while the model speaks") leaves(); } });
  })());
  const answer = await startAnswer({
    threadId: "t-1", checked: { ownerUserId: "u-1", teamId: null }, askedBy: "u-1", assistantUserId: null, signal: new AbortController().signal,
    produce: (send, stopSignal, turnIdentity, mayGoOn) => runAssistantTurn(buildCinatraAssistantRuntimeConfig(), {
      messages: [{ role: "user", content: "Start the agent" }], actorContext: { actorType: "user", userId: "u-1" } as never,
      userId: "u-1", platformRole: "member", sessionOrgId: null, send, stopSignal, turnIdentity, mayGoOn,
    }),
  });
  if (answer.kind !== "started") throw new Error(`expected a new answer, got ${answer.kind}`);
  leaves = () => answer.leave(new Error("assistant chat request aborted"));
  await answer.ended;
  await over.catch(() => {});
  return steps;
}

/** A provider that does not listen to its signal: only the runtime can end it. */
const deaf: Provider = async (input) => {
  input.onStepStart(1);
  input.onTextDelta("One.");
  input.onStepEnd(1);
  input.onStepStart(2);
  input.onTextDelta(" Two.");
  input.onStepEnd(2);
};

describe("an answer of the real runtime (cinatra#7964)", () => {
  beforeEach(() => void vi.resetAllMocks());

  it.each<[Parameters<typeof play>[0]["page"], string[]]>([
    ["stays", ["ready", "asks", "model", "step 1", "step 2", "row completed: One. Two."]],
    ["goes while the model is asked for", ["ready", "asks", "gives up its place", "row error: undefined"]],
    ["goes while the model speaks", ["ready", "asks", "model", "step 1", "gives up its place", "row error: One."]],
  ])("asks directly before its model, and starts nothing new after its page went away: the page %s", async (page, steps) => {
    expect(await play({ page, says: deaf })).toEqual(steps);
  });
});

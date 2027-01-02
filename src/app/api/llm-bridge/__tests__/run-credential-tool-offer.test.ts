/**
 * The Cinatra tool goes with the credential of the run (cinatra#8217). The route
 * and the LLM package are the real ones, so the package itself decides whether a
 * provider gets the tool, and builds it. The stand-ins are the stores, the
 * credentials, the token endpoint and the adapter of the provider, which records
 * the tools it gets.
 */
import { createHmac } from "node:crypto";
import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from "vitest";
import {
  madeUpLlmProviderCatalog,
  recordLlmProviderDeclarations,
} from "../../../../../packages/agents/src/__tests__/helpers/activated-llm-provider-declarations";

// The providers that take the Cinatra tool themselves.
const PROVIDERS = madeUpLlmProviderCatalog()
  .map(({ declaration }) => declaration)
  .filter(({ capabilities }) => capabilities.native_mcp.status === "native")
  .map(({ provider }) => provider);
type ModelTool = { type: string; headers?: { Authorization?: string } };

const TOKEN_ENDPOINT = "http://localhost:3000/api/auth/oauth2/token";
const BRIDGE_TOKEN = "test-token-32chars-XYZXYZXYZXYZ";
const RUN_TOKEN = "raw-run-token";
const ATTEST_KEY = "step-attest-key-under-test";
const HASH = "a".repeat(64);
const STEP = "write_text";
const RUN = {
  id: "run-1",
  orgId: "org-1",
  runBy: "user-1",
  sourceType: "agent_builder",
  templateId: "tpl-1",
  projectId: null,
  oboCeiling: [{ tier: "organization", id: "org-1" }],
  a2aContextId: "ctx-1",
  executionAttemptId: "attempt-1",
};
const FLOW = JSON.stringify({
  component_type: "Flow",
  $referenced_components: { [STEP]: { component_type: "ApiNode", id: STEP, metadata: { cinatra: {} } } },
});

const mocks = vi.hoisted(() => ({
  generate: vi.fn(async (_: { tools?: ModelTool[] }) => ({ text: "ok", artifacts: [] })),
  runtime: vi.fn(async () => ({ provider: "" })),
  runByTokenHash: vi.fn(),
}));

vi.mock("server-only", () => ({}));
// cinatra#5957: this file has no database; nothing was picked as context for the runs here.
vi.mock("@/lib/artifacts/run-context-selections-store", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  readRunContextAnswers: () => [],
}));
// The unit config stands a stub in for the package, so the real one is read by its path.
vi.mock("@cinatra-ai/llm", async () => ({
  ...(await vi.importActual<typeof import("@cinatra-ai/llm")>("../../../../../packages/llm/src/index")),
  resolveConfiguredLlmRuntime: mocks.runtime,
}));
vi.mock("../../../../../packages/llm/src/registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../../packages/llm/src/registry")>()),
  resolveProviderAdapter: async (provider: string) => ({ provider, defaultModel: "a-model", generate: mocks.generate }),
}));
vi.mock("@cinatra-ai/mcp-server/credentials", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@cinatra-ai/mcp-server/credentials")>()),
  getPublicMcpServerUrl: () => "https://cinatra.example/api/mcp",
  getLlmMcpCredentials: () => ({ clientId: "c", clientSecret: "s", scope: "mcp:connect" }),
  getLocalTokenEndpointUrl: () => "http://localhost:3000/api/auth/oauth2/token",
  getLocalMcpServerUrl: () => "http://localhost:3000/api/mcp",
}));
vi.mock("@/lib/agent-run-context-durable", () => ({
  writeDurableRunContextBinding: vi.fn(async () => null),
  clearDurableRunContextBindings: vi.fn(async () => {}),
}));
vi.mock("@/lib/a2a-auth", () => ({ verifyLangGraphBridgeToken: vi.fn(async () => ({ ok: false })) }));
vi.mock("@cinatra-ai/skills", () => ({
  resolveDeclaredSkillEdgeForExtensionDir: vi.fn(async () => null),
  getCustomSkillForCurrentUserAndAgent: vi.fn(async () => null),
}));
vi.mock("@/lib/agents-store", () => ({ getAssignedSkillIdsForAgent: vi.fn(async () => []) }));
vi.mock("@/lib/agent-run-mcp-actor-token", () => ({ issueAgentRunMcpActorToken: () => "obo-token" }));
vi.mock("@/lib/run-selected-skill-revisions", () => ({ readRunSkillChoice: () => ({ kind: "unanswered" }) }));
vi.mock("@/lib/agent-run-actor-resolve", () => ({
  resolveAssignedSkillIdsForRun: async () => [],
  resolveAgentRunMcpActor: async () => ({
    delegation: "agent_run", userId: "user-1", orgId: "org-1", runId: "run-1", platformRole: "member",
  }),
}));
vi.mock("@cinatra-ai/agents", async () => ({
  publishCallAllowed: async () => true, // no publish decision holds this run
  readAgentRunByContextId: async (id: string) => (id === "ctx-1" ? RUN : null),
  readAgentRunById: async () => RUN,
  readAgentRunByTokenHash: mocks.runByTokenHash,
  readAgentRunTokenHashById: async () => null,
  readAgentTemplateById: async () => ({
    ownerLevel: "organization", ownerId: "org-1", packageName: "@example/ordinary-agent",
  }),
  resolveRunExecutionEnvironment: () => ({ kind: "none" }),
  resolvePinnedRunSnapshot: async () => null,
  readAgentTemplateVersionById: async () => null,
  readAgentTemplateVersionBySemver: async () => null,
  PinnedRunSnapshotUnreachableError: class extends Error {},
  // The checks of what a provider can do, from their own module.
  ...(await vi.importActual<object>("../../../../../packages/agents/src/llm-provider-policy")),
}));
vi.mock("@cinatra-ai/agents/store", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  verifyRunExecutedSource: async (_run: string, _org: string, proof: unknown) => proof,
  readCurrentRunStepToolPolicy: async () => ({ source: FLOW }),
}));
// No recorded entry names the made-up agent, so its offer is not limited (cinatra#8217).
vi.mock("@/lib/widget-stream-agents.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/widget-stream-agents.server")>();
  const deps = { metadataGrantDeps: { query: async () => [] } } as unknown as Parameters<typeof actual.contentEditorToolOffer>[1];
  return {
    ...actual,
    contentEditorToolOffer: (run: Parameters<typeof actual.contentEditorToolOffer>[0]) => actual.contentEditorToolOffer(run, deps),
  };
});
// The made-up agent has no package on disk to read an execution environment from.
vi.mock("@/lib/execution/resolve-run-environment-sources", () => ({
  resolveRunEnvironmentSources: vi.fn(async () => ({})),
}));

let POST: (req: Request) => Promise<Response>;
let clearLlmProviderDeclarations: () => void = () => {};
beforeAll(() => {
  clearLlmProviderDeclarations = recordLlmProviderDeclarations(madeUpLlmProviderCatalog());
});
afterAll(() => {
  clearLlmProviderDeclarations();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
beforeEach(async () => {
  vi.stubEnv("CINATRA_BRIDGE_TOKEN", BRIDGE_TOKEN);
  vi.stubEnv("BETTER_AUTH_SECRET", "test-better-auth-secret-for-binding-unit");
  vi.stubEnv("CINATRA_CONTEXT_ATTEST_KEY", ATTEST_KEY);
  vi.stubGlobal("fetch", async (url: unknown) => {
    if (String(url) !== TOKEN_ENDPOINT) throw new Error(`unexpected request: ${String(url)}`);
    return Response.json({ access_token: "machine-token" });
  });
  mocks.generate.mockClear();
  mocks.runByTokenHash.mockReset().mockResolvedValue(null);
  ({ POST } = await import("../route"));
});

/** One call: the credentials of the Cinatra tools that the provider's adapter gets. */
async function offered(headers: Record<string, string>) {
  const res = await POST(
    new Request("http://localhost:3000/api/llm-bridge", {
      method: "POST",
      headers: { "content-type": "application/json", "x-cinatra-bridge-token": BRIDGE_TOKEN, ...headers },
      body: JSON.stringify({ user: "hi" }),
    }),
  );
  expect(res.status, await res.clone().text()).toBe(200);
  expect(mocks.generate).toHaveBeenCalledOnce();
  return (mocks.generate.mock.calls[0]![0].tools ?? []).flatMap((tool) =>
    tool.type === "mcp" ? [tool.headers?.Authorization] : [],
  );
}

/** The headers that the flow runtime sends with the proof of its step. */
function proofOfStep(): Record<string, string> {
  const expiry = Math.floor(Date.now() / 1000) + 60;
  const signature = createHmac("sha256", ATTEST_KEY)
    .update(["s2", "ctx-1", STEP, "attempt-1", HASH, HASH, HASH, expiry].join("\n"))
    .digest("hex");
  return {
    "x-cinatra-step-node": STEP,
    "x-cinatra-execution-attempt": "attempt-1",
    "x-cinatra-step-attestation": `s2:${expiry}:${signature}`,
    "x-cinatra-raw-source": HASH,
    "x-cinatra-executed-source": HASH,
    "x-cinatra-declaration-source": HASH,
  };
}

describe.each(PROVIDERS)("the Cinatra tool of a call (%s)", (provider) => {
  beforeEach(() => {
    mocks.runtime.mockResolvedValue({ provider });
  });

  it("is offered to a call with the credential of its run", async () => {
    mocks.runByTokenHash.mockResolvedValue({ id: RUN.id, orgId: RUN.orgId, runBy: RUN.runBy });
    expect(
      await offered({ "x-cinatra-run-token": RUN_TOKEN, "x-cinatra-a2a-context-id": "ctx-1", ...proofOfStep() }),
    ).toEqual(["Bearer obo-token"]);
  });

  it("is not offered to a call of a run without the credential of that run", async () => {
    expect(await offered({ "x-cinatra-a2a-context-id": "ctx-1" })).toEqual([]);
  });

  it("is not offered to a call of a run whose credential belongs to no run", async () => {
    expect(await offered({ "x-cinatra-run-token": RUN_TOKEN, "x-cinatra-a2a-context-id": "ctx-1" })).toEqual([]);
  });

  it("stays as it is for a call of no run", async () => {
    expect(await offered({})).toEqual(["Bearer machine-token"]);
  });
});

// red-first-pin: an ordinary run is offered the Cinatra tool without a limit
it("an ordinary run is offered the Cinatra tool without a limit", async () => {
  mocks.runByTokenHash.mockResolvedValue({ id: RUN.id, orgId: RUN.orgId, runBy: RUN.runBy });
  for (const provider of PROVIDERS) {
    mocks.runtime.mockResolvedValue({ provider });
    mocks.generate.mockClear();
    await offered({ "x-cinatra-run-token": RUN_TOKEN, "x-cinatra-a2a-context-id": "ctx-1", ...proofOfStep() });
    const tools: Array<ModelTool & { allowedTools?: string[] | null }> = mocks.generate.mock.calls[0]![0].tools ?? [];
    expect(tools.filter((tool) => tool.type === "mcp").map((tool) => tool.allowedTools), provider).toEqual([null]);
  }
});

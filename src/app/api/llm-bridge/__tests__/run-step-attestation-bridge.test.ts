/**
 * cinatra#3745 — the model bridge carries the verified step of the calling
 * model step into the run's on-behalf-of token (`verifiedStepId`) and into the
 * durable binding (`stepId`).
 *
 * The step comes only from the runtime's signed pair (`X-Cinatra-Step-Node` +
 * `X-Cinatra-Step-Attestation`), verified with the runtime's key over the
 * context id that the run token and the context-id header agree on. A call
 * without source headers and without a valid `s1` pair is served exactly as
 * before and carries no step.
 *
 * A call whose run token resolved a run and that carries any source header must
 * carry a source-bound `s2` pair that verifies over the step, the execution
 * attempt its task was sent under and the three source digests, with the
 * context-id header naming that run, and the run store must prove the run is
 * bound to that source under that attempt, its running one; the
 * step is then the proof's. Otherwise the call is refused (403
 * `run_source_mismatch`, a fixed sentence) before any model call. A call with
 * source headers and no resolved run (no run token, or a run token that resolves
 * no run) is refused the same way, as on the passthrough road.
 * The module doubles follow run-token-mcp-actor.test.ts; the route, the run
 * token verifier and the step verifiers are real; the run store's source check
 * is a double (its refusals are pinned in packages/agents).
 *
 * A source-bound call gets the cinatra tool only through the on-behalf-of
 * token, which carries the proof itself. It never gets a machine bearer: that
 * bearer outlives its durable binding, and once the binding is cleared or
 * expires the tool server reads the bearer as an ordinary caller without the
 * proof. So when the on-behalf-of road is unavailable the tool is withheld,
 * and no machine bearer is minted or bound. A call without a verified source
 * keeps the best-effort machine fallback.
 *
 * The model call of a run-bound step with a verified source keeps the default
 * offer: a step's tool list in the flow (`metadata.cinatra.tools`) is not read
 * (cinatra#6459), except for a model step inside an optional step, which is
 * offered only the tools its list names. A run-bound call without a verified source is offered no
 * tool, and a call without a resolved run carries no step policy.
 */
import { afterAll, describe, it, expect, vi, beforeEach, afterEach, beforeAll } from "vitest";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import net from "node:net";
import {
  __disconnectModelStepAnswer,
  MODEL_STEP_ANSWER_LIMIT_MS,
  openModelStepAnswer,
  rememberModelStepAnswer,
} from "../../../../../packages/a2a/src/model-step-answer";
import {
  generatedLlmProviderDeclarationEntries,
  madeUpLlmProviderDeclaration,
  recordGeneratedLlmProviderDeclarations,
  recordLlmProviderDeclarations,
} from "../../../../../packages/agents/src/__tests__/helpers/activated-llm-provider-declarations";

type LlmProviderId = "openai" | "anthropic" | "gemini";

const {
  runResolvedSkillAwareDeterministicLlmTaskMock,
  resolveProviderAdapterMock,
  resolveConfiguredLlmRuntimeMock,
  getLlmMcpCredentialsMock,
  buildLlmMcpServerToolForAgentRunMock,
  buildLlmMcpServerToolMock,
  readAgentRunTokenHashByIdMock,
  writeDurableRunContextBindingMock,
  clearDurableRunContextBindingsMock,
  readAgentRunByContextIdMock,
  readAgentRunByTokenHashMock,
  readAgentRunByIdMock,
  readAgentTemplateByIdMock,
  resolveAgentRunMcpActorMock,
  issueAgentRunMcpActorTokenMock,
  verifyRunExecutedSourceMock,
  readCurrentRunStepToolPolicyMock,
  readTrustedStepToolDeclarationMock,
  readTrustedOptionalModelStepMock,
  listAgentRunServedReadOnlyToolNamesMock,
  openModelStepAnswerMock,
  filedAnswerOutputsMock,
  rememberFiledAnswerMock,
} = vi.hoisted(() => ({
  runResolvedSkillAwareDeterministicLlmTaskMock: vi.fn<
    (input: Record<string, unknown>) => Promise<{ text: string; artifacts: unknown[] }>
  >(async () => ({ text: "ok", artifacts: [] })),
  resolveProviderAdapterMock: vi.fn(
    async (provider: LlmProviderId): Promise<{ provider: LlmProviderId } | null> => ({
      provider,
    }),
  ),
  resolveConfiguredLlmRuntimeMock: vi.fn(async () => ({
    provider: "openai" as LlmProviderId,
  })),
  getLlmMcpCredentialsMock: vi.fn(
    (): { clientId: string; clientSecret: string } | null => null,
  ),
  buildLlmMcpServerToolForAgentRunMock: vi.fn(() => ({ type: "mcp-tool" })),
  buildLlmMcpServerToolMock: vi.fn(
    async (): Promise<{ type: string; headers?: { Authorization?: string } } | null> => ({
      type: "mcp",
      headers: { Authorization: "Bearer machine-token-abc" },
    }),
  ),
  readAgentRunTokenHashByIdMock: vi.fn(async (): Promise<string | null> => null),
  writeDurableRunContextBindingMock: vi.fn(
    async (): Promise<string | null> => "cinatra:run-ctx:v1:test-key",
  ),
  clearDurableRunContextBindingsMock: vi.fn(async () => {}),
  readAgentRunByContextIdMock: vi.fn(),
  readAgentRunByTokenHashMock: vi.fn(
    async (): Promise<{
      id: string;
      orgId: string;
      runBy: string | null;
    } | null> => null,
  ),
  readAgentRunByIdMock: vi.fn(),
  readAgentTemplateByIdMock: vi.fn(),
  resolveAgentRunMcpActorMock: vi.fn(),
  issueAgentRunMcpActorTokenMock: vi.fn(() => "obo-token"),
  verifyRunExecutedSourceMock: vi.fn(),
  readCurrentRunStepToolPolicyMock: vi.fn(),
  readTrustedStepToolDeclarationMock: vi.fn(),
  readTrustedOptionalModelStepMock: vi.fn(),
  listAgentRunServedReadOnlyToolNamesMock: vi.fn(async (_runId: string): Promise<string[]> => []),
  openModelStepAnswerMock: vi.fn<typeof openModelStepAnswer>(async () => "invocation-1"),
  filedAnswerOutputsMock: vi.fn((): string[] => []),
  rememberFiledAnswerMock: vi.fn(async (_input: {
    source: string; contextId: string; executionAttemptId: string; stepId: string; invocation: string; answer: unknown;
  }): Promise<void> => {}),
}));

vi.mock("@/lib/run-selected-skill-revisions", () => ({ readRunSkillChoice: () => ({ kind: "unanswered" }) }));
vi.mock("server-only", () => ({}));
// cinatra#8217: this file has no database; the entries are read and name no agent.
vi.mock("@/lib/extension-capability-ownership-grants", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/extension-capability-ownership-grants")>()),
  listRecordedRelayAgentPackages: async () => new Set<string>(),
}));
vi.mock("@cinatra-ai/a2a", () => ({ openModelStepAnswer: openModelStepAnswerMock }));
/** What the run's agent is told of its picked items (cinatra#5957); the tool of the step is the real one. */
const picked = vi.hoisted(() => ({ items: [] as unknown[], described: [] as string[], read: [] as unknown[] }));
vi.mock("@/lib/artifacts/context-item-read", () => ({
  describePickedContextItems: async (runId: string) => (picked.described.push(runId), picked.items),
  readPickedContextItem: async (input: unknown) => (picked.read.push(input), { status: "text", item: "c1", text: "The words inside." }),
}));
vi.mock("@cinatra-ai/llm", () => ({
  runResolvedSkillAwareDeterministicLlmTask:
    runResolvedSkillAwareDeterministicLlmTaskMock,
  resolveProviderAdapter: resolveProviderAdapterMock,
  resolveConfiguredLlmRuntime: resolveConfiguredLlmRuntimeMock,
  getLlmMcpCredentials: getLlmMcpCredentialsMock,
  buildLlmMcpServerToolForAgentRun: buildLlmMcpServerToolForAgentRunMock,
  buildLlmMcpServerTool: buildLlmMcpServerToolMock,
  createLocalSkillShellTool: vi.fn(() => null),
  READ_ONLY_STEP_BUILTIN_TOOLS: ["web_search"],
  openAiModelSupportsShell: (modelId: string) =>
    modelId !== "gpt-5" && modelId !== "gpt-5-mini",
  PreferredProviderUnavailableError: class extends Error {},
  uploadFile: vi.fn(),
}));
vi.mock("@cinatra-ai/agents/store", () => ({
  verifyRunExecutedSource: verifyRunExecutedSourceMock,
  // The bound source's step-tool policy, read with the proof that the verified
  // source is still current, and its trusted reader (their own refusals are
  // pinned in packages/agents). The older policy reader answers from the same
  // double, so a bridge that still read it would meet the same store.
  readCurrentRunStepToolPolicy: readCurrentRunStepToolPolicyMock,
  readRunStepToolPolicy: (...args: unknown[]) => readCurrentRunStepToolPolicyMock(...args),
  readTrustedStepToolDeclaration: readTrustedStepToolDeclarationMock,
  readTrustedOptionalModelStep: readTrustedOptionalModelStepMock,
  filedAnswerOutputs: filedAnswerOutputsMock,
  rememberFiledAnswer: rememberFiledAnswerMock,
}));
vi.mock("@/lib/agent-run-context-durable", () => ({
  writeDurableRunContextBinding: writeDurableRunContextBindingMock,
  clearDurableRunContextBindings: clearDurableRunContextBindingsMock,
}));
vi.mock("@/lib/a2a-auth", () => ({
  verifyLangGraphBridgeToken: vi.fn(async () => ({
    ok: false,
    response: new Response("forbidden", { status: 403 }),
  })),
}));
vi.mock("@cinatra-ai/skills", () => ({
  resolveDeclaredSkillEdgeForExtensionDir: vi.fn(async () => null),
  getCustomSkillForCurrentUserAndAgent: vi.fn(async () => null),
}));
vi.mock("@/lib/agents-store", () => ({
  getAssignedSkillIdsForAgent: vi.fn(async () => []),
}));
vi.mock("@/lib/agent-run-mcp-actor-token", () => ({
  issueAgentRunMcpActorToken: issueAgentRunMcpActorTokenMock,
}));
// cinatra#4150: the tool list the product's server serves the run (its own registration pass).
vi.mock("@/lib/mcp-server", () => ({ listAgentRunServedReadOnlyToolNames: listAgentRunServedReadOnlyToolNamesMock }));
vi.mock("@/lib/agent-run-actor-resolve", () => ({
  resolveAssignedSkillIdsForRun: async () => [],
  resolveAgentRunMcpActor: resolveAgentRunMcpActorMock,
}));
vi.mock("@cinatra-ai/agents", async () => {
  const { z } = await import("zod");
  // cinatra#5113: the dispatcher answers from the same activated declarations
  // as the route (this file records them below), as in production.
  const policy = await import("../../../../../packages/agents/src/llm-provider-policy");
  return {
    publishCallAllowed: async () => true, // cinatra#4150: no publish decision holds this run
    readAgentRunByContextId: readAgentRunByContextIdMock,
    readAgentRunById: readAgentRunByIdMock,
    readAgentRunByTokenHash: readAgentRunByTokenHashMock,
    readAgentRunTokenHashById: readAgentRunTokenHashByIdMock,
    readAgentTemplateById: readAgentTemplateByIdMock,
    resolveRunExecutionEnvironment: () => ({ kind: "none" }),
    resolvePinnedRunSnapshot: async () => null,
    readAgentTemplateVersionById: async () => null,
    readAgentTemplateVersionBySemver: async () => null,
    PinnedRunSnapshotUnreachableError: class extends Error {},
    canProviderSatisfyCapability: policy.canProviderSatisfyCapability,
    describeCapabilityRequirement: (
      capability: string,
      opts?: { incompatibleProvider?: string },
    ): string => {
      const providers = (["openai", "anthropic", "gemini"] as const).filter((p) => {
        switch (capability) {
          case "media_input":
            return p === "gemini";
          case "function_tools":
            return true;
          case "native_mcp":
            return p === "openai" || p === "anthropic";
          default:
            return false;
        }
      });
      const options = providers.join(", ");
      if (opts?.incompatibleProvider) {
        return (
          `This agent requires the "${capability}" LLM capability, but the active ` +
          `provider "${opts.incompatibleProvider}" cannot satisfy it. Install and ` +
          `configure an LLM connector for one of these providers instead: ${options}.`
        );
      }
      return (
        `This agent requires the "${capability}" LLM capability, but no installed ` +
        `and configured LLM provider supports it. Install and configure an LLM ` +
        `connector for one of these providers: ${options}.`
      );
    },
    OasCinatraLlmSchema: z
      .object({
        preferredProvider: z.enum(["openai", "anthropic", "gemini"]).optional(),
        preferredModel: z.string().min(1).optional(),
        capabilityRequired: z
          .enum(["media_input", "function_tools", "native_mcp"])
          .optional(),
      })
      .strict()
      .optional(),
    LLM_PROVIDERS: ["openai", "anthropic", "gemini"] as const,
    LLM_CAPABILITIES: ["media_input", "function_tools", "native_mcp"] as const,
  };
});

// cinatra#5115: the native-MCP gate reads the ACTIVATED provider declarations
// (the host records them when a provider connector registers its adapter).
// Record the generated map's declarations, as for an installation where every
// provider connector is active.
// cinatra#5113: the media roads are entered only for a provider whose activated
// declaration declares media_input. The gemini connector is optional, so in the
// required-only universe the generated map has no gemini entry. Gemini is
// recorded from a made-up declaration (media_input: true) in place of the
// generated one, so exactly one gemini declaration exists in every universe
// and the media describe below reaches the media roads it pins.
let clearLlmProviderDeclarations: () => void = () => {};
beforeAll(async () => {
  const clearGenerated = await recordGeneratedLlmProviderDeclarations((provider) => provider !== "gemini");
  const clearMadeUp = recordLlmProviderDeclarations([
    {
      packageName: "@example-org/made-up-gemini-llm-connector",
      declaration: madeUpLlmProviderDeclaration("gemini", { media_input: true }),
    },
  ]);
  clearLlmProviderDeclarations = () => {
    clearMadeUp();
    clearGenerated();
  };
});
afterAll(() => clearLlmProviderDeclarations());

let POST: (req: Request) => Promise<Response>;
const BRIDGE_TOKEN = "test-token-32chars-XYZXYZXYZXYZ";
const AUTH_SECRET = "test-better-auth-secret-for-step-unit";
const ATTEST_KEY = "step-attest-key-under-test";
const CTX = "ctx-run-1";
const NODE = "model-step-node-1";
const RUN_TOKEN = "raw-run-token-xyz";

const RUN = {
  id: "run-1",
  orgId: "org-1",
  runBy: "user-1",
  sourceType: null,
  templateId: "tpl-1",
  projectId: null,
  oboCeiling: [{ tier: "organization", id: "org-1" }],
};
const OTHER_RUN = { ...RUN, id: "run-2" };
const SOURCE = {
  sourceSha256: "b".repeat(64),
  executedSourceSha256: "c".repeat(64),
  declarationSourceSha256: "d".repeat(64),
};
const ATTEMPT = "attempt-1";
const VERIFIED_SOURCE = Object.freeze({ contextId: CTX, stepId: NODE, executionAttemptId: ATTEMPT, ...SOURCE });
const REFUSED = { error: "Executing source could not be verified", code: "run_source_mismatch" };
const PROBE = { id: RUN.id, orgId: RUN.orgId, runBy: RUN.runBy };

const ENV_BEFORE = {
  bridge: process.env.CINATRA_BRIDGE_TOKEN,
  auth: process.env.BETTER_AUTH_SECRET,
  attest: process.env.CINATRA_CONTEXT_ATTEST_KEY,
};

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function stepHeaders(opts: { ctx?: string; node?: string; key?: string; expiry?: number } = {}) {
  const ctx = opts.ctx ?? CTX;
  const node = opts.node ?? NODE;
  const key = opts.key ?? ATTEST_KEY;
  const expiry = opts.expiry ?? Math.floor(Date.now() / 1000) + 300;
  const sig = createHmac("sha256", key).update(`s1\n${ctx}\n${node}\n${expiry}`).digest("hex");
  return {
    "x-cinatra-step-node": node,
    "x-cinatra-step-attestation": `s1:${expiry}:${sig}`,
  };
}

/** The source-bound pair the runtime signs over the step, its task's attempt and the executing source. */
function sourceHeaders(opts: { ctx?: string; node?: string; key?: string; attempt?: string } = {}) {
  const ctx = opts.ctx ?? CTX;
  const node = opts.node ?? NODE;
  const key = opts.key ?? ATTEST_KEY;
  const attempt = opts.attempt ?? ATTEMPT;
  const expiry = Math.floor(Date.now() / 1000) + 300;
  const { sourceSha256, executedSourceSha256, declarationSourceSha256 } = SOURCE;
  const sig = createHmac("sha256", key)
    .update(`s2\n${ctx}\n${node}\n${attempt}\n${sourceSha256}\n${executedSourceSha256}\n${declarationSourceSha256}\n${expiry}`)
    .digest("hex");
  return {
    "x-cinatra-step-node": node,
    "x-cinatra-execution-attempt": attempt,
    "x-cinatra-step-attestation": `s2:${expiry}:${sig}`,
    "x-cinatra-raw-source": sourceSha256,
    "x-cinatra-executed-source": executedSourceSha256,
    "x-cinatra-declaration-source": declarationSourceSha256,
  };
}

function makeReq(body: Record<string, unknown>, headers: Record<string, string>): Request {
  return new Request("http://localhost:3000/api/llm-bridge", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-cinatra-bridge-token": BRIDGE_TOKEN,
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

beforeEach(async () => {
  vi.clearAllMocks();
  process.env.CINATRA_BRIDGE_TOKEN = BRIDGE_TOKEN;
  process.env.BETTER_AUTH_SECRET = AUTH_SECRET;
  process.env.CINATRA_CONTEXT_ATTEST_KEY = ATTEST_KEY;
  readAgentRunByTokenHashMock.mockResolvedValue(PROBE);
  readAgentRunByIdMock.mockResolvedValue(RUN);
  readAgentRunByContextIdMock.mockImplementation(async (ctx: string) =>
    ctx === CTX ? RUN : ctx === "ctx-run-2" ? OTHER_RUN : null,
  );
  readAgentTemplateByIdMock.mockResolvedValue({
    ownerLevel: "organization",
    ownerId: "org-1",
  });
  resolveAgentRunMcpActorMock.mockResolvedValue({
    delegation: "agent_run",
    userId: RUN.runBy,
    orgId: RUN.orgId,
    runId: RUN.id,
    platformRole: "member",
  });
  runResolvedSkillAwareDeterministicLlmTaskMock.mockResolvedValue({ text: "ok", artifacts: [] });
  buildLlmMcpServerToolMock.mockResolvedValue({
    type: "mcp",
    headers: { Authorization: "Bearer machine-token-abc" },
  });
  readAgentRunTokenHashByIdMock.mockResolvedValue(null);
  writeDurableRunContextBindingMock.mockResolvedValue("cinatra:run-ctx:v1:test-key");
  verifyRunExecutedSourceMock.mockResolvedValue(VERIFIED_SOURCE);
  readCurrentRunStepToolPolicyMock.mockResolvedValue({ source: "bound-source-under-test" });
  readTrustedStepToolDeclarationMock.mockReturnValue({ kind: "undeclared" });
  readTrustedOptionalModelStepMock.mockReturnValue(false);
  const mod = await import("../route");
  POST = mod.POST;
});

afterEach(() => {
  restoreEnv("CINATRA_BRIDGE_TOKEN", ENV_BEFORE.bridge);
  restoreEnv("BETTER_AUTH_SECRET", ENV_BEFORE.auth);
  restoreEnv("CINATRA_CONTEXT_ATTEST_KEY", ENV_BEFORE.attest);
});

async function invokeOverride(): Promise<unknown> {
  const call = runResolvedSkillAwareDeterministicLlmTaskMock.mock.calls[0];
  if (!call) throw new Error("expected dispatch to have been called");
  const arg = call[0] as { cinatraMcpToolOverride?: () => Promise<unknown> };
  if (!arg.cinatraMcpToolOverride) return undefined;
  return arg.cinatraMcpToolOverride();
}

function mintedActor(): Record<string, unknown> {
  expect(buildLlmMcpServerToolForAgentRunMock).toHaveBeenCalledTimes(1);
  return (buildLlmMcpServerToolForAgentRunMock.mock.calls[0] as unknown[])[1] as Record<
    string,
    unknown
  >;
}

describe("the model bridge carries the verified step", () => {
  // (b1)
  it("a valid step pair over the agreed context reaches the on-behalf-of token's actor", async () => {
    const res = await POST(
      makeReq(
        { user: "hi" },
        { "x-cinatra-run-token": RUN_TOKEN, "x-cinatra-a2a-context-id": CTX, ...stepHeaders() },
      ),
    );
    expect(res.status).toBe(200);
    await invokeOverride();
    const actor = mintedActor();
    expect(actor.verifiedStepId).toBe(NODE);
    expect(actor.runId).toBe(RUN.id);
  });

  // (b2)
  it("an invalid pair, a pair over another context or no pair serves the call as before with no step", async () => {
    const valid = stepHeaders();
    const variants: Array<Record<string, string>> = [
      { ...valid, "x-cinatra-step-attestation": valid["x-cinatra-step-attestation"].replace(/.$/, (c) => (c === "0" ? "1" : "0")) },
      stepHeaders({ ctx: "ctx-run-2" }),
      stepHeaders({ key: "another-key-under-test" }),
      { ...valid, "x-cinatra-step-node": "other-node" },
      stepHeaders({ expiry: Math.floor(Date.now() / 1000) - 3600 }),
      {},
    ];
    for (const headers of variants) {
      vi.clearAllMocks();
      const res = await POST(
        makeReq(
          { user: "hi" },
          { "x-cinatra-run-token": RUN_TOKEN, "x-cinatra-a2a-context-id": CTX, ...headers },
        ),
      );
      expect(res.status).toBe(200);
      await invokeOverride();
      expect(resolveAgentRunMcpActorMock).toHaveBeenCalledTimes(1);
      const actor = mintedActor();
      expect(actor).not.toHaveProperty("verifiedStepId");
      expect(actor.runId).toBe(RUN.id);
    }
    // A pair without a context-id header: the run token alone gives no step.
    vi.clearAllMocks();
    const res = await POST(makeReq({ user: "hi" }, { "x-cinatra-run-token": RUN_TOKEN, ...valid }));
    expect(res.status).toBe(200);
    await invokeOverride();
    expect(mintedActor()).not.toHaveProperty("verifiedStepId");
  });

  // (b3)
  it("a step named in the body or in another header without a valid pair gives no step", async () => {
    const res = await POST(
      makeReq(
        { user: "hi", stepId: NODE, step_id: NODE, verifiedStepId: NODE },
        {
          "x-cinatra-run-token": RUN_TOKEN,
          "x-cinatra-a2a-context-id": CTX,
          "x-cinatra-step-id": NODE,
          "x-cinatra-step-node": NODE,
        },
      ),
    );
    expect(res.status).toBe(200);
    await invokeOverride();
    expect(mintedActor()).not.toHaveProperty("verifiedStepId");
  });

  // (b4)
  it("on the machine-token road a valid pair puts the step on the durable binding", async () => {
    resolveAgentRunMcpActorMock.mockResolvedValue(null);
    readAgentRunTokenHashByIdMock.mockResolvedValue("a".repeat(64));
    const res = await POST(
      makeReq(
        { user: "hi" },
        { "x-cinatra-run-token": RUN_TOKEN, "x-cinatra-a2a-context-id": CTX, ...stepHeaders() },
      ),
    );
    expect(res.status).toBe(200);
    await invokeOverride();
    expect(buildLlmMcpServerToolForAgentRunMock).not.toHaveBeenCalled();
    expect(writeDurableRunContextBindingMock).toHaveBeenCalledWith(
      "machine-token-abc",
      expect.objectContaining({ tokenHash: "a".repeat(64), stepId: NODE }),
    );
  });
});

describe("the model bridge verifies the executing source of a run-bound call", () => {
  const RUN_BOUND = { "x-cinatra-run-token": RUN_TOKEN, "x-cinatra-a2a-context-id": CTX };

  // (b5)
  it("a valid source-bound pair on a bound run is served, and the step is the run store's proof", async () => {
    const res = await POST(makeReq({ user: "hi" }, { ...RUN_BOUND, ...sourceHeaders() }));
    expect(res.status).toBe(200);
    expect(verifyRunExecutedSourceMock).toHaveBeenCalledTimes(1);
    expect(verifyRunExecutedSourceMock).toHaveBeenCalledWith(RUN.id, RUN.orgId,
      { stepId: NODE, contextId: CTX, executionAttemptId: ATTEMPT, ...SOURCE });
    await invokeOverride();
    const actor = mintedActor();
    expect(actor.verifiedStepId).toBe(NODE);
    expect(actor.runId).toBe(RUN.id);
  });

  // (b6)
  it("a source header with a pair that does not verify is refused before any model call", async () => {
    const valid = sourceHeaders();
    const variants: Array<Record<string, string>> = [
      { ...RUN_BOUND, ...valid, "x-cinatra-step-attestation": valid["x-cinatra-step-attestation"].replace(/.$/, (c) => (c === "0" ? "1" : "0")) },
      { ...RUN_BOUND, ...sourceHeaders({ ctx: "ctx-run-2" }) },
      { ...RUN_BOUND, ...sourceHeaders({ key: "another-key-under-test" }) },
      { ...RUN_BOUND, ...valid, "x-cinatra-step-node": "other-node" },
      { ...RUN_BOUND, ...valid, "x-cinatra-declaration-source": "e".repeat(64) },
      // Attempt A's pair presented as attempt B's, B's pair presented as A's, and no attempt.
      { ...RUN_BOUND, ...valid, "x-cinatra-execution-attempt": "attempt-2" },
      { ...RUN_BOUND, ...sourceHeaders({ attempt: "attempt-2" }), "x-cinatra-execution-attempt": ATTEMPT },
      (() => { const { "x-cinatra-execution-attempt": _a, ...rest } = valid; void _a; return { ...RUN_BOUND, ...rest }; })(),
      { ...RUN_BOUND, ...stepHeaders(), "x-cinatra-executed-source": SOURCE.executedSourceSha256 },
      { ...RUN_BOUND, "x-cinatra-raw-source": SOURCE.sourceSha256 },
      // The run token alone: no context-id header names the run the source is signed for.
      { "x-cinatra-run-token": RUN_TOKEN, ...valid },
    ];
    for (const headers of variants) {
      vi.clearAllMocks();
      const res = await POST(makeReq({ user: "hi" }, headers));
      expect(res.status, JSON.stringify(Object.keys(headers))).toBe(403);
      expect(await res.json()).toEqual(REFUSED);
      expect(runResolvedSkillAwareDeterministicLlmTaskMock).not.toHaveBeenCalled();
      expect(verifyRunExecutedSourceMock).not.toHaveBeenCalled();
    }
  });

  // (b7)
  it("a valid pair whose run is not bound to that source under its running attempt is refused the same way", async () => {
    for (const code of ["step_tool_run_source_inactive", "step_tool_executed_source_mismatch", "step_tool_binding_missing"]) {
      vi.clearAllMocks();
      verifyRunExecutedSourceMock.mockRejectedValueOnce(Object.assign(new Error(code), { code }));
      const res = await POST(makeReq({ user: "hi" }, { ...RUN_BOUND, ...sourceHeaders() }));
      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body).toEqual(REFUSED);
      expect(JSON.stringify(body)).not.toContain(code);
      expect(runResolvedSkillAwareDeterministicLlmTaskMock).not.toHaveBeenCalled();
    }
  });

  // (b8)
  it("a call with source headers and without a resolved run is refused the same way before any model call", async () => {
    const valid = sourceHeaders();
    const cases: Array<{ name: string; headers: Record<string, string>; probe: typeof PROBE | null }> = [
      { name: "no run token, a context id that names a run", headers: { "x-cinatra-a2a-context-id": CTX, ...valid }, probe: PROBE },
      { name: "no run token, no context id", headers: { ...valid }, probe: PROBE },
      { name: "no run token, the attempt header alone", headers: { "x-cinatra-a2a-context-id": CTX, "x-cinatra-execution-attempt": ATTEMPT }, probe: PROBE },
      { name: "a run token that resolves no run", headers: { ...RUN_BOUND, ...valid }, probe: null },
    ];
    for (const c of cases) {
      vi.clearAllMocks();
      readAgentRunByTokenHashMock.mockResolvedValue(c.probe);
      const res = await POST(makeReq({ user: "hi" }, c.headers));
      expect(res.status, c.name).toBe(403);
      expect(await res.json(), c.name).toEqual(REFUSED);
      expect(runResolvedSkillAwareDeterministicLlmTaskMock, c.name).not.toHaveBeenCalled();
      expect(verifyRunExecutedSourceMock, c.name).not.toHaveBeenCalled();
    }
  });

  // (b10) cinatra#4154: a blank key is no key, on the bridge as on the passthrough road.
  it("a pair signed under a blank or whitespace key proves nothing: the source-bound call is refused, the s1 pair gives no step", async () => {
    for (const blank of [" ", "   ", "\t"]) {
      vi.clearAllMocks();
      process.env.CINATRA_CONTEXT_ATTEST_KEY = blank;
      const refused = await POST(makeReq({ user: "hi" }, { ...RUN_BOUND, ...sourceHeaders({ key: blank }) }));
      expect(refused.status, JSON.stringify(blank)).toBe(403);
      expect(await refused.json()).toEqual(REFUSED);
      expect(verifyRunExecutedSourceMock).not.toHaveBeenCalled();
      expect(runResolvedSkillAwareDeterministicLlmTaskMock).not.toHaveBeenCalled();

      vi.clearAllMocks();
      const served = await POST(makeReq({ user: "hi" }, { ...RUN_BOUND, ...stepHeaders({ key: blank }) }));
      expect(served.status, JSON.stringify(blank)).toBe(200);
      await invokeOverride();
      expect(mintedActor(), JSON.stringify(blank)).not.toHaveProperty("verifiedStepId");
    }
  });

  // (b9)
  it("a run-bound call without source headers takes the s1 road and never reads the source check", async () => {
    const res = await POST(makeReq({ user: "hi" }, { ...RUN_BOUND, ...stepHeaders() }));
    expect(res.status).toBe(200);
    await invokeOverride();
    expect(mintedActor().verifiedStepId).toBe(NODE);
    expect(verifyRunExecutedSourceMock).not.toHaveBeenCalled();
  });
});

describe("a source-bound call never gets a machine bearer", () => {
  const RUN_BOUND = { "x-cinatra-run-token": RUN_TOKEN, "x-cinatra-a2a-context-id": CTX };

  // (b10) At the parent the bridge minted the machine bearer, bound it with the
  // proof and offered it; the bearer then outlived its binding.
  it.each(["no on-behalf-of actor", "no on-behalf-of tool"])(
    "withholds the cinatra tool and mints no machine bearer when there is %s",
    async (reason) => {
      if (reason === "no on-behalf-of actor") resolveAgentRunMcpActorMock.mockResolvedValue(null);
      else buildLlmMcpServerToolForAgentRunMock.mockReturnValueOnce(null as never);
      readAgentRunTokenHashByIdMock.mockResolvedValue("a".repeat(64));
      const res = await POST(makeReq({ user: "hi" }, { ...RUN_BOUND, ...sourceHeaders() }));
      expect(res.status).toBe(200);
      expect(verifyRunExecutedSourceMock).toHaveBeenCalledTimes(1);
      expect(await invokeOverride()).toBeNull();
      expect(buildLlmMcpServerToolMock).not.toHaveBeenCalled();
      expect(readAgentRunTokenHashByIdMock).not.toHaveBeenCalled();
      expect(writeDurableRunContextBindingMock).not.toHaveBeenCalled();
    },
  );

  // (b15)
  it("carries the proof in the on-behalf-of token and writes no machine binding", async () => {
    const res = await POST(makeReq({ user: "hi" }, { ...RUN_BOUND, ...sourceHeaders() }));
    expect(res.status).toBe(200);
    expect(await invokeOverride()).toEqual({ type: "mcp-tool" });
    expect(mintedActor()).toMatchObject({ runId: RUN.id, verifiedStepId: NODE, verifiedExecutedSource: VERIFIED_SOURCE });
    expect(mintedActor()).not.toHaveProperty("verifiedPublishDecisionId");
    expect(buildLlmMcpServerToolMock).not.toHaveBeenCalled();
    expect(writeDurableRunContextBindingMock).not.toHaveBeenCalled();
  });

  /** The publish decision the runtime signs beside the source-bound pair of the same call (cinatra#3745): over the
   *  pair's values, the decision id and the pair's s2 signature, with its expiry. */
  function decisionHeaders(step: Record<string, string>, decision: string, signedDecision = decision) {
    const [, expiry, stepSig] = step["x-cinatra-step-attestation"]!.split(":");
    const { sourceSha256, executedSourceSha256, declarationSourceSha256 } = SOURCE;
    const sig = createHmac("sha256", ATTEST_KEY).update(`s3\n${CTX}\n${NODE}\n${ATTEMPT}\n${sourceSha256}\n` +
      `${executedSourceSha256}\n${declarationSourceSha256}\n${signedDecision}\n${stepSig}\n${expiry}`).digest("hex");
    return { "x-cinatra-publish-decision": decision, "x-cinatra-publish-decision-attestation": `s3:${expiry}:${sig}` };
  }

  it("carries the signed publish decision of the call in the on-behalf-of token", async () => {
    const step = sourceHeaders();
    const res = await POST(makeReq({ user: "hi" }, { ...RUN_BOUND, ...step, ...decisionHeaders(step, "decision-2") }));
    expect(res.status).toBe(200);
    expect(await invokeOverride()).toEqual({ type: "mcp-tool" });
    expect(mintedActor()).toMatchObject({ verifiedExecutedSource: VERIFIED_SOURCE, verifiedPublishDecisionId: "decision-2" });
  });

  it("refuses a call whose publish decision does not verify before any model call", async () => {
    const step = sourceHeaders();
    const cases: Array<Record<string, string>> = [decisionHeaders(step, "decision-2", "decision-1"),
      { "x-cinatra-publish-decision": "decision-2" },
      { "x-cinatra-publish-decision-attestation": decisionHeaders(step, "decision-2")["x-cinatra-publish-decision-attestation"] }];
    for (const headers of cases) {
      runResolvedSkillAwareDeterministicLlmTaskMock.mockClear();
      const res = await POST(makeReq({ user: "hi" }, { ...RUN_BOUND, ...step, ...headers }));
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: "run_source_mismatch" });
      expect(runResolvedSkillAwareDeterministicLlmTaskMock).not.toHaveBeenCalled();
    }
  });

  it("refuses a publish decision signed beside another s2 pair of the same step and attempt", async () => {
    // The s3 pair of one call, sent beside a valid s2 pair with another signature (for example a later visit's).
    const first = sourceHeaders();
    const [, expiry] = first["x-cinatra-step-attestation"]!.split(":");
    const other = { ...first, "x-cinatra-step-attestation": `s2:${expiry}:${"e".repeat(64)}` };
    const res = await POST(makeReq({ user: "hi" }, { ...RUN_BOUND, ...first, ...decisionHeaders(other, "decision-2") }));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "run_source_mismatch" });
    expect(runResolvedSkillAwareDeterministicLlmTaskMock).not.toHaveBeenCalled();
  });

  it("refuses a call that names a publish decision without a source-bound pair, before any model call", async () => {
    const step = sourceHeaders();
    const decision = decisionHeaders(step, "decision-2");
    const cases: Array<Record<string, string>> = [decision,
      { "x-cinatra-publish-decision": "decision-2" },
      { "x-cinatra-publish-decision-attestation": decision["x-cinatra-publish-decision-attestation"]! }];
    for (const headers of cases) {
      runResolvedSkillAwareDeterministicLlmTaskMock.mockClear();
      const res = await POST(makeReq({ user: "hi" }, { ...RUN_BOUND, ...headers }));
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: "run_source_mismatch" });
      expect(runResolvedSkillAwareDeterministicLlmTaskMock).not.toHaveBeenCalled();
    }
  });

  /** The step call id the runtime signs beside the source-bound pair of the same call (cinatra#6469). */
  function stepCallHeaders(step: Record<string, string>, call: string, signedCall = call) {
    const [, expiry, stepSig] = step["x-cinatra-step-attestation"]!.split(":");
    const { sourceSha256, executedSourceSha256, declarationSourceSha256 } = SOURCE;
    const sig = createHmac("sha256", ATTEST_KEY).update(`s4\n${CTX}\n${NODE}\n${ATTEMPT}\n${sourceSha256}\n` +
      `${executedSourceSha256}\n${declarationSourceSha256}\n${signedCall}\n${stepSig}\n${expiry}`).digest("hex");
    return { "x-cinatra-step-call": call, "x-cinatra-step-call-attestation": `s4:${expiry}:${sig}` };
  }

  it("carries the signed step call id of the call in the on-behalf-of token, and none when the call names none", async () => {
    const step = sourceHeaders();
    const res = await POST(makeReq({ user: "hi" }, { ...RUN_BOUND, ...step, ...stepCallHeaders(step, "call-1") }));
    expect(res.status).toBe(200);
    expect(await invokeOverride()).toEqual({ type: "mcp-tool" });
    expect(mintedActor()).toMatchObject({ verifiedExecutedSource: VERIFIED_SOURCE, verifiedStepCallId: "call-1" });
    vi.clearAllMocks();
    expect((await POST(makeReq({ user: "hi" }, { ...RUN_BOUND, ...step }))).status).toBe(200);
    await invokeOverride();
    expect(mintedActor()).not.toHaveProperty("verifiedStepCallId");
  });

  it("refuses a call whose step call id does not verify, or that has no source-bound pair, before any model call", async () => {
    const step = sourceHeaders();
    const valid = stepCallHeaders(step, "call-1");
    const idOnly = { "x-cinatra-step-call": "call-1" };
    const signatureOnly = { "x-cinatra-step-call-attestation": valid["x-cinatra-step-call-attestation"] };
    const [, expiry] = step["x-cinatra-step-attestation"]!.split(":");
    const other = { ...step, "x-cinatra-step-attestation": `s2:${expiry}:${"e".repeat(64)}` };
    const cases: Array<Record<string, string>> = [
      { ...step, ...stepCallHeaders(step, "call-1", "call-2") }, { ...step, ...idOnly }, { ...step, ...signatureOnly },
      { ...step, ...stepCallHeaders(other, "call-1") }, valid, idOnly, signatureOnly];
    for (const headers of cases) {
      runResolvedSkillAwareDeterministicLlmTaskMock.mockClear();
      const res = await POST(makeReq({ user: "hi" }, { ...RUN_BOUND, ...headers }));
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual(REFUSED);
      expect(runResolvedSkillAwareDeterministicLlmTaskMock).not.toHaveBeenCalled();
    }
  });

  // (b16)
  it.each(["missing hash", "missing bearer", "binding refusal"])(
    "keeps the best-effort machine fallback of a call without a verified source (%s)",
    async (missing) => {
      resolveAgentRunMcpActorMock.mockResolvedValue(null);
      if (missing !== "missing hash") readAgentRunTokenHashByIdMock.mockResolvedValue("a".repeat(64));
      if (missing === "missing bearer") buildLlmMcpServerToolMock.mockResolvedValue({ type: "mcp", headers: {} });
      if (missing === "binding refusal") writeDurableRunContextBindingMock.mockResolvedValue(null);
      const res = await POST(makeReq({ user: "hi" }, RUN_BOUND));
      expect(res.status).toBe(200);
      expect(await invokeOverride()).toEqual(await buildLlmMcpServerToolMock.mock.results[0]!.value);
      expect(verifyRunExecutedSourceMock).not.toHaveBeenCalled();
    },
  );

  // (b10a) At the parent an actor-less run (runBy null) got NO override, so the
  // orchestration minted its own machine bearer for a source-bound step: that
  // bearer carried neither the proof nor a binding, and the tool server served
  // it with the machine caller's authority.
  it("installs an authoritative override for an actor-less source-bound run that withholds the cinatra tool", async () => {
    const actorless = { ...RUN, runBy: null };
    readAgentRunByTokenHashMock.mockResolvedValue({ ...PROBE, runBy: null });
    readAgentRunByIdMock.mockResolvedValue(actorless);
    readAgentRunByContextIdMock.mockImplementation(async (ctx: string) => (ctx === CTX ? actorless : null));
    readAgentRunTokenHashByIdMock.mockResolvedValue("a".repeat(64));
    const res = await POST(makeReq({ user: "hi" }, { ...RUN_BOUND, ...sourceHeaders() }));
    expect(res.status).toBe(200);
    expect(verifyRunExecutedSourceMock).toHaveBeenCalledTimes(1);
    const arg = runResolvedSkillAwareDeterministicLlmTaskMock.mock.calls[0]![0] as {
      cinatraMcpToolOverride?: () => Promise<unknown>;
    };
    expect(typeof arg.cinatraMcpToolOverride).toBe("function");
    expect(await arg.cinatraMcpToolOverride!()).toBeNull();
    expect(resolveAgentRunMcpActorMock).not.toHaveBeenCalled();
    expect(buildLlmMcpServerToolForAgentRunMock).not.toHaveBeenCalled();
    expect(buildLlmMcpServerToolMock).not.toHaveBeenCalled();
    expect(writeDurableRunContextBindingMock).not.toHaveBeenCalled();
  });

  // (b10b) Compatibility: an actor-less run without a source keeps main's road,
  // no override, so the orchestration's own machine fallback serves it.
  it("leaves an actor-less run without a source on the orchestration's machine fallback", async () => {
    const actorless = { ...RUN, runBy: null };
    readAgentRunByTokenHashMock.mockResolvedValue({ ...PROBE, runBy: null });
    readAgentRunByIdMock.mockResolvedValue(actorless);
    readAgentRunByContextIdMock.mockImplementation(async (ctx: string) => (ctx === CTX ? actorless : null));
    const res = await POST(makeReq({ user: "hi" }, RUN_BOUND));
    expect(res.status).toBe(200);
    expect(verifyRunExecutedSourceMock).not.toHaveBeenCalled();
    const arg = runResolvedSkillAwareDeterministicLlmTaskMock.mock.calls[0]![0] as Record<string, unknown>;
    expect(arg).not.toHaveProperty("cinatraMcpToolOverride");
  });
});

/** A bound source whose model step NODE lists no tool if optional and one otherwise (cinatra#6459). */
function modelStepSource(optional: boolean): string {
  const node = (component_type: string, id: string, extra: Record<string, unknown> = {}) => ({ component_type, id, name: id, ...extra });
  const step = node("ApiNode", NODE, {
    url: "{{CINATRA_BASE_URL}}/api/llm-bridge", http_method: "POST", data: {}, outputs: [{ title: "cues", type: "string" }],
    metadata: { cinatra: { riskClass: "read_only", tools: optional ? [] : ["mail_send"],
      ...(optional ? { optional: { tolerates: ["could_not_run"], defaults: { cues: "" } } } : {}) } },
  });
  const edge = (from: string, to: string) => ({ component_type: "ControlFlowEdge", name: `${from}_${to}`,
    from_node: { $component_ref: from }, to_node: { $component_ref: to } });
  return JSON.stringify({
    component_type: "Flow", id: "flow", name: "flow", start_node: { $component_ref: "start" },
    nodes: ["start", NODE, "end"].map((id) => ({ $component_ref: id })),
    control_flow_connections: [edge("start", NODE), edge(NODE, "end")], data_flow_connections: [],
    $referenced_components: { start: node("StartNode", "start", { inputs: [] }), [NODE]: step, end: node("EndNode", "end", { outputs: [] }) },
  });
}

describe("the model bridge uses optional step membership for tool offers (cinatra#6459)", () => {
  const RUN_BOUND = { "x-cinatra-run-token": RUN_TOKEN, "x-cinatra-a2a-context-id": CTX };

  /** The input of the one model call the bridge made. */
  function dispatchInput(): Record<string, unknown> {
    expect(runResolvedSkillAwareDeterministicLlmTaskMock).toHaveBeenCalledTimes(1);
    return runResolvedSkillAwareDeterministicLlmTaskMock.mock.calls[0]![0];
  }

  // (b17) The step's `metadata.cinatra.tools` is not read: the call keeps the default offer.
  it("a verified source-bound step whose flow lists tools keeps every tool, and its list is not read", async () => {
    const { readTrustedOptionalModelStep } = await import("../../../../../packages/agents/src/agent-run-serde");
    readTrustedOptionalModelStepMock.mockImplementation(readTrustedOptionalModelStep);
    readCurrentRunStepToolPolicyMock.mockResolvedValue({ source: modelStepSource(false) });
    readTrustedStepToolDeclarationMock.mockReturnValue({ kind: "declared", tools: ["mail_send"] });
    const res = await POST(makeReq({ user: "hi" }, { ...RUN_BOUND, ...sourceHeaders() }));
    expect(res.status).toBe(200);
    expect(readCurrentRunStepToolPolicyMock).toHaveBeenCalledWith(RUN.id, RUN.orgId, VERIFIED_SOURCE);
    expect(readTrustedStepToolDeclarationMock).not.toHaveBeenCalled();
    expect(listAgentRunServedReadOnlyToolNamesMock).not.toHaveBeenCalled();
    expect(dispatchInput().stepToolPolicy).toEqual({ kind: "undeclared" });
  });

  const builtinTools = ["web_search"];
  it("an optional model step gets the served reads once for both the policy and the server, plus the web search", async () => {
    const { readTrustedOptionalModelStep } = await import("../../../../../packages/agents/src/agent-run-serde");
    readTrustedOptionalModelStepMock.mockImplementation(readTrustedOptionalModelStep);
    readCurrentRunStepToolPolicyMock.mockResolvedValue({ source: modelStepSource(true) });
    const tools = ["objects_get", "objects_list"];
    const own = { type: "mcp", serverLabel: "cinatra", serverUrl: "https://example.test/mcp", allowedTools: tools };
    buildLlmMcpServerToolForAgentRunMock.mockReturnValueOnce(own);
    listAgentRunServedReadOnlyToolNamesMock.mockResolvedValueOnce(tools);
    const res = await POST(makeReq({ user: "hi" }, { ...RUN_BOUND, ...sourceHeaders() }));
    expect(res.status).toBe(200);
    expect(readTrustedOptionalModelStepMock).toHaveBeenCalledWith(modelStepSource(true), NODE);
    const policy = dispatchInput().stepToolPolicy as { ownServer(server: typeof own): boolean };
    expect(policy).toEqual({ kind: "declared", tools, builtinTools, ownServer: expect.any(Function) });
    expect(await selfServerAllowList()).toEqual(tools);
    expect(policy.ownServer(own)).toBe(true);
    expect(policy.ownServer({ ...own })).toBe(false);
    expect(listAgentRunServedReadOnlyToolNamesMock).toHaveBeenCalledExactlyOnceWith(RUN.id);
  });

  it("a failed registration listing leaves no reads on the delegated server", async () => {
    readTrustedOptionalModelStepMock.mockReturnValue(true);
    listAgentRunServedReadOnlyToolNamesMock.mockRejectedValueOnce(new Error("unavailable"));
    const res = await POST(makeReq({ user: "hi" }, { ...RUN_BOUND, ...sourceHeaders() }));
    expect(res.status).toBe(200);
    expect(dispatchInput().stepToolPolicy).toEqual({ kind: "declared", tools: [], builtinTools, ownServer: expect.any(Function) });
    expect(await selfServerAllowList()).toBeNull();
    expect(listAgentRunServedReadOnlyToolNamesMock).toHaveBeenCalledTimes(1);
  });

  // (b17c) A bound source that cannot be read answers the fixed 403, never the default offer.
  it("an unreadable bound source refuses the call", async () => {
    const { readTrustedOptionalModelStep } = await import("../../../../../packages/agents/src/agent-run-serde");
    readTrustedOptionalModelStepMock.mockImplementation(readTrustedOptionalModelStep);
    readCurrentRunStepToolPolicyMock.mockResolvedValue({ source: "not a flow" });
    const res = await POST(makeReq({ user: "hi" }, { ...RUN_BOUND, ...sourceHeaders() }));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(REFUSED);
    expect(listAgentRunServedReadOnlyToolNamesMock).not.toHaveBeenCalled();
    expect(runResolvedSkillAwareDeterministicLlmTaskMock).not.toHaveBeenCalled();
  });

  // (b18)
  it("a verified source-bound step that lists nothing keeps every tool the same way", async () => {
    const res = await POST(makeReq({ user: "hi" }, { ...RUN_BOUND, ...sourceHeaders() }));
    expect(res.status).toBe(200);
    expect(dispatchInput().stepToolPolicy).toEqual({ kind: "undeclared" });
  });

  // (b19)
  it("a run-bound call without a verified source is offered no tool and reads no policy", async () => {
    for (const headers of [RUN_BOUND, { ...RUN_BOUND, ...stepHeaders() }]) {
      vi.clearAllMocks();
      const res = await POST(makeReq({ user: "hi" }, headers));
      expect(res.status).toBe(200);
      expect(dispatchInput().stepToolPolicy).toEqual({ kind: "declared", tools: [] });
      expect(readCurrentRunStepToolPolicyMock).not.toHaveBeenCalled();
    }
  });

  /** The allow-list the product's own tool server was built with for the one model call. */
  async function selfServerAllowList(): Promise<unknown> {
    await invokeOverride();
    expect(buildLlmMcpServerToolForAgentRunMock).toHaveBeenCalledTimes(1);
    return (buildLlmMcpServerToolForAgentRunMock.mock.calls[0] as unknown[])[3];
  }

  // (b19a)
  it("a step whose flow lists tools keeps the product's tool server without a list and reads none", async () => {
    readTrustedStepToolDeclarationMock.mockReturnValue({ kind: "declared", tools: ["mail_send"] });
    listAgentRunServedReadOnlyToolNamesMock.mockResolvedValue(["mail_send", "other_tool"]);
    const res = await POST(makeReq({ user: "hi" }, { ...RUN_BOUND, ...sourceHeaders() }));
    expect(res.status).toBe(200);
    expect(await selfServerAllowList()).toBeNull();
    expect(listAgentRunServedReadOnlyToolNamesMock).not.toHaveBeenCalled();
  });

  // (b19c)
  it("a step that lists nothing keeps the product's tool server without a list and reads none", async () => {
    const res = await POST(makeReq({ user: "hi" }, { ...RUN_BOUND, ...sourceHeaders() }));
    expect(res.status).toBe(200);
    expect(await selfServerAllowList()).toBeNull();
    expect(listAgentRunServedReadOnlyToolNamesMock).not.toHaveBeenCalled();
  });

  // (b20)
  it("a call without a resolved run carries no step policy", async () => {
    const res = await POST(makeReq({ user: "hi" }, { "x-cinatra-a2a-context-id": CTX }));
    expect(res.status).toBe(200);
    expect(dispatchInput()).not.toHaveProperty("stepToolPolicy");
  });

  // (b21)
  it("a verified source that is no longer current when the policy is read is refused with the fixed 403 before any provider", async () => {
    readCurrentRunStepToolPolicyMock.mockRejectedValue(
      Object.assign(new Error("step_tool_run_source_inactive"), { code: "step_tool_run_source_inactive" }));
    const res = await POST(makeReq({ user: "hi" }, { ...RUN_BOUND, ...sourceHeaders() }));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Executing source could not be verified", code: "run_source_mismatch" });
    expect(runResolvedSkillAwareDeterministicLlmTaskMock).not.toHaveBeenCalled();
  });

  // (b22)
  it("a store failure of the policy read answers the fixed 403 and never returns or logs the store's text", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      readCurrentRunStepToolPolicyMock.mockRejectedValue(new Error('relation "secret_table" does not exist'));
      const res = await POST(makeReq({ user: "hi" }, { ...RUN_BOUND, ...sourceHeaders() }));
      const text = await res.text();
      expect(res.status).toBe(403);
      expect(JSON.parse(text)).toEqual({ error: "Executing source could not be verified", code: "run_source_mismatch" });
      expect(text).not.toContain("secret_table");
      expect(JSON.stringify(errors.mock.calls)).not.toContain("secret_table");
      expect(runResolvedSkillAwareDeterministicLlmTaskMock).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  });
});

function setupMedia() {
  const MEDIA = { preferredProvider: "gemini", capabilityRequired: "media_input" };
  const gemini = {
    provider: "gemini" as const,
    // cinatra#5113: what the adapter itself states it accepts (made up).
    mediaInput: { mimeTypes: ["audio/mpeg"], urlHosts: ["media.example.com"] },
    generate: vi.fn(async () => ({ text: "transcript" })),
    uploadFile: vi.fn(async () => ({ id: "files/abc" })),
    generateFromMediaFile: vi.fn(async () => ({ text: "transcript" })),
    deleteFile: vi.fn(async () => undefined),
  };
  let fetchSpy: ReturnType<typeof vi.spyOn> | undefined;
  beforeEach(() => {
    resolveProviderAdapterMock.mockImplementation(async () => gemini);
    fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response(new Uint8Array(64), { status: 200, headers: { "content-type": "audio/mpeg" } }));
  });
  afterEach(() => {
    fetchSpy?.mockRestore();
    gemini.generate.mockReset();
    gemini.generateFromMediaFile.mockReset();
    resolveProviderAdapterMock.mockImplementation(async (provider: LlmProviderId) => ({ provider }));
  });
  return { MEDIA, gemini };
}

// The media roads reach the provider without the text road's
// orchestration. Each provider call of a run (the native-URL generate, the file
// upload and the file generate) is preceded by the same current-source read:
// a run re-dispatched since the entry check is refused with the fixed 403.
describe("a proven model step of a run reads what was picked for its agent (cinatra#5957)", () => {
  type Given = {
    system: string;
    user: string;
    maxSteps: number;
    coreTools?: { system: string; tools: { name: string; execute: (args: unknown) => Promise<unknown> }[] };
  };
  const call = async (headers: Record<string, string>, body: Record<string, unknown> = {}) => {
    const res = await POST(
      makeReq({ user: "hi", ...body }, { "x-cinatra-run-token": RUN_TOKEN, "x-cinatra-a2a-context-id": CTX, ...headers }),
    );
    expect(res.status).toBe(200);
    return runResolvedSkillAwareDeterministicLlmTaskMock.mock.calls[0]![0] as unknown as Given;
  };
  beforeEach(() => {
    picked.items = [{ item: "c1", title: "Acme voice", type: "Brand voice", mime: "text/markdown" }];
    picked.described = [];
    picked.read = [];
  });

  it("gets the list and the tool, which reads for the run of the request", async () => {
    const given = await call(sourceHeaders(), { toolbox_ids: [], max_steps: 1 });
    expect(picked.described).toEqual([RUN.id]);
    expect(given.coreTools?.system).toContain('{"item":"c1","title":"Acme voice","type":"Brand voice","form":"text/markdown"}');
    expect(given.coreTools?.tools.map((tool) => tool.name)).toEqual(["context_read"]);
    // Nothing of the content stands in the request.
    expect(picked.read).toEqual([]);
    expect(await given.coreTools!.tools[0]!.execute({ item: "c1", runId: OTHER_RUN.id })).toMatchObject({ text: "The words inside." });
    expect(picked.read).toEqual([expect.objectContaining({ runId: RUN.id, item: "c1" })]);
  });

  it("gets a round for each part of a long item", async () => {
    expect((await call(sourceHeaders(), { max_steps: 1 })).maxSteps).toBe(20);
  });

  // red-first-pin: keeps its own rounds when nothing was picked
  it("keeps its own rounds when nothing was picked", async () => {
    picked.items = [];
    const given = await call(sourceHeaders(), { max_steps: 3 });
    expect(given).not.toHaveProperty("coreTools");
    expect(given.maxSteps).toBe(3);
  });

  // red-first-pin: gets neither when its source is not proven
  it("gets neither when its source is not proven", async () => {
    expect(await call(stepHeaders())).not.toHaveProperty("coreTools");
    expect(picked.described).toEqual([]);
  });
});

describe("the model bridge's media roads read the current source before each provider call", () => {
  const RUN_BOUND = { "x-cinatra-run-token": RUN_TOKEN, "x-cinatra-a2a-context-id": CTX };
  const { MEDIA, gemini } = setupMedia();
  const STALE = () => Object.assign(new Error("step_tool_run_source_inactive"), { code: "step_tool_run_source_inactive" });

  // (b23)
  it("a native-URL call of a run whose source is no longer current is refused with the fixed 403 before the provider", async () => {
    readCurrentRunStepToolPolicyMock.mockRejectedValue(STALE());
    const res = await POST(makeReq({ user: "t", cinatra_llm: MEDIA, media: { url: "https://media.example.com/watch?v=abc" } },
      { ...RUN_BOUND, ...sourceHeaders() }));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(REFUSED);
    expect(readCurrentRunStepToolPolicyMock).toHaveBeenCalledWith(RUN.id, RUN.orgId, VERIFIED_SOURCE);
    expect(gemini.generate).not.toHaveBeenCalled();
  });

  // (b24)
  it("a file call of a run whose source is no longer current is refused before the upload", async () => {
    readCurrentRunStepToolPolicyMock.mockRejectedValue(STALE());
    const res = await POST(makeReq({ user: "t", cinatra_llm: MEDIA, media: { url: "https://example.com/clip.mp3" } },
      { ...RUN_BOUND, ...sourceHeaders() }));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(REFUSED);
    expect(gemini.uploadFile).not.toHaveBeenCalled();
    expect(gemini.generateFromMediaFile).not.toHaveBeenCalled();
  });

  // (b25)
  it("a file call whose run is re-dispatched after the upload is refused before the provider transcribes it", async () => {
    readCurrentRunStepToolPolicyMock.mockResolvedValueOnce({ source: "bound-source-under-test" }).mockRejectedValueOnce(STALE());
    const res = await POST(makeReq({ user: "t", cinatra_llm: MEDIA, media: { url: "https://example.com/clip.mp3" } },
      { ...RUN_BOUND, ...sourceHeaders() }));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(REFUSED);
    expect(gemini.uploadFile).toHaveBeenCalledTimes(1);
    expect(gemini.generateFromMediaFile).not.toHaveBeenCalled();
    expect(gemini.deleteFile).toHaveBeenCalledTimes(1);
  });

  // (b26)
  it("a media call of a run whose source stays current reaches the provider after each read", async () => {
    readTrustedOptionalModelStepMock.mockReturnValue(true);
    const yt = await POST(makeReq({ user: "t", cinatra_llm: MEDIA, media: { url: "https://media.example.com/watch?v=abc" } },
      { ...RUN_BOUND, ...sourceHeaders() }));
    expect(yt.status).toBe(200);
    expect(listAgentRunServedReadOnlyToolNamesMock).not.toHaveBeenCalled();
    expect(gemini.generate).toHaveBeenCalledTimes(1);
    expect(readCurrentRunStepToolPolicyMock).toHaveBeenCalledTimes(1);
    vi.clearAllMocks();
    const file = await POST(makeReq({ user: "t", cinatra_llm: MEDIA, media: { url: "https://example.com/clip.mp3" } },
      { ...RUN_BOUND, ...sourceHeaders() }));
    expect(file.status).toBe(200);
    expect(listAgentRunServedReadOnlyToolNamesMock).not.toHaveBeenCalled();
    expect(gemini.generateFromMediaFile).toHaveBeenCalledTimes(1);
    expect(readCurrentRunStepToolPolicyMock).toHaveBeenCalledTimes(2);
  });

  // (b27) cinatra#5113: the media roads are chosen by the declaration, so a
  // provider that declares media_input under another provider id gets the same
  // reads before each provider call and the same refusal.
  it("a declared media provider under another provider id takes the media road and is refused after the upload when its run is re-dispatched", async () => {
    const generatedOpenAi = (await generatedLlmProviderDeclarationEntries()).filter(
      (e) => e.declaration.provider === "openai",
    );
    recordLlmProviderDeclarations(generatedOpenAi)();
    const clearMadeUp = recordLlmProviderDeclarations([
      {
        packageName: "@example-org/made-up-openai-media-connector",
        declaration: madeUpLlmProviderDeclaration("openai", { media_input: true, native_mcp: "native" }),
      },
    ]);
    const declared = {
      provider: "openai",
      mediaInput: { mimeTypes: ["audio/mpeg"] },
      generate: vi.fn(async () => ({ text: "transcript" })),
      uploadFile: vi.fn(async () => ({ id: "made-up-file-ref" })),
      generateFromMediaFile: vi.fn(async () => ({ text: "transcript" })),
      deleteFile: vi.fn(async () => undefined),
    };
    resolveProviderAdapterMock.mockImplementation((async () => declared) as never);
    try {
      readCurrentRunStepToolPolicyMock.mockResolvedValueOnce({ source: "bound-source-under-test" }).mockRejectedValueOnce(STALE());
      const res = await POST(makeReq(
        { user: "t", cinatra_llm: { preferredProvider: "openai", capabilityRequired: "media_input" }, media: { url: "https://example.com/clip.mp3" } },
        { ...RUN_BOUND, ...sourceHeaders() }));
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual(REFUSED);
      expect(readCurrentRunStepToolPolicyMock).toHaveBeenCalledTimes(2);
      expect(readCurrentRunStepToolPolicyMock).toHaveBeenNthCalledWith(2, RUN.id, RUN.orgId, VERIFIED_SOURCE);
      expect(declared.uploadFile).toHaveBeenCalledTimes(1);
      expect(declared.generateFromMediaFile).not.toHaveBeenCalled();
      expect(declared.deleteFile).toHaveBeenCalledTimes(1);
      expect(runResolvedSkillAwareDeterministicLlmTaskMock).not.toHaveBeenCalled();
    } finally {
      readCurrentRunStepToolPolicyMock.mockReset();
      clearMadeUp();
      recordLlmProviderDeclarations(generatedOpenAi);
    }
  });
});

// Leave the module registry as this file found it.
afterAll(() => {
  vi.doUnmock("server-only");
  vi.doUnmock("@cinatra-ai/a2a");
  vi.doUnmock("@cinatra-ai/llm");
  vi.doUnmock("@cinatra-ai/agents/store");
  vi.doUnmock("@/lib/agent-run-context-durable");
  vi.doUnmock("@/lib/a2a-auth");
  vi.doUnmock("@cinatra-ai/skills");
  vi.doUnmock("@/lib/agents-store");
  vi.doUnmock("@/lib/agent-run-mcp-actor-token");
  vi.doUnmock("@/lib/agent-run-actor-resolve");
  vi.doUnmock("@/lib/mcp-server");
  vi.doUnmock("@cinatra-ai/agents");
  vi.resetModules();
});

// cinatra#6472: the answer of a proven model step goes to the recorder, which keeps it only for a step that files it.
describe("the answer of a model step is recorded for the step that files it", () => {
  const RUN_BOUND = { "x-cinatra-run-token": RUN_TOKEN, "x-cinatra-a2a-context-id": CTX };
  beforeEach(() => {
    filedAnswerOutputsMock.mockReturnValue(["draft"]);
    openModelStepAnswerMock.mockReset().mockResolvedValue("invocation-1");
    rememberFiledAnswerMock.mockReset().mockResolvedValue(undefined);
    runResolvedSkillAwareDeterministicLlmTaskMock.mockClear();
    runResolvedSkillAwareDeterministicLlmTaskMock.mockResolvedValue({ text: '{"draft":"the text"}', artifacts: [] });
  });

  it("hands over the context, the proven step, the bound source and the answer, and answers the step unchanged", async () => {
    const res = await POST(makeReq({ user: "hi" }, { ...RUN_BOUND, ...sourceHeaders() }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ draft: "the text" });
    expect(rememberFiledAnswerMock).toHaveBeenCalledWith({ source: "bound-source-under-test", contextId: CTX,
      executionAttemptId: ATTEMPT, stepId: NODE, invocation: "invocation-1", answer: { draft: "the text" } });
  });

  // The opening removes an earlier answer, so only a call whose signature and expiry hold may send it.
  async function expectRefusedUnopened(headers: Record<string, string>) {
    expect((await POST(makeReq({ user: "hi" }, { ...RUN_BOUND, ...headers }))).status).toBe(403);
    expect(openModelStepAnswerMock).not.toHaveBeenCalled();
    expect(rememberFiledAnswerMock).not.toHaveBeenCalled();
  }

  // red-first-pin: a source-bound call without a signature opens nothing
  it("a source-bound call without a signature opens nothing", async () => {
    await expectRefusedUnopened({ ...sourceHeaders(), "x-cinatra-step-attestation": "" });
  });

  // red-first-pin: a source-bound call signed with another key opens nothing
  it("a source-bound call signed with another key opens nothing", async () => {
    await expectRefusedUnopened(sourceHeaders({ key: "wrong" }));
  });

  // red-first-pin: a source-bound call whose signature is for another step opens nothing
  it("a source-bound call whose signature is for another step opens nothing", async () => {
    await expectRefusedUnopened({ ...sourceHeaders({ node: "other-step" }), "x-cinatra-step-node": NODE });
  });

  // red-first-pin: a source-bound call whose signature expired opens nothing
  it("a source-bound call whose signature expired opens nothing", async () => {
    const past = Date.now() - 3_600_000;
    const clock = vi.spyOn(Date, "now").mockReturnValueOnce(past);
    const expired = sourceHeaders();
    clock.mockRestore();
    await expectRefusedUnopened(expired);
  });

  // red-first-pin: a source-bound call without bridge authorization opens nothing
  it("a source-bound call without bridge authorization opens nothing", async () => {
    await expectRefusedUnopened({ ...sourceHeaders(), "x-cinatra-bridge-token": "" });
  });

  // red-first-pin: records nothing for a call without a verified source
  it("records nothing for a call without a verified source", async () => {
    expect((await POST(makeReq({ user: "hi" }, RUN_BOUND))).status).toBe(200);
    expect((await POST(makeReq({ user: "hi" }, { ...RUN_BOUND, ...stepHeaders() }))).status).toBe(200);
    expect(openModelStepAnswerMock).not.toHaveBeenCalled();
    expect(rememberFiledAnswerMock).not.toHaveBeenCalled();
  });

  // red-first-pin: a record that cannot be written does not fail the model step
  it("a record that cannot be written does not fail the model step", async () => {
    rememberFiledAnswerMock.mockRejectedValue(new Error("the record store is down under test"));
    const res = await POST(makeReq({ user: "hi" }, { ...RUN_BOUND, ...sourceHeaders() }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ draft: "the text" });
  });

  it("records plain text under the output key the step receives", async () => {
    runResolvedSkillAwareDeterministicLlmTaskMock.mockResolvedValueOnce({ text: "plain text", artifacts: [] });
    const res = await POST(makeReq({ user: "hi" }, { ...RUN_BOUND, ...sourceHeaders() }));
    const answer = await res.json();
    expect(answer).toEqual({ output: "plain text" });
    expect(rememberFiledAnswerMock).toHaveBeenCalledWith(expect.objectContaining({ answer }));
  });

  it.each([
    { withSkills: false, extra: {} },
    { withSkills: true, extra: { skillSelection: { droppedSkillIds: ["extra"], selectionReason: "limit" } } },
  ])("records the text fallback for an answer too deep to serialize (skill selection: $withSkills)", async ({ extra }) => {
    const text = '{"draft":"the text","other":' + "[".repeat(200000) + "0" + "]".repeat(200000) + "}";
    runResolvedSkillAwareDeterministicLlmTaskMock.mockResolvedValueOnce({ text, artifacts: [], ...extra });
    const res = await POST(makeReq({ user: "hi" }, { ...RUN_BOUND, ...sourceHeaders() }));
    expect(res.status).toBe(200);
    const { output, ...rest } = await res.json();
    expect(output === text).toBe(true);
    expect(rest).toEqual(extra);
    expect(rememberFiledAnswerMock).toHaveBeenCalledTimes(1);
    const { output: recorded, ...fields } = rememberFiledAnswerMock.mock.calls[0][0].answer as Record<string, unknown>;
    expect(recorded === output).toBe(true);
    expect(fields).toEqual(rest);
  });

  it.each([
    { text: '{"draft":1e400}', draft: null },
    { text: '{"draft":{"value":1e400}}', draft: { value: null } },
  ])("records the null returned for an overflowing number in $text", async ({ text, draft }) => {
    runResolvedSkillAwareDeterministicLlmTaskMock.mockResolvedValueOnce({ text, artifacts: [] });
    const res = await POST(makeReq({ user: "hi" }, { ...RUN_BOUND, ...sourceHeaders() }));
    const answer = await res.json();
    expect(answer).toEqual({ draft });
    expect(rememberFiledAnswerMock).toHaveBeenCalledWith(expect.objectContaining({ answer }));
  });

  it("records a non-object answer with the step's output and skill selection", async () => {
    const skillSelection = { droppedSkillIds: ["extra"], selectionReason: "limit" };
    const result = { text: '"the draft"', artifacts: [], skillSelection };
    runResolvedSkillAwareDeterministicLlmTaskMock.mockResolvedValueOnce(result);
    const res = await POST(makeReq({ user: "hi" }, { ...RUN_BOUND, ...sourceHeaders() }));
    const answer = await res.json();
    expect(answer).toEqual({ output: "the draft", skillSelection });
    expect(rememberFiledAnswerMock).toHaveBeenCalledWith(expect.objectContaining({ answer }));
  });

  const open_output_schema = {
    type: "object", properties: { draft: { type: "object" } }, required: ["draft"], additionalProperties: false,
  };

  it("records the open output as returned after dropping undeclared fields", async () => {
    runResolvedSkillAwareDeterministicLlmTaskMock.mockResolvedValueOnce({
      text: '{"draft":{"title":"First"},"extra":1}', artifacts: [],
    });
    const res = await POST(makeReq({ user: "hi", open_output_schema }, { ...RUN_BOUND, ...sourceHeaders() }));
    expect(res.status).toBe(200);
    const answer = await res.json();
    expect(answer).toEqual({ draft: { title: "First" } });
    expect(rememberFiledAnswerMock).toHaveBeenCalledWith(expect.objectContaining({ answer }));
  });

  // red-first-pin: records nothing when the answer does not match the open output
  it("records nothing when the answer does not match the open output", async () => {
    const res = await POST(makeReq({ user: "hi", open_output_schema }, { ...RUN_BOUND, ...sourceHeaders() }));
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ code: "STEP_OUTPUT_MISMATCH" });
    expect(rememberFiledAnswerMock).not.toHaveBeenCalled();
  });

  // Opening clears the answer. Only the call that opened last can fill it.
  it.each(["fails", "answers"])("an older call opens after a newer answer and then %s", async (outcome) => {
    let current = 0;
    let stored: unknown;
    openModelStepAnswerMock.mockImplementation(async () => {
      stored = undefined;
      return String(++current);
    });
    rememberFiledAnswerMock.mockImplementation(async ({ invocation, answer }) => {
      if (invocation === String(current)) stored = answer;
    });

    const reached = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    readAgentRunByTokenHashMock.mockImplementationOnce(async () => {
      reached.resolve();
      await resume.promise;
      return PROBE;
    });
    const ask = () => POST(makeReq({ user: "hi" }, { ...RUN_BOUND, ...sourceHeaders() }));
    const older = ask();
    await reached.promise;
    const newer = await ask();
    const during = stored;
    const model = runResolvedSkillAwareDeterministicLlmTaskMock;
    if (outcome === "fails") model.mockRejectedValueOnce(new Error("model failed"));
    else model.mockResolvedValueOnce({ text: '{"draft":"older"}', artifacts: [] });
    resume.resolve();
    const result = await older;
    expect(await newer.json()).toEqual({ draft: "the text" });
    expect(during).toEqual({ draft: "the text" });
    expect(current).toBe(2);
    expect(result.status).toBe(outcome === "fails" ? 500 : 200);
    expect(stored).toEqual(outcome === "fails" ? undefined : { draft: "older" });
  });

  describe("the three roads", () => {
    const { MEDIA, gemini } = setupMedia();
    const nativeUrl = "https://media.example.com/watch?v=abc";
    const fileUrl = "https://example.com/clip.mp3";
    const ask = (url: string) => POST(makeReq({ user: "t", cinatra_llm: MEDIA, media: { url }, completed_error_codes: ["EMPTY"] },
      { ...RUN_BOUND, ...sourceHeaders() }));
    const record = { source: "bound-source-under-test", contextId: CTX, executionAttemptId: ATTEMPT, stepId: NODE };

    it("records the native-URL text after the model answers", async () => {
      const res = await ask(nativeUrl);
      expect(res.status).toBe(200);
      const answer = await res.json();
      expect(answer).toEqual({ text: "transcript" });
      expect(rememberFiledAnswerMock).toHaveBeenCalledWith({ ...record, invocation: "invocation-1", answer });
      expect(gemini.generate).toHaveBeenCalledBefore(rememberFiledAnswerMock);
    });

    const roads = ["native URL", "file", "general"] as const;
    type Road = (typeof roads)[number];
    const request = (road: Road) => makeReq(road === "general" ? { user: "hi" } : {
      user: "t", cinatra_llm: MEDIA, media: { url: road === "file" ? fileUrl : nativeUrl },
    }, { ...RUN_BOUND, ...sourceHeaders() });

    const operations = [gemini.uploadFile, gemini.generate, gemini.generateFromMediaFile,
      runResolvedSkillAwareDeterministicLlmTaskMock];

    describe("a silent answer store (cinatra#6472)", () => {
      const bound = MODEL_STEP_ANSWER_LIMIT_MS + 1_000;
      const sockets: net.Socket[] = [];
      const commands: string[] = [];
      let server: net.Server;

      afterEach(() => {
        __disconnectModelStepAnswer();
        for (const socket of sockets) socket.destroy();
        if (server?.listening) server.close();
        sockets.length = commands.length = 0;
        vi.unstubAllEnvs();
      });

      async function listen(mode: "silent" | "open") {
        server = net.createServer((socket) => {
          sockets.push(socket);
          socket.on("error", () => {});
          // Keep the first bulk string of each RESP array, even across packets.
          let pending = "";
          socket.on("data", (chunk) => {
            pending += chunk.toString();
            let match;
            while ((match = /\*\d+\r\n\$\d+\r\n(\w+)\r\n/.exec(pending))) {
              pending = pending.slice(match.index + match[0].length);
              const command = match[1]!.toUpperCase();
              commands.push(command);
              if (mode === "silent") continue;
              if (command === "CLIENT" || command === "SET") socket.write("+OK\r\n");
              if (command === "INFO") socket.write("$11\r\nloading:0\r\n\r\n");
            }
          });
        });
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const { port } = server.address() as net.AddressInfo;
        vi.stubEnv("REDIS_URL", "redis://127.0.0.1:" + port);
        openModelStepAnswerMock.mockImplementation(openModelStepAnswer);
        rememberFiledAnswerMock.mockImplementation(async ({ contextId, executionAttemptId, stepId, invocation }) => {
          await rememberModelStepAnswer(contextId, executionAttemptId, stepId, invocation, { draft: "a".repeat(64) });
        });
      }

      // The model answers immediately, so the same instant marks both ends of its call.
      async function askAndTime(road: Road) {
        const model = road === "general" ? runResolvedSkillAwareDeterministicLlmTaskMock
          : road === "file" ? gemini.generateFromMediaFile : gemini.generate;
        const answer = road === "general" ? { draft: "the text" } : { text: "transcript" };
        const text = road === "general" ? JSON.stringify(answer) : "transcript";
        let asked = NaN;
        model.mockImplementationOnce(async () => {
          asked = performance.now();
          return { text, artifacts: [] };
        });
        const start = performance.now();
        const res = await POST(request(road));
        const end = performance.now();
        expect(model).toHaveBeenCalledTimes(1);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual(answer);
        return { before: asked - start, after: end - asked };
      }

      it.each(roads)("asks the model in time on the %s road when nobody files the answer", async (road) => {
        await listen("silent");
        filedAnswerOutputsMock.mockReturnValue([]);
        expect((await askAndTime(road)).before).toBeLessThanOrEqual(bound);
        expect(sockets.length).toBeGreaterThan(0);
      });

      it.each(roads)("refuses a filed step in time before any provider operation on the %s road", async (road) => {
        await listen("silent");
        const start = performance.now();
        const res = await POST(request(road));
        expect(performance.now() - start).toBeLessThanOrEqual(bound);
        expect(sockets.length).toBeGreaterThan(0);
        expect(res.status).toBe(503);
        expect(await res.json()).toMatchObject({ code: "filed_answer_unavailable" });
        for (const operation of operations) expect(operation).not.toHaveBeenCalled();
      });

      it.each(roads)("returns the %s answer in time when the store goes silent after opening", async (road) => {
        await listen("open");
        expect((await askAndTime(road)).after).toBeLessThanOrEqual(bound);
        expect(commands).toContain("EVAL");
      });
    });

    it.each(roads)("opens once before checking the attempt on the %s road and fills that invocation", async (road) => {
      const res = await POST(request(road));
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/json");
      expect(openModelStepAnswerMock).toHaveBeenCalledTimes(1);
      expect(openModelStepAnswerMock).toHaveBeenCalledWith(CTX, ATTEMPT, NODE);
      expect(openModelStepAnswerMock).toHaveBeenCalledBefore(verifyRunExecutedSourceMock);
      const model = road === "general" ? runResolvedSkillAwareDeterministicLlmTaskMock
        : road === "file" ? gemini.generateFromMediaFile : gemini.generate;
      if (road === "file") expect(openModelStepAnswerMock).toHaveBeenCalledBefore(gemini.uploadFile);
      expect(openModelStepAnswerMock).toHaveBeenCalledBefore(model);
      expect(model).toHaveBeenCalledBefore(rememberFiledAnswerMock);
      expect(rememberFiledAnswerMock).toHaveBeenCalledExactlyOnceWith({ ...record, invocation: "invocation-1", answer: await res.json() });
    });

    it.each(roads)("a failed opening stops the %s road before any provider operation", async (road) => {
      openModelStepAnswerMock.mockRejectedValue(new Error("store unavailable"));
      const res = await POST(request(road));
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ code: "filed_answer_unavailable" });
      for (const operation of operations) expect(operation).not.toHaveBeenCalled();
      expect(rememberFiledAnswerMock).not.toHaveBeenCalled();
    });

    it.each(roads)("a failed opening leaves the %s answer unchanged when nobody files it", async (road) => {
      filedAnswerOutputsMock.mockReturnValue([]);
      openModelStepAnswerMock.mockRejectedValue(new Error("store unavailable"));
      const res = await POST(request(road));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(road === "general" ? { draft: "the text" } : { text: "transcript" });
      expect(openModelStepAnswerMock).toHaveBeenCalledWith(CTX, ATTEMPT, NODE);
      expect(rememberFiledAnswerMock).not.toHaveBeenCalled();
    });

    it.each(roads)("refuses the %s call if the attempt changes while the opening waits", async (road) => {
      openModelStepAnswerMock.mockImplementationOnce(async () => {
        await Promise.resolve();
        verifyRunExecutedSourceMock.mockRejectedValue(new Error("stale"));
        return "invocation-1";
      });
      const res = await POST(request(road));
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual(REFUSED);
      for (const operation of operations) expect(operation).not.toHaveBeenCalled();
      expect(rememberFiledAnswerMock).not.toHaveBeenCalled();
    });

    // red-first-pin: records nothing for a declared failure on the native-URL road
    it("records nothing for a declared failure on the native-URL road", async () => {
      gemini.generate.mockResolvedValueOnce({ text: '{"error":{"code":"FAILED"}}' });
      expect((await ask(nativeUrl)).status).toBe(422);
      expect(rememberFiledAnswerMock).not.toHaveBeenCalled();
    });

    // red-first-pin: records nothing for a declared failure on the file road
    it("records nothing for a declared failure on the file road", async () => {
      gemini.generateFromMediaFile.mockResolvedValueOnce({ text: '{"error":{"code":"FAILED"}}' });
      expect((await ask(fileUrl)).status).toBe(422);
      expect(rememberFiledAnswerMock).not.toHaveBeenCalled();
    });

    // red-first-pin: records nothing when the read after the upload is refused
    it("records nothing when the read after the upload is refused", async () => {
      gemini.uploadFile.mockImplementationOnce(async () => {
        readCurrentRunStepToolPolicyMock.mockRejectedValue(new Error("stale"));
        return { id: "files/abc" };
      });
      expect((await ask(fileUrl)).status).toBe(403);
      expect(gemini.uploadFile).toHaveBeenCalledTimes(1);
      expect(rememberFiledAnswerMock).not.toHaveBeenCalled();
    });

    // red-first-pin: a record that cannot be written leaves the media answer unchanged
    it("a record that cannot be written leaves the media answer unchanged", async () => {
      rememberFiledAnswerMock.mockRejectedValueOnce(new Error("the record store is down under test"));
      const res = await ask(nativeUrl);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ text: "transcript" });
    });
  });
});

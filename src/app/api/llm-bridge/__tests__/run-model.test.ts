/**
 * cinatra#6978: a run keeps the provider and model it started with, on the text road and on the media road. The store's
 * own behaviour (one winner of two calls at once, rows that go with their run) is proven on a real database in
 * packages/agents/src/__tests__/run-model-store.integration.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

type Runtime = { provider: string; model: string };

const llm = vi.hoisted(() => ({
  runTask: vi.fn(async (_input: Record<string, unknown>) => ({ text: "ok", artifacts: [] })),
  resolveAdapter: vi.fn(),
  resolveRuntime: vi.fn(),
}));
/** The run of the calls; every test has its own, so nothing is kept from another. */
const RUN = { id: "run-0", orgId: "org-1", runBy: null, templateId: "tpl", sourceType: null, projectId: null };

vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/llm", () => ({
  runResolvedSkillAwareDeterministicLlmTask: llm.runTask,
  resolveProviderAdapter: llm.resolveAdapter,
  resolveConfiguredLlmRuntime: llm.resolveRuntime,
  resolveImplicitGlobalProviderOrder: () => ({ providers: ["one"], storedProvider: "one", policy: "exact" }),
  createLocalSkillShellTool: () => null,
  buildLlmMcpServerToolForAgentRun: () => null,
  buildLlmMcpServerTool: async () => null,
  PreferredProviderUnavailableError: class extends Error {},
}));
vi.mock("@/lib/a2a-auth", () => ({ verifyLangGraphBridgeToken: async () => ({ ok: false }) }));
vi.mock("@/lib/agents-store", () => ({ getAssignedSkillIdsForAgent: async () => [] }));
vi.mock("@/lib/agent-run-actor-resolve", () => ({ resolveAgentRunMcpActor: async () => null }));
vi.mock("@cinatra-ai/skills", () => ({
  resolveDeclaredSkillEdgeForExtensionDir: async () => null,
  getCustomSkillForCurrentUserAndAgent: async () => null,
}));
vi.mock("@cinatra-ai/agents/llm-provider-policy", () => ({ canProviderSatisfyCapability: (_provider: string, capability: string) => capability === "media_input" }));
vi.mock("@cinatra-ai/agents", async () => {
  const { z } = await import("zod");
  return {
    publishCallAllowed: async () => true,
    readAgentRunByContextId: async () => null,
    readAgentRunByTokenHash: async () => RUN,
    readAgentRunById: async () => RUN,
    readAgentRunTokenHashById: async () => null,
    readAgentTemplateById: async () => null,
    resolveRunExecutionEnvironment: () => ({ kind: "none" }),
    resolvePinnedRunSnapshot: async () => null,
    readAgentTemplateVersionById: async () => null,
    readAgentTemplateVersionBySemver: async () => null,
    PinnedRunSnapshotUnreachableError: class extends Error {},
    canProviderSatisfyCapability: () => true,
    describeCapabilityRequirement: () => "",
    LLM_PROVIDERS: ["one", "two"],
    LLM_CAPABILITIES: ["media_input"],
    ALLOWED_MODEL_IDS: { one: ["fixed"], two: ["fixed"] },
    OasCinatraLlmSchema: z
      .object({
        preferredProvider: z.string().optional(),
        preferredModel: z.string().optional(),
        capabilityRequired: z.string().optional(),
      })
      .optional(),
  };
});

/** What each provider's default model is right now; null: the provider is not connected. */
let latest: Record<string, string | null>;
let instanceDefault: string;
const generate = vi.fn(async (_input: { model?: string }) => ({ text: "ok" }));

async function call(body: Record<string, unknown> = {}, token: string | null = "run-token") {
  const { POST } = await import("../route");
  const res = await POST(
    new Request("http://localhost:3000/api/llm-bridge", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-cinatra-bridge-token": "bridge-token",
        ...(token ? { "x-cinatra-run-token": token } : {}),
      },
      body: JSON.stringify({ user: "hi", ...body }),
    }),
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/** The provider and model of the last text call, as the orchestration layer receives them. */
const sent = () => {
  const input = llm.runTask.mock.calls.at(-1)![0] as { runtime: Runtime; preferredProvider?: string; preferredModel?: string; model?: string };
  return { provider: input.preferredProvider ?? input.runtime.provider, model: input.preferredModel ?? input.model };
};

beforeEach(() => {
  vi.clearAllMocks();
  RUN.id = `run-${Number(RUN.id.slice(4)) + 1}`;
  process.env.CINATRA_BRIDGE_TOKEN = "bridge-token";
  latest = { one: "big-1", two: "other-1" };
  instanceDefault = "one";
  llm.resolveAdapter.mockImplementation(async (provider: string) =>
    latest[provider]
      ? { provider, defaultModel: latest[provider], generate, mediaInput: { mimeTypes: [], urlHosts: ["video.example"] } }
      : null,
  );
  llm.resolveRuntime.mockImplementation(async (input?: { preferredProviders?: string[] }) => {
    const provider = input?.preferredProviders?.[0] ?? instanceDefault;
    return latest[provider] ? { provider, model: latest[provider] } : null;
  });
  llm.runTask.mockResolvedValue({ text: "ok", artifacts: [] });
});

describe("the model of a run (cinatra#6978)", () => {
  it("stays the one of its first call when a newer model appears or the default provider changes", async () => {
    expect((await call()).status).toBe(200);
    expect(sent()).toEqual({ provider: "one", model: "big-1" });
    latest.one = "big-2";
    await call();
    expect(sent()).toEqual({ provider: "one", model: "big-1" });
    instanceDefault = "two";
    await call();
    expect(sent()).toEqual({ provider: "one", model: "big-1" });
  });

  it("stays the same for a step that names its provider", async () => {
    const step = { cinatra_llm: { preferredProvider: "two" } };
    await call(step);
    latest.two = "other-2";
    await call(step);
    expect(sent()).toEqual({ provider: "two", model: "other-1" });
  });

  it("is neither read nor written by a call that names its own model", async () => {
    await call({ cinatra_llm: { preferredProvider: "one", preferredModel: "fixed" } });
    expect(sent()).toEqual({ provider: "one", model: "fixed" });
    latest.one = "big-2";
    await call();
    expect(sent()).toEqual({ provider: "one", model: "big-2" });
    await call({ cinatra_llm: { preferredProvider: "one", preferredModel: "fixed" } });
    expect(sent()).toEqual({ provider: "one", model: "fixed" });
    latest.one = "big-3";
    await call();
    expect(sent()).toEqual({ provider: "one", model: "big-2" });
  });

  it("is not kept for a call without a run", async () => {
    await call({}, null);
    expect(sent()).toEqual({ provider: "one", model: undefined });
    latest.one = "big-2";
    await call();
    expect(sent()).toEqual({ provider: "one", model: "big-2" });
  });

  it("stays the same on the media road", async () => {
    const step = {
      cinatra_llm: { preferredProvider: "two", capabilityRequired: "media_input" },
      media: { url: "https://video.example/a", kind: "url" },
    };
    expect((await call(step)).status).toBe(200);
    latest.two = "other-2";
    await call(step);
    expect(generate.mock.calls.map(([input]) => input.model)).toEqual(["other-1", "other-1"]);
  });

  it("ends the run with a plain sentence when the provider no longer offers it", async () => {
    await call();
    latest.one = "big-2";
    llm.runTask.mockRejectedValue(Object.assign(new Error("model big-1 was not found"), { status: 404 }));
    const answer = await call();
    expect(answer.status).toBe(503);
    expect(answer.body).toMatchObject({ code: "RUN_MODEL_WITHDRAWN", provider: "one", model: "big-1" });
    expect(answer.body.message).toContain('This run started with the model "big-1"');
    llm.runTask.mockResolvedValue({ text: "ok", artifacts: [] });
    await call();
    expect(sent()).toEqual({ provider: "one", model: "big-1" });
  });

  it("answers another failure as before", async () => {
    llm.runTask.mockRejectedValue(Object.assign(new Error("file f1 was not found"), { status: 404 }));
    expect((await call()).status).toBe(500);
  });

  it("names the kept provider when it is not connected any more", async () => {
    await call();
    latest.one = null;
    instanceDefault = "two";
    const answer = await call();
    expect(answer.status).toBe(503);
    expect(answer.body).toMatchObject({ code: "NO_LLM_PROVIDER", provider: "one" });
  });
});

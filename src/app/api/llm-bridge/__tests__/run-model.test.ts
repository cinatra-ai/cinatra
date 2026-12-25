/**
 * cinatra#6978: a run keeps, per provider, the model of its first call, on the text road and on the media road. Which
 * provider answers a call is not concerned. The store's own behaviour (the first model stays, also of calls at once; the
 * row goes with its run) is proven on a real database in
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

const store = vi.hoisted(() => ({ keepRunModel: vi.fn() }));
vi.mock("@cinatra-ai/agents/run-model-store", async (original) => {
  const { keepRunModel } = await original<typeof import("@cinatra-ai/agents/run-model-store")>();
  const { readRunModel } = await original<typeof import("@cinatra-ai/agents/run-model-store")>();
  return { readRunModel, keepRunModel: store.keepRunModel.mockImplementation(keepRunModel) };
});
vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/llm", () => ({
  runResolvedSkillAwareDeterministicLlmTask: llm.runTask,
  resolveProviderAdapter: llm.resolveAdapter,
  resolveConfiguredLlmRuntime: llm.resolveRuntime,
  resolveImplicitGlobalProviderOrder: () => ({ providers: ["one"], storedProvider: "one", policy: "exact" }),
  createLocalSkillShellTool: () => null,
  buildLlmMcpServerToolForAgentRun: () => null,
  buildLlmMcpServerTool: async () => null,
  PreferredProviderUnavailableError: class extends Error {
    constructor(
      readonly requestedProvider: string,
      readonly reason: string,
    ) {
      super(reason);
    }
  },
}));
vi.mock("@/lib/a2a-auth", () => ({ verifyLangGraphBridgeToken: async () => ({ ok: false }) }));
vi.mock("@/lib/agents-store", () => ({ getAssignedSkillIdsForAgent: async () => [] }));
vi.mock("@/lib/agent-run-actor-resolve", () => ({ resolveAgentRunMcpActor: async () => null }));
vi.mock("@cinatra-ai/skills", () => ({
  resolveDeclaredSkillEdgeForExtensionDir: async () => null,
  getCustomSkillForCurrentUserAndAgent: async () => null,
}));
vi.mock("@cinatra-ai/agents/llm-provider-policy", () => ({ canProviderSatisfyCapability: (provider: string, _capability: string) => provider !== "one" }));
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
    canProviderSatisfyCapability: (provider: string) => provider !== "one",
    describeCapabilityRequirement: () => "",
    LLM_PROVIDERS: ["one", "two", "three"],
    LLM_CAPABILITIES: ["media_input"],
    ALLOWED_MODEL_IDS: { one: ["fixed"], two: ["fixed"], three: ["fixed"] },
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
const generateFromMediaFile = vi.fn(async (_input: { model?: string }) => ({ text: "ok" }));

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

/** A step that names a provider and hands it a video. */
function media(llm: Record<string, unknown> = {}) {
  return {
    cinatra_llm: { preferredProvider: "two", capabilityRequired: "media_input", ...llm },
    media: { url: "https://video.example/a", kind: "url" },
  };
}

/** The provider and model of the last text call, as the orchestration layer receives them. */
const sent = () => {
  const input = llm.runTask.mock.calls.at(-1)![0] as { runtime: Runtime; preferredProvider?: string; preferredModel?: string; model?: string };
  return { provider: input.preferredProvider ?? input.runtime.provider, model: input.preferredModel ?? input.model };
};

/** Asks for the run's model as the real orchestration does before it calls the adapter, whose default is `offered`. */
async function orchestrate(input: Record<string, unknown>, offered?: string) {
  const asked = input as { preferredProvider?: string; runtime: Runtime; model?: string; runModel?: { keep(p: string, d: string): Promise<string | undefined> } };
  const provider = asked.preferredProvider ?? asked.runtime.provider;
  asked.model = (await asked.runModel?.keep(provider, offered ?? latest[provider]!)) ?? asked.model;
  return { text: "ok", artifacts: [] };
}

beforeEach(() => {
  vi.clearAllMocks();
  llm.runTask.mockImplementation(orchestrate);
  RUN.id = `run-${Number(RUN.id.slice(4)) + 1}`;
  process.env.CINATRA_BRIDGE_TOKEN = "bridge-token";
  latest = { one: "big-1", two: "other-1", three: "third-1" };
  instanceDefault = "one";
  llm.resolveAdapter.mockImplementation(async (provider: string) =>
    latest[provider]
      ? {
          provider,
          defaultModel: latest[provider],
          generate,
          uploadFile: async () => ({ id: "file-1" }),
          generateFromMediaFile,
          mediaInput: { mimeTypes: ["audio/mpeg"], urlHosts: ["video.example"] },
        }
      : null,
  );
  llm.resolveRuntime.mockImplementation(async (input?: { preferredProviders?: string[] }) => {
    const provider = input?.preferredProviders?.[0] ?? instanceDefault;
    return latest[provider] ? { provider, model: latest[provider] } : null;
  });
  llm.runTask.mockImplementation(orchestrate);
});

describe("the model of a run (cinatra#6978)", () => {
  it("stays the one of its first call when a newer one appears, also for a step that names the provider", async () => {
    expect((await call()).status).toBe(200);
    expect(sent()).toEqual({ provider: "one", model: "big-1" });
    latest.one = "big-2";
    await call();
    expect(sent()).toEqual({ provider: "one", model: "big-1" });
    await call({ cinatra_llm: { preferredProvider: "one" } });
    expect(sent()).toEqual({ provider: "one", model: "big-1" });
  });

  it("is one per provider: another provider gets its own, and the first one keeps its model", async () => {
    await call();
    instanceDefault = "two";
    await call();
    expect(sent()).toEqual({ provider: "two", model: "other-1" });
    latest = { ...latest, one: "big-2", two: "other-2" };
    await call();
    expect(sent()).toEqual({ provider: "two", model: "other-1" });
    instanceDefault = "one";
    await call();
    expect(sent()).toEqual({ provider: "one", model: "big-1" });
  });

  it("is the same on the media road, by address and by file", async () => {
    await call({ cinatra_llm: { preferredProvider: "two" } });
    latest.two = "other-2";
    expect((await call(media())).status).toBe(200);
    expect(generate.mock.calls.at(-1)![0].model).toBe("other-1");
    const fetched = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("sound", { headers: { "content-type": "audio/mpeg" } }));
    const file = { ...media(), media: { url: "https://files.example/a.mp3", kind: "url" } };
    expect((await call(file)).status).toBe(200);
    fetched.mockRestore();
    expect(generateFromMediaFile.mock.calls.at(-1)![0].model).toBe("other-1");
  });

  it("is the first one written when two calls arrive at once", async () => {
    const offered: string[] = [];
    llm.runTask.mockImplementation((input) => {
      offered.push(`big-${offered.length + 1}`);
      return orchestrate(input, offered.at(-1));
    });
    const answers = await Promise.all([call(), call()]);
    expect(answers.map(({ status }) => status)).toEqual([200, 200]);
    expect(offered).toEqual(["big-1", "big-2"]);
    const [first, second] = llm.runTask.mock.calls.map(([input]) => input.model);
    expect(offered).toContain(first);
    expect(second).toBe(first);
  });

  it.each([
    ["a preferred model", { cinatra_llm: { preferredProvider: "two", preferredModel: "fixed" } }, "fixed"],
    ["model_id", { model_id: "gpt-4o" }, "gpt-4o"],
  ])("is not asked for by a text call that names its own with %s", async (_name, body, model) => {
    expect((await call(body)).status).toBe(200);
    expect(sent().model).toBe(model);
    expect(store.keepRunModel).not.toHaveBeenCalled();
  });

  it.each([
    ["a preferred model", media({ preferredModel: "fixed" }), "fixed"],
    // The media road does not send model_id, as before.
    ["model_id", { ...media(), model_id: "gpt-4o" }, undefined],
  ])("is not asked for by a media call that names its own with %s", async (_name, body, model) => {
    expect((await call(body)).status).toBe(200);
    expect(generate.mock.calls.at(-1)![0].model).toBe(model);
    expect(store.keepRunModel).not.toHaveBeenCalled();
  });

  it("is not asked for by a call without a run", async () => {
    expect((await call({}, null)).status).toBe(200);
    expect(sent()).toEqual({ provider: "one", model: undefined });
    expect(store.keepRunModel).not.toHaveBeenCalled();
  });

  it("is not decided by a request that is refused before the model is called", async () => {
    const file = { ...media(), media: { url: "http://127.0.0.1/a.mp3", kind: "url" } };
    expect((await call(file)).status).toBe(400);
    expect((await call({ user: "no envelope", user_envelope: true })).status).toBe(400);
    expect(store.keepRunModel).not.toHaveBeenCalled();
  });

  it("is named in a plain sentence when the provider no longer offers it, and the run is not moved", async () => {
    await call();
    latest.one = "big-2";
    llm.runTask.mockImplementation(async (input) => {
      await orchestrate(input);
      throw Object.assign(new Error("model big-1 was not found"), { status: 404 });
    });
    const answer = await call();
    expect(answer).toMatchObject({ status: 503, body: { code: "RUN_MODEL_WITHDRAWN", provider: "one", model: "big-1" } });
    expect(answer.body.message).toContain('This run started with the model "big-1"');
    llm.runTask.mockImplementation(orchestrate);
    await call();
    expect(sent()).toEqual({ provider: "one", model: "big-1" });
    generate.mockRejectedValueOnce(Object.assign(new Error("no other-1 here"), { status: 404 }));
    expect(await call(media())).toMatchObject({ status: 503, body: { code: "RUN_MODEL_WITHDRAWN", model: "other-1" } });
  });

  it.each([
    ["a 404 about something else", "file f1 was not found", 404],
    ["a 404 about a model whose name begins with this one", "model big-1-mini was not found", 404],
    ["another status", "big-1 is busy", 529],
  ])("answers another failure as before: %s", async (_name, message, status) => {
    llm.runTask.mockImplementation(async (input) => {
      await orchestrate(input);
      throw Object.assign(new Error(message), { status });
    });
    expect((await call()).status).toBe(500);
    // The run had its model when the call failed.
    expect(sent().model).toBe("big-1");
  });

  it.each([
    ["big-1", "The model `big-1` does not exist", true],
    ["big-1", '404 {"error":{"message":"model: big-1"}}', true],
    ["big-1", "no big-1.", true],
    ["big-1", "big-1: not found", true],
    ["big-1", "models/big-1 is not found for this version", true],
    ["big-1", "The model `big-1-mini` does not exist", false],
    ["big-1", "no big-1.1", false],
    ["big-1", "no big-1:beta", false],
    ["big-1", "no maker/big-1", false],
    ["big-1", "no my-big-1", false],
    ["big-1.1", "no big-101", false],
    ["tuned:big-1.1:org/a", "no tuned:big-1.1:org/a, sorry", true],
  ])("a run on %s: the message %s names its model: %s", async (model, message, named) => {
    latest.one = model;
    llm.runTask.mockImplementation(async (input) => {
      await orchestrate(input);
      throw Object.assign(new Error(message), { status: 404 });
    });
    const { status, body } = await call();
    expect([status, body.code === "RUN_MODEL_WITHDRAWN" ? body.model : null]).toEqual(named ? [503, model] : [500, null]);
  });
});

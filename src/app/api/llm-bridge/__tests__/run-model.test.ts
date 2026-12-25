/**
 * cinatra#6978: a run keeps the provider and model it started with, on the text road and on the media road. The store's
 * own behaviour (the first value stays, also of calls at once; rows go with their run) is proven on a real database in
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

beforeEach(() => {
  vi.clearAllMocks();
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
    expect((await call(media())).status).toBe(200);
    latest.two = "other-2";
    await call(media());
    expect(generate.mock.calls.map(([input]) => input.model)).toEqual(["other-1", "other-1"]);
  });

  it("is one per provider, whichever way and road a call asks for it", async () => {
    instanceDefault = "two";
    await call();
    latest.two = "other-2";
    await call({ cinatra_llm: { preferredProvider: "two" } });
    expect(sent()).toEqual({ provider: "two", model: "other-1" });
    await call(media());
    expect(generate.mock.calls.at(-1)![0].model).toBe("other-1");
  });

  it("does not serve a media call that names its own model, and is not made by one", async () => {
    // The media road runs on the provider's current default there, as before.
    await call({ ...media(), model_id: "gpt-4o" });
    latest.two = "other-2";
    await call(media());
    latest.two = "other-3";
    await call({ ...media(), model_id: "gpt-4o" });
    await call(media({ preferredModel: "fixed" }));
    await call(media());
    expect(generate.mock.calls.map(([input]) => input.model)).toEqual([undefined, "other-2", undefined, "fixed", "other-2"]);
  });

  it("does not serve a text call with model_id", async () => {
    await call({ model_id: "gpt-4o" });
    expect(sent()).toEqual({ provider: "one", model: "gpt-4o" });
    latest.one = "big-2";
    await call();
    instanceDefault = "two";
    await call({ model_id: "gpt-4o" });
    expect(sent()).toEqual({ provider: "two", model: "gpt-4o" });
    await call();
    expect(sent()).toEqual({ provider: "one", model: "big-2" });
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

});

describe("the provider of a run (cinatra#6978)", () => {
  const gone = async (body: Record<string, unknown>, provider: string) => {
    const texts = llm.runTask.mock.calls.length;
    const medias = generate.mock.calls.length;
    const answer = await call(body);
    expect(answer.status).toBe(503);
    expect(answer.body).toMatchObject({ code: "NO_LLM_PROVIDER", provider });
    expect([llm.runTask.mock.calls.length, generate.mock.calls.length]).toEqual([texts, medias]);
  };

  it.each([
    ["the instance's default", {}, "one"],
    ["a step that names it", { cinatra_llm: { preferredProvider: "two" } }, "two"],
    ["a step that needs a capability", { cinatra_llm: { capabilityRequired: "native_mcp" } }, "two"],
    ["a media step", media(), "two"],
  ])("is never replaced when it is not connected any more: %s", async (_case, body, provider) => {
    expect((await call(body)).status).toBe(200);
    latest[provider] = null;
    instanceDefault = "three";
    await gone(body, provider);
  });

  it("is never replaced for a provider the run used under another request", async () => {
    await call({ cinatra_llm: { preferredProvider: "two" } });
    latest.two = null;
    await gone(media(), "two");
  });

  it("is another one only for a step that needs a capability the first one lacks, and both stay", async () => {
    const capable = { cinatra_llm: { capabilityRequired: "native_mcp" } };
    await call();
    expect(sent()).toEqual({ provider: "one", model: "big-1" });
    await call(capable);
    expect(sent()).toEqual({ provider: "two", model: "other-1" });
    latest = { one: "big-2", two: "other-2", three: "third-2" };
    instanceDefault = "three";
    await call();
    expect(sent()).toEqual({ provider: "one", model: "big-1" });
    await call(capable);
    expect(sent()).toEqual({ provider: "two", model: "other-1" });
  });

  it("stays the one a call fell back to when the one it names comes back", async () => {
    const step = { cinatra_llm: { preferredProvider: "two" } };
    latest.two = null;
    await call(step);
    expect(sent()).toEqual({ provider: "one", model: "big-1" });
    latest.two = "other-1";
    await call(step);
    expect(sent()).toEqual({ provider: "one", model: "big-1" });
    // The same for a media step, whose capability a third provider has.
    latest.two = null;
    await call(media());
    latest.two = "other-1";
    latest.three = "third-2";
    await call(media());
    expect(generate.mock.calls.map(([input]) => input.model)).toEqual(["third-1", "third-1"]);
  });

  it("does not answer a request it has no capability for", async () => {
    await call({ cinatra_llm: { preferredProvider: "one" } });
    const answer = await call({ cinatra_llm: { preferredProvider: "one", capabilityRequired: "native_mcp" } });
    expect(answer.body).toMatchObject({ code: "CAPABILITY_UNSATISFIABLE", effectiveProvider: "one" });
  });

  it("is all a call needs: the instance's default may be gone", async () => {
    await call({ cinatra_llm: { preferredProvider: "two" } });
    latest.one = null;
    for (const token of ["run-token", null]) {
      expect((await call({ cinatra_llm: { preferredProvider: "two" } }, token)).status).toBe(200);
      expect(sent().provider).toBe("two");
    }
    expect(llm.resolveRuntime).not.toHaveBeenCalled();
  });

  it("is looked for once: a call that finds none reaches no model", async () => {
    llm.resolveRuntime.mockResolvedValueOnce(null);
    expect((await call()).body).toMatchObject({ code: "NO_LLM_PROVIDER" });
    expect(llm.resolveRuntime).toHaveBeenCalledTimes(1);
    expect(llm.runTask).not.toHaveBeenCalled();
  });

  /** Answers the first two lookups only when both have been made, with the two given answers. */
  function atOnce<T>(answers: [T, T]) {
    let open!: () => void;
    const both = new Promise<void>((resolve) => (open = resolve));
    let asked = 0;
    return async () => {
      const answer = answers[asked++]!;
      if (asked === 2) open();
      await both;
      return answer;
    };
  }

  it("is one for two calls at once that find different defaults, and both reach its model", async () => {
    const find = atOnce<Runtime>([
      { provider: "one", model: "big-1" },
      { provider: "two", model: "other-1" },
    ]);
    llm.resolveRuntime.mockImplementation(find);
    const answers = await Promise.all([call(), call()]);
    expect(answers.map(({ status }) => status)).toEqual([200, 200]);
    const used = llm.runTask.mock.calls.map(([input]) => [(input as { runtime: Runtime }).runtime.provider, input.model]);
    expect(used).toHaveLength(2);
    expect(used[0]).toEqual(used[1]);
    expect(["one big-1", "two other-1"]).toContain(used[0]!.join(" "));
  });

  it.each([
    ["address", "https://video.example/a", generate],
    ["file", "https://files.example/a", generateFromMediaFile],
  ])("is one for two media calls at once, by %s, of which one does not find the first provider", async (_road, url, model) => {
    const fetched = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response("x", { headers: { "content-type": "audio/mpeg" } }));
    const adapterOf = llm.resolveAdapter.getMockImplementation()!;
    const two = await adapterOf("two");
    const find = atOnce([null, two]);
    let lookups = 0;
    llm.resolveAdapter.mockImplementation((provider: string) =>
      provider === "two" && lookups++ < 2 ? find() : adapterOf(provider),
    );
    const step = { cinatra_llm: { capabilityRequired: "media_input" }, media: { url, kind: "url" } };
    const answers = await Promise.all([call(step), call(step)]);
    fetched.mockRestore();
    expect(answers.map(({ status }) => status)).toEqual([200, 200]);
    const models = model.mock.calls.map(([input]) => input.model);
    expect(models).toHaveLength(2);
    expect(models[0]).toBe(models[1]);
    expect(["other-1", "third-1"]).toContain(models[0]);
  });
});

describe("a call that is refused before it reaches a model (cinatra#6978)", () => {
  it.each([
    ["a media address that is not allowed", { ...media(), media: { url: "http://127.0.0.1/a", kind: "url" } }, 400],
    ["a user envelope that cannot be read", { cinatra_llm: { preferredProvider: "two" }, user_envelope: true }, 400],
  ])("decides nothing for its run: %s", async (_case, refused, status) => {
    expect((await call(refused)).status).toBe(status);
    expect([generate.mock.calls.length, llm.runTask.mock.calls.length]).toEqual([0, 0]);
    latest.two = "other-2";
    await call({ cinatra_llm: { preferredProvider: "two" } });
    expect(sent()).toEqual({ provider: "two", model: "other-2" });
  });

  it("decides nothing for its run: a media file of a type the provider does not take", async () => {
    const fetched = vi.spyOn(globalThis, "fetch");
    const step = { ...media(), media: { url: "https://files.example/a", kind: "url" } };
    try {
      fetched.mockResolvedValueOnce(new Response("x", { headers: { "content-type": "text/plain" } }));
      expect((await call(step)).body.code).toBe("MEDIA-MIME-UNSUPPORTED");
      expect(generateFromMediaFile).not.toHaveBeenCalled();
      latest.two = "other-2";
      fetched.mockResolvedValueOnce(new Response("x", { headers: { "content-type": "audio/mpeg" } }));
      expect((await call(step)).status).toBe(200);
      expect(generateFromMediaFile.mock.calls.map(([input]) => input.model)).toEqual(["other-2"]);
    } finally {
      fetched.mockRestore();
    }
    // The file call has decided for the run.
    latest.two = "other-3";
    await call({ cinatra_llm: { preferredProvider: "two" } });
    expect(sent()).toEqual({ provider: "two", model: "other-2" });
  });
});

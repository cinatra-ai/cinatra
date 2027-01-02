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
  upload: vi.fn(),
}));
/** The run of the calls; every test has its own, so nothing is kept from another. */
const RUN = { id: "run-0", orgId: "org-1", runBy: null, oboCeiling: [{ tier: "organization", id: "org-1" }], templateId: "tpl", sourceType: null, projectId: null };

const store = vi.hoisted(() => ({ readRunModel: vi.fn(), keepRunModel: vi.fn() }));
vi.mock("@cinatra-ai/agents/run-model-store", async (original) => {
  const { readRunModel, keepRunModel } = await original<typeof import("@cinatra-ai/agents/run-model-store")>();
  return {
    readRunModel: store.readRunModel.mockImplementation(readRunModel),
    keepRunModel: store.keepRunModel.mockImplementation(keepRunModel),
  };
});
vi.mock("@/lib/run-selected-skill-revisions", () => ({ readRunSkillChoice: () => ({ kind: "unanswered" }) }));
vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/llm", async () => await vi.importActual("../../../../../packages/llm/src/index"));
vi.mock("../../../../../packages/llm/src/registry", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  resolveProviderAdapter: llm.resolveAdapter,
  resolveImplicitGlobalProviderOrder: () => ({ providers: [instanceDefault], storedProvider: instanceDefault, policy: "exact" }),
}));
vi.mock("../attachment-resolver-ports", () => ({
  buildBridgeAttachmentResolverPorts: () => ({
    cacheGet: async () => null,
    cachePut: async () => {},
    providerUpload: llm.upload.mockResolvedValue({ providerFileId: "uploaded-1", mime: "application/pdf", sizeBytes: 9 }),
  }),
}));
vi.mock("@/lib/a2a-auth", () => ({ verifyLangGraphBridgeToken: async () => ({ ok: false }) }));
vi.mock("@/lib/agents-store", () => ({ getAssignedSkillIdsForAgent: async () => [] }));
vi.mock("@/lib/agent-run-actor-resolve", () => ({ resolveAssignedSkillIdsForRun: async () => [], resolveAgentRunMcpActor: async () => null }));
vi.mock("@cinatra-ai/skills", () => ({
  resolveDeclaredSkillEdgeForExtensionDir: async () => null,
  getCustomSkillForCurrentUserAndAgent: async () => null,
}));
vi.mock("@cinatra-ai/agents/llm-provider-policy", () => ({
  allowedModelIdsFor: () => ["another", "fixed"],
  canProviderSatisfyCapability: (provider: string, _capability: string) => provider !== "one",
}));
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
const generate = vi.fn(
  async (_input: { model?: string; system?: string; resolvedAttachments?: unknown }) => ({ text: "ok" }),
);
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

/** The provider answers the first `looks - 1` resolutions and is gone from then on. */
function goesAwayAtLook(looks: number) {
  const there = llm.resolveAdapter.getMockImplementation()!;
  let seen = 0;
  llm.resolveAdapter.mockImplementation(async (provider: string) => (++seen >= looks ? null : there(provider)));
}

describe("the model of a run, with the real orchestration (cinatra#6978)", () => {
  it.each([
    ["a step that names its provider", { cinatra_llm: { preferredProvider: "two" }, toolbox_ids: [] }],
    ["a step on the default provider", { toolbox_ids: [] }],
  ])("keeps the model of the adapter that makes the call: %s", async (_name, step) => {
    expect((await call(step)).status).toBe(200);
    const first = generate.mock.calls.at(-1)![0].model;
    expect(first).toMatch(/-1$/);
    latest = { one: "big-2", two: "other-2", three: "third-2" };
    expect((await call(step)).status).toBe(200);
    expect(generate.mock.calls.at(-1)![0].model).toBe(first);
  });

  /** Only a model whose name begins with "reader" takes a PDF. */
  const attachmentInput = {
    rules: [
      { modelPrefixes: ["reader"], mimeTypes: ["application/pdf"], maxBytes: 1000, nativeKind: "file", cacheTtlMs: 1000 },
    ],
  };
  const withPdf = {
    toolbox_ids: [],
    attachments: [
      { artifactId: "a", representationRevisionId: "r", digest: "d", mime: "application/pdf", originKind: "upload", title: "Plan" },
    ],
  };

  it.each([
    ["reads the PDF", "plain-1", "reader-1", true],
    ["does not read the PDF", "reader-1", "plain-1", false],
  ])("of two first calls at once, the later one is prepared for the model of the other, which %s", async (_name, own, other, reads) => {
    llm.resolveAdapter.mockImplementation(async (provider: string) => ({
      provider, defaultModel: latest[provider], generate, attachmentInput,
    }));
    const keep = store.keepRunModel.getMockImplementation()!;
    store.keepRunModel.mockImplementationOnce(async (...asked: unknown[]) => {
      // The other call begins and ends when this one is prepared for its own model.
      latest.one = other;
      expect((await call(withPdf)).status).toBe(200);
      return keep(...asked);
    });
    latest.one = own;
    expect((await call(withPdf)).status).toBe(200);
    expect(generate).toHaveBeenCalledTimes(2);
    for (const [sent] of generate.mock.calls) {
      expect(sent.model).toBe(other);
      expect(sent.resolvedAttachments).toEqual(
        reads ? [{ nativeKind: "file", providerFileId: "uploaded-1", mime: "application/pdf" }] : undefined,
      );
      expect(sent.system?.includes("[END OF ATTACHMENT MANIFEST")).toBe(!reads);
    }
  });

  it("is the one a later call is prepared for from the start", async () => {
    llm.resolveAdapter.mockImplementation(async (provider: string) => ({
      provider, defaultModel: latest[provider], generate, attachmentInput,
    }));
    latest.one = "plain-1";
    await call(withPdf);
    latest.one = "reader-1";
    expect((await call(withPdf)).status).toBe(200);
    expect(generate.mock.calls.map(([sent]) => sent.model)).toEqual(["plain-1", "plain-1"]);
    expect(llm.upload).not.toHaveBeenCalled();
  });

  it("is neither read nor kept for a call that names its model", async () => {
    await call({ toolbox_ids: [], model_id: "fixed" });
    await call({ toolbox_ids: [], cinatra_llm: { preferredProvider: "two", preferredModel: "fixed" } });
    expect(generate.mock.calls.map(([sent]) => sent.model)).toEqual(["fixed", "fixed"]);
    expect(store.readRunModel).not.toHaveBeenCalled();
    expect(store.keepRunModel).not.toHaveBeenCalled();
  });

  it("is not asked for on the scripted test runtime, which is no provider", async () => {
    vi.stubEnv("CINATRA_TEST_LLM_PROVIDER", "scripted");
    vi.stubEnv("CINATRA_RUNTIME_MODE", "development");
    latest = { one: null, two: null, three: null };
    const answer = await call({ toolbox_ids: [] });
    vi.unstubAllEnvs();
    expect(answer.status).toBe(200);
    expect(generate).not.toHaveBeenCalled();
    expect(store.keepRunModel).not.toHaveBeenCalled();
  });

  it.each([2, 3, 4, 5])("stores nothing without a model call when the provider is gone at look %i", async (looks) => {
    for (const step of [{ cinatra_llm: { preferredProvider: "two" }, toolbox_ids: [] }, { toolbox_ids: [] }]) {
      vi.clearAllMocks();
      RUN.id = `${RUN.id}x`;
      llm.resolveAdapter.mockImplementation(async (provider: string) => ({ provider, defaultModel: latest[provider], generate }));
      goesAwayAtLook(looks);
      const answer = await call(step);
      expect(answer.status === 200).toBe(generate.mock.calls.length === 1);
      expect(store.keepRunModel.mock.calls.length).toBe(generate.mock.calls.length);
    }
  });
});

/**
 * /api/llm-bridge media-input branch: a request that names no agent.
 *
 * Core owns the media road, not any one agent. When a media request carries no
 * `agent_id`, the usage record, the provider log label and the declared-failure
 * log line carry the route's own neutral label, never the name of an extension.
 * The mock setup is the same as in media-input-routing.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import * as path from "node:path";
// The REAL metering seam (cinatra#2578) — resolved through its own leaf subpath,
// so the wholesale `@cinatra-ai/llm` mock below does not shadow it.
import { meterLlmProviderAdapter } from "@cinatra-ai/llm/usage-metering";
import type { LlmProviderAdapter } from "@cinatra-ai/sdk-extensions/llm-provider-adapter-contract";

// "acme-media" / "acme-text" are made-up provider ids (cinatra#5113): the media
// branch must key on what a provider declares, never on which provider it is.
type LlmProviderId = "openai" | "anthropic" | "gemini" | "acme-media" | "acme-text";

// ---------------------------------------------------------------------------
// Hoisted mock handles (must be available before any vi.mock factory runs).
// ---------------------------------------------------------------------------

const {
  runResolvedSkillAwareDeterministicLlmTaskMock,
  resolveProviderAdapterMock,
  resolveConfiguredLlmRuntimeMock,
  getLlmMcpCredentialsMock,
  emitUsageEventMock,
  consoleWarnSpy,
  adapterMock,
  mediaInputProviders,
} = vi.hoisted(() => {
  const adapter = {
    provider: "gemini" as const,
    // cinatra#2578: the metering proxy falls back to this when neither the
    // response nor the request names a model.
    defaultModel: "gemini-3.5-flash" as const,
    // cinatra#5113: what the adapter itself states it accepts (made up).
    mediaInput: { mimeTypes: ["audio/mpeg"], urlHosts: ["media.example.com"] },
    uploadFile: vi.fn(async (_input: unknown) => ({
      id: "files/abc123",
      provider: "gemini" as const,
    })),
    generateFromMediaFile: vi.fn(async (_input: unknown) => ({
      text: "transcript-from-file",
      status: "completed",
      incompleteReason: null,
      rawBody: "{}",
      usage: {
        inputTokens: 100,
        outputTokens: 50,
        cachedInputTokens: 0,
        reasoningOutputTokens: 0,
      },
    })),
    deleteFile: vi.fn(async (_ref: unknown) => undefined),
    generate: vi.fn(async (_input: unknown) => ({
      text: "transcript-from-youtube",
      status: "completed",
      incompleteReason: null,
      rawBody: "{}",
      usage: {
        inputTokens: 80,
        outputTokens: 40,
        cachedInputTokens: 0,
        reasoningOutputTokens: 0,
      },
    })),
  };
  return {
    runResolvedSkillAwareDeterministicLlmTaskMock: vi.fn(async (_input: unknown) => ({
      text: "ok",
      artifacts: [],
    })),
    // Return type widened to `unknown`: production resolves this through
    // `resolveProviderAdapter`, which answers with the METERED adapter, and the
    // beforeEach below wraps the mock in the real proxy (cinatra#2578).
    resolveProviderAdapterMock: vi.fn(
      async (provider: LlmProviderId): Promise<unknown> =>
        provider === "gemini" ? adapter : { provider },
    ),
    resolveConfiguredLlmRuntimeMock: vi.fn(async () => ({
      runtime: { provider: "openai" },
      agentId: "test",
      deterministic: false,
    })),
    getLlmMcpCredentialsMock: vi.fn((): { clientId: string; clientSecret: string } | null => null),
    emitUsageEventMock: vi.fn(),
    consoleWarnSpy: vi.spyOn(console, "warn").mockImplementation(() => {}),
    adapterMock: adapter,
    // Providers whose declaration carries media_input. Mutated per test; reset
    // to the build-known answer (gemini only) in beforeEach.
    mediaInputProviders: new Set<string>(["gemini"]),
  };
});

// ---------------------------------------------------------------------------
// vi.mock declarations
// ---------------------------------------------------------------------------

vi.mock("server-only", () => ({}));

vi.mock("@cinatra-ai/llm", () => ({
  runResolvedSkillAwareDeterministicLlmTask: runResolvedSkillAwareDeterministicLlmTaskMock,
  resolveProviderAdapter: resolveProviderAdapterMock,
  resolveConfiguredLlmRuntime: resolveConfiguredLlmRuntimeMock,
  getLlmMcpCredentials: getLlmMcpCredentialsMock,
  createLocalSkillShellTool: vi.fn(() => null),
  // Real predicate shape: only base gpt-5 / gpt-5-mini lack hosted shell.
  openAiModelSupportsShell: (modelId: string) => modelId !== "gpt-5" && modelId !== "gpt-5-mini",
  PreferredProviderUnavailableError: class PreferredProviderUnavailableError extends Error {
    requestedProvider: string;
    reason: string;
    constructor(requestedProvider: string, reason: string) {
      super(`Preferred provider ${requestedProvider} unavailable (${reason})`);
      this.requestedProvider = requestedProvider;
      this.reason = reason;
    }
  },
}));

// The route reads the declared capability through this subpath. Only the
// media_input answer follows the per-test declaration set; every other
// capability keeps the real catalog answer.
vi.mock("@cinatra-ai/agents/llm-provider-policy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@cinatra-ai/agents/llm-provider-policy")>();
  return {
    ...actual,
    canProviderSatisfyCapability: (provider: string, capability: string): boolean =>
      capability === "media_input"
        ? mediaInputProviders.has(provider)
        : actual.canProviderSatisfyCapability(
            provider as Parameters<typeof actual.canProviderSatisfyCapability>[0],
            capability as Parameters<typeof actual.canProviderSatisfyCapability>[1],
          ),
  };
});

vi.mock("@cinatra-ai/metric-usage-api", () => ({
  emitUsageEvent: emitUsageEventMock,
}));


vi.mock("@/lib/a2a-auth", () => ({
  verifyLangGraphBridgeToken: vi.fn(async () => ({
    ok: false,
    response: new Response("forbidden", { status: 403 }),
  })),
}));

vi.mock("@cinatra-ai/skills", () => ({
  // cinatra#2090 S3: the declared-edge projection the route consults when a
  // co-located bundle probe misses. Null here = "no declared skill edge",
  // which keeps every case in this file on the co-located path.
  resolveDeclaredSkillEdgeForExtensionDir: vi.fn(async () => null),
  getCustomSkillForCurrentUserAndAgent: vi.fn(async () => null),
  // A3 (cinatra#1363): the explicit-path lifecycle gate reads the catalog to
  // decide if a body-supplied skill_source_path is a custom skill. Empty ⇒ the
  // temp SKILL.md is not a catalog custom skill ⇒ derived ⇒ deliverable.
  readSkillsCatalog: vi.fn(async () => ({ skills: [] })),
}));

vi.mock("@/lib/agents-store", () => ({
  getAssignedSkillIdsForAgent: vi.fn(async () => []),
}));

vi.mock("@cinatra-ai/agents", async () => {
  const { z } = await import("zod");
  return {
    publishCallAllowed: async () => true, // cinatra#4150: no publish decision holds this run
    readAgentRunByContextId: vi.fn(async () => null),
    // Capability-matrix helpers consumed by _llm-dispatch.ts (engineering#417).
    // Pure mirrors of llm-provider-policy.ts so the dispatch capability gate +
    // actionable 503 message resolve without the heavy real barrel.
    canProviderSatisfyCapability: (provider: string, capability: string): boolean => {
      switch (capability) {
        case "media_input":
          return mediaInputProviders.has(provider);
        case "function_tools":
          return provider === "openai" || provider === "anthropic" || provider === "gemini";
        case "native_mcp":
          return provider === "openai" || provider === "anthropic";
        default:
          return false;
      }
    },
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
        preferredProvider: z
          .enum(["openai", "anthropic", "gemini", "acme-media", "acme-text"])
          .optional(),
        preferredModel: z.string().min(1).optional(),
        capabilityRequired: z
          .enum(["media_input", "function_tools", "native_mcp"])
          .optional(),
      })
      .strict()
      .optional(),
    LLM_PROVIDERS: ["openai", "anthropic", "gemini"] as const,
    LLM_CAPABILITIES: ["media_input", "function_tools", "native_mcp"] as const,
    ALLOWED_MODEL_IDS: {
      openai: ["gpt-5", "gpt-5-mini", "gpt-4.1", "gpt-4.1-mini", "gpt-4o", "gpt-4o-mini"],
      anthropic: [
        "claude-sonnet-4-6",
        "claude-opus-4-7",
        "claude-3-7-sonnet-latest",
        "claude-3-5-haiku-latest",
      ],
      gemini: ["gemini-3.5-flash"],
    },
  };
});

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

const BRIDGE_TOKEN = "test-token-32chars-XYZXYZXYZXYZ";

// SKILL.md fixture — absolute path under cwd; the route's path-traversal guard
// requires this exact shape (path.relative(cwd, resolvedPath) must not start
// with "..", must not be absolute) AND must end with the basename "SKILL.md".
const SKILL_FIXTURE_PATH = path.join(
  process.cwd(),
  "src",
  "app",
  "api",
  "llm-bridge",
  "__tests__",
  "fixtures",
  "SKILL.md",
);

function makeReq(body: Record<string, unknown>): Request {
  return new Request("http://localhost:3000/api/llm-bridge", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-cinatra-bridge-token": BRIDGE_TOKEN,
    },
    body: JSON.stringify(body),
  });
}

/**
 * Build a Response whose body is a true ReadableStream emitting the given
 * chunk sizes (each chunk is a Uint8Array of that many bytes). Used to drive
 * `streamFetchWithSizeCap` chunk-by-chunk so we can assert the streaming
 * size-cap behavior.
 */
function streamingResponse(
  chunkSizes: number[],
  headers: Record<string, string>,
): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const size of chunkSizes) {
        controller.enqueue(new Uint8Array(size));
      }
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers });
}

let POST: (req: Request) => Promise<Response>;

beforeEach(async () => {
  vi.clearAllMocks();
  consoleWarnSpy.mockClear();
  mediaInputProviders.clear();
  mediaInputProviders.add("gemini");
  process.env.CINATRA_BRIDGE_TOKEN = BRIDGE_TOKEN;

  // Re-bind adapter spy defaults after clearAllMocks resets implementations.
  adapterMock.uploadFile.mockResolvedValue({
    id: "files/abc123",
    provider: "gemini",
  });
  adapterMock.generateFromMediaFile.mockResolvedValue({
    text: "transcript-from-file",
    status: "completed",
    incompleteReason: null,
    rawBody: "{}",
    usage: {
      inputTokens: 100,
      outputTokens: 50,
      cachedInputTokens: 0,
      reasoningOutputTokens: 0,
    },
  });
  adapterMock.deleteFile.mockResolvedValue(undefined);
  adapterMock.generate.mockResolvedValue({
    text: "transcript-from-youtube",
    status: "completed",
    incompleteReason: null,
    rawBody: "{}",
    usage: {
      inputTokens: 80,
      outputTokens: 40,
      cachedInputTokens: 0,
      reasoningOutputTokens: 0,
    },
  });
  // cinatra#2578: production resolves adapters through
  // `resolveProviderAdapter`, which returns the METERED adapter. Wrapping the
  // mock in the REAL metering proxy here is what makes the usage assertions
  // below assertions about the shipped emitter rather than about a hand-rolled
  // row this route no longer builds.
  resolveProviderAdapterMock.mockImplementation(
    async (provider: LlmProviderId): Promise<unknown> =>
      provider === "gemini"
        ? meterLlmProviderAdapter(adapterMock as unknown as LlmProviderAdapter)
        : { provider },
  );
  resolveConfiguredLlmRuntimeMock.mockResolvedValue({
    runtime: { provider: "openai" },
    agentId: "test",
    deterministic: false,
  });
  runResolvedSkillAwareDeterministicLlmTaskMock.mockResolvedValue({
    text: "legacy-text-output",
    artifacts: [],
  });

  const mod = await import("../route");
  POST = mod.POST;
});

// The route's own label for a media call that names no agent.
const UNNAMED_MEDIA_CALLER_LABEL = "llm-bridge-media";

function unnamedMediaReq(url: string): Request {
  return makeReq({
    user: "transcribe",
    cinatra_llm: { preferredProvider: "gemini", capabilityRequired: "media_input" },
    media: { url },
    skill_source_path: SKILL_FIXTURE_PATH,
  });
}

const FAILURE_ANSWER = JSON.stringify({
  transcript: "",
  error: { code: "read_failed", message: "The media could not be read." },
});

function modelResult(text: string) {
  return {
    text,
    status: "completed",
    incompleteReason: null,
    rawBody: "{}",
    usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 0, reasoningOutputTokens: 0 },
  };
}

function warnedText(): string {
  return consoleWarnSpy.mock.calls.map((call) => call.map(String).join(" ")).join("\n");
}

describe("/api/llm-bridge media-input branch: a request without agent_id names no agent", () => {
  it("NATIVE-URL-PATH: the usage record carries the route's own label", async () => {
    // A URL on a host the adapter states goes to the provider unread; a fetch
    // would answer a page no stated type accepts.
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      streamingResponse([16], { "content-type": "text/html" }),
    );
    try {
      const res = await POST(unnamedMediaReq("https://media.example.com/watch?v=abc"));
      expect(res.status).toBe(200);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(emitUsageEventMock).toHaveBeenCalledTimes(1);
      const usagePayload = emitUsageEventMock.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(usagePayload.agentLabel).toBe(UNNAMED_MEDIA_CALLER_LABEL);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("AUDIO-FILE-PATH: the provider log label and the usage record carry the route's own label", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      streamingResponse([512, 512], { "content-type": "audio/mpeg" }),
    );
    try {
      const res = await POST(unnamedMediaReq("https://example.com/clip.mp3"));
      expect(res.status).toBe(200);
      const fileArg = adapterMock.generateFromMediaFile.mock.calls[0]?.[0] as { logLabel?: string };
      expect(fileArg.logLabel).toBe(UNNAMED_MEDIA_CALLER_LABEL);
      expect(emitUsageEventMock).toHaveBeenCalledTimes(1);
      const usagePayload = emitUsageEventMock.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(usagePayload.agentLabel).toBe(UNNAMED_MEDIA_CALLER_LABEL);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("NATIVE-URL-PATH: the declared-failure log line names the route's own label", async () => {
    adapterMock.generate.mockResolvedValueOnce(modelResult(FAILURE_ANSWER));
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      streamingResponse([16], { "content-type": "text/html" }),
    );
    try {
      const res = await POST(unnamedMediaReq("https://media.example.com/watch?v=abc"));
      expect(res.status).toBe(422);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(warnedText()).toContain(`(agent="${UNNAMED_MEDIA_CALLER_LABEL}")`);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("AUDIO-FILE-PATH: the declared-failure log line names the route's own label", async () => {
    adapterMock.generateFromMediaFile.mockResolvedValueOnce(modelResult(FAILURE_ANSWER));
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      streamingResponse([512, 512], { "content-type": "audio/mpeg" }),
    );
    try {
      const res = await POST(unnamedMediaReq("https://example.com/clip.mp3"));
      expect(res.status).toBe(422);
      expect(warnedText()).toContain(`(agent="${UNNAMED_MEDIA_CALLER_LABEL}")`);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

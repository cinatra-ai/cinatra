// cinatra#6978: the tools a step carries decide which provider can run it.
// Every case goes through the route, so it says what the bridge itself does.
import { LlmProviderCapabilitiesSchema } from "../../../../../packages/sdk-extensions/src/llm-provider-contract";
import { describe, it, expect, vi, beforeEach } from "vitest";

type LlmProviderId = "openai" | "anthropic" | "gemini";
type AdapterStub = { provider: LlmProviderId } | null;

const {
  runResolvedSkillAwareDeterministicLlmTaskMock,
  resolveProviderAdapterMock,
  resolveConfiguredLlmRuntimeMock,
  resolveImplicitGlobalProviderOrderMock,
  getLlmMcpCredentialsMock,
  consoleWarnSpy,
} = vi.hoisted(() => ({
  runResolvedSkillAwareDeterministicLlmTaskMock: vi.fn(
    async (
      _input: { preferredProvider?: "openai" | "anthropic" | "gemini"; preferredModel?: string; [key: string]: unknown },
    ) => ({
      text: "ok",
      artifacts: [],
    }),
  ),
  // Default: every provider is available. Individual tests override.
  // Return type is intentionally union-with-null so per-test impls can
  // signal adapter unavailability without retyping the mock.
  resolveProviderAdapterMock: vi.fn(
    async (provider: "openai" | "anthropic" | "gemini"): Promise<{ provider: "openai" | "anthropic" | "gemini" } | null> => ({
      provider,
    }),
  ),
  resolveConfiguredLlmRuntimeMock: vi.fn(async () => ({
    runtime: { provider: "openai" },
    agentId: "test",
    deterministic: false,
  })),
  // The STORED-default binding the route reports when no runtime resolves.
  // Default mirrors an openai instance; scenario 11 restates it as anthropic.
  resolveImplicitGlobalProviderOrderMock: vi.fn(
    (): { providers: LlmProviderId[]; storedProvider: LlmProviderId; policy: "exact" | "ordered" } => ({
      providers: ["openai"],
      storedProvider: "openai",
      policy: "exact",
    }),
  ),
  getLlmMcpCredentialsMock: vi.fn((): { clientId: string; clientSecret: string } | null => null),
  consoleWarnSpy: vi.spyOn(console, "warn").mockImplementation(() => {}),
}));

vi.mock("server-only", () => ({}));

vi.mock("@cinatra-ai/llm", () => ({
  runResolvedSkillAwareDeterministicLlmTask: runResolvedSkillAwareDeterministicLlmTaskMock,
  resolveProviderAdapter: resolveProviderAdapterMock,
  resolveConfiguredLlmRuntime: resolveConfiguredLlmRuntimeMock,
  resolveImplicitGlobalProviderOrder: resolveImplicitGlobalProviderOrderMock,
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
}));

vi.mock("@/lib/agents-store", () => ({
  getAssignedSkillIdsForAgent: vi.fn(async () => []),
}));

// Route imports OasCinatraLlmSchema + ALLOWED_MODEL_IDS.
vi.mock("@cinatra-ai/agents", async () => {
  const { z } = await import("zod");
  return {
    publishCallAllowed: async () => true, // cinatra#4150: no publish decision holds this run
    readAgentRunByContextId: vi.fn(async () => null),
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
    // Pure capability-matrix helpers — mirror llm-provider-policy.ts exactly so
    // the route's capability gate + actionable 503 message behave identically.
    providerWebSearchStatement: (provider: string) => search[provider],
    canProviderSatisfyCapability: (provider: string, capability: string): boolean => {
      switch (capability) {
        case "media_input":
          return provider === "gemini";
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

let POST: (req: Request) => Promise<Response>;

const BRIDGE_TOKEN = "test-token-32chars-XYZXYZXYZXYZ";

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

function resolveProviderAdapterImpl(
  available: Record<"openai" | "anthropic" | "gemini", boolean>,
): (provider: "openai" | "anthropic" | "gemini") => Promise<AdapterStub> {
  return async (provider: "openai" | "anthropic" | "gemini") =>
    available[provider] ? { provider } : null;
}

function firstDispatchCallArg(): {
  preferredProvider?: LlmProviderId;
  preferredModel?: string;
  [key: string]: unknown;
} {
  const call = runResolvedSkillAwareDeterministicLlmTaskMock.mock.calls[0];
  if (!call) {
    throw new Error("expected runResolvedSkillAwareDeterministicLlmTask to have been called once");
  }
  return call[0] as {
    preferredProvider?: LlmProviderId;
    preferredModel?: string;
    [key: string]: unknown;
  };
}

beforeEach(async () => {
  vi.clearAllMocks();
  consoleWarnSpy.mockClear();
  process.env.CINATRA_BRIDGE_TOKEN = BRIDGE_TOKEN;
  // Restore default — vi.clearAllMocks resets implementations.
  runResolvedSkillAwareDeterministicLlmTaskMock.mockResolvedValue({
    text: "ok",
    artifacts: [],
  });
  resolveProviderAdapterMock.mockImplementation(
    resolveProviderAdapterImpl({ openai: true, anthropic: true, gemini: true }),
  );
  resolveConfiguredLlmRuntimeMock.mockResolvedValue({
    runtime: { provider: "openai" },
    agentId: "test",
    deterministic: false,
  });
  resolveImplicitGlobalProviderOrderMock.mockReturnValue({
    providers: ["openai"],
    storedProvider: "openai",
    policy: "exact",
  });
  const mod = await import("../route");
  POST = mod.POST;
});


let search: Record<string, boolean | undefined> = {};

/** The instance default, the connected providers, and one step through the route. */
async function step(
  body: Record<string, unknown> = {},
  { defaultProvider = "gemini", connected = ["openai", "anthropic", "gemini"] } = {},
) {
  resolveConfiguredLlmRuntimeMock.mockResolvedValue({ provider: defaultProvider, model: "m" } as never);
  resolveProviderAdapterMock.mockImplementation(
    resolveProviderAdapterImpl({
      openai: connected.includes("openai"),
      anthropic: connected.includes("anthropic"),
      gemini: connected.includes("gemini"),
    }),
  );
  const res = await POST(makeReq({ user: "hi", ...body }));
  const answer = (await res.json()) as Record<string, unknown>;
  const called = res.status === 200 ? firstDispatchCallArg().preferredProvider : undefined;
  return { status: res.status, body: answer, moved: called };
}

beforeEach(() => {
  search = {};
});

describe("tools the step names are required", () => {
  it("moves a step with MCP tools off a default provider without native MCP", async () => {
    expect(await step({ toolbox_ids: ["cinatra-mcp"] })).toMatchObject({ status: 200, moved: "openai" });
  });

  it("answers CAPABILITY_UNSATISFIABLE when no connected provider can", async () => {
    expect(await step({ toolbox_ids: ["cinatra-mcp"] }, { connected: ["gemini"] })).toMatchObject({
      status: 503,
      body: { code: "CAPABILITY_UNSATISFIABLE", capability: "native_mcp" },
    });
  });

  it("stays on a default provider that can carry them", async () => {
    const answer = await step({ toolbox_ids: ["cinatra-mcp"] }, { defaultProvider: "anthropic" });
    expect(answer).toMatchObject({ status: 200 });
    expect(answer.moved).toBeUndefined();
  });

  it("leaves a step that names an empty list on the default", async () => {
    const answer = await step({ toolbox_ids: [] });
    expect(answer).toMatchObject({ status: 200 });
    expect(answer.moved).toBeUndefined();
  });

  it("keeps the error for a declared preferred provider that cannot carry them", async () => {
    expect(
      await step({ cinatra_llm: { preferredProvider: "gemini" }, toolbox_ids: ["cinatra-mcp"] }),
    ).toMatchObject({ status: 503, body: { capability: "native_mcp" } });
  });
});

describe("web search", () => {
  it("treats a provider that states nothing as before", async () => {
    const answer = await step({ toolbox_ids: ["web_search"] });
    expect(answer).toMatchObject({ status: 200 });
    expect(answer.moved).toBeUndefined();
  });

  it("excludes only a provider that states false", async () => {
    search = { gemini: false };
    expect(await step({ toolbox_ids: ["web_search"] })).toMatchObject({ moved: "openai" });
  });

  it("stays on a default that states nothing although another states true", async () => {
    search = { anthropic: true };
    const answer = await step({ toolbox_ids: ["web_search"] }, { defaultProvider: "openai" });
    expect(answer).toMatchObject({ status: 200 });
    expect(answer.moved).toBeUndefined();
  });

  it("answers the error when every connected provider states false", async () => {
    search = { gemini: false, openai: false, anthropic: false };
    expect(await step({ toolbox_ids: ["web_search"] })).toMatchObject({
      status: 503,
      body: { capability: "web_search" },
    });
  });

  it("is an optional boolean of the provider declaration", () => {
    const base = { function_tools: true, media_input: false, native_mcp: { status: "native" } };
    expect(LlmProviderCapabilitiesSchema.safeParse(base).success).toBe(true);
    expect(LlmProviderCapabilitiesSchema.safeParse({ ...base, web_search: false }).success).toBe(true);
    expect(LlmProviderCapabilitiesSchema.safeParse({ ...base, web_search: "no" }).success).toBe(false);
  });
});

describe("Cinatra's tools by default never move a step", () => {
  const lines = (warn: { mock: { calls: unknown[][] } }) =>
    warn.mock.calls.filter((call) => String(call[0]).includes("without Cinatra's tools"));

  it("stays on the person's default and logs one line", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const answer = await step({ agent_run_id: undefined });
    expect(answer).toMatchObject({ status: 200 });
    expect(answer.moved).toBeUndefined();
    expect(lines(warn).map((call) => call.slice(1))).toEqual([["unknown", "gemini"]]);
  });

  it("logs nothing when the default provider can use them", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await step({}, { defaultProvider: "openai" })).toMatchObject({ status: 200 });
    expect(lines(warn)).toEqual([]);
  });
});

describe("capability-only routing", () => {
  const needs = { cinatra_llm: { capabilityRequired: "function_tools" }, toolbox_ids: [] };

  it("asks the instance's default provider first", async () => {
    expect(await step(needs)).toMatchObject({ moved: "gemini" });
  });

  it("asks the others in the present order when the default cannot", async () => {
    const native = { cinatra_llm: { capabilityRequired: "native_mcp" }, toolbox_ids: [] };
    expect(await step(native)).toMatchObject({ moved: "openai" });
  });
});

// The one decision, as a table: the configured default (openai, anthropic or
// gemini), who is connected, what each states about web search, what the step
// needs. The default resolves only when it is connected (exact failover).
type Row = {
  name: string;
  fallback: LlmProviderId;
  connected: LlmProviderId[];
  states?: Record<string, boolean>;
  body: Record<string, unknown>;
  runs?: LlmProviderId;
  refused?: Record<string, unknown>;
};

const MCP = { toolbox_ids: ["cinatra-mcp"] };
const SEARCH = { toolbox_ids: ["web_search"] };
const BOTH = { toolbox_ids: ["cinatra-mcp", "web_search"] };
const NONE_NAMED = { toolbox_ids: [] };
const NATIVE = { cinatra_llm: { capabilityRequired: "native_mcp" }, toolbox_ids: [] };
const lacks = (capability: string, effectiveProvider?: string) => ({
  code: "CAPABILITY_UNSATISFIABLE",
  capability,
  ...(effectiveProvider ? { effectiveProvider } : {}),
});
const NO_PROVIDER = { code: "NO_LLM_PROVIDER" };

const ROWS: Row[] = [
  // the default is connected
  { name: "nothing named", fallback: "gemini", connected: ["gemini", "openai"], body: {}, runs: "gemini" },
  { name: "an empty list", fallback: "gemini", connected: ["gemini", "openai"], body: NONE_NAMED, runs: "gemini" },
  { name: "tools the default carries", fallback: "anthropic", connected: ["openai", "anthropic"], body: MCP, runs: "anthropic" },
  { name: "tools the default cannot carry", fallback: "gemini", connected: ["gemini", "anthropic"], body: MCP, runs: "anthropic" },
  { name: "tools nobody connected carries", fallback: "gemini", connected: ["gemini"], body: MCP, refused: lacks("native_mcp", "gemini") },
  { name: "search, the default states nothing", fallback: "openai", connected: ["openai", "anthropic"], states: { anthropic: true }, body: SEARCH, runs: "openai" },
  { name: "search, the default states false", fallback: "gemini", connected: ["gemini", "anthropic"], states: { gemini: false }, body: SEARCH, runs: "anthropic" },
  { name: "search, all state false", fallback: "gemini", connected: ["gemini", "openai"], states: { gemini: false, openai: false }, body: SEARCH, refused: lacks("web_search", "gemini") },
  { name: "both, the other states false", fallback: "gemini", connected: ["gemini", "openai"], states: { openai: false }, body: BOTH, refused: lacks("native_mcp", "gemini") },
  { name: "a declared capability", fallback: "gemini", connected: ["gemini", "openai"], body: NATIVE, runs: "openai" },
  { name: "a declared capability nobody has", fallback: "gemini", connected: ["gemini"], body: NATIVE, refused: lacks("native_mcp") },
  // the default is not connected
  { name: "no default, nothing named", fallback: "openai", connected: ["anthropic", "gemini"], body: {}, refused: NO_PROVIDER },
  { name: "no default, an empty list", fallback: "openai", connected: ["anthropic"], body: NONE_NAMED, refused: NO_PROVIDER },
  { name: "no default, tools another carries", fallback: "openai", connected: ["anthropic"], body: MCP, runs: "anthropic" },
  { name: "no default, only Gemini for tools", fallback: "openai", connected: ["gemini"], body: MCP, refused: lacks("native_mcp", "gemini") },
  { name: "no default, search another carries", fallback: "openai", connected: ["gemini"], body: SEARCH, runs: "gemini" },
  { name: "no default, search, all state false", fallback: "openai", connected: ["gemini"], states: { gemini: false }, body: SEARCH, refused: lacks("web_search", "gemini") },
  { name: "no default, a declared capability", fallback: "gemini", connected: ["openai"], body: NATIVE, runs: "openai" },
  { name: "no default, nobody for tools", fallback: "openai", connected: [], body: MCP, refused: NO_PROVIDER },
  { name: "no default, nobody for a declared capability", fallback: "openai", connected: [], body: NATIVE, refused: lacks("native_mcp") },
];

/** The provider the model call was made for: the named one, else the runtime's. */
function ranOn(): unknown {
  const call = firstDispatchCallArg();
  return call.preferredProvider ?? (call.runtime as { provider: string }).provider;
}

describe("the provider is decided once", () => {
  function instance(fallback: LlmProviderId, connected: LlmProviderId[]) {
    resolveConfiguredLlmRuntimeMock.mockResolvedValue(
      (connected.includes(fallback) ? { provider: fallback, model: "m" } : null) as never,
    );
    resolveImplicitGlobalProviderOrderMock.mockReturnValue({ providers: [fallback], storedProvider: fallback, policy: "exact" });
    resolveProviderAdapterMock.mockImplementation(async (p) => (connected.includes(p) ? { provider: p } : null));
  }

  it.each(ROWS)("$name", async (row) => {
    search = row.states ?? {};
    instance(row.fallback, row.connected);
    const res = await POST(makeReq({ user: "hi", ...row.body }));
    if (row.refused) {
      expect([res.status, await res.json()]).toMatchObject([503, row.refused]);
      expect(runResolvedSkillAwareDeterministicLlmTaskMock).not.toHaveBeenCalled();
      return;
    }
    expect(res.status).toBe(200);
    expect(ranOn()).toBe(row.runs);
  });

  it.each([
    ["a named toolbox", MCP],
    ["nothing named", {}],
  ])("reads the default once and runs on what it read, with %s", async (_name, body) => {
    instance("openai", ["openai", "anthropic", "gemini"]);
    resolveConfiguredLlmRuntimeMock
      .mockReset()
      .mockResolvedValueOnce({ provider: "openai", model: "m" } as never)
      .mockResolvedValue({ provider: "gemini", model: "m" } as never);
    expect((await POST(makeReq({ user: "hi", ...body }))).status).toBe(200);
    expect(ranOn()).toBe("openai");
    expect(resolveConfiguredLlmRuntimeMock).toHaveBeenCalledTimes(1);
  });
});

describe("one reading of the needs, on every road", () => {
  it("refuses a media step that names tools, whatever the tool", async () => {
    for (const tool of ["cinatra-mcp", "web_search"]) {
      vi.clearAllMocks();
      expect(
        await step({
          cinatra_llm: { capabilityRequired: "media_input" },
          media: { url: "https://example.test/a.mp3", kind: "audio" },
          toolbox_ids: [tool],
        }),
      ).toMatchObject({ status: 400, body: { code: "MEDIA-STEP-CARRIES-NO-TOOLS" } });
      expect(runResolvedSkillAwareDeterministicLlmTaskMock).not.toHaveBeenCalled();
    }
  });

  it("tells the adapter that a named toolbox requires native MCP", async () => {
    await step({ toolbox_ids: ["cinatra-mcp"] }, { defaultProvider: "anthropic" });
    expect(firstDispatchCallArg().capabilityRequired).toBe("native_mcp");
  });

  it("tells the adapter no requirement for tools a step gets by default", async () => {
    await step({}, { defaultProvider: "anthropic" });
    expect(firstDispatchCallArg().capabilityRequired).toBeUndefined();
  });
});

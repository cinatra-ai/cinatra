/**
 * The Cinatra tool that a run is offered (cinatra#8217). The route and the LLM
 * package are the real ones, so the package itself decides whether a provider
 * gets the tool, and builds it. The stand-ins are the stores, the credentials, the
 * token endpoint and the adapter of the provider, which records the tools it gets.
 */
import { createHmac } from "node:crypto";
import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from "vitest";
import { recordGeneratedLlmProviderDeclarations } from "../../../../../packages/agents/src/__tests__/helpers/activated-llm-provider-declarations";

type LlmProviderId = "openai" | "anthropic" | "gemini";
type ModelTool = { type: string; headers?: { Authorization?: string }; allowedTools?: string[] | null };

const {
  generateMock,
  resolveConfiguredLlmRuntimeMock,
  TOKEN_ENDPOINT,
  getLlmMcpCredentialsMock,
  readAgentRunTokenHashByIdMock,
  writeDurableRunContextBindingMock,
  clearDurableRunContextBindingsMock,
  readAgentRunByContextIdMock,
  readAgentRunByTokenHashMock,
  readAgentRunByIdMock,
  readAgentTemplateByIdMock,
  resolveAgentRunMcpActorMock,
  issueAgentRunMcpActorTokenMock,
} = vi.hoisted(() => ({
  generateMock: vi.fn(async (_: { tools?: ModelTool[] }) => ({ text: "ok", artifacts: [] })),
  // resolveConfiguredLlmRuntime returns the runtime object directly; the
  // route reads `resolvedRuntime.provider`. The openai provider gates the
  // cinatraMcpToolOverride factory creation.
  resolveConfiguredLlmRuntimeMock: vi.fn(async () => ({
    provider: "openai" as LlmProviderId,
  })),
  TOKEN_ENDPOINT: "http://localhost:3000/api/auth/oauth2/token",
  getLlmMcpCredentialsMock: vi.fn(() => ({ clientId: "c", clientSecret: "s", scope: "mcp:connect" })),
  readAgentRunTokenHashByIdMock: vi.fn(async (): Promise<string | null> => null),
  writeDurableRunContextBindingMock: vi.fn(
    async (): Promise<string | null> => "cinatra:run-ctx:v1:test-key",
  ),
  clearDurableRunContextBindingsMock: vi.fn(async () => {}),
  readAgentRunByContextIdMock: vi.fn(),
  readAgentRunByTokenHashMock: vi.fn(
    async (): Promise<{
      id: string;
      orgId: string | null;
      runBy: string | null;
    } | null> => null,
  ),
  readAgentRunByIdMock: vi.fn(),
  readAgentTemplateByIdMock: vi.fn(),
  resolveAgentRunMcpActorMock: vi.fn(),
  issueAgentRunMcpActorTokenMock: vi.fn(() => "obo-token"),
}));

vi.mock("server-only", () => ({}));
// A made-up content-editor agent and its declared `consumes`, in the generated maps.
const MADE_UP_EDITOR_PACKAGE = "@example/made-up-content-editor-agent";
const MADE_UP_EDITOR_TOOL = "made_up_content_editor_tool";
// A package of the build that is no relay agent of a widget there.
const BUILD_AGENT = "@example/build-agent";
vi.mock("@/lib/generated/extensions.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/generated/extensions.server")>();
  return {
    ...actual,
    GENERATED_WIDGET_STREAM_AGENTS: {
      ...actual.GENERATED_WIDGET_STREAM_AGENTS,
      "made-up-content-editor": {
        load: async () => ({}),
        packageName: "@example/made-up-cms-connector",
        factory: "createWidgetChatTool",
        label: "CMS",
        subjectNoun: "page",
        skillCapability: "widget-chat.made-up",
        relayAgentPackage: MADE_UP_EDITOR_PACKAGE,
        contextFields: [],
        auth: {},
      },
    },
    GENERATED_EXTENSION_CONSUMES_DECLARATIONS: {
      ...actual.GENERATED_EXTENSION_CONSUMES_DECLARATIONS,
      [MADE_UP_EDITOR_PACKAGE]: {
        consumes: [{ primitive: MADE_UP_EDITOR_TOOL, requirement: "required" }],
      },
      [BUILD_AGENT]: { consumes: [{ primitive: "build_agent_tool", requirement: "required" }] },
    },
  };
});
// The unit config stands a stub in for the package, so the real one is read by its path.
vi.mock("@cinatra-ai/llm", async () => ({
  ...(await vi.importActual<typeof import("@cinatra-ai/llm")>("../../../../../packages/llm/src/index")),
  resolveConfiguredLlmRuntime: resolveConfiguredLlmRuntimeMock,
}));
vi.mock("../../../../../packages/llm/src/registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../../packages/llm/src/registry")>()),
  resolveProviderAdapter: async (provider: LlmProviderId) => ({ provider, defaultModel: "a-model", generate: generateMock }),
}));
vi.mock("@cinatra-ai/mcp-server/credentials", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@cinatra-ai/mcp-server/credentials")>()),
  getPublicMcpServerUrl: () => "https://cinatra.example/api/mcp",
  getLlmMcpCredentials: getLlmMcpCredentialsMock,
  getLocalTokenEndpointUrl: () => TOKEN_ENDPOINT,
  getLocalMcpServerUrl: () => "http://localhost:3000/api/mcp",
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
  // cinatra#2090 S3: the declared-edge projection the route consults when a
  // co-located bundle probe misses. Null here = "no declared skill edge",
  // which keeps every case in this file on the co-located path.
  resolveDeclaredSkillEdgeForExtensionDir: vi.fn(async () => null),
  getCustomSkillForCurrentUserAndAgent: vi.fn(async () => null),
}));
vi.mock("@/lib/agents-store", () => ({
  getAssignedSkillIdsForAgent: vi.fn(async () => []),
}));
vi.mock("@/lib/agent-run-mcp-actor-token", () => ({
  issueAgentRunMcpActorToken: issueAgentRunMcpActorTokenMock,
}));
vi.mock("@/lib/agent-run-actor-resolve", () => ({
  resolveAgentRunMcpActor: resolveAgentRunMcpActorMock,
}));
vi.mock("@cinatra-ai/agents", async () => {
  const { z } = await import("zod");
  return {
    publishCallAllowed: async () => true, // cinatra#4150: no publish decision holds this run
    readAgentRunByContextId: readAgentRunByContextIdMock,
    readAgentRunById: readAgentRunByIdMock,
    readAgentRunByTokenHash: readAgentRunByTokenHashMock,
    readAgentRunTokenHashById: readAgentRunTokenHashByIdMock,
    readAgentTemplateById: readAgentTemplateByIdMock,
    // Run-execution-environment seam consumed by the route via
    // resolve-run-execution-binding.ts (exec-plane S3 A2, cinatra#1708). These
    // runs declare NO environment, so the resolver reports `kind:"none"` and the
    // binding resolves to L0 — the route path under test is unchanged.
    resolveRunExecutionEnvironment: () => ({ kind: "none" }),
    // …and the DECLARATION-SOURCE reader's pin classifier (epic #1705). These
    // runs carry no A2A version pin, so the classifier is never invoked; the
    // readers exist only to satisfy the module's imports.
    resolvePinnedRunSnapshot: async () => null,
    readAgentTemplateVersionById: async () => null,
    readAgentTemplateVersionBySemver: async () => null,
    PinnedRunSnapshotUnreachableError: class extends Error {},
    // Capability-matrix helpers consumed by _llm-dispatch.ts (engineering#417).
    // Pure mirrors of llm-provider-policy.ts so the dispatch capability gate +
    // actionable 503 message resolve without the heavy real barrel.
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
let clearLlmProviderDeclarations: () => void = () => {};
beforeAll(async () => {
  clearLlmProviderDeclarations = await recordGeneratedLlmProviderDeclarations();
});
afterAll(() => clearLlmProviderDeclarations());

let POST: (req: Request) => Promise<Response>;
const BRIDGE_TOKEN = "test-token-32chars-XYZXYZXYZXYZ";
const AUTH_SECRET = "test-better-auth-secret-for-binding-unit";

const RUN = {
  id: "run-1",
  orgId: "org-1",
  runBy: "user-1",
  sourceType: null,
  templateId: "tpl-1",
  projectId: null,
  oboCeiling: [{ tier: "organization", id: "org-1" }],
};

function makeReq(
  body: Record<string, unknown>,
  headers: Record<string, string>,
): Request {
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
  readAgentRunByContextIdMock.mockResolvedValue(null);
  readAgentRunByTokenHashMock.mockResolvedValue(null);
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
  resolveConfiguredLlmRuntimeMock.mockResolvedValue({ provider: "openai" });
  issueAgentRunMcpActorTokenMock.mockReturnValue("obo-token");
  vi.stubGlobal("fetch", async (url: unknown) => {
    if (String(url) !== TOKEN_ENDPOINT) throw new Error(`unexpected request: ${String(url)}`);
    return Response.json({ access_token: "machine-token" });
  });
  readAgentRunTokenHashByIdMock.mockResolvedValue(null);
  writeDurableRunContextBindingMock.mockResolvedValue(
    "cinatra:run-ctx:v1:test-key",
  );
  const mod = await import("../route");
  POST = mod.POST;
});

const ORDINARY = "@example/ordinary-agent";
const RECORDED = "@example/recorded-agent";
const STEP = "write_text";
const ATTEST_KEY = "step-attest-key-under-test";
const HASH = "a".repeat(64);
const FLOW = JSON.stringify({
  component_type: "Flow",
  $referenced_components: { [STEP]: { component_type: "ApiNode", id: STEP, metadata: { cinatra: {} } } },
});

type Entry = { agent: string; org: string | null; status: string };
const store = vi.hoisted(() => ({ entries: [] as Entry[], readable: true, noneDeclared: false }));

vi.mock("@/lib/widget-stream-agents.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/widget-stream-agents.server")>();
  const query = async (text: string, values?: readonly unknown[]) => {
    if (!store.readable) throw new Error("db down");
    if (text.includes("status = 'approved'")) return [];
    expect(text).toContain("org_id IS NULL OR org_id = $1");
    return store.entries
      .filter((entry) => entry.org === null || entry.org === values?.[0])
      .map((entry) => ({ canon_json: JSON.stringify({ relayAgentPackage: entry.agent }), status: entry.status }));
  };
  const deps = {
    metadataGrantDeps: { query },
    resolveInstallAnchor: async (name: string) => (name === RECORDED ? { digest: HASH } : null),
    resolveVerifiedStoreDir: async () => ({
      storeDir: "/data",
      digest: HASH,
      consumesDeclaration: { consumes: [{ primitive: "recorded_agent_tool", requirement: "required" }] },
    }),
  } as unknown as Parameters<typeof actual.contentEditorToolOffer>[1];
  return {
    ...actual,
    contentEditorToolOffer: async (run: Parameters<typeof actual.contentEditorToolOffer>[0]) => {
      const offer = await actual.contentEditorToolOffer(run, deps);
      return offer && store.noneDeclared ? [] : offer;
    },
  };
});
vi.mock("@cinatra-ai/agents/store", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  verifyRunExecutedSource: async (_run: string, _org: string, proof: unknown) => proof,
  readCurrentRunStepToolPolicy: async () => ({ source: FLOW }),
}));
// The made-up agents have no package on disk to read an execution environment from.
vi.mock("@/lib/execution/resolve-run-environment-sources", () => ({
  resolveRunEnvironmentSources: vi.fn(async () => ({})),
}));

/** One call of a verified step of a run: the Cinatra tools that the provider's adapter gets. */
async function offeredTools(packageName: string, sourceType = "agent_builder") {
  const row = { ...RUN, sourceType, a2aContextId: "ctx-1", executionAttemptId: "attempt-1" };
  readAgentRunByTokenHashMock.mockResolvedValue(row);
  readAgentRunByIdMock.mockResolvedValue(row);
  readAgentRunByContextIdMock.mockResolvedValue(row);
  readAgentTemplateByIdMock.mockResolvedValue({ ownerLevel: "organization", ownerId: "org-1", packageName });
  const expiry = Math.floor(Date.now() / 1000) + 60;
  const signature = createHmac("sha256", ATTEST_KEY)
    .update(["s2", "ctx-1", STEP, "attempt-1", HASH, HASH, HASH, expiry].join("\n"))
    .digest("hex");
  generateMock.mockClear();
  const res = await POST(
    makeReq(
      { user: "hi" },
      {
        "x-cinatra-run-token": "raw-run-token",
        "x-cinatra-a2a-context-id": "ctx-1",
        "x-cinatra-step-node": STEP,
        "x-cinatra-execution-attempt": "attempt-1",
        "x-cinatra-step-attestation": `s2:${expiry}:${signature}`,
        "x-cinatra-raw-source": HASH,
        "x-cinatra-executed-source": HASH,
        "x-cinatra-declaration-source": HASH,
      },
    ),
  );
  expect(res.status, await res.clone().text()).toBe(200);
  expect(generateMock).toHaveBeenCalledOnce();
  return (generateMock.mock.calls[0]![0].tools ?? []).flatMap((tool) =>
    tool.type === "mcp" ? [{ authorization: tool.headers?.Authorization, allowedTools: tool.allowedTools }] : [],
  );
}

const NOT_LIMITED = [{ authorization: "Bearer obo-token", allowedTools: null }];

beforeEach(() => {
  vi.stubEnv("CINATRA_CONTEXT_ATTEST_KEY", ATTEST_KEY);
  Object.assign(store, { entries: [], readable: true, noneDeclared: false });
});
afterAll(() => vi.unstubAllEnvs());

describe.each(["openai", "anthropic"] as const)("the Cinatra tools of a call of a run (%s)", (provider) => {
  beforeEach(() => {
    resolveConfiguredLlmRuntimeMock.mockResolvedValue({ provider });
  });

  it("are the declared ones for a content editor's agent of the build", async () => {
    const [tool, ...rest] = await offeredTools(MADE_UP_EDITOR_PACKAGE);
    expect(rest).toEqual([]);
    expect(tool!.authorization).toBe("Bearer obo-token");
    expect(tool!.allowedTools).toContain(MADE_UP_EDITOR_TOOL);
    expect(tool!.allowedTools).not.toContain("recorded_agent_tool");
  });

  it("are the declared ones for an agent that a recorded entry names", async () => {
    for (const status of ["approved", "pending", "revoked"]) {
      for (const org of [null, "org-1"]) {
        store.entries = [{ agent: RECORDED, org, status }];
        const [tool] = await offeredTools(RECORDED);
        expect(tool!.allowedTools).toEqual(expect.arrayContaining(["recorded_agent_tool", MADE_UP_EDITOR_TOOL]));
      }
    }
  });

  it("are the declared ones for an agent of the build that a recorded entry names", async () => {
    store.entries = [{ agent: BUILD_AGENT, org: null, status: "approved" }];
    const [tool] = await offeredTools(BUILD_AGENT);
    expect(tool!.allowedTools).toContain("build_agent_tool");
  });

  it("are not limited for an agent that only an entry of another organization names", async () => {
    store.entries = [{ agent: RECORDED, org: "org-2", status: "approved" }];
    expect(await offeredTools(RECORDED)).toEqual(NOT_LIMITED);
  });

  it("are not limited for any other agent", async () => {
    store.entries = [{ agent: RECORDED, org: "org-1", status: "approved" }];
    expect(await offeredTools(ORDINARY)).toEqual(NOT_LIMITED);
  });

  it("are the content editors' declared ones for every agent while the entries cannot be read", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    store.readable = false;
    const [tool] = await offeredTools(ORDINARY);
    expect(tool!.allowedTools).toContain(MADE_UP_EDITOR_TOOL);
  });

  it.each(["public_site_widget", "content_editor_dispatch"])("are the declared ones for a run of the source %s", async (sourceType) => {
    const [tool] = await offeredTools(ORDINARY, sourceType);
    expect(tool!.allowedTools).toContain(MADE_UP_EDITOR_TOOL);
  });

  it("are none when the list is empty", async () => {
    store.noneDeclared = true;
    expect(await offeredTools(MADE_UP_EDITOR_PACKAGE)).toEqual([]);
  });
});

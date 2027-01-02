/**
 * The Cinatra tool that a run is offered (cinatra#8217). The route and the LLM
 * package are the real ones, so the package itself decides whether a provider
 * gets the tool, and builds it. The stand-ins are the stores, the credentials, the
 * token endpoint and the adapter of the provider, which records the tools it gets.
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
  resolveConfiguredLlmRuntimeMock: vi.fn(async () => ({ provider: "" })),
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
// cinatra#5957: this file has no database; nothing was picked as context for the runs here.
vi.mock("@/lib/artifacts/run-context-selections-store", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  readRunContextAnswers: () => [],
}));
// A made-up content-editor agent and its declared `consumes`, in the generated maps.
const MADE_UP_EDITOR_PACKAGE = "@example/made-up-content-editor-agent";
const MADE_UP_EDITOR_TOOL = "made_up_content_editor_tool";
// A package of the build that is no relay agent of a widget there.
const BUILD_AGENT = "@example/build-agent";
const BUILD_AGENT_TOOL = "build_agent_tool";
const declarations = vi.hoisted(() => ({}) as Record<string, { consumes?: unknown }>);
vi.mock("@/lib/generated/extensions.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/generated/extensions.server")>();
  return {
    ...actual,
    GENERATED_WIDGET_STREAM_AGENTS: {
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
    GENERATED_EXTENSION_CONSUMES_DECLARATIONS: declarations,
  };
});
// The unit config stands a stub in for the package, so the real one is read by its path.
vi.mock("@cinatra-ai/llm", async () => ({
  ...(await vi.importActual<typeof import("@cinatra-ai/llm")>("../../../../../packages/llm/src/index")),
  resolveConfiguredLlmRuntime: resolveConfiguredLlmRuntimeMock,
}));
vi.mock("../../../../../packages/llm/src/registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../../packages/llm/src/registry")>()),
  resolveProviderAdapter: async (provider: string) => ({ provider, defaultModel: "a-model", generate: generateMock }),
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
vi.mock("@/lib/run-selected-skill-revisions", () => ({ readRunSkillChoice: () => ({ kind: "unanswered" }) }));
vi.mock("@/lib/agent-run-actor-resolve", () => ({
  resolveAssignedSkillIdsForRun: async () => [],
  resolveAgentRunMcpActor: resolveAgentRunMcpActorMock,
}));
vi.mock("@cinatra-ai/agents", async () => {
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
    // The checks of what a provider can do, from their own module.
    ...(await vi.importActual<object>("../../../../../packages/agents/src/llm-provider-policy")),
  };
});

let clearLlmProviderDeclarations: () => void = () => {};
beforeAll(() => {
  clearLlmProviderDeclarations = recordLlmProviderDeclarations(madeUpLlmProviderCatalog());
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
const flowOf = (cinatra: Record<string, unknown>) => JSON.stringify({
  component_type: "Flow",
  nodes: [{ $component_ref: STEP }],
  $referenced_components: { [STEP]: { component_type: "ApiNode", id: STEP, url: "{{CINATRA_BASE_URL}}/api/llm-bridge", metadata: { cinatra } } },
});
const FLOW = flowOf({});
const OPTIONAL_FLOW = flowOf({ riskClass: "read_only", optional: { tolerates: ["could_not_run"], defaults: {} } });

const CANON = {
  v: 2,
  agentSlug: "recorded-content-editor",
  packageName: "@example/recorded-connector",
  moduleExportKey: "./widget-chat-tool",
  factory: "createWidgetChatTool",
  skillCapability: "widget-chat.recorded-content-editor",
  contextFields: [{ key: "postId", maxLength: 32 }],
  label: "CMS",
  subjectNoun: "page",
  auth: {
    tokenConfigKey: "recorded_widget_auth",
    instancesConfigKey: "recorded",
    requiredInstanceFields: ["id"],
    requireUserToken: true,
  },
};

type Entry = { agent: string; org: string | null; status: string };
const store = vi.hoisted(() => ({ entries: [] as Entry[], readable: true, flow: "" }));
const { servedReadsMock } = vi.hoisted(() => ({ servedReadsMock: vi.fn(async (): Promise<string[]> => []) }));
vi.mock("@/lib/mcp-server", () => ({ listAgentRunServedReadOnlyToolNames: servedReadsMock }));

vi.mock("@/lib/widget-stream-agents.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/widget-stream-agents.server")>();
  const query = async (text: string, values?: readonly unknown[]) => {
    if (!store.readable) throw new Error("db down");
    if (text.includes("status = 'approved'")) return [];
    expect(text).toContain("org_id IS NULL OR org_id = $1");
    return store.entries
      .filter((entry) => entry.org === null || entry.org === values?.[0])
      .map((entry) => ({ canon_json: JSON.stringify({ ...CANON, relayAgentPackage: entry.agent }), status: entry.status }));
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
    contentEditorToolOffer: (run: Parameters<typeof actual.contentEditorToolOffer>[0]) => actual.contentEditorToolOffer(run, deps),
  };
});
vi.mock("@cinatra-ai/agents/store", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  verifyRunExecutedSource: async (_run: string, _org: string, proof: unknown) => proof,
  readCurrentRunStepToolPolicy: async () => ({ source: store.flow }),
}));
// The made-up agents have no package on disk to read an execution environment from.
vi.mock("@/lib/execution/resolve-run-environment-sources", () => ({
  resolveRunEnvironmentSources: vi.fn(async () => ({})),
}));

/** One call of a verified step of a run: the Cinatra tools that the provider's adapter gets. */
async function offeredTools(packageName: string | null, sourceType = "agent_builder") {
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

/** Exactly one server with exactly these tools; null is an offer that is not limited. */
const only = (...tools: (string | null)[]) => [
  { authorization: "Bearer obo-token", allowedTools: tools[0] === null ? null : tools },
];

beforeEach(() => {
  vi.stubEnv("CINATRA_CONTEXT_ATTEST_KEY", ATTEST_KEY);
  Object.assign(store, { entries: [], readable: true, flow: FLOW });
  declarations[MADE_UP_EDITOR_PACKAGE] = { consumes: [{ primitive: MADE_UP_EDITOR_TOOL, requirement: "required" }] };
  declarations[BUILD_AGENT] = { consumes: [{ primitive: BUILD_AGENT_TOOL, requirement: "required" }] };
});
afterAll(() => vi.unstubAllEnvs());

describe.each(PROVIDERS)("the Cinatra tools of a call of a run (%s)", (provider) => {
  beforeEach(() => {
    resolveConfiguredLlmRuntimeMock.mockResolvedValue({ provider });
  });

  it("are the declared ones for a content editor's agent of the build", async () => {
    expect(await offeredTools(MADE_UP_EDITOR_PACKAGE)).toEqual(only(MADE_UP_EDITOR_TOOL));
  });

  it("are the declared ones for an agent that a recorded entry names", async () => {
    for (const status of ["approved", "pending", "revoked"]) {
      for (const org of [null, "org-1"]) {
        store.entries = [{ agent: RECORDED, org, status }];
        expect(await offeredTools(RECORDED)).toEqual(only(MADE_UP_EDITOR_TOOL, "recorded_agent_tool"));
      }
    }
  });

  it("are the declared ones for an agent of the build that a recorded entry names", async () => {
    store.entries = [{ agent: BUILD_AGENT, org: null, status: "approved" }];
    expect(await offeredTools(BUILD_AGENT)).toEqual(only(BUILD_AGENT_TOOL, MADE_UP_EDITOR_TOOL));
  });

  it("are not limited for an agent that only an entry of another organization names", async () => {
    store.entries = [{ agent: RECORDED, org: "org-2", status: "approved" }];
    expect(await offeredTools(RECORDED)).toEqual(only(null));
  });

  it.each([ORDINARY, null])("are not limited for any other agent (package %s)", async (packageName) => {
    store.entries = [{ agent: RECORDED, org: "org-1", status: "approved" }];
    expect(await offeredTools(packageName)).toEqual(only(null));
  });

  it("are the content editors' declared ones for every agent while the entries cannot be read", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    store.readable = false;
    for (const packageName of [ORDINARY, RECORDED, null]) {
      expect(await offeredTools(packageName)).toEqual(only(MADE_UP_EDITOR_TOOL));
    }
  });

  describe.each(["public_site_widget", "content_editor_dispatch"])("in a run of the source %s", (sourceType) => {
    it("are the declared ones for every agent", async () => {
      for (const packageName of [ORDINARY, MADE_UP_EDITOR_PACKAGE, null]) {
        expect(await offeredTools(packageName, sourceType)).toEqual(only(MADE_UP_EDITOR_TOOL));
      }
    });

    it("hold the own ones of an agent that a recorded entry of its organization names", async () => {
      for (const status of ["approved", "pending", "revoked"]) {
        store.entries = [{ agent: RECORDED, org: "org-1", status }];
        expect(await offeredTools(RECORDED, sourceType)).toEqual(only(MADE_UP_EDITOR_TOOL, "recorded_agent_tool"));
      }
      declarations[MADE_UP_EDITOR_PACKAGE] = {};
      expect(await offeredTools(RECORDED, sourceType)).toEqual(only("recorded_agent_tool"));
    });

    it("hold nothing of an agent that only an entry of another organization names", async () => {
      store.entries = [{ agent: RECORDED, org: "org-2", status: "approved" }];
      expect(await offeredTools(RECORDED, sourceType)).toEqual(only(MADE_UP_EDITOR_TOOL));
      declarations[MADE_UP_EDITOR_PACKAGE] = {};
      expect(await offeredTools(RECORDED, sourceType)).toEqual([]);
    });

    it("are the content editors' declared ones while the entries cannot be read", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      store.entries = [{ agent: RECORDED, org: "org-1", status: "approved" }];
      store.readable = false;
      expect(await offeredTools(RECORDED, sourceType)).toEqual(only(MADE_UP_EDITOR_TOOL));
    });
  });

  it("are only marked reads for an optional step, within the declared ones of a content editor's agent", async () => {
    store.flow = OPTIONAL_FLOW;
    declarations[MADE_UP_EDITOR_PACKAGE] = { consumes: ["tool_a", "tool_b"].map((primitive) => ({ primitive, requirement: "required" })) };
    servedReadsMock.mockResolvedValueOnce(["tool_b", "tool_c"]);
    expect(await offeredTools(MADE_UP_EDITOR_PACKAGE)).toEqual(only("tool_b"));
    // While the marked reads of another agent's run cannot be read, the server is built without a list, and the
    // empty policy of the step removes it.
    servedReadsMock.mockRejectedValueOnce(new Error("unavailable"));
    expect(await offeredTools(ORDINARY)).toEqual([]);
  });

  it("are none when none is declared", async () => {
    declarations[MADE_UP_EDITOR_PACKAGE] = {};
    expect(await offeredTools(MADE_UP_EDITOR_PACKAGE)).toEqual([]);
  });
});

describe("a model step of a test run (cinatra#6310)", () => {
  const OUTSIDE = "example-connector-toolbox";
  const step = async (toolbox_ids: string[] | undefined) => {
    const row = { ...RUN, sourceType: "agent_builder" };
    readAgentRunByTokenHashMock.mockResolvedValue(row);
    readAgentRunByIdMock.mockResolvedValue(row);
    const res = await POST(makeReq({ user: "hi", toolbox_ids }, { "x-cinatra-run-token": "raw-run-token" }));
    return { status: res.status, body: await res.json(), calls: generateMock.mock.calls.length };
  };

  it.each([[[OUTSIDE]], [["cinatra-mcp", OUTSIDE]]])("with the toolboxes %j is not run", async (toolboxes) => {
    const { isTestAgentRun } = await import("@/lib/authz/test-agent-run");
    vi.mocked(isTestAgentRun).mockResolvedValueOnce(true);
    expect(await step(toolboxes)).toMatchObject({
      status: 403, calls: 0,
      body: { code: "test_run_only_reads", error: expect.stringMatching(/Cinatra's own tools only/) },
    });
    expect(isTestAgentRun).toHaveBeenCalledWith(RUN.id);
  });

  it.each([[undefined], [["cinatra-mcp"]], [["cinatra-mcp", "web_search"]], [[]]])("with the toolboxes %j runs, without a look at the run", async (toolboxes) => {
    const { isTestAgentRun } = await import("@/lib/authz/test-agent-run");
    vi.mocked(isTestAgentRun).mockClear();
    expect(await step(toolboxes)).toMatchObject({ status: 200, calls: 1 });
    expect(isTestAgentRun).not.toHaveBeenCalled();
  });

  it("names a connector's toolbox as before in an ordinary run", async () => {
    expect(await step([OUTSIDE])).toMatchObject({ status: 200, calls: 1 });
  });

  // The call names its run by the context id alone: it carries no run token, or one that resolves no run.
  it.each([
    ["no run token", {}],
    ["a run token that resolves no run", { "x-cinatra-run-token": "raw-run-token" }],
  ])("is asked for the run of the context id, with %s", async (_case, token) => {
    const { isTestAgentRun } = await import("@/lib/authz/test-agent-run");
    readAgentRunByContextIdMock.mockResolvedValue({ ...RUN, a2aContextId: "ctx-1" });
    const call = () => POST(makeReq({ user: "hi", toolbox_ids: [OUTSIDE] }, { ...token, "x-cinatra-a2a-context-id": "ctx-1" }));
    vi.mocked(isTestAgentRun).mockResolvedValueOnce(true);
    const refused = await call();
    expect([refused.status, (await refused.json()).code]).toEqual([403, "test_run_only_reads"]);
    expect(generateMock).not.toHaveBeenCalled();
    expect((await call()).status).toBe(200);
    expect(generateMock).toHaveBeenCalledOnce();
  });
});

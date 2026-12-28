/**
 * The offer of tools of a run (cinatra#8217). The route, the
 * reading of the recorded entries and the tool policy are the real ones; the
 * recorded entries are held in memory.
 */
import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { recordGeneratedLlmProviderDeclarations } from "../../../../../packages/agents/src/__tests__/helpers/activated-llm-provider-declarations";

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
  setAgentRunToolOfferMock,
} = vi.hoisted(() => ({
  setAgentRunToolOfferMock: vi.fn(async (_run: string, offer: { tools: string[] | null }) => offer),
  runResolvedSkillAwareDeterministicLlmTaskMock: vi.fn(
    async (_input: Record<string, unknown>) => ({ text: "ok", artifacts: [] }),
  ),
  resolveProviderAdapterMock: vi.fn(
    async (provider: LlmProviderId): Promise<{ provider: LlmProviderId } | null> => ({
      provider,
    }),
  ),
  // resolveConfiguredLlmRuntime returns the runtime object directly; the
  // route reads `resolvedRuntime.provider`. The openai provider gates the
  // cinatraMcpToolOverride factory creation.
  resolveConfiguredLlmRuntimeMock: vi.fn(async () => ({
    provider: "openai" as LlmProviderId,
  })),
  getLlmMcpCredentialsMock: vi.fn(
    (): { clientId: string; clientSecret: string } | null => null,
  ),
  buildLlmMcpServerToolForAgentRunMock: vi.fn(() => ({ type: "mcp-tool" })),
  // #1195 — the bridge now mints the machine fallback tool ITSELF (inside the
  // override) so it can key the durable run-context binding to the exact
  // per-mint access token. MACHINE_TOOL mirrors buildCinatraMcpServerTool's
  // shape (headers.Authorization carries the bearer the bridge reads back).
  buildLlmMcpServerToolMock: vi.fn(
    async (): Promise<{ type: string; headers: { Authorization: string } } | null> => ({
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
}));

vi.mock("server-only", () => ({}));
// A made-up content-editor agent and its declared `consumes`, in the generated maps.
const MADE_UP_EDITOR_PACKAGE = "@example/made-up-content-editor-agent";
const MADE_UP_EDITOR_TOOL = "made_up_content_editor_tool";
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
    },
  };
});
vi.mock("@cinatra-ai/llm", () => ({
  runResolvedSkillAwareDeterministicLlmTask:
    runResolvedSkillAwareDeterministicLlmTaskMock,
  resolveProviderAdapter: resolveProviderAdapterMock,
  resolveConfiguredLlmRuntime: resolveConfiguredLlmRuntimeMock,
  getLlmMcpCredentials: getLlmMcpCredentialsMock,
  buildLlmMcpServerToolForAgentRun: buildLlmMcpServerToolForAgentRunMock,
  buildLlmMcpServerTool: buildLlmMcpServerToolMock,
  createLocalSkillShellTool: vi.fn(() => null),
  openAiModelSupportsShell: (modelId: string) =>
    modelId !== "gpt-5" && modelId !== "gpt-5-mini",
  PreferredProviderUnavailableError: class extends Error {},
  uploadFile: vi.fn(),
}));
vi.mock("@cinatra-ai/agents/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@cinatra-ai/agents/store")>()),
  setAgentRunToolOffer: setAgentRunToolOfferMock,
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
  runResolvedSkillAwareDeterministicLlmTaskMock.mockResolvedValue({
    text: "ok",
    artifacts: [],
  });
  buildLlmMcpServerToolMock.mockResolvedValue({
    type: "mcp",
    headers: { Authorization: "Bearer machine-token-abc" },
  });
  readAgentRunTokenHashByIdMock.mockResolvedValue(null);
  writeDurableRunContextBindingMock.mockResolvedValue(
    "cinatra:run-ctx:v1:test-key",
  );
  const mod = await import("../route");
  POST = mod.POST;
});

// Force the cinatraMcpToolOverride factory to actually execute (it is lazy:
// the route returns it as a thunk to the orchestration layer). Invoking it
// is what calls resolveAgentRunMcpActor.
async function invokeOverride(): Promise<unknown> {
  const call = runResolvedSkillAwareDeterministicLlmTaskMock.mock.calls[0];
  if (!call) throw new Error("expected dispatch to have been called");
  const arg = call[0] as { cinatraMcpToolOverride?: () => Promise<unknown> };
  if (!arg.cinatraMcpToolOverride) return undefined;
  return arg.cinatraMcpToolOverride();
}

const RUN_TOKEN = "raw-run-token-xyz";
const PROBE = {
  id: RUN.id,
  orgId: RUN.orgId,
  runBy: RUN.runBy,
};

import {
  canonicalJsonStringify,
  computeWidgetStreamBindingHashV2,
  type WidgetStreamMetadataCanonV2,
  type WidgetStreamMetadataGrantClaim,
} from "@/lib/extension-capability-ownership-grants";
import type { WidgetStreamRuntimeResolveDeps } from "@/lib/widget-stream-agents.server";
import type { ConsumesDeclaration } from "@/lib/extension-declared-consumes";

const RUNTIME_PKG = "@example/runtime-cms-connector";
const RUNTIME_SLUG = "runtime-cms-content-editor";
const RUNTIME_RELAY = "@example/runtime-cms-editor-agent";
const RUNTIME_TOKEN_KEY = "runtime_cms_widget_auth";
const DIGEST = "d".repeat(64);

function runtimeClaim(): WidgetStreamMetadataGrantClaim {
  const canon: WidgetStreamMetadataCanonV2 = {
    v: 2,
    agentSlug: RUNTIME_SLUG,
    packageName: RUNTIME_PKG,
    moduleExportKey: "./widget-chat-tool",
    factory: "createRuntimeCmsWidgetChatTool",
    relayAgentPackage: RUNTIME_RELAY,
    skillCapability: `widget-chat.${RUNTIME_SLUG}`,
    contextFields: [{ key: "postId", maxLength: 32 }],
    label: "RuntimeCMS",
    subjectNoun: "post",
    auth: {
      tokenConfigKey: RUNTIME_TOKEN_KEY,
      instancesConfigKey: "runtime_cms",
      requiredInstanceFields: ["id", "name"],
      requireUserToken: true,
    },
  };
  return {
    agentSlug: canon.agentSlug,
    packageName: canon.packageName,
    canon,
    canonJson: canonicalJsonStringify(canon),
    bindingHashV2: computeWidgetStreamBindingHashV2(canon),
  };
}

type GrantRow = {
  id: string;
  package_name: string;
  org_id: string | null;
  agent_slug: string;
  binding_hash_v2: string;
  canon_json: string;
  status: string;
  approved_by: string | null;
  revoked_by: string | null;
  revoked_at: string | null;
  row_version: number;
};

function grantRow(status: "approved" | "pending" | "revoked"): GrantRow {
  const claim = runtimeClaim();
  return {
    id: "g-1",
    package_name: claim.packageName,
    org_id: null,
    agent_slug: claim.agentSlug,
    binding_hash_v2: claim.bindingHashV2,
    canon_json: claim.canonJson,
    status,
    approved_by: status === "approved" ? "admin-1" : null,
    revoked_by: null,
    revoked_at: null,
    row_version: 1,
  };
}

/** Runtime seams: the grant rows, and the declaration the store record of each
 * runtime-installed package carries (`null` = the record carries none). The
 * declaration rides on the verified store dir, as the default store reading
 * hands it over. `defaultStore` leaves the verified-dir seam out, so the real
 * resolver runs over a store double (see `loadWithStore`). */
function runtimeDeps(input: {
  rows: GrantRow[];
  storeDeclarations?: Record<string, ConsumesDeclaration | null>;
  defaultStore?: boolean;
}): WidgetStreamRuntimeResolveDeps {
  const deps: WidgetStreamRuntimeResolveDeps = {
    metadataGrantDeps: {
      query: async <T>(text: string, values?: readonly unknown[]): Promise<T[]> => {
        if (text.includes("SELECT canon_json")) return input.rows as T[];
        if (text.includes("ORDER BY agent_slug")) {
          return input.rows.filter((r) => r.org_id === null && r.status === "approved") as T[];
        }
        if (text.includes("agent_slug = $1 AND org_id IS NULL AND status = 'approved'")) {
          return input.rows
            .filter((r) => r.agent_slug === values?.[0] && r.org_id === null && r.status === "approved")
            .slice(0, 2) as T[];
        }
        if (text.includes("package_name = $1 AND agent_slug = $2")) {
          return input.rows
            .filter((r) => r.package_name === values?.[0] && r.agent_slug === values?.[1])
            .slice(0, 1) as T[];
        }
        throw new Error(`unexpected SQL: ${text}`);
      },
    },
    ownershipGrantDeps: {
      query: async <T>(text: string, values?: readonly unknown[]): Promise<T[]> => {
        if (text.includes("token_config_key = $1")) {
          return (values?.[0] === RUNTIME_TOKEN_KEY ? [{ package_name: RUNTIME_PKG }] : []) as T[];
        }
        throw new Error(`unexpected SQL: ${text}`);
      },
    },
    isSignedActivated: (pkg) => pkg === RUNTIME_PKG,
    resolveInstallAnchor: async () => ({
      integrity: "sha512-trusted",
      contentHash: "trusted-content-hash",
      registryUrl: null,
      digest: DIGEST,
      kind: "connector",
    }),
    resolveVerifiedStoreDir: async (pkg) => {
      const declarations = input.storeDeclarations ?? {};
      return {
        storeDir: `/data/${pkg}/${DIGEST}`,
        digest: DIGEST,
        consumesDeclaration: Object.prototype.hasOwnProperty.call(declarations, pkg) ? declarations[pkg]! : null,
      };
    },
    readClaimsFromStore: async () => [runtimeClaim()],
  };
  if (input.defaultStore) delete deps.resolveVerifiedStoreDir;
  return deps;
}


// The made-up agent has no package on disk to read an execution environment from.
vi.mock("@/lib/execution/resolve-run-environment-sources", () => ({
  resolveRunEnvironmentSources: vi.fn(async () => ({})),
}));

const approvals = vi.hoisted(() => ({ deps: null as unknown }));
vi.mock("@/lib/widget-stream-agents.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/widget-stream-agents.server")>();
  const deps = () => approvals.deps as WidgetStreamRuntimeResolveDeps;
  return {
    ...actual,
    resolveRunToolOffer: (name: string | null | undefined) => actual.resolveRunToolOffer(name, deps()),
    inAdminCmsContentEditorDeclaredTools: () => actual.inAdminCmsContentEditorDeclaredTools(deps()),
  };
});

const DECLARED = { [RUNTIME_RELAY]: { consumes: [{ primitive: "runtime_read", requirement: "required" as const }] } };
const recorded = (status: "approved" | "pending" | "revoked") =>
  runtimeDeps({ rows: [grantRow(status)], storeDeclarations: DECLARED });
const unreadable = () => ({
  ...recorded("approved"),
  metadataGrantDeps: { query: async () => { throw new Error("connection reset"); } },
});
const ORDINARY = "@example/ordinary-agent";

/** One model call of a run: the tools it is offered; null is every tool the run may use. */
async function offered(run: { sourceType?: string; packageName?: string; toolOffer?: unknown; template?: null } = {}): Promise<string[] | null> {
  readAgentRunByTokenHashMock.mockResolvedValue(PROBE);
  readAgentRunByIdMock.mockResolvedValue({ ...RUN, sourceType: run.sourceType ?? "agent_builder", toolOffer: run.toolOffer });
  readAgentTemplateByIdMock.mockResolvedValue(
    run.template === null
      ? null
      : { ownerLevel: "organization", ownerId: "org-1", packageName: run.packageName ?? RUNTIME_RELAY },
  );
  runResolvedSkillAwareDeterministicLlmTaskMock.mockClear();
  buildLlmMcpServerToolForAgentRunMock.mockClear();
  const res = await POST(makeReq({ user: "hi" }, { "x-cinatra-run-token": RUN_TOKEN }));
  expect(res.status, await res.clone().text()).toBe(200);
  await invokeOverride();
  const calls = buildLlmMcpServerToolForAgentRunMock.mock.calls as unknown as unknown[][];
  expect(calls).toHaveLength(1);
  expect(calls[0]).toHaveLength(4);
  return calls[0]![3] as string[] | null;
}

describe("the tools offered to a run of an agent with recorded declared tools", () => {
  beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));

  it("offers a run the same declared tools at each call", async () => {
    const reads = (["approved", "pending", "revoked"] as const).map(recorded);
    for (const first of reads) {
      for (const next of [...reads, unreadable()]) {
        setAgentRunToolOfferMock.mockClear();
        approvals.deps = first;
        const tools = await offered();
        expect(tools).toContain("runtime_read");
        expect(setAgentRunToolOfferMock).toHaveBeenCalledExactlyOnceWith(RUN.id, { tools });
        approvals.deps = next;
        expect(await offered({ toolOffer: { tools } })).toEqual(tools);
        expect(setAgentRunToolOfferMock).toHaveBeenCalledOnce();
      }
    }
  });

  it("offers what the run keeps when another call settled it first", async () => {
    approvals.deps = recorded("approved");
    setAgentRunToolOfferMock.mockResolvedValueOnce({ tools: ["kept_read"] });
    expect(await offered()).toEqual(["kept_read"]);
  });

  it("offers no tool when there is no answer", async () => {
    approvals.deps = unreadable();
    expect(await offered()).toEqual([]);
    approvals.deps = recorded("approved");
    expect(await offered({ template: null })).toEqual([]);
    expect(setAgentRunToolOfferMock).not.toHaveBeenCalled();
  });

  it("a run of the site widget is offered the declared tools whichever agent it has", async () => {
    approvals.deps = recorded("approved");
    expect(await offered({ sourceType: "public_site_widget", packageName: ORDINARY })).toContain("runtime_read");
  });
});

describe("the tools offered to a run of an agent without such a record", () => {
  it("are not limited", async () => {
    approvals.deps = recorded("approved");
    expect(await offered({ packageName: ORDINARY })).toBeNull();
    expect(setAgentRunToolOfferMock).toHaveBeenCalledExactlyOnceWith(RUN.id, { tools: null });
    approvals.deps = unreadable();
    expect(await offered({ packageName: ORDINARY, toolOffer: { tools: null } })).toBeNull();
  });
});

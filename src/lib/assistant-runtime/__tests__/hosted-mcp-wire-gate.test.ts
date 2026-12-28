// THE WIRE GATE — the self-MCP catalog reaches every provider as ONE hosted MCP
// reference, never as inline function schemas (cinatra#2776).
//
// WHY THIS EXISTS. The invariant has been re-established repeatedly (#500/#530,
// #1037/#1304, #1699/#1709, #1715/#1972) and nothing in CI asserted it
// END-TO-END. The two guards that looked like they did, do not:
//   · `cinatra-parity.test.ts` asserts the RUNTIME supplies an MCP entry, with
//     both the MCP builder and `stream()` mocked — it never reaches connector
//     serialization;
//   · the connectors' own serialization tests mock the provider SDK module, so
//     they capture the adapter's PRE-SDK request object, not the wire body.
// A serializer that KEPT the MCP entry and ALSO appended flattened function
// schemas passes both. This gate is the one that fails.
//
// ─────────────────────────────────────────────────────────────────────────────
// THE SEAM, STATED EXACTLY (what is real here and what is fixtured)
//
// REAL, and the reason this file exists:
//   · `runAssistantTurn` — the real chat/widget turn producer, including the
//     #2776 `capabilityRequired: "native_mcp"` pin and the whole tool assembly;
//   · the PROVIDER ADAPTERS, resolved through the versioned
//     `llm-provider-adapter` capability registry (`getLlmProviderAdapterSurface`,
//     the same fail-closed resolver `packages/llm` uses) — the connectors' real
//     translation code, not a stand-in;
//   · the provider SDKs (`openai`, `@anthropic-ai/sdk`, `@google/genai`) — the
//     bodies asserted below are the JSON those SDKs actually serialized;
//   · the authoritative tool-policy allow sets
//     (`[...coreDelegatedChatAdmittedNames()]` / `delegatedWidgetAllowedToolNames()`),
//     and the provider capability matrix that parameterizes the cases.
//
// FIXTURED, deliberately, because it is ambient configuration and not the
// subject: the delegated MCP actor tokens + the public MCP URL (the self-MCP
// tool is handed over as the exact `LlmMcpServerTool` shape `mcp-access.ts`
// builds), the skill-delivery vehicle, the DB/session graph, and the connector
// host-deps (bound to inert stubs so no log write or DB read happens).
//
// THE CAPTURE POINT is `globalThis.fetch`. `createClient` in each connector has
// no injectable client/baseURL, and every SDK captures `fetch` AT CONSTRUCTION
// (`options.fetch ?? getDefaultFetch()`), so the interceptor is installed in
// `beforeEach` — BEFORE the runtime runs and therefore before `createAdapter`.
// Mocking the SDK module instead would only re-observe the pre-SDK object.
//
// ─────────────────────────────────────────────────────────────────────────────
// WHAT IS ASSERTED (per surface: browser chat, widget/wordpress, widget/drupal)
//   1. exactly ONE self `type:"mcp"` entry (OpenAI) / ONE `mcp_servers[]` entry
//      plus its matching `mcp_toolset` (Anthropic native);
//   2. ZERO function/`input_schema` tools whose name is in the AUTHORITATIVE
//      allowed set for that surface — failures NAME the offending tools;
//   3. the dev-only 424 retry re-issues with NO MCP entry AND no flattened
//      catalog (it REMOVES, it never flattens);
//   4. Anthropic function-tools mode composed = HARD REFUSAL with
//      `native_mcp_capability_required` and ZERO provider/MCP egress;
//   5. Gemini: top-level `tools` ABSENT (asserted, never silently passing);
//   6. NEGATIVE CONTROL: a deliberately flattening serializer, driven through
//      the same real SDK, must make assertion 2 FAIL and name the tools.
// Counting is scoped to the RESERVED self-MCP reference: unrelated external MCP
// references and legitimate non-catalog function tools are permitted.
//
//   7. PREFIX STABILITY: the cacheable projection of the outbound request is
//      byte-identical across two identical turns (cinatra#2771 lever 2), and
//      that projection COVERS THE DELEGATED BEARER (hashed, never printed) —
//      minted by the real issuer at two instants 90 s apart. See its comment at
//      the end of this file for what it does and does not claim.
//   8. AN ANSWER THAT HAS TO END asks for no further paid step (cinatra#7964): the
//      real adapters are here, and only the requests at the wire show the cost.

import { createHash } from "node:crypto";

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

import type { WidgetPrincipal } from "../widget-principal";

// ---------------------------------------------------------------------------
// Hoisted mutable state (the mock factories below are hoisted above imports).
// ---------------------------------------------------------------------------
const state = vi.hoisted(() => ({
  provider: "openai" as "openai" | "anthropic" | "gemini",
  defaultModel: "gpt-5.5",
  /** The self-MCP tool the runtime is handed — the exact shape
   *  `buildCinatraMcpServerTool` produces in `packages/llm/src/mcp-access.ts`. */
  selfMcpTool: null as Record<string, unknown> | null,
  /** Extra tools the skill-delivery vehicle contributes (legitimate,
   *  non-catalog function tools — they MUST survive to the wire). */
  deliveredTools: [] as Array<Record<string, unknown>>,
  /** The composed `stream()` stand-in's target: resolved per test. */
  streamImpl: null as ((input: Record<string, unknown>) => Promise<void>) | null,
}));

// Assertion 8: the answer of a conversation without its database and its log.
const answers = vi.hoisted(() => ({
  claimAnswer: vi.fn(), checkAnswer: vi.fn(), endAnswer: vi.fn(), requestAnswerStop: vi.fn(),
  answerToolQuietMs: vi.fn(), changeEndedAnswer: vi.fn(), noteRanTool: vi.fn(),
}));
vi.mock("@/lib/assistant-answer-store", () => ({ ANSWER_RENEW_MS: 3_000, CONVERSATION_SLOT: "conversation", ...answers }));
vi.mock("@cinatra-ai/a2a", () => ({ xaddRunEvent: vi.fn(async () => "1-0"), expireRunStream: vi.fn(async () => {}) }));
vi.mock("@/lib/register-host-connector-services", () => ({}));
vi.mock("@/app/api/chat/chat-user-context", () => ({
  buildChatUserContextSections: vi.fn(async () => []),
}));
vi.mock("@/app/api/chat/extension-confirmation", () => ({
  buildExtensionImplementationConfirmationPolicy: () => "",
}));
vi.mock("@cinatra-ai/skills/mcp-client", () => ({
  createDeterministicSkillsClient: () => ({
    installed: { get: async () => ({ body: "SYSTEM" }) },
  }),
}));
vi.mock("@cinatra-ai/skills", () => ({
  ensureInstalledSkillsRegistered: vi.fn(async () => undefined),
  resolveInstalledSkillSourcePath: vi.fn(async () => null),
  retireSupersededChatSkillsOnce: vi.fn(async () => undefined),
}));
vi.mock("@/lib/wizard-staging-store", () => ({ getAllStagedByType: () => [] }));
vi.mock("@/lib/wizard-manifest-registry", () => ({ getAllManifests: vi.fn(async () => []) }));
vi.mock("@/lib/chat-mcp-actor-token", () => ({ issueChatMcpActorToken: vi.fn(() => "chat-token") }));
vi.mock("@/lib/widget-mcp-actor-token", () => ({
  issueWidgetMcpActorToken: vi.fn(() => "widget-token"),
}));
vi.mock("@/lib/instance-identity-store", () => ({ readInstanceIdentity: () => null }));
vi.mock("@/lib/artifacts/attachment-resolver-ports", () => ({
  buildAttachmentResolverPorts: vi.fn(() => ({})),
}));
// The durable per-turn delivery record writes SQL; the record itself is pinned
// by its own suite. Replaced so this gate performs no DB I/O.
vi.mock("@/lib/agent-run-skills-used", () => ({
  recordTurnSkillDelivery: vi.fn(async () => 0),
}));

// The orchestration package. `stream()` is the ONE member replaced with a
// composed stand-in: it resolves the REAL adapter through the capability
// registry and forwards the runtime's input verbatim, exactly as
// `orchestrateStreamImpl` does for a `skipMcpInjection: true` chat turn (its
// MCP-injection step is a documented passthrough under that flag). Everything
// downstream of it — adapter, SDK, wire — is real.
vi.mock("@cinatra-ai/llm", () => ({
  hasConfiguredLlmRuntime: vi.fn(async () => true),
  describeLlmRuntimeUnavailability: vi.fn(async () => null),
  checkPublicMcpReachability: vi.fn(async () => ({
    status: "reachable",
    url: "https://mcp.example.test/api/mcp",
  })),
  resolveDefaultAdapter: vi.fn(async () => ({
    provider: state.provider,
    defaultModel: state.defaultModel,
  })),
  resolveBoundDefaultAdapter: vi.fn(async () => ({
    provider: state.provider,
    defaultModel: state.defaultModel,
  })),
  resolveProviderAdapter: vi.fn(async () => ({
    provider: state.provider,
    defaultModel: state.defaultModel,
  })),
  BoundDefaultProviderUnavailableError: class extends Error {},
  selectSkillDeliveryAdapter: vi.fn(() => ({
    provider: state.provider,
    deliver: vi.fn(async () => ({
      tools: state.deliveredTools,
      systemContext: "",
      exposure: [],
    })),
  })),
  deliverInjectedSkillsInline: vi.fn(async () => ({
    systemContext: "",
    exposure: [],
    dropped: [],
  })),
  resolveChatExternalMcpTools: vi.fn(async () => []),
  buildLlmMcpServerToolForChat: vi.fn(async () => state.selfMcpTool),
  buildLlmMcpServerToolForWidget: vi.fn(async () => state.selfMcpTool),
  stream: vi.fn(async (input: Record<string, unknown>) => {
    if (!state.streamImpl) throw new Error("no composed stream target installed");
    await state.streamImpl(input);
  }),
}));

import { runAssistantTurn } from "../runtime";
import { buildCinatraAssistantRuntimeConfig } from "../cinatra-assistant-config";
import {
  registerCapabilityProvider,
  invalidateProvidersForPackage,
} from "@/lib/extension-capabilities-registry";
import { getLlmProviderAdapterSurface } from "@/lib/llm-provider-surfaces";
// cinatra#5115: core keeps no hand-written copy of the provider declarations;
// the matrix is the declarations the provider connectors ship (generated map).
import { generatedLlmProviderDeclarationEntries } from "../../../../packages/agents/src/__tests__/helpers/activated-llm-provider-declarations";
import { coreDelegatedChatAdmittedNames } from "@cinatra-ai/mcp-server/core-delegated-chat-surface";
import {
  DELEGATED_WIDGET_NAMED_AGENT_START,
  delegatedWidgetAllowedToolNames,
} from "@cinatra-ai/mcp-server/delegated-widget-tool-policy";
// The connectors' REAL adapter factories. Imported by path (the packages'
// `exports` maps do not publish the adapter module) — this file is a test, so
// the core→extension import ban's `__tests__` exemption applies.
import { createOpenAIProviderAdapter } from "../../../../extensions/cinatra-ai/openai-connector/src/adapter/openai-adapter";
import { registerOpenAIConnector } from "../../../../extensions/cinatra-ai/openai-connector/src/deps";
import { createAnthropicProviderAdapter } from "../../../../extensions/cinatra-ai/anthropic-connector/src/adapter/anthropic-adapter";
import { registerAnthropicConnector } from "../../../../extensions/cinatra-ai/anthropic-connector/src/deps";
import { createGeminiProviderAdapter } from "../../../../extensions/cinatra-ai/gemini-connector/src/adapter/gemini-adapter";
import { registerGeminiConnector } from "../../../../extensions/cinatra-ai/gemini-connector/src/deps";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const PUBLIC_MCP_URL = "https://mcp.example.test/api/mcp";

/** The self-MCP tool EXACTLY as `mcp-access.ts` builds it for chat/widget. */
function selfMcpToolFixture(): Record<string, unknown> {
  return {
    type: "mcp",
    serverLabel: "cinatra",
    serverUrl: PUBLIC_MCP_URL,
    headers: { Authorization: "Bearer delegated-actor-token" },
    serverDescription: "MCP server of Cinatra, The Open Source Agentic Teams Workspace",
    allowedTools: null,
    approval: "auto_execute",
    transport: "streamable-http",
  };
}

/** An UNRELATED external MCP reference — permitted, and must not be miscounted
 *  as the reserved self-MCP one. */
function externalMcpToolFixture(): Record<string, unknown> {
  return {
    type: "mcp",
    serverLabel: "acme-crm",
    serverUrl: "https://mcp.acme.test/mcp",
    headers: { Authorization: "Bearer external" },
    serverDescription: "Acme CRM",
    allowedTools: null,
    approval: "auto_execute",
    transport: "streamable-http",
  };
}

/** A LEGITIMATE non-catalog function tool (the skill-delivery vehicle's). Its
 *  name is deliberately NOT in either allowed set, so it must survive. */
const LEGIT_FUNCTION_TOOL = {
  type: "function",
  name: "skill_file_read",
  description: "Read one staged skill file",
  parameters: {
    type: "object",
    properties: { path: { type: "string" } },
    required: ["path"],
  },
} as const;

const WIDGET_PRINCIPALS: Record<"wordpress" | "drupal", WidgetPrincipal> = {
  wordpress: {
    kind: "public_site_widget",
    userId: "u1",
    orgId: "o1",
    parentTokenJti: "cwu-row-1",
    instanceId: "wp-canonical",
    verifiedOrigin: "https://wp.example.test",
    assistantHandle: "wordpress",
    platformRole: "member",
    instancesConfigKey: "wordpress_instances",
    lifecycleRead: false,
  },
  drupal: {
    kind: "public_site_widget",
    userId: "u1",
    orgId: "o1",
    parentTokenJti: "cwu-row-2",
    instanceId: "dr-canonical",
    verifiedOrigin: "https://drupal.example.test",
    assistantHandle: "drupal",
    platformRole: "member",
    instancesConfigKey: "drupal_instances",
    lifecycleRead: false,
  },
};

type Surface =
  | { id: "browser chat"; widgetPrincipal: null; allowed: readonly string[] }
  | {
      id: "widget/wordpress" | "widget/drupal";
      widgetPrincipal: WidgetPrincipal;
      allowed: readonly string[];
    };

function surfaces(): Surface[] {
  return [
    { id: "browser chat", widgetPrincipal: null, allowed: [...coreDelegatedChatAdmittedNames()] },
    {
      id: "widget/wordpress",
      widgetPrincipal: WIDGET_PRINCIPALS.wordpress,
      allowed: delegatedWidgetAllowedToolNames("wordpress"),
    },
    {
      id: "widget/drupal",
      widgetPrincipal: WIDGET_PRINCIPALS.drupal,
      allowed: delegatedWidgetAllowedToolNames("drupal"),
    },
  ];
}

function turnArgs(send: (event: string, data: unknown) => void, surface: Surface) {
  return {
    messages: [{ role: "user" as const, content: "hi" }],
    actorContext: { actorType: "user", userId: "u1" } as never,
    userId: "u1",
    platformRole: "member" as const,
    sessionOrgId: "o1",
    send,
    turnIdentity: { turnId: "turn-2776", runId: "run-2776" },
    widgetPrincipal: surface.widgetPrincipal,
  };
}

// ---------------------------------------------------------------------------
// The fetch interceptor — the wire boundary.
// ---------------------------------------------------------------------------

type CapturedRequest = { url: string; body: Record<string, unknown>; signal?: AbortSignal | null };

const captured: CapturedRequest[] = [];
let responder: (req: CapturedRequest, callIndex: number) => Response = () => {
  throw new Error("no responder installed");
};
const REAL_FETCH = globalThis.fetch;

function installFetchInterceptor() {
  captured.length = 0;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : (input as Request).url;
    const rawBody =
      init?.body ??
      (typeof input === "object" && input !== null && "body" in (input as Request)
        ? await (input as Request).clone().text()
        : undefined);
    let body: Record<string, unknown> = {};
    if (typeof rawBody === "string") {
      try {
        body = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        body = { __unparsed: rawBody };
      }
    }
    const req: CapturedRequest = { url, body, signal: init?.signal };
    const index = captured.length;
    captured.push(req);
    return responder(req, index);
  }) as typeof globalThis.fetch;
}

function sse(events: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of events) controller.enqueue(encoder.encode(event));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

/** Minimal, complete OpenAI Responses SSE: one final message, no tool calls. */
function openAiSse(): Response {
  const completed = {
    type: "response.completed",
    response: {
      id: "resp_2776",
      object: "response",
      status: "completed",
      model: "gpt-5.5",
      output: [
        {
          type: "message",
          role: "assistant",
          phase: "final_answer",
          content: [{ type: "output_text", text: "ok", annotations: [] }],
        },
      ],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    },
  };
  return sse([
    `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_2776", object: "response", status: "in_progress", output: [] } })}\n\n`,
    `event: response.completed\ndata: ${JSON.stringify(completed)}\n\n`,
  ]);
}

/** OpenAI's hosted-MCP tool-list 424 (#500) — the shape the adapter classifies
 *  (`isHostedMcpToolListError` requires BOTH the 424 status and an MCP token). */
function openAiMcp424(): Response {
  return new Response(
    JSON.stringify({
      error: {
        message: "Error retrieving tool list from MCP server: 'cinatra'",
        type: "external_connector_error",
        code: "http_error",
      },
    }),
    { status: 424, headers: { "content-type": "application/json" } },
  );
}

/** Minimal, complete Anthropic messages SSE: one text block, `end_turn`. */
function anthropicSse(): Response {
  const j = (o: unknown) => JSON.stringify(o);
  return sse([
    `event: message_start\ndata: ${j({ type: "message_start", message: { id: "msg_2776", type: "message", role: "assistant", model: "claude-sonnet-4-6", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`,
    `event: content_block_start\ndata: ${j({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
    `event: content_block_delta\ndata: ${j({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } })}\n\n`,
    `event: content_block_stop\ndata: ${j({ type: "content_block_stop", index: 0 })}\n\n`,
    `event: message_delta\ndata: ${j({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } })}\n\n`,
    `event: message_stop\ndata: ${j({ type: "message_stop" })}\n\n`,
  ]);
}

/** Minimal Gemini streamGenerateContent SSE. */
function geminiSse(): Response {
  const chunk = {
    candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
    usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
  };
  return sse([`data: ${JSON.stringify(chunk)}\r\n\r\n`]);
}

// ---------------------------------------------------------------------------
// Adapter resolution THROUGH the capability registry.
// ---------------------------------------------------------------------------

const TEST_PACKAGE = "@cinatra-ai/wire-gate-test-binding";
const LLM_PROVIDER_ADAPTER_CAPABILITY = "llm-provider-adapter";

type AdapterFactory = () => Promise<unknown>;

/** Register ONE provider's adapter factory under the versioned capability, the
 *  same channel `packages/llm` resolves through. `createAdapter` is where the
 *  connector's REAL factory is called (with a synthetic connection). */
function registerAdapterSurface(providerId: string, createAdapter: AdapterFactory) {
  registerCapabilityProvider(LLM_PROVIDER_ADAPTER_CAPABILITY, {
    packageName: TEST_PACKAGE,
    impl: { abiVersion: 1, providerId, createAdapter },
  });
}

type MinimalAdapter = { stream: (input: Record<string, unknown>) => Promise<void> };

/** The composed `stream()` stand-in: registry resolution + a verbatim forward. */
async function composedStream(input: Record<string, unknown>): Promise<void> {
  const surface = getLlmProviderAdapterSurface(String(input.provider));
  if (!surface) throw new Error(`no adapter surface registered for ${String(input.provider)}`);
  const adapter = (await surface.createAdapter()) as unknown as MinimalAdapter | null;
  if (!adapter) throw new Error("adapter surface returned no adapter");
  const {
    provider: _provider,
    actorContext: _actorContext,
    attachmentResolverPorts: _ports,
    onUsageData: _usage,
    executionSession: _session,
    executionAvailability: _availability,
    executionExecutor: _executor,
    executionEnvironment: _environment,
    ...rest
  } = input;
  await adapter.stream(rest);
}

// ---------------------------------------------------------------------------
// The assertions (shared, so the negative control drives the SAME code).
// ---------------------------------------------------------------------------

/** The reserved self-MCP references in an OpenAI Responses body. */
function openAiSelfMcpEntries(body: Record<string, unknown>) {
  const tools = Array.isArray(body.tools) ? (body.tools as Array<Record<string, unknown>>) : [];
  return tools.filter((t) => t.type === "mcp" && t.server_label === "cinatra");
}

function openAiFunctionToolNames(body: Record<string, unknown>): string[] {
  const tools = Array.isArray(body.tools) ? (body.tools as Array<Record<string, unknown>>) : [];
  return tools
    .filter((t) => t.type === "function")
    .map((t) => String(t.name ?? ""))
    .filter(Boolean);
}

function anthropicInputSchemaToolNames(body: Record<string, unknown>): string[] {
  const tools = Array.isArray(body.tools) ? (body.tools as Array<Record<string, unknown>>) : [];
  return tools
    .filter((t) => "input_schema" in t)
    .map((t) => String(t.name ?? ""))
    .filter(Boolean);
}

/**
 * THE assertion the gate exists for. Fails with the OFFENDING NAMES so a
 * regression is diagnosable from the CI log alone, with no local repro.
 */
function assertNoFlattenedCatalog(
  where: string,
  toolNames: readonly string[],
  allowed: readonly string[],
): void {
  const allowedSet = new Set(allowed);
  const offenders = toolNames.filter((name) => allowedSet.has(name));
  if (offenders.length > 0) {
    throw new Error(
      `[hosted-mcp wire gate] ${where}: the self-MCP catalog was FLATTENED into ` +
        `${offenders.length} inline function tool(s) — the catalog must reach the ` +
        `model as ONE hosted MCP reference. Offending tool names: ${offenders.join(", ")}. ` +
        `(cinatra#2776)`,
    );
  }
}

// ---------------------------------------------------------------------------
// Connector host-deps — inert stubs so no log write / DB read happens.
// ---------------------------------------------------------------------------

/** `development`: what the HOST answers when an adapter asks for the runtime mode. */
function registerInertConnectorDeps(development = false) {
  registerOpenAIConnector({
    // openai logging: unset ⇒ OFF, so the writer no-ops.
    readOpenAIConnectionFromDatabase: () => null,
    readConnectorConfigFromDatabase: <T,>(_id: string, fallback: T) => fallback,
    isAppDevelopmentMode: () => development,
  } as never);
  registerAnthropicConnector({
    // anthropic logging defaults ON (`enabled !== false`) — turn it OFF here.
    readConnectorConfigFromDatabase: <T,>(id: string, fallback: T) =>
      (id === "anthropic-logging" ? ({ enabled: false } as unknown as T) : fallback),
    readAnthropicConnectionFromDatabase: () => null,
    isAppDevelopmentMode: () => development,
  } as never);
  registerGeminiConnector({
    readConnectorConfigFromDatabase: <T,>(_id: string, fallback: T) => fallback,
    isAppDevelopmentMode: () => development,
    // Folded into every Gemini request's headers by
    // `buildGeminiRequestHeaders`; empty here (the host's self-client headers
    // are not part of what this gate measures).
    buildAppMcpSelfClientHeaders: () => ({}),
  } as never);
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

beforeEach(() => {
  invalidateProvidersForPackage(TEST_PACKAGE);
  registerInertConnectorDeps();
  state.selfMcpTool = selfMcpToolFixture();
  state.deliveredTools = [{ ...LEGIT_FUNCTION_TOOL }];
  state.streamImpl = composedStream;
  // Installed BEFORE any turn runs, therefore before adapter construction.
  installFetchInterceptor();
});

afterEach(() => {
  globalThis.fetch = REAL_FETCH;
  invalidateProvidersForPackage(TEST_PACKAGE);
  vi.clearAllMocks();
});

// ---------------------------------------------------------------------------
// The provider matrix is the parameterization source (NOT the adapter
// registry): native-MCP capability is declared THERE
// (packages/agents/src/llm-provider-policy.ts), so a provider added to the
// matrix without a case here fails this suite loudly instead of being skipped.
// ---------------------------------------------------------------------------

const COVERED_PROVIDERS = new Set(["openai", "anthropic", "gemini"]);
const CONNECTOR_DECLARATIONS = Object.fromEntries(
  (await generatedLlmProviderDeclarationEntries()).map((e) => [e.declaration.provider, e.declaration]),
);

describe("provider coverage is driven by the declared capability matrix", () => {
  // red-first-pin: every provider in the matrix has a case in this gate
  it("every provider in the matrix has a case in this gate", () => {
    const declared = Object.keys(CONNECTOR_DECLARATIONS);
    const uncovered = declared.filter((p) => !COVERED_PROVIDERS.has(p));
    expect(
      uncovered,
      `providers declared in the capability matrix with no wire-gate case: ${uncovered.join(", ")}`,
    ).toEqual([]);
  });

  // red-first-pin: the matrix still classifies the three providers this gate encodes
  it("the matrix still classifies the three providers this gate encodes", () => {
    const m = CONNECTOR_DECLARATIONS;
    expect(m.openai.capabilities.native_mcp).toMatchObject({ status: "native" });
    expect(m.anthropic.capabilities.native_mcp).toMatchObject({ status: "native" });
    expect(m.gemini.capabilities.native_mcp).toMatchObject({ status: "unsupported" });
  });
});

// ---------------------------------------------------------------------------
// OpenAI
// ---------------------------------------------------------------------------

describe("OpenAI — the self-MCP catalog is ONE hosted reference at the wire", () => {
  beforeEach(() => {
    state.provider = "openai";
    state.defaultModel = "gpt-5.5";
    registerAdapterSurface("openai", async () =>
      createOpenAIProviderAdapter({ apiKey: "sk-wire-gate-test" }),
    );
    responder = () => openAiSse();
  });

  for (const surface of surfaces()) {
    it(`${surface.id}: exactly one self type:"mcp" entry and ZERO policy-allowed function tools`, async () => {
      const send = vi.fn();
      await runAssistantTurn(buildCinatraAssistantRuntimeConfig(), turnArgs(send, surface));

      const errorFrames = send.mock.calls.filter((c) => c[0] === "error");
      expect(errorFrames, `unexpected error frame: ${JSON.stringify(errorFrames)}`).toEqual([]);
      expect(captured.length, "no provider request reached the wire").toBeGreaterThan(0);

      const body = captured[0].body;
      expect(captured[0].url).toContain("/responses");
      expect(openAiSelfMcpEntries(body)).toHaveLength(1);
      assertNoFlattenedCatalog(
        `openai / ${surface.id}`,
        openAiFunctionToolNames(body),
        surface.allowed,
      );
      // The legitimate non-catalog function tool is PERMITTED and survives.
      expect(openAiFunctionToolNames(body)).toContain("skill_file_read");
    });
  }

  it("an unrelated external MCP reference is permitted and never miscounted", async () => {
    const send = vi.fn();
    const llm = await import("@cinatra-ai/llm");
    vi.mocked(llm.resolveChatExternalMcpTools).mockResolvedValueOnce([
      externalMcpToolFixture(),
    ] as never);

    await runAssistantTurn(
      buildCinatraAssistantRuntimeConfig(),
      turnArgs(send, surfaces()[0]),
    );

    const body = captured[0].body;
    const allMcp = (body.tools as Array<Record<string, unknown>>).filter((t) => t.type === "mcp");
    expect(allMcp).toHaveLength(2);
    // Only the RESERVED self reference is counted.
    expect(openAiSelfMcpEntries(body)).toHaveLength(1);
  });

  it("the dev-only 424 retry REMOVES the MCP entry and flattens NOTHING", async () => {
    // The host answers development: the adapter asks the host for the runtime mode, never the environment.
    registerInertConnectorDeps(true);
    responder = (_req, index) => (index === 0 ? openAiMcp424() : openAiSse());

    const send = vi.fn();
    await runAssistantTurn(
      buildCinatraAssistantRuntimeConfig(),
      turnArgs(send, surfaces()[0]),
    );

    expect(captured.length, "the dev retry did not re-issue the request").toBeGreaterThan(1);
    const retryBody = captured[captured.length - 1].body;
    // The fallback REMOVES; it never flattens.
    expect(openAiSelfMcpEntries(retryBody)).toHaveLength(0);
    expect(
      (retryBody.tools as Array<Record<string, unknown>>).filter((t) => t.type === "mcp"),
    ).toHaveLength(0);
    assertNoFlattenedCatalog(
      "openai / dev-424 retry",
      openAiFunctionToolNames(retryBody),
      [...coreDelegatedChatAdmittedNames()],
    );
  });

  // NEGATIVE CONTROL — a serializer forced to flatten, driven through the SAME
  // real SDK to the SAME wire. Proves the assertion fires AND names the tools.
  it("NEGATIVE CONTROL: a flattening serializer fails the gate and NAMES the tools", async () => {
    const flattened = [...coreDelegatedChatAdmittedNames()].slice(0, 3);
    expect(flattened.length, "the chat allow-list is empty — the control is vacuous").toBe(3);

    invalidateProvidersForPackage(TEST_PACKAGE);
    registerAdapterSurface("openai", async () => {
      const real = createOpenAIProviderAdapter({ apiKey: "sk-wire-gate-test" }) as unknown as {
        stream: (input: Record<string, unknown>) => Promise<void>;
      };
      return {
        ...real,
        // The exact regression class: keep the MCP entry AND append the
        // catalog as inline function schemas.
        stream: (input: Record<string, unknown>) =>
          real.stream({
            ...input,
            tools: [
              ...(input.tools as unknown[]),
              ...flattened.map((name) => ({
                type: "function",
                name,
                description: `flattened ${name}`,
                parameters: { type: "object", properties: {} },
              })),
            ],
          }),
      };
    });

    const send = vi.fn();
    await runAssistantTurn(
      buildCinatraAssistantRuntimeConfig(),
      turnArgs(send, surfaces()[0]),
    );

    const body = captured[0].body;
    // The one hosted reference is still there — which is exactly why the
    // MCP-entry count alone would MISS this regression.
    expect(openAiSelfMcpEntries(body)).toHaveLength(1);

    let thrown: Error | null = null;
    try {
      assertNoFlattenedCatalog(
        "openai / negative control",
        openAiFunctionToolNames(body),
        [...coreDelegatedChatAdmittedNames()],
      );
    } catch (err) {
      thrown = err as Error;
    }
    expect(thrown, "the gate did NOT fire on a flattened catalog").not.toBeNull();
    for (const name of flattened) expect(thrown!.message).toContain(name);
  });
});

// ---------------------------------------------------------------------------
// Anthropic — native mode
// ---------------------------------------------------------------------------

describe("Anthropic native — one mcp_servers entry + one matching mcp_toolset", () => {
  beforeEach(() => {
    state.provider = "anthropic";
    state.defaultModel = "claude-sonnet-4-6";
    registerAdapterSurface("anthropic", async () =>
      createAnthropicProviderAdapter({ apiKey: "sk-ant-wire-gate", mcpMode: "native" } as never),
    );
    responder = () => anthropicSse();
  });

  for (const surface of surfaces()) {
    it(`${surface.id}: hosted MCP reference present, ZERO policy-allowed input_schema tools`, async () => {
      const send = vi.fn();
      await runAssistantTurn(buildCinatraAssistantRuntimeConfig(), turnArgs(send, surface));

      const errorFrames = send.mock.calls.filter((c) => c[0] === "error");
      expect(errorFrames, `unexpected error frame: ${JSON.stringify(errorFrames)}`).toEqual([]);
      expect(captured.length, "no provider request reached the wire").toBeGreaterThan(0);

      const body = captured[0].body;
      // Tested through the BETA stream endpoint (the only one carrying
      // `mcp_servers`) — the correction the plan makes explicit.
      expect(captured[0].url).toContain("/v1/messages");
      expect(body.stream).toBe(true);

      const servers = (body.mcp_servers ?? []) as Array<Record<string, unknown>>;
      const selfServers = servers.filter((s) => s.name === "cinatra");
      expect(selfServers).toHaveLength(1);

      const toolsets = ((body.tools ?? []) as Array<Record<string, unknown>>).filter(
        (t) => t.type === "mcp_toolset",
      );
      expect(toolsets.filter((t) => t.mcp_server_name === "cinatra")).toHaveLength(1);

      assertNoFlattenedCatalog(
        `anthropic / ${surface.id}`,
        anthropicInputSchemaToolNames(body),
        surface.allowed,
      );
    });
  }
});

// ---------------------------------------------------------------------------
// Anthropic — function-tools mode, composed: HARD REFUSAL, zero egress
// ---------------------------------------------------------------------------

describe("Anthropic function-tools mode is a HARD REFUSAL on chat + widget", () => {
  beforeEach(() => {
    state.provider = "anthropic";
    state.defaultModel = "claude-sonnet-4-6";
    registerAdapterSurface("anthropic", async () =>
      createAnthropicProviderAdapter({
        apiKey: "sk-ant-wire-gate",
        mcpMode: "function-tools",
      } as never),
    );
    responder = () => {
      throw new Error("EGRESS: a refused turn must not reach the network");
    };
  });

  for (const surface of surfaces()) {
    it(`${surface.id}: refuses with native_mcp_capability_required and ZERO egress`, async () => {
      const send = vi.fn();
      await runAssistantTurn(buildCinatraAssistantRuntimeConfig(), turnArgs(send, surface));

      // No provider request, and no MCP `tools/list` fetch either.
      expect(captured, `egress on a refused turn: ${JSON.stringify(captured)}`).toEqual([]);

      const errorFrames = send.mock.calls.filter((c) => c[0] === "error");
      expect(errorFrames).toHaveLength(1);
      const frame = errorFrames[0][1] as { code?: string; message?: string };
      expect(frame.code).toBe("native_mcp_capability_required");
      expect(frame.message).toBe(
        "This chat requires Anthropic native MCP, but the connector is configured " +
          "for function-tools or the native MCP request failed. Switch the Anthropic " +
          "MCP mode to native or re-run AI setup, then retry.",
      );
    });
  }
});

// ---------------------------------------------------------------------------
// Gemini — conversation-only: top-level `tools` ABSENT
// ---------------------------------------------------------------------------

describe("Gemini — conversation-only, with NO tools block on the wire", () => {
  beforeEach(() => {
    state.provider = "gemini";
    state.defaultModel = "gemini-3.5-flash";
    registerAdapterSurface("gemini", async () => createGeminiProviderAdapter("gemini-wire-gate"));
    responder = () => geminiSse();
  });

  it("the request carries NO top-level tools key (asserted, not silently passing)", async () => {
    const llm = await import("@cinatra-ai/llm");
    for (const surface of surfaces()) {
      vi.clearAllMocks();
      captured.length = 0;
      const send = vi.fn();
      await runAssistantTurn(buildCinatraAssistantRuntimeConfig(), turnArgs(send, surface));

      const errorFrames = send.mock.calls.filter((c) => c[0] === "error");
      expect(errorFrames, `${surface.id}: unexpected error frame: ${JSON.stringify(errorFrames)}`).toEqual([]);
      expect(llm.stream, surface.id).toHaveBeenCalled();
      expect(vi.mocked(llm.stream).mock.calls[0][0], surface.id).toMatchObject({ tools: [] });
      expect(captured.length, `${surface.id}: no provider request reached the wire`).toBeGreaterThan(0);

      const body = captured[0].body;
      expect(captured[0].url, surface.id).toContain("streamGenerateContent");
      // The degraded shape is ABSENCE, not an empty container: a
      // `"tools":[{"functionDeclarations":[]}]` block is a real defect
      // (cinatra#2776 item 4) and fails here.
      expect(Object.keys(body), surface.id).not.toContain("tools");
      expect(JSON.stringify(body), surface.id).not.toContain("functionDeclarations");
    }
  });

  it("Gemini is never handed the self-MCP toolbox nor the native_mcp requirement", async () => {
    const llm = await import("@cinatra-ai/llm");
    for (const surface of surfaces()) {
      vi.clearAllMocks();
      captured.length = 0;
      await runAssistantTurn(buildCinatraAssistantRuntimeConfig(), turnArgs(vi.fn(), surface));

      expect(llm.stream, surface.id).toHaveBeenCalled();
      expect(llm.buildLlmMcpServerToolForChat, surface.id).not.toHaveBeenCalled();
      expect(llm.buildLlmMcpServerToolForWidget, surface.id).not.toHaveBeenCalled();
      const streamInput = vi.mocked(llm.stream).mock.calls[0][0] as Record<string, unknown>;
      expect("capabilityRequired" in streamInput, surface.id).toBe(false);
      expect(streamInput.tools, surface.id).toEqual([]);
    }
  });
});

describe("a tool call the provider runs itself is reported to the host (cinatra#7642)", () => {
  const id = "mcp_7642";
  type Recording = { name: string; args: string; result: string };
  const chat = {
    name: "agent_run",
    args: JSON.stringify({ agentId: "agent-7642" }),
    result: '{"runId":"run-7642"}',
  };
  const widget = {
    name: DELEGATED_WIDGET_NAMED_AGENT_START,
    args: JSON.stringify({ packageName: "@example/draft-writer-agent", inputParams: "{}" }),
    result: JSON.stringify({ ok: true, runId: "run-7642", status: "queued" }),
  };
  const event = (type: string, data = {}) =>
    `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;

  const cases = [
    {
      provider: "openai",
      model: "gpt-5.5",
      createAdapter: async () => createOpenAIProviderAdapter({ apiKey: "sk-wire-gate-test" }),
      answer: ({ name, args, result }: Recording) => sse([
        event("response.created", {
          response: { id: "resp_7642", object: "response", status: "in_progress", output: [] },
        }),
        event("response.completed", {
          response: {
            id: "resp_7642", object: "response", status: "completed", model: "gpt-5.5",
            output: [
              { type: "mcp_call", id, name, server_label: "cinatra", arguments: args, output: result },
              {
                type: "message", role: "assistant", phase: "final_answer",
                content: [{ type: "output_text", text: "ok", annotations: [] }],
              },
            ],
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
          },
        }),
      ]),
    },
    {
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      createAdapter: async () =>
        createAnthropicProviderAdapter({ apiKey: "sk-ant-wire-gate", mcpMode: "native" } as never),
      answer: ({ name, args, result }: Recording) => sse([
        event("message_start", {
          message: {
            id: "msg_7642", type: "message", role: "assistant", model: "claude-sonnet-4-6",
            content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
          },
        }),
        event("content_block_start", {
          index: 0, content_block: { type: "mcp_tool_use", id, name, server_name: "cinatra", input: {} },
        }),
        event("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: args } }),
        event("content_block_stop", { index: 0 }),
        event("content_block_start", {
          index: 1,
          content_block: {
            type: "mcp_tool_result", tool_use_id: id, is_error: false,
            content: [{ type: "text", text: result }],
          },
        }),
        event("content_block_stop", { index: 1 }),
        event("content_block_start", { index: 2, content_block: { type: "text", text: "" } }),
        event("content_block_delta", { index: 2, delta: { type: "text_delta", text: "ok" } }),
        event("content_block_stop", { index: 2 }),
        event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }),
        event("message_stop"),
      ]),
    },
    {
      provider: "gemini",
      model: "gemini-3.5-flash",
      createAdapter: async () => createGeminiProviderAdapter("gemini-wire-gate"),
      limit: "Native MCP is unsupported, so Gemini receives no reference and runs no self-MCP tool (cinatra#1717).",
    },
  ] as const;

  // red-first-pin: every declared provider has a recorded answer or an unsupported native MCP limit
  it("every declared provider has a recorded answer or an unsupported native MCP limit", () => {
    expect(cases.map((c) => c.provider).sort()).toEqual(Object.keys(CONNECTOR_DECLARATIONS).sort());
    for (const c of cases) {
      if ("limit" in c) {
        expect(CONNECTOR_DECLARATIONS[c.provider].capabilities.native_mcp.status, c.limit).toBe("unsupported");
      }
    }
  });

  for (const c of cases) {
    const install = (answer: () => Response) => {
      state.provider = c.provider;
      state.defaultModel = c.model;
      registerAdapterSurface(c.provider, c.createAdapter);
      responder = answer;
    };

    if ("limit" in c) {
      // red-first-pin: gemini receives no MCP tool
      it(`${c.provider} receives no MCP tool`, async () => {
        install(geminiSse);
        const llm = await import("@cinatra-ai/llm");
        for (const surface of surfaces()) {
          vi.clearAllMocks();
          captured.length = 0;
          await runAssistantTurn(buildCinatraAssistantRuntimeConfig(), turnArgs(vi.fn(), surface));
          expect(llm.stream, surface.id).toHaveBeenCalled();
          expect(vi.mocked(llm.stream).mock.calls[0][0], surface.id).toMatchObject({ tools: [] });
        }
      });
      continue;
    }

    // red-first-pin: openai reports the self-MCP call and result on chat and widget
    it(`${c.provider} reports the self-MCP call and result on chat and widget`, async () => {
      for (const surface of surfaces()) {
        const recording = surface.id === "browser chat" ? chat : widget;
        const { name, result } = recording;
        expect(surface.allowed, surface.id).toContain(name);
        install(() => c.answer(recording));
        const send = vi.fn();
        await runAssistantTurn(buildCinatraAssistantRuntimeConfig(), turnArgs(send, surface));
        const frames = send.mock.calls.filter(([type]) =>
          type === "tool_call" || type === "tool_result" || type === "error",
        );
        const call = { id, name, serverLabel: "cinatra" };
        expect.soft(frames, surface.id).toEqual([
          ["tool_call", expect.objectContaining(call)],
          ["tool_result", expect.objectContaining({ ...call, result })],
        ]);
      }
    });
  }
});

// ---------------------------------------------------------------------------
// PREFIX STABILITY — now a GATED assertion (cinatra#2771 lever 2).
//
// It shipped as a report because nothing yet HELD the property: the runtime
// concatenated turn-varying fragments ahead of the stable prompt, and the
// delegated MCP bearer inside the first tool changed its bytes every second, so
// an equality assertion would only have recorded a known failure. #2771 fixes
// both, so the property is now asserted here — on the REAL connector
// serialization, through the real provider SDKs, at the `fetch` capture point.
//
// THE BEARER IS IN SCOPE (round item 4, 2026-08-17). This gate used to be BLIND
// to the one value #2771 actually changed: `@/lib/chat-mcp-actor-token` was
// stubbed to the constant `"chat-token"`, and the projection replaced every
// Authorization header with `"[redacted]"`. Two turns therefore compared equal
// no matter what the mint clock did, so a green assertion here said nothing
// about the token fix. Both halves are closed below:
//
//   · the self-MCP fixture's Authorization is minted by the REAL issuer
//     (`vi.importActual`, not the stub) at two instants 90 s apart — the exact
//     spacing the issue measured as a cache miss;
//   · the projection HASHES credential material instead of dropping it, so the
//     bearer's bytes participate in the comparison while no credential can ever
//     reach a log or a failure message.
//
// A negative control follows the positive case: two mints that STRADDLE a
// bucket boundary must make the projection differ. Without it, "stable" could
// still mean "the projection cannot see the token". The mint MATH itself stays
// pinned where the round put it — `src/lib/__tests__/chat-mcp-actor-token.test.ts`
// is the authority for `iat`/`exp`; this file only proves the value reaches the
// wire and holds still there.
//
// WHAT IT STILL DOES NOT CLAIM. Byte-equality of the outbound prefix is the
// PRECONDITION for provider prompt caching, not proof of it. Provider-side
// cache accounting (`cached_input_tokens`) cannot be established against a fake
// endpoint and needs a live measurement with a real key — tracked in #2847.
//
// The projection is deliberately LOCAL to this file and is NOT the host-side
// `projectCacheablePrefix` that #2777 landed: that one reduces `LlmTool`
// objects BEFORE the adapter runs, while everything here is the provider's own
// serialized wire shape (`instructions`/`mcp_servers`/`tools` as the SDK
// emitted them). Same idea, different subject; neither is a copy of the other.
// ---------------------------------------------------------------------------

/**
 * Replace credential material with a stable digest of itself.
 *
 * NOT redaction: a constant would make the comparison blind to exactly the
 * value #2771 changes. A digest keeps the bearer's bytes load-bearing in the
 * equality while keeping the credential out of any output.
 */
function digestAuth(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(digestAuth);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === "Authorization" || k === "authorization" || k === "authorization_token") {
        out[k] =
          typeof v === "string"
            ? `sha256:${createHash("sha256").update(v).digest("hex")}`
            : v;
        continue;
      }
      out[k] = digestAuth(v);
    }
    return out;
  }
  return value;
}

/** The cacheable prefix: the ordered system prompt + tool block, nothing else. */
function cacheablePrefixProjection(body: Record<string, unknown>): string {
  return JSON.stringify({
    model: body.model ?? null,
    system: body.instructions ?? body.system ?? null,
    tools: digestAuth(body.tools ?? null),
    mcp_servers: digestAuth(body.mcp_servers ?? null),
  });
}

/** The two mint instants: 90 s apart, inside ONE five-minute bucket. */
const MINT_T0 = "2026-08-17T09:01:00Z";
const MINT_T0_PLUS_90S = "2026-08-17T09:02:30Z";
/** …and a pair that straddles a bucket boundary, for the negative control. */
const MINT_BUCKET_END = "2026-08-17T09:04:59Z";
const MINT_NEXT_BUCKET = "2026-08-17T09:05:01Z";

/**
 * Mint a REAL delegated chat bearer at a chosen instant.
 *
 * `vi.importActual` deliberately bypasses this file's constant-token stub — the
 * stub keeps the OTHER cases free of a secret, and this one needs the real
 * thing. The clock is faked only around the synchronous mint, so nothing in the
 * turn (fetch, SSE, promises) ever runs on a fake timer.
 */
async function mintRealChatBearerAt(instant: string): Promise<string> {
  const actual = await vi.importActual<typeof import("@/lib/chat-mcp-actor-token")>(
    "@/lib/chat-mcp-actor-token",
  );
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date(instant));
    return `Bearer ${actual.issueChatMcpActorToken({
      delegation: "chat",
      userId: "u-wire-gate",
      orgId: "org-wire-gate",
      platformRole: "member",
    })}`;
  } finally {
    vi.useRealTimers();
  }
}

describe("prefix stability (GATED — cinatra#2771 lever 2)", () => {
  const BEFORE_AUTH_SECRET = process.env.BETTER_AUTH_SECRET;

  beforeEach(() => {
    state.provider = "openai";
    state.defaultModel = "gpt-5.5";
    registerAdapterSurface("openai", async () =>
      createOpenAIProviderAdapter({ apiKey: "sk-wire-gate-test" }),
    );
    responder = () => openAiSse();
    // The real issuer signs with this. A dev-only value, local to these cases.
    process.env.BETTER_AUTH_SECRET = "test-secret-for-wire-gate-prefix";
  });

  afterEach(() => {
    if (BEFORE_AUTH_SECRET === undefined) delete process.env.BETTER_AUTH_SECRET;
    else process.env.BETTER_AUTH_SECRET = BEFORE_AUTH_SECRET;
  });

  /** One turn, minting the self-MCP bearer for real at `instant`. */
  async function projectionForTurnMintedAt(instant: string): Promise<string> {
    state.selfMcpTool = {
      ...selfMcpToolFixture(),
      headers: { Authorization: await mintRealChatBearerAt(instant) },
    };
    captured.length = 0;
    await runAssistantTurn(
      buildCinatraAssistantRuntimeConfig(),
      turnArgs(vi.fn(), surfaces()[0]),
    );
    expect(captured.length, "no provider request reached the wire").toBeGreaterThan(0);
    return cacheablePrefixProjection(captured[0].body);
  }

  it("the cacheable projection is BYTE-IDENTICAL across two turns 90 s apart", async () => {
    const first = await projectionForTurnMintedAt(MINT_T0);
    const second = await projectionForTurnMintedAt(MINT_T0_PLUS_90S);

    console.info(
      `[hosted-mcp wire gate] prefix stability: ` +
        `${first === second ? "STABLE" : "UNSTABLE"} ` +
        `(${first.length} vs ${second.length} bytes)`,
    );
    // The projection ran on two real captured prefixes...
    expect(first.length).toBeGreaterThan(0);
    expect(second.length).toBeGreaterThan(0);
    // ...and they match, byte for byte — INCLUDING the delegated bearer, which
    // is hashed into the projection rather than redacted out of it. A failure
    // here names a turn-varying value that reached the request prefix; the
    // whole catalog after it is re-billed on every turn until it is removed.
    expect(second).toBe(first);
  });

  it("NEGATIVE CONTROL: a bearer minted in the next bucket moves the projection", async () => {
    // Proves the assertion above is not passing because the projection cannot
    // SEE the token — the exact blindness the 2026-08-17 round found. The two
    // instants are 2 s apart but on either side of a bucket boundary, so the
    // mint differs by design and the projection must say so.
    const endOfBucket = await projectionForTurnMintedAt(MINT_BUCKET_END);
    const nextBucket = await projectionForTurnMintedAt(MINT_NEXT_BUCKET);
    expect(nextBucket).not.toBe(endOfBucket);
    // …and the ONLY difference is the credential digest: everything else in the
    // prefix — the system string and the whole tool block — is unchanged.
    const stripDigests = (projection: string) =>
      projection.replace(/sha256:[0-9a-f]{64}/g, "sha256:<digest>");
    expect(stripDigests(nextBucket)).toBe(stripDigests(endOfBucket));
  });
});

// ---------------------------------------------------------------------------
// 8. An answer that has to end (cinatra#7964)
// ---------------------------------------------------------------------------

type Provider = "openai" | "anthropic";

/** A step that says "Half", then wants the tool `look_up`: what comes before and after
 *  the moment at which the test holds it. */
const STEP: Record<Provider, { before: Array<Record<string, unknown>>; after: Array<Record<string, unknown>>; last: () => Response }> = {
  openai: (() => {
    const text = { id: "msg_1", type: "message", role: "assistant", phase: "final_answer" };
    const call = { id: "fc_1", type: "function_call", call_id: "call_1", name: "look_up" };
    const said = { type: "output_text", text: "Half", annotations: [] };
    const called = { ...call, arguments: "{}", status: "completed" };
    const response = { id: "resp_1", object: "response", model: "gpt-5.5" };
    return {
      before: [
        { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
        { type: "response.output_item.added", output_index: 0, item: { ...text, content: [] } },
        { type: "response.content_part.added", output_index: 0, content_index: 0, part: { ...said, text: "" } },
        { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "Half" },
      ],
      after: [
        { type: "response.output_item.done", output_index: 0, item: { ...text, content: [said] } },
        { type: "response.output_item.added", output_index: 1, item: { ...call, arguments: "" } },
        { type: "response.function_call_arguments.delta", output_index: 1, delta: "{}" },
        { type: "response.output_item.done", output_index: 1, item: called },
        { type: "response.completed", response: { ...response, status: "completed", output: [{ ...text, content: [said] }, called], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
      ],
      last: openAiSse,
    };
  })(),
  anthropic: {
    before: [
      { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-4-6", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Half" } },
    ],
    after: [
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "look_up", input: {} } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{}" } },
      { type: "content_block_stop", index: 1 },
      { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ],
    last: anthropicSse,
  },
};

/** An open door: the test opens it, and the other side waits for that. */
function door() {
  let open = (): void => {};
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { open, opened };
}

describe.each<Provider>(["openai", "anthropic"])("an answer that has to end, with the real adapter of %s", (provider) => {
  const wire = (event: Record<string, unknown>) => new TextEncoder().encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  let goOn: ReturnType<typeof door>;
  let toolStarts: ReturnType<typeof door>;
  let toolEnds: ReturnType<typeof door>;
  let turnOver: Promise<void>;
  const lookUp = vi.fn();

  beforeEach(() => {
    [goOn, toolStarts, toolEnds] = [door(), door(), door()];
    state.provider = provider;
    state.defaultModel = provider === "openai" ? "gpt-5.5" : "claude-sonnet-4-6";
    registerAdapterSurface(provider, async () =>
      provider === "openai"
        ? createOpenAIProviderAdapter({ apiKey: "sk-wire-gate-test" })
        : createAnthropicProviderAdapter({ apiKey: "sk-ant-wire-gate", mcpMode: "native" } as never),
    );
    lookUp.mockImplementation(async () => {
      toolStarts.open();
      await toolEnds.opened;
      return "found";
    });
    state.deliveredTools = [{
      type: "function", name: "look_up", description: "Look something up",
      parameters: { type: "object", properties: {} }, execute: lookUp,
    }];
    responder = (request, index) => index > 0 ? STEP[provider].last() : new Response(
      new ReadableStream<Uint8Array>({
        async start(controller) {
          // As the network does it for an adapter that listens to a stop.
          request.signal?.addEventListener("abort", () => controller.error(request.signal?.reason));
          for (const event of STEP[provider].before) controller.enqueue(wire(event));
          await goOn.opened;
          try {
            for (const event of STEP[provider].after) controller.enqueue(wire(event));
            controller.close();
          } catch { /* closed */ }
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
    answers.claimAnswer.mockResolvedValue({ kind: "started", runId: "r-1", turnId: "turn-1" });
    answers.checkAnswer.mockResolvedValue("go-on");
    answers.endAnswer.mockResolvedValue(true);
    answers.requestAnswerStop.mockResolvedValue({ runId: "r-1", running: true });
    answers.answerToolQuietMs.mockResolvedValue(3_600_000);
  });

  /** A missing module is a failed test here, and not a file that does not load. */
  const answerRun = () => import("../answer-run").catch(() => ({}) as typeof import("../answer-run"));

  /** The answer as the route starts it. Comes back when "Half" has arrived. */
  async function ask() {
    const { startAnswer } = await answerRun();
    expect(startAnswer, "an answer runs on its own").toBeTypeOf("function");
    const spoke = door();
    const answer = await startAnswer({
      threadId: "t-1", assistantUserId: null, messageId: "m-2", promptMessageId: "m-1",
      produce: (send, stopSignal, turnIdentity, beforeTool) =>
        (turnOver = runAssistantTurn(buildCinatraAssistantRuntimeConfig(), {
          ...turnArgs((event, data) => { send(event, data); if (event === "text") spoke.open(); }, surfaces()[0]),
          stopSignal, turnIdentity, beforeTool,
        })),
    });
    if (answer.kind !== "started") throw new Error(`expected a new answer, got ${answer.kind}`);
    await spoke.opened;
    return answer;
  }
  const stop = async () => {
    const { stopAnswer } = await answerRun();
    expect(stopAnswer, "a person can stop an answer").toBeTypeOf("function");
    await stopAnswer({ threadId: "t-1", answer: "r-1" });
  };
  const endedAs = (reason: string, text: string) =>
    expect(answers.endAnswer).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ reason, content: expect.objectContaining({ content: text }) }),
    );

  // red-first-pin: starts the tool and the next paid step of openai when nobody ends it
  // red-first-pin: starts the tool and the next paid step of anthropic when nobody ends it
  it(`starts the tool and the next paid step of ${provider} when nobody ends it`, async () => {
    // The turn alone, without the answer around it: this holds before the stop exists, too.
    const said: unknown[] = [];
    goOn.open();
    toolEnds.open();
    await runAssistantTurn(buildCinatraAssistantRuntimeConfig(), turnArgs((event, data) => {
      if (event === "text") said.push((data as { content?: unknown }).content);
    }, surfaces()[0]));
    expect([lookUp.mock.calls.length, captured.length]).toEqual([1, 2]);
    expect(said.join("")).toBe("Halfok");
  });

  it("starts no tool and no further paid step after \"Stop\" while it speaks", async () => {
    const answer = await ask();
    await stop();
    await answer.ended;
    endedAs("stopped", "Half");
    goOn.open();
    toolEnds.open();
    await turnOver;
    expect([lookUp.mock.calls.length, captured.length]).toEqual([0, 1]);
  });

  it("starts no further paid step after \"Stop\" while a tool works", async () => {
    const answer = await ask();
    goOn.open();
    await toolStarts.opened;
    await stop();
    await answer.ended;
    endedAs("stopped", "Half");
    toolEnds.open();
    await turnOver;
    expect([lookUp.mock.calls.length, captured.length]).toEqual([1, 1]);
  });

  describe("at a limit in time", () => {
    // The SDK of OpenAI begins a stream with a timer, so the clock goes on by itself too.
    beforeEach(() => void vi.useFakeTimers({ shouldAdvanceTime: true }));
    afterEach(() => {
      vi.restoreAllMocks();
      vi.useRealTimers();
    });

    it("starts no tool and no further paid step after five minutes without a word", async () => {
      await ask();
      await vi.advanceTimersByTimeAsync(299_000);
      expect(answers.endAnswer).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.waitFor(() => endedAs("error", "Half"));
      goOn.open();
      toolEnds.open();
      await turnOver;
      expect([lookUp.mock.calls.length, captured.length]).toEqual([0, 1]);
    });

    it("is told to end after ten minutes, and not after two, when its caller brings no limits", async () => {
      // The clock of the test does not move the one of AbortSignal.
      vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
        const end = new AbortController();
        setTimeout(() => end.abort(new DOMException("The time is over", "TimeoutError")), ms);
        return end.signal;
      });
      let told: AbortSignal | undefined;
      state.streamImpl = (input) => {
        told = input.signal as AbortSignal;
        return composedStream(input);
      };
      const spoke = door();
      const turn = runAssistantTurn(
        buildCinatraAssistantRuntimeConfig(),
        turnArgs((event) => { if (event === "text") spoke.open(); }, surfaces()[0]),
      );
      await spoke.opened;
      await vi.advanceTimersByTimeAsync(599_000);
      expect(told?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(told?.aborted).toBe(true);
      goOn.open();
      toolEnds.open();
      await turn;
    });

    it("starts no further paid step after ten minutes, while a tool works", async () => {
      await ask();
      goOn.open();
      await toolStarts.opened;
      await vi.advanceTimersByTimeAsync(599_000);
      expect(answers.endAnswer).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.waitFor(() => endedAs("error", "Half"));
      toolEnds.open();
      await turnOver;
      expect([lookUp.mock.calls.length, captured.length]).toEqual([1, 1]);
    });
  });

  describe("and the tools of our server that the provider called by itself", () => {
    let stream: ReadableStreamDefaultController<Uint8Array>;
    const push = (...events: Array<Record<string, unknown>>) => {
      for (const event of events) stream.enqueue(wire(event));
    };
    const breath = () => new Promise((resolve) => setTimeout(resolve, 30));
    const starts = (at: number) => provider === "openai"
      ? push({ type: "response.output_item.added", output_index: at, item: { id: `mcp_${at}`, type: "mcp_call", name: "save_it", server_label: "cinatra", arguments: "" } },
          { type: "response.mcp_call_arguments.done", output_index: at, item_id: `mcp_${at}`, arguments: "{}" })
      : push({ type: "content_block_start", index: at, content_block: { type: "mcp_tool_use", id: `mcp_${at}`, name: "save_it", server_name: "cinatra", input: {} } },
          { type: "content_block_stop", index: at });
    /** Our server has run the tool, and the provider tells its result to the answer. */
    const ends = async (at: number) => {
      const content = [{ type: "text", text: `saved ${at}` }];
      const { keepWhatRan } = await import("../started-agent");
      expect(keepWhatRan, "our server keeps what ran").toBeTypeOf("function");
      await keepWhatRan("r-1", "save_it", { content });
      if (provider === "openai") {
        push({ type: "response.output_item.done", output_index: at, item: { id: `mcp_${at}`, type: "mcp_call", name: "save_it", server_label: "cinatra", arguments: "{}", output: `saved ${at}`, status: "completed" } });
      } else {
        push({ type: "content_block_start", index: at + 2, content_block: { type: "mcp_tool_result", tool_use_id: `mcp_${at}`, is_error: false, content } },
          { type: "content_block_stop", index: at + 2 });
      }
      await breath();
    };
    const says = async () => {
      if (provider === "openai") {
        push({ type: "response.output_item.added", output_index: 3, item: { id: "msg_2", type: "message", role: "assistant", phase: "final_answer", content: [] } },
          { type: "response.content_part.added", output_index: 3, content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
          { type: "response.output_text.delta", output_index: 3, content_index: 0, delta: "More" });
      } else {
        push({ type: "content_block_start", index: 5, content_block: { type: "text", text: "" } },
          { type: "content_block_delta", index: 5, delta: { type: "text_delta", text: "More" } });
      }
      await breath();
    };
    const drops = () => { try { stream.error(new Error("socket closed")); } catch { /* closed by a stop */ } };

    /** The calls that a reload shows: from the stored answer and from what our server noted. */
    async function reload() {
      const { assembleThreadPayloadFromParts } = await import("@/lib/assistant-thread-store");
      const { ranAnswersOf, storedAnswersOf } = await import("@/lib/assistant-answer-read");
      const row = { id: "turn-1", message_id: "m-2", prompt_message_id: "m-1", ran_tools: answers.noteRanTool.mock.calls.map(([, tool]) => tool) };
      const turn = { threadId: "t-1", assistantUserId: null, status: "completed" as const, createdAt: "2026-12-28T00:00:00.000Z", updatedAt: "2026-12-28T00:00:00.000Z" };
      const { content } = answers.endAnswer.mock.calls[0]![0];
      const payload = assembleThreadPayloadFromParts(
        { id: "t-1" } as never,
        [
          { ...turn, id: "legacy:t-1:m-1", runId: null, role: "user", content: { id: "m-1", role: "user", content: "Save both" } },
          { ...turn, id: "turn-1", runId: "r-1", role: "assistant", content: JSON.parse(JSON.stringify(content)) },
        ],
        [], null, storedAnswersOf([row]), ranAnswersOf([row]),
      );
      const [, answer] = payload!.messages as Array<{ parts: Array<Record<string, unknown>> }>;
      return answer!.parts.filter((part) => part.kind === "tool_call").map((part) => [part.name, part.status]);
    }

    beforeEach(() => {
      answers.noteRanTool.mockReset();
      responder = (request, index) => index > 0 ? STEP[provider].last() : new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            stream = controller;
            request.signal?.addEventListener("abort", () => controller.error(request.signal?.reason));
            push(...STEP[provider].before, STEP[provider].after[0]!);
            starts(1);
            starts(2);
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    });

    it("shows the one that ended after \"Stop\", when the connection drops before the other", async () => {
      const answer = await ask();
      await breath(); // Both calls have begun.
      await stop();
      await ends(1);
      drops();
      await answer.ended;
      await turnOver;
      endedAs("stopped", "Half");
      expect(await reload()).toEqual([["save_it", "completed"]]);
    });

    it("shows each once that ended before \"Stop\", with text behind them", async () => {
      const answer = await ask();
      await ends(1);
      await ends(2);
      await says();
      await stop();
      drops();
      await answer.ended;
      await turnOver;
      endedAs("stopped", "HalfMore");
      expect(await reload()).toEqual([["save_it", "completed"], ["save_it", "completed"]]);
    });

    it("shows each once when nobody ends the answer", async () => {
      const answer = await ask();
      await ends(1);
      await ends(2);
      if (provider === "openai") {
        const { response } = STEP.openai.after.at(-1) as { response: Record<string, unknown> & { output: unknown[] } };
        const calls = [1, 2].map((at) => ({ id: `mcp_${at}`, type: "mcp_call", name: "save_it", server_label: "cinatra", arguments: "{}", output: `saved ${at}`, status: "completed" }));
        push({ type: "response.completed", response: { ...response, output: [response.output[0], ...calls] } });
      } else {
        push({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }, { type: "message_stop" });
      }
      stream.close();
      await answer.ended;
      endedAs("done", "Half");
      expect(answers.endAnswer.mock.calls[0]![0].content.parts.filter((part: { type: string }) => part.type === "tool_call")).toHaveLength(2);
      expect(await reload()).toEqual([["save_it", "completed"], ["save_it", "completed"]]);
    });

    it("shows the one that ended when the connection drops without a stop", async () => {
      const answer = await ask();
      await ends(1);
      drops();
      await answer.ended;
      endedAs("error", "Half");
      expect(await reload()).toEqual([["save_it", "completed"]]);
    });
  });
});

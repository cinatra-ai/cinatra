/**
 * /api/llm-bridge media-input branch routing.
 *
 * Covers 10 media-input routing scenarios:
 *
 *   1. YOUTUBE-PATH                  — host-detected (www.youtube.com).
 *   2. YOUTUBE-PATH-MUSIC-HOST       — host-detected (music.youtube.com).
 *   3. YOUTUBE-PATH-SHORT-DOMAIN     — host-detected (youtu.be).
 *   4. AUDIO-FILE-PATH               — fetch → uploadFile → generateFromMediaFile.
 *   5. VIDEO-FILE-PATH-ALLOWLISTED   — video/webm via Content-Type header.
 *   6. UNSUPPORTED-MIME-400          — application/pdf → MEDIA-MIME-UNSUPPORTED.
 *   7. OVERSIZED-VIA-STREAM          — no Content-Length, 11 MB streamed → MEDIA-SIZE-EXCEEDED.
 *   8. OVERSIZED-VIA-CONTENT-LENGTH  — fast-path Content-Length > 10 MB → 413.
 *   9. EMPTY-KIND-NORMALIZES         — kind:"" is accepted → file branch runs.
 *      KIND-IS-NOT-READ               — any or no `kind` is accepted and the
 *      road is chosen by the adapter's stated hosts only.
 *  10. CAPABILITY-MISMATCH-IGNORES-MEDIA — non-media_input capability silently
 *      drops body.media; text dispatch runs.
 *
 * And the declared-failure outcome rule on both media paths: a model answer
 * that is a JSON object whose top-level `error.code` the step does not list
 * in `completed_error_codes` ends the step failed (422 STEP_DECLARED_FAILURE),
 * as on the text path (declared-step-failure.test.ts).
 *
 * Mock topology mirrors cinatra-llm-routing.test.ts:
 *   - vi.hoisted handles for every entry point the route imports.
 *   - vi.mock("@cinatra-ai/llm", ...) provides the 5 functions the
 *     route names, PLUS resolveProviderAdapter returning an adapter stub with
 *     uploadFile / generateFromMediaFile / deleteFile / generate spies.
 *   - vi.mock("@cinatra-ai/metric-usage-api", ...) provides the telemetry spy.
 *   - SKILL.md is NOT mocked at fs level; instead the test passes a real
 *     skill_source_path under process.cwd()/src/app/api/llm-bridge/__tests__/
 *     fixtures/media-skill.md, which contains the sentinel string
 *     `SPEAKER_LABEL_FIXTURE` that we assert flows into adapter.generate /
 *     adapter.generateFromMediaFile's `system` argument.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as path from "node:path";
// The REAL metering seam (cinatra#2578) — resolved through its own leaf subpath,
// so the wholesale `@cinatra-ai/llm` mock below does not shadow it.
import { meterLlmProviderAdapter } from "@cinatra-ai/llm/usage-metering";
import type { LlmProviderAdapter } from "@cinatra-ai/sdk-extensions/llm-provider-adapter-contract";
import { INJECTED_SKILL_CAP, injectedSkillMembers } from "@cinatra-ai/skills/injection";
import { readMediaInputStatement } from "../_llm-dispatch";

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
  STATED_TYPES,
  STATED_HOSTS,
  skillReads,
  skillLedger,
} = vi.hoisted(() => {
  // cinatra#5113: the media types and hosts the adapter itself states. Made up:
  // core holds no list, it reads these.
  const statedTypes = ["audio/mpeg", "video/webm", "audio/x-made-up"] as const;
  const statedHosts = ["media.example.com", "music.media.example.com", "md.example"] as const;
  const adapter = {
    provider: "gemini" as const,
    // cinatra#2578: the metering proxy falls back to this when neither the
    // response nor the request names a model.
    defaultModel: "gemini-3.5-flash" as const,
    mediaInput: { mimeTypes: statedTypes, urlHosts: statedHosts },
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
    STATED_TYPES: statedTypes,
    STATED_HOSTS: statedHosts,
    // cinatra#6800: the leaf reads behind the route's own skill resolution.
    skillReads: {
      assigned: vi.fn<(...args: unknown[]) => Promise<string[]>>(async () => []),
      chosen: vi.fn<(runId: string) => Array<{ skillId: string; skillRevisionId: string }>>(() => []),
      keep: vi.fn<(ids: readonly string[], run: unknown, agentId: string, onStopped?: (skillId: string, reason: string) => void) => Promise<string[]>>(
        async (ids) => [...ids],
      ),
      actor: vi.fn<(run: unknown) => Promise<unknown>>(async () => undefined),
      runByTokenHash: vi.fn<(hash: string) => Promise<unknown>>(async () => null),
      runById: vi.fn<(id: string) => Promise<unknown>>(async () => null),
      installed: vi.fn<(id: string) => Promise<unknown>>(async (id) => ({ id, body: `SKILL-TEXT(${id}@live)` })),
      revision: vi.fn<(id: string, rev: string) => unknown>((id, rev) => ({ content: `SKILL-TEXT(${id}@${rev})` })),
      catalog: vi.fn<() => Promise<{ skills: unknown[] }>>(async () => ({ skills: [] })),
      mount: vi.fn<(input: { mountedSkills: Array<{ id: string; pinned?: { body: string; files: ReadonlyMap<string, Buffer> } }> }) => unknown>(() => null),
      // cinatra#6966: the stored files of a revision; null when the store keeps none.
      files: vi.fn<(id: string, rev: string) => { files: Array<{ path: string; bytes: Buffer }> } | null>(() => ({ files: [] })),
    },
    skillLedger: { exposure: vi.fn(), drops: vi.fn() },
  };
});

// ---------------------------------------------------------------------------
// vi.mock declarations
// ---------------------------------------------------------------------------

vi.mock("@/lib/postgres-async", () => ({ runPostgresQueriesAsync: async () => [{ rows: [] }] }));
vi.mock("server-only", () => ({}));
// The fixture template has no packaged or pinned execution environment.
vi.mock("@/lib/execution/resolve-run-environment-sources", () => ({
  resolveRunEnvironmentSources: async () => ({}),
}));

vi.mock("@cinatra-ai/llm", async () => ({
  // cinatra#6800: the REAL text delivery and the REAL reads of a chosen revision
  // (they drop on budget and throw on an unreadable pin). Only their leaf reads
  // are doubled: the catalog row and the revision store.
  ...(await vi.importActual<typeof import("../../../../../packages/llm/src/tools/skills")>(
    "../../../../../packages/llm/src/tools/skills",
  )),
  runResolvedSkillAwareDeterministicLlmTask: runResolvedSkillAwareDeterministicLlmTaskMock,
  resolveProviderAdapter: resolveProviderAdapterMock,
  resolveConfiguredLlmRuntime: resolveConfiguredLlmRuntimeMock,
  getLlmMcpCredentials: getLlmMcpCredentialsMock,
  createLocalSkillShellTool: skillReads.mount,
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
  readSkillsCatalog: skillReads.catalog,
  isRuntimeDeliverableLifecycleState: () => true,
  // The own skill is copied into the catalog store before it is mounted.
  registerExtensionSkill: async (input: { skillMdPath: string }) => ({ sourcePath: input.skillMdPath }),
}));

vi.mock("@cinatra-ai/skills/mcp-client", () => ({
  createDeterministicSkillsClient: () => ({ installed: { get: skillReads.installed } }),
}));

vi.mock("@/lib/database", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/database")>()),
  readSkillLifecycleStates: (ids: string[]) => ({ ok: true, states: new Map(ids.map((id) => [id, "active"])) }),
  readSkillActiveRevisionFromDatabase: () => ({ activeRevisionId: "rev-head" }),
  readSkillRevisionContentForRollback: skillReads.revision,
}));

// cinatra#6966: the store read the route hands to every delivery of a chosen skill.
vi.mock("@/lib/skill-bundle-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/skill-bundle-store")>()),
  readRevisionBundleFromDatabase: skillReads.files,
}));

// What may leave a recorded choice is decided elsewhere; here it all may.
vi.mock("@/lib/chosen-skill-departure", () => ({ keepChosenSkills: skillReads.keep }));

vi.mock("@/lib/agents-store", () => ({
  getAssignedSkillIdsForAgent: skillReads.assigned,
}));

vi.mock("@/lib/run-selected-skill-revisions", () => ({
  readRunSkillChoice: (runId: string) => {
    const selections = skillReads.chosen(runId);
    return selections.length ? { kind: "selected", selections } : { kind: "unanswered" };
  },
}));

vi.mock("@/lib/better-auth-db", () => import("../../../../../tests/__stubs__/run-owner-membership"));
vi.mock("@/lib/authz/build-actor-context-from-run", () => ({
  buildActorContextFromRun: skillReads.actor,
}));
vi.mock("@/lib/agent-run-actor-resolve", async (importOriginal) => ({
  ...await importOriginal<object>(),
  resolveAgentRunMcpActor: vi.fn(async () => null),
}));

vi.mock("@/lib/agent-run-skills-used", () => ({
  recordSkillExposure: skillLedger.exposure,
  recordSkillInjectionDrops: skillLedger.drops,
  incrementSkillInvocation: vi.fn(),
}));

vi.mock("@cinatra-ai/agents", async () => {
  const { z } = await import("zod");
  return {
    publishCallAllowed: async () => true, // cinatra#4150: no publish decision holds this run
    readAgentRunByContextId: vi.fn(async () => null),
    readAgentRunByTokenHash: skillReads.runByTokenHash,
    readAgentRunById: skillReads.runById,
    resolveRunExecutionEnvironment: () => ({ kind: "none" }),
    readAgentTemplateById: vi.fn(async (id: string) =>
      id === "template-media" ? { packageName: "@example/run-agent" } : null),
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

/**
 * A fetch spy for the native-URL road: such a URL must reach the provider
 * unread, so the spy answers a page that no stated type accepts and the test
 * asserts it was never called.
 */
function spyFetchPage() {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
    streamingResponse([16], { "content-type": "text/html" }),
  );
}

/**
 * Wait one microtask + setImmediate so the route's best-effort
 * `adapter.deleteFile(...).catch(...)` settles before the test asserts.
 */
async function flushPromises(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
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

describe("/api/llm-bridge media-input branch", () => {
  // -------------------------------------------------------------------------
  // 1. NATIVE-URL-PATH
  // -------------------------------------------------------------------------
  it("NATIVE-URL-PATH: a URL on a host the adapter states routes unread to adapter.generate with SKILL+system; emits LlmUsageEvent", async () => {
    const fetchSpy = spyFetchPage();
    const res = await POST(
      makeReq({
        user: "transcribe",
        cinatra_llm: {
          preferredProvider: "gemini",
          capabilityRequired: "media_input",
        },
        media: { url: "https://media.example.com/watch?v=abc" },
        agent_id: "media-transcript-agent",
        skill_source_path: SKILL_FIXTURE_PATH,
      }),
    );
    const fetchCalls = fetchSpy.mock.calls.length;
    fetchSpy.mockRestore();
    expect(fetchCalls).toBe(0);

    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.text).toBe("transcript-from-youtube");

    expect(adapterMock.generate).toHaveBeenCalledTimes(1);
    expect(adapterMock.uploadFile).not.toHaveBeenCalled();
    expect(adapterMock.generateFromMediaFile).not.toHaveBeenCalled();

    const generateArg = adapterMock.generate.mock.calls[0]?.[0] as {
      prompt: string;
      system: string;
    };
    expect(generateArg.prompt).toBe("https://media.example.com/watch?v=abc");
    // SKILL fixture content must flow into `system`.
    expect(generateArg.system).toContain("SPEAKER_LABEL_FIXTURE");

    // emitUsageEvent fires once with the verified shape.
    expect(emitUsageEventMock).toHaveBeenCalledTimes(1);
    const usagePayload = emitUsageEventMock.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(usagePayload).toMatchObject({
      source: "llm",
      provider: "gemini",
      operation: "generate",
      agentLabel: "media-transcript-agent",
      skillLabel: null,
      effectiveProvider: "gemini",
    });
    expect(usagePayload.requestedProvider).toBe("gemini");
    expect(typeof usagePayload.model).toBe("string");
    expect(typeof usagePayload.inputTokens).toBe("number");
    expect(typeof usagePayload.outputTokens).toBe("number");
    expect(typeof usagePayload.cachedInputTokens).toBe("number");
    expect(typeof usagePayload.reasoningOutputTokens).toBe("number");
    expect(typeof usagePayload.idempotencyKey).toBe("string");
    expect(typeof usagePayload.occurredAt).toBe("string");
    // Invented usage payload fields MUST NOT be present.
    expect(usagePayload).not.toHaveProperty("agentRunId");
    expect(usagePayload).not.toHaveProperty("agentId");
    expect(usagePayload).not.toHaveProperty("tokensIn");
    expect(usagePayload).not.toHaveProperty("tokensOut");
    expect(usagePayload).not.toHaveProperty("kind");
  });

  // -------------------------------------------------------------------------
  // 2. NATIVE-URL-PATH-SUB-HOST
  // -------------------------------------------------------------------------
  it("NATIVE-URL-PATH-SUB-HOST: a listed sub-domain host is read natively", async () => {
    const fetchSpy = spyFetchPage();
    const res = await POST(
      makeReq({
        user: "transcribe",
        cinatra_llm: {
          preferredProvider: "gemini",
          capabilityRequired: "media_input",
        },
        media: { url: `https://${STATED_HOSTS[1]}/watch?v=abc` },
      }),
    );
    const fetchCalls = fetchSpy.mock.calls.length;
    fetchSpy.mockRestore();
    expect(fetchCalls).toBe(0);

    expect(res.status).toBe(200);
    expect(adapterMock.generate).toHaveBeenCalledTimes(1);
    expect(adapterMock.uploadFile).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // 3. NATIVE-URL-PATH-SHORT-HOST
  // -------------------------------------------------------------------------
  it("NATIVE-URL-PATH-SHORT-HOST: a listed short host is read natively", async () => {
    const fetchSpy = spyFetchPage();
    const res = await POST(
      makeReq({
        user: "transcribe",
        cinatra_llm: {
          preferredProvider: "gemini",
          capabilityRequired: "media_input",
        },
        media: { url: "https://md.example/abc" },
      }),
    );
    const fetchCalls = fetchSpy.mock.calls.length;
    fetchSpy.mockRestore();
    expect(fetchCalls).toBe(0);

    expect(res.status).toBe(200);
    expect(adapterMock.generate).toHaveBeenCalledTimes(1);
    expect(adapterMock.uploadFile).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // 4. AUDIO-FILE-PATH
  // -------------------------------------------------------------------------
  it("AUDIO-FILE-PATH: audio/mpeg fetches → uploads → generateFromMediaFile with SKILL+system; emits LlmUsageEvent", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      streamingResponse([512, 512], { "content-type": "audio/mpeg" }),
    );

    try {
      const res = await POST(
        makeReq({
          user: "transcribe",
          cinatra_llm: {
            preferredProvider: "gemini",
            capabilityRequired: "media_input",
          },
          media: { url: "https://example.com/clip.mp3" },
          agent_id: "media-transcript-agent",
          skill_source_path: SKILL_FIXTURE_PATH,
        }),
      );

      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.text).toBe("transcript-from-file");

      expect(adapterMock.uploadFile).toHaveBeenCalledTimes(1);
      const uploadArg = adapterMock.uploadFile.mock.calls[0]?.[0] as {
        mimeType: string;
        filename: string;
        content: Uint8Array;
      };
      expect(uploadArg.mimeType).toBe("audio/mpeg");
      expect(uploadArg.filename).toBe("clip.mp3");

      expect(adapterMock.generateFromMediaFile).toHaveBeenCalledTimes(1);
      const genArg = adapterMock.generateFromMediaFile.mock.calls[0]?.[0] as {
        mediaFileUri: string;
        mimeType: string;
        system: string;
      };
      // uploadResult.id flows directly as mediaFileUri.
      expect(genArg.mediaFileUri).toBe("files/abc123");
      expect(genArg.mimeType).toBe("audio/mpeg");
      // SKILL content flows into `system`.
      expect(genArg.system).toContain("SPEAKER_LABEL_FIXTURE");

      // Best-effort deleteFile fires; wait for the next microtask.
      await flushPromises();
      expect(adapterMock.deleteFile).toHaveBeenCalledTimes(1);

      // emitUsageEvent has the verified shape.
      expect(emitUsageEventMock).toHaveBeenCalledTimes(1);
      const usagePayload = emitUsageEventMock.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(usagePayload).toMatchObject({
        source: "llm",
        provider: "gemini",
        operation: "generate",
        agentLabel: "media-transcript-agent",
        skillLabel: null,
        effectiveProvider: "gemini",
      });
      expect(usagePayload.requestedProvider).toBe("gemini");
      expect(typeof usagePayload.model).toBe("string");
      expect(typeof usagePayload.inputTokens).toBe("number");
      expect(typeof usagePayload.outputTokens).toBe("number");
      expect(typeof usagePayload.cachedInputTokens).toBe("number");
      expect(typeof usagePayload.reasoningOutputTokens).toBe("number");
      expect(typeof usagePayload.idempotencyKey).toBe("string");
      expect(typeof usagePayload.occurredAt).toBe("string");
      expect(usagePayload).not.toHaveProperty("agentRunId");
      expect(usagePayload).not.toHaveProperty("agentId");
      expect(usagePayload).not.toHaveProperty("tokensIn");
      expect(usagePayload).not.toHaveProperty("tokensOut");
      expect(usagePayload).not.toHaveProperty("kind");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  // -------------------------------------------------------------------------
  // 5. VIDEO-FILE-PATH-ALLOWLISTED
  // -------------------------------------------------------------------------
  it("VIDEO-FILE-PATH-ALLOWLISTED: video/webm is accepted via Content-Type", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      streamingResponse([512, 512], { "content-type": "video/webm" }),
    );

    try {
      const res = await POST(
        makeReq({
          user: "transcribe",
          cinatra_llm: {
            preferredProvider: "gemini",
            capabilityRequired: "media_input",
          },
          media: { url: "https://example.com/clip.webm" },
        }),
      );

      expect(res.status).toBe(200);
      expect(adapterMock.uploadFile).toHaveBeenCalledTimes(1);
      const uploadArg = adapterMock.uploadFile.mock.calls[0]?.[0] as {
        mimeType: string;
      };
      expect(uploadArg.mimeType).toBe("video/webm");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  // -------------------------------------------------------------------------
  // 6. UNSUPPORTED-MIME-400
  // -------------------------------------------------------------------------
  it("UNSUPPORTED-MIME-400: application/pdf → MEDIA-MIME-UNSUPPORTED", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      streamingResponse([512], { "content-type": "application/pdf" }),
    );

    try {
      const res = await POST(
        makeReq({
          user: "transcribe",
          cinatra_llm: {
            preferredProvider: "gemini",
            capabilityRequired: "media_input",
          },
          media: { url: "https://example.com/doc.pdf" },
        }),
      );

      expect(res.status).toBe(400);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.code).toBe("MEDIA-MIME-UNSUPPORTED");
      // The list in the refusal is the one the adapter states, in its order.
      expect(body.allowlist).toEqual([...STATED_TYPES]);
      expect(body.inferredMimeType).toBeNull();

      expect(adapterMock.uploadFile).not.toHaveBeenCalled();
      expect(adapterMock.generateFromMediaFile).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  // -------------------------------------------------------------------------
  // 7. OVERSIZED-VIA-STREAM
  // -------------------------------------------------------------------------
  it("OVERSIZED-VIA-STREAM: 11 MB streamed (no Content-Length) → MEDIA-SIZE-EXCEEDED", async () => {
    // 11 chunks × 1 MB = 11 MB, no content-length header → fast path
    // skips, stream reader trips the size cap mid-flight.
    const oneMB = 1024 * 1024;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      streamingResponse(
        new Array(11).fill(oneMB),
        { "content-type": "audio/mpeg" },
      ),
    );

    try {
      const res = await POST(
        makeReq({
          user: "transcribe",
          cinatra_llm: {
            preferredProvider: "gemini",
            capabilityRequired: "media_input",
          },
          media: { url: "https://example.com/big.mp3" },
        }),
      );

      expect(res.status).toBe(413);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.code).toBe("MEDIA-SIZE-EXCEEDED");
      // streamFetchWithSizeCap returns bytesSeen — must be > MAX (10 MB)
      // when the cap fires; the cap fires the first time bytesSeen passes
      // 10 MB so the first overrun is 11 MB (the 11th chunk).
      expect(typeof body.bytesSeen).toBe("number");
      expect(body.bytesSeen).toBeGreaterThan(10 * 1024 * 1024);

      expect(adapterMock.uploadFile).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  // -------------------------------------------------------------------------
  // 8. OVERSIZED-VIA-CONTENT-LENGTH
  // -------------------------------------------------------------------------
  it("OVERSIZED-VIA-CONTENT-LENGTH: Content-Length 11 MB → MEDIA-SIZE-EXCEEDED fast path", async () => {
    // Fast path — Content-Length header reads as 11 MB, route short-circuits
    // before streaming. Body content doesn't matter (stream reader never runs).
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      streamingResponse([1024], {
        "content-type": "audio/mpeg",
        "content-length": "11534336",
      }),
    );

    try {
      const res = await POST(
        makeReq({
          user: "transcribe",
          cinatra_llm: {
            preferredProvider: "gemini",
            capabilityRequired: "media_input",
          },
          media: { url: "https://example.com/big.mp3" },
        }),
      );

      expect(res.status).toBe(413);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.code).toBe("MEDIA-SIZE-EXCEEDED");
      expect(body.contentLength).toBe(11534336);

      expect(adapterMock.uploadFile).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  // -------------------------------------------------------------------------
  // 9. EMPTY-KIND-NORMALIZES
  // -------------------------------------------------------------------------
  it("EMPTY-KIND-NORMALIZES: kind:\"\" is accepted → file branch runs", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      streamingResponse([512], { "content-type": "audio/mpeg" }),
    );

    try {
      const res = await POST(
        makeReq({
          user: "transcribe",
          cinatra_llm: {
            preferredProvider: "gemini",
            capabilityRequired: "media_input",
          },
          media: { url: "https://example.com/clip.mp3", kind: "" },
        }),
      );

      // If the empty kind blew up the Zod schema → 400; the test would fail
      // here. A successful 200 + uploadFile invocation proves "" is accepted
      // and the file branch ran (host is not a stated host → file path).
      expect(res.status).toBe(200);
      expect(adapterMock.uploadFile).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  // -------------------------------------------------------------------------
  // 9b. KIND-IS-NOT-READ
  // -------------------------------------------------------------------------
  it.each([
    ["omitted", undefined],
    ["empty", ""],
    ["null", null],
    ["a former value", "video"],
    ["a made-up value", "anything-at-all"],
  ])(
    "KIND-IS-NOT-READ: a request with kind %s is accepted; a stated host is read natively, any other URL is fetched and uploaded",
    async (_label, kind) => {
      const media = (url: string) => (kind === undefined ? { url } : { url, kind });
      const cinatra_llm = { preferredProvider: "gemini", capabilityRequired: "media_input" };

      // A stated host: handed to the provider, nothing fetched, whatever `kind` says.
      const pageSpy = spyFetchPage();
      const nativeRes = await POST(
        makeReq({ user: "transcribe", cinatra_llm, media: media(`https://${STATED_HOSTS[0]}/watch?v=abc`) }),
      );
      const nativeFetches = pageSpy.mock.calls.length;
      pageSpy.mockRestore();
      expect(nativeRes.status).toBe(200);
      expect(nativeFetches).toBe(0);
      expect(adapterMock.generate).toHaveBeenCalledTimes(1);
      expect(adapterMock.uploadFile).not.toHaveBeenCalled();

      // Any other host: fetched and uploaded, even when `kind` is a former value.
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
        streamingResponse([512], { "content-type": "audio/mpeg" }),
      );
      try {
        const fileRes = await POST(
          makeReq({ user: "transcribe", cinatra_llm, media: media("https://example.com/clip.mp3") }),
        );
        expect(fileRes.status).toBe(200);
        expect(adapterMock.uploadFile).toHaveBeenCalledTimes(1);
      } finally {
        fetchSpy.mockRestore();
      }
    },
  );

  // -------------------------------------------------------------------------
  // 10. CAPABILITY-MISMATCH-IGNORES-MEDIA
  // -------------------------------------------------------------------------
  it("CAPABILITY-MISMATCH-IGNORES-MEDIA: function_tools capability silently drops body.media; text dispatch runs", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      streamingResponse([512], { "content-type": "audio/mpeg" }),
    );

    try {
      const res = await POST(
        makeReq({
          user: "hello",
          cinatra_llm: {
            preferredProvider: "openai",
            capabilityRequired: "function_tools",
          },
          media: { url: "https://example.com/clip.mp3" },
        }),
      );

      expect(res.status).toBe(200);

      // Text dispatch path ran.
      expect(runResolvedSkillAwareDeterministicLlmTaskMock).toHaveBeenCalledTimes(1);

      // Media branch did NOT run — no fetch, no upload, no media-branch
      // telemetry. (The orchestration layer's own usage emit fires inside the
      // mocked runResolvedSkillAwareDeterministicLlmTask, but our
      // emitUsageEventMock spy is for the bridge's direct call from the
      // media branch — that call did not happen.)
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(adapterMock.uploadFile).not.toHaveBeenCalled();
      expect(adapterMock.generateFromMediaFile).not.toHaveBeenCalled();
      expect(adapterMock.generate).not.toHaveBeenCalled();
      expect(emitUsageEventMock).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe("/api/llm-bridge media-input branch: a declared failure ends the step failed", () => {
  const FAILURE_ANSWER = JSON.stringify({
    transcript: "",
    error: { code: "read_failed", message: "The media could not be read." },
  });
  const FAILURE_RESPONSE = {
    error: "The step answered a failure",
    code: "STEP_DECLARED_FAILURE",
    // No model text: the answer's message is not part of the body.
    stepErrorCode: "read_failed",
  };

  function modelResult(text: string) {
    return {
      text,
      status: "completed",
      incompleteReason: null,
      rawBody: "{}",
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        cachedInputTokens: 0,
        reasoningOutputTokens: 0,
      },
    };
  }

  function mediaReq(url: string, extra: Record<string, unknown> = {}): Request {
    return makeReq({
      user: "transcribe",
      cinatra_llm: { preferredProvider: "gemini", capabilityRequired: "media_input" },
      media: { url },
      agent_id: "media-transcript-agent",
      ...extra,
    });
  }

  // The native-URL road never fetches: a page answer would end the step on the
  // file road instead.
  let nativeFetchSpy: ReturnType<typeof spyFetchPage> | undefined;
  beforeEach(() => {
    nativeFetchSpy = spyFetchPage();
  });
  afterEach(() => {
    nativeFetchSpy?.mockRestore();
  });

  describe.each([
    ["a web address the provider reads", "https://media.example.com/watch?v=abc", "generate"],
    ["an uploaded file", "https://example.com/clip.mp3", "generateFromMediaFile"],
  ] as const)("the declared outputs: %s", (road, url, method) => {
    const T = { type: "string" };
    const step = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({
      type: "object", properties, required, additionalProperties: false,
    });
    const OPEN = step({ text: T, metadata: { type: "object" } });

    async function answerOf(text: string, extra: Record<string, unknown>) {
      if (method === "generateFromMediaFile") {
        nativeFetchSpy?.mockImplementation(async () => streamingResponse([512], { "content-type": "audio/mpeg" }));
      }
      adapterMock[method].mockResolvedValueOnce(modelResult(text));
      const res = await POST(mediaReq(url, extra));
      return { status: res.status, body: await res.json() };
    }
    const stopped = (reason: string) => ({
      status: 422,
      body: {
        error: "The step's answer does not hold its declared outputs",
        code: "STEP_OUTPUT_MISMATCH",
        message: `The step stopped: ${reason}.`,
      },
    });

    // red-first-expect: to deeply equal
    it.each([
      ["one text", { output_schema: step({ text: T }) }],
      ["several outputs", { output_schema: step({ text: T, language: T }) }],
      ["an open output", { open_output_schema: OPEN }],
    ])("stops on an empty answer: %s", async (_step, extra) => {
      expect(await answerOf("  \n", extra)).toEqual(stopped("the model gave an empty answer"));
    });

    // red-first-expect: to deeply equal
    it.each([
      ["plain words", "hello"],
      ["another field", '{"text":"hello"}'],
      ["a list", '["transcript"]'],
    ])("stops when the model's own answer holds none of the outputs: %s", async (_answer, text) => {
      expect(await answerOf(text, { output_schema: step({ transcript: T, language: T }) })).toEqual(
        stopped("its answer holds none of the declared outputs transcript, language"),
      );
    });

    // red-first-expect: to deeply equal
    it("stops when the answer is nested too deep, after a failure the step declares", async () => {
      const deep = `"other":${"[".repeat(10_000)}${"]".repeat(10_000)}`;
      const schema = { output_schema: step({ transcript: T, language: T }) };
      for (const text of [`{${deep}}`, `{"transcript":"hello",${deep}}`]) {
        expect(await answerOf(text, schema)).toEqual(stopped("its answer is nested deeper than 100 levels"));
      }
      const failure = FAILURE_ANSWER.replace(/\}\s*$/, `,${deep}}`);
      for (const text of [failure, `\`\`\`json\n${failure}\n\`\`\``, `Here it is: ${failure}`]) {
        for (const extra of [schema, { open_output_schema: OPEN }]) {
          expect(await answerOf(text, extra)).toEqual({ status: 422, body: FAILURE_RESPONSE });
        }
      }
    });

    // red-first-expect: to deeply equal
    it("stops when plain words answer a step that declares more than one text", async () => {
      expect(await answerOf("hello", { output_schema: step({ text: T, language: T }) })).toEqual(
        stopped("its answer holds none of the declared outputs text, language"),
      );
    });

    // red-first-expect: to deeply equal
    it("hands on the outputs the model answered, also when one of several is left out", async () => {
      const schema = { output_schema: step({ transcript: T, language: T }) };
      const both = { transcript: "hello", language: "en" };
      expect(await answerOf(JSON.stringify(both), schema)).toEqual({ status: 200, body: both });
      expect(await answerOf('{"transcript":"hello"}', schema)).toEqual({ status: 200, body: { transcript: "hello" } });
      expect(await answerOf(`\`\`\`json\n${JSON.stringify(both)}\n\`\`\``, schema)).toEqual({ status: 200, body: both });
    });

    // red-first-pin: hands on any words for a step that declares one text: a web address the provider reads
    // red-first-pin: hands on any words for a step that declares one text: an uploaded file
    it(`hands on any words for a step that declares one text: ${road}`, async () => {
      for (const text of ["hello", "42", '{"a":1}']) {
        expect(await answerOf(text, { output_schema: step({ text: T }) })).toEqual({ status: 200, body: { text } });
      }
    });

    // Every kind of step with every kind of answer. `words` go on under `text`.
    const WHOLE = { text: "hello", metadata: { speakers: 2 } };
    const fenced = (json: string) => `\`\`\`json\n${json}\n\`\`\``;
    const ANSWERS = {
      "plain words": "hello",
      "nothing": "",
      "its outputs in a code fence": fenced(JSON.stringify(WHOLE)),
      "a declared failure": FAILURE_ANSWER,
      "a declared failure in a code fence": fenced(FAILURE_ANSWER),
    };
    const failure = { status: 422, body: FAILURE_RESPONSE };
    const words = (answer: keyof typeof ANSWERS) => ({ status: 200, body: { text: ANSWERS[answer] } });
    const anyWords = {
      "plain words": words("plain words"),
      "nothing": words("nothing"),
      "its outputs in a code fence": words("its outputs in a code fence"),
      "a declared failure": failure,
      "a declared failure in a code fence": words("a declared failure in a code fence"),
    };
    const empty = stopped("the model gave an empty answer");
    const itsOutputs = { "nothing": empty, "its outputs in a code fence": { status: 200, body: WHOLE }, "a declared failure": failure, "a declared failure in a code fence": failure };
    const STEPS: Array<[string, Record<string, unknown>, Record<keyof typeof ANSWERS, unknown>]> = [
      ["no schema", {}, anyWords],
      ["a closed schema that requires nothing", { output_schema: step({ text: T, metadata: T }, []) }, anyWords],
      ["an open schema that requires nothing", { open_output_schema: step({ text: T, metadata: { type: "object" } }, []) }, anyWords],
      ["one required text", { output_schema: step({ text: T }) }, { ...anyWords, "nothing": empty }],
      ["a closed schema that requires outputs", { output_schema: step({ text: T, metadata: T }) }, {
        ...itsOutputs, "plain words": stopped("its answer holds none of the declared outputs text, metadata"),
      }],
      ["an open schema that requires outputs", { open_output_schema: OPEN }, {
        ...itsOutputs, "plain words": stopped("its answer is not a JSON object with the declared outputs text, metadata"),
      }],
    ];
    // red-first-expect: to deeply equal
    it.each(
      STEPS.flatMap(([name, extra, expected]) =>
        (Object.keys(ANSWERS) as Array<keyof typeof ANSWERS>).map((answer) => ({ name, extra, answer, expected: expected[answer] })),
      ),
    )("$name, answered with $answer", async ({ name, extra, answer, expected }) => {
      expect(await answerOf(ANSWERS[answer], extra)).toEqual(expected);
      const { system } = adapterMock[method].mock.calls.at(-1)![0] as { system?: string };
      expect(system?.includes("It follows this JSON Schema") ?? false).toBe(name === "an open schema that requires outputs");
    });

    // red-first-expect: to deeply equal
    it("checks a step with an open output output by output, and tells the model its outputs", async () => {
      expect(await answerOf("hello", { open_output_schema: OPEN })).toEqual(
        stopped("its answer is not a JSON object with the declared outputs text, metadata"),
      );
      expect(await answerOf('{"text":"hello"}', { open_output_schema: OPEN })).toEqual(
        stopped("its answer does not fit the declared outputs: metadata is missing"),
      );
      const whole = { text: "hello", metadata: { speakers: 2 } };
      expect(await answerOf(JSON.stringify({ ...whole, other: 1 }), { open_output_schema: OPEN })).toEqual({ status: 200, body: whole });
      const { system } = adapterMock[method].mock.calls.at(-1)![0] as { system: string };
      expect(system).toContain(`holds every property the schema requires: ${JSON.stringify(OPEN)}`);
    });

    // red-first-pin: a failure the step declares comes before the check of its outputs: a web address the provider reads
    // red-first-pin: a failure the step declares comes before the check of its outputs: an uploaded file
    it(`a failure the step declares comes before the check of its outputs: ${road}`, async () => {
      const schema = { output_schema: step({ text: T, language: T }) };
      expect(await answerOf(FAILURE_ANSWER, schema)).toEqual({ status: 422, body: FAILURE_RESPONSE });
    });
  });

  it("NATIVE-URL-PATH: answers 422 STEP_DECLARED_FAILURE on an unlisted error.code", async () => {
    adapterMock.generate.mockResolvedValueOnce(modelResult(FAILURE_ANSWER));
    const res = await POST(mediaReq("https://media.example.com/watch?v=abc"));
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual(FAILURE_RESPONSE);
    expect(adapterMock.generate).toHaveBeenCalledTimes(1);
  });

  it("NATIVE-URL-PATH: passes the answer on as text when the step lists the code", async () => {
    adapterMock.generate.mockResolvedValueOnce(modelResult(FAILURE_ANSWER));
    const res = await POST(
      mediaReq("https://media.example.com/watch?v=abc", { completed_error_codes: ["read_failed"] }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ text: FAILURE_ANSWER });
  });

  it("NATIVE-URL-PATH: passes an empty code on as text", async () => {
    const success = JSON.stringify({ transcript: "hello", error: { code: "", message: "" } });
    adapterMock.generate.mockResolvedValueOnce(modelResult(success));
    const res = await POST(mediaReq("https://media.example.com/watch?v=abc"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ text: success });
  });

  it("AUDIO-FILE-PATH: answers 422 STEP_DECLARED_FAILURE on an unlisted error.code and still deletes the file", async () => {
    adapterMock.generateFromMediaFile.mockResolvedValueOnce(modelResult(FAILURE_ANSWER));
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      streamingResponse([512, 512], { "content-type": "audio/mpeg" }),
    );
    try {
      const res = await POST(mediaReq("https://example.com/clip.mp3"));
      expect(res.status).toBe(422);
      expect(await res.json()).toEqual(FAILURE_RESPONSE);
      expect(adapterMock.generateFromMediaFile).toHaveBeenCalledTimes(1);
      await flushPromises();
      expect(adapterMock.deleteFile).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("AUDIO-FILE-PATH: passes the answer on as text when the step lists the code", async () => {
    adapterMock.generateFromMediaFile.mockResolvedValueOnce(modelResult(FAILURE_ANSWER));
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      streamingResponse([512], { "content-type": "audio/mpeg" }),
    );
    try {
      const res = await POST(
        mediaReq("https://example.com/clip.mp3", { completed_error_codes: ["read_failed"] }),
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ text: FAILURE_ANSWER });
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

// cinatra#5113 — the media branch asks WHAT the provider in play can do (its
// declared media_input capability) and uses THAT provider's adapter; it never
// asks WHO the provider is.
describe("/api/llm-bridge media-input branch: keyed on the declared capability", () => {
  // The other made-up provider states its own lists, distinct from the first one's.
  const OTHER_STATEMENT = { mimeTypes: ["audio/mpeg", "video/x-other"], urlHosts: ["acme.example"] };

  function makeOtherAdapter(provider: string, mediaInput: unknown = OTHER_STATEMENT) {
    return {
      provider,
      defaultModel: `${provider}-model`,
      mediaInput,
      uploadFile: vi.fn(async (_input: unknown) => ({ id: `${provider}-file-1`, provider })),
      generateFromMediaFile: vi.fn(async (_input: unknown) => ({
        text: `${provider}-transcript-from-file`,
        status: "completed",
        incompleteReason: null,
        rawBody: "{}",
      })),
      deleteFile: vi.fn(async (_ref: unknown) => undefined),
      generate: vi.fn(async (_input: unknown) => ({
        text: `${provider}-transcript-from-url`,
        status: "completed",
        incompleteReason: null,
        rawBody: "{}",
      })),
    };
  }

  function useAdapterFor(provider: string, adapter: unknown): void {
    resolveProviderAdapterMock.mockImplementation(
      async (p: LlmProviderId): Promise<unknown> =>
        p === provider ? adapter : p === "gemini" ? adapterMock : { provider: p },
    );
  }

  function mediaReq(provider: string, url: string): Request {
    return makeReq({
      user: "transcribe",
      cinatra_llm: { preferredProvider: provider, capabilityRequired: "media_input" },
      media: { url },
      agent_id: "media-transcript-agent",
    });
  }

  it("a made-up provider that declares media_input takes the file path with its own adapter", async () => {
    mediaInputProviders.add("acme-media");
    const acme = makeOtherAdapter("acme-media");
    useAdapterFor("acme-media", acme);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      streamingResponse([256], { "content-type": "audio/mpeg" }),
    );
    try {
      const res = await POST(mediaReq("acme-media", "https://example.com/clip.mp3"));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ text: "acme-media-transcript-from-file" });
      expect(acme.uploadFile).toHaveBeenCalledTimes(1);
      expect(acme.generateFromMediaFile).toHaveBeenCalledTimes(1);
      const genArg = acme.generateFromMediaFile.mock.calls[0]?.[0] as { mediaFileUri: string };
      expect(genArg.mediaFileUri).toBe("acme-media-file-1");
      await flushPromises();
      expect(acme.deleteFile).toHaveBeenCalledTimes(1);
      expect(adapterMock.uploadFile).not.toHaveBeenCalled();
      expect(adapterMock.generateFromMediaFile).not.toHaveBeenCalled();
      expect(runResolvedSkillAwareDeterministicLlmTaskMock).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("a made-up provider that declares media_input takes the native-URL path for a host its own adapter states", async () => {
    mediaInputProviders.add("acme-media");
    const acme = makeOtherAdapter("acme-media");
    useAdapterFor("acme-media", acme);
    const fetchSpy = spyFetchPage();
    try {
      const res = await POST(mediaReq("acme-media", "https://acme.example/watch?v=abc"));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ text: "acme-media-transcript-from-url" });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(acme.generate).toHaveBeenCalledTimes(1);
      expect(adapterMock.generate).not.toHaveBeenCalled();
      expect(runResolvedSkillAwareDeterministicLlmTaskMock).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("a host another provider's adapter states is not read natively for this provider: its URL is fetched", async () => {
    mediaInputProviders.add("acme-media");
    const acme = makeOtherAdapter("acme-media");
    useAdapterFor("acme-media", acme);
    const fetchSpy = spyFetchPage();
    try {
      const res = await POST(mediaReq("acme-media", `https://${STATED_HOSTS[0]}/watch?v=abc`));
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        code: "MEDIA-MIME-UNSUPPORTED",
        allowlist: OTHER_STATEMENT.mimeTypes,
      });
      expect(acme.generate).not.toHaveBeenCalled();
      expect(acme.uploadFile).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("a declared media provider whose adapter lacks the media methods answers 503 naming that provider", async () => {
    mediaInputProviders.add("acme-media");
    useAdapterFor("acme-media", {
      provider: "acme-media",
      defaultModel: "m",
      generate: vi.fn(),
      mediaInput: OTHER_STATEMENT,
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      streamingResponse([256], { "content-type": "audio/mpeg" }),
    );
    try {
      const res = await POST(mediaReq("acme-media", "https://example.com/clip.mp3"));
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({
        error: "preferred_provider_unavailable",
        code: "PREFERRED-PROVIDER-UNAVAILABLE",
        requestedProvider: "acme-media",
      });
      expect(adapterMock.uploadFile).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  // red-first-pin: a provider that does not declare media_input is refused exactly as a non-media provider, even with media methods
  it("a provider that does not declare media_input is refused exactly as a non-media provider, even with media methods", async () => {
    const acme = makeOtherAdapter("acme-text");
    useAdapterFor("acme-text", acme);
    const res = await POST(mediaReq("acme-text", "https://example.com/clip.mp3"));
    const openaiRes = await POST(mediaReq("openai", "https://example.com/clip.mp3"));
    expect(res.status).toBe(503);
    expect(openaiRes.status).toBe(503);
    const body = (await res.json()) as Record<string, unknown>;
    const openaiBody = (await openaiRes.json()) as Record<string, unknown>;
    expect(body.error).toBe("capability_unsatisfiable");
    expect(body.code).toBe(openaiBody.code);
    expect(body.error).toBe(openaiBody.error);
    expect(body.capability).toBe("media_input");
    expect(acme.uploadFile).not.toHaveBeenCalled();
    expect(acme.generateFromMediaFile).not.toHaveBeenCalled();
    expect(acme.generate).not.toHaveBeenCalled();
  });
});

// cinatra#5113 — core reads the media input the provider's adapter states and
// holds no list of its own. Made-up providers, types and hosts only.
describe("/api/llm-bridge media-input branch: reads the adapter's own statement", () => {
  function makeStatingAdapter(provider: string, mediaInput: unknown) {
    return {
      provider,
      defaultModel: `${provider}-model`,
      ...(mediaInput === undefined ? {} : { mediaInput }),
      uploadFile: vi.fn(async () => ({ id: `${provider}-file-1`, provider })),
      generateFromMediaFile: vi.fn(async () => ({
        text: `${provider}-transcript-from-file`,
        status: "completed",
        incompleteReason: null,
        rawBody: "{}",
      })),
      deleteFile: vi.fn(async () => undefined),
      generate: vi.fn(async () => ({
        text: `${provider}-transcript-from-url`,
        status: "completed",
        incompleteReason: null,
        rawBody: "{}",
      })),
    };
  }

  function useOnly(provider: string, adapter: unknown): void {
    mediaInputProviders.add(provider);
    resolveProviderAdapterMock.mockImplementation(
      async (p: LlmProviderId): Promise<unknown> => (p === provider ? adapter : { provider: p }),
    );
  }

  function mediaReq(provider: string, url: string): Request {
    return makeReq({
      user: "transcribe",
      cinatra_llm: { preferredProvider: provider, capabilityRequired: "media_input" },
      media: { url },
      agent_id: "media-transcript-agent",
    });
  }

  it("a provider that declares media_input but states nothing accepts no type: a file is refused before upload", async () => {
    const silent = makeStatingAdapter("acme-media", undefined);
    useOnly("acme-media", silent);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      streamingResponse([256], { "content-type": "audio/mpeg" }),
    );
    try {
      const res = await POST(mediaReq("acme-media", "https://example.com/clip.mp3"));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: "unsupported_media_type",
        code: "MEDIA-MIME-UNSUPPORTED",
        contentType: "audio/mpeg",
        inferredMimeType: null,
        allowlist: [],
      });
      expect(silent.uploadFile).not.toHaveBeenCalled();
      expect(silent.generateFromMediaFile).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("a provider that states nothing reads no URL itself: a URL on a host another adapter states is fetched", async () => {
    const silent = makeStatingAdapter("acme-media", undefined);
    useOnly("acme-media", silent);
    const fetchSpy = spyFetchPage();
    try {
      const res = await POST(mediaReq("acme-media", `https://${STATED_HOSTS[0]}/watch?v=abc`));
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: "MEDIA-MIME-UNSUPPORTED", allowlist: [] });
      expect(silent.generate).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it.each([
    ["a statement that is not an object", "audio/mpeg"],
    ["lists that are not arrays", { mimeTypes: "audio/mpeg", urlHosts: "acme.example" }],
    ["entries that are not strings", { mimeTypes: [1, null, { type: "audio/mpeg" }], urlHosts: [2] }],
  ])("a malformed statement (%s) is read as stating nothing: the file is refused", async (_label, mediaInput) => {
    const malformed = makeStatingAdapter("acme-media", mediaInput);
    useOnly("acme-media", malformed);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      streamingResponse([256], { "content-type": "audio/mpeg" }),
    );
    try {
      const res = await POST(mediaReq("acme-media", "https://acme.example/clip.mp3"));
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: "MEDIA-MIME-UNSUPPORTED", allowlist: [] });
      expect(malformed.uploadFile).not.toHaveBeenCalled();
      expect(malformed.generate).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("the statement reader takes a statement whole or refuses it whole", () => {
    const NOTHING = { mimeTypes: new Set(), urlHosts: new Set() };
    expect(readMediaInputStatement(null)).toEqual(NOTHING);
    expect(readMediaInputStatement({ provider: "acme-media" })).toEqual(NOTHING);
    // One entry that is not a string refuses the whole statement.
    expect(readMediaInputStatement({ mediaInput: { mimeTypes: ["audio/mpeg", 7, "video/x-other"] } })).toEqual(NOTHING);
    // An empty string or a string with whitespace is no valid entry either.
    expect(readMediaInputStatement({ mediaInput: { mimeTypes: ["audio/mpeg", ""] } })).toEqual(NOTHING);
    expect(
      readMediaInputStatement({ mediaInput: { mimeTypes: ["audio/mpeg"], urlHosts: ["acme.example", "a b.example"] } }),
    ).toEqual(NOTHING);
    // A string that is not of the contract's form refuses the whole statement.
    expect(
      readMediaInputStatement({ mediaInput: { mimeTypes: ["audio/mpeg"], urlHosts: ["Acme.Example"] } }),
    ).toEqual(NOTHING);
    // Duplicates are harmless.
    expect(
      readMediaInputStatement({ mediaInput: { mimeTypes: ["audio/mpeg", "audio/mpeg"], urlHosts: ["acme.example", "acme.example"] } }),
    ).toEqual({ mimeTypes: new Set(["audio/mpeg"]), urlHosts: new Set(["acme.example"]) });
    // `urlHosts` is optional; an empty list reads no URL.
    expect(readMediaInputStatement({ mediaInput: { mimeTypes: ["audio/mpeg"] } })).toEqual({
      mimeTypes: new Set(["audio/mpeg"]),
      urlHosts: new Set(),
    });
    expect(readMediaInputStatement({ mediaInput: { mimeTypes: ["audio/mpeg"], urlHosts: [] } })).toEqual({
      mimeTypes: new Set(["audio/mpeg"]),
      urlHosts: new Set(),
    });
    const throwing = {
      get mediaInput(): unknown {
        throw new Error("no statement");
      },
    };
    expect(readMediaInputStatement(throwing)).toEqual({ mimeTypes: new Set(), urlHosts: new Set() });
  });

  // A statement is valid as a whole or refused as a whole: a partly malformed
  // statement closes BOTH roads, the file road and the native-URL road.
  it.each([
    ["valid hosts with the required types missing", { urlHosts: ["acme.example"] }],
    ["valid hosts with types that are not a list", { mimeTypes: "audio/mpeg", urlHosts: ["acme.example"] }],
    ["valid hosts with one type that is not a string", { mimeTypes: ["audio/mpeg", 7], urlHosts: ["acme.example"] }],
    ["valid types with hosts that are not a list", { mimeTypes: ["audio/mpeg"], urlHosts: "acme.example" }],
    ["valid types with one host that is not a string", { mimeTypes: ["audio/mpeg"], urlHosts: ["acme.example", 7] }],
  ])("a partly malformed statement (%s) is refused whole: no file is accepted and no URL is read natively", async (_label, mediaInput) => {
    const partial = makeStatingAdapter("acme-media", mediaInput);
    useOnly("acme-media", partial);

    const fileFetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      streamingResponse([256], { "content-type": "audio/mpeg" }),
    );
    try {
      const res = await POST(mediaReq("acme-media", "https://example.com/clip.mp3"));
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: "MEDIA-MIME-UNSUPPORTED", allowlist: [] });
      expect(partial.uploadFile).not.toHaveBeenCalled();
    } finally {
      fileFetch.mockRestore();
    }

    const urlFetch = spyFetchPage();
    try {
      const res = await POST(mediaReq("acme-media", "https://acme.example/watch?v=abc"));
      expect(urlFetch).toHaveBeenCalledTimes(1);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: "MEDIA-MIME-UNSUPPORTED", allowlist: [] });
      expect(partial.generate).not.toHaveBeenCalled();
    } finally {
      urlFetch.mockRestore();
    }
  });

  // One entry that is a string but not of the contract's form refuses the whole
  // statement. Each type row's header is the one that would match the bad entry
  // or a good entry beside it; each host row lists a good host beside the bad one.
  it.each([
    // [label, statement, Content-Type of the fetched file]
    ["a type without a slash, with a header that equals it", { mimeTypes: ["audio"], urlHosts: ["acme.example"] }, "audio"],
    ["an uppercase type", { mimeTypes: ["audio/mpeg", "Audio/X-Other"], urlHosts: ["acme.example"] }, "audio/mpeg"],
    ["a type with a parameter", { mimeTypes: ["audio/mpeg", "audio/x-other;rate=8000"], urlHosts: ["acme.example"] }, "audio/mpeg"],
    ["a type with two slashes", { mimeTypes: ["audio/mpeg", "audio/x/other"], urlHosts: ["acme.example"] }, "audio/mpeg"],
    ["a type with an empty side", { mimeTypes: ["audio/mpeg", "audio/"], urlHosts: ["acme.example"] }, "audio/mpeg"],
    ["a type with an empty first side", { mimeTypes: ["audio/mpeg", "/x-other"], urlHosts: ["acme.example"] }, "audio/mpeg"],
    ["a host with a scheme", { mimeTypes: ["audio/mpeg"], urlHosts: ["acme.example", "https://other.example"] }, "audio/mpeg"],
    ["a host with a path", { mimeTypes: ["audio/mpeg"], urlHosts: ["acme.example", "other.example/watch"] }, "audio/mpeg"],
    ["a host with a port", { mimeTypes: ["audio/mpeg"], urlHosts: ["acme.example", "other.example:8443"] }, "audio/mpeg"],
    ["a host with a trailing dot", { mimeTypes: ["audio/mpeg"], urlHosts: ["acme.example", "other.example."] }, "audio/mpeg"],
    ["an uppercase host", { mimeTypes: ["audio/mpeg"], urlHosts: ["acme.example", "Other.Example"] }, "audio/mpeg"],
    ["a non-ASCII host", { mimeTypes: ["audio/mpeg"], urlHosts: ["acme.example", "média.example"] }, "audio/mpeg"],
    ["a type ending in a line feed", { mimeTypes: ["audio/mpeg", "audio/x-other\n"], urlHosts: ["acme.example"] }, "audio/mpeg"],
    ["a type ending in a carriage return and line feed", { mimeTypes: ["audio/mpeg", "audio/x-other\r\n"], urlHosts: ["acme.example"] }, "audio/mpeg"],
    ["a type ending in a line separator", { mimeTypes: ["audio/mpeg", "audio/x-other "], urlHosts: ["acme.example"] }, "audio/mpeg"],
    ["a type starting with a line feed", { mimeTypes: ["audio/mpeg", "\naudio/x-other"], urlHosts: ["acme.example"] }, "audio/mpeg"],
    ["a host ending in a line feed", { mimeTypes: ["audio/mpeg"], urlHosts: ["acme.example", "other.example\n"] }, "audio/mpeg"],
    ["a host ending in a carriage return and line feed", { mimeTypes: ["audio/mpeg"], urlHosts: ["acme.example", "other.example\r\n"] }, "audio/mpeg"],
    ["a host ending in a line separator", { mimeTypes: ["audio/mpeg"], urlHosts: ["acme.example", "other.example "] }, "audio/mpeg"],
    ["a host starting with a line feed", { mimeTypes: ["audio/mpeg"], urlHosts: ["acme.example", "\nother.example"] }, "audio/mpeg"],
  ])("an entry not of the contract's form (%s) refuses the whole statement: both roads are closed", async (_label, mediaInput, header) => {
    const wrongForm = makeStatingAdapter("acme-media", mediaInput);
    useOnly("acme-media", wrongForm);

    const fileFetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      streamingResponse([256], { "content-type": header }),
    );
    try {
      const res = await POST(mediaReq("acme-media", "https://example.com/clip"));
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: "MEDIA-MIME-UNSUPPORTED", allowlist: [] });
      expect(wrongForm.uploadFile).not.toHaveBeenCalled();
    } finally {
      fileFetch.mockRestore();
    }

    const urlFetch = spyFetchPage();
    try {
      const res = await POST(mediaReq("acme-media", "https://acme.example/watch?v=abc"));
      expect(urlFetch).toHaveBeenCalledTimes(1);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: "MEDIA-MIME-UNSUPPORTED", allowlist: [] });
      expect(wrongForm.generate).not.toHaveBeenCalled();
    } finally {
      urlFetch.mockRestore();
    }
  });

  it("the adapter's statement is read once per request, and both decisions take that one answer", async () => {
    let reads = 0;
    const statements = [
      { mimeTypes: ["audio/mpeg"], urlHosts: ["acme.example"] },
      // A second read would answer differently; it never happens.
      { mimeTypes: [], urlHosts: [] },
    ];
    const counted = makeStatingAdapter("acme-media", undefined);
    Object.defineProperty(counted, "mediaInput", {
      get: () => statements[Math.min(reads++, 1)],
      enumerable: true,
    });
    useOnly("acme-media", counted);

    const urlFetch = spyFetchPage();
    try {
      const res = await POST(mediaReq("acme-media", "https://acme.example/watch?v=abc"));
      expect(res.status).toBe(200);
      expect(urlFetch).not.toHaveBeenCalled();
      expect(counted.generate).toHaveBeenCalledTimes(1);
    } finally {
      urlFetch.mockRestore();
    }
    expect(reads).toBe(1);

    reads = 0;
    const fileFetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      streamingResponse([256], { "content-type": "audio/mpeg" }),
    );
    try {
      const res = await POST(mediaReq("acme-media", "https://example.com/clip.mp3"));
      expect(res.status).toBe(200);
      expect(counted.uploadFile).toHaveBeenCalledTimes(1);
    } finally {
      fileFetch.mockRestore();
    }
    expect(reads).toBe(1);
  });

  it("every media type core held before the adapters stated their own is of the contract's form", () => {
    // The types core held, verbatim and in order; the hosts it held are of the
    // shapes below (bare, www, short, sub-domain, hyphenated), made up here.
    const heldTypes = [
      "audio/wav", "audio/mp3", "audio/mpeg", "audio/aiff", "audio/aac", "audio/ogg", "audio/flac",
      "video/mp4", "video/mpeg", "video/mov", "video/avi", "video/x-flv", "video/mpg", "video/webm",
      "video/wmv", "video/3gpp",
    ];
    const hostShapes = [
      "media.example", "www.media.example", "md.example", "m.media.example", "music.media.example",
      "media-nocookie.example", "www.media-nocookie.example", "xn--mdia-bpa.example",
    ];
    expect(readMediaInputStatement({ mediaInput: { mimeTypes: heldTypes, urlHosts: hostShapes } })).toEqual({
      mimeTypes: new Set(heldTypes),
      urlHosts: new Set(hostShapes),
    });
  });

  it("valid types without hosts: the types are accepted, and a URL is fetched, not read natively", async () => {
    const typesOnly = makeStatingAdapter("acme-media", { mimeTypes: ["audio/mpeg"] });
    useOnly("acme-media", typesOnly);

    const fileFetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      streamingResponse([256], { "content-type": "audio/mpeg" }),
    );
    try {
      const res = await POST(mediaReq("acme-media", "https://example.com/clip.mp3"));
      expect(res.status).toBe(200);
      expect(typesOnly.uploadFile).toHaveBeenCalledTimes(1);
    } finally {
      fileFetch.mockRestore();
    }

    const urlFetch = spyFetchPage();
    try {
      const res = await POST(mediaReq("acme-media", "https://acme.example/watch?v=abc"));
      expect(urlFetch).toHaveBeenCalledTimes(1);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: "MEDIA-MIME-UNSUPPORTED", allowlist: ["audio/mpeg"] });
      expect(typesOnly.generate).not.toHaveBeenCalled();
    } finally {
      urlFetch.mockRestore();
    }
  });

  it.each([
    ["http://media.example.com/watch?v=abc", "BRIDGE-URL-SCHEME-NOT-ALLOWED"],
    ["https://localhost/watch?v=abc", "BRIDGE-URL-HOST-BLOCKED"],
    ["https://127.0.0.1/watch?v=abc", "BRIDGE-URL-HOST-BLOCKED"],
  ])("the URL hardening still refuses %s even when the adapter lists its host", async (url, code) => {
    const listing = makeStatingAdapter("acme-media", {
      mimeTypes: ["audio/mpeg"],
      urlHosts: ["media.example.com", "localhost", "127.0.0.1"],
    });
    useOnly("acme-media", listing);
    const fetchSpy = spyFetchPage();
    try {
      const res = await POST(mediaReq("acme-media", url));
      expect(res.status).toBe(400);
      expect(((await res.json()) as Record<string, unknown>).code).toBe(code);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(listing.generate).not.toHaveBeenCalled();
      expect(listing.uploadFile).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("an adapter that is not available when the media road resolves it is refused with 503 before the fetch", async () => {
    const acme = makeStatingAdapter("acme-media", { mimeTypes: ["audio/mpeg"] });
    mediaInputProviders.add("acme-media");
    // The dispatch's availability probe sees the adapter; the media road's own
    // resolution finds none.
    let resolutions = 0;
    resolveProviderAdapterMock.mockImplementation(
      async (p: LlmProviderId): Promise<unknown> =>
        p === "acme-media" ? (resolutions++ === 0 ? acme : null) : { provider: p },
    );
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      streamingResponse([256], { "content-type": "audio/mpeg" }),
    );
    try {
      const res = await POST(mediaReq("acme-media", "https://example.com/clip.mp3"));
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({
        error: "preferred_provider_unavailable",
        code: "PREFERRED-PROVIDER-UNAVAILABLE",
        requestedProvider: "acme-media",
      });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(acme.uploadFile).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

// cinatra#6800: a media step receives the skills a person set, by the text
// road's own rules, on both media calls.
describe("/api/llm-bridge media-input branch: the skills a person set", () => {
  const RUN = {
    id: "run-media-1",
    orgId: "org-1",
    runBy: "user-1",
    oboCeiling: [{ tier: "organization", id: "org-1" }],
    sourceType: null,
    templateId: "template-media",
    projectId: null,
    assignmentScopeSnapshot: { scopes: ["made-up-scope"] },
  };
  const ACTOR = { principalType: "HumanUser", principalId: "user-1", organizationId: "org-1" };
  const ASSIGNED = "@example-org/made-up-skill:assigned";
  const CHOSEN = "@example-org/made-up-skill:chosen";
  const AGENT = "media-transcript-agent";

  const ROADS = [
    { road: "URL the provider reads itself", url: "https://media.example.com/watch?v=abc", call: () => adapterMock.generate },
    { road: "uploaded file", url: "https://example.com/clip.mp3", call: () => adapterMock.generateFromMediaFile },
  ];

  let fetchSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      streamingResponse([64], { "content-type": "audio/mpeg" }),
    );
    skillReads.runByTokenHash.mockResolvedValue({ id: RUN.id, orgId: RUN.orgId, runBy: RUN.runBy });
    skillReads.runById.mockResolvedValue(RUN);
    skillReads.actor.mockResolvedValue(ACTOR);
    skillReads.chosen.mockReturnValue([]);
    // An assignment made on a scope: only a verified actor sees it.
    skillReads.assigned.mockImplementation(async (_agent, actor) => (actor ? [ASSIGNED] : []));
  });
  afterEach(() => {
    fetchSpy.mockRestore();
    skillReads.assigned.mockImplementation(async () => []);
    skillReads.chosen.mockReturnValue([]);
    skillReads.runByTokenHash.mockResolvedValue(null);
    skillReads.runById.mockResolvedValue(null);
    skillReads.catalog.mockResolvedValue({ skills: [] });
    delete process.env.CINATRA_INLINE_SKILL_BUDGET_BYTES;
  });

  function post(url: string, extra: Record<string, unknown> = {}, token: string | null = "raw-run-token") {
    const req = makeReq({
      user: "transcribe",
      cinatra_llm: { preferredProvider: "gemini", capabilityRequired: "media_input" },
      media: { url },
      agent_id: AGENT,
      ...extra,
    });
    if (token) req.headers.set("x-cinatra-run-token", token);
    return POST(req);
  }
  function systemOf(call: { mock: { calls: unknown[][] } }): string {
    expect(call.mock.calls).toHaveLength(1);
    return (call.mock.calls[0]![0] as { system: string }).system;
  }

  // red-first-expect: the run-skill module
  it.each(ROADS)("$road: an assigned skill reaches the model, resolved for the run's own actor and scopes", async ({ url, call }) => {
    const specifier = "@cinatra-ai/skills/run-skill";
    const runSkill = await import(/* @vite-ignore */ specifier).catch(() => null);
    expect(runSkill?.runSkillOrganization, "the run-skill module").toBeTypeOf("function");
    const seen: Array<string | null> = [];
    skillReads.installed.mockImplementationOnce(async id => {
      seen.push(runSkill?.runSkillOrganization() as string | null);
      return { id, body: `SKILL-TEXT(${id}@live)` };
    });
    const res = await post(url, { system: "CALLER-SYSTEM", skill_source_path: SKILL_FIXTURE_PATH });
    expect(seen).toEqual([RUN.orgId]);
    expect(res.status).toBe(200);
    const system = systemOf(call());
    expect(system).toContain(`SKILL-TEXT(${ASSIGNED}@live)`);
    // The agent's own skill and the step's own text stay.
    expect(system).toContain("SPEAKER_LABEL_FIXTURE");
    expect(system).toContain("CALLER-SYSTEM");
    expect(skillReads.assigned).toHaveBeenCalledWith(AGENT, { ...ACTOR, platformRole: "member" }, {
      snapshot: RUN.assignmentScopeSnapshot,
      durableOrgId: RUN.orgId,
    }, { failOnReadError: false });
    expect(skillLedger.exposure).toHaveBeenCalledWith({
      runId: RUN.id,
      exposures: [expect.objectContaining({ skillId: ASSIGNED, skillKind: "installed" })],
    });
  });

  it("media without agent_id keeps the run's chosen revision", async () => {
    skillReads.assigned.mockImplementation(async (id) => id === "@example/run-agent" ? [CHOSEN] : []);
    skillReads.chosen.mockReturnValue([
      { skillId: CHOSEN, skillRevisionId: "rev-7" },
      { skillId: OWN, skillRevisionId: "rev-denied" },
    ]);
    const res = await post(ROADS[0]!.url, { agent_id: undefined, skill_source_path: SKILL_FIXTURE_PATH });
    expect(res.status).toBe(200);
    const system = systemOf(adapterMock.generate);
    expect(system).toContain(`SKILL-TEXT(${CHOSEN}@rev-7)`);
    expect(system).not.toContain("rev-denied");
  });

  describe("text road: a step that names a child agent, or none", () => {
    const CHILD_ONLY = "@example/made-up-skill:child-only";
    async function delivered(agentId: string | undefined) {
      skillReads.assigned.mockImplementation(async (id) =>
        id === "@example/run-agent" ? [CHOSEN, ASSIGNED] : [CHILD_ONLY]);
      const req = makeReq({ user: "write", agent_id: agentId });
      req.headers.set("x-cinatra-run-token", "raw-run-token");
      expect((await POST(req)).status).toBe(200);
      const { injectedSkills } = runResolvedSkillAwareDeterministicLlmTaskMock.mock.calls.at(-1)![0] as {
        injectedSkills: Parameters<typeof injectedSkillMembers>[0];
      };
      return injectedSkillMembers(injectedSkills).map((m) => m.skillId);
    }
    const choose = () =>
      skillReads.chosen.mockReturnValue([
        { skillId: CHOSEN, skillRevisionId: "rev-7" },
        { skillId: CHILD_ONLY, skillRevisionId: "rev-8" },
      ]);

    it("a child agent's step with a choice gets the chosen skills the run's own agent permits", async () => {
      choose();
      expect(await delivered("child-agent")).toEqual([CHOSEN]);
    });

    // red-first-pin: a child agent's step without a choice keeps the child agent's assigned skills
    it("a child agent's step without a choice keeps the child agent's assigned skills", async () => {
      expect(await delivered("child-agent")).toEqual([CHILD_ONLY]);
    });

    it("a step that names no agent keeps the choice", async () => {
      choose();
      expect(await delivered(undefined)).toEqual([CHOSEN]);
    });
  });

  it.each(ROADS)("$road: a skill chosen at run start reaches the model at its pinned revision, in place of the assignment", async ({ url, call }) => {
    skillReads.assigned.mockResolvedValue([ASSIGNED, CHOSEN]);
    skillReads.chosen.mockReturnValue([{ skillId: CHOSEN, skillRevisionId: "rev-7" }]);
    const res = await post(url);
    expect(res.status).toBe(200);
    const system = systemOf(call());
    expect(system).toContain(`SKILL-TEXT(${CHOSEN}@rev-7)`);
    expect(system).not.toContain(ASSIGNED);
    expect(skillReads.chosen).toHaveBeenCalledWith(RUN.id);
    expect(skillReads.assigned.mock.calls.at(-1)?.at(3)).toEqual({
      failOnReadError: true, beforeRunLimit: true,
    });
  });

  it.each(ROADS)("$road: a chosen skill that may not leave the choice stops the step with 422", async ({ url, call }) => {
    skillReads.chosen.mockReturnValue([{ skillId: CHOSEN, skillRevisionId: "rev-7" }]);
    skillReads.keep.mockImplementationOnce(async (ids, _run, _agent, onStopped) => {
      onStopped?.(CHOSEN, "could not be confirmed");
      return [...ids, CHOSEN];
    });
    const res = await post(url);
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({
      code: "SKILL_NOT_DELIVERABLE",
      error: `The chosen skill ${CHOSEN} cannot be delivered to this run (reason: could not be confirmed).`,
    });
    expect(call()).not.toHaveBeenCalled();
  });

  it.each(ROADS)("$road: a call that proves no run gets neither", async ({ url, call }) => {
    skillReads.chosen.mockReturnValue([{ skillId: CHOSEN, skillRevisionId: "rev-7" }]);
    const res = await post(url, {}, null);
    expect(res.status).toBe(200);
    expect(systemOf(call())).not.toContain("SKILL-TEXT");
    expect(skillReads.chosen).not.toHaveBeenCalled();
    expect(skillReads.actor).not.toHaveBeenCalled();
    expect(skillLedger.exposure).not.toHaveBeenCalled();
  });

  it.each(ROADS)("$road: a call that claims a run it cannot prove is refused before the provider", async ({ url, call }) => {
    skillReads.runByTokenHash.mockResolvedValue(null);
    const res = await post(url, { agent_run_id: RUN.id });
    expect(res.status).toBe(403);
    expect(call()).not.toHaveBeenCalled();
    expect(skillReads.chosen).not.toHaveBeenCalled();
    expect(skillReads.assigned).not.toHaveBeenCalled();
  });

  it.each(ROADS)("$road: the cap of the text road applies and what it drops is recorded", async ({ url, call }) => {
    const many = Array.from({ length: INJECTED_SKILL_CAP + 2 }, (_, i) => `@example-org/made-up-skill:s${i}`);
    skillReads.assigned.mockResolvedValue(many);
    const res = await post(url);
    expect(res.status).toBe(200);
    expect(systemOf(call()).match(/SKILL-TEXT/g)).toHaveLength(INJECTED_SKILL_CAP);
    const recorded = skillLedger.drops.mock.calls[0]?.[0] as { runId: string; drops: unknown[] };
    expect(recorded.runId).toBe(RUN.id);
    expect(recorded.drops).toHaveLength(2);
  });

  it.each(ROADS)("$road: the agent's own skill is not delivered a second time when it is also assigned", async ({ url, call }) => {
    // The id the route gives a SKILL.md outside an extension tree: its folder.
    skillReads.assigned.mockResolvedValue(["fixtures:fixtures", ASSIGNED]);
    const res = await post(url, { skill_source_path: SKILL_FIXTURE_PATH });
    expect(res.status).toBe(200);
    const system = systemOf(call());
    expect(system).toContain("SPEAKER_LABEL_FIXTURE");
    expect(system).toContain(`SKILL-TEXT(${ASSIGNED}@live)`);
    expect(system).not.toContain("SKILL-TEXT(fixtures:fixtures");
  });

  const OWN = "fixtures:fixtures";
  // The own skill at an explicit path that the catalog knows under another id.
  const CATALOG_ID = "@example-org/made-up-skill:own";
  const catalogKnowsOwnSkill = () =>
    skillReads.catalog.mockResolvedValue({ skills: [{ id: CATALOG_ID, sourcePath: SKILL_FIXTURE_PATH }] });

  it.each(ROADS)("$road: the revision the run chose of the agent's own skill is what arrives, once", async ({ url, call }) => {
    skillReads.assigned.mockResolvedValue([OWN]);
    skillReads.chosen.mockReturnValue([{ skillId: OWN, skillRevisionId: "rev-3" }]);
    const res = await post(url, { skill_source_path: SKILL_FIXTURE_PATH });
    expect(res.status).toBe(200);
    const system = systemOf(call());
    expect(system.match(/SKILL-TEXT\(fixtures:fixtures@rev-3\)/g)).toHaveLength(1);
    expect(system).not.toContain("SPEAKER_LABEL_FIXTURE");
  });

  it.each(ROADS)("$road: a chosen revision of the own skill that cannot be read fails the step before the provider", async ({ url, call }) => {
    skillReads.assigned.mockResolvedValue([OWN]);
    skillReads.chosen.mockReturnValue([{ skillId: OWN, skillRevisionId: "rev-gone" }]);
    skillReads.revision.mockReturnValueOnce(null);
    const res = await post(url, { skill_source_path: SKILL_FIXTURE_PATH });
    expect(res.status).toBe(500);
    expect(call()).not.toHaveBeenCalled();
  });

  it.each(ROADS)("$road: an own skill the catalog knows under another id is not delivered twice", async ({ url, call }) => {
    catalogKnowsOwnSkill();
    skillReads.assigned.mockResolvedValue([CATALOG_ID, ASSIGNED]);
    const res = await post(url, { skill_source_path: SKILL_FIXTURE_PATH });
    expect(res.status).toBe(200);
    const system = systemOf(call());
    expect(system).toContain("SPEAKER_LABEL_FIXTURE");
    expect(system).toContain(`SKILL-TEXT(${ASSIGNED}@live)`);
    expect(system).not.toContain(CATALOG_ID);
  });

  it.each(ROADS)("$road: the spending names the first skill that was delivered, none when none was", async ({ url, call }) => {
    const big = "@example-org/made-up-skill:big";
    skillReads.assigned.mockResolvedValue([big, ASSIGNED]);
    skillReads.installed.mockImplementation(async (id) => ({
      id,
      body: id === big ? "x".repeat(5000) : `SKILL-TEXT(${id}@live)`,
    }));
    process.env.CINATRA_INLINE_SKILL_BUDGET_BYTES = "1000";
    expect((await post(url)).status).toBe(200);
    expect(systemOf(call())).toContain(`SKILL-TEXT(${ASSIGNED}@live)`);
    expect(skillLedger.drops).toHaveBeenCalledWith({
      runId: RUN.id,
      drops: [expect.objectContaining({ skillId: big, reason: "inline_budget_exhausted" })],
    });
    skillReads.assigned.mockResolvedValue([big]);
    expect((await post(url)).status).toBe(200);
    const labels = emitUsageEventMock.mock.calls.map((c) => (c[0] as { skillLabel: string | null }).skillLabel);
    expect(labels).toEqual([ASSIGNED, null]);
    skillReads.installed.mockImplementation(async (id) => ({ id, body: `SKILL-TEXT(${id}@live)` }));
  });

  // The two rules above hold on the text road too: one code serves both.
  async function textStep() {
    const req = makeReq({ user: "write", agent_id: AGENT, skill_source_path: SKILL_FIXTURE_PATH });
    req.headers.set("x-cinatra-run-token", "raw-run-token");
    expect((await POST(req)).status).toBe(200);
    const { injectedSkills } = runResolvedSkillAwareDeterministicLlmTaskMock.mock.calls[0]![0] as {
      injectedSkills: Parameters<typeof injectedSkillMembers>[0];
    };
    return {
      mounted: skillReads.mount.mock.calls[0]![0].mountedSkills[0]!,
      injected: injectedSkillMembers(injectedSkills).map((m) => m.skillId),
    };
  }

  it("text road: the own skill is mounted at the revision the run chose", async () => {
    skillReads.assigned.mockResolvedValue([OWN]);
    skillReads.chosen.mockReturnValue([{ skillId: OWN, skillRevisionId: "rev-3" }]);
    const { mounted, injected } = await textStep();
    expect(mounted).toMatchObject({ id: OWN, pinned: { body: `SKILL-TEXT(${OWN}@rev-3)` } });
    expect(injected).toEqual([]);
  });

  // cinatra#6966: a chosen skill comes with the files of the revision its SKILL.md is of.
  const GUIDE = "references/guide.md";
  const CHOSEN_OWN = "@example-org/made-up-skill:own-6966";
  /** The own skill's folder on disk, already at a later revision than the one the run may choose. */
  const LATER_SKILL_PATH = path.join(path.dirname(SKILL_FIXTURE_PATH), "later-revision", "SKILL.md");
  /** The run chose rev-3 of the own skill; the store keeps these files for it. */
  function chooseOwn(files: Array<{ path: string; bytes: Buffer }> | null) {
    skillReads.catalog.mockResolvedValue({ skills: [{ id: CHOSEN_OWN, sourcePath: LATER_SKILL_PATH }] });
    skillReads.assigned.mockResolvedValue([CHOSEN_OWN]);
    skillReads.chosen.mockReturnValue([{ skillId: CHOSEN_OWN, skillRevisionId: "rev-3" }]);
    skillReads.revision.mockReturnValueOnce({ content: `CHOSEN-ROUTER, read \`${GUIDE}\`` });
    skillReads.files.mockReturnValueOnce(files && { files });
  }
  const chosenGuide = () => [{ path: GUIDE, bytes: Buffer.from("FILE-TEXT-CHOSEN") }];

  it.each(ROADS)("$road: the own skill's reference file is the chosen revision's, not the one on disk", async ({ url, call }) => {
    chooseOwn(chosenGuide());
    const res = await post(url, { skill_source_path: LATER_SKILL_PATH });
    expect(res.status).toBe(200);
    const system = systemOf(call());
    expect(system).toContain("CHOSEN-ROUTER");
    expect(system).toContain("FILE-TEXT-CHOSEN");
    expect(system).not.toContain("FILE-TEXT-LATER");
    expect(skillReads.files).toHaveBeenCalledWith(CHOSEN_OWN, "rev-3");
  });

  it.each(ROADS)("$road: a chosen own skill whose stored files are missing stops the step and says so", async ({ url, call }) => {
    chooseOwn(null);
    const res = await post(url, { skill_source_path: LATER_SKILL_PATH });
    expect(res.status).toBe(500);
    expect(((await res.json()) as { detail: string }).detail).toContain("the store keeps no files for it");
    expect(call()).not.toHaveBeenCalled();
  });

  it.each(ROADS)("$road: an injected chosen skill's reference file is the chosen revision's", async ({ url, call }) => {
    skillReads.assigned.mockResolvedValue([CHOSEN]);
    skillReads.chosen.mockReturnValue([{ skillId: CHOSEN, skillRevisionId: "rev-7" }]);
    skillReads.revision.mockReturnValueOnce({ content: `CHOSEN-ROUTER, read \`${GUIDE}\`` });
    skillReads.files.mockReturnValueOnce({ files: chosenGuide() });
    expect((await post(url)).status).toBe(200);
    expect(systemOf(call())).toContain("FILE-TEXT-CHOSEN");
  });

  // red-first-pin: 'URL the provider reads itself': an own skill that was not chosen keeps the reference file on disk
  // red-first-pin: 'uploaded file': an own skill that was not chosen keeps the reference file on disk
  it.each(ROADS)("$road: an own skill that was not chosen keeps the reference file on disk", async ({ url, call }) => {
    const res = await post(url, { skill_source_path: LATER_SKILL_PATH });
    expect(res.status).toBe(200);
    expect(systemOf(call())).toContain("FILE-TEXT-LATER");
  });

  it("text road: the own skill is mounted with the chosen revision's files, and the model call gets the same read", async () => {
    skillReads.assigned.mockResolvedValue([OWN]);
    skillReads.chosen.mockReturnValue([{ skillId: OWN, skillRevisionId: "rev-3" }]);
    skillReads.files.mockReturnValueOnce({ files: chosenGuide() });
    const { mounted } = await textStep();
    expect(mounted.pinned?.files.get(GUIDE)?.toString("utf8")).toBe("FILE-TEXT-CHOSEN");
    expect(runResolvedSkillAwareDeterministicLlmTaskMock.mock.calls[0]![0]).toMatchObject({
      readSkillRevisionFiles: skillReads.files,
    });
  });

  it("text road: a chosen own skill whose stored files are missing stops the step and says so", async () => {
    skillReads.assigned.mockResolvedValue([OWN]);
    skillReads.chosen.mockReturnValue([{ skillId: OWN, skillRevisionId: "rev-3" }]);
    skillReads.files.mockReturnValueOnce(null);
    const req = makeReq({ user: "write", agent_id: AGENT, skill_source_path: SKILL_FIXTURE_PATH });
    req.headers.set("x-cinatra-run-token", "raw-run-token");
    const res = await POST(req);
    expect(res.status).toBe(500);
    expect(((await res.json()) as { detail: string }).detail).toContain("the store keeps no files for it");
    expect(runResolvedSkillAwareDeterministicLlmTaskMock).not.toHaveBeenCalled();
  });

  it("text road: an own skill the catalog knows under another id is mounted under that id and not injected again", async () => {
    catalogKnowsOwnSkill();
    skillReads.assigned.mockResolvedValue([CATALOG_ID, ASSIGNED]);
    const { mounted, injected } = await textStep();
    expect(mounted.id).toBe(CATALOG_ID);
    expect(injected).toEqual([ASSIGNED]);
  });
});

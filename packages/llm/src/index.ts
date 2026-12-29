import "server-only";

/**
 * @cinatra-ai/llm — Unified LLM orchestration layer.
 *
 * All LLM interactions in the application should go through this package.
 * Provider adapters translate the unified interface to each SDK's native format.
 */

// Types
export type {
  LlmProvider,
  LlmCapabilityRequirement,
  LlmTool,
  LlmToolReference,
  LlmToolReduction,
  LlmFunctionTool,
  LlmMcpServerTool,
  LlmWebSearchTool,
  LlmContainerSkillsTool,
  LlmToolParameterSchema,
  LlmMessage,
  LlmAttachmentRef,
  LlmAttachmentManifest,
  LlmToolCall,
  LlmToolResult,
  LlmUsageData,
  LlmResponse,
  SkillDeliveryMode,
  SkillExposureEntry,
  LlmStreamCallbacks,
  LlmCitation,
  LlmFileReference,
  UploadFileInput,
  LlmConnectionConfig,
  LlmConnectionStatus,
  LlmProviderAdapter,
  GenerateInput,
  StreamInput,
  FileInputGenerateInput,
  OrchestrateGenerateInput,
  OrchestrateStreamInput,
  OrchestrateFileInputGenerateInput,
  OrchestrateUploadFileInput,
  OrchestrateDeleteFileInput,
  // Batch API surface — v1 (OpenAI-canonical, shipped ABI)
  LlmBatchRequest,
  LlmBatchSubmitInput,
  LlmBatchSubmitResult,
  LlmBatchResult,
  LlmBatchStatus,
  LlmBatchOutputLine,
  // Batch API surface — v2 (provider-neutral, additive; cinatra#2396)
  LlmBatchV2Message,
  LlmBatchV2Request,
  LlmBatchV2SubmitInput,
  LlmBatchV2SubmitResult,
  LlmBatchV2Status,
  LlmBatchV2Counts,
  LlmBatchV2State,
  LlmBatchV2ErrorCode,
  LlmBatchV2Error,
  LlmBatchV2Outcome,
  LlmBatchV2Surface,
} from "./types";

// Attachment resolution (pure): the decision reads the rules a provider's
// adapter states; the file-name extension helpers infer an extension from a
// file's media type.
export {
  resolveAttachments,
  manifestToModelText,
  extensionForIngestibleMime,
  filenameExtensionMatchesMime,
} from "./attachments/resolve-attachments";
export type {
  ResolvedAttachmentPart,
  ResolvedAttachments,
  AttachmentResolverPorts,
} from "./attachments/resolve-attachments";

// External-MCP provider materializer (pure; llm-providers S2, #1713). Not
// wired into any adapter yet — the adapter-facing serialization lands in the
// post-#1707 adapter half. Exported here for the adapters + their tests.
export {
  materializeExternalMcpServers,
  normalizeMcpServerName,
  validateMcpServerUrl,
  resolveSingleAuthorization,
} from "./mcp-materializer";
export type {
  McpTransport,
  McpMaterializerInput,
  MaterializedMcpServer,
  McpMaterializerSkip,
  McpMaterializerResult,
} from "./mcp-materializer";

// Batch errors
export { BatchNotSupportedError, BatchResultsNotReadyError, BatchFailedError } from "./errors";

// Batch-v2 normalization primitives (cinatra#2396). Exported so a caller can
// fold outcomes into tallies and so the v1-canonical body builder is pinnable
// from a test without reaching into the module graph.
export {
  BATCH_V2_CUSTOM_ID_MAX_LENGTH,
  BATCH_V2_DEFAULT_MAX_TOKENS,
  V1_CANONICAL_BATCH_PROVIDER,
  normalizeBatchErrorCode,
  normalizeV1BatchStatus,
  toBatchV2Error,
  toV1CanonicalChatCompletionsBody,
  v1OutputLineToOutcome,
  v1ResultToState,
} from "./batch-v2";

// Cross-realm STRUCTURAL error discriminators (#1715 D1) — recognize a
// connector-inlined copy of these sentinels (different constructor identity)
// where `instanceof` fails. See errors.ts.
export {
  isAnthropicSkillDeliveryError,
  isBatchNotSupportedError,
  isBatchResultsNotReadyError,
  isBatchFailedError,
  isNativeMcpCapabilityRequiredError,
  isMcpApprovalUnsupportedError,
  ANTHROPIC_SKILL_DELIVERY_ERROR_CODES,
} from "./errors";

// Registry — resolve adapters from connection config
export {
  resolveProviderAdapter,
  resolveFirstAvailableAdapter,
  resolveDefaultAdapter,
  // S6 exact binding (cinatra#2093): the throwing variant + the shared
  // implicit-global order helper + the named unavailability error.
  resolveBoundDefaultAdapter,
  resolveImplicitGlobalProviderOrder,
  BoundDefaultProviderUnavailableError,
  resolveDefaultImageAdapter,
  // cinatra#3032 (plan (C) item 0.28): the same walk, NAMING the provider it
  // settled on, so a caller can record what made a picture and can state why
  // it could not make one.
  resolveDefaultImageProvider,
  hasConfiguredLlmRuntime,
  // cinatra#2094 F10: the provider-NAMING counterpart of the boolean above, for
  // guards that must reject before a stream exists (and therefore before
  // `BoundDefaultProviderUnavailableError` could be thrown).
  describeLlmRuntimeUnavailability,
  resolveChatExternalMcpTools,
} from "./registry";

// Connection config type. The adapter + its `getConfiguredOpenAIConnection`
// resolver relocated into the openai connector (cinatra#1715); this host-local
// structural type is the shared shape the host runtime API still threads
// (`DeterministicLlmExecutionInput.connection`). It is
// kept dependency-free and mirrors the connector's `OpenAILlmConnection`.
export type OpenAIConnectionConfig = {
  apiKey?: string;
  projectId?: string;
  organizationId?: string;
  defaultModel?: string;
  serviceTier?: string;
  loggingEnabled?: boolean;
  promptCachingEnabled?: boolean;
  lastValidatedAt?: string;
  availableModels?: string[];
};
// Exec-plane S2 (cinatra#1707): the restricted named skill-read surface OpenAI
// emits for skills-without-execution requests (singular-native-shell rule).
// Dependency-free leaf (NOT ./providers/openai — test mocks of the provider
// modules must not have to stub it).
export { SKILL_FILE_READ_TOOL_NAME } from "./tools/skill-read-tool";

// Skill tools. `createShellTool` (the connector-Docker executor) is RETIRED
// (exec-plane S2, cinatra#1707): skill execution runs on the execution plane.
// cinatra#2091 S4: `buildSkillTools` — the RAW shell-mount builder — is
// deliberately NOT re-exported from the package index any more. It is the
// delivery seam's own primitive (and rides to a relocated connector adapter
// through the core-owned `SkillDeliveryFloor`, never through this barrel), so
// removing it from the public surface makes the bypass the arch gate forbids
// unavailable rather than merely unused.
export {
  createLocalSkillShellTool,
  createMcpServerTool,
  createWebSearchTool,
  buildMcpTools,
  resolveSkillSummaries,
  resolveStagedSkillFiles,
  type PinnedSkillRevision,
  type SkillRevisionFilesReader,
} from "./tools/skills";

// SkillDeliveryAdapter centralizes provider-specific skill delivery.
export {
  selectSkillDeliveryAdapter,
  HostedShellSkillDelivery,
  AnthropicContainerSkillDelivery,
  type SkillDeliveryAdapter,
  type SkillDeliveryResult,
  type SkillSelectionMode,
} from "./tools/skill-delivery";
export {
  getAnthropicSkillSyncMap,
  setAnthropicSkillSyncMap,
  resetAnthropicSkillSyncMap,
  type AnthropicSkillSyncMap,
  type AnthropicSyncedSkillRef,
} from "./tools/anthropic-skill-sync-map";
export {
  isAnthropicSkillUploadAllowed,
  defaultAnthropicSkillUploadGate,
  type AnthropicSkillUploadGate,
  // Upload-on-install consent policy (cinatra#2092, epic #2086 S5) — the pure
  // fail-closed decision every install surface shares.
  ANTHROPIC_SKILL_UPLOAD_EGRESS_ADVISORY,
  closureConsentDigest,
  buildAnthropicUploadConsentPrompt,
  resolveAnthropicUploadConsentDecision,
  type ConsentClosureMember,
  type ConsentPrompt,
  type ConsentDecision,
  type ConsentDecisionReason,
  type AnthropicUploadConsentInput,
} from "./tools/anthropic-skill-upload-gate";
export {
  AnthropicSkillDeliveryError,
  AnthropicSkillNotSyncedError,
  AnthropicSkillCapError,
  AnthropicFunctionToolSkillError,
  AnthropicSkillPreflightError,
} from "./errors";
export {
  computeSkillContentHash,
  normalizeBundledRelPath,
  ANTHROPIC_SKILL_MAX_UPLOAD_BYTES,
  buildCanonicalSkillZip,
  checkSkillBoundary,
  deriveAnthropicDisplayTitle,
  deriveSkillRootDir,
  type SkillBundledFile,
  type CanonicalSkillZip,
  type SkillZipFile,
  type SkillBoundaryCheck,
} from "./tools/anthropic-skill-content-hash";
export {
  FetchAnthropicCustomSkillsClient,
  ANTHROPIC_SKILLS_BETAS,
  isDisplayTitleConflict,
  type AnthropicCustomSkillsClient,
  type AnthropicSkillUpload,
  type CreateSkillResult,
  type CreateSkillVersionResult,
  FetchAnthropicCustomSkillsGcClient,
} from "./tools/anthropic-custom-skills-client";
export {
  AnthropicSkillGcEngine,
  type AnthropicSkillGcStatePort,
  type AnthropicSkillGcClientPort,
  type GcSyncRow,
  type GcResult,
  type GcReclaimed,
  type GcSkipped,
  type GcSkipReason,
} from "./tools/anthropic-skill-gc-engine";
export {
  AnthropicSkillSyncEngine,
  AnthropicSkillSyncFailedError,
  AnthropicSkillExpectedSetError,
  preflightAnthropicSkillSyncSizes,
  preflightSkillRequestSet,
  ANTHROPIC_SKILL_MAX_BYTES,
  type SyncCandidateSkill,
  type SyncRow,
  type SyncResult,
  type SyncOutcome,
  type ExpectedSetVerification,
  type AnthropicSkillSyncStatePort,
} from "./tools/anthropic-skill-sync-engine";
export {
  TableBackedAnthropicSkillSyncMap,
  type AnthropicSyncMapStatePort,
  type AnthropicSkillUsePermissionPort,
  type AnthropicSkillLeasePort,
} from "./tools/anthropic-skill-sync-map-table";

// Telemetry helpers. The anthropic in-core log writer + its dependency-free
// leaves (log directory, logging-state cache) relocated into the anthropic
// connector (cinatra#1715); the host now writes anthropic logs through the
// connector's `llm-provider-surface` `writeLogFile` (see telemetry.ts). Only
// the provider-transparent `writeLlmLogFile` router stays host-owned.
export { writeLlmLogFile } from "./telemetry";

// LLM MCP access helpers
export {
  getLlmMcpCredentials,
  hasLlmMcpAccess,
  getLlmMcpAccessStatus,
  getPublicMcpServerUrl,
  buildLlmMcpServerTool,
  buildLlmMcpServerToolForChat,
  buildLlmMcpServerToolForAgentRun,
  buildLlmMcpServerToolForWidget,
  checkPublicMcpReachability,
  // State-derived self-MCP catalog for the chat surface (cinatra#2771).
  resolveChatMcpAllowedTools,
  // Canonical cacheable-prefix projection (cinatra#2771).
  projectCacheablePrefix,
  serializeCacheablePrefixProjection,
} from "./mcp-access";
export type {
  DelegatedChatToolClass,
  ServableChatPrimitive,
  ChatMcpCatalogState,
  CacheablePrefixProjection,
  ChatMcpActor,
  ChatMcpActorTokenIssuer,
  AgentRunMcpActor,
  AgentRunMcpActorTokenIssuer,
  WidgetMcpActor,
  WidgetMcpActorTokenIssuer,
  PublicMcpReachability,
  PublicMcpUnreachableKind,
} from "./mcp-access";

// Provider-neutral structured-JSON extraction (relocated from the openai
// connector — cinatra#151 Stage 2; identical signature and behavior).
export { parseStructuredJson } from "./structured-json";
// Per-provider structured-output schema policy (cinatra#2339) — the request-side
// half of the same leaf. Exported so the contract tests, and any future caller
// that must reason about what a provider will accept, read the SAME facts the
// dispatch seam applies.
export {
  ANTHROPIC_SUPPORTED_STRING_FORMATS,
  ANTHROPIC_UNSUPPORTED_SCHEMA_KEYWORDS,
  sanitizeOutputSchemaForProvider,
} from "./structured-json";
// Core-owned INLINE skill delivery (cinatra#2091 S4). Exported so the assistant
// runtime — which assembles its own request rather than going through the
// deterministic entry points — can short-circuit an inline-mechanism provider
// through the SAME core expansion the entry points use.
export { deliverInjectedSkillsInline, readPinnedSkillRevision, readSkillReferenceFile } from "./tools/skills";
export type { InlineSkillDeliveryResult } from "./tools/skills";
// The typed skill-injection contract (cinatra#2091, epic #2086 S4). Re-exported
// so an orchestration caller has ONE import site; the canonical home stays
// `@cinatra-ai/skills/injection` (a pure leaf).
export {
  resolveInjectedSkillSet,
  injectedSkillMembers as injectedSkillSetMembers,
  injectedCatalogSkillIds as injectedSkillSetCatalogIds,
  injectedSkillDrops as injectedSkillSetDrops,
  INJECTED_SKILL_CAP,
  SkillInjectionAuthorizationError,
  UnattributedSkillContentError,
  type ResolvedInjectedSkillSet,
  type InjectionIntent,
  type InjectionResolverPorts,
  type InjectedSkillDrop,
} from "@cinatra-ai/skills/injection";

// Legacy compatibility — skill artifact loader (used by campaign-email-outreach)
// `packages/llm/src/skills.ts` — the pre-contract skill-ARTIFACT loader and its
// markdown renderers — is DELETED (cinatra#2091 S4). It was the last vestige of
// the `{ skillIds, customSkillContent }` shape this slice removes: a loader that
// took an arbitrary id list plus an unattributed content blob and rendered them
// into a prompt. It had no consumer anywhere in the repo, and the typed
// injection contract is what replaces it.

// AsyncLocalStorage carrier for the triggering ActorContext.
// All four orchestration entry points wrap their bodies in withActorContext
// when input.actorContext is provided.
export {
  actorContextStorage,
  withActorContext,
  getActorContext,
  getActorContextOrThrow,
} from "./actor-context";

// Execution plane (exec-plane S1, cinatra#1706): the sandbox_execute tool
// contract, trusted session minting + sealing, and the single injection site.
export {
  EXECUTION_SURFACES,
  mintExecutionSession,
  sealExecutionSession,
  openSealedSession,
  UnidentifiableExecutionCallerError,
  ExecutionBrokerSecretMissingError,
  DEFAULT_CARRIER_TTL_MS,
  isExecutionPlaneRolloutEnabled,
  shouldSuppressExecutionForTask,
  ensureToolAwareStepBudget,
  composeExecutionCue,
  SANDBOX_EXECUTE_TOOL_NAME,
  isSandboxExecutionTool,
  hasSandboxExecutionTool,
  buildSandboxExecutionTool,
  stripSandboxExecutionTools,
  injectExecutionCapability,
} from "./execution-plane";
export type {
  ExecutionSurface,
  ExecutionSession,
  MintExecutionSessionInput,
  OpenSealedSessionResult,
  ExecutionAvailability,
  ExecutionCapabilityError,
  ExecutionInjectionResult,
  ExecutionInjectionParams,
} from "./execution-plane";
// Execution plane S2 (cinatra#1707): the executor-binding + staged-skill
// contract consumed by @cinatra-ai/execution-plane and the app wiring layer.
export type {
  SandboxExecutor,
  SandboxExecuteAction,
  SandboxExecuteOutput,
  SandboxStagedSkill,
  SandboxStagedSkillFile,
  SealedExecutionSessionCarrier,
  LlmSandboxExecutionTool,
  // Execution plane S3 (cinatra#1708): the resolved L1 declared-environment
  // mount projection the app wiring layer resolves and threads through.
  SandboxEnvironmentMount,
} from "./types";

// ---------------------------------------------------------------------------
// Backward-compatible wrapper functions
// ---------------------------------------------------------------------------

import type { ExtensionToolboxBuildContext } from "@cinatra-ai/sdk-extensions";
import type { LlmProvider, LlmCapabilityRequirement, LlmProviderAdapter, LlmFileReference, GenerateInput, LlmTool, LlmUsageData, LlmResponse, LlmMcpServerTool, OrchestrateGenerateInput, OrchestrateStreamInput, OrchestrateUploadFileInput, OrchestrateFileInputGenerateInput, LlmAttachmentRef, SandboxExecutor, SandboxEnvironmentMount } from "./types";
// `OpenAIConnectionConfig` is defined+exported above (host-local structural type;
// the openai provider that once owned it relocated into its connector, #1715).
// Shared orchestration-entry attachment step plus the app-injected
// resolver-ports type used by the entry input types.
import {
  resolveEntryAttachments,
  resolveStreamMessageAttachments,
} from "./attachments/entry-resolve";
import type { AttachmentResolverPorts } from "./attachments/resolve-attachments";
import { sanitizeOutputSchemaForProvider } from "./structured-json";
import {
  resolveProviderAdapter,
  resolveFirstAvailableAdapter,
  resolveDefaultAdapter,
  resolveImplicitGlobalProviderOrder,
  resolveMcpToolsForDeclaredIds,
} from "./registry";
import {
  deliverInjectedSkillsInline,
  inlineSkillReaderShells,
  withPinnedSkillRevisions,
  type SkillRevisionFilesReader,
} from "./tools/skills";
import { selectSkillDeliveryAdapter } from "./tools/skill-delivery";
import type { SkillSelectionMode } from "./tools/skill-delivery";
// The typed injection contract (cinatra#2091, epic #2086 S4). Pure leaf — no
// server-only, no fs, no DB — so importing it here adds no module graph.
import {
  assertAttributedInjectedSkillSet,
  describeInjectedSelection,
  injectedCatalogSkillIds,
  injectedCatalogSkillRevisions,
  injectedIntentLabel,
  injectedPersonalDelta,
  injectedSkillDrops,
  injectedSkillMembers,
  isEmptyInjectedSkillSet,
  isInlineSkillMechanism,
  resolveInlineSkillBudgetBytes,
  resolveSkillDeliveryMechanism,
} from "@cinatra-ai/skills/injection";
import type {
  InjectedSkillDrop,
  ResolvedInjectedSkillSet,
} from "@cinatra-ai/skills/injection";
import {
  injectExecutionCapability,
  stripSandboxExecutionTools,
  ensureToolAwareStepBudget,
} from "./execution-plane";
import type {
  ExecutionSession,
  ExecutionAvailability,
} from "./execution-plane";
// cinatra#2578 — the usage ledger's choke point. Emission itself lives in
// `./usage-metering` and is applied to every adapter at the mint point
// (`resolveProviderAdapter`); the entry points below no longer emit by hand,
// they only publish the attribution the transport seam cannot see.
import {
  emitLlmUsage,
  getUsageAttribution,
  withUsageAttribution,
} from "./usage-metering";
export {
  withUsageAttribution,
  isMeteredAdapter,
  meterLlmProviderAdapter,
} from "./usage-metering";
export type { UsageAttribution } from "./usage-metering";
import type { ActorContext } from "@/lib/authz/actor-context";
import type { ConnectionCall } from "@/lib/connection-use-gate";
import { declaredSkillDeliveryTransport } from "@/lib/llm-provider-surfaces";
import { withActorContext, getActorContext } from "./actor-context";
import {
  assertScriptedProviderNotProduction,
  isScriptedLlmRuntime,
  isScriptedTestProviderEnabled,
  resolveScriptedLlmRuntime,
  runScriptedBridgeCompletion,
  runScriptedStream,
} from "./scripted-test-provider";
import type { ScriptedLlmRuntime } from "./scripted-test-provider";
export {
  resolveScriptedLlmRuntime,
  runScriptedBridgeCompletion,
  isScriptedLlmRuntime,
  SCRIPTED_TEST_MODEL,
  type ScriptedLlmRuntime,
  resolveScriptedImageProvider,
  type ScriptedImageProvider,
} from "./scripted-test-provider";

// Fail-closed gate for LLM entry points.
// If no surrounding ALS frame exists AND the caller did not provide
// input.actorContext, throw ACTOR_CONTEXT_MISSING (unless explicitly
// disabled via CINATRA_REQUIRE_ACTOR_CONTEXT="false" for transitional
// non-prod environments). Production NEVER bypasses this gate.
function requireActorFrame<T>(
  entryPointName: string,
  ctx: ActorContext | undefined,
  run: () => T | Promise<T>,
): T | Promise<T> {
  if (getActorContext()) {
    return run();
  }
  if (ctx) {
    return withActorContext(ctx, run);
  }
  const requireFlag = process.env.CINATRA_REQUIRE_ACTOR_CONTEXT;
  const isProd = process.env.NODE_ENV === "production";
  const throwMissing = (): never => {
    const err = new Error(
      `${entryPointName} requires actorContext (no ALS frame established)`,
    );
    (err as Error & { code: string }).code = "ACTOR_CONTEXT_MISSING";
    throw err;
  };
  if (isProd) throwMissing();
  if (requireFlag === "false") return run();
  return throwMissing();
}

// ---------------------------------------------------------------------------
// Usage emission helpers
// ---------------------------------------------------------------------------

// The emitter itself now lives in `./usage-metering` (imported above) and is
// applied to EVERY adapter at the mint point. The entry points in this file
// therefore no longer emit next to their adapter calls — that convention is
// exactly what let Batch, the admin test-key probe and most chat steps escape
// the ledger (cinatra#2578).

/**
 * The provider the platform resolved for a request, plus the MODEL that
 * provider's adapter would actually use by default.
 *
 * `model` (cinatra#2396) closes a real gap: a caller that has to freeze a run
 * context — `{provider, model, evaluatorVersion}` — could learn the provider
 * here but had NO seam for the model, because `defaultModel` lives on the
 * resolved adapter and the adapter is not returned. It is read straight off
 * `LlmProviderAdapter.defaultModel` (the connector's configured default, not a
 * core guess), so it is the model a subsequent call with no explicit `model`
 * really lands on.
 *
 * It is a REQUIRED field on every variant, which makes this a deliberate source
 * migration for in-repo constructors of the union — not an adapter-ABI change:
 * no connector implements or consumes this type.
 */
//
// cinatra#5110 — no variant carries a connection any more. The openai variant
// used to carry the connector's connection snapshot, but no executor read it
// (each resolves its adapter again via `getAdapter`), so core no longer loads
// a connector module by name to produce it.
export type ResolvedLlmRuntime =
  | { provider: LlmProvider; model: string }
  // cinatra#2910 — the DETERMINISTIC TEST runtime. It is not a provider and
  // carries no connection: it is the value `resolveConfiguredLlmRuntime`
  // returns when the scripted test provider is enabled and nothing real
  // resolved, and the two resolved-task entry points below execute it without
  // touching an adapter. It is constructible ONLY through
  // `resolveScriptedLlmRuntime`, which asserts an explicit development runtime
  // first, and the entry points assert again before producing any output — so
  // no production build can resolve OR execute it. A consumer that reads
  // `.provider` must handle it; the `isScriptedLlmRuntime` guard narrows it.
  | ScriptedLlmRuntime;

export type DeterministicLlmExecutionInput = StepToolPolicyInput & {
  provider: LlmProvider;
  system: string;
  user: string;
  connection?: OpenAIConnectionConfig | null;
  model?: string;
  maxSteps?: number;
  maxOutputTokens?: number;
  outputSchema?: Record<string, unknown>;
  signal?: AbortSignal;
  logLabel?: string;
  reasoningEffort?: "low" | "medium" | "high";
  /**
   * Optional list of toolbox ids the calling agent declared from compiled
   * CompiledAgentOas.toolboxes. Threaded through to the adapter's
   * GenerateInput.declaredToolboxIds so both direct adapter calls and the
   * runSkillAwareDeterministicLlmTask path honor per-agent toolbox filtering.
   */
  declaredToolboxIds?: string[];
  /**
   * llm-providers S1 (#1712): the capability the dispatching agent pinned via
   * `metadata.cinatra.llm.capabilityRequired`. Threaded to the adapter's
   * `GenerateInput.capabilityRequired`. Absent ⇒ no capability gate. Today only
   * `"native_mcp"` is adapter-consumed (Anthropic native-fallback fail-closed).
   */
  capabilityRequired?: LlmCapabilityRequirement;
  /**
   * When provided AND no outer ALS frame is active, the entry point wraps its
   * body in withActorContext so downstream consumers (MCP handlers,
   * BullMQ-rehydrated workers, A2A callbacks) can read the originating actor
   * without explicit threading.
   */
  actorContext?: ActorContext;
  /**
   * Optional artifact attachments for THIS deterministic generation. Resolved
   * by the entry point (ingestible → provider-native part; non-ingestible →
   * manifest prepended to system). Omitted ⇒ byte-for-byte text-only behavior.
   */
  attachments?: LlmAttachmentRef[];
  /**
   * App-injected resolver ports (cache + provider upload), supplied by the
   * caller so llm never imports @/lib. Omitted ⇒ attachments
   * (if any) are NOT resolved (byte-identical text-only behavior).
   */
  attachmentResolverPorts?: AttachmentResolverPorts;
  /**
   * Execution plane (exec-plane S1, cinatra#1706). A pre-minted execution
   * session bound to `{orgId,userId,surface,runId?}`, supplied by the trusted
   * surface-layer issuer (agent execution / llm-bridge AFTER run-token
   * verification). Omitted ⇒ no attributable caller ⇒ the capability is
   * withheld (fail-closed). Only consulted when the rollout flag is on; live
   * behavior is byte-identical while the flag is off (default).
   */
  executionSession?: ExecutionSession;
  /**
   * Execution plane: the D4 per-org / per-agent availability posture. Defaults
   * to `"enabled"`; `"disabled"` (opt-out) yields a distinguishable
   * `capability_unavailable` and the model stays usable.
   */
  executionAvailability?: ExecutionAvailability;
  /**
   * Execution plane (exec-plane S2, cinatra#1707): the broker-backed executor
   * binding supplied by the app wiring layer. Absent ⇒ the capability is
   * withheld (`capability_unavailable`, fail-closed) even when the rollout
   * flag is on — a tool schema is never delivered without a live executor.
   */
  executionExecutor?: SandboxExecutor;
  /**
   * Execution plane (exec-plane S3, cinatra#1708): the run's resolved L1
   * declared-environment mount, supplied by the app wiring layer. Threaded to
   * the broker so the job mounts the declared layer. Absent ⇒ the L0 base
   * (byte-identical S1/S2 dispatch).
   */
  executionEnvironment?: SandboxEnvironmentMount;
  /**
   * Host-built, identity-free toolbox build context (cinatra#2019 S4),
   * threaded to `injectMcpTools` → first-party toolbox
   * `buildTools(provider, context)`. Carries WHERE the injection is being
   * assembled (`surface`) and, on run surfaces, WHICH connector instance the
   * run is pinned to (`connectorInstancePin` — host-derived run data only,
   * never request payload). Identity NEVER rides here — per-instance
   * authority derives host-side from the ambient trusted actor stores.
   * Absent ⇒ the deterministic entry points supply
   * `{ surface: "agent_run" }` at their own `injectMcpTools` call sites
   * (every entry point of this package is agent-plane orchestration;
   * chat/widget turns resolve their external tools via
   * `resolveChatExternalMcpTools` in the host runtime instead).
   */
  toolboxBuildContext?: ExtensionToolboxBuildContext;
  /**
   * For whom a registered outside server that the agent names is used
   * (cinatra#7169): the person, the organization and the run, as the host read
   * them. Given by a caller whose actor frame does not name them. Absent ⇒ the
   * person and the organization of the actor frame.
   */
  connectionCall?: ConnectionCall;
};

export type SkillAwareDeterministicLlmExecutionInput = DeterministicLlmExecutionInput & {
  /**
   * cinatra#6978: the model a run keeps for the provider of the adapter that
   * makes this call, given only for a call that names no model. `read` decides
   * nothing; `keep` is asked directly before that adapter is called, so a call
   * that is refused first keeps nothing.
   */
  runModel?: {
    read(provider: LlmProvider): Promise<string | undefined>;
    keep(provider: LlmProvider, currentDefault: string): Promise<string | undefined>;
  };
  /**
   * The AUTHORITATIVE injected-skill set for this request (cinatra#2091, epic
   * #2086 S4). This replaces the former `skillIds: string[]` /
   * `customSkillContent` / `customSkillId` triple platform-wide.
   *
   * It is an OPAQUE BRANDED value constructible only by
   * `resolveInjectedSkillSet` (`@cinatra-ai/skills/injection`), so no caller can
   * name skills directly and no unattributed content can reach a provider: every
   * member carries a catalog skill id and a delivery mode, the personal delta is
   * a first-class member, and the hard cap of 8 TOTAL (delta included) has
   * already been applied by the resolver.
   *
   * REQUIRED — an intentionally skill-free call belongs on
   * `runDeterministicLlmTask` (the non-skill-aware API), not on an empty array
   * here.
   */
  injectedSkills: ResolvedInjectedSkillSet;
  /**
   * Reads the files core stored with one revision of a skill (cinatra#6966). A
   * caller whose set can carry a pinned revision passes it: a pinned skill is
   * delivered with that revision's files, and the step fails without a reader.
   */
  readSkillRevisionFiles?: SkillRevisionFilesReader;
  /**
   * Skill-selection policy mode forwarded to the provider's delivery adapter,
   * whose per-provider cap is now a DEFENCE-IN-DEPTH invariant only (the
   * authoritative cap lives in the injection contract and has already run).
   * Absent ⇒ `"creation"` semantics at the adapter.
   */
  skillSelectionMode?: SkillSelectionMode;
  /**
   * Structured injection DROPS (cap truncation + inline-budget overflow), handed
   * back to the caller so it can feed the exposure/efficacy ledger. A core-owned
   * callback on the ENTRY input deliberately, so no new skill-delivery payload
   * field has to cross the provider-adapter v1 ABI. Called at most once, only
   * when something was dropped.
   */
  onInjectionDrops?: (drops: readonly InjectedSkillDrop[]) => void;
  useLiveTooling?: boolean;
  extraRequestBody?: Record<string, unknown>;
  /** Additional tools to pass alongside skill tools (e.g. createWebSearchTool()). */
  extraTools?: LlmTool[];
  /**
   * When true, skip injecting globally registered external MCP servers (e.g. Apify).
   * Use this for internal execution contexts where only explicitly declared MCPs
   * (passed via extraTools) should be available.
   */
  skipExternalMcpRegistry?: boolean;
  /**
   * Telemetry only. When set, the emitted LlmUsageEvent carries
   * `requestedProvider` (what `metadata.cinatra.llm.preferredProvider` asked
   * for, NULL when no preference) and `effectiveProvider` (the provider that
   * actually dispatched). The metric-cost subscriber persists both to
   * `usage_events.requested_provider` and `usage_events.effective_provider` so
   * operators can measure provider-preference honor rate.
   *
   * These fields do NOT affect dispatch — `preferredProvider` (above) controls
   * that. The bridge route sets both telemetry fields from the dispatch
   * outcome.
   */
  telemetryRequestedProvider?: string | null;
  telemetryEffectiveProvider?: string | null;
  /**
   * Optional override for the cinatra-mcp self-MCP tool. When provided AND
   * non-null, the orchestration layer substitutes the override's return value
   * for the default `cinatra-mcp` resolution (which mints a machine
   * `client_credentials` Bearer with no user/org identity). Used by
   * `/api/llm-bridge` to mint a run-scoped delegated MCP token
   * (`cinatra.agent-run.mcp-obo`) carrying the dispatching user's identity +
   * the run's org id + the run id. Without the override, agent runs hit
   * `not_org_member` at the MCP boundary because the machine actor has no
   * userId/orgId.
   *
   * Override is consulted only for the `cinatra-mcp` toolbox id. External
   * MCP toolboxes resolve through the normal registry path. A present
   * override owns the machine-token fallback too (#1195: the bridge mints
   * it itself to key the durable run-context binding to the exact bearer);
   * its null result is authoritative — no second mint in this layer.
   */
  cinatraMcpToolOverride?: () => Promise<LlmMcpServerTool | null>;
};

export type ResolvedDeterministicLlmExecutionInput = Omit<DeterministicLlmExecutionInput, "provider" | "connection"> & {
  runtime: ResolvedLlmRuntime;
};

export type ResolvedSkillAwareDeterministicLlmExecutionInput = Omit<
  SkillAwareDeterministicLlmExecutionInput,
  "provider" | "connection"
> & {
  runtime: ResolvedLlmRuntime;
  /**
   * Preferred-provider precedence. When set, the orchestration helper looks up
   * the adapter for this provider via `resolveProviderAdapter` rather than
   * honoring the `runtime.provider` carried in from `resolveConfiguredLlmRuntime`.
   * If the requested adapter is unavailable (no API key, factory returns null),
   * a `PreferredProviderUnavailableError` is thrown — the bridge route catches
   * it and decides between soft fallback (no capability gate) or 503
   * (capability gate set).
   *
   * When undefined, the existing `runtime.provider` path runs unchanged
   * (byte-for-byte identical fallback behavior).
   */
  preferredProvider?: LlmProvider;
  /**
   * When set alongside `preferredProvider`, this model id is forwarded into
   * `adapter.generate({ model })`. The bridge route is responsible for
   * validating the model belongs to `ALLOWED_MODEL_IDS[preferredProvider]`
   * before calling the orchestration helper; orchestration does not duplicate
   * that check.
   */
  preferredModel?: string;
};

// ---------------------------------------------------------------------------
// Preferred provider unavailability signal
// ---------------------------------------------------------------------------

/**
 * Thrown by `runResolvedSkillAwareDeterministicLlmTask` when the caller-
 * supplied `preferredProvider` cannot be resolved (no API key, adapter
 * factory returns null). The bridge route catches this and decides between
 * soft fallback (no `capabilityRequired`) or HTTP 503 (capability gate set).
 *
 * `reason` distinguishes the failure path so callers can build precise
 * error responses. "adapter_not_resolvable" today maps 1:1 to
 * "missing_api_key" — `resolveProviderAdapter` returns null exactly when
 * `getConfigured*Connection` returns no `apiKey`. The two-value union is
 * future-proofing for adapter factories that may distinguish them.
 */
export class PreferredProviderUnavailableError extends Error {
  readonly requestedProvider: LlmProvider;
  readonly reason: "adapter_not_resolvable" | "missing_api_key";
  constructor(requestedProvider: LlmProvider, reason: "adapter_not_resolvable" | "missing_api_key") {
    super(
      `Preferred LLM provider "${requestedProvider}" is unavailable (${reason}).`,
    );
    this.name = "PreferredProviderUnavailableError";
    this.requestedProvider = requestedProvider;
    this.reason = reason;
  }
}

async function getAdapter(provider: LlmProvider): Promise<LlmProviderAdapter> {
  const adapter = await resolveProviderAdapter(provider);
  if (!adapter) {
    throw new Error(`No ${provider} connection configured.`);
  }
  return adapter;
}

// ---------------------------------------------------------------------------
// MCP injection — single site for all orchestration entry points
// ---------------------------------------------------------------------------

/**
 * @internal
 * Centralized MCP tool injection — single site for all 4 orchestration entry
 * points (`runDeterministicLlmTask`, `runSkillAwareDeterministicLlmTask`,
 * `generate`, `stream`). Keeps MCP injection centralized
 * instead of wrapping provider adapters in `registry.ts`.
 *
 * Behavior preserved exactly from the prior wrapper:
 *   1. Gemini provider → returns `params.tools` unchanged (no native MCP)
 *   2. `skipMcpInjection: true` → returns `params.tools` unchanged
 *      (stream-only opt-out retained for callers)
 *   3. `params.tools` already contains `type: "mcp"` → unchanged (dedup)
 *   4. `resolveMcpToolsForDeclaredIds` returns `[]` (e.g. `declaredToolboxIds: []`,
 *      or credentials/tunnel unavailable) → unchanged
 *   5. `preserveFunctionTools: true` → keep `type: "function"` tools alongside
 *      MCP (client-side actions path); otherwise strip them
 *   6. Otherwise → return `[...mcpTools, ...filteredTools]`
 *
 * Stream-only flags (`skipMcpInjection`, `preserveFunctionTools`) are
 * accepted but only `stream` populates them. Generate-arm callers
 * omit both. `skipExternalMcpRegistry` is populated only by
 * `runSkillAwareDeterministicLlmTask` (forwards from
 * `SkillAwareDeterministicLlmExecutionInput.skipExternalMcpRegistry`).
 *
 * Exported (not declared inside the file body) so unit tests can call it
 * directly without booting all 4 entry points.
 */
export async function injectMcpTools(params: {
  provider: LlmProvider;
  tools: LlmTool[] | undefined;
  declaredToolboxIds: string[] | undefined;
  skipMcpInjection?: boolean;
  preserveFunctionTools?: boolean;
  skipExternalMcpRegistry?: boolean;
  /**
   * Optional override for the cinatra-mcp self-MCP tool. When provided it
   * fully owns the resolution: a delegated-actor MCP tool (run-scoped
   * agent-run-OBO token) or the bridge-minted machine fallback whose exact
   * bearer keys the durable run-context binding (#1195). A null result is
   * authoritative (no cinatra self-MCP tool this step) — this layer never
   * re-mints. External MCP toolboxes resolve through the normal registry
   * path either way.
   */
  cinatraMcpToolOverride?: () => Promise<LlmMcpServerTool | null>;
  /**
   * Host-built toolbox build context (cinatra#2019 S4) — see
   * `DeterministicLlmExecutionInput.toolboxBuildContext`. PASS-THROUGH:
   * this exported helper never invents a context — an absent value stays
   * absent all the way to the toolbox boundary, where surface-gating
   * toolboxes emit nothing (the fail-closed rule for unwidened callers).
   * The four orchestration entry points (`runDeterministicLlmTask`,
   * `runSkillAwareDeterministicLlmTask`, `generate`, `stream`) each supply
   * `{ surface: "agent_run" }` themselves — they are agent-plane surfaces;
   * the chat/widget runtime assembles its external MCP tools via
   * `resolveChatExternalMcpTools` and reaches this site only with MCP tools
   * already present (dedup passthrough above).
   */
  toolboxBuildContext?: ExtensionToolboxBuildContext;
  /** See `DeterministicLlmExecutionInput.connectionCall`. */
  connectionCall?: ConnectionCall;
}): Promise<LlmTool[] | undefined> {
  // Gemini has no native MCP — pass through.
  if (params.provider === "gemini") return params.tools;
  // Explicit opt-out for the stream/client-action path.
  if (params.skipMcpInjection) return params.tools;
  // Already-present MCP tool dedup.
  if (
    params.tools?.some(
      (t) => "type" in t && (t as { type: string }).type === "mcp",
    )
  ) {
    return params.tools;
  }
  const mcpTools = await resolveMcpToolsForDeclaredIds({
    provider: params.provider as "openai" | "anthropic",
    declaredToolboxIds: params.declaredToolboxIds,
    skipExternalMcpRegistry: params.skipExternalMcpRegistry,
    cinatraMcpToolOverride: params.cinatraMcpToolOverride,
    context: params.toolboxBuildContext,
    connectionCall: params.connectionCall,
  });
  if (mcpTools.length === 0) return params.tools;
  // Stream-only function-tool stripping.
  // The native MCP server tools cover every function capability dynamically.
  // Strip ALL type:"function" tools so the model gets exactly one canonical
  // call path via the MCP servers. Non-function tools (mcp, shell, web_search)
  // survive because they carry their own provider-native semantics.
  // Exception: when preserveFunctionTools is true, function tools are
  // intentionally passed by the caller (client-side action tools path)
  // and must NOT be stripped.
  const baseTools = params.preserveFunctionTools
    ? (params.tools ?? [])
    : (params.tools ?? []).filter(
        (t) => "type" in t && (t as { type: string }).type !== "function",
      );
  return [...mcpTools, ...baseTools];
}

/**
 * @internal
 * Run the single execution-capability injection site for an orchestration entry
 * point — the sibling of `injectMcpTools`, run alongside it and independent of
 * it (the sandbox tool is not `type:"function"`, so the MCP function-tool strip
 * leaves it alone; it is not `type:"mcp"`, so it is never an MCP dedup hit).
 *
 * S2 SCOPE (cinatra#1707) — the injected result IS delivered: the adapters
 * translate the `sandbox_execution` tool per provider (OpenAI native
 * `type:"shell"` with function-tool fallback under the singular-native-shell
 * rule; Anthropic/Gemini named function tool) and dispatch model calls back to
 * `tool.execute`. Tool + cue + step budget are delivered together — the
 * injection PRIMITIVE (`injectExecutionCapability`) composes them as one
 * inseparable unit, so they cannot diverge. The sealed session carrier lives
 * only in the tool's execute closure (S2 contract change), so it never crosses
 * the provider boundary even though the tool object now does.
 *
 * SECURITY — on every NON-injected status (passthrough incl. the flag-off
 * default, and unavailable) the returned `tools` are still stripped of every
 * `sandbox_execution` member: only THIS injection site may deliver the
 * capability, so a smuggled or stale sandbox tool never reaches a provider.
 * For every existing caller (none construct a `sandbox_execution` tool) the
 * strip is a structural no-op, so the provider payload is unchanged while the
 * rollout flag is off.
 *
 * `unavailable` (`no_session` / `capability_unavailable`) is logged as a
 * structured, non-fatal warning — the model stays usable.
 */
function applyExecutionInjection(params: {
  entryPoint: string;
  tools: LlmTool[] | undefined;
  session: ExecutionSession | undefined;
  availability: ExecutionAvailability | undefined;
  executor: SandboxExecutor | undefined;
  environment: SandboxEnvironmentMount | undefined;
  streaming: boolean;
  requestedMaxSteps: number | undefined;
  outputSchema: unknown;
  stepToolPolicy: StepToolOfferPolicy | undefined;
}): {
  injected: boolean;
  tools: LlmTool[] | undefined;
  systemCue: string;
  maxSteps: number | undefined;
} {
  const result = injectExecutionCapability({
    tools: params.tools,
    session: params.session,
    // cinatra#6457: a step whose tool list leaves the sandbox out is not told that it has one.
    availability: stepOffersBuiltinTool(params.stepToolPolicy, "sandbox_execution") ? params.availability : "disabled",
    executor: params.executor,
    ...(params.environment ? { environment: params.environment } : {}),
    task: {
      outputSchema: params.outputSchema,
      maxSteps: params.requestedMaxSteps,
    },
  });
  if (result.status === "injected") {
    // Deliver tool + cue + budget together. Streaming loops are already
    // tool-aware multi-step; non-streaming calls get the ≥1-post-tool-step
    // guarantee (never lowering a larger requested budget).
    return {
      injected: true,
      tools: result.tools,
      systemCue: result.systemCue,
      maxSteps: params.streaming
        ? params.requestedMaxSteps
        : ensureToolAwareStepBudget(params.requestedMaxSteps),
    };
  }
  if (result.status === "unavailable") {
    // Structured, non-fatal: distinguishable kind (`no_session` vs
    // `capability_unavailable`) preserved in the log for operability. The model
    // keeps its (stripped) tools and runs without the sandbox capability.
    console.warn(
      `[execution-plane] ${params.entryPoint}: capability ${result.error.kind} — ` +
        "model continues without sandbox_execute",
    );
  }
  // Non-injected (passthrough / unavailable): provider-boundary strip — only
  // the injection site may deliver the capability (see the SECURITY note).
  return {
    injected: false,
    tools: stripSandboxExecutionTools(params.tools),
    systemCue: "",
    maxSteps: params.requestedMaxSteps,
  };
}

export async function runDeterministicLlmTask(input: DeterministicLlmExecutionInput) {
  return requireActorFrame("runDeterministicLlmTask", input.actorContext, () =>
    runDeterministicLlmTaskImpl(input),
  );
}

async function runDeterministicLlmTaskImpl(input: DeterministicLlmExecutionInput) {
  const adapter = await getAdapter(input.provider);
  // Explicit MCP injection. Behavior preserved: when input.declaredToolboxIds
  // is undefined, the always-inject set is applied; Gemini short-circuits to
  // undefined inside injectMcpTools.
  const tools = await injectMcpTools({
    provider: input.provider,
    tools: undefined,
    declaredToolboxIds: input.declaredToolboxIds,
    // Agent-plane entry point: default the build context HERE (not inside
    // the exported injectMcpTools) so direct helper callers keep the
    // absent-context fail-closed semantics (cinatra#2019 S4).
    toolboxBuildContext: input.toolboxBuildContext ?? { surface: "agent_run" },
    connectionCall: input.connectionCall,
  });
  // Execution-capability injection — exactly once, alongside (independent of)
  // MCP injection. Passthrough + byte-identical while the rollout flag is off.
  const exec = applyExecutionInjection({
    entryPoint: "runDeterministicLlmTask",
    tools,
    session: input.executionSession,
    availability: input.executionAvailability,
    executor: input.executionExecutor,
    environment: input.executionEnvironment,
    streaming: false,
    requestedMaxSteps: input.maxSteps,
    outputSchema: input.outputSchema,
    stepToolPolicy: resolveStepToolPolicy(input.stepToolPolicy),
  });
  // Resolve attachments AFTER MCP injection, BEFORE the adapter call. No-op +
  // byte-identical when no attachments / no ports.
  const resolved = await resolveEntryAttachments({
    attachments: input.attachments,
    ports: input.attachmentResolverPorts,
    provider: input.provider,
    model: input.model ?? adapter.defaultModel,
    system: input.system,
    declaredAttachmentInput: adapter.attachmentInput,
  });
  // Byte-identical when no cue (passthrough): preserve resolved.system exactly.
  const system = exec.systemCue
    ? [resolved.system, exec.systemCue].filter(Boolean).join("\n\n")
    : resolved.system;
  const response = await adapter.generate({
    system,
    prompt: input.user,
    model: input.model,
    tools: restrictStepToolOffers(exec.tools, resolveStepToolPolicy(input.stepToolPolicy)),
    maxSteps: exec.maxSteps,
    maxTokens: input.maxOutputTokens,
    // cinatra#2339: per-provider constraint sanitization at the core→adapter
    // seam. Identity pass-through for every provider without a policy, so the
    // OpenAI/Gemini request bytes are unchanged by construction. Keyed off the
    // RESOLVED `adapter.provider` rather than the requested `input.provider` —
    // `resolveProviderAdapter` does not assert the two agree, so the adapter
    // about to be called is the only authority on what it will accept.
    outputSchema: sanitizeOutputSchemaForProvider(adapter.provider, input.outputSchema),
    signal: input.signal,
    logLabel: input.logLabel,
    reasoningEffort: input.reasoningEffort,
    declaredToolboxIds: input.declaredToolboxIds,
    // llm-providers S1 (#1712): forward the pinned capability (Anthropic
    // native_mcp fail-closed). Absent ⇒ existing behavior.
    capabilityRequired: input.capabilityRequired,
    ...(resolved.resolvedAttachments
      ? { resolvedAttachments: resolved.resolvedAttachments }
      : {}),
  });

  // Usage is emitted by the metering proxy around `adapter` (cinatra#2578).
  return response;
}

export async function runResolvedDeterministicLlmTask(input: ResolvedDeterministicLlmExecutionInput) {
  // cinatra#2910 — the scripted runtime never reaches an adapter. The helper
  // re-asserts the development fence before producing anything.
  const runtime = input.runtime;
  if (isScriptedLlmRuntime(runtime)) {
    // The SAME actor-context gate the real path enforces: a scripted run that
    // establishes no actor frame must fail exactly where a provider run would,
    // or the deterministic stack would mask a missing frame.
    return requireActorFrame("runResolvedDeterministicLlmTask", input.actorContext, () =>
      runScriptedBridgeCompletion({
        system: input.system,
        user: input.user,
        outputSchema: input.outputSchema,
        model: input.model ?? runtime.model,
      }),
    );
  }
  return runDeterministicLlmTask({
    ...input,
    provider: runtime.provider,
  });
}

export async function runSkillAwareDeterministicLlmTask(input: SkillAwareDeterministicLlmExecutionInput) {
  return requireActorFrame("runSkillAwareDeterministicLlmTask", input.actorContext, () =>
    runSkillAwareDeterministicLlmTaskImpl(input),
  );
}

async function runSkillAwareDeterministicLlmTaskImpl(input: SkillAwareDeterministicLlmExecutionInput) {
  const adapter = await getAdapter(input.provider);
  const keptModel = await input.runModel?.read(input.provider);

  let skillTools: LlmTool[] = [];
  let skillContext = "";
  // Populated ONLY when the general selectable Anthropic path deterministically
  // rank-and-truncated an over-cap skill set.
  let skillSelection: LlmResponse["skillSelection"];
  // S10 efficacy loop (cinatra#1368). `skillExposure` accumulates every skill
  // delivered to the model on this call (adapter modes + the personal delta);
  // `invokedSkillIds` collects attributable per-skill invocations observed
  // during generate() (OpenAI shell reads). Both are surfaced on the response
  // for the bridge to record against the run.
  const skillExposure: LlmResponse["skillExposure"] = [];
  const invokedSkillIds = new Set<string>();

  // The typed injection contract is the ONLY source of delivered skills
  // (cinatra#2091 S4). Refuse unattributed content BEFORE any provider work —
  // the runtime half of "every member carries a skill id and a delivery mode".
  assertAttributedInjectedSkillSet(input.injectedSkills);

  // The contract's own drops (cap truncation) plus any inline-expansion drops
  // below. Surfaced on the response and recorded in the efficacy ledger.
  const injectionDrops: InjectedSkillDrop[] = [
    ...injectedSkillDrops(input.injectedSkills),
  ];
  // The personal delta is a first-class MEMBER of the set, always inline.
  const deltaMember = injectedPersonalDelta(input.injectedSkills);
  let personalContext = "";

  // cinatra#6456: skills always reach the step; its tool list governs actions. On the container way
  // the provider's container brings code execution, an action: a step whose list does not offer
  // `container_skills` receives its skills as instruction text instead, and a skill reader shell
  // (which that provider refuses) is always turned into instruction text.
  const containerWay = deliversSkillsByContainer(input.provider);
  const containerOffered = stepOffersBuiltinTool(resolveStepToolPolicy(input.stepToolPolicy), "container_skills");
  let extraTools: LlmTool[] = [...(input.extraTools ?? [])];
  let readerContext = "";
  // ONE per-request inline budget, shared by the injected set and every reader turned into text.
  let inlineBudgetLeft = resolveInlineSkillBudgetBytes(process.env);
  const spendInlineBudget = (text: string) => {
    if (text) inlineBudgetLeft = Math.max(0, inlineBudgetLeft - Buffer.byteLength(text, "utf8") - 2);
  };
  const inlineReaders = async (tools: readonly LlmTool[]): Promise<LlmTool[]> => {
    const readers = await inlineSkillReaderShells({ tools, budgetBytes: inlineBudgetLeft });
    spendInlineBudget(readers.systemContext);
    readerContext = [readerContext, readers.systemContext].filter(Boolean).join("\n\n");
    skillExposure.push(...readers.exposure);
    injectionDrops.push(...readers.dropped);
    return readers.tools;
  };

  if (!isEmptyInjectedSkillSet(input.injectedSkills)) {
    // The transport the provider's connector declares, else inline (or the
    // container entry core still keeps, cinatra#5117) (cinatra#5112). An INLINE provider SHORT-CIRCUITS
    // here: core performs the budgeted one-hop reference expansion itself and
    // never consults a delivery adapter or a connector surface, so a router
    // skill's reference files are reachable on an inline provider exactly as
    // they are through tool-mount / container delivery.
    const transportDeclaration = declaredSkillDeliveryTransport(input.provider);
    if (isInlineSkillMechanism(input.provider, transportDeclaration) || (containerWay && !containerOffered)) {
      const inline = await deliverInjectedSkillsInline({
        set: input.injectedSkills,
        budgetBytes: inlineBudgetLeft,
        readSkillRevisionFiles: input.readSkillRevisionFiles,
      });
      skillContext = inline.systemContext;
      spendInlineBudget(skillContext);
      skillExposure.push(...inline.exposure);
      injectionDrops.push(...inline.dropped);
    } else {
      // Provider-specific skill delivery stays centralized in the
      // `SkillDeliveryAdapter` seam (OpenAI native shell / Anthropic
      // container.skills). The adapter receives the ALREADY-CAPPED catalog
      // member ids; its own cap is a defence-in-depth invariant.
      const catalogSkillIds = injectedCatalogSkillIds(input.injectedSkills);
      // Resolve the adapter only when there IS something catalog-backed to
      // deliver — a delta-only set never touches the provider seam.
      if (catalogSkillIds.length > 0) {
        const delivery = selectSkillDeliveryAdapter(input.provider, transportDeclaration);
        // The adapter is asked for skill ids; the pinned revision of each chosen
        // skill rides in scope, so the hosted reader mounts and the provider
        // container references that revision (cinatra#6534).
        const result = await withPinnedSkillRevisions(injectedCatalogSkillRevisions(input.injectedSkills), () =>
          delivery.deliver({
            skillIds: catalogSkillIds,
            selectionMode: input.skillSelectionMode,
            // Attributable per-skill invocations (OpenAI shell reads) accrue here.
            onSkillRead: (id) => invokedSkillIds.add(id),
          }),
          input.readSkillRevisionFiles,
        );
        skillTools = result.tools;
        skillContext = result.systemContext;
        skillExposure.push(...result.exposure);
      }
      // On a non-inline provider the delta still rides the system prompt.
      if (deltaMember?.content) {
        personalContext = `\n\nCustom skill instructions:\n${deltaMember.content}`;
        skillExposure.push({
          skillId: deltaMember.skillId,
          deliveryMode: "personal_inline",
          invocationAttributable: false,
        });
      }
    }
  }

  // The container way refuses a skill reader: the agent's own mounted skill arrives as text.
  if (containerWay) extraTools = await inlineReaders(extraTools);

  // Merge extraTools (e.g. createWebSearchTool()) into the tools array.
  const baseTools: LlmTool[] = [...skillTools, ...extraTools];
  // Single MCP injection site. The helper handles Gemini passthrough, MCP
  // dedup, and skipExternalMcpRegistry forwarding internally.
  const allTools = (await injectMcpTools({
    provider: input.provider,
    tools: baseTools,
    declaredToolboxIds: input.declaredToolboxIds,
    skipExternalMcpRegistry: input.skipExternalMcpRegistry,
    cinatraMcpToolOverride: input.cinatraMcpToolOverride,
    // Agent-plane entry point: default the build context HERE (not inside
    // the exported injectMcpTools) — see runDeterministicLlmTaskImpl.
    toolboxBuildContext: input.toolboxBuildContext ?? { surface: "agent_run" },
    connectionCall: input.connectionCall,
  })) ?? baseTools;

  // Resolve attachments AFTER MCP/skill injection, BEFORE the adapter call.
  // The not-readable manifest is prepended at the TOP of the composed system
  // prompt (highest-priority system note). No-op + byte-identical when no
  // attachments / no ports.
  const resolveAttachmentsFor = async (model: string) =>
    await resolveEntryAttachments({
      attachments: input.attachments,
      ports: input.attachmentResolverPorts,
      provider: input.provider,
      model,
      system: input.system,
      declaredAttachmentInput: adapter.attachmentInput,
    });
  const expectedModel = keptModel ?? input.model ?? adapter.defaultModel;
  let resolved = await resolveAttachmentsFor(expectedModel);
  // Execution-capability injection — exactly once, alongside (independent of)
  // MCP + skill injection. S1 is byte-identical at the provider boundary (the
  // injection is validated + logged but delivers nothing until S2 translates
  // the tool); `exec.tools` === `allTools`, `exec.systemCue` === "".
  const exec = applyExecutionInjection({
    entryPoint: "runSkillAwareDeterministicLlmTask",
    tools: allTools,
    session: input.executionSession,
    availability: input.executionAvailability,
    executor: input.executionExecutor,
    environment: input.executionEnvironment,
    streaming: false,
    requestedMaxSteps: input.maxSteps,
    outputSchema: input.outputSchema,
    stepToolPolicy: resolveStepToolPolicy(input.stepToolPolicy),
  });
  const offeredTools = exec.tools ?? allTools;
  const execTools = restrictStepToolOffers(offeredTools, resolveStepToolPolicy(input.stepToolPolicy)) ?? [];
  // cinatra#6456: a skill reader the filter left out yielded its name to an action the step declares; its skills
  // still reach the step, as text.
  const yieldedReaders = offeredTools.filter((t) => t.type === "shell" && !execTools.includes(t));
  if (yieldedReaders.length > 0) await inlineReaders(yieldedReaders);

  if (injectionDrops.length > 0) {
    // The contract's own cap drops come first (they were resolved before this
    // call); anything appended after them is an inline-expansion drop this call
    // produced. Both are surfaced, each described by the layer that made it —
    // the cap summary understates on its own.
    const capDropCount = injectedSkillDrops(input.injectedSkills).length;
    const capSummary = describeInjectedSelection(input.injectedSkills);
    const expansionDrops = injectionDrops.slice(capDropCount);
    skillSelection = {
      droppedSkillIds: injectionDrops.map((d) => d.skillId),
      selectionReason: [
        capSummary?.selectionReason,
        expansionDrops.length > 0
          ? `Core-side inline expansion additionally dropped ` +
            `${expansionDrops.length} whole skill(s): ` +
            expansionDrops.map((d) => `${d.skillId} (${d.reason})`).join(", ") +
            "."
          : null,
      ]
        .filter(Boolean)
        .join(" "),
    };
    // Structured drops go back to the CALLER through a core-owned callback,
    // NOT through the provider-adapter response: no new skill-delivery payload
    // field crosses either v1 ABI.
    input.onInjectionDrops?.(injectionDrops);
    console.warn(
      `[skill-injection] ${injectionDrops.length} skill(s) dropped for intent ` +
        `"${injectedIntentLabel(input.injectedSkills)}": ` +
        injectionDrops.map((d) => `${d.skillId} (${d.reason})`).join(", "),
    );
  }

  // The metering proxy emits the usage row; this frame publishes the pieces of
  // attribution it cannot see (the delivered skill, and the requested/effective
  // provider the dispatcher resolved). cinatra#2578.
  // The spending names the first member that was DELIVERED: one dropped by the
  // inline budget never reached the model (cinatra#6800).
  const deliveredSkillIds = new Set(skillExposure.map((e) => e.skillId));
  // cinatra#6978: every refusal of this function lies above.
  const runModel = await input.runModel?.keep(input.provider, adapter.defaultModel);
  // Another call of the run can have decided the model since `read`. Of all that
  // is prepared above, only the attachments depend on the model.
  if (runModel && runModel !== expectedModel) resolved = await resolveAttachmentsFor(runModel);
  const system = [resolved.system, personalContext, skillContext, readerContext, exec.systemCue]
    .filter(Boolean)
    .join("\n\n");
  const response = await withUsageAttribution(
    {
      skillLabel:
        injectedSkillMembers(input.injectedSkills).find((m) => deliveredSkillIds.has(m.skillId))
          ?.skillId ?? null,
      requestedProvider: input.telemetryRequestedProvider ?? null,
      effectiveProvider: input.telemetryEffectiveProvider ?? null,
    },
    () => adapter.generate({
    system,
    prompt: input.user,
    model: runModel ?? input.model,
    tools: execTools.length > 0 ? execTools : undefined,
    // Injected calls carry the tool-aware budget from applyExecutionInjection
    // (≥1 post-tool step, never lowering a larger request); non-injected calls
    // keep the existing default byte-identically.
    maxSteps: exec.injected
      ? (exec.maxSteps ?? input.maxSteps ?? 6)
      : (input.maxSteps ?? (allTools.length > 0 ? 6 : 1)),
    maxTokens: input.maxOutputTokens,
    // cinatra#2339 — see runDeterministicLlmTaskImpl.
    outputSchema: sanitizeOutputSchemaForProvider(adapter.provider, input.outputSchema),
    signal: input.signal,
    logLabel: input.logLabel,
    reasoningEffort: input.reasoningEffort,
    declaredToolboxIds: input.declaredToolboxIds,
    // llm-providers S1 (#1712): forward the pinned capability so the adapter can
    // fail closed at runtime (Anthropic native_mcp). Absent ⇒ existing behavior.
    capabilityRequired: input.capabilityRequired,
    ...(resolved.resolvedAttachments
      ? { resolvedAttachments: resolved.resolvedAttachments }
      : {}),
    }),
  );

  // Surface the rank-and-truncate decision on the response so the general-path
  // caller (llm-bridge) can return it visibly. Absent on every non-truncating
  // call (creation, ≤8, OpenAI, Gemini).
  if (skillSelection) {
    response.skillSelection = skillSelection;
  }

  // S10 efficacy loop: surface exposure + attributable invocations so the
  // bridge can record them against the run. Absent when nothing was delivered.
  if (skillExposure.length > 0) {
    response.skillExposure = skillExposure;
  }
  if (invokedSkillIds.size > 0) {
    response.invokedSkillIds = [...invokedSkillIds];
  }

  return response;
}

export async function runResolvedSkillAwareDeterministicLlmTask(
  input: ResolvedSkillAwareDeterministicLlmExecutionInput,
) {
  // Preferred-provider precedence with existing fallback behavior.
  // When preferredProvider is undefined, the existing path runs unchanged.
  // When preferredProvider is set, look up the adapter via resolveProviderAdapter
  // and throw PreferredProviderUnavailableError if not resolvable. The bridge
  // route catches that error and decides between soft fallback / 503 based on
  // whether `capabilityRequired` was set.
  if (input.preferredProvider !== undefined) {
    const adapter = await resolveProviderAdapter(input.preferredProvider);
    if (!adapter) {
      throw new PreferredProviderUnavailableError(
        input.preferredProvider,
        "adapter_not_resolvable",
      );
    }
    // Strip orchestration-only fields before forwarding to the skill-aware
    // executor. The connection for openai is recomputed from the resolved
    // adapter path (getConfiguredOpenAIConnection already ran inside
    // resolveProviderAdapter); we rely on the inner getAdapter path here.
    const { preferredProvider, preferredModel, runtime: _runtime, ...rest } = input;
    return runSkillAwareDeterministicLlmTask({
      ...rest,
      provider: preferredProvider,
      // Override model when preferredModel is set; otherwise inherit the
      // caller's model (which may itself be undefined → adapter default).
      model: preferredModel ?? input.model,
      // openai requires a connection in the existing path; resolveProviderAdapter
      // already validated the api key exists, so getAdapter() in the inner
      // function will succeed without an explicit connection (it re-resolves).
      connection: undefined,
    });
  }
  // cinatra#2910 — the scripted runtime is served HERE, without resolving an
  // adapter: resolving one a frame later is exactly how a seam placed at
  // resolution alone would move the failure instead of removing it. It sits
  // AFTER the pin branch on purpose — an agent that PINNED a provider keeps
  // getting its pin honored, and its unavailability reported, rather than
  // silently answered by a test provider.
  const runtime = input.runtime;
  if (isScriptedLlmRuntime(runtime)) {
    // The SAME actor-context gate the real path enforces (see the sibling
    // entry point): a scripted run may not skip it.
    return requireActorFrame(
      "runResolvedSkillAwareDeterministicLlmTask",
      input.actorContext,
      () =>
        runScriptedBridgeCompletion({
          system: input.system,
          user: input.user,
          outputSchema: input.outputSchema,
          model: input.model ?? runtime.model,
        }),
    );
  }
  // Existing fallback behavior.
  return runSkillAwareDeterministicLlmTask({
    ...input,
    provider: runtime.provider,
  });
}

// ---------------------------------------------------------------------------
// Provider-transparent orchestration API
// ---------------------------------------------------------------------------

/**
 * Provider-transparent generate.
 * When input.provider is omitted, resolves the configured default internally.
 * Emits usage events automatically.
 */
export async function generate(input: OrchestrateGenerateInput & StepToolPolicyInput): Promise<LlmResponse> {
  return requireActorFrame("generate", input.actorContext, () =>
    orchestrateGenerateImpl(input),
  );
}

async function orchestrateGenerateImpl(input: OrchestrateGenerateInput & StepToolPolicyInput): Promise<LlmResponse> {
  let adapter: LlmProviderAdapter;
  if (input.provider) {
    adapter = await getAdapter(input.provider);
  } else {
    const resolved = await resolveDefaultAdapter();
    if (!resolved) throw new Error("No LLM provider configured.");
    adapter = resolved;
  }
  // Strip the resolver inputs so they never reach the adapter; the adapter only
  // consumes the resolved native parts. ALSO runtime-strip `resolvedAttachments`
  // (cast required: the public type already Omits it, but a caller could
  // smuggle one via `as any`/JS — the resolver-bypass invariant must hold at
  // runtime, not just at the type).
  const {
    stepToolPolicy: _stepToolPolicy,
    provider: _provider,
    attachments: _attachments,
    attachmentResolverPorts: _ports,
    resolvedAttachments: _smuggledResolvedAttachments,
    // Execution-plane inputs are consumed by the injection layer here and MUST
    // NOT spread into the adapter call (the adapter has no such fields and the
    // opaque carrier never crosses the provider boundary).
    executionSession: _executionSession,
    executionAvailability: _executionAvailability,
    executionExecutor: _executionExecutor,
    executionEnvironment: _executionEnvironment,
    ...adapterInput
  } = input as OrchestrateGenerateInput & StepToolPolicyInput & { resolvedAttachments?: unknown };
  void _stepToolPolicy;
  // Explicit MCP injection.
  const tools = await injectMcpTools({
    provider: adapter.provider,
    tools: adapterInput.tools,
    declaredToolboxIds: adapterInput.declaredToolboxIds,
    // Agent-plane entry point (cinatra#2019 S4). OrchestrateGenerateInput is
    // deliberately NOT widened with a context field — its remaining fields
    // spread into the provider adapter call below, and a context there would
    // cross the provider boundary. The fixed agent_run surface is supplied
    // here instead.
    toolboxBuildContext: { surface: "agent_run" },
  });
  // Execution-capability injection — exactly once, independent of MCP.
  const exec = applyExecutionInjection({
    entryPoint: "generate",
    tools,
    session: input.executionSession,
    availability: input.executionAvailability,
    executor: input.executionExecutor,
    environment: input.executionEnvironment,
    streaming: false,
    requestedMaxSteps: adapterInput.maxSteps,
    outputSchema: adapterInput.outputSchema,
    stepToolPolicy: resolveStepToolPolicy(input.stepToolPolicy),
  });
  // Resolve attachments AFTER MCP injection, BEFORE the adapter call. No-op +
  // byte-identical when no attachments / no ports.
  const resolvedAtt = await resolveEntryAttachments({
    attachments: input.attachments,
    ports: input.attachmentResolverPorts,
    provider: adapter.provider,
    model: input.model ?? adapter.defaultModel,
    system: input.system,
    declaredAttachmentInput: adapter.attachmentInput,
  });
  // Usage is emitted by the metering proxy (cinatra#2578); the frame carries the
  // skill attribution the transport seam cannot see.
  return withUsageAttribution({ skillLabel: input.skillLabel ?? null }, () =>
    adapter.generate({
      ...adapterInput,
      // Byte-identical when no cue (passthrough): keep the exact resolved system
      // (which may be undefined) rather than coercing it to "".
      system: exec.systemCue
        ? [resolvedAtt.system, exec.systemCue].filter(Boolean).join("\n\n")
        : resolvedAtt.system,
      tools: restrictStepToolOffers(exec.tools, resolveStepToolPolicy(input.stepToolPolicy)),
      maxSteps: exec.maxSteps,
      // cinatra#2339 — see runDeterministicLlmTaskImpl. This entry point may
      // resolve the adapter from the implicit-global default, so `input.provider`
      // can be absent entirely; `adapter.provider` is always right.
      outputSchema: sanitizeOutputSchemaForProvider(
        adapter.provider,
        adapterInput.outputSchema,
      ),
      ...(resolvedAtt.resolvedAttachments
        ? { resolvedAttachments: resolvedAtt.resolvedAttachments }
        : {}),
    }),
  );
}

/**
 * Provider-transparent stream.
 * When input.provider is omitted, resolves the configured default internally.
 * Injects usage emission into onUsageData automatically.
 */
export async function stream(input: OrchestrateStreamInput & StepToolPolicyInput): Promise<void> {
  return requireActorFrame("stream", input.actorContext, () =>
    orchestrateStreamImpl(input),
  );
}

async function orchestrateStreamImpl(input: OrchestrateStreamInput & StepToolPolicyInput): Promise<void> {
  // Test-only deterministic provider for the WordPress/Drupal Playwright UATs.
  // No-op unless CINATRA_TEST_LLM_PROVIDER=scripted; fail-loud under production
  // runtime so it can never serve a real user.
  assertScriptedProviderNotProduction();
  if (isScriptedTestProviderEnabled()) {
    return runScriptedStream(input);
  }

  let adapter: LlmProviderAdapter;
  if (input.provider) {
    adapter = await getAdapter(input.provider);
  } else {
    const resolved = await resolveDefaultAdapter();
    if (!resolved) throw new Error("No LLM provider configured.");
    adapter = resolved;
  }
  // Explicit MCP injection.
  // This is the ONLY entry point that populates skipMcpInjection /
  // preserveFunctionTools (stream-only flags).
  const tools = await injectMcpTools({
    provider: adapter.provider,
    tools: input.tools,
    declaredToolboxIds: input.declaredToolboxIds,
    skipMcpInjection: input.skipMcpInjection,
    preserveFunctionTools: input.preserveFunctionTools,
    // Agent-plane entry point (cinatra#2019 S4) — OrchestrateStreamInput is
    // not widened (chat streams pass pre-assembled MCP tools and hit the
    // dedup/skip passthroughs above); the fixed surface is supplied here.
    toolboxBuildContext: { surface: "agent_run" },
  });
  // Execution-capability injection — exactly once, independent of MCP. Stream is
  // a multi-step tool loop already, so no step-budget widening (streaming:true).
  const exec = applyExecutionInjection({
    entryPoint: "stream",
    tools,
    session: input.executionSession,
    availability: input.executionAvailability,
    executor: input.executionExecutor,
    environment: input.executionEnvironment,
    streaming: true,
    requestedMaxSteps: undefined,
    outputSchema: undefined,
    stepToolPolicy: resolveStepToolPolicy(input.stepToolPolicy),
  });
  // Strip the resolver inputs so they never reach the adapter; ALSO
  // runtime-strip `resolvedAttachments` (the public type already Omits it, but
  // a cast could smuggle one — the resolver-bypass invariant must hold at
  // runtime). Execution-plane inputs are consumed by the injection layer above
  // and must not spread into the adapter call.
  const {
    provider: _p,
    onUsageData,
    attachments: _attachments,
    attachmentResolverPorts: _ports,
    resolvedAttachments: _smuggledResolvedAttachments,
    executionSession: _executionSession,
    executionAvailability: _executionAvailability,
    executionExecutor: _executionExecutor,
    executionEnvironment: _executionEnvironment,
    // cinatra#3745: the step's ceiling is read below and never reaches the adapter.
    stepToolPolicy: _stepToolPolicy,
    ...rest
  } = input as OrchestrateStreamInput & StepToolPolicyInput & { resolvedAttachments?: unknown };
  void _stepToolPolicy;
  // Per-message resolution. Resolve EACH user message's attachments via the
  // per-message helper, which also SANITIZES every message (drops any
  // caller-smuggled `resolvedAttachments`, keeping only role + content +
  // internally-computed resolvedAttachments) and aggregates the not-readable
  // manifest into the system prefix. Request-level input.attachments is also
  // threaded in as a synthetic "current turn" so single-turn callers (no
  // messages[] attachments) still work — folded into the last user message
  // when present.
  const fullMessages = (() => {
    const ms = (rest.messages ?? []).map((m) => ({
      role: m.role as "user" | "assistant",
      content: m.content,
      attachments: m.attachments,
    }));
    if (input.attachments && input.attachments.length > 0) {
      for (let i = ms.length - 1; i >= 0; i--) {
        if (ms[i]?.role === "user") {
          // Last user turn: prefer its own attachments; otherwise apply
          // the request-level set (legacy single-turn callers).
          const own = ms[i].attachments;
          if (!own || own.length === 0) {
            ms[i] = { ...ms[i], attachments: input.attachments };
          }
          break;
        }
      }
    }
    return ms;
  })();
  const streamResolve = await resolveStreamMessageAttachments({
    messages: fullMessages,
    ports: input.attachmentResolverPorts,
    provider: adapter.provider,
    model: input.model ?? adapter.defaultModel,
    system: input.system,
    declaredAttachmentInput: adapter.attachmentInput,
  });
  const { messages: _smuggledMessages, ...restNoMessages } = rest as typeof rest & {
    messages?: unknown;
  };
  // The metering proxy wraps `onUsageData` and emits ONE row PER usage report —
  // which is what makes a multi-step chat turn countable at all (cinatra#2578).
  // The caller's own `onUsageData` is preserved and still called.
  return withUsageAttribution({ skillLabel: input.skillLabel ?? null }, () =>
    adapter.stream({
      ...restNoMessages,
      // Byte-identical when no cue (passthrough): preserve the exact resolved
      // system (which may be undefined) rather than coercing it to "".
      system: exec.systemCue
        ? [streamResolve.system, exec.systemCue].filter(Boolean).join("\n\n")
        : streamResolve.system,
      messages: streamResolve.messages,
      tools: restrictStepToolOffers(exec.tools, resolveStepToolPolicy(input.stepToolPolicy)),
      ...(onUsageData ? { onUsageData } : {}),
    }),
  );
}

/**
 * Provider-transparent file upload.
 * When input.provider is omitted, resolves the configured default internally.
 * Throws a descriptive error if the resolved provider lacks uploadFile support.
 */
export async function uploadFile(input: OrchestrateUploadFileInput): Promise<LlmFileReference> {
  let adapter: LlmProviderAdapter;
  if (input.provider) {
    adapter = await getAdapter(input.provider);
  } else {
    const resolved = await resolveDefaultAdapter();
    if (!resolved) throw new Error("No LLM provider configured.");
    adapter = resolved;
  }
  if (!adapter.uploadFile) {
    throw new Error(
      `The configured LLM provider (${adapter.provider}) does not support file uploads. ` +
      "Switch to OpenAI or Anthropic in LLM settings."
    );
  }
  const { provider: _provider, ...adapterInput } = input;
  return adapter.uploadFile(adapterInput);
}

/**
 * Provider-transparent file deletion.
 * Routes to the provider that OWNS the file reference (fileRef.provider),
 * NOT the configured default — the file was uploaded to a specific provider.
 * No-ops gracefully if the provider is unconfigured or lacks deleteFile support.
 */
export async function deleteFile(fileRef: LlmFileReference): Promise<void> {
  const adapter = await resolveProviderAdapter(fileRef.provider);
  if (!adapter?.deleteFile) return;
  await adapter.deleteFile(fileRef);
}

/**
 * Provider-transparent file-input generation.
 * When input.provider is omitted, resolves the configured default internally.
 * Emits usage events automatically when the response includes usage data.
 * Throws a descriptive error if the resolved provider lacks generateWithFileInput support.
 */
export async function generateWithFileInput(
  input: OrchestrateFileInputGenerateInput & StepToolPolicyInput,
): Promise<LlmResponse> {
  let adapter: LlmProviderAdapter;
  if (input.provider) {
    adapter = await getAdapter(input.provider);
  } else {
    const resolved = await resolveDefaultAdapter();
    if (!resolved) throw new Error("No LLM provider configured.");
    adapter = resolved;
  }
  if (!adapter.generateWithFileInput) {
    throw new Error(
      `The configured LLM provider (${adapter.provider}) does not support file-input generation. ` +
      "Switch to OpenAI or Anthropic in LLM settings."
    );
  }
  if (resolveStepToolPolicy(input.stepToolPolicy)?.kind === "declared") throw new Error("step_tool_file_input_abi_unavailable");
  const { provider: _provider, stepToolPolicy: _stepToolPolicy, ...adapterInput } = input;
  void _stepToolPolicy;
  // Usage is emitted by the metering proxy (cinatra#2578).
  return withUsageAttribution({ skillLabel: input.skillLabel ?? null }, () =>
    adapter.generateWithFileInput!({
      ...adapterInput,
      // cinatra#2339 — the fourth and last schema-capable adapter method
      // (`StreamInput` carries no `outputSchema`). Keyed off the RESOLVED
      // provider because `input.provider` is optional on this entry point.
      outputSchema: sanitizeOutputSchemaForProvider(
        adapter.provider,
        adapterInput.outputSchema,
      ),
    }),
  );
}

// ---------------------------------------------------------------------------
// Batch API dispatch
//
// Provider-transparent wrappers around adapter.submitBatch / retrieveBatch /
// downloadBatchResults / cancelBatch. Each takes a `provider` discriminator
// (required — there is no default-provider fallback for batch since the cost
// shape is provider-specific). When the resolved adapter does not implement
// the method (anthropic/gemini stubs throw internally; future provider may
// simply omit it), we throw `BatchNotSupportedError` with the provider name.
// ---------------------------------------------------------------------------

import type {
  LlmBatchSubmitInput,
  LlmBatchSubmitResult,
  LlmBatchResult,
  LlmBatchOutputLine,
  LlmBatchStatus,
} from "./types";
import { BatchNotSupportedError } from "./errors";

export type OrchestrateSubmitBatchInput = LlmBatchSubmitInput & StepToolPolicyInput & {
  provider: LlmProvider;
};

export type OrchestrateRetrieveBatchInput = {
  provider: LlmProvider;
  batchId: string;
};

export type OrchestrateDownloadBatchResultsInput = {
  provider: LlmProvider;
  fileId: string;
};

export type OrchestrateCancelBatchInput = {
  provider: LlmProvider;
  batchId: string;
};

export async function orchestrateSubmitBatch(
  input: OrchestrateSubmitBatchInput,
): Promise<LlmBatchSubmitResult> {
  const adapter = await getAdapter(input.provider);
  if (!adapter.submitBatch) {
    throw new BatchNotSupportedError(input.provider);
  }
  if (resolveStepToolPolicy(input.stepToolPolicy)?.kind === "declared") throw new Error("step_tool_batch_abi_unavailable");
  const { provider: _provider, stepToolPolicy: _stepToolPolicy, ...adapterInput } = input;
  void _stepToolPolicy;
  return adapter.submitBatch(adapterInput);
}

export async function orchestrateRetrieveBatch(
  input: OrchestrateRetrieveBatchInput,
): Promise<LlmBatchResult> {
  const adapter = await getAdapter(input.provider);
  if (!adapter.retrieveBatch) {
    throw new BatchNotSupportedError(input.provider);
  }
  return adapter.retrieveBatch(input.batchId);
}

export async function orchestrateDownloadBatchResults(
  input: OrchestrateDownloadBatchResultsInput,
): Promise<LlmBatchOutputLine[]> {
  const adapter = await getAdapter(input.provider);
  if (!adapter.downloadBatchResults) {
    throw new BatchNotSupportedError(input.provider);
  }
  return adapter.downloadBatchResults(input.fileId);
}

export async function orchestrateCancelBatch(
  input: OrchestrateCancelBatchInput,
): Promise<{ batchId: string; status: LlmBatchStatus }> {
  const adapter = await getAdapter(input.provider);
  if (!adapter.cancelBatch) {
    throw new BatchNotSupportedError(input.provider);
  }
  return adapter.cancelBatch(input.batchId);
}

// ---------------------------------------------------------------------------
// Batch API dispatch — v2 (provider-neutral), cinatra#2396
//
// The v2-PREFERRING wrappers. Each resolves the adapter once, probes for the
// additive `batchV2` surface, and takes the neutral path when it is declared;
// otherwise it drives the LEGACY v1 methods through the bridge in `./batch-v2`
// and normalizes the result into the same neutral shapes. A provider offering
// NEITHER still raises `BatchNotSupportedError` — unchanged, so a capability
// router keeps its existing signal for "take the synchronous fan-out path".
//
// Everything provider-shaped lives in `./batch-v2`; what stays here is only the
// routing decision, so "which surface answered this call" is legible in one
// screen.
// ---------------------------------------------------------------------------

import type {
  LlmBatchV2Outcome,
  LlmBatchV2Request,
  LlmBatchV2State,
  LlmBatchV2SubmitResult,
  LlmBatchV2Surface,
} from "./types";
import { BatchFailedError, BatchResultsNotReadyError } from "./errors";
import {
  assertValidBatchV2Requests,
  countOutcomes,
  normalizeV1BatchStatus,
  sanitizeBatchV2Requests,
  toV1CanonicalChatCompletionsBody,
  v1OutputLineToOutcome,
  v1ResultToState,
  V1_CANONICAL_BATCH_PROVIDER,
} from "./batch-v2";

/**
 * Which batch surface a provider actually offers.
 *
 *  - `2`    — the adapter declares the neutral `batchV2` surface;
 *  - `1`    — only the legacy OpenAI-canonical methods are usable;
 *  - `null` — no batch surface at all; the v2 wrappers raise
 *             `BatchNotSupportedError` and a router should fan out synchronously.
 */
export type LlmBatchSupport = {
  provider: LlmProvider;
  batchVersion: 2 | 1 | null;
  /** Whether cancellation is available on the surface that answered. */
  cancelSupported: boolean;
};

/**
 * Read the batch surface off a RESOLVED adapter.
 *
 * The v1 leg is gated on the provider identity, not just on method presence:
 * the shipped Anthropic adapter defines all four v1 methods as throwing stubs,
 * so a presence-only probe would report it batch-capable and the bridge would
 * then hand it OpenAI-canonical bodies. v1 is OpenAI-canonical by contract, so
 * `openai` is the only provider it can legitimately drive.
 */
function readBatchSupport(adapter: LlmProviderAdapter, provider: LlmProvider): LlmBatchSupport {
  const v2 = adapter.batchV2;
  // EXACT discriminator only. An unrecognised version is not a newer surface we
  // may guess at — it falls through to v1 (fail-closed).
  if (v2 && v2.version === 2) {
    return { provider, batchVersion: 2, cancelSupported: typeof v2.cancel === "function" };
  }
  if (
    provider === V1_CANONICAL_BATCH_PROVIDER &&
    adapter.submitBatch &&
    adapter.retrieveBatch &&
    adapter.downloadBatchResults
  ) {
    return {
      provider,
      batchVersion: 1,
      cancelSupported: typeof adapter.cancelBatch === "function",
    };
  }
  return { provider, batchVersion: null, cancelSupported: false };
}

/**
 * Capability probe for a provider's batch surface. Resolving the adapter is the
 * only way to answer honestly — the manifest declares model/capability policy,
 * not which optional adapter members were built.
 */
export async function probeBatchCapability(provider: LlmProvider): Promise<LlmBatchSupport> {
  const adapter = await resolveProviderAdapter(provider);
  if (!adapter) return { provider, batchVersion: null, cancelSupported: false };
  return readBatchSupport(adapter, provider);
}

/** Resolve the adapter plus its batch surface, or raise the unchanged signal. */
async function requireBatchSurface(
  provider: LlmProvider,
): Promise<{ adapter: LlmProviderAdapter; support: LlmBatchSupport; v2: LlmBatchV2Surface | null }> {
  const adapter = await getAdapter(provider);
  const support = readBatchSupport(adapter, provider);
  if (support.batchVersion === null) throw new BatchNotSupportedError(provider);
  return {
    adapter,
    support,
    v2: support.batchVersion === 2 ? (adapter.batchV2 as LlmBatchV2Surface) : null,
  };
}

export type OrchestrateSubmitBatchV2Input = StepToolPolicyInput & {
  provider: LlmProvider;
  requests: LlmBatchV2Request[];
  /** Best-effort tags; providers without a native slot drop them. */
  metadata?: Record<string, string>;
};

export type OrchestrateBatchV2ByIdInput = {
  provider: LlmProvider;
  batchId: string;
};

/**
 * Submit a provider-neutral batch.
 *
 * `outputSchema` is sanitized for the target provider HERE — once, at the
 * core→adapter seam (cinatra#2339/#2343) — for BOTH the v2 and the v1-bridge
 * branch, so a connector never carries sanitizer policy and nothing downstream
 * re-sanitizes.
 */
export async function orchestrateSubmitBatchV2(
  input: OrchestrateSubmitBatchV2Input,
): Promise<LlmBatchV2SubmitResult> {
  if (resolveStepToolPolicy(input.stepToolPolicy)?.kind === "declared") throw new Error("step_tool_batch_abi_unavailable");
  assertValidBatchV2Requests(input.requests);
  const { adapter, v2 } = await requireBatchSurface(input.provider);
  const requests = sanitizeBatchV2Requests(input.provider, input.requests);

  if (v2) {
    return v2.submit({
      requests,
      ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
    });
  }

  const submitted = await adapter.submitBatch!({
    requests: requests.map((request) => ({
      customId: request.customId,
      body: toV1CanonicalChatCompletionsBody(request, adapter.defaultModel),
    })),
    ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
  });
  return {
    batchId: submitted.batchId,
    status: normalizeV1BatchStatus(submitted.status),
  };
}

/** Neutral lifecycle state for a submitted batch. */
export async function orchestrateRetrieveBatchV2(
  input: OrchestrateBatchV2ByIdInput,
): Promise<LlmBatchV2State> {
  const { adapter, v2 } = await requireBatchSurface(input.provider);
  if (v2) return v2.retrieve(input.batchId);
  return v1ResultToState(await adapter.retrieveBatch!(input.batchId));
}

/**
 * Normalized per-request outcomes, addressed by BATCH id.
 *
 * On the v1 bridge this is necessarily a three-call sequence: retrieve (to
 * learn the file ids), then download the output file AND the error file, since
 * v1 splits success and failure across two files and v2 promises both streams
 * in one list. Rows are correlated only by `customId` — v1 guarantees no order.
 *
 * A batch that has not ended raises `BatchResultsNotReadyError` rather than
 * returning `[]`; an empty array would be indistinguishable from "the batch
 * ended and produced nothing", which is exactly the confusion that persists
 * zero rows for a live batch.
 */
export async function orchestrateDownloadBatchOutcomesV2(
  input: OrchestrateBatchV2ByIdInput,
): Promise<LlmBatchV2Outcome[]> {
  const { adapter, v2 } = await requireBatchSurface(input.provider);
  const outcomes = v2
    ? await v2.download(input.batchId)
    : await downloadV1BatchOutcomes(adapter, input);
  recordBatchOutcomeUsage({
    provider: input.provider,
    batchId: input.batchId,
    fallbackModel: adapter.defaultModel,
    outcomes,
  });
  return outcomes;
}

async function downloadV1BatchOutcomes(
  adapter: LlmProviderAdapter,
  input: OrchestrateBatchV2ByIdInput,
): Promise<LlmBatchV2Outcome[]> {
  const raw = await adapter.retrieveBatch!(input.batchId);
  const state = v1ResultToState(raw);
  if (state.status === "failed") {
    // TERMINAL, not retryable — a failed batch never acquires outcomes, so the
    // "not ready" sentinel here would invite a consumer to poll forever.
    throw new BatchFailedError(input.provider, input.batchId, state.errorMessage);
  }
  if (state.status !== "ended") {
    throw new BatchResultsNotReadyError(input.provider, input.batchId, state.status);
  }
  const fileIds = [raw.outputFileId, raw.errorFileId].filter(
    (id): id is string => typeof id === "string" && id.length > 0,
  );
  const pages = await Promise.all(
    fileIds.map((fileId) => adapter.downloadBatchResults!(fileId)),
  );
  return pages.flat().map(v1OutputLineToOutcome);
}

/**
 * Fold a downloaded batch's per-request usage into the ledger (cinatra#2578).
 *
 * WHY HERE. A batch's tokens are billed by the provider but are reported only on
 * the RESULT rows — no adapter `generate()` ever happens, so the metering proxy
 * cannot see them. This is the one place both batch branches (native v2 and the
 * v1 bridge) converge with outcomes in hand, which makes it the batch surface's
 * choke point. Skill/agent install fires these batches, so before this they were
 * pure invisible spend.
 *
 * IDEMPOTENCY IS DERIVED, NOT RANDOM. Callers poll `download` until a batch ends
 * and may download the same ended batch more than once (retries, a restarted
 * worker). `batch:{provider}:{batchId}:{customId}` addresses the one billed
 * request exactly, so a re-download re-emits the same keys and the ledger's
 * unique index collapses them instead of doubling the reported spend.
 *
 * The `"batch"` operation is not decoration: `metric-cost-api` reads it to apply
 * the provider's asynchronous-batch rate (half the synchronous card on both
 * providers that offer the surface), so a batch row is priced at what a batch
 * actually costs rather than at the interactive rate.
 */
function recordBatchOutcomeUsage(params: {
  provider: LlmProvider;
  batchId: string;
  fallbackModel: string;
  outcomes: LlmBatchV2Outcome[];
}): void {
  const attribution = getUsageAttribution();
  for (const outcome of params.outcomes) {
    if (outcome.status !== "succeeded" || !outcome.usage) continue;
    emitLlmUsage({
      provider: params.provider,
      model: outcome.model ?? params.fallbackModel,
      operation: "batch",
      logLabel: attribution?.agentLabel ?? null,
      skillLabel: attribution?.skillLabel ?? null,
      usage: outcome.usage,
      idempotencyKey: `batch:${params.provider}:${params.batchId}:${outcome.customId}`,
      requestedProvider: attribution?.requestedProvider ?? null,
      effectiveProvider: attribution?.effectiveProvider ?? null,
    });
  }
}

/**
 * Cancel a batch and report the resulting neutral state.
 *
 * The v1 leg's `cancelBatch` returns only `{batchId, status}`, so the neutral
 * state it yields carries `counts: null` and null timestamps — the legacy
 * surface simply never reported them, and inventing values would be a lie about
 * a live batch. Call `orchestrateRetrieveBatchV2` for the full picture.
 */
export async function orchestrateCancelBatchV2(
  input: OrchestrateBatchV2ByIdInput,
): Promise<LlmBatchV2State> {
  const { adapter, support, v2 } = await requireBatchSurface(input.provider);
  if (!support.cancelSupported) throw new BatchNotSupportedError(input.provider);
  if (v2) return v2.cancel!(input.batchId);
  const cancelled = await adapter.cancelBatch!(input.batchId);
  return {
    batchId: cancelled.batchId,
    status: normalizeV1BatchStatus(cancelled.status),
    counts: null,
    endedAt: null,
    expiresAt: null,
    errorMessage: null,
  };
}

/** Re-exported for callers that fold a downloaded outcome list into tallies. */
export { countOutcomes as countBatchV2Outcomes };

export async function resolveConfiguredLlmRuntime(input?: {
  preferredProviders?: LlmProvider[];
}): Promise<ResolvedLlmRuntime | null> {
  let providers: LlmProvider[];
  if (input?.preferredProviders) {
    // Explicit caller preference (the S6 purpose policy's `explicit-pin`) is
    // honored verbatim and is AUTHORITATIVE.
    providers = input.preferredProviders;
  } else {
    // This is the SECOND implicit-global resolver (alongside registry.ts
    // `resolveFirstAvailableAdapter`). S6 (cinatra#2093) makes BOTH derive
    // their order from the one shared helper, so the un-fencing and the exact
    // binding can never apply to one resolver and not the other:
    //
    //  - the eligible set comes from the ABI v2 `defaultCapable` flag, not a
    //    hardcoded `["openai","gemini"]` — Anthropic is un-fenced here in the
    //    same coherent change as the other three sites;
    //  - resolution binds to the STORED provider EXACTLY unless the admin has
    //    stored the explicit `"ordered"` failover policy.
    //
    // The `allowAnthropicFallback` opt-in this function used to carry is
    // RETIRED (S6 deliverable): it existed only to let a per-purpose caller
    // reach Anthropic past the global exclusion. With Anthropic
    // default-capable, an Anthropic-only install resolves Anthropic because it
    // IS the stored default — no special case, and no path by which a caller
    // silently lands on a provider the operator did not choose.
    providers = resolveImplicitGlobalProviderOrder().providers;
  }

  for (const provider of providers) {
    const adapter = await resolveProviderAdapter(provider);
    // A resolved adapter IS the readiness answer for every provider: each
    // connector's `createAdapter()` returns null exactly when it is not
    // configured (cinatra#5110 — the former openai-only second connection read
    // re-ran the same resolution and could not disagree).
    if (adapter) {
      return { provider, model: adapter.defaultModel };
    }
  }

  // An EXPLICIT `preferredProviders` pin is walked VERBATIM and its exhaustion
  // is the answer: the caller named the providers it will accept, so "none of
  // them resolved" stays `null` (the S6 `explicit-pin` contract, pinned in
  // resolve-configured-runtime-exact-binding.test.ts) rather than becoming a
  // runtime the caller never asked for. Only the DEFAULT resolution — the one
  // that means "whatever this instance is configured with" — may fall through
  // to the scripted runtime below.
  if (input?.preferredProviders) return null;

  // cinatra#2910 — LAST RESORT, after every real candidate failed to resolve:
  // the deterministic test runtime, so a credential-free development stack can
  // drive the surfaces that resolve through here (`/api/llm-bridge` is the one
  // the agent-run model call takes) instead of being refused with
  // NO_LLM_PROVIDER. `null` — the pre-existing answer — is still what an
  // install without the flag gets, and an install WITH a configured provider
  // never reaches this line. The fence lives inside the helper: with the flag
  // set outside an explicit development runtime it THROWS here rather than
  // returning a runtime anything could execute.
  return resolveScriptedLlmRuntime();
}

import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server/request-context";
import { SKILL_FILE_READ_TOOL_NAME as SKILL_READ_FACING_NAME } from "./tools/skill-read-tool";
import { SANDBOX_EXECUTE_TOOL_NAME as SANDBOX_FACING_NAME } from "./execution-plane";

/** Provider built-in tool kinds; never a function tool or an MCP server. */
export type StepBuiltinToolType = "shell" | "container_skills" | "web_search" | "sandbox_execution";
const STEP_BUILTIN_TOOL_TYPES: readonly string[] = Object.freeze(["shell", "container_skills", "web_search", "sandbox_execution"]);
/** The kinds a model step inside an optional step gets: only those that read (cinatra#6415). The others run code or
 * touch files; the container of the skills brings the provider's own code execution. The skill reader passes every
 * policy, and without the container the skills arrive as instruction text. */
export const READ_ONLY_STEP_BUILTIN_TOOLS: readonly StepBuiltinToolType[] = Object.freeze(["web_search"] as const);
/** Provider-neutral offer ceiling. A missing policy is never an empty allowlist. `tools` matches
 * by name; `builtinTools` admits a built-in tool by its kind only, so a function tool or an MCP
 * tool never passes it by a colliding name. */
export type StepToolOfferPolicy =
  | { readonly kind: "undeclared" }
  | { readonly kind: "declared"; readonly tools: readonly string[];
      readonly builtinTools?: readonly StepBuiltinToolType[];
      readonly ownServer?: (server: LlmMcpServerTool) => boolean };
export function intersectStepToolNames(
  offered: readonly string[], policy: StepToolOfferPolicy,
): string[] {
  if (policy.kind === "undeclared") return [...new Set(offered)];
  if (policy.kind !== "declared" || !Array.isArray(policy.tools) ||
      policy.tools.some((t) => typeof t !== "string" || t.length === 0) ||
      (policy.builtinTools !== undefined && (!Array.isArray(policy.builtinTools) ||
        policy.builtinTools.some((t) => !STEP_BUILTIN_TOOL_TYPES.includes(t))))) {
    throw new Error("step_tool_offer_policy_invalid");
  }
  return [...new Set(offered)].filter((t) => policy.tools.includes(t));
}
/** All ABIs get a nonempty intersection or no server, never unrestricted []. */
export function restrictMcpServerOffer<T extends { allowedTools?: string[] | null }>(
  server: T, offeredNames: readonly string[] | null, policy: StepToolOfferPolicy,
): T | null {
  if (policy.kind === "undeclared") return server;
  if (!offeredNames) return null; // Unknown catalog/ABI cannot preserve a ceiling.
  const initial = server.allowedTools == null ? offeredNames :
    offeredNames.filter((n) => server.allowedTools!.includes(n));
  const names = intersectStepToolNames(initial, policy);
  return names.length === 0 ? null : { ...server, allowedTools: names };
}

export type StepToolPolicyInput = { stepToolPolicy?: StepToolOfferPolicy };
/** The ceiling a call inside a run's request frame gets when its caller brings none: no tool. */
const RUN_FRAME_WITHOUT_POLICY: StepToolOfferPolicy = Object.freeze({ kind: "declared" as const, tools: Object.freeze([] as string[]) });
/** cinatra#6456: does the step's policy offer this built-in kind? No policy or an undeclared one offers every kind. */
export function stepOffersBuiltinTool(policy: StepToolOfferPolicy | undefined, kind: StepBuiltinToolType): boolean {
  if (!policy || policy.kind === "undeclared") return true;
  return policy.tools.includes(kind) || policy.builtinTools?.includes(kind) === true;
}
/** cinatra#6456: does this provider take skills through its container (the transport its connector declares)? */
function deliversSkillsByContainer(provider: LlmProvider): boolean {
  try {
    return resolveSkillDeliveryMechanism(provider, declaredSkillDeliveryTransport(provider)) === "container";
  } catch {
    return false; // a refused declaration fails where the delivery is chosen, as before
  }
}
/** cinatra#3745: the ceiling a model call applies. A caller's policy is used as given. A call that
 * brings none inside a run's request frame (a tool handler's own model call, for example) gets the
 * empty ceiling: it is offered no tool and the file-input and batch roads refuse it. Only a call
 * with no run frame keeps the unrestricted offer. */
export function resolveStepToolPolicy(policy: StepToolOfferPolicy | undefined): StepToolOfferPolicy | undefined {
  if (policy != null) return policy;
  return mcpRequestContextStorage.getStore()?.runId ? RUN_FRAME_WITHOUT_POLICY : undefined;
}
/** cinatra#3745: every name a provider adapter offers a built-in tool to the model under. The adapters
 * live in the provider connectors and translate each kind themselves; they cannot be imported here,
 * and the offer filter does not know the target provider. So this one table holds the UNION of the
 * names the connectors' translateTools give each kind (connector pins of
 * cinatra-required-extensions.lock.json and cinatra-dev-extensions.lock.json), and the filter counts a
 * built-in under every one of them (fail closed):
 * - shell: the restricted function "skill_file_read" (OpenAI, without the sandbox or without the
 *   native shell), the function "bash" (the connector with container skills), the function "shell"
 *   (Gemini).
 * - container_skills: the code-execution entry "code_execution", whose server tools the model calls
 *   "bash_code_execution" and "text_editor_code_execution"; OpenAI and Gemini skip the kind.
 * - web_search: the native "web_search"; Gemini skips the kind.
 * - sandbox_execution: the function "sandbox_execute" (every connector; OpenAI without the native
 *   shell) and OpenAI's native "shell".
 * The neutral kind is always counted too. A connector that gives a kind a new name must add it here. */
export const BUILTIN_TOOL_MODEL_FACING_NAMES: Readonly<Record<StepBuiltinToolType, readonly string[]>> = Object.freeze({
  shell: Object.freeze(["shell", SKILL_READ_FACING_NAME, "bash"]),
  container_skills: Object.freeze(["container_skills", "code_execution", "bash_code_execution", "text_editor_code_execution"]),
  web_search: Object.freeze(["web_search"]),
  sandbox_execution: Object.freeze(["sandbox_execution", SANDBOX_FACING_NAME, "shell"]),
});
/** The names that no built-in has. An offer of a built-in's name from a server would suppress the built-in too. */
export function withoutBuiltinToolNames(names: readonly string[]): string[] {
  const builtinNames = new Set(Object.values(BUILTIN_TOOL_MODEL_FACING_NAMES).flat());
  return names.filter((name) => !builtinNames.has(name));
}
/** The names a non-MCP tool is offered to the model under: a function tool's own name; for a
 * built-in, every name of BUILTIN_TOOL_MODEL_FACING_NAMES (and the sandbox's own toolName). */
function modelFacingToolNames(tool: LlmTool): string[] {
  const kind = tool.type;
  if (kind !== undefined && STEP_BUILTIN_TOOL_TYPES.includes(kind)) {
    const names = new Set(BUILTIN_TOOL_MODEL_FACING_NAMES[kind as StepBuiltinToolType]);
    if (kind === "sandbox_execution" && typeof tool.toolName === "string") names.add(tool.toolName);
    return [...names];
  }
  const name = "name" in tool && typeof tool.name === "string" ? tool.name : kind;
  return name ? [name] : [];
}
/** Last filter AFTER every toolbox, skill and execution injection, for every adapter. */
export function restrictStepToolOffers(tools: readonly LlmTool[] | undefined,
  policy: StepToolOfferPolicy | undefined): LlmTool[] | undefined {
  if (!policy || policy.kind === "undeclared") return tools === undefined ? undefined : [...tools];
  // Validate even a zero-tool input; malformed policy must not be ignored.
  intersectStepToolNames([], policy);
  const offered = new Map<string, LlmTool>(); const ambiguous = new Set<string>();
  // Which retained tools carry each model-facing name: function and MCP tools, and built-ins by kind.
  const carriers = new Map<string, { other: number; builtinKinds: Map<string, number> }>();
  const carry = (name: string, builtinKind?: string) => {
    const c = carriers.get(name) ?? { other: 0, builtinKinds: new Map<string, number>() };
    if (builtinKind === undefined) c.other += 1;
    // cinatra#6456: several skill reader shells are one surface (the adapters serve them as one reader).
    else c.builtinKinds.set(builtinKind, builtinKind === "shell" ? 1 : (c.builtinKinds.get(builtinKind) ?? 0) + 1);
    carriers.set(name, c);
  };
  // A name selects one handler when one retained tool carries it. Built-ins of DIFFERENT kinds may
  // share a name of the table: each adapter translates them under distinct names (OpenAI merges the
  // skill shell into the sandbox's native shell), so only the union above makes them meet.
  // cinatra#6456: a skill reader yields a name that an action (a function or MCP tool) carries: the action keeps it,
  // and the reader is left out; the skill-aware orchestration then delivers that reader's skills as instruction text.
  const selectsOne = (name: string, reader = false) => {
    const c = carriers.get(name);
    if (!c) return false;
    if (reader) return c.other === 0 && [...c.builtinKinds].every(([kind, n]) => kind === "shell" || n === 1);
    const builtins = [...c.builtinKinds].filter(([kind]) => kind !== "shell").map(([, n]) => n);
    const total = c.other + builtins.reduce((a, b) => a + b, 0);
    return total === 1 || (c.other === 0 && builtins.every((n) => n === 1));
  };
  const facingNames = new Map<LlmTool, string[]>();
  let readerCount = 0;
  for (const tool of tools ?? []) {
    let retained: LlmTool | null = null; let key: string;
    if (tool.type === "mcp") {
      if (policy.ownServer && !policy.ownServer(tool)) continue;
      // No trustworthy catalog ceiling => suppress the server, never unrestricted [].
      retained = restrictMcpServerOffer(tool, tool.allowedTools ?? null, policy);
      key = `mcp:${tool.serverUrl}:${tool.serverLabel}`;
      if (retained?.type === "mcp") for (const name of retained.allowedTools ?? []) carry(name);
    } else {
      const name = "name" in tool && typeof tool.name === "string" ? tool.name : tool.type;
      const isBuiltin = tool.type !== undefined && STEP_BUILTIN_TOOL_TYPES.includes(tool.type);
      // cinatra#6456: skills always reach the step; the list governs actions. The skill reader shell
      // (read-only: it reads skill files, it runs no command) passes whatever the list says.
      const skillReader = tool.type === "shell";
      const builtin = isBuiltin && (skillReader || policy.builtinTools?.includes(tool.type as StepBuiltinToolType) === true);
      if (!name || !(builtin || intersectStepToolNames([name], policy).length)) continue;
      // Count the tool under EVERY name a provider adapter offers it to the MODEL under (OpenAI sends
      // the skill shell as "skill_file_read", another as "bash", the sandbox is "sandbox_execute"),
      // so a function or an MCP tool of any such name collides with it.
      const facing = modelFacingToolNames(tool);
      facingNames.set(tool, facing);
      for (const n of facing) carry(n, isBuiltin ? tool.type : undefined);
      retained = tool; key = skillReader ? `builtin:shell#${readerCount++}` : isBuiltin ? `builtin:${tool.type}` : `tool:${name}`;
    }
    if (!retained || ambiguous.has(key)) continue;
    if (offered.has(key)) {
      // Never pick an arbitrary same-name function/server/credential on collision.
      offered.delete(key); ambiguous.add(key);
    } else offered.set(key, retained);
  }
  // cinatra#3745: a declared name selects one handler. A name that more than one retained tool
  // carries (a function and an MCP server, two MCP servers, a built-in and a function or an MCP tool
  // of one of its model-facing names, or two tools of one kind) is ambiguous: no tool keeps it, and a
  // server left with no name is not offered. Never pick one of them.
  const result: LlmTool[] = [];
  for (const tool of offered.values()) {
    if (tool.type === "mcp") {
      const names = (tool.allowedTools ?? []).filter((n) => selectsOne(n));
      if (names.length) result.push({ ...tool, allowedTools: names });
    } else if ((facingNames.get(tool) ?? []).every((n) => selectsOne(n, tool.type === "shell"))) result.push(tool);
  }
  return result.length ? result : undefined;
}

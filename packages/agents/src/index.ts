import "server-only";

export {
  createAgentTemplate,
  readAgentTemplates,
  readAgentTemplateById,
  updateAgentTemplate,
  createAgentVersion,
  readAgentVersionById,
  readAgentVersionsByTemplate,
  createAgentRun,
  updateAgentRunStatus,
  updateAgentRunTraceId,
  readAgentRunById,
  readAgentRunsByTemplate,
  readRunCoOwners,
  createAuditEvent,
  readAuditEventsByReviewTask,
  createRegistryEntry,
  readRegistryEntries,
  readRegistryEntryById,
  readRegistryEntriesByTemplate,
  readAllRegistryEntries,
  updateRegistryEntryStatus,
  createShareBinding,
  readShareBindingsForEntry,
  updateShareBinding,
  createAgentFork,
  readForksByEntry,
  readForkedTemplates,
  readTemplatesWithActivity,
  readAllAgentBuilderTemplates,
  readLatestRunPerTemplate,
  checkRegistryPermission,
  appendAgentRunMessage,
  readAgentRunMessages,
  updateAgentRunTitle,
  readAgentRunsBySourceId,
  findMostRecentRunBySource,
  readPublishedAgentTemplates,
  isAgentPubliclyDiscoverable,
  readAllAgentTemplatesWithPackageName,
  readInstalledAgentTemplates,
  updateAgentTemplatePackageVersion,
  readAgentRunByTaskId,
  readAgentRunByContextId,
  readAgentRunByTokenHash,
  readAgentRunTokenHashById,
  setAgentRunTokenHash, setAgentRunConnectorInstanceBinding,
  updateAgentRunA2ATaskId,
  updateAgentRunA2AContextId,
  readAgentRunsByParent,
  readAgentRuns,
  resolveRunCoOwnerUserIds,
} from "./store";

export type {
  AgentTemplateRecord,
  AgentVersionRecord,
  AgentRunRecord,
  CreateAgentTemplateInput,
  CreateAgentVersionInput,
  CreateAgentRunInput,
  CompiledStep,
  ApprovalPolicy,
  AuditEventRecord,
  CreateAuditEventInput,
  RegistryEntryRecord,
  CreateRegistryEntryInput,
  ShareBindingRecord,
  CreateShareBindingInput,
  AgentForkRecord,
  CreateAgentForkInput,
  AgentRunMessageRecord,
  AgentRunMessageBody,
  CreateAgentRunMessageInput,
} from "./store";

// ---------------------------------------------------------------------------
// Typed agent contract primitives
// ---------------------------------------------------------------------------
export type {
  CinatraAgentSpec,
  CinatraHandoff,
  CinatraTool,
  CinatraAgentProvider,
} from "./spec";

export {
  readAgentRunRowForOrgWriteAuthority,
  type AgentRunRowForOrgWriteAuthority,
} from "./org-write-run-row";
export { jsonSchemaToZod } from "./json-schema-to-zod";

export { createAgentsModule, createAgentsModule as createAgentBuilderModule } from "./integration/module";
export { readReadableRunIds } from "./readable-run-ids";
export { resolveCallerPlatformRole, resolveStartProbeRoleHints, roleHintsFromActorEnvelope } from "./frame-role-hints";
export { withRunAccess } from "./run-access";
export { createAgentsPrimitiveHandlers, createAgentBuilderPrimitiveHandlers } from "./mcp/handlers";
export { registerAgentBuilderPrimitives } from "./mcp/registry";
export { sanitizePackageNameToToolName, setLiveAgentManifestProvider } from "./mcp/agent-tools-registry";
export type { LiveAgentManifestProvider } from "./mcp/agent-tools-registry";
// Run human-wait notifier seam (cinatra #1559 / notifications epic E9). The host
// injects the durable-notification write path via `setRunWaitNotifier`;
// `transitionRunStatus` drives it on every human-gate enter/leave.
export {
  setRunWaitNotifier,
  classifyRunWaitTransition,
} from "./run-wait-notifier";
export type {
  RunWaitNotifier,
  RunHumanWaitReason,
  RunWaitClassification,
} from "./run-wait-notifier";
// Human-wait PRESENTATION discriminator: input pause vs genuine review gate.
// Semantic (reads the interrupt, not the status/reason enum) and shared by the
// run-card badge and the host's awaiting-human notification builder, so the two
// surfaces can never disagree about what a run is waiting for. Also reachable
// as the `@cinatra-ai/agents/run-surface-status` leaf subpath, which the pure
// notification builder uses to stay off this index's import graph.
export {
  classifyRunWaitInterrupt,
  waitNotificationLandsInConversation,
  isSetupInterruptTaskId,
  runStatusBadgeLabel,
  AWAITING_INPUT_BADGE_LABEL,
  SETUP_GATE_TASK_ID_PREFIX,
} from "./run-surface-status";
export type {
  RunWaitInterruptKind,
  RunWaitInterruptDescriptor,
} from "./run-surface-status";
export {
  runAgentBuilderExecutionJob,
  assertOrchestratorReady,
  // Sentinel error + backoff helper consumed by the BullMQ dispatcher in
  // src/lib/background-jobs.ts, which catches and re-queues the job via
  // job.moveToDelayed when the trigger gate is closed.
  TriggerGateClosedError,
  gateBackoffMs,
  // cinatra#1940 P3 (Decision 1, worker-start row) — the archived-org park
  // sentinel, caught by the SAME background-jobs-registry.ts dispatcher via
  // job.moveToDelayed (flat 15-minute re-delay, no gateAttempt counter).
  OrgArchivedFreezeError,
  ORG_ARCHIVED_FREEZE_DELAY_MS,
  // cinatra#2485 C (fire-time scope recheck) — the UNREADABLE-check park
  // sentinel, caught by the same dispatcher branch as the archived-org park.
  // A denial fails the run; an unreadable check parks and retries.
  ScopeRecheckUnavailableError,
  SCOPE_RECHECK_UNAVAILABLE_DELAY_MS,
  // cinatra#3007 — the UNRECORDABLE-hold sentinel and its cap. The recovery is
  // queued where the sentinel is RAISED, not where it is caught, so every path
  // that reaches an unrecordable hold converges the same way. The dispatcher
  // re-enters that same delivery in place only when the raise could not queue
  // it; at the cap nothing re-delivers, and the run is never landed terminal.
  ProducedReviewHoldUnpersistedError,
  MAX_PRODUCED_REVIEW_HOLD_PARKS,
  // The ONE run→immutable-snapshot pin classifier (cinatra#1040 S5/S7). The
  // `/api/llm-bridge` execution-environment seam resolves a run's pinned
  // recipe through THIS function so there is exactly one definition of "this
  // run is pinned" — a `versionId`-ONLY row is the INERT pin the worker has
  // never honored, and a REQUIRED pin whose snapshot cannot be served throws
  // rather than falling back to live.
  resolvePinnedRunSnapshot,
  PinnedRunSnapshotUnreachableError,
  // THE DEFAULT ROAD's runner-slot registrar (cinatra#3029). Boot-only: the
  // system-loops seed phase registers the pickup core into the slot the terminal
  // path reads, so the pickup core never enters a locked route's graph.
  registerDefaultRoadPickupRunner,
} from "./execution";
export type { DefaultRoadPickupRunner } from "./execution";
export type { PinnedRunSnapshotFields, PinnedVersionRow } from "./execution";
// #1193 run-token carrier — the ONE place a first-party WayFlow dispatch or
// resume mints + persists a per-run credential and puts the RAW token on the
// wire (initial message text for a dispatch, message metadata for a resume).
export {
  mintResumeRunTokenMetadata,
  buildInitialMessagePayloadWithRunToken,
} from "./wayflow-run-token-carrier";
// Compile-time side-effects inference for the trigger gate and UI.
export {
  collectGatedSteps,
  deriveTriggerMode,
  inferStepSideEffects,
  SIDE_EFFECT_PATTERNS,
} from "./trigger-infer-side-effects";
export type {
  GatedStep,
  TriggerMode,
  InferenceCompiledOas,
  InferenceStep,
} from "./trigger-infer-side-effects";
// Trigger gate, schedule, and release job.
export { runAgentRunTriggerReleaseJob } from "./trigger-release-job";
export { dropOldWaitingConversations } from "./run-transition";
export {
  scheduleTrigger,
  cancelTriggerSchedule,
  type ScheduleTriggerArgs,
  type ScheduleResult,
  type CancelTriggerArgs,
} from "./trigger-schedule";
export { isTriggerReleased, markTriggerReleased } from "./trigger-gate";
// Run-duration estimation combines history and LLM analysis tiers. The
// first-step form calls estimateRunDuration server-side and passes the result
// into the client component for the "Preparation usually takes …" banner.
export {
  estimateFromHistory,
  estimateFromCompiledOas,
  estimateRunDuration,
} from "./trigger-duration-estimate";
export type {
  DurationEstimate,
  DurationSource,
  ConfidenceLevel,
  EstimateRunDurationArgs,
} from "./trigger-duration-estimate";
// Actor-aware trigger CRUD service. MCP handlers and internal callers import
// these directly to avoid going through the server-action wrappers in
// run-actions.ts.
export {
  setRunTriggerForActor,
  getRunTriggerForActor,
  deleteRunTriggerForActor,
  type TriggerActorContext,
  type SetTriggerForActorArgs,
  type SetTriggerForActorResult,
  type GetTriggerForActorResult,
  type DeleteTriggerForActorResult,
} from "./trigger-service";
export {
  buildLedgerFromChildren,
  OrchestratorLedgerSchema,
  OrchestratorLedgerEntrySchema,
  TERMINAL_STATUSES,
  cancelOrchestratorRun,
} from "./orchestrator-execution";
export type {
  OrchestratorLedger,
  OrchestratorLedgerEntry,
} from "./orchestrator-execution";
export { compileWorkflow } from "./compiler";
export {
  approveReviewTask,
  rejectReviewTask,
  forkRegistryEntry,
  runFromRegistry,
  updateBindingPermission,
  addShareBinding,
  recompileAgentTemplate,
  rollbackAgentTemplate,
} from "./actions";
// Auth-neutral approval helper for external /api/a2a/resume callers.
export { approveReviewTaskInternal } from "./review-task-actions";
export { publishCallAllowed } from "./publish-decision-actions";
// NB: the generic artifact-review GATE store (cinatra#1796, epic #1620 S13) is
// intentionally NOT re-exported from this barrel — it imports the host review
// cores (@/lib/artifacts/artifact-review-*), so barrelling it would grow the
// reachable first-party graph of every route that imports @cinatra-ai/agents
// (the route-graph dev-perf ratchet). It ships as a dedicated SUBPATH export
// `@cinatra-ai/agents/artifact-review-gate-store` (the auditor-snapshot-store
// precedent); its in-package callers (the reviewer execution) import it
// relatively.
export { importAgentTemplate } from "./import-export-actions";
export { createLocalAgentTemplateVersion, type LocalAgentTemplateSeed } from "./local-agent-template";
export {
  installRegistryPackage,
  updateRegistryPackage,
  uninstallRegistryPackage,
} from "./actions";
export { installAgentFromPackage } from "./install-from-package";
export { installAgentPackageWithDependencies } from "./install-package-with-dependencies";
// #157: saga-owned-fan-out context. The batch saga enters this around its
// member-install sequence so the agent handler installs root-only (the saga
// owns the dependency fan-out) instead of running the second registries
// dep-resolver.
export {
  withSagaOwnedFanout,
  isSagaOwnedFanoutActive,
} from "./saga-install-context";
export type {
  InstallAgentFromPackageInput,
  InstallAgentFromPackageResult,
} from "./install-from-package";
export type {
  InstallAgentPackageWithDependenciesInput,
  InstallAgentPackageWithDependenciesResult,
} from "./install-package-with-dependencies";
// WayFlow hot-reload client.
export { triggerWayflowReload } from "./wayflow-reload-client";
export type { ReloadResult, ReloadReport } from "./wayflow-reload-client";
// Install-time disk materialization.
export {
  materializeAgentPackageToDisk,
  backfillPublishedMarkers,
  PUBLISHED_MARKER_FILENAME,
  commitMaterialize,
  rollbackMaterialize,
  withInstallLock,
  withGlobalExtensionLifecycleLock,
} from "./materialize-agent-package";
export type { MaterializeResult, BackfillResult } from "./materialize-agent-package";
export {
  buildAgentPackageFiles,
  type AgentPackageFiles,
  type BuildAgentPackageInput,
} from "./verdaccio/package-files";
export {
  CINATRA_AGENT_PACKAGE_TYPE,
  CINATRA_AGENT_MANIFEST_VERSION,
  AGENT_PACKAGE_FORMAT_VERSION,
  parseAgentPackageManifest,
  parseAgentPackagePayload,
  isAgentPackageManifest,
  agentPackageRiskLevelSchema,
  evaluateProducesMaterializationContract,
  ARTIFACT_PRODUCES_ENFORCEMENT,
  type AgentPackageManifest,
  type AgentPackagePayload,
  type CinatraAgentPackageMetadata,
} from "./verdaccio/package-contract";
export {
  loadVerdaccioConfig,
  requireVerdaccioConfig,
  requireVerdaccioToken,
  type VerdaccioConfig,
} from "./verdaccio/config";
export {
  publishAgentPackage,
  deprecateAgentPackageVersion,
  setRegistryDistTag,
  type PublishAgentPackageInput,
  type PublishAgentPackageResult,
} from "./verdaccio/client";

// Read-side registry client, resolver, lockfile, and install-tree helpers from
// @cinatra-ai/registries. Re-export under public names (extract/list/get) and
// Agent*Error aliases for existing callers.
export {
  listAgentPackages,
  getAgentPackage,
  extractAgentPackage,
  cleanupExtractedAgentPackage,
  resolveDependencyTree as resolveAgentDependencyTree,
  PluginDependencyCycleError as AgentDependencyCycleError,
  PluginDependencyConflictError as AgentDependencyConflictError,
  PluginDependencyResolutionError as AgentDependencyResolutionError,
  PluginDependencyLimitError as AgentDependencyLimitError,
  PluginDependencyScopeError as AgentDependencyScopeError,
  installResolvedTree,
  LOCKFILE_VERSION,
  readLockfile,
  writeLockfile,
  lockfileFromTree,
  stableStringifyLockfile,
  lockfileShapeSchema,
} from "@cinatra-ai/registries";
export type {
  AgentPackageSummary,
  AgentPackageDetail,
  ResolvedNode,
  DependencyTree,
  FetchPackument,
  Packument,
  PackumentVersionEntry,
  InstallSideEffect,
  LockfileShape,
} from "@cinatra-ai/registries";

export { VersionHistoryPanel } from "./version-history-panel";
export { VersionHistoryPage } from "./version-history-page";
export { VersionDiffView } from "./version-diff-view";
export { RollbackButton } from "./rollback-button";

// FIVE names are NOT re-exported here (cinatra#2861, route-graph ratchet):
// `RegistryPermissionsScreen`, `RegistryEntryDetailSections`,
// `agentPluginScreens`, `AgentBuilderInstanceSetupScreen` and
// `AgentBuilderInstancePermissionsScreen`. They are the one edge that put
// `./screens` and `./instance-screens` — and through them
// `verification-summary-card.tsx` — on every route that imports anything from
// this bare barrel, whether or not it wanted the screens. Every real consumer
// already reaches them through the `@cinatra-ai/agents/screens` subpath
// (`plugins-registry.tsx`,
// `configuration/marketplace/[scope]/[name]/page.tsx`); none of the five had a
// consumer left importing it from the bare specifier, so the re-export was
// pure graph weight with nothing depending on it.
export {
  ASSISTANT_A2A_PUBLICATION_ERROR,
  assertNotAssistantPublication,
  isAssistantPublicationAttempt,
  excludeAssistantTemplates,
} from "./a2a-publication-guard";
export { readAgentTemplateBySlug, slugifyAgentTemplateName } from "./store";
export { readAgentTemplateByPackageName, setAgentTemplatePackageName, seedCodeBasedAgentIoSpec, deleteAgentTemplate } from "./store";
// Built-in assistant-agent registration (#1037 P1.3).
export {
  upsertBuiltInAssistantAgentTemplate,
  readAssistantConfigByPrincipalId,
  BUILT_IN_CINATRA_ASSISTANT_TEMPLATE_ID,
  BUILT_IN_WORDPRESS_ASSISTANT_TEMPLATE_ID,
  BUILT_IN_WORDPRESS_ASSISTANT_PACKAGE_NAME,
  BUILT_IN_DRUPAL_ASSISTANT_TEMPLATE_ID,
  BUILT_IN_DRUPAL_ASSISTANT_PACKAGE_NAME,
} from "./store";
export { readHitlPromptsForRun, updateHitlPromptExcluded, readNonExcludedAgentIdsForRun, readAllHitlPromptsForRun } from "./store";
export { runSkillAutosaveOnRunCompletion } from "./skill-autosave";
export type { HitlPromptRecord } from "./store";
// External A2A template helpers for composite-key upsert and lookup.
export {
  upsertExternalAgentTemplate,
  renameExternalAgentTemplateRemoteId,
  readAgentTemplateByConnectorAndRemoteId,
  findSavedConnectionForAgentUrl,
  deleteExternalAgentTemplatesByConnectorSlugExcept,
  deleteExternalAgentTemplatesByConnectorSlug,
} from "./store";
export { resolveDefaultOrgId } from "./store";
export {
  createAgentTemplateVersion,
  readLatestAgentTemplateVersion,
  readAgentTemplateVersions,
  readAgentTemplateVersionById,
  readAgentTemplateVersionBySemver,
  computeSnapshotContentHash,
  diffSnapshots,
  buildSnapshotFromTemplate,
  createAgentTemplateVersionIfChanged,
  determineBumpType,
  rollbackAgentTemplateToVersion,
} from "./store";
export type {
  AgentTemplateVersionRecord,
  AgentTemplateVersionSnapshot,
  AgentTemplateVersionListPage,
  ReadAgentTemplateVersionsOptions,
} from "./store";
// Project-agent L1 declared-environment surface (exec-plane S3,
// cinatra#1708): normalization to the SAME internal type packaged agents
// resolve to, plus the pinned-snapshot-first per-run resolution rule.
export {
  normalizeProjectAgentEnvironment,
  resolveRunExecutionEnvironment,
  type ResolvedRunEnvironment,
  type ResolvedRunEnvironmentSource,
} from "./execution-environment";
// Per-agent execution CONFIGURATION model (exec-plane S3 slice B,
// cinatra#1708): authority resolution (manifest vs config), the fail-closed
// editor-submission parser, and the starter templates.
export {
  EXECUTION_ENVIRONMENT_STARTER_TEMPLATES,
  assertStarterTemplatesValid,
  countDeclaredEntries,
  environmentToEditorText,
  parseAgentExecutionConfigSubmission,
  resolveAgentEnvironmentAuthority,
  serializeExecutionEnvironmentForStorage,
  splitEnvironmentEntries,
  type AgentExecutionConfig,
  type AgentExecutionConfigSubmission,
  type ExecutionEnvironmentAuthority,
  type ExecutionEnvironmentStarterTemplate,
  type ResolvedAgentEnvironment,
} from "./execution-config";
export { writeAgentExecutionConfig } from "./execution-config-store";
export {
  createAgentRunPendingInput,
  updateAgentRunInputParams,
  readLatestAgentVersionIdForTemplate,
  transitionRunStatus,
  RunTransitionError,
  TERMINAL_RUN_STATUSES,
  updateAgentRunMeta,
  readChildRunHitlContext,
} from "./store";
export type { AgentRunStatus, ChildRunHitlContext } from "./store";
export { updateAgentType } from "./actions";
export { ensureAgentPackage, ensureAgentPackageFromGitFile } from "./ensure-agent-package";
export {
  triggerAgentRun,
  createPendingRunForZeroInputTemplate,
  type TriggerAgentRunArgs,
  type TriggerAgentRunResult,
  type CreatePendingRunArgs,
  type CreatePendingRunResult,
  resetAgentRun,
  type ResetAgentRunArgs,
  type ResetAgentRunResult,
} from "./run-actions";
export { StartNewRunButton } from "./run-completion-affordances";
export type { StartNewRunButtonProps } from "./run-completion-affordances";
export { getFieldRendererContextForAgentBuilderAction } from "./server-actions";
export {
  sendAgentBuilderMessage,
  getAgentBuilderTask,
  type TaskSnapshot,
  type HitlContext as A2ATaskHitlContext,
} from "./a2a-actions";
// Shared pending_approval HITL-context derivation — used by the REST run
// polling route AND the A2A snapshot path above (single source of truth).
export { deriveRunHitlContext, runWaitsForDecision, type HitlContext } from "./hitl-context";
// The run-start recommendation hold ON THE WIRE (cinatra#2568, epic #2564 S4):
// the live-state snapshot a late subscriber is reconstructed from, and the
// stale-hold discriminator the SSE route filters replayed history with. The
// PARK is the authority — these two are how the wire is kept honest about it.
export {
  buildRecommendationHoldRetirement,
  declaresLifecycleInteraction,
  deriveRecommendationHoldInterrupt,
  deriveRecommendationHoldSnapshot,
  readRecommendationHoldFromEvent,
  recommendationHoldThreadId,
  type RecommendationHoldRefPayload,
  type RecommendationHoldSnapshot,
} from "./recommendation-hold";
// Run name lives on agent_runs.title; field validation happens at the
// dispatcher's setup loop using the inputSchema directly.

export {
  fieldRendererRegistry,
  type FieldRendererEntry,
  type FieldRendererProps,
  type FieldRendererCondition,
  type FieldRendererContext,
} from "./field-renderer-registry";
export { ensureDefaultFieldRenderersRegistered } from "./register-default-renderers";

// Grouped setup form renderer.
export {
  GroupedSetupFormRenderer,
  isGroupedSetupFormField,
} from "./grouped-setup-form-renderer";

// Agent-builder identity table — the single authority for every
// `@cinatra-ai/agent-builder:<id>` x-renderer / skill / object-type id routed
// within @cinatra-ai/agents (identity-surface ruling). Sourced from the pure,
// environment-neutral ./agent-builder-ids module (NOT through the client
// renderer barrel), so importing an id never pulls a client/server graph in.
export {
  AGENT_BUILDER_ID_SCOPE,
  AGENT_TEMPLATE_TYPE_ID,
  GROUPED_SETUP_FORM_RENDERER_ID,
  SCHEMA_FIELD_FALLBACK_RENDERER_ID,
  PERSONAL_SKILL_RENDERER_ID,
  SKILL_SELECTOR_RENDERER_ID,
  TRIGGER_WAIT_STATUS_RENDERER_ID,
  COMPILER_AGENTIC_SKILL_ID,
} from "./agent-builder-ids";

// ---------------------------------------------------------------------------
// Tier 2a Selective Override Registry
// ---------------------------------------------------------------------------
export {
  agentUIOverrideRegistry,
  type AgentUIOverrideEntry,
  type AgentUIOverrideRendererProps,
  type AgentUIEventType,
} from "./agent-ui-override-registry";
// The compiler does not emit x-setup-steps; field collection happens via
// per-field AG-UI INTERRUPTs.

// ---------------------------------------------------------------------------
// Orchestrator screen surface (data layer)
// ---------------------------------------------------------------------------
export { buildSubAgentNodes } from "./orchestrator-readiness";
export type { SubAgentNodeData, SubAgentDisplayStatus } from "./orchestrator-readiness";

// ---------------------------------------------------------------------------
// Orchestrator run panel, sub-agent node, and server actions
// ---------------------------------------------------------------------------
export { OrchestratorRunPanel } from "./orchestrator-run-panel";
// ---------------------------------------------------------------------------
// Orchestrator RSC screens (sole owner of OrchestratorRunScreen)
// ---------------------------------------------------------------------------
export { OrchestratorRunScreen } from "./orchestrator-screens";
export type { OrchestratorRunPanelProps } from "./orchestrator-run-panel";
export { SubAgentNode } from "./orchestrator-sub-agent-node";
export type { SubAgentNodeProps } from "./orchestrator-sub-agent-node";
export {
  cancelOrchestratorAction,
  revalidateOrchestratorStatusAction,
  resumeStoppedOrchestratorAction,
} from "./orchestrator-actions";

// `OrchestratorStepperPanel` is NOT re-exported here (cinatra#6267, route-graph
// ratchet), for the reason the five screens above are not: no consumer imports
// it from this bare barrel (the run page reaches it through
// `./instance-screens`), and the re-export put the stepper, and the step
// surface mount it draws, on every route that imports anything from here.

// ---------------------------------------------------------------------------
// AgentAuthPolicy framework.
// ---------------------------------------------------------------------------
export {
  enforceRunAccess,
  buildActorContextFromPrimitive,
  checkConnectorAccess,
  DEFAULT_AGENT_AUTH_POLICY,
  AgentAuthPolicySchema,
  AgentAuthPolicyVisibilitySelectionSchema,
  normalizeVisibilitySelection,
  isExactlyOwner,
  OPERATION_PERMISSION,
} from "./auth-policy";
export type {
  AgentAuthPolicy,
  AgentAuthPolicyVisibility,
  AgentAuthPolicyVisibilitySelection,
  RunAccessOperation,
  RunForAccessCheck,
  ActorRoleHints,
} from "./auth-policy";

// ---------------------------------------------------------------------------
// Extension lifecycle store helpers for usage predicates and dependency cascade.
// ---------------------------------------------------------------------------
export {
  countRunsForTemplate,
  // Batch SQL aggregation keeps catalog screens from issuing N+1 calls.
  countRunsForTemplates,
  readActiveExtensionTemplates,
  readArchivedExtensionTemplates,
  readAgentTemplatesDependingOn,
} from "./store";
// Destructive helper for extensionRegistry.forceDelete. NOT for general use;
// bypasses RESTRICT FKs. Its own vertical slice (see that module's header).
export {
  MAX_REPORTED_TEARDOWN_RUN_IDS,
  removeReferencingRunRows,
} from "./store-force-delete-runs";

// ---------------------------------------------------------------------------
// Origin JSONB helpers.
// readAgentTemplateOrigin: used by resolveInstallEnvironment to route install.
// updateAgentTemplateOrigin: called by every publish path after successful publish.
// ---------------------------------------------------------------------------
export {
  readAgentTemplateOrigin,
  updateAgentTemplateOrigin,
} from "./store";
export type { ExtensionOrigin, AgentDependencyMap, AgentDepValue } from "./schema";
export { flattenAgentDependencyRanges } from "./schema";

// ---------------------------------------------------------------------------
// LLM provider/model/capability policy. Re-exported so downstream consumers can
// import from `@cinatra-ai/agents` without reaching into package internals.
// ---------------------------------------------------------------------------
export {
  LLM_PROVIDERS,
  LLM_CAPABILITIES,
  ALLOWED_MODEL_IDS,
  allowedModelIdsFor,
  defaultModelIdFor,
  OasCinatraLlmSchema,
  canProviderSatisfyCapability,
  providersForCapability,
  describeCapabilityRequirement,
} from "./llm-provider-policy";
export type {
  LlmProvider,
  LlmCapability,
  OasCinatraLlm,
} from "./llm-provider-policy";

// llm-providers S1 (#1712) — the versioned provider *declaration* model and the
// fail-closed live resolver (declaration ∩ activated surface ∩ adapter
// readiness). The readers above answer from the ACTIVATED declarations
// (cinatra#5115). Lives in
// `llm-provider-policy` (the pure policy leaf) so it adds no new module to a
// route's reachable first-party graph.
export {
  LLM_PROVIDER_ABI_VERSION,
  NATIVE_MCP_STATUSES,
  MCP_APPROVAL_MODES,
  LlmProviderDeclarationSchema,
  declarationSatisfiesCapability,
  resolveEffectiveProviderCapability,
} from "./llm-provider-policy";
export type {
  NativeMcpStatus,
  McpApprovalMode,
  LlmProviderDeclaration,
  LlmProviderCapabilities,
  LlmProviderModels,
  LlmProviderNativeMcp,
  EffectiveCapabilityFactors,
} from "./llm-provider-policy";

// Read an installed agent's declared LLM-provider requirement (the OAS
// `metadata.cinatra.llm` block) from the runtime mount — the ratified
// LLM-provider dependency vocabulary consumed by the host run-enqueue preflight
// (cinatra#1062).
export { readLlmRequirementFromMount } from "./read-llm-requirement-from-mount";

// ---------------------------------------------------------------------------
// Re-export deterministic scanners so `/api/oas-lint/scan-all` can run them on
// behalf of `@cinatra-ai/lint-policy-agent`. Re-export normalizeReviewFindings
// and the authorized-source allowlist so the merge step can enforce blocker authority.
// ReviewFinding types are part of the public review-contract surface.
// ---------------------------------------------------------------------------
export {
  scanOasForLiteralSecrets,
  scanOasForUntrustedUrls,
  scanOasForLlmBridgeWiring,
  scanOasForLlmMetadata,
  scanOasForStartNodeInputsWithoutRequired,
  scanOasForPackageVersionSync,
  scanAgentForRequiredLicense,
  normalizeReviewFindings,
  BLOCKER_AUTHORIZED_SOURCES,
} from "./validate-agent-json";
export type {
  ReviewFinding,
  ReviewFindingSeverity,
  ReviewFindingSource,
} from "./validate-agent-json";
// cinatra#924 — advisory artifact-parity scanner (OAS-RUNTIME-009..012),
// surfaced fleet-wide via /api/oas-lint/scan-all. WARNING-only.
export { scanOasForArtifactParityFindings } from "./validate-oas-runtime-invariants";

// Shared review-merge helper used by the /api/review/merge route and the
// agent_creation_review MCP primitive.
export {
  mergeReviewLanes,
  restampLaneSource,
} from "./review-merge";
export type {
  ReviewLaneSource,
  PerLaneFindings,
  MergedReviewReport,
} from "./review-merge";

// agent_creation_review primitive handler with a deterministic orchestration boundary.
export {
  AGENT_CREATION_REVIEW_PRIMITIVE_NAME,
  handleAgentCreationReview,
} from "./agent-creation-review";
export type {
  AgentCreationReviewInput,
  AgentCreationReviewResult,
} from "./agent-creation-review";

// Re-export the HITL-run visibility filter so the chat runner can build
// per-agent function tools matching exactly the agent set surfaced at /agents.
export {
  selectHitlRunVisibleTemplates,
  templateHasOwnHitl,
} from "./hitl-run-filter";
export type { HitlRunFilterTemplate } from "./hitl-run-filter";

// AuthorDraft typed-artifact contract and strict extractor for the
// @cinatra-ai/author-agent extension. The extractor is the typed-artifact gate:
// the assistant NEVER reinterprets prose into authoring actions.
export {
  extractAuthorDraftFromText,
  AuthorDraftExtractionError,
} from "./author-draft";
export type {
  AuthorDraft,
  AuthorDraftPackage,
  AuthorDraftSkillFile,
  AuthorDraftKind,
  AuthorDraftExtractionErrorCode,
} from "./author-draft";

// Config-driven agent-creation dispatch resolver plus sentinel errors for
// pin-config and dispatch-site abort guards. Reads the agent-creation pin,
// provider, and model configuration.
export {
  resolveAgentCreationDispatch,
  AgentCreationPinConfigError,
  AgentCreationDispatchAbortError,
} from "./resolve-agent-creation-dispatch";
export type {
  ResolvedAgentCreationDispatch,
  AgentCreationPinConfigErrorCode,
  AgentCreationDispatchAbortCode,
} from "./resolve-agent-creation-dispatch";

// STRICT catalog resolver used by `preflightAgentCreation`. Unlike
// `loadReviewerPrompt`'s tolerant fallback, this RETHROWS catalog errors.
export { resolveRequiredCreationSkillIds } from "./resolve-required-creation-skill-ids";
export type { ResolvedLaneSkillSet } from "./resolve-required-creation-skill-ids";

// The author agent's draft, filed as a proposal (cinatra#6322). The chat starts
// the agent holding the `agent-author` role as a run; the run's last flow step
// posts its draft through the passthrough, which hands it here. Only a run of
// that role's package files, through the strict AuthorDraft gate.
export { checkAuthorRunProposal, fileAuthorRunProposal } from "./author-run-proposal";
export type { AuthorRunProposalCheck, AuthorRunProposalOutcome } from "./author-run-proposal";

// The agent-creation-flow package set, derived from the creation skill-lane
// definitions (reviewer lanes + author lane) — consumed by the chat
// explicit-dispatch gate instead of a hand-maintained literal set there.
export { getAgentCreationFlowPackages } from "./creation-flow-packages";

// Hard pre-enqueue preflight. Fails as a configuration error before any
// authoring writes; NEVER a mid-run partial failure. Wired at the top of
// `handleAgentCreationReview` after JSON validation but before the deterministic
// lint pass so preflight failures aggregate into the same blocker stream as
// lint blockers.
export { preflightAgentCreation } from "./preflight-agent-creation";
export type {
  AgentCreationPreflightFailure,
  AgentCreationPreflightResult,
  AgentCreationPreflightInput,
} from "./preflight-agent-creation";

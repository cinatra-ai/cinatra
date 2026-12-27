import { sql } from "drizzle-orm";
import { pgSchema, text, integer, doublePrecision, bigint, boolean, timestamp, index, uniqueIndex, primaryKey, jsonb, check } from "drizzle-orm/pg-core";

// ---------------------------------------------------------------------------
// Extension registry origin coordinates.
// Persisted as a single JSONB column on agent_templates and skill_packages.
// Do NOT add token/password
// fields here; those live in extension_destinations (drizzle-store.ts).
// ---------------------------------------------------------------------------
export type ExtensionOrigin = {
  packageName: string;
  version: string;
  /** null = public registry; opaque key into extension_destinations otherwise */
  destinationId: string | null;
  /** npm scope, e.g. "@cinatra" or "@vendorname" */
  scope: string;
  visibility: "public" | "private";
  /** Self-contained registry URL for install/update/migration */
  registryUrl: string;
  importedFrom?: {
    source: "github" | "zip" | "chat";
    url?: string;
    license?: string;
    licenseAcknowledged?: boolean;
    updatePolicy: "manual" | "auto";
    lastSyncedAt?: string;
  };
};

// Per-connector dependency value carried on the agent_templates.connector_dependencies
// column (JSON-as-text). Widened from a bare `Record<pkg, rangeString>` so a
// projected canonical connector edge carries its `requirement` alongside the
// range. The column stays a UNION for backward compatibility: legacy rows (and
// the legacy `cinatra.connectorDependencies` publish path, which writes bare
// strings) remain valid `string` members, read as `requirement: "required"`.
export type ConnectorDepRequirement = "required" | "optional";
export type ConnectorDepValue = { range: string; requirement: ConnectorDepRequirement };
export type ConnectorDependencyMap = Record<string, string | ConnectorDepValue>;

// Per-sub-agent dependency value carried on the agent_templates.agent_dependencies
// column (JSON-as-text). Widened from a bare `Record<pkg, rangeString>` (cinatra#1058)
// so a projected canonical AGENT edge carries its `requirement` alongside the range —
// the orchestrator-readiness gate needs it to route a missing OPTIONAL sub-agent to
// stop-run-hitl instead of hard-failing the run. The column stays a UNION for backward
// compatibility: legacy rows and REQUIRED edges remain bare `string` members, read as
// `requirement: "required"`; only OPTIONAL edges are persisted as `{ range, requirement }`.
export type AgentDepRequirement = "required" | "optional";
export type AgentDepValue = { range: string; requirement: AgentDepRequirement };
export type AgentDependencyMap = Record<string, string | AgentDepValue>;

/**
 * Flatten an {@link AgentDependencyMap} to bare `package → range` strings — the
 * shape the published packument's `cinatra.agentDependencies` and the A2A agent
 * card carry. Only the RUN-TIME orchestrator-readiness gate needs the union's
 * `requirement`; every EXPORT boundary flattens so the packument / resolver /
 * agent-card contract stays a plain range map (the `requirement` is carried by
 * canonical `cinatra.dependencies`, not this legacy field). (cinatra#1058)
 */
export function flattenAgentDependencyRanges(
  map: AgentDependencyMap,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(map).map(([k, v]) => [k, typeof v === "string" ? v : v.range]),
  );
}

/**
 * Build the published packument's legacy `agentDependencies` field from a
 * template record's stored deps — the null-tolerant flatten used at the
 * registry-publish boundary. An OPTIONAL edge's requirement rides canonical
 * `cinatra.dependencies`, not this legacy range map. Returns undefined when the
 * record has no deps. (cinatra#1058)
 */
export function buildPublishAgentDependencies(
  map: AgentDependencyMap | null | undefined,
): Record<string, string> | undefined {
  return map ? flattenAgentDependencyRanges(map) : undefined;
}

const cinatraSchema = pgSchema(process.env.SUPABASE_SCHEMA?.trim() ?? "cinatra");

// ---------------------------------------------------------------------------
// agent_templates — the user-authored (and LLM-compiled) agent definition
// ---------------------------------------------------------------------------

export const agentTemplates = cinatraSchema.table("agent_templates", {
  id:             text("id").primaryKey(),
  orgId:          text("org_id"),
  // owner_level / owner_id carries the install target chosen by the user via
  // the scope picker. Nullable for rows that have not been backfilled yet.
  ownerLevel:     text("owner_level"),
  ownerId:        text("owner_id"),
  // first_run_at is set by an AFTER-INSERT trigger on agent_runs
  // (drizzle-store.ts migration block). Used by updateAgentTemplate to gate
  // ownership reassignment: once non-null, owner_level/owner_id are locked.
  // NULL on freshly-installed templates and any row inserted before backfill.
  firstRunAt:     timestamp("first_run_at", { withTimezone: true }),
  creatorId:      text("creator_id"),
  name:           text("name").notNull(),
  description:    text("description"),
  sourceNl:       text("source_nl").notNull(),      // natural-language input
  compiledPlan:   text("compiled_plan").notNull(),  // JSON string — array of CompiledStep
  inputSchema:    text("input_schema").notNull(),   // JSON string — zod-compatible parameter defs
  outputSchema:   text("output_schema"),            // JSON string (optional)
  approvalPolicy: text("approval_policy").notNull(),// JSON string — ApprovalPolicy
  status:         text("status").notNull().default("draft"), // draft | published | archived (agent-builder lifecycle)
  // Extension lifecycle state lives canonically in
  // `installed_extension` (read via readEffectiveStatusByPackageNames; written
  // via transitionExtensionByPackageName). The agent-builder `status` column
  // above is unrelated and stays.
  type:           text("type").notNull().default("leaf"), // leaf | proxy | orchestrator
  // Interaction axis (cinatra#1037 P1) — ORTHOGONAL to `type`. 'assistant' = a
  // conversational identity; 'executor' = a bounded task agent (default). The
  // physical column + CHECK invariants were added transformationally by
  // core__0019 (see src/lib/drizzle-store.ts); this ORM declaration is the READ
  // wiring so `$inferSelect` / deserializeTemplate can surface the kind. `.default`
  // keeps it optional on insert (writers omit it → DB default 'executor').
  agentKind:      text("agent_kind").notNull().default("executor"), // assistant | executor
  // Typed assistant sidecar (persona, skillBundle, allowedTools/Agents, modelPrefs, mcp policy) as
  // JSON-as-text. NULL for executor rows; NOT NULL for assistant rows (DB CHECK
  // agent_templates_agent_kind_config_check). Shape + write-time twin in src/lib/assistant-config.ts;
  // physical column added transformationally by core__0019. READ wiring only (writers use raw SQL /
  // normalizeAgentKindConfig; the ORM insert path never sets it). `.default(null)` keeps it optional on insert.
  assistantConfig: text("assistant_config"),
  // 1:1 template<->principal link (#1037 P1.3): the bare text id of the Better Auth
  // public."user" assistant principal a conversational (agent_kind='assistant') template is
  // registered AS. NULL for executor rows. No cross-schema FK (app owns integrity, like
  // assistant_threads.assistant_user_id). Physical column + partial unique index added by core__0054.
  assistantUserId: text("assistant_user_id"),
  taskSpec:       text("task_spec"), // nullable; free-form task specification for LangGraph agents
  packageName:       text("package_name").notNull(), // stable package identity; NOT NULL because vendor/slug routing requires every template to declare an identity.
  packageVersion:    text("package_version"),    // semantic version string
  // Registry origin coordinates, stored as JSONB; null until backfilled.
  origin:            jsonb("origin").$type<ExtensionOrigin | null>(),
  currentVersionId:  text("current_version_id"), // pointer to the active version (null = latest)
  hitlScreens:       text("hitl_screens"),        // JSON string array of namespaced x-renderer IDs this template produces as HITL states
  agentDependencies: text("agent_dependencies"),  // JSON-stringified Record<string,string> of @cinatra/* dep ranges; nullable
  // JSON-stringified Record<string,string> of @cinatra-ai/<x>-connector
  // workspace dep ranges. Nullable; null = no connector dependencies declared on this template.
  // Persisted from `cinatra.connectorDependencies` in the published manifest.
  connectorDependencies: text("connector_dependencies"),
  ioSpec:            text("io_spec"),              // AgentIOSpec JSON; nullable
  hitlRequired:      boolean("hitl_required").notNull().default(false),                        // HITL gate flag
  executionProvider: text("execution_provider").notNull().default("wayflow"),                  // execution runtime provider
  // lg_graph_code: Python StateGraph module emitted by the compiler for
  // execution_provider='langgraph' templates. Nullable — only populated for LangGraph agents.
  // Deployed to LangGraph Server's graph registry on template save/publish.
  lgGraphCode:       text("lg_graph_code"),
  // lg_graph_id: stable identifier used to register/update the graph
  // with LangGraph Server (passed to client.runs.stream(thread_id, graph_id, ...)).
  // Nullable — only populated for execution_provider='langgraph' templates.
  lgGraphId:         text("lg_graph_id"),
  // sourceType: "internal" (Cinatra-built templates) or "external"
  // (A2A server templates dispatched via createExternalA2AClient).
  // NOT NULL DEFAULT 'internal' so all existing rows remain internal.
  sourceType:        text("source_type").notNull().default("internal"),
  // agentUrl: canonical base URL for external A2A servers.
  // Nullable — only populated for source_type='external' rows.
  agentUrl:          text("agent_url"),
  // connectorSlug: Nango connectionId for the saved A2A connector
  // that owns the external agent. Composite upsert key part 1.
  connectorSlug:     text("connector_slug"),
  // remoteAgentId: A2A skill id on the remote server. Composite
  // upsert key part 2 (stable across display-name changes + version bumps).
  remoteAgentId:     text("remote_agent_id"),
  // Trigger gate metadata. Populated by the OAS compiler.
  // triggerMode: "full" (statically analyzable runtime — gate per-step) | "start-only"
  //   (dynamic runtime — gate at run-start only). Nullable for templates compiled
  //   before trigger gates were available.
  triggerMode:       text("trigger_mode"),
  // JSON array of GatedStep objects extracted from approvalPolicy.steps
  // at compile time. Stored as TEXT (JSON-serialized) to match the existing pattern
  // used by other "JSON-as-text" columns in this table (compiledPlan, hitlScreens,
  // agentDependencies). Nullable; default null.
  gatedSteps:        text("gated_steps"),
  // hasArtifactBindings: the locally-persisted binding-presence authority
  // (cinatra#2498). Populated by the OAS compiler (oas-compiler.ts step 10b)
  // at BOTH install (buildAgentTemplateInstallSeed) and recompile
  // (agent_source_compile) time — true when the compiled OAS document
  // declares at least one `outputs[].cinatra.artifact` binding, false when it
  // declares none. The run-completion materializer
  // (src/lib/artifacts/run-artifact-materializer.ts) reads this column FIRST:
  // false short-circuits before any registry read, so a registry outage can
  // never fail a binding-less run's completion. NULLABLE, three-valued ON
  // PURPOSE — null means "unknown" (a legacy row compiled before this column
  // existed; no backfill, see cinatra#2498) and is treated exactly like the
  // pre-#2498 posture: fall through to the registry read, fail closed on an
  // outage. A two-valued column with a default would silently claim "no
  // bindings" for every pre-existing row.
  hasArtifactBindings: boolean("has_artifact_bindings"),
  // artifactBindings: the EXECUTED artifact-binding declaration (cinatra#3208),
  // JSON-as-text exactly as trigger_mode / gated_steps / lifecycle_config are.
  // Carries the normalized `outputs[].cinatra.artifact` bindings the compile
  // that produced THIS template version actually found, together with the typed
  // `cinatra.produces` refs they were validated against (grammar + serializer:
  // artifact-binding.ts). Written by every install/recompile writer in the SAME
  // statement as package_version, so the run-completion materializer's
  // version-pin guard can trust the two together.
  //
  // WHY: until #3208 the materializer re-derived a run's bindings by re-reading
  // the PACKAGE REGISTRY for the run's (package_name, package_version) pair,
  // while execution was bound to this immutable template-version snapshot. When
  // the registry copy of a version diverged from the copy the template was
  // compiled from, the run was materialized against a declaration it never
  // executed and failed AFTER all the model work was done. The materializer now
  // reads THIS column and does not call the registry at all when it resolves.
  //
  // NULLABLE, three-valued ON PURPOSE, exactly like has_artifact_bindings: null
  // means "unknown" — a row compiled before this column existed (no backfill),
  // or a compile that could not see its sibling package.json (so binding <->
  // produces parity was never established) — and falls through to the pre-#3208
  // registry read, preserving that fail-closed posture byte for byte.
  artifactBindings: text("artifact_bindings"),
  // publishingSteps (cinatra#4150): the ids of the flow nodes the compiled OAS
  // declares `metadata.cinatra.publishes: true`, JSON-as-text like gated_steps.
  // Written by the install, import, seed and recompile writers. NULLABLE with no default and no
  // backfill: null = unknown: a row written before this column existed, or by a writer that does not take the list from a compile. A
  // legacy template cannot declare the flag (the key is new), so a reader treats
  // null as "unknown", never as "publishes nothing".
  publishingSteps: text("publishing_steps"),
  // publishRows (cinatra#4150): the publish card's rows per declared node,
  // { [nodeId]: [{ label, input }] }, JSON-as-text, written beside
  // publishingSteps by the same writers. NULLABLE, no default, no backfill:
  // null = unknown, never "no rows".
  publishRows: text("publish_rows"),
  // seededFlowDigest (cinatra#4903): digestOfStoredFlow (store-template-versions.ts)
  // of the flow columns as the bundled seed or the package install wrote them, in
  // the same write. Instance edits (agent_update, recompile) leave it, so a stored
  // flow that no longer matches it was edited on the installation. NULLABLE, no
  // default, no backfill: null = unknown (a row written before the column existed,
  // or by another writer).
  seededFlowDigest: text("seeded_flow_digest"),
  // lifecycleConfig: the agent-manifest LIFECYCLE declarations (cinatra#2038,
  // epic #2037 S0) compiled onto the template trigger-style (like trigger_mode /
  // gated_steps): requestedSkips / producedTypes / repairCapable as JSON-as-text.
  // Nullable; null = the agent declares no lifecycle refinements. Physical column
  // added additively (ADD COLUMN IF NOT EXISTS) by artifact-review-gate-schema.ts + core__0079.
  lifecycleConfig:   text("lifecycle_config"),
  // agentAuthPolicy: template-level AgentAuthPolicy (JSON-as-text). Nullable;
  // null = use DEFAULT_AGENT_AUTH_POLICY. See packages/agent-builder/src/auth-policy.ts.
  agentAuthPolicy:   text("agent_auth_policy"),
  // Per-agent EXECUTION config (exec-plane S3 slice B, cinatra#1708; epic #1705).
  // executionEnvironment: the PROJECT-agent authoring surface for the L1 declared
  // environment — the raw ExecutionEnvironmentSpec as JSON-as-text (the
  // compiled_plan / gated_steps / lifecycle_config convention on this table),
  // read through the SAME fail-closed parser packaged-agent manifests go through
  // so both authoring surfaces resolve to one internal type. Nullable; null = no
  // declared environment (L0).
  executionEnvironment: text("execution_environment"),
  // executionEnabled: the per-agent execution opt-out (epic D4). THREE-valued on
  // purpose — null = inherit the instance/org posture, true = explicitly on,
  // false = explicitly opted out. A DEFAULT would silently re-decide the posture
  // for every pre-slice-B row. Physical columns added additively by core__0085 +
  // the bootstrap DDL mirror in src/lib/drizzle-store.ts.
  executionEnabled:  boolean("execution_enabled"),
  createdAt:         timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt:         timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  createdAtIdx:   index("agent_templates_created_at_idx").on(t.createdAt),
  packageNameIdx: uniqueIndex("agent_templates_package_name_idx").on(t.packageName),
  // Partial UNIQUE index — mirrors the SQL DDL in src/lib/drizzle-store.ts +
  // migration core__0054 (`agent_templates_assistant_user_id_uniq` WHERE
  // assistant_user_id IS NOT NULL): the 1:1 template<->principal link (#1037 P1.3).
  // Name + predicate MUST match the DDL so drizzle-kit introspection treats them as
  // congruent and does not drop/recreate. Executor rows (NULL) are excluded.
  assistantUserIdIdx: uniqueIndex("agent_templates_assistant_user_id_uniq")
    .on(t.assistantUserId)
    .where(sql`assistant_user_id IS NOT NULL`),
}));

// ---------------------------------------------------------------------------
// agent_versions — immutable snapshots published from a template
// ---------------------------------------------------------------------------

export const agentVersions = cinatraSchema.table("agent_versions", {
  id:            text("id").primaryKey(),
  templateId:    text("template_id").notNull(),
  versionNumber: integer("version_number").notNull().default(1),
  contentHash:   text("content_hash").notNull(),
  snapshot:      text("snapshot").notNull(), // full JSON of compiledPlan + toolBindings + approvalPolicy
  createdAt:     timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  templateIdIdx: index("agent_versions_template_id_idx").on(t.templateId),
}));

// ---------------------------------------------------------------------------
// agent_runs — individual executions of a template (draft or versioned)
// ---------------------------------------------------------------------------

export const agentRuns = cinatraSchema.table("agent_runs", {
  id:          text("id").primaryKey(),
  templateId:  text("template_id").notNull(),
  versionId:   text("version_id"),              // nullable — draft runs don't pin a version
  runBy:       text("run_by"),
  status:      text("status").notNull().default("queued"), // queued | running | completed | failed | pending_approval | pending_input
  inputParams: text("input_params").notNull(),  // JSON string
  stepResults: text("step_results"),            // JSON string — array of per-step outputs
  startedAt:   timestamp("started_at", { withTimezone: true }),
  completedAt: timestamp("completed_at", { withTimezone: true }),
  error:       text("error"),
  title:       text("title"),                                                     // nullable; user-given run name
  createdAt:   timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  sourceType:  text("source_type").notNull().default("agent_builder"),            // 'agent_builder' | 'scrape' | 'research' | 'enrichment'
  sourceId:    text("source_id"),                                                 // nullable; config record id for legacy agents
  packageVersion: text("package_version"),                                        // pinned at request time (A2A version pinning)
  // Dual-write bridge for A2A task/run mapping (partial unique index in drizzle-store.ts).
  a2aTaskId: text("a2a_task_id"),
  // A2A context ID for WayFlow resume. fasta2a assigns a contextId per
  // conversation; resume requires sending a new message into the SAME context so the
  // flow continues from the input-required checkpoint rather than starting fresh.
  // Migration: see src/lib/drizzle-store.ts a2a_context_id entry.
  a2aContextId: text("a2a_context_id"),
  // Self-referential link to orchestrator parent run. Nullable, no CASCADE:
  // children survive parent deletion.
  parentRunId: text("parent_run_id"),
  startedByRunId: text("started_by_run_id"), // independent tool starter (#3749), never an orchestrator parent
  // Explicit AG-UI capability marker. Set to true for runs created with AG-UI
  // support. Null for legacy runs (no backfill). Used by AgenticRunPanel
  // to decide: SSE path (agUiEnabled=true) vs. legacy polling path (agUiEnabled=null|false).
  // DB migration: ALTER TABLE cinatra.agent_runs ADD COLUMN ag_ui_enabled boolean;
  agUiEnabled: boolean("ag_ui_enabled"),
  // LangGraph Server thread correlation. Nullable — only set for runs
  // dispatched to LangGraph Server (template.executionProvider === "langgraph").
  // Required for HITL resume: the worker reads this to call
  // client.runs.stream(thread_id, graph_id, { command: { resume: ... } }).
  // Migration: see src/lib/drizzle-store.ts lg_thread_id entry (ADD COLUMN IF NOT EXISTS).
  lgThreadId: text("lg_thread_id"),
  // OTel trace ID correlation. Nullable — set at run start by
  // agentic-execution.ts once a root span is started. Correlates this
  // run record with the full span tree in the cinatra.traces table.
  // Migration: see src/lib/drizzle-store.ts trace_id entry (ADD COLUMN IF NOT EXISTS).
  traceId: text("trace_id"),
  // Server-side timeout. When set, the execution worker self-terminates
  // the run with status 'failed' and error 'timed_out' if elapsed seconds exceed
  // this value. NULL = no timeout (default behavior preserved).
  // Migration: ALTER TABLE cinatra.agent_runs ADD COLUMN IF NOT EXISTS timeout_seconds integer;
  timeoutSeconds: integer("timeout_seconds"),
  // cinatra#1937 (archive S1): per-dispatch execution bookkeeping, written
  // ATOMICALLY with every queued→running status CAS (store.ts). The deadline
  // is DB-clock (`now() + COALESCE(timeout_seconds, 24h-max)`), and a person's
  // answer sets it anew (execution_seconds_left below); the attempt id
  // is minted fresh per dispatch — re-dispatches of the same run get a new
  // one. The archive program's lease math (S4) binds to these; until then
  // they are persisted bookkeeping (the 24h A2A transport abort structurally
  // bounds every dispatch at the default horizon).
  // Migration: see src/lib/drizzle-store.ts (ADD COLUMN IF NOT EXISTS pair).
  executionDeadlineAt: timestamp("execution_deadline_at", { withTimezone: true }),
  // cinatra#7240: the time a run waits for a person is not working time. The
  // status CAS saves here how many seconds the attempt has left when it begins
  // to wait (running→pending_approval, never below 0); the answer
  // (pending_approval→running) sets execution_deadline_at from them and clears
  // them. NULL on every other row. An answer with NULL or 0 sets no deadline,
  // which every reader refuses. While a run waits, its execution_deadline_at
  // still bounds what the attempt may write, but says nothing about the run's
  // end: no recovery may end a waiting run by it.
  // Migration: agentRunExecutionSecondsLeftSchemaQueries (additive, bootstrap).
  executionSecondsLeft: doublePrecision("execution_seconds_left"),
  executionAttemptId:  text("execution_attempt_id"),
  // cinatra#1938 (archive S2): the DURABLE "paused inside a live attempt"
  // marker for the ONE ambiguous wait state, pending_approval (entered both
  // mid-attempt via running→ and pre-dispatch via queued→ setup interrupts).
  // Edge-derived inside the status CAS — no caller flag: running→
  // pending_approval copies the row's own execution_attempt_id in-SQL;
  // queued→pending_approval and every dispatch clear it. Archive leases /
  // run authority treat pending_approval as in-flight ONLY while this equals
  // the current execution_attempt_id (stale or cleared ⇒ parked,
  // fail-closed). pending_input needs no marker: every edge into it is
  // pre-dispatch, including the #1058 human wait (fires from queued).
  // Migration: see src/lib/drizzle-store.ts (ADD COLUMN IF NOT EXISTS).
  humanWaitAttemptId: text("human_wait_attempt_id"),
  // cinatra#5961: THE RECORD THAT THE LATEST LEG OF A RUN'S EXECUTION HAS ENDED.
  // A leg is one stretch of execution that starts with an edge into `running`
  // (a dispatch or a resume claim) and sends one task to the runtime.
  // `execution_leg` counts those starts: the status CAS raises it by 1 on EVERY
  // edge into `running` (every road: they all move the run through that one
  // CAS), in the same statement, and clears `execution_leg_ended_at`.
  // FOUR ROADS WRITE `execution_leg_ended_at`: the worker's first dispatch of a
  // WayFlow run (execution.ts) and, since cinatra#6074, the resume tool,
  // Continue and the publish card's Allow. On each, one handler runs per leg. It
  // is written once the runtime has answered that leg's task in a final state
  // (completed, failed, canceled, rejected, or paused for input) and the handler
  // RETURNED (see WHAT "ENDED" MEANS below); the write lands only while
  // `execution_leg` is still that leg's number, so it never marks a later leg.
  // A handler that throws (an unrecordable review hold, a status write that
  // failed) writes nothing, and the recovery of an unrecordable hold writes
  // nothing either. A resume writes it only when its answer was applied AND the
  // leg before it had recorded its own end (the pause claim reads that): a resume
  // keeps the execution attempt, so an earlier leg whose send failed may still write.
  // NO OTHER ROAD WRITES IT: not the external agent dispatch, not the review-gate
  // resume delivery and its two replays (a replay can overlap the first handler),
  // not the operator's resume of a stopped orchestrator, not the host content
  // editor carrier, not the in-chat send to an external agent (whose run never
  // enters `running`). Each resume still raises the counter and clears the record,
  // so after one of those the column stays NULL and the run reads as "may still write".
  // WHAT "ENDED" MEANS HERE, and no more: the HANDLING OF THE LEG'S ANSWER
  // ended. The runtime answered the leg's task in a final state, and the
  // handler that took that answer returned: the leg's artifacts and their
  // produced-work events are written (the runtime's own tool calls before its
  // answer; the handler's step snapshots, segment receipt, materialization and
  // default-road pickup before its status move), and its status move is
  // decided. So, but for the timed-out tool call named below, nothing of this
  // leg can still write PRODUCED WORK, the rows of `artifact_produced_outbox`
  // and the segment receipt a repair's completion claims. It does NOT say
  // that everything the handler started has settled: the skill autosave a
  // completed run starts (execution.ts) is not awaited and may still save a
  // personal skill after this record, and the terminal Redis
  // stream TTL and the AG-UI interrupt frames are fire-and-forget too; none of
  // them is produced work a repair claims. Nor does it cover a tool call whose
  // request the runtime gave up on (timed out) before it answered: the host may
  // still finish that call's write after this record.
  // It does NOT mean the run is terminal (a paused run's first leg has ended
  // too), and it does NOT cover a worker that died or a send that failed or
  // timed out: then no answer was handled and the column stays NULL.
  // One reader: the repair completer (`runExecutionIsOver`, run-status.ts,
  // cinatra#5961) escalates a repair whose run's execution is over with nothing
  // claimable; an empty record reads as "may still write".
  // Migration: migrations/core/core__0142 (operator twin of the
  // src/lib/drizzle-store.ts bootstrap lines).
  executionLeg: integer("execution_leg"),
  executionLegEndedAt: timestamp("execution_leg_ended_at", { withTimezone: true }),
  // streamed_text: accumulated external A2A peer text output persisted
  // on clean RUN_FINISHED by startExternalSseProxyFromStream (see packages/a2a/src/
  // external-sse-proxy.ts). NULL for: (a) internal LangGraph runs (never emit
  // TEXT_MESSAGE_*), (b) external runs that timed out or errored. The Results tab
  // reads this via initialStreamedText to hydrate after page refresh.
  // Migration: see src/lib/drizzle-store.ts streamed_text entry (ADD COLUMN IF NOT EXISTS).
  streamedText: text("streamed_text"),
  // THE PARK ITSELF, AS A COLUMN (cinatra#3046, fix leg 12). The produced-review
  // park used to live ONLY as an additive key inside this row's own MUTABLE
  // `step_results` JSON, and every other writer of that column sets it WHOLE —
  // so one unrelated write while a run sat parked erased the park with no error
  // and no status change, and every surface then read "not parked" off a
  // genuinely parked row. This column carries the withheld terminal write the
  // park is holding, is written in the SAME guarded transaction as the parked
  // status, and is cleared in the SAME transaction as the terminal write that
  // ends it — so no concurrent `step_results` write can reach it. JSON-as-text,
  // matching `step_results`' own storage. Additive and nullable (the
  // streamed_text precedent); NULL means "not parked on a produced review".
  // Migration: see src/lib/drizzle-store.ts produced_review_park entry.
  producedReviewPark: text("produced_review_park"),
  // cinatra#4150: the publish rows map ({ node: [{ label, input }] }, JSON-as-text) of the template object the worker
  // dispatched this run's current attempt with (the pinned overlay included), written by the queued -> running CAS; a
  // publish decision copies its node's rows from here, so a recompile between dispatch and park never relabels it. null =
  // not recorded (a dispatch before core__0133, or a dispatch road that records none). DDL: drizzle-store.ts + core__0133.
  dispatchPublishRows: text("dispatch_publish_rows"),
  // cinatra#4150: the run's RESET GENERATION. A retry's reset (failed -> pending_input) raises it by 1 in the same
  // compare-and-set, so each attempt a reset starts has its own number. A publish decision stamps it at the park
  // (agent_run_publish_decisions.run_generation) and belongs to the current attempt only while the two are equal.
  // A row from before the column reads 0. DDL: drizzle-store.ts + core__0133.
  resetGeneration: integer("reset_generation").notNull().default(0),
  // authPolicy: per-run override of the template's agentAuthPolicy (JSON-as-text).
  // Nullable; null = inherit from agent_templates.agentAuthPolicy (or DEFAULT_AGENT_AUTH_POLICY).
  authPolicy: text("auth_policy"),
  // Every run-creation entry point resolves an orgId from session, ALS frame,
  // or source-run row before insert.
  orgId: text("org_id").notNull(),
  // Nullable project refinement. The DDL is owned by src/lib/drizzle-store.ts.
  // Read/written by createAgentRun and the run-worker entry that wraps
  // execution in a ProjectContext frame.
  projectId: text("project_id"),
  // Idempotent child-run dispatch. Nullable/additive (DDL in
  // src/lib/drizzle-store.ts). A retried dispatch with the same
  // idempotency_key resolves to the SAME child run.
  idempotencyKey: text("idempotency_key"),
  // Delegated execution-actor snapshot. Captured at instantiate from the
  // requesting user's ActorContext and replayed at run-start re-authorization
  // plus mid-run authz checks. JSON text. NULL for legacy rows (callers fall
  // back to live-session derivation).
  // Migration: ALTER TABLE cinatra.agent_runs ADD COLUMN IF NOT EXISTS
  //   delegated_actor_snapshot text;
  delegatedActorSnapshot: text("delegated_actor_snapshot"),
  // assignment_scope_snapshot (cinatra#2813 S1, epic #2812): the IMMUTABLE
  // assignment scopes this run was created under —
  // {v, orgId, projectId?, teamIds[], originatingHumanUserId?}. Written ONCE
  // by the store on every creation path and never updated; a run whose scope
  // could move is a run whose assignments can change under it. NOT the same
  // thing as delegatedActorSnapshot above (execution identity) and
  // deliberately not reused for it. NULL for pre-migration rows, which
  // resolve to workspace + the durable organization and nothing else.
  // Migration: src/lib/drizzle-store.ts entry + core__0100.
  assignmentScopeSnapshot: jsonb("assignment_scope_snapshot"),
  // launch_scope_anchor (cinatra#2809, per-scope surfaces S3, epic #2806): the
  // IMMUTABLE vantage this run was LAUNCHED from — the closed
  // LaunchScopeAnchorV1 payload, read only by src/lib/launch-scope-anchor.ts.
  // It decides the run's ONE canonical address, which is why it must not be
  // derivable from a column that moves. NULL for a pre-migration row and for
  // every headless / A2A / global writer, which resolves to unanchored and
  // stays on the flat bare route. Deliberately NOT the same thing as
  // assignmentScopeSnapshot above (which scopes assignments, not addresses).
  // Migration: src/lib/drizzle-store.ts entry + core__0102.
  launchScopeAnchor: jsonb("launch_scope_anchor"),
  // WHAT STARTED THIS RUN (cinatra#3450, epic #3248): the producer key the
  // launch fence received, from the inventory `RUN_PRODUCERS` records. Written
  // ONCE at creation by the one creation entry every product road goes
  // through, never inferred from another column, never backfilled and never
  // updated. NULL for a row that predates the column — the honest record of a
  // start nobody wrote down. Deliberately NOT `producer_run_id`, which is a
  // different table's column naming the run that PRODUCED an artifact, and
  // deliberately not a trigger record: the ABSENCE of an `agent_run_triggers`
  // row is the shipped signal for "no schedule chosen yet".
  // Migration: src/lib/drizzle-store.ts entry + core__0107.
  launchProducer: text("launch_producer"),
  // Persisted agent-run OBO scope-ceiling chain (JSON-as-text). Derived at run
  // creation from the LOCKED template owner anchor + org + project launch, and
  // re-derived + containment-checked at MCP-token mint. NULL only for a corrupt
  // anchor (fails closed at mint) or a pre-backfill row. The DDL + backfill are
  // owned by src/lib/drizzle-store.ts.
  oboCeiling: text("obo_ceiling"),
  // run_token_hash: sha256-hex of the dispatch-minted per-run credential
  // (#1193 run-token spine). WRITE-ONLY at the store layer — deserializeRun
  // never surfaces it onto AgentRunRecord, and every run-creation path uses an
  // explicit column whitelist, so a resumed/cloned/child run never inherits a
  // parent's hash. Set only by the dispatcher (setAgentRunTokenHash) before the
  // blocking sendTask. Unique per run via the partial index below.
  // Migration: see src/lib/drizzle-store.ts run_token_hash entry + core__0020
  //   (ALTER TABLE cinatra.agent_runs ADD COLUMN IF NOT EXISTS run_token_hash text).
  runTokenHash: text("run_token_hash"),
  // cinatra#4220: the run's host-derived connector-instance binding, JSON-as-text
  // {connectorKey, instanceId}. Set ONLY by the dispatcher
  // (setAgentRunConnectorInstanceBinding) after the per-instance use gate;
  // write-once; never a run-creation input. Signed into the run's MCP actor
  // token as its pin. Migration core__0122 + agentRunConnectorInstanceBindingSchemaQueries.
  connectorInstanceBinding: text("connector_instance_binding"),
  // dependent_install_id: the installed_extension row id a run executes AS
  // (cinatra#1392 Gap 2). Threaded onto the signed run lineage (ActorContext)
  // so the A2A dispatch seam resolves edge-bound serving against a TRUSTED
  // dependent identity. SERVER-ONLY: written only from the trusted dispatch
  // identity via an explicit column whitelist (never client input). Unlike
  // runTokenHash it IS surfaced by deserializeRun — buildActorContextFromRun
  // reads run.dependentInstallId to carry it onto the ActorContext.
  // Migration: src/lib/drizzle-store.ts dependent_install_id entry + core__0030.
  dependentInstallId: text("dependent_install_id"),
  // human_present: the run-start presence discriminator (cinatra#2067, epic
  // #2037 C3). TRUE only for runs interactively started by a present human from
  // the UI/chat (the run-actions.ts + chat run-start seams); NULL/false for
  // every headless origin (scheduled/recurring triggers, A2A/API dispatch,
  // worker child dispatch). ONLY a human-present run may PARK at the run-start
  // recommendation interception for the confirm/adjust/skip chip-row; a headless
  // run auto-applies and never parks (the S3 engine behavior stays byte-
  // identical — NULL reads as "not present"). Nullable + additive: pre-existing
  // rows read NULL (headless-safe default; unchanged behavior).
  // Migration: additive nullable column via src/lib/drizzle-store.ts
  //   (ADD COLUMN IF NOT EXISTS human_present boolean) — the timeout_seconds /
  //   streamed_text precedent; no numbered migration (schema-migration-gate
  //   classifies a new nullable column as additive).
  humanPresent: boolean("human_present"),
  // ---------------------------------------------------------------------
  // The LIFECYCLE MOMENT TRIPLE (cinatra#2928, lifecycle-b W2a).
  //
  // A run RECORDS which lifecycle moment it is waiting at, which card that
  // moment mounts, and the card's server-checked reference. Written by the
  // lifecycle coordinator (`lifecycle-coordinator.ts`) and by nothing else —
  // it is the one module that decides a moment, so it is the one module that
  // may state one.
  //
  // WHY: today a screen re-derives what a run waits for from the SHAPE of its
  // pause (a `setup-<runId>` task-id prefix, a `fieldName` on an interrupt).
  // A wait for a setup field and a wait for a review are two different facts,
  // and they are recorded here as two different facts.
  //
  // NULL is the ordinary reading: the run is at no moment (running, finished,
  // or created before the columns existed). The AUDIT moment is the one that
  // records WITHOUT parking — the run goes on, and the triple states what was
  // read.
  //
  // Migration: additive nullable columns via src/lib/drizzle-store.ts, which
  //   spreads `agentRunLifecycleMomentSchemaQueries` from
  //   `src/lib/agent-run-lifecycle-moment-schema.ts` — the human_present /
  //   streamed_text precedent; no numbered migration (schema-migration-gate
  //   classifies new nullable columns and a non-unique index as additive).
  // ---------------------------------------------------------------------
  lifecycleMoment: text("lifecycle_moment"),
  lifecycleCardKind: text("lifecycle_card_kind"),
  lifecycleCardRef: text("lifecycle_card_ref"),
  // THE PAUSE CLAIM (cinatra#4245): a generation-stamped lease on the run row,
  // so a resume, a stop and a change request serialize on one row lock.
  // pauseGeneration counts every change of what the run waits at; the claim
  // triple says who holds the pause (token), how far it got (phase: claimed,
  // sending, changes_requested) and until when (DB-clock expiry; NULL only for
  // the changes_requested end mark). CHECKs agent_runs_pause_claim_phase_chk and
  // agent_runs_pause_claim_shape_chk. A row from before the columns reads
  // generation 0 and no claim. Migration: core__0126 + the bootstrap leaf
  // agentRunPauseClaimSchemaQueries.
  pauseGeneration: bigint("pause_generation", { mode: "number" }).notNull().default(0),
  pauseClaimToken: text("pause_claim_token"),
  pauseClaimPhase: text("pause_claim_phase"),
  pauseClaimExpiresAt: timestamp("pause_claim_expires_at", { withTimezone: true }),
  // cinatra#5983: when the sender of a send that keeps its alive time (the publish card's Allow, the ordinary approve)
  // last showed that it is alive. Started by the fence of that send (run-transition.ts, rule 3), renewed by its keeper
  // (run-pause-claim.ts keepSenderAlive) only while the sender's token is in phase `sending`, cleared by every status
  // change and by the fence of a road that keeps none; set to the epoch by the settle after a failed send. Read by the
  // dead-sender sweep (run-dead-sender-sweep.ts). NULL: no such send. Additive nullable column: the bootstrap leaf
  // agentRunPauseSendAliveSchemaQueries.
  pauseSendAliveAt: timestamp("pause_send_alive_at", { withTimezone: true }),
}, (t) => ({
  templateIdIdx:    index("agent_runs_template_id_idx").on(t.templateId),
  statusIdx:        index("agent_runs_status_idx").on(t.status),
  sourceLookupIdx:  index("agent_runs_source_lookup_idx").on(t.sourceType, t.sourceId, t.createdAt),
  // Partial index — matches the inline migration in drizzle-store.ts
  // which creates this index with a `WHERE parent_run_id IS NOT NULL` predicate.
  // Aligning the Drizzle schema declaration prevents `drizzle-kit generate`
  // from diffing against the live DB and attempting to drop/recreate as a
  // full index.
  startedByRunIdIdx: index("agent_runs_started_by_run_id_idx").on(t.startedByRunId, t.orgId, t.createdAt).where(sql`started_by_run_id IS NOT NULL`),
  parentRunIdIdx:   index("agent_runs_parent_run_id_idx")
    .on(t.parentRunId)
    .where(sql`parent_run_id IS NOT NULL`),
  // Partial index — matches the DDL the bootstrap leaf
  // `agentRunLifecycleMomentSchemaQueries` creates (cinatra#2928). Declared
  // with the same predicate for the same reason the parent-run index above is:
  // so drizzle-kit does not diff it against the live database and try to
  // recreate it as a full index.
  lifecycleMomentIdx: index("agent_runs_lifecycle_moment_idx")
    .on(t.lifecycleMoment)
    .where(sql`lifecycle_moment IS NOT NULL`),
  // cinatra#4476 — the upgrade recovery reads the paused runs a page at a time, in
  // id order after its cursor (`recoveryPageQuery`), so one pass reads at most one
  // page of this index. DDL: core__0127 and its bootstrap twin in
  // lifecycleInterceptionsSchemaQueries; declared with the same predicate so that
  // drizzle-kit does not recreate it as a full index.
  pendingApprovalIdIdx: index("agent_runs_pending_approval_id_idx")
    .on(t.id)
    .where(sql`status = 'pending_approval'`),
  // Index name MUST match the SQL DDL in src/lib/drizzle-store.ts
  // (`agent_runs_org_id_idx`). Drift causes drizzle-kit introspection to drop
  // and recreate the index.
  orgIdIdx:         index("agent_runs_org_id_idx").on(t.orgId),
  // Partial project indexes (DDL in drizzle-store.ts).
  // Names mirror the SQL DDL so drizzle-kit introspection treats them as
  // congruent and does not drop/recreate.
  projectIdx:       index("agent_runs_project_idx")
    .on(t.projectId, t.createdAt)
    .where(sql`project_id IS NOT NULL`),
  projectStatusIdx: index("agent_runs_project_status_idx")
    .on(t.projectId, t.status, t.createdAt)
    .where(sql`project_id IS NOT NULL`),
  // Partial unique idempotency index; names mirror the SQL DDL.
  idempotencyKeyIdx: uniqueIndex("agent_runs_idempotency_key_uniq")
    .on(t.idempotencyKey)
    .where(sql`idempotency_key IS NOT NULL`),
  // Partial UNIQUE index — mirrors the SQL DDL in src/lib/drizzle-store.ts
  // (`agent_runs_run_token_hash_uniq` WHERE run_token_hash IS NOT NULL). One
  // run per credential; a new all-NULL column cannot collide on existing rows.
  // Name MUST match the DDL so drizzle-kit introspection treats them as
  // congruent and does not drop/recreate.
  runTokenHashIdx: uniqueIndex("agent_runs_run_token_hash_uniq")
    .on(t.runTokenHash)
    .where(sql`run_token_hash IS NOT NULL`),
}));

// ---------------------------------------------------------------------------
// Note: planned_actions and review_tasks tables are no longer present.
// Synthetic IDs ("setup-{runId}", "lg-{runId}") replace DB rows.
// The audit_events table retains a reviewTaskId column (text, no FK) for
// historical audit rows; there is no FK constraint to enforce.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// audit_events — immutable log of human review decisions
// ---------------------------------------------------------------------------

export const auditEvents = cinatraSchema.table("audit_events", {
  id:           text("id").primaryKey(),
  reviewTaskId: text("review_task_id").notNull(),
  actorId:      text("actor_id").notNull(),
  eventType:    text("event_type").notNull(), // approved_all | rejected_all | approved_item | rejected_item | edited_item | regenerated_item | expired
  payload:      text("payload"),              // JSON or null
  createdAt:    timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  reviewTaskIdIdx: index("audit_events_review_task_id_idx").on(t.reviewTaskId),
}));

// ---------------------------------------------------------------------------
// auditor_proposal_snapshots — immutable, one-per-run snapshot of the audit
// run's generated review material (cinatra#1625).
//
// /api/auditor/run-skills (phase:run) generates the personal-skill `preview`
// (name/description/content) + the per-item SuggestionPatch[] from the audit
// material (the agent's own skills + matched skills + HITL-selected skills +
// the artifact + the user's applied changes) and writes EXACTLY ONE row here
// keyed by agent_run_id (UNIQUE). /api/auditor/apply replay-validates
// acceptedPatchIds ⊆ this row's patch_ids — the authoritative surfaced set,
// NOT a union of retry rows. Replaces the legacy audit_events
// "auditor_suggestions_emitted" path (which also failed to insert on a
// fresh-bootstrap DB whose audit_events table carries only the structured
// authz shape). Immutable: an idempotent retry that computes the same
// input_data_digest is a no-op returning the stored preview; a DIFFERENT
// digest for an existing run fails closed (never silently overwrites the
// snapshot a receipt may already be bound to).
// ---------------------------------------------------------------------------

export const auditorProposalSnapshots = cinatraSchema.table("auditor_proposal_snapshots", {
  id:              text("id").primaryKey(),
  agentRunId:      text("agent_run_id").notNull(),
  // The generated review payload the renderer consumes:
  // { id?, name, description, content, basedOnSkillIds?, patches: [{id,fieldPath,op,message}] }.
  preview:         jsonb("preview").notNull(),
  // The full authoritative SuggestionPatch[] (id, fieldPath, op, value, message)
  // apply sources patch CONTENT from — never the request body.
  patches:         jsonb("patches").notNull(),
  // Denormalized stable-id list for O(1) subset validation.
  patchIds:        jsonb("patch_ids").notNull(),
  // Digest of the audited input data — makes the write idempotent on retry and
  // fail-closed when the same run is re-run against different data.
  inputDataDigest: text("input_data_digest").notNull(),
  // Hash binding preview+patches+patchIds — the approval receipt is minted
  // against this hash so a re-generated snapshot cannot be approved by a stale
  // receipt.
  snapshotHash:    text("snapshot_hash").notNull(),
  // The host-derived "edited" | "clean" signal recorded for auditability.
  edited:          text("edited").notNull().default("clean"),
  createdAt:       timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  agentRunIdUniq: uniqueIndex("auditor_proposal_snapshots_agent_run_id_uniq").on(t.agentRunId),
}));

// ---------------------------------------------------------------------------
// auditor_approval_receipts — single-use Separation-of-Duties receipts
// (cinatra#1625).
//
// approveReviewTask minted ONE receipt bound to
// (agent_run_id, snapshot_hash, reviewer_id) — conditionally,
// only when a pending auditor snapshot exists for the resolved run.
// /api/auditor/apply CONSUMES the receipt with a single-shot CAS
// (consumed_at IS NULL → now()); a second apply (or a forged resume replay)
// finds no live receipt and is rejected 403. The partial-unique index enforces
// at most one LIVE (unconsumed) receipt per run.
// ---------------------------------------------------------------------------

export const auditorApprovalReceipts = cinatraSchema.table("auditor_approval_receipts", {
  id:                text("id").primaryKey(),
  agentRunId:        text("agent_run_id").notNull(),
  snapshotHash:      text("snapshot_hash").notNull(),
  reviewerId:        text("reviewer_id").notNull(),
  acceptedPatchIds:  jsonb("accepted_patch_ids"),
  dismissedPatchIds: jsonb("dismissed_patch_ids"),
  consumedAt:        timestamp("consumed_at", { withTimezone: true }),
  createdAt:         timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  // One LIVE receipt per run (a consumed receipt frees the slot; the CAS below
  // guarantees single consumption).
  liveReceiptUniq: uniqueIndex("auditor_approval_receipts_live_uniq")
    .on(t.agentRunId)
    .where(sql`consumed_at IS NULL`),
  runIdIdx: index("auditor_approval_receipts_run_id_idx").on(t.agentRunId),
}));

// ---------------------------------------------------------------------------
// Generic artifact-REVIEW GATE store (cinatra#1796, epic #1620 S13) — the
// persistence backing the #1795/#1807 generic artifact-review surface: the
// emitting gate PINS immutable `{artifactId, representationRevisionId}` targets
// and a terminal decision CAS-resolves the gate, transactionally with the audit
// rows, the reject→tombstone disposition record, and the exactly-once-persisted
// resume intent (at-least-once delivery). Mirrors core__0072 + the bootstrap leaf
// src/lib/artifacts/artifact-review-gate-schema.ts.
//
// No FK to agent_runs ON PURPOSE (auditor-review-companion precedent): the gate
// is keyed by run id (validated at write time by the emitting gate's run-access
// guard) and must outlive run-row churn. The child tables FK to the gate.
// ---------------------------------------------------------------------------

/** A frozen review target as pinned in `pinned_targets` — no renderer identity. */
export type PinnedReviewTargetRow = {
  artifactId: string;
  representationRevisionId: string;
};

export const artifactReviewGates = cinatraSchema.table("artifact_review_gates", {
  id:            text("id").primaryKey(),
  runId:         text("run_id").notNull(),
  orgId:         text("org_id").notNull(),
  reviewTaskId:  text("review_task_id").notNull(),
  // 'pending' (emitted, frozen target set) | 'resolved' (terminal decision).
  status:        text("status").notNull().default("pending"),
  // The frozen [{artifactId, representationRevisionId}] set (resolved once at
  // gate creation) — the pinned-membership witness the prep + decision cores
  // check caller targets against.
  pinnedTargets: jsonb("pinned_targets").notNull(),
  // Terminal disposition + idempotency fingerprint, stamped ONLY on resolve.
  disposition:   text("disposition"),
  fingerprint:   text("fingerprint"),
  resolvedBy:    text("resolved_by"),
  resolvedAt:    timestamp("resolved_at", { withTimezone: true }),
  createdAt:     timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  // Gate-store extensions (cinatra#2038, epic #2037 S0). expiresAt: optional TTL
  // for the gate. reopenCount: lineage attempt counter (bounded reopen cycles).
  // Added additively by artifact-review-gate-schema.ts + core__0079.
  expiresAt:     timestamp("expires_at", { withTimezone: true }),
  reopenCount:   integer("reopen_count").notNull().default(0),
  // cinatra#4762 (core__0135): the run's reset_generation when the gate was raised, read from the run row in the
  // insert; -1 when the run was not executing then (no attempt of its own). A publish gate counts only the reviews of
  // its own attempt. null = raised by code older than the column, or from an event that names no attempt: read as
  // generation 0 once settled; while open it holds every attempt's publish fence.
  runGeneration: integer("run_generation"),
}, (t) => ({
  // One gate per (run, task) — makes emit idempotent + is the pending anchor.
  runTaskUniq: uniqueIndex("artifact_review_gates_run_task_uniq").on(t.runId, t.reviewTaskId),
  orgIdx:      index("artifact_review_gates_org_idx").on(t.orgId),
}));

export const artifactReviewAudit = cinatraSchema.table("artifact_review_audit", {
  id:                       text("id").primaryKey(),
  gateId:                   text("gate_id").notNull().references(() => artifactReviewGates.id, { onDelete: "cascade" }),
  runId:                    text("run_id").notNull(),
  reviewTaskId:             text("review_task_id").notNull(),
  // The decision fingerprint the audit row belongs to — makes the insert
  // idempotent under a response-lost retry (same decision → no duplicate rows).
  decisionFingerprint:      text("decision_fingerprint").notNull(),
  artifactId:               text("artifact_id").notNull(),
  representationRevisionId: text("representation_revision_id").notNull(),
  disposition:              text("disposition").notNull(),
  // HOST-derived renderer provenance (re-resolved from the artifact TYPE at
  // submit; never a client claim). digest only for a runtime (dynamic) load.
  rendererKind:             text("renderer_kind").notNull(),
  rendererPackage:          text("renderer_package"),
  rendererDigest:           text("renderer_digest"),
  createdAt:                timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  rowUniq: uniqueIndex("artifact_review_audit_row_uniq")
    .on(t.gateId, t.decisionFingerprint, t.artifactId, t.representationRevisionId),
  gateIdx: index("artifact_review_audit_gate_idx").on(t.gateId),
}));

export const artifactReviewDispositions = cinatraSchema.table("artifact_review_dispositions", {
  id:                       text("id").primaryKey(),
  gateId:                   text("gate_id").notNull().references(() => artifactReviewGates.id, { onDelete: "cascade" }),
  orgId:                    text("org_id").notNull(),
  runId:                    text("run_id").notNull(),
  artifactId:               text("artifact_id").notNull(),
  representationRevisionId: text("representation_revision_id").notNull(),
  // The op union admits ONLY 'tombstone' — a review can never hard-delete.
  kind:                     text("kind").notNull(),
  // NULL ⇒ pending downstream tombstone application on the objects store.
  appliedAt:                timestamp("applied_at", { withTimezone: true }),
  createdAt:                timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  rowUniq:     uniqueIndex("artifact_review_dispositions_uniq")
    .on(t.gateId, t.artifactId, t.representationRevisionId),
  pendingIdx:  index("artifact_review_dispositions_pending_idx")
    .on(t.createdAt)
    .where(sql`applied_at IS NULL`),
}));

export const artifactReviewResumeOutbox = cinatraSchema.table("artifact_review_resume_outbox", {
  // PK gate_id ⇒ at most ONE resume per resolved gate (exactly-once; no
  // resolved-but-unresumed stranding and no double-resume).
  gateId:         text("gate_id").primaryKey().references(() => artifactReviewGates.id, { onDelete: "cascade" }),
  runId:          text("run_id").notNull(),
  reviewTaskId:   text("review_task_id").notNull(),
  // Discriminated so a reject can never drain down the approve wire.
  kind:           text("kind").notNull(),
  responseText:   text("response_text").notNull(),
  status:         text("status").notNull().default("pending"),
  attempts:       integer("attempts").notNull().default(0),
  leaseToken:     text("lease_token"),
  leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
  createdAt:      timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt:      timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  // Gate-store extensions (cinatra#2038, epic #2037 S0). maxAttempts: the resume
  // delivery cap; deadLetteredAt: the DEAD-LETTER state marker (NULL = live;
  // non-null = exhausted its attempts, ops-surfaced); lastError: the last delivery
  // error (ops). Added additively by artifact-review-gate-schema.ts + core__0079.
  maxAttempts:    integer("max_attempts").notNull().default(20),
  deadLetteredAt: timestamp("dead_lettered_at", { withTimezone: true }),
  lastError:      text("last_error"),
  // cinatra#3745 (core__0132): runClaimedAt — this gate's delivery moved the run
  // pending_approval -> running (set and cleared with that edge, under the lease);
  // resumeTaskResult — the A2A task its send returned, recorded before the handler
  // runs (the durable "sent, not yet handled" witness; never carries a run token).
  runClaimedAt:   timestamp("run_claimed_at", { withTimezone: true }),
  resumeTaskResult: jsonb("resume_task_result"),
}, (t) => ({
  statusIdx: index("artifact_review_resume_outbox_status_idx").on(t.status, t.createdAt),
  deadIdx:   index("artifact_review_resume_outbox_dead_idx").on(t.deadLetteredAt).where(sql`dead_lettered_at IS NOT NULL`),
}));

// cinatra#4476 — the upgrade recovery of a declared review's paused run that the
// cinatra#4312 upgrade left with no live resume intent. DDL twin:
// lifecycleInterceptionsSchemaQueries + migration core__0127.
//
// One row per pause (run, base review task id) that the recovery wrote for: its
// once marker. A pause is recovered at most once, ever, whatever then happens to
// the intent it re-armed or inserted. No foreign keys (the review-gate precedent).
export const artifactReviewResumeRecovery = cinatraSchema.table("artifact_review_resume_recovery", {
  runId:            text("run_id").notNull(),
  baseReviewTaskId: text("base_review_task_id").notNull(),
  // 'rearm': the family's newest decision's own intent was given a new budget;
  // 'carry': a new intent carrying that decision was inserted on a free gate.
  road:             text("road").notNull(),
  gateId:           text("gate_id").notNull(),
  createdAt:        timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  pk:        primaryKey({ columns: [t.runId, t.baseReviewTaskId] }),
  roadCheck: check("artifact_review_resume_recovery_road_check", sql`road IN ('rearm', 'carry')`),
}));

// cinatra#4476 — when the upgrade ran: one row, written only by core__0127's `up`.
// A fresh install has none, so it recovers nothing. The recovery reads the paused runs
// in cycles, one page per pass: `high_water_run_id` is the greatest paused run id when
// the cycle started (the cycle reads no run above it), `cursor_run_id` the last run id
// of the cycle's last full page (the next pass reads the runs after it). A page that is
// not full, or that ends at the mark, sets both back to null: the next pass starts a new
// cycle from the first paused run.
export const artifactReviewResumeRecoveryEpoch = cinatraSchema.table("artifact_review_resume_recovery_epoch", {
  id:             text("id").primaryKey(),
  upgradedAt:     timestamp("upgraded_at", { withTimezone: true }).notNull().defaultNow(),
  cursorRunId:    text("cursor_run_id"),
  highWaterRunId: text("high_water_run_id"),
}, () => ({
  idCheck: check("artifact_review_resume_recovery_epoch_id_check", sql`id = 'cinatra-4476'`),
}));

// ---------------------------------------------------------------------------
// lifecycle-interceptions S0 (cinatra#2038, epic #2037) — the FOUNDATION tables
// every later slice (S1–S7b) builds against. DDL twin: the
// lifecycleInterceptionsSchemaQueries function in
// src/lib/artifacts/artifact-review-gate-schema.ts + migration core__0079.
// ---------------------------------------------------------------------------

/** The org-scoped policy LATTICE bounds. A row is a `required`/`forbidden` bound
 * per (checkpoint, artifact type, destination class, origin kind); the ABSENCE of
 * a row is `silent` (unconstrained) and is never stored. */
export const lifecyclePolicyRules = cinatraSchema.table("lifecycle_policy_rules", {
  id:                text("id").primaryKey(),
  orgId:             text("org_id").notNull(),
  checkpoint:        text("checkpoint").notNull(),        // recommendation | review | verification
  artifactType:      text("artifact_type").notNull(),
  destinationClass:  text("destination_class").notNull(), // none | external_publish | visibility_promotion | pipeline_handoff
  originKind:        text("origin_kind").notNull(),       // agent_produced | user_provided | intermediate
  bound:             text("bound").notNull(),             // required | forbidden
  // INERT (cinatra#2047, row-3 re-scope): nothing reads or writes this — a policy bound controls
  // whether a review is required, never who may decide it. Declared only so the table definition
  // still mirrors the shipped DDL; dropping the physical column would need a migration.
  selfApprovalOptIn: boolean("self_approval_opt_in").notNull().default(false),
  createdAt:         timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt:         timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  keyUniq: uniqueIndex("lifecycle_policy_rules_key_uniq")
    .on(t.orgId, t.checkpoint, t.artifactType, t.destinationClass, t.originKind),
  orgIdx:  index("lifecycle_policy_rules_org_idx").on(t.orgId),
}));

/** cinatra#6436 (core__0151): the review waivers a person gives for the scope a run belongs to, by agent, by artifact
 *  type, or both. Never deleted: taking one back stamps `takenBack*`. DDL twin: artifactReviewWaiverSchemaQueries. */
export const artifactReviewWaivers = cinatraSchema.table("artifact_review_waivers", {
  id:               text("id").primaryKey(),
  orgId:            text("org_id").notNull(),
  scopeKind:        text("scope_kind").notNull(),
  scopeId:          text("scope_id").notNull(),
  agentPackageName: text("agent_package_name"),
  agentFlowDigest:  text("agent_flow_digest"),   // present iff the waiver names an agent
  artifactType:     text("artifact_type"),
  givenBy:          text("given_by").notNull(),
  givenAt:          timestamp("given_at", { withTimezone: true }).notNull().defaultNow(),
  givenRunId:       text("given_run_id").notNull(),
  takenBackBy:      text("taken_back_by"),
  takenBackAt:      timestamp("taken_back_at", { withTimezone: true }),
}, (t) => ({
  liveUniq: uniqueIndex("artifact_review_waivers_live_uniq")
    .on(t.orgId, t.scopeKind, t.scopeId, sql`COALESCE(${t.agentPackageName}, '')`, sql`COALESCE(${t.artifactType}, '')`)
    .where(sql`${t.takenBackAt} IS NULL`),
}));

/** cinatra#6436: what a waiver did for one artifact revision of one run (`not_reviewed`, or why it was asked after all). */
export const artifactReviewWaiverRecords = cinatraSchema.table("artifact_review_waiver_records", {
  id:                       text("id").primaryKey(),
  orgId:                    text("org_id").notNull(),
  waiverId:                 text("waiver_id").notNull().references(() => artifactReviewWaivers.id),
  runId:                    text("run_id").notNull(),
  artifactId:               text("artifact_id").notNull(),
  representationRevisionId: text("representation_revision_id").notNull(),
  outcome:                  text("outcome").notNull(),   // not_reviewed | asked_agent_changed | asked_check_found
  agentFlowDigest:          text("agent_flow_digest"),
  createdAt:                timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  onceUniq: uniqueIndex("artifact_review_waiver_records_once_uniq")
    .on(t.waiverId, t.runId, t.artifactId, t.representationRevisionId, t.outcome),
  runIdx:   index("artifact_review_waiver_records_run_idx").on(t.runId),
}));

/** The transactional ArtifactProduced outbox. `eventId` is the DETERMINISTIC id
 * (sha256 of the gate key) so a same-tx re-emit under replay is idempotent. */
export const artifactProducedOutbox = cinatraSchema.table("artifact_produced_outbox", {
  eventId:                  text("event_id").primaryKey(),
  orgId:                    text("org_id").notNull(),
  artifactId:               text("artifact_id").notNull(),
  representationRevisionId: text("representation_revision_id").notNull(),
  eventKind:                text("event_kind").notNull().default("artifact_produced"),
  emitter:                  text("emitter").notNull(),
  producerRunId:            text("producer_run_id"),
  producerAgentId:          text("producer_agent_id"),
  originKind:               text("origin_kind").notNull(),
  destinationClass:         text("destination_class").notNull(),
  continuationMode:         text("continuation_mode").notNull(),
  continuationAddress:      text("continuation_address"),
  status:                   text("status").notNull().default("pending"), // pending | processed | reconciled
  createdAt:                timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  processedAt:              timestamp("processed_at", { withTimezone: true }),
  // cinatra#4762 (core__0135): the producing run's reset_generation when the event was written (read from the run
  // row in the insert while it executes, else -1). The review the event raises carries it. null = an event written
  // by code older than the column, of an unknown attempt: while pending it holds every attempt's publish fence, and
  // its review is stamped null.
  producerRunGeneration:    integer("producer_run_generation"),
}, (t) => ({
  revisionUniq: uniqueIndex("artifact_produced_outbox_revision_uniq")
    .on(t.artifactId, t.representationRevisionId, t.eventKind),
  statusIdx:    index("artifact_produced_outbox_status_idx").on(t.status, t.createdAt),
  orgIdx:       index("artifact_produced_outbox_org_idx").on(t.orgId),
}));

/** Checkpointed-mode continuation park (evaluate-then-park). A parked run always
 * resumes by `ttlExpiresAt` (terminal policy_unresolved on the protected effect
 * when unresolved). */
export const lifecycleContinuationPark = cinatraSchema.table("lifecycle_continuation_park", {
  id:                 text("id").primaryKey(),
  runId:              text("run_id").notNull(),
  eventId:            text("event_id").notNull(),
  checkpoint:         text("checkpoint").notNull(),
  policyDecisionId:   text("policy_decision_id"),
  protectedEffect:    text("protected_effect").notNull(),
  reevaluationIntent: boolean("reevaluation_intent").notNull().default(false),
  status:             text("status").notNull().default("parked"), // parked | released | policy_unresolved
  // cinatra#2835 — what this park owes the notification feed: none | live | cleared.
  // Written to `live` in the SAME STATEMENT as the hold notification's INSERT, gated
  // on that insert's RETURNING (cinatra#2838), and retired to `cleared` only after an
  // awaited delete. So `live` means a row for THIS hold exists — not merely that the
  // insert was attempted — and "terminal park still live" is a durable, retryable
  // clear obligation rather than a lost best-effort call.
  holdNotification:   text("hold_notification").notNull().default("none"),
  // cinatra#2838 — the drain's RETRY CURSOR. Null until the obligation has been
  // claimed for a dispatch; stamped `now()` by every claim. The drain orders by
  // `coalesce(hold_notify_attempted_at, created_at)` ASC, so a claimed row rotates
  // to the back of the queue and a page of permanently-failing obligations can
  // delay the ones behind it by a pass but can never starve them. Null is not a
  // missing value here — it is "never attempted", ordered by when the park was
  // written, which is exactly how long that obligation has been waiting.
  holdNotifyAttemptedAt: timestamp("hold_notify_attempted_at", { withTimezone: true }),
  ttlExpiresAt:       timestamp("ttl_expires_at", { withTimezone: true }).notNull(),
  createdAt:          timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  resolvedAt:         timestamp("resolved_at", { withTimezone: true }),
}, (t) => ({
  runEventUniq: uniqueIndex("lifecycle_continuation_park_run_event_uniq")
    .on(t.runId, t.eventId, t.checkpoint),
  dueIdx:       index("lifecycle_continuation_park_due_idx").on(t.status, t.ttlExpiresAt),
  // PARTIAL, so the sweeper's clear-obligation drain scans only the handful of
  // parks that currently owe one — never the whole (append-only) park table.
  holdNotifyIdx: index("lifecycle_continuation_park_hold_notify_idx")
    .on(t.holdNotification, t.status)
    .where(sql`hold_notification = 'live'`),
}));

/** One stop in front of a declared publishing step (cinatra#4150). `parked` is the only open status;
 * a row leaves it once, through publish-decision-store.ts. `surfaced_values` is JSON-as-text. */
export const agentRunPublishDecisions = cinatraSchema.table("agent_run_publish_decisions", {
  id:             text("id").primaryKey(),
  orgId:          text("org_id"),
  runId:          text("run_id").notNull(),
  nodeId:         text("node_id").notNull(),
  gateTaskId:     text("gate_task_id").notNull(),
  a2aContextId:   text("a2a_context_id"),
  status:         text("status").notNull().default("parked"), // parked | released | declined | expired | run_ended
  surfacedValues: text("surfaced_values").notNull(),
  decidedBy:      text("decided_by"),
  decidedAt:      timestamp("decided_at", { withTimezone: true }),
  decisionNote:   text("decision_note"),
  createdAt:      timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  expiresAt:      timestamp("expires_at", { withTimezone: true }).notNull(),
  // The rows the template declared for this node at the park ([{ label, input }], JSON-as-text); null = not recorded
  // (a row older than core__0133, or a park whose template could not be read).
  declaredRows:   text("declared_rows"),
  // The run's reset_generation at the park (core__0133): the decision belongs to the run's current attempt only while
  // this equals agent_runs.reset_generation. -1 = an attempt already ended (a park of a run not held at a gate, or a
  // legacy row the migration found stale); null = a row written by code older than the column, read as generation 0.
  runGeneration:  integer("run_generation"),
  // The run's pause_generation at which the Allow released this decision (core__0134), written in the releasing UPDATE.
  // A run still pending_approval at this generation waits at the very pause released here; any other generation means
  // the run went on. null = not released, or released by code older than the column.
  releasedPauseGeneration: bigint("released_pause_generation", { mode: "number" }),
  // cinatra#4762 (core__0135): the publishing calls of this released decision now in flight (publish-decision-store
  // claimPublishCall). While a decision of the run's current attempt has one, no output or review of the run is
  // written. null = none.
  callsInFlight:  integer("calls_in_flight"),
  // cinatra#5649 (core__0138): the rule of the review fence the release passed on, written in the releasing UPDATE and
  // never changed: 'own_review' or 'earlier_reviews' (items a person approved in an earlier run; such a decision serves
  // only the per-item calls whose text the host reads from the item's pinned revision). null = not released, or released
  // by code older than the column, which behaves as a release on the run's own review.
  releaseBasis:   text("release_basis"),
  // cinatra#5983 (core__0141): when the first publishing call under this released decision was started (stamped once by
  // publish-decision-store claimPublishCall, in the claim's own UPDATE, and never changed or cleared afterwards). It
  // means a publishing call was STARTED under this decision. It does NOT prove that the action outside Cinatra
  // completed (the call may have failed, timed out or been cut off). null = no publishing call was ever started under
  // it, or every call under it was started by code older than the column. Nothing reads it yet.
  firstCallAt:    timestamp("first_call_at", { withTimezone: true }),
}, (t) => ({
  parkUniq: uniqueIndex("agent_run_publish_decisions_park_uniq").on(t.runId, t.nodeId, t.gateTaskId),
  dueIdx:   index("agent_run_publish_decisions_due_idx").on(t.expiresAt).where(sql`status = 'parked'`),
  statusCheck: check("agent_run_publish_decisions_status_check", sql`status IN ('parked', 'released', 'declined', 'expired', 'run_ended')`),
}));

/** The zero-authority advisory seam — gate-bound, provenance-stamped, idempotent,
 * DECISION-FREE (no decision columns exist). Rows live WITH the gate. */
export const gateAdvisoryComments = cinatraSchema.table("gate_advisory_comments", {
  id:             text("id").primaryKey(),
  gateId:         text("gate_id").notNull().references(() => artifactReviewGates.id, { onDelete: "cascade" }),
  authorId:       text("author_id").notNull(),
  authorKind:     text("author_kind").notNull(), // user | agent | service
  body:           text("body").notNull(),
  idempotencyKey: text("idempotency_key").notNull(),
  runCausation:   text("run_causation"),
  createdAt:      timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  idemUniq: uniqueIndex("gate_advisory_comments_idem_uniq").on(t.gateId, t.idempotencyKey),
  gateIdx:  index("gate_advisory_comments_gate_idx").on(t.gateId, t.createdAt),
}));

/** DECIDED SCHEMA (S4): post-change verification records. */
export const artifactVerificationRecords = cinatraSchema.table("artifact_verification_records", {
  id:                              text("id").primaryKey(),
  gateId:                          text("gate_id").notNull().references(() => artifactReviewGates.id, { onDelete: "cascade" }),
  reviewedArtifactId:              text("reviewed_artifact_id").notNull(),
  reviewedRepresentationRevisionId:text("reviewed_representation_revision_id").notNull(),
  repairedArtifactId:              text("repaired_artifact_id").notNull(),
  repairedRepresentationRevisionId:text("repaired_representation_revision_id").notNull(),
  scopeManifest:                   jsonb("scope_manifest").notNull().default(sql`'{"paths":[]}'::jsonb`),
  fieldDiff:                       jsonb("field_diff").notNull().default(sql`'[]'::jsonb`),
  visualDiff:                      jsonb("visual_diff"),
  outcome:                         text("outcome").notNull(), // verified | drifted | unmet
  // cinatra#4312 — the record's reopen gate. The verification writes it in that gate's
  // insert transaction; core__0125's backfill, repeated by the review orchestration
  // sweep, names a gate a repair row at attempt 2 or later rests on (an old writer's,
  // or a caller's gate with a hand-written row). Null when neither named one, and
  // again when the named gate is deleted (the foreign key sets it to null).
  reopenedGateId:                  text("reopened_gate_id").references(() => artifactReviewGates.id, { onDelete: "set null" }),
  createdAt:                       timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  gateIdx: index("artifact_verification_records_gate_idx").on(t.gateId),
}));

/** DECIDED SCHEMA (S3): the immutable per-run selected skill-revision set. */
export const runSelectedSkillRevisions = cinatraSchema.table("run_selected_skill_revisions", {
  id:              text("id").primaryKey(),
  runId:           text("run_id").notNull(),
  skillId:         text("skill_id").notNull(),
  skillRevisionId: text("skill_revision_id").notNull(),
  selectionSource: text("selection_source").notNull(),
  selectedAt:      timestamp("selected_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  runSkillUniq: uniqueIndex("run_selected_skill_revisions_uniq").on(t.runId, t.skillId),
  runIdx:       index("run_selected_skill_revisions_run_idx").on(t.runId),
}));

/** DECIDED SCHEMA (S4 auditor re-home): gate-bound immutable suggestion snapshots. */
export const gateSuggestionSnapshots = cinatraSchema.table("gate_suggestion_snapshots", {
  id:        text("id").primaryKey(),
  gateId:    text("gate_id").notNull().references(() => artifactReviewGates.id, { onDelete: "cascade" }),
  payload:   jsonb("payload").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  gateIdx: index("gate_suggestion_snapshots_gate_idx").on(t.gateId),
}));

/**
 * DECIDED SCHEMA (S4 auditor re-home), RESHAPED by cinatra#2571 (epic #2564 S6b).
 *
 * As shipped, `suggestion_id` referenced `gate_suggestion_snapshots.id` and was
 * UNIQUE — which admits exactly ONE ledger row per snapshot. A snapshot is one
 * row carrying MANY suggestions, so that shape could not record a per-item
 * accepted/dismissed partition at all. It never recorded anything: the table
 * shipped with no writer in any release, so the reshape (migration core__0092)
 * moves a provably empty table and the migration refuses to run if it is not.
 *
 * NOW: one row per DECIDED SUGGESTION. `suggestion_id` is the id of a suggestion
 * INSIDE the snapshot payload; `snapshot_id` is the snapshot row it came from
 * (the FK that used to sit on `suggestion_id`). `decision_fingerprint` binds the
 * row to the ONE review decision that wrote it, which is what makes a
 * response-lost retry re-drive no duplicates. `applied_at` is stamped by the
 * application-intent drain, exactly once per accepted row, and stays NULL forever
 * for a dismissal.
 */
export const suggestionDecisionLedger = cinatraSchema.table("suggestion_decision_ledger", {
  id:                  text("id").primaryKey(),
  /** The suggestion id from inside the snapshot payload (NOT a row id). */
  suggestionId:        text("suggestion_id").notNull(),
  /** The snapshot row those suggestions were surfaced from. */
  snapshotId:          text("snapshot_id").notNull().references(() => gateSuggestionSnapshots.id, { onDelete: "cascade" }),
  gateId:              text("gate_id").notNull().references(() => artifactReviewGates.id, { onDelete: "cascade" }),
  decision:            text("decision").notNull(), // applied | dismissed
  decidedBy:           text("decided_by").notNull(),
  /** The fingerprint of the review decision that recorded this row. */
  decisionFingerprint: text("decision_fingerprint").notNull(),
  decidedAt:           timestamp("decided_at", { withTimezone: true }).notNull().defaultNow(),
  /** Stamped by the application drain; NULL until applied, always NULL for a
   * dismissal. The exactly-once CAS predicate. */
  appliedAt:           timestamp("applied_at", { withTimezone: true }),
}, (t) => ({
  // One decision per suggestion per snapshot — the row-level idempotency the
  // decision commit relies on (the old UNIQUE on suggestion_id alone could not
  // express it, and would have collided across snapshots).
  suggestionUniq: uniqueIndex("suggestion_decision_ledger_uniq").on(t.snapshotId, t.suggestionId),
  gateIdx:        index("suggestion_decision_ledger_gate_idx").on(t.gateId),
}));

/**
 * The APPLICATION-INTENT outbox (cinatra#2571, epic #2564 S6b) — the durable
 * channel through which ACCEPTED suggestions are applied.
 *
 * Deliberately the same shape as `artifact_review_resume_outbox`, because it has
 * the same contract: the intent is persisted EXACTLY ONCE, in the same
 * transaction as the gate CAS that authorized it, and the drain delivers it
 * AT-LEAST-ONCE against an idempotent consumer. PK `gate_id` ⇒ at most one
 * application intent per gate, so a gate can never grow two competing sets of
 * accepted work.
 *
 * The intent names the SNAPSHOT and the accepted IDS, never patch content: the
 * drain re-reads the immutable, hash-verified snapshot, so a row edited
 * underneath the outbox changes nothing about what gets applied.
 */
export const suggestionApplicationOutbox = cinatraSchema.table("suggestion_application_outbox", {
  gateId:              text("gate_id").primaryKey().references(() => artifactReviewGates.id, { onDelete: "cascade" }),
  runId:               text("run_id").notNull(),
  reviewTaskId:        text("review_task_id").notNull(),
  snapshotId:          text("snapshot_id").notNull().references(() => gateSuggestionSnapshots.id, { onDelete: "cascade" }),
  decisionFingerprint: text("decision_fingerprint").notNull(),
  /** The canonical (sorted, deduped) accepted id set the decision committed. */
  acceptedIds:         jsonb("accepted_ids").notNull(),
  status:              text("status").notNull().default("pending"), // pending | delivering | done (CHECK in the DDL twin)
  attempts:            integer("attempts").notNull().default(0),
  maxAttempts:         integer("max_attempts").notNull().default(20),
  leaseToken:          text("lease_token"),
  leaseExpiresAt:      timestamp("lease_expires_at", { withTimezone: true }),
  deadLetteredAt:      timestamp("dead_lettered_at", { withTimezone: true }),
  lastError:           text("last_error"),
  createdAt:           timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt:           timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  statusIdx: index("suggestion_application_outbox_status_idx").on(t.status, t.createdAt),
  deadIdx:   index("suggestion_application_outbox_dead_idx").on(t.deadLetteredAt).where(sql`dead_lettered_at IS NOT NULL`),
}));

// ---------------------------------------------------------------------------
// lifecycle-interceptions S2 (cinatra#2040, epic #2037) — the repair loop tables
// + the routed rejected-recommendation efficacy row. DDL twin: the
// lifecycleRepairSchemaQueries function in
// src/lib/artifacts/artifact-review-gate-schema.ts + migration core__0081.
// ---------------------------------------------------------------------------

/** The DURABLE sealed-membership epoch (replaces S1's in-memory seal). The frozen
 * membership is persisted BEFORE any gate emit + keyed on (org, run,
 * membershipHash), so a re-sweep after a crash recovers the FROZEN set (never
 * re-snapshots a grown pending set). At most ONE 'sealed' (open) epoch per
 * production (the partial-unique open index). */
export const lifecycleBatchEpoch = cinatraSchema.table("lifecycle_batch_epoch", {
  id:             text("id").primaryKey(),
  orgId:          text("org_id").notNull(),
  producerRunId:  text("producer_run_id").notNull(),
  membershipHash: text("membership_hash").notNull(),
  membership:     jsonb("membership").notNull(),
  targetCount:    integer("target_count").notNull(),
  status:         text("status").notNull().default("sealed"), // sealed | partitioned
  sealedAt:       timestamp("sealed_at", { withTimezone: true }).notNull().defaultNow(),
  partitionedAt:  timestamp("partitioned_at", { withTimezone: true }),
}, (t) => ({
  membershipUniq: uniqueIndex("lifecycle_batch_epoch_uniq").on(t.orgId, t.producerRunId, t.membershipHash),
  openUniq:       uniqueIndex("lifecycle_batch_epoch_open_uniq")
    .on(t.orgId, t.producerRunId)
    .where(sql`status = 'sealed'`),
  runIdx:         index("lifecycle_batch_epoch_run_idx").on(t.orgId, t.producerRunId),
}));

/** The durable per-epoch AGGREGATE disposition (S2 owns the repair-side aggregate:
 * approved / changes_requested / rejected / partially_approved). One per epoch. */
export const lifecycleBatchDisposition = cinatraSchema.table("lifecycle_batch_disposition", {
  id:                text("id").primaryKey(),
  epochId:           text("epoch_id").notNull().references(() => lifecycleBatchEpoch.id, { onDelete: "cascade" }),
  aggregate:         text("aggregate").notNull(),
  terminal:          boolean("terminal").notNull(),
  effectsReleasable: boolean("effects_releasable").notNull(),
  repairScope:       jsonb("repair_scope").notNull().default(sql`'[]'::jsonb`),
  unionFindings:     jsonb("union_findings").notNull().default(sql`'[]'::jsonb`),
  perTargetOutcomes: jsonb("per_target_outcomes").notNull().default(sql`'[]'::jsonb`),
  createdAt:         timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  epochUniq: uniqueIndex("lifecycle_batch_disposition_epoch_uniq").on(t.epochId),
}));

/** The repair LINEAGE: a changes_requested request (base target + CAS witness +
 * structured findings), the cycle-guard attempt counter, the route, and the
 * successor gate + repaired revision the producer returns. One repair per gate. */
export const lifecycleRepair = cinatraSchema.table("lifecycle_repair", {
  id:                              text("id").primaryKey(),
  lineageId:                       text("lineage_id").notNull(),
  gateId:                          text("gate_id").notNull(),
  orgId:                           text("org_id").notNull(),
  producerRunId:                   text("producer_run_id"),
  producerAgentId:                 text("producer_agent_id"),
  baseArtifactId:                  text("base_artifact_id").notNull(),
  baseRepresentationRevisionId:    text("base_representation_revision_id").notNull(),
  expectedBaseRevisionId:          text("expected_base_revision_id").notNull(),
  findings:                        jsonb("findings").notNull(),
  continuationMode:                text("continuation_mode").notNull(),
  continuationAddress:             text("continuation_address"),
  attempt:                         integer("attempt").notNull(),
  route:                           text("route").notNull(),
  status:                          text("status").notNull().default("requested"),
  successorGateId:                 text("successor_gate_id"),
  successorArtifactId:             text("successor_artifact_id"),
  successorRepresentationRevisionId: text("successor_representation_revision_id"),
  findingOutcomes:                 jsonb("finding_outcomes"),
  changeSummary:                   text("change_summary"),
  idempotencyKey:                  text("idempotency_key").notNull(),
  createdAt:                       timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt:                       timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  // cinatra#4245: the run's pause_generation the change request ended (core__0126).
  pausedRunGeneration:             bigint("paused_run_generation", { mode: "number" }),
  // cinatra#4264 (core__0128): the Regenerate intent (NULL = an ordinary
  // repair) and the source target a segment repair names.
  regenerateNodeId:                text("regenerate_node_id"),
  sourceArtifactId:                text("source_artifact_id"),
  sourceRepresentationRevisionId:  text("source_representation_revision_id"),
  // cinatra#5961 (core__0143): the notice a repair escalated because its run
  // ended with nothing owes the reviewed run's initiator. 'owed' is written in
  // the escalation's own commit; 'sent' in the same statement as the
  // notification row; 'none' when the reviewed run names no one to tell.
  // NULL: no such notice (every other repair, and every row older than it).
  endedNotice:                     text("ended_notice"),
}, (t) => ({
  gateUniq:    uniqueIndex("lifecycle_repair_gate_uniq").on(t.gateId),
  lineageIdx:  index("lifecycle_repair_lineage_idx").on(t.lineageId),
  statusIdx:   index("lifecycle_repair_status_idx").on(t.status, t.createdAt),
  successorIdx: index("lifecycle_repair_successor_idx").on(t.successorArtifactId, t.successorRepresentationRevisionId),
}));

/** The step snapshots of a run (cinatra#4264, core__0128): per (run, node) the
 * node's full resolved input exactly as the flow runtime serialized it, its
 * sha256 and the flow version's sha256. Removed with the run (ON DELETE
 * CASCADE). `ambiguous` = a second, different snapshot of the same node came. */
export const agentRunStepSnapshots = cinatraSchema.table("agent_run_step_snapshots", {
  orgId:        text("org_id").notNull(),
  runId:        text("run_id").notNull().references(() => agentRuns.id, { onDelete: "cascade" }),
  nodeId:       text("node_id").notNull(),
  inputsJson:   text("inputs_json").notNull(),
  inputsSha256: text("inputs_sha256").notNull(),
  flowSha256:   text("flow_sha256").notNull(),
  ambiguous:    boolean("ambiguous").notNull().default(false),
  createdAt:    timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  pk: primaryKey({ columns: [t.runId, t.nodeId] }),
}));

/** cinatra#5989 (core__0144): the paused conversation of a run that waits at a
 * question, as the flow runtime serialized it, encrypted. Kept only while the
 * run waits (waiting-conversation-store.ts); removed with the run. */
export const agentRunWaitingConversations = cinatraSchema.table("agent_run_waiting_conversations", {
  runId:      text("run_id").primaryKey().references(() => agentRuns.id, { onDelete: "cascade" }),
  orgId:      text("org_id").notNull(),
  contextId:  text("context_id").notNull(),
  taskId:     text("task_id").notNull(),
  flowSha256: text("flow_sha256").notNull(),
  ciphertext: text("ciphertext").notNull(),
  iv:         text("iv").notNull(),
  createdAt:  timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  createdIdx: index("agent_run_waiting_conversations_created_idx").on(t.createdAt),
}));

/** cinatra#6415 (core__0149): the tolerated failures of the steps a run's agents declared optional
 * (`metadata.cinatra.optional`). One row per tolerated failure, written by the flow runtime through
 * src/app/api/agents/optional-step-failure before the run goes on with the step's next step: the step
 * as its agent's flow names it, the failing call's own node, the kind, a short code and one plain
 * sentence. Removed with the run (ON DELETE CASCADE). */
export const agentRunOptionalStepFailures = cinatraSchema.table("agent_run_optional_step_failures", {
  id:                 text("id").primaryKey(),
  runId:              text("run_id").notNull().references(() => agentRuns.id, { onDelete: "cascade" }),
  orgId:              text("org_id").notNull(),
  executionAttemptId: text("execution_attempt_id").notNull(),
  stepId:             text("step_id").notNull(),
  nodeId:             text("node_id").notNull(),
  kind:               text("kind").notNull(),
  errorCode:          text("error_code").notNull(),
  sentence:           text("sentence").notNull(),
  createdAt:          timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  runIdx: index("agent_run_optional_step_failures_run_idx").on(t.runId),
  orgIdx: index("agent_run_optional_step_failures_org_idx").on(t.orgId),
  // One row per run, attempt and failing call: a replay of the same signed record adds none.
  onceIdx: uniqueIndex("agent_run_optional_step_failures_once_idx").on(t.runId, t.executionAttemptId, t.nodeId),
}));

/** cinatra#6978: the model a run keeps for each provider it uses, one row per run, by provider. Written by
 * run-model-store.ts. Removed with the run (ON DELETE CASCADE). DDL: agentRunModelSchemaQueries. */
export const agentRunModels = cinatraSchema.table("agent_run_models", {
  runId:             text("run_id").primaryKey().references(() => agentRuns.id, { onDelete: "cascade" }),
  models:            jsonb("models").$type<Record<string, string>>().notNull(),
});

/** ROUTED ADDITION — the AC-6 rejected-recommendation efficacy row (S3 computed it
 * transiently in summarizeRecommendationEfficacy and DROPPED it). Mirrors
 * run_selected_skill_revisions (the ACCEPTED half). */
export const runRejectedRecommendations = cinatraSchema.table("run_rejected_recommendations", {
  id:                   text("id").primaryKey(),
  runId:                text("run_id").notNull(),
  skillId:              text("skill_id").notNull(),
  skillRevisionId:      text("skill_revision_id"),
  recommendationSource: text("recommendation_source").notNull(),
  recommendedRank:      integer("recommended_rank"),
  createdAt:            timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  runSkillUniq: uniqueIndex("run_rejected_recommendations_uniq").on(t.runId, t.skillId),
  runIdx:       index("run_rejected_recommendations_run_idx").on(t.runId),
}));

/** THE RUN-LEVEL SKIP RECORD (cinatra#2794 S9b) — a skip is a decision about the
 * RUN, so it is keyed by run_id ALONE. Replaces the reserved-skill-id marker
 * (`__run_level_skip__`) that had to squat in run_rejected_recommendations
 * because that table is keyed (run_id, skill_id): skill ids are caller-provided
 * text, so the reserved id was collidable, and the efficacy reader's filter for
 * it silently dropped a genuine rejected skill. candidate_count carries the fact
 * the sentinel destroyed — how many per-skill efficacy rows rode with the skip
 * (0 = drift left nothing to name). FK-less, matching both siblings above. */
export const runRecommendationSkips = cinatraSchema.table("run_recommendation_skips", {
  runId:          text("run_id").primaryKey(),
  skippedBy:      text("skipped_by").notNull(),
  candidateCount: integer("candidate_count").notNull().default(0),
  skippedAt:      timestamp("skipped_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  skippedAtIdx: index("run_recommendation_skips_skipped_at_idx").on(t.skippedAt),
}));

/** DECIDED SCHEMA (cinatra#2906): WHAT A RECOMMENDATION CARD ACTUALLY OFFERED.
 * One row per (hold, skill), written when the card is drawn and read back by the
 * confirm through the hold the row already hands back — so a confirmed skill is
 * pinned to the revision the reader SAW rather than to whatever a fresh scoring
 * pass would resolve at press time, and the efficacy split describes the set the
 * reader was really asked about. Carries only the four fields that decide an
 * outcome; the label/score/feature fields that decide how a chip LOOKED are
 * deliberately absent, because presentation may never change what a run
 * executes. FK-less, matching the three siblings above. */
export const runRecommendationOfferedSet = cinatraSchema.table("run_recommendation_offered_set", {
  id:              text("id").primaryKey(),
  runId:           text("run_id").notNull(),
  holdId:          text("hold_id").notNull(),
  skillId:         text("skill_id").notNull(),
  skillRevisionId: text("skill_revision_id").notNull(),
  recommended:     boolean("recommended").notNull(),
  offeredRank:     integer("offered_rank").notNull(),
  offeredAt:       timestamp("offered_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  holdSkillUniq: uniqueIndex("run_recommendation_offered_set_uniq").on(t.holdId, t.skillId),
  holdIdx:       index("run_recommendation_offered_set_hold_idx").on(t.holdId),
  runIdx:        index("run_recommendation_offered_set_run_idx").on(t.runId),
}));

// ---------------------------------------------------------------------------
// agent_run_messages — per-run LLM conversation thread checkpoint
// ---------------------------------------------------------------------------
// Structured fields support tool-call replay after HITL pause/resume.
// role+content alone is insufficient for replay.
// ---------------------------------------------------------------------------

export const agentRunMessages = cinatraSchema.table("agent_run_messages", {
  id:          text("id").primaryKey(),
  runId:       text("run_id").notNull().references(() => agentRuns.id, { onDelete: "cascade" }),
  sequence:    integer("sequence").notNull(),
  role:        text("role").notNull(), // "user" | "assistant" | "tool" | "system"
  messageType: text("message_type").notNull().default("text"), // "text" | "tool_call" | "tool_result" | "final"
  toolCallId:  text("tool_call_id"),    // nullable — populated for tool_call + tool_result rows
  toolName:    text("tool_name"),       // nullable — populated for tool_call + tool_result rows
  content:     text("content").notNull().default(""), // legacy text content — kept for backward compat
  contentJson: text("content_json").notNull(),        // JSON-serialized structured message body (source of truth)
  createdAt:   timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  runIdSequenceIdx:  index("agent_run_messages_run_id_sequence_idx").on(t.runId, t.sequence),
  runIdSequenceUniq: uniqueIndex("agent_run_messages_run_id_sequence_uniq").on(t.runId, t.sequence),
  toolCallIdx:       index("agent_run_messages_tool_call_id_idx").on(t.toolCallId),
}));

// ---------------------------------------------------------------------------
// agent_run_hitl_prompts — captured WayFlow HITL amendment messages
// ---------------------------------------------------------------------------

export const agentRunHitlPrompts = cinatraSchema.table("agent_run_hitl_prompts", {
  id:         text("id").primaryKey(),
  runId:      text("run_id").notNull().references(() => agentRuns.id, { onDelete: "cascade" }),
  agentId:    text("agent_id").notNull(),   // template.packageName e.g. "@cinatra-ai/email-outreach-agent"
  stepKey:    text("step_key").notNull(),   // bare WayFlow task.id (no "wayflow-" prefix)
  message:    text("message").notNull(),
  capturedAt: timestamp("captured_at", { withTimezone: true }).notNull().defaultNow(),
  excluded:   boolean("excluded").notNull().default(false),
  submittedValues: jsonb("submitted_values").$type<Record<string, unknown> | null>(),
  schemaSnapshot: jsonb("schema_snapshot").$type<Record<string, unknown> | null>(),
  dispatchReceipt: jsonb("dispatch_receipt").$type<Record<string, unknown> | null>(),
}, (t) => ({
  runIdAgentIdx: index("agent_run_hitl_prompts_run_id_agent_idx").on(t.runId, t.agentId),
}));

// ---------------------------------------------------------------------------
// agent_run_test_sends — durable per-action idempotency + crash ledger of the
// former run-scoped test-delivery send primitive (#1625, DESIGN-V3 contract (4)).
// The primitive is gone (cinatra#4513): nothing reads or writes the table, which
// stays, with its rows, until a migration drops it.
//
// One row per gate-submission send action. The dedupe identity is
// (run_id, submission_id) where submission_id is the trusted per-resume WayFlow
// task id (a transport retry of the SAME resume reuses the row; a genuine second
// send is a NEW gate re-entry ⇒ new task ⇒ new submission_id ⇒ new row). `seq` is
// the monotonic-per-run ordinal parse_action reads for the maxGateVisits halt
// guard. `selected_draft_ids` pins the phase-1 plan BEFORE any outbound send so a
// crash between claim and update reconciles against a durable expected batch
// (never rerandomized). NO FK-outliving churn concern here — the run FK cascades.
// ---------------------------------------------------------------------------

export const agentRunTestSends = cinatraSchema.table("agent_run_test_sends", {
  id:              text("id").primaryKey(),
  runId:           text("run_id").notNull().references(() => agentRuns.id, { onDelete: "cascade" }),
  submissionId:    text("submission_id").notNull(),
  seq:             integer("seq").notNull(),
  // 'sending' (claimed, outbound in flight) | 'sent' | 'failed'
  status:          text("status").notNull().default("sending"),
  recipientEmail:  text("recipient_email"),
  // The pinned concrete draft-id set resolved at phase-1 (random_initial resolved
  // ONCE) — the authoritative expected batch for crash reconciliation.
  selectedDraftIds: jsonb("selected_draft_ids").$type<string[]>().notNull(),
  // The typed discriminated send result ({ok,...}); null while 'sending'.
  resultJson:      jsonb("result_json").$type<Record<string, unknown> | null>(),
  claimedAt:       timestamp("claimed_at", { withTimezone: true }).notNull().defaultNow(),
  leaseExpiresAt:  timestamp("lease_expires_at", { withTimezone: true }).notNull(),
  createdAt:       timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt:       timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  runSubmissionUniq: uniqueIndex("agent_run_test_sends_run_id_submission_id_uniq").on(t.runId, t.submissionId),
  runIdIdx:          index("agent_run_test_sends_run_id_idx").on(t.runId),
}));

// ---------------------------------------------------------------------------
// agent_run_output_derivations — transactional outbox for the produces-scoped
// capture of an unbound agent run's FINAL output (cinatra#1893, epic #1883 A5).
//
// ONE row per non-empty WayFlow terminal-success run, inserted ATOMICALLY with
// the terminal status CAS + final-output snapshot in transitionRunStatus'
// `derivationOutbox` branch (PK run_id + ON CONFLICT DO NOTHING ⇒ capture is
// idempotent under a stop/retry re-drive). The post-terminal derivation job
// derives the captured `content` against the run agent's validated `produces`.
// `status` carries the lifecycle: pending (unclaimed) → deriving (LEASED,
// in-flight) → terminal done|no_match|no_produces. The recoverable row lease
// (lease_token + lease_expires_at, attempts bumped atomically on claim)
// SERIALIZES the derivation decision so the one-shot job and the reconciliation
// sweep can never split a run into no_match+artifact.
// ---------------------------------------------------------------------------

export const agentRunOutputDerivations = cinatraSchema.table("agent_run_output_derivations", {
  runId:          text("run_id").primaryKey().references(() => agentRuns.id, { onDelete: "cascade" }),
  orgId:          text("org_id").notNull(),
  templateId:     text("template_id").notNull(),
  packageVersion: text("package_version"),
  createdBy:      text("created_by"),
  // The captured final-output snapshot (the run's last-agent-message text, or
  // its JSON serialization) + a flag recording whether it parsed as JSON.
  content:        text("content").notNull(),
  contentIsJson:  boolean("content_is_json").notNull().default(false),
  // sha256(content) — the derived_output ledger dedupe component.
  contentHash:    text("content_hash").notNull(),
  // pending | deriving | done | no_match | no_produces
  status:         text("status").notNull().default("pending"),
  attempts:       integer("attempts").notNull().default(0),
  leaseToken:     text("lease_token"),
  leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
  detail:         jsonb("detail").$type<Record<string, unknown> | null>(),
  createdAt:      timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt:      timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  statusIdx: index("agent_run_output_derivations_status_idx").on(t.status, t.createdAt),
}));

// ---------------------------------------------------------------------------
// agent_registry_entries — published registry entries for team sharing
// ---------------------------------------------------------------------------

export const agentRegistryEntries = cinatraSchema.table("agent_registry_entries", {
  id:               text("id").primaryKey(),
  templateId:       text("template_id").notNull(),
  versionId:        text("version_id").notNull(),
  orgId:            text("org_id").notNull(),
  publishedBy:      text("published_by").notNull(),
  semver:           text("semver").notNull(),
  title:            text("title").notNull(),
  description:      text("description"),
  toolAccess:       text("tool_access").notNull(),              // JSON array stored as text
  riskLevel:        text("risk_level").notNull(),               // low | medium | high | critical
  hasApprovalGates: boolean("has_approval_gates").notNull().default(false),
  changelog:        text("changelog"),
  status:           text("status").notNull().default("active"), // active | deprecated | yanked
  createdAt:        timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  orgIdIdx:      index("agent_registry_entries_org_id_idx").on(t.orgId),
  templateIdIdx: index("agent_registry_entries_template_id_idx").on(t.templateId),
}));

// ---------------------------------------------------------------------------
// agent_share_bindings — per-entry permission grants (user or org level)
// ---------------------------------------------------------------------------

export const agentShareBindings = cinatraSchema.table("agent_share_bindings", {
  id:              text("id").primaryKey(),
  registryEntryId: text("registry_entry_id").notNull(),
  subjectType:     text("subject_type").notNull(),              // user | org
  subjectId:       text("subject_id").notNull(),
  canView:         boolean("can_view").notNull().default(true),
  canRun:          boolean("can_run").notNull().default(false),
  canEditDraft:    boolean("can_edit_draft").notNull().default(false),
  canPublish:      boolean("can_publish").notNull().default(false),
  canApprove:      boolean("can_approve").notNull().default(false),
  grantedBy:       text("granted_by").notNull(),
  createdAt:       timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  registryEntryIdIdx: index("agent_share_bindings_registry_entry_id_idx").on(t.registryEntryId),
}));

// ---------------------------------------------------------------------------
// agent_forks — provenance tracking for forked registry entries
// ---------------------------------------------------------------------------

export const agentForks = cinatraSchema.table("agent_forks", {
  id:               text("id").primaryKey(),
  registryEntryId:  text("registry_entry_id").notNull(),
  forkedTemplateId: text("forked_template_id").notNull(),
  forkedBy:         text("forked_by").notNull(),
  createdAt:        timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  registryEntryIdIdx: index("agent_forks_registry_entry_id_idx").on(t.registryEntryId),
}));

// ---------------------------------------------------------------------------
// agent_template_versions — immutable per-save snapshots of a template
// ---------------------------------------------------------------------------

export const agentTemplateVersions = cinatraSchema.table("agent_template_versions", {
  id:            text("id").primaryKey(),
  templateId:    text("template_id").notNull(),
  versionNumber: integer("version_number").notNull(),
  semver:        text("semver").notNull(),
  bumpType:      text("bump_type").notNull(),
  changelogLine: text("changelog_line"),
  contentHash:   text("content_hash").notNull(),
  snapshot:      text("snapshot").notNull(),
  createdBy:     text("created_by"),
  createdAt:     timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  templateIdIdx:       index("agent_template_versions_template_id_idx").on(t.templateId, t.versionNumber),
  templateVersionUniq: uniqueIndex("agent_template_versions_template_version_uniq").on(t.templateId, t.versionNumber),
}));

// ---------------------------------------------------------------------------
// agent_run_triggers — per-run trigger gate (immediate / scheduled / recurring)
// ---------------------------------------------------------------------------
// One trigger per top-level run. Primary key IS the foreign key (one-to-one
// with agent_runs). The FK references agent_runs.id (NOT agent_run_instances —
// that table does not exist).
// ---------------------------------------------------------------------------

export const agentRunTriggers = cinatraSchema.table("agent_run_triggers", {
  runId:          text("run_id").primaryKey().references(() => agentRuns.id, { onDelete: "cascade" }),
  triggerType:    text("trigger_type").notNull().default("immediate"), // 'immediate' | 'scheduled' | 'recurring'
  scheduledAt:    timestamp("scheduled_at", { withTimezone: true }),
  cronExpression: text("cron_expression"),
  timezone:       text("timezone").notNull().default("UTC"),
  enabled:        boolean("enabled").notNull().default(true),
  releasedAt:     timestamp("released_at", { withTimezone: true }),
  // cinatra#2972 — the recurring schedule's "has fired once" stamp. See the
  // DDL leaf (src/lib/trigger-schema.ts) for why it is not `released_at`.
  lastFiredAt:    timestamp("last_fired_at", { withTimezone: true }),
  // cinatra#2972 — the stamp **Cancel schedule** writes. Deliberately not
  // `enabled`, which the trigger MCP tool already writes for other reasons.
  stoppedAt:      timestamp("stopped_at", { withTimezone: true }),
  jobSchedulerId: text("job_scheduler_id"),
  createdAt:      timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt:      timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  releasedAtIdx: index("agent_run_triggers_released_at_idx").on(t.releasedAt),
}));

// ---------------------------------------------------------------------------
// agent_run_pm_links — schedule↔PM-task sync link table (cinatra#317).
// ---------------------------------------------------------------------------
// One row per schedule-DEFINING trigger that has been mirrored to an external
// project-management provider (Plane today). Keyed by run_id (one-to-one with
// the trigger, which is itself one-to-one with the top-level agent_run), so the
// PM mirror tracks the schedule definition, NOT the recurring child runs.
//
// Deliberately a LINK TABLE (issue #317 "prefer a link table over columns on
// agent_run_triggers"): a Plane outage / missing provider leaves the trigger
// untouched — the absence of a link row is the natural "not mirrored" state and
// the trigger lifecycle never blocks on PM. external_task_id is nullable so a
// failed first push still records the attempt (provider + sync_error) without a
// task id. sync_error holds the last fail-open error text (null = healthy).
// version is an optimistic-concurrency counter for the reconcile loop (#318).
//
// FK on run_id → agent_runs.id ON DELETE CASCADE: deleting a run tears down its
// trigger AND its PM link row together (the external task cleanup is the
// connector's job via deleteTriggerTask, invoked from the trigger lifecycle).
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// The trigger schedule PROPOSAL tables (cinatra#2569, epic #2564 S5).
// All three are bootstrapped by src/lib/trigger-schedule-proposal-schema.ts.
// ---------------------------------------------------------------------------

// Every unconfirmed proposal row expires seven days after its token, even with no inputs.
export const triggerScheduleProposalInputs = cinatraSchema.table(
  "trigger_schedule_proposal_inputs",
  {
    consumeKey: text("consume_key").primaryKey(),
    orgId: text("org_id").notNull(),
    userId: text("user_id").notNull(),
    templateId: text("template_id").notNull(),
    inputParams: text("input_params").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    expiryIdx: index("trigger_schedule_proposal_inputs_expiry_idx").on(t.expiresAt),
  }),
);

export function proposalInputsExpired() {
  const inputs = triggerScheduleProposalInputs;
  return sql`(${inputs.expiresAt} < now() - interval '7 days')`;
}

/**
 * The SINGLE-USE consume edge for a schedule proposal.
 *
 * The proposal token is stateless, self-contained and REPLAYABLE by
 * construction (see `src/lib/trigger-schedule-proposal-token.ts`) — signing
 * something twice is free. What is not free is spending it twice, and that is
 * this table: `consume_key` is the PRIMARY KEY, so the SECOND Confirm carrying
 * the same proposal loses the insert and the whole transaction — INCLUDING the
 * run it was about to create — rolls back. The loser then reads this row and
 * answers with the ORIGINAL `run_id`.
 *
 * `run_id` is NOT NULL because it is written in the SAME transaction as the run
 * it names: a consume row without a run cannot exist, so "the proposal was
 * spent" and "the run exists" are the same fact and can never disagree.
 */
export const triggerScheduleProposalConsumes = cinatraSchema.table(
  "trigger_schedule_proposal_consumes",
  {
    /** sha256 of the proposal's per-mint nonce — never the token itself. */
    consumeKey: text("consume_key").primaryKey(),
    runId:      text("run_id").notNull().references(() => agentRuns.id, { onDelete: "cascade" }),
    orgId:      text("org_id").notNull(),
    templateId: text("template_id").notNull(),
    consumedBy: text("consumed_by").notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    runIdx: index("trigger_schedule_proposal_consumes_run_idx").on(t.runId),
  }),
);

export type TriggerScheduleProposalConsumeRow =
  typeof triggerScheduleProposalConsumes.$inferSelect;

/**
 * The schedule-INSTALL outbox intent.
 *
 * A trigger has TWO halves: the durable row, and the BullMQ scheduler that
 * makes it fire. They live in different systems, so they cannot be written
 * atomically — and the failure that matters is the one where the schedule
 * becomes visible before the run is armed, because a release firing on a
 * not-armed run logs and skips, and a one-shot fire is then lost forever.
 *
 * So Confirm commits an INTENT instead of installing anything, and a drain
 * performs the install in a PINNED ORDER — arm the run, THEN expose the
 * schedule — with at-least-once retry. `run_id` is the PK: one install per run,
 * so a re-driven Confirm or a crashed drain can never queue a second.
 */
export const triggerScheduleInstallOutbox = cinatraSchema.table(
  "trigger_schedule_install_outbox",
  {
    runId:          text("run_id").primaryKey().references(() => agentRuns.id, { onDelete: "cascade" }),
    orgId:          text("org_id").notNull(),
    /** The acting human, re-minted as org-write authority by the drain. */
    requestedBy:    text("requested_by").notNull(),
    triggerType:    text("trigger_type").notNull(),
    scheduledAt:    timestamp("scheduled_at", { withTimezone: true }),
    cronExpression: text("cron_expression"),
    timezone:       text("timezone").notNull().default("UTC"),
    /** pending | installing | done | failed */
    status:         text("status").notNull().default("pending"),
    attempts:       integer("attempts").notNull().default(0),
    maxAttempts:    integer("max_attempts").notNull().default(20),
    leaseToken:     text("lease_token"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    lastError:      text("last_error"),
    /** Stamped by the drain the moment the run is ARMED — i.e. the moment a
     *  fire can no longer be lost. The step the whole ordering exists for. */
    armedAt:        timestamp("armed_at", { withTimezone: true }),
    createdAt:      timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt:      timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    statusIdx: index("trigger_schedule_install_outbox_status_idx").on(t.status, t.createdAt),
  }),
);

export type TriggerScheduleInstallOutboxRow =
  typeof triggerScheduleInstallOutbox.$inferSelect;

export const agentRunPmLinks = cinatraSchema.table("agent_run_pm_links", {
  runId:         text("run_id").primaryKey().references(() => agentRuns.id, { onDelete: "cascade" }),
  provider:      text("provider").notNull(), // PM provider id, e.g. 'plane'
  externalTaskId: text("external_task_id"),  // provider work-item id; null until first successful push
  syncedAt:      timestamp("synced_at", { withTimezone: true }), // last successful mirror; null until first success
  syncError:     text("sync_error"),         // last fail-open error text; null = healthy
  version:       integer("version").notNull().default(0), // optimistic-concurrency counter (reconcile #318)
  createdAt:     timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt:     timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  providerIdx: index("agent_run_pm_links_provider_idx").on(t.provider),
}));

// ---------------------------------------------------------------------------
// run_co_owners — per-run sharing join table.
// Composite PK (run_id, user_id) is the natural uniqueness AND lookup index.
// FK on run_id with ON DELETE CASCADE ensures rows are removed when the
// underlying agent_run is deleted.
//
// Cross-schema FKs to Better Auth public."user"
// (run_co_owners_user_id_fkey, run_co_owners_granted_by_fkey) are added by
// the runtime migration in src/lib/drizzle-store.ts. The Drizzle schema
// here intentionally does NOT declare references() for those columns:
// importing the betterAuthUsers symbol from src/lib/better-auth-db.ts into
// this package crosses the cinatra-app -> agent-builder package boundary
// and trips the AGENTS.md "no cross-package internal imports" rule. The
// runtime migration is the source of truth for those constraints; the
// in-app drizzle layer treats user_id / granted_by as plain text.
// ---------------------------------------------------------------------------

export const runCoOwners = cinatraSchema.table("run_co_owners", {
  runId:     text("run_id").notNull().references(() => agentRuns.id, { onDelete: "cascade" }),
  userId:    text("user_id").notNull(),
  grantedBy: text("granted_by").notNull(),
  grantedAt: timestamp("granted_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  pk:        primaryKey({ columns: [t.runId, t.userId] }),
  userIdIdx: index("run_co_owners_user_id_idx").on(t.userId),
}));

// ---------------------------------------------------------------------------
// project_dispatch_attempts — the dynamic-dispatch primitive's dispatch-attempt
// LEDGER (cinatra#1032 deliverable 2). One row per deliberate dispatch attempt,
// UNIQUE (org_id, item_natural_key, action_version) — the ledger key. The row
// is written AHEAD of createAgentRun and carries the deterministically derived
// idempotency_key passed VERBATIM to createAgentRun, so a tick that crashes
// between dispatch and record re-converges onto the SAME child run (via
// agent_runs_idempotency_key_uniq) instead of dispatching a duplicate.
//
// run_id is provenance only — deliberately NO foreign key: the ledger is
// append-only history that outlives the operational run row (an FK SET NULL
// would erase the historical run identity and re-open a redispatch ambiguity;
// a dispatched row whose run cannot be read surfaces as DISPATCH_RUN_MISSING,
// never as a fresh dispatch under the same action version).
// version is the optimistic-CAS counter (agent_run_pm_links precedent).
// ---------------------------------------------------------------------------

export const projectDispatchAttempts = cinatraSchema.table("project_dispatch_attempts", {
  id:             text("id").primaryKey(), // `pda_<uuid>`
  orgId:          text("org_id").notNull(),
  projectRef:     text("project_ref").notNull(),      // PM project scope (natural-key prefix)
  itemNaturalKey: text("item_natural_key").notNull(), // `<projectRef>/<taskId>` (immutable)
  actionVersion:  integer("action_version").notNull(),// deliberate-retry counter
  workerRole:     text("worker_role").notNull(),      // allowlist binding provenance
  workerPackage:  text("worker_package").notNull(),
  workerVersionConstraint: text("worker_version_constraint").notNull(), // canonical `kind:value` fingerprint
  idempotencyKey: text("idempotency_key").notNull(),  // passed VERBATIM to createAgentRun
  runId:          text("run_id"),                     // provenance; null until settled (NO FK, see above)
  status:         text("status").notNull().default("pending"), // 'pending' | 'dispatched' | 'failed' (CHECK in DDL)
  error:          text("error"),                      // last dispatch error; null = healthy
  version:        integer("version").notNull().default(0), // optimistic-CAS counter
  createdAt:      timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt:      timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  itemActionUniq: uniqueIndex("project_dispatch_attempts_item_action_uniq").on(t.orgId, t.itemNaturalKey, t.actionVersion),
  projectIdx:     index("project_dispatch_attempts_project_idx").on(t.orgId, t.projectRef),
}));

// ---------------------------------------------------------------------------
// project_leases — the project-level lease (cinatra#1032 deliverable 2): at
// most one active tick per PM project scope. Keyed (org_id, project_ref).
// `version` is the FENCING token — bumped on every (re)acquisition, so a stale
// holder (crashed/expired tick) presenting an old version is rejected by the
// lease-fenced ledger claim even after the lease row was stolen. Stale-lease
// recovery = an acquire whose conditional upsert only wins when
// expires_at <= now() (or the caller is the live holder re-acquiring).
// ---------------------------------------------------------------------------

export const projectLeases = cinatraSchema.table("project_leases", {
  orgId:       text("org_id").notNull(),
  projectRef:  text("project_ref").notNull(),
  holderId:    text("holder_id").notNull(),
  acquiredAt:  timestamp("acquired_at", { withTimezone: true }).notNull().defaultNow(),
  heartbeatAt: timestamp("heartbeat_at", { withTimezone: true }).notNull().defaultNow(),
  expiresAt:   timestamp("expires_at", { withTimezone: true }).notNull(),
  version:     integer("version").notNull().default(1), // fencing token
}, (t) => ({
  pk: primaryKey({ columns: [t.orgId, t.projectRef] }),
}));

// ---------------------------------------------------------------------------
// project_instances — the project-instance registry (cinatra#1032
// deliverable 3): the STICKY instantiation-time binding record, keyed
// (org_id, project_ref).
//
//   template_package / template_id — which installed agent package's
//   `cinatra/project-template.json` the project was instantiated from; the
//   template's stable id is pinned so dispatch refuses a template swap under
//   the same project ref.
//   pm_agent_package — the PM SEAT: the project-management agent (the
//   pm-work-store capability binding, proven at instantiation). Only this
//   agent's tick runs may dispatch workers for the project.
//   provider_id / provider_mode — the PM work-store provider chosen ONCE at
//   instantiation ('configured' = an explicitly configured provider won;
//   'auto' = exactly one connected provider existed; CHECK in DDL). Selection
//   fails closed on none/several; no runtime path re-runs selection, so a
//   project can never silently migrate between PM tools.
//   project_id — nullable cinatra project refinement (mirrors
//   agent_runs.project_id semantics).
// ---------------------------------------------------------------------------

export const projectInstances = cinatraSchema.table("project_instances", {
  orgId:           text("org_id").notNull(),
  projectRef:      text("project_ref").notNull(),
  projectId:       text("project_id"),
  templatePackage: text("template_package").notNull(),
  templateId:      text("template_id").notNull(),
  templateDigest:  text("template_digest").notNull(), // finalized-install digest at instantiation (provenance)
  pmAgentPackage:  text("pm_agent_package").notNull(),
  providerId:      text("provider_id").notNull(),
  providerMode:    text("provider_mode").notNull(), // 'configured' | 'auto' (CHECK in DDL)
  createdAt:       timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt:       timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  pk: primaryKey({ columns: [t.orgId, t.projectRef] }),
}));

// ---------------------------------------------------------------------------
// agent_run_tokens — the LIVE per-run credentials of the #1193 run-token spine
//
// WHY A SET AND NOT ONE COLUMN. `agent_runs.run_token_hash` holds the CURRENT
// leg's credential, but a WayFlow run executes as a SEQUENCE of A2A tasks: the
// initial dispatch, then one resumed task per HITL gate. Only the sha256 hash is
// ever persisted, so a resume cannot re-send the original raw token — it must
// mint a fresh one. Overwriting a single column would INVALIDATE the previous
// leg's token, and the legs are not strictly serialized in practice:
//   - the artifact-review resume outbox is at-least-once BY DESIGN (a lease can
//     lapse while the first blocking send is still executing);
//   - a send can be ACCEPTED by WayFlow and then lose its HTTP response, so the
//     retry rotates while the accepted task is still running;
//   - `agent_run_stop` documents that the background job may still be mid-step,
//     so a "stopped" run is not provably parked at a gate.
// In all three the older, still-executing task would present a token that no
// longer resolves — a 403 on a LIVE callback and a fail-closed (unattributed)
// MCP write. This table therefore holds EVERY credential currently honored for a
// run, so a rotation is ADDITIVE and never strands an in-flight leg.
//
// `token_hash` is the PRIMARY KEY, so the verifier stays exactly what #1193
// specified: ONE index probe resolving at most one run, with no newest-wins
// tie-break and no body-id fallback. Rows are NEVER pruned: nothing here can
// distinguish a live leg from a dead one (the A2A timeout is a client-side
// abort, not a server-side execution bound), and a wrongly-pruned row 403s a
// live callback — see run-token-store.ts. Growth is one small row per leg.
// Only hashes are stored; a database read can never recover a live token.
// ---------------------------------------------------------------------------

export const agentRunTokens = cinatraSchema.table("agent_run_tokens", {
  tokenHash: text("token_hash").primaryKey(),
  runId:     text("run_id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

// #3745: immutable per-dispatch source identity. No mutable template fallback.
export const agentRunOutwardActionPolicies = cinatraSchema.table("agent_run_outward_action_policies", {
  runId: text("run_id").primaryKey(), orgId: text("org_id").notNull(),
  executionAttemptId: text("execution_attempt_id").notNull(),
  policy: jsonb("policy").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
// A durable burned gate is never removed by gate/run deletion. No CASCADE and
// no stored argument/parallel approval. Remote effect failure does not refund it.
export const artifactReviewActionConsumptions = cinatraSchema.table("artifact_review_action_consumptions", {
  gateId: text("gate_id").primaryKey(), runId: text("run_id").notNull(), orgId: text("org_id").notNull(),
  stepId: text("step_id").notNull(), toolIdentity: jsonb("tool_identity").notNull(),
  executedSourceSha256: text("executed_source_sha256").notNull(),
  consumedAt: timestamp("consumed_at", { withTimezone: true }).notNull().defaultNow(),
});

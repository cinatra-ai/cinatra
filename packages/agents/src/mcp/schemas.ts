/**
 * Pure Zod input schemas for all agents MCP tools.
 * No server imports — safe to import in unit tests.
 */
import type { McpToolMarkings } from "@cinatra-ai/mcp-server";
import { z } from "zod";
import { AGENT_RUN_GET_MAX_WAIT_MS, AGENT_RUN_GET_MIN_WAIT_MS, RUN_START_REPLY_RULE } from "../run-status";
import { AGENT_RUN_TIMEOUT_MAX_SECONDS } from "../wayflow-url";
import { AGENT_RUN_START_KEY_GRAMMAR, AGENT_RUN_START_KEY_RE } from "../run-status";
import { AgentApprovalAccessTargetSchema } from "../auth-policy-types";

/**
 * One tool's registration data. `outward: {}` states that the tool acts outward
 * on a person's behalf (it publishes, or answers a person's pending gate): on an
 * agent run's frame it is served only with the person's recorded decision
 * (src/lib/authz/mcp-boundary.ts); `outward: "none"` states that it does not
 * (cinatra#6423). The registry hands either to the registration.
 * `annotations`: the five markings by what the handler does (scripts/audit/tool-markings-gate.md).
 */
export type ToolMeta = { description: string; inputSchema: z.ZodTypeAny; outward?: Record<string, never> | "none"; annotations?: McpToolMarkings };

export const AGENT_BUILDER_TOOL_META: Record<string, ToolMeta> = {
  "agent_compile": {
    description: "Compile a natural language workflow description into a structured agent definition using available MCP tools.",
    inputSchema: z.object({
      sourceNl: z.string().describe("Natural language description of the workflow to compile."),
      executionProvider: z.enum(["wayflow"]).optional().describe("Execution backend. Only 'wayflow' is accepted because LangGraph is retired. Defaults to 'wayflow'."),
    }),
    // Saves nothing: the model's usage record and the audit entry of a server
    // connection are records of the call itself.
    annotations: { title: "Compile an agent definition", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  "agent_save": {
    description: "Save a compiled agent definition as a reusable template with a version snapshot.",
    inputSchema: z.object({
      name: z.string().describe("Human-readable name for the agent template."),
      description: z.string().optional().describe("Optional description of what this agent does."),
      sourceNl: z.string().describe("Original natural language description."),
      compiledPlan: z.string().optional().describe("JSON string of the compiled CompiledStep[] array. Omit or pass '[]' when not applicable."),
      inputSchema: z.string().describe("JSON string of the JSON Schema for workflow inputs."),
      outputSchema: z.string().optional().describe("JSON string of the JSON Schema for workflow outputs."),
      approvalPolicy: z.string().optional().describe("JSON string of the approval policy for steps."),
      taskSpec: z.string().optional().describe("Free-form task specification string returned by agent_compile."),
      type: z.enum(["leaf", "proxy", "orchestrator", "parallel", "supervisor", "iterative", "flow", "node"]).optional().describe("Agent type classification. 'leaf' = executes steps directly (default); 'proxy' = installed external agent package; 'orchestrator' = multi-agent coordinator composed of sub-agents. 'parallel' = fan-out/map-reduce; 'supervisor' = LLM supervisor loop; 'iterative' = refinement loop. 'flow' = WayFlow multi-step orchestrator (OAS 26.1.0+). 'node' = WayFlow single-step node. Defaults to 'leaf'."),
    }),
    annotations: { title: "Save an agent template", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  "agent_run": {
    description:
      "Run an installed Cinatra agent. **Use this as the FIRST ACTION when the user explicitly asks to use, run, invoke, call, or dispatch an agent, or when the user names an agent package (the canonical scoped form looks like '@cinatra-ai/<slug>-agent').** Prefer `packageName`; do NOT call `agent_list` first when the packageName is already present in the prompt. Use `templateId` only when a prior tool result returned a UUID. Exactly one of `packageName` or `templateId` is required; passing both returns `Pass exactly one of templateId or packageName to agent_run.`. When passing `packageName` with a vendor scope that EXACTLY matches this instance's operator-vendor namespace (e.g. `@<your-instance-namespace>/<slug>`), the resolver auto-aliases to the canonical `@cinatra-ai/<slug>` so in-repo agents are reachable regardless of which scope a chat assistant scraped from Verdaccio. Arbitrary third-party scopes are NOT collapsed — `@somevendor/foo` returns `Template not found`. In the source-authoring pipeline this is also the final step: after `agent_source_write` → `agent_source_validate` → `agent_source_compile` → `agent_source_publish`, call `agent_run` to execute the published agent. Returns `{ runId, status, message }` on success — the run is async (BullMQ) — or a structured rejection like `{ code: 'WAYFLOW_AGENT_NOT_REGISTERED' | 'WAYFLOW_NOT_CONFIGURED', error, ... }` when a preflight check rejects dispatch. " +
      RUN_START_REPLY_RULE,
    inputSchema: z.object({
      templateId: z.string().optional().describe("UUID of the agent template to run. Use only when a prior tool result returned it. Otherwise prefer `packageName`."),
      packageName: z.string().optional().describe("Package name of the agent to run (canonical scoped form '@cinatra-ai/<slug>-agent'). Resolved against `agent_templates.package_name` with current-vendor → `@cinatra-ai/<slug>` alias fallback. Mutually exclusive with `templateId`."),
      inputParams: z.string().optional().describe("JSON string of input parameters for the workflow run."),
      timeoutSeconds: z.number().int().min(1).max(AGENT_RUN_TIMEOUT_MAX_SECONDS).optional().describe(`Optional server-side timeout in seconds. The run self-terminates with a 'timed_out' error state if execution exceeds this limit. Max ${AGENT_RUN_TIMEOUT_MAX_SECONDS}s (24h) — aligned with the WayFlow ApiNode + A2A batch-LLM SLA. Omit for no timeout (default behavior).`),
      idempotencyKey: z.string().regex(AGENT_RUN_START_KEY_RE).optional().describe(`Optional key that makes this start happen at most once: a later agent_run with the same key from the same caller in the same organization starts nothing and returns the first run (with alreadyStarted: true). A first run still queued is put in the queue again; when that is not possible now, the answer says so with requeued: false and the reason. That holds when the first run failed or had other inputs too; pass a new key to start again. Use a stable key per piece of work, for example a task id. ${AGENT_RUN_START_KEY_GRAMMAR}. Omit to start a new run every time.`),
      startAt: z.string().optional().describe("Optional later start: one exact instant, ISO with offset, for example 2027-03-01T09:00:00Z. At most three digits for the fraction of a second. The run waits and starts at that time; a time that is over or less than a second away is refused. With an idempotencyKey that already names a run, nothing is started or changed: the answer states what is stored for that run, and is an error unless that run waits for the same time with the same inputs and timeout. A run of another project or scope is not described. Omit to start now."),
    }),
    annotations: { title: "Run an agent", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  "agent_list": {
    description: "List saved agent templates. Supports search, status/mode filtering, and pagination. Returns items[], total, and hasMore.",
    inputSchema: z.object({
      query: z.string().optional().describe("Case-insensitive name search."),
      status: z.enum(["draft", "published", "archived"]).optional().describe("Filter by template status."),
      packageName: z.string().optional().describe("Exact package name filter (canonical scoped form '@cinatra-ai/<slug>-agent'). When provided, only templates with this exact packageName are returned."),
      limit: z.number().int().min(1).max(200).optional().describe("Max results per page (default 50, max 200)."),
      offset: z.number().int().min(0).optional().describe("Number of results to skip for pagination (default 0)."),
    }),
    annotations: { title: "List agent templates", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  "agent_get": {
    description: "Retrieve a saved agent template by ID. Returns the full template including compiledPlan, taskSpec, inputSchema, and sourceNl.",
    inputSchema: z.object({
      templateId: z.string().describe("ID of the agent template to retrieve."),
    }),
    annotations: { title: "Read an agent template", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  "agent_run_get": {
    description:
      "Get the status and results of an agent run by ID. Returns status, stepResults, error, startedAt, and completedAt. A run ENDS at 'completed', 'failed' or 'stopped', and WAITS ON A PERSON at 'pending_approval', 'pending_input' or 'pending_trigger' — a run in any of those three moves again only when somebody acts, never on its own. Read a run with it when the person asks how that run is doing. When you started another agent and need its result in this same step, pass waitMs: the tool looks every two seconds, for about waitMs, until the run has ended or waits on a person, and the answer is the status of the last look; ask again if it is still queued or running. A run started in a conversation needs none of this: its own card re-reads the run and shows its progress there.",
    inputSchema: z.object({
      runId: z.string().describe("ID of the agent run to retrieve."),
      waitMs: z.number().int().min(AGENT_RUN_GET_MIN_WAIT_MS).max(AGENT_RUN_GET_MAX_WAIT_MS).optional().describe(`Optional: keep looking for about this many milliseconds (${AGENT_RUN_GET_MIN_WAIT_MS} to ${AGENT_RUN_GET_MAX_WAIT_MS}). Omit it to read the run once.`),
    }),
    annotations: { title: "Read an agent run", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  "agent_run_list": {
    description: "List agent builder runs. When templateId is omitted, returns runs across all templates for the org. Supports status filter and cursor-based pagination. Returns metadata only (id, templateId, status, inputParams, startedAt, completedAt). If nextCursor is present, call again with cursor=<nextCursor> to retrieve the next page. `total` counts all runs of the list that you may read, not only those of this page; runs you may not read are never counted.",
    inputSchema: z.object({
      templateId: z.string().optional().describe("ID of a specific agent template to filter by. Omit to return runs across all templates."),
      templateIds: z.array(z.string()).optional().describe("List of template IDs to filter by (multi-select). Takes precedence over templateId when both are provided."),
      status: z.enum(["queued", "running", "completed", "failed", "stopped", "pending_approval"]).optional().describe("Filter by run status."),
      limit: z.number().int().min(1).max(200).optional().describe("Max results per page (default 50, max 200)."),
      cursor: z.string().optional().describe("Opaque cursor token from a previous response's nextCursor field. Omit or pass undefined to start from the first page."),
      // Sealed-room read filter. When
      // set, results are restricted to runs with `agent_runs.project_id
      // = $projectId`. The handler 404-hides
      // if the actor has no read+ grant on the project. Subject to
      // CINATRA_SEALED_ROOM_AGENT_RUNS feature flag.
      projectId: z.string().nullish().describe("Sealed-room filter: restrict results to a single project (the actor must have a read+ grant)."),
    }),
    annotations: { title: "List agent runs", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  // `agent_run_update` is limited to the project-move surface. The other run fields
  // (status, errors, etc.) are not user-mutable — they are owned by the
  // `transitionRunStatus` state machine. This primitive's ONLY mutable
  // field today is `projectId`. Additional mutable fields require their
  // own design and guards.
  "agent_run_update": {
    description:
      "Update an agent run's mutable fields. The only currently-mutable field is `projectId` — move the run between projects (and into/out of ambient). Use `agent_run_move_with_outputs` to move the run AND its provenance-linked output objects in one transaction. Active runs (status not in {queued, completed, failed, stopped}) are rejected — finish or cancel the run before moving it.",
    inputSchema: z.object({
      runId: z.string().describe("ID of the agent run to update."),
      projectId: z
        .string()
        .nullable()
        .optional()
        .describe(
          "Target project_id to move the run into. Pass null to move OUT of a project (back to ambient). The actor must hold write/admin on the SOURCE project and write on the TARGET project (assertProjectWritable). Active-run status guards apply.",
        ),
      reason: z
        .string()
        .min(1)
        .max(500)
        .optional()
        .describe("Optional annotation recorded on the resource_project_moves audit row."),
    }),
    annotations: { title: "Move an agent run to a project", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  // `agent_run_move_with_outputs` moves
  // the run AND every provenance-linked output object (`objects.run_id =
  // runId`) in one transactional cascade. Cross-tenant moves are rejected
  // (the kernel cross-org guard fires on the project rows).
  "agent_run_move_with_outputs": {
    description:
      "Move an agent run AND every output object it created (objects.run_id = runId) to a new project in one transaction. Cross-tenant moves are rejected. Active-run status guards apply (status must be in {queued, completed, failed, stopped}). Audit rows in `resource_project_moves` are emitted for the run AND each moved object.",
    inputSchema: z.object({
      runId: z.string().describe("ID of the agent run to move."),
      newProjectId: z
        .string()
        .nullable()
        .describe(
          "Target project_id. Pass null to move OUT of any project (back to ambient).",
        ),
      reason: z
        .string()
        .min(1)
        .max(500)
        .optional()
        .describe("Optional annotation recorded on every resource_project_moves audit row."),
    }),
    annotations: { title: "Move an agent run and its outputs to a project", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  "agent_run_resume": {
    outward: {},
    description: "Resume a pending_approval agent run. Enqueues the resume job immediately. Use agent_run_get to poll until status changes from 'pending_approval'.",
    inputSchema: z.object({
      runId: z.string().describe("ID of the pending_approval run to resume."),
      userResponse: z.string().optional().describe("Optional structured-form response to send to WayFlow as the resume message — typically JSON.stringify of the renderer's payload. Wins over approvalNote when both are present. Passed through unchanged to preserve formatting. REQUIRED for a setup-input gate (a run paused before execution because required inputs were missing): pass JSON.stringify of an object of the missing input fields, e.g. JSON.stringify({ seedUrls: [\"https://...\"] }) — it is merged into the run's inputParams."),
      approvalNote: z.string().optional().describe("Optional free-text note used as the resume message when userResponse is absent. Trimmed before sending. Falls back to '[Approved by operator]' when both userResponse and approvalNote are missing or empty."),
    }),
    annotations: { title: "Resume an agent run", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  "agent_run_messages_list": {
    description: "List the message thread for an agent run. Returns all messages with role, messageType, body, and sequence. Use messageType='final' to fetch only the final assistant response (useful for verifying sentinel stripping).",
    inputSchema: z.object({
      runId: z.string().describe("ID of the agent run whose messages to retrieve."),
      messageType: z.enum(["setup", "user", "assistant", "tool", "final"]).optional().describe("Filter to a specific message type. Omit to return all messages."),
    }),
    annotations: { title: "List an agent run's messages", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  "agent_run_hitl_prompts_list": {
    description:
      "Run-scoped snapshot of THIS run's captured HITL amendment prompts (id, stepKey, message, submittedValues, schemaSnapshot, excluded, capturedAt), for pre-interrupt payload assembly by the run's OWN workflow. The run and its declaring agent package are derived from the run-bound invocation context — there is NO runId input and a caller-supplied one is ignored. Only callable from inside a run (deterministic pre-interrupt seam or an agent-run OBO frame); a bare chat/session call fails closed. Returns { runId, agentPackageName, prompts[] }.",
    inputSchema: z.object({}).describe("No input — run + declaring agent package come from the invocation context."),
    annotations: { title: "List a run's captured prompts", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  "agent_run_hitl_prompts_exclude": {
    description:
      "Batch, idempotent (un)exclusion of THIS run's own captured HITL prompts — flags them so autosave / payload assembly skips (or re-includes) them. Every id must belong to the current run + declaring agent package; any unknown id rejects the whole batch (no partial application). The run, declaring agent package, and actor are context-derived, never caller input. Returns { runId, agentPackageName, excluded, requested, applied, ids[] }.",
    inputSchema: z.object({
      ids: z.array(z.string().min(1)).min(1).max(500).describe("Prompt ids to (un)exclude. Every id MUST belong to the current run + declaring agent; unknown ids reject the batch. Bounded at 500."),
      excluded: z.boolean().optional().describe("Target exclusion state. Defaults true (exclude). Pass false to re-include. Idempotent."),
    }),
    annotations: { title: "Exclude a run's captured prompts", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  "agent_run_stop": {
    description: "Stop a running agent run by ID. Marks the run as stopped in the database; the background job halts after its current step completes.",
    inputSchema: z.object({
      runId: z.string().describe("ID of the agent run to stop."),
    }),
    annotations: { title: "Stop an agent run", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  "agent_runs_stop": {
    description: "Bulk-stop agent runs. Accepts either a templateId (the active runs of that template) or an explicit list of runIds. Only runs the caller may stop are stopped and counted. Returns a summary of stopped vs. already-terminal counts.",
    inputSchema: z.object({
      templateId: z.string().optional().describe("Stop the active runs of this template that the caller may stop. Used only when no runIds are given."),
      runIds: z.array(z.string()).optional().describe("Explicit list of run IDs to stop. Takes precedence over templateId when both are provided; an empty list stops nothing."),
    }).refine((v) => v.templateId !== undefined || v.runIds !== undefined, {
      message: "Provide either templateId or runIds.",
    }),
    annotations: { title: "Stop several agent runs", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  "agent_delete": {
    description: "Permanently delete a saved agent template by ID.",
    inputSchema: z.object({
      templateId: z.string().describe("ID of the agent template to delete."),
    }),
    annotations: { title: "Delete an agent template", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  "agent_template_duplicate": {
    description: "Duplicate an existing agent template. Creates a new draft copy with the same taskSpec, compiledPlan, and schemas. Optionally provide a new name; defaults to 'Copy of <original name>'.",
    inputSchema: z.object({
      templateId: z.string().describe("ID of the template to duplicate."),
      name: z.string().optional().describe("Name for the new copy. Defaults to 'Copy of <original name>'."),
    }),
    annotations: { title: "Duplicate an agent template", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  "agent_update": {
    description: "Update fields of a saved agent template in place (name, description, taskSpec, sourceNl, status, inputSchema, approvalPolicy, type, executionProvider, agentDependencies). executionProvider only accepts 'wayflow'.",
    inputSchema: z.object({
      templateId: z.string().describe("ID of the agent template to update."),
      name: z.string().optional().describe("New human-readable name."),
      description: z.string().optional().describe("New description."),
      taskSpec: z.string().optional().describe("Replacement agentic task spec string."),
      sourceNl: z.string().optional().describe("Replacement natural-language source description."),
      status: z.enum(["draft", "published", "archived"]).optional().describe("New status. Use 'published' to promote a draft template to active use, 'archived' to retire it."),
      inputSchema: z.record(z.string(), z.unknown()).optional().describe("Replacement JSON Schema object for agent inputs (including x-setup-steps). Replaces the entire inputSchema field."),
      type: z.enum(["leaf", "proxy", "orchestrator", "parallel", "supervisor", "iterative", "flow", "node"]).optional().describe("Agent type classification. Use to promote/demote an existing template between 'leaf' (direct execution), 'proxy' (installed external agent), and 'orchestrator' (multi-agent coordinator). 'parallel' = fan-out/map-reduce; 'supervisor' = LLM supervisor loop; 'iterative' = refinement loop. 'flow' = WayFlow multi-step orchestrator (OAS 26.1.0+). 'node' = WayFlow single-step node (OAS 26.1.0+)."),
      executionProvider: z.enum(["wayflow"]).optional().describe("Execution backend. Only 'wayflow' is accepted because LangGraph is retired. Existing DB rows with 'langgraph' or 'default' values remain readable but cannot be written via this tool."),
      packageName: z.string().optional().describe("Set the stable package identity for a proxy_v1 agent (e.g. '@cinatra/my-agent'). Can only be set once — rejected with an error if packageName is already set on the template."),
      /**
       * @deprecated DECLARE/WRITE surface for the legacy `cinatra.agentDependencies`
       * vocabulary. The canonical replacement is `cinatra.dependencies`. Kept
       * during the deprecation window for back-compat. (Removal tracked as a
       * follow-up milestone.)
       */
      agentDependencies: z.record(z.string(), z.string()).optional().describe("[DEPRECATED — use the canonical cinatra.dependencies vocabulary] Child agent dependencies for orchestrator templates. Maps packageName to semver range (e.g. { '@cinatra/stage-1': '^1.0.0' }). Pass {} to clear all dependencies."),
      approvalPolicy: z.record(z.string(), z.unknown()).optional().describe("Replacement approval policy object (e.g. { steps: [...] }). Replaces the entire approvalPolicy field. Use to update HITL step definitions, renderers, gateCount, and hitlOwnedBy without republishing the agent package. For a package whose source the runtime mounts, a run takes its steps from the installed version, so an approvalPolicy edit applies only to agents without a mounted source."),
    }),
    annotations: { title: "Update an agent template", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  "agent_export": {
    description: "Export an agent template's canonical on-disk OAS source package as a portable ZIP archive (base64-encoded). The ZIP contains cinatra/oas.json (the OAS Flow 26.1.0 agent definition), manifest.json with format metadata, and — when present on disk — the package's real sidecar files: package.json (package identity + SPDX license) and LICENSE/LICENSE.md/COPYING/.spdx (required by agent_import's license gate). Use agent_import to restore the agent on any Cinatra instance. Fails with an explicit error (no ZIP) when the template has no canonical on-disk OAS source (e.g. a DB-only template without a packageName): the DB row is a derived cache and cannot be inverted into an importable definition — materialize the source package first via agent_source_write + agent_source_compile.",
    inputSchema: z.object({
      templateId: z.string().describe("ID of the agent template to export."),
    }),
    annotations: { title: "Export an agent package", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  "agent_import": {
    description: "Import an agent template from a ZIP archive created by agent_export. When the archive carries a package.json whose name matches an existing template's packageName, that template is updated in place (upsert); otherwise a new template is created with a fresh ID (the original OAS Flow id is preserved inside cinatra/oas.json for provenance). Newly created templates start in 'draft' status. An archive whose package is installed is refused and nothing changes. The answer's check lists what the common extension check finds in the archive, the required dependencies that are not installed and whether the package's SDK version statement admits this host; none of these refuses the import. state 'incomplete' means that the check ended before the rules about the package, and 'could-not-run' that the archive was not checked; neither means that it is clean.",
    inputSchema: z.object({
      zipBase64: z.string().describe("Base64-encoded ZIP archive produced by agent_export."),
      name: z.string().optional().describe("Override the agent name on import. If omitted, the original name from the archive is used."),
    }),
    annotations: { title: "Import an agent package", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  "agent_registry_publish": {
    outward: {},
    description: "Publish an agent template to Verdaccio as an installable Cinatra agent package. Requires a user-supplied semver and returns packageName, packageVersion, registryUrl, published/alreadyPublished flags, plus detailPath — the canonical workspace URL (e.g. `/agents/<vendor>/<slug>/new`) callers should use verbatim when linking the published agent. Never compose the URL from packageName yourself. Every package needs a license: the one of its source folder, or else the `license` input. Without one the publish is refused; ask the person which license they want and never choose one for them.",
    inputSchema: z.object({
      templateId: z.string().describe("ID of the agent template to publish."),
      semver: z.string().describe("Semantic version string used as the Verdaccio package version (for example '1.0.0')."),
      changelog: z.string().optional().describe("What changed in this release. Defaults to 'Initial release'."),
      license: z
        .string()
        .optional()
        .describe("The license the person publishes this agent under: an SPDX name, or 'SEE LICENSE IN <file>' for a text in a file at the top level of the package's source folder. Needed when that folder's package.json states none; when it states one, leave this out or state the same."),
      licenseAcknowledged: z
        .boolean()
        .optional()
        .describe("Set to true after the user acknowledges a copyleft license. Required when the package has a copyleft license (GPL/AGPL/LGPL/MPL-2.0)."),
    }),
    annotations: { title: "Publish an agent to the registry", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  },
  "agent_registry_list": {
    description: "List non-deprecated Cinatra agent packages published to Verdaccio. Returns items[], total, hasMore. Each item includes packageName, packageVersion, title, description, changelog, riskLevel, hasApprovalGates, toolAccess, publishedAt, and registry URLs.",
    inputSchema: z.object({
      limit: z.number().int().min(1).max(200).optional().describe("Max results per page (default 50, max 200)."),
      offset: z.number().int().min(0).optional().describe("Number of results to skip for pagination (default 0)."),
    }),
    annotations: { title: "List agent packages in the registry", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  // Registry delete/unpublish operations live under the kind-agnostic
  // extensions_registry_delete / extensions_registry_unpublish tools
  // (registered in the @cinatra-ai/extensions MCP surface alongside
  // extensions_force_delete / extensions_purge).
  // Registry unpublish/delete are package-name+version operations with no
  // kind/DB/disk semantics, so they belong in the extension-lifecycle
  // namespace, not the agent-builder one.
  "agent_version_diff": {
    description: "Return a unified line diff between two snapshots of the same agent template. Both version IDs must belong to the given templateId.",
    inputSchema: z.object({
      templateId: z.string().min(1).describe("ID of the agent template that owns both versions."),
      fromVersionId: z.string().min(1).describe("ID of the earlier (from) version."),
      toVersionId: z.string().min(1).describe("ID of the later (to) version."),
    }),
    annotations: { title: "Compare two agent versions", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  "agent_version_get": {
    description: "Retrieve a single agent template version record including its full parsed snapshot.",
    inputSchema: z.object({
      versionId: z.string().min(1).describe("ID of the version to retrieve."),
    }),
    annotations: { title: "Read an agent version", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  "agent_version_list": {
    description: "List version history for an agent template ordered by versionNumber DESC. Returns { items, total, hasMore, nextCursor? } — pass nextCursor as cursor to fetch the next page.",
    inputSchema: z.object({
      templateId: z.string().min(1).describe("ID of the agent template whose versions to list."),
      limit: z.number().int().min(1).max(100).optional().describe("Max results per page (default 20, max 100)."),
      cursor: z.string().optional().describe("Opaque cursor token from a previous response's nextCursor field. Omit to start from the first page."),
    }),
    annotations: { title: "List an agent's versions", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  "agent_version_rollback": {
    description: "Restore an agent template to a previous version snapshot. Applies the target snapshot to the live template and moves the 'current' version pointer to the target — no new version row is created. The target snapshot row is never mutated. Follows the setting for changing the agent.",
    inputSchema: z.object({
      templateId: z.string().min(1).describe("ID of the agent template to roll back."),
      targetVersionId: z.string().min(1).describe("ID of the version to roll back to. Must belong to the given templateId."),
    }),
    annotations: { title: "Restore an agent version", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  "agent_source_list": {
    description:
      "Exploration tool — use before starting the source-authoring pipeline. Lists all agent definition files (cinatra/oas.json) in the extension source directory. Returns items[], total, warnings[]. Each item includes path, packageName, packageVersion, name, description, and shadowed (null, or { by, note } when another directory with the same slug is the one agent_source_read selects). A source directory that is not at <vendor>/<slug>/cinatra/oas.json (an agent.json, or a flat <slug>/ directory) is not listed; its warnings[] entry names the directory, the file found and the exact place the definition must be.",
    inputSchema: z.object({}),
    annotations: { title: "List agent source files", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  "agent_source_read": {
    description:
      "Exploration tool — use before agent_source_write to inspect the current definition. Reads the OAS Flow file <vendor>/<packageSlug>/cinatra/oas.json from the extension source directory, in the operator's own vendor directory first, then in cinatra-ai. Only cinatra/oas.json is read: when the first directory that holds a definition file for the slug has only an old-layout file (cinatra/agent.json or agent.json), the call returns an error that names that file and the exact place to move it. Returns the parsed content and file path. For platform administrators; for anyone else no file is found.",
    inputSchema: z.object({
      packageSlug: z
        .string()
        .describe(
          "Package directory name under `extensions/<instance namespace>/` (e.g. 'email-outreach'). Must not contain path separators.",
        ),
    }),
    annotations: { title: "Read an agent source file", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  "agent_source_write": {
    description:
      "ADMIN-ONLY (platform_admin). Live source mutation: write an OAS Flow 26.1.0 agent definition to `extensions/<instance namespace>/<packageSlug>/cinatra/oas.json`, where the instance namespace is the vendor segment this instance publishes under. An old-layout file (cinatra/agent.json or agent.json) is neither read nor overwritten; the definition always goes to cinatra/oas.json. Creates directories and files as needed. The caller is responsible for bumping packageVersion before writing. Source-authoring pipeline step 1 of 5: agent_source_write → agent_source_validate → agent_source_compile → agent_source_publish → agent_run. Non-admin invocations are rejected by both the delegated-chat tool policy and the handler's admin gate; the non-admin proposal→approval workflow runs through a separate `agent_creation_request` store — never these live tools.",
    inputSchema: z.object({
      packageSlug: z
        .string()
        .describe(
          "Package directory name under `extensions/<instance namespace>/` (e.g. 'my-research-agent'). Must not contain path separators.",
        ),
      content: z
        .string()
        .describe(
          "JSON string of the agent definition (compact OAS v26.1.0 Flow format — agentspec_version, component_type: Flow, nodes, control_flow_connections, $referenced_components).",
        ),
      // Append-only creation-progress emit context.
      // ONLY `runId` is caller-supplied; the notification recipient is ALWAYS
      // server-derived from the request actor (HumanUser only). Unset, or a
      // non-human actor, makes the writing_files progress event a no-op.
      progressContext: z
        .object({
          runId: z
            .string()
            .describe(
              "The chat-dispatch BullMQ runId this write belongs to. The writing_files progress notification is tagged with this runId. Recipient is server-derived from the actor — never caller-controlled.",
            ),
        })
        .optional()
        .describe(
          "Optional append-only progress context. When set together with a HumanUser actor, the handler emits a writing_files progress event after the write preflight passes.",
        ),
    }),
    annotations: { title: "Write an agent definition file", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  "agent_source_write_files": {
    description:
      "ADMIN-ONLY (platform_admin). Live source mutation: write the supplementary agent package file — package.json — that agent_source_write does not cover. An agent package carries NO SKILL.md: the agent's instructions go into the system_prompt of its model step in the flow (agent_source_write), and knowledge it needs belongs in its own skill package, declared as a dependency; a non-blank skillMd is refused. Files land under `extensions/<instance namespace>/<packageSlug>/`, where the instance namespace is the vendor segment this instance publishes under (the same segment as the scope of the package name). The handler normalizes package.json#name to `@<vendorName>/<packageSlug>` defensively, where vendorName is read from `readInstanceIdentity().vendorName` (falling back to `instanceNamespace`, then to `cinatra-ai`). When the rescope changes the name, the response includes a `nameNormalized: { from, to }` hint so callers can correct future writes. Creates directories recursively. Overwrites existing files. Called once per agent creation, or when updating non-oas.json files. Use this together with agent_source_write to scaffold a new agent package from scratch. Non-admin invocations are rejected by both the delegated-chat tool policy and the handler's admin gate; the non-admin proposal→approval workflow runs through a separate store — never these live tools.",
    inputSchema: z.object({
      packageSlug: z
        .string()
        .describe(
          "Package directory name under `extensions/<instance namespace>/` (e.g. 'email-outreach'). Must not contain path separators.",
        ),
      packageJson: z
        .string()
        .describe(
          "JSON string for package.json (npm manifest with name, version, description, publishConfig).",
        ),
      skillMd: z
        .string()
        .optional()
        .describe(
          "Leave out. An agent package carries no SKILL.md; a non-blank value is refused. Put the agent's instructions into its model step's system_prompt in the flow instead.",
        ),
      // Append-only creation-progress emit context.
      // ONLY `runId` is caller-supplied; the notification recipient is ALWAYS
      // server-derived from the request actor (HumanUser only). Unset, or a
      // non-human actor, makes the writing_files progress event a no-op.
      progressContext: z
        .object({
          runId: z
            .string()
            .describe(
              "The chat-dispatch BullMQ runId this write belongs to. The writing_files progress notification is tagged with this runId. Recipient is server-derived from the actor — never caller-controlled.",
            ),
        })
        .optional()
        .describe(
          "Optional append-only progress context. When set together with a HumanUser actor, the handler emits a writing_files progress event after the write preflight passes.",
        ),
    }),
    annotations: { title: "Write an agent's package files", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  "agent_source_validate": {
    description:
      "Validate an agent JSON object against the OAS v26.1.0 Flow schema (agentspec_version, component_type: Flow, nodes, control_flow_connections, $referenced_components, metadata.cinatra.type). Returns { valid, errors } where errors is an array of human-readable validation messages. Does not write any files. Pass EITHER `content` (JSON string of the definition) OR `packageSlug` (the validator will load oas.json from the package on disk — useful immediately after agent_source_write). Source-authoring pipeline step 2 of 5: agent_source_write → agent_source_validate → agent_source_compile → agent_source_publish → agent_run.",
    inputSchema: z.object({
      content: z
        .string()
        .optional()
        .describe(
          "JSON string of the agent definition to validate. Mutually exclusive with packageSlug — provide one or the other.",
        ),
      packageSlug: z
        .string()
        .optional()
        .describe(
          "Package directory name under `extensions/<instance namespace>/` (e.g. 'email-test-delivery-agent'). When provided without `content`, validate auto-loads the on-disk oas.json, for platform administrators; for anyone else no file is found. Must not contain path separators.",
        ),
    }),
    annotations: { title: "Validate an agent definition", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  "agent_source_compile": {
    description:
      "ADMIN-ONLY (platform_admin). Live source mutation: recompile the prompt (legacy: taskSpec) of an existing OAS Flow agent at `extensions/<instance namespace>/<packageSlug>/cinatra/oas.json`, where the instance namespace is the vendor segment this instance publishes under (the read looks in that folder first, then in the default first-party namespace folder) and write the result back. Updates prompt and type only — all other fields are preserved. Also scans the `skills/` folder of the same package folder and registers each SKILL.md in the skills catalog via upsertSkill — returns registeredSkillIds with the IDs of all upserted skills. Source-authoring pipeline step 3 of 5: agent_source_write → agent_source_validate → agent_source_compile → agent_source_publish → agent_run. Non-admin invocations are rejected at both the delegated-chat policy and the handler's admin gate (compile syncs into the live agent_templates row by package name); non-admin proposal→approval is a separate, later capability.",
    inputSchema: z.object({
      packageSlug: z
        .string()
        .describe(
          "Package directory name under `extensions/<instance namespace>/` whose cinatra/oas.json should be recompiled (e.g. 'my-research-agent'). Must not contain path separators.",
        ),
    }),
    annotations: { title: "Compile an agent's source", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  "agent_source_publish": {
    outward: {},
    description:
      "Requires the `release_manager` role (gated via the RBAC `marketplace_template::publish` classification); `platform_admin` is a superset bypass. Live source mutation: publish an agent directly from its on-disk source-package directory, `extensions/<instance namespace>/<packageSlug>/`, where the instance namespace is the vendor segment this instance publishes under (the read looks in that folder first, then in the default first-party namespace folder), to Verdaccio. Reads the canonical package name and version from package.json in that directory — the package name's scope IS vendor-aware (the operator's `instanceNamespace`), set by `agent_source_write_files`. Refuses to overwrite an already-published version (returns alreadyPublished: true instead). Returns packageName, packageVersion, registryUrl, published, alreadyPublished, plus detailPath — the canonical workspace URL (e.g. `/agents/<vendor>/<slug>/new` — the workspace route IS vendor-scoped) callers should use verbatim when linking the published agent. Never compose the URL from packageName yourself. Source-authoring pipeline step 4 of 5: agent_source_write → agent_source_validate → agent_source_compile → agent_source_publish → agent_run. Authorized via the `requireAccess` primitive (an `audit_events` row is written on both allow and deny); the delegated-chat policy still restricts the chat surface. Non-`release_manager`/non-admin invocations are rejected; non-admin proposal→approval is a separate, later capability.",
    inputSchema: z.object({
      packageSlug: z
        .string()
        .describe(
          "Package directory name under `extensions/<instance namespace>/` (e.g. 'email-outreach'). Must not contain path separators.",
        ),
      changelog: z.string().optional().describe("Optional changelog note for this release."),
      // Publish destination (private | public). Defaults to "private".
      // The handler resolves the destination before calling
      // publishAgentPackageFromGitDir.
      destination: z
        .enum(["private", "public"])
        .default("private")
        .optional()
        .describe(
          "Publish destination: 'private' (instance-only, default) or 'public' (Cinatra marketplace).",
        ),
      // License detection gate.
      // When the package has a copyleft license, the handler throws
      // LicenseAcknowledgementRequiredError. Callers must re-submit with
      // licenseAcknowledged: true after showing the LicenseWarningDialog.
      licenseAcknowledged: z
        .boolean()
        .optional()
        .describe(
          "Set to true after user acknowledges a copyleft license in the LicenseWarningDialog. Required when package has a copyleft license (GPL/AGPL/LGPL/MPL-2.0).",
        ),
    }),
    annotations: { title: "Publish an agent from its source", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  // ----------------------------------------------------------------------
  // ARTIFACT declarative package-authoring (SDK-P5).
  //
  // These author an artifact EXTENSION PACKAGE (a `cinatra.kind: "artifact"`
  // package whose `cinatra.artifact` block is a SEMANTIC artifact manifest —
  // accepts/satisfies/templates/skills/agentDependencies), published to the
  // registry. They are FUNDAMENTALLY DISTINCT from `artifact_authoring_emit`,
  // which emits an artifact INSTANCE (one authored object + assertion). A
  // package is a reusable, versioned, shippable artifact TYPE; emit produces
  // one instance of an existing type. ADMIN-ONLY.
  // ----------------------------------------------------------------------
  "artifact_source_write": {
    description:
      "ADMIN-ONLY (platform_admin). Live source mutation: scaffold + write an ARTIFACT EXTENSION PACKAGE to `extensions/<instance namespace>/<packageSlug>/`, where the instance namespace is the vendor segment this instance publishes under — package.json (cinatra.kind is normalized to \"artifact\"; the cinatra.artifact semantic manifest declares accepts/satisfies/templates/skills/agentDependencies) and an optional skills/<packageSlug>/SKILL.md. DISTINCT from artifact_authoring_emit, which emits an artifact INSTANCE (a concrete object), NOT a reusable artifact TYPE package. Validates the cinatra.artifact manifest before writing (fails closed on an invalid manifest) and normalizes package.json#name to @<vendorName>/<packageSlug>. Source-authoring pipeline step 1 of 4: artifact_source_write → artifact_source_validate → artifact_source_compile → artifact_source_publish. Non-admin invocations are rejected by the delegated-chat tool policy and the handler's admin gate.",
    inputSchema: z.object({
      packageSlug: z
        .string()
        .describe("Directory name under `extensions/<instance namespace>/` (e.g. 'sales-playbook-artifact'). Must not contain path separators. Convention: kind at the END (-artifact)."),
      packageJson: z
        .string()
        .describe("JSON string for package.json (npm manifest; cinatra.kind is normalized to \"artifact\"; cinatra.artifact is the semantic manifest)."),
      skillMd: z
        .string()
        .optional()
        .describe("Optional Markdown string for skills/<packageSlug>/SKILL.md (an authoring/matcher/validator skill co-located with the artifact package)."),
      progressContext: z
        .object({ runId: z.string() })
        .optional()
        .describe("Append-only creation-progress emit context; recipient is server-derived from the actor (HumanUser only)."),
    }),
    annotations: { title: "Write an artifact package", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  "artifact_source_validate": {
    description:
      "Validate an artifact PACKAGE's `cinatra.artifact` semantic manifest (accepts/satisfies/templates/skills/agentDependencies) using the canonical install-time parser. Returns { valid, errors }. Does NOT write or persist anything, and does NOT touch any artifact INSTANCE/assertion (that is the artifact_* runtime surface). Pass EITHER `content` (the cinatra.artifact manifest as a JSON string, or a package.json with a cinatra.artifact block) OR `packageSlug` (loads package.json from the package on disk). Source-authoring pipeline step 2 of 4.",
    inputSchema: z.object({
      content: z.string().optional().describe("JSON string of the cinatra.artifact manifest (or a package.json containing it)."),
      packageSlug: z.string().optional().describe("Package slug to load package.json from disk. Must not contain path separators."),
    }),
    annotations: { title: "Validate an artifact package", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  "artifact_source_compile": {
    description:
      "ADMIN-ONLY (platform_admin). Build/verify gate for an artifact PACKAGE: re-validates that the on-disk package.json#cinatra.artifact manifest parses + validates, and runs the sibling-file credential scan. There is NO agent_templates DB sync: an artifact package is not an agent template. Returns { compiled, valid }. Source-authoring pipeline step 3 of 4. Non-admin invocations are rejected at the delegated-chat policy and the handler's admin gate.",
    inputSchema: z.object({
      packageSlug: z.string().describe("Artifact package slug. Must not contain path separators."),
    }),
    annotations: { title: "Check an artifact package", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  "artifact_source_publish": {
    outward: {},
    description:
      "ADMIN-ONLY (platform_admin). Live source mutation: publish an ARTIFACT PACKAGE from its on-disk directory, `extensions/<instance namespace>/<packageSlug>/`, where the instance namespace is the vendor segment this instance publishes under (the read looks in that folder first, then in the default first-party namespace folder), to the configured registry. Reads name + version from package.json, carries the declarative cinatra block (kind=artifact) through to the published manifest, and re-runs the manifest validation gate before publishing. Refuses to overwrite an already-published version (returns alreadyPublished: true). Does NOT publish an artifact INSTANCE. Source-authoring pipeline step 4 of 4. Non-admin invocations are rejected by the delegated-chat tool policy and the handler's admin gate.",
    inputSchema: z.object({
      packageSlug: z.string().describe("Artifact package slug. Must not contain path separators."),
      changelog: z.string().nullable().optional().describe("Optional changelog note for this release."),
      destination: z
        .enum(["private", "public"])
        .default("private")
        .optional()
        .describe("Publish destination: 'private' (instance-only, default) or 'public' (Cinatra marketplace)."),
      licenseAcknowledged: z
        .boolean()
        .optional()
        .describe("Set to true after the user acknowledges a copyleft license. Required when the package has a copyleft license (GPL/AGPL/LGPL/MPL-2.0)."),
    }),
    annotations: { title: "Publish an artifact package", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  // ----------------------------------------------------------------------
  // SKILL declarative package-authoring (SDK-P5).
  //
  // These author a skill EXTENSION PACKAGE (a `cinatra.kind: "skill"` package
  // whose `cinatra.capabilities` map binds stable capability keys to co-located
  // skills/<slug>/SKILL.md files), published to the registry. They are
  // FUNDAMENTALLY DISTINCT from skills_personal_upsert / skills_installed_upsert
  // (personal/installed skill ROW mutations) and skills_packages_install (which
  // INSTALLS an already-published skill package). A package authored here is the
  // reusable, versioned, shippable skill TYPE. ADMIN-ONLY.
  // ----------------------------------------------------------------------
  "skill_source_write": {
    description:
      "ADMIN-ONLY (platform_admin). Live source mutation: scaffold + write a SKILL EXTENSION PACKAGE to `extensions/<instance namespace>/<packageSlug>/`, where the instance namespace is the vendor segment this instance publishes under — package.json (cinatra.kind is normalized to \"skill\"; cinatra.capabilities maps capability keys to co-located skill slugs; defaults to a single capability binding the slug when absent) and skills/<skillSlug>/SKILL.md (the skill content, frontmatter `name` required). DISTINCT from skills_personal_upsert / skills_installed_upsert (skill ROW mutations) and skills_packages_install (install of a published package) — this authors a reusable skill TYPE PACKAGE. Validates the SKILL.md frontmatter before writing (fails closed) and normalizes package.json#name to @<vendorName>/<packageSlug>. Source-authoring pipeline step 1 of 4. Non-admin invocations are rejected by the delegated-chat tool policy and the handler's admin gate.",
    inputSchema: z.object({
      packageSlug: z
        .string()
        .describe("Directory name under `extensions/<instance namespace>/` (e.g. 'blog-writing-skill'). Must not contain path separators. Convention: kind at the END, SINGULAR (-skill)."),
      packageJson: z
        .string()
        .describe("JSON string for package.json (npm manifest; cinatra.kind is normalized to \"skill\"; cinatra.capabilities maps capability keys to skill slugs)."),
      skillMd: z
        .string()
        .describe("Markdown string for skills/<skillSlug>/SKILL.md — the skill content (frontmatter `name` is required)."),
      skillSlug: z
        .string()
        .optional()
        .describe("Skill directory slug under skills/ (defaults to packageSlug). Must not contain path separators."),
      progressContext: z
        .object({ runId: z.string() })
        .optional()
        .describe("Append-only creation-progress emit context; recipient is server-derived from the actor (HumanUser only)."),
    }),
    annotations: { title: "Write a skill package", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  "skill_source_validate": {
    description:
      "Validate a skill PACKAGE's capabilities↔SKILL.md contract: package.json#cinatra.kind must be \"skill\", cinatra.capabilities must be non-empty, and every referenced skill slug must resolve to a skills/<slug>/SKILL.md with a parseable frontmatter `name`. Returns { valid, errors }. Does NOT write or persist anything, and does NOT touch any personal/installed skill ROW (that is the skills_* runtime surface). Reads the package on disk via `packageSlug`. Source-authoring pipeline step 2 of 4.",
    inputSchema: z.object({
      packageSlug: z.string().describe("Skill package slug to load from disk. Must not contain path separators."),
    }),
    annotations: { title: "Validate a skill package", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  "skill_source_compile": {
    description:
      "ADMIN-ONLY (platform_admin). Build/verify gate for a skill PACKAGE: re-validates the on-disk capabilities↔SKILL.md contract and runs the sibling-file credential scan. A skill package is purely declarative — there is NO agent_templates DB sync. Returns { compiled, valid }. Source-authoring pipeline step 3 of 4. Non-admin invocations are rejected at the delegated-chat policy and the handler's admin gate.",
    inputSchema: z.object({
      packageSlug: z.string().describe("Skill package slug. Must not contain path separators."),
    }),
    annotations: { title: "Check a skill package", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  "skill_source_publish": {
    outward: {},
    description:
      "ADMIN-ONLY (platform_admin). Live source mutation: publish a SKILL PACKAGE from its on-disk directory, `extensions/<instance namespace>/<packageSlug>/`, where the instance namespace is the vendor segment this instance publishes under (the read looks in that folder first, then in the default first-party namespace folder), to the configured registry. Reads name + version from package.json, carries the declarative cinatra block (kind=skill) through to the published manifest, and re-runs the capabilities↔SKILL.md validation gate before publishing. Refuses to overwrite an already-published version (returns alreadyPublished: true). Does NOT mutate a personal/installed skill ROW, and does NOT install a package. Source-authoring pipeline step 4 of 4. Non-admin invocations are rejected by the delegated-chat tool policy and the handler's admin gate.",
    inputSchema: z.object({
      packageSlug: z.string().describe("Skill package slug. Must not contain path separators."),
      changelog: z.string().nullable().optional().describe("Optional changelog note for this release."),
      destination: z
        .enum(["private", "public"])
        .default("private")
        .optional()
        .describe("Publish destination: 'private' (instance-only, default) or 'public' (Cinatra marketplace)."),
      licenseAcknowledged: z
        .boolean()
        .optional()
        .describe("Set to true after the user acknowledges a copyleft license. Required when the package has a copyleft license (GPL/AGPL/LGPL/MPL-2.0)."),
    }),
    annotations: { title: "Publish a skill package", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  // Single review surface for chat-driven agent authoring.
  // Deterministic lint runs server-side; advisory mode is DEFERRED because
  // agent_run queues asynchronously and cannot return helper findings inline.
  // Advisory mode returns the deterministic findings plus one
  // suggestion-severity `advisory_dispatch_deferred` marker per helper that
  // WOULD have dispatched; `ranAdvisoryAgents` is always []. Deterministic
  // blockers gate agent_source_compile and agent_source_publish.
  // `agent_creation_review` replaces the broken
// `@cinatra/agent-creation-finalizer` Flow with a deterministic MCP primitive
// that calls the review lanes (lint + the declared LLM advisors) in-process and
// aggregates via the shared merge helper. Chat-runner: prefer this over
// `agent_run @cinatra/agent-creation-finalizer` because A2A for internal
// sub-agent composition is forbidden.
"agent_creation_review": {
    description:
      "Deterministic chat-authoring review primitive. Runs the lint-policy lane and one advisory lane per reviewer agent that declares cinatra.newAgentReview in its manifest, in-process and returns a single bucketed report: { ok, blockers, warnings, suggestions, findings, ranAdvisoryAgents }. The lint lane runs every deterministic scanner (literal credentials, untrusted URLs, /api/llm-bridge wiring, runtime invariants OAS-RUNTIME-001..008). The LLM advisor lanes run in parallel via runDeterministicLlmTask using the reviewer agents' own system prompts (loaded from extensions/cinatra-ai/<slug>/cinatra/oas.json at call time — no hardcoded prompts). Only the lint lane (and the creation preflight) can report a blocker; a blocker an advisor lane reports is downgraded to a warning. The report this primitive returns gates nothing itself: agent_source_compile and agent_source_publish run the deterministic rule check again on the files and refuse on its blockers, and agent_creation_request_decide refuses to approve a request whose stored report holds a blocker or has no report. Replaces the agent-creation-finalizer Flow because A2A for internal sub-agent composition is forbidden per OAS-RUNTIME-008.",
    inputSchema: z.object({
      oasJson: z
        .string()
        .describe(
          "Raw JSON string of the OAS Flow body being reviewed. Required.",
        ),
      packageJson: z
        .string()
        .optional()
        .describe(
          "Optional sibling package.json string. Reserved for future scanners that need package metadata; currently ignored.",
        ),
      packageSlug: z
        .string()
        .optional()
        .describe(
          "Optional slug for context labelling in the rendered findings. Purely informational — does not affect blocker decisions.",
        ),
      reviewContext: z
        .string()
        .optional()
        .describe(
          "Optional free-form JSON-string context the chat assistant wants the LLM reviewers to see (e.g. recent edits, user intent). Substituted into each reviewer's `{{ reviewContext }}` placeholder.",
        ),
      // Append-only creation-progress emit context.
      // ONLY `runId` is caller-supplied. The notification recipient is ALWAYS
      // server-derived from the request actor (HumanUser only); a non-human
      // actor or unset progressContext makes every progress event a no-op.
      // Callers CANNOT fan notifications out to other users/teams/orgs
      // via this field.
      progressContext: z
        .object({
          runId: z
            .string()
            .describe(
              "The chat-dispatch BullMQ runId this review belongs to. Progress notifications are tagged with this runId for the inline creation timeline. Recipient is server-derived from the actor — never caller-controlled.",
            ),
        })
        .optional()
        .describe(
          "Optional append-only progress context. When set together with a HumanUser actor, the handler emits creation-progress events tagged with progressContext.runId.",
        ),
    }),
    annotations: { title: "Review an agent proposal", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },

  "agent_source_review": {
    description:
      "Single review surface for chat-driven agent authoring. Runs deterministic lint (literal credentials, untrusted URLs, /api/llm-bridge wiring) and returns { blockers, warnings, suggestions, ranAdvisoryAgents }. In 'advisory' mode, emits an `advisory_dispatch_deferred` suggestion per helper that would have run because synchronous helper-execution wiring is not available. ranAdvisoryAgents is always [] in advisory mode. Blockers prevent agent_source_compile and agent_source_publish.",
    inputSchema: z
      .object({
        packageSlug: z
          .string()
          .optional()
          .describe(
            "Package directory name under `extensions/<instance namespace>/<packageSlug>/`. Mutually exclusive with content.",
          ),
        content: z
          .string()
          .optional()
          .describe(
            "JSON string of the OAS to review. Mutually exclusive with packageSlug.",
          ),
        reviewMode: z
          .enum(["deterministic", "advisory"])
          .describe(
            "'deterministic' runs the server-side lint only. 'advisory' runs the lint and emits deferred-marker suggestions for the helper agents that would have dispatched if synchronous helper execution were wired; ranAdvisoryAgents is always [] while that wiring is unavailable.",
          ),
      })
      .refine(
        (v) => (v.packageSlug !== undefined) !== (v.content !== undefined),
        { message: "Provide exactly one of packageSlug or content." },
      ),
    annotations: { title: "Review an agent's source", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  // Field collection is handled by per-field AG-UI INTERRUPT events at run time,
  // so no MCP primitive is needed for the assist loop.

  // Trigger configuration MCP primitives.
  // Wraps the actor-aware trigger-service.ts via mcp/handlers.ts; same
  // enforcement code path as the run-actions.ts server actions used by the UI.
  "agent_run_trigger_set": {
    description:
      "Configure the side-effects trigger gate for a run. Trigger types: 'immediate' (gate opens at run start), 'scheduled' (one-shot at scheduledAt), 'recurring' (cron). Side-effects-marked steps are blocked until the trigger fires.",
    inputSchema: z.object({
      runId: z.string().describe("ID of the run to configure."),
      triggerType: z.enum(["immediate", "scheduled", "recurring"]),
      scheduledAt: z
        .string()
        .datetime()
        .nullable()
        .optional()
        .describe(
          "ISO datetime when scheduled triggers fire. Required for triggerType='scheduled'.",
        ),
      cronExpression: z.string().max(256)
        .nullable()
        .optional()
        .describe(
          "Cron expression (5-field). Required for triggerType='recurring'. Max 256 chars.",
        ),
      timezone: z
        .string()
        .default("UTC")
        .describe(
          "IANA timezone name (e.g. 'Europe/London'). Defaults to 'UTC'.",
        ),
      enabled: z
        .boolean()
        .default(true)
        .describe(
          "If false, the trigger row exists but does NOT fire. Use to pause a recurring trigger without losing config.",
        ),
    }),
    annotations: { title: "Set an agent run's trigger", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  "agent_run_trigger_get": {
    description:
      "Get the trigger configuration of a run you may read, or null when the run has none. The error 'run not found' means that the run no longer exists, 'forbidden' that you may not read it.",
    inputSchema: z.object({
      runId: z.string().describe("ID of the run."),
    }),
    annotations: { title: "Read an agent run's trigger", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  "agent_run_trigger_list": {
    description:
      "List the schedules of the agent runs you may read, newest run first: one-time starts and repeated ones. runId is the id of the run that holds the schedule; it never changes, so use it as the key of the schedule. scheduledAt is the time of a one-time start (null for a repetition), cronExpression the repetition (five fields, read in timezone; null for a one-time start), nextRunAt the next start of an active schedule. state is 'active' (it will start a run), 'paused' (switched off, it can be switched on again) or 'ended' (cancelled, or a one-time start that was made or whose run ended before it). A one-time start whose time has passed but that was not made yet is overdue, not ended: its state stays 'active' and its nextRunAt is null. An ended schedule stays in the list as long as its run exists; a schedule that was removed from its run is not listed. If nextCursor is present, call again with cursor=<nextCursor> to retrieve the next page. `total` counts all schedules you may read.",
    inputSchema: z.object({
      limit: z.number().int().min(1).max(200).optional().describe("Max results per page (default 50, max 200)."),
      cursor: z.string().optional().describe("Opaque cursor token from a previous response's nextCursor field. Omit to start from the first page."),
    }),
    outward: "none",
    annotations: { title: "List the schedules of agent runs", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  "agent_run_trigger_delete": {
    description:
      "Remove the trigger for a run. Cancels any scheduled BullMQ job. The run remains in its current status.",
    inputSchema: z.object({
      runId: z.string().describe("ID of the run."),
    }),
    annotations: { title: "Delete an agent run's trigger", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  },
  "agent_creation_request_propose": {
    outward: {},
    description:
      "Chat authoring entry for the agent-creation workflow. Captures the agent " +
      "OAS + package.json as an isolated agent_creation_request row at status 'proposed' " +
      "(an agent package carries no SKILL.md: optional skillMd text is placed into the flow's single " +
      "model step, and refused when that place is not unambiguous) " +
      "and runs the existing agent_creation_review to populate review_report. When that review's fixed " +
      "rule check finds a blocker, nothing is saved and nothing is published: the answer has code " +
      "'review_blocked' and names the blockers; correct them and propose again. When the review does not " +
      "finish, nothing is saved either: the answer has code 'review_report_missing'; propose again. Either " +
      "run counts toward the person's limit of automatic checks in 24 hours. For a NON-ADMIN author " +
      "the proposal NEVER calls live agent_source_* tools or touches agent_templates and queues at " +
      "'proposed'; an admin then reviews + approves at /configuration/agents/approvals, where the gated " +
      "publish runs (private-scoped, under the admin's actor frame). A platform_admin author outside " +
      "the chat who gives accessTarget publishes at once through that same gated pipeline: the target is " +
      "checked as an approval checks it before anything is saved, the approval is refused and the request " +
      "stays 'proposed' while its review report holds a blocker, and that access is " +
      "written to the published agent. Without accessTarget nothing is published: the request stays " +
      "'proposed' (accessScopeRequired in the answer) for the approval screen, where the access is chosen. " +
      "From the chat a proposal always waits at 'proposed'. " +
      "A new agent may use as a subflow only an agent installed on this instance at an approved version. " +
      "Declare each subflow agent as a dependency with kind \"agent\" in package.json cinatra.dependencies, " +
      "at the installed version (an exact version, or a range in which the installed version is the newest the registry has), " +
      "and give every dependency its kind. " +
      "The chat and the author agent name the installed agent and its inputs and outputs (a FlowNode whose " +
      "metadata.cinatra.packageName names it) without writing its steps: the host places the installed " +
      "agent's steps.",
    inputSchema: z
      .object({
        packageSlug: z.string().describe("On-disk slug (no path separators)."),
        packageName: z.string().describe("@scope/name. Must NOT collide with an existing agent_template."),
        packageVersion: z.string().describe("Semver."),
        oas: z.unknown().describe("OAS Flow 26.1.0 object."),
        packageJson: z.unknown().describe("package.json object."),
        skillMd: z
          .string()
          .nullable()
          .optional()
          .describe(
            "Optional instruction text for the agent. An agent package carries no SKILL.md: this text is " +
              "appended to the system_prompt of the flow's single model step (Agent component); a flow with " +
              "no or several model steps refuses it. Prefer writing the instructions into the flow directly; " +
              "knowledge belongs in its own skill package.",
          ),
        accessTarget: AgentApprovalAccessTargetSchema
          .optional()
          .describe(
            "Who can access the agent when a platform_admin outside the chat publishes it at once: the " +
              "organization, a team or a project, with its id. Read only for that publish; a proposal that " +
              "waits at 'proposed' gets its access on the approval screen.",
          ),
      })
      .strict(),
    annotations: { title: "Propose a new agent", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  "agent_creation_request_edit": {
    description:
      "Author re-snapshots a REJECTED agent creation request and resubmits. Reruns the review and " +
      "transitions the row back to 'proposed' with a fresh snapshot_hash (the CAS guard is reset). " +
      "When the review's fixed rule check finds a blocker, the edit is not saved: the request stays " +
      "'rejected', nothing is published, and the answer has code 'review_blocked' and names the " +
      "blockers. When the review does not finish, the edit is not saved either: the answer has code " +
      "'review_report_missing'. Either run counts toward the person's limit of automatic checks in 24 hours.",
    inputSchema: z
      .object({
        id: z.string().describe("agent_creation_request id."),
        packageVersion: z.string().optional(),
        oas: z.unknown().optional(),
        packageJson: z.unknown().optional(),
        skillMd: z.string().nullable().optional().describe("Optional instruction text; placed into the flow's single model step, as in agent_creation_request_propose."),
      })
      .strict(),
    annotations: { title: "Resubmit an agent proposal", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  "agent_creation_request_list": {
    description:
      "List agent creation requests. Non-admin: own requests only. Admin: all org requests.",
    inputSchema: z
      .object({
        status: z
          .enum(["draft", "proposed", "approved", "rejected", "published", "all"])
          .optional(),
        authorId: z.string().optional().describe("Admin-only filter."),
      })
      .strict(),
    annotations: { title: "List agent proposals", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  "agent_creation_request_get": {
    description: "Read one agent creation request by id (author or admin).",
    inputSchema: z.object({ id: z.string() }).strict(),
    annotations: { title: "Read an agent proposal", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  "agent_creation_request_decide": {
    outward: {},
    description:
      "ADMIN-ONLY decide (CAS on snapshot_hash). Approve dispatches the existing gated publish " +
      "under the approving admin's actor frame (private-scoped, hard-rejects on " +
      "package-name collision); reject records the reason. An approve is refused, and nothing is " +
      "decided, while the request's review report holds a blocker of the fixed rule check (code " +
      "review_blocked, the blockers named) or the review produced no report (code " +
      "review_report_missing); warnings of the review agents never refuse. Reject is always " +
      "allowed. Self-approval is disallowed by default " +
      "(override via connector_config.agent_creation.allowSelfApproval=true). NOT on the " +
      "delegated-chat allowlist by design — admin acts via the /configuration/agents/approvals UI.",
    inputSchema: z
      .object({
        id: z.string(),
        decision: z.enum(["approve", "reject"]),
        reason: z.string().optional(),
        expectedSnapshotHash: z.string().describe("CAS: must match the row's current snapshot_hash."),
      })
      .strict(),
    annotations: { title: "Decide an agent proposal", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  "agent_creation_request_retry_publish": {
    outward: {},
    description:
      "ADMIN-ONLY retry for a stuck-`approved` row (CAS-to-approved succeeded but the materialize/" +
      "publish step errored). Re-attempts materialize + publish under the admin actor without a " +
      "second decide (same snapshot). NOT on the delegated-chat allowlist by design.",
    inputSchema: z.object({ id: z.string() }).strict(),
    annotations: { title: "Retry an agent publish", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
};

// ---------------------------------------------------------------------------
// Agents-only MCP tool metadata (merged from packages/agents thin layer)
// ---------------------------------------------------------------------------

export const AGENTS_TOOL_META: Record<string, ToolMeta> = {
  "agents_list": {
    description: "List all agents: cinatra-built agent templates with activity (ran or setup started) and all code agent instances (scrape, research, enrichment, ross-index, transcript, campaigns).",
    inputSchema: z.object({}),
    annotations: { title: "List agent runs by agent", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
};

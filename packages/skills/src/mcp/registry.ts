import { z } from "zod";
import type { McpRuntimeToolServer, McpToolMarkings } from "@cinatra-ai/mcp-server";
import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server";
import { buildActorFromMcpContextWithStore, type SkillsActorEnvelope } from "./build-actor-from-context";
import {
  createSkillsPrimitiveHandlers,
  skillIdSchema,
  agentIdSchema,
  upsertSkillSchema,
  deleteSkillSchema,
  installFromRepositorySchema,
  uninstallPackageSchema,
  libraryListSchema,
  installedSkillIdSchema,
  resolveForAgentSchema,
  createOrUpdateCustomSkillSchema,
  listInstalledSkillsInputSchema,
  upsertInstalledSkillSchema,
  recommendForTaskSchema,
  // Admin-gated skill-match handler schemas.
  skillMatchScheduleGetSchema,
  skillMatchScheduleSetSchema,
  skillMatchBatchRunNowSchema,
  skillMatchEvaluatePairSchema,
  skillMatchBatchCancelSchema,
} from "./handlers";

// `annotations`: `readSkillsCatalog()` is a sync, not a read. It upserts and deletes
// catalog rows, queues a job and can clone the configured repository, so a tool that
// reaches it declares a write. A tool that takes the stored catalog as it is
// (`readSkillsCatalogSnapshot()`, or `{ snapshot: true }` on a registry read) reads.
// The sync is not idempotent either: the job's id names the skills that still have no
// prefill text, so a repeat after a partial success queues another job.
const TOOL_META: Record<string, { description: string; inputSchema: z.ZodTypeAny; annotations: McpToolMarkings }> = {
  "skills_catalog_list": {
    description: "List all skills available in the catalog (installable skills).",
    inputSchema: z.object({}),
    annotations: { title: "List catalog skills", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  "skills_personal_list": {
    description: "List all personal skills saved for the current user.",
    inputSchema: z.object({}),
    annotations: { title: "List personal skills", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  "skills_personal_list_for_agent": {
    description: "List personal skills assigned to a specific agent.",
    inputSchema: agentIdSchema,
    annotations: { title: "List an agent's personal skills", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  "skills_personal_get": {
    description: "Get a single personal skill by its ID.",
    inputSchema: skillIdSchema,
    annotations: { title: "Read a personal skill", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  "skills_personal_upsert": {
    description: "Create or update a personal skill (identified by agentId + name).",
    inputSchema: upsertSkillSchema,
    annotations: { title: "Save a personal skill", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  "skills_personal_delete": {
    description: "Delete a personal skill by its ID.",
    inputSchema: deleteSkillSchema,
    annotations: { title: "Delete a personal skill", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  "skills_packages_list": {
    description: "List all installed skill packages (monorepo and third-party) with their level and skill count.",
    inputSchema: z.object({}),
    annotations: { title: "List skill packages", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  "skills_packages_install_from_github": {
    description: "Install a skill package from a GitHub repository. Pass owner/repo (e.g. 'acme/my-skills'). The repository is cloned into data/skills/third-party/ and its skills become available immediately.",
    inputSchema: installFromRepositorySchema,
    annotations: { title: "Install a skill package", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  "skills_packages_uninstall": {
    description: "Uninstall a third-party skill package by its packageId. Removes the package from disk and from the catalog.",
    inputSchema: uninstallPackageSchema,
    annotations: { title: "Uninstall a skill package", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  "skills_library_list": {
    description: "List skills in the catalog, optionally filtered by level (personal, team, organization, third-party) or a search query.",
    inputSchema: libraryListSchema,
    annotations: { title: "Search the skill library", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  "skills_installed_get": {
    description: "Get a single installed skill by its ID. Returns the full manifest including a `body` field with frontmatter stripped, ready for use as a system prompt in LLM API calls.",
    inputSchema: installedSkillIdSchema,
    annotations: { title: "Read an installed skill", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  "skills_installed_list": {
    description: "List all installed skills (monorepo system skills and third-party) — metadata only (id, name, slug, description, packageId, packageName, packageSlug, sourceUrl, usedBy, level, scope). Call skills_installed_get to retrieve the full skill content (SKILL.md body). Uses cursor-based pagination: if nextCursor is present, call again with cursor=<nextCursor> to retrieve the next page.",
    inputSchema: listInstalledSkillsInputSchema,
    annotations: { title: "List installed skills", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  "skills_matches_refresh": {
    description: "Re-run the agent-to-skill matching algorithm and persist the results. Call this after installing new skill packages or renaming agents to ensure skill chips reflect the current catalog.",
    inputSchema: z.object({}),
    annotations: { title: "Refresh skill matches", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  "skills_installed_resolve_for_agent": {
    description: "Resolve the assigned skill IDs and optional personal skill content for a given agent.",
    inputSchema: resolveForAgentSchema,
    annotations: { title: "Resolve an agent's skills", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  "skills_personal_skill_create_or_update": {
    description: "Create or update a personal skill for an agent by distilling saved draft update prompts into a reusable skill via LLM.",
    inputSchema: createOrUpdateCustomSkillSchema,
    annotations: { title: "Write a personal skill from prompts", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  "skills_installed_upsert": {
    description: "Change the text of an existing skill (e.g. '@acme/writing:house-style'). Only a skill that is already in the catalog can be changed. A skill that a person wrote is changed as it is. A skill that came with an extension is changed only when the extension is from the vendor of this instance: its package, access and other files stay, and the next start or the next version of the extension replaces the change. To keep such a change, change the skill in the extension itself. A skill package that was installed from a repository or a registry can't be changed here. A skill of an extension from another vendor is not changed; to change it, create your own extension from it.",
    inputSchema: upsertInstalledSkillSchema,
    annotations: { title: "Update an installed skill", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  // Admin-gated skill-match handlers.
  "skills_match_schedule_get": {
    description: "Read the current skill-match batch scheduler config (admin only).",
    inputSchema: skillMatchScheduleGetSchema,
    annotations: { title: "Read the skill match schedule", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  "skills_match_schedule_set": {
    description: "Update the skill-match batch scheduler config and apply immediately without a restart (admin only).",
    inputSchema: skillMatchScheduleSetSchema,
    annotations: { title: "Set the skill match schedule", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  "skills_match_batch_run_now": {
    description: "Submit a fresh skill-match batch run; pass { dryRun: true } first for a pre-submit cost estimate (admin only).",
    inputSchema: skillMatchBatchRunNowSchema,
    annotations: { title: "Start a skill match run", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  "skills_match_evaluate_pair": {
    description: "Synchronously re-evaluate a single (agent, skill) pair via the LLM matcher (admin only).",
    inputSchema: skillMatchEvaluatePairSchema,
    annotations: { title: "Evaluate a skill match", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  "skills_match_batch_cancel": {
    description: "Cancel an in-flight skill-match run — a provider batch or a synchronous fan-out run (admin only).",
    inputSchema: skillMatchBatchCancelSchema,
    annotations: { title: "Cancel a skill match run", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  "skills_recommend_for_task": {
    description: "Request-aware skill recommendation: rank an agent's skills by how well they fit THIS task (prompt / declared produced types / target artifact kind). Returns ranked skill ids + names + deterministic scores + the run-intent features each was scored on — the same core scoring the run-start recommendation uses.",
    inputSchema: recommendForTaskSchema,
    annotations: { title: "Recommend skills for a task", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
};

/**
 * Forwards request-context fields (`userId`, `orgId`, `platformRole`) into
 * the actor envelope so admin-gated handlers honor the transport-stamped
 * platformRole. Pure helper lives in `./build-actor-from-context.ts` for
 * hermetic test isolation.
 */
function buildActorFromMcpContext(): SkillsActorEnvelope {
  return buildActorFromMcpContextWithStore(mcpRequestContextStorage.getStore());
}

export function registerSkillsPrimitives(server: McpRuntimeToolServer) {
  const handlers = createSkillsPrimitiveHandlers();

  for (const [name, handler] of Object.entries(handlers)) {
    const meta = TOOL_META[name] ?? { description: name, inputSchema: z.object({}).passthrough() };
    server.registerTool(
      name,
      {
        title: name,
        description: meta.description,
        inputSchema: meta.inputSchema,
        annotations: TOOL_META[name]?.annotations,
      },
      (async (input: unknown) => {
        const result = await handler({
          primitiveName: name,
          input,
          actor: buildActorFromMcpContext() as never,
          mode: "agentic",
        });
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: Array.isArray(result) ? { items: result } : typeof result === "object" && result !== null ? (result as Record<string, unknown>) : { result },
        };
      }) as any,
    );
  }
}

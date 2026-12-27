import { z } from "zod";
import type { McpRequestContext, McpRuntimeToolServer, McpToolMarkings } from "@cinatra-ai/mcp-server";
import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server";
import { resolveCallerPlatformRole } from "@cinatra-ai/agents/frame-role-hints";
import { readTeamsForUser, readProjectGrantsForUser } from "@/lib/better-auth-db";
import { createProjectsPrimitiveHandlers } from "./handlers";
import * as schemas from "./schemas";

async function resolveActorRoleExtension(frame?: McpRequestContext) {
  const { userId, orgId, delegatedActor } = frame ?? {};
  const platformRole = await resolveCallerPlatformRole({ userId, platformRole: frame?.platformRole });
  const base = {
    ...(platformRole && { platformRole }),
    ...(platformRole === "platform_admin" && { roles: [platformRole] }),
  };

  // Only a person calling directly or through chat gets their memberships.
  if (
    !userId || !orgId || frame?.userIsCaller === false || frame?.a2aActorContext ||
    frame?.runId || frame?.runAttempt || frame?.oboCeiling ||
    (delegatedActor && delegatedActor.delegation !== "chat")
  ) return base;

  try {
    const teamIds = (await readTeamsForUser(userId, orgId)).map((t) => t.id);
    const projectGrants = await readProjectGrantsForUser(userId, orgId, { teamIds });
    const roles = new Set<string>(base.roles);
    try {
      const { resolveEffectiveRoleNamesForUser } = await import("@/lib/authz/role-grant-store");
      for (const role of await resolveEffectiveRoleNamesForUser(userId, orgId)) roles.add(role);
    } catch {
      // Older schemas may lack the role_grant table.
    }
    return {
      ...base,
      ...(roles.size && { roles: [...roles] }),
      ...(teamIds.length && { teamIds }),
      ...(projectGrants.length && { projectIds: projectGrants.map((g) => g.projectId) }),
      projectGrants,
    };
  } catch {
    return base;
  }
}

const TOOL_META: Record<string, { description: string; inputSchema: z.ZodTypeAny; annotations: McpToolMarkings }> = {
  projects_get: {
    description: "Fetch a project by id (404-hidden when caller cannot read it).",
    inputSchema: schemas.projectsGetSchema,
    annotations: { title: "Read a project", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  projects_list: {
    description:
      "List projects visible to the actor (owned ∪ accessed) with effectiveRole/accessSource per row. Default archived=false; pass includeArchived=true to include archived rows.",
    inputSchema: schemas.projectsListSchema,
    annotations: { title: "List projects", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  projects_create: {
    description: "Create a project. Caller must hold project.create at the requested ownerLevel.",
    inputSchema: schemas.projectsCreateSchema,
    annotations: { title: "Create a project", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  projects_update: {
    description: "Update a project's mutable fields (name, description, visibility).",
    inputSchema: schemas.projectsUpdateSchema,
    annotations: { title: "Update a project", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  // projects_delete is intentionally absent. Archive lifecycle is exposed
  // through projects_archive / projects_unarchive.

  // Archive lifecycle primitives.
  projects_archive: {
    description:
      "Archive a project. Idempotent — re-archiving an already-archived project returns { alreadyArchived: true }. Admin/owner authz required. Archived projects reject every new write (inherited writes, moves into archived projects, and binding mutations) via assertProjectWritable; they remain readable for grant-holders and the project can still be moved OUT of (or unarchived).",
    inputSchema: schemas.projectsArchiveSchema,
    annotations: { title: "Archive a project", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  projects_unarchive: {
    description:
      "Unarchive a project. Idempotent — re-activating an already-active project returns { alreadyActive: true }. Admin/owner authz required.",
    inputSchema: schemas.projectsUnarchiveSchema,
    annotations: { title: "Unarchive a project", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },

  // project_access_* primitives.
  project_access_grant: {
    description:
      "Grant a principal (user/team/organization/workspace) a role (read/write/admin) on a project. Idempotent — re-granting the same principal updates the role. Owner self-insert rejected; admin-role grants are owner-only.",
    inputSchema: schemas.projectAccessGrantSchema,
    annotations: { title: "Grant project access", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  project_access_revoke: {
    description:
      "Revoke a principal's role on a project. No-op if the principal had no row.",
    inputSchema: schemas.projectAccessRevokeSchema,
    annotations: { title: "Revoke project access", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  project_access_list: {
    description:
      "List effective access rows for a project, including the derived owner row (computed from projects.owner_level/owner_id — never stored).",
    inputSchema: schemas.projectAccessListSchema,
    annotations: { title: "List project access", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  project_access_check: {
    description:
      "Return the effective role for the queried principal on a project (or null if none).",
    inputSchema: schemas.projectAccessCheckSchema,
    annotations: { title: "Check project access", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },

  // project_agent_template_bindings_* primitives.
  project_agent_template_bindings_create: {
    description:
      "Pin an agent template to a project with a visibility filter and optional pinned_version + per-project default context overrides. Idempotent — re-create updates the existing row.",
    inputSchema: schemas.projectAgentTemplateBindingsCreateSchema,
    annotations: { title: "Pin an agent to a project", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  project_agent_template_bindings_update: {
    description:
      "Update a binding's mutable fields (visibility, pinned_version, default_context_overrides).",
    inputSchema: schemas.projectAgentTemplateBindingsUpdateSchema,
    annotations: { title: "Update a pinned agent", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  project_agent_template_bindings_delete: {
    description:
      "Remove a binding. The agent template itself stays ambient; the substrate table never gains project_id.",
    inputSchema: schemas.projectAgentTemplateBindingsDeleteSchema,
    annotations: { title: "Unpin an agent from a project", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  project_agent_template_bindings_list: {
    description: "List all agent-template bindings curated for a project.",
    inputSchema: schemas.projectAgentTemplateBindingsListSchema,
    annotations: { title: "List pinned agents", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
};

export function registerProjectsPrimitives(server: McpRuntimeToolServer) {
  const handlers = createProjectsPrimitiveHandlers();

  for (const [name, handler] of Object.entries(handlers)) {
    const meta = TOOL_META[name] ?? {
      description: name,
      inputSchema: z.object({}).passthrough(),
    };
    server.registerTool(
      name,
      {
        title: name,
        description: meta.description,
        inputSchema: meta.inputSchema,
        annotations: TOOL_META[name]?.annotations,
      },
      (async (input: unknown) => {
        const requestCtx = mcpRequestContextStorage.getStore();
        const orgId = requestCtx?.orgId ?? null;
        const userId = requestCtx?.userId ?? null;

        const actorBase: Record<string, unknown> = {
          ...(await resolveActorRoleExtension(requestCtx)),
          actorType: requestCtx?.platformRole ? "human" : "model",
          source: "agent",
        };
        if (userId) actorBase.userId = userId;
        if (orgId) {
          actorBase.orgId = orgId;
          // Mirror `organizationId` so `deriveRoleHints` can pick it up
          // through either field name.
          actorBase.organizationId = orgId;
        }
        // Transport-resolved org-membership role, coherent with the
        // orgId/userId read from the same request-context frame above.
        // deriveRoleHints' direct fallback (enforce-resource-access.ts)
        // consumes it so org-admin decisions evaluate natively over MCP.
        if (requestCtx?.orgRole) actorBase.orgRole = requestCtx.orgRole;
        // Forward the agent-run OBO scope-ceiling chain from the request frame
        // (W1 stamps `McpRequestContext.oboCeiling` for agent-run-OBO
        // delegations only). Both the kernel gate (`projects_get/update/create`
        // via `enforceResourceAccess`) and the non-kernel project ops
        // (`assertResourceWithinCeiling` before `assertProjectGrantRole` /
        // `assertProjectWritable`, and the `projects_list` filter) consult
        // `actor.oboCeiling` to confine the delegated run (W2/#1051).
        if (requestCtx?.oboCeiling) actorBase.oboCeiling = requestCtx.oboCeiling;

        const result = await handler({
          primitiveName: name,
          input,
          actor: actorBase as unknown as Parameters<typeof handler>[0]["actor"],
          mode: "agentic",
        });
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result) }],
          structuredContent:
            Array.isArray(result)
              ? { items: result }
              : typeof result === "object" && result !== null
                ? (result as Record<string, unknown>)
                : { result },
        };
      }) as any,
    );
  }
}

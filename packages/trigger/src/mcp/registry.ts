import { z } from "zod";
import type { McpRuntimeToolServer, McpToolMarkings } from "@cinatra-ai/mcp-server";
import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server";
import { createTriggerHandlers } from "./handlers";
import { runIdSchema, triggerConfigSetSchema } from "./schemas";

// Build the request actor envelope from the MCP request context.
function buildActorFromRequestCtx(): Record<string, unknown> {
  const ctx = mcpRequestContextStorage.getStore();
  const platformRole = ctx?.platformRole;
  const actor: Record<string, unknown> = {
    actorType: platformRole ? "human" : "model",
    source: "agent",
  };
  if (ctx?.userId) actor.userId = ctx.userId;
  if (ctx?.orgId) actor.orgId = ctx.orgId;
  if (platformRole) actor.platformRole = platformRole;
  // Transport-resolved org-membership role — coherent with the
  // userId/orgId stamped from the same request-context frame above.
  if (ctx?.orgRole) actor.orgRole = ctx.orgRole;
  // The limits of a calling agent run, which bound every reading of a run.
  if (ctx?.oboCeiling) actor.oboCeiling = ctx.oboCeiling;
  return actor;
}

// ---------------------------------------------------------------------------
// Trigger primitive registration with the host MCP server.
//
// Mirrors the pattern used by skills/registry.ts and agents/mcp/registry.ts:
// build the handler map, look up per-tool schemas in TOOL_META, and register
// each one with the runtime tool server. Each callback constructs an
// agentic-mode actor envelope on invocation; auth is enforced by the
// underlying handler via actorContextFromRequest.
// ---------------------------------------------------------------------------

const TOOL_META: Record<string, { description: string; inputSchema: z.ZodTypeAny; annotations: McpToolMarkings }> = {
  trigger_config_get: {
    description:
      "Read the current trigger configuration of an agent run you may read (returns null if no trigger is set).",
    inputSchema: runIdSchema,
    annotations: { title: "Read a run's trigger", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  trigger_config_set: {
    description:
      "Create or update the trigger configuration for an agent run (immediate / scheduled / recurring). " +
      "Use ISO 8601 in UTC for scheduledAt and a 5-field cron expression for cronExpression.",
    inputSchema: triggerConfigSetSchema,
    annotations: { title: "Set a run's trigger", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  trigger_config_delete: {
    description:
      "Delete the trigger configuration for an agent run (removes the row and cancels any pending BullMQ job).",
    inputSchema: runIdSchema,
    annotations: { title: "Delete a run's trigger", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  },
};

export function registerTriggerPrimitives(server: McpRuntimeToolServer): void {
  const handlers = createTriggerHandlers();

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
        const result = await handler({
          primitiveName: name,
          input,
          actor: buildActorFromRequestCtx() as Parameters<typeof handler>[0]["actor"],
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

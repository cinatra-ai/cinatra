import { z } from "zod";
import type { McpRuntimeToolServer, McpToolMarkings } from "@cinatra-ai/mcp-server";
import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server/request-context";
import { createBlogContentPrimitiveHandlers } from "./handlers";
import * as schemas from "./schemas";

// Build the primitive actor from the MCP request context so human platform roles are preserved.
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
  return actor;
}

const TOOL_META: Record<string, { description: string; inputSchema: z.ZodTypeAny; annotations: McpToolMarkings }> = {
  "blog_post_update": {
    description:
      "Update a blog post: EITHER raw { title, excerpt, content } (re-materialized) OR artifact refs { postArtifactId, postRepresentationRevisionId, imageArtifactId?, imageRepresentationRevisionId? } to swap (refs-only, no re-materialization). The two shapes are mutually exclusive.",
    inputSchema: schemas.blogPostUpdateToolSchema,
    annotations: { title: "Update a blog post", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
};

export function registerBlogContentPrimitives(server: McpRuntimeToolServer) {
  const handlers = createBlogContentPrimitiveHandlers();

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
          actor: buildActorFromRequestCtx() as Parameters<typeof handler>[0]["actor"],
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

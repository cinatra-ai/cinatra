import type { PrimitiveInvocationRequest } from "@cinatra-ai/mcp-client";
import { decodeCursor, buildListPage } from "@/lib/mcp-pagination";
import { createBlogContentUseCases } from "../application/use-cases";
// The legacy WP content-converter lookup resolves through the `blog-system`
// capability the blog-connector registers at activation (lazy/guarded
// host-access cutover). Connector ABSENT degrades exactly like "no converter
// registered": the passthrough result below (converted: false).
import { resolveBlogSystem } from "@/lib/blog-system-provider";
import * as schemas from "./schemas";

const useCases = createBlogContentUseCases();

// A retired blog primitive stays registered (its name is referenced by the
// generated authz inventory, the deterministic client, and the run label map)
// but MUST NOT throw when an agent invokes it. Return a typed, structured
// not_supported result that names the replacement flow instead — matching the
// acceptance contract "no agent-facing MCP tool throws instead of returning a
// typed unsupported result". Short-circuit BEFORE the retired use-case so the
// throwing stub (kept only for legacy compile-time callers) is never reached.
function retiredToolResult(tool: string, replacement: string) {
  return {
    ok: false as const,
    status: "not_supported" as const,
    code: "tool_retired" as const,
    tool,
    reason: `${tool} is retired and no longer performs an action.`,
    replacement,
  };
}

export function createBlogContentPrimitiveHandlers() {
  return {
    "blog_project_list": async (request: PrimitiveInvocationRequest<unknown>) => {
      const { cursor, limit: rawLimit } = schemas.listProjectsSchema.parse(request.input ?? {});
      const limit = Math.min(rawLimit ?? 50, 200);
      const offset = decodeCursor(cursor);
      const allProjects = await useCases.listProjects();
      const metadataItems = allProjects.map((project) => ({
        id: project.id,
        name: project.name,
        companyUrl: project.companyUrl,
        createdAt: project.createdAt,
        updatedAt: project.updatedAt,
      }));
      const slice = metadataItems.slice(offset, offset + limit);
      return buildListPage(slice, metadataItems.length, offset, limit);
    },

    "blog_project_get": async (request: PrimitiveInvocationRequest<unknown>) => {
      const { projectId } = schemas.projectIdSchema.parse(request.input);
      return useCases.getProject(projectId);
    },

    // RETIRED (replaced by the blog pipeline agent's idea_flow). Kept registered
    // so the tool name still resolves, but returns a typed not_supported result
    // instead of throwing.
    "blog_project_create": async (_request: PrimitiveInvocationRequest<unknown>) =>
      retiredToolResult(
        "blog_project_create",
        "Use the blog pipeline agent's idea_flow to create a project and generate ideas.",
      ),

    "blog_post_update": async (request: PrimitiveInvocationRequest<unknown>) => {
      // Two mutually-exclusive shapes: raw-content (re-materializes) vs refs-only
      // (swaps the post object's artifact refs, no re-materialization). The advertised
      // tool schema (blogPostUpdateToolSchema) is a single flat object (no top-level
      // anyOf — OpenAI's Responses API rejects that), so the shapes are NOT separated
      // at the schema layer: discriminate here by the PRESENCE of ANY field from
      // either family (NOT just postArtifactId — otherwise e.g. { content,
      // imageArtifactId } would fall into the content branch and silently drop the
      // ref), then validate the chosen branch with its strict schema, which rejects
      // mixed/partial payloads before any mutation.
      const raw = request.input as Record<string, unknown> | null;
      const REFS_FIELDS = ["postArtifactId", "postRepresentationRevisionId", "imageArtifactId", "imageRepresentationRevisionId"] as const;
      const CONTENT_FIELDS = ["title", "excerpt", "content"] as const;
      const hasRefs = !!raw && REFS_FIELDS.some((f) => raw[f] !== undefined);
      const hasContent = !!raw && CONTENT_FIELDS.some((f) => raw[f] !== undefined);
      if (hasRefs && hasContent) {
        return { error: "Provide either raw content OR artifact refs, not both.", code: "blog_post_update_mixed_input" };
      }
      if (hasRefs) {
        const input = schemas.updateDraftRefsSchema.parse(request.input);
        await useCases.updateDraftRefs(input);
        return { ok: true };
      }
      const input = schemas.updateDraftContentSchema.parse(request.input);
      await useCases.updateDraftContent(input);
      return { ok: true };
    },

    "blog_wordpress_content_convert": async (request: PrimitiveInvocationRequest<unknown>) => {
      const input = schemas.convertWordPressContentSchema.parse(request.input);
      const converter = resolveBlogSystem()?.getWordPressContentConverter(
        input.wordpressInstanceId,
      );
      if (!converter) {
        return {
          title: input.title,
          excerpt: input.excerpt,
          content: input.content,
          contentIsHtml: false,
          converted: false,
        };
      }
      const result = await converter(input);
      return {
        title: result.title ?? input.title,
        excerpt: result.excerpt ?? input.excerpt,
        content: result.content,
        contentIsHtml: result.contentIsHtml ?? false,
        converted: true,
      };
    },
  } as const;
}

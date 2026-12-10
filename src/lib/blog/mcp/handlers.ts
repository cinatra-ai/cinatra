import type { PrimitiveInvocationRequest } from "@cinatra-ai/mcp-client";
import { createBlogContentUseCases } from "../application/use-cases";
// The legacy WP content-converter lookup resolves through the `blog-system`
// capability the blog-connector registers at activation (lazy/guarded
// host-access cutover). Connector ABSENT degrades exactly like "no converter
// registered": the passthrough result below (converted: false).
import { resolveBlogSystem } from "@/lib/blog-system-provider";
import * as schemas from "./schemas";

const useCases = createBlogContentUseCases();

export function createBlogContentPrimitiveHandlers() {
  return {
    "blog_project_get": async (request: PrimitiveInvocationRequest<unknown>) => {
      const { projectId } = schemas.projectIdSchema.parse(request.input);
      return useCases.getProject(projectId);
    },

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

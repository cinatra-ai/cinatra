import "server-only";

import {
  createInProcessPrimitiveTransport,
  invokePrimitive,
  type PrimitiveActorContext,
  type PrimitiveTransport,
} from "@cinatra-ai/mcp-client";
import { createBlogContentPrimitiveHandlers } from "../handlers";

export type DeterministicBlogContentClient = ReturnType<typeof createDeterministicBlogContentClient>;

export function createDeterministicBlogContentClient(input: {
  actor: PrimitiveActorContext;
  transport?: PrimitiveTransport;
}) {
  const transport =
    input.transport ??
    createInProcessPrimitiveTransport(createBlogContentPrimitiveHandlers());

  function invoke<TOutput>(primitiveName: string, primitiveInput: unknown) {
    return invokePrimitive<unknown, TOutput>(transport, {
      primitiveName,
      input: primitiveInput,
      actor: input.actor,
      mode: "deterministic",
    });
  }

  return {
    project: {
      list: (cursor?: string) => invoke<{ items: Array<{ id: string; name: string; companyUrl: string; createdAt: string; updatedAt: string }>; total: number; nextCursor?: string }>("blog_project_list", { cursor }),
      get: (projectId: string) => invoke("blog_project_get", { projectId }),
      create: (input: { name: string; companyUrl: string; ideasPerTranscript?: number; transcriptIds?: string[] }) =>
        invoke("blog_project_create", input),
    },
    post: {
      update: (
        input:
          | { projectId: string; postId: string; title: string; excerpt: string; content: string }
          | {
              projectId: string;
              postId: string;
              postArtifactId: string;
              postRepresentationRevisionId: string;
              imageArtifactId?: string;
              imageRepresentationRevisionId?: string;
            },
      ) => invoke<{ ok: true }>("blog_post_update", input),
    },
    wordpress: {
      convertContent: (input: {
        wordpressInstanceId: string;
        title: string;
        excerpt: string;
        content: string;
      }) =>
        invoke<{
          title: string;
          excerpt: string;
          content: string;
          contentIsHtml: boolean;
          converted: boolean;
        }>("blog_wordpress_content_convert", input),
    },
  };
}

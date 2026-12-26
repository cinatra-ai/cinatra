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
  };
}

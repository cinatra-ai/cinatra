/**
 * cinatra#4862: core offers only the two blog tools that a core caller still
 * names. The twenty tools no caller used (the publish, generate, cancel,
 * media, personal-skill and transcript tools, and the project list, create and
 * get tools) are not registered.
 *
 * The names are read from the real registry: `registerBlogContentPrimitives`
 * registers on a recording server, and the primitive handler map is read as
 * well. Only the modules behind the use cases are replaced by doubles.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("../application/use-cases", () => ({
  createBlogContentUseCases: () => ({}),
}));
vi.mock("@/lib/blog-system-provider", () => ({
  resolveBlogSystem: () => undefined,
}));
vi.mock("@cinatra-ai/mcp-server", () => ({
  mcpRequestContextStorage: { getStore: () => undefined },
}));

import { registerBlogContentPrimitives } from "../mcp/registry";
import { createBlogContentPrimitiveHandlers } from "../mcp/handlers";
import { createDeterministicBlogContentClient } from "../mcp/client/deterministic-client";
import { lookupPrimitiveClassification } from "@/lib/authz/inventory-augment";

const KEPT = [
  "blog_post_update",
  "blog_wordpress_content_convert",
];

const REMOVED = [
  "blog_media_image_save",
  "blog_media_list",
  "blog_personal_skill_create",
  "blog_post_generate_cancel",
  "blog_post_generate_start",
  "blog_post_ideas_generate_cancel",
  "blog_post_ideas_generate_start",
  "blog_post_publish_linkedin_cancel",
  "blog_post_publish_linkedin_publish",
  "blog_post_publish_linkedin_publish_cancel",
  "blog_post_publish_linkedin_start",
  "blog_post_publish_linkedin_update",
  "blog_post_publish_wordpress_cancel",
  "blog_post_publish_wordpress_delete",
  "blog_post_publish_wordpress_start",
  "blog_post_publish_wordpress_status",
  "blog_project_create",
  "blog_project_get",
  "blog_project_list",
  "blog_transcripts_list",
];

function registeredToolNames(): string[] {
  const names: string[] = [];
  registerBlogContentPrimitives({
    registerTool: (name: string) => {
      names.push(name);
    },
  } as unknown as Parameters<typeof registerBlogContentPrimitives>[0]);
  return names;
}

describe("core's blog tool registry", () => {
  it("offers exactly the two tools a core caller still names", () => {
    // red-first-expect: expected [ 'blog_post_update', …(2) ] to deeply equal
    expect(registeredToolNames().sort()).toEqual(KEPT);
  });

  it("does not offer any of the twenty unused tools", () => {
    const offered = new Set(registeredToolNames());
    for (const name of REMOVED) {
      // red-first-expect: blog_project_get: expected true to be false
      expect(offered.has(name), name).toBe(false);
    }
    expect(REMOVED).toHaveLength(20);
  });

  it("holds no handler for an unused tool in the primitive handler map", () => {
    const handlerNames = Object.keys(createBlogContentPrimitiveHandlers());
    for (const name of REMOVED) {
      // red-first-expect: blog_project_get: expected [ 'blog_project_get'
      expect(handlerNames, name).not.toContain(name);
    }
  });

  it("holds no access classification for an unused tool", () => {
    for (const name of REMOVED) {
      // red-first-expect: blog_project_get: expected {
      expect(lookupPrimitiveClassification(name), name).toBeUndefined();
    }
  });

  it("the deterministic client keeps only the calls of the two tools", () => {
    const client = createDeterministicBlogContentClient({
      actor: { actorType: "human", source: "ui" },
      transport: { invoke: async () => ({ ok: true, output: {} }) } as never,
    });
    // red-first-expect: to deeply equal [ 'post', 'wordpress' ]
    expect(Object.keys(client).sort()).toEqual(["post", "wordpress"]);
    expect(Object.keys(client.wordpress)).toEqual(["convertContent"]);
    expect(Object.keys(client.post)).toEqual(["update"]);
  });
});

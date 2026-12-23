/**
 * cinatra#4862: core offers no blog tool of its own. None of the twenty-two
 * tools it once registered (the last one was the post update) is registered,
 * held in the primitive handler map or classified for access.
 *
 * The names are read from the real registry: `registerBlogContentPrimitives`
 * registers on a recording server, and the primitive handler map is read as
 * well. A dashboard tile stored with the post-update name still saves: that
 * name is a ref-swap declaration over the generic object update, not a tool.
 */
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { registerBlogContentPrimitives } from "../mcp/registry";
import { createBlogContentPrimitiveHandlers } from "../mcp/handlers";
import { createBlogContentModule } from "../integration/module";
import { lookupPrimitiveClassification } from "@/lib/authz/inventory-augment";
import { resolveRefSwap } from "@/lib/dashboards/ref-swap-primitives";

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
  "blog_post_update",
  "blog_project_create",
  "blog_project_get",
  "blog_project_list",
  "blog_transcripts_list",
  "blog_wordpress_content_convert",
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
  it("offers no blog tool", () => {
    const offered = new Set(registeredToolNames());
    // red-first-expect: blog_post_update: expected true to be false
    expect(offered.has("blog_post_update"), "blog_post_update").toBe(false);
    expect([...offered]).toEqual([]);
  });

  it("does not offer any of the twenty-two removed tools", () => {
    const offered = new Set(registeredToolNames());
    for (const name of REMOVED) {
      expect(offered.has(name), name).toBe(false);
    }
    expect(REMOVED).toHaveLength(22);
  });

  it("holds no handler in the primitive handler map", () => {
    expect(Object.keys(createBlogContentPrimitiveHandlers())).toEqual([]);
  });

  it("holds no access classification for a removed tool", () => {
    for (const name of REMOVED) {
      expect(lookupPrimitiveClassification(name), name).toBeUndefined();
    }
  });

  it("the blog module the MCP server lists registers no tool and hands out no client", () => {
    const client = fileURLToPath(new URL("../mcp/client/deterministic-client.ts", import.meta.url));
    expect(existsSync(client), "blog tool client").toBe(false);
    const blogModule = createBlogContentModule();
    expect(Object.keys(blogModule)).toEqual(["registerCapabilities"]);
    const registered: string[] = [];
    blogModule.registerCapabilities({
      registerTool: (name: string) => {
        registered.push(name);
      },
    } as unknown as Parameters<typeof blogModule.registerCapabilities>[0]);
    expect(registered).toEqual([]);
  });

  it("the authorization inventory holds no row for the two tools removed last", () => {
    const inventory = readFileSync(
      fileURLToPath(new URL("../../authz/__generated__/inventory.json", import.meta.url)),
      "utf8",
    );
    const classifications = readFileSync(
      fileURLToPath(new URL("../../authz/inventory-augment.ts", import.meta.url)),
      "utf8",
    );
    for (const name of ["blog_post_update", "blog_wordpress_content_convert"]) {
      expect(inventory, name).not.toContain(`"${name}"`);
      expect(classifications, name).not.toMatch(new RegExp(`^\\s*${name}:`, "m"));
    }
  });

  it("a tile stored with the post-update name still resolves to the generic object update", () => {
    expect(resolveRefSwap("blog_post_update", "postArtifactId")).toEqual({
      ok: true,
      plan: { artifactField: "postArtifactId", revisionField: "postRepresentationRevisionId" },
    });
  });
});

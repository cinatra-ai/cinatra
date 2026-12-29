/**
 * What is left of the blog's publish side in core: the schemas of the one
 * remaining tool, the writer of a post body and the reader of a post image.
 *
 *   pnpm exec vitest run src/lib/blog/__tests__/publish-artifact-read-contract.test.ts
 */
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";

describe("the blog tools' schema module is gone with the last blog tool (cinatra#4862)", () => {
  it("core has no blog schema module, and the blog module the MCP server lists registers no input schema", async () => {
    const schemaModule = fileURLToPath(new URL("../mcp/schemas.ts", import.meta.url));
    // red-first-expect: blog tool schema module: expected true to be false
    expect(existsSync(schemaModule), "blog tool schema module").toBe(false);
    const { createBlogContentModule } = await import("../integration/module");
    const blogModule = createBlogContentModule();
    const inputSchemas: unknown[] = [];
    blogModule.registerCapabilities({
      registerTool: (_name: string, config: { inputSchema?: unknown }) => {
        inputSchemas.push(config.inputSchema);
      },
    } as unknown as Parameters<typeof blogModule.registerCapabilities>[0]);
    expect(inputSchemas).toEqual([]);
  });
});

describe("host-side reader helpers exist and have the documented `liveOnly: true` default", () => {
  // The reader helpers are server-only modules. We import via a path
  // import to verify the exports + types without running the full Next.js
  // runtime; the reader behavior itself is exercised by the image-reader
  // path which uses the same shape.
  it("the post-body materializer keeps its writer; its reader had no caller left and is gone", async () => {
    const module = await import("@/lib/blog-post-artifact-materializer");
    // red-first-expect: to deeply equal [ 'materializeBlogPostBodyArtifact' ]
    expect(Object.keys(module)).toEqual(["materializeBlogPostBodyArtifact"]);
    expect(typeof module.materializeBlogPostBodyArtifact).toBe("function");
  });

  // cinatra#4865: the idea-summary materializer (the dormant writer went in
  // #3034, its last reader here) had no caller on main and is deleted. This
  // pins that it stays deleted: an idea is read through the binding road.
  it("the idea-summary materializer module is gone", () => {
    const path = fileURLToPath(new URL("../../blog-idea-artifact-materializer.ts", import.meta.url));
    expect(existsSync(path)).toBe(false);
  });

  // cinatra#4529: the writer of a second copy of a draft had no caller and is deleted.
  it("neither module of the second copy's writer exists", () => {
    const modules = ["../member-post-draft-projection.ts", "../../member-post-draft-writer-provider.ts"];
    expect(modules.filter((name) => existsSync(fileURLToPath(new URL(name, import.meta.url))))).toEqual([]);
  });

  // cinatra#4862: the blog plugin definition (src/lib/blog/plugin/definition)
  // had no importer and is deleted; its barrel export went with it.
  it("the src/lib/blog/plugin/definition module is gone and not re-exported", () => {
    const path = fileURLToPath(new URL("../plugin/definition.ts", import.meta.url));
    expect(existsSync(path)).toBe(false);
    const indexPath = fileURLToPath(new URL("../index.ts", import.meta.url));
    const indexText = readFileSync(indexPath, "utf8");
    expect(indexText.includes("contentBlogPlugin")).toBe(false);
  });

  it("readBlogImageArtifactBytes is exported; WP image upload still flows through it", async () => {
    const module = await import("@/lib/blog-image-materializer");
    expect(typeof module.readBlogImageArtifactBytes).toBe("function");
    expect("materializeBlogImageArtifact" in module).toBe(false);
  });
});

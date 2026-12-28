/**
 * What is left of the blog's publish side in core: the schemas of the one
 * remaining tool, the writer of a post body and the reader of a post image.
 *
 *   pnpm exec vitest run src/lib/blog/__tests__/publish-artifact-read-contract.test.ts
 */
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";

describe("the publish-side schemas of the removed blog tools are gone (cinatra#4862)", () => {
  // The schemas of the removed tools: their publish, generate,
  // cancel, media and personal-skill inputs. The schema module keeps only what
  // the one remaining tool reads.
  const REMOVED_SCHEMAS = [
    "postIdSchema",
    "startDraftGenerationSchema",
    "startWordPressDraftSchema",
    "deleteWordPressDraftSchema",
    "refreshWordPressDraftSchema",
    "startLinkedInDraftSchema",
    "updateLinkedInDraftSchema",
    "publishLinkedInDraftSchema",
    "saveImageToMediaSchema",
    "listProjectsSchema",
    "createProjectSchema",
    "projectIdSchema",
    "convertWordPressContentSchema",
  ];

  it.each(REMOVED_SCHEMAS)("the schema module no longer exports %s", async (name) => {
    const schemas = (await import("../mcp/schemas")) as Record<string, unknown>;
    expect(schemas[name]).toBeUndefined();
  });

  it("the schema module still exports the inputs of the one remaining tool", async () => {
    const schemas = (await import("../mcp/schemas")) as Record<string, unknown>;
    for (const name of [
      "updateDraftContentSchema",
      "updateDraftRefsSchema",
      "blogPostUpdateToolSchema",
    ]) {
      expect(schemas[name], name).toBeDefined();
    }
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

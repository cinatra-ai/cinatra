/**
 * The source-authoring tools write and read package folders under the
 * instance's own namespace: `extensions/<instance namespace>/<packageSlug>/`
 * (see `resolveInstanceVendorSegment` in ../mcp/agent-source-paths and the
 * join sites in ../mcp/handlers). The texts a model reads about these tools
 * must say so, and must not name a fixed folder that the code does not use.
 */
import { describe, expect, it } from "vitest";
import type { z } from "zod";

import { AGENT_BUILDER_TOOL_META } from "../mcp/schemas";

// The tools whose description names the folder they write to or read from.
const FOLDER_TOOLS = [
  "agent_source_write",
  "agent_source_write_files",
  "agent_source_compile",
  "agent_source_publish",
  "artifact_source_write",
  "artifact_source_publish",
  "skill_source_write",
  "skill_source_publish",
] as const;

// Every text of a tool that a model reads: the tool description and the
// description of each top-level input field.
function textsOf(tool: string): Array<{ where: string; text: string }> {
  const meta = AGENT_BUILDER_TOOL_META[tool];
  if (!meta) throw new Error(`tool ${tool} is not in AGENT_BUILDER_TOOL_META`);
  const out = [{ where: `${tool} description`, text: meta.description }];
  const shape = (meta.inputSchema as z.ZodObject<z.ZodRawShape>).shape ?? {};
  for (const [field, schema] of Object.entries(shape)) {
    const text = (schema as z.ZodTypeAny).description;
    if (typeof text === "string") out.push({ where: `${tool} input ${field}`, text });
  }
  return out;
}

describe("source tool texts name the instance namespace folder", () => {
  it("no text of a folder tool names a fixed first-party folder", () => {
    for (const tool of FOLDER_TOOLS) {
      for (const { text } of textsOf(tool)) {
        expect(text).not.toContain("extensions/cinatra-ai/");
        expect(text).not.toContain("regardless of operator vendor");
      }
    }
  });

  it.each(FOLDER_TOOLS)("%s names the instance namespace folder", (tool) => {
    expect(AGENT_BUILDER_TOOL_META[tool]!.description).toContain(
      "extensions/<instance namespace>/",
    );
  });

  it("the folder tools say what the instance namespace is", () => {
    for (const tool of FOLDER_TOOLS) {
      expect(AGENT_BUILDER_TOOL_META[tool]!.description).toContain(
        "the vendor segment this instance publishes under",
      );
    }
  });
});

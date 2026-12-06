/**
 * cinatra#5375: the texts that the objects package gives to the model name no
 * extension family. The classifier prompt names only the type ids of the
 * catalog it is built from, the `objects_save` description names no type id,
 * and the classifier's missing-provider error names no provider vendor.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

// The credential-free runtime: no provider is configured.
vi.mock("@cinatra-ai/llm", () => ({
  resolveConfiguredLlmRuntime: vi.fn(async () => null),
  runResolvedDeterministicLlmTask: vi.fn(async () => {
    throw new Error("the classifier must not reach an LLM without a provider");
  }),
  parseStructuredJson: vi.fn(),
}));

// The registry is under test, not the handlers (as in registry-memory-recall.test.ts).
vi.mock("../mcp/handlers", () => ({
  createObjectsPrimitiveHandlers: () => ({
    objects_save: vi.fn(),
    objects_list: vi.fn(),
    objects_get: vi.fn(),
    objects_update: vi.fn(),
    objects_delete: vi.fn(),
    objects_classify: vi.fn(),
    objects_types_list: vi.fn(),
    memory_recall: vi.fn(),
  }),
}));

import { buildClassifierSystemPrompt } from "../classifier/prompt";
import { classifyObject } from "../classifier";
import { registerObjectsPrimitives } from "../mcp/registry";

/** A namespaced type id as the registry writes it: `@scope/package:type`. */
const TYPE_ID = /@[a-z0-9][\w.-]*\/[a-z0-9][\w.-]*:[a-z0-9][\w.-]*/gi;

describe("cinatra#5375: the objects texts name no extension type", () => {
  it("the classifier prompt names only the type ids of its own catalog", () => {
    const catalog = [
      { type: "@example-org/notes:note", category: "content", schemaSummary: "fields: title, body" },
    ];
    const prompt = buildClassifierSystemPrompt(catalog);
    const named = [...new Set(prompt.match(TYPE_ID) ?? [])];
    expect(named).toEqual(["@example-org/notes:note"]);
  });

  it("the objects_save description names no type id", () => {
    const registered: Array<{ name: string; meta: { description: string } }> = [];
    registerObjectsPrimitives({
      registerTool: (name: string, meta: { description: string }) => registered.push({ name, meta }),
      registerResource: vi.fn(),
      registerPrompt: vi.fn(),
      registerScreen: vi.fn(),
    } as never);
    const save = registered.find((t) => t.name === "objects_save");
    expect(save).toBeDefined();
    expect(save!.meta.description.match(TYPE_ID)).toBeNull();
    expect(save!.meta.description).toContain("'@<scope>/<package>:<type>'");
  });

  it("the missing-provider error names no vendor", async () => {
    await expect(classifyObject({ title: "A" })).rejects.toThrow(
      "[objects:classifier] No LLM provider configured. Configure a model provider in settings.",
    );
  });
});

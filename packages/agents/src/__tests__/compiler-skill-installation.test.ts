import { expect, it, vi, beforeAll } from "vitest";
import { compileWorkflow } from "../compiler";

// Loaded in a hook so that a tree without the module fails by an assertion.
let runSkill: typeof import("@cinatra-ai/skills/run-skill") | null = null;
beforeAll(async () => {
  const specifier = "@cinatra-ai/skills/run-skill";
  runSkill = await import(/* @vite-ignore */ specifier).catch(() => null);
});
const get = vi.hoisted(() => vi.fn());
const generate = vi.hoisted(() => vi.fn());
vi.mock("@cinatra-ai/skills/mcp-client", () => ({
  createDeterministicSkillsClient: () => ({ installed: { get } }),
}));
vi.mock("@cinatra-ai/llm", () => ({ generate }));
vi.mock("@cinatra-ai/objects", () => ({ agentIOSpecSchema: {} }));

// red-first-expect: the run-skill module
it("reads the compiler instructions for every organization's request", async () => {
  expect(runSkill?.runSkillOrganization, "the run-skill module").toBeTypeOf("function");
  get.mockImplementation(async () => ({ body: `Instructions for ${runSkill?.runSkillOrganization()}` }));
  generate.mockRejectedValue(new Error("prompt captured"));
  for (const orgId of ["A", "B"]) {
    await expect(compileWorkflow("task", [], { orgId })).rejects.toThrow("prompt captured");
    expect(generate).toHaveBeenLastCalledWith(expect.objectContaining({
      system: expect.stringContaining(`Instructions for ${orgId}`),
    }));
  }
});

// red-first-expect: the run-skill module
it("stops compilation when the primitive reports a missing installation", async () => {
  expect(runSkill?.runSkillOrganization, "the run-skill module").toBeTypeOf("function");
  const error = Object.assign(new Error("Install the skill for this organization."), { code: "SKILL_NOT_INSTALLED" });
  get.mockRejectedValueOnce(error);
  await expect(compileWorkflow("task", [], { orgId: "C" })).rejects.toBe(error);
});

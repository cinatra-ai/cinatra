import { expect, it, vi } from "vitest";
import { runSkillOrganization } from "@cinatra-ai/skills/run-skill";
import { compileWorkflow } from "../compiler";

const get = vi.hoisted(() => vi.fn());
const generate = vi.hoisted(() => vi.fn());
vi.mock("@cinatra-ai/skills/mcp-client", () => ({
  createDeterministicSkillsClient: () => ({ installed: { get } }),
}));
vi.mock("@cinatra-ai/llm", () => ({ generate }));
vi.mock("@cinatra-ai/objects", () => ({ agentIOSpecSchema: {} }));

it("reads the compiler instructions for every organization's request", async () => {
  get.mockImplementation(async () => ({ body: `Instructions for ${runSkillOrganization()}` }));
  generate.mockRejectedValue(new Error("prompt captured"));
  for (const orgId of ["A", "B"]) {
    await expect(compileWorkflow("task", [], { orgId })).rejects.toThrow("prompt captured");
    expect(generate).toHaveBeenLastCalledWith(expect.objectContaining({
      system: expect.stringContaining(`Instructions for ${orgId}`),
    }));
  }
});

it("stops compilation when the primitive reports a missing installation", async () => {
  const error = Object.assign(new Error("Install the skill for this organization."), { code: "SKILL_NOT_INSTALLED" });
  get.mockRejectedValueOnce(error);
  await expect(compileWorkflow("task", [], { orgId: "C" })).rejects.toBe(error);
});

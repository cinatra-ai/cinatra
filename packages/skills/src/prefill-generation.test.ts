import { beforeEach, describe, expect, it, vi } from "vitest";

const generate = vi.hoisted(() => vi.fn<(task: { system: string }) => Promise<{ text: string }>>(async () => ({ text: "Ask me" })));
const runSkillEntry = vi.hoisted(() => vi.fn());
const META = "@test/prefill:write";

vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/llm", () => ({
  resolveConfiguredLlmRuntime: async () => ({}),
  runResolvedDeterministicLlmTask: generate,
}));
vi.mock("@/lib/database", () => ({
  readSkillCatalogFromDatabase: () => ({ skills: [{ id: META, packageId: "custom:test-prefill", content: "shipped text" }] }),
  updateSkillPrefillTextInDatabase: vi.fn(),
}));
vi.mock("./skills-store", () => ({ readSkillFileContent: vi.fn() }));
vi.mock("./extension-skill-resolver", () => ({ ensureSkillForCapability: async () => META }));
vi.mock("./run-skill", () => ({ runSkillEntry }));

import { generateSkillPrefillText } from "./prefill-generation";

/** The instructions the model got. */
async function instructions() {
  await generateSkillPrefillText({ id: "@test/other:main", name: "Other", content: "body" });
  return generate.mock.calls.at(-1)![0].system;
}

describe("the instructions of the prefill job", () => {
  beforeEach(() => vi.clearAllMocks());

  // red-first-expect: expected
  it("are the ones of the workspace's installation", async () => {
    runSkillEntry.mockResolvedValue({ content: "installed text" });
    expect(await instructions()).toBe("installed text");
    expect(runSkillEntry).toHaveBeenCalledWith({ id: META, packageId: "custom:test-prefill" }, null);
  });

  it("are the shipped ones without an installation", async () => {
    runSkillEntry.mockResolvedValue(null);
    expect(await instructions()).toBe("shipped text");
  });

  // red-first-expect: promise resolved
  it("are not taken from the shared row when the skill is not installed for the workspace", async () => {
    runSkillEntry.mockRejectedValue(new Error("not installed"));
    await expect(instructions()).rejects.toThrow("not installed");
    expect(generate).not.toHaveBeenCalled();
  });
});

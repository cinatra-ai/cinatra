/**
 * S10 efficacy loop — skill-ID-bearing exposure contract per delivery mode
 * (cinatra#1368).
 *
 * Proves each delivery adapter reports which skills it EXPOSED, tagged with the
 * delivery mode + invocation-attributability, and that the OpenAI shell tool
 * attributes a skill READ to its catalog id (the only attributable per-skill
 * invocation signal). The non-attributable container mode reports exposure
 * with invocationAttributable=false. An inline provider takes no adapter.
 *
 * Mock harness mirrors skill-delivery.test.ts so the OpenAI delegate exercises
 * the real buildSkillTools path.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { installedGetMock, existsSyncMock } = vi.hoisted(() => ({
  installedGetMock: vi.fn(),
  existsSyncMock: vi.fn(),
}));

vi.mock("@cinatra-ai/skills/run-skill", () => ({ runSkillEntry: async () => null }));
vi.mock("@cinatra-ai/skills/mcp-client", () => ({
  createDeterministicSkillsClient: () => ({
    installed: { get: installedGetMock },
  }),
}));

vi.mock("@cinatra-ai/skills", () => ({
  // Returns a non-empty body so a shell read succeeds and fires onSkillRead.
  readSkillFileContent: async () => "SKILL BODY",
}));

const { openaiShellSurface } = vi.hoisted(() => ({
  openaiShellSurface: {
    providerId: "openai",
    shellTools: {
      readSettings: () => null,
      runCommandInDocker: async () => ({ stdout: "", stderr: "", exitCode: 0, timedOut: false }),
    },
  },
}));
vi.mock("@/lib/llm-provider-surfaces", () => ({
  getLlmProviderAdapterSurface: vi.fn(() => null),
  // llm-providers S4.x (cinatra#1964): selectSkillDeliveryAdapter resolves
  // through this seam first; absent -> in-core fallback (unchanged routing).
  getLlmSkillDeliveryAdapterSurface: vi.fn(() => null),
  // The transport each connector declares (cinatra#5112): the shell provider
  // declares hosted_shell; the others declare nothing (container entry / inline).
  declaredSkillDeliveryTransport: vi.fn((providerId: string) =>
    providerId === "openai" ? { kind: "declared", transport: "hosted_shell" } : { kind: "none" },
  ),
  getLlmProviderSurface: vi.fn((providerId: string) =>
    providerId === "openai" ? openaiShellSurface : null,
  ),
  requireLlmProviderSurface: vi.fn((providerId: string) => {
    if (providerId === "openai") return openaiShellSurface;
    throw new Error(`The "${providerId}" LLM provider connector is not installed/active`);
  }),
  listLlmProviderSurfaces: vi.fn(() => [openaiShellSurface]),
}));

vi.mock("node:fs", () => ({
  existsSync: existsSyncMock,
}));

import { selectSkillDeliveryAdapter } from "../tools/skill-delivery";
import { createLocalSkillShellTool } from "../tools/skills";
import {
  setAnthropicSkillSyncMap,
  resetAnthropicSkillSyncMap,
  type AnthropicSyncedSkillRef,
} from "../tools/anthropic-skill-sync-map";
import type { LlmShellTool } from "../types";

beforeEach(() => {
  installedGetMock.mockReset();
  existsSyncMock.mockReset();
  existsSyncMock.mockReturnValue(true);
});

afterEach(() => {
  resetAnthropicSkillSyncMap();
});

describe("OpenAiShellSkillDelivery — exposure", () => {
  it("exposes only the first skill at each mount path", async () => {
    installedGetMock.mockImplementation(async (id: string) => ({
      id,
      name: id,
      slug: "shared",
      description: id,
      sourcePath: `/skills/${id}/SKILL.md`,
    }));
    const result = await selectSkillDeliveryAdapter("openai").deliver({
      skillIds: ["@a/core:shared", "@b/extra:shared"],
    });
    expect(result.exposure?.map((entry) => entry.skillId)).toEqual(["@a/core:shared"]);
  });

  it("exposes each MOUNTED skill as hosted_shell + attributable", async () => {
    installedGetMock.mockResolvedValue({
      id: "@x/y:z",
      name: "z",
      slug: "z",
      description: "test skill",
      sourcePath: "/abs/path/to/SKILL.md",
    });
    const result = await selectSkillDeliveryAdapter("openai").deliver({
      skillIds: ["@x/y:z"],
    });
    expect(result.exposure).toEqual([
      { skillId: "@x/y:z", deliveryMode: "hosted_shell", invocationAttributable: true },
    ]);
  });

  it("does NOT expose a requested skill with no on-disk sourcePath (unmountable)", async () => {
    installedGetMock.mockResolvedValue({
      id: "@x/y:nopath",
      name: "nopath",
      slug: "nopath",
      description: "no source path",
      // no sourcePath ⇒ no directoryPath ⇒ not mounted ⇒ not exposed
    });
    const result = await selectSkillDeliveryAdapter("openai").deliver({
      skillIds: ["@x/y:nopath"],
    });
    expect(result.exposure).toEqual([]);
  });

  it("empty skillIds ⇒ no exposure", async () => {
    const result = await selectSkillDeliveryAdapter("openai").deliver({ skillIds: [] });
    expect(result.exposure).toEqual([]);
  });
});

describe("an inline provider — no adapter exposure", () => {
  // Its exposure is reported by core's inline expansion (deliverInjectedSkillsInline),
  // never by an adapter: the switch refuses one (cinatra#5112).
  it("refuses gemini instead of answering an adapter", () => {
    expect(() => selectSkillDeliveryAdapter("gemini")).toThrow(
      /receives skills inline: core expands them/,
    );
  });
});

describe("AnthropicContainerSkillDelivery — exposure", () => {
  it("exposes the SELECTED skills as provider_container + non-attributable", async () => {
    installedGetMock.mockImplementation((id: string) =>
      Promise.resolve({ id, name: id, slug: id, description: `desc ${id}` }),
    );
    setAnthropicSkillSyncMap({
      resolve: async (catalogSkillId: string): Promise<AnthropicSyncedSkillRef | null> =>
        ({
          "@a:one": { skillId: "skill_111", version: "v1", catalogSkillId: "@a:one" },
          "@b:two": { skillId: "skill_222", version: "v2", catalogSkillId: "@b:two" },
        })[catalogSkillId] ?? null,
    });
    const result = await selectSkillDeliveryAdapter("anthropic").deliver({
      skillIds: ["@a:one", "@b:two"],
    });
    expect(result.exposure).toEqual([
      { skillId: "@a:one", deliveryMode: "provider_container", invocationAttributable: false },
      { skillId: "@b:two", deliveryMode: "provider_container", invocationAttributable: false },
    ]);
  });

  it("empty skillIds ⇒ no exposure", async () => {
    const result = await selectSkillDeliveryAdapter("anthropic").deliver({ skillIds: [] });
    expect(result.exposure).toEqual([]);
  });
});

describe("OpenAI shell tool — invocation attribution", () => {
  it("fires onSkillRead with the catalog id when the model reads the skill file", async () => {
    const reads: string[] = [];
    const tool: LlmShellTool = createLocalSkillShellTool({
      mountedSkills: [
        {
          id: "@x/y:z",
          name: "z",
          slug: "myslug",
          description: "test",
          sourcePath: "/abs/dir/SKILL.md",
          directoryPath: "/abs/dir",
        },
      ],
      onSkillRead: (id) => reads.push(id),
    });
    const results = await tool.execute!({
      commands: ["cat /skills/myslug/SKILL.md"],
    });
    expect(results[0]?.outcome).toEqual({ type: "exit", exitCode: 0 });
    expect(reads).toEqual(["@x/y:z"]);
  });

  it("does not fire onSkillRead for an unsupported command", async () => {
    const reads: string[] = [];
    const tool: LlmShellTool = createLocalSkillShellTool({
      mountedSkills: [
        {
          id: "@x/y:z",
          name: "z",
          slug: "myslug",
          description: "test",
          sourcePath: "/abs/dir/SKILL.md",
          directoryPath: "/abs/dir",
        },
      ],
      onSkillRead: (id) => reads.push(id),
    });
    const results = await tool.execute!({ commands: ["ls /skills/myslug"] });
    expect(results[0]?.outcome).toEqual({ type: "exit", exitCode: 1 });
    expect(reads).toEqual([]);
  });
});

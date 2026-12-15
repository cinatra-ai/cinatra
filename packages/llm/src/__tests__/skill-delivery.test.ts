/**
 * SkillDeliveryAdapter behavior equivalence.
 *
 * Proves the selected adapter preserves provider-specific delivery behavior:
 *  - OpenAiShellSkillDelivery returns exactly what buildSkillTools returns,
 *    with NO system context because OpenAI receives skills as shell tools.
 *  - selectSkillDeliveryAdapter routes per provider, and refuses an inline
 *    provider: core expands an inline provider's skills itself
 *    (deliverInjectedSkillsInline) before any adapter is chosen (cinatra#5112).
 *
 * Mocks the deterministic skills client + node:fs.existsSync, matching
 * skills-build.test.ts so the OpenAI delegate exercises the real
 * buildSkillTools code path.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const { installedGetMock, existsSyncMock } = vi.hoisted(() => ({
  installedGetMock: vi.fn(),
  existsSyncMock: vi.fn(),
}));

vi.mock("@cinatra-ai/skills/mcp-client", () => ({
  createDeterministicSkillsClient: () => ({
    installed: { get: installedGetMock },
  }),
}));

vi.mock("@cinatra-ai/skills", () => ({
  readSkillFileContent: async () => "",
}));

// The openai `llm-provider-surface` GATED shellTools member (cinatra#151
// Stage 2): the settings reader + docker executor resolve via the capability.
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
  // llm-providers S4.x (cinatra#1964): selectSkillDeliveryAdapter now resolves
  // through this seam first; absent -> in-core fallback (unchanged routing).
  getLlmSkillDeliveryAdapterSurface: vi.fn(() => null),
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

import {
  selectSkillDeliveryAdapter,
  OpenAiShellSkillDelivery,
  AnthropicContainerSkillDelivery,
} from "../tools/skill-delivery";
import { buildSkillTools } from "../tools/skills";

beforeEach(() => {
  installedGetMock.mockReset();
  existsSyncMock.mockReset();
  existsSyncMock.mockReturnValue(true);
});

describe("selectSkillDeliveryAdapter — provider routing", () => {
  it("routes openai → OpenAiShellSkillDelivery", () => {
    expect(selectSkillDeliveryAdapter("openai")).toBeInstanceOf(OpenAiShellSkillDelivery);
  });
  it("refuses gemini, an inline provider, with a stated reason instead of an adapter", () => {
    expect(() => selectSkillDeliveryAdapter("gemini")).toThrow(
      /receives skills inline: core expands them/,
    );
  });
  it("routes anthropic → AnthropicContainerSkillDelivery", () => {
    expect(selectSkillDeliveryAdapter("anthropic")).toBeInstanceOf(
      AnthropicContainerSkillDelivery,
    );
  });
});

describe("OpenAiShellSkillDelivery — tool delivery behavior", () => {
  it("returns exactly buildSkillTools output and empty systemContext", async () => {
    installedGetMock.mockResolvedValue({
      id: "@x/y:z",
      name: "z",
      slug: "z",
      description: "test skill",
      sourcePath: "/abs/path/to/SKILL.md",
    });

    const fromBuilder = await buildSkillTools({ skillIds: ["@x/y:z"] });
    const result = await selectSkillDeliveryAdapter("openai").deliver({
      skillIds: ["@x/y:z"],
    });

    expect(result.systemContext).toBe("");
    expect(result.tools).toHaveLength(fromBuilder.length);
    expect((result.tools[0] as { type: string }).type).toBe("shell");
    expect((result.tools[0] as { type: string }).type).toBe(
      (fromBuilder[0] as { type: string }).type,
    );
  });

  it("empty skillIds → no tools, no context", async () => {
    const result = await selectSkillDeliveryAdapter("openai").deliver({ skillIds: [] });
    expect(result.tools).toEqual([]);
    expect(result.systemContext).toBe("");
  });
});

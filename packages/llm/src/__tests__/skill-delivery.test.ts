/**
 * SkillDeliveryAdapter behavior equivalence.
 *
 * Proves the selected adapter preserves provider-specific delivery behavior:
 *  - HostedShellSkillDelivery returns exactly what buildSkillTools returns,
 *    with NO system context because the provider receives skills as shell tools.
 *  - selectSkillDeliveryAdapter routes by the transport the provider's
 *    connector DECLARES, never by the provider's name, and refuses an inline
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
const { declarations } = vi.hoisted(() => ({
  // What each provider's connector declares (cinatra#5112); a provider absent
  // here declares nothing.
  declarations: new Map<string, unknown>([
    ["openai", { kind: "declared", transport: "hosted_shell" }],
    ["gemini", { kind: "declared", transport: "system_prompt_inline" }],
    ["anthropic", { kind: "declared", transport: "provider_container" }],
  ]),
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
  // llm-providers S4.x (cinatra#1964): selectSkillDeliveryAdapter now resolves
  // through this seam first; absent -> in-core fallback (unchanged routing).
  getLlmSkillDeliveryAdapterSurface: vi.fn(() => null),
  declaredSkillDeliveryTransport: vi.fn(
    (providerId: string) => declarations.get(providerId) ?? { kind: "none" },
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

import {
  selectSkillDeliveryAdapter,
  HostedShellSkillDelivery,
  AnthropicContainerSkillDelivery,
} from "../tools/skill-delivery";
import type { LlmProvider } from "../types";
import { buildSkillTools } from "../tools/skills";

beforeEach(() => {
  installedGetMock.mockReset();
  existsSyncMock.mockReset();
  existsSyncMock.mockReturnValue(true);
});

// A made-up provider id: the routing below must not depend on any real name.
const MADE_UP = "made-up-provider" as LlmProvider;

describe("selectSkillDeliveryAdapter — routing by the declared transport (cinatra#5112)", () => {
  it("routes a provider that declares hosted_shell → HostedShellSkillDelivery for that provider", () => {
    const adapter = selectSkillDeliveryAdapter("openai");
    expect(adapter).toBeInstanceOf(HostedShellSkillDelivery);
    expect(adapter.provider).toBe("openai");
    const madeUp = selectSkillDeliveryAdapter(MADE_UP, { kind: "declared", transport: "hosted_shell" });
    expect(madeUp).toBeInstanceOf(HostedShellSkillDelivery);
    expect(madeUp.provider).toBe(MADE_UP);
  });
  it("refuses a provider that declares the inline transport, with a stated reason instead of an adapter", () => {
    expect(() => selectSkillDeliveryAdapter("gemini")).toThrow(
      /receives skills inline: core expands them/,
    );
  });
  it("treats a provider that declares nothing as inline, also one that core used to map to the shell", () => {
    expect(() => selectSkillDeliveryAdapter(MADE_UP)).toThrow(/receives skills inline/);
    expect(() => selectSkillDeliveryAdapter("openai", { kind: "none" })).toThrow(
      /receives skills inline/,
    );
  });
  it("routes a provider that declares provider_container → AnthropicContainerSkillDelivery (kept for cinatra#5117)", () => {
    expect(selectSkillDeliveryAdapter("anthropic")).toBeInstanceOf(
      AnthropicContainerSkillDelivery,
    );
    expect(selectSkillDeliveryAdapter("anthropic", { kind: "none" })).toBeInstanceOf(
      AnthropicContainerSkillDelivery,
    );
  });
  it("fails closed when another provider declares the container transport", () => {
    expect(() =>
      selectSkillDeliveryAdapter(MADE_UP, { kind: "declared", transport: "provider_container" }),
    ).toThrow(/No container SkillDeliveryAdapter exists/);
  });
  it("fails closed on a refused declaration", () => {
    expect(() =>
      selectSkillDeliveryAdapter("openai", { kind: "refused", reason: "a made-up refusal" }),
    ).toThrow(/is refused: a made-up refusal/);
  });
});

describe("HostedShellSkillDelivery — tool delivery behavior", () => {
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

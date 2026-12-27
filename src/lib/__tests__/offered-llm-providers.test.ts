import { beforeEach, describe, expect, it, vi } from "vitest";
import * as policy from "@cinatra-ai/agents/llm-provider-policy";
import { wizardOfferedLlmProviders } from "@/lib/offered-llm-providers";

const build = vi.hoisted(() => ({} as Record<string, unknown>));
vi.mock("@/lib/generated/extensions.server", () => ({
  GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS: build,
}));

const active = vi.spyOn(policy, "findActivatedLlmProviderDeclaration");

function block(provider: policy.LlmProvider, wizardEligible = true): policy.LlmProviderDeclaration {
  return {
    abiVersion: policy.LLM_PROVIDER_ABI_VERSION,
    provider,
    capabilities: { function_tools: true, media_input: false, native_mcp: { status: "unsupported" } },
    models: { default: "vellith-model", allowed: ["vellith-model"] },
    defaultCapable: true,
    wizardEligible,
  };
}

beforeEach(() => {
  for (const key of Object.keys(build)) delete build[key];
  active.mockReturnValue(undefined);
});

describe("wizardOfferedLlmProviders", () => {
  it("offers inactive build declarations in provider order", () => {
    build.vellith = block("gemini");
    build.tavrin = block("anthropic");
    build.orlan = block("openai");
    expect(wizardOfferedLlmProviders()).toEqual(["openai", "anthropic", "gemini"]);
  });

  it("reads active declarations on each call and lets them override either flag value", () => {
    build.vellith = block("openai");
    build.tavrin = block("gemini", false);
    expect(wizardOfferedLlmProviders()).toEqual(["openai"]);
    active.mockImplementation((id) => {
      if (id === "openai") return block(id, false);
      if (id === "gemini") return block(id);
    });
    expect(wizardOfferedLlmProviders()).toEqual(["gemini"]);
  });

  it("requires default capability even for an active declaration", () => {
    active.mockImplementation((id) => id === "openai" ? { ...block(id), defaultCapable: false } : undefined);
    expect(wizardOfferedLlmProviders()).toEqual([]);
  });

  it("omits a build declaration with wizard eligibility off", () => {
    build.vellith = block("openai", false);
    expect(wizardOfferedLlmProviders()).toEqual([]);
  });

  it("rejects a malformed block", () => {
    build.vellith = { ...block("openai"), models: null };
    expect(wizardOfferedLlmProviders()).toEqual([]);
  });

  it("rejects duplicate packages even when only one block parses", () => {
    build.vellith = block("openai");
    build.tavrin = block("openai");
    expect(wizardOfferedLlmProviders()).toEqual([]);
    build.tavrin = { provider: "openai" };
    expect(wizardOfferedLlmProviders()).toEqual([]);
  });

  it("ignores ids outside the provider list", () => {
    build.vellith = { ...block("openai"), provider: "vellith-provider" };
    expect(wizardOfferedLlmProviders()).toEqual([]);
    expect(active).not.toHaveBeenCalledWith("vellith-provider");
  });
});

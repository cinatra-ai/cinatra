import { beforeEach, describe, expect, it, vi } from "vitest";
import * as policy from "@cinatra-ai/agents/llm-provider-policy";
import {
  invalidateProvidersForPackage,
  registerCapabilityProvider,
} from "@/lib/extension-capabilities-registry";

const build = vi.hoisted(() => ({} as Record<string, unknown>));
vi.mock("@/lib/generated/extensions.server", () => ({
  GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS: build,
}));

const active = vi.spyOn(policy, "findActivatedLlmProviderDeclaration");

// red-first-expect: Cannot find package '@/lib/offered-llm-providers'
const offeredProviders = async (committed?: string) =>
  (await import("@/lib/offered-llm-providers")).wizardOfferedLlmProviders(committed);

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
  for (const name of ["vellith", "orlan"]) invalidateProvidersForPackage(name);
  active.mockReturnValue(undefined);
});

describe("wizardOfferedLlmProviders", () => {
  it("offers inactive build declarations in the order of the cards", async () => {
    build.tavrin = block("anthropic");
    build.orlan = block("openai");
    expect(await offeredProviders()).toEqual(["openai", "anthropic"]);
  });

  it("offers no provider that the setup step cannot save", async () => {
    build.vellith = block("gemini");
    expect(await offeredProviders()).toEqual([]);
    active.mockImplementation((id) => (id === "gemini" ? block(id) : undefined));
    expect(await offeredProviders()).toEqual([]);
    expect(await offeredProviders("gemini")).toEqual([]);
  });

  it("keeps the committed provider whatever its connector declares now", async () => {
    build.vellith = block("openai", false);
    build.tavrin = block("anthropic");
    expect(await offeredProviders("openai")).toEqual(["openai", "anthropic"]);
    expect(await offeredProviders("anthropic")).toEqual(["anthropic"]);
  });

  it("reads active declarations on each call and lets them override either flag value", async () => {
    build.vellith = block("openai");
    build.tavrin = block("anthropic", false);
    expect(await offeredProviders()).toEqual(["openai"]);
    active.mockImplementation((id) => {
      if (id === "openai") return block(id, false);
      if (id === "anthropic") return block(id);
    });
    expect(await offeredProviders()).toEqual(["anthropic"]);
  });

  it("requires default capability even for an active declaration", async () => {
    active.mockImplementation((id) => id === "openai" ? { ...block(id), defaultCapable: false } : undefined);
    expect(await offeredProviders()).toEqual([]);
  });

  it("omits a build declaration with wizard eligibility off", async () => {
    build.vellith = block("openai", false);
    expect(await offeredProviders()).toEqual([]);
  });

  it("rejects a malformed block", async () => {
    build.vellith = { ...block("openai"), models: null };
    expect(await offeredProviders()).toEqual([]);
  });

  it.each([
    ["serves another provider", "vellith", "llm-provider-adapter", "tavrin-provider"],
    ["has only registered its surface", "vellith", "llm-provider-surface", "openai"],
    ["comes from another package", "orlan", "llm-provider-adapter", "openai"],
  ])("does not offer the build block when the active connector had its declaration refused and %s", async (
    _case, packageName, capability, providerId,
  ) => {
    build.vellith = block("openai");
    registerCapabilityProvider(capability, { packageName, impl: { providerId } });
    expect(await offeredProviders()).toEqual([]);
    expect(await offeredProviders("openai")).toEqual(["openai"]);
    // No longer active: the build block speaks for it again.
    invalidateProvidersForPackage(packageName);
    expect(await offeredProviders()).toEqual(["openai"]);
  });

  it("rejects duplicate packages even when only one block parses", async () => {
    build.vellith = block("openai");
    build.tavrin = block("openai");
    expect(await offeredProviders()).toEqual([]);
    build.tavrin = { provider: "openai" };
    expect(await offeredProviders()).toEqual([]);
    active.mockImplementation((id) => (id === "openai" ? block(id) : undefined));
    expect(await offeredProviders()).toEqual([]);
  });

  it("ignores ids outside the provider list", async () => {
    build.vellith = { ...block("openai"), provider: "vellith-provider" };
    expect(await offeredProviders()).toEqual([]);
    expect(active).not.toHaveBeenCalledWith("vellith-provider");
  });
});

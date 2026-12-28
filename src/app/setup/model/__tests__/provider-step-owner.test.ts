// Main gives this result as well:
// red-first-pin: openai: the one owner is asked for the stored connection
// red-first-pin: anthropic: the one owner is asked for the stored connection
// The stored connection goes only to the package that owns the provider (cinatra#5115).
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import {
  LLM_PROVIDER_ABI_VERSION,
  clearActivatedLlmProviderDeclarationForPackage,
  recordActivatedLlmProviderDeclaration,
} from "@cinatra-ai/agents/llm-provider-policy";
import { LLM_PROVIDER_SURFACE_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";
import { __resetCapabilityRegistry, registerCapabilityProvider } from "@/lib/extension-capabilities-registry";
import { SetupAnthropicProviderStep, isAnthropicConnectionReady } from "../anthropic-provider-step";
import { SetupOpenAIProviderStep, isOpenAIConnectionReady } from "../openai-provider-step";

const stored = { apiKey: "a made-up key" };
const readStored = vi.fn(() => stored);
vi.mock("@/lib/openai-connection-store", () => ({ readOpenAIConnection: () => readStored() }));
vi.mock("@/lib/setup-readiness-saga", () => ({ isAnthropicUploadOptInStanding: () => true }));

const OWNER = "@example/first-model-connector";
const OTHER = "@example/second-model-connector";
const getConfiguredConnection = vi.fn(async (connection?: unknown) => connection ?? stored);
const isConnectionReady = vi.fn(() => true);

const registers = (packageName: string, providerId: string) =>
  registerCapabilityProvider(LLM_PROVIDER_SURFACE_CAPABILITY, {
    packageName,
    impl: { providerId, getConfiguredConnection, isConnectionReady },
  });

beforeEach(() => {
  __resetCapabilityRegistry();
  clearActivatedLlmProviderDeclarationForPackage(OWNER);
  vi.clearAllMocks();
});

const steps = [
  ["openai", isOpenAIConnectionReady, SetupOpenAIProviderStep],
  ["anthropic", isAnthropicConnectionReady, SetupAnthropicProviderStep],
] as const;

function declares(provider: "openai" | "anthropic") {
  recordActivatedLlmProviderDeclaration(OWNER, {
    abiVersion: LLM_PROVIDER_ABI_VERSION,
    provider,
    capabilities: { function_tools: true, media_input: false, native_mcp: { status: "unsupported" } },
    models: { default: "vellith-model", allowed: ["vellith-model"] },
    defaultCapable: true,
    wizardEligible: true,
  });
}

it.each(steps)("%s: a package that is not the owner never gets the stored connection", async (provider, ready, Step) => {
  declares(provider);
  registers(OTHER, provider);
  expect(await ready()).toBe(false);
  expect(renderToStaticMarkup(await Step({ keyReopened: false }))).toContain("connector unavailable");
  expect(readStored).not.toHaveBeenCalled();
  expect(getConfiguredConnection).not.toHaveBeenCalled();
  expect(isConnectionReady).not.toHaveBeenCalled();
});

it.each(steps)("%s: the one owner is asked for the stored connection", async (provider, ready, Step) => {
  declares(provider);
  registers(OWNER, provider);
  expect(await ready()).toBe(true);
  expect(renderToStaticMarkup(await Step({ keyReopened: false }))).not.toContain("connector unavailable");
  expect(getConfiguredConnection).toHaveBeenCalledTimes(2);
  if (provider === "openai") expect(getConfiguredConnection.mock.calls).toEqual([[stored], [stored]]);
});

import { LLM_PROVIDERS, type LlmProvider } from "@cinatra-ai/sdk-extensions/llm-provider-contract";
import {
  clearActivatedLlmProviderDeclarationForPackage,
  recordActivatedLlmProviderDeclaration,
} from "../src/activated-provider-declarations";

export function activateDefaults(providers: readonly LlmProvider[] = LLM_PROVIDERS) {
  for (const provider of providers) {
    recordActivatedLlmProviderDeclaration(`made-up-${provider}`, {
      abiVersion: 2,
      provider,
      capabilities: { function_tools: true, media_input: false, native_mcp: { status: "unsupported" } },
      models: { default: "made-up-model", allowed: ["made-up-model"] },
      defaultCapable: true,
      wizardEligible: false,
    });
  }
  return () => {
    for (const provider of providers) clearActivatedLlmProviderDeclarationForPackage(`made-up-${provider}`);
  };
}

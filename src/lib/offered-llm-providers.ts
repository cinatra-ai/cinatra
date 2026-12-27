import "server-only";

import {
  findActivatedLlmProviderDeclaration,
  LLM_PROVIDERS,
  type LlmProvider,
} from "@cinatra-ai/agents/llm-provider-policy";
import { parseLlmProvider } from "@cinatra-ai/sdk-extensions";
import { GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS } from "@/lib/generated/extensions.server";

function buildDeclaration(provider: LlmProvider) {
  // Count packages before parsing. A malformed duplicate still makes the choice ambiguous.
  const matches = Object.values(GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS).filter(
    (block) => typeof block === "object" && block !== null && "provider" in block && block.provider === provider,
  );
  if (matches.length !== 1) return undefined;
  const parsed = parseLlmProvider(matches[0]);
  return parsed.ok ? parsed.declaration : undefined;
}

export function wizardOfferedLlmProviders(): LlmProvider[] {
  return LLM_PROVIDERS.filter((provider) => {
    const declaration = findActivatedLlmProviderDeclaration(provider) ?? buildDeclaration(provider);
    return declaration?.wizardEligible && declaration.defaultCapable;
  });
}

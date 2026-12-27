import "server-only";

import {
  findActivatedLlmProviderDeclaration,
  type LlmProvider,
} from "@cinatra-ai/agents/llm-provider-policy";
import { parseLlmProvider } from "@cinatra-ai/sdk-extensions";
import { buildKnownWizardEligibleProviders } from "@cinatra-ai/sdk-extensions/llm-provider-contract";
import { GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS } from "@/lib/generated/extensions.server";

function declarationFor(provider: LlmProvider) {
  // Count packages before parsing. A malformed duplicate still makes the choice
  // ambiguous, also when one of the packages is active.
  const matches = Object.values(GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS).filter(
    (block) => typeof block === "object" && block !== null && "provider" in block && block.provider === provider,
  );
  if (matches.length > 1) return undefined;
  const active = findActivatedLlmProviderDeclaration(provider);
  if (active || matches.length === 0) return active;
  const parsed = parseLlmProvider(matches[0]);
  return parsed.ok ? parsed.declaration : undefined;
}

/**
 * The providers of the setup step. The step has a key field only for those the
 * SDK lists, so a declaration can take one of them away but adds none
 * (cinatra#5115). `committed` is the provider that was chosen for good: it
 * stays, whatever its connector declares now, because its key may have to be
 * verified again and the other cards are locked.
 */
export function wizardOfferedLlmProviders(committed: string | null = null): LlmProvider[] {
  return buildKnownWizardEligibleProviders().filter((provider) => {
    if (provider === committed) return true;
    const declaration = declarationFor(provider);
    return declaration?.wizardEligible && declaration.defaultCapable;
  });
}

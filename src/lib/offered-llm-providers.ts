import "server-only";

import {
  findActivatedLlmProviderDeclaration,
  type LlmProvider,
} from "@cinatra-ai/agents/llm-provider-policy";
import { parseLlmProvider } from "@cinatra-ai/sdk-extensions";
import {
  LLM_PROVIDER_ADAPTER_CAPABILITY,
  LLM_PROVIDER_SURFACE_CAPABILITY,
} from "@cinatra-ai/sdk-extensions/internal";
import { buildKnownWizardEligibleProviders } from "@cinatra-ai/sdk-extensions/llm-provider-contract";
import { resolveCapabilityProviders } from "@/lib/extension-capabilities-registry";
import { GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS } from "@/lib/generated/extensions.server";

/** Whether an active connector is this package or serves this provider. */
function hasActiveConnector(packageName: string, provider: LlmProvider): boolean {
  return [LLM_PROVIDER_ADAPTER_CAPABILITY, LLM_PROVIDER_SURFACE_CAPABILITY].some((capability) =>
    resolveCapabilityProviders(capability as string).some(
      (live) =>
        live.packageName === packageName ||
        (live.impl as { providerId?: unknown } | null | undefined)?.providerId === provider,
    ),
  );
}

function declarationFor(provider: LlmProvider) {
  // Count packages before parsing. A malformed duplicate still makes the choice
  // ambiguous, also when one of the packages is active.
  const matches = Object.entries(GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS).filter(
    ([, block]) => typeof block === "object" && block !== null && "provider" in block && block.provider === provider,
  );
  if (matches.length > 1) return undefined;
  const active = findActivatedLlmProviderDeclaration(provider);
  if (active || matches.length === 0) return active;
  // The build block speaks only for a connector that is not active. An active one
  // without a recorded declaration had it refused, and is not offered.
  const [packageName, block] = matches[0];
  if (hasActiveConnector(packageName, provider)) return undefined;
  const parsed = parseLlmProvider(block);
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

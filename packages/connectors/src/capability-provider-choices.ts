import "server-only";

import { CHOSEN_PROVIDER_CAPABILITIES } from "@cinatra-ai/sdk-extensions/internal";
import { resolveCapabilityProviders } from "@/lib/extension-capabilities-registry";
import { getCapabilityProviderChoice } from "@/lib/pm-work-store-selection";

export type CapabilityProviderChoice = {
  capability: string;
  /** The display name the capability's contract declares. */
  label: string;
  /** The stored choice (package name), or "" when none is stored. */
  stored: string;
  /** The registered providers, plus the stored one when it is gone. */
  options: { value: string; label: string }[];
};

/** Whether the host's chooser reads a stored provider choice for this capability. */
export function takesProviderChoice(capability: string): boolean {
  return CHOSEN_PROVIDER_CAPABILITIES.some((entry) => entry.capability === capability);
}

/** Whether a connector currently registers this capability under this package name. */
export function isRegisteredProvider(capability: string, packageName: string): boolean {
  return resolveCapabilityProviders(capability).some((p) => p.packageName === packageName);
}

/**
 * The capabilities an admin can choose a provider for (cinatra#5122): the
 * chooser (`src/lib/pm-work-store-selection.ts`) reads a stored choice for
 * them AND two or more installed connectors provide them. With one provider
 * there is nothing to choose: the chooser uses it whatever is stored.
 *
 * Other capabilities also have several providers, but all of them are used
 * together or the caller names one, so a stored choice would have no effect.
 */
export function listCapabilityProviderChoices(
  displayName: (packageName: string) => string,
): CapabilityProviderChoice[] {
  const choices: CapabilityProviderChoice[] = [];
  for (const { capability, label } of CHOSEN_PROVIDER_CAPABILITIES) {
    const packageNames = resolveCapabilityProviders(capability).map((p) => p.packageName);
    if (packageNames.length < 2) continue;
    const options = packageNames
      .map((packageName) => ({ value: packageName, label: displayName(packageName) }))
      .sort((a, b) => a.label.localeCompare(b.label));
    const stored = getCapabilityProviderChoice(capability) ?? "";
    if (stored && !packageNames.includes(stored)) {
      options.push({ value: stored, label: `${displayName(stored)} (not installed)` });
    }
    choices.push({ capability, label, stored, options });
  }
  return choices;
}

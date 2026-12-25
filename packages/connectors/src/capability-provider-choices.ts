import "server-only";

import { CHOSEN_PROVIDER_CAPABILITIES } from "@cinatra-ai/sdk-extensions/internal";
import {
  getCapabilityProviderChoice,
  listCapabilityProviderStates,
} from "@/lib/pm-work-store-selection";

export type CapabilityProviderChoice = {
  capability: string;
  /** The display name the capability's contract declares. */
  label: string;
  /** What the chooser uses without a stored choice. */
  automatic: string;
  /** The stored choice (package name), or "" when none is stored. */
  stored: string;
  /** The usable providers, plus the stored one when it is gone or not usable. */
  options: { value: string; label: string }[];
  /** Set when fewer than two installed connectors offer the capability: it is
   *  listed only for its stored choice. */
  fewerThanTwo?: boolean;
};

/** Whether the host's chooser reads a stored provider choice for this capability. */
export function takesProviderChoice(capability: string): boolean {
  return CHOSEN_PROVIDER_CAPABILITIES.some((entry) => entry.capability === capability);
}

/**
 * The capabilities an admin can choose a provider for (cinatra#5122): the
 * chooser (`src/lib/pm-work-store-selection.ts`) reads a stored choice for
 * them AND it could use two or more installed connectors, OR a choice is
 * stored. A stored choice is listed whatever the registry says, also when its
 * connector is not usable or not installed: an admin must see it and be able to
 * clear it, or it takes effect again when that connector returns. Without a
 * stored choice and with one usable connector there is nothing to choose.
 *
 * Other capabilities also have several providers, but all of them are used
 * together or the caller names one, so a stored choice would have no effect.
 */
export function listCapabilityProviderChoices(
  displayName: (packageName: string) => string,
): CapabilityProviderChoice[] {
  const choices: CapabilityProviderChoice[] = [];
  for (const { capability, label } of CHOSEN_PROVIDER_CAPABILITIES) {
    const providers = listCapabilityProviderStates(capability);
    const usable = providers.filter((p) => p.usable).map((p) => p.packageName);
    const stored = getCapabilityProviderChoice(capability) ?? "";
    if (!stored && usable.length < 2) continue;

    const options = usable
      .map((packageName) => ({ value: packageName, label: displayName(packageName) }))
      .sort((a, b) => a.label.localeCompare(b.label));
    const automatic =
      usable.length > 1
        ? "Automatic uses none while more than one can be used."
        : usable.length === 1
          ? `Automatic uses ${options[0]!.label}, the only one that can be used.`
          : "None of the installed connectors can be used.";
    if (stored && !usable.includes(stored)) {
      const reason = providers.some((p) => p.packageName === stored)
        ? "not usable"
        : "not installed";
      options.push({ value: stored, label: `${displayName(stored)} (${reason})` });
    }
    const fewerThanTwo = providers.length < 2 ? { fewerThanTwo: true } : {};
    choices.push({ capability, label, automatic, stored, options, ...fewerThanTwo });
  }
  return choices;
}

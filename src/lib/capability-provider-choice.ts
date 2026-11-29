import "server-only";

// Provider CHOICE for single-provider capability families (cinatra#4850):
// which registered provider serves a capability such as `blog-system` or
// `social-media-system` when more than one extension registers one.
//
// The rule is the one the PM work-store family uses
// (`selectPmWorkStoreProvider`, reused here) and the email purpose routing
// follows: a CONFIGURED choice wins; with exactly one eligible provider that
// one is used (so an install with one provider behaves as before); with
// several and no choice the call is REFUSED with a reason that names them —
// never a silent first-registered pick. A configured choice that is not
// registered is refused too; it never falls back to another provider.
//
// Providers are identified by the `packageName` they registered under (the
// capability registry's key), so the choice works for a provider of any name;
// core names no provider.
//
// The choice is instance-level and lives in the same connector-config store as
// the email purpose routing (`email_routing`), under one key that maps a
// capability id to the chosen package name.

import { readConnectorConfigFromDatabase, writeConnectorConfigToDatabase } from "@/lib/database";
import { resolveCapabilityProviders } from "@/lib/extension-capabilities-registry";
import { selectPmWorkStoreProvider } from "@/lib/pm-work-store-selection";

const CAPABILITY_PROVIDER_CHOICE_KEY = "capability_provider_choice";
type CapabilityProviderChoices = Record<string, string>;

function readChoices(): CapabilityProviderChoices {
  return readConnectorConfigFromDatabase<CapabilityProviderChoices>(
    CAPABILITY_PROVIDER_CHOICE_KEY,
    {},
  );
}

/** The configured provider (package name) for a capability, or null. */
export function getCapabilityProviderChoice(capability: string): string | null {
  const chosen = readChoices()[capability];
  return typeof chosen === "string" && chosen.trim().length > 0 ? chosen.trim() : null;
}

/** Set (or clear, with null/blank) the configured provider for a capability. */
export function setCapabilityProviderChoice(capability: string, packageName: string | null): void {
  const next: CapabilityProviderChoices = { ...readChoices() };
  const value = packageName?.trim();
  if (value) {
    next[capability] = value;
  } else {
    delete next[capability];
  }
  writeConnectorConfigToDatabase(CAPABILITY_PROVIDER_CHOICE_KEY, next);
}

/**
 * Choose the provider impl for a capability. Returns null only when no
 * eligible provider is registered (the caller's degraded path). Throws a
 * refusal that names the providers when the choice is ambiguous or the
 * configured provider is not registered.
 */
export function chooseCapabilityProvider<T>(
  capability: string,
  isEligible: (impl: unknown) => impl is T,
  familyLabel: string,
): T | null {
  const eligible = new Map<string, T>();
  for (const provider of resolveCapabilityProviders(capability)) {
    if (isEligible(provider.impl)) eligible.set(provider.packageName, provider.impl);
  }
  if (eligible.size === 0) return null;

  const configured = getCapabilityProviderChoice(capability);
  const selection = selectPmWorkStoreProvider({
    configuredProviderId: configured,
    connectedProviderIds: [...eligible.keys()],
  });
  if (selection.kind === "selected") {
    return eligible.get(selection.providerId) ?? null;
  }

  const registered = selection.connectedProviderIds.join(", ");
  if (selection.reason === "configured_not_connected") {
    throw new Error(
      `${familyLabel}: the chosen provider "${configured}" for capability "${capability}" ` +
        `is not registered (registered: ${registered}). Choose one of the registered providers.`,
    );
  }
  throw new Error(
    `${familyLabel}: several providers are registered for capability "${capability}" ` +
      `(${registered}) and none is chosen. Choose one provider for this capability.`,
  );
}

import "server-only";

import {
  deleteConnectorConfig,
  readConnectorConfigFromDatabase,
  writeConnectorConfigToDatabase,
} from "@/lib/database";
import { resolveCapabilityProviders } from "@/lib/extension-capabilities-registry";
import type { HostChosenCapabilityProvider } from "@cinatra-ai/sdk-extensions";

// Provider CHOICE for single-provider capability families (cinatra#4850):
// which registered provider serves a capability such as `blog-system` or
// `social-media-system` when more than one extension registers one.
//
// The rule: by assignment, else the only eligible provider.
//   - a CONFIGURED choice that names a registered, eligible provider wins;
//   - otherwise the only registered eligible provider is used;
//   - with several registered and no valid choice the result is null, as
//     when none is registered. No provider wins by registration order.
// So no lookup throws for a new reason, and an install with one provider
// behaves as before.
//
// Providers are named by the `packageName` they registered under (the
// capability registry's key), so the choice works for a provider of any name;
// core names no provider.
//
// The choice is instance-level and lives in the same connector-config store as
// the email purpose routing (`email_routing`), under ONE KEY PER CAPABILITY
// (`capability_provider_choice:<capability id>`) holding the chosen package
// name, so a write from a stale cached snapshot never touches another
// capability's choice. The read is synchronous and goes through the store's
// own per-process cache (10 s TTL): the process that writes sees the new
// choice at once; another process (for example a job worker) can see the old
// one for up to 10 s.
//
// This lives in this module (not a sibling file) so the locked route graphs do
// not grow by a module.

const CAPABILITY_PROVIDER_CHOICE_KEY_PREFIX = "capability_provider_choice:";

function choiceKey(capability: string): string {
  return `${CAPABILITY_PROVIDER_CHOICE_KEY_PREFIX}${capability}`;
}

/** The configured provider (package name) for a capability, or null. */
export function getCapabilityProviderChoice(capability: string): string | null {
  const chosen = readConnectorConfigFromDatabase<unknown>(choiceKey(capability), null);
  return typeof chosen === "string" && chosen.trim().length > 0 ? chosen.trim() : null;
}

/** Set (or clear, with null/blank) the configured provider for a capability. */
export function setCapabilityProviderChoice(capability: string, packageName: string | null): void {
  const value = packageName?.trim();
  if (value) {
    writeConnectorConfigToDatabase(choiceKey(capability), value);
  } else {
    deleteConnectorConfig(choiceKey(capability));
  }
}

/**
 * Choose the provider impl for a capability (cinatra#4850, the owner's rule,
 * the same as the platform mail chooser): the configured choice when it names
 * a registered eligible provider, else the only registered eligible provider,
 * else null. Several eligible providers and no valid choice is null, the same
 * result as no provider at all: the first registered provider never wins by
 * order. Never throws for a missing, stale or unreadable choice (a stale or
 * unreadable choice counts as no choice).
 */
export function chooseCapabilityProvider<T>(
  capability: string,
  isEligible: (impl: unknown) => impl is T,
): T | null {
  const choice = decideCapabilityProvider(capability, isEligible);
  return choice.kind === "chosen" ? choice.impl : null;
}

/**
 * The chooser's answer for a capability as a provider id (the registered
 * package name), for the extension port `ctx.capabilities.resolveChosenProvider`
 * (cinatra#5120). The SAME rule as `chooseCapabilityProvider`; every registered
 * provider is eligible here, because the asking extension checks the shape of
 * the impl it then resolves. Answers only the id or why there is none, never
 * the impl, the configured value or the other providers. Never throws for a
 * missing, stale or unreadable choice.
 */
export function chosenCapabilityProviderId(capability: string): HostChosenCapabilityProvider {
  const choice = decideCapabilityProvider(capability, isAnyImpl);
  return choice.kind === "chosen" ? { kind: "chosen", providerId: choice.providerId } : choice;
}

function isAnyImpl(impl: unknown): impl is unknown {
  void impl;
  return true;
}

type CapabilityProviderDecision<T> =
  | { kind: "chosen"; providerId: string; impl: T }
  | { kind: "none" }
  | { kind: "ambiguous" };

// The one rule behind both readers above: the configured choice when it names
// a registered eligible provider, else the only registered eligible provider;
// several eligible providers and no valid choice is "ambiguous", none is "none".
function decideCapabilityProvider<T>(
  capability: string,
  isEligible: (impl: unknown) => impl is T,
): CapabilityProviderDecision<T> {
  const eligible = new Map<string, T>();
  for (const provider of resolveCapabilityProviders(capability)) {
    if (isEligible(provider.impl) && !eligible.has(provider.packageName)) {
      eligible.set(provider.packageName, provider.impl);
    }
  }
  if (eligible.size === 0) return { kind: "none" };
  if (eligible.size === 1) {
    const [providerId, impl] = eligible.entries().next().value as [string, T];
    return { kind: "chosen", providerId, impl };
  }

  let configured: string | null = null;
  try {
    configured = getCapabilityProviderChoice(capability);
  } catch {
    configured = null;
  }
  if (configured !== null && eligible.has(configured)) {
    return { kind: "chosen", providerId: configured, impl: eligible.get(configured) as T };
  }
  return { kind: "ambiguous" };
}

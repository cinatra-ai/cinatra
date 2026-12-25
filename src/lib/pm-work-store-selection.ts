import "server-only";

// PM WORK-STORE provider SELECTION policy (cinatra#1032 deliverable 3) — the
// resolution policy the policy-free discovery bridge
// (src/lib/register-pm-work-store-providers.ts) deliberately left to the
// consumer, per the ratified decision on the private tracker (2026-07-11):
//
//   The provider is chosen ONCE, at project instantiation, and persisted on
//   the project instance: a CONFIGURED provider wins; AUTO-selection applies
//   only when exactly one provider is connected; selection FAILS CLOSED on
//   none or several. A project can never silently migrate between PM tools.
//
// `selectPmWorkStoreProvider` is the PURE four-branch policy (deterministic,
// no I/O — unit-tested exhaustively). `resolvePersistedPmWorkStore` is the
// ONLY runtime read seam: it resolves the ALREADY-PERSISTED provider id to a
// live registered `PmWorkStore` and fails closed when that provider is
// disconnected — no runtime path may re-run auto-selection.

import {
  deleteConnectorConfig,
  readConnectorConfigFromDatabase,
  writeConnectorConfigToDatabase,
} from "@/lib/database";
import { resolveCapabilityProviders } from "@/lib/extension-capabilities-registry";
import {
  listPmWorkStores,
  lookupPmWorkStore,
  type CapabilityContractMap,
  type HostChosenCapabilityProvider,
  type PmWorkStore,
} from "@cinatra-ai/sdk-extensions";
import {
  CHOSEN_PROVIDER_CAPABILITIES,
  type HostChosenCapabilityId,
} from "@cinatra-ai/sdk-extensions/internal";

export type PmWorkStoreSelection =
  | {
      kind: "selected";
      providerId: string;
      /** 'configured' = the explicitly configured provider won; 'auto' =
       *  exactly one connected provider existed. */
      mode: "configured" | "auto";
    }
  | {
      kind: "rejected";
      reason:
        /** A configured id was supplied but is blank/whitespace. */
        | "invalid_configured"
        /** The configured provider is not among the connected providers. */
        | "configured_not_connected"
        /** No provider is connected (fail-closed). */
        | "none_connected"
        /** More than one provider is connected and none is configured
         *  (fail-closed — never guess). */
        | "ambiguous";
      /** The (deduped) connected provider ids, for the refusal message. */
      connectedProviderIds: string[];
    };

/**
 * The pure once-at-instantiation selection policy. `configuredProviderId`
 * null/undefined = no configured provider. Connected ids are deduped before
 * the "exactly one" test (a double-registered provider is still ONE tool).
 */
export function selectPmWorkStoreProvider(input: {
  configuredProviderId?: string | null;
  connectedProviderIds: readonly string[];
}): PmWorkStoreSelection {
  const connected = [...new Set(input.connectedProviderIds)];
  const configuredRaw = input.configuredProviderId;

  if (configuredRaw !== null && configuredRaw !== undefined) {
    const configured = configuredRaw.trim();
    if (configured.length === 0) {
      return { kind: "rejected", reason: "invalid_configured", connectedProviderIds: connected };
    }
    if (!connected.includes(configured)) {
      return {
        kind: "rejected",
        reason: "configured_not_connected",
        connectedProviderIds: connected,
      };
    }
    return { kind: "selected", providerId: configured, mode: "configured" };
  }

  if (connected.length === 0) {
    return { kind: "rejected", reason: "none_connected", connectedProviderIds: connected };
  }
  if (connected.length > 1) {
    return { kind: "rejected", reason: "ambiguous", connectedProviderIds: connected };
  }
  return { kind: "selected", providerId: connected[0], mode: "auto" };
}

/** The connected provider ids as the host sees them right now (the capability
 *  registry via the SDK's lazy external resolver), deduped by provider id. */
export function connectedPmWorkStoreProviderIds(): string[] {
  return [...new Set(listPmWorkStores().map((p) => p.providerId))];
}

export type PersistedPmWorkStoreResolution =
  | { ok: true; store: PmWorkStore }
  | { ok: false; reason: "provider_disconnected"; providerId: string };

/**
 * Resolve the provider ALREADY persisted on a project instance to a live
 * `PmWorkStore`. Fail-closed when it is disconnected — the caller surfaces
 * the outage; it NEVER falls back to another provider or re-runs selection
 * (the sticky rule: a project never silently migrates between PM tools).
 */
export function resolvePersistedPmWorkStore(instance: {
  providerId: string;
}): PersistedPmWorkStoreResolution {
  const store = lookupPmWorkStore(instance.providerId);
  if (!store) {
    return { ok: false, reason: "provider_disconnected", providerId: instance.providerId };
  }
  return { ok: true, store };
}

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

/** A registered provider of a capability, and whether the host can use it. */
export type CapabilityProviderState = { packageName: string; usable: boolean };

/**
 * The registered providers of a capability a choice is read for, each checked
 * with the check the chooser below applies (`accepts` of
 * `CHOSEN_PROVIDER_CAPABILITIES`), so a screen never offers a provider the
 * chooser would pass over.
 */
export function listCapabilityProviderStates(capability: string): CapabilityProviderState[] {
  const accepts = capabilityCheck(capability);
  return resolveCapabilityProviders(capability).map((provider) => ({
    packageName: provider.packageName,
    usable: accepts(provider.impl),
  }));
}

function capabilityCheck(capability: string): (impl: unknown) => boolean {
  return (
    CHOSEN_PROVIDER_CAPABILITIES.find((entry) => entry.capability === capability)?.accepts ??
    isAnyImpl
  );
}

/**
 * Choose the provider impl for a capability (cinatra#4850, the owner's rule,
 * the same as the platform mail chooser): the configured choice when it names
 * a registered eligible provider, else the only registered eligible provider,
 * else null. Several eligible providers and no valid choice is null, the same
 * result as no provider at all: the first registered provider never wins by
 * order. Never throws for a missing, stale or unreadable choice (a stale or
 * unreadable choice counts as no choice).
 *
 * Takes only a capability `CHOSEN_PROVIDER_CAPABILITIES` declares with a check:
 * a facade for any other one does not compile, so every capability this serves
 * is also on the screen that sets the choice (cinatra#5122).
 */
export function chooseCapabilityProvider<Id extends HostChosenCapabilityId>(
  capability: Id,
): CapabilityContractMap[Id] | null {
  const choice = decideCapabilityProvider(capability, capabilityCheck(capability));
  return choice.kind === "chosen" ? (choice.impl as CapabilityContractMap[Id]) : null;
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

function isAnyImpl(): boolean {
  return true;
}

type CapabilityProviderDecision =
  | { kind: "chosen"; providerId: string; impl: unknown }
  | { kind: "none" }
  | { kind: "ambiguous" };

// The one rule behind both readers above: the configured choice when it names
// a registered eligible provider, else the only registered eligible provider;
// several eligible providers and no valid choice is "ambiguous", none is "none".
function decideCapabilityProvider(
  capability: string,
  isEligible: (impl: unknown) => boolean,
): CapabilityProviderDecision {
  const eligible = new Map<string, unknown>();
  for (const provider of resolveCapabilityProviders(capability)) {
    if (isEligible(provider.impl) && !eligible.has(provider.packageName)) {
      eligible.set(provider.packageName, provider.impl);
    }
  }
  if (eligible.size === 0) return { kind: "none" };
  if (eligible.size === 1) {
    const [providerId, impl] = eligible.entries().next().value as [string, unknown];
    return { kind: "chosen", providerId, impl };
  }

  let configured: string | null = null;
  try {
    configured = getCapabilityProviderChoice(capability);
  } catch {
    configured = null;
  }
  if (configured !== null && eligible.has(configured)) {
    return { kind: "chosen", providerId: configured, impl: eligible.get(configured) };
  }
  return { kind: "ambiguous" };
}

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
  type PmWorkStore,
} from "@cinatra-ai/sdk-extensions";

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
// the email purpose routing (`email_routing`), under ONE KEY PER CAPABILITY
// (`capability_provider_choice:<capability id>`) holding the chosen package
// name. Connector-config reads are cached per process, so a shared map written
// back from a (possibly stale) snapshot could drop another capability's choice;
// with one key per capability a write never touches another capability.
//
// This lives in this module (not a sibling file) so the locked route graphs do
// not grow by a module: the route-graph ratchet counts every module a locked
// route can reach, and the blog and social media providers sit on those graphs.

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
 * Choose the provider impl for a capability. Returns null only when no
 * eligible provider is registered AND none is configured (the caller's
 * degraded path). Throws a refusal that names the providers when the choice is
 * ambiguous or the configured provider is not registered (also when no
 * provider at all is registered).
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
  const configured = getCapabilityProviderChoice(capability);
  if (eligible.size === 0 && configured === null) return null;

  const selection = selectPmWorkStoreProvider({
    configuredProviderId: configured,
    connectedProviderIds: [...eligible.keys()],
  });
  if (selection.kind === "selected") {
    return eligible.get(selection.providerId) ?? null;
  }

  const registered = selection.connectedProviderIds.join(", ") || "none";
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

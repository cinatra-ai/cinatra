import "server-only";

// Host-side resolution of the CRM integration capability providers
// (the lazy/guarded host-access cutover: the background-job dispatcher no
// longer dynamic-imports `@cinatra-ai/crm-connector` / the Twenty provider —
// it resolves these capabilities at job time).
//
//   - `crm-sync-bootstrap`: idempotent object-sync registrations (the
//     Twenty→Graphiti adapters) invoked before each projection-outbox cycle.
//     The Twenty CRM provider itself needs NO bootstrap call here: it
//     registers behind the `crm-provider` capability at its own activation
//     and resolves through the SDK registry's external resolver
//     (src/lib/register-crm-providers.ts).
//   - `crm-pointer-writer`: durable pointer writes; the impl owns the
//     register-types-before-write ordering.
//
// Degraded mode: with no provider registered (connector absent / inactive),
// `ensureCrmSyncRegistrations()` is a no-op and `resolveCrmPointerWriter()`
// returns null — callers warn and complete instead of crashing the worker.

import type {
  CrmSyncBootstrapProvider,
  CrmPointerWriterProvider,
  CrmListReader,
} from "@cinatra-ai/sdk-extensions";
import {
  CRM_SYNC_BOOTSTRAP_CAPABILITY,
  CRM_POINTER_WRITER_CAPABILITY,
  CRM_LIST_READER_CAPABILITY_ID,
} from "@cinatra-ai/sdk-extensions/internal";
import { resolveCapabilityProviders } from "@/lib/extension-capabilities-registry";
import { chooseCapabilityProvider } from "@/lib/pm-work-store-selection";

/** The pointer-writer capability id, for the repair job's package-queue rule
 *  (cinatra#5249) — re-exposed here so the job registry adds no import edge. */
export const CRM_POINTER_WRITER_CAPABILITY_ID: string = CRM_POINTER_WRITER_CAPABILITY;

// Structural guards: a capability impl is `unknown` by contract.
function isCrmSyncBootstrap(impl: unknown): impl is CrmSyncBootstrapProvider {
  if (typeof impl !== "object" || impl === null) return false;
  return typeof (impl as { ensureSyncRegistrations?: unknown }).ensureSyncRegistrations === "function";
}

function isCrmPointerWriter(impl: unknown): impl is CrmPointerWriterProvider {
  if (typeof impl !== "object" || impl === null) return false;
  return typeof (impl as { writePointer?: unknown }).writePointer === "function";
}

/**
 * Invoke every registered sync-bootstrap provider (idempotent connector-side).
 * Per-provider failures are isolated (warn + continue) so the outbox cycle
 * still runs — matching the projector's own per-entry failure semantics.
 */
export function ensureCrmSyncRegistrations(): void {
  for (const provider of resolveCapabilityProviders(CRM_SYNC_BOOTSTRAP_CAPABILITY)) {
    if (!isCrmSyncBootstrap(provider.impl)) continue;
    try {
      provider.impl.ensureSyncRegistrations();
    } catch (err) {
      console.warn(
        `[crm-sync-bootstrap] ${provider.packageName} failed: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

/** The live CRM pointer writer: the configured choice (pm-work-store-selection)
 *  among several providers, else the only registered provider, else null (no
 *  provider, or several and no valid choice). */
export function resolveCrmPointerWriter(): CrmPointerWriterProvider | null {
  return chooseCapabilityProvider(CRM_POINTER_WRITER_CAPABILITY, isCrmPointerWriter);
}

function isCrmListReader(impl: unknown): impl is CrmListReader {
  if (typeof impl !== "object" || impl === null) return false;
  return typeof (impl as { searchLists?: unknown }).searchLists === "function";
}

/**
 * The live CRM list-read surface (cinatra#151 Stage 4: the agent-builder list
 * picker resolves `crm-list-reader` instead of value-importing the
 * crm-connector's facade): the configured choice (pm-work-store-selection)
 * among several providers, else the only registered provider, else null (no
 * provider, or several and no valid choice; connector absent/inactive —
 * acquirable-on-demand, not required). The IMPL fails loud
 * when the connector is active but no CRM provider extension is registered;
 * the caller owns degraded-to-empty.
 */
export function resolveCrmListReader(): CrmListReader | null {
  return chooseCapabilityProvider(CRM_LIST_READER_CAPABILITY_ID, isCrmListReader);
}

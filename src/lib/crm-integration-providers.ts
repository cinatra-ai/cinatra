import "server-only";

// Host-side resolution of the CRM integration capability providers
// (the lazy/guarded host-access cutover: the background-job dispatcher names
// no connector package — it resolves these capabilities at job time).
//
//   - `crm-pointer-writer`: durable pointer writes; the impl owns the
//     register-types-before-write ordering.
//
// Degraded mode: with no provider registered (connector absent / inactive),
// `resolveCrmPointerWriter()` returns null — callers warn and complete instead
// of crashing the worker.

import type { CrmPointerWriterProvider } from "@cinatra-ai/sdk-extensions";
import { CRM_POINTER_WRITER_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";
import { chooseCapabilityProvider } from "@/lib/pm-work-store-selection";

// Structural guards: a capability impl is `unknown` by contract.
function isCrmPointerWriter(impl: unknown): impl is CrmPointerWriterProvider {
  if (typeof impl !== "object" || impl === null) return false;
  return typeof (impl as { writePointer?: unknown }).writePointer === "function";
}

/** The live CRM pointer writer: the configured choice (pm-work-store-selection)
 *  among several providers, else the only registered provider, else null (no
 *  provider, or several and no valid choice). */
export function resolveCrmPointerWriter(): CrmPointerWriterProvider | null {
  return chooseCapabilityProvider(CRM_POINTER_WRITER_CAPABILITY, isCrmPointerWriter);
}

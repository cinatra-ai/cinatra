import "server-only";

// Host-side resolution of the `email-system` capability (the lazy/guarded
// host-access cutover): the email-connector registers its provider-neutral
// send facade (routing chain + dev-mode recipient override live
// connector-side) as a capability provider from `register(ctx)`; the host's
// trigger email-send path resolves it HERE at call time — never by
// dynamic-importing the package.
//
// DISTINCT from `src/lib/email-system.ts` (the host's per-user active-
// connector router): this surface preserves the exact semantics of the
// connector facade the trigger path previously imported.
//
// Degraded mode: provider absent → null; the trigger send fails with a
// descriptive error (same failure class as "No connected email connector").
// With several providers registered the configured choice
// (pm-work-store-selection) wins; with several and no valid choice the lookup is
// null as well — no provider wins by registration order.

import type { EmailSystemProvider } from "@cinatra-ai/sdk-extensions";
import { EMAIL_SYSTEM_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";
import { chooseCapabilityProvider } from "@/lib/pm-work-store-selection";

// Structural guard: a capability impl is `unknown` by contract.
function isEmailSystemProvider(impl: unknown): impl is EmailSystemProvider {
  if (typeof impl !== "object" || impl === null) return false;
  return typeof (impl as { sendEmail?: unknown }).sendEmail === "function";
}

/** The live email send facade: the configured choice (pm-work-store-selection)
 *  among several providers, else the only registered provider, else null (no
 *  provider, or several and no valid choice). */
export function resolveEmailSystemFacade(): EmailSystemProvider | null {
  return chooseCapabilityProvider(EMAIL_SYSTEM_CAPABILITY, isEmailSystemProvider);
}

/** Fail-loud resolution for sends that cannot proceed without the facade. */
export function requireEmailSystemFacade(): EmailSystemProvider {
  const provider = resolveEmailSystemFacade();
  if (!provider) {
    throw new Error(
      "Email system unavailable — no email connector extension is installed/active, or several are " +
        "and none is chosen. Install/activate one (or choose one) to send trigger emails.",
    );
  }
  return provider;
}

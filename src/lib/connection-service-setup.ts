import "server-only";

// Host-side resolution of the connection-service setup step (cinatra#5329 S2,
// cinatra#5500). The connection provider registers its provider under the
// `connection-service-setup` capability from its own `register(ctx)`; the setup
// secrets page reads it HERE at call time and draws the fields it describes.
// Core names no provider.
//
// The capability is reserved for first-party providers
// (`RESERVED_SYSTEM_CAPABILITIES` in `@/lib/extension-host-context`): a
// third-party extension can neither register it nor resolve it through
// `ctx.capabilities`. Host-internal resolution below does not pass that port.

import type { ConnectionServiceSetupProvider } from "@cinatra-ai/sdk-extensions";
import { CONNECTION_SERVICE_SETUP_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";
import { resolveCapabilityProviders } from "@/lib/extension-capabilities-registry";

export type ConnectionServiceSetup = Awaited<ReturnType<ConnectionServiceSetupProvider["describe"]>>;
export type ConnectionServiceSetupField = ConnectionServiceSetup["fields"][number];

// Structural guard: a capability impl is `unknown` by contract — trust it only
// when both members are functions.
function isConnectionServiceSetupProvider(impl: unknown): impl is ConnectionServiceSetupProvider {
  if (typeof impl !== "object" || impl === null) return false;
  const candidate = impl as Partial<ConnectionServiceSetupProvider>;
  return typeof candidate.describe === "function" && typeof candidate.save === "function";
}

/** The registered connection-service setup provider, or null when none is registered. */
export function getConnectionServiceSetupProvider(): ConnectionServiceSetupProvider | null {
  const provider = resolveCapabilityProviders(CONNECTION_SERVICE_SETUP_CAPABILITY)[0];
  if (!provider || !isConnectionServiceSetupProvider(provider.impl)) return null;
  return provider.impl;
}

import { LLM_PROVIDER_SURFACE_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";
import { connectorPackageForKey } from "@/lib/connection-identity-seam";
import { resolveCapabilityProviders } from "@/lib/extension-capabilities-registry";

export async function offersProvider(connectorKey: string) {
  try {
    const owner = await connectorPackageForKey(connectorKey);
    return resolveCapabilityProviders(LLM_PROVIDER_SURFACE_CAPABILITY)
      .some((entry) => entry.packageName === owner);
  } catch {
    // Ownership could not be checked.
    return true;
  }
}

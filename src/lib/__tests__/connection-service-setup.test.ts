// cinatra#5500 — the host reads the connection-service setup provider (SDK S2)
// by its capability id, and trusts an impl only when it has both members.
import { describe, it, expect, afterEach } from "vitest";
import {
  __resetCapabilityRegistry,
  registerCapabilityProvider,
} from "@/lib/extension-capabilities-registry";
// red-first-expect: Cannot find package '@/lib/connection-service-setup'

// Imported in each test, so the file loads before the module exists.
async function getConnectionServiceSetupProvider() {
  const reader = await import("@/lib/connection-service-setup");
  return reader.getConnectionServiceSetupProvider();
}

const PROVIDER_PACKAGE = "@cinatra-ai/some-connection-provider";

afterEach(() => {
  __resetCapabilityRegistry();
});

describe("getConnectionServiceSetupProvider", () => {
  it("returns the provider registered under connection-service-setup", async () => {
    const impl = {
      describe: async () => ({ connected: false, description: "d", fields: [] }),
      save: async () => {},
    };
    registerCapabilityProvider("connection-service-setup", { packageName: PROVIDER_PACKAGE, impl });
    expect(await getConnectionServiceSetupProvider()).toBe(impl);
  });

  it("returns null when no provider is registered", async () => {
    expect(await getConnectionServiceSetupProvider()).toBeNull();
  });

  it("returns null when the registered impl lacks describe or save", async () => {
    registerCapabilityProvider("connection-service-setup", {
      packageName: PROVIDER_PACKAGE,
      impl: { describe: async () => ({ connected: false, description: "d", fields: [] }) },
    });
    expect(await getConnectionServiceSetupProvider()).toBeNull();
  });
});

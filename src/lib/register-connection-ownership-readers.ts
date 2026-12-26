import "server-only";

// Installs the two install-record readings the ownership decision of every road
// that changes a connection takes (cinatra#5317; the decision is
// `requireConnectionKeyOwner` in src/lib/extension-capabilities-registry.ts).
// Loaded at boot by src/instrumentation.node.ts and by each module that changes a
// connection, so the readers are in place wherever a change can start. The stores
// are reached only when a connection is changed, never when this module loads.

import { setConnectionOwnershipReaders } from "@/lib/extension-capabilities-registry";

setConnectionOwnershipReaders({
  listConnectorRecords: async () => {
    const { listInstalledExtensions } = await import("@cinatra-ai/extensions/canonical-store");
    return listInstalledExtensions({ kind: "connector" });
  },
  readConnectionIdentity: async (connectorKey, connectionId) => {
    const { readNangoConnectionByNaturalKey } = await import("@cinatra-ai/extensions/connection-identity-store");
    return readNangoConnectionByNaturalKey(connectorKey, connectionId);
  },
});

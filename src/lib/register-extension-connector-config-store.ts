import "server-only";

// Wire the host storage behind the SDK's generic connector-config accessor.
//
// Extension server actions call getExtensionConnectorConfig / setExtensionConnectorConfig
// from `@cinatra-ai/sdk-extensions` (a leaf contract) instead of importing
// `@/lib/database` directly — which would re-anchor the package to the host `src/`
// tree and break standalone extraction. This module supplies the ONE host
// implementation (the legacy global connector-config KV), bound ONCE — no
// per-connector host binding (mirrors register-extension-action-guard).
//
// Auto-registers on import; `src/instrumentation.node.ts` imports it at boot.

import { setExtensionConnectorConfigStore } from "@cinatra-ai/sdk-extensions";
import {
  readConnectorConfigFromDatabase,
  writeConnectorConfigToDatabase,
  deleteConnectorConfig,
} from "@/lib/database";

// The database module builds the key of the row from this id and looks its secret fields up by it.
function settingsId(key: unknown): string {
  if (typeof key !== "string") throw new Error("The settings of an extension take a string as their id.");
  return key;
}

setExtensionConnectorConfigStore({
  get<T>(_packageId: string, key: string, fallback: T): T {
    return readConnectorConfigFromDatabase<T>(settingsId(key), fallback);
  },
  set(_packageId: string, key: string, value: unknown): void {
    writeConnectorConfigToDatabase(settingsId(key), value);
  },
  delete(_packageId: string, key: string): void {
    deleteConnectorConfig(settingsId(key));
  },
});

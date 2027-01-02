// -----------------------------------------------------------------------------
// LEG 2 — the CONNECTOR-SERVICE SECRET, without a browser.
//
// The connector keeps the key and the address in ONE instance-global
// connector-config row, through an injected config store whose `write` member IS
// the host's `writeConnectorConfigToDatabase` (bound in
// `registerHostConnectorServices`). This module writes that row in-process, so
// the at-rest codec, the row shape and the preserve-on-blank merge are those of
// the Secrets screen, with no redirect and no bound extension required.
//
// IT DOES NOT ASK THE SERVICE. The screen's save (the connector's
// `saveNangoSettings`) stores new values only after the service accepted them,
// and refuses a new address that comes without its key. This write does neither:
// at a fresh installation the service may not run yet, and what the caller hands
// in is stored as it is. A wrong key or address shows at the first use.
//
// SEALING IS NOT REPEATED HERE. `secretKey` is a designated secret field, so
// `writeConnectorConfigToDatabase` seals it through `sealSecretFields`
// (AES-256-GCM under a field-scoped AAD) before anything is persisted. This
// module never encrypts, never decrypts, and never logs the value.
// -----------------------------------------------------------------------------

import {
  readConnectorConfigFromDatabase,
  writeConnectorConfigToDatabase,
} from "@/lib/database";
import { assertDevelopmentRuntime } from "@/lib/dev-instance-provisioning/runtime-gate";

/** The connector-config row id the connector reads and writes. */
export const CONNECTOR_SERVICE_CONFIG_ID = "nango";

type ConnectorServiceSettings = {
  secretKey?: string;
  serverUrl?: string;
};

export type ProvisionConnectorServiceSecretInput = {
  /** Travels in memory from the caller. Blank keeps whatever is on file. */
  secretKey?: string;
  serverUrl?: string;
};

export type ProvisionConnectorServiceSecretOutcome = {
  written: boolean;
  /** Presence only — the value never leaves this call. */
  secretKeyOnFile: boolean;
  serverUrl: string | undefined;
};

export function provisionConnectorServiceSecret(
  input: ProvisionConnectorServiceSecretInput,
): ProvisionConnectorServiceSecretOutcome {
  assertDevelopmentRuntime("provisionConnectorServiceSecret");

  const stored = readConnectorConfigFromDatabase<ConnectorServiceSettings | null>(
    CONNECTOR_SERVICE_CONFIG_ID,
    null,
  );
  const current: ConnectorServiceSettings = stored ?? {};

  // As in the connector: a blank field KEEPS the stored value.
  const next: ConnectorServiceSettings = {
    ...current,
    secretKey: input.secretKey?.trim() || current.secretKey,
    serverUrl: input.serverUrl?.trim() || current.serverUrl,
  };

  const unchanged =
    stored !== null &&
    next.secretKey === current.secretKey &&
    next.serverUrl === current.serverUrl;
  if (unchanged) {
    return {
      written: false,
      secretKeyOnFile: Boolean(current.secretKey),
      serverUrl: current.serverUrl,
    };
  }

  writeConnectorConfigToDatabase(CONNECTOR_SERVICE_CONFIG_ID, next);
  return {
    written: true,
    secretKeyOnFile: Boolean(next.secretKey),
    serverUrl: next.serverUrl,
  };
}

import "server-only";

import { hasSealedField, prepareSealedWrite, secretFieldsFor } from "@/lib/connector-config-secret-fields";
import {
  compareAndSwapMetadataValueInternal,
  readRawMetadataStringInternal,
  writeMetadataValueIfAbsentInternal,
} from "@/lib/database-metadata";

const ATTEMPTS = 5;

function parseSettings(raw: string): Record<string, unknown> {
  try {
    const stored: unknown = JSON.parse(raw);
    return typeof stored === "object" && stored !== null && !Array.isArray(stored) ? (stored as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * Applies `change` to the settings that are stored now. `change` may run more than once, so it must do nothing but
 * compute the new settings.
 */
export function updateConnectorConfigInDatabase(
  connectorId: string,
  change: (stored: Record<string, unknown>) => Record<string, unknown>,
): void {
  // A field that is stored sealed has to pass `writeConnectorConfigToDatabase`.
  const secret = () => new Error(`The settings "${connectorId}" have secret fields and cannot be updated in place.`);
  if (secretFieldsFor(connectorId).length > 0) throw secret();
  const key = `connector_config:${connectorId}`;
  try {
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
      const raw = readRawMetadataStringInternal(key);
      // The change runs before anything is written, so one that fails leaves the row as it was, also a missing one.
      const stored = parseSettings(raw ?? "{}");
      if (hasSealedField(stored)) throw secret();
      // The change gets settings of its own, so nothing that it writes into them counts as stored.
      const next = prepareSealedWrite(connectorId, change(parseSettings(raw ?? "{}")), stored);
      const saved =
        raw === null
          ? writeMetadataValueIfAbsentInternal(key, next)
          : compareAndSwapMetadataValueInternal(key, JSON.stringify(next), raw);
      if (saved) return;
    }
  } finally {
    // The next read takes the stored row, whether the save went through or not.
    globalThis.__cinatraConnectorConfigCache?.delete(key);
  }
  throw new Error(`The settings "${connectorId}" were not saved, because they kept changing. Try again.`);
}

import { hasSecretFields } from "@/lib/connector-config-secret-fields";
import { forgetCachedConnectorConfig } from "@/lib/database";
import { readRawMetadataStringInternal, writeMetadataValueIfAbsentInternal } from "@/lib/database-metadata";
import { getPostgresConnectionString, postgresSchema } from "@/lib/postgres-config";
import { runPostgresQueriesSync } from "@/lib/postgres-sync";

/** Concurrent changes of one setting retry their compare-and-swap this often. */
const CONNECTOR_CONFIG_CHANGE_ATTEMPTS = 8;

/** The answer to a write was lost: the database may have kept the change or not. */
export class ConnectorConfigChangeUnknownError extends Error {}

/** The database itself refused the statement, so nothing of it was kept: it
 *  answered with an SQLSTATE that is not about the connection (class 08) or an
 *  ended session (57P). A timeout, a dead worker and a cut connection give none. */
function refusedByDatabase(error: unknown): boolean {
  const code = (error as { postgresErrorCode?: unknown } | null)?.postgresErrorCode;
  return typeof code === "string" && /^(?=.*\d)[0-9A-Z]{5}$/.test(code) && !/^(08|57P)/.test(code);
}

/**
 * Change a stored setting and write the record of that change in ONE statement
 * (cinatra#6427): neither is there without the other. `change` gets the value
 * as it is stored now, past this process's cache, and answers the new value;
 * the swap lands only when the row still holds what `change` was given, so a
 * change another process made meanwhile is kept and `change` is asked again.
 * `record` builds the INSERT that ends the statement (`auditEventInsertQuery`);
 * its text reads the name it is given and its values come first.
 *
 * Throws `ConnectorConfigChangeUnknownError` when the answer to the write is
 * lost; every other error means that nothing was changed.
 *
 * Not for a connector with sealed fields: those are written by
 * `writeConnectorConfigToDatabase`, which seals them.
 */
export function changeConnectorConfigWithRecord(
  connectorId: string,
  change: (stored: unknown) => {
    value: Record<string, unknown>;
    record: (when: string) => { text: string; values: unknown[] };
  },
): void {
  if (hasSecretFields(connectorId)) {
    throw new Error(`The setting "${connectorId}" has sealed fields and cannot be changed this way.`);
  }
  const cacheKey = `connector_config:${connectorId}`;
  const table = `"${postgresSchema.replaceAll('"', '""')}"."metadata"`;
  for (let attempt = 0; attempt < CONNECTOR_CONFIG_CHANGE_ATTEMPTS; attempt++) {
    const raw = readRawMetadataStringInternal(cacheKey);
    if (raw === null) {
      writeMetadataValueIfAbsentInternal(cacheKey, {});
      continue;
    }
    const { value, record } = change(JSON.parse(raw));
    const insert = record("changed");
    const n = insert.values.length;
    let result: { rowCount?: number | null } | undefined;
    try {
      [result] = runPostgresQueriesSync({
        connectionString: getPostgresConnectionString(),
        queries: [
          {
            text: `WITH changed AS (
  UPDATE ${table} SET value = $${n + 1} WHERE key = $${n + 2} AND value = $${n + 3} RETURNING key
)
${insert.text}`,
            values: [...insert.values, JSON.stringify(value), cacheKey, raw],
          },
        ],
      });
    } catch (error) {
      if (refusedByDatabase(error)) throw error;
      forgetCachedConnectorConfig(connectorId);
      throw new ConnectorConfigChangeUnknownError(`The answer to the change of "${connectorId}" was lost.`, { cause: error });
    }
    if ((result?.rowCount ?? 0) === 1) {
      forgetCachedConnectorConfig(connectorId);
      return;
    }
  }
  throw new Error(`The setting "${connectorId}" was changed by others at the same time; nothing was saved. Try again.`);
}

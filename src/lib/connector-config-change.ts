import { hasSecretFields } from "@/lib/connector-config-secret-fields";
import { forgetCachedConnectorConfig } from "@/lib/database";
import { readRawMetadataStringInternal, writeMetadataValueIfAbsentInternal } from "@/lib/database-metadata";
import { getPostgresConnectionString, postgresSchema } from "@/lib/postgres-config";
import { runPostgresQueriesSync } from "@/lib/postgres-sync";

/** Concurrent changes of one setting retry their compare-and-swap this often. */
const CONNECTOR_CONFIG_CHANGE_ATTEMPTS = 8;

/**
 * A text that is no number: the statement casts it to one when the record of a
 * change is missing, which is how plain SQL fails and is rolled back.
 */
const NOT_RECORDED = "cinatra: change without its record";

/** The answer to a write was lost: the database may have kept the change or not. */
export class ConnectorConfigChangeUnknownError extends Error {}

/** The record of the change was not written, so the database took the change back. */
export class ConnectorConfigChangeNotRecordedError extends Error {}

/**
 * The SQLSTATE classes (PostgreSQL, appendix A) that say for certain that a
 * statement was not kept: it was refused, or it was rolled back. Every other
 * code leaves that open, and so does an error without one (a timeout, a dead
 * worker, a cut connection). Open are, among others:
 *   08 connection, 57 ended session or server, 58 system error, XX internal
 *   error, and 53 resources, which a server also reports when it fails while
 *   it commits.
 */
const NOT_KEPT_CLASSES = new Set(
  "09 0A 0B 0F 0L 0P 0Z 10 20 21 22 23 24 25 26 27 28 2B 2D 2F 34 38 39 3B 3D 3F 40 42 44 54 55 72 P0".split(" "),
);
/** Certain although their class is open: too many connections (nothing was sent), a cancelled statement. */
const NOT_KEPT_CODES = new Set(["53300", "57014"]);
/** Open although their class is certain: the session was ended by a time limit, "statement completion unknown". */
const OPEN_CODES = new Set(["25P03", "25P04", "40003"]);

function refusedByDatabase(error: unknown): boolean {
  const code = (error as { postgresErrorCode?: unknown } | null)?.postgresErrorCode;
  if (typeof code !== "string" || code.length !== 5 || OPEN_CODES.has(code)) return false;
  return NOT_KEPT_CODES.has(code) || NOT_KEPT_CLASSES.has(code.slice(0, 2));
}

/** A setting's stored value, as text and as the object it has to be. */
function parseStored(raw: string): Record<string, unknown> {
  const stored: unknown = JSON.parse(raw);
  if (typeof stored !== "object" || stored === null || Array.isArray(stored)) {
    throw new Error("the stored setting is not an object");
  }
  return stored as Record<string, unknown>;
}

/**
 * The setting as it is stored now, past this process's cache; `{}` when none is
 * stored. It throws when the database does not answer or when the value is no
 * object (cinatra#6427): `readConnectorConfigFromDatabase` gives its fallback
 * then, which a form must not show as the stored value.
 */
export function readStoredConnectorConfig(connectorId: string): Record<string, unknown> {
  const raw = readRawMetadataStringInternal(`connector_config:${connectorId}`);
  return raw === null ? {} : parseStored(raw);
}

/**
 * Change a stored setting and write the record of that change in ONE statement
 * (cinatra#6427): neither is there without the other. `change` gets the value
 * as it is stored now, past this process's cache, and answers the new value;
 * the swap lands only when the row still holds what `change` was given, so a
 * change another process made meanwhile is kept and `change` is asked again.
 * `record` builds the INSERT of the record (`auditEventInsertQuery`), without a
 * RETURNING; its text reads the name it is given and its values come first. When
 * the setting changed and the INSERT wrote no row, the statement fails, so the
 * database takes the change back, and it is not tried again.
 *
 * Throws `ConnectorConfigChangeUnknownError` when the answer to the write is
 * lost; every other error means that nothing was changed, and
 * `ConnectorConfigChangeNotRecordedError` that its record was not written.
 *
 * Not for a connector with sealed fields: those are written by
 * `writeConnectorConfigToDatabase`, which seals them.
 */
export function changeConnectorConfigWithRecord(
  connectorId: string,
  change: (stored: Record<string, unknown>) => {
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
    const { value, record } = change(parseStored(raw));
    const insert = record("changed");
    const n = insert.values.length;
    let result: { rows: Array<Record<string, unknown>> } | undefined;
    try {
      [result] = runPostgresQueriesSync({
        connectionString: getPostgresConnectionString(),
        queries: [
          {
            text: `WITH changed AS (
  UPDATE ${table} SET value = $${n + 1} WHERE key = $${n + 2} AND value = $${n + 3} RETURNING key
), recorded AS (
${insert.text}
  RETURNING 1
), written AS (
  SELECT (SELECT count(*) FROM changed) AS changes, (SELECT count(*) FROM recorded) AS records
)
SELECT CASE WHEN changes = records THEN records::integer
            ELSE ('${NOT_RECORDED} ' || records)::integer END AS written
  FROM written`,
            values: [...insert.values, JSON.stringify(value), cacheKey, raw],
          },
        ],
      });
    } catch (error) {
      if (error instanceof Error && error.message.includes(NOT_RECORDED)) {
        throw new ConnectorConfigChangeNotRecordedError(`The record of the change of "${connectorId}" was not written.`, {
          cause: error,
        });
      }
      if (refusedByDatabase(error)) throw error;
      forgetCachedConnectorConfig(connectorId);
      throw new ConnectorConfigChangeUnknownError(`The answer to the change of "${connectorId}" was lost.`, { cause: error });
    }
    if (result?.rows[0]?.written === 1) {
      forgetCachedConnectorConfig(connectorId);
      return;
    }
  }
  throw new Error("The setting was changed by others at the same time; nothing was saved. Try again.");
}

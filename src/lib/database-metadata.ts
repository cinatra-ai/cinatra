import { randomUUID } from "node:crypto";
import { runPostgresQueriesSync } from "@/lib/postgres-sync";
import { getPostgresConnectionString, postgresSchema } from "@/lib/postgres-config";
import { ensurePostgresSchema } from "@/lib/postgres-schema-init";
import {
  buildCompareAndSwapMetadataQuery,
  buildDeleteMetadataByPrefixQuery,
  buildDeleteMetadataQuery,
  buildReadMetadataQuery,
  buildSelectJsonRowsQuery,
  buildWriteMetadataQuery,
} from "@/lib/drizzle-store";
import {
  readRawOpenAIConnectionRowVia,
  readUnsealedOpenAIConnectionRowVia,
  upgradeLegacyOpenAIConnectionRowVia,
  writeSealedOpenAIConnectionRowVia,
  type OpenAIConnectionMetadataPort,
  type OpenAIConnectionRowUpdater,
  type StoredOpenAIConnectionRow,
} from "@/lib/connector-config-secret-fields";

// ---------------------------------------------------------------------------
// Core-store key/value metadata primitives (extracted from database.ts, #303).
//
// These are the low-level readers/writers over the single-row `metadata` table.
// A request that must not stop the server reads with the awaited
// `readMetadataValuesAsync` (cinatra#9008). The synchronous ones remain on the synchronous Postgres bridge
// (`runPostgresQueriesSync`) deliberately: this is BOOT-TIME / settings state
// (startup dataset, connector/agent config, LLM provider pins) read on cold
// paths, NOT a per-request hot store — see the #303 sync-bridge inventory
// (`config/postgres-sync-inventory.json`), where they are classified
// `migratable-background-setup`. They live in their own module so `database.ts`
// stays focused on the higher-level store surface that imports them.
// ---------------------------------------------------------------------------

export function safeParseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function readMetadataValueInternal<T>(key: string, fallback: T): T {
  ensurePostgresSchema();
  const [result] = runPostgresQueriesSync({
    connectionString: getPostgresConnectionString(),
    queries: [buildReadMetadataQuery(postgresSchema, key)],
  });

  const row = result?.rows?.[0] as { value?: string } | undefined;
  if (!row?.value) {
    return fallback;
  }

  return safeParseJson(row.value, fallback);
}

/** The parsed values of several keys with one awaited query, for a request that must not
 *  stop the server (cinatra#9008). A key without a row, or with a value that is not JSON,
 *  is absent from the answer. */
export async function readMetadataValuesAsync(keys: string[]): Promise<Map<string, unknown>> {
  ensurePostgresSchema();
  const { runPostgresQueriesAsync } = await import("@/lib/postgres-async");
  const table = `"${postgresSchema.replaceAll('"', '""')}"."metadata"`;
  const [result] = await runPostgresQueriesAsync({
    connectionString: getPostgresConnectionString(),
    queries: [{ text: `SELECT key, value FROM ${table} WHERE key = ANY($1::text[])`, values: [keys] }],
  });
  const values = new Map<string, unknown>();
  for (const row of (result?.rows ?? []) as Array<{ key: string; value?: string }>) {
    const value = row.value ? safeParseJson<unknown>(row.value, undefined) : undefined;
    if (value !== undefined) values.set(row.key, value);
  }
  return values;
}

export function writeMetadataValueInternal(key: string, value: unknown) {
  ensurePostgresSchema();
  runPostgresQueriesSync({
    connectionString: getPostgresConnectionString(),
    queries: [buildWriteMetadataQuery(postgresSchema, key, JSON.stringify(value))],
  });
}

// Read the RAW stored `value` string for a metadata key (no parse/normalize),
// or null when the row is absent. Used to capture a byte-accurate snapshot for
// the connector-config seal-on-read compare-and-swap.
export function readRawMetadataStringInternal(key: string): string | null {
  ensurePostgresSchema();
  const [result] = runPostgresQueriesSync({
    connectionString: getPostgresConnectionString(),
    queries: [buildReadMetadataQuery(postgresSchema, key)],
  });
  const row = result?.rows?.[0] as { value?: string } | undefined;
  return row?.value ?? null;
}

// INSERT-IF-ABSENT: seed a metadata row ONLY when no row exists yet. Unlike
// `writeMetadataValueInternal` (unconditional upsert) this can NEVER clobber a
// concurrent writer's value — the lease-bootstrap path depends on that
// (cinatra#1364): two racing bootstrappers both attempt the seed, one no-ops,
// and the CAS that follows elects exactly one lease winner. Returns true when
// the row was written, false when there was one already.
export function writeMetadataValueIfAbsentInternal(key: string, value: unknown): boolean {
  ensurePostgresSchema();
  // Raw SQL kept HERE (not a drizzle-store builder): drizzle-store.ts sits at
  // its file-size-ratchet ceiling, and this module already owns the sibling
  // raw guarded-fence statement below.
  const table = `"${postgresSchema.replaceAll('"', '""')}"."metadata"`;
  const [result] = runPostgresQueriesSync({
    connectionString: getPostgresConnectionString(),
    queries: [
      {
        text: `INSERT INTO ${table} (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING RETURNING key`,
        values: [key, JSON.stringify(value)],
      },
    ],
  });
  return (result?.rows?.length ?? 0) > 0;
}

// Atomically update a metadata row's value to `newValue` ONLY when the stored
// value is byte-equal to `expectedRaw`. Returns true when the swap landed (a
// row was affected). A concurrent write that changed the stored value makes the
// swap a no-op (returns false) so the caller's stale value is never persisted.
export function compareAndSwapMetadataValueInternal(
  key: string,
  newValue: string,
  expectedRaw: string,
): boolean {
  ensurePostgresSchema();
  const [result] = runPostgresQueriesSync({
    connectionString: getPostgresConnectionString(),
    queries: [buildCompareAndSwapMetadataQuery(postgresSchema, key, newValue, expectedRaw)],
  });
  return (result?.rows?.length ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// Skills-catalog generation token (cinatra#1364, lifecycle A4).
//
// CROSS-PROCESS cache invalidation for the skills catalog: every catalog
// writer bumps this metadata row to a fresh opaque token IN THE SAME
// TRANSACTION as its row writes, and `readSkillCatalogFromDatabase` keys its
// in-process cache on the token instead of a process-local counter. A write
// from ANY process (web, BullMQ worker) therefore invalidates every other
// process's cache on its next read. A fresh-random token (instead of an
// increment) keeps the bump a single blind UPSERT — no read-modify-write.
// ---------------------------------------------------------------------------

export const SKILL_CATALOG_GENERATION_METADATA_KEY = "skills_catalog_generation";

/** Raw stored token string (byte-opaque), or null when never bumped. */
export function readSkillCatalogGenerationTokenInternal(): string | null {
  return readRawMetadataStringInternal(SKILL_CATALOG_GENERATION_METADATA_KEY);
}

/**
 * Query fragment that bumps the generation token to a fresh random value.
 * Appended by every skills-catalog writer to ITS OWN query batch so the bump
 * commits atomically with the row writes (fencing: a reader can never observe
 * new rows under an old token committed separately, or vice versa).
 */
export function buildBumpSkillCatalogGenerationQuery(schema: string) {
  return buildWriteMetadataQuery(
    schema,
    SKILL_CATALOG_GENERATION_METADATA_KEY,
    JSON.stringify(randomUUID()),
  );
}

export type InstallationChange = {
  installId: string;
  skills: readonly { id: string }[];
} | { removePackage: string };

/** Writes the skills of one installation, or removes those of every installation of a package. */
export function installationQueries(schema: string, change?: InstallationChange) {
  if (!change) return [];
  const namespace = `"${schema.replaceAll('"', '""')}"`;
  const table = `${namespace}."skill_installation_entries"`;
  if ("removePackage" in change) {
    return [{
      text: `DELETE FROM ${table} WHERE install_id IN
        (SELECT id FROM ${namespace}."installed_extension" WHERE package_name = $1)`,
      values: [change.removePackage],
    }];
  }
  return [
    { text: `DELETE FROM ${table} WHERE install_id = $1`, values: [change.installId] },
    ...change.skills.map(skill => ({
      text: `INSERT INTO ${table} (install_id, skill_id, payload) VALUES ($1,$2,$3)`,
      values: [change.installId, skill.id, JSON.stringify(skill)],
    })),
  ];
}

// Removes the shared rows that are in neither the new catalog nor an installation. The
// database refuses it while a row of another table still needs one of them.
export function pruneCatalog(schema: string, table: "skills" | "skill_packages", ids: string[]) {
  const namespace = `"${schema.replaceAll('"', '""')}"`;
  return {
    text: `DELETE FROM ${namespace}."${table}" c WHERE c.id <> ALL($1::text[])
      AND NOT EXISTS (SELECT FROM ${namespace}."skill_installation_entries" e
        WHERE ${table === "skills" ? "e.skill_id" : "e.payload->>'packageId'"} = c.id)`,
    values: [ids],
  };
}

/** What a catalog write fails with when another writer committed since its snapshot. */
export const SKILL_CATALOG_MOVED = "cinatra.skill_catalog_moved";

/**
 * Query fragment for a catalog write built from a snapshot read AFTER `token`
 * (cinatra#6807). The write replaces the whole catalog, so under its lock the
 * batch is aborted once the generation token has moved on.
 */
export function buildSkillCatalogUnmovedGuardQuery(schema: string, token: string | null) {
  const s = `"${schema.replaceAll('"', '""')}"`;
  return {
    text: `SELECT CASE WHEN (SELECT value FROM ${s}."metadata" WHERE key = $1) IS NOT DISTINCT FROM $2 THEN 1 ELSE current_setting('${SKILL_CATALOG_MOVED}')::int END AS skill_catalog_guard`,
    values: [SKILL_CATALOG_GENERATION_METADATA_KEY, token],
  };
}

/**
 * GUARDED metadata upsert (cinatra#1364 completeness fence): writes `writeKey`
 * in one single-statement transaction that LOCKS the `guardKey` row
 * (`FOR UPDATE`) and validates it still carries `guardToken`
 * (`value::jsonb->>'token'`). The row lock is what makes the guard
 * ownership-atomic: a stealer's CAS that committed first is seen by the
 * locking re-check (guard fails, no write); a stealer arriving later BLOCKS
 * on the lock until this statement commits and then overwrites with newer
 * truth — a stale holder can never stamp its fence over a stealer's.
 * Returns true iff the write landed.
 */
export function writeMetadataValueIfGuardTokenHeldInternal(
  writeKey: string,
  value: unknown,
  guardKey: string,
  guardToken: string,
): boolean {
  ensurePostgresSchema();
  const table = `"${postgresSchema.replaceAll('"', '""')}"."metadata"`;
  const [result] = runPostgresQueriesSync({
    connectionString: getPostgresConnectionString(),
    queries: [
      {
        text:
          `WITH held AS (` +
          `SELECT key FROM ${table} WHERE key = $3 AND (value::jsonb ->> 'token') = $4 FOR UPDATE` +
          `) ` +
          `INSERT INTO ${table} (key, value) SELECT $1, $2 FROM held ` +
          `ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value ` +
          `RETURNING key`,
        values: [writeKey, JSON.stringify(value), guardKey, guardToken],
      },
    ],
  });
  return (result?.rows?.length ?? 0) > 0;
}

export type SkillCatalogRowsFencedRead = {
  data: { skillPackages: Array<Record<string, unknown>>; skills: Array<Record<string, unknown>> };
  token: string | null;
  /** True when the token was stable across the whole read (safe to cache). */
  fenced: boolean;
};

/**
 * FENCED full catalog read (cinatra#1364): token → skill_packages → skills →
 * token inside ONE `REPEATABLE READ` transaction, so all four statements read
 * the SAME MVCC snapshot — a torn {old packages, new skills} mix is impossible
 * at the database level, regardless of concurrent writers. The token pair is
 * kept as a runtime self-check (it also carries the cache key): if the two
 * token reads EVER differ the snapshot guarantee was violated (e.g. a
 * connection pooler silently downgrading isolation), so the read retries and,
 * after the budget, is served WITHOUT caching (`fenced: false`).
 */
export function readSkillCatalogRowsFencedInternal(): SkillCatalogRowsFencedRead {
  ensurePostgresSchema();
  const parseRows = (result: { rows?: unknown[] } | undefined) =>
    ((result?.rows ?? []) as Array<{ payload: string }>)
      .map((row) => safeParseJson<Record<string, unknown> | null>(row.payload, null))
      .filter(Boolean) as Array<Record<string, unknown>>;
  const tokenOf = (result: { rows?: unknown[] } | undefined) =>
    ((result?.rows?.[0] as { value?: string } | undefined)?.value ?? null);

  let last: SkillCatalogRowsFencedRead | null = null;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const [, t0, pkgs, skills, t1] = runPostgresQueriesSync({
      connectionString: getPostgresConnectionString(),
      transaction: true,
      queries: [
        // First statement after BEGIN — pins the snapshot for the whole batch.
        { text: "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ" },
        buildReadMetadataQuery(postgresSchema, SKILL_CATALOG_GENERATION_METADATA_KEY),
        buildSelectJsonRowsQuery(postgresSchema, "skill_packages"),
        buildSelectJsonRowsQuery(postgresSchema, "skills"),
        buildReadMetadataQuery(postgresSchema, SKILL_CATALOG_GENERATION_METADATA_KEY),
      ],
    });
    const tokenBefore = tokenOf(t0);
    const tokenAfter = tokenOf(t1);
    last = {
      data: { skillPackages: parseRows(pkgs), skills: parseRows(skills) },
      token: tokenAfter,
      fenced: tokenBefore === tokenAfter,
    };
    if (last.fenced) return last;
  }
  console.warn(
    "[database-metadata] skills-catalog fenced read saw an unstable generation token INSIDE a repeatable-read snapshot (isolation not honored?) — serving the freshest read uncached.",
  );
  return last!;
}

/**
 * CAUSAL abort marker for the catalog-write lease guard (cinatra#1364): the
 * guard raises by reading this deliberately-unset namespaced GUC, so
 * Postgres's error message (`unrecognized configuration parameter
 * "cinatra.skills_catalog_rebuild_lease_lost"`) can ONLY originate from the
 * guard statement — callers classify a lease-lost abort by this marker, never
 * by a generic error class a real engine bug could also produce.
 */
export const CATALOG_WRITE_LEASE_LOST_ERROR_MARKER =
  "cinatra.skills_catalog_rebuild_lease_lost";

/**
 * Lease-ownership guard statement for the catalog-write transaction
 * (cinatra#1364): locks the lease row (`FOR UPDATE`) and verifies it still
 * carries `guardToken`; on mismatch the CASE arm reads the unset
 * `CATALOG_WRITE_LEASE_LOST_ERROR_MARKER` GUC (`current_setting` is STABLE,
 * so it is evaluated lazily at runtime, never constant-folded), raising a
 * distinctive error that ABORTS the surrounding transaction — a rebuild that
 * outlived its TTL can never overwrite a stealer's fresher catalog. On match
 * the row lock is held until COMMIT, so a stealer's CAS blocks and can never
 * interleave mid-write. Prepend as the FIRST statement of the write batch.
 */
export function buildCatalogWriteLeaseGuardQuery(
  schema: string,
  guardKey: string,
  guardToken: string,
) {
  const table = `"${schema.replaceAll('"', '""')}"."metadata"`;
  return {
    text:
      `WITH held AS (` +
      `SELECT key FROM ${table} WHERE key = $1 AND (value::jsonb ->> 'token') = $2 FOR UPDATE` +
      `) ` +
      `SELECT CASE WHEN count(*) = 1 THEN 1 ` +
      `ELSE current_setting('${CATALOG_WRITE_LEASE_LOST_ERROR_MARKER}')::int END ` +
      `AS catalog_write_lease_guard FROM held`,
    values: [guardKey, guardToken],
  };
}

export function deleteMetadataValueInternal(key: string) {
  ensurePostgresSchema();
  runPostgresQueriesSync({
    connectionString: getPostgresConnectionString(),
    queries: [buildDeleteMetadataQuery(postgresSchema, key)],
  });
}

export function deleteMetadataByPrefixInternal(prefix: string) {
  ensurePostgresSchema();
  runPostgresQueriesSync({
    connectionString: getPostgresConnectionString(),
    queries: [buildDeleteMetadataByPrefixQuery(postgresSchema, prefix)],
  });
}

// ---------------------------------------------------------------------------
// Skill-catalog access predicates (cinatra#1416), co-located in this already
// route-graph-reachable sibling of database.ts so the extraction adds ZERO new
// modules to any route's reachable graph. Pure row-shape logic over an
// already-read catalog snapshot — no I/O, no Postgres bridge.
// ---------------------------------------------------------------------------

/**
 * A catalog row is a GLOBAL system skill (delivered to every agent run) only
 * when its level is "system" AND it carries no durable owner identity.
 *
 * SECURITY (cinatra#1416): a user-authored skill (durable ownerUserId) must
 * NEVER be delivered as a global system skill to every agent run — the
 * projection guard already prevents an owned skill from being labelled system;
 * this is the defense-in-depth at the delivery gate, matching the systemSkillIds
 * filter in agents-store.
 */
export function isGlobalSystemSkillRow(skill: unknown): boolean {
  return (
    (skill as { level?: string }).level === "system" &&
    !(skill as { ownerUserId?: string }).ownerUserId
  );
}

/** Project catalog rows to the ids of the global system skills (see above). */
export function systemGlobalSkillIdsFromCatalog(skills: readonly unknown[]): string[] {
  return skills
    .filter((skill) => isGlobalSystemSkillRow(skill))
    .map((skill) => String((skill as { id?: string }).id ?? ""))
    .filter(Boolean);
}

// ---------------------------------------------------------------------------
// `openai_connection` at-rest accessors (cinatra#2581) — LIVE Postgres binding.
//
// The accessors themselves live in `@/lib/connector-config-secret-fields`, beside
// the seal/unseal transforms they orchestrate and free of any Postgres
// dependency (so they are unit-testable directly). Here they are bound to the
// real metadata primitives above and re-exported, which is what every caller
// uses:
//
//   - `@/lib/database#readOpenAIConnectionFromDatabase` — the RUNTIME path,
//     published to `@cinatra-ai/openai-connector` as `readRowFromDatabase` and hit
//     on every LLM call.
//   - `@/lib/openai-connection-store` — the CONFIGURATION path.
//
// Both go through the SAME accessor, so the seal can never be applied on one path
// and forgotten on another, and both perform the lazy plaintext→sealed migration.
// Without that, an instance that uses OpenAI but never opens a settings surface
// would keep its key in plaintext indefinitely.
// ---------------------------------------------------------------------------

const LIVE_OPENAI_CONNECTION_PORT: OpenAIConnectionMetadataPort = {
  readValue: (key, fallback) => readMetadataValueInternal(key, fallback),
  readRaw: (key) => readRawMetadataStringInternal(key),
  insertIfAbsent: (key, value) => writeMetadataValueIfAbsentInternal(key, value),
  compareAndSwap: (key, newValue, expectedRaw) =>
    compareAndSwapMetadataValueInternal(key, newValue, expectedRaw),
};

/** Row with the `apiKey` unsealed; upgrades a legacy plaintext row in place. */
export function readUnsealedOpenAIConnectionRow(): StoredOpenAIConnectionRow | null {
  return readUnsealedOpenAIConnectionRowVia(LIVE_OPENAI_CONNECTION_PORT);
}

/** RAW row (sealed blob verbatim) — never hand this to a caller as config. */
export function readRawOpenAIConnectionRow(): StoredOpenAIConnectionRow | null {
  return readRawOpenAIConnectionRowVia(LIVE_OPENAI_CONNECTION_PORT);
}

/** Persist the row with the `apiKey` sealed, via an atomic merge-and-swap. */
export function writeSealedOpenAIConnectionRow(
  next: unknown | OpenAIConnectionRowUpdater,
  options?: { preserveExistingSecret?: boolean },
): void {
  writeSealedOpenAIConnectionRowVia(LIVE_OPENAI_CONNECTION_PORT, next, options);
}

/** Best-effort compare-and-swap upgrade of a legacy plaintext row. */
export function upgradeLegacyOpenAIConnectionRow(): void {
  upgradeLegacyOpenAIConnectionRowVia(LIVE_OPENAI_CONNECTION_PORT);
}

// Read-only run-start configuration owner. Never use the sync getter, ensure,
// defaults/CAS/seal-on-read or a configuration cache on this path.
// A stored secret that cannot be decrypted makes the read unavailable, unless
// the calling connector states that it supplies the secret from its process
// settings (`secretKeySuppliedByEnv`); core decides this for no connector by name.
export async function readConnectorConfigurationForPreflight(connectorId: string, options?: {secretKeySuppliedByEnv?:boolean}): Promise<Record<string, unknown> | null> {
  if (process.env.NEXT_PHASE === "phase-production-build") throw new Error("Connection configuration evidence unavailable");
  try {
    const { runPostgresQueriesAsync } = await import("@/lib/db/pooled");
    const [result] = await runPostgresQueriesAsync({connectionString:getPostgresConnectionString(),queries:[buildReadMetadataQuery(postgresSchema,`connector_config:${connectorId}`)],transaction:false});
    const row = result?.rows?.[0] as {value?:unknown} | undefined;
    if (!row) return null;
    if (typeof row.value !== "string") throw new Error();
    const value: unknown = JSON.parse(row.value);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    const { unsealSecretFields } = await import("@/lib/connector-config-secret-fields");
    const decoded = unsealSecretFields(connectorId,value);
    if (decoded.decryptFailed && !options?.secretKeySuppliedByEnv) throw new Error();
    return decoded.value as Record<string,unknown>;
  } catch { throw new Error("Connection configuration evidence unavailable"); }
}
export async function readStoredNangoPlatformSettingsForPreflight(options?: {secretKeySuppliedByEnv?:boolean}): Promise<{secretKey?:string;serverUrl?:string}> {
  const value = await readConnectorConfigurationForPreflight("nango",options);
  return {secretKey:typeof value?.secretKey === "string" ? value.secretKey : undefined,serverUrl:typeof value?.serverUrl === "string" ? value.serverUrl : undefined};
}

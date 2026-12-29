// Seals secret fields of connector_config:<id> rows. A connector declares them in
// cinatra.secretSettingsFields, as `field` or `list[].field`; image and installed
// declarations for one row add up, and a core writer can name fields for a write.
// Declarations only add. Opening a seal follows the stored value, not the
// declaration. A plain value at a declared field reads as it is until the next
// save of its row encrypts it. The row id and the path are the authenticated data
// of each seal.

import { GENERATED_SECRET_SETTINGS } from "@/lib/generated/connector-secret-settings";
import { encryptSecret, decryptSecret } from "@/lib/instance-secrets";

declare global {
  var __cinatraInstalledSecretSettings: Map<string, Set<string>> | undefined;
}

const installed = (globalThis.__cinatraInstalledSecretSettings ??= new Map<string, Set<string>>());

export class SecretSettingsDeclarationError extends Error {}

/** A save refused because a declared place holds a value of the wrong form. */
export class SecretSettingsValueError extends Error {}

/** Validate and publish together before the activation driver or update probe runs. */
export async function registerSecretSettings({ packageName, secretSettingsFields }: {
  packageName: string;
  secretSettingsFields?: unknown;
}): Promise<void> {
  if (secretSettingsFields === undefined) return;
  const { secretSettingsEntries, conflictingSecretPath } = await import(
    "../../scripts/extensions/lib/connector-connection-fields.mjs"
  );
  let entries: [string, string[]][];
  try {
    entries = secretSettingsEntries(packageName, secretSettingsFields);
  } catch (error) {
    throw new SecretSettingsDeclarationError(error instanceof Error ? error.message : String(error));
  }
  // Every id is checked against what is declared already before any is added.
  for (const [id, fields] of entries) {
    const both = conflictingSecretPath([...secretFieldsFor(id), ...fields]);
    if (both) {
      throw new SecretSettingsDeclarationError(
        `${packageName} cinatra.secretSettingsFields.${id}: ${both} is both a field and the head of a list.`,
      );
    }
  }
  for (const [id, fields] of entries) {
    installed.set(id, new Set([...(installed.get(id) ?? []), ...fields]));
    globalThis.__cinatraConnectorConfigCache?.delete(`connector_config:${id}`);
  }
}

export function secretFieldsFor(id: string): readonly string[] {
  const image = Object.hasOwn(GENERATED_SECRET_SETTINGS, id) ? GENERATED_SECRET_SETTINGS[id] : [];
  return [...new Set([...image, ...(installed.get(id) ?? [])])].sort();
}

/** Field-scoped AAD binding a sealed blob to its connector + field. */
function aadFor(connectorId: string, field: string): string {
  return `connector_config:${connectorId}.${field}`;
}

// -----------------------------------------------------------------------------
// Sealed-shape guard
// -----------------------------------------------------------------------------

/** The at-rest encrypted representation of a single secret field. */
export interface SealedSecretField {
  __enc: 1;
  ciphertext: string;
  iv: string;
}

/** Structural guard: a sealed-field object produced by {@link sealSecretFields}. */
export function isSealed(value: unknown): value is SealedSecretField {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<SealedSecretField>;
  return (
    candidate.__enc === 1 &&
    typeof candidate.ciphertext === "string" &&
    typeof candidate.iv === "string"
  );
}

// Strip any extra properties before storing or caching a seal.
function canonicalSealed(value: SealedSecretField): SealedSecretField {
  return { __enc: 1, ciphertext: value.ciphertext, iv: value.iv };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

type Row = Record<string, unknown>;
type Position = { row: Row; key: string; path: string; wrong?: boolean };

// Every top-level field, and the fields of the objects in a top-level list.
function* positions(root: Row): Generator<Position> {
  for (const [head, value] of Object.entries(root)) {
    yield { row: root, key: head, path: head };
    if (!Array.isArray(value)) continue;
    for (const entry of value) {
      const row = asRecord(entry);
      if (!row) continue;
      for (const key of Object.keys(row)) {
        yield { row, key, path: `${head}[].${key}` };
      }
    }
  }
}

// A sealed position stays a secret after its declaration is gone, except where the
// current declaration gives its name the other shape (field or list).
function rowPaths(id: string, value: unknown, named: readonly string[] = []) {
  const declared = [...secretFieldsFor(id), ...named];
  const paths = new Set(declared);
  const root = asRecord(value);
  if (root) {
    for (const { row, key, path } of positions(root)) {
      if (isSealed(row[key]) && !conflictsWith(path, declared)) paths.add(path);
    }
  }
  return paths;
}

function conflictsWith(path: string, declared: readonly string[]): boolean {
  const [head, leaf] = path.split("[].");
  return leaf ? declared.includes(head) : declared.some((other) => other.startsWith(`${path}[].`));
}

function transformFields(
  id: string,
  value: unknown,
  visit: (position: Position) => void,
  named?: readonly string[],
): unknown {
  const root = asRecord(value);
  if (!root || id.startsWith("ext-secret:")) return value;
  const paths = rowPaths(id, root, named);
  if (!paths.size) return value;
  const copy = { ...root };
  for (const [key, list] of Object.entries(copy)) {
    if (Array.isArray(list)) {
      copy[key] = list.map(entry => asRecord(entry) ? { ...entry } : entry);
    }
  }
  // A `list[].field` path makes its head a list. A list under any other declared
  // name, or a single value where a list is declared, is a value of the wrong form.
  const lists = new Set([...paths].filter(path => path.includes("[].")).map(path => path.split("[].")[0]));
  for (const position of positions(copy)) {
    const { row, key, path } = position;
    if (Array.isArray(row[key])) {
      if (paths.has(path) && !lists.has(path)) visit(position);
    } else if (paths.has(path)) {
      visit(position);
    } else if (lists.has(path)) {
      visit({ ...position, wrong: true });
    }
  }
  // An entry of a declared list is an object or null.
  for (const head of lists) {
    const list = copy[head];
    if (!Array.isArray(list)) continue;
    list.forEach((entry, index) => {
      if (entry !== null && !asRecord(entry)) {
        visit({ row: list as unknown as Row, key: String(index), path: `${head}[]`, wrong: true });
      }
    });
  }
  return copy;
}

// A list keeps its positions: a dropped entry becomes null.
function drop(row: Row, key: string) {
  if (Array.isArray(row)) row[Number(key)] = null;
  else delete row[key];
}

export function canonicalizeSealedFields(id: string, value: unknown): unknown {
  return transformFields(id, value, ({ row, key, wrong }) => {
    const field = row[key];
    if (!wrong && isSealed(field)) row[key] = canonicalSealed(field);
    else if (field !== undefined && (wrong || typeof field !== "string")) drop(row, key);
  });
}

export function sealSecretFields(id: string, value: unknown, named?: readonly string[]): unknown {
  return transformFields(id, value, ({ row, key, path, wrong }) => {
    const field = row[key];
    if (field == null || (field === "" && !wrong)) return;
    if (!wrong && isSealed(field)) {
      row[key] = canonicalSealed(field);
    } else if (!wrong && typeof field === "string") {
      const { ciphertext, iv } = encryptSecret(field, aadFor(id, path));
      row[key] = { __enc: 1, ciphertext, iv } satisfies SealedSecretField;
    } else {
      throw new SecretSettingsValueError(
        `[connector-config-secret] not saved: the value at ${aadFor(id, path)} was not accepted, it has the wrong form`,
      );
    }
  }, named);
}

// null removes a stored value; a blank or missing one keeps it, and the save then
// encrypts a value that was stored plain.
function keepStored(next: Row, stored: Row, declared: (key: string) => boolean) {
  for (const [key, prior] of Object.entries(stored)) {
    if (!declared(key) || !(isSealed(prior) || (typeof prior === "string" && prior))) continue;
    const value = next[key];
    if (value === null) delete next[key];
    if (value !== undefined && value !== "") continue;
    Object.defineProperty(next, key, {
      value: isSealed(prior) ? canonicalSealed(prior) : prior,
      enumerable: true, writable: true, configurable: true,
    });
  }
}

function entryId(entry: unknown): string | null {
  const id = asRecord(entry)?.id;
  return typeof id === "string" && id ? id : null;
}

export function prepareSealedWrite(
  id: string,
  incoming: unknown,
  currentRaw: unknown,
  named?: readonly string[],
): unknown {
  const root = asRecord(incoming);
  if (!root || id.startsWith("ext-secret:")) return incoming;
  const paths = rowPaths(id, currentRaw, named);
  const current = asRecord(currentRaw) ?? {};
  const merged = { ...root };
  keepStored(merged, current, (key) => paths.has(key));
  // An entry of a list is the same entry across saves when it carries the same id.
  for (const [head, list] of Object.entries(current)) {
    const next = merged[head];
    if (!Array.isArray(list) || !Array.isArray(next)) continue;
    const stored = new Map<string, Row | null>();
    for (const entry of list) {
      const key = entryId(entry);
      // Two stored entries with one id: neither can be told apart, so neither is kept.
      if (key) stored.set(key, stored.has(key) ? null : (entry as Row));
    }
    merged[head] = next.map(entry => {
      const key = entryId(entry);
      const prior = key ? stored.get(key) : undefined;
      if (!prior) return entry;
      const copy = { ...(entry as Row) };
      keepStored(copy, prior, (field) => paths.has(`${head}[].${field}`));
      return copy;
    });
  }
  return sealSecretFields(id, merged, [...paths]);
}

export interface UnsealResult {
  value: unknown;
  decryptFailed: boolean;
}

export function unsealSecretFields(id: string, value: unknown): UnsealResult {
  const result = { value, decryptFailed: false };
  result.value = transformFields(id, value, ({ row, key, path, wrong }) => {
    const field = row[key];
    if (field == null || field === "" || (!wrong && typeof field === "string")) return;
    if (!wrong && isSealed(field)) {
      try {
        row[key] = decryptSecret(canonicalSealed(field), aadFor(id, path));
        return;
      } catch {
        // Drop unauthenticated values without logging their contents.
      }
    }
    drop(row, key);
    result.decryptFailed = true;
    console.warn(`[connector-config-secret] dropping unreadable secret at read: ${aadFor(id, path)}`);
  });
  return result;
}

// =============================================================================
// The `openai_connection` metadata row (cinatra#2581)
// =============================================================================
//
// The SAME at-rest discipline as the connector-config seal above, applied to the
// single-secret `openai_connection` row: identical AES-256-GCM codec, identical
// `{__enc,ciphertext,iv}` sealed shape, identical field-scoped AAD binding and
// identical fail-closed posture. It lives HERE, beside the shared `isSealed` /
// `canonicalSealed` / `asRecord` primitives it reuses, rather than in a module of
// its own: the locked dev-perf routes carry a route-graph ratchet, so a new
// first-party module on their reachable graph is a budget regression.
//
// The row differs from a connector-config row in two ways that keep it on its own
// functions outside connector settings: it is a plain metadata key
// (not `connector_config:<id>`), and it carries the body-logging policy below.
//
// TWO defects are closed here, both PLATFORM-side:
//
//  1. SECRET AT REST — `openai_connection.apiKey` was persisted as PLAINTEXT.
//
//  2. BODY-LOGGING DEFAULT — the platform hard-coded `loggingEnabled: true`
//     whenever the stored operator preference was UNSET, which forced
//     prompt/completion bodies onto local disk by default on every
//     production instance. The unset preference is PRESERVED at rest instead
//     of being frozen by unrelated saves.
//
//     UPDATE (owner ruling, "dev-off"): an unset preference now resolves OFF
//     unconditionally — in development as well as production.
//     `@cinatra-ai/openai-connector`'s own
//     `resolveLoggingEnabled` (`logging-policy.ts`) carries the identical
//     rule; this is that policy's platform-side mirror. Development no
//     longer gets a convenience default-on; an operator must opt in
//     explicitly even on a dev box.
//
// MIGRATION — no migration file, and none is needed: the same metadata KV column
// stores the JSON either way. A legacy PLAINTEXT row still READS (read-both) and
// is UPGRADED by the next write of that row, plus a best-effort compare-and-swap
// seal-on-read in `@/lib/database-metadata`.
//
// KEY ROTATION — rotating `CINATRA_ENCRYPTION_KEY` invalidates previously sealed
// `apiKey` blobs: the GCM auth tag fails, the field is dropped fail-closed, and
// OpenAI reads back unconfigured. Recovery = re-enter the key in
// /configuration/llm (the same posture as the Nango `secretKey` seal).
//
// SECRETS: nothing below ever logs a key VALUE — warnings carry the row/field and
// the error CLASS only.

// -----------------------------------------------------------------------------
// Row identity
// -----------------------------------------------------------------------------

/** The single `cinatra.metadata` key this module guards. */
export const OPENAI_CONNECTION_METADATA_KEY = "openai_connection";

/** The ONLY field of that row that is ever encrypted at rest. */
export const OPENAI_CONNECTION_SECRET_FIELD = "apiKey";

/**
 * Field-scoped AAD binding a sealed blob to this row + field, so a sealed blob
 * moved here from a different row/field fails its auth tag on read.
 */
const SECRET_AAD = `${OPENAI_CONNECTION_METADATA_KEY}.${OPENAI_CONNECTION_SECRET_FIELD}`;

/**
 * The RAW at-rest shape of the row. `apiKey` is a sealed object on a
 * post-cinatra#2581 row and a plaintext string on a legacy row; every other
 * field is persisted verbatim.
 */
export type StoredOpenAIConnectionRow = {
  apiKey?: string | SealedSecretField;
  projectId?: string;
  organizationId?: string;
  defaultModel?: string;
  serviceTier?: string;
  loggingEnabled?: boolean;
  promptCachingEnabled?: boolean;
  lastValidatedAt?: string;
  availableModels?: string[];
};

// -----------------------------------------------------------------------------
// Body-logging default policy
// -----------------------------------------------------------------------------

/**
 * Resolve whether OpenAI request/response BODIES (prompts + completions) may be
 * written to the local server log.
 *
 * This is the platform-side mirror of `@cinatra-ai/openai-connector`'s
 * `resolveLoggingEnabled`: an explicit stored operator preference always wins;
 * when UNSET the default is OFF, regardless of runtime mode (cinatra#2581,
 * "dev-off" ruling — an unset preference used to default ON in development;
 * the owner ruled that convenience default out). Before cinatra#2581 the
 * platform substituted a hard `true` here, which is what put prompt/completion
 * bodies on disk by default on every production instance.
 *
 * @param explicitPreference the STORED `loggingEnabled` value (`undefined` when
 *   the operator has never chosen).
 */
export function resolveOpenAIBodyLoggingDefault(explicitPreference: boolean | undefined): boolean {
  return explicitPreference ?? false;
}

// -----------------------------------------------------------------------------
// sealOpenAIConnectionSecrets — encrypt-on-write transform
// -----------------------------------------------------------------------------

/**
 * Return a clone of `value` with `apiKey` sealed at rest.
 *
 *   - Non-empty plaintext string → replaced with the sealed object.
 *   - Already-sealed object → CANONICALIZED and preserved (idempotent; never
 *     double-sealed, and any sidecar property is stripped).
 *   - Empty string / null / undefined / missing → left as-is (nothing to seal).
 *   - Any other value (a non-sealed object, a number, …) → the field is DROPPED
 *     with a redacted warning. Blindly encrypting a non-plaintext value could
 *     seal a corrupted or partial blob; dropping fail-closed is strictly better.
 *
 * @throws when `CINATRA_ENCRYPTION_KEY` is missing/invalid AND a plaintext key
 *   needs sealing. Propagated deliberately so the write FAILS CLOSED and never
 *   persists the plaintext. `CINATRA_ENCRYPTION_KEY` is a required-env preflight
 *   variable (auto-generated in dev), so a booted instance always has it.
 */
export function sealOpenAIConnectionSecrets(value: unknown): unknown {
  const record = asRecord(value);
  if (!record) return value;
  if (!(OPENAI_CONNECTION_SECRET_FIELD in record)) return value;

  const out: Record<string, unknown> = { ...record };
  const fieldValue = out[OPENAI_CONNECTION_SECRET_FIELD];

  if (isSealed(fieldValue)) {
    out[OPENAI_CONNECTION_SECRET_FIELD] = canonicalSealed(fieldValue);
    return out;
  }

  if (typeof fieldValue === "string") {
    if (fieldValue.length === 0) {
      // Blank is not a secret — the preserve-on-blank merge is handled by
      // `prepareSealedOpenAIConnectionWrite`, not here.
      return out;
    }
    const { ciphertext, iv } = encryptSecret(fieldValue, SECRET_AAD);
    out[OPENAI_CONNECTION_SECRET_FIELD] = { __enc: 1, ciphertext, iv } satisfies SealedSecretField;
    return out;
  }

  if (fieldValue === undefined || fieldValue === null) {
    return out;
  }

  delete out[OPENAI_CONNECTION_SECRET_FIELD];
  console.warn(
    `[openai-connection-secret] dropping malformed secret field at write: ` +
      `key=${OPENAI_CONNECTION_METADATA_KEY} field=${OPENAI_CONNECTION_SECRET_FIELD} ` +
      `type=${Array.isArray(fieldValue) ? "array" : typeof fieldValue} (not a plaintext string or sealed object)`,
  );
  return out;
}

// -----------------------------------------------------------------------------
// prepareSealedOpenAIConnectionWrite — the full at-rest write transform
// -----------------------------------------------------------------------------

/**
 * Compute the value to PERSIST for an `openai_connection` write: preserve the
 * existing sealed key when this write carries none, then seal.
 *
 * The preserve step operates on the RAW at-rest row so an existing sealed blob
 * is carried over VERBATIM — never decrypted and never re-sealed (a needless
 * re-encrypt would churn the ciphertext on every unrelated settings save).
 *
 * Preserve-on-absent is what keeps an unrelated settings save (a logging or
 * prompt-caching toggle) from destroying a stored key that this process could
 * not decrypt — e.g. after a `CINATRA_ENCRYPTION_KEY` rotation, where the read
 * path drops the field fail-closed. A write that MEANS to clear the key must
 * say so with `preserveExistingSecret: false`.
 *
 * @param incoming   the value the store wants to persist (plaintext `apiKey`).
 * @param currentRaw the RAW at-rest row (sealed blob verbatim), or null.
 * @param options    `preserveExistingSecret` (default true) — set false for an
 *                   explicit disconnect/factory-reset so the stored key is
 *                   actually dropped instead of carried forward.
 * @throws fail-closed when a plaintext key needs sealing but the encryption key
 *   is missing/invalid — the caller must NOT persist on throw.
 */
export function prepareSealedOpenAIConnectionWrite(
  incoming: unknown,
  currentRaw: unknown,
  options?: { preserveExistingSecret?: boolean },
): unknown {
  if (options?.preserveExistingSecret === false) {
    return sealOpenAIConnectionSecrets(dropSecret(incoming));
  }
  return sealOpenAIConnectionSecrets(mergePreservedSecret(incoming, currentRaw));
}

/** Strip the secret field entirely so an explicit clear cannot be undone by preserve. */
function dropSecret(incoming: unknown): unknown {
  const record = asRecord(incoming);
  if (!record) return incoming;
  const out = { ...record };
  delete out[OPENAI_CONNECTION_SECRET_FIELD];
  return out;
}

function mergePreservedSecret(incoming: unknown, currentRaw: unknown): unknown {
  const record = asRecord(incoming);
  if (!record) return incoming;
  const currentRecord = asRecord(currentRaw);
  if (!currentRecord) return incoming;

  const incomingField = record[OPENAI_CONNECTION_SECRET_FIELD];
  const hasIncomingPlaintext =
    typeof incomingField === "string" && incomingField.length > 0;
  const hasIncomingSealed = isSealed(incomingField);
  // Only fall back to the stored key when this write provides neither a new
  // plaintext nor an explicit sealed value.
  if (hasIncomingPlaintext || hasIncomingSealed) return record;

  const currentField = currentRecord[OPENAI_CONNECTION_SECRET_FIELD];
  if (isSealed(currentField)) {
    return { ...record, [OPENAI_CONNECTION_SECRET_FIELD]: canonicalSealed(currentField) };
  }
  // A LEGACY plaintext row must be carried forward too, not dropped: an
  // unrelated settings save on a not-yet-migrated instance would otherwise
  // DELETE the operator's key. Carrying it here also makes that save the
  // upgrade-on-write — `sealOpenAIConnectionSecrets` seals it on the way out.
  if (typeof currentField === "string" && currentField.length > 0) {
    return { ...record, [OPENAI_CONNECTION_SECRET_FIELD]: currentField };
  }
  return record;
}

// -----------------------------------------------------------------------------
// unsealOpenAIConnectionSecrets — decrypt-on-read transform
// -----------------------------------------------------------------------------

export interface OpenAIConnectionUnsealResult {
  /** The row with `apiKey` decrypted to plaintext (fail-closed field removed). */
  value: unknown;
  /** The row held a LEGACY plaintext key — an upgrade-on-write candidate. */
  sawLegacyPlaintext: boolean;
  /** A sealed key failed to decrypt and was dropped fail-closed. */
  decryptFailed: boolean;
}

/**
 * Return a clone of `value` with `apiKey` decrypted.
 *
 *   - Sealed object → decrypted to the plaintext string. On decrypt FAILURE
 *     (tamper, AAD mismatch, rotated key) the field is REMOVED fail-closed and a
 *     REDACTED warning is logged — row/field + error class only, never the
 *     plaintext, ciphertext or IV. `decryptFailed` is set.
 *   - Legacy plaintext string → returned unchanged (read-both compat) and
 *     `sawLegacyPlaintext` is set so the caller can upgrade the row.
 *   - Empty / null / undefined / missing → left as-is.
 *   - Any other malformed value → removed fail-closed + redacted warning.
 */
export function unsealOpenAIConnectionSecrets(value: unknown): OpenAIConnectionUnsealResult {
  const record = asRecord(value);
  if (!record) {
    return { value, sawLegacyPlaintext: false, decryptFailed: false };
  }
  if (!(OPENAI_CONNECTION_SECRET_FIELD in record)) {
    return { value: record, sawLegacyPlaintext: false, decryptFailed: false };
  }

  const out: Record<string, unknown> = { ...record };
  const fieldValue = out[OPENAI_CONNECTION_SECRET_FIELD];

  if (isSealed(fieldValue)) {
    try {
      out[OPENAI_CONNECTION_SECRET_FIELD] = decryptSecret(
        { ciphertext: fieldValue.ciphertext, iv: fieldValue.iv },
        SECRET_AAD,
      );
      return { value: out, sawLegacyPlaintext: false, decryptFailed: false };
    } catch (error) {
      delete out[OPENAI_CONNECTION_SECRET_FIELD];
      console.warn(
        `[openai-connection-secret] decrypt failed for the sealed key at read — ` +
          `field dropped fail-closed: key=${OPENAI_CONNECTION_METADATA_KEY} ` +
          `field=${OPENAI_CONNECTION_SECRET_FIELD} ` +
          `error=${error instanceof Error ? error.name : "unknown"}`,
      );
      return { value: out, sawLegacyPlaintext: false, decryptFailed: true };
    }
  }

  if (typeof fieldValue === "string") {
    // Legacy plaintext at rest — read-compat; flag for the lazy upgrade.
    return { value: out, sawLegacyPlaintext: fieldValue.length > 0, decryptFailed: false };
  }

  if (fieldValue === undefined || fieldValue === null) {
    return { value: out, sawLegacyPlaintext: false, decryptFailed: false };
  }

  delete out[OPENAI_CONNECTION_SECRET_FIELD];
  console.warn(
    `[openai-connection-secret] dropping malformed secret field at read: ` +
      `key=${OPENAI_CONNECTION_METADATA_KEY} field=${OPENAI_CONNECTION_SECRET_FIELD} ` +
      `type=${Array.isArray(fieldValue) ? "array" : typeof fieldValue}`,
  );
  return { value: out, sawLegacyPlaintext: false, decryptFailed: true };
}

/**
 * Read-side convenience: the plaintext `apiKey` of a raw at-rest row, or
 * `undefined` when absent/unreadable (fail-closed).
 */
export function readOpenAIApiKeyFromRow(rawRow: unknown): string | undefined {
  const { value } = unsealOpenAIConnectionSecrets(rawRow);
  const record = asRecord(value);
  const key = record?.[OPENAI_CONNECTION_SECRET_FIELD];
  return typeof key === "string" && key.length > 0 ? key : undefined;
}

// ---------------------------------------------------------------------------
// The ONE at-rest accessor for the `openai_connection` metadata row (cinatra#2581).
//
// Every reader and writer of that row goes through here, so the seal can never be
// applied on one path and forgotten on another. Two callers exist:
//
//   - `@/lib/database#readOpenAIConnectionFromDatabase` — the RUNTIME path. It is
//     published to `@cinatra-ai/openai-connector` as `readRowFromDatabase` (see
//     register-host-connector-services.ts) and is what resolves the credential on
//     every LLM call.
//   - `@/lib/openai-connection-store` — the CONFIGURATION path (settings reads and
//     every mutation).
//
// Both must perform the lazy migration, not just the configuration path: an
// instance that uses OpenAI normally but never opens a settings surface would
// otherwise keep its key in plaintext indefinitely.
//
// The accessors take a `port` rather than calling Postgres directly, for two
// reasons. It keeps them PURE — they live here, beside the seal/unseal transforms
// they orchestrate, and are unit-tested over an in-memory port with no mocking at
// all. And it adds NO first-party module to the locked dev-perf routes' reachable
// graph, which carries a route-graph ratchet. `@/lib/database-metadata` binds the
// live Postgres port and re-exports the bound accessors.
// ---------------------------------------------------------------------------

/**
 * The metadata-KV operations the accessors below need. `@/lib/database-metadata`
 * binds the live Postgres implementations; a test binds an in-memory map, so the
 * accessors run as REAL code with no module mocking.
 */
export interface OpenAIConnectionMetadataPort {
  /** Parsed row value, or `fallback` when the row is absent. */
  readValue<T>(key: string, fallback: T): T;
  /** Byte-accurate stored JSON string, or null when the row is absent. */
  readRaw(key: string): string | null;
  /** INSERT ... ON CONFLICT DO NOTHING — never clobbers a racing creator. */
  insertIfAbsent(key: string, value: unknown): void;
  /** Swap to `newValue` ONLY while the stored value is byte-equal to `expectedRaw`. */
  compareAndSwap(key: string, newValue: string, expectedRaw: string): boolean;
}

function parseRow(raw: string): StoredOpenAIConnectionRow | null {
  try {
    return JSON.parse(raw) as StoredOpenAIConnectionRow;
  } catch {
    return null;
  }
}

/**
 * Read the row with the `apiKey` UNSEALED, upgrading a legacy plaintext row to a
 * sealed row on the way past. Returns null when the row has never been saved.
 *
 * The upgrade is best-effort and only ever runs for a row that actually holds
 * legacy plaintext, so a already-sealed row costs exactly ONE query — the same
 * as before cinatra#2581.
 */
export function readUnsealedOpenAIConnectionRowVia(
  port: OpenAIConnectionMetadataPort,
): StoredOpenAIConnectionRow | null {
  const stored = port.readValue<StoredOpenAIConnectionRow | null>(OPENAI_CONNECTION_METADATA_KEY, null);
  if (!stored) return null;
  const { value, sawLegacyPlaintext } = unsealOpenAIConnectionSecrets(stored);
  if (sawLegacyPlaintext) {
    upgradeLegacyOpenAIConnectionRowVia(port);
  }
  return value as StoredOpenAIConnectionRow;
}

/** The RAW row (sealed blob verbatim) — never hand this to a caller as config. */
export function readRawOpenAIConnectionRowVia(
  port: OpenAIConnectionMetadataPort,
): StoredOpenAIConnectionRow | null {
  return port.readValue<StoredOpenAIConnectionRow | null>(OPENAI_CONNECTION_METADATA_KEY, null);
}

/** Bounded retry budget for the merge-and-swap write below. */
const WRITE_ATTEMPTS = 5;

/**
 * Derives the row to persist from the row CURRENTLY stored. Pass one of these
 * (rather than a fixed value) for any read-modify-write, so the derivation is
 * re-run against fresh state on every merge-and-swap attempt.
 */
export type OpenAIConnectionRowUpdater = (
  current: StoredOpenAIConnectionRow | null,
) => unknown;

/**
 * Persist the row with the `apiKey` SEALED, ATOMICALLY.
 *
 * `preserveExistingSecret` (default true) carries the CURRENT stored key forward
 * when `value` supplies none. That merge is what makes an unrelated settings
 * save safe — but a plain read-then-write would still be a TOCTOU: another
 * request (or another replica) can disconnect or rotate the key between the two
 * statements, and the unconditional write would then resurrect the removed
 * credential.
 *
 * So the merge and the persist are bound together: the row is merged against the
 * BYTES observed in this attempt and swapped in only while the stored row is
 * still byte-equal to them (`port.compareAndSwap`). A concurrent
 * write makes the swap a no-op, and the next attempt re-merges against the NEWER
 * row — so a save can never move the stored secret backwards. Row creation uses
 * INSERT-IF-ABSENT, which likewise cannot clobber a racing creator.
 *
 * `next` SHOULD be an {@link OpenAIConnectionRowUpdater} for any read-modify-
 * write. CAS alone protects the secret, not the rest of the row: a caller that
 * snapshots the row, then derives a fixed value from that snapshot, would still
 * clobber a concurrent change to any OTHER field — including an explicit
 * `loggingEnabled: false` opt-out, which is exactly the body-logging setting this
 * work exists to protect. Deriving the value INSIDE each attempt re-reads that
 * newer state instead of overwriting it. A fixed value is accepted only for a
 * write that genuinely does not depend on current state.
 *
 * @throws fail-closed when `CINATRA_ENCRYPTION_KEY` is missing/invalid and a
 *   plaintext key needs sealing — nothing is persisted on throw.
 * @throws when the retry budget is exhausted under pathological contention. That
 *   is deliberate: surfacing "try again" to the operator beats silently dropping
 *   the save or clobbering whoever won.
 */
export function writeSealedOpenAIConnectionRowVia(
  port: OpenAIConnectionMetadataPort,
  next: unknown | OpenAIConnectionRowUpdater,
  options?: { preserveExistingSecret?: boolean },
): void {
  for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt += 1) {
    const observedRaw = port.readRaw(OPENAI_CONNECTION_METADATA_KEY);
    const currentRaw =
      observedRaw === null
        ? null
        : parseRow(observedRaw);
    const value =
      typeof next === "function" ? (next as OpenAIConnectionRowUpdater)(currentRaw) : next;
    const nextRaw = JSON.stringify(
      prepareSealedOpenAIConnectionWrite(value, currentRaw, options),
    );

    if (observedRaw === null) {
      // No row yet. INSERT-IF-ABSENT is a no-op if a racing writer created one
      // first, in which case the next attempt merges against THEIR row.
      port.insertIfAbsent(OPENAI_CONNECTION_METADATA_KEY, JSON.parse(nextRaw) as unknown);
      if (port.readRaw(OPENAI_CONNECTION_METADATA_KEY) === nextRaw) {
        return;
      }
      continue;
    }

    if (
      port.compareAndSwap(OPENAI_CONNECTION_METADATA_KEY, nextRaw, observedRaw)
    ) {
      return;
    }
  }
  // Message carries the row key only — NEVER key material.
  throw new Error(
    `[openai-connection-secret] could not persist ${OPENAI_CONNECTION_METADATA_KEY}: ` +
      `the row changed under ${WRITE_ATTEMPTS} merge-and-swap attempts. Retry the save.`,
  );
}

/**
 * Best-effort lazy upgrade of a LEGACY plaintext row to a sealed row. No
 * migration file is involved — the same metadata KV column holds the JSON
 * either way.
 *
 * ATOMIC via a single conditional UPDATE: the sealed value lands ONLY while the
 * stored row is still byte-equal to the snapshot read here, so a concurrent
 * newer write (an operator rotating or disconnecting the key) is never clobbered
 * by a stale re-sealed snapshot. NON-THROWING by contract — a failed upgrade
 * must never break a read; the row simply stays legacy and the next write seals
 * it.
 */
export function upgradeLegacyOpenAIConnectionRowVia(port: OpenAIConnectionMetadataPort): void {
  try {
    const observedRaw = port.readRaw(OPENAI_CONNECTION_METADATA_KEY);
    if (observedRaw === null) return;
    const parsed = JSON.parse(observedRaw) as StoredOpenAIConnectionRow;
    const { value, sawLegacyPlaintext } = unsealOpenAIConnectionSecrets(parsed);
    if (!sawLegacyPlaintext) return;
    port.compareAndSwap(
      OPENAI_CONNECTION_METADATA_KEY,
      JSON.stringify(prepareSealedOpenAIConnectionWrite(value, parsed)),
      observedRaw,
    );
  } catch (error) {
    // Redacted: row + error CLASS only, NEVER key material.
    console.warn(
      `[openai-connection-secret] seal-on-read upgrade skipped for ` +
        `key=${OPENAI_CONNECTION_METADATA_KEY} — ` +
        `error=${error instanceof Error ? error.name : "unknown"}`,
    );
  }
}

// Encrypts the secret fields of connector_config:<id> rows. A connector of the image
// declares them in cinatra.secretSettingsFields, as `field` or `list[].field`; the
// generated map holds them, with the field of core's own Google sign-in row. A writer
// in core can name fields for its save, and a save keeps encrypted what the stored row
// holds encrypted. A read opens what is stored encrypted,
// leaves out a declared field that is neither text nor null, and answers the rest as it is
// stored. The row id and the place are the authenticated data of each value.

import { GENERATED_SECRET_SETTINGS } from "@/lib/generated/agent-bindings";
import { encryptSecret, decryptSecret } from "@/lib/instance-secrets";

/** The declared paths of a settings id in this image. */
export function secretFieldsFor(id: string): readonly string[] {
  return Object.hasOwn(GENERATED_SECRET_SETTINGS, id) ? GENERATED_SECRET_SETTINGS[id] : [];
}

/**
 * Binds a sealed value to its row and its place: `[field]`, or `[list, field]` in an
 * entry of a list. The second has a start of its own, so no name of a plain field
 * gives the same text.
 */
function aadFor(id: string, steps: readonly string[]): string {
  return steps.length > 1 ? `connector_config_entry:${JSON.stringify([id, ...steps])}` : `connector_config:${id}.${steps[0]}`;
}

/** The at-rest encrypted representation of a single secret field. */
export interface SealedSecretField {
  __enc: 1;
  ciphertext: string;
  iv: string;
}

/** Structural guard: the shape in which a secret field is stored. */
export function isSealed(value: unknown): value is SealedSecretField {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<SealedSecretField>;
  return (
    candidate.__enc === 1 &&
    typeof candidate.ciphertext === "string" &&
    typeof candidate.iv === "string"
  );
}

// Strip any extra properties before storing a sealed value.
function canonicalSealed(value: SealedSecretField): SealedSecretField {
  return { __enc: 1, ciphertext: value.ciphertext, iv: value.iv };
}

type Row = Record<string, unknown>;

function asRecord(value: unknown): Row | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Row;
}

function own(row: Row | null | undefined, key: string): unknown {
  return row && Object.hasOwn(row, key) ? row[key] : undefined;
}

function refused(id: string, path: string, reason = "it has the wrong form"): Error {
  return new Error(`[connector-config-secret] not saved: the value at connector_config:${id}.${path} was not accepted, ${reason}`);
}

/** The places of secret fields: the declared ones, those that a save names, and those that hold an encrypted value in the row it replaces. */
function secretPaths(id: string, named: readonly string[] = [], sealed: readonly (readonly string[])[] = []) {
  const places = [...[...secretFieldsFor(id), ...named].map((path) => path.split("[].")), ...sealed];
  const byKey = new Map(places.map((steps) => [JSON.stringify(steps), steps]));
  const paths = [...byKey.values()];
  return {
    paths,
    isSecret: (steps: readonly string[]) => byKey.has(JSON.stringify(steps)),
    isList: (steps: readonly string[]) => steps.length === 1 && paths.some((path) => path.length === 2 && path[0] === steps[0]),
  };
}

/**
 * The one walk over the places where a value can be encrypted: the fields of a row, `[field]`, and the fields of the
 * entries of its lists, `[list, field]`. A save, a read and the cache all take it, so they judge the same places.
 * `expected` are places that are visited also when the row lacks them. The result holds what `visit` answers and is a
 * new row; undefined leaves a field out. An entry that is no object is taken as it is.
 */
function mapPlaces(
  root: Row,
  expected: readonly (readonly string[])[],
  visit: (steps: readonly string[], value: unknown, entry?: Row) => unknown,
): Row {
  const fields = (row: Row, list: readonly string[], entry?: Row): Row => {
    const missing = expected.filter((steps) => steps.length === list.length + 1 && list.every((step, i) => step === steps[i]));
    const names = new Set([...Object.keys(row), ...missing.map((steps) => steps[list.length])]);
    const answers = [...names].map((name) => [name, visit([...list, name], own(row, name), entry)] as const);
    return Object.fromEntries(answers.filter(([, value]) => value !== undefined));
  };
  const answers = Object.entries(fields(root, [])).map(([head, value]) => {
    if (!Array.isArray(value)) return [head, value] as const;
    return [head, value.map((entry: unknown) => {
      const row = asRecord(entry);
      return row ? fields(row, [head], row) : entry;
    })] as const;
  });
  return Object.fromEntries(answers);
}

/** Whether a list with secret fields has its form: missing, null, or entries that are objects or null. */
function isEntryList(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  return Array.isArray(value) && value.every((entry) => entry === null || asRecord(entry) !== null);
}

// null removes the stored value; a blank or missing one keeps it, and a value that
// was stored plain is encrypted then. An encrypted value that is given has to open at
// this place; the stored one is kept without that.
function sealField(id: string, steps: readonly string[], given: unknown, stored: unknown): unknown {
  if (given === null) return undefined;
  const blank = given === undefined || given === "";
  const kept = blank && (isSealed(stored) || typeof stored === "string");
  const value = kept ? stored : given;
  if (value === undefined || value === "") return value;
  if (typeof value === "string") return { __enc: 1, ...encryptSecret(value, aadFor(id, steps)) } satisfies SealedSecretField;
  if (!isSealed(value)) throw refused(id, steps.join("[]."));
  if (!kept) {
    try {
      decryptSecret(value, aadFor(id, steps));
    } catch {
      throw refused(id, steps.join("[]."), "it cannot be opened");
    }
  }
  return canonicalSealed(value);
}

// The entries of a list by their text `id`, an empty one too. An id that two of them share names neither.
function entriesById(list: unknown): Map<string, Row | null> {
  const entries = new Map<string, Row | null>();
  for (const entry of Array.isArray(list) ? list : []) {
    const id = own(asRecord(entry), "id");
    if (typeof id === "string") entries.set(id, entries.has(id) ? null : (entry as Row));
  }
  return entries;
}

/** The entries of each list of a row, by id. A list is gone through once, however many fields ask for it. */
function entryIndex(row: Row | null): (head: string) => Map<string, Row | null> {
  const lists = new Map<string, Map<string, Row | null>>();
  return (head) => {
    const entries = lists.get(head) ?? entriesById(own(row, head));
    lists.set(head, entries);
    return entries;
  };
}

/**
 * Turns the settings of a caller into plain JSON. An object among them can fail while it is asked, and its error can
 * hold a value of the settings. So a sentence of our own takes its place, which names the settings id and, once one was read, the field.
 */
function plainSettings(id: string, incoming: unknown): unknown {
  let field: string | undefined;
  let isRoot = true;
  // JSON asks this for the settings first. It gets the same fields, which note their name when they are read.
  const noteField = (_key: string, value: unknown): unknown => {
    const root = isRoot ? asRecord(value) : null;
    isRoot = false;
    if (!root || [String, Number, Boolean, BigInt].some((boxed) => value instanceof boxed)) return value;
    const noted = Object.keys(root).map((name) => [name, { enumerable: true, get: () => root[(field = name)] }] as const);
    return Object.defineProperties(Object.create(null) as Row, Object.fromEntries(noted));
  };
  let text: string | undefined;
  try {
    text = JSON.stringify(incoming, noteField);
  } catch {
    // Refused below, like settings of which JSON makes nothing.
  }
  if (text !== undefined) return JSON.parse(text);
  const place = field === undefined ? "the settings connector_config:" + id : `the value at connector_config:${id}.${field}`;
  throw new Error(`[connector-config-secret] not saved: ${place} cannot be turned into plain JSON`);
}

/**
 * Answers, for the row that is stored, the value to store for a save: each declared or
 * named field is encrypted, and each field that the stored row holds encrypted; in a list
 * that is the field of every entry. An entry of a list is the same entry as the stored one
 * with its text `id`.
 *
 * The settings are turned into plain JSON here, once. Every answer is made of that alone,
 * so a save that has to try again does not ask the object of the caller again.
 *
 * @throws, itself or its answer, when the settings cannot be turned into plain JSON, when a value has the wrong form, or cannot be opened or encrypted, or when an
 *   encrypted value is given at a place that is not a secret one; the caller then stores nothing.
 */
export function sealedSave(id: string, incoming: unknown, named: readonly string[] = []): (currentRaw: unknown) => unknown {
  // Copied before the settings are asked, so nothing that runs then changes the names.
  const names = [...named];
  const plain = plainSettings(id, incoming);
  const root = asRecord(plain);
  const givenEntries = entryIndex(root);
  // A save that tries again also encrypts what the rows of its earlier tries held encrypted.
  let sealed: (readonly string[])[] = [];
  return (currentRaw) => {
    sealed = [...sealed, ...sealedPlaces(currentRaw)];
    const { paths, isSecret, isList } = secretPaths(id, names, sealed);
    if (!root) {
      if (paths.length > 0 && plain !== null) {
        throw new Error(`[connector-config-secret] not saved: the settings connector_config:${id} were not accepted, they have the wrong form`);
      }
      return plain;
    }
    const current = asRecord(currentRaw);
    const storedEntries = entryIndex(current);
    const storedEntry = (head: string, entry: Row): Row | null | undefined => {
      const entryId = own(entry, "id");
      if (typeof entryId !== "string" || !givenEntries(head).get(entryId)) return undefined;
      return storedEntries(head).get(entryId);
    };
    return mapPlaces(root, paths, (steps, value, entry) => {
      const [head, leaf] = steps;
      if (isSecret(steps)) return sealField(id, steps, value, entry ? own(storedEntry(head, entry), leaf) : own(current, head));
      if (isList(steps) && !isEntryList(value)) throw refused(id, head);
      if (isSealed(value)) throw refused(id, steps.join("[]."), "an encrypted value has no place there");
      return value;
    });
  };
}

/** `sealedSave` for one stored row. */
export function prepareSealedWrite(id: string, incoming: unknown, currentRaw: unknown, named?: readonly string[]): unknown {
  return sealedSave(id, incoming, named)(currentRaw);
}

/** Whether a stored row can be kept in the cache: every declared value is encrypted, blank or missing. */
export function isSealedRow(id: string, stored: unknown): boolean {
  const { paths, isSecret, isList } = secretPaths(id);
  if (paths.length === 0 || stored === undefined || stored === null) return true;
  const root = asRecord(stored);
  if (!root) return false;
  let sealed = true;
  mapPlaces(root, [], (steps, value) => {
    if (isSecret(steps)) sealed &&= value === null || value === "" || (isSealed(value) && Object.keys(value).length === 3);
    else if (isList(steps)) sealed &&= isEntryList(value);
    return value;
  });
  return sealed;
}

/** The places of a row that hold an encrypted value, of those that a read opens. */
function sealedPlaces(stored: unknown): (readonly string[])[] {
  const places: (readonly string[])[] = [];
  mapPlaces(asRecord(stored) ?? {}, [], (steps, value) => {
    if (isSealed(value)) places.push(steps);
    return value;
  });
  return places;
}

/** Whether a row holds an encrypted value at a place that a read opens. */
export function hasSealedField(stored: unknown): boolean {
  return sealedPlaces(stored).length > 0;
}

export interface UnsealResult {
  value: unknown;
  /** A stored secret could not be decrypted, or a declared one is no text; it is left out. */
  decryptFailed: boolean;
}

/**
 * Opens every encrypted field of a row and of the entries of its lists. A declared field that
 * holds neither text, null nor an encrypted value counts as missing. Every reader of a row with
 * declared fields takes this answer.
 */
export function unsealSecretFields(id: string, value: unknown): UnsealResult {
  const root = asRecord(value);
  if (!root) return { value, decryptFailed: false };
  const { isSecret } = secretPaths(id);
  let decryptFailed = false;
  // Leave a value out without logging its contents.
  const drop = (steps: readonly string[]) => {
    decryptFailed = true;
    console.warn(`[connector-config-secret] dropping unreadable secret at read: connector_config:${id}.${steps.join("[].")}`);
  };
  const opened = mapPlaces(root, [], (steps, field) => {
    if (!isSealed(field)) return field === null || typeof field === "string" || !isSecret(steps) ? field : drop(steps);
    try {
      return decryptSecret(field, aadFor(id, steps));
    } catch {
      return drop(steps);
    }
  });
  return { value: opened, decryptFailed };
}

// =============================================================================
// The `openai_connection` metadata row (cinatra#2581)
// =============================================================================
//
// The single-secret `openai_connection` row is sealed with the same AES-256-GCM
// codec, `{__enc,ciphertext,iv}` shape and field-scoped AAD binding as the
// connector settings above. Its save differs: it drops a value of the wrong form
// and keeps the stored one on null. It lives HERE, beside the shared `isSealed` /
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

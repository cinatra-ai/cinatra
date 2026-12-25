// What an extension may put on the usage ledger through `ctx.telemetry`
// (cinatra#5066).
//
// The object an extension passes is its own code: a getter can throw or answer
// differently each time, and the object can change after the call. So the host
// reads each field its own contract declares for the event's kind once, by name,
// at the call, and builds its own event. Nothing else of the object is read,
// copied or logged.
//
// Two things are the host's to say, for every kind:
//   - the key the ledger stores. Its index is unique over all rows, so a key an
//     extension could choose freely could make another row disappear. The stored
//     key names the kind and the package first; see `storedKey`;
//   - the kind. Only the kinds the SDK declares are taken.
//
// A `service` event also carries its own cost, so its fields are checked, and
// its provider is the package name the host loaded the extension under.

import { createHash } from "node:crypto";
import type { HostServiceUsageEvent } from "@cinatra-ai/sdk-extensions";
import type {
  ApolloUsageEvent,
  LlmUsageEvent,
  ServiceUsageEvent,
} from "@cinatra-ai/metric-usage-api";

const OPERATION_MAX = 200;
const UNIT_MAX = 64;
const AGENT_LABEL_MAX = 200;
const IDEMPOTENCY_KEY_MAX = 200;

/** `usage_events.cost_usd` is numeric(12,8): four digits before the point. */
const COST_USD_LIMIT = 10_000;

const EARLIEST_MS = Date.UTC(2000, 0, 1);
/** Room for the clock of an outside service that runs ahead. */
const AHEAD_MAX_MS = 24 * 60 * 60 * 1000;

const ISO_INSTANT =
  /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d{1,9})?)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)$/;

/**
 * The longest key stored in clear, in UTF-8 bytes. The unique index refuses an
 * entry of more than 2,704 bytes, and a refused entry loses the event.
 */
const STORED_KEY_MAX_BYTES = 1024;

/**
 * The key the ledger stores for `key` of the extension `packageName`:
 *   `<kind>:<package name>:<key>`                      while that fits the bound,
 *   `<kind>#sha256:<package name>:<SHA-256 of the key>` for a longer one.
 * The same key always gives the same answer. A package name holds no colon and
 * a kind no `#`, so neither form can equal the other, or a key of another kind
 * or package; core's own rows start in other ways. A package name is at most
 * 511 bytes (two folder names of at most 255), so the second form always fits.
 */
function storedKey(kind: string, packageName: string, key: string): string {
  const clear = `${kind}:${packageName}:${key}`;
  if (Buffer.byteLength(clear, "utf8") <= STORED_KEY_MAX_BYTES) return clear;
  return `${kind}#sha256:${packageName}:${createHash("sha256").update(key, "utf8").digest("hex")}`;
}

/**
 * The fields per kind; the type makes a missing or extra name an error. `false`
 * marks a field that recording the event can do without: when it cannot be
 * read, it is left out and the event is kept.
 */
type Fields<Event> = Record<Exclude<keyof Event, "source">, boolean>;

const LLM_FIELDS: Fields<LlmUsageEvent> = {
  provider: true,
  model: true,
  operation: true,
  agentLabel: true,
  skillLabel: true,
  inputTokens: true,
  outputTokens: true,
  cachedInputTokens: true,
  reasoningOutputTokens: true,
  cacheReadInputTokens: true,
  cacheCreationInputTokens: true,
  idempotencyKey: true,
  occurredAt: true,
  requestedProvider: true,
  effectiveProvider: true,
  imageCount: false,
  imagePromptTokensReported: false,
};
const APOLLO_FIELDS: Fields<ApolloUsageEvent> = {
  operation: true,
  agentLabel: true,
  requestCount: false,
  resultCount: false,
  creditsConsumed: true,
  idempotencyKey: true,
  occurredAt: true,
};
const SERVICE_FIELDS: Fields<HostServiceUsageEvent> = {
  operation: true,
  unit: true,
  quantity: true,
  costUsd: true,
  agentLabel: true,
  idempotencyKey: true,
  occurredAt: true,
};
const FIELDS_BY_KIND = new Map<unknown, Record<string, boolean>>([
  ["llm", LLM_FIELDS],
  ["apollo", APOLLO_FIELDS],
  ["service", SERVICE_FIELDS],
]);

/** `max` counts characters as Unicode code points, at most two units each. */
function isText(value: unknown, max: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 2 * max &&
    [...value].length <= max &&
    value === value.trim() &&
    // Control characters, and half of a surrogate pair, which is stored as
    // another character than the one sent.
    !/[\p{Cc}\p{Cs}]/u.test(value)
  );
}

function isAmount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isInstant(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const day = ISO_INSTANT.exec(value)?.[1];
  if (day === undefined) return false;
  // `Date` turns 29 February of an ordinary year into 1 March; a day that
  // exists prints back as itself.
  const midnight = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== day) return false;
  const at = Date.parse(value);
  return at >= EARLIEST_MS && at <= Date.now() + AHEAD_MAX_MS;
}

export type ExtensionUsageReading =
  | { ok: true; event: LlmUsageEvent | ApolloUsageEvent | ServiceUsageEvent }
  /** `field` is the first field that breaks its rule; never the value. */
  | { ok: false; field: string };

/** Read the event the extension `packageName` emitted. Never throws. */
export function readExtensionUsageEvent(
  packageName: string,
  emitted: unknown,
): ExtensionUsageReading {
  let field = "source";
  let source: unknown;
  const read: Record<string, unknown> = {};
  try {
    const given = emitted as Record<string, unknown>;
    source = given.source;
    const fields = FIELDS_BY_KIND.get(source);
    if (fields === undefined) return { ok: false, field };
    for (const [name, needed] of Object.entries(fields)) {
      field = name;
      try {
        const value = given[name];
        if (value !== undefined) read[name] = value;
      } catch (err) {
        if (needed) throw err;
      }
    }
  } catch {
    return { ok: false, field };
  }

  if (source !== "service") {
    // The standing kinds keep their own rules: only the key is looked at.
    // A number or a boolean was stored as its text and still is. An object is
    // refused: the text it is stored as is its own code's to choose.
    const key = read.idempotencyKey;
    if (!["string", "number", "bigint", "boolean"].includes(typeof key)) {
      return { ok: false, field: "idempotencyKey" };
    }
    return {
      ok: true,
      event: {
        ...read,
        source,
        idempotencyKey: storedKey(String(source), packageName, String(key)),
      } as LlmUsageEvent | ApolloUsageEvent,
    };
  }

  const { operation, unit, quantity, costUsd, occurredAt } = read;
  const agentLabel = read.agentLabel ?? null;
  if (!isText(operation, OPERATION_MAX)) return { ok: false, field: "operation" };
  if (!isText(unit, UNIT_MAX)) return { ok: false, field: "unit" };
  if (!isAmount(quantity) || quantity > Number.MAX_SAFE_INTEGER) {
    return { ok: false, field: "quantity" };
  }
  // The limit is compared after rounding: 9999.999999999 rounds up to it.
  if (
    costUsd !== null &&
    !(isAmount(costUsd) && Number(costUsd.toFixed(8)) < COST_USD_LIMIT)
  ) {
    return { ok: false, field: "costUsd" };
  }
  if (agentLabel !== null && !isText(agentLabel, AGENT_LABEL_MAX)) {
    return { ok: false, field: "agentLabel" };
  }
  if (!isText(read.idempotencyKey, IDEMPOTENCY_KEY_MAX)) {
    return { ok: false, field: "idempotencyKey" };
  }
  if (!isInstant(occurredAt)) return { ok: false, field: "occurredAt" };

  return {
    ok: true,
    event: {
      source: "service",
      provider: packageName,
      operation,
      unit,
      // `+ 0` turns a negative zero into zero.
      quantity: quantity + 0,
      costUsd: costUsd === null ? null : costUsd + 0,
      agentLabel,
      idempotencyKey: storedKey("service", packageName, read.idempotencyKey),
      occurredAt,
    },
  };
}

// What an extension may put on the usage ledger through `ctx.telemetry`
// (cinatra#5066).
//
// The object an extension passes is its own code: a getter can throw or answer
// differently each time, and the object can change after the call. So the host
// reads each DECLARED field of the event's kind once, by name, at the call, and
// builds its own event. Nothing else of the object is read, copied or logged.
//
// Two things are the host's to say, for every kind:
//   - the key the ledger stores. Its index is unique over all rows, so a key an
//     extension could choose freely could make another row disappear. The stored
//     key is `<kind>:<package name>:<the extension's key>`; a package name holds
//     no colon, and core's own rows use other forms;
//   - the kind. Only the kinds the SDK declares are taken.
//
// A `service` event also carries its own cost, so its fields are checked, and
// its provider is the package name the host loaded the extension under.

import type {
  HostApolloUsageEvent,
  HostLlmUsageEvent,
  HostServiceUsageEvent,
  HostUsageEvent,
} from "@cinatra-ai/sdk-extensions";
import type { ServiceUsageEvent } from "@cinatra-ai/metric-usage-api";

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

/** The declared fields per kind; the type makes a missing or extra name an error. */
type Fields<Event> = Record<Exclude<keyof Event, "source">, true>;

const LLM_FIELDS: Fields<HostLlmUsageEvent> = {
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
};
const APOLLO_FIELDS: Fields<HostApolloUsageEvent> = {
  operation: true,
  agentLabel: true,
  requestCount: true,
  resultCount: true,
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
const FIELDS_BY_KIND = new Map<unknown, Record<string, true>>([
  ["llm", LLM_FIELDS],
  ["apollo", APOLLO_FIELDS],
  ["service", SERVICE_FIELDS],
]);

function isText(value: unknown, max: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= max &&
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
  | { ok: true; event: Exclude<HostUsageEvent, HostServiceUsageEvent> | ServiceUsageEvent }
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
    for (field of Object.keys(fields)) {
      const value = given[field];
      if (value !== undefined) read[field] = value;
    }
  } catch {
    return { ok: false, field };
  }

  // Every kind: a key that is not a text would not be the key that is stored.
  if (typeof read.idempotencyKey !== "string") return { ok: false, field: "idempotencyKey" };
  const idempotencyKey = `${String(source)}:${packageName}:${read.idempotencyKey}`;

  if (source !== "service") {
    // The standing kinds keep their own rules: nothing but the key is checked.
    return {
      ok: true,
      event: { ...read, source, idempotencyKey } as Exclude<HostUsageEvent, HostServiceUsageEvent>,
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
      idempotencyKey,
      occurredAt,
    },
  };
}

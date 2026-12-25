// What an extension may put on the usage bus through `ctx.telemetry`
// (cinatra#5066).
//
// The object an extension passes is its own code: a getter can throw or answer
// differently each time, and the object can change after the call. So the host
// reads the source once, at the call, and only a source that the SDK declares
// goes on:
//   - a `service` event, a billed call with its cost. The host reads each
//     declared field once, checks it and builds its own event. This is the only
//     place that makes an `extension-service` event;
//   - an `llm` or `apollo` event passes unchecked, as before, with its source
//     fixed to the one read here.

import { createHash } from "node:crypto";
import type { HostServiceUsageEvent, HostUsageEvent } from "@cinatra-ai/sdk-extensions";
import type { ServiceUsageEvent, UsageEvent } from "@cinatra-ai/metric-usage-api";
import { z } from "zod";

const OPERATION_MAX = 200;
const UNIT_MAX = 64;
const AGENT_LABEL_MAX = 200;
const IDEMPOTENCY_KEY_MAX = 200;

/** `usage_events.cost_usd` is numeric(12,8): four digits before the point. */
const COST_USD_LIMIT = 10_000;

const EARLIEST_MS = Date.UTC(2000, 0, 1);
/** Room for the clock of an outside service that runs ahead. */
const AHEAD_MAX_MS = 24 * 60 * 60 * 1000;

/** The forms `occurredAt` may have: a date that exists, a time and a zone. */
const INSTANT = z.string().datetime({ offset: true });

/** The sources an extension may send; the type makes a missing or extra one an error. */
const SOURCES: Record<HostUsageEvent["source"], true> = { llm: true, apollo: true, service: true };

/** The declared fields; the type makes a missing or extra name an error. */
const FIELDS: Record<Exclude<keyof HostServiceUsageEvent, "source">, true> = {
  operation: true,
  unit: true,
  quantity: true,
  costUsd: true,
  agentLabel: true,
  idempotencyKey: true,
  occurredAt: true,
};

/**
 * The key the ledger stores: a digest over the package and the key it gave. The
 * ledger's index is unique over the keys of all rows, and an older row may hold
 * any text, so no readable form is free of them.
 */
function ledgerKey(packageName: string, key: string): string {
  const named = JSON.stringify(["cinatra:service-usage-event:v1", packageName, key]);
  return createHash("sha256").update(named, "utf8").digest("hex");
}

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
  if (!INSTANT.safeParse(value).success) return false;
  const at = Date.parse(value as string);
  return at >= EARLIEST_MS && at <= Date.now() + AHEAD_MAX_MS;
}

export type UsageReading<Event extends UsageEvent = UsageEvent> =
  | { ok: true; event: Event }
  /** `field` is the first field that breaks its rule; never the value. */
  | { ok: false; field: string };

/** Read the usage event the extension `packageName` emitted. Never throws. */
export function readExtensionUsageEvent(packageName: string, emitted: unknown): UsageReading {
  let source: unknown;
  try {
    source = (emitted as HostUsageEvent).source;
  } catch {
    return { ok: false, field: "source" };
  }
  if (typeof source !== "string" || !Object.hasOwn(SOURCES, source)) {
    return { ok: false, field: "source" };
  }
  if (source === "service") return readServiceUsageEvent(packageName, emitted as HostServiceUsageEvent);
  // Every other field is still the extension's own object answering.
  return { ok: true, event: Object.create(emitted as object, { source: { value: source, enumerable: true } }) };
}

function readServiceUsageEvent(
  packageName: string,
  emitted: HostServiceUsageEvent,
): UsageReading<ServiceUsageEvent> {
  let field = "";
  const read: Record<string, unknown> = {};
  try {
    for (field of Object.keys(FIELDS)) {
      read[field] = (emitted as Record<string, unknown>)[field];
    }
  } catch {
    return { ok: false, field };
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
      source: "extension-service",
      // The name the host loaded the extension under, whatever the event says.
      provider: packageName,
      operation,
      unit,
      // `+ 0` turns a negative zero into zero.
      quantity: quantity + 0,
      costUsd: costUsd === null ? null : costUsd + 0,
      agentLabel,
      idempotencyKey: ledgerKey(packageName, read.idempotencyKey),
      occurredAt,
    },
  };
}

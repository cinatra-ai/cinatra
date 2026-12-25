// A billed call that an extension reports through `ctx.telemetry` together with
// its cost (cinatra#5066). Every other usage event passes the host unread.
//
// The object an extension passes is its own code: a getter can throw or answer
// differently each time, and the object can change after the call. So the host
// reads each field the SDK declares once, by name, at the call, checks it and
// builds its own event. Nothing else of the object is read, copied or logged.

import { createHash } from "node:crypto";
import type { HostServiceUsageEvent } from "@cinatra-ai/sdk-extensions";
import type { ServiceUsageEvent } from "@cinatra-ai/metric-usage-api";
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

/** Whether `emitted` is a service event. Never throws. */
export function isServiceUsageEvent(emitted: unknown): emitted is HostServiceUsageEvent {
  try {
    return (emitted as HostServiceUsageEvent).source === "service";
  } catch {
    return false;
  }
}

export type ServiceUsageReading =
  | { ok: true; event: ServiceUsageEvent }
  /** `field` is the first field that breaks its rule; never the value. */
  | { ok: false; field: string };

/** Read the service event the extension `packageName` emitted. Never throws. */
export function readServiceUsageEvent(
  packageName: string,
  emitted: HostServiceUsageEvent,
): ServiceUsageReading {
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

// The boundary check of a `source: "service"` usage event (cinatra#5066): a
// billed call that an extension reports together with its cost.
//
// The extension states what the call cost; the host states who reported it. So
// `provider` is always the package name the host loaded the extension under,
// and a provider the event carries is not read.

import type { ServiceUsageEvent } from "@cinatra-ai/metric-usage-api";

const OPERATION_MAX = 200;
const UNIT_MAX = 64;
const AGENT_LABEL_MAX = 200;
const IDEMPOTENCY_KEY_MAX = 200;

/** `usage_events.cost_usd` is numeric(12,8): four digits before the point. */
const COST_USD_LIMIT = 10_000;

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;

function isText(value: unknown, max: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= max &&
    value === value.trim() &&
    !/\p{Cc}/u.test(value)
  );
}

function isAmount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export type ServiceUsageReading =
  | { ok: true; event: ServiceUsageEvent }
  /** `field` is the first field that breaks its rule; never the value. */
  | { ok: false; field: string };

/** Read the event `packageName` emitted. `raw` is a plain copy of it. */
export function readServiceUsageEvent(
  packageName: string,
  raw: Record<string, unknown>,
): ServiceUsageReading {
  const { operation, unit, quantity, costUsd, idempotencyKey, occurredAt } = raw;
  const agentLabel = raw.agentLabel ?? null;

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
  if (!isText(idempotencyKey, IDEMPOTENCY_KEY_MAX)) {
    return { ok: false, field: "idempotencyKey" };
  }
  if (
    typeof occurredAt !== "string" ||
    !ISO_INSTANT.test(occurredAt) ||
    Number.isNaN(Date.parse(occurredAt))
  ) {
    return { ok: false, field: "occurredAt" };
  }

  return {
    ok: true,
    event: {
      source: "service",
      provider: packageName,
      operation,
      unit,
      quantity,
      costUsd,
      agentLabel,
      // The ledger's key is unique over all producers, so one extension's key
      // must not hide a row of another.
      idempotencyKey: `service:${packageName}:${idempotencyKey}`,
      occurredAt,
    },
  };
}

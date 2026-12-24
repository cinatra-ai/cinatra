/**
 * cinatra#5066 — a `source: "service"` event carries its own cost, and that
 * cost is what `usage_events` stores. No price table is read.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const insertUsageEvent = vi.fn<(row: Record<string, unknown>) => Promise<void>>();
const price = vi.hoisted(() => vi.fn(() => 99));

vi.mock("../src/store", () => ({
  insertUsageEvent: (row: Record<string, unknown>) => insertUsageEvent(row),
}));
vi.mock("../src/pricing", () => ({
  computeLlmCostUsd: price,
  computeApolloCostUsd: price,
  computeImageCostUsd: price,
}));

import { emitUsageEvent, type ServiceUsageEvent } from "@cinatra-ai/metric-contracts";
import { startUsageEventSubscriber } from "../src/event-subscriber";

const event = (over: Partial<ServiceUsageEvent> = {}): ServiceUsageEvent => ({
  source: "service",
  provider: "@acme/lookup-connector",
  operation: "company_lookup",
  unit: "credit",
  quantity: 3,
  costUsd: 0.125,
  agentLabel: "research-agent",
  idempotencyKey: "service:@acme/lookup-connector:call-1",
  occurredAt: "2026-12-24T10:00:00.000Z",
  ...over,
});

async function storedRow(over?: Partial<ServiceUsageEvent>) {
  emitUsageEvent(event(over));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(insertUsageEvent).toHaveBeenCalledTimes(1);
  return insertUsageEvent.mock.calls[0]![0];
}

beforeEach(() => {
  insertUsageEvent.mockReset().mockResolvedValue(undefined);
  price.mockClear();
  startUsageEventSubscriber(); // internally idempotent
});

describe("a service event becomes a usage_events row with the cost it carries", () => {
  it("stores the stated cost under the provider and the agent of the event", async () => {
    const row = await storedRow();
    expect(row).toEqual({
      id: expect.any(String),
      occurredAt: new Date("2026-12-24T10:00:00.000Z"),
      source: "service",
      provider: "@acme/lookup-connector",
      model: null,
      operation: "company_lookup",
      agentLabel: "research-agent",
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      reasoningOutputTokens: 0,
      creditsConsumed: 0,
      costUsd: "0.12500000",
      idempotencyKey: "service:@acme/lookup-connector:call-1",
    });
    expect(price).not.toHaveBeenCalled();
  });

  it("stores a stated zero as zero and an unknown cost as unknown", async () => {
    expect((await storedRow({ costUsd: 0 })).costUsd).toBe("0.00000000");
    insertUsageEvent.mockClear();
    expect((await storedRow({ costUsd: null })).costUsd).toBeNull();
  });
});

/**
 * cinatra#5066 — an extension reports a billed call together with its cost
 * through `ctx.telemetry.emitUsage`. The host names the provider, checks the
 * event at the call, and drops and counts a malformed one.
 *
 * The event leaves the host through the real `createExtensionHostContext`; only
 * the emitter behind it is replaced.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const emitted = vi.hoisted(() => vi.fn());
vi.mock("@cinatra-ai/metric-usage-api", () => ({ emitUsageEvent: emitted }));

import type { HostUsageEvent } from "@cinatra-ai/sdk-extensions";
import { createExtensionHostContext } from "@/lib/extension-host-context";

const PKG = "@acme/lookup-connector";

const valid = {
  source: "service",
  operation: "company_lookup",
  unit: "credit",
  quantity: 3,
  costUsd: 0.125,
  agentLabel: "research-agent",
  idempotencyKey: "call-1",
  occurredAt: "2026-12-24T10:00:00.000Z",
} as const;

const telemetry = (packageName = PKG) =>
  createExtensionHostContext(packageName, ["telemetry"]).telemetry;
const emit = (event: unknown, packageName?: string) =>
  telemetry(packageName).emitUsage(event as HostUsageEvent);

/** The emitter is loaded with a dynamic import; let it settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

/**
 * Emit one event and answer what left the host. One at a time: vitest gives a
 * second import of a mocked module in the same tick the unmocked one.
 */
async function sent(event: unknown, packageName?: string) {
  emitted.mockClear();
  emit(event, packageName);
  await vi.waitFor(() => expect(emitted).toHaveBeenCalledTimes(1));
  return emitted.mock.calls[0]![0];
}

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  emitted.mockReset();
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => warn.mockRestore());

/** The counts the host logged for dropped events. */
const drops = () =>
  warn.mock.calls
    .map((call: unknown[]) => call.at(-1) as { field?: string; dropped?: number })
    .filter((fields) => fields?.dropped !== undefined);

describe("a well-formed service event", () => {
  it("is recorded under the emitting extension, whatever provider it names", async () => {
    expect(await sent({ ...valid, provider: "@other/connector", extra: 1 })).toEqual({
      ...valid,
      provider: PKG,
      idempotencyKey: `service:${PKG}:call-1`,
    });
  });

  it("keeps the same call key of two extensions apart", async () => {
    const first = await sent(valid);
    const second = await sent(valid, "@acme/other-connector");
    expect(second.idempotencyKey).not.toBe(first.idempotencyKey);
  });

  it("may state a zero cost, an unknown cost, the largest cost and no agent", async () => {
    expect(await sent({ ...valid, costUsd: 0, quantity: 0, agentLabel: undefined })).toMatchObject({
      costUsd: 0,
      agentLabel: null,
      provider: PKG,
    });
    expect(await sent({ ...valid, costUsd: null })).toMatchObject({ costUsd: null, provider: PKG });
    expect(await sent({ ...valid, costUsd: 9999.99999999 })).toMatchObject({
      costUsd: 9999.99999999,
      provider: PKG,
    });
  });
});

describe("a malformed service event", () => {
  const malformed: Array<[field: string, what: string, value: unknown]> = [
    ["costUsd", "missing", undefined],
    ["costUsd", "a text", "0.5"],
    ["costUsd", "negative", -0.01],
    ["costUsd", "not a number", Number.NaN],
    ["costUsd", "infinite", Number.POSITIVE_INFINITY],
    ["costUsd", "too large for the ledger", 10_000],
    ["costUsd", "too large once rounded", 9999.999999999],
    ["quantity", "missing", undefined],
    ["quantity", "negative", -1],
    ["quantity", "not a number", Number.NaN],
    ["quantity", "beyond exact numbers", 1e300],
    ["unit", "missing", undefined],
    ["unit", "empty", ""],
    ["unit", "untrimmed", " credit"],
    ["unit", "too long", "u".repeat(65)],
    ["operation", "a text with a control character", "a\u0000b"],
    ["operation", "too long", "o".repeat(201)],
    ["agentLabel", "not a text", 7],
    ["agentLabel", "too long", "a".repeat(201)],
    ["idempotencyKey", "missing", undefined],
    ["idempotencyKey", "too long", "k".repeat(201)],
    ["occurredAt", "not a date", "yesterday"],
    ["occurredAt", "without a time zone", "2026-12-24T10:00:00"],
    ["occurredAt", "an impossible date", "2026-13-24T10:00:00Z"],
  ];

  it.each(malformed)("is dropped without a throw when %s is %s", async (field, _what, value) => {
    expect(() => emit({ ...valid, [field]: value })).not.toThrow();
    await settle();
    expect(emitted).not.toHaveBeenCalled();
    expect(drops()).toEqual([{ field, dropped: expect.any(Number) }]);
  });

  it("is counted per extension", () => {
    emit({ ...valid, unit: "" }, "@acme/counted-connector");
    emit({ ...valid, quantity: -1 }, "@acme/counted-connector");
    emit({ ...valid, unit: "" }, "@acme/second-connector");
    expect(drops().map((d) => d.dropped)).toEqual([1, 2, 1]);
  });

  it("is dropped when it cannot be read", async () => {
    const unreadable = {
      get source(): string {
        throw new Error("no");
      },
    };
    expect(() => emit(unreadable, "@acme/unreadable-connector")).not.toThrow();
    await settle();
    expect(emitted).not.toHaveBeenCalled();
    expect(drops()).toHaveLength(1);
  });
});

describe("the check cannot be passed by a later change", () => {
  it("sends the event as it was at the call", async () => {
    const event: Record<string, unknown> = { ...valid };
    emit(event);
    event.costUsd = -5;
    event.provider = "@other/connector";
    await vi.waitFor(() => expect(emitted).toHaveBeenCalledTimes(1));
    expect(emitted.mock.calls[0]![0]).toMatchObject({ costUsd: 0.125, provider: PKG });
  });
});

describe("the standing events", () => {
  // red-first-pin: pass through as they are
  it("pass through as they are", async () => {
    const standing = {
      source: "apollo",
      operation: "people_search",
      agentLabel: null,
      requestCount: 1,
      resultCount: 2,
      creditsConsumed: 0,
      idempotencyKey: "a",
      occurredAt: "2026-12-24T10:00:00.000Z",
    };
    expect(await sent(standing)).toEqual(standing);
    expect(drops()).toEqual([]);
  });
});

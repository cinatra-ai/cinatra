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
    ["quantity", "a text", "3"],
    ["quantity", "a big integer", BigInt(3)],
    ["costUsd", "a text with an exponent", "1e-3"],
    ["unit", "missing", undefined],
    ["unit", "empty", ""],
    ["unit", "untrimmed", " credit"],
    ["unit", "too long", "u".repeat(65)],
    ["operation", "a text with a control character", "a\u0000b"],
    ["operation", "too long", "o".repeat(201)],
    ["unit", "half a surrogate pair", "\ud800"],
    ["agentLabel", "not a text", 7],
    ["agentLabel", "too long", "a".repeat(201)],
    ["idempotencyKey", "missing", undefined],
    ["idempotencyKey", "too long", "k".repeat(201)],
    ["occurredAt", "not a date", "yesterday"],
    ["occurredAt", "without a time zone", "2026-12-24T10:00:00"],
    ["occurredAt", "in a month that does not exist", "2026-13-24T10:00:00Z"],
    ["occurredAt", "29 February of an ordinary year", "2026-02-29T10:00:00Z"],
    ["occurredAt", "31 April with an offset", "2026-04-31T10:00:00+02:00"],
    ["occurredAt", "at hour 24", "2026-12-23T24:00:00Z"],
    ["occurredAt", "with an impossible offset", "2026-12-24T10:00:00+99:00"],
    ["occurredAt", "before the year 2000", "1999-12-31T23:59:59Z"],
    ["occurredAt", "more than a day ahead", new Date(Date.now() + 25 * 3_600_000).toISOString()],
    ["occurredAt", "a number", 1_766_570_400_000],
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

  it("is dropped when a field the host needs cannot be read", async () => {
    const pkg = "@acme/unreadable-connector";
    const throwing = (field: string) =>
      Object.defineProperty({ ...valid }, field, {
        enumerable: true,
        get() {
          throw new Error("no");
        },
      });
    expect(() => emit(throwing("source"), pkg)).not.toThrow();
    expect(() => emit(throwing("unit"), pkg)).not.toThrow();
    expect(() => emit(null, pkg)).not.toThrow();
    await settle();
    expect(emitted).not.toHaveBeenCalled();
    expect(drops()).toEqual([
      { field: "source", dropped: 1 },
      { field: "unit", dropped: 2 },
      { field: "source", dropped: 3 },
    ]);
  });
});

describe("a valid date and amount", () => {
  it("may be 29 February of a leap year, carry an offset and state exponent forms", async () => {
    for (const occurredAt of ["2024-02-29T10:00:00Z", "2026-12-24T10:00+05:30", "2026-12-24T10:00:00.123456789Z"]) {
      expect(await sent({ ...valid, occurredAt })).toMatchObject({ occurredAt, provider: PKG });
    }
    expect(await sent({ ...valid, costUsd: 1e-3, quantity: 1.5e3 })).toMatchObject({
      costUsd: 0.001,
      quantity: 1500,
      provider: PKG,
    });
  });

  it("is never a negative zero", async () => {
    const event = await sent({ ...valid, costUsd: -0, quantity: -0 });
    expect(Object.is(event.costUsd, 0) && Object.is(event.quantity, 0)).toBe(true);
  });
});

/** One valid event of each kind an extension may emit. */
const llm = {
  source: "llm",
  provider: "openai",
  model: "acme-large",
  operation: "generate",
  agentLabel: null,
  skillLabel: null,
  inputTokens: 1,
  outputTokens: 2,
  cachedInputTokens: 0,
  reasoningOutputTokens: 0,
  cacheReadInputTokens: 4,
  cacheCreationInputTokens: 5,
  requestedProvider: "gemini",
  effectiveProvider: "openai",
  idempotencyKey: "call-1",
  occurredAt: "2026-12-24T10:00:00.000Z",
};
const apollo = {
  source: "apollo",
  operation: "people_search",
  agentLabel: null,
  requestCount: 1,
  resultCount: 2,
  creditsConsumed: 0,
  idempotencyKey: "call-1",
  occurredAt: "2026-12-24T10:00:00.000Z",
};
const kinds: Array<[kind: string, event: Record<string, unknown>]> = [
  ["llm", llm],
  ["apollo", apollo],
  ["service", { ...valid }],
];

describe("every kind of event", () => {
  it.each(kinds)("%s: an extension cannot choose a key of another extension or kind", async (kind, event) => {
    const foreign = `service:${PKG}:call-1`;
    const taken = (await sent(valid)).idempotencyKey;
    const { idempotencyKey } = await sent({ ...event, idempotencyKey: foreign }, "@acme/other-connector");
    expect(idempotencyKey).toBe(`${kind}:@acme/other-connector:${foreign}`);
    expect(idempotencyKey).not.toBe(taken);
  });

  it.each(kinds)("%s: the same key again gives the same stored key", async (kind, event) => {
    const first = (await sent(event)).idempotencyKey;
    expect(first).toBe(`${kind}:${PKG}:call-1`);
    expect((await sent(event)).idempotencyKey).toBe(first);
  });

  it.each(kinds)("%s: a key that is not a text is dropped", async (_kind, event) => {
    emit({ ...event, idempotencyKey: { toPostgres: () => `service:${PKG}:call-1` } });
    await settle();
    expect(emitted).not.toHaveBeenCalled();
    expect(drops()).toEqual([{ field: "idempotencyKey", dropped: expect.any(Number) }]);
  });

  it.each(kinds)("%s: a field that is not declared is never read", async (_kind, event) => {
    const touched = vi.fn();
    const given: Record<string, unknown> = { ...event };
    for (const name of ["undeclared", ...(event.source === "llm" ? [] : ["provider"])]) {
      Object.defineProperty(given, name, {
        enumerable: true,
        get() {
          touched(name);
          throw new Error("no");
        },
      });
    }
    expect(await sent(given)).not.toHaveProperty("undeclared");
    expect(touched).not.toHaveBeenCalled();
  });

  it.each(kinds)("%s: fields given by inherited getters arrive", async (kind, event) => {
    const proto = {};
    for (const [name, value] of Object.entries(event)) {
      Object.defineProperty(proto, name, { get: () => value });
    }
    expect(await sent(Object.create(proto))).toMatchObject({
      ...event,
      idempotencyKey: `${kind}:${PKG}:call-1`,
    });
  });

  it("is one the SDK declares: another kind is dropped", async () => {
    emit({ source: "graphiti", provider: "openai", operation: "episode", idempotencyKey: "x", occurredAt: valid.occurredAt });
    await settle();
    expect(emitted).not.toHaveBeenCalled();
    expect(drops()).toEqual([{ field: "source", dropped: expect.any(Number) }]);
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
  it("arrive with every declared field as given, under the key the host builds", async () => {
    for (const event of [llm, apollo]) {
      expect(await sent(event)).toEqual({ ...event, idempotencyKey: `${event.source}:${PKG}:call-1` });
    }
    expect(drops()).toEqual([]);
  });
});

/**
 * cinatra#5066: core prices a call from what the model's own connector states
 * (`readPricing` on its provider surface). Order of the sources: the price a
 * person entered, the connector's statement, the stored price list, core's table.
 * The connector here is made up; the event goes through the real subscriber.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  surfaces: {} as Record<string, { providerId: string; readPricing?: () => unknown }>,
  rows: [] as Array<Record<string, string | null>>,
  dbFails: false,
}));
const insertUsageEvent = vi.hoisted(() => vi.fn<(row: Record<string, unknown>) => Promise<void>>());

vi.mock("@/lib/llm-provider-surfaces", () => ({
  getLlmProviderSurface: (id: string) => state.surfaces[id] ?? null,
}));
vi.mock("../src/store", () => ({ insertUsageEvent }));
// The where clause is rendered to SQL parameters, so the stand-in answers the
// rows the real query would: by model name, across providers, up to the limit.
vi.mock("../src/db", async () => {
  const { PgDialect } = await import("drizzle-orm/pg-core");
  const dialect = new PgDialect();
  return {
    db: {
      select: () => ({
        from: () => ({
          where: (clause: never) => ({
            limit: async (count: number) => {
              if (state.dbFails) throw new Error("database is down");
              const [model] = dialect.sqlToQuery(clause).params;
              return state.rows.filter((row) => row.modelName === model).slice(0, count);
            },
          }),
        }),
      }),
    },
  };
});

import { emitUsageEvent } from "@cinatra-ai/metric-contracts";
import { startUsageEventSubscriber } from "../src/event-subscriber";
import { computeImageCostUsd, computeLlmCostUsd } from "../src/pricing";

const PROVIDER = "made-up-provider";
const MODEL = "made-up-model";
const CALL = { provider: PROVIDER, model: MODEL, inputTokens: 1_000_000, outputTokens: 1_000_000, cachedInputTokens: 0 };

const states = (readPricing: () => unknown) => {
  state.surfaces[PROVIDER] = { providerId: PROVIDER, readPricing };
};
const stored = (source: string, input: string, provider = PROVIDER) => ({
  provider, modelName: MODEL, source,
  inputCostPerMillion: input, outputCostPerMillion: "0", cacheReadPerMillion: null,
});

const record = (over: Record<string, unknown>) => {
  startUsageEventSubscriber(); // internally idempotent
  emitUsageEvent({
    source: "llm", provider: PROVIDER, model: MODEL, operation: "generate",
    agentLabel: null, skillLabel: null, inputTokens: 1_000_000, outputTokens: 1_000_000,
    cachedInputTokens: 0, reasoningOutputTokens: 0,
    idempotencyKey: String(over.operation), occurredAt: "2026-12-23T00:00:00.000Z", ...over,
  } as never);
};
const recorded = async (calls: number) => {
  await vi.waitFor(() => expect(insertUsageEvent).toHaveBeenCalledTimes(calls));
  return Object.fromEntries(insertUsageEvent.mock.calls.map(([row]) => [row.operation, row.costUsd]));
};

beforeEach(() => {
  state.surfaces = {};
  state.rows = [];
  state.dbFails = false;
  insertUsageEvent.mockReset().mockResolvedValue(undefined);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("a call is priced from what the model's connector states", () => {
  it("records text, batch and image calls at the stated rates", async () => {
    states(() => [
      { model: MODEL, inputPerMillion: 3, outputPerMillion: 5, cachedInputPerMillion: 1, batchMultiplier: 0.25, asOf: "2026-12-23" },
      { model: "made-up-image-model", perImageUsd: 0.5, inputPerMillion: 2, asOf: "2026-12-23" },
    ]);
    record({ operation: "generate", cachedInputTokens: 500_000 });
    record({ operation: "batch", cachedInputTokens: 500_000 });
    record({
      operation: "image", model: "made-up-image-model", imageCount: 2, imagePromptTokensReported: true,
      outputTokens: 0,
    });
    expect(await recorded(3)).toEqual({ generate: "7.00000000", batch: "1.75000000", image: "3.00000000" });
  });

  it("reads the statement before the price list, and a price a person entered before both", async () => {
    states(() => [{ model: MODEL, inputPerMillion: 3, outputPerMillion: 0, asOf: "2026-12-23" }]);
    state.rows = [stored("litellm", "9")];
    expect(await computeLlmCostUsd(CALL)).toBe(3);
    // Entered for another provider's model of the same name: not this one's price.
    state.rows = [stored("manual", "8", "other-provider")];
    expect(await computeLlmCostUsd(CALL)).toBe(3);
    state.rows = [stored("litellm", "9", "other-provider"), stored("manual", "7")];
    expect(await computeLlmCostUsd(CALL)).toBe(7);
  });

  it("keeps the stated price when the database does not answer", async () => {
    states(() => [{ model: MODEL, inputPerMillion: 3, outputPerMillion: 5, asOf: "2026-12-23" }]);
    state.dbFails = true;
    expect(await computeLlmCostUsd(CALL)).toBe(8);
  });

  it("takes a batch rate stated without a price", async () => {
    states(() => [{ model: MODEL, batchMultiplier: 0.4, asOf: "2026-12-23" }]);
    state.rows = [stored("litellm", "9")];
    expect(await computeLlmCostUsd({ ...CALL, batch: true })).toBeCloseTo(3.6);
    expect(await computeLlmCostUsd(CALL)).toBe(9);
  });

  it("never applies a stated batch rate to a price entered for another provider", async () => {
    states(() => [{ model: MODEL, batchMultiplier: 0.5, asOf: "2026-12-23" }]);
    const batch = () => computeLlmCostUsd({ ...CALL, batch: true });
    state.rows = [stored("manual", "8", "other-provider")];
    expect(await batch()).toBeNull();
    state.rows = [stored("manual", "8", "other-provider"), stored("litellm", "6", "other-spelling")];
    expect(await batch()).toBe(3);
    state.rows.push(stored("litellm", "4"));
    expect(await batch()).toBe(2);
    state.rows = [stored("manual", "8", "other-provider"), stored("manual", "2")];
    expect(await batch()).toBe(1);
  });

  it("reads the connector once for a batch call, so one call never mixes two statements", async () => {
    let reads = 0;
    states(() => {
      reads += 1;
      return [{ model: MODEL, inputPerMillion: reads, outputPerMillion: 0, batchMultiplier: reads / 4, asOf: "2026-12-23" }];
    });
    record({ operation: "batch" });
    expect(await recorded(1)).toEqual({ batch: "0.25000000" });
    expect(reads).toBe(1);
  });

  it("records a call whose cost does not fit the ledger with an unknown cost", async () => {
    states(() => [
      { model: MODEL, inputPerMillion: 9_999.999999999, outputPerMillion: 0, asOf: "2026-12-23" },
      { model: "costly", perImageUsd: 10_000, asOf: "2026-12-23" },
      { model: "fits", inputPerMillion: 9_999.5, outputPerMillion: 0, asOf: "2026-12-23" },
    ]);
    record({ operation: "generate" });
    record({ operation: "image", model: "costly", imageCount: 1 });
    record({ operation: "stream", model: "fits" });
    expect(await recorded(3)).toEqual({ generate: null, image: null, stream: "9999.50000000" });
  });
});

describe("a model that two providers price differently, with no connector statement", () => {
  it.each(["generate", "batch"])("takes the row of the call's provider for a %s call", async (operation) => {
    state.rows = [stored("litellm", "9", "other-provider"), stored("litellm", "4")];
    record({ operation });
    expect(await recorded(1)).toEqual({ [operation]: "4.00000000" });
  });

  it("takes a price entered for the call's provider before another provider's price", async () => {
    state.rows = [stored("manual", "9", "other-provider"), stored("manual", "4")];
    expect(await computeLlmCostUsd(CALL)).toBe(4);
  });

  it("goes by name alone when the call's provider has no row, an entered price first", async () => {
    state.rows = [stored("litellm", "9", "other-spelling")];
    expect(await computeLlmCostUsd(CALL)).toBe(9);
    state.rows.push(stored("manual", "7", "other-provider"));
    expect(await computeLlmCostUsd(CALL)).toBe(7);
  });

  it("still goes by name alone for a caller that names no provider", async () => {
    state.rows = [stored("litellm", "9", "other-provider"), stored("litellm", "4")];
    expect(await computeLlmCostUsd({ ...CALL, provider: undefined })).toBe(9);
  });
});

describe("a statement that is absent or malformed leaves the next source in charge", () => {
  const good = { model: MODEL, inputPerMillion: 3, outputPerMillion: 5, asOf: "2026-12-23" };
  it.each<[string, () => unknown]>([
    ["no entry for the model", () => [{ ...good, model: "another-model" }]],
    ["not an array", () => ({ [MODEL]: good })],
    ["a price that is text", () => [{ ...good, inputPerMillion: "3" }]],
    ["a negative price", () => [{ ...good, outputPerMillion: -1 }]],
    ["a price that is not finite", () => [{ ...good, outputPerMillion: Infinity }]],
    ["no date", () => [{ ...good, asOf: undefined }]],
    ["a batch rate of zero", () => [{ ...good, batchMultiplier: 0 }]],
    ["only one of the two text rates", () => [{ ...good, outputPerMillion: undefined }]],
    ["two entries for the model", () => [good, { ...good, inputPerMillion: 4 }]],
    ["a null entry", () => [null]],
    ["a reader that throws", () => { throw new Error("not connected"); }],
  ])("%s", async (_name, readPricing) => {
    states(readPricing);
    expect(await computeLlmCostUsd(CALL)).toBeNull(); // unknown cost, never 0
    state.rows = [stored("litellm", "9")];
    expect(await computeLlmCostUsd(CALL)).toBe(9);
    expect(await computeLlmCostUsd({ ...CALL, batch: true })).toBe(9);
    expect(computeImageCostUsd({ provider: PROVIDER, model: MODEL, images: 1, inputTokens: 1 })).toBeNull();
  });
});

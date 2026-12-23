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
// rows the real query would: by model, and by provider and source when asked.
vi.mock("../src/db", async () => {
  const { PgDialect } = await import("drizzle-orm/pg-core");
  const dialect = new PgDialect();
  return {
    db: {
      select: () => ({
        from: () => ({
          where: (clause: never) => ({
            limit: async () => {
              if (state.dbFails) throw new Error("database is down");
              const [model, provider, source] = dialect.sqlToQuery(clause).params;
              return state.rows.filter(
                (row) =>
                  row.modelName === model &&
                  (provider === undefined || (row.provider === provider && row.source === source)),
              );
            },
          }),
        }),
      }),
    },
  };
});

import { emitUsageEvent } from "@cinatra-ai/metric-contracts";
import { startUsageEventSubscriber } from "../src/event-subscriber";
import { batchRateMultiplier, computeImageCostUsd, computeLlmCostUsd } from "../src/pricing";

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
    startUsageEventSubscriber();
    const event = (over: Record<string, unknown>) =>
      emitUsageEvent({
        source: "llm", provider: PROVIDER, model: MODEL, operation: "generate",
        agentLabel: null, skillLabel: null, inputTokens: 1_000_000, outputTokens: 1_000_000,
        cachedInputTokens: 500_000, reasoningOutputTokens: 0,
        idempotencyKey: String(over.operation), occurredAt: "2026-12-23T00:00:00.000Z", ...over,
      } as never);
    event({ operation: "generate" });
    event({ operation: "batch" });
    event({
      operation: "image", model: "made-up-image-model", imageCount: 2, imagePromptTokensReported: true,
      outputTokens: 0, cachedInputTokens: 0,
    });
    await vi.waitFor(() => expect(insertUsageEvent).toHaveBeenCalledTimes(3));
    const cost = Object.fromEntries(
      insertUsageEvent.mock.calls.map(([row]) => [row.operation, row.costUsd]),
    );
    expect(cost).toEqual({ generate: "7.00000000", batch: "1.75000000", image: "3.00000000" });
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
    expect(batchRateMultiplier(PROVIDER, MODEL)).toBe(0.4);
    expect(await computeLlmCostUsd(CALL)).toBe(9);
  });
});

describe("a statement that is absent or malformed leaves the next source in charge", () => {
  const good = { model: MODEL, inputPerMillion: 3, outputPerMillion: 5, asOf: "2026-12-23" };
  // red-first-pin: a statement that is absent or malformed changes no cost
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
    expect(batchRateMultiplier(PROVIDER, MODEL)).toBe(1);
    expect(computeImageCostUsd({ provider: PROVIDER, model: MODEL, images: 1, inputTokens: 1 })).toBeNull();
  });
});

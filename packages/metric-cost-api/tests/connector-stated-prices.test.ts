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
// The query that the code builds is run as it is, on a real SQL engine that
// holds `state.rows`: which row wins is decided by its filter, order and limit.
vi.mock("../src/db", async () => {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const { drizzle } = await import("drizzle-orm/pg-proxy");
  const { getTableConfig } = await import("drizzle-orm/pg-core");
  const { modelPricing } = await import("../src/schema");
  const { schema, name } = getTableConfig(modelPricing);
  const table = `"${schema ?? "main"}"."${name}"`;
  return {
    db: drizzle(async (text, params) => {
      if (state.dbFails) throw new Error("database is down");
      const engine = new DatabaseSync(":memory:");
      try {
        if (schema) engine.exec(`ATTACH ':memory:' AS "${schema}"`);
        engine.exec(`CREATE TABLE ${table} (id TEXT, provider TEXT, model_name TEXT,
          input_cost_per_million TEXT, output_cost_per_million TEXT, cache_read_per_million TEXT,
          source TEXT, updated_at TEXT, UNIQUE (provider, model_name))`);
        const insert = engine.prepare(`INSERT INTO ${table} VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
        state.rows.forEach((row, i) => insert.run(
          String(i), row.provider, row.modelName, row.inputCostPerMillion, row.outputCostPerMillion,
          row.cacheReadPerMillion, row.source, "2026-12-30T00:00:00Z",
        ));
        const named = Object.fromEntries(params.map((value, i) => [`$${i + 1}`, value as string | number]));
        return { rows: engine.prepare(text).all(named).map((row) => Object.values(row)) };
      } finally {
        engine.close();
      }
    }),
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
// Where PROVIDER has a row, the other providers sort before it by name, so the
// order by name alone never picks PROVIDER's row by chance.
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
  vi.spyOn(console, "warn").mockReset().mockImplementation(() => {});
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
    state.rows = [stored("manual", "8", "a-provider")];
    expect(await computeLlmCostUsd(CALL)).toBe(3);
    state.rows = [stored("litellm", "9", "a-provider"), stored("manual", "7")];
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
    state.rows = [stored("manual", "8", "a-provider")];
    expect(await batch()).toBeNull();
    state.rows = [stored("manual", "8", "a-provider"), stored("litellm", "6", "a-spelling")];
    expect(await batch()).toBe(3);
    state.rows.push(stored("litellm", "4"));
    expect(await batch()).toBe(2);
    state.rows = [stored("manual", "8", "a-provider"), stored("manual", "2")];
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
    state.rows = [stored("litellm", "9", "a-provider"), stored("litellm", "4")];
    record({ operation });
    expect(await recorded(1)).toEqual({ [operation]: "4.00000000" });
  });

  it("takes a price entered for the call's provider before another provider's price", async () => {
    state.rows = [stored("manual", "9", "a-provider"), stored("manual", "4")];
    expect(await computeLlmCostUsd(CALL)).toBe(4);
  });

  it("takes the provider's list price before a price entered for another provider", async () => {
    state.rows = [stored("manual", "9", "a-provider"), stored("litellm", "4")];
    expect(await computeLlmCostUsd(CALL)).toBe(4);
  });

  it("finds the provider's row behind any number of other rows of the name", async () => {
    state.rows = Array.from({ length: 1_500 }, (_, i) => stored("manual", "9", `a-provider-${i}`));
    state.rows.push(stored("litellm", "4"));
    expect(await computeLlmCostUsd(CALL)).toBe(4);
    states(() => [{ model: MODEL, batchMultiplier: 0.5, asOf: "2026-12-23" }]);
    expect(await computeLlmCostUsd({ ...CALL, batch: true })).toBe(2);
  });

  it.each([PROVIDER, undefined])("goes by name alone in a fixed order without a row of the provider (%s)", async (provider) => {
    const call = { ...CALL, provider };
    const rows = [stored("litellm", "9", "z-spelling"), stored("litellm", "8", "a-spelling")];
    for (state.rows of [rows, rows.toReversed()]) expect(await computeLlmCostUsd(call)).toBe(8);
    state.rows = [...rows, stored("manual", "7", "b-provider")];
    expect(await computeLlmCostUsd(call)).toBe(7);
  });
});

describe("a statement that is absent or malformed leaves the next source in charge", () => {
  const good = { model: MODEL, inputPerMillion: 3, outputPerMillion: 5, perImageUsd: 0.5, asOf: "2026-12-23" };
  const image = () => computeImageCostUsd({ provider: PROVIDER, model: MODEL, images: 2, inputTokens: 1_000_000 });
  const next = async () => {
    expect(await computeLlmCostUsd(CALL)).toBeNull(); // unknown cost, never 0
    state.rows = [stored("litellm", "9")];
    expect(await computeLlmCostUsd(CALL)).toBe(9);
    expect(await computeLlmCostUsd({ ...CALL, batch: true })).toBe(9);
  };

  it("prices text and images from the statement that the rows below break", async () => {
    states(() => [good]);
    expect(await computeLlmCostUsd(CALL)).toBe(8);
    expect(image()).toBe(4);
  });

  it.each<[string, () => unknown]>([
    ["no entry for the model", () => [{ ...good, model: "another-model" }]],
    ["a null entry", () => [null]],
    ["no statement at all", () => undefined],
  ])("%s", async (_name, readPricing) => {
    states(readPricing);
    await next();
    expect(image()).toBeNull();
    // Nothing is said about this model: a price entered under another provider's name still counts.
    state.rows = [stored("manual", "8", "a-provider")];
    expect(await computeLlmCostUsd(CALL)).toBe(8);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("only one of the two text rates, which still prices images", async () => {
    states(() => [{ ...good, outputPerMillion: undefined }]);
    await next();
    expect(image()).toBe(4);
    state.rows = [stored("manual", "8", "a-provider")];
    expect(await computeLlmCostUsd(CALL)).toBeNull();
  });

  const shape = "in a wrong shape";
  const entry = "no single valid price";
  it.each<[string, () => unknown, string]>([
    ["not an array", () => ({ [MODEL]: good }), shape],
    ["a price that is text", () => [{ ...good, inputPerMillion: "3" }], entry],
    ["a negative price", () => [{ ...good, outputPerMillion: -1 }], entry],
    ["a price that is not finite", () => [{ ...good, outputPerMillion: Infinity }], entry],
    ["a negative price of cached input", () => [{ ...good, cachedInputPerMillion: -1 }], entry],
    ["a negative price of an image", () => [{ ...good, perImageUsd: -1 }], entry],
    ["no date", () => [{ ...good, asOf: undefined }], entry],
    ["a date that is a number", () => [{ ...good, asOf: 20261223 }], entry],
    ["a day that does not exist", () => [{ ...good, asOf: "2026-02-30" }], entry],
    ["a month that does not exist", () => [{ ...good, asOf: "2026-13-01" }], entry],
    ["a date with a time", () => [{ ...good, asOf: "2026-12-23T00:00:00.000Z" }], entry],
    ["a date in the form for far years", () => [{ ...good, asOf: "+010000-01" }], entry],
    ["a batch rate of zero", () => [{ ...good, batchMultiplier: 0 }], entry],
    ["a negative batch rate", () => [{ ...good, batchMultiplier: -1 }], entry],
    ["two entries for the model", () => [good, { ...good, inputPerMillion: 4 }], entry],
    ["a reader that throws", () => { throw new Error("not connected"); }, "failed"],
  ])("%s, and no price entered for another provider either", async (_name, readPricing, reason) => {
    states(readPricing);
    await next();
    expect(image()).toBeNull();
    state.rows = [stored("manual", "8", "a-provider")];
    expect(await computeLlmCostUsd(CALL)).toBeNull();
    state.rows.push(stored("litellm", "6", "a-spelling"));
    expect(await computeLlmCostUsd(CALL)).toBe(6);
    state.rows.push(stored("manual", "2"));
    expect(await computeLlmCostUsd(CALL)).toBe(2);
    // The check that is meant refused it, and no other.
    for (const [text] of vi.mocked(console.warn).mock.calls) expect(text).toContain(reason);
    expect(console.warn).toHaveBeenCalled();
  });
});

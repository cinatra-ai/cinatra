import { expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  rows: [] as Array<{
    modelName: string;
    inputCostPerMillion: string;
    outputCostPerMillion: string;
    cacheReadPerMillion: string | null;
    source: string;
  }>,
}));

const readPriceList = vi.hoisted(() => vi.fn());
vi.mock("@/lib/llm-provider-surfaces", () => ({
  chooseModelPriceListProvider: () => ({ readPriceList }),
}));

vi.mock("../src/store", () => ({
  upsertModelPricingRows: vi.fn(async (rows: typeof state.rows) => {
    state.rows = rows;
    return { inserted: rows.length, updated: 0 };
  }),
}));
vi.mock("../src/db", () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ orderBy: () => ({ limit: async () => state.rows }) }) }) }) },
}));

import { runPriceListSync } from "../src/price-list-sync";
import { computeLlmCostUsd } from "../src/pricing";

// red-first-pin: prices usage from the installed provider's list and follows its next update
it("prices usage from the installed provider's list and follows its next update", async () => {
  const usage = { model: "acme-large", inputTokens: 1_000_000, outputTokens: 1_000_000, cachedInputTokens: 0 };
  expect(await computeLlmCostUsd(usage)).toBeNull();
  for (const inputPerMillion of [1.5, 2]) {
    readPriceList.mockResolvedValue([{
      provider: "acme", model: usage.model, inputPerMillion, outputPerMillion: 9, cachedInputPerMillion: 0.15,
    }]);
    await runPriceListSync();
    expect(state.rows).toEqual([expect.objectContaining({
      modelName: usage.model, source: "litellm", cacheReadPerMillion: "0.15000000",
    })]);
    expect(await computeLlmCostUsd(usage)).toBeCloseTo(inputPerMillion + 9);
  }
});

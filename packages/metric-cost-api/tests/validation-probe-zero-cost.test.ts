import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, it, expect, vi } from "vitest";

// ---------------------------------------------------------------------------
// The key-validation probe is counted at ZERO — never as a pricing GAP.
//
// cinatra#2579 replaced the "Test key" agentic gpt-4o + remote-MCP loop with a
// catalog read that consumes no tokens, and emits a usage event for it so the
// validation is visible in /analytics/llm. `cost_usd = NULL` is this module's
// "unknown model" signal (the cost summary renders it as "event(s) have
// unknown cost (missing model pricing)"), so a call we KNOW is free must price
// to 0, not to null. These assertions pin both halves of that contract.
//
// The price table is empty.
// ---------------------------------------------------------------------------

vi.mock("../src/db", () => {
  const chain = {
    from: () => chain,
    where: () => chain,
    limit: async () => [] as unknown[],
  };
  return { db: { select: () => chain } };
});

const { computeLlmCostUsd } = await import("../src/pricing");

const zeroTokens = {
  inputTokens: 0,
  outputTokens: 0,
  cachedInputTokens: 0,
};

describe("key-validation probe pricing (cinatra#2579)", () => {
  it("prices the zero-token catalog read at 0 — not null", async () => {
    const cost = await computeLlmCostUsd({ model: "models.list", ...zeroTokens });
    expect(cost).toBe(0);
    expect(cost).not.toBeNull();
  });

  it("no model a required connector declares has a price without a stored list", async () => {
    const root = join(import.meta.dirname, "..", "..", "..");
    const read = (path: string) => JSON.parse(readFileSync(join(root, path), "utf8"));
    const names: string[] = read("cinatra-required-extensions.lock.json").packages.map(
      (p: { packageName: string }) => p.packageName,
    );
    const models = names.flatMap<string>(
      (name) => read(`extensions/${name.slice(1)}/package.json`).cinatra.llmProvider?.models?.allowed ?? [],
    );
    expect(models.length).toBeGreaterThan(0);
    const priced = [];
    for (const model of models) {
      if ((await computeLlmCostUsd({ ...zeroTokens, model, inputTokens: 100 })) !== null) priced.push(model);
    }
    expect(priced).toEqual([]);
  });

  it("reports unknown cost for text usage without a stored price", async () => {
    expect(await computeLlmCostUsd({ ...zeroTokens, model: "acme-large", inputTokens: 100 })).toBeNull();
  });

  it("still reports a genuinely unknown model as null (the pricing-gap signal is intact)", async () => {
    const cost = await computeLlmCostUsd({ model: "not-a-model-we-price", ...zeroTokens });
    expect(cost).toBeNull();
  });
});

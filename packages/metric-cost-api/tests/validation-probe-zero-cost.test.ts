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
    orderBy: () => chain,
    limit: async () => [] as unknown[],
  };
  return { db: { select: () => chain } };
});

const pricing = await import("../src/pricing");
const { computeLlmCostUsd } = pricing;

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

  it("core exports no price table", () => {
    expect(Object.keys(pricing)).not.toContain("LLM_PRICING");
  });

  it("reports unknown cost for text usage without a stored price", async () => {
    expect(await computeLlmCostUsd({ ...zeroTokens, model: "acme-large", inputTokens: 100 })).toBeNull();
  });

  it("still reports a genuinely unknown model as null (the pricing-gap signal is intact)", async () => {
    const cost = await computeLlmCostUsd({ model: "not-a-model-we-price", ...zeroTokens });
    expect(cost).toBeNull();
  });
});

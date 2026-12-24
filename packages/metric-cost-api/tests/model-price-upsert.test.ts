// cinatra#5066 — the upsert keeps stored prices inside its own statement, so no
// refresh that runs at the same time can erase one. Real drizzle builds the
// statement; a stand-in client records it. What Postgres does with it is proved
// in src/__tests__/integration/unknown-cost-aggregation.integration.test.ts.

import { beforeEach, describe, expect, it, vi } from "vitest";

const client = vi.hoisted(() => ({
  sent: [] as Array<{ text: string; values: unknown[] }>,
  stored: [] as unknown[],
}));
vi.mock("../src/db", async () => {
  const { drizzle } = await import("drizzle-orm/node-postgres");
  const query = async (config: { text: string }, values: unknown[]) => {
    client.sent.push({ text: config.text.replace(/\s+/g, " "), values });
    return { rows: config.text.includes("SELECT") ? client.stored : [] };
  };
  return { db: drizzle({ query } as never) };
});

import { upsertModelPricingRows } from "../src/store";

const row = (provider: string, modelName: string) => ({
  id: `${provider}/${modelName}`,
  provider,
  modelName,
  inputCostPerMillion: "2.00000000",
  outputCostPerMillion: "8.00000000",
  cacheReadPerMillion: null,
  source: "litellm",
});
const upserts = () => client.sent.filter(({ text }) => text.startsWith("insert"));

beforeEach(() => {
  client.sent = [];
  client.stored = [];
});

describe("upsertModelPricingRows", () => {
  it("states both keep rules in the conflict clause when asked to keep stored prices", async () => {
    await upsertModelPricingRows([row("acme", "acme-large")], { keepStoredPrices: true });
    const [, conflict] = upserts()[0]!.text.split("on conflict");
    const [set, where] = conflict!.split(" where ");
    expect(set).toMatch(/coalesce\(excluded\.cache_read_per_million, \S*"cache_read_per_million"\)/);
    expect(where).toMatch(/"source" = \$\d+ AND NOT \(/);
    for (const column of ["input_cost_per_million", "output_cost_per_million", "cache_read_per_million"]) {
      expect(where).toContain(`excluded.${column}`);
    }
  });

  it("leaves the clause of the other callers as it was", async () => {
    await upsertModelPricingRows([row("acme", "acme-large")]);
    const { text } = upserts()[0]!;
    expect(text).toContain('"cache_read_per_million" = excluded.cache_read_per_million');
    expect(text).toMatch(/where \S*"source" = \$\d+$/);
  });

  it("keeps two pairs apart whose names join to the same text", async () => {
    client.stored = [{ provider: "a::b", model_name: "c" }];
    const result = await upsertModelPricingRows([row("a::b", "c"), row("a", "b::c")]);
    expect(upserts()[0]!.values).toEqual(expect.arrayContaining(["a::b/c", "a/b::c"]));
    expect(result).toEqual({ inserted: 1, updated: 1 });
  });
});

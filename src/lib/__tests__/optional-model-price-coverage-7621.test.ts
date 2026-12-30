import { beforeEach, describe, expect, it, vi } from "vitest";
import requiredLock from "../../../cinatra-required-extensions.lock.json";
import { requiredOnlyTree } from "../../../scripts/ci/required-only-root-suite.mjs";
import { computeLlmCostUsd } from "../../../packages/metric-cost-api/src/pricing";
import { __resetCapabilityRegistry } from "@/lib/extension-capabilities-registry";
import { GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS } from "@/lib/generated/extensions.server";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/database", () => ({
  readConnectorConfigFromDatabase: (_key: string, fallback: unknown) => fallback,
  writeConnectorConfigToDatabase: () => {},
  deleteConnectorConfig: () => {},
}));
vi.mock("../../../packages/metric-cost-api/src/db", () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ orderBy: () => ({ limit: async () => [] }) }) }) }) },
}));

type Declaration = { provider: string; models: { allowed: readonly string[] } };
type Model = { provider: string; model: string };
type HasPrice = (provider: string, model: string) => Promise<boolean>;

// Remove entries when core can price them or the connector drops them.
const KNOWN_DB_PRICED_MODELS: readonly Model[] = [
  { provider: "gemini", model: "gemini-4-neon" },
  { provider: "gemini", model: "gemini-3.5-flash" },
];

function optionalDeclarations(
  declarations: Record<string, Declaration>,
  required: ReadonlySet<string>,
): Declaration[] {
  return Object.entries(declarations)
    .filter(([name]) => !required.has(name))
    .map(([, declaration]) => declaration);
}

function includesModel(models: readonly Model[], target: Model): boolean {
  return models.some(({ provider, model }) => provider === target.provider && model === target.model);
}

async function priceCoverage(
  declarations: readonly Declaration[],
  listed: readonly Model[],
  hasPrice: HasPrice,
) {
  const declared = declarations.flatMap(({ provider, models }) =>
    models.allowed.map((model) => ({ provider, model })),
  );
  const uncovered: Model[] = [];
  const stale: Model[] = [];
  for (const entry of declared) {
    if (!includesModel(listed, entry) && !(await hasPrice(entry.provider, entry.model))) {
      uncovered.push(entry);
    }
  }
  for (const entry of listed) {
    if (!includesModel(declared, entry) || (await hasPrice(entry.provider, entry.model))) {
      stale.push(entry);
    }
  }
  return { uncovered, stale };
}

const coreHasPrice: HasPrice = async (provider, model) => {
  const cost = await computeLlmCostUsd({
    provider, model, inputTokens: 1_000_000, outputTokens: 1_000_000, cachedInputTokens: 0,
  });
  return cost !== null;
};

// The run with only the required extensions has no optional connector to read.
// Every other run reads them, and there an empty reading fails.
describe.skipIf(requiredOnlyTree())("optional model price coverage (#7621)", () => {
  const optional = optionalDeclarations(
    GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS as Record<string, Declaration>,
    new Set(requiredLock.packages.map(({ packageName }) => packageName)),
  );

  beforeEach(() => {
    __resetCapabilityRegistry();
  });

  // red-first-pin: reads at least one optional provider connector
  it("reads at least one optional provider connector", () => {
    expect(optional.length).toBeGreaterThan(0);
  });

  // red-first-pin: every optional model has a core price or is listed as priced from the database
  it("every optional model has a core price or is listed as priced from the database", async () => {
    const { uncovered } = await priceCoverage(optional, KNOWN_DB_PRICED_MODELS, coreHasPrice);
    expect(
      uncovered,
      "These models have no price. When the stored price list prices them, add provider and model to KNOWN_DB_PRICED_MODELS.",
    ).toEqual([]);
  });

  // red-first-pin: every listed model is still optional and needs a database price
  it("every listed model is still optional and needs a database price", async () => {
    const { stale } = await priceCoverage(optional, KNOWN_DB_PRICED_MODELS, coreHasPrice);
    expect(
      stale,
      "Remove entries from KNOWN_DB_PRICED_MODELS when core prices them or no optional connector declares them.",
    ).toEqual([]);
  });
});

describe("price coverage examples", () => {
  const optional = optionalDeclarations({
    "@example/required": { provider: "other", models: { allowed: ["shared"] } },
    "@example/optional": { provider: "acme", models: { allowed: ["shared", "priced", "listed"] } },
  }, new Set(["@example/required"]));
  const hasPrice: HasPrice = async (provider, model) => provider === "acme" && model === "priced";
  const listed = { provider: "acme", model: "listed" };
  const shared = { provider: "acme", model: "shared" };

  // red-first-pin: reports only the model with neither a price nor a listing
  it("reports only the model with neither a price nor a listing", async () => {
    const result = await priceCoverage(optional, [listed], hasPrice);
    expect(result).toEqual({ uncovered: [shared], stale: [] });
  });

  // red-first-pin: a listing for another provider does not cover the same model id
  it("a listing for another provider does not cover the same model id", async () => {
    const other = { provider: "other", model: "shared" };
    const result = await priceCoverage(optional, [listed, other], hasPrice);
    expect(result).toEqual({ uncovered: [shared], stale: [other] });
  });

  // red-first-pin: reports stale listings for removed and newly priced models
  it("reports stale listings for removed and newly priced models", async () => {
    const removed = { provider: "acme", model: "removed" };
    const priced = { provider: "acme", model: "priced" };
    const result = await priceCoverage(optional, [listed, shared, removed, priced], hasPrice);
    expect(result).toEqual({ uncovered: [], stale: [removed, priced] });
  });
});

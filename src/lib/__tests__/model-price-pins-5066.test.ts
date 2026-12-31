// Load pinned connectors through their generated entries and register them
// in the real capability registry. No network is used.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { LlmProviderSurface } from "@cinatra-ai/sdk-extensions";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/database", () => ({
  readConnectorConfigFromDatabase: (_key: string, fallback: unknown) => fallback,
  writeConnectorConfigToDatabase: () => {},
  writeMetadataValueToDatabase: vi.fn(),
  deleteConnectorConfig: () => {},
}));
const store = vi.hoisted(() => ({ rows: [] as Array<Record<string, string | null>> }));
vi.mock("../../../packages/metric-cost-api/src/db", () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ orderBy: () => ({ limit: async () => store.rows }) }) }) }) },
}));

vi.mock("../../../packages/metric-cost-api/src/store", () => ({
  upsertModelPricingRows: async (rows: typeof store.rows) => {
    store.rows = rows;
    return { inserted: rows.length, updated: 0 };
  },
}));

import { chooseModelPriceListProvider, getLlmProviderSurface, listLlmProviderSurfaces } from "@/lib/llm-provider-surfaces";
import { __resetCapabilityRegistry, registerCapabilityProvider, resolveCapabilityProviders } from "@/lib/extension-capabilities-registry";
import {
  GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS,
  GENERATED_EXTENSION_SERVER_ENTRIES,
} from "@/lib/generated/extensions.server";
import { computeImageCostUsd, computeLlmCostUsd, readStatedModelPrice } from "../../../packages/metric-cost-api/src/pricing";

const ROOT = resolve(__dirname, "..", "..", "..");

/** The package that declares itself the connector of a model provider. */
function connectorOf(provider: string): string | undefined {
  return Object.entries(GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS).find(
    ([, declaration]) => (declaration as { provider?: string }).provider === provider,
  )?.[0];
}

const present = (packageName: string) => existsSync(resolve(ROOT, "extensions", packageName.slice(1)));

function optionalConnector(
  packages: Array<{ packageName: string }>,
  provider: string,
  isPresent: (packageName: string) => boolean,
) {
  const matches = packages.filter(({ packageName }) =>
    packageName.split("/")[1]?.startsWith(`${provider}-`),
  );
  if (matches.length !== 1) {
    throw new Error(`Expected one lock entry for ${provider}, found ${matches.length}`);
  }
  const { packageName } = matches[0]!;
  return { packageName, skip: !isPresent(packageName) };
}

const lock = JSON.parse(readFileSync(resolve(ROOT, "cinatra-dev-extensions.lock.json"), "utf8"));
const imageConnector = optionalConnector(lock.packages, "gemini", present);

it("requires one lock entry and skips only when its folder is absent", () => {
  const own = { packageName: "@example/gemini-connector" };
  const other = { packageName: "@example/geminiother-connector" };
  const packages = [other, own];
  const hasOwnFolder = (name: string) => name === own.packageName;
  expect(optionalConnector(packages, "gemini", hasOwnFolder).skip).toBe(false);
  expect(optionalConnector(packages, "gemini", (name) => name === other.packageName).skip).toBe(true);
  expect(() => optionalConnector([other], "gemini", hasOwnFolder)).toThrow("found 0");
  const second = { packageName: "@example/gemini-images" };
  expect(() => optionalConnector([own, second], "gemini", hasOwnFolder)).toThrow("found 2");
});

async function registerPinned(provider: string): Promise<void> {
  const packageName = connectorOf(provider);
  expect(packageName, `no pinned connector declares ${provider}`).toBeDefined();
  await registerPackage(packageName!);
}

async function registerPackage(packageName: string): Promise<void> {
  const connector = (await GENERATED_EXTENSION_SERVER_ENTRIES[packageName]!.load()) as { register: (ctx: never) => void | Promise<void> };
  await connector.register({
    capabilities: { registerProvider: registerCapabilityProvider, resolveProviders: () => [] },
    logger: { captureDirectory: () => "" },
    ui: { registerAction: () => {} },
  } as never);
}

type ProviderModel = { provider: string; model: string };

async function pricedModels(pairs: ProviderModel[]): Promise<ProviderModel[]> {
  const priced: ProviderModel[] = [];
  for (const pair of pairs) {
    const cost = await computeLlmCostUsd({
      ...pair, inputTokens: 100, outputTokens: 50, cachedInputTokens: 0,
    });
    if (cost !== null) priced.push(pair);
  }
  return priced;
}

beforeEach(() => {
  __resetCapabilityRegistry();
  store.rows = [];
});

describe("a default installation is still priced by the pinned connectors", () => {
  for (const [packageName, declaration] of Object.entries(GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS)) {
    const { provider, models } = declaration as { provider: string; models: { allowed: string[] } };
    const required = GENERATED_EXTENSION_SERVER_ENTRIES[packageName]!.resolution === "required";
    it.skipIf(!required && !present(packageName))(`${packageName} supplies no text price before a list is stored`, async () => {
      await registerPackage(packageName);
      const surface = getLlmProviderSurface(provider);
      expect(surface).not.toBeNull();
      expect(models.allowed.length).toBeGreaterThan(0);

      const names = new Set(models.allowed);
      for (const { model } of surface!.readPricing?.() ?? []) names.add(model);
      expect(await pricedModels(Array.from(names, (model) => ({ provider, model })))).toEqual([]);
    });
  }

  it("prices no image without a rate a connector states, for every model the connectors declare or price", async () => {
    const known: ProviderModel[] = [{ provider: "gemini", model: "gemini-2.5-flash-image" }];
    for (const declaration of Object.values(GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS)) {
      const { provider, models } = declaration as { provider: string; models: { allowed: string[] } };
      for (const model of models.allowed) known.push({ provider, model });
    }
    const installConnectors = async () => {
      for (const packageName of Object.keys(GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS)) {
        if (present(packageName)) await registerPackage(packageName);
      }
    };
    await installConnectors();
    for (const surface of listLlmProviderSurfaces()) {
      const provider = surface.providerId;
      for (const { model } of surface.readPricing?.() ?? []) {
        if (!known.some((k) => k.provider === provider && k.model === model)) known.push({ provider, model });
      }
    }
    __resetCapabilityRegistry();
    expect(known.length).toBeGreaterThan(Object.keys(GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS).length);
    const priced = () => known.filter((pair) => computeImageCostUsd({ ...pair, images: 1, inputTokens: 0 }) !== null);
    // No connector is installed.
    expect(priced()).toEqual([]);
    // The connectors are installed: only a pair with a stated image rate has a price.
    await installConnectors();
    expect(priced()).toEqual(
      known.filter(({ provider, model }) =>
        getLlmProviderSurface(provider)?.readPricing?.().some((p) => p.model === model && p.perImageUsd !== undefined),
      ),
    );
  });

  it("detects a connector's text rates but ignores a batch multiplier alone", async () => {
    const provider = "acme";
    registerCapabilityProvider("llm-provider-surface", {
      packageName: "@example/acme-connector",
      impl: {
        providerId: provider,
        readPricing: () => [
          { model: "acme-large", inputPerMillion: 2, outputPerMillion: 8, asOf: "2026-01-01" },
          { model: "acme-small", batchMultiplier: 0.5, asOf: "2026-01-01" },
        ],
      } satisfies LlmProviderSurface,
    });
    const large = { provider, model: "acme-large" };
    const small = { provider, model: "acme-small" };
    expect(await pricedModels([large, small])).toEqual([large]);
  });

  it("uses the only price list provider without a stored choice and stores per-million prices", async () => {
    // red-first-expect: Cannot find module
    const { runPriceListSync } = await import("../../../packages/metric-cost-api/src/price-list-sync");
    const manifest = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8"));
    const names = (manifest.cinatra.systemExtensions as string[]).filter((name) => name.includes("price-list"));
    expect(names).toHaveLength(1);
    const packageName = names[0]!;
    const download = vi.fn(async () => Response.json({
      "acme/acme-large": {
        litellm_provider: "acme", input_cost_per_token: 2e-6, output_cost_per_token: 8e-6,
        cache_read_input_token_cost: 5e-7,
      },
      "acme-small": { litellm_provider: "acme", input_cost_per_token: 1e-6, output_cost_per_token: 3e-6 },
    }));
    vi.stubGlobal("fetch", download);
    try {
      await registerPackage(packageName);
      const providers = resolveCapabilityProviders("model-price-list");
      expect(providers.map((p) => p.packageName)).toEqual([packageName]);
      expect(chooseModelPriceListProvider()).toBe(providers[0]!.impl);
      await runPriceListSync();
      expect(download).toHaveBeenCalledTimes(1);
      expect(store.rows).toHaveLength(2);
      expect(store.rows).toEqual(expect.arrayContaining([
        expect.objectContaining({
          provider: "acme", modelName: "acme-large", inputCostPerMillion: "2.00000000",
          outputCostPerMillion: "8.00000000", cacheReadPerMillion: "0.50000000", source: "litellm",
        }),
        expect.objectContaining({
          provider: "acme", modelName: "acme-small", inputCostPerMillion: "1.00000000",
          outputCostPerMillion: "3.00000000", cacheReadPerMillion: null, source: "litellm",
        }),
      ]));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ["openai", "gpt-5.5"],
    ["anthropic", "claude-sonnet-4-6"],
  ])("the pinned %s connector states the batch rate of its models", async (provider, model) => {
    await registerPinned(provider);
    expect(readStatedModelPrice(provider, model)).toMatchObject({ batchMultiplier: 0.5 });
    // A stored price list row with a made-up rate; no connector states a text price.
    store.rows = [
      { provider, modelName: model, source: "litellm", inputCostPerMillion: "10", outputCostPerMillion: "0", cacheReadPerMillion: null },
    ];
    const call = { provider, model, batch: true, inputTokens: 1_000_000, outputTokens: 0, cachedInputTokens: 0 };
    expect(await computeLlmCostUsd(call)).toBe(5);
  });

  it.skipIf(imageConnector.skip)("the pinned gemini connector states the price of its image model", async () => {
    await registerPinned("gemini");
    expect(connectorOf("gemini")).toBe(imageConnector.packageName);
    const model = "gemini-2.5-flash-image";
    expect(readStatedModelPrice("gemini", model)).toMatchObject({ perImageUsd: 0.039, inputPerMillion: 0.3 });
    expect(computeImageCostUsd({ provider: "gemini", model, images: 2, inputTokens: 1_000_000 })).toBeCloseTo(0.378, 8);
  });
});

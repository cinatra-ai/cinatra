// cinatra#5066: the pinned connectors carry what the price plan needs, so a
// default installation is still priced. A connector is found by the model
// provider it declares, loaded the way the host loads it (its generated server
// entry), and publishes through its own `register(ctx)` into the real
// capability registry. No network is used.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/database", () => ({
  readConnectorConfigFromDatabase: (_key: string, fallback: unknown) => fallback,
  writeConnectorConfigToDatabase: () => {},
  deleteConnectorConfig: () => {},
}));
const store = vi.hoisted(() => ({ rows: [] as Array<Record<string, string | null>> }));
vi.mock("../../../packages/metric-cost-api/src/db", () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => store.rows }) }) }) },
}));

import { __resetCapabilityRegistry, registerCapabilityProvider } from "@/lib/extension-capabilities-registry";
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
  const connector = (await GENERATED_EXTENSION_SERVER_ENTRIES[packageName!]!.load()) as { register: (ctx: never) => void };
  connector.register({
    capabilities: { registerProvider: registerCapabilityProvider, resolveProviders: () => [] },
    logger: { captureDirectory: () => "" },
    ui: { registerAction: () => {} },
  } as never);
}

beforeEach(() => {
  __resetCapabilityRegistry();
  store.rows = [];
});

describe("a default installation is still priced by the pinned connectors", () => {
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

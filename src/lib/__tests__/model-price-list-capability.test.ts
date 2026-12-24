// cinatra#5066 — core asks the provider of the `model-price-list` capability
// for the price list. The registry and the chooser are the real ones; the
// provider choice store and the price table are in-memory stand-ins. Provider,
// package and model names are made up: core treats them as opaque.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const config = vi.hoisted(() => new Map<string, unknown>());
vi.mock("@/lib/database", () => ({
  readConnectorConfigFromDatabase: (key: string, fallback: unknown) => config.get(key) ?? fallback,
  writeConnectorConfigToDatabase: (key: string, value: unknown) => void config.set(key, value),
  deleteConnectorConfig: (key: string) => void config.delete(key),
}));

type Row = {
  provider: string;
  modelName: string;
  inputCostPerMillion: string;
  outputCostPerMillion: string;
  cacheReadPerMillion: string | null;
  source: string;
};
const store = vi.hoisted(() => ({ rows: [] as unknown[], upsert: vi.fn(), read: vi.fn() }));
vi.mock("../../../packages/metric-cost-api/src/store", () => ({
  readModelPricing: store.read,
  upsertModelPricingRows: store.upsert,
}));

import { __resetCapabilityRegistry, registerCapabilityProvider } from "@/lib/extension-capabilities-registry";
import { setCapabilityProviderChoice } from "@/lib/pm-work-store-selection";
import { runLiteLlmPricingSyncJob, runLiteLlmSync } from "../../../packages/metric-cost-api/src/litellm-sync";

const CAPABILITY = "model-price-list";
const PROVIDER_A = "@fixture-org/prices-alpha";
const PROVIDER_B = "@fixture-org/prices-beta";
const GOOD = { provider: "acme", model: "acme-large", inputPerMillion: 2, outputPerMillion: 8, cachedInputPerMillion: 0.5 };
const STORED: Row = {
  provider: "acme",
  modelName: "acme-large",
  inputCostPerMillion: "1.00000000",
  outputCostPerMillion: "4.00000000",
  cacheReadPerMillion: "0.25000000",
  source: "litellm",
};

const download = vi.fn();

function install(packageName: string, answer: () => unknown): void {
  registerCapabilityProvider(CAPABILITY, { packageName, impl: { readPriceList: async () => answer() } });
}
const written = (): Row[] => store.upsert.mock.calls.flatMap(([rows]) => rows as Row[]);

beforeEach(() => {
  __resetCapabilityRegistry();
  config.clear();
  store.read.mockReset().mockResolvedValue([STORED]);
  store.upsert.mockReset().mockImplementation(async (rows: Row[]) => ({ inserted: rows.length, updated: 0 }));
  download.mockReset().mockImplementation(async () =>
    Response.json({
      "acme/acme-small": { litellm_provider: "acme", input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 },
    }),
  );
  vi.stubGlobal("fetch", download);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("an installed price list provider answers", () => {
  it("stores its rows and does not run core's own download", async () => {
    install(PROVIDER_A, () => [GOOD]);
    const result = await runLiteLlmSync();
    expect(download).not.toHaveBeenCalled();
    expect(written()).toEqual([
      expect.objectContaining({
        provider: "acme",
        modelName: "acme-large",
        inputCostPerMillion: "2.00000000",
        outputCostPerMillion: "8.00000000",
        cacheReadPerMillion: "0.50000000",
        source: "litellm",
      }),
    ]);
    expect(result).toEqual({ inserted: 1, updated: 0, skipped: 0, errors: 0 });
  });

  it("is what the weekly job reads too", async () => {
    install(PROVIDER_A, () => [GOOD]);
    await runLiteLlmPricingSyncJob({});
    expect(download).not.toHaveBeenCalled();
    expect(written()).toHaveLength(1);
  });

  it("drops each malformed row and keeps the good ones", async () => {
    const bad = [
      null,
      "acme-large",
      { ...GOOD, provider: undefined },
      { ...GOOD, model: "" },
      { ...GOOD, model: " acme-large" },
      { ...GOOD, model: "acme\u0000large" },
      { ...GOOD, model: "m".repeat(301) },
      { ...GOOD, inputPerMillion: "2" },
      { ...GOOD, inputPerMillion: -1 },
      { ...GOOD, outputPerMillion: Number.NaN },
      { ...GOOD, outputPerMillion: Number.POSITIVE_INFINITY },
      { ...GOOD, outputPerMillion: undefined },
      { ...GOOD, outputPerMillion: 10_000 },
      { ...GOOD, cachedInputPerMillion: "0.5" },
      { ...GOOD, cachedInputPerMillion: null },
    ];
    install(PROVIDER_A, () => [...bad, GOOD, { ...GOOD, model: "acme-new" }]);
    const result = await runLiteLlmSync();
    expect(download).not.toHaveBeenCalled();
    expect(written().map((row) => row.modelName)).toEqual(["acme-large", "acme-new"]);
    expect(result).toMatchObject({ inserted: 2, skipped: bad.length });
  });

  it("never sets a stored price to zero, also not by rounding", async () => {
    install(PROVIDER_A, () => [
      { ...GOOD, inputPerMillion: 0 },
      { ...GOOD, outputPerMillion: 1e-12 },
      { ...GOOD, cachedInputPerMillion: 0 },
      { ...GOOD, model: "acme-free", inputPerMillion: 0, outputPerMillion: 0 },
    ]);
    const result = await runLiteLlmSync();
    expect(download).not.toHaveBeenCalled();
    expect(written().map((row) => row.modelName)).toEqual(["acme-free"]);
    expect(result.skipped).toBe(3);
  });

  it("keeps the stored cached-input price when the row states none", async () => {
    const uncached = { ...GOOD, cachedInputPerMillion: undefined };
    install(PROVIDER_A, () => [uncached, { ...uncached, model: "acme-new" }]);
    await runLiteLlmSync();
    expect(download).not.toHaveBeenCalled();
    expect(written().map((row) => row.cacheReadPerMillion)).toEqual(["0.25000000", null]);
  });
});

describe("a failed or empty answer changes no stored price", () => {
  it.each([
    ["an empty list", [], 0],
    ["only malformed rows", [{ model: "acme-large" }, null], 2],
  ])("%s", async (_name, answer, skipped) => {
    install(PROVIDER_A, () => answer);
    const result = await runLiteLlmSync();
    expect(download).not.toHaveBeenCalled();
    expect(store.upsert).not.toHaveBeenCalled();
    expect(result).toEqual({ inserted: 0, updated: 0, skipped, errors: 0 });
  });

  it.each([
    ["a read that throws", () => { throw new Error("list unreachable"); }, "list unreachable"],
    ["an answer that is not a list", () => ({ rows: [GOOD] }), "did not answer with a list"],
    ["no answer value", () => undefined, "did not answer with a list"],
  ])("%s is reported and never replaced by core's own download", async (_name, answer, message) => {
    install(PROVIDER_A, answer);
    const failure = await runLiteLlmSync().catch((err: Error) => err.message);
    expect(download).not.toHaveBeenCalled();
    expect(store.upsert).not.toHaveBeenCalled();
    expect(failure).toContain(message);
  });

  it("a provider that never answers is given up after a minute", async () => {
    vi.useFakeTimers();
    install(PROVIDER_A, () => new Promise(() => {}));
    const failure = runLiteLlmSync().catch((err: Error) => err.message);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(download).not.toHaveBeenCalled();
    expect(await failure).toContain("did not answer in time");
    expect(store.upsert).not.toHaveBeenCalled();
  });

  it("stored prices that cannot be read stop the refresh before any write", async () => {
    install(PROVIDER_A, () => [GOOD]);
    store.read.mockRejectedValue(new Error("store unavailable"));
    const failure = await runLiteLlmSync().catch((err: Error) => err.message);
    expect(download).not.toHaveBeenCalled();
    expect(store.upsert).not.toHaveBeenCalled();
    expect(failure).toBe("store unavailable");
  });
});

describe("which provider is asked", () => {
  it("asks none of two when none is chosen, and does not download either", async () => {
    const answerA = vi.fn(() => [GOOD]);
    const answerB = vi.fn(() => [GOOD]);
    install(PROVIDER_A, answerA);
    install(PROVIDER_B, answerB);
    const failure = await runLiteLlmSync().catch((err: Error) => err.message);
    expect(download).not.toHaveBeenCalled();
    expect(answerA).not.toHaveBeenCalled();
    expect(answerB).not.toHaveBeenCalled();
    expect(store.upsert).not.toHaveBeenCalled();
    expect(failure).toContain("none is chosen");
  });

  it("asks the chosen one of two", async () => {
    install(PROVIDER_A, () => [{ ...GOOD, model: "from-alpha" }]);
    install(PROVIDER_B, () => [{ ...GOOD, model: "from-beta" }]);
    setCapabilityProviderChoice(CAPABILITY, PROVIDER_B);
    await runLiteLlmSync();
    expect(download).not.toHaveBeenCalled();
    expect(written().map((row) => row.modelName)).toEqual(["from-beta"]);
  });

  it("an installed provider without the read is not usable and does not bring the download back", async () => {
    registerCapabilityProvider(CAPABILITY, { packageName: PROVIDER_A, impl: {} });
    const failure = await runLiteLlmSync().catch((err: Error) => err.message);
    expect(download).not.toHaveBeenCalled();
    expect(store.upsert).not.toHaveBeenCalled();
    expect(failure).toContain("none can be used");
  });
});

// Also true before the capability existed: main is never without prices.
describe("no provider is installed", () => {
  it("core's own download still fills the price list", async () => {
    const result = await runLiteLlmSync();
    expect(download).toHaveBeenCalledTimes(1);
    expect(written()).toEqual([
      expect.objectContaining({ provider: "acme", modelName: "acme-small", inputCostPerMillion: "1.00000000", outputCostPerMillion: "2.00000000" }),
    ]);
    expect(result.inserted).toBe(1);
  });
});

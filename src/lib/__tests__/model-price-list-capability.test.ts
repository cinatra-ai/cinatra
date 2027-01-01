// cinatra#5066 — core asks the provider of the `model-price-list` capability
// for the price list. The registry and the chooser are the real ones; the
// provider choice store and the price table are in-memory stand-ins. Provider,
// package and model names are made up: core treats them as opaque.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const writeRecord = vi.hoisted(() => vi.fn());
const config = vi.hoisted(() => new Map<string, unknown>());
vi.mock("@/lib/database", () => ({
  writeMetadataValueToDatabase: writeRecord,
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
const store = vi.hoisted(() => ({ upsert: vi.fn() }));
vi.mock("../../../packages/metric-cost-api/src/store", () => ({
  upsertModelPricingRows: store.upsert,
}));

import { __resetCapabilityRegistry, registerCapabilityProvider } from "@/lib/extension-capabilities-registry";
import { setCapabilityProviderChoice } from "@/lib/pm-work-store-selection";
import { triggerPriceListSyncAction } from "../../../packages/metric-cost-api/src/actions";

const CAPABILITY = "model-price-list";
const PROVIDER_A = "@fixture-org/prices-alpha";
const PROVIDER_B = "@fixture-org/prices-beta";
const GOOD = { provider: "acme", model: "acme-large", inputPerMillion: 2, outputPerMillion: 8, cachedInputPerMillion: 0.5 };

const download = vi.fn();

function install(packageName: string, answer: () => unknown): void {
  registerCapabilityProvider(CAPABILITY, { packageName, impl: { readPriceList: async () => answer() } });
}
let runPriceListSync: typeof import("../../../packages/metric-cost-api/src/price-list-sync").runPriceListSync;
let runPriceListSyncJob: typeof import("../../../packages/metric-cost-api/src/price-list-sync").runPriceListSyncJob;
const written = (): Row[] => store.upsert.mock.calls.flatMap(([rows]) => rows as Row[]);

beforeEach(async () => {
  // red-first-expect: Cannot find module
  ({ runPriceListSync, runPriceListSyncJob } = await import("../../../packages/metric-cost-api/src/price-list-sync"));
  __resetCapabilityRegistry();
  config.clear();
  store.upsert.mockReset().mockImplementation(async (rows: Row[]) => ({ inserted: rows.length, updated: 0 }));
  writeRecord.mockClear();
  download.mockReset();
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
  it("stores its rows and does not run a direct fetch", async () => {
    install(PROVIDER_A, () => [GOOD]);
    const result = await runPriceListSync();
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
    await runPriceListSyncJob({});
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
      { ...GOOD, outputPerMillion: 1e12 },
      { ...GOOD, cachedInputPerMillion: "0.5" },
      { ...GOOD, cachedInputPerMillion: null },
    ];
    install(PROVIDER_A, () => [...bad, GOOD, { ...GOOD, model: "acme-new" }]);
    const result = await runPriceListSync();
    expect(download).not.toHaveBeenCalled();
    expect(written().map((row) => row.modelName)).toEqual(["acme-large", "acme-new"]);
    expect(result).toMatchObject({ inserted: 2, skipped: bad.length });
  });

  it("asks the store to keep stored prices, and hands on a row without a cached-input price as such", async () => {
    const uncached = { ...GOOD, cachedInputPerMillion: undefined };
    install(PROVIDER_A, () => [uncached]);
    await runPriceListSync();
    expect(download).not.toHaveBeenCalled();
    expect(store.upsert).toHaveBeenCalledWith([expect.objectContaining({ cacheReadPerMillion: null })], { keepStoredPrices: true });
  });

  it("stores a high rate that the price table can hold", async () => {
    install(PROVIDER_A, () => [{ ...GOOD, inputPerMillion: 10_000, outputPerMillion: 999_999_999_999 }]);
    const result = await runPriceListSync();
    expect(download).not.toHaveBeenCalled();
    expect(written()).toEqual([
      expect.objectContaining({ inputCostPerMillion: "10000.00000000", outputCostPerMillion: "999999999999.00000000" }),
    ]);
    expect(result.skipped).toBe(0);
  });
});

describe("a failed or empty answer changes no stored price", () => {
  it.each([
    ["an empty list", [], 0],
    ["only malformed rows", [{ model: "acme-large" }, null], 2],
  ])("%s", async (_name, answer, skipped) => {
    install(PROVIDER_A, () => answer);
    const result = await runPriceListSync();
    expect(download).not.toHaveBeenCalled();
    expect(store.upsert).not.toHaveBeenCalled();
    expect(result).toEqual({ inserted: 0, updated: 0, skipped, errors: 0 });
  });

  it.each([
    ["a read that throws", () => { throw new Error("list unreachable"); }, "list unreachable"],
    ["an answer that is not a list", () => ({ rows: [GOOD] }), "did not answer with a list"],
    ["no answer value", () => undefined, "did not answer with a list"],
  ])("%s is reported and never replaced by a direct fetch", async (_name, answer, message) => {
    install(PROVIDER_A, answer);
    const failure = await runPriceListSync().catch((err: Error) => err.message);
    expect(download).not.toHaveBeenCalled();
    expect(store.upsert).not.toHaveBeenCalled();
    expect(failure).toContain(message);
  });

  it("a provider that never answers is given up after a minute", async () => {
    vi.useFakeTimers();
    install(PROVIDER_A, () => new Promise(() => {}));
    const failure = runPriceListSync().catch((err: Error) => err.message);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(download).not.toHaveBeenCalled();
    expect(await failure).toContain("did not answer in time");
    expect(store.upsert).not.toHaveBeenCalled();
  });

});

describe("which provider is asked", () => {
  it("asks none of two when none is chosen, and does not download either", async () => {
    const answerA = vi.fn(() => [GOOD]);
    const answerB = vi.fn(() => [GOOD]);
    install(PROVIDER_A, answerA);
    install(PROVIDER_B, answerB);
    const failure = await runPriceListSync().catch((err: Error) => err.message);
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
    await runPriceListSync();
    expect(download).not.toHaveBeenCalled();
    expect(written().map((row) => row.modelName)).toEqual(["from-beta"]);
  });

  it.each([
    ["chosen", PROVIDER_A, "none can be used"],
    ["not chosen, and neither is the other", null, "none is chosen"],
  ])("a provider without the read beside one with it: %s, so the other is not asked", async (_name, choice, message) => {
    const answerB = vi.fn(() => [GOOD]);
    registerCapabilityProvider(CAPABILITY, { packageName: PROVIDER_A, impl: {} });
    install(PROVIDER_B, answerB);
    setCapabilityProviderChoice(CAPABILITY, choice);
    const failure = await runPriceListSync().catch((err: Error) => err.message);
    expect(download).not.toHaveBeenCalled();
    expect(answerB).not.toHaveBeenCalled();
    expect(store.upsert).not.toHaveBeenCalled();
    expect(failure).toContain(message);
  });

  it("an installed provider without the read is not usable and does not bring the download back", async () => {
    registerCapabilityProvider(CAPABILITY, { packageName: PROVIDER_A, impl: {} });
    const failure = await runPriceListSync().catch((err: Error) => err.message);
    expect(download).not.toHaveBeenCalled();
    expect(store.upsert).not.toHaveBeenCalled();
    expect(failure).toContain("none can be used");
  });
});

describe("no provider is installed", () => {
  const message = "No price list provider is installed. Install the missing extension from the marketplace first.";

  it("throws without fetching or writing", async () => {
    await expect(runPriceListSync()).rejects.toThrow(new Error(message));
    expect(download).not.toHaveBeenCalled();
    expect(store.upsert).not.toHaveBeenCalled();
    expect(writeRecord).not.toHaveBeenCalled();
  });

  it("returns the installation message to the refresh button", async () => {
    expect(await triggerPriceListSyncAction()).toMatchObject({ errors: 1, errorMessage: message });
    expect(download).not.toHaveBeenCalled();
    expect(store.upsert).not.toHaveBeenCalled();
    expect(writeRecord).not.toHaveBeenCalled();
  });
});

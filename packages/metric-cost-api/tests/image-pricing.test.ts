/**
 * cinatra#2641, cinatra#5066: the cost of an image call.
 *
 * An image is charged per produced image, not per completion token. The rate is
 * the one the provider's own connector states; core holds none. Pinned here:
 *
 *   - the rate identity includes the PROVIDER, not just the model name. A model
 *     name is a string an adapter chooses; the provider is the adapter the
 *     metering seam wrapped;
 *   - a provider/model pair without a stated rate answers `null`, never `0`:
 *     `null` is shown as an unknown cost, a stored `0` as a free image;
 *   - EVERY component the provider bills must be reported before anything is
 *     priced. A provider can charge the prompt as well as the images, so pricing
 *     the images alone would store a partial that renders like a complete total;
 *   - a count that is not a safe integer in range answers `null` too. Those
 *     numbers come from third-party connector code and are MULTIPLIED by a
 *     dollar rate, so every malformed value must degrade to unpriced.
 */
import { describe, it, expect, vi } from "vitest";

const PROVIDER = "made-up-provider";
const MODEL = "made-up-image-model";
const dated = vi.hoisted(() => ({ asOf: "2026-12-30" as unknown }));

vi.mock("../src/db", () => ({
  db: { execute: vi.fn(async () => ({ rows: [] })) },
  metadataTable: {},
}));
vi.mock("@/lib/llm-provider-surfaces", () => ({
  getLlmProviderSurface: (id: string) =>
    id === PROVIDER
      ? {
          providerId: PROVIDER,
          readPricing: () => [
            { model: MODEL, perImageUsd: 0.04, inputPerMillion: 0.3, asOf: "2026-12-30" },
            { model: "flat-price-model", perImageUsd: 0.05, asOf: "2026-12-30" },
            { model: "dated-model", perImageUsd: 0.05, asOf: dated.asOf },
            { model: "text-only-model", inputPerMillion: 1, outputPerMillion: 2, asOf: "2026-12-30" },
          ],
        }
      : null,
}));

import { computeImageCostUsd } from "../src/pricing";

const priced = (overrides: Record<string, unknown> = {}) =>
  computeImageCostUsd({
    provider: PROVIDER,
    model: MODEL,
    images: 1,
    inputTokens: 0,
    ...overrides,
  });

describe("core holds no image price of its own", () => {
  it("answers null for a real image model whose connector is not installed", () => {
    expect(priced({ provider: "gemini", model: "gemini-2.5-flash-image" })).toBeNull();
  });
});

describe("an image statement that is right except for its date", () => {
  const cost = (asOf: unknown) => {
    dated.asOf = asOf;
    return priced({ model: "dated-model" });
  };

  it("is used with a valid date", () => {
    expect(cost("2026-12-30")).toBe(0.05);
  });

  it.each<[string, unknown]>([
    ["no date", undefined],
    ["an empty text", ""],
    ["a text that is no date", "last week"],
    ["a month that does not exist", "2026-13-01"],
    ["a day that does not exist", "2026-02-30"],
    ["a number", 2026],
  ])("is refused with %s", (_name, asOf) => {
    expect(cost(asOf)).toBeNull();
  });
});

describe("computeImageCostUsd", () => {
  it("charges the images AND the prompt the provider bills for", () => {
    // 1 image at $0.04 + 1,000,000 prompt tokens at $0.30/1M.
    expect(priced({ images: 1, inputTokens: 1_000_000 })).toBeCloseTo(0.34, 10);
    // 3 images, no prompt charge to add.
    expect(priced({ images: 3, inputTokens: 0 })).toBeCloseTo(0.12, 10);
    // The realistic shape: one image on a ~1,200-token prompt.
    expect(priced({ images: 1, inputTokens: 1_200 })).toBeCloseTo(0.04036, 10);
  });

  it("needs no prompt count for a model whose statement has no input rate", () => {
    expect(priced({ model: "flat-price-model", images: 2, inputTokens: undefined })).toBeCloseTo(0.1, 10);
  });

  it("answers null when the adapter attested no image count", () => {
    // The state every adapter that has not adopted the ABI's optional image
    // usage is in. It must land on the counted-but-unpriced row, unchanged.
    expect(priced({ images: undefined })).toBeNull();
    expect(priced({ images: null })).toBeNull();
  });

  it("answers null when a BILLED component went unreported", () => {
    // This entry declares an input rate, so the images alone are not the bill.
    // Pricing them would store a number short by the whole prompt charge, and a
    // partial in `cost_usd` renders exactly like a complete one.
    expect(priced({ inputTokens: undefined })).toBeNull();
    expect(priced({ inputTokens: null })).toBeNull();
    expect(priced({ inputTokens: -1 })).toBeNull();
    expect(priced({ inputTokens: 1.5 })).toBeNull();
    expect(priced({ inputTokens: NaN })).toBeNull();
  });

  it("refuses another provider claiming this model's NAME", () => {
    // The rate identity is (provider, model). A model name is a string an
    // adapter chooses; without the provider in the key, any connector could
    // borrow another provider's rate by naming its model.
    expect(priced({ provider: "openai" })).toBeNull();
    expect(priced({ provider: "anthropic" })).toBeNull();
    expect(priced({ provider: null })).toBeNull();
    expect(priced({ provider: "" })).toBeNull();
  });

  it("answers null for a model with no per-image rate", () => {
    // Including the "unknown" the seam writes when no model was attested, and a
    // model stated with completion rates only — those say nothing about what an
    // image costs.
    expect(priced({ model: "unknown" })).toBeNull();
    expect(priced({ model: "text-only-model" })).toBeNull();
    expect(priced({ model: null })).toBeNull();
    expect(priced({ model: "" })).toBeNull();
  });

  it("answers null for a count that cannot be multiplied by money", () => {
    for (const images of [0, -1, 1.5, NaN, Infinity, -Infinity, 2 ** 53]) {
      expect(priced({ images }), `images=${String(images)}`).toBeNull();
    }
    // A stringified count is a connector bug, not a quantity.
    expect(priced({ images: "2" })).toBeNull();
  });

  it("does not resolve inherited Object.prototype keys as rates", () => {
    // A provider or model literally named "constructor" would otherwise reach a
    // prototype member and be treated as a rate table / a rate.
    expect(priced({ model: "constructor" })).toBeNull();
    expect(priced({ model: "toString" })).toBeNull();
    expect(priced({ provider: "constructor" })).toBeNull();
    expect(priced({ provider: "toString" })).toBeNull();
  });
});

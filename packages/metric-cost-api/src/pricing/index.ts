import { eq } from "drizzle-orm";
import { getLlmProviderSurface } from "@/lib/llm-provider-surfaces";
import { db } from "../db";
import { modelPricing } from "../schema";

export type ModelPricing = {
  inputPerMillion: number;
  outputPerMillion: number;
  cachedInputPerMillion?: number;
  reasoningOutputPerMillion?: number;
};

// ---------------------------------------------------------------------------
// Prices a model's own connector states (cinatra#5066)
// ---------------------------------------------------------------------------

/** One model's price as its provider's connector states it (`readPricing`). */
export type StatedModelPrice = ReturnType<
  NonNullable<NonNullable<ReturnType<typeof getLlmProviderSurface>>["readPricing"]>
>[number];

const isRate = (value: unknown): boolean =>
  value === undefined || (typeof value === "number" && Number.isFinite(value) && value >= 0);

/**
 * The shape check: a connector's answer is `unknown` until every field reads.
 * `asOf` is a calendar date, `2026-12-30`. `Date.parse` alone moves a day that
 * does not exist into the next month, so the date is compared with its text.
 */
function isStatedModelPrice(value: unknown): value is StatedModelPrice {
  if (typeof value !== "object" || value === null) return false;
  const price = value as Record<string, unknown>;
  return (
    typeof price.model === "string" &&
    typeof price.asOf === "string" &&
    !Number.isNaN(Date.parse(price.asOf)) &&
    new Date(price.asOf).toISOString().slice(0, 10) === price.asOf &&
    isRate(price.inputPerMillion) &&
    isRate(price.outputPerMillion) &&
    isRate(price.cachedInputPerMillion) &&
    isRate(price.perImageUsd) &&
    isRate(price.batchMultiplier) &&
    price.batchMultiplier !== 0
  );
}

/**
 * What the provider's own connector states for one model, or `null` when it
 * states nothing usable: no connector, no `readPricing`, no entry, an entry of
 * the wrong shape, or two entries for the model. The caller then reads its next
 * source, so a broken statement never becomes a wrong price.
 */
export function readStatedModelPrice(
  provider: string | null | undefined,
  model: string | null | undefined,
): StatedModelPrice | null {
  if (!provider || !model) return null;
  try {
    const stated: unknown = getLlmProviderSurface(provider)?.readPricing?.();
    if (stated === undefined) return null;
    if (!Array.isArray(stated)) {
      console.warn(`[metric-cost-api] provider "${provider}" states its prices in a wrong shape; not used`);
      return null;
    }
    const entries = stated.filter(
      (entry: unknown) => (entry as { model?: unknown } | null | undefined)?.model === model,
    );
    if (entries.length === 0) return null;
    if (entries.length > 1 || !isStatedModelPrice(entries[0])) {
      console.warn(`[metric-cost-api] provider "${provider}" states no single valid price for "${model}"; not used`);
      return null;
    }
    return entries[0];
  } catch (err) {
    console.warn(`[metric-cost-api] reading the prices of provider "${provider}" failed; not used:`, err);
    return null;
  }
}

// Core counts this free catalog read as a usage event.
const FREE_CATALOG_READ = "models.list";

export const APOLLO_PRICING = {
  peopleSearchPerRequest: 0,
  peopleEnrichmentPerCredit: 0.04,  // TODO: Verify against current Apollo plan
};

/**
 * Cost of an image invocation: images x the per-image rate, PLUS the prompt
 * charge when the provider bills one. Both rates are what the provider's own
 * connector states; core holds none (cinatra#5066). The provider is part of the
 * rate identity: a model name alone is a string an adapter chooses.
 *
 * Returns `null` — never `0`, and never a partial — for every case where the
 * complete answer is not known:
 *
 *   - the adapter attested NO image usage (`images` absent). "Said nothing" and
 *     "billed nothing" are different claims and only one of them is safe;
 *   - the count is not a positive safe integer, so it cannot be multiplied by a
 *     dollar rate without inventing a number;
 *   - no connector states an image rate for the provider/model pair, including
 *     the "unknown" the seam writes when no model was attested;
 *   - the statement has an input rate and no prompt-token count was reported.
 *     Pricing the images alone would store a number that is short by the whole
 *     prompt charge and looks complete.
 *
 * `null` is what the subscriber stores as `cost_usd` NULL, which is exactly the
 * counted-but-unpriced row this path already wrote before it was priceable. So
 * every failure of this function degrades to the previous behaviour rather than
 * to a wrong price.
 *
 * The DB `model_pricing` override is deliberately NOT consulted: its columns are
 * per-million-token rates for a text completion, and neither of them is a
 * per-image rate. A per-image override belongs in its own table, which no
 * operator has asked for yet.
 */
export function computeImageCostUsd(params: {
  provider: string | null | undefined;
  model: string | null | undefined;
  images: number | null | undefined;
  inputTokens?: number | null | undefined;
}): number | null {
  const { images, inputTokens } = params;
  if (typeof images !== "number" || !Number.isSafeInteger(images) || images <= 0) {
    return null;
  }

  const stated = readStatedModelPrice(params.provider, params.model);
  if (stated?.perImageUsd === undefined) return null;

  let cost = images * stated.perImageUsd;

  if (stated.inputPerMillion !== undefined) {
    if (
      typeof inputTokens !== "number" ||
      !Number.isSafeInteger(inputTokens) ||
      inputTokens < 0
    ) {
      return null;
    }
    cost += (inputTokens / 1_000_000) * stated.inputPerMillion;
  }

  return cost;
}

/**
 * The stored price of a model.
 *
 * Model names repeat across providers. Without `stated`, the row is found by
 * name alone. With it (the provider's connector states something about this
 * model), a price a person entered counts only for that provider, so a stated
 * price or batch rate never meets another provider's entered price. Price list
 * rows count only when the connector states no text price; the provider's own
 * row comes first, then the name alone, because the list spells some providers
 * differently from core.
 */
async function lookupModelPricingFromDb(
  model: string,
  stated?: { provider: string; hasTextPrice: boolean },
): Promise<{
  inputPerMillion: number;
  outputPerMillion: number;
  cacheReadPerMillion: number | undefined;
} | null> {
  try {
    const rows = await db
      .select()
      .from(modelPricing)
      .where(eq(modelPricing.modelName, model))
      .limit(stated ? 1000 : 1);
    let row: (typeof rows)[number] | undefined = rows[0];
    if (stated) {
      const listed = stated.hasTextPrice ? [] : rows.filter((r) => r.source !== "manual");
      row =
        rows.find((r) => r.source === "manual" && r.provider === stated.provider) ??
        listed.find((r) => r.provider === stated.provider) ??
        listed[0];
    }
    if (!row) return null;
    return {
      inputPerMillion:     parseFloat(row.inputCostPerMillion as string),
      outputPerMillion:    parseFloat(row.outputCostPerMillion as string),
      cacheReadPerMillion: row.cacheReadPerMillion
                             ? parseFloat(row.cacheReadPerMillion as string)
                             : undefined,
    };
  } catch (err) {
    // DB failure must not crash cost computation — fall through to the next source
    console.error("[metric-cost-api] DB pricing lookup failed, using the next price source:", err);
    return null;
  }
}

/**
 * The ASYNCHRONOUS-BATCH rate multiplier, by provider (cinatra#2578).
 *
 * The rate card this module prices against is the SYNCHRONOUS one. Both
 * providers that offer a batch surface bill asynchronous batch work at half the
 * synchronous rate on input AND output, so pricing a batch row off the plain
 * card would overstate that spend by ~2x. Since the ledger's whole purpose is to
 * tell an operator what they actually spend, "invisible" must not be replaced by
 * "materially wrong in the other direction".
 *
 * A `batchMultiplier` the connector states for the model comes first
 * (cinatra#5066, see {@link computeLlmCostUsd}). A provider absent from this
 * table gets 1.0 — no discount is ASSUMED for a surface whose batch terms we do
 * not know.
 */
const BATCH_RATE_MULTIPLIER_BY_PROVIDER: Record<string, number> = {
  openai: 0.5,
  anthropic: 0.5,
};

export function batchRateMultiplier(provider: string): number {
  return Object.prototype.hasOwnProperty.call(
    BATCH_RATE_MULTIPLIER_BY_PROVIDER,
    provider,
  )
    ? BATCH_RATE_MULTIPLIER_BY_PROVIDER[provider]
    : 1;
}

/**
 * Return null for unpriced text models so the ledger can show pricing gaps.
 *
 * Sources, in order (cinatra#5066): the price a person entered for the
 * provider's model, the price the provider's own connector states, the stored
 * price list row, then the free catalog read. A statement without both an input
 * and an output rate is not a text price and is skipped. Without `provider` no
 * connector is asked.
 *
 * `rateMultiplier` (cinatra#2578) scales the whole computation for a surface
 * billed off the synchronous card — today only asynchronous batch. Absent ⇒ 1,
 * so every existing caller is byte-identical. `batch` marks an asynchronous
 * batch call: its multiplier is the one the connector states, else the
 * provider's entry in the table above. Price and multiplier come from ONE read
 * of the connector, so a call never mixes two statements.
 */
export async function computeLlmCostUsd(params: {
  provider?: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  rateMultiplier?: number;
  batch?: boolean;
}): Promise<number | null> {
  const stated = readStatedModelPrice(params.provider, params.model);
  const statedText: ModelPricing | undefined =
    stated?.inputPerMillion !== undefined && stated.outputPerMillion !== undefined
      ? {
          inputPerMillion: stated.inputPerMillion,
          outputPerMillion: stated.outputPerMillion,
          cachedInputPerMillion: stated.cachedInputPerMillion,
        }
      : undefined;
  const dbPricing = await lookupModelPricingFromDb(
    params.model,
    stated && params.provider
      ? { provider: params.provider, hasTextPrice: statedText !== undefined }
      : undefined,
  );
  const pricing: ModelPricing | undefined = dbPricing
    ? {
        inputPerMillion: dbPricing.inputPerMillion,
        outputPerMillion: dbPricing.outputPerMillion,
        cachedInputPerMillion: dbPricing.cacheReadPerMillion,
      }
    : statedText;

  if (!pricing) return params.model === FREE_CATALOG_READ ? 0 : null;

  const cachedRate = pricing.cachedInputPerMillion ?? pricing.inputPerMillion;
  const billableInput = params.inputTokens - params.cachedInputTokens;

  // Anthropic 3-field sum: base rate for input_tokens, 10% rate for cache_read, 125% rate for cache_creation
  const cacheReadCost = ((params.cacheReadInputTokens ?? 0) / 1_000_000) * (pricing.cachedInputPerMillion ?? pricing.inputPerMillion * 0.1);
  const cacheCreationCost = ((params.cacheCreationInputTokens ?? 0) / 1_000_000) * (pricing.inputPerMillion * 1.25);

  const inputCost = (Math.max(0, billableInput) / 1_000_000) * pricing.inputPerMillion
    + (params.cachedInputTokens / 1_000_000) * cachedRate
    + cacheReadCost
    + cacheCreationCost;
  const outputCost = (params.outputTokens / 1_000_000) * pricing.outputPerMillion;

  // Applied to the TOTAL: every provider that discounts batch discounts both
  // legs, so scaling once here keeps the cache terms consistent with the rest.
  // `Number.isFinite` and not `> 0` alone: Infinity is a positive number and
  // would price the row at Infinity.
  const rateMultiplier =
    params.rateMultiplier ??
    (params.batch && params.provider
      ? (stated?.batchMultiplier ?? batchRateMultiplier(params.provider))
      : 1);
  const multiplier =
    Number.isFinite(rateMultiplier) && rateMultiplier > 0 ? rateMultiplier : 1;
  return (inputCost + outputCost) * multiplier;
}

/**
 * Compute cost for an Apollo API call.
 */
export function computeApolloCostUsd(params: {
  operation: string;
  creditsConsumed: number;
}): number {
  if (params.creditsConsumed === 0) return 0;
  return params.creditsConsumed * APOLLO_PRICING.peopleEnrichmentPerCredit;
}

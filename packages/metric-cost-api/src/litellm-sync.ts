import "server-only";
import { randomUUID } from "node:crypto";
import { chooseModelPriceListProvider } from "@/lib/llm-provider-surfaces";
import { readModelPricing, upsertModelPricingRows } from "./store";

const LITELLM_PRICES_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";

const FETCH_TIMEOUT_MS = 30_000;

/** How long an installed price list provider may take to answer. */
const PROVIDER_READ_TIMEOUT_MS = 60_000;

/** The price columns are numeric(12,8), so a higher rate cannot be stored. */
const MAX_RATE_PER_MILLION = 9999;

export type LiteLlmSyncResult = {
  inserted: number;
  updated: number;
  skipped: number;
  errors: number;
  errorMessage?: string;
};

/** A rate in the stored form, or `null` when the value is not a usable rate. */
function toStoredRate(value: unknown): string | null {
  return typeof value === "number" && value >= 0 && value <= MAX_RATE_PER_MILLION ? value.toFixed(8) : null;
}

/** Text that can be a key of the price table: trimmed, short, no control characters. */
const isListName = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= 300 &&
  value === value.trim() &&
  !/[\u0000-\u001f]/.test(value);

/** The provider's whole answer, or a throw: it failed, hung or is not a list. */
async function readProviderAnswer(
  provider: Exclude<ReturnType<typeof chooseModelPriceListProvider>, string>,
): Promise<unknown[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("The price list provider did not answer in time; stored prices are unchanged.")),
      PROVIDER_READ_TIMEOUT_MS,
    );
  });
  try {
    const answer: unknown = await Promise.race([provider.readPriceList(), timeout]);
    if (!Array.isArray(answer)) {
      throw new Error("The price list provider did not answer with a list; stored prices are unchanged.");
    }
    return answer;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Store the price list an installed provider answers (cinatra#5066). The answer
 * is `unknown` until each row reads. A malformed row is dropped, and so is a
 * row that would set a stored price to zero; a row without a cached-input price
 * keeps the stored one. Nothing is ever deleted, and a price a person entered
 * is protected by the conditional upsert in upsertModelPricingRows.
 */
async function syncFromProvider(
  provider: Exclude<ReturnType<typeof chooseModelPriceListProvider>, string>,
): Promise<LiteLlmSyncResult> {
  const answer = await readProviderAnswer(provider);
  const key = (providerId: string, modelName: string) => JSON.stringify([providerId, modelName]);
  const stored = new Map((await readModelPricing()).map((row) => [key(row.provider, row.modelName), row]));
  const zeroes = (next: string | null, current: string | null | undefined) =>
    next !== null && Number(next) === 0 && Number(current ?? 0) > 0;

  const rows: Parameters<typeof upsertModelPricingRows>[0] = [];
  for (const value of answer) {
    const row = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
    const { provider: providerId, model: modelName, cachedInputPerMillion } = row;
    const input = toStoredRate(row.inputPerMillion);
    const output = toStoredRate(row.outputPerMillion);
    const cached = toStoredRate(cachedInputPerMillion);
    if (!isListName(providerId) || !isListName(modelName) || input === null || output === null) continue;
    if (cached === null && cachedInputPerMillion !== undefined) continue;

    const current = stored.get(key(providerId, modelName));
    if (
      zeroes(input, current?.inputCostPerMillion) ||
      zeroes(output, current?.outputCostPerMillion) ||
      zeroes(cached, current?.cacheReadPerMillion)
    ) {
      continue;
    }
    rows.push({
      id: randomUUID(),
      provider: providerId,
      modelName,
      inputCostPerMillion: input,
      outputCostPerMillion: output,
      cacheReadPerMillion: cached ?? current?.cacheReadPerMillion ?? null,
      // The value the stored list rows carry today; the upsert replaces only these.
      source: "litellm",
    });
  }

  const skipped = answer.length - rows.length;
  if (rows.length === 0) {
    console.warn(`[litellm-sync] The price list provider answered no usable row (dropped ${skipped}); stored prices are unchanged`);
    return { inserted: 0, updated: 0, skipped, errors: 0 };
  }
  const { inserted, updated } = await upsertModelPricingRows(rows);
  console.log(`[litellm-sync] Stored ${rows.length} rows of the installed price list provider (dropped ${skipped})`);
  return { inserted, updated, skipped, errors: 0 };
}

/**
 * Refresh the stored price list; the weekly job and the "Refresh price list"
 * button both call it. The list comes from the provider of the
 * `model-price-list` capability. Core's own download below runs only while no
 * provider is installed, never in place of one that failed.
 */
export async function runLiteLlmSync(): Promise<LiteLlmSyncResult> {
  const provider = chooseModelPriceListProvider();
  if (provider === "not-installed") return syncFromOwnDownload();
  if (provider === "none-usable") {
    throw new Error("Price list providers are installed, but none can be used or none is chosen; stored prices are unchanged.");
  }
  return syncFromProvider(provider);
}

/**
 * Fetch LiteLLM model pricing JSON, transform per-token rates to per-million,
 * and upsert into model_pricing table. Manual rows (source = 'manual') are
 * protected by the conditional upsert in upsertModelPricingRows.
 */
async function syncFromOwnDownload(): Promise<LiteLlmSyncResult> {
  const response = await fetch(LITELLM_PRICES_URL, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`LiteLLM fetch failed: ${response.status} ${response.statusText}`);
  }

  const data = await response.json() as Record<string, unknown>;
  const rows: Array<{
    id: string;
    provider: string;
    modelName: string;
    inputCostPerMillion: string;
    outputCostPerMillion: string;
    cacheReadPerMillion: string | null;
    source: string;
  }> = [];
  let skipped = 0;

  for (const [modelKey, entry] of Object.entries(data)) {
    // Skip the documentation/sample key
    if (modelKey === "sample_spec") {
      skipped++;
      continue;
    }

    const e = entry as Record<string, unknown>;
    const inputPerToken = e.input_cost_per_token as number | undefined;
    const outputPerToken = e.output_cost_per_token as number | undefined;

    // Skip models without both input and output pricing (embeddings, image gen, etc.)
    if (inputPerToken == null || outputPerToken == null) {
      skipped++;
      continue;
    }

    // Extract provider: prefer litellm_provider field, fallback to key prefix
    const provider = (e.litellm_provider as string | undefined)
      ?? (modelKey.includes("/") ? modelKey.split("/")[0] : "unknown");

    // Strip provider prefix from model key when present
    // e.g. "gemini/gemini-3.5-flash" -> "gemini-3.5-flash"
    // e.g. "gpt-4o" -> "gpt-4o" (no prefix)
    const modelName = modelKey.includes("/")
      ? modelKey.split("/").slice(1).join("/")
      : modelKey;

    // Convert per-token to per-million
    const inputPerMillion = inputPerToken * 1_000_000;
    const outputPerMillion = outputPerToken * 1_000_000;

    const cacheReadPerToken = e.cache_read_input_token_cost as number | undefined;
    const cacheReadPerMillion = cacheReadPerToken != null
      ? cacheReadPerToken * 1_000_000
      : null;

    // Skip models with prices that overflow numeric(12,8) — max 9999.99999999.
    // These are typically internal/test models (e.g. W&B hosted) with non-standard pricing.
    if (
      inputPerMillion > MAX_RATE_PER_MILLION ||
      outputPerMillion > MAX_RATE_PER_MILLION ||
      (cacheReadPerMillion != null && cacheReadPerMillion > MAX_RATE_PER_MILLION)
    ) {
      skipped++;
      continue;
    }

    rows.push({
      id: randomUUID(),
      provider,
      modelName,
      inputCostPerMillion: inputPerMillion.toFixed(8),
      outputCostPerMillion: outputPerMillion.toFixed(8),
      cacheReadPerMillion: cacheReadPerMillion != null ? cacheReadPerMillion.toFixed(8) : null,
      source: "litellm",
    });
  }

  if (rows.length === 0) {
    return { inserted: 0, updated: 0, skipped, errors: 0 };
  }

  const result = await upsertModelPricingRows(rows);

  console.log(
    `[litellm-sync] Synced ${rows.length} models (skipped ${skipped}):`,
    result,
  );

  return {
    inserted: result.inserted,
    updated: result.updated,
    skipped,
    errors: 0,
  };
}

/**
 * Entry point for BullMQ job dispatch. Wraps runLiteLlmSync with error handling.
 */
export async function runLiteLlmPricingSyncJob(
  _data: Record<string, never>,
): Promise<LiteLlmSyncResult> {
  console.log("[litellm-sync] Starting LiteLLM pricing sync job...");
  const result = await runLiteLlmSync();
  console.log("[litellm-sync] Job complete:", result);
  return result;
}

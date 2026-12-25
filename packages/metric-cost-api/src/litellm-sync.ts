import "server-only";
import { randomUUID } from "node:crypto";
import { chooseModelPriceListProvider } from "@/lib/llm-provider-surfaces";
import { recordStoredPriceList } from "./price-list-record";
import { upsertModelPricingRows } from "./store";

const LITELLM_PRICES_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";

const FETCH_TIMEOUT_MS = 30_000;

/** How long an installed price list provider may take to answer. */
const PROVIDER_READ_TIMEOUT_MS = 60_000;

/** The price columns are numeric(20,8): twelve digits before the point. */
const RATE_LIMIT = 1e12;

export type LiteLlmSyncResult = {
  inserted: number;
  updated: number;
  skipped: number;
  errors: number;
  errorMessage?: string;
};

/** A rate in the stored form, or `null` when the value is not a usable rate. */
function toStoredRate(value: unknown): string | null {
  return typeof value === "number" && value >= 0 && value < RATE_LIMIT ? value.toFixed(8) : null;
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
 * is `unknown` until each row reads, and a malformed row is dropped. The upsert
 * itself keeps what is stored (`keepStoredPrices`): no price becomes zero, a row
 * without a cached-input price keeps the stored one, and a price a person
 * entered stays. Nothing is ever deleted.
 */
async function syncFromProvider(
  provider: Exclude<ReturnType<typeof chooseModelPriceListProvider>, string>,
): Promise<LiteLlmSyncResult> {
  const answer = await readProviderAnswer(provider);
  const rows: Parameters<typeof upsertModelPricingRows>[0] = [];
  for (const value of answer) {
    const row = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
    const { provider: providerId, model: modelName, cachedInputPerMillion } = row;
    const input = toStoredRate(row.inputPerMillion);
    const output = toStoredRate(row.outputPerMillion);
    const cached = toStoredRate(cachedInputPerMillion);
    if (!isListName(providerId) || !isListName(modelName) || input === null || output === null) continue;
    if (cached === null && cachedInputPerMillion !== undefined) continue;
    rows.push({
      id: randomUUID(),
      provider: providerId,
      modelName,
      inputCostPerMillion: input,
      outputCostPerMillion: output,
      cacheReadPerMillion: cached,
      // The value the stored list rows carry today; the upsert replaces only these.
      source: "litellm",
    });
  }

  const skipped = answer.length - rows.length;
  if (rows.length === 0) {
    console.warn(`[litellm-sync] The price list provider answered no usable row (dropped ${skipped}); stored prices are unchanged`);
    return { inserted: 0, updated: 0, skipped, errors: 0 };
  }
  const { inserted, updated } = await upsertModelPricingRows(rows, { keepStoredPrices: true });
  console.log(
    `[litellm-sync] Stored ${inserted + updated} of ${rows.length} rows of the installed price list provider (dropped ${skipped})`,
  );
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
  if (provider === "none-usable") {
    throw new Error("Price list providers are installed, but none can be used or none is chosen; stored prices are unchanged.");
  }
  const result = provider === "not-installed" ? await syncFromOwnDownload() : await syncFromProvider(provider);
  // Recorded only for rows the database reports as written: a failed read
  // throws, and an empty or wholly refused list writes none.
  if (result.inserted + result.updated > 0) recordStoredPriceList();
  return result;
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
      inputPerMillion > 9999 ||
      outputPerMillion > 9999 ||
      (cacheReadPerMillion != null && cacheReadPerMillion > 9999)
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
    `[litellm-sync] Synced ${result.inserted + result.updated} of ${rows.length} models (skipped ${skipped}):`,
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

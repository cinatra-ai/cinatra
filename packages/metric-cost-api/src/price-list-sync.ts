import "server-only";
import { randomUUID } from "node:crypto";
import { chooseModelPriceListProvider } from "@/lib/llm-provider-surfaces";
import { recordStoredPriceList } from "./price-list-record";
import { upsertModelPricingRows } from "./store";

/** How long an installed price list provider may take to answer. */
const PROVIDER_READ_TIMEOUT_MS = 60_000;

/** The price columns are numeric(20,8): twelve digits before the point. */
const RATE_LIMIT = 1e12;

export type PriceListSyncResult = {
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
): Promise<PriceListSyncResult> {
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
    console.warn(`[price-list-sync] The price list provider answered no usable row (dropped ${skipped}); stored prices are unchanged`);
    return { inserted: 0, updated: 0, skipped, errors: 0 };
  }
  const { inserted, updated } = await upsertModelPricingRows(rows, { keepStoredPrices: true });
  console.log(
    `[price-list-sync] Stored ${inserted + updated} of ${rows.length} rows of the installed price list provider (dropped ${skipped})`,
  );
  return { inserted, updated, skipped, errors: 0 };
}

/** The scheduled job and the refresh button both read the installed provider. */
export async function runPriceListSync(): Promise<PriceListSyncResult> {
  const provider = chooseModelPriceListProvider();
  if (provider === "none-usable") {
    throw new Error("Price list providers are installed, but none can be used or none is chosen; stored prices are unchanged.");
  }
  if (provider === "not-installed") {
    throw new Error("No price list provider is installed. Install the missing extension from the marketplace first.");
  }
  const result = await syncFromProvider(provider);
  // Recorded only for rows the database reports as written: a failed read
  // throws, and an empty or wholly refused list writes none.
  if (result.inserted + result.updated > 0) recordStoredPriceList();
  return result;
}

/** Run a scheduled sync. The recurring loop handles errors. */
export async function runPriceListSyncJob(
  _data: Record<string, never>,
): Promise<PriceListSyncResult> {
  console.log("[price-list-sync] Starting the price list sync job...");
  const result = await runPriceListSync();
  console.log("[price-list-sync] Job complete:", result);
  return result;
}

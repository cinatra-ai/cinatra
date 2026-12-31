import "server-only";
import { readMetadataValueFromDatabase, writeMetadataValueToDatabase } from "@/lib/database";

/**
 * Track list storage separately because a person can enter a price row too.
 */
const STORED_PRICE_LIST_KEY = "model_price_list_stored";

/** Never fails the read that stored the list. */
export function recordStoredPriceList(): void {
  try {
    writeMetadataValueToDatabase(STORED_PRICE_LIST_KEY, { storedAt: new Date().toISOString() });
  } catch (err) {
    console.warn("[price-list-sync] The price list is stored, but that could not be recorded:", err);
  }
}

/** Throws when the database cannot be read. */
export function hasStoredPriceList(): boolean {
  return readMetadataValueFromDatabase<unknown>(STORED_PRICE_LIST_KEY, null) !== null;
}

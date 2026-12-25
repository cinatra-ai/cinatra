import "server-only";
import { readMetadataValueFromDatabase, writeMetadataValueToDatabase } from "@/lib/database";

/**
 * The record that a price list was stored (cinatra#5066). It is kept on its own,
 * because a price row does not tell it: boot inserts rows of its own, and the
 * list updates them without changing their ids.
 */
const STORED_PRICE_LIST_KEY = "model_price_list_stored";

/** Never fails the read that stored the list. */
export function recordStoredPriceList(): void {
  try {
    writeMetadataValueToDatabase(STORED_PRICE_LIST_KEY, { storedAt: new Date().toISOString() });
  } catch (err) {
    console.warn("[litellm-sync] The price list is stored, but that could not be recorded:", err);
  }
}

/** Throws when the database cannot be read. */
export function hasStoredPriceList(): boolean {
  return readMetadataValueFromDatabase<unknown>(STORED_PRICE_LIST_KEY, null) !== null;
}

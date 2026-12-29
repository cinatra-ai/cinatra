import "server-only";

import { buildKnownDefaultCapableProviders } from "@cinatra-ai/sdk-extensions/llm-provider-contract";
import { readRawMetadataStringInternal } from "@/lib/database-metadata";
import { getLlmProviderSurface, getLlmProviderSurfacePackageName } from "@/lib/llm-provider-surfaces";

type Answer =
  | { state: "configured"; provider: string; key: string }
  | { state: "absent" | "unsupported"; provider: string | null };

const LIMIT_MS = 10_000;

// The time starts before the call. A connector that blocks holds the timer back too, so the
// time that has passed is read again when the answer is there.
async function answered<T>(ask: () => Promise<T>): Promise<T> {
  const started = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("no answer")), LIMIT_MS);
  });
  try {
    const answer = await Promise.race([ask(), limit]);
    if (performance.now() - started >= LIMIT_MS) throw new Error("no answer");
    return answer;
  } finally {
    clearTimeout(timer);
  }
}

// A connector can answer null for a key it could not read. The saved record of the connection
// tells the difference: a disconnect removes it, and a registration without one is no connection.
// Throws when the connection keys are not known or the records cannot be read.
async function isConnected(packageName: string): Promise<boolean> {
  const { declaredConnectionKeys, readInstalledConnector } = await import("@/lib/static-bundle-lifecycle");
  const declared = (await readInstalledConnector(packageName)).map(declaredConnectionKeys);
  if (!declared.length || declared.some((keys) => !keys.length)) throw new Error();
  const { readStoredConnectionRecords } = await import("@/lib/connection-use-gate");
  const stored = (await readStoredConnectionRecords()) ?? {};
  const records = declared.flat().map((key) => (Object.hasOwn(stored, key) ? stored[key] : []));
  if (!records.every(Array.isArray)) throw new Error();
  return records.some((list) => list.length > 0);
}

// The cause stays out: an error of a connector or of the database can repeat what it read.
const searchFailed = () => new Error("The indexer key could not be read.");

async function ask(provider: string) {
  // The key is read only from the one package that owns the provider.
  const packageName = getLlmProviderSurfacePackageName(provider);
  if (!packageName) throw new Error();
  const surface = getLlmProviderSurface(provider);
  if (!surface?.getConfiguredAPIKey) throw new Error();
  const key = await surface.getConfiguredAPIKey();
  if (key?.trim()) return key;
  if (await isConnected(packageName)) throw new Error();
  return null;
}

/**
 * The key for an indexer whose image runs with these providers, in this order.
 * Throws when the search fails: a selection or a connection that cannot be read.
 */
export async function readIndexerKey(providers: readonly string[]): Promise<Answer> {
  let selected: string | null = null;
  try {
    for (const name of ["llm_default_provider", "setup_provider_selection"]) {
      const raw = readRawMetadataStringInternal(`connector_config:${name}`);
      if (raw === null) continue;
      const value: unknown = JSON.parse(raw);
      const known: readonly string[] = buildKnownDefaultCapableProviders();
      if (typeof value !== "string" || !known.includes(value)) {
        throw new Error();
      }
      if (!providers.includes(value)) return { state: "unsupported", provider: value };
      selected = value;
      break;
    }
  } catch {
    throw searchFailed();
  }

  // Only "not connected" goes on to the next provider. A failed read ends the search, so it
  // never changes the vendor.
  for (const provider of selected ? [selected] : providers) {
    try {
      const key = await answered(() => ask(provider));
      if (key) return { state: "configured", provider, key };
    } catch {
      throw searchFailed();
    }
  }
  return { state: "absent", provider: selected };
}

import "server-only";

import providers from "../../docker/graphiti/extraction-providers.json";
import {
  compareAndSwapMetadataValueInternal,
  readRawMetadataStringInternal,
  writeMetadataValueIfAbsentInternal,
  writeMetadataValueInternal,
} from "@/lib/database-metadata";
import { decryptSecret, encryptSecret } from "@/lib/instance-secrets";
import { getLlmProviderSurface, getLlmProviderSurfacePackageName } from "@/lib/llm-provider-surfaces";
import {
  INDEXER_KEY,
  type IndexerKeyRow,
  type IndexerKeyValue,
  readIndexerProvider,
  invalidateKnowledgeGraphIndexingCache,
  readIndexerKeyRow,
} from "@/lib/knowledge-graph-indexing";

function pending(provider = readIndexerProvider()): IndexerKeyRow {
  return { generation: crypto.randomUUID(), provider, state: "pending" };
}

export function raiseKnowledgeGraphIndexerKey(): void {
  writeMetadataValueInternal(INDEXER_KEY, pending());
  invalidateKnowledgeGraphIndexingCache();
}

// Boot waits for the first refresh, so a connector that never answers counts as unreadable.
async function answered<T>(answer: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("no answer")), 10_000);
  });
  try {
    return await Promise.race([answer, limit]);
  } finally {
    clearTimeout(timer);
  }
}

// A connector can answer null for a key it could not read. The saved connection tells
// the difference: a disconnect removes it.
async function hasSavedConnection(provider: string): Promise<boolean> {
  const packageName = getLlmProviderSurfacePackageName(provider);
  if (!packageName) return false;
  const { declaredConnectionKeys, readInstalledConnector } = await import("@/lib/static-bundle-lifecycle");
  const keys = (await readInstalledConnector(packageName)).flatMap(declaredConnectionKeys);
  if (!keys.length) return false;
  const { requireNangoSystem } = await import("@/lib/nango-system");
  const gateway = requireNangoSystem();
  return keys.some((key) => gateway.listSavedNangoConnections(key, { scope: "app" }).length > 0);
}

async function nextRow(bound: string | null, prior: IndexerKeyRow | null): Promise<{
  row: IndexerKeyValue | null;
  retry?: boolean;
}> {
  if (bound && !providers.includes(bound)) return { row: { provider: bound, state: "unsupported" } };

  let unreadable = false;
  for (const provider of bound ? [bound] : providers) {
    let key: string | undefined;
    try {
      const surface = getLlmProviderSurface(provider);
      if (!surface?.getConfiguredAPIKey) throw new TypeError();
      key = (await answered(surface.getConfiguredAPIKey()))?.trim();
      if (!key && await hasSavedConnection(provider)) throw new Error("no answer");
    } catch {
      if (prior?.state === "configured" && prior.provider === provider) {
        return { row: null, retry: true };
      }
      unreadable = true;
      continue;
    }
    if (!key) continue;

    const aad = `${INDEXER_KEY}:${provider}`;
    if (prior?.state === "configured" && prior.provider === provider) {
      try {
        if (decryptSecret(prior.apiKey, aad) === key) return { row: null, retry: unreadable };
      } catch {
        // Replace a broken seal with the live connector's key.
      }
    }
    try {
      return { row: { provider, state: "configured", apiKey: encryptSecret(key, aad) }, retry: unreadable };
    } catch {
      return { row: { provider, state: "unreadable" } };
    }
  }

  return { row: { provider: bound, state: unreadable ? "unreadable" : "absent" }, retry: unreadable };
}

export async function refreshKnowledgeGraphIndexerKey(startup = true): Promise<string | void> {
  try {
    let raw = readRawMetadataStringInternal(INDEXER_KEY);
    if (raw === null) {
      const initial = pending();
      writeMetadataValueIfAbsentInternal(INDEXER_KEY, initial);
      raw = JSON.stringify(initial);
      if (readRawMetadataStringInternal(INDEXER_KEY) !== raw) return;
      invalidateKnowledgeGraphIndexingCache();
    }
    return await refreshSnapshot(raw, startup);
  } catch {
    // The store did not answer. The queue logs this and reads again.
    return "unfinished";
  }
}

async function refreshSnapshot(raw: string, startup: boolean): Promise<string | void> {
  const prior = readIndexerKeyRow(raw)!;
  const provider = readIndexerProvider();
  const { row: next, retry } = await nextRow(provider, startup ? prior : null);
  const chosen = readIndexerProvider();
  const changed = chosen !== provider;
  const repeat = retry ? prior.generation : undefined;
  if (!changed && !next) return repeat;
  const value = JSON.stringify(changed ? pending(chosen) : { generation: prior.generation, ...next });
  if (value === raw) return repeat;
  if (!compareAndSwapMetadataValueInternal(INDEXER_KEY, value, raw)) return;
  invalidateKnowledgeGraphIndexingCache();
  // Only a choice change without an announcement needs another read.
  if (changed) return refreshSnapshot(value, false);
  return repeat;
}

import "server-only";

import providers from "../../docker/graphiti/extraction-providers.json";
import {
  compareAndSwapMetadataValueInternal,
  readRawMetadataStringInternal,
  writeMetadataValueIfAbsentInternal,
  writeMetadataValueInternal,
} from "@/lib/database-metadata";
import { decryptSecret, encryptSecret } from "@/lib/instance-secrets";
import { getLlmProviderSurface } from "@/lib/llm-provider-surfaces";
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

async function nextRow(bound: string | null, prior: IndexerKeyRow | null): Promise<IndexerKeyValue | null> {
  if (bound && !providers.includes(bound)) return { provider: bound, state: "unsupported" };

  let unreadable = false;
  for (const provider of bound ? [bound] : providers) {
    let key: string | undefined;
    try {
      const surface = getLlmProviderSurface(provider);
      if (!surface?.getConfiguredAPIKey) throw new TypeError();
      key = (await answered(surface.getConfiguredAPIKey()))?.trim();
    } catch {
      if (prior?.state === "configured" && prior.provider === provider) {
        console.warn("[graphiti] Could not refresh the provider key. The previous key remains stored.");
        return null;
      }
      unreadable = true;
      continue;
    }
    if (!key) continue;

    const aad = `${INDEXER_KEY}:${provider}`;
    if (prior?.state === "configured" && prior.provider === provider) {
      try {
        if (decryptSecret(prior.apiKey, aad) === key) return null;
      } catch {
        // Replace a broken seal with the live connector's key.
      }
    }
    try {
      return { provider, state: "configured", apiKey: encryptSecret(key, aad) };
    } catch {
      return { provider, state: "unreadable" };
    }
  }

  return { provider: bound, state: unreadable ? "unreadable" : "absent" };
}

export async function refreshKnowledgeGraphIndexerKey(startup = true): Promise<void> {
  try {
    let raw = readRawMetadataStringInternal(INDEXER_KEY);
    if (raw === null) {
      const initial = pending();
      writeMetadataValueIfAbsentInternal(INDEXER_KEY, initial);
      raw = JSON.stringify(initial);
      if (readRawMetadataStringInternal(INDEXER_KEY) !== raw) return;
      invalidateKnowledgeGraphIndexingCache();
    }
    await refreshSnapshot(raw, startup);
  } catch {
    console.warn("[graphiti] Indexer key refresh did not finish. The stored key may be stale.");
  }
}

async function refreshSnapshot(raw: string, startup: boolean): Promise<void> {
  const prior = readIndexerKeyRow(raw)!;
  const provider = readIndexerProvider();
  const next = await nextRow(provider, startup ? prior : null);
  const chosen = readIndexerProvider();
  const changed = chosen !== provider;
  if (!changed && !next) return;
  const value = JSON.stringify(changed ? pending(chosen) : { generation: prior.generation, ...next });
  if (value === raw || !compareAndSwapMetadataValueInternal(INDEXER_KEY, value, raw)) return;
  invalidateKnowledgeGraphIndexingCache();
  // Only a choice change without an announcement needs another read.
  if (changed) await refreshSnapshot(value, false);
}

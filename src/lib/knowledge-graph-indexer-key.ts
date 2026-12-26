import "server-only";

import providers from "../../docker/graphiti/extraction-providers.json";
import {
  compareAndSwapMetadataValueInternal,
  readRawMetadataStringInternal,
  writeMetadataValueIfAbsentInternal,
} from "@/lib/database-metadata";
import { decryptSecret, encryptSecret } from "@/lib/instance-secrets";
import { getLlmProviderSurface } from "@/lib/llm-provider-surfaces";
import {
  INDEXER_KEY,
  type IndexerKeyRow,
  invalidateKnowledgeGraphIndexingCache,
  readIndexerKeyRow,
} from "@/lib/knowledge-graph-indexing";

function selection(id: string): string | null {
  const raw = readRawMetadataStringInternal(`connector_config:${id}`);
  const value = raw === null ? null : JSON.parse(raw);
  if (value === null || value === "") return null;
  if (typeof value !== "string") throw new TypeError();
  return value;
}

function binding() {
  return selection("llm_default_provider") ?? selection("setup_provider_selection");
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

function keepPrior(prior: IndexerKeyRow): null {
  if (prior.state === "configured") {
    console.warn("[graphiti] Could not refresh the provider key. The previous key remains stored.");
  }
  return null;
}

async function nextRow(bound: string | null, prior: IndexerKeyRow | null): Promise<IndexerKeyRow | null> {
  if (bound && !providers.includes(bound)) return { provider: bound, state: "unsupported" };

  let unreadable = false;
  for (const provider of bound ? [bound] : providers) {
    let key: string | undefined;
    try {
      const surface = getLlmProviderSurface(provider);
      if (!surface?.getConfiguredAPIKey) throw new TypeError();
      key = (await answered(surface.getConfiguredAPIKey()))?.trim();
    } catch {
      // No answer is no disconnect, so this provider's row stays.
      if (prior?.provider === provider) return keepPrior(prior);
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
      // Never leave another provider's key in place if sealing fails.
      return prior?.provider === provider ? keepPrior(prior) : { provider, state: "unreadable" };
    }
  }

  return { provider: bound, state: unreadable ? "unreadable" : "absent" };
}

export async function refreshKnowledgeGraphIndexerKey(): Promise<void> {
  try {
    // Recheck after every write or lost race. The last read sees earlier disconnects,
    // even if their refresh wrote nothing. Later disconnects trigger their own refresh.
    for (let attempt = 0; attempt < 5; attempt++) {
      const bound = binding();
      const raw = readRawMetadataStringInternal(INDEXER_KEY);
      const prior = readIndexerKeyRow(raw);
      const next = await nextRow(bound, prior);
      if (binding() !== bound) continue;
      if (!next) return;
      if (next.state !== "configured" && prior?.provider === next.provider && prior.state === next.state) return;

      if (raw === null) {
        writeMetadataValueIfAbsentInternal(INDEXER_KEY, next);
      } else {
        compareAndSwapMetadataValueInternal(INDEXER_KEY, JSON.stringify(next), raw);
      }
      invalidateKnowledgeGraphIndexingCache();
    }
  } catch {
    // Never log metadata or connector errors.
  }
  console.warn("[graphiti] Indexer key refresh did not finish. The stored key may be stale.");
}

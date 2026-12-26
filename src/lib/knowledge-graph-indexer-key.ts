import "server-only";

import providers from "../../docker/graphiti/extraction-providers.json";
import { readRawMetadataStringInternal, writeMetadataValueInternal } from "@/lib/database-metadata";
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
      if (prior?.provider === provider) return null;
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
      return prior?.provider === provider ? null : { provider, state: "unreadable" };
    }
  }

  return { provider: bound, state: unreadable ? "unreadable" : "absent" };
}

export async function refreshKnowledgeGraphIndexerKey(): Promise<void> {
  try {
    const bound = binding();
    const prior = readIndexerKeyRow();
    const next = await nextRow(bound, prior);
    if (!next) return;
    if (next.state !== "configured" && prior?.provider === next.provider && prior.state === next.state) return;
    // A provider change can land while the connector is answering.
    if (binding() !== bound) return;
    writeMetadataValueInternal(INDEXER_KEY, next);
    invalidateKnowledgeGraphIndexingCache();
  } catch {
    // Metadata and secret errors may contain credentials. Retry on the next request.
  }
}

import "server-only";

import { readRawMetadataStringInternal } from "@/lib/database-metadata";
import { decryptSecret } from "@/lib/instance-secrets";

export const INDEXER_KEY = "knowledge_graph_indexer_key";
export type IndexerKeyRow =
  | { provider: string; state: "configured"; apiKey: { ciphertext: string; iv: string } }
  | { provider: string | null; state: "absent" | "unsupported" | "unreadable" };

export function readIndexerKeyRow(raw = readRawMetadataStringInternal(INDEXER_KEY)): IndexerKeyRow | null {
  if (raw === null) return null;
  const row = JSON.parse(raw);
  if (!row || typeof row !== "object") throw new TypeError();
  return row;
}

export type KnowledgeGraphProviderKeyState = {
  providerKey: "configured" | "absent" | "unknown";
  provider: string | null;
  reason: string;
};

export type KnowledgeGraphKeyResolution = {
  key: string | null;
  provider: string | null;
  reason: string;
  storedReadFailed: boolean;
};

function stateOf(row: IndexerKeyRow | null): KnowledgeGraphProviderKeyState {
  const provider = typeof row?.provider === "string" && /^[a-z0-9][a-z0-9._-]{0,31}$/.test(row.provider)
    ? row.provider : null;
  const name = provider ? ` (${provider})` : "";
  if (row === null) {
    return {
      providerKey: "unknown", provider,
      reason: "the application has not handed over a key yet. Start it once, then run npm run kg:refresh",
    };
  }
  switch (row.state) {
    case "configured":
      return { providerKey: "configured", provider, reason: `the application supplied an extraction key${name}` };
    case "unsupported":
      return { providerKey: "absent", provider, reason: `the selected provider${name} is unsupported for extraction` };
    case "absent":
      return { providerKey: "absent", provider, reason: `no extraction key is configured${name}` };
    case "unreadable":
      return { providerKey: "unknown", provider, reason: `the provider${name} supplied no readable key` };
    default:
      throw new TypeError();
  }
}

const failed = { providerKey: "unknown", provider: null, reason: "the indexer key row could not be read" } as const;

// Only the compose generator needs the plaintext.
export function resolveKnowledgeGraphProviderKey(): KnowledgeGraphKeyResolution {
  try {
    const row = readIndexerKeyRow();
    const { provider, reason } = stateOf(row);
    if (row?.state === "configured") {
      if (provider) {
        try {
          const key = decryptSecret(row.apiKey, `${INDEXER_KEY}:${provider}`).trim();
          if (key) return { key, provider, reason, storedReadFailed: false };
        } catch {
          // A failed seal must leave the running container alone.
        }
      }
      return {
        key: null,
        provider,
        reason: `could not open the extraction key${provider ? ` (${provider})` : ""}`,
        storedReadFailed: true,
      };
    }
    return { key: null, provider, reason, storedReadFailed: false };
  } catch {
    return { key: null, provider: null, reason: failed.reason, storedReadFailed: true };
  }
}

// Cache only the state for busy episode drains. The container may still use an older key.
let cached: { at: number; state: KnowledgeGraphProviderKeyState } | undefined;

export function readKnowledgeGraphProviderKeyState(options?: { now?: number }): KnowledgeGraphProviderKeyState {
  const now = options?.now ?? Date.now();
  if (cached && now - cached.at < 60_000) return cached.state;
  let state: KnowledgeGraphProviderKeyState;
  try {
    state = stateOf(readIndexerKeyRow());
  } catch {
    state = failed;
  }
  cached = { at: now, state };
  return state;
}

export function invalidateKnowledgeGraphIndexingCache(): void {
  cached = undefined;
}

export function describeKnowledgeGraphIndexing(state: KnowledgeGraphProviderKeyState): string {
  const refresh = "Apply changes with npm run kg:refresh (npm run kg:up:prod in production).";
  if (state.providerKey === "configured") {
    return `knowledge-graph provider key CONFIGURED — ${state.reason}. ${refresh}`;
  }
  if (state.providerKey === "absent") {
    return `knowledge-graph EXTRACTION OFF — ${state.reason}. Local ranking still works. Configure a supported provider in the app. ${refresh}`;
  }
  return `knowledge-graph provider key UNKNOWN — ${state.reason}. ${refresh}`;
}

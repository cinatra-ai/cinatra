import "server-only";

import { readRawMetadataStringInternal } from "@/lib/database-metadata";
import { decryptSecret } from "@/lib/instance-secrets";

export const INDEXER_KEY = "knowledge_graph_indexer_key";

function selection(id: string): string | null {
  const raw = readRawMetadataStringInternal(`connector_config:${id}`);
  const value = raw === null ? null : JSON.parse(raw);
  if (value === null || value === "") return null;
  if (typeof value !== "string") throw new TypeError();
  return value;
}

export function readIndexerProvider() {
  return selection("llm_default_provider") ?? selection("setup_provider_selection");
}

export type IndexerKeyValue =
  | { provider: string; state: "configured"; apiKey: { ciphertext: string; iv: string } }
  | { provider: string | null; state: "pending" | "absent" | "unsupported" | "unreadable" };

export type IndexerKeyRow = IndexerKeyValue & { generation: string };

export function readIndexerKeyRow(raw = readRawMetadataStringInternal(INDEXER_KEY)): IndexerKeyRow | null {
  if (raw === null) return null;
  const row = JSON.parse(raw);
  if (typeof row?.generation !== "string") throw new TypeError();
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
  pending?: boolean;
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
    case "pending":
      return { providerKey: "unknown", provider, reason: "the application is reading the key" };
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
    const chosen = readIndexerProvider();
    if (row?.state === "pending") return { key: null, provider, reason, pending: true, storedReadFailed: false };
    if (row && chosen && chosen !== row.provider) {
      return { key: null, provider: null, reason: "the selected provider has changed", storedReadFailed: false };
    }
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

import "server-only";

import { readIndexerKey } from "@/lib/knowledge-graph-indexer-key";

export type KnowledgeGraphProviderKeyState = {
  providerKey: "configured" | "absent" | "unknown";
  provider: string | null;
  reason: string;
};

const reasons = {
  configured: "The connector has a provider key for knowledge-graph extraction.",
  absent: "Knowledge-graph extraction is off because no provider key is connected.",
  unsupported: "The indexer does not support the selected provider.",
  unreadable: "The application could not check the knowledge-graph provider key.",
};

async function readPresence(): Promise<KnowledgeGraphProviderKeyState> {
  const { state, provider } = await readIndexerKey();
  return {
    providerKey: state === "unreadable" ? "unknown" : state === "unsupported" ? "absent" : state,
    provider,
    reason: reasons[state],
  };
}

let cached: { state: KnowledgeGraphProviderKeyState; expires: number } | undefined;
let pending: Promise<KnowledgeGraphProviderKeyState> | undefined;

export function readKnowledgeGraphProviderKeyState(): Promise<KnowledgeGraphProviderKeyState> {
  if (cached && Date.now() < cached.expires) return Promise.resolve(cached.state);
  return pending ??= readPresence().then(state => {
    cached = { state, expires: Date.now() + 60_000 };
    return state;
  }).finally(() => { pending = undefined; });
}

export function describeKnowledgeGraphIndexing(state: KnowledgeGraphProviderKeyState): string {
  return state.reason;
}

import "server-only";

import { readIndexerKey } from "@/lib/knowledge-graph-indexer-key";

export type KnowledgeGraphProviderKeyState = {
  providerKey: "configured" | "absent" | "unknown";
  reason: string;
};

const reasons = {
  configured: "The connector has a provider key for knowledge-graph extraction.",
  absent: "Knowledge-graph extraction is off because no provider key is connected.",
  unsupported: "The indexer does not support the selected provider.",
  unreadable: "The application could not check the knowledge-graph provider key.",
};

export async function readKnowledgeGraphProviderKeyState(): Promise<KnowledgeGraphProviderKeyState> {
  const { state } = await readIndexerKey();
  return {
    providerKey: state === "unreadable" ? "unknown" : state === "unsupported" ? "absent" : state,
    reason: reasons[state],
  };
}

export function describeKnowledgeGraphIndexing(state: KnowledgeGraphProviderKeyState): string {
  return state.reason;
}

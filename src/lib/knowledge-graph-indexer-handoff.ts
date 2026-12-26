import "server-only";

import { randomUUID } from "node:crypto";
import { readMetadataValueInternal, writeMetadataValueInternal } from "@/lib/database-metadata";

const key = "knowledge_graph_indexer_handoff";
type Handoff = {
  /** The provider of the last handoff, or null for a start without a key. */
  provider: string | null;
  /** The indexer runs with it. */
  applied: boolean;
  /** Names the answer that is not reported yet. */
  mark?: string;
  /** The mark of an earlier answer for another provider, reported or not. */
  before?: string;
};

function readHandoff() {
  const row = readMetadataValueInternal<Handoff | null>(key, null);
  if (typeof row?.applied !== "boolean") return null;
  if (row.provider !== null && (typeof row.provider !== "string" || !row.provider.trim())) return null;
  return row;
}

/** Keep what the application is about to answer. The script sends the mark back once the indexer runs. */
export function noteIndexerHandoff(provider: string | null): string {
  const row = readHandoff();
  const same = row?.provider === provider;
  const mark = randomUUID();
  writeMetadataValueInternal(key, {
    provider,
    applied: same && row?.applied === true,
    mark,
    before: same ? row?.before : (row?.mark ?? row?.before),
  } satisfies Handoff);
  return mark;
}

/** False for a report that does not belong to the last answer. */
export function confirmIndexerHandoff(provider: string | null, mark: string): boolean {
  const row = readHandoff();
  if (row?.mark === mark && row.provider === provider) {
    writeMetadataValueInternal(key, { provider, applied: true, before: row.before } satisfies Handoff);
    return true;
  }
  // Two starts crossed, so nobody knows which provider the indexer runs with.
  if (row?.before === mark) writeMetadataValueInternal(key, null);
  return false;
}

export function readIndexerUsageState(): {
  providerKey: "configured" | "absent" | "unknown";
  provider: string | null;
  reason: string;
} {
  try {
    const row = readHandoff();
    if (row?.applied) {
      return row.provider === null
        ? { providerKey: "absent", provider: null, reason: "The indexer started without a key." }
        : { providerKey: "configured", provider: row.provider, reason: "The indexer received a provider key." };
    }
  } catch {
    // An unreadable handoff still counts as usage.
  }
  return { providerKey: "unknown", provider: null, reason: "The indexer provider is unconfirmed." };
}

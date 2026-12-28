import { decryptSecret } from "./instance-secrets";

/** What an indexer request states: its one-time value and the providers the indexer's image runs with. */
type IndexerRequest = { value: string; providers: string[] };

/** The opened request, or null when the caller did not prove the instance key. */
export function openIndexerRequest(request: Request): IndexerRequest | null {
  try {
    if (request.method !== "GET" || new URL(request.url).pathname !== "/api/knowledge-graph/indexer-key") return null;
    const header = request.headers.get("x-cinatra-indexer-request");
    if (!header) return null;
    const { value, providers } = JSON.parse(decryptSecret(JSON.parse(header), "knowledge-graph-indexer-key:request"));
    if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) return null;
    if (!Array.isArray(providers) || !providers.length || providers.some((name) => typeof name !== "string" || !name)) return null;
    return { value, providers };
  } catch {
    return null;
  }
}

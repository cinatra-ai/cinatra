import { decryptSecret } from "./instance-secrets";

/** The one-time value of an indexer request, or null when the caller did not prove the instance key. */
export function openIndexerRequest(request: Request): string | null {
  try {
    if (request.method !== "GET" || new URL(request.url).pathname !== "/api/knowledge-graph/indexer-key") return null;
    const header = request.headers.get("x-cinatra-indexer-request");
    if (!header) return null;
    const value = decryptSecret(JSON.parse(header), "knowledge-graph-indexer-key:request");
    return /^[0-9a-f]{64}$/.test(value) ? value : null;
  } catch {
    return null;
  }
}

import "server-only";

import { openIndexerRequest } from "@/lib/indexer-request";
import { encryptSecret } from "@/lib/instance-secrets";

// The knowledge-graph indexer asks the running application for the key of the
// selected provider (cinatra#5114). The path is public in the route guard: this
// handler alone authenticates. Nothing here is logged.

export const dynamic = "force-dynamic";

const headers = { "Cache-Control": "no-store" };
/** The one answer to everyone who is not the indexer of this instance. */
const unknown = () => new Response(null, { status: 404, headers });

export async function GET(request: Request) {
  const value = openIndexerRequest(request);
  if (!value) return unknown();
  try {
    const { readIndexerKey } = await import("@/lib/knowledge-graph-indexer-key");
    const answer = JSON.stringify(await readIndexerKey());
    return Response.json(encryptSecret(answer, `knowledge-graph-indexer-key:answer:${value}`), { headers });
  } catch {
    return new Response(null, { status: 503, headers });
  }
}

export { unknown as HEAD, unknown as POST, unknown as PUT, unknown as PATCH, unknown as DELETE, unknown as OPTIONS };

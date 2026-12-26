import "server-only";

import { encryptSecret } from "@/lib/instance-secrets";
import { openIndexerRequest } from "@/lib/indexer-request";

export const dynamic = "force-dynamic";
export const revalidate = 0;

const headers = { "Cache-Control": "no-store" };

export async function GET(request: Request) {
  const value = openIndexerRequest(request);
  if (!value) return new Response(null, { status: 404, headers });
  try {
    const { readIndexerKey } = await import("@/lib/knowledge-graph-indexer-key");
    const answer = await readIndexerKey();
    const { state, provider } = answer;
    const key = answer.state === "configured" ? answer.key : undefined;
    const sealed = encryptSecret(JSON.stringify({ state, provider, key }), `knowledge-graph-indexer-key:answer:${value}`);
    return Response.json(sealed, { headers });
  } catch {
    return new Response(null, { status: 503, headers });
  }
}

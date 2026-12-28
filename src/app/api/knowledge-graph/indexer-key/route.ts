import "server-only";

import { encryptSecret } from "@/lib/instance-secrets";
import { openIndexerRequest } from "@/lib/indexer-request";

export const dynamic = "force-dynamic";
export const revalidate = 0;

const headers = { "Cache-Control": "no-store" };

export async function GET(request: Request) {
  const asked = openIndexerRequest(request);
  if (!asked) return new Response(null, { status: 404, headers });
  try {
    const { readIndexerKey } = await import("@/lib/knowledge-graph-indexer-key");
    const answer = await readIndexerKey(asked.providers);
    const { state, provider } = answer;
    const key = answer.state === "configured" ? answer.key : undefined;
    const sealed = encryptSecret(JSON.stringify({ state, provider, key }), `knowledge-graph-indexer-key:answer:${asked.value}`);
    return Response.json(sealed, { headers });
  } catch {
    return new Response(null, { status: 503, headers });
  }
}

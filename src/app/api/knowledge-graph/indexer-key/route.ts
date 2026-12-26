import "server-only";

import { encryptSecret } from "@/lib/instance-secrets";
import { isAuthorizedBridgeRequest } from "@/lib/wayflow-bridge-auth";

export const dynamic = "force-dynamic";
export const revalidate = 0;

const headers = { "Cache-Control": "no-store" };

export async function GET(request: Request) {
  try {
    if (!isAuthorizedBridgeRequest(request) || request.method !== "GET" ||
        new URL(request.url).pathname !== "/api/knowledge-graph/indexer-key") {
      return new Response(null, { status: 404, headers });
    }
    const { readIndexerKey } = await import("@/lib/knowledge-graph-indexer-key");
    const answer = await readIndexerKey();
    const { state, provider } = answer;
    const apiKey = answer.state === "configured"
      ? encryptSecret(answer.key, `knowledge-graph-indexer-key:${provider}`)
      : undefined;
    return Response.json({ state, provider, apiKey }, { headers });
  } catch {
    return Response.json({ state: "unreadable" }, { status: 503, headers });
  }
}

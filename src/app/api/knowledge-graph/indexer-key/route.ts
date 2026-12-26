import "server-only";

import providers from "../../../../../docker/graphiti/extraction-providers.json";
import { confirmIndexerHandoff, noteIndexerHandoff } from "@/lib/knowledge-graph-indexer-handoff";
import { encryptSecret } from "@/lib/instance-secrets";
import { isAuthorizedBridgeRequest } from "@/lib/wayflow-bridge-auth";

export const dynamic = "force-dynamic";
export const revalidate = 0;

const headers = { "Cache-Control": "no-store" };

function authorized(request: Request, method: string) {
  return request.method === method && new URL(request.url).pathname === "/api/knowledge-graph/indexer-key"
    && isAuthorizedBridgeRequest(request);
}

export async function GET(request: Request) {
  if (!authorized(request, "GET")) return new Response(null, { status: 404, headers });
  try {
    const { readIndexerKey } = await import("@/lib/knowledge-graph-indexer-key");
    const answer = await readIndexerKey();
    const { state, provider } = answer;
    const apiKey = answer.state === "configured"
      ? encryptSecret(answer.key, `knowledge-graph-indexer-key:${provider}`)
      : undefined;
    const mark = state === "unreadable" ? undefined : noteIndexerHandoff(state === "configured" ? provider : null);
    return Response.json({ state, provider, apiKey, mark }, { headers });
  } catch {
    return Response.json({ state: "unreadable" }, { status: 503, headers });
  }
}

/** The script reports that the indexer runs with the answer named by the mark. */
export async function POST(request: Request) {
  if (!authorized(request, "POST")) return new Response(null, { status: 404, headers });
  const body = await request.json().catch(() => null);
  if (!body || Object.keys(body).length !== 2 || typeof body.mark !== "string" ||
      (body.provider !== null && !providers.includes(body.provider))) {
    return new Response(null, { status: 400, headers });
  }
  try {
    return new Response(null, { status: confirmIndexerHandoff(body.provider, body.mark) ? 204 : 409, headers });
  } catch {
    return new Response(null, { status: 503, headers });
  }
}

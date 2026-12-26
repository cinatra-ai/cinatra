import type { NangoSystemSurface } from "@cinatra-ai/sdk-extensions";
import { offersProvider } from "../provider-connection";
import { NextResponse } from "next/server";
import { requestKnowledgeGraphKeyRefresh } from "@/lib/knowledge-graph-key-refresh";
import { getNangoSystem } from "@/lib/nango-system";
import "@/lib/register-connection-ownership-readers";

export const dynamic = "force-dynamic";

async function watchConnection(request: Request, gateway: NangoSystemSurface) {
  try {
    const config = (await request.clone().json())?.providerConfigKey;
    if (typeof config !== "string" || !config) return () => false;
    const key = Object.values(gateway.connectorDefinitions ?? {}).find(
      (definition) => definition.providerConfigKey === config,
    )?.key ?? Object.entries(gateway.providerConfigKeys).find(([, value]) => value === config)?.[0];
    if (!key || !(await offersProvider(key))) return () => false;
    const snapshot = () => {
      try {
        return JSON.stringify(gateway.listSavedNangoConnections(key));
      } catch {
        return undefined;
      }
    };
    const before = snapshot();
    return () => before === undefined || snapshot() !== before;
  } catch {
    return () => true;
  }
}

export async function POST(request: Request) {
  // Resolution miss => a DEFINED 503 with a marker -- NEVER a silent 200 (the
  // unauthenticated webhook must not pretend it processed an auth event).
  // Unreachable in prod: nango is a systemExtension whose REQUIRED activation
  // is boot-armed; this guards degraded/build contexts only (test-pinned).
  const nango = getNangoSystem();
  if (!nango) {
    return NextResponse.json(
      { error: "The connection service is not available.", code: "nango-system-unavailable" },
      { status: 503 },
    );
  }
  const changed = await watchConnection(request, nango);
  const result = await nango.handleNangoWebhookRequest(request);
  const status = result.status ?? 200;
  if (status >= 200 && status < 300 && (result.body.ok === true || result.body.success === true) && changed()) {
    requestKnowledgeGraphKeyRefresh();
  }
  return NextResponse.json(result.body, { status });
}

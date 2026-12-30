import { NextResponse } from "next/server";
import { gatewayRefusal, getNangoSystem } from "@/lib/nango-system";
import "@/lib/register-connection-ownership-readers";

export const dynamic = "force-dynamic";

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
  const result = await nango.handleNangoWebhookRequest(request);
  return result.body.ok === true
    ? NextResponse.json({ ok: true })
    : NextResponse.json(...gatewayRefusal(result, "The callback was not processed."));
}

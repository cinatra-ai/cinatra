/**
 * The connection of this instance to an account on the marketplace
 * (marketplace#519). Platform administrators only; the callers are
 * fetch() calls, so a refusal is JSON and not a redirect.
 *
 *   POST    starts a connection; answers the address on the marketplace to go to
 *   GET     reads the stored connection and does nothing else; never a key or
 *           anything derived from one
 *   DELETE  ends the connection
 *
 * A request without a session gets the sign-in proxy's redirect, as on every
 * route under /configuration, and does not reach this handler.
 *
 * The check against other sites needs NEXT_PUBLIC_APP_URL set to the
 * application's address, like the other routes with this check.
 */
import { NextResponse } from "next/server";

import { rejectCrossOrigin } from "@/lib/admin-origin-guard";
import { getAuthSession, isPlatformAdmin } from "@/lib/auth-session";
import {
  endMarketplaceConnection,
  readMarketplaceConnection,
  startMarketplaceConnection,
} from "@/lib/marketplace-connection";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const answer = (body: unknown, status = 200) =>
  NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });

/**
 * GET answers only what this instance has stored after its last operation and
 * never asks the marketplace; whether the connection still works there (ended,
 * refused for a staff account, unreachable) only a refresh says, and of these
 * answers it stores only that a connection has ended.
 */
export async function GET() {
  const session = await getAuthSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!isPlatformAdmin(session)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  return answer(readMarketplaceConnection());
}

export async function POST(request: Request) {
  const refused = rejectCrossOrigin(request);
  if (refused) return refused;
  const session = await getAuthSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!isPlatformAdmin(session)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const sessionId = session.session?.id;
  if (!sessionId) return answer({ reason: "failed" }, 409);
  const started = await startMarketplaceConnection({ userId: session.user.id, sessionId });
  return started.ok ? answer({ address: started.address }) : answer({ reason: started.reason }, 409);
}

export async function DELETE(request: Request) {
  const refused = rejectCrossOrigin(request);
  if (refused) return refused;
  const session = await getAuthSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!isPlatformAdmin(session)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const result = await endMarketplaceConnection();
  return answer(result, result.ended ? 200 : 409);
}

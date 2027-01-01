/**
 * POST reads the connection as the marketplace has it now and finishes what
 * waits (marketplace#519). Platform administrators only; the caller is a
 * fetch() call, so a refusal is JSON.
 *
 * A request without a session gets the sign-in proxy's redirect, as on every
 * route under /configuration, and does not reach this handler.
 *
 * The check against other sites needs NEXT_PUBLIC_APP_URL set to the
 * application's address, like the other routes with this check.
 */
import { redirect } from "next/navigation";
import { NextResponse } from "next/server";

import { rejectCrossOrigin } from "@/lib/admin-origin-guard";
import { getAuthSession, isPlatformAdmin, requireAdminSession } from "@/lib/auth-session";
import { refreshMarketplaceConnection } from "@/lib/marketplace-connection";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** An old in-app detail link (scope "connect") has this address: it goes where it went. */
export async function GET() {
  await requireAdminSession();
  redirect("/configuration/marketplace");
}

export async function POST(request: Request) {
  const refused = rejectCrossOrigin(request);
  if (refused) return refused;
  const session = await getAuthSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!isPlatformAdmin(session)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const result = await refreshMarketplaceConnection();
  return NextResponse.json(result, { status: "reason" in result ? 409 : 200, headers: { "Cache-Control": "no-store" } });
}

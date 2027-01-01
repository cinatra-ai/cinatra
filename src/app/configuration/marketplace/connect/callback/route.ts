/**
 * The browser comes back from the marketplace (marketplace#519).
 * Only the administrator's session that started the connection finishes it.
 * The answer is a redirect with a fixed word; the code and the key are in no
 * address, log or error.
 */
import { redirect } from "next/navigation";
import { NextResponse } from "next/server";

import { buildSignInPath } from "@/lib/auth-redirect-target";
import { getAuthSession, isPlatformAdmin, requireAdminSession } from "@/lib/auth-session";
import { completeMarketplaceConnection, ownOrigin } from "@/lib/marketplace-connection";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const SETTINGS_PATH = "/configuration/environment";

function goTo(path: string) {
  const response = NextResponse.redirect(`${ownOrigin()}${path}`, 303);
  response.headers.set("Cache-Control", "no-store");
  response.headers.set("Referrer-Policy", "no-referrer");
  return response;
}

/** The framework would answer HEAD with GET, which uses the request up. */
export function HEAD() {
  return new NextResponse(null, { status: 405, headers: { Allow: "GET", "Cache-Control": "no-store" } });
}

export async function GET(request: Request) {
  const query = new URL(request.url).searchParams;
  // No code, state or error: not a return from the marketplace but an old in-app detail link (scope "connect").
  if (!["code", "state", "error"].some((name) => query.has(name))) {
    await requireAdminSession();
    redirect("/configuration/marketplace");
  }
  // Nothing is thrown out of here: an error report would hold the address.
  try {
    // Read here and not through requireAdminSession: its sign-in redirect keeps
    // the address the person came from.
    const session = await getAuthSession();
    if (!session) return goTo(buildSignInPath(SETTINGS_PATH));
    if (!isPlatformAdmin(session)) return goTo("/not-authorized");
    const sessionId = session.session?.id;
    if (!sessionId) return goTo(`${SETTINGS_PATH}?marketplaceConnection=other_session`);
    const outcome = await completeMarketplaceConnection(
      { userId: session.user.id, sessionId },
      {
        state: query.get("state"),
        code: query.get("code"),
        issuer: query.get("iss"),
        error: query.get("error"),
      },
    );
    return goTo(`${SETTINGS_PATH}?marketplaceConnection=${outcome}`);
  } catch {
    return goTo(`${SETTINGS_PATH}?marketplaceConnection=failed`);
  }
}

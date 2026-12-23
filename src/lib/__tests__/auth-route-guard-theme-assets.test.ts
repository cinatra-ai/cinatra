/**
 * The request guard admits the public read road of uploaded branding assets
 * (cinatra#6666) without a session, and nothing beside it: GET of
 * /api/theme-assets/<theme-id>/<fixed branding name> only. The upload, every
 * other name or depth, and the artifact store keep the sign-in redirect.
 *
 *   pnpm exec vitest run src/lib/__tests__/auth-route-guard-theme-assets.test.ts
 */
import { describe, expect, it } from "vitest";
import type { NextRequest } from "next/server";

import { guardAppRoute } from "../auth-route-guard";
import { THEME_PACKS } from "../theme/operator-theme";

const THEME = THEME_PACKS[0];

/** A request without a session cookie, as the sign-in page's visitor sends it. */
function sessionless(pathname: string, method = "GET"): NextRequest {
  return {
    nextUrl: { pathname, search: "", searchParams: new URLSearchParams() },
    url: `http://localhost:3000${pathname}`,
    method,
    cookies: { get: () => undefined },
    headers: new Headers(),
  } as unknown as NextRequest;
}

describe("the request guard admits the read road, and only it, without a session", () => {
  it("lets a sessionless GET of an asset through", async () => {
    const response = await guardAppRoute(sessionless(`/api/theme-assets/${THEME}/mark.svg`));
    expect(response.status).toBe(200);
    expect(response.headers.get("location")).toBeNull();
  });

  it.each([
    [`/api/theme-assets/${THEME}/mark.svg`, "POST"],
    [`/api/theme-assets/${THEME}/notes.txt`, "GET"],
    [`/api/theme-assets/${THEME}/sub/mark.svg`, "GET"],
    [`/api/theme-assets/${THEME}`, "GET"],
    ["/api/theme-assets", "GET"],
    ["/api/admin/appearance/branding-asset", "POST"],
    ["/api/artifacts/private", "GET"],
  ])("sends %s (%s) to sign in", async (pathname, method) => {
    const response = await guardAppRoute(sessionless(pathname, method));
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toContain("/sign-in");
  });
});

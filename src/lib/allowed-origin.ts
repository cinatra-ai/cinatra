// The origin check of the upload routes: a request that names an origin must
// name this application's own. A request without one is passed on, as server
// actions pass it on; the route still checks its caller.

export function isAllowedOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return true; // same-origin / non-CORS form post
  try {
    const allowed = new URL(
      process.env.BETTER_AUTH_URL ?? "http://localhost:3000",
    );
    return new URL(origin).origin === allowed.origin;
  } catch {
    return false;
  }
}

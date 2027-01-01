import type { NextRequest } from "next/server";
import { guardAppRoute } from "@/lib/auth-route-guard";

// NODE-RUNTIME INVARIANT. In Next.js 16 the proxy (this file, the renamed
// middleware) ALWAYS runs on the Node.js runtime — declaring a `runtime` in the
// config below is a build error (E1031, "Proxy always runs on Node.js runtime").
// Do NOT add one. This guarantee is load-bearing for widget-stream runtime
// trust (slice 4): `guardAppRoute` reads a per-replica in-memory approved-slug
// snapshot that a boot-time background refresher (instrumentation.node) keeps
// warm; both run in the same Node process (the snapshot is anchored on
// globalThis), so the guard sees the refresher's writes. Forcing the edge
// runtime would sandbox this away and silently break that liveness layer (see
// src/lib/widget-stream-runtime-slug-snapshot.ts). The snapshot is pure
// liveness, never the authz boundary — each widget route self-authenticates.
export async function proxy(request: NextRequest) {
  return guardAppRoute(request);
}

// REQUEST BODIES. For an address the proxy runs for, Next.js keeps a copy of the
// body and cuts it, without an error, at `experimental.proxyClientMaxBodySize`
// (10 MB by default); the route handler then reads the cut body. The three upload
// addresses named first take larger bodies, so the proxy leaves them out. That
// removes no protection: `guardAppRoute` passes them on untouched (they are on
// its public list), and such a route checks its caller itself.
//
// Whoever adds a route that accepts more than that has to add its exact address,
// ending in `$`, to the matcher below and to the public list of `guardAppRoute`,
// to check the caller in the route, and to enter the address in
// src/lib/__tests__/proxy-body-limit.test.ts, which compares the matcher as a
// whole. Otherwise the route reads a cut body. That test fails for a whole number
// of MiB above the proxy's limit, written in such a route or in a module it
// imports; its header says what it does not read.
//
// The matcher has to stay a literal in this file: Next.js reads it at build time.
export const config = {
  matcher: ["/((?!api/artifacts/upload$|api/cli/extensions/submit$|api/extensions/upload$|_next/static|_next/image|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico|css|js|map|txt|xml)$).*)"],
};

// @vitest-environment node
/**
 * The proxy and the request bodies (cinatra#7212).
 *
 * When the proxy runs for an address, Next.js keeps a copy of the request body
 * for it and cuts that copy, WITHOUT an error, at 10 MB. The route handler then
 * reads the cut body. The upload addresses that accept more therefore stand
 * outside the proxy's matcher.
 *
 * The matcher is compared as a whole, so any change to it fails here. This test
 * does NOT find a new route that accepts more than 10 MB; src/proxy.ts says what
 * to do for one. That a route refuses a body above its own limit is tested
 * beside the route.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { beforeAll, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { config, proxy } from "../../proxy";

const LEFT_OUT = ["/api/artifacts/upload", "/api/cli/extensions/submit", "/api/extensions/upload"];

let proxyRunsFor: (address: string) => boolean = () => true;

beforeAll(async () => {
  // Next's testing entry expects the global its own server sets.
  (globalThis as { AsyncLocalStorage?: unknown }).AsyncLocalStorage ??= AsyncLocalStorage;
  const { unstable_doesMiddlewareMatch } = await import("next/experimental/testing/server");
  proxyRunsFor = (url) => unstable_doesMiddlewareMatch({ config, nextConfig: {}, url });
});

describe("request bodies and the proxy (cinatra#7212)", () => {
  it("has exactly this matcher", () => {
    expect(config).toEqual({
      matcher: [
        "/((?!api/artifacts/upload$|api/cli/extensions/submit$|api/extensions/upload$|_next/static|_next/image|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico|css|js|map|txt|xml)$).*)",
      ],
    });
  });

  it.each(LEFT_OUT)("leaves out %s, but not the addresses beside and below it", (address) => {
    expect(proxyRunsFor(address)).toBe(false);
    expect(proxyRunsFor(`${address}?x=1`)).toBe(false);
    expect(proxyRunsFor(`${address}/x`)).toBe(true);
    expect(proxyRunsFor(`${address}s`)).toBe(true);
    expect(proxyRunsFor(`/x${address}`)).toBe(true);
  });

  it.each(["/", "/chat", "/api/projects/x", "/api/cli/agents/import", "/api/artifacts/x/edit"])(
    "runs for %s",
    (address) => {
      expect(proxyRunsFor(address)).toBe(true);
    },
  );

  it.each(LEFT_OUT)("removes no protection from %s: the guard passes it on untouched", async (address) => {
    for (const method of ["GET", "POST"]) {
      const answer = await proxy(new NextRequest(`http://localhost:3000${address}`, { method }));
      expect([method, answer.status, [...answer.headers]]).toEqual([
        method,
        200,
        [["x-middleware-next", "1"]],
      ]);
    }
  });
});

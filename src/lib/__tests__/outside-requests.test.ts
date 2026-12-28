// cinatra#7965: work of the server for a person who asks nothing now.
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

// Loaded here, so a missing module is a failed test and not a file that does not load.
const { keepStartOfServer, outsideRequests } = (await import("@/lib/outside-requests")
  .catch(() => ({}))) as typeof import("@/lib/outside-requests");

it("runs work, and what it starts later, outside of the request that it begins in", async () => {
  expect(outsideRequests, "work can leave its request").toBeTypeOf("function");
  const request = new AsyncLocalStorage<string>();
  // Without the start there is no clean place. The work must not run in the request then.
  expect(() => request.run("of A", () => outsideRequests(() => request.getStore()))).toThrow("start of the server");

  keepStartOfServer();
  // A second call, here inside a request, changes nothing.
  request.run("of A", keepStartOfServer);
  const seen = await request.run("of A", () =>
    outsideRequests(async () => {
      const now = request.getStore();
      await new Promise((resolve) => setTimeout(resolve, 1));
      return [now, request.getStore()];
    }));
  expect(seen).toEqual([undefined, undefined]);
  expect(request.run("of A", () => [outsideRequests(() => null), request.getStore()])).toEqual([null, "of A"]);
});

it("keeps the start when the server starts, before the rest of its startup", () => {
  const entry = readFileSync(new URL("../../instrumentation.ts", import.meta.url), "utf8");
  const places = [
    'if (process.env.NEXT_RUNTIME === "nodejs") {',
    'const { keepStartOfServer } = await import("@/lib/outside-requests");',
    "    keepStartOfServer();",
    'const { register: registerNode } = await import("./instrumentation.node");',
  ].map((line) => entry.indexOf(line));
  expect(places).not.toContain(-1);
  expect(places).toEqual(places.toSorted((a, b) => a - b));
});

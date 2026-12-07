/**
 * cinatra#5375: the core API index lists only routes that exist in the app.
 * Every route it lists has a route file under src/app.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { GET } from "../route";

const REPO_ROOT = path.resolve(__dirname, "..", "..", "..", "..", "..");

describe("cinatra#5375: the core API index", () => {
  it("lists only routes that have a route file in the app", async () => {
    const res = await GET();
    const body = (await res.json()) as { routes: Record<string, string> };
    const missing = Object.entries(body.routes).filter(
      ([, route]) => !existsSync(path.join(REPO_ROOT, "src", "app", ...route.split("/").filter(Boolean), "route.ts")),
    );
    expect(missing).toEqual([]);
  });
});

/**
 * The public read road of uploaded branding assets (cinatra#6666): it serves an
 * uploaded asset without a session, with its content type, nosniff and a
 * sandboxing CSP, and answers 404 for every path outside `<data>/themes/`.
 *
 * The request guard's admission of this road is pinned in
 * src/lib/__tests__/auth-route-guard-theme-assets.test.ts.
 *
 *   pnpm exec vitest run "src/app/api/theme-assets/[theme]/[file]/__tests__/route.test.ts"
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

vi.mock("@/lib/database", () => ({
  readMetadataValueFromDatabase: (_key: string, fallback: unknown) => fallback,
  writeMetadataValueToDatabase: () => {},
}));

import { ARTIFACT_DATA_ROOT_ENV } from "@/lib/artifacts/artifact-data-root";
import { THEME_PACKS } from "@/lib/theme/operator-theme";

const THEME = THEME_PACKS[0];
type RouteModule = typeof import("../route");

/** The module, loaded inside a test: where it does not exist yet, the file
 *  still loads and the test fails by an assertion that names the module. */
async function loadRoute(): Promise<RouteModule> {
  let loaded: RouteModule | null = null;
  let reason = "";
  try {
    loaded = await import("../route");
  } catch (err) {
    reason = ` (${String(err)})`;
  }
  expect(loaded, `src/app/api/theme-assets/[theme]/[file]/route.ts exists${reason}`).not.toBeNull();
  return loaded!;
}

const SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>`;

let dataDir: string;
let priorEnv: string | undefined;

beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), "theme-assets-route-"));
  priorEnv = process.env[ARTIFACT_DATA_ROOT_ENV];
  process.env[ARTIFACT_DATA_ROOT_ENV] = path.join(dataDir, "artifacts");
  mkdirSync(path.join(dataDir, "themes", THEME), { recursive: true });
  writeFileSync(path.join(dataDir, "themes", THEME, "mark.svg"), SVG);
  mkdirSync(path.join(dataDir, "artifacts"), { recursive: true });
  writeFileSync(path.join(dataDir, "artifacts", "private.png"), "private");
});

afterEach(() => {
  if (priorEnv === undefined) delete process.env[ARTIFACT_DATA_ROOT_ENV];
  else process.env[ARTIFACT_DATA_ROOT_ENV] = priorEnv;
  rmSync(dataDir, { recursive: true, force: true });
});

const get = async (theme: string, file: string) =>
  (await loadRoute()).GET(new Request(`http://localhost:3000/api/theme-assets/${theme}/${file}`), {
    params: Promise.resolve({ theme, file }),
  });

describe("GET /api/theme-assets/<theme>/<file>", () => {
  it("serves an uploaded asset with its type, nosniff and a sandboxing CSP", async () => {
    const response = await get(THEME, "mark.svg");
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(SVG);
    expect(response.headers.get("content-type")).toBe("image/svg+xml");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("content-security-policy")).toBe("default-src 'none'; style-src 'unsafe-inline'; sandbox");
  });

  it.each([
    [THEME, "wordmark.svg"],
    [THEME, "../artifacts/private.png"],
    ["..", "artifacts"],
    ["artifacts", "private.png"],
    [THEME, "mark.svg.bak"],
    [THEME, "mark.ico"],
    ["unknown-theme", "mark.svg"],
  ])("answers 404 for %s / %s", async (theme, file) => {
    const response = await get(theme, file);
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("");
  });
});

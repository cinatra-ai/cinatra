/**
 * The upload of a branding asset (cinatra#6666): admin only, same origin, the
 * type from the bytes, the size cap, an unsafe SVG refused, and an accepted
 * file stored in the theme's folder with the instance path as the answer.
 *
 *   pnpm exec vitest run src/app/api/admin/appearance/branding-asset/__tests__/route.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { ActorContext } from "@/lib/authz/actor-context";

const getActorContext = vi.fn<() => Promise<ActorContext | undefined>>();
const logAuditEventStrict = vi.fn();

vi.mock("@/lib/auth-session", () => ({
  getActorContext: () => getActorContext(),
}));
vi.mock("@/lib/authz/audit", () => ({
  logAuditEventStrict: (input: unknown) => logAuditEventStrict(input),
}));
vi.mock("@/lib/database", () => ({
  readMetadataValueFromDatabase: (_key: string, fallback: unknown) => fallback,
  writeMetadataValueToDatabase: () => {},
  readConnectorConfigFromDatabase: (_key: string, fallback: unknown) => fallback,
  writeConnectorConfigToDatabase: () => {},
  deleteConnectorConfig: () => {},
}));

import { ARTIFACT_DATA_ROOT_ENV } from "@/lib/artifacts/artifact-data-root";
import { THEME_PACKS } from "@/lib/theme/operator-theme";

const THEME = THEME_PACKS[0];
/** The logo cap of the upload road (src/lib/theme/branding-asset.ts). */
const LOGO_MAX_BYTES = 512 * 1024;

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
  expect(loaded, `src/app/api/admin/appearance/branding-asset/route.ts exists${reason}`).not.toBeNull();
  return loaded!;
}
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

const admin: ActorContext = {
  principalType: "HumanUser",
  principalId: "user-admin",
  authSource: "route",
  policyVersion: "test",
  platformRole: "platform_admin",
  organizationId: "org-1",
} as unknown as ActorContext;
const member: ActorContext = { ...admin, principalId: "user-member", platformRole: "member" } as unknown as ActorContext;

async function upload(
  parts: { theme?: string; field?: string; bytes?: Uint8Array<ArrayBuffer>; name?: string },
  origin = "http://localhost:3000",
) {
  const body = new FormData();
  if (parts.theme !== undefined) body.set("theme", parts.theme);
  if (parts.field !== undefined) body.set("field", parts.field);
  if (parts.bytes) body.set("file", new Blob([parts.bytes]), parts.name ?? "upload.png");
  return (await loadRoute()).POST(new Request("http://localhost:3000/api/admin/appearance/branding-asset", { method: "POST", headers: { origin }, body }));
}

let dataDir: string;
let priorEnv: string | undefined;

beforeEach(() => {
  getActorContext.mockReset();
  logAuditEventStrict.mockReset();
  logAuditEventStrict.mockResolvedValue({ id: "audit-1" });
  process.env.NEXT_PUBLIC_APP_URL = "http://localhost:3000";
  dataDir = mkdtempSync(path.join(tmpdir(), "branding-asset-route-"));
  priorEnv = process.env[ARTIFACT_DATA_ROOT_ENV];
  process.env[ARTIFACT_DATA_ROOT_ENV] = path.join(dataDir, "artifacts");
});

afterEach(() => {
  if (priorEnv === undefined) delete process.env[ARTIFACT_DATA_ROOT_ENV];
  else process.env[ARTIFACT_DATA_ROOT_ENV] = priorEnv;
  rmSync(dataDir, { recursive: true, force: true });
});

const markFile = () => path.join(dataDir, "themes", THEME, "mark.png");

describe("POST /api/admin/appearance/branding-asset", () => {
  it("refuses a visitor without a session", async () => {
    getActorContext.mockResolvedValue(undefined);
    const response = await upload({ theme: THEME, field: "markUrl", bytes: PNG });
    expect(response.status).toBe(401);
    expect(existsSync(markFile())).toBe(false);
  });

  it("refuses a non-administrator and stores nothing", async () => {
    getActorContext.mockResolvedValue(member);
    const response = await upload({ theme: THEME, field: "markUrl", bytes: PNG });
    expect(response.status).toBe(403);
    expect(existsSync(markFile())).toBe(false);
    expect(logAuditEventStrict).not.toHaveBeenCalled();
  });

  it("refuses a cross-origin request", async () => {
    getActorContext.mockResolvedValue(admin);
    const response = await upload({ theme: THEME, field: "markUrl", bytes: PNG }, "https://evil.example");
    expect(response.status).toBe(403);
    expect(existsSync(markFile())).toBe(false);
  });

  it("refuses a wrong type, whatever the file is called", async () => {
    getActorContext.mockResolvedValue(admin);
    const response = await upload({ theme: THEME, field: "markUrl", bytes: new TextEncoder().encode("GIF89a"), name: "mark.png" });
    expect(response.status).toBe(422);
    expect(((await response.json()) as { error: string }).error).toContain("PNG, WebP or SVG");
    expect(existsSync(markFile())).toBe(false);
  });

  it("refuses an oversized file", async () => {
    getActorContext.mockResolvedValue(admin);
    const big = new Uint8Array(LOGO_MAX_BYTES + 1);
    big.set(PNG);
    const response = await upload({ theme: THEME, field: "markUrl", bytes: big });
    expect(response.status).toBe(422);
    expect(((await response.json()) as { error: string }).error).toContain("larger than");
    expect(existsSync(markFile())).toBe(false);
  });

  it("refuses an unsafe SVG", async () => {
    getActorContext.mockResolvedValue(admin);
    const svg = new TextEncoder().encode(`<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`);
    const response = await upload({ theme: THEME, field: "markUrl", bytes: svg, name: "mark.svg" });
    expect(response.status).toBe(422);
    expect(existsSync(path.join(dataDir, "themes", THEME, "mark.svg"))).toBe(false);
  });

  it("refuses an unknown theme, an unknown field and a missing file", async () => {
    getActorContext.mockResolvedValue(admin);
    expect((await upload({ theme: "../artifacts", field: "markUrl", bytes: PNG })).status).toBe(422);
    expect((await upload({ theme: THEME, field: "name", bytes: PNG })).status).toBe(422);
    expect((await upload({ theme: THEME, field: "markUrl" })).status).toBe(400);
    expect(existsSync(path.join(dataDir, "artifacts"))).toBe(false);
  });

  it("stores an accepted file in the theme folder, audits it and answers with the instance path", async () => {
    getActorContext.mockResolvedValue(admin);
    const response = await upload({ theme: THEME, field: "markUrl", bytes: PNG });
    expect(response.status).toBe(200);
    const { url } = (await response.json()) as { url: string };
    expect(url).toMatch(new RegExp(`^/api/theme-assets/${THEME}/mark\\.png\\?v=[0-9a-f]{12}$`));
    expect(existsSync(markFile())).toBe(true);
    expect(logAuditEventStrict).toHaveBeenCalledTimes(1);
    expect(logAuditEventStrict.mock.calls[0][0]).toMatchObject({
      operation: "settings.appearance.asset.upload",
      metadata: { theme: THEME, field: "markUrl", type: "png" },
    });
  });

  it("stores nothing when the audit write fails", async () => {
    getActorContext.mockResolvedValue(admin);
    logAuditEventStrict.mockRejectedValue(new Error("db down"));
    const response = await upload({ theme: THEME, field: "markUrl", bytes: PNG });
    expect(response.status).toBe(503);
    expect(existsSync(markFile())).toBe(false);
  });
});

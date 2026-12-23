/**
 * The store of uploaded branding assets (cinatra#6666): the themes folder is the
 * sibling of the artifact data root, one folder per theme, one file per field,
 * and the read never leaves the themes folder.
 *
 *   pnpm exec vitest run src/lib/theme/__tests__/branding-asset-store.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

vi.mock("@/lib/database", () => ({
  readMetadataValueFromDatabase: (_key: string, fallback: unknown) => fallback,
  writeMetadataValueToDatabase: () => {},
}));

import { ARTIFACT_DATA_ROOT_ENV } from "@/lib/artifacts/artifact-data-root";
import { readBrandingAsset, resolveThemeAssetsRoot, writeBrandingAsset } from "../branding-asset-store";
import { THEME_PACKS } from "../operator-theme";

const THEME = THEME_PACKS[0];
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const SVG = new TextEncoder().encode(`<svg xmlns="http://www.w3.org/2000/svg"/>`);

let dataDir: string;
let priorEnv: string | undefined;

beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), "branding-asset-store-"));
  priorEnv = process.env[ARTIFACT_DATA_ROOT_ENV];
  process.env[ARTIFACT_DATA_ROOT_ENV] = path.join(dataDir, "artifacts");
});

afterEach(() => {
  if (priorEnv === undefined) delete process.env[ARTIFACT_DATA_ROOT_ENV];
  else process.env[ARTIFACT_DATA_ROOT_ENV] = priorEnv;
  rmSync(dataDir, { recursive: true, force: true });
});

describe("resolveThemeAssetsRoot", () => {
  it("is the themes folder beside the artifact data root", () => {
    expect(resolveThemeAssetsRoot()).toBe(path.join(dataDir, "themes"));
  });

  it("follows a deployment's /data/artifacts to /data/themes", () => {
    process.env[ARTIFACT_DATA_ROOT_ENV] = "/data/artifacts";
    expect(resolveThemeAssetsRoot()).toBe("/data/themes");
  });
});

describe("writeBrandingAsset and readBrandingAsset", () => {
  it("writes <themes>/<theme>/<fixed name> and answers with a versioned instance path", async () => {
    const { fileName, url } = await writeBrandingAsset({ theme: THEME, field: "markUrl", type: "png", bytes: PNG });
    expect(fileName).toBe("mark.png");
    expect(url).toMatch(new RegExp(`^/api/theme-assets/${THEME}/mark\\.png\\?v=[0-9a-f]{12}$`));
    expect(existsSync(path.join(dataDir, "themes", THEME, "mark.png"))).toBe(true);
    expect(existsSync(path.join(dataDir, "artifacts"))).toBe(false);

    const read = await readBrandingAsset({ theme: THEME, fileName: "mark.png" });
    expect(read?.type).toBe("png");
    expect(Array.from(read?.bytes ?? [])).toEqual(Array.from(PNG));
  });

  it("keeps one file per field: a new type removes the old one", async () => {
    await writeBrandingAsset({ theme: THEME, field: "markUrl", type: "png", bytes: PNG });
    await writeBrandingAsset({ theme: THEME, field: "markUrl", type: "svg", bytes: SVG });
    expect(readdirSync(path.join(dataDir, "themes", THEME)).sort()).toEqual(["mark.svg"]);
  });

  it("refuses an unknown theme on write", async () => {
    await expect(
      writeBrandingAsset({ theme: "../x" as never, field: "markUrl", type: "png", bytes: PNG }),
    ).rejects.toThrow();
  });

  it("reads nothing for a missing file, a traversal or a name off the allowlist", async () => {
    await writeBrandingAsset({ theme: THEME, field: "markUrl", type: "png", bytes: PNG });
    writeFileSync(path.join(dataDir, "secret.txt"), "secret");
    expect(await readBrandingAsset({ theme: THEME, fileName: "wordmark.png" })).toBeNull();
    expect(await readBrandingAsset({ theme: THEME, fileName: "../../secret.txt" })).toBeNull();
    expect(await readBrandingAsset({ theme: "..", fileName: "secret.txt" })).toBeNull();
    expect(await readBrandingAsset({ theme: THEME, fileName: "mark.png/../../../secret.txt" })).toBeNull();
  });

  it("reads nothing through a symlink that leaves the themes folder", async () => {
    const outside = path.join(dataDir, "artifacts");
    mkdirSync(outside, { recursive: true });
    writeFileSync(path.join(outside, "private.png"), PNG);
    mkdirSync(path.join(dataDir, "themes", THEME), { recursive: true });
    symlinkSync(path.join(outside, "private.png"), path.join(dataDir, "themes", THEME, "mark.png"));
    expect(await readBrandingAsset({ theme: THEME, fileName: "mark.png" })).toBeNull();
  });
});

import "server-only";

// THE STORE of uploaded branding assets (cinatra#6666): one folder per theme,
// `<data>/themes/<theme-id>/`, beside the artifact store.
//
// THE ROOT. Core keeps its durable data under one data folder (`/data` in the
// container), and the artifact store's root is resolved by
// `resolveArtifactDataRoot()` (env `CINATRA_ARTIFACT_DATA_ROOT` > DB metadata >
// the cwd-relative `data/artifacts`). The themes root is the SIBLING of that
// root: `/data/artifacts` in a deployment gives `/data/themes`, the dev default
// `data/artifacts` gives `data/themes`. No new setting and no hard-coded `/data`.
// It is a sibling, never a child: the artifact store stays private and
// session-gated, the themes folder is read by a public route.
//
// THE CONTAINMENT. Every path is composed from the validated theme id and the
// fixed file name (`branding-asset.ts`), never from request text, and checked
// again here: the write resolves inside the themes root, and the read
// realpath-contains the file inside the real themes root, so a symlink or a
// resolution bug fails closed.

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { resolveArtifactDataRoot } from "@/lib/artifacts/artifact-data-root";
import {
  BRANDING_ASSET_TYPES,
  brandingAssetFileName,
  brandingAssetInstancePath,
  isBrandingThemeId,
  parseThemeAssetPath,
  type BrandingAssetField,
  type BrandingAssetType,
} from "@/lib/theme/branding-asset";
import type { ThemePack } from "@/lib/theme/operator-theme";

export const THEMES_DIR_NAME = "themes";

/** The absolute themes root: the sibling `themes` folder of the artifact data root. */
export function resolveThemeAssetsRoot(): string {
  return path.join(path.dirname(resolveArtifactDataRoot()), THEMES_DIR_NAME);
}

function isInside(root: string, target: string): boolean {
  return target.startsWith(root + path.sep);
}

/** The theme folder, refused unless it resolves directly inside the root. */
function themeDir(root: string, theme: string): string {
  if (!isBrandingThemeId(theme)) throw new Error("Unknown theme id.");
  const dir = path.resolve(root, theme);
  if (!isInside(root, dir) || path.dirname(dir) !== root) throw new Error("The theme folder is outside the themes root.");
  return dir;
}

/**
 * Write one checked asset for one field of one theme and return the instance
 * path the field is set to. The bytes must have passed `checkBrandingAsset`.
 * The write goes to a temporary name first and is renamed into place, so a
 * reader never sees half a file; the field's files of the other types are
 * removed, so the folder holds one file per field.
 */
export async function writeBrandingAsset(args: {
  theme: ThemePack;
  field: BrandingAssetField;
  type: BrandingAssetType;
  bytes: Uint8Array;
  root?: string;
}): Promise<{ fileName: string; url: string }> {
  const root = path.resolve(args.root ?? resolveThemeAssetsRoot());
  const dir = themeDir(root, args.theme);
  const fileName = brandingAssetFileName(args.field, args.type);
  const target = path.join(dir, fileName);
  if (path.dirname(target) !== dir) throw new Error("The asset path is outside the theme folder.");

  await mkdir(dir, { recursive: true });
  const temporary = path.join(dir, `.upload-${randomUUID()}`);
  try {
    await writeFile(temporary, args.bytes, { mode: 0o644 });
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  for (const other of BRANDING_ASSET_TYPES[args.field]) {
    if (other !== args.type) await rm(path.join(dir, brandingAssetFileName(args.field, other)), { force: true });
  }

  const version = createHash("sha256").update(args.bytes).digest("hex").slice(0, 12);
  return { fileName, url: brandingAssetInstancePath(args.theme, fileName, version) };
}

/**
 * Read one asset for the public road, or `null` for anything that is not an
 * admitted, existing file inside the themes root. No error text leaves here:
 * every failure is the same `null`, so the route exposes no file-system oracle.
 */
export async function readBrandingAsset(args: {
  theme: unknown;
  fileName: unknown;
  root?: string;
}): Promise<{ bytes: Uint8Array<ArrayBuffer>; type: BrandingAssetType } | null> {
  const parsed = parseThemeAssetPath(args.theme, args.fileName);
  if (!parsed) return null;
  try {
    const root = path.resolve(args.root ?? resolveThemeAssetsRoot());
    const file = path.join(themeDir(root, parsed.theme), parsed.fileName);
    const [realRoot, realFile] = await Promise.all([realpath(root), realpath(file)]);
    if (!isInside(realRoot, realFile)) return null;
    const bytes = await readFile(realFile);
    return { bytes: new Uint8Array(bytes), type: parsed.type };
  } catch {
    return null;
  }
}

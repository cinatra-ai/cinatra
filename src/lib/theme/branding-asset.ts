// Uploaded branding assets (cinatra#6666): the pure rules, shared by the upload
// road, the public read road and the appearance screen.
//
// An operator uploads a logo or a favicon per theme on the appearance screen.
// The file goes to the instance's data folder under `themes/<theme-id>/` with a
// FIXED name per branding field (`mark.svg`, `favicon.ico`, ...), and the field
// is set to the instance path of the file, so the validator and the stored
// JSON shape of `instance_appearance` stay as they are.
//
// Nothing here touches the disk or the network: the store
// (`branding-asset-store.ts`) and the two routes call these checks, and the
// screen reads the accept lists and the size caps from here, so the client and
// the server cannot drift apart.
//
// THE CHECKS, STRICT ON PURPOSE:
//   - the type comes from the file's own first bytes (magic bytes), never from
//     the name or the browser's claimed type;
//   - each field admits only its own types, under its own size cap;
//   - an SVG is REFUSED (never rewritten) when it carries script, a
//     foreignObject, an event-handler attribute, an external href or
//     xlink:href, an external url(), an @import, a DOCTYPE or an entity
//     declaration. No sanitizer library is a dependency, so the rule is a
//     refusal list; the read road also serves every asset with `nosniff` and a
//     sandboxing Content-Security-Policy, so a file that slipped past the list
//     still cannot run script when it is opened directly.

import type { OperatorBranding } from "@/lib/theme/operator-theme";
import { THEME_PACKS, type ThemePack } from "@/lib/theme/operator-theme";

export type BrandingAssetField = Exclude<keyof OperatorBranding, "name">;
export type BrandingAssetType = "png" | "webp" | "svg" | "ico";

/** The fixed file name (without extension) of each branding field. */
export const BRANDING_ASSET_BASENAME: Readonly<Record<BrandingAssetField, string>> = {
  markUrl: "mark",
  wordmarkUrl: "wordmark",
  darkMarkUrl: "dark-mark",
  darkWordmarkUrl: "dark-wordmark",
  faviconUrl: "favicon",
};

const LOGO_TYPES: readonly BrandingAssetType[] = ["png", "webp", "svg"];
const FAVICON_TYPES: readonly BrandingAssetType[] = ["ico", "png", "svg"];

/** The types each field admits. */
export const BRANDING_ASSET_TYPES: Readonly<Record<BrandingAssetField, readonly BrandingAssetType[]>> = {
  markUrl: LOGO_TYPES,
  wordmarkUrl: LOGO_TYPES,
  darkMarkUrl: LOGO_TYPES,
  darkWordmarkUrl: LOGO_TYPES,
  faviconUrl: FAVICON_TYPES,
};

export const LOGO_MAX_BYTES = 512 * 1024;
export const FAVICON_MAX_BYTES = 128 * 1024;

/** The size cap of each field. */
export function brandingAssetMaxBytes(field: BrandingAssetField): number {
  return field === "faviconUrl" ? FAVICON_MAX_BYTES : LOGO_MAX_BYTES;
}

export const BRANDING_ASSET_CONTENT_TYPE: Readonly<Record<BrandingAssetType, string>> = {
  png: "image/png",
  webp: "image/webp",
  svg: "image/svg+xml",
  ico: "image/x-icon",
};

const TYPE_LABEL: Readonly<Record<BrandingAssetType, string>> = { png: "PNG", webp: "WebP", svg: "SVG", ico: "ICO" };

/** The `accept` attribute of the field's file picker (a hint only; the server decides). */
export function brandingAssetAccept(field: BrandingAssetField): string {
  return BRANDING_ASSET_TYPES[field].flatMap((type) => [`.${type}`, BRANDING_ASSET_CONTENT_TYPE[type]]).join(",");
}

/** "PNG, WebP or SVG", for the field's hint and its refusals. */
export function brandingAssetTypeList(field: BrandingAssetField): string {
  const labels = BRANDING_ASSET_TYPES[field].map((type) => TYPE_LABEL[type]);
  return labels.length > 1 ? `${labels.slice(0, -1).join(", ")} or ${labels[labels.length - 1]}` : labels[0];
}

export function isBrandingAssetField(value: unknown): value is BrandingAssetField {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(BRANDING_ASSET_BASENAME, value);
}

/** The public read road. The file name is the only part after the theme id. */
export const THEME_ASSET_ROUTE_PREFIX = "/api/theme-assets";

/** The upload road (admin only, under the admin appearance route). */
export const BRANDING_ASSET_UPLOAD_ROUTE = "/api/admin/appearance/branding-asset";

// ---------------------------------------------------------------------------
// The allowlist: theme id and file name
// ---------------------------------------------------------------------------

const THEME_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const FILE_NAME_PATTERN = /^(mark|wordmark|dark-mark|dark-wordmark|favicon)\.(png|webp|svg|ico)$/;

/** A theme id is a shipped pack id, and it has the plain shape of one. */
export function isBrandingThemeId(value: unknown): value is ThemePack {
  return typeof value === "string" && THEME_ID_PATTERN.test(value) && (THEME_PACKS as readonly string[]).includes(value);
}

/**
 * The read road's admission of `<theme>/<file>`: both segments on the
 * allowlist, and the extension one the field behind the name admits. Anything
 * else (a dot segment, an encoded slash, another name, a field-type pair the
 * upload never writes) is `null`, and the route answers 404.
 */
export function parseThemeAssetPath(
  theme: unknown,
  fileName: unknown,
): { theme: ThemePack; fileName: string; type: BrandingAssetType } | null {
  if (!isBrandingThemeId(theme) || typeof fileName !== "string") return null;
  const match = FILE_NAME_PATTERN.exec(fileName);
  if (!match) return null;
  const [, base, ext] = match;
  const field = (Object.keys(BRANDING_ASSET_BASENAME) as BrandingAssetField[]).find(
    (key) => BRANDING_ASSET_BASENAME[key] === base,
  );
  const type = ext as BrandingAssetType;
  if (!field || !BRANDING_ASSET_TYPES[field].includes(type)) return null;
  return { theme, fileName, type };
}

export function brandingAssetFileName(field: BrandingAssetField, type: BrandingAssetType): string {
  return `${BRANDING_ASSET_BASENAME[field]}.${type}`;
}

/** The instance path the field is set to. `v` changes with the bytes, so a
 *  replaced file is never answered from a browser cache. */
export function brandingAssetInstancePath(theme: ThemePack, fileName: string, version: string): string {
  return `${THEME_ASSET_ROUTE_PREFIX}/${theme}/${fileName}?v=${version}`;
}

// ---------------------------------------------------------------------------
// The bytes: magic bytes, size cap, SVG refusal list
// ---------------------------------------------------------------------------

function startsWith(bytes: Uint8Array, prefix: readonly number[], offset = 0): boolean {
  if (bytes.length < offset + prefix.length) return false;
  return prefix.every((value, index) => bytes[offset + index] === value);
}

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const RIFF = [0x52, 0x49, 0x46, 0x46];
const WEBP = [0x57, 0x45, 0x42, 0x50];
const ICO_MAGIC = [0x00, 0x00, 0x01, 0x00];

/** Decode the bytes as strict UTF-8; `null` for any invalid sequence. */
function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** The SVG text when the bytes are a UTF-8 SVG document, else `null`. */
function svgText(bytes: Uint8Array): string | null {
  const text = decodeUtf8(bytes);
  if (text === null || text.includes("\u0000")) return null;
  const head = text.replace(/^\uFEFF/, "").trimStart();
  if (!/^<(\?xml|svg[\s>/]|!--)/i.test(head)) return null;
  if (!/<svg[\s>/]/i.test(head)) return null;
  return text;
}

/** The type the file's own first bytes name, or `null` for anything else. */
export function sniffBrandingAssetType(bytes: Uint8Array): BrandingAssetType | null {
  if (startsWith(bytes, PNG_MAGIC)) return "png";
  if (startsWith(bytes, RIFF) && startsWith(bytes, WEBP, 8)) return "webp";
  // ICO: reserved 0, type 1, then a non-zero image count.
  if (startsWith(bytes, ICO_MAGIC) && bytes.length >= 6 && (bytes[4] | (bytes[5] << 8)) > 0) return "ico";
  if (svgText(bytes) !== null) return "svg";
  return null;
}

const SVG_FORBIDDEN_ELEMENT = /<\s*(?:[a-z0-9_.-]+:)?(script|foreignobject|iframe|embed|object|handler|listener|set)\b/i;
const SVG_EVENT_ATTRIBUTE = /[\s/"'](?:[a-z0-9_.-]+:)?on[a-z]+\s*=/i;
const SVG_ANIMATED_HREF = /attributename\s*=\s*["']?\s*(?:xlink:)?href/i;
const SVG_HREF = /(?:^|[\s/"'])(?:[a-z0-9_.-]+:)?href\s*=\s*(["']?)([^"'\s>]*)/gi;
const SVG_EXTERNAL_URL = /url\(\s*(?!["']?#)/i;

/**
 * Why an SVG is refused, or `null` when it passes the list. A refusal, never a
 * rewrite: the operator fixes the file, the server never edits it.
 */
export function svgRefusal(text: string): string | null {
  if (/<!doctype/i.test(text) || /<!entity/i.test(text)) {
    return "The SVG declares a DOCTYPE or an entity. Export it without one.";
  }
  const element = SVG_FORBIDDEN_ELEMENT.exec(text);
  if (element) return `The SVG contains a <${element[1]}> element. Remove it and upload again.`;
  if (SVG_EVENT_ATTRIBUTE.test(text)) return "The SVG contains an event-handler attribute (on...). Remove it and upload again.";
  if (/javascript:/i.test(text)) return "The SVG contains a javascript: address. Remove it and upload again.";
  if (SVG_ANIMATED_HREF.test(text)) return "The SVG animates a link. Remove the animation and upload again.";
  for (const match of text.matchAll(SVG_HREF)) {
    const [, quote, value] = match;
    if (!quote || !value.startsWith("#")) {
      return "The SVG links to an external resource (href). Only links inside the file (#id) are allowed.";
    }
  }
  if (SVG_EXTERNAL_URL.test(text)) return "The SVG loads an external resource (url). Only links inside the file (#id) are allowed.";
  if (/@import/i.test(text)) return "The SVG imports an external style sheet. Remove the @import and upload again.";
  return null;
}

export type BrandingAssetCheck =
  | { ok: true; type: BrandingAssetType }
  | { ok: false; message: string };

/** The whole check of one upload for one field: size, type by magic bytes, SVG list. */
export function checkBrandingAsset(field: BrandingAssetField, bytes: Uint8Array): BrandingAssetCheck {
  const max = brandingAssetMaxBytes(field);
  if (bytes.length === 0) return { ok: false, message: "The file is empty." };
  if (bytes.length > max) return { ok: false, message: `The file is larger than ${max / 1024} KB.` };
  const type = sniffBrandingAssetType(bytes);
  if (!type || !BRANDING_ASSET_TYPES[field].includes(type)) {
    return { ok: false, message: `This field takes ${brandingAssetTypeList(field)}. The file is not one of them.` };
  }
  if (type === "svg") {
    const refusal = svgRefusal(svgText(bytes) ?? "");
    if (refusal) return { ok: false, message: refusal };
  }
  return { ok: true, type };
}

/** The read road's response headers for one asset. The CSP holds for every
 *  type: a raster file needs none of what it forbids, and an SVG opened
 *  directly gets no script, no external load and a sandboxed document. */
export function themeAssetHeaders(type: BrandingAssetType, byteLength: number): Record<string, string> {
  return {
    "Content-Type": BRANDING_ASSET_CONTENT_TYPE[type],
    "Content-Length": String(byteLength),
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    "Cache-Control": "public, max-age=3600",
  };
}

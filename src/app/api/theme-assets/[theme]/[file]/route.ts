import "server-only";

import { readBrandingAsset } from "@/lib/theme/branding-asset-store";
import { themeAssetHeaders } from "@/lib/theme/branding-asset";

// The PUBLIC read road of uploaded branding assets (cinatra#6666):
// GET /api/theme-assets/<theme-id>/<file>. The sign-in page shows the operator's
// logo before anyone is signed in, so this route needs no session; the request
// guard admits exactly this shape on GET (src/lib/auth-route-guard.ts).
//
// It serves only `<data>/themes/<theme-id>/<file>`: the theme id must be a
// shipped pack id and the file name one of the fixed branding names with an
// extension its field admits (`parseThemeAssetPath`); the store composes the
// path from those validated parts and realpath-contains it inside the themes
// root. Every other request, and every missing file, is the same bodiless 404.
// It is kept apart from the artifact store, which stays private.
//
// Headers: the content type of the admitted extension, `nosniff`, and a
// Content-Security-Policy that sandboxes the document and forbids every load,
// so an SVG opened directly cannot run script.

type Params = { params: Promise<{ theme: string; file: string }> };

export async function GET(_request: Request, { params }: Params): Promise<Response> {
  const { theme, file } = await params;
  const asset = await readBrandingAsset({ theme, fileName: file });
  if (!asset) {
    return new Response(null, { status: 404, headers: { "X-Content-Type-Options": "nosniff" } });
  }
  return new Response(asset.bytes, { status: 200, headers: themeAssetHeaders(asset.type, asset.bytes.length) });
}

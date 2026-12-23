import { NextResponse } from "next/server";
import { getActorContext } from "@/lib/auth-session";
import { rejectCrossOrigin } from "@/lib/admin-origin-guard";
import {
  BrandingAssetRefusedError,
  OperatorThemeAuditError,
  OperatorThemeAuthzError,
  uploadBrandingAsset,
} from "@/lib/admin/operator-theme-mutation";
import { LOGO_MAX_BYTES } from "@/lib/theme/branding-asset";

// The upload of one branding asset (cinatra#6666): a logo or the favicon of one
// theme, from the appearance screen. Same conventions as the sibling admin
// appearance route: cookie-backed, same-origin enforced, platform-admin
// authority and the strict audit inside the shared chokepoint
// (`uploadBrandingAsset`). The body is multipart form data with three parts:
// `theme` (the pack id), `field` (one of the five branding URL fields) and
// `file`. The answer is `{ url }`, the instance path the screen writes into the
// field; the record changes only when the operator saves the draft.

/** A body larger than this is refused before it is parsed: the largest cap
 *  plus room for the form's own framing. */
const MAX_BODY_BYTES = LOGO_MAX_BYTES + 16 * 1024;

export async function POST(request: Request) {
  const crossOrigin = rejectCrossOrigin(request);
  if (crossOrigin) return crossOrigin;

  const actor = await getActorContext();
  if (!actor) {
    return NextResponse.json({ error: "Authentication required." }, { status: 401 });
  }
  if (actor.platformRole !== "platform_admin") {
    return NextResponse.json({ error: "Platform administrator required." }, { status: 403 });
  }

  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    return NextResponse.json({ error: `The file is larger than ${LOGO_MAX_BYTES / 1024} KB.` }, { status: 413 });
  }

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return NextResponse.json({ error: "The body must be multipart form data." }, { status: 400 });
  }
  const file = form.get("file");
  if (!file || typeof file === "string") {
    return NextResponse.json({ error: "The body must carry a `file`." }, { status: 400 });
  }
  if (file.size > MAX_BODY_BYTES) {
    return NextResponse.json({ error: `The file is larger than ${LOGO_MAX_BYTES / 1024} KB.` }, { status: 413 });
  }

  try {
    const { url } = await uploadBrandingAsset({
      actor,
      theme: form.get("theme"),
      field: form.get("field"),
      bytes: new Uint8Array(await file.arrayBuffer()),
      requestId: request.headers.get("x-request-id") ?? undefined,
    });
    return NextResponse.json({ url });
  } catch (error) {
    if (error instanceof BrandingAssetRefusedError) {
      return NextResponse.json({ error: error.message }, { status: 422 });
    }
    if (error instanceof OperatorThemeAuthzError) {
      return NextResponse.json({ error: error.message }, { status: 403 });
    }
    if (error instanceof OperatorThemeAuditError) {
      return NextResponse.json({ error: error.message }, { status: 503 });
    }
    return NextResponse.json({ error: "Could not store the file." }, { status: 500 });
  }
}

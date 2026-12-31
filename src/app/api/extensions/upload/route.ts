// ---------------------------------------------------------------------------
// POST /api/extensions/upload — the File tab of the Upload Extension screen
// (cinatra#7230). The body is the ZIP as it is; the choices travel in one
// header. A server action takes at most 1 MB, so the file has a route of its
// own, which the proxy leaves out (src/proxy.ts).
//
// The route checks its caller itself, before it reads the body: the origin, the
// session and the right to install. The install is the upload screen's own
// function, which applies every rule of the road.
// ---------------------------------------------------------------------------

import { installSuppliedArchive } from "@cinatra-ai/agents/supplied-install-actions";
import {
  MAX_SUPPLIED_PACKED_BYTES,
  SUPPLIED_PACKED_TOO_LARGE,
  SUPPLIED_UPLOAD_OPTIONS_HEADER,
} from "@cinatra-ai/agents/upload-archive";
import { isAllowedOrigin } from "@/lib/allowed-origin";
import { getAuthSession, isPlatformAdmin } from "@/lib/auth-session";
import { readBodyWithinLimit } from "@/lib/cli-api/extension-submit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type InstallChoices = Omit<Parameters<typeof installSuppliedArchive>[0], "archive">;

/** The choices of the header: a JSON object, or null when it is not one. */
function readChoices(header: string | null): InstallChoices | null {
  try {
    const parsed: unknown = JSON.parse(decodeURIComponent(header ?? encodeURIComponent("{}")));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const { expectedContentDigest, accessTarget, anthropicUploadConsent, replace } = parsed as InstallChoices;
    return { expectedContentDigest, accessTarget, anthropicUploadConsent, replace };
  } catch {
    return null;
  }
}

function refuse(status: number, error: string): Response {
  return Response.json({ ok: false, error }, { status });
}

export async function POST(request: Request): Promise<Response> {
  if (!isAllowedOrigin(request)) return refuse(403, "Forbidden");
  const session = await getAuthSession();
  if (!session) return refuse(401, "Unauthorized");
  if (!isPlatformAdmin(session)) return refuse(403, "Forbidden");
  const choices = readChoices(request.headers.get(SUPPLIED_UPLOAD_OPTIONS_HEADER));
  if (!choices) return refuse(400, "Invalid install choices");

  // Refused by the declared length before the body is read, else while reading.
  const archive = await readBodyWithinLimit(request, MAX_SUPPLIED_PACKED_BYTES);
  if (archive === null) return refuse(413, SUPPLIED_PACKED_TOO_LARGE);

  return Response.json(await installSuppliedArchive({ ...choices, archive }));
}

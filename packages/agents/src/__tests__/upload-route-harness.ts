// The File tab's install as the browser runs it (cinatra#7230): the ZIP as the
// body of a POST to /api/extensions/upload, the choices in one header. The
// suites of the install rules call this, with their own mocks of the session and
// of everything behind the install.
import type { SuppliedInstallResult } from "../supplied-install-actions";
import { SUPPLIED_UPLOAD_OPTIONS_HEADER } from "../upload-archive";

export function uploadRequest(
  archive: Uint8Array<ArrayBuffer>,
  choices: Record<string, unknown>,
  headers: Record<string, string> = {},
): Request {
  return new Request("http://localhost:3000/api/extensions/upload", {
    method: "POST",
    headers: {
      [SUPPLIED_UPLOAD_OPTIONS_HEADER]: encodeURIComponent(JSON.stringify(choices)),
      ...headers,
    },
    body: archive,
  });
}

/** The route's answer to one request. Loaded at the call, after the suite's mocks. */
export async function postToUploadRoute(request: Request): Promise<Response> {
  const { POST } = await import("@/app/api/extensions/upload/route");
  return POST(request);
}

export async function installThroughRoute({
  zipBase64,
  ...choices
}: {
  zipBase64: string;
  expectedContentDigest?: string;
  accessTarget?: { level: string; id: string };
  anthropicUploadConsent?: { granted?: unknown; confirmedClosureDigest?: unknown };
  replace?: unknown;
}): Promise<SuppliedInstallResult> {
  const response = await postToUploadRoute(
    uploadRequest(new Uint8Array(Buffer.from(zipBase64, "base64")), choices),
  );
  return (await response.json()) as SuppliedInstallResult;
}

import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server";
import { maySendInStoredThread } from "@/lib/assistant-runtime/ag-ui-stream-route";
import { getAssistantThread } from "@/lib/assistant-thread-store";
import { getAuthSession, isPlatformAdmin } from "@/lib/auth-session";
import { AuthzError } from "@/lib/authz/errors";
import { readProjectById } from "@/lib/projects-store-dao";
import {
  authenticateWidgetConversationRequest,
  isWidgetBranchRequest,
} from "@/lib/widget-conversation-door";
import { WIDGET_ATTACHMENT_UPLOAD_GRANT } from "@/lib/widget-conversation-grants";
import { createUploadedArtifact } from "@/lib/artifacts/artifact-service";
// `ArtifactCreationDisabledError` is not an expected upload failure; upload
// creation is enabled on the semantic model. BlobTooLargeError remains as the
// only expected artifact-service throw handled by this route.
import { BlobTooLargeError } from "@cinatra-ai/artifacts";

// Upload ingestion API. Node runtime is required for fs and streaming support.
// The route is CREDENTIAL-gated (session OR the widget branch below) and
// origin-gated. The 50 MiB hard cap is streamed, not buffered.
//
// It IS on the route-guard's public-path list, and that sentence used to say the
// opposite — corrected in cinatra#2683 rather than left to contradict the guard.
// The old wording was true while "gated" meant "a Better-Auth cookie": the guard
// entry could then only ever weaken the route. Once S8f gave this route a second
// auth branch whose whole point is that it holds NO cookie, the redirect stopped
// being a wall and became a way to LOSE an upload silently — a 307 the browser
// follows as a GET, bytes dropped, no error the caller can name. The entry
// removes that redirect and nothing else; the gate is the credential branch in
// `resolveUploader` plus `isAllowedOrigin`, both unchanged and both still first
// in the handler. See the entry in src/lib/auth-route-guard.ts for the full
// reasoning.
export const runtime = "nodejs";

const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const TOO_LARGE = `The file is larger than the ${MAX_UPLOAD_BYTES / (1024 * 1024)} MB limit.`;

function isAllowedOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return true; // same-origin / non-CORS form post
  try {
    const allowed = new URL(
      process.env.BETTER_AUTH_URL ?? "http://localhost:3000",
    );
    return new URL(origin).origin === allowed.origin;
  } catch {
    return false;
  }
}

async function* webStreamToAsyncIterable(
  rs: ReadableStream<Uint8Array>,
): AsyncIterable<Uint8Array> {
  const reader = rs.getReader();
  let completed = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        completed = true;
        break;
      }
      if (value) yield value;
    }
  } finally {
    // On early aborts such as BlobTooLargeError, cancel the underlying stream
    // instead of only releasing the reader lock.
    if (!completed) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

// TWO AUTH BRANCHES (cinatra#2683, epic #2564 S8f opened the second), on the
// pattern `/api/lifecycle-views/resolve` established.
//
// WHY THE WIDGET NEEDED ONE. The shared composer's upload row is prop-gated, and
// the widget passed no handler for one reason: `uploadChatAttachments` posted
// here with `credentials: "include"`, and the embed frame is SAME-ORIGIN to the
// app — so an attachment picked inside somebody's website would have been filed
// into whichever Cinatra account that browser happened to be signed into.
//
// The fix is not a widget upload path. It is this door: the widget presents its
// `cwu_`, the WIDGET PRINCIPAL becomes the owner, and the artifact is created by
// the same service call with the same private, user-owned visibility an in-app
// upload gets. There is no widget-shaped artifact.
//
// The branch is decided by the presented credential and never falls back.
async function resolveUploader(
  request: Request,
): Promise<{
  orgId: string | null | undefined;
  userId: string | undefined;
  /** Null for the website's chat window: a file that is added there is always private. */
  app: { isAdmin: boolean } | null;
} | null> {
  if (isWidgetBranchRequest(request)) {
    const authed = await authenticateWidgetConversationRequest(
      request,
      WIDGET_ATTACHMENT_UPLOAD_GRANT,
    );
    if (!authed) return null;
    // The org the TOKEN is bound to, and the user it names. Never a session's
    // active org — the widget has no business reading one.
    return { orgId: authed.claims.orgId, userId: authed.claims.userId, app: null };
  }
  const session = await getAuthSession();
  if (!session) return null;
  return {
    orgId: session.session?.activeOrganizationId,
    // The uploading user — owner of the upload (private, #1885 C1) AND the
    // recipient of the refusal advisory (cinatra#1890).
    userId: session.user?.id ?? undefined,
    app: { isAdmin: isPlatformAdmin(session) },
  };
}

/**
 * The chat that the page says this file belongs to (cinatra#7751), else null. Only the
 * marker makes the route read the chat for this: a request without it gives a private
 * file. The page sets it only for an id that a header and a web address leave as it is,
 * and that is checked here again.
 */
function markedChat(request: Request): string | null {
  if (request.headers.get("x-artifact-in-chat") !== "1") return null;
  const id = request.headers.get("x-artifact-chat-thread-id");
  if (!id || id.length > 256 || encodeURIComponent(id) !== id || id === "." || id === "..") return null;
  return id;
}

/**
 * The project that the stored chat is in now. Null is a private file: the chat is in no
 * project of this organization, or it is not stored yet.
 *
 * One read of the chat decides both who may add the file, by the rule of the send, and
 * the project. Throws an AuthzError when the rule refuses. An archived project is
 * refused by the writer.
 */
async function projectOfChat(input: {
  threadId: string;
  userId: string;
  isAdmin: boolean;
  orgId: string;
}): Promise<string | null> {
  const thread = getAssistantThread(input.threadId);
  if (!thread) return null;
  if (!maySendInStoredThread(thread, input.userId, input.isAdmin)) {
    throw new AuthzError({ statusCode: 403, reason: "forbidden" });
  }
  if (!thread.projectId || (await readProjectById(thread.projectId))?.organizationId !== input.orgId) return null;
  return thread.projectId;
}

export async function POST(request: Request): Promise<Response> {
  if (!isAllowedOrigin(request)) {
    return Response.json({ ok: false, error: "Forbidden" }, { status: 403 });
  }
  const uploader = await resolveUploader(request);
  if (!uploader) {
    return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }
  const { orgId, userId, app } = uploader;
  if (!orgId) {
    return Response.json(
      { ok: false, error: "No active organization" },
      { status: 400 },
    );
  }
  // Write-time scope-derived visibility (#1885 C1 / D10, ruling 3): an upload is
  // owned by the SESSION USER and PRIVATE to them — never organization-wide.
  // The session is gated above, so a user id is present; guard defensively so
  // ownership is never derived from a missing subject.
  if (!userId) {
    return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }

  // The file is the raw request body. Do not use request.formData(), which
  // buffers the whole multipart body before the cap check. The body streams
  // straight into the capped blob writer; the client sends MIME via
  // Content-Type and the original name via X-Artifact-Filename.
  // Content-Length is a cheap early reject; the authoritative cap is enforced
  // mid-stream by the blob writer.
  const declaredLength = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declaredLength) && declaredLength > MAX_UPLOAD_BYTES) {
    return Response.json(
      { ok: false, error: TOO_LARGE },
      { status: 413 },
    );
  }
  if (!request.body) {
    return Response.json(
      { ok: false, error: "Empty request body" },
      { status: 400 },
    );
  }
  const filename = request.headers.get("x-artifact-filename") ?? undefined;
  const title = request.headers.get("x-artifact-title") ?? filename;
  // Opt-in classifier signal: an x-artifact-* header, matching the existing
  // x-artifact-filename/x-artifact-title convention, carries a chat-thread
  // handle. The service-layer composer authorizes via
  // readChatThreadForClassifier; unknown, cross-user, or wrong-org threads are
  // silently omitted. Cap the header value at 256 chars so a bad caller cannot
  // exhaust the signals byte cap before validation.
  const rawThreadHeader = request.headers.get("x-artifact-chat-thread-id");
  const chatThreadId =
    typeof rawThreadHeader === "string" && rawThreadHeader.length > 0
      ? rawThreadHeader.slice(0, 256)
      : undefined;

  try {
    const chat = app && markedChat(request);
    const projectId = chat ? await projectOfChat({ threadId: chat, userId, isAdmin: app.isAdmin, orgId }) : null;
    const upload: Parameters<typeof createUploadedArtifact>[0] = {
      orgId,
      createdBy: userId,
      // Write-time scope-derived visibility (#1885 C1 / D10, ruling 3): an
      // upload is owned by the SESSION USER and PRIVATE to them — never
      // organization-wide. The project is server-derived ONLY: it is read from
      // the stored chat and reaches the write path in the request-context
      // project frame. This route accepts NO client-supplied project input.
      // Canonical visibility vocabulary only (cinatra#1428).
      ownerLevel: "user",
      ownerId: userId,
      visibility: "private",
      declaredMime: request.headers.get("content-type") ?? undefined,
      title: title ?? undefined,
      originKind: "upload",
      stream: webStreamToAsyncIterable(
        request.body as ReadableStream<Uint8Array>,
      ),
      maxBytes: MAX_UPLOAD_BYTES,
      ...(chatThreadId ? { chatContextSource: { threadId: chatThreadId } } : {}),
    };
    const result = await (projectId
      ? mcpRequestContextStorage.run({ projectContext: { projectId } }, () => createUploadedArtifact(upload))
      : createUploadedArtifact(upload));
    return Response.json({ ok: true, ...result }, { status: 201 });
  } catch (err) {
    if (err instanceof AuthzError) {
      return Response.json({ ok: false, error: "Forbidden" }, { status: 403 });
    }
    // name-based check too: robust across module duplication / realms
    // (instanceof alone is brittle under bundler/test module isolation).
    if (
      err instanceof BlobTooLargeError ||
      (err instanceof Error && err.name === "BlobTooLargeError")
    ) {
      return Response.json(
        { ok: false, error: TOO_LARGE },
        { status: 413 },
      );
    }
    if (err instanceof Error && /unsafe \w+ segment/.test(err.message)) {
      return Response.json(
        { ok: false, error: "Invalid upload scope" },
        { status: 400 },
      );
    }
    // Fail-closed type refusal (epic #1785): the upload MIME maps to no installed
    // system-base artifact type. 415 Unsupported Media Type — a client error, not
    // a transient failure (retrying the same bytes/type fails identically).
    if (
      err instanceof Error &&
      (err.name === "ObjectsTypeNotRegisteredError" ||
        (err as { code?: unknown }).code === "OBJECTS_TYPE_NOT_REGISTERED")
    ) {
      // Make the refusal VISIBLE with recourse (cinatra#1890 / D6): surface the
      // refused MIME + a marketplace deep link so chat can render an honest,
      // actionable refusal instead of silently dropping the file. The structured
      // `uploadRefusal.kind` decides whether "install a type that accepts this"
      // is the right recourse — only a real MIME no installed type accepts
      // (`no_type`) earns the deep link + advisory notification. An `ambiguous`
      // or `no_mime` refusal is still surfaced (visible 415) but WITHOUT a
      // marketplace link, since installing more types is not the fix.
      const refusal = (err as { uploadRefusal?: { kind?: string; normalizedMime?: string } })
        .uploadRefusal;
      const refusedMime =
        typeof refusal?.normalizedMime === "string" && refusal.normalizedMime.length > 0
          ? refusal.normalizedMime
          : undefined;
      const offerInstall = refusal?.kind === "no_type" && !!refusedMime;
      // Build the deep link AND fire the advisory inside ONE guarded block: a
      // failed dynamic import or a bell-write throw must NEVER turn the intended
      // 415 into a 500. The href is computed BEFORE the notify so a notify throw
      // still leaves the recourse link in the response.
      let marketplaceHref: string | undefined;
      if (offerInstall && refusedMime) {
        try {
          const advisory = await import("@/lib/artifacts/upload-refusal-advisory");
          marketplaceHref = advisory.buildUploadRefusalMarketplaceHref(refusedMime);
          if (userId) {
            await advisory.notifyUploadRefusal({
              userId,
              normalizedMime: refusedMime,
              filename,
            });
          }
        } catch (advisoryErr) {
          console.warn(
            "[artifacts:upload] refusal advisory failed:",
            advisoryErr instanceof Error ? advisoryErr.message : advisoryErr,
          );
        }
      }
      return Response.json(
        {
          ok: false,
          error: err.message,
          ...(refusedMime ? { mime: refusedMime } : {}),
          ...(marketplaceHref ? { marketplaceHref } : {}),
        },
        { status: 415 },
      );
    }
    console.error("[artifacts:upload] failed", err);
    return Response.json(
      { ok: false, error: "Upload failed" },
      { status: 500 },
    );
  }
}

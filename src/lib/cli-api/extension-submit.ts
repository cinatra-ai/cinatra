// ---------------------------------------------------------------------------
// Helpers of POST /api/cli/extensions/submit (cinatra#6600): the bounded body
// read, the body validation, and the projection of the marketplace's answer.
// Kept out of the route file so the route exports only its handler.
// ---------------------------------------------------------------------------

/** Stable code the CLI keys on when the instance holds no marketplace login. */
export const MARKETPLACE_LOGIN_MISSING_CODE = "marketplace-login-missing";

// The marketplace caps a tarball at 50 MiB; base64 adds a third, plus the
// other JSON fields.
export const MAX_SUBMIT_BODY_BYTES = 72 * 1024 * 1024;

const SHA256_HEX = /^[0-9a-f]{64}$/;

// The marketplace takes at most 32 direct dependencies (its submit ability's
// `MAX_DIRECT_DEPS`). It sets no length per entry; 512 is this route's bound,
// above any "@scope/name@version" the marketplace accepts.
export const MAX_DEPS = 32;
export const MAX_DEP_LENGTH = 512;

// Bounds of the notices in an answer. The marketplace sends at most a few short
// sentences.
const MAX_NOTICES = 16;
const MAX_NOTICE_CODE_LENGTH = 64;
const MAX_NOTICE_MESSAGE_LENGTH = 1000;

/** The fields the CLI submit sends, and the only ones forwarded. */
export type ExtensionSubmitInput = {
  namespace: string;
  extension_name: string;
  version: string;
  artifact_digest_sha256: string;
  artifact_size_bytes: number;
  tarball_base64: string;
  description?: string;
  deps?: string[];
};

/** A sentence of the marketplace about an accepted submission; it refuses nothing. */
export type ExtensionSubmitNotice = { code: string; message: string };

/** The documented answer of `extension_submit_for_review`, and nothing else. */
export type ExtensionSubmitResult = {
  submission_id: string;
  target_final_identity: string;
  status: string;
  idempotent_replay: boolean;
  notices?: ExtensionSubmitNotice[];
};

/**
 * Read the request body as bytes, stopping as soon as it passes `maxBytes`
 * (counted in BYTES while reading, so a chunked upload without a
 * Content-Length is never buffered past the limit). Returns `null` when the
 * body is too large.
 */
export async function readBodyWithinLimit(
  request: Request,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const declared = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function isDepsList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= MAX_DEPS &&
    value.every((dep) => typeof dep === "string" && dep.length <= MAX_DEP_LENGTH)
  );
}

/** Control and format characters written out, as the CLI prints them. */
function printable(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (c) => `\\u${c.codePointAt(0)!.toString(16).padStart(4, "0")}`);
}

/**
 * The notices of an answer: only entries with a string code and message, each
 * bounded, nothing else of the entry. `undefined` when there is none to pass on.
 */
function projectNotices(raw: unknown): ExtensionSubmitNotice[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const notices: ExtensionSubmitNotice[] = [];
  for (const entry of raw) {
    if (notices.length === MAX_NOTICES) break;
    const { code, message } = (entry ?? {}) as Record<string, unknown>;
    if (typeof code !== "string" || typeof message !== "string") continue;
    notices.push({
      code: printable(code.slice(0, MAX_NOTICE_CODE_LENGTH)),
      message: printable(message.slice(0, MAX_NOTICE_MESSAGE_LENGTH)),
    });
  }
  return notices.length > 0 ? notices : undefined;
}

/** Validate the body and keep only the fields the CLI submit sends. */
export function parseSubmitBody(
  parsed: unknown,
): { ok: true; input: ExtensionSubmitInput } | { ok: false; error: string } {
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "Request body must be a JSON object." };
  }
  const {
    namespace,
    extension_name: extensionName,
    version,
    artifact_digest_sha256: digest,
    artifact_size_bytes: size,
    tarball_base64: tarball,
    description,
    deps,
  } = parsed as Record<string, unknown>;
  if (!nonEmptyString(namespace) || !namespace.startsWith("@")) {
    return { ok: false, error: "`namespace` must be a scope such as @acme." };
  }
  if (!nonEmptyString(extensionName)) {
    return { ok: false, error: "`extension_name` must be a non-empty string." };
  }
  if (!nonEmptyString(version)) {
    return { ok: false, error: "`version` must be a non-empty string." };
  }
  if (typeof digest !== "string" || !SHA256_HEX.test(digest)) {
    return { ok: false, error: "`artifact_digest_sha256` must be a sha256 hex digest." };
  }
  if (typeof size !== "number" || !Number.isInteger(size) || size <= 0) {
    return { ok: false, error: "`artifact_size_bytes` must be a positive integer." };
  }
  if (!nonEmptyString(tarball)) {
    return { ok: false, error: "`tarball_base64` must be a non-empty string." };
  }
  if (description !== undefined && typeof description !== "string") {
    return { ok: false, error: "`description` must be a string when supplied." };
  }
  if (deps !== undefined && !isDepsList(deps)) {
    return {
      ok: false,
      error: `\`deps\` must be an array of at most ${MAX_DEPS} strings of at most ${MAX_DEP_LENGTH} characters each when supplied.`,
    };
  }
  return {
    ok: true,
    input: {
      namespace,
      extension_name: extensionName,
      version,
      artifact_digest_sha256: digest,
      artifact_size_bytes: size,
      tarball_base64: tarball,
      ...(description ? { description } : {}),
      ...(deps !== undefined ? { deps } : {}),
    },
  };
}

/**
 * Project the marketplace's answer onto the documented fields. Anything else
 * the marketplace sent (an echoed header, a debug field) is dropped; a
 * malformed answer is `null`.
 */
export function projectSubmitResult(raw: unknown): ExtensionSubmitResult | null {
  if (raw === null || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.submission_id !== "string" ||
    typeof r.target_final_identity !== "string" ||
    typeof r.status !== "string"
  ) {
    return null;
  }
  const notices = projectNotices(r.notices);
  return {
    submission_id: r.submission_id,
    target_final_identity: r.target_final_identity,
    status: r.status,
    idempotent_replay: r.idempotent_replay === true,
    ...(notices ? { notices } : {}),
  };
}

/**
 * A log- and response-safe description of a failed marketplace call: the
 * error class and the HTTP status the client recorded, never the remote text
 * (it may echo a request header).
 */
export function describeSubmitFailure(error: unknown): { status: number | null; label: string } {
  const status =
    error !== null &&
    typeof error === "object" &&
    typeof (error as { httpStatus?: unknown }).httpStatus === "number"
      ? (error as { httpStatus: number }).httpStatus
      : null;
  const name = error instanceof Error ? error.name : typeof error;
  return { status, label: status === null ? name : `${name} (HTTP ${status})` };
}

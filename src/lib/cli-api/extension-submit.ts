// ---------------------------------------------------------------------------
// Helpers of POST /api/cli/extensions/submit (cinatra#6600): the bounded body
// read, the body validation, and the projection of the marketplace's answer.
// Kept out of the route file so the route exports only its handler.
// ---------------------------------------------------------------------------

import { isExactVersion } from "@cinatra-ai/registries/src/version-compare";
import { projectSubmitNotices, type SubmitNotice } from "@/lib/marketplace-submit-notices";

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

/** The documented answer of `extension_submit_for_review`, and nothing else. */
export type ExtensionSubmitResult = {
  submission_id: string;
  target_final_identity: string;
  status: string;
  idempotent_replay: boolean;
  notices?: SubmitNotice[];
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
  const notices = projectSubmitNotices(r.notices);
  return {
    submission_id: r.submission_id,
    target_final_identity: r.target_final_identity,
    status: r.status,
    idempotent_replay: r.idempotent_replay === true,
    ...(notices ? { notices } : {}),
  };
}

const refusalMessages = new Map([
  ["cinatra.license_missing", "The package.json of this extension names no license. Add one and submit again."],
  ["cinatra.license_unclear", "The license of this extension is not stated clearly. Correct the license field in package.json."],
  ["cinatra.license_too_long", "The license field in package.json is too long."],
  ["cinatra.license_text_missing", "The file with the license text is missing or empty. Add it to the package."],
  ["cinatra.license_text_too_large", "The file with the license text is too large."],
  ["cinatra.target_already_promoted", "This version exists already. Raise the version and submit again."],
  ["cinatra.target_promotion_in_flight", "This version is approved and not yet published. Wait until that has ended."],
  ["cinatra.target_differs_in_letter_case", "A submission that differs only in upper and lower case waits for approval. Use the same spelling."],
  ["cinatra.deps_manifest_mismatch", "The needed extensions that were sent do not match the package.json of this extension."],
  ["cinatra.deps_cycle", "The needed extensions would form a circle."],
  ["cinatra.deps_too_many", "This extension names too many needed extensions."],
  ["cinatra.package_is_another", "The name or version in package.json differs from the submitted one."],
  ["cinatra.extension_kind_unknown", "The package.json of this extension names no known kind."],
  ["cinatra.manifest_unreadable", "The package.json of this extension could not be read."],
  ["cinatra.manifest_not_install_conformant", "The package.json of this extension lacks fields that installing needs."],
  ["cinatra.vendor_publish_cap_required", "This marketplace login may not publish extensions."],
  ["cinatra.tarball_too_large", "The package is too large."],
]);

function dependencyFailure(deps: unknown): string {
  const missing: string[] = [];
  let self = false;
  let malformed = false;
  if (Array.isArray(deps) && deps.length <= MAX_DEPS) {
    for (const entry of deps) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const { dep, reason } = entry;
      if (typeof dep !== "string" || dep.length > MAX_DEP_LENGTH) continue;
      if (reason === "self_reference") self = true;
      if (reason === "malformed_identity") malformed = true;
      if (reason !== "not_published_or_submitted") continue;
      const match = /^(@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*)@([0-9][^\s]*)$/.exec(dep);
      if (match && match[1].length <= 214 && isExactVersion(match[2])) missing.push(dep);
    }
  }
  if (missing.length) {
    return `Needed extensions that are neither published nor submitted: ${missing.join(", ")}. Submit them first.`;
  }
  if (self) return "This extension names itself as a needed extension.";
  if (malformed) return "A needed extension is not named as an exact version.";
  return "A needed extension is neither published nor submitted. Submit the needed extensions first.";
}

function refusalMessage(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { code, deps } = value as Record<string, unknown>;
  if (typeof code !== "string") return;
  return code === "cinatra.deps_invalid" ? dependencyFailure(deps) : refusalMessages.get(code);
}

/** Remote error text may echo a request header. */
export function describeSubmitFailure(error: unknown) {
  const fields: Record<string, unknown> =
    error && typeof error === "object" ? (error as Record<string, unknown>) : {};
  const { httpStatus, refusal } = fields;
  const status = typeof httpStatus === "number" && Number.isInteger(httpStatus) ? httpStatus : null;
  const name = error instanceof Error ? error.name : typeof error;
  const message =
    refusalMessage(refusal) ??
    (status === null
      ? "The marketplace submit failed."
      : `The marketplace refused the submission (HTTP ${status}).`);
  return { status, message, label: status === null ? name : `${name} (HTTP ${status})` };
}

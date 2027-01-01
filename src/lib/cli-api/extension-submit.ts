// ---------------------------------------------------------------------------
// Helpers of POST /api/cli/extensions/submit (cinatra#6600): the bounded body
// read, the body validation, and the projection of the marketplace's answer.
// Kept out of the route file so the route exports only its handler.
// ---------------------------------------------------------------------------

import { marketplaceLink, marketplaceTime } from "@/lib/marketplace-answer-fields";
import { MAX_DEPS, MAX_DEP_LENGTH, projectSubmitFailure } from "@/lib/marketplace-submit-failure";
import { projectSubmitNotices, type SubmitNotice } from "@/lib/marketplace-submit-notices";

/** Stable code the CLI keys on when the instance holds no marketplace login. */
export const MARKETPLACE_LOGIN_MISSING_CODE = "marketplace-login-missing";

/**
 * A copy of the marketplace's limit for a package tarball, named by the route's
 * 413. Change it here when it changes there.
 */
export const MAX_SUBMIT_PACKAGE_BYTES = 16 * 1024 * 1024;

// The body carries the package in base64 (a third larger) and the other JSON
// fields. This limit is set on its own, well above the base64 size of a
// package at the package limit.
export const MAX_SUBMIT_BODY_BYTES = 72 * 1024 * 1024;

const SHA256_HEX = /^[0-9a-f]{64}$/;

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
} & SubmissionListing;

/** The codes of a failed submit of which nothing arrived at the marketplace. */
export const NOTHING_ARRIVED_CODES = {
  unreachable: "marketplace-unreachable",
  "too-large": "marketplace-too-large",
} as const;

/** Where the marketplace lists a submission: its state, since when, and the page. */
type SubmissionListing = { state?: string; since?: string; url?: string };

const RECEIVED_STATES: ReadonlySet<unknown> = new Set([
  "submitted",
  "pending_review",
  "changes_needed",
  "declined",
  "draft",
  "online",
]);
const REFUSED_STATES: ReadonlySet<unknown> = new Set(["rejected"]);

/** Each field is checked for itself: a bad one is left out. */
function submissionListing(
  told: Record<string, unknown>,
  states: ReadonlySet<unknown>,
  marketplaceUrl: string,
): SubmissionListing {
  const url = marketplaceLink(told.url, marketplaceUrl);
  return {
    ...(states.has(told.state) ? { state: told.state as string } : {}),
    ...(marketplaceTime(told.since) === null ? {} : { since: told.since as string }),
    ...(url === null ? {} : { url }),
  };
}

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
export function projectSubmitResult(raw: unknown, marketplaceUrl: string): ExtensionSubmitResult | null {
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
    ...submissionListing(r, RECEIVED_STATES, marketplaceUrl),
    idempotent_replay: r.idempotent_replay === true,
    ...(notices ? { notices } : {}),
  };
}

export function describeSubmitFailure(error: unknown, marketplaceUrl: string) {
  const { status, message } = projectSubmitFailure(error);
  const name = error instanceof Error ? error.name : typeof error;
  // Where a refused submission is listed. No text of the marketplace is passed on.
  const refusal = (error as { refusal?: Record<string, unknown> } | null | undefined)?.refusal;
  const listing = submissionListing(refusal ?? {}, REFUSED_STATES, marketplaceUrl);
  return { status, message, listing, label: status === null ? name : `${name} (HTTP ${status})` };
}

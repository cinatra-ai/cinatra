// ---------------------------------------------------------------------------
// POST /api/cli/extensions/submit — `cinatra extensions submit` through the
// instance (cinatra#6600).
//
// The CLI reads the tarball, derives the namespace / name / version and the
// digest, and posts the same arguments the marketplace ability
// `extension_submit_for_review` takes. This route sends them to the marketplace
// with the instance's OWN marketplace login, resolved by the shared reader
// `resolveConsumerOrVendorMarketplaceToken` (through the approvals' instance
// token, the same credential as My extension submissions and withdraw):
// `MARKETPLACE_INSTANCE_TOKEN` when set, else the stored login of an attached
// instance. So an attached instance submits without a marketplace token in the
// operator's shell. The login never leaves the instance: the response carries
// only the marketplace's submission result. The marketplace client comes from
// the one shared factory, so this route adds no import of the vendored client.
//
// AUTH: PLATFORM-ADMIN ONLY via `authorizeCliRequest` — a submission acts as
// the instance's vendor identity, not an org's. Scope `cli:extensions:write`,
// the scope the CLI already requests for the other extension writes.
// ---------------------------------------------------------------------------

import { NextResponse } from "next/server";

import { authorizeCliRequest } from "@/lib/cli-api/route-guard";
import {
  createMarketplaceClient,
  resolveInstanceToken,
} from "@/lib/approvals/sources/marketplace-shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Stable code the CLI keys on when the instance holds no marketplace login. */
export const MARKETPLACE_LOGIN_MISSING_CODE = "marketplace-login-missing";

// The marketplace caps a tarball at 50 MiB; base64 adds a third, plus the
// other JSON fields. A larger body is refused before it is buffered.
const MAX_BODY_BYTES = 72 * 1024 * 1024;

const SHA256_HEX = /^[0-9a-f]{64}$/;

type SubmitInput = Parameters<
  ReturnType<typeof createMarketplaceClient>["extensionSubmitForReview"]
>[0];

type ParsedBody =
  | { ok: true; input: SubmitInput }
  | { ok: false; error: string };

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

/** Validate the body and keep only the fields the CLI submit sends. */
function parseSubmitBody(parsed: unknown): ParsedBody {
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "Request body must be a JSON object." };
  }
  const body = parsed as Record<string, unknown>;
  const {
    namespace,
    extension_name: extensionName,
    version,
    artifact_digest_sha256: digest,
    artifact_size_bytes: size,
    tarball_base64: tarball,
    description,
  } = body;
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
    },
  };
}

export async function POST(request: Request): Promise<Response> {
  const guard = await authorizeCliRequest(request, {
    minTier: "platform-admin",
    requiredScope: "cli:extensions:write",
  });
  if (!guard.ok) {
    return NextResponse.json({ error: guard.error }, { status: guard.status });
  }

  const declaredLength = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    return NextResponse.json({ error: "Upload too large." }, { status: 413 });
  }

  let parsed: unknown;
  try {
    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) {
      return NextResponse.json({ error: "Upload too large." }, { status: 413 });
    }
    parsed = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }
  const body = parseSubmitBody(parsed);
  if (!body.ok) {
    return NextResponse.json({ error: body.error }, { status: 400 });
  }

  // Never throws: an absent, corrupted or unreadable login reads as none.
  const token = resolveInstanceToken();
  if (!token) {
    return NextResponse.json(
      {
        error:
          "This instance holds no marketplace login: attach it to the marketplace, or set MARKETPLACE_INSTANCE_TOKEN on the instance.",
        code: MARKETPLACE_LOGIN_MISSING_CODE,
      },
      { status: 409 },
    );
  }

  try {
    const client = createMarketplaceClient(token);
    const result = await client.extensionSubmitForReview(body.input);
    return NextResponse.json(result, {
      status: 200,
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    console.error("[cli-api/extensions/submit] marketplace submit failed", error);
    // The marketplace's own refusal (digest mismatch, namespace not owned, …)
    // is what the operator needs to act on; it carries no credential.
    const refusal =
      error instanceof Error &&
      typeof (error as { httpStatus?: unknown }).httpStatus === "number";
    const message = refusal
      ? `The marketplace refused the submission: ${(error as Error).message}`
      : "The marketplace submit failed.";
    return NextResponse.json({ error: message }, { status: 502 });
  }
}

// ---------------------------------------------------------------------------
// POST /api/cli/extensions/submit — `cinatra extensions submit` through the
// instance (cinatra#6600).
//
// The CLI reads the tarball, derives the namespace / name / version and the
// digest, and posts the same arguments the marketplace ability
// `extension_submit_for_review` takes. This route sends them to the marketplace
// with the instance's OWN marketplace login, the same as the list of My
// extension submissions: the key of its connection when it is connected, else
// `MARKETPLACE_INSTANCE_TOKEN` when set, else the stored login of an attached
// instance — never the legacy registry slot. So such an instance submits
// without a marketplace token in the operator's shell.
//
// The login never leaves the instance: the response carries only the
// documented fields of the marketplace's answer, and a failure uses local
// wording with checked dependency names. State, date and link of a received or
// refused submission are each checked and passed on. A failed call of the
// marketplace names a code only when the marketplace could not be reached or
// answered it with HTTP 413. The body is read with a byte
// limit enforced while reading. The marketplace client
// comes from the one shared factory, so this route adds no import of the
// vendored client.
//
// AUTH: PLATFORM-ADMIN ONLY via `authorizeCliRequest` — a submission acts as
// the instance's vendor identity, not an org's. Scope `cli:extensions:write`,
// the scope the CLI already requests for the other extension writes.
// ---------------------------------------------------------------------------

import { NextResponse } from "next/server";

import { authorizeCliRequest } from "@/lib/cli-api/route-guard";
import {
  MARKETPLACE_LOGIN_MISSING_CODE,
  MAX_SUBMIT_BODY_BYTES,
  MAX_SUBMIT_PACKAGE_BYTES,
  NOTHING_ARRIVED_CODES,
  describeSubmitFailure,
  parseSubmitBody,
  projectSubmitResult,
  readBodyWithinLimit,
} from "@/lib/cli-api/extension-submit";
import {
  createMarketplaceClient,
  marketplaceBaseUrl,
  resolveSubmissionsToken,
  whyNothingArrived,
} from "@/lib/approvals/sources/marketplace-shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function packageTooLarge(): Response {
  const limit = MAX_SUBMIT_PACKAGE_BYTES / (1024 * 1024);
  return NextResponse.json({ error: `The package is larger than the ${limit} MB limit.` }, { status: 413 });
}

export async function POST(request: Request): Promise<Response> {
  const guard = await authorizeCliRequest(request, {
    minTier: "platform-admin",
    requiredScope: "cli:extensions:write",
  });
  if (!guard.ok) {
    return NextResponse.json({ error: guard.error }, { status: guard.status });
  }

  let parsed: unknown;
  try {
    const bytes = await readBodyWithinLimit(request, MAX_SUBMIT_BODY_BYTES);
    if (bytes === null) return packageTooLarge();
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }
  const body = parseSubmitBody(parsed);
  if (!body.ok) {
    return NextResponse.json({ error: body.error }, { status: 400 });
  }
  // The body limit leaves room above the package limit, so the package is
  // measured itself. Decoding skips the line breaks of wrapped base64.
  if (Buffer.from(body.input.tarball_base64, "base64").byteLength > MAX_SUBMIT_PACKAGE_BYTES) {
    return packageTooLarge();
  }

  // An absent, corrupted or unreadable login reads as none. A connection that
  // cannot be used throws: the submit fails and takes no other login.
  let token: string | undefined;
  try {
    token = resolveSubmissionsToken();
  } catch (error) {
    const failure = describeSubmitFailure(error, marketplaceBaseUrl());
    console.error(`[cli-api/extensions/submit] marketplace submit failed: ${failure.label}`);
    return NextResponse.json({ error: failure.message }, { status: 502 });
  }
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

  let raw: unknown;
  try {
    raw = await createMarketplaceClient(token).extensionSubmitForReview(body.input);
  } catch (error) {
    const failure = describeSubmitFailure(error, marketplaceBaseUrl());
    console.error(`[cli-api/extensions/submit] marketplace submit failed: ${failure.label}`);
    const why = whyNothingArrived(error);
    // 413 is what this route answers for its own size limit, and what the command line reads as "too large".
    return NextResponse.json(
      { error: failure.message, ...(why ? { code: NOTHING_ARRIVED_CODES[why] } : {}), ...failure.listing },
      { status: why === "too-large" ? 413 : 502 },
    );
  }

  const result = projectSubmitResult(raw, marketplaceBaseUrl());
  if (!result) {
    console.error("[cli-api/extensions/submit] the marketplace answer was malformed");
    return NextResponse.json({ error: "The marketplace answer was malformed." }, { status: 502 });
  }
  return NextResponse.json(result, { status: 200, headers: { "Cache-Control": "no-store" } });
}

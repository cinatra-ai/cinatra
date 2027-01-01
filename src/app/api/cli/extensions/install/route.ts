// ---------------------------------------------------------------------------
// POST /api/cli/extensions/install — authenticated install of ONE agent package
// from the connected registry, for the command-line tool (cinatra#4920).
//
// Body: `{ packageName, version }`, the version exact (no range, no tag).
//
// The install itself is the shared dependency batch every other install road
// calls (`installExtensionWithDependencies`): it decides kind and visibility,
// plans the dependencies, installs them first and rolls back what a failed
// install added. This route adds no install rule of its own; it checks the
// caller and the shape of the input, and answers with the batch's own result or
// message; beside a result it names the optional and peer dependencies that are
// not installed and what the extension check found (cinatra#7014). It does not tell kinds of failure apart by status.
//
// LIMIT (as on every road that asks the batch for an install, not an update):
// for a package already live at another version, the dispatcher does not run the
// store pipeline for the requested one. Changing a version is an update, which
// this route does not offer.
//
// AUTH: PLATFORM-ADMIN ONLY via `authorizeCliRequest`, with the scope
// `cli:extensions:write` for a remote Bearer. A cross-origin browser request is
// refused before anything else, because the guard also accepts a cookie session.
// ---------------------------------------------------------------------------

import { NextResponse } from "next/server";
import type { Actor } from "@cinatra-ai/extension-types";

import { rejectCrossOrigin } from "@/lib/admin-origin-guard";
import { authorizeCliRequest, type CliActor } from "@/lib/cli-api/route-guard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// A package name and a version need far less.
const MAX_BODY_BYTES = 4 * 1024;
// npm's limit for a package name; semver's for a version.
const MAX_PACKAGE_NAME_LENGTH = 214;
const MAX_VERSION_LENGTH = 256;
const SCOPED_PACKAGE_NAME_RE = /^@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/;

type InstallInput = { packageName: string; version: string };

function answer(status: number, body: Record<string, unknown>): Response {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

function isJsonRequest(request: Request): boolean {
  const mediaType = (request.headers.get("content-type") ?? "").split(";")[0]!;
  return mediaType.trim().toLowerCase() === "application/json";
}

/** The body as text, or null when it is larger than the cap. Never buffers past it. */
async function readCappedBody(request: Request): Promise<string | null> {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return null;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    size += next.value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(next.value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The validated input, or the sentence that says what is wrong with it. */
async function parseInput(raw: string): Promise<InstallInput | string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return "Invalid JSON body.";
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return "Request body must be a JSON object.";
  }
  const { packageName, version, ...rest } = parsed as Record<string, unknown>;
  if (Object.keys(rest).length > 0) {
    return "Request body takes `packageName` and `version` only.";
  }
  if (
    typeof packageName !== "string" ||
    packageName.length > MAX_PACKAGE_NAME_LENGTH ||
    !SCOPED_PACKAGE_NAME_RE.test(packageName)
  ) {
    return "`packageName` must be a scoped package name, such as @scope/name.";
  }
  const { isExactVersion } = await import("@cinatra-ai/registries/src/version-compare");
  if (
    typeof version !== "string" ||
    version.length > MAX_VERSION_LENGTH ||
    // `isExactVersion` alone also takes a leading space, "v" or "=".
    !/^\d\S*$/.test(version) ||
    !isExactVersion(version)
  ) {
    return "`version` must be an exact version, such as 1.2.3 (no range, no tag).";
  }
  return { packageName, version };
}

/**
 * The actor the batch installs as: the caller, in the caller's organization.
 * No platform role, for the reason `buildLifecycleActorFromSession` gives for
 * the install road (packages/extensions/src/lifecycle-actor.ts).
 */
function installActor(caller: CliActor): Actor {
  return {
    actorType: "human",
    source: "route",
    ...(caller.userId ? { userId: caller.userId } : {}),
    ...(caller.organizationId ? { orgId: caller.organizationId } : {}),
  };
}

export async function POST(request: Request): Promise<Response> {
  const crossOrigin = rejectCrossOrigin(request);
  if (crossOrigin) return crossOrigin;

  const guard = await authorizeCliRequest(request, {
    minTier: "platform-admin",
    requiredScope: "cli:extensions:write",
  });
  if (!guard.ok) return answer(guard.status, { error: guard.error });

  if (!isJsonRequest(request)) {
    return answer(415, { error: "Send the request body as application/json." });
  }
  let raw: string | null;
  try {
    raw = await readCappedBody(request);
  } catch {
    return answer(400, { error: "Failed to read request body." });
  }
  if (raw === null) return answer(413, { error: "Request body too large." });
  const input = await parseInput(raw);
  if (typeof input === "string") return answer(400, { error: input });

  try {
    // The batch dispatches through the extension registry, so the handlers are
    // registered in this worker first, as every other caller does.
    await import("@cinatra-ai/extensions/handler-bootstrap");
    const { fetchRegistryExtensionSummary, installExtensionWithDependencies } = await import("@/lib/extension-install-batch");
    const { readNotInstalledDependencies } = await import("@cinatra-ai/extensions/manifest-dependencies");
    const { resolveInstallRowAnchor } = await import("@cinatra-ai/extensions/canonical-types");
    const { installChecks } = await import("@cinatra-ai/extensions/install-check-answer");
    const actor = installActor(guard.actor);
    const result = await installExtensionWithDependencies({
      packageName: input.packageName,
      version: input.version,
      actor,
      allowedRootKinds: ["agent"],
      accessTargets: "require",
    });
    return answer(200, {
      packageName: result.rootPackage,
      version: result.rootVersion,
      installed: result.installed,
      updated: result.updated,
      installedSideBySide: result.installedSideBySide,
      alreadyInstalled: result.alreadyInstalled,
      ...installChecks(result.rootPackage, result.checks),
      ...(await readNotInstalledDependencies(
        result.rootPackage,
        async () => (await fetchRegistryExtensionSummary(result.rootPackage, result.rootVersion)).manifest,
        resolveInstallRowAnchor(actor.orgId ?? null),
      )),
      ...(result.warnings ? { warnings: result.warnings } : {}),
    });
  } catch (error) {
    console.error("[cli-api/extensions/install] failed", error);
    // One answer for every failure: its message, as the admin install action
    // reports it. The batch lists the packages it could not remove again on the
    // error it throws, and that list is passed on.
    const { rollbackIncomplete } = (error ?? {}) as { rollbackIncomplete?: unknown };
    return answer(500, {
      error: error instanceof Error ? error.message : String(error),
      ...(rollbackIncomplete ? { rollbackIncomplete } : {}),
    });
  }
}

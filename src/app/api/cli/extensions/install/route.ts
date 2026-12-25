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
// caller and the shape of the input, and turns the outcome into an answer.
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

type Refusal = { status: number; code: string; error: string };
type RefusalKind = "notFound" | "notInstallable" | "notAllowed" | "notConnected" | "unavailable" | "marketplaceError";

function refusal(kind: RefusalKind, wanted: string): Refusal {
  switch (kind) {
    case "notFound":
      return {
        status: 404,
        code: "PACKAGE_NOT_FOUND",
        error: `${wanted}, or a package it needs, is not available to this instance.`,
      };
    case "notInstallable":
      return {
        status: 422,
        code: "PACKAGE_NOT_INSTALLABLE",
        error: `${wanted} cannot be installed as published: it, or a package it needs, cannot be resolved or has invalid metadata.`,
      };
    case "notAllowed":
      return {
        status: 403,
        code: "INSTALL_NOT_ALLOWED",
        error: `This instance is not entitled to install ${wanted}.`,
      };
    case "notConnected":
      return {
        status: 409,
        code: "MARKETPLACE_NOT_CONNECTED",
        error: "This instance's connection to the marketplace is missing or no longer valid.",
      };
    case "unavailable":
      return {
        status: 503,
        code: "TEMPORARILY_UNAVAILABLE",
        error: `${wanted} could not be installed right now. Try again later.`,
      };
    case "marketplaceError":
      return {
        status: 502,
        code: "MARKETPLACE_ERROR",
        error: `The marketplace answered the request for ${wanted} with an error. The server log has the reason.`,
      };
  }
}

type ErrorNode = Record<string, unknown>;

/** The codes the marketplace's install authorization refuses with. */
const TOOL_CODES = new Map<unknown, RefusalKind>([
  ["cinatra.install_not_listed", "notFound"],
  ["cinatra.install_not_entitled", "notAllowed"],
  ["cinatra.invalid_package_name", "notInstallable"],
  ["cinatra.invalid_version", "notInstallable"],
  ["cinatra.install_closure_unresolved", "notInstallable"],
]);

/** Errors of this product that a `name` tells apart. */
const ERROR_NAMES = new Map<unknown, RefusalKind>([
  ["ManifestDependencyError", "notInstallable"],
  ["VendorCredentialsMissingError", "notConnected"],
  ["InstanceNamespaceNotConfiguredError", "notConnected"],
  ["RegistrySettingsUnusableError", "notConnected"],
  ["GrantRefreshUnavailableError", "unavailable"],
]);

/** The `code` of a registry read that found nothing, and of a connection that failed. */
const ERROR_CODES = new Map<unknown, RefusalKind>([
  ["ETARGET", "notFound"],
  ["NO_SATISFYING_VERSION", "notFound"],
  ...[
    "EAI_AGAIN", "ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "EPIPE", "ETIMEDOUT",
    "ECONNECTIONTIMEOUT", "EIDLETIMEOUT", "ERESPONSETIMEOUT", "ETRANSFERTIMEOUT", "ERR_SOCKET_TIMEOUT",
    "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET",
    "REQUEST_TIMEOUT", "CONNECTION_CLOSED",
  ].map((code): [string, RefusalKind] => [code, "unavailable"]),
]);

const ACCESS_STATUSES = new Map<unknown, RefusalKind>([
  [401, "notConnected"],
  [403, "notAllowed"],
]);
const REFUSAL_STATUSES = new Map<unknown, RefusalKind>([...ACCESS_STATUSES, [404, "notFound"]]);
const TEMPORARY_STATUSES = new Set<unknown>([408, 429, 502, 503, 504]);
// The marketplace's sign-in check answers a call with this JSON-RPC code.
const MARKETPLACE_AUTH_REFUSAL = -32010;

/** An error and what caused it; the MCP client keeps a cause under `data`. */
function errorChain(error: unknown): ErrorNode[] {
  const chain: ErrorNode[] = [];
  for (let node = error; chain.length < 6 && node !== null && typeof node === "object"; ) {
    const current = node as ErrorNode;
    chain.push(current);
    node = current.cause ?? (current.data as ErrorNode | null | undefined)?.cause;
  }
  return chain;
}

/** A failed marketplace call, by what its client recorded on the error. */
function marketplaceRefusal(node: ErrorNode, origin: string): RefusalKind {
  if (origin === "unreachable") return "unavailable";
  // The tool refused. `httpStatus` is not read: for most refusals the client
  // sets a 502 there that the marketplace did not send.
  const toolError = node.toolError as { code: string | null; status: number | null } | undefined;
  if (toolError) return TOOL_CODES.get(toolError.code) ?? REFUSAL_STATUSES.get(toolError.status) ?? "marketplaceError";
  if (
    node.code === MARKETPLACE_AUTH_REFUSAL ||
    node.name === "InsufficientScopeError" ||
    node.name === "UnauthorizedError"
  ) {
    return "notConnected";
  }
  // An HTTP answer instead of the tool's. A 404 here is about the marketplace's
  // address, not about the package.
  if (TEMPORARY_STATUSES.has(node.status)) return "unavailable";
  return ACCESS_STATUSES.get(node.status) ?? "marketplaceError";
}

/**
 * What an error answers, by its class and its structured fields; null when they
 * say nothing. Message text is never read: it can carry a package name, or
 * whatever a registry wrote.
 */
async function classify(error: unknown): Promise<RefusalKind | null> {
  const chain = errorChain(error);
  for (const node of chain) {
    const known = ERROR_NAMES.get(node.name) ?? ERROR_CODES.get(node.code);
    if (known) return known;
    // The registry client's errors for an HTTP answer.
    if (typeof node.name === "string" && node.name.startsWith("HttpError")) {
      return TEMPORARY_STATUSES.has(node.statusCode) ? "unavailable" : (REFUSAL_STATUSES.get(node.statusCode) ?? null);
    }
  }
  const { marketplaceCallFailureOrigin } = await import("@/lib/gatekept-install");
  for (const node of chain) {
    const origin = marketplaceCallFailureOrigin(node);
    if (origin) return marketplaceRefusal(node, origin);
  }
  return null;
}

/** The packages whose rollback failed, as the batch records them on its error: names, passed on as they are. */
function rollbackIncompleteOf(error: unknown): unknown[] {
  const lists = errorChain(error).flatMap((node) => [node.rollbackIncomplete, node.compensationFailures]);
  return [...new Set(lists.flatMap((list) => (Array.isArray(list) ? list : [])))];
}

/**
 * What a failed install answers. Only sentences this product composes itself
 * are repeated: the visibility refusal and the planner's refusals. Every other
 * error may carry text of a registry or the marketplace, so it gets a fixed
 * sentence; the full error goes to the server log.
 */
async function refusalFor(error: unknown, input: InstallInput): Promise<Refusal> {
  const { name, code } = (error ?? {}) as { name?: unknown; code?: unknown };
  const wanted = `${input.packageName}@${input.version}`;

  if (error instanceof Error && typeof code === "string") {
    if (name === "PackageNotVisibleError") return { status: 403, code, error: error.message };
    if (name === "DependencyPlanError") return { status: 422, code, error: error.message };
  }
  if (code === "REQUIRES_REBUILD") {
    return {
      status: 422,
      code,
      error: `${wanted} cannot be installed on a running instance: it, or a package it needs, requires a rebuild of the application.`,
    };
  }
  if (code === "AGENT_PACKAGE_CONTRACT_VIOLATION") {
    return {
      status: 422,
      code,
      error: `${wanted} cannot be installed: its package metadata, or that of an agent it needs, is incomplete. The publisher must correct it.`,
    };
  }

  const kind = await classify(error);
  // The plan already found and was allowed to read every package, so a package
  // that then fails to install counts only as invalid or as failed for now.
  if (kind && (name !== "BatchMemberInstallError" || kind === "unavailable" || kind === "notInstallable")) {
    return refusal(kind, wanted);
  }
  return {
    status: 500,
    code: "INSTALL_FAILED",
    error: `${wanted} could not be installed. The server log has the reason.`,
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
    const { installExtensionWithDependencies } = await import("@/lib/extension-install-batch");
    const result = await installExtensionWithDependencies({
      packageName: input.packageName,
      version: input.version,
      actor: installActor(guard.actor),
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
      ...(result.warnings ? { warnings: result.warnings } : {}),
    });
  } catch (error) {
    console.error("[cli-api/extensions/install] failed", error);
    const rollbackIncomplete = rollbackIncompleteOf(error);
    if (rollbackIncomplete.length > 0) {
      // Something was left behind. Nothing else about the error matters then.
      return answer(500, {
        code: "ROLLBACK_INCOMPLETE",
        error: `${input.packageName}@${input.version} could not be installed, and the packages in \`rollbackIncomplete\` could not be removed again. The server log has the reason.`,
        rollbackIncomplete,
      });
    }
    const { status, ...body } = await refusalFor(error, input);
    return answer(status, body);
  }
}

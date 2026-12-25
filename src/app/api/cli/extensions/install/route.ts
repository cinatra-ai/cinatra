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

/** The packages whose rollback did not finish, as the batch records them on its error. */
function rollbackIncompleteOf(error: unknown): string[] {
  let node: unknown = error;
  for (let depth = 0; depth < 5 && node !== null && typeof node === "object"; depth++) {
    const list = (node as { rollbackIncomplete?: unknown }).rollbackIncomplete;
    if (Array.isArray(list)) {
      return list.filter(
        (name): name is string => typeof name === "string" && SCOPED_PACKAGE_NAME_RE.test(name),
      );
    }
    node = (node as { cause?: unknown }).cause;
  }
  return [];
}

type Refusal = { status: number; code: string; error: string };
type RefusalKind =
  | "notFound"
  | "notInstallable"
  | "notAllowed"
  | "notConnected"
  | "unavailable"
  | "marketplaceError";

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
        error: `${wanted} cannot be installed: the marketplace cannot resolve it or a package it needs.`,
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

/** The marketplace's public codes (`cinatra.<code>`) for an install and its registry reads. */
const CONTRACT_CODES = new Map<string, RefusalKind>([
  ["install_not_listed", "notFound"],
  ["install_not_found", "notFound"],
  ["invalid_package_name", "notInstallable"],
  ["invalid_version", "notInstallable"],
  ["install_closure_unresolved", "notInstallable"],
  ["install_member_integrity_mismatch", "notInstallable"],
  ["install_not_entitled", "notAllowed"],
  ["install_unauthenticated", "notConnected"],
  ["install_closure_changed", "unavailable"],
  ["install_not_covered", "unavailable"],
  ["install_rate_limited", "unavailable"],
  ["install_proxy_unconfigured", "unavailable"],
  ["install_upstream_unavailable", "unavailable"],
]);

/** The `code` of a registry read, of a connection, or of this instance's own registry settings. */
const ERROR_CODES = new Map<string, RefusalKind>([
  ["E404", "notFound"],
  ["ETARGET", "notFound"],
  ["ENOVERSIONS", "notFound"],
  ["NO_SATISFYING_VERSION", "notFound"],
  ["E403", "notAllowed"],
  ["E401", "notConnected"],
  ["EOTP", "notConnected"],
  ["EAUTHIP", "notConnected"],
  ["INSTANCE_NAMESPACE_NOT_CONFIGURED", "notConnected"],
  ["REGISTRY_SETTINGS_UNUSABLE", "notConnected"],
  ...[
    "E408", "E429", "E500", "E502", "E503", "E504",
    "EAI_AGAIN", "ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "EPIPE", "ETIMEDOUT",
    "ECONNECTIONTIMEOUT", "EIDLETIMEOUT", "ERESPONSETIMEOUT", "ETRANSFERTIMEOUT", "ERR_SOCKET_TIMEOUT",
    "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET",
  ].map((code): [string, RefusalKind] => [code, "unavailable"]),
]);

const ERROR_NAMES = new Map<string, RefusalKind>([
  ["VendorCredentialsMissingError", "notConnected"],
  // The marketplace did not extend its permission for a running install; a new
  // install asks for a fresh one.
  ["GrantRefreshUnavailableError", "unavailable"],
  ["GrantRefreshRefusedError", "unavailable"],
]);

const TRANSIENT_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
// The marketplace's sign-in check answers a call with this JSON-RPC code.
const MARKETPLACE_AUTH_REFUSAL = -32010;

type ErrorNode = Record<string, unknown>;

function errorChain(error: unknown): ErrorNode[] {
  const chain: ErrorNode[] = [];
  for (let node = error; chain.length < 6 && node !== null && typeof node === "object"; ) {
    chain.push(node as ErrorNode);
    node = (node as ErrorNode).cause;
  }
  return chain;
}

/** The public codes an error carries. Each has an underscore; the host name `*.cinatra.ai` has none. */
function contractCodesOf(chain: ErrorNode[]): string[] {
  return chain.flatMap((node) =>
    [node.message, node.responseBody, node.code].flatMap((text) =>
      typeof text === "string"
        ? [...text.matchAll(/\bcinatra\.([a-z0-9]+_[a-z0-9_]+)/gi)].map((match) => match[1]!.toLowerCase())
        : [],
    ),
  );
}

/** What a failed marketplace call answers when it carries no code this route knows. */
function marketplaceRefusal(node: ErrorNode, origin: string, unknownCode: boolean): RefusalKind {
  const { name, code } = node;
  if (name === "InsufficientScopeError" || name === "UnauthorizedError" || code === MARKETPLACE_AUTH_REFUSAL) {
    return "notConnected";
  }
  // No answer, or one that broke off or cannot be read.
  if (origin !== "peer-response") return "unavailable";
  if (unknownCode) return "marketplaceError";
  // The client keeps a tool's own "not found" as `httpStatus`. A plain HTTP 404
  // (`status`) is about the address of the marketplace, not about the package.
  if (node.httpStatus === 404) return "notFound";
  const status = node.httpStatus ?? node.status;
  if (status === 401) return "notConnected";
  if (status === 403) return "notAllowed";
  return TRANSIENT_STATUSES.has(status as number) ? "unavailable" : "marketplaceError";
}

/** What an error of the marketplace or the registry answers; null for any other error. */
async function upstreamRefusal(error: unknown): Promise<RefusalKind | null> {
  const chain = errorChain(error);
  const contractCodes = contractCodesOf(chain);
  for (const code of contractCodes) {
    const known = CONTRACT_CODES.get(code);
    if (known) return known;
  }
  for (const node of chain) {
    const known = ERROR_NAMES.get(String(node.name)) ?? ERROR_CODES.get(String(node.code));
    if (known) return known;
  }
  const { marketplaceCallFailureOrigin } = await import("@/lib/gatekept-install");
  for (const node of chain) {
    const origin = marketplaceCallFailureOrigin(node);
    if (origin) return marketplaceRefusal(node, origin, contractCodes.length > 0);
  }
  return null;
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

  const kind = await upstreamRefusal(error);
  // A package that failed while the batch was installing: the request was fine,
  // so its cause counts only when it says that a later try can work.
  if (kind && (name !== "BatchMemberInstallError" || kind === "unavailable")) return refusal(kind, wanted);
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
    const { status, ...body } = await refusalFor(error, input);
    const rollbackIncomplete = rollbackIncompleteOf(error);
    return rollbackIncomplete.length > 0
      ? // Something was left behind: never a plain refusal of the request.
        answer(500, { ...body, rollbackIncomplete })
      : answer(status, body);
  }
}

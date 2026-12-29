// Explicit dependency injection of `VerdaccioConfig`.
// Every server-context entry-point function in this module accepts an optional
// `config?: VerdaccioConfig` parameter as its last argument; the body resolves
// it via `ensureConfig(config, "<fnName>")`, which fail-fast throws a typed
// error if the caller forgot to supply config. The host-app composition wrapper
// at src/lib/verdaccio-config.ts is the single place that turns
// `loadVerdaccioConfigAsync(...)` into a `VerdaccioConfig` and threads it down
// through callers. No global module-init facility is used here; that avoids
// fragile import-order coupling and architectural coupling.

import { access, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import * as pacoteModule from "pacote";
import * as semver from "semver";
import { vendorScopeOfPackage } from "../scope";
import { createRedactingPacote, pickSha512Sri, registryScopedAuthOptions } from "./registry-auth";
import type {
  AgentPackageDetail,
  AgentPackageOrigin,
  AgentPackageSummary,
  VerdaccioConfig,
} from "../types";

// Native Node ESM exposes pacote's computed CommonJS methods only on default;
// bundlers and existing injected test modules may expose the namespace itself.
const pacoteImpl = "default" in pacoteModule
  ? pacoteModule.default as typeof pacoteModule
  : pacoteModule;

/**
 * Fail-fast DI guard.
 *
 * Each server-context entry-point function calls this on entry to surface a
 * typed error when the caller forgets to thread an explicit config. This
 * avoids "register-not-called-at-boot" silent failure modes from global state.
 */
function ensureConfig(
  config: VerdaccioConfig | undefined,
  fnName: string,
): VerdaccioConfig {
  if (!config) {
    throw new Error(
      `config parameter required: ${fnName} must be called with explicit VerdaccioConfig. ` +
        "Host-app callers should `await loadVerdaccioConfigForServer()` once and pass it down.",
    );
  }
  return config;
}

export { ensureConfig };

export type ExtractedAgentPackage = {
  packageName: string;
  packageVersion: string;
  /** Raw parsed package.json — packages/agents re-validates via agentPackageManifestSchema. */
  manifest: unknown;
  /**
   * Raw parsed agent definition, read from `cinatra/oas.json` only (the format
   * every published `@cinatra-ai/*-agent` package ships — an OAS Flow document).
   * `null` when a package carries no `cinatra/oas.json` and no root `agent.json`
   * (a manifest-only extension): the read-only detail path degrades to
   * manifest-only rather than 500ing. A package with a root `agent.json` and no
   * `cinatra/oas.json` is refused with an error naming `cinatra/oas.json`. See
   * `readAgentPayloadFromExtractedPackage`.
   */
  payload: unknown;
  readme: string | null;
  tempDir: string;
};

type RegistryPackument = {
  versions?: Record<string, { deprecated?: string; dist?: { integrity?: unknown } }>;
  "dist-tags"?: Record<string, string>;
  /** Full-metadata publish times, keyed by version. */
  time?: Record<string, string>;
};

// ---------------------------------------------------------------------------
// cinatra#6332 — which versions a registry LISTING shows and a version
// RESOLUTION (a range, or a package named without a version) may take.
//
// The host registers one admission (`setRegistryVersionAdmission`): for a
// registry it answers null (every version) or a predicate over one version.
// The host's answer for its own local registry admits a version of the
// instance's own scope only when the instance recorded publishing exactly
// those bytes (the trust record its installers check), so an agent proposal
// that is not approved yet, or was rejected, is never listed, swept to a
// catalog, or picked by a range. Everything that lists or resolves over the
// registry goes through `admittedVersionsOf` below. Without a registration
// (this package alone, a test) every version is admitted, as before.
// ---------------------------------------------------------------------------
export type RegistryVersionAdmission = (version: {
  packageName: string;
  version: string;
  integrity: string | null;
}) => Promise<boolean>;
let registryVersionAdmission: ((registryUrl: string) => Promise<RegistryVersionAdmission | null>) | null = null;

/** Register (or clear, with null) the host's version admission. */
export function setRegistryVersionAdmission(
  admission: ((registryUrl: string) => Promise<RegistryVersionAdmission | null>) | null,
): void {
  registryVersionAdmission = admission;
}

/**
 * How a read gets the host's admission for a registry. The host reads the
 * rule's configuration (the instance identity and its registry setting) each
 * time it is asked, so a listing asks ONCE (cinatra#6400): the first call asks,
 * every later call of the same listing takes that answer. Any other read makes
 * its own lookup.
 */
type AdmissionLookup = () => Promise<RegistryVersionAdmission | null>;

function admissionLookupFor(registryUrl: string): AdmissionLookup {
  let answer: Promise<RegistryVersionAdmission | null> | undefined;
  return () => {
    answer ??= registryVersionAdmission ? registryVersionAdmission(registryUrl) : Promise.resolve(null);
    return answer;
  };
}

/** The versions of `packument` a listing may show and a resolution may take. */
async function admittedVersionsOf(
  packageName: string,
  packument: RegistryPackument,
  config: VerdaccioConfig,
  lookup: AdmissionLookup = admissionLookupFor(config.registryUrl),
): Promise<string[]> {
  const versions = Object.keys(packument.versions ?? {});
  const admits = await lookup();
  if (!admits) return versions;
  const admitted: string[] = [];
  for (const version of versions) {
    const integrity = packument.versions?.[version]?.dist?.integrity;
    if (await admits({ packageName, version, integrity: typeof integrity === "string" ? integrity : null })) {
      admitted.push(version);
    }
  }
  return admitted;
}

/** The version a package named without one resolves to: `latest` when it is
 *  admitted, else the highest admitted version; undefined when none is. */
async function admittedDefaultVersion(
  packageName: string,
  packument: RegistryPackument,
  config: VerdaccioConfig,
  lookup?: AdmissionLookup,
): Promise<string | undefined> {
  const keys = await admittedVersionsOf(packageName, packument, config, lookup);
  const latest = packument["dist-tags"]?.latest;
  if (latest && keys.includes(latest)) return latest;
  const semverSorted = keys.filter((v) => semver.valid(v)).sort(semver.rcompare);
  return semverSorted[0] ?? keys.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0];
}

function ensureTrailingSlash(url: string): string {
  return url.endsWith("/") ? url : `${url}/`;
}

function encodePackageName(packageName: string): string {
  return encodeURIComponent(packageName);
}

/**
 * Best-effort secret scrubber for log/UI propagation.
 *
 * Documented contract:
 *   - LITERAL substring match via `String.prototype.replaceAll(searchValue, ...)`
 *     where `searchValue` is a string (NOT a regex). Safe for tokens
 *     containing regex-special chars (`.`, `*`, `[`, `]`, etc.). DO NOT
 *     rewrite to `value.replace(/.../g, ...)` without character escaping.
 *   - URL-encoded tokens, multi-byte boundary splits, and partial-token
 *     leaks are NOT covered.
 *   - Stronger argv-side mitigation lives in the spawn paths that avoid
 *     putting the token in argv (operator ~/.npmrc fallback in
 *     deleteAgentPackageVersion).
 */
function redactToken(value: string, token: string | null): string {
  if (!token || !value.includes(token)) return value;
  return value.replaceAll(token, "[redacted]");
}

/**
 * Every pacote call in this module goes through the redacting facade, never
 * the raw module. `pacoteOptions` below always carries the credential as a
 * registry-scoped `_authToken` key, so the facade recovers the exact secret
 * from the options object and scrubs it out of anything a failure carries.
 *
 * Load-bearing since pacote 22 / npm-registry-fetch 20 (cinatra#2163): the
 * fetch layer now folds a registry response body's `message` (or the whole
 * serialized body) into `HttpErrorGeneral.message`, where 19 folded only
 * `body.error` — so a registry or proxy that echoes the inbound request would
 * otherwise put the bearer token straight into `Error.message`. See
 * ./registry-auth.ts and tests/registry-error-redaction.test.ts.
 */
const pacote = sayWhenTooLong(createRedactingPacote(pacoteImpl));

/**
 * The total time one read may take, from the request to the last byte. The
 * library's own 5 minutes end a registry that is silent, but not one that keeps
 * sending a few bytes, and an install holds the lifecycle lock while it reads
 * (cinatra#7404). A download that needs longer than this fails.
 */
const REGISTRY_READ_LIMIT_MINUTES = 5;
/** The signals this module made for that limit; a caller's own signal is not among them. */
const readLimits = new WeakSet<AbortSignal>();

/** Says plainly that the registry took too long when the total limit ended a read. */
function sayWhenTooLong(impl: ReturnType<typeof createRedactingPacote>): ReturnType<typeof createRedactingPacote> {
  const read = async <T>(spec: string, opts: Record<string, unknown> | undefined, run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (cause) {
      const signal = opts?.signal;
      if (!(signal instanceof AbortSignal) || !signal.aborted || !readLimits.has(signal)) throw cause;
      throw Object.assign(
        new Error(
          `The registry took too long: reading ${spec} did not finish within ${REGISTRY_READ_LIMIT_MINUTES} minutes.`,
          { cause },
        ),
        { code: "ETIMEDOUT" },
      );
    }
  };
  return {
    packument: (spec, opts) => read(spec, opts, () => impl.packument(spec, opts)),
    tarball: (spec, opts) => read(spec, opts, () => impl.tarball(spec, opts)),
    extract: (spec, dest, opts) => read(spec, opts, () => impl.extract(spec, dest, opts)),
  };
}

/**
 * Options for every pacote call in this module.
 *
 * Credentials MUST be passed as a registry-scoped `'//<host>/:_authToken'`
 * key (see registryScopedAuthOptions) — npm-registry-fetch ignores a flat
 * `token` option entirely, which made every "authenticated" pacote read in
 * this module send no Authorization header (#179). Pinned by
 * tests/registry-auth-options.test.ts (options shape) and
 * tests/registry-auth.integration.test.ts (live 401/200 proof).
 *
 * Make them for ONE read: without a signal of the caller they carry the total
 * limit, which starts here.
 */
function pacoteOptions(config: VerdaccioConfig, extra: Record<string, unknown> = {}) {
  let signal = extra.signal;
  if (signal === undefined) {
    const limit = AbortSignal.timeout(REGISTRY_READ_LIMIT_MINUTES * 60_000);
    readLimits.add(limit);
    signal = limit;
  }
  return {
    registry: ensureTrailingSlash(config.registryUrl),
    ...registryScopedAuthOptions(config.registryUrl, config.token),
    ...extra,
    signal,
  };
}

function packageSpec(packageName: string, version?: string): string {
  return version ? `${packageName}@${version}` : packageName;
}

// Extract a payload-title field defensively — the raw payload is `unknown`
// at this layer, so we probe with type guards.
function getField<T = unknown>(obj: unknown, key: string): T | undefined {
  if (obj && typeof obj === "object" && key in obj) {
    return (obj as Record<string, unknown>)[key] as T;
  }
  return undefined;
}

/**
 * Read the `cinatra.origin` block from a package's `cinatra` payload (the
 * `manifest.cinatra` sub-object). Surfaces visibility + scope so the
 * catalog / search filters can correctly distinguish public, locked_public,
 * and private packages WITHOUT re-fetching each package's full manifest.
 *
 * Returns null when the package has no origin block (legacy packages that
 * pre-date the convention) — callers treat null as the grandfather case
 * "public, visible to everyone."
 */
function extractOriginFromCinatraPayload(
  payload: unknown,
  packageName: string,
): AgentPackageOrigin | null {
  if (!payload || typeof payload !== "object") return null;
  const originRaw = (payload as { origin?: unknown }).origin;
  if (!originRaw || typeof originRaw !== "object") return null;
  const visibility = (originRaw as { visibility?: unknown }).visibility;
  const scope = (originRaw as { scope?: unknown }).scope;
  if (
    visibility !== "public" &&
    visibility !== "locked_public" &&
    visibility !== "private"
  ) {
    return null;
  }
  // If scope is missing on the origin block, infer it from the package name
  // (`@acme/foo` → `@acme`). An unscoped name shows no owner: the scope is then
  // null and the declared visibility stays, because a null origin would make a
  // private package public.
  return {
    visibility,
    scope: typeof scope === "string" && scope !== "" ? scope : vendorScopeOfPackage(packageName),
  };
}

function toSummary(
  config: VerdaccioConfig,
  /** The name the registry serves the package under; the name inside the tarball is the publisher's own word. */
  packageName: string,
  manifest: unknown,
  payload: unknown,
  deprecated: boolean,
  publishedAt: string,
): AgentPackageSummary {
  const packageVersion = getField<string>(manifest, "version") ?? "";
  const title = getField<string>(payload, "title") ?? packageName;
  const description = getField<string | null>(payload, "description") ?? null;
  const publish = getField<Record<string, unknown>>(payload, "publish") ?? {};
  const template = getField<Record<string, unknown>>(payload, "template") ?? {};
  const riskLevel =
    (publish.riskLevel as AgentPackageSummary["riskLevel"] | undefined) ?? "low";
  const hasApprovalGates = Boolean(publish.hasApprovalGates);
  const toolAccess = Array.isArray(publish.toolAccess)
    ? (publish.toolAccess as string[])
    : [];
  const executionMode =
    (template.executionMode as AgentPackageSummary["executionMode"] | undefined) ?? "agentic";
  const ownerOrgId = (template.ownerOrgId as string | null | undefined) ?? null;

  // Read top-level author from manifest (npm spec: string OR { name, email, url }).
  const authorRaw = getField<unknown>(manifest, "author");
  const rawAuthorString: string | null =
    typeof authorRaw === "string"
      ? authorRaw
      : authorRaw && typeof authorRaw === "object" && "name" in authorRaw
        ? String((authorRaw as { name: string }).name)
        : null;
  // Cap at 120 chars to prevent arbitrarily long publisher-controlled strings
  // from distorting card layout in the marketplace UI.
  const author: string | null = rawAuthorString ? rawAuthorString.slice(0, 120) : null;

  // Read kind from the optional cinatra manifest block.
  const cinatraBlock = getField<Record<string, unknown>>(manifest, "cinatra") ?? {};
  // The release note the publisher supplied rides in the manifest's cinatra
  // block (a published tarball ships no root agent.json to carry it).
  const changelogRaw = cinatraBlock.changelog;
  const changelog =
    typeof changelogRaw === "string" && changelogRaw.trim() ? changelogRaw.trim() : null;
  const kindRaw = cinatraBlock.kind;
  // Workflow is included so registry-driven discovery matches deriveTypeId
  // and handler bootstrap.
  const kind: "agent" | "skill" | "connector" | "artifact" | "workflow" | null =
    kindRaw === "agent" ||
    kindRaw === "skill" ||
    kindRaw === "connector" ||
    kindRaw === "artifact" ||
    kindRaw === "workflow"
      ? kindRaw
      : null;

  return {
    packageName,
    packageVersion,
    title,
    description,
    changelog,
    riskLevel,
    hasApprovalGates,
    toolAccess,
    executionMode,
    ownerOrgId,
    publishedAt,
    registryUrl: config.registryUrl,
    registryUiUrl: config.uiUrl ?? config.registryUrl,
    deprecated,
    author,
    kind,
    // origin lives on the package.json's `cinatra` block (the same source
    // `cinatraBlock` is read from above for `kind`), NOT on the OAS
    // `payload` — those are different documents. Passing `payload` here
    // would return null for every package because the OAS document doesn't
    // carry origin metadata.
    origin: extractOriginFromCinatraPayload(cinatraBlock, packageName),
  };
}

async function registryJson<T>(
  config: VerdaccioConfig,
  relativePath: string,
  init: RequestInit = {},
): Promise<T> {
  const url = new URL(
    relativePath.replace(/^\//, ""),
    ensureTrailingSlash(config.registryUrl),
  );
  const headers = new Headers(init.headers);
  headers.set("accept", "application/json");
  if (config.token) {
    headers.set("authorization", `Bearer ${config.token}`);
  }
  if (init.body && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }

  const response = await fetch(url, { ...init, headers });
  if (!response.ok) {
    const body = await response.text();
    const message = body || `Registry request failed with ${response.status}.`;
    const error = new Error(redactToken(message, config.token)) as Error & {
      status?: number;
    };
    error.status = response.status;
    throw error;
  }

  return (await response.json()) as T;
}

/**
 * Resolve + parse the agent payload from an already-extracted package tree.
 *
 * Pure local-file half of `extractAgentPackage` (mirrors
 * `readReadmeFromExtractedPackage`) so the payload-path resolution is unit
 * testable without a live registry.
 *
 * Reads `cinatra/oas.json` ONLY — the format EVERY published
 * `@cinatra-ai/*-agent` package ships (an OAS Flow document). This is the
 * canonical definition the materializer requires (see
 * materialize-agent-package.ts), so the registry extractor reads it from the
 * same place.
 *
 *   - `cinatra/oas.json` present → its parsed content.
 *   - absent, and a root `agent.json` present → THROWS an error naming
 *     `cinatra/oas.json`. A root `agent.json` is not read: an install of such a
 *     package is refused anyway (buildAgentTemplateInstallSeed and the
 *     materializer both require `cinatra/oas.json`), so the reader says so
 *     instead of returning a payload the installer cannot use.
 *   - neither present → `null` (a manifest-only extension). Returning `null`
 *     rather than throwing ENOENT lets the read-only detail path render
 *     manifest-only instead of 500ing; the install path (which needs the OAS
 *     document) surfaces its own error when it compiles it.
 *
 * A JSON parse error on a present file IS thrown — a corrupt payload is a real
 * fault, not a "missing payload" degrade case.
 */
export async function readAgentPayloadFromExtractedPackage(
  tempDir: string,
): Promise<unknown> {
  let raw: string;
  try {
    raw = await readFile(path.join(tempDir, "cinatra", "oas.json"), "utf8");
  } catch (error: unknown) {
    // ENOENT is the expected "this package has no OAS document" case.
    const code = (error as { code?: string } | undefined)?.code;
    if (code !== "ENOENT") throw error;
    const hasRootAgentJson = await access(path.join(tempDir, "agent.json"))
      .then(() => true)
      .catch(() => false);
    if (hasRootAgentJson) {
      throw new Error(
        "This agent package has a root agent.json and no cinatra/oas.json. " +
          "An agent's definition is cinatra/oas.json; a root agent.json is not read. " +
          "Republish the package with its definition at cinatra/oas.json.",
      );
    }
    return null;
  }
  // Present-but-unparseable is a real fault — surface it.
  return JSON.parse(raw);
}

export async function extractAgentPackage(
  input: {
    packageName: string;
    packageVersion?: string;
    /** cinatra#6362: the sha512 SRI the bytes must match; absent → the registry's own. */
    expectedIntegrity?: string;
  },
  config?: VerdaccioConfig,
): Promise<ExtractedAgentPackage> {
  const resolvedConfig = ensureConfig(config, "extractAgentPackage");
  const tempDir = await mkdtemp(path.join(tmpdir(), "cinatra-agent-extract-"));

  try {
    await pacote.extract(
      packageSpec(input.packageName, input.packageVersion),
      tempDir,
      pacoteOptions(resolvedConfig, input.expectedIntegrity ? { integrity: input.expectedIntegrity } : {}),
    );

    const [manifestRaw, payload] = await Promise.all([
      readFile(path.join(tempDir, "package.json"), "utf8"),
      readAgentPayloadFromExtractedPackage(tempDir),
    ]);
    const readmePath = path.join(tempDir, "README.md");
    const hasReadme = await access(readmePath).then(() => true).catch(() => false);
    const readme = hasReadme ? await readFile(readmePath, "utf8") : null;

    // Raw parse — agent-specific validation stays in packages/agents
    // (install-from-package.ts re-applies agentPackageManifestSchema /
    // agentPackagePayloadSchema). `payload` is the OAS Flow document from
    // `cinatra/oas.json`, or `null` when the package ships no definition file.
    const manifest = JSON.parse(manifestRaw);
    const packageName =
      (getField<string>(manifest, "name") as string | undefined) ?? input.packageName;
    const packageVersion =
      (getField<string>(manifest, "version") as string | undefined) ?? (input.packageVersion ?? "");

    return {
      packageName,
      packageVersion,
      manifest,
      payload,
      readme,
      tempDir,
    };
  } catch (error) {
    await rm(tempDir, { recursive: true, force: true });
    throw error;
  }
}

export async function cleanupExtractedAgentPackage(tempDir: string): Promise<void> {
  await rm(tempDir, { recursive: true, force: true });
}

/**
 * Kind-agnostic extractor.
 *
 * `extractAgentPackage` above resolves an agent payload (`cinatra/oas.json`
 * only) — `null` when it is absent, so it no
 * longer throws ENOENT on a payload-less tarball. It still surfaces a
 * payload-shaped result, which is wrong for `kind:"skill"`, `kind:"connector"`,
 * or `kind:"artifact"` packages. This sibling extractor reads ONLY `package.json` and
 * exposes the temp dir to the caller for per-kind walking. The skill
 * install path uses this to walk `skills/<slug>/SKILL.md` files in the
 * extracted tree.
 *
 * Caller is responsible for `cleanupExtractedPackage(tempDir)` after use.
 */
export interface ExtractedExtensionPackage {
  packageName: string;
  packageVersion: string;
  manifest: unknown;
  tempDir: string;
}

export async function extractExtensionPackage(
  input: { packageName: string; packageVersion?: string },
  config?: VerdaccioConfig,
): Promise<ExtractedExtensionPackage> {
  const resolvedConfig = ensureConfig(config, "extractExtensionPackage");
  const tempDir = await mkdtemp(path.join(tmpdir(), "cinatra-extension-extract-"));
  try {
    await pacote.extract(
      packageSpec(input.packageName, input.packageVersion),
      tempDir,
      pacoteOptions(resolvedConfig),
    );
    const manifestRaw = await readFile(path.join(tempDir, "package.json"), "utf8");
    const manifest = JSON.parse(manifestRaw) as Record<string, unknown>;
    const packageName =
      (manifest.name as string | undefined) ?? input.packageName;
    const packageVersion =
      (manifest.version as string | undefined) ?? (input.packageVersion ?? "");
    return { packageName, packageVersion, manifest, tempDir };
  } catch (error) {
    await rm(tempDir, { recursive: true, force: true });
    throw error;
  }
}

export async function cleanupExtractedPackage(tempDir: string): Promise<void> {
  await rm(tempDir, { recursive: true, force: true });
}

/**
 * Resolve the published tarball's dist integrity + the registry it lives on, for
 * the runtime install pipeline. Reads `versions[ver].dist.integrity` (the
 * npm-canonical sha512 SRI — the materialize/boot-verify ROOT OF TRUST) from the
 * packument via the SAME authed pacote path `getPublishedExtensionSummary` uses
 * (`registry.cinatra.ai` stays AUTHENTICATED — the host threads a `VerdaccioConfig`
 * from `loadVerdaccioConfigForServer()`). When the registry also carries a sha256
 * (a multi-hash SRI, or a future marketplace attestation), it is parsed out as an
 * ADDITIVE attestation — never a replacement for sha512.
 */
export async function resolveExtensionDistIntegrity(
  input: { packageName: string; packageVersion?: string },
  config?: VerdaccioConfig,
): Promise<{
  integrity: string;
  registryUrl: string;
  sha256?: string;
  /**
   * The base64 Ed25519 signature the marketplace publishes alongside the tarball,
   * read from the packument's `versions[ver].dist.cinatraSignature` (the canonical
   * packument signature field — it binds packageName + RESOLVED version + the
   * sha512 integrity, the same payload `extension-signature.ts` verifies). `null`
   * when the registry carries no signature (the pre-signing default).
   */
  signature: string | null;
  /**
   * The CONCRETE version the (possibly dist-tag) input resolved to. The signature
   * payload + provenance MUST bind this resolved version, never the caller's tag
   * input — a dist-tag install would otherwise verify against the wrong version.
   */
  resolvedVersion: string;
  /**
   * The RAW `versions[ver].cinatraMaterializationPlan` packument value
   * (cinatra#181 — the publish-time signed materialization plan), passed
   * through UNVALIDATED — this is the transport layer; the host's
   * `extension-materialization-plan-core.ts` owns parse/refusal decisions.
   * `null` when the version carries no plan (the closure-less default).
   */
  materializationPlan: unknown;
}> {
  const resolvedConfig = ensureConfig(config, "resolveExtensionDistIntegrity");
  const packument = (await pacote.packument(
    input.packageName,
    pacoteOptions(resolvedConfig, { fullMetadata: true }),
  )) as {
    versions?: Record<
      string,
      { dist?: { integrity?: string; cinatraSignature?: string }; cinatraMaterializationPlan?: unknown }
    >;
    "dist-tags"?: Record<string, string>;
  };
  const versions = packument.versions ?? {};
  let resolvedVersion: string | undefined;
  if (input.packageVersion) {
    if (versions[input.packageVersion]) {
      resolvedVersion = input.packageVersion;
    } else {
      // `packageVersion` may be a dist-tag (e.g. "latest", "next") rather than an
      // exact version — resolve it through the packument's dist-tags.
      const tagged = packument["dist-tags"]?.[input.packageVersion];
      if (tagged && versions[tagged]) {
        resolvedVersion = tagged;
      } else {
        throw new Error(
          `resolveExtensionDistIntegrity: version/tag ${input.packageVersion} of ${input.packageName} not found in the registry`,
        );
      }
    }
  } else {
    const keys = Object.keys(versions);
    const semverSorted = keys.filter((v) => semver.valid(v)).sort(semver.rcompare);
    resolvedVersion =
      packument["dist-tags"]?.latest ??
      semverSorted[0] ??
      keys.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0];
  }
  const versionDoc = resolvedVersion ? versions[resolvedVersion] : undefined;
  const dist = versionDoc?.dist;
  const rawIntegrity = dist?.integrity;
  if (!rawIntegrity || !resolvedVersion) {
    throw new Error(
      `resolveExtensionDistIntegrity: no dist.integrity for ${input.packageName}` +
        (resolvedVersion ? `@${resolvedVersion}` : "") +
        " in the registry packument",
    );
  }
  // Model B: sha512 SRI is the trust root. The packument's `dist.integrity` may
  // carry multiple space-separated hashes (e.g. `sha512-… sha256-…`); REQUIRE a
  // sha512 candidate and return ONLY that as `integrity` (it never degrades to
  // sha256). The sha256, when present, is parsed out as an additive attestation.
  const sha512Sri = pickSha512Sri(rawIntegrity);
  if (!sha512Sri) {
    throw new Error(
      `resolveExtensionDistIntegrity: dist.integrity for ${input.packageName}` +
        (resolvedVersion ? `@${resolvedVersion}` : "") +
        ` carries no sha512 SRI (model B requires sha512 as the integrity root); got "${rawIntegrity}"`,
    );
  }
  const sha256 = parseSha256FromSri(rawIntegrity);
  // The marketplace publishes the Ed25519 signature in the packument's per-version
  // `dist.cinatraSignature` (non-secret; binds packageName + resolvedVersion +
  // sha512 integrity). Absent until the marketplace signing pipeline lands → null
  // (the consumer treats a null signature as "no signature", per the bootstrap
  // transition). A non-string value is normalized to null (defensive).
  const rawSignature = dist?.cinatraSignature;
  const signature = typeof rawSignature === "string" && rawSignature.trim() ? rawSignature : null;
  // The signed materialization plan travels in the packument's per-version
  // `cinatraMaterializationPlan` (next to dist.cinatraSignature). Transport
  // pass-through only: undefined/null normalize to null; ANY other value is
  // handed to the host verifier verbatim (it refuses malformed plans there —
  // normalizing a malformed plan to null HERE would silently downgrade a
  // closure package to closure-less v1 semantics).
  const materializationPlan = versionDoc?.cinatraMaterializationPlan ?? null;
  return {
    integrity: sha512Sri,
    registryUrl: resolvedConfig.registryUrl,
    ...(sha256 ? { sha256 } : {}),
    signature,
    resolvedVersion,
    materializationPlan,
  };
}

/**
 * Best-effort extraction of a sha256 hash (hex) from an SRI string that may carry
 * multiple space-separated hashes (e.g. `sha512-... sha256-...`). Returns the
 * sha256 in hex if present, else undefined. The sha512 stays authoritative.
 */
function parseSha256FromSri(sri: string): string | undefined {
  for (const part of sri.trim().split(/\s+/)) {
    const m = /^sha256-(.+)$/.exec(part);
    if (m) {
      try {
        return Buffer.from(m[1], "base64").toString("hex");
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

/**
 * Fetch the EXACT tarball bytes for a package (runtime installer).
 * When `expectedIntegrity` is supplied, pacote enforces the SRI and throws
 * `EINTEGRITY` on a mismatch BEFORE returning — i.e. integrity is verified over
 * the downloaded bytes. Returns the bytes + the resolved SRI so the
 * materializer can record/re-verify it. Download only — no lifecycle scripts run.
 */
export async function fetchExtensionTarballBytes(
  input: { packageName: string; packageVersion?: string; expectedIntegrity?: string },
  config?: VerdaccioConfig,
): Promise<{ bytes: Buffer; integrity: string }> {
  const resolvedConfig = ensureConfig(config, "fetchExtensionTarballBytes");
  const opts = pacoteOptions(
    resolvedConfig,
    input.expectedIntegrity ? { integrity: input.expectedIntegrity } : {},
  );
  const data = await pacote.tarball(
    packageSpec(input.packageName, input.packageVersion),
    opts,
  );
  const bytes = Buffer.from(data);
  const integrity =
    input.expectedIntegrity ??
    `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  return { bytes, integrity };
}

// ---------------------------------------------------------------------------
// Generic kind-agnostic README extractor
//
// The agent-shaped extractor above (`extractAgentPackage`) reads README as a
// side effect of its cinatra/oas.json read. That path only works for `kind:"agent"`
// packages. The marketplace catalog sync worker needs to surface READMEs for
// every package kind (agent / skill / connector / artifact / workflow), so the
// extractor below works against any tarball with a `package.json` and an
// (optional) `README.md` — no kind-specific payload required.
//
// Size cap is enforced at extraction (NOT at render). The contract treats a
// synced README as UNTRUSTED input: render-side sanitization owns XSS / script
// injection; this extractor owns size-bound + "is there even a README" so the
// catalog can store a bounded `readmeMarkdown` field (or null) without surprise.
// ---------------------------------------------------------------------------

/**
 * Default size cap for synced READMEs: 256 KB.
 *
 * Rationale:
 *   - The OpenAI workspace agent template README contract caps at ~2500 bytes;
 *     the in-tree extensions ship canonical 250-2500 byte READMEs.
 *   - A 256 KB ceiling leaves headroom for vendor-authored READMEs that include
 *     screenshots-as-base64, ASCII art, or longer-form prose — but stops a
 *     denial-of-service via a multi-MB README from blowing up the catalog row,
 *     the sync worker memory, and the detail-page render path.
 *
 * Override via `maxReadmeBytes` on the call. Anything that exceeds the cap
 * resolves to `{ readme: null, oversized: true, sizeBytes: <actual> }`.
 */
export const DEFAULT_README_SIZE_CAP_BYTES = 256 * 1024;

export interface ExtractedReadme {
  /**
   * The README content as a UTF-8 string, or `null` when the package ships
   * no `README.md` OR when the README exceeds `maxReadmeBytes`.
   */
  readme: string | null;
  /** Always present — size of the README on disk (0 when missing). */
  sizeBytes: number;
  /** True when a README existed but exceeded the size cap. */
  oversized: boolean;
}

/**
 * Read `README.md` from an already-extracted package directory, applying the
 * size cap. Pure local file I/O — no Verdaccio call. Use when you already
 * called `extractExtensionPackage()` and want the README as a sibling read.
 *
 * The size check uses `fs.stat` BEFORE reading bytes so an attacker-uploaded
 * 100 MB README never lands in process memory just to be discarded.
 */
export async function readReadmeFromExtractedPackage(
  tempDir: string,
  options?: { maxReadmeBytes?: number },
): Promise<ExtractedReadme> {
  const maxReadmeBytes = options?.maxReadmeBytes ?? DEFAULT_README_SIZE_CAP_BYTES;
  const readmePath = path.join(tempDir, "README.md");
  try {
    const stats = await stat(readmePath);
    const sizeBytes = stats.size;
    if (sizeBytes > maxReadmeBytes) {
      return { readme: null, sizeBytes, oversized: true };
    }
    const readme = await readFile(readmePath, "utf8");
    return { readme, sizeBytes, oversized: false };
  } catch (error: unknown) {
    // ENOENT is the expected "no README in this package" case.
    const code = (error as { code?: string } | undefined)?.code;
    if (code === "ENOENT") {
      return { readme: null, sizeBytes: 0, oversized: false };
    }
    throw error;
  }
}

/**
 * Convenience: extract a package + read its README + clean up the temp dir.
 *
 * Use when the only thing you want is the README (the sync worker calls this
 * per package on each periodic sweep). The caller does NOT receive the temp
 * dir — it's removed before return regardless of success.
 */
export async function getPackageReadme(
  input: { packageName: string; packageVersion?: string },
  config?: VerdaccioConfig,
  options?: { maxReadmeBytes?: number },
): Promise<ExtractedReadme & { packageName: string; packageVersion: string }> {
  const resolvedConfig = ensureConfig(config, "getPackageReadme");
  const extracted = await extractExtensionPackage(input, resolvedConfig);
  try {
    const result = await readReadmeFromExtractedPackage(extracted.tempDir, options);
    return {
      ...result,
      packageName: extracted.packageName,
      packageVersion: extracted.packageVersion,
    };
  } finally {
    await cleanupExtractedPackage(extracted.tempDir);
  }
}

export async function getAgentPackage(
  input: {
    packageName: string;
    packageVersion?: string;
  },
  config?: VerdaccioConfig,
): Promise<AgentPackageDetail> {
  const resolvedConfig = ensureConfig(config, "getAgentPackage");
  const packument = (await pacote.packument(
    input.packageName,
    pacoteOptions(resolvedConfig, { fullMetadata: true }),
  )) as RegistryPackument;
  const extracted = await extractAgentPackage(input, resolvedConfig);

  try {
    const availableVersions = Object.entries(packument.versions ?? {})
      .map(([version, manifest]) => ({
        version,
        deprecated: Boolean(manifest?.deprecated),
      }))
      .sort((left, right) =>
        right.version.localeCompare(left.version, undefined, { numeric: true }),
      );

    const deprecated = Boolean(
      packument.versions?.[extracted.packageVersion]?.deprecated,
    );

    // The publish time is the registry's own record of the version (a published
    // tarball ships no root agent.json to carry one).
    const publishedAt = packument.time?.[extracted.packageVersion] ?? "";

    return {
      ...toSummary(resolvedConfig, input.packageName, extracted.manifest, extracted.payload, deprecated, publishedAt),
      manifest: extracted.manifest,
      payload: extracted.payload,
      readme: extracted.readme,
      distTags: packument["dist-tags"] ?? {},
      availableVersions,
    };
  } finally {
    await cleanupExtractedAgentPackage(extracted.tempDir);
  }
}

/**
 * Kind-agnostic extension-kind resolver.
 *
 * `getAgentPackage()` extracts an agent-shaped result (its summary fields are
 * derived from an agent payload) and is wrong for skill/connector/artifact
 * packages. Install dispatch must therefore NOT derive kind from a
 * `getAgentPackage(...).catch(()=>null)` failure (that silently falls back to
 * "agent"). This reads the published package.json `cinatra.kind` straight from
 * the packument — authoritative for every kind, no tarball extraction.
 */
/**
 * Kind-agnostic packument summary.
 *
 * Returns kind + the resolved version's manifest in a single packument
 * read. Used by the extension lifecycle dispatcher to apply visibility
 * checks WITHOUT extracting the tarball (which yields an agent-shaped result
 * unsuitable for non-agent kinds).
 */
/**
 * Per-packument registry timeout RECOMMENDED for a page render (cinatra#2539).
 *
 * `npm-registry-fetch` defaults to a 5-minute timeout. That belongs to an
 * install, not to a page render that issues one packument per package in the
 * registry: a single hung socket then owns the render for five minutes. A
 * catalog packument is a small metadata document on a registry the instance is
 * already configured against, so a few seconds is generous; exceeding it means
 * the registry is unhealthy and the row is better rendered unhydrated.
 *
 * NOT a default of `listExtensionPackages` — bounding is OPT-IN, because the
 * bound is lossy and only a caller knows whether a partial answer is better
 * than a slow one. A page render says yes; a search tool that must not silently
 * drop a matching package says no.
 */
export const CATALOG_PACKUMENT_TIMEOUT_MS = 8_000;

/**
 * Whole-call wall-clock budget RECOMMENDED for a page render (cinatra#2539).
 * The per-request timeout alone does not bound the total, because the
 * underlying agent caps concurrent sockets and the remaining requests queue
 * behind it. This is the number that keeps a catalog render bounded no matter
 * how many packages the registry holds. Opt-in, for the reason above.
 */
export const CATALOG_HYDRATION_BUDGET_MS = 12_000;

/**
 * Chunk sizing for the demand-bounded packument fan-out (cinatra#2539).
 *
 * `listExtensionPackages` hydrates the sorted candidate list in chunks and
 * stops as soon as `offset + limit` VISIBLE packages exist — the answer can
 * never contain more than that, so hydrating further is pure waste. These two
 * numbers only shape the ROUND TRIPS, never the answer:
 *
 *   - MIN: the floor on the first chunk, so a tiny `limit` still issues a
 *     usefully parallel first batch instead of a near-serial trickle.
 *   - MAX: the ceiling once chunks double, so the pathological case (a long
 *     alphabetical prefix of packages this viewer cannot see) converges in a
 *     handful of round trips rather than one giant burst that would re-create
 *     the unbounded fan-out this replaced.
 */
const CATALOG_HYDRATION_MIN_CHUNK = 16;
const CATALOG_HYDRATION_MAX_CHUNK = 128;

/** Raised when a catalog read is cut short by its caller-supplied budget. */
export class RegistryCatalogBudgetExceededError extends Error {
  constructor(budgetMs: number) {
    super(`registry catalog read exceeded its ${budgetMs}ms budget`);
    this.name = "RegistryCatalogBudgetExceededError";
  }
}

/**
 * `Promise.allSettled` with a shared wall-clock budget (cinatra#2539).
 *
 * Every promise is settled-or-abandoned; an abandoned one is reported as
 * `rejected` with a budget reason. Each input promise is given its own handler
 * BEFORE the race, so a rejection that lands after the budget expired is
 * already handled and can never surface as an unhandled rejection.
 *
 * `budgetMs === null` means NO budget (plain `allSettled`). A NUMBER always
 * means a real deadline — including `0`, which is an ALREADY-EXHAUSTED budget
 * and abandons everything on the next turn. Those two must not share a
 * representation: a budgeted call whose earlier phase consumed the whole
 * allowance would otherwise silently become unlimited, which is the exact
 * failure mode the budget exists to prevent.
 *
 * The returned array is a SNAPSHOT taken at the moment the budget expired: an
 * abandoned promise settling later cannot mutate what the caller was handed.
 * Cancelling the abandoned work is the caller's job (see the abort controller
 * in `listExtensionPackages`) — this helper only stops waiting.
 */
export async function settleWithinBudget<T>(
  promises: Promise<T>[],
  budgetMs: number | null,
): Promise<PromiseSettledResult<T>[]> {
  const settled: PromiseSettledResult<T>[] = promises.map(() => ({
    status: "rejected",
    reason: new RegistryCatalogBudgetExceededError(budgetMs ?? 0),
  }));
  const tracked = promises.map((promise, index) =>
    promise.then(
      (value) => {
        settled[index] = { status: "fulfilled", value };
      },
      (reason: unknown) => {
        settled[index] = { status: "rejected", reason };
      },
    ),
  );
  if (budgetMs === null) {
    await Promise.all(tracked);
    return settled.slice();
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, Math.max(0, budgetMs));
    // Never hold the process open just to observe the deadline.
    (timer as unknown as { unref?: () => void }).unref?.();
  });
  try {
    await Promise.race([Promise.all(tracked), deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  // Copy: a late settlement must not rewrite the answer already returned.
  return settled.slice();
}

export interface PublishedExtensionSummary {
  kind: "agent" | "skill" | "connector" | "artifact" | "workflow" | null;
  resolvedVersion: string | null;
  manifest: Record<string, unknown> | null;
}

type PublishedExtensionSummaryInput = {
    packageName: string;
    packageVersion?: string;
    /**
     * Per-request registry timeout in ms (cinatra#2539). `npm-registry-fetch`
     * defaults to FIVE MINUTES, which is a sane ceiling for an interactive
     * `npm install` and a catastrophic one for a page render that fans this
     * call out over a whole catalog. A caller rendering a page passes a short
     * bound; omitting it keeps the npm default for install/publish paths.
     */
    fetchTimeoutMs?: number;
    /**
     * Cancellation for the underlying registry request (cinatra#2539). A caller
     * that stops WAITING for this read must also be able to stop the read, or
     * the abandoned sockets pile up across renders.
     */
    signal?: AbortSignal;
};

export async function getPublishedExtensionSummary(
  input: PublishedExtensionSummaryInput,
  config?: VerdaccioConfig,
): Promise<PublishedExtensionSummary> {
  const resolvedConfig = ensureConfig(config, "getPublishedExtensionSummary");
  return publishedExtensionSummaryWith(input, resolvedConfig, admissionLookupFor(resolvedConfig.registryUrl));
}

/** The body of `getPublishedExtensionSummary`, with the admission lookup of the
 *  caller: a listing passes one lookup for all of its packages (cinatra#6400). */
async function publishedExtensionSummaryWith(
  input: PublishedExtensionSummaryInput,
  resolvedConfig: VerdaccioConfig,
  lookup: AdmissionLookup,
): Promise<PublishedExtensionSummary> {
  const packument = (await pacote.packument(
    input.packageName,
    pacoteOptions(resolvedConfig, {
      fullMetadata: true,
      ...(input.fetchTimeoutMs === undefined ? {} : { timeout: input.fetchTimeoutMs }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    }),
  )) as RegistryPackument;
  const versions = packument.versions ?? {};
  let resolvedVersion: string | undefined;
  if (input.packageVersion) {
    if (!versions[input.packageVersion]) {
      throw new Error(
        `getPublishedExtensionSummary: version ${input.packageVersion} of ${input.packageName} not found in the registry`,
      );
    }
    resolvedVersion = input.packageVersion;
  } else {
    // cinatra#6332 — `latest` when it is admitted, else the highest admitted.
    resolvedVersion = await admittedDefaultVersion(input.packageName, packument, resolvedConfig, lookup);
  }
  const manifest = resolvedVersion ? (versions[resolvedVersion] as Record<string, unknown> | undefined) : undefined;
  // Workflow kind is included in detection.
  const kindRaw = (manifest as { cinatra?: { kind?: unknown } } | undefined)?.cinatra?.kind;
  const kind =
    kindRaw === "agent" ||
    kindRaw === "skill" ||
    kindRaw === "connector" ||
    kindRaw === "artifact" ||
    kindRaw === "workflow"
      ? kindRaw
      : null;
  return {
    kind,
    resolvedVersion: resolvedVersion ?? null,
    manifest: manifest ?? null,
  };
}

/**
 * Resolve the highest version satisfying a semver RANGE from the packument
 * (#180 dev-path dependency resolution — live-verify finding):
 * `resolveExtensionDistIntegrity` / pacote resolve exact versions and
 * dist-tags but NOT ranges against Verdaccio. Prereleases are excluded
 * unless the range itself carries one.
 */
export async function resolveMaxSatisfyingVersion(
  input: { packageName: string; range: string },
  config?: VerdaccioConfig,
): Promise<string | null> {
  const resolvedConfig = ensureConfig(config, "resolveMaxSatisfyingVersion");
  const packument = (await pacote.packument(
    input.packageName,
    pacoteOptions(resolvedConfig, { fullMetadata: false }),
  )) as RegistryPackument;
  // cinatra#6332 — only admitted versions: a range never lands on an unapproved proposal.
  const versions = await admittedVersionsOf(input.packageName, packument, resolvedConfig);
  return semver.maxSatisfying(versions, input.range, { includePrerelease: false });
}

export async function getPublishedExtensionKind(
  input: { packageName: string; packageVersion?: string },
  config?: VerdaccioConfig,
): Promise<"agent" | "skill" | "connector" | "artifact" | "workflow" | null> {
  const resolvedConfig = ensureConfig(config, "getPublishedExtensionKind");
  const packument = (await pacote.packument(
    input.packageName,
    pacoteOptions(resolvedConfig, { fullMetadata: true }),
  )) as RegistryPackument;
  const versions = packument.versions ?? {};
  let resolvedVersion: string | undefined;
  if (input.packageVersion) {
    // An explicit-but-absent version is a hard error,
    // never "borrow another version's kind".
    if (!versions[input.packageVersion]) {
      throw new Error(
        `getPublishedExtensionKind: version ${input.packageVersion} of ${input.packageName} not found in the registry`,
      );
    }
    resolvedVersion = input.packageVersion;
  } else {
    const keys = Object.keys(versions);
    // True semver ordering (rcompare) over valid
    // versions — `2.0.0` must beat `2.0.0-alpha.1`, which numeric
    // localeCompare gets wrong. Non-semver keys fall back to numeric order.
    const semverSorted = keys
      .filter((v) => semver.valid(v))
      .sort(semver.rcompare);
    resolvedVersion =
      packument["dist-tags"]?.latest ??
      semverSorted[0] ??
      keys.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0];
  }
  const manifest = resolvedVersion ? versions[resolvedVersion] : undefined;
  const kindRaw = (manifest as { cinatra?: { kind?: unknown } } | undefined)
    ?.cinatra?.kind;
  return kindRaw === "agent" ||
    kindRaw === "skill" ||
    kindRaw === "connector" ||
    kindRaw === "artifact" ||
    kindRaw === "workflow"
    ? kindRaw
    : null;
}

/**
 * Kind-agnostic + multi-scope catalog lister.
 *
 * `listAgentPackages` is kept for backward compatibility below. It filters
 * only `resolvedConfig.packageScope` and calls `getAgentPackage` per result,
 * which extracts the tarball and throws for non-agent kinds, silently dropping
 * skill/connector/artifact packages.
 *
 * This sibling:
 *   - Accepts an OPTIONAL `allowedScopes` allowlist. When omitted (the
 *     default), NO scope pre-prune happens — every package in the
 *     registry is considered, and visibility is decided via the
 *     `viewerScope` filter applied INSIDE this function (so the `limit`
 *     slice runs AFTER filtering). The prior `[resolvedConfig.packageScope,
 *     "@anthropics"]` default silently dropped every public vendor's
 *     packages from cross-vendor browsing — operator-explicit allowlists
 *     can still be passed when admin tooling genuinely needs one.
 *   - Uses `getPublishedExtensionSummary` (kind-agnostic packument read)
 *     to build per-package metadata WITHOUT extracting the tarball, so
 *     skill/connector/artifact packages survive.
 *
 * The result shape mirrors AgentPackageSummary for caller compatibility
 * but the `kind` field is now authoritative (never null for packages
 * that declared cinatra.kind).
 */
export async function listExtensionPackages(
  options: {
    query?: string;
    limit?: number;
    offset?: number;
    allowedScopes?: string[];
    /**
     * The viewer's npm scope, used by the visibility filter for `private`
     * packages. When set, packages whose `cinatra.origin.visibility ===
     * "private"` are kept ONLY when their scope matches `viewerScope`.
     * When unset, private packages are dropped entirely (the caller has
     * no identity to match against). Public + locked_public packages are
     * always kept regardless of viewerScope; legacy packages with null
     * origin are grandfathered as public.
     *
     * Visibility filtering is done INSIDE the function so `limit` slices
     * AFTER visible packages have been identified — without this, a
     * caller asking for `limit: 20` could see zero visible rows when the
     * first 20 sorted entries are all foreign-private.
     */
    viewerScope?: string;
    /**
     * Per-packument registry timeout in ms (cinatra#2539). OMITTED by default,
     * which keeps the npm 5-minute default — pass
     * {@link CATALOG_PACKUMENT_TIMEOUT_MS} from a page render, where one
     * unresponsive packument must not own the response for minutes.
     */
    fetchTimeoutMs?: number;
    /**
     * Overall wall-clock budget in ms covering BOTH the registry enumeration
     * and the packument fan-out (cinatra#2539). `0`/omitted = no budget, which
     * is the historical behaviour: this call answers completely or throws.
     *
     * With a budget, whatever has resolved when it expires is returned and the
     * rest degrade to "not hydrated" — exactly like the per-package failures
     * this function has always tolerated — and every still-open request is
     * ABORTED. Lossy by construction, so it is opt-in: a page render wants a
     * bounded partial answer; a search tool that must not silently drop a
     * matching package does not. Pass {@link CATALOG_HYDRATION_BUDGET_MS} for
     * the page-render case.
     */
    hydrationBudgetMs?: number;
  } = {},
  config?: VerdaccioConfig,
): Promise<AgentPackageSummary[]> {
  const resolvedConfig = ensureConfig(config, "listExtensionPackages");

  // ONE deadline covering the WHOLE call (cinatra#2539) — the enumeration below
  // included. Bounding only the packument fan-out would leave a blackholed
  // `/-/all` able to hold the caller open forever, which is the same defect in a
  // different request. The controller is what actually CANCELS: when the
  // deadline fires, every open registry request is aborted rather than left to
  // finish into a result nobody is waiting for.
  const budgetMs = options.hydrationBudgetMs ?? 0;
  const budgetStartedAt = Date.now();
  const abort = new AbortController();
  let budgetTimer: ReturnType<typeof setTimeout> | undefined;
  if (budgetMs > 0) {
    budgetTimer = setTimeout(
      () => abort.abort(new RegistryCatalogBudgetExceededError(budgetMs)),
      budgetMs,
    );
    (budgetTimer as unknown as { unref?: () => void }).unref?.();
  }
  try {
    return await listExtensionPackagesWithin(
      options,
      resolvedConfig,
      abort.signal,
      // `null` = this call has no budget. A NUMBER = the allowance still left,
      // which may legitimately be 0 once `/-/all` has consumed it all.
      budgetMs > 0 ? () => budgetMs - (Date.now() - budgetStartedAt) : () => null,
    );
  } finally {
    if (budgetTimer) clearTimeout(budgetTimer);
    // Cancel anything still in flight now that the answer has been produced.
    abort.abort();
  }
}

async function listExtensionPackagesWithin(
  options: Parameters<typeof listExtensionPackages>[0] & object,
  resolvedConfig: VerdaccioConfig,
  signal: AbortSignal,
  remainingBudgetMs: () => number | null,
): Promise<AgentPackageSummary[]> {
  const allPackages = await registryJson<Record<string, unknown>>(
    resolvedConfig,
    "/-/all",
    { signal },
  );

  // Scope filter: `allowedScopes: undefined` (or omitted) means NO scope
  // pre-prune — return every package the registry exposes, and let the
  // caller's visibility post-filter on `origin.visibility` decide what to
  // show. The prior default `[resolvedConfig.packageScope, "@anthropics"]`
  // silently dropped every public vendor's published packages from
  // cross-vendor browsing. Callers who genuinely want a fixed allowlist
  // (e.g. admin tooling) can still pass an explicit array.
  let packageNames = Object.keys(allPackages).filter((key) => !key.startsWith("_"));
  if (options.allowedScopes && options.allowedScopes.length > 0) {
    const allowedPrefixes = options.allowedScopes.map((s) => `${s}/`);
    packageNames = packageNames.filter((key) => allowedPrefixes.some((p) => key.startsWith(p)));
  }

  const query = options.query?.trim().toLowerCase();
  if (query) {
    packageNames = packageNames.filter((name) => name.toLowerCase().includes(query));
  }

  packageNames.sort();
  const offset = options.offset ?? 0;
  const limit = options.limit ?? 20;
  // NOTE: offset/limit are applied AFTER the visibility filter below, so a
  // caller asking for `limit: 20` always sees up to 20 visible rows even
  // when the first N alphabetical packages are all foreign-private.

  // DEMAND-BOUNDED packument fan-out (cinatra#2539 residual).
  //
  // This function reads ONE FULL packument per candidate package, and the
  // `limit` slice happens AFTER the visibility filter — so a naive fan-out over
  // every candidate makes the network work O(registry size) no matter how few
  // rows the caller asked for. Measured on a 200-package registry, a
  // `limit: 20` search read 200 packuments / 1.58 MiB to return 20 rows.
  //
  // A wall-clock budget bounds that for a PAGE RENDER, but it is lossy — which
  // is exactly why `extensions_search` (which must never silently drop a
  // matching package) could not opt into it, and stayed unbounded.
  //
  // The bound here is NOT lossy. The answer is `visible.slice(offset, offset +
  // limit)` over the SORTED candidate list, so only the first `offset + limit`
  // VISIBLE packages can ever appear in it. Hydrating in sorted chunks and
  // stopping as soon as that many visible packages exist yields the byte-
  // identical result for strictly less work: same order, same rows, same
  // drop-on-failure behaviour. Reads become O(offset + limit) in the ordinary
  // case instead of O(registry size).
  //
  // The worst case — a long alphabetical prefix of packages the viewer may not
  // see — still walks far into the catalog. That is inherent: visibility lives
  // inside the packument, so a package cannot be ruled out without reading it.
  // Chunks grow geometrically so that case costs a handful of extra round
  // trips, not a serialized per-package walk.
  const fetchTimeoutMs = options.fetchTimeoutMs;
  // cinatra#6400 — the host's rule is asked once for the whole listing.
  const admission = admissionLookupFor(resolvedConfig.registryUrl);
  const need = offset + limit;
  const visible: AgentPackageSummary[] = [];
  let cursor = 0;
  let attempted = 0;
  let unhydrated = 0;
  let chunkSize = Math.max(need, CATALOG_HYDRATION_MIN_CHUNK);

  while (cursor < packageNames.length && visible.length < need) {
    const batch = packageNames.slice(cursor, cursor + chunkSize);
    cursor += batch.length;
    const results = await settleWithinBudget(
      batch.map((packageName) =>
        publishedExtensionSummaryWith(
          { packageName, ...(fetchTimeoutMs === undefined ? {} : { fetchTimeoutMs }), signal },
          resolvedConfig,
          admission,
        ).then((summary) => ({ packageName, summary })),
      ),
      remainingBudgetMs(),
    );
    attempted += batch.length;
    for (const result of results) {
      if (result.status !== "fulfilled") {
        unhydrated += 1;
        continue;
      }
      // cinatra#6332 — a package with no admitted version is not listed.
      if (result.value.summary.resolvedVersion === null) continue;
      const summary = toPackageSummary(
        result.value.packageName,
        result.value.summary,
        resolvedConfig,
      );
      if (isPackageVisible(summary, options.viewerScope)) visible.push(summary);
    }
    // Stop when the budget this call was given is spent, or when the shared
    // abort has fired: further chunks would only produce budget-rejected reads.
    const budgetLeft = remainingBudgetMs();
    if (budgetLeft !== null && budgetLeft <= 0) break;
    if (signal.aborted) break;
    // The ceiling is never below the caller's own demand: a deliberate
    // full-sweep caller (marketplace-sync asks for 10_000) must not fall from
    // one wide batch to a 128-at-a-time crawl after its first chunk.
    chunkSize = Math.min(chunkSize * 2, Math.max(CATALOG_HYDRATION_MAX_CHUNK, need));
  }

  if (unhydrated > 0) {
    console.warn(
      `[registries] extension catalog: ${unhydrated}/${attempted} packages were not ` +
        "hydrated within the registry budget — their rows render from their local descriptors.",
    );
  }
  return visible.slice(offset, offset + limit);
}

/**
 * Build the caller-facing summary from one packument read. Extracted from the
 * fan-out so the incremental hydration loop maps a chunk's results the same way
 * the single-shot fan-out did.
 */
function toPackageSummary(
  packageName: string,
  summary: PublishedExtensionSummary,
  resolvedConfig: VerdaccioConfig,
): AgentPackageSummary {
  const manifest = summary.manifest ?? {};
  const payload = ((manifest as { cinatra?: Record<string, unknown> }).cinatra ?? {}) as Record<string, unknown>;
  const m = manifest as Record<string, unknown>;
  // All extension kinds declare their card metadata inside `cinatra`. npm's
  // optional title/author fields are legacy fallbacks, not the vendor identity.
  const displayText = (value: unknown): string | null =>
    typeof value === "string" && value.trim() ? value.trim() : null;
  const vendor = payload.vendor;
  const vendorName = vendor && typeof vendor === "object"
    ? displayText((vendor as { name?: unknown }).name)
    : null;
  const authorRaw = m.author;
  const authorString: string | null =
    typeof authorRaw === "string"
      ? authorRaw
      : authorRaw && typeof authorRaw === "object" && "name" in (authorRaw as object)
        ? String((authorRaw as { name?: unknown }).name)
        : null;
  return {
    packageName,
    packageVersion: summary.resolvedVersion ?? "",
    title: displayText(payload.displayName) ?? displayText(m.title) ?? packageName,
    description: (m.description as string | undefined) ?? null,
    changelog: null,
    riskLevel: "low",
    hasApprovalGates: false,
    toolAccess: [],
    executionMode: "agentic",
    ownerOrgId: null,
    publishedAt: "",
    registryUrl: resolvedConfig.registryUrl,
    registryUiUrl: resolvedConfig.uiUrl ?? resolvedConfig.registryUrl,
    deprecated: false,
    author: authorString ? authorString.slice(0, 120) : null,
    vendorName,
    kind: summary.kind,
    sdkAbiRange: displayText(payload.sdkAbiRange),
    origin: extractOriginFromCinatraPayload(payload, packageName),
  };
}

/**
 * Visibility predicate matching the marketplace's vendor visibility state
 * machine: `null` (legacy) → grandfather public; `public` / `locked_public`
 * → visible to everyone; `private` → visible only when the registry's name of
 * the package and its declared scope are both of `viewerScope`, so a private
 * package that shows no owner is visible to nobody. Centralised so
 * listExtensionPackages, listAgentPackages, and any future read paths apply
 * identical semantics.
 *
 * Exported so unit tests can pin the contract without spinning up a real
 * Verdaccio.
 *
 * NOTE on the current "always-null-origin" state: cinatra's publish path
 * does NOT yet write `cinatra.origin` into the tarball manifest (origin
 * lives in cinatra-side DB rows post-publish). So this predicate today
 * essentially returns "visible" for every package via the legacy
 * grandfather clause. The cross-vendor read leak it can't yet prevent is
 * held back by Verdaccio's read ACL (`access: $authenticated`) and the
 * marketplace catalog's separate per-vendor visibility model. Once
 * publish-time origin injection lands, this
 * predicate becomes the real cinatra-side defense-in-depth gate.
 */
export function isPackageVisible(
  summary: AgentPackageSummary,
  viewerScope: string | undefined,
): boolean {
  if (summary.origin === null) return true;
  if (
    summary.origin.visibility === "public" ||
    summary.origin.visibility === "locked_public"
  ) {
    return true;
  }
  if (summary.origin.visibility === "private") {
    // The name decides whose package it is; the declared scope is the publisher's own word and only narrows it.
    return (
      viewerScope !== undefined &&
      summary.origin.scope === viewerScope &&
      vendorScopeOfPackage(summary.packageName) === viewerScope
    );
  }
  return false;
}

export async function listAgentPackages(
  options: {
    query?: string;
    limit?: number;
    offset?: number;
    /** See listExtensionPackages.viewerScope for semantics. */
    viewerScope?: string;
  } = {},
  config?: VerdaccioConfig,
): Promise<AgentPackageSummary[]> {
  const resolvedConfig = ensureConfig(config, "listAgentPackages");

  // Verdaccio v6's /-/v1/search does not support scope-based filtering.
  // Use /-/all which returns every package in the registry, then filter by scope.
  const allPackages = await registryJson<Record<string, unknown>>(
    resolvedConfig,
    "/-/all",
  );
  const scopePrefix = `${resolvedConfig.packageScope}/`;
  let packageNames = Object.keys(allPackages).filter(
    (key) => !key.startsWith("_") && key.startsWith(scopePrefix),
  );

  const query = options.query?.trim().toLowerCase();
  if (query) {
    packageNames = packageNames.filter((name) => name.toLowerCase().includes(query));
  }

  // Sort alphabetically. Pagination is applied AFTER the visibility filter
  // below so the caller gets up to `limit` actually-visible rows.
  packageNames.sort();
  const offset = options.offset ?? 0;
  const limit = options.limit ?? 20;

  // cinatra#6332 — each package at its admitted default version; a package
  // with none is not listed.
  // cinatra#6400 — the host's rule is asked once for the whole listing.
  const admission = admissionLookupFor(resolvedConfig.registryUrl);
  const results = await Promise.allSettled(
    packageNames.map(async (packageName) => {
      const { resolvedVersion } = await publishedExtensionSummaryWith({ packageName }, resolvedConfig, admission);
      if (!resolvedVersion) throw new Error(`${packageName} has no listed version`);
      return getAgentPackage({ packageName, packageVersion: resolvedVersion }, resolvedConfig);
    }),
  );
  const items = results.flatMap((result) =>
    result.status === "fulfilled" ? [result.value] : [],
  );
  const summaries = items.map(
    ({
      manifest: _manifest,
      payload: _payload,
      readme: _readme,
      distTags: _distTags,
      availableVersions: _versions,
      ...summary
    }) => summary,
  );
  // Callers MUST pass an explicit `viewerScope` resolved via the canonical
  // helper (`getEffectiveViewerScope`) when private-visibility access is
  // required. The historical fallback to `resolvedConfig.packageScope` was
  // spoofable: the config's packageScope is derived from the freely-editable
  // `instanceNamespace`, so a not-yet-approved consumer could see private
  // packages of any scope they renamed themselves to. No fallback now — an
  // undefined viewerScope means public-only view, matching the helper's
  // semantics for unprivileged callers.
  const visible = summaries.filter((s) =>
    isPackageVisible(s, options.viewerScope),
  );
  return visible.slice(offset, offset + limit);
}

// Re-export helpers that may be useful to callers building custom
// registry-level interactions while keeping the write-side functions
// in packages/agents. Kept for completeness.
export { encodePackageName, redactToken };

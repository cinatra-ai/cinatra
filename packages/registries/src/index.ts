// Public barrel for @cinatra-ai/registries.
// Uses explicit named re-exports per AGENTS.md (never star-re-exports).
// Intentionally no Next.js server-guard — the package must load in plain
// Node contexts (CLI, vitest, scripts).

export { resolveDependencyTree } from "./dep-resolver/resolver";

// Vendor-scope helpers for the install-time dependency-confusion gate:
// the allowlist is keyed on the ROOT package's own vendor scope + the
// first-party base scope, never on the installing instance's namespace.
export {
  FIRST_PARTY_PACKAGE_SCOPE,
  vendorScopeOfPackage,
  dependencyScopePrefixesFor,
  // Canonical `@vendor/name` → {vendor, name} splitter (first `/` only; never
  // splits the scope on `-`). The single source of truth for vendor/name
  // decomposition across the agent-create + on-disk writers (cinatra#537).
  parsePackageId,
  // Shared filesystem-safe single-segment guard for every `<vendor>/<name>`
  // disk-join site (cinatra#537 hardening — rejects `..`, separators, control
  // chars, leading-`~`, drive-like).
  isSafePathSegment,
  assertSafePathSegment,
  // Own, a third party's, or made by people: asked before an extension is changed.
  extensionOwnership,
  THIRD_PARTY_EXTENSION_UNCHANGED,
} from "./scope";
export type { ExtensionOwnership, PackageId } from "./scope";

// The platform's vendor BYLINE resolver — "who makes this package", as every
// surface that prints a vendor prints it (cinatra#948 reopen; rehomed here by
// cinatra#3047 so the agents package's Skills-step pill can print the same
// byline without closing a dependency cycle). `@cinatra-ai/extensions` keeps
// its own module path, which re-exports this one.
export { resolveInstalledVendorName, declaredVendorNameForScope } from "./scope";
export type { DeclaredVendorEntry } from "./scope";

export {
  PluginDependencyCycleError,
  PluginDependencyConflictError,
  PluginDependencyResolutionError,
  PluginDependencyLimitError,
  PluginDependencyScopeError,
} from "./dep-resolver/errors";

export { installResolvedTree } from "./install/install-tree";

// installPackageWithDependencies (the prefer-newer full-tree convenience
// wrapper) was DELETED with the cinatra#1039 Phase-2 reroute: install-time
// dependency resolution lives in the unified dependency planner
// (src/lib/extension-dependency-plan.ts) on every path.

export {
  readLockfile,
  writeLockfile,
  lockfileFromTree,
  stableStringifyLockfile,
  LOCKFILE_VERSION,
  lockfileShapeSchema,
} from "./lockfile/lockfile";

export { comparePluginVersions, satisfiesVersionRange, isExactVersion, isValidVersionRange, maxSatisfyingVersion } from "./version-compare";
export type { VersionComparisonResult } from "./version-compare";

// NOTE: the cached "update read model" (#1041) is DELIBERATELY NOT re-exported
// from this top-level barrel. Adding it here pulls its module into the graph of
// every route that reaches the registries barrel (/api/a2a, /api/mcp,
// /api/llm-bridge, /chat), tripping the route-graph ratchet (a locked route's
// first-party module ceiling may only ever shrink). Consumers import it via the
// deep path `@cinatra-ai/registries/src/update-read-model` — the same
// barrel-avoidance pattern the marketplace card model uses for version-compare.

export {
  listAgentPackages,
  getAgentPackage,
  getPublishedExtensionKind,
  extractAgentPackage,
  readAgentPayloadFromExtractedPackage,
  cleanupExtractedAgentPackage,
  // Fail-fast DI guard helper. Re-exported so packages/agents
  // can use the same helper without duplicating the body.
  ensureConfig,
} from "./verdaccio/client";
export type { ExtractedAgentPackage } from "./verdaccio/client";

// Kind-agnostic extractor for skill/connector/artifact installs.
export {
  extractExtensionPackage,
  cleanupExtractedPackage,
  // Generic kind-agnostic README extractor.
  readReadmeFromExtractedPackage,
  getPackageReadme,
  DEFAULT_README_SIZE_CAP_BYTES,
} from "./verdaccio/client";
export type { ExtractedReadme } from "./verdaccio/client";
export type { ExtractedExtensionPackage } from "./verdaccio/client";

// Exact tarball-bytes fetch for the runtime installer's
// SRI-verified package-store materializer.
export { fetchExtensionTarballBytes } from "./verdaccio/client";

// Resolve the published tarball's sha512 dist
// integrity (+ optional additive sha256 attestation) for the install pipeline.
export { resolveExtensionDistIntegrity } from "./verdaccio/client";

// Range resolution for the dev-path dependency planner (#180).
export { resolveMaxSatisfyingVersion } from "./verdaccio/client";

// Kind-agnostic packument summary for lifecycle dispatch.
export { getPublishedExtensionSummary } from "./verdaccio/client";
// cinatra#6332 — the host's admission of the versions a listing shows and a resolution takes.
export { setRegistryVersionAdmission } from "./verdaccio/client";
export type { RegistryVersionAdmission } from "./verdaccio/client";
export type { PublishedExtensionSummary } from "./verdaccio/client";

// cinatra#6400 — the one comparison of a recorded integrity with a registry's
// listed integrity, shared by the listing rule and the install pipeline.
export { pickSha512Sri, sha512SriMatchesRecord } from "./verdaccio/registry-auth";

// Kind-agnostic + multi-scope catalog lister so vendored bundles
// surface via extensions_search.
export { listExtensionPackages } from "./verdaccio/client";

// cinatra#2539 — the OPT-IN bounds a PAGE RENDER passes to
// `listExtensionPackages`, plus the error a cut-short read reports. Not
// defaults: bounding the catalog read is lossy, so only a caller that prefers a
// bounded partial answer to a slow complete one opts in.
export {
  CATALOG_PACKUMENT_TIMEOUT_MS,
  CATALOG_HYDRATION_BUDGET_MS,
  RegistryCatalogBudgetExceededError,
} from "./verdaccio/client";

// Registry-scoped '//<host>/:_authToken' credential entry for pacote /
// npm-registry-fetch option objects. The ONLY auth shape that fetch layer
// honors — a flat `token` option is silently ignored (#179). Re-exported so
// packages/agents' pacote call sites use the same canonical derivation.
export { registryScopedAuthOptions } from "./verdaccio/registry-auth";

// Token-redacting facade over pacote. Re-exported for the SAME reason as
// registryScopedAuthOptions above: packages/agents' pacote call sites must use
// one canonical construct, not their own copy. Since pacote 22 /
// npm-registry-fetch 20 a registry response body's `message` is folded into
// the thrown `Error.message`, so an echoing registry or proxy would otherwise
// surface the bearer token there (cinatra#2163).
export { createRedactingPacote, redactTokenInError } from "./verdaccio/registry-auth";

export {
  loadVerdaccioConfig,
  requireVerdaccioConfig,
  requireVerdaccioToken,
  // Async loader + typed errors.
  loadVerdaccioConfigAsync,
  InstanceNamespaceNotConfiguredError,
  RegistrySettingsUnusableError,
  VerdaccioUnexpectedResponseError,
} from "./verdaccio/config";

// npm user provisioning helper + typed errors.
export {
  createNpmUser,
  VerdaccioUserAlreadyRegisteredError,
  VerdaccioRegistrationDisabledError,
  // cinatra#2500 — the 401 "namespace exists under other credentials" class.
  VerdaccioUserCredentialConflictError,
} from "./verdaccio/user-provisioning";
export type { CreateNpmUserOptions } from "./verdaccio/user-provisioning";

export type {
  PluginType,
  PluginTypeConfig,
  ResolvedNode,
  DependencyTree,
  Packument,
  PackumentVersionEntry,
  FetchPackument,
  InstallSideEffect,
  VerdaccioConfig,
  LockfileShape,
  AgentPackageOrigin,
  AgentPackageSummary,
  AgentPackageDetail,
  // Instance identity snapshot type.
  InstanceIdentitySnapshot,
} from "./types";

import "server-only";

import type {
  KnownCapabilityId,
  ResolvedCapabilityProvider,
} from "@cinatra-ai/sdk-extensions";
// cinatra#5115: the activated `cinatra.llmProvider` declaration of a package
// lives exactly as long as the package's capability providers (cleared below).
import { clearActivatedLlmProviderDeclarationForPackage } from "@cinatra-ai/agents/llm-provider-policy";

// Generic, host-owned capability-provider registry.
//
// A connector advertises what it can DO behind a CAPABILITY facade (e.g. the
// `email-send` capability is served by `resend` OR `gmail`) instead of dependents
// importing a concrete sibling package. At `register(ctx)` an extension calls
// `ctx.capabilities.registerProvider(capability, { packageName, impl })`; a
// consumer calls `ctx.capabilities.resolveProviders(capability)` to get the live
// providers — neither side imports the other's package.
//
// This registry is HOST-OWNED and imports NO connector. It REPLACES the prototype
// `makeCapabilities` that hardcoded the `email-send` capability and imported
// `@cinatra-ai/email-connector` directly (the host itself was violating the
// extension-boundary rule). Providers are now data, registered at activation —
// never baked into the host.
//
// Active-manifest gating is realized by the LIFECYCLE — not a resolve-time DB
// read (`resolveProviders` is synchronous by ABI):
//   - REGISTRATION is activation-gated: an archived/uninstalled extension never
//     activates (the StaticBundleLoader archived-row tombstone gate), so it never
//     calls `registerProvider` — its provider is never in the registry.
//   - TEARDOWN: `invalidateProvidersForPackage(pkg)` drops every provider a
//     package registered, across all capabilities. The host wires it into the
//     extension capability-teardown hook (`src/lib/extensions.ts`), which the
//     purge saga fires after the DB delete commits.
// Therefore the set of registered providers IS the set of live providers, and
// `resolveProviders` returns exactly that — mirroring the proven
// `extension-mcp-registry` (register-on-activate / removeByPackage-on-teardown)
// model. (Live archive-without-restart of a compiled extension is a
// runtime-installer concern; there is no such transition for a compiled extension.)

export type CapabilityProvider = {
  packageName: string;
  impl: unknown;
};

// capability -> (packageName -> provider). One provider per package per
// capability; a re-registration REPLACES (idempotent — boot may re-activate).
//
// CROSS-COMPILATION SINGLETON: Next.js 16 builds separate bundler compilations
// (instrumentation / route / RSC), each with its own module cache. Extensions
// register providers at boot/activation (instrumentation compilation); consumers
// resolve them at request time (route / RSC compilation) — so the registry MUST
// be a true per-process singleton, anchored on a namespaced+versioned
// `Symbol.for(...)` key (same pattern as `extension-mcp-registry`). A plain
// module-level `const` Map would be re-instantiated per compilation, so post-boot
// registrations would be invisible to the compilation that resolves them.
const CAPABILITY_REGISTRY_KEY = Symbol.for(
  "@cinatra-ai/host:extension-capabilities-registry/v1",
);
type CapabilityRegistryHolder = {
  [k: symbol]: Map<string, Map<string, CapabilityProvider>> | undefined;
};
const _holder = globalThis as unknown as CapabilityRegistryHolder;
const registry: Map<string, Map<string, CapabilityProvider>> =
  _holder[CAPABILITY_REGISTRY_KEY] ??
  (_holder[CAPABILITY_REGISTRY_KEY] = new Map<string, Map<string, CapabilityProvider>>());

/**
 * Register (or idempotently replace) a provider for a capability. Keyed by
 * `packageName` so re-activation of the same package is a no-op replace, never
 * a duplicate.
 */
export function registerCapabilityProvider(
  capability: string,
  provider: CapabilityProvider,
): void {
  if (!provider?.packageName) {
    throw new Error(
      `[capabilities] a provider for "${capability}" was registered with no packageName`,
    );
  }
  let byPackage = registry.get(capability);
  if (!byPackage) {
    byPackage = new Map<string, CapabilityProvider>();
    registry.set(capability, byPackage);
  }
  byPackage.set(provider.packageName, provider);
}

/**
 * Resolve the live providers for a capability. The registered set IS the live
 * set (registration is activation-gated; teardown invalidates), so this returns
 * a fresh array of the registered providers (callers may sort/filter without
 * mutating the registry).
 *
 * ADDITIVE typed overload (mirrors `HostCapabilitiesPort.resolveProviders`): for
 * a first-party capability id KNOWN to `CapabilityContractMap` the returned
 * `impl` is typed to the mapped surface, so the host's resolver modules stop
 * hand-writing `impl as Partial<TSurface>`. The open `string` overload is kept
 * (returns `impl: unknown`). This narrows the COMPILE type only — the registry
 * still stores `unknown`, so the structural `isXSurface` guards in those modules
 * remain the runtime trust boundary.
 */
export function resolveCapabilityProviders<Id extends KnownCapabilityId>(
  capability: Id,
): ResolvedCapabilityProvider<Id>[];
export function resolveCapabilityProviders(capability: string): CapabilityProvider[];
export function resolveCapabilityProviders(capability: string): CapabilityProvider[] {
  const byPackage = registry.get(capability);
  if (!byPackage) return [];
  return [...byPackage.values()];
}

/**
 * Remove every provider a package registered, across all capabilities. The host
 * wires this into the extension capability-teardown hook
 * (`src/lib/extensions.ts`), which the purge saga fires after the DB delete
 * commits — so a removed extension leaves no stale provider.
 */
export function invalidateProvidersForPackage(packageName: string): void {
  retireLoadedExtensionIdentitiesForPackage(packageName);
  for (const byPackage of registry.values()) {
    byPackage.delete(packageName);
  }
  // cinatra#5115: the package's adapter is gone, so is its activated declaration.
  clearActivatedLlmProviderDeclarationForPackage(packageName);
}

/** Whether a package has ANY registered capability provider (across all
 *  capabilities). Used by the capability-teardown hook to include a provider-only
 *  package in the control-plane generation bump guard — capability providers are
 *  in the operator snapshot, so their removal IS an observable control-plane change
 *  (the invalidate is a void delete with no count of its own). */
export function hasCapabilityProvidersForPackage(packageName: string): boolean {
  for (const byPackage of registry.values()) {
    if (byPackage.has(packageName)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// cinatra#5075 — extension job workers (`ctx.jobs.registerWorker`), keyed by the
// full namespaced job name `<package name>/<local name>`. Co-located here (as the
// signed-activated marker and the serving record are) so no new route-reachable
// module is added. Held on a `Symbol.for` globalThis slot: the job dispatcher
// (`background-jobs.ts`) reads it structurally, never importing this module.
// A re-activation replaces a package's entries; the capability teardown removes
// them.
// ---------------------------------------------------------------------------

export const EXTENSION_JOB_WORKERS_KEY = Symbol.for("@cinatra-ai/host:extension-job-workers");

export type ExtensionJobWorker = {
  readonly packageName: string;
  readonly handler: (payload: unknown) => Promise<void>;
};

function extensionJobWorkers(): Map<string, ExtensionJobWorker> {
  const holder = globalThis as unknown as Record<symbol, Map<string, ExtensionJobWorker> | undefined>;
  return (holder[EXTENSION_JOB_WORKERS_KEY] ??= new Map<string, ExtensionJobWorker>());
}

export function registerExtensionJobWorker(fullJobName: string, worker: ExtensionJobWorker): void {
  extensionJobWorkers().set(fullJobName, worker);
}

/** Remove every job worker a package registered; returns the removed job names. */
export function invalidateJobWorkersForPackage(packageName: string): string[] {
  const workers = extensionJobWorkers();
  const removed: string[] = [];
  for (const [name, worker] of workers) {
    if (worker.packageName === packageName) {
      workers.delete(name);
      removed.push(name);
    }
  }
  return removed;
}

/**
 * A read-only diagnostic snapshot of the registered providers (capability id +
 * owning packageName only — never the opaque `impl`). For the operator
 * control-plane endpoint; exposes WHAT is live, not the implementations.
 */
export function snapshotCapabilityProviders(): { capability: string; packageName: string }[] {
  const out: { capability: string; packageName: string }[] = [];
  for (const [capability, byPackage] of registry) {
    for (const packageName of byPackage.keys()) {
      out.push({ capability, packageName });
    }
  }
  return out;
}

/** Test/teardown helper — clears all providers AND the co-located
 * signed-activated markers and serving records below, so a "reset this registry
 * module" in a test leaves NO residual state (a stale signed marker outliving a
 * provider reset could otherwise bleed the fail-closed trust signal across
 * tests). Use `__resetSignedTrustedRegistry()` / `__resetServingRecords()` for a
 * targeted reset. */
export function __resetCapabilityRegistry(): void {
  registry.clear();
  signedTrustedRegistry.clear();
  servingRecords.clear();
  loadedIdentities.current.clear();
  loadedIdentities.latest.clear();
  loadedIdentities.fencedAt.clear();
}

// ---------------------------------------------------------------------------
// Signed-activated package registry (engineering#534 S1)
// ---------------------------------------------------------------------------
//
// Per-process record of the runtime-installed packages that reached
// `trusted-signed` AND SUCCESSFULLY ACTIVATED (registered/bootstrapped) in this
// process. Co-located HERE — rather than in a standalone module — because its
// lifecycle is lockstep-coupled to the capability providers above (it is cleared
// in the SAME `teardownExtensionCapabilities` chokepoint that invalidates a
// package's providers) and because a standalone module would add a net-new
// route-reachable first-party module to the baselined dev-perf route-graph
// (this registry is already in every relevant graph). Its own namespaced
// `Symbol.for(...)` singleton keeps it independent of the provider Map.
//
// WHY IT EXISTS. The widget-auth owner resolver (`widget-auth-provider.ts`)
// must, for a MARKETPLACE-installed connector, confirm the runtime owner
// currently classifies `trusted-signed` before it may own a credential store —
// a `trusted-bootstrap`/`untrusted` package can never own one (the same bar the
// install pipeline enforces for the auto-approve of a capability-ownership
// grant). The two consuming surfaces (`/api/connect/token`,
// `/api/webhooks/wordpress`) are UNAUTHENTICATED, server-to-server, and carry NO
// actor/org context, so the actor-scoped runtime trust gate cannot serve them.
// The only authoritative `trusted-signed` verdict for a runtime-installed
// package is produced by the `runtime-package-loader` at activation; this
// registry PUBLISHES that verdict for actor-free request-time lookup.
//
// TRUST CONTRACT (codex-converged, engineering#534 S1):
//   - A package is marked ONLY after the loader SUCCESSFULLY activated it
//     (registered/bootstrapped, no failed result) with a `trusted-signed`
//     verdict. The loader's pre-activation `signedTrustedNames` alone is NOT
//     sufficient: a package can classify signed then FAIL at bootstrap, so
//     publishing before final activation success would let a partially-failed
//     provider satisfy this credential-store trust boundary.
//   - The marker is CLEARED in the SAME teardown chokepoint that removes a
//     package's capability providers, so an archived/uninstalled/re-activated
//     package's stale signed marker never outlives its live providers.
//   - Reads FAIL CLOSED: an unmarked package is NOT trusted-signed (false), so a
//     missing/lost marker denies ownership rather than granting it.
//
// IDENTITY BASIS. mark / clear / isPackageSignedActivated key on the raw
// `packageName` string — the SAME host-injected canonical package name the
// provider Map above is keyed by (the loader's activation-result packageName, the
// teardown chokepoint's packageName, and the grant row's package_name all derive
// from that one materialized-manifest identity). Consistency across the three
// call-sites is what makes the fail-closed check exact; a divergent normalization
// at any site would fail closed on read or leave a stale marker on clear.

const SIGNED_TRUSTED_REGISTRY_KEY = Symbol.for(
  "@cinatra-ai/host:extension-signed-trusted-registry/v1",
);
type SignedTrustedRegistryHolder = {
  [SIGNED_TRUSTED_REGISTRY_KEY]?: Set<string>;
};
const _signedHolder = globalThis as unknown as SignedTrustedRegistryHolder;
const signedTrustedRegistry: Set<string> =
  _signedHolder[SIGNED_TRUSTED_REGISTRY_KEY] ??
  (_signedHolder[SIGNED_TRUSTED_REGISTRY_KEY] = new Set<string>());

/**
 * Mark a package as having SUCCESSFULLY activated at the `trusted-signed` tier.
 * Called by the runtime-package-loader ONLY for a package whose activation
 * succeeded (registered/bootstrapped, no failure) and whose trust verdict was
 * `trusted-signed` — never from the pre-activation classification alone.
 */
export function markPackageSignedActivated(packageName: string): void {
  if (packageName) signedTrustedRegistry.add(packageName);
}

/**
 * Clear a package's signed-activated marker. Wired into the capability-teardown
 * chokepoint (`teardownExtensionCapabilities`), so it fires on every retire path
 * (archive / uninstall / force-delete / purge) and the defensive pre-reactivate
 * teardown — keeping the marker's lifecycle identical to the capability
 * providers it guards.
 */
export function clearPackageSignedActivated(packageName: string): void {
  signedTrustedRegistry.delete(packageName);
}

/**
 * Whether a package is CURRENTLY a successfully-activated `trusted-signed`
 * runtime package. Fail-closed: an unmarked package returns false. The widget-
 * auth owner resolver's runtime arm requires this before a marketplace-installed
 * connector may own the credential store.
 */
export function isPackageSignedActivated(packageName: string): boolean {
  return signedTrustedRegistry.has(packageName);
}

/** Test/teardown helper — clears every signed-activated marker. */
export function __resetSignedTrustedRegistry(): void {
  signedTrustedRegistry.clear();
}

// ---------------------------------------------------------------------------
// SERVING-PROVENANCE RECORD (cinatra#2762)
// ---------------------------------------------------------------------------
//
// WHICH IMPLEMENTATION OF A PACKAGE IS ACTUALLY IN SERVICE, and at which
// version.
//
// THE DEFECT IT EXISTS FOR. A package can hold a live marketplace install row
// that never registered — the bytes are materialized and the canonical row says
// `active`, but activation was refused (an untrusted registry, a missing signing
// key, a module that threw) and the implementation bundled in the image is what
// serves every request. #2762 is named for that state, and the product could not
// name it: the settings page read the version off the ROW and reported
// "Currently on version 0.1.5 — up to date" while 0.1.0 was serving, with
// Activate greyed "Already active".
//
// The row could not answer the question. `installed_extension.status` is the
// LIFECYCLE fact (has an operator archived it?), not the RUNTIME fact (did it
// register?), and nothing in the process recorded the difference: the provider
// Map above — like the MCP-tool, ctx.ui and object-type registries — is keyed by
// PACKAGE NAME and holds no provenance, so "is something serving this package?"
// was answerable and "WHAT is serving it?" was not. Boot reconciliation knew,
// but only within its own boot pass (`activatedThisBoot`), which no request-time
// surface can read.
//
// So each activation seam records what it put in service, right where it already
// knows the version: the StaticBundleLoader records the image's, the
// RuntimePackageLoader records the install's. The record is the PROVENANCE of
// the registrations that are live NOW.
//
// CO-LOCATED HERE for exactly the reason the signed-activated markers above are:
// its lifecycle is lockstep-coupled to those registrations (it is cleared in the
// SAME `teardownExtensionCapabilities` chokepoint), and a standalone module
// would add a net-new route-reachable first-party module to the baselined
// dev-perf route-graph — whose ceilings may only ever shrink. This registry is
// already in every relevant graph. Its own namespaced `Symbol.for(...)`
// singleton keeps it independent of the provider Map.
//
// IT IS DESCRIPTIVE, NEVER LOAD-BEARING — the one way it differs from the signed
// marker, which IS a trust boundary. Nothing gates, resolves, activates or
// refuses on this record; it exists so a surface can TELL AN OPERATOR what is
// happening. Every consumer must treat an absent record as UNKNOWN and say
// nothing rather than guess, because absence is a legitimate state: a
// metadata-only package registers no server module at all, a record written
// before a restart is gone, and a process that never ran a loader (a unit test,
// a build-time render) has nothing to report. Reporting "not in service" on
// absence would put a false alarm on every healthy skill and agent.
//
// CROSS-COMPILATION SINGLETON, as with every registry in this file: the loaders
// write at boot/activation (instrumentation compilation) and the settings
// surface reads at request time (RSC compilation).

/**
 * WHERE the implementation now serving a package came from.
 *
 * `bundled` — the copy that ships in the image, activated by the
 * StaticBundleLoader (at boot, or by the targeted reactivation seam a rollback
 * and the post-failure compensation use).
 * `install` — a materialized marketplace install, activated by the
 * RuntimePackageLoader (at boot, or by a targeted in-process activation).
 */
export type ServingOrigin = "bundled" | "install";

export type ServingRecord = {
  origin: ServingOrigin;
  /** The version that registered, or null when the seam could not name one. */
  version: string | null;
};

const SERVING_RECORD_REGISTRY_KEY = Symbol.for(
  "@cinatra-ai/host:extension-serving-record/v1",
);
type ServingRecordHolder = { [SERVING_RECORD_REGISTRY_KEY]?: Map<string, ServingRecord> };
const _servingHolder = globalThis as unknown as ServingRecordHolder;
const servingRecords: Map<string, ServingRecord> =
  _servingHolder[SERVING_RECORD_REGISTRY_KEY] ??
  (_servingHolder[SERVING_RECORD_REGISTRY_KEY] = new Map<string, ServingRecord>());

/**
 * Record that `origin`'s `version` of `packageName` is now in service.
 *
 * Called ONLY after a registration succeeded — the same bar
 * {@link markPackageSignedActivated} holds to, and for the same reason: a
 * package emits ONE result per phase, so a register-passes/bootstrap-throws
 * activation yields both a success and a failure, and recording on the success
 * alone would claim a half-activated version is serving.
 *
 * Idempotent and LAST-WRITE-WINS, which is the truth: at boot the bundled record
 * activates first and the install's activation then REPLACES it (the loader
 * tears the previous registrations down before it registers), so the last
 * successful writer is whoever owns the package's names right now. A REFUSED
 * install writes nothing, so the bundled record stands — which is precisely what
 * makes the #2762 state nameable.
 *
 * A blank / absent version is stored as `null` rather than `""`, so a consumer
 * cannot compare an empty string against a real version and call them different.
 */
export function recordServingImplementation(input: {
  packageName: string;
  origin: ServingOrigin;
  version?: string | null;
}): void {
  if (!input.packageName) return;
  const version =
    typeof input.version === "string" && input.version.length > 0 ? input.version : null;
  servingRecords.set(input.packageName, { origin: input.origin, version });
}

/**
 * What is serving `packageName` in THIS process, or null when nothing recorded
 * it. Null means UNKNOWN — never "nothing is serving it".
 */
export function readServingRecord(packageName: string): ServingRecord | null {
  return servingRecords.get(packageName) ?? null;
}

/**
 * Drop a package's serving record. Wired into the capability-teardown chokepoint
 * alongside {@link clearPackageSignedActivated}, so the record is cleared in
 * lockstep with the registrations it DESCRIBES and can never outlive them.
 * Returns whether a record was actually removed.
 */
export function clearServingRecordForPackage(packageName: string): boolean {
  return servingRecords.delete(packageName);
}

// THERE IS DELIBERATELY NO SECOND ACCESSOR (cinatra#2762 round-5 convergence).
// A `snapshotServingRecords()` lived here briefly, exported and used by nothing
// but its own test. It cost more than it was worth: the "nothing GATES on this
// record" enforcement is a source scan for the accessor names, so every extra
// exported way to reach the map is another way to read it that the scan has to
// know about — and an export nobody imports is not diagnostics, it is surface.
// {@link readServingRecord} is the whole read side. If a real diagnostic need
// appears, add the accessor AND add its name to that test's scanned set.

/** Test/teardown helper — clears every serving record. */
export function __resetServingRecords(): void {
  servingRecords.clear();
}

// ---------------------------------------------------------------------------
// Loaded extension identities (cinatra#3745)
// ---------------------------------------------------------------------------
//
// The identity of an extension version that the host's runtime loader really
// loaded: the package, its version, the canonical install row and the digest
// of the verified bytes, plus a generation the host assigns. Only the loader
// stamps one, from a trusted install anchor that carries an install id and a
// digest, for a record whose bytes were verified against that anchor. A legacy
// or dev load has no install id or digest, so it has no loaded identity.
//
// An extension that is part of the image (cinatra#6880) has one too, stamped by
// the static bundle loader: its version and digest are the ones the image build
// recorded over the sealed payload, its install id is the package's own live
// bundled install row. It is marked as bundled and kept apart from the
// identities of installs, also at the same version: no attempt of an install
// touches it, and only an install that has taken the package over retires it
// (`retireBundledLoadedExtensionIdentities`).
//
// A teardown is never lost: a loader takes a mark before it reads the install
// row (`loadedIdentityMark`), and a stamp for a package that was torn down
// since that mark is refused.
//
// One identity is current per (package, version), and one for the package's
// image copy. Each stamp mints a new frozen
// object and replaces the current one. The loader stamps PENDING: the stamp
// retires the current identity at once, and its own becomes current only when
// the loader promotes it after the attempt fully activated (registration, and
// for a default version also bootstrap). Every retirement goes through
// `retireLoadedExtensionIdentity`: a failed attempt (registration or bootstrap)
// retires only the identity it stamped itself (never a newer one), a
// successful load without an install id or a digest retires the current one,
// and the capability teardown above retires every identity of the package. The check accepts only the exact
// object the loader minted, never a copy with equal fields. An outward run action checks
// its owner's identity here (`assertOutwardActionLoadedIdentity` in
// `@/lib/extension-host-context`). Co-located with the providers, because the
// same teardown clears both.

export type LoadedExtensionIdentity = Readonly<{
  packageName: string;
  version: string;
  installId: string;
  digest: string;
  generation: number;
}>;

const LOADED_IDENTITIES_KEY = Symbol.for("@cinatra-ai/host:loaded-extension-identities/v1");
type LoadedIdentityRegistry = {
  next: number;
  current: Map<string, LoadedExtensionIdentity>;
  /** The newest stamp per (package, version); only this one may be promoted. */
  latest: Map<string, LoadedExtensionIdentity>;
  minted: WeakSet<LoadedExtensionIdentity>;
  /** The minted identities of loads that are part of the image (cinatra#6880). */
  bundled: WeakSet<LoadedExtensionIdentity>;
  /** When (in `next` counts) each package was last torn down, and, under its
   * `takenOverKey`, when an install last took its image copy over (cinatra#6880). */
  fencedAt: Map<string, number>;
};
const loadedIdentityHolder = globalThis as unknown as {
  [LOADED_IDENTITIES_KEY]?: LoadedIdentityRegistry;
};
const loadedIdentities: LoadedIdentityRegistry = (loadedIdentityHolder[LOADED_IDENTITIES_KEY] ??= {
  next: 0,
  current: new Map<string, LoadedExtensionIdentity>(),
  latest: new Map<string, LoadedExtensionIdentity>(),
  minted: new WeakSet<LoadedExtensionIdentity>(),
  bundled: new WeakSet<LoadedExtensionIdentity>(),
  fencedAt: new Map<string, number>(),
});
// A registry from an older module copy on the same global has no `latest`, `bundled` or `fencedAt`.
loadedIdentities.latest ??= new Map<string, LoadedExtensionIdentity>();
loadedIdentities.bundled ??= new WeakSet<LoadedExtensionIdentity>();
loadedIdentities.fencedAt ??= new Map<string, number>();

/** The slot of an install's (package, version), or of the package's image copy at that version. */
function loadedIdentityKey(packageName: string, version: string, bundled = false): string {
  return `${packageName}\u0000${version}${bundled ? "\u0000bundled" : ""}`;
}

function loadedIdentityKeyOf(identity: LoadedExtensionIdentity): string {
  return loadedIdentityKey(identity.packageName, identity.version, loadedIdentities.bundled.has(identity));
}

/**
 * The point in time a loader takes BEFORE it reads the install rows of a pass.
 * Handed to `recordLoadedExtensionIdentity` as `since`, it refuses a stamp from
 * a row that a teardown (an archive, an uninstall, a reactivation) outdated
 * between that read and the stamp.
 */
export function loadedIdentityMark(): number {
  return loadedIdentities.next;
}

function fencedSince(key: string, since: number | undefined): boolean {
  return since !== undefined && (loadedIdentities.fencedAt.get(key) ?? 0) > since;
}

/** Only a stamp of the image's copy asks for a takeover: an install's stamp is refused by a teardown alone. */
const takenOverKey = (packageName: string) => `${packageName}\u0000bundled`;

function loadedIdentityFieldValid(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !/[\u0000\r\n]/.test(value);
}

/**
 * Stamp the loaded identity of one verified install. Host loader only; a
 * provider or a tool never calls it. Throws `action_loaded_identity_invalid`
 * when a field is missing or malformed, so no identity exists without an
 * install id and a digest. With `pending`, the stamp retires the current
 * identity and its own is not current until `promoteLoadedExtensionIdentity`.
 * `bundled` marks the identity of a load that is part of the image; it replaces
 * only such an identity, and an install's stamp never replaces it. With `since`
 * (`loadedIdentityMark`), throws `action_loaded_identity_torn_down` when the
 * package was torn down after that mark, or, for its image copy, taken over.
 */
export function recordLoadedExtensionIdentity(
  input: {
    packageName: unknown;
    version: unknown;
    installId: unknown;
    digest: unknown;
  },
  opts: { pending?: boolean; bundled?: boolean; since?: number } = {},
): LoadedExtensionIdentity {
  const { packageName, version, installId, digest } = input;
  if (
    !loadedIdentityFieldValid(packageName) ||
    !loadedIdentityFieldValid(version) ||
    !loadedIdentityFieldValid(installId) ||
    !loadedIdentityFieldValid(digest)
  ) {
    throw new Error("action_loaded_identity_invalid");
  }
  if (fencedSince(packageName, opts.since) || (opts.bundled && fencedSince(takenOverKey(packageName), opts.since))) {
    throw new Error("action_loaded_identity_torn_down");
  }
  const identity: LoadedExtensionIdentity = Object.freeze({
    packageName,
    version,
    installId,
    digest,
    generation: ++loadedIdentities.next,
  });
  loadedIdentities.minted.add(identity);
  if (opts.bundled) loadedIdentities.bundled.add(identity);
  const key = loadedIdentityKeyOf(identity);
  if (opts.pending) {
    loadedIdentities.current.delete(key);
  } else {
    loadedIdentities.current.set(key, identity);
  }
  loadedIdentities.latest.set(key, identity);
  return identity;
}

/**
 * Make a pending stamp current, after its attempt fully activated. A no-op when
 * a newer stamp exists for the same (package, version) or the stamp was
 * retired meanwhile (a failure, a teardown), so a retired stamp never returns.
 */
export function promoteLoadedExtensionIdentity(identity: LoadedExtensionIdentity): void {
  if (!isLoadedExtensionIdentityMinted(identity)) return;
  const key = loadedIdentityKeyOf(identity);
  if (loadedIdentities.latest.get(key) !== identity) return;
  loadedIdentities.current.set(key, identity);
}

/** The current loaded identity of one (package, version), or undefined: the
 * install's, and the image copy's only when no install has one. */
export function currentLoadedExtensionIdentity(
  packageName: string,
  version: string | null | undefined,
): LoadedExtensionIdentity | undefined {
  if (!loadedIdentityFieldValid(packageName) || !loadedIdentityFieldValid(version)) return undefined;
  return loadedIdentities.current.get(loadedIdentityKey(packageName, version)) ??
    loadedIdentities.current.get(loadedIdentityKey(packageName, version, true));
}

/** Whether a value is an object the loader minted (current or not). */
export function isLoadedExtensionIdentityMinted(value: unknown): value is LoadedExtensionIdentity {
  return typeof value === "object" && value !== null && loadedIdentities.minted.has(value as LoadedExtensionIdentity);
}

/**
 * Whether a value is the very object the loader minted and still the current
 * loaded identity of its (package, version). Object identity, never field
 * equality: a copy with equal fields is false, as is a retired or replaced
 * identity. A minted identity is frozen, so its fields are its own.
 */
export function isLoadedExtensionIdentityCurrent(value: unknown): boolean {
  if (!isLoadedExtensionIdentityMinted(value)) return false;
  return loadedIdentities.current.get(loadedIdentityKeyOf(value)) === value;
}

/**
 * Retire the loaded identity of one installed (package, version): the current
 * one and a pending stamp, which can then never be promoted. With `expected`, a
 * compare-and-delete: it retires only that very object, so an attempt never
 * retires an identity another attempt stamped. The one retire path of a failed
 * registration and a failed bootstrap. The identity of the package's image copy
 * is retired here only when it is `expected` itself.
 */
export function retireLoadedExtensionIdentity(
  packageName: string,
  version: string | null | undefined,
  expected?: LoadedExtensionIdentity,
): void {
  if (!loadedIdentityFieldValid(version)) return;
  const key = loadedIdentityKey(packageName, version, expected !== undefined && loadedIdentities.bundled.has(expected));
  for (const map of [loadedIdentities.current, loadedIdentities.latest]) {
    if (expected === undefined || map.get(key) === expected) map.delete(key);
  }
}

/**
 * Retire the identity of a package's image copy, at whatever version it has
 * (cinatra#6880): an install of the package took over as its default version.
 * Called only when that install fully activated, so a failed one leaves the
 * image's copy its identity. A no-op when the package was torn down after
 * `since`, the mark of the install's pass: the takeover was undone, and an
 * image copy reactivated meanwhile keeps its own identity. The identities of
 * installs, side-by-side versions included, stay as they are.
 */
export function retireBundledLoadedExtensionIdentities(packageName: string, since: number): void {
  if (fencedSince(packageName, since)) return;
  retireIdentitiesWhere((identity) =>
    identity.packageName === packageName && loadedIdentities.bundled.has(identity));
  loadedIdentities.fencedAt.set(takenOverKey(packageName), ++loadedIdentities.next);
}

function retireIdentitiesWhere(matches: (identity: LoadedExtensionIdentity) => boolean): void {
  for (const map of [loadedIdentities.current, loadedIdentities.latest]) {
    for (const [key, identity] of [...map]) if (matches(identity)) map.delete(key);
  }
}

function retireLoadedExtensionIdentitiesForPackage(packageName: string): void {
  retireIdentitiesWhere((identity) => identity.packageName === packageName);
  // Also with nothing to retire: a pass may have read the row and not stamped yet.
  loadedIdentities.fencedAt.set(packageName, ++loadedIdentities.next);
}

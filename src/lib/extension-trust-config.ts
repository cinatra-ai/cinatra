// Vendor-agnostic trust configuration for in-process extension activation.
// This is the server-only seam that
// derives the two NON-scope trust inputs `classifyExtensionTrust` consumes:
//
//   1. `trustedActivationHosts()` — the host allowlist an extension's resolved
//      registry must belong to before its code may be imported in-process. It is
//      sourced ONLY from `deploymentRegistryConfig.publicRegistryUrl` — never the
//      instance's OWN publish target (`privateRegistryUrl` / `identity.registryUrl`
//      / `CINATRA_AGENT_REGISTRY_URL`) and never a free-form host-override env
//      (that would re-open a trust hole — the instance publishes its own packages to
//      that registry, so trusting it would in-process-trust unsigned local code).
//      Fail-closed: a malformed/empty config yields `[]` (everything untrusted).
//      The instance's own registry is a SEPARATE, narrower input (cinatra#6316,
//      maintainer decision): `instanceLocalRegistry()` below admits only packages
//      under the instance's own scope on that host whose exact bytes this
//      instance recorded publishing, unsigned at most to `trusted-bootstrap`;
//      it never joins this allowlist.
//
//   2. `allowMarketplaceBootstrapTrust()` — the single transition lever. It is
//      FAIL-CLOSED by default: an unsigned, integrity-verified, persisted-decision
//      package from a trusted activation host is NOT imported in-process. The
//      `trusted-bootstrap` (unsigned in-process) path is opt-IN only — enabled
//      solely by the explicit, loud transition flag
//      `CINATRA_EXTENSION_ALLOW_UNSIGNED_BOOTSTRAP=true` (dev/transition use only).
//      With the flag unset, a verified signature is the sole vendor-agnostic
//      in-process trust root, so unsigned marketplace code stays inert by default.
//
// BOOT-SAFE CONTRACT: these two helpers are safe to call from the boot
// path (`instrumentation.node.ts` → `runtime-package-loader.ts`). They perform NO
// auth gate, NO database I/O, and have no `next build` page-data hazard. The
// cinatra#6316 helpers further down (the instance's own registry and its publish
// record) are install-time only: they read the instance identity and the
// metadata table.
// `trustedActivationHosts` reads ONLY `publicRegistryUrl` — a public, non-secret
// policy field — so it does NOT require the caller auth gate the broader
// `loadDeploymentRegistryConfig` consumers run (see the note in
// `deployment-registry-config.ts`). Any failure to read the config fails closed.

import "server-only";

import { AsyncLocalStorage } from "node:async_hooks";

import { loadDeploymentRegistryConfig } from "@/lib/deployment-registry-config";

/**
 * The set of registry HOSTS (lowercased) whose packages may be imported
 * in-process, derived ONLY from the deployment's `publicRegistryUrl` (the
 * marketplace registry). Never includes the private/identity/env registries — the
 * instance's own publish target must never become an in-process trust root.
 *
 * Fail-closed: a missing/malformed `publicRegistryUrl` (or any throw resolving the
 * config) yields `[]` — which makes every package untrusted (no host matches).
 *
 * Boot-safe: no auth gate, no DB I/O. Pure over the deployment registry config.
 */
export function trustedActivationHosts(): string[] {
  let publicRegistryUrl: string | null | undefined;
  try {
    publicRegistryUrl = loadDeploymentRegistryConfig().publicRegistryUrl;
  } catch {
    return [];
  }
  const host = registryHostOf(publicRegistryUrl);
  return host ? [host] : [];
}

/**
 * What the install pipeline asks about the package it resolved (cinatra#6316):
 * the registry it resolved the package from (cinatra#6400), or, when absent,
 * the instance's own registry.
 */
export type InstanceLocalRegistryProbe = { packageName: string; version: string; integrity: string; registryUrl?: string };

/** The instance's own local registry, as the trust check reads it (cinatra#6316). */
export type InstanceLocalRegistry = { host: string; scope: string; publishedByThisInstance: boolean };

/**
 * The instance's OWN local registry for the trust check (cinatra#6316): the host
 * of the registry this instance publishes to and reads its own packages from
 * (`loadVerdaccioConfigForServer`, the same config the install pipeline resolves
 * and fetches with — an operator's `CINATRA_AGENT_REGISTRY_URL`, when set, is
 * that registry, whatever host it names), the instance's own package scope (the
 * identity's vendor segment, the scope its agents are published under), and
 * whether THIS instance recorded publishing exactly these bytes (name, version
 * and the resolved sha512 SRI; `recordInstanceLocalPublish` below).
 *
 * The registry asked about (cinatra#6400): the probe's `registryUrl`, the one
 * the package was resolved from, when it is a registry the approved-versions
 * rule covers (`isApprovedVersionsRegistry`: the own registry or the configured
 * private destination); without one, the own registry.
 *
 * Install-time only, NOT boot-safe: it reads the instance identity and the
 * publish record. Fail-closed → `null` (no local registry): the deployment
 * registry config cannot be read (the marketplace host could not be told
 * apart), the registry is not one the rule covers (the marketplace's host
 * included), no identity, no namespace, the first-party scope, or any failure.
 * Never a hard-coded host.
 */
export async function instanceLocalRegistry(
  probe: InstanceLocalRegistryProbe,
): Promise<InstanceLocalRegistry | null> {
  try {
    const marketplaceHost = registryHostOf(loadDeploymentRegistryConfig().publicRegistryUrl);
    if (!marketplaceHost) return null;
    const { loadVerdaccioConfigForServer } = await import("@/lib/verdaccio-config");
    const { readInstanceIdentity } = await import("@/lib/instance-identity-store");
    const { FIRST_PARTY_PACKAGE_SCOPE, sha512SriMatchesRecord } = await import("@cinatra-ai/registries");
    const registryUrl = probe.registryUrl ?? (await loadVerdaccioConfigForServer()).registryUrl;
    const host = registryHostOf(registryUrl);
    if (!host || host === marketplaceHost || !(await isApprovedVersionsRegistry(registryUrl))) return null;
    const identity = readInstanceIdentity() as { vendorName?: string; instanceNamespace?: string } | null;
    const segment = identity?.vendorName ?? identity?.instanceNamespace ?? null;
    if (!segment || !/^[a-z0-9][a-z0-9._-]*$/i.test(segment) || `@${segment}` === FIRST_PARTY_PACKAGE_SCOPE) return null;
    const recorded = await readInstanceLocalPublishIntegrity(probe.packageName, probe.version);
    // cinatra#6400 — the same comparison the listing rule makes.
    return { host, scope: `@${segment}`, publishedByThisInstance: sha512SriMatchesRecord(recorded, probe.integrity) };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// cinatra#6316 — the instance's own record of what IT published to its local
// registry: package name + version → the sha512 SRI of the tarball it sent.
//
// The install pipeline admits an unsigned package from the instance's local
// registry only when the bytes it resolved carry exactly the integrity this
// instance recorded for that name and version. That admission therefore does
// not rest on who else can publish to the registry: the shipped registry lets
// any authenticated account publish under any scope (and does not record who
// published — a publisher field in the packument is whatever the client sent),
// and it proxies unknown names from a public registry. A version someone else
// published, or a proxied one, carries no record here, so it stays refused.
//
// The record is written once per version (insert-if-absent): a published
// version is immutable, so a second write never replaces the first.
// ---------------------------------------------------------------------------

function instanceLocalPublishKey(packageName: string, version: string): string {
  return `instance_local_publish:${packageName}@${version}`;
}

/** Record a publish this instance made to its own local registry. */
export async function recordInstanceLocalPublish(input: {
  packageName: string;
  version: string;
  integrity: string;
}): Promise<void> {
  // cinatra#6400 — the one form the comparison reads: the first sha512 token.
  const { pickSha512Sri } = await import("@cinatra-ai/registries");
  const canonical = pickSha512Sri(input.integrity);
  if (!canonical) {
    throw new Error(`[instance-local-publish] not a sha512 SRI for ${input.packageName}@${input.version}`);
  }
  const { writeMetadataValueIfAbsentToDatabase } = await import("@/lib/database");
  writeMetadataValueIfAbsentToDatabase(instanceLocalPublishKey(input.packageName, input.version), {
    integrity: canonical,
    recordedAt: new Date().toISOString(),
  });
}

/** The integrity this instance recorded for its own publish of name@version, or null. */
export async function readInstanceLocalPublishIntegrity(packageName: string, version: string): Promise<string | null> {
  const { readMetadataValueFromDatabase } = await import("@/lib/database");
  const row = readMetadataValueFromDatabase<{ integrity?: unknown } | null>(instanceLocalPublishKey(packageName, version), null);
  return typeof row?.integrity === "string" ? row.integrity : null;
}

/**
 * cinatra#6332 — the admission of the versions a registry LISTING shows and a
 * version RESOLUTION takes (registered with the registry client by
 * `@/lib/verdaccio-config`). For a registry the approved-versions rule covers
 * (`isApprovedVersionsRegistry`: the instance's own registry or its configured
 * private destination, cinatra#6400), a version of the instance's own scope is
 * admitted only when this instance recorded publishing exactly those bytes: the
 * record the installers check, compared the way they compare it
 * (`sha512SriMatchesRecord`, cinatra#6400). An agent proposal that is not
 * approved, or was rejected, has no record, so it is not listed, not swept to a
 * catalog and not picked by a range. Any other registry, any other scope, and a
 * registry on the marketplace's host (the installers take no record there
 * either) are not filtered here. Fail-closed: a failure to read the record
 * admits no version of the own scope.
 *
 * An unreadable identity (cinatra#6400). The scope of the instance's own
 * packages is the identity's, and nothing else states it: the registry
 * setting's `packageScope` is the instance's own scope only when it is built
 * from the identity, and on the one road where the setting is readable without
 * the identity (the registry address set in the environment) it describes the
 * credential in the environment, which may name any scope. So the scope is not
 * guessed. What is held back instead is the instance's OWN REGISTRY, whole:
 *   - when the registry setting can still be read (the environment road), its
 *     address is the own registry: every version of that registry (and of a
 *     configured private destination) is held back, whatever its scope, and any
 *     other registry is not filtered;
 *   - when the setting cannot be read either (the address is stored with the
 *     identity), nothing says which registry is the own one: every version of
 *     the registry asked about is held back, except on the marketplace's host.
 *     The deployment setting alone names that host, and the rule never covers
 *     it (`isApprovedVersionsRegistry`), so an unreadable identity does not hide
 *     it. When that setting cannot be read either, it is held back too.
 */
export async function localRegistryVersionAdmission(
  registryUrl: string,
): Promise<((v: { packageName: string; version: string; integrity: string | null }) => Promise<boolean>) | null> {
  const refuseAll = async () => false;
  let ownScope: string | null = null; // from the identity
  let identityReadable = true;
  try {
    const { readInstanceIdentity } = await import("@/lib/instance-identity-store");
    const identity = readInstanceIdentity() as { vendorName?: string; instanceNamespace?: string } | null;
    const segment = identity?.vendorName ?? identity?.instanceNamespace ?? null;
    if (!segment) return null; // no scope of its own: nothing of this instance is published
    ownScope = `@${segment}/`;
  } catch {
    identityReadable = false;
  }
  try {
    // cinatra#6400 — the registries the installers check: the own registry and
    // the configured private destination, never the marketplace's host.
    if (!(await isApprovedVersionsRegistry(registryUrl))) return null;
  } catch {
    // Cannot tell whether this registry is one the rule covers: fail closed for the own scope.
    // cinatra#6400 — without the identity the own scope cannot be named, so a registry that cannot
    // be told apart from the own one is held back whole. The marketplace's host can be told apart
    // from the deployment setting alone, and the rule never covers it.
    if (!identityReadable) {
      try {
        if (isMarketplaceRegistryHost(registryUrl)) return null;
      } catch {
        // The deployment setting cannot be read either: nothing is told apart, fail closed.
      }
    }
  }
  // The registry asked about is the own one (or cannot be told apart from it).
  if (!identityReadable || ownScope === null) return refuseAll;
  const own = ownScope;
  const { sha512SriMatchesRecord } = await import("@cinatra-ai/registries");
  return async ({ packageName, version, integrity }) => {
    if (!packageName.startsWith(own)) return true;
    try {
      return sha512SriMatchesRecord(await readInstanceLocalPublishIntegrity(packageName, version), integrity);
    } catch {
      return false;
    }
  };
}

/**
 * cinatra#6400 — whether a registry is on the marketplace's host (the
 * deployment's `publicRegistryUrl`). The proposal build reads it, and the
 * listing rule and both installers read it through `isApprovedVersionsRegistry`,
 * so they agree: the approved-versions rule (a record per own-scope version)
 * does not apply on that host, the marketplace's own rules do, and a proposal is
 * not built into it. Throws when the deployment registry config cannot be read;
 * each caller fails closed on that.
 */
export function isMarketplaceRegistryHost(registryUrl: string | null | undefined): boolean {
  const host = registryHostOf(registryUrl);
  const marketplaceHost = registryHostOf(loadDeploymentRegistryConfig().publicRegistryUrl);
  return host !== null && marketplaceHost !== null && host === marketplaceHost;
}

/** The loader errors that mean "this instance has no registry of its own", by design, not a fault. */
const REGISTRY_NOT_CONFIGURED_CODES = new Set(["INSTANCE_NAMESPACE_NOT_CONFIGURED", "VENDOR_CREDENTIALS_MISSING"]);

/**
 * cinatra#6400 — whether the approved-versions rule covers a registry: it is a
 * registry this instance publishes its own packages to, and it is not on the
 * marketplace's host (`isMarketplaceRegistryHost`). Those registries are the
 * instance's own registry (the host of `loadVerdaccioConfigForServer`) and the
 * deployment's configured private destination, where the publish tools and a
 * proposal build publish when one is configured. The destination's address is
 * the one stored with its credential (`readDestinationCredential`), which the
 * publish destination and the install environment use; an administrator may
 * store another address than the deployment setting names. The listing
 * rule, the direct installer's admission and the install pipeline's trust check
 * (`instanceLocalRegistry`) read this one answer, so they agree on every host.
 *
 * Throws when it cannot be told: the own registry setting cannot be read (other
 * than "not configured", which means the instance has no registry of its own),
 * the deployment registry setting cannot be read and the registry is the own
 * one, or the stored destination cannot be read. Without the deployment
 * setting no private destination is resolved for a publish or an install, so a
 * registry on another host is not covered then.
 * Each caller fails closed on a throw.
 */
export async function isApprovedVersionsRegistry(registryUrl: string | null | undefined): Promise<boolean> {
  const host = registryHostOf(registryUrl);
  if (!host) return false;
  let localHost: string | null = null;
  try {
    const { loadVerdaccioConfigForServer } = await import("@/lib/verdaccio-config");
    localHost = registryHostOf((await loadVerdaccioConfigForServer()).registryUrl);
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (!(typeof code === "string" && REGISTRY_NOT_CONFIGURED_CODES.has(code))) throw err;
  }
  let deployment: ReturnType<typeof loadDeploymentRegistryConfig>;
  try {
    deployment = loadDeploymentRegistryConfig();
  } catch (err) {
    if (host === localHost) throw err;
    return false;
  }
  const marketplaceHost = registryHostOf(deployment.publicRegistryUrl);
  if (marketplaceHost !== null && host === marketplaceHost) return false;
  if (host === localHost) return true;
  if (deployment.privateDestinationConfigured !== true || !deployment.privateDestinationId) return false;
  const { readDestinationCredential } = await import("@/lib/extension-destinations-store");
  const stored = await readDestinationCredential(deployment.privateDestinationId);
  // No stored destination: nothing is published to or installed from it.
  return stored !== null && registryHostOf(stored.registryUrl) === host;
}

/**
 * The admission of a package the DIRECT agent installer fetches by registry
 * extract (cinatra#6316): its root without a finalized store payload and every
 * transitive dependency, which never pass the install pipeline. When the
 * registry is the instance's OWN local registry, the package passes the same
 * admission as the pipeline (that host, the instance's own scope, the sha512 this
 * instance recorded publishing for that exact version) or is refused; anyone who
 * can reach the local registry can publish there, so nothing else is taken from
 * it. An admitted local package carries the integrity that was checked, and the
 * fetch must enforce exactly that integrity (cinatra#6362), so different bytes
 * fail before anything is written.
 *
 * Which registries: those the approved-versions rule covers
 * (`isApprovedVersionsRegistry`, cinatra#6400): the host of
 * `loadVerdaccioConfigForServer()`, the config the install environment's
 * own-scope fallback reads, and a configured private destination; never the
 * marketplace's host, which keeps its rules. An instance with no registry of its
 * own (no identity and no registry setting, or an identity without its
 * credential) is told apart from a fault by the loader's error code: "not
 * configured" means no install environment names a local registry, so only a
 * configured private destination is checked; any other failure to read that
 * config refuses (cinatra#6362). Fail-closed: a failure to read the deployment
 * config (for the own registry), the integrity, the identity or the record
 * refuses.
 */
export async function admitLocalRegistryPackage(input: {
  registryUrl: string;
  packageName: string;
  version: string;
  resolveIntegrity: () => Promise<string>;
}): Promise<{ refusal: string } | { checkedIntegrity: string | null }> {
  const what = `${input.packageName}@${input.version}`;
  let covered: boolean;
  try {
    covered = await isApprovedVersionsRegistry(input.registryUrl);
  } catch (err) {
    return {
      refusal:
        `${what} is refused: the instance's own registry configuration could not be read, so it cannot be told ` +
        `whether this registry is one of its own (${err instanceof Error ? err.message : String(err)}).`,
    };
  }
  if (!covered) return { checkedIntegrity: null };
  const host = registryHostOf(input.registryUrl);
  const from = `${what} from the instance's own registry (${host})`;
  try {
    const integrity = await input.resolveIntegrity();
    const local = await instanceLocalRegistry({
      packageName: input.packageName,
      version: input.version,
      integrity,
      registryUrl: input.registryUrl,
    });
    if (local && local.host === host && input.packageName.startsWith(`${local.scope}/`) && local.publishedByThisInstance) {
      return { checkedIntegrity: integrity };
    }
    return {
      refusal:
        `${from} is refused: only a package of the instance's own scope whose exact bytes this instance ` +
        "published is taken from that registry (cinatra#6316).",
    };
  } catch (err) {
    return { refusal: `${from} is refused: its admission could not be checked (${err instanceof Error ? err.message : String(err)}).` };
  }
}

/** The explicit, loud opt-in env that re-enables the unsigned bootstrap-trust
 *  path (dev/transition only). ONLY the exact string "true" enables it. */
export const ALLOW_UNSIGNED_BOOTSTRAP_ENV = "CINATRA_EXTENSION_ALLOW_UNSIGNED_BOOTSTRAP";

/**
 * Whether a configured-marketplace-host package with NO signature may bootstrap
 * into `trusted-bootstrap`. FAIL-CLOSED by default: unsigned marketplace code
 * is NOT imported
 * in-process unless the operator explicitly opts in with the loud transition
 * flag `CINATRA_EXTENSION_ALLOW_UNSIGNED_BOOTSTRAP=true`. With the flag unset
 * (the default for every non-dev deployment) a verified signature is mandatory
 * for in-process activation, so an unsigned package from a trusted activation
 * host stays inert. This is opt-IN, never opt-OUT — the absence of the
 * (separate) require-signatures flag never re-opens the unsigned path.
 */
export function allowMarketplaceBootstrapTrust(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env[ALLOW_UNSIGNED_BOOTSTRAP_ENV] === "true";
}

function registryHostOf(registryUrl: string | null | undefined): string | null {
  if (!registryUrl) return null;
  try {
    return new URL(registryUrl).host.toLowerCase();
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// cinatra#6310 — the private test install of an agent proposal (maintainer
// decision of 2026-12-18).
//
// When a proposal is published to the local registry (cinatra#6332), that exact
// version is installed for its creator and the administrators only, so they can
// run it before the decision. Two facts live here, in a module with no heavy
// imports so the registry admission, the install pipeline and the run-scope
// guard can read them:
//
// 1. THE ADMISSION OF THE ONE INSTALL. A proposal's version carries no
//    instance-local publish record until it is approved (cinatra#6332), so the
//    registry listing hides it and the install pipeline refuses it for any
//    install. The test install is admitted for exactly one call: inside
//    `withProposalTestInstallAdmission`, and only for the package name, version
//    and sha512 integrity the proposal recorded. Nothing is written to the
//    publish record, so the version stays hidden from every listing and refused
//    for every other install (a member's personal install from the registry
//    included) before and after.
//
// 2. THE RECORD OF THE TEST INSTALL. One metadata value per package name names
//    the request, its creator, the organization, the version and the template
//    the install wrote. The run-scope guard admits a platform administrator to
//    a run of exactly that template (the install itself is personal to the
//    creator); nothing else reads it as a grant.
// ---------------------------------------------------------------------------

/** The exact bytes one test install may take: name, version and sha512 SRI. */
export type ProposalTestInstallProbe = {
  packageName: string;
  version: string;
  integrity: string;
};

const admission = new AsyncLocalStorage<ProposalTestInstallProbe>();

/** Run `fn` with the test install of exactly this package version admitted. */
export function withProposalTestInstallAdmission<T>(
  probe: ProposalTestInstallProbe,
  fn: () => Promise<T>,
): Promise<T> {
  return admission.run(Object.freeze({ ...probe }), fn);
}

/** Whether the running test install admits this version (name, version and the
 *  same sha512 token as the proposal recorded). False outside one. */
export async function proposalTestInstallAdmits(version: {
  packageName: string;
  version: string;
  integrity: string | null;
}): Promise<boolean> {
  const probe = admission.getStore();
  if (!probe || probe.packageName !== version.packageName || probe.version !== version.version) return false;
  const { sha512SriMatchesRecord } = await import("@cinatra-ai/registries");
  return sha512SriMatchesRecord(probe.integrity, version.integrity);
}

type VersionAdmission = (v: { packageName: string; version: string; integrity: string | null }) => Promise<boolean>;

/**
 * The registry admission with the running test install added: the version the
 * test install takes is admitted besides what `base` admits. Outside a test
 * install, and for a registry with no admission of its own (`null`), `base` is
 * returned as it is.
 */
export function withProposalTestInstallVersion(base: VersionAdmission | null): VersionAdmission | null {
  if (!base || !admission.getStore()) return base;
  return async (v) => (await proposalTestInstallAdmits(v)) || base(v);
}

/**
 * The install pipeline's reading of the instance's own registry, with the
 * running test install added: the version the test install takes reads as
 * published by this instance. Every other answer is returned unchanged (no
 * local registry, another scope, another version or other bytes).
 */
export async function withProposalTestInstallTrust<T extends { scope: string; publishedByThisInstance: boolean }>(
  local: T | null,
  probe: { packageName: string; version: string; integrity: string },
): Promise<T | null> {
  if (!local || local.publishedByThisInstance) return local;
  if (!probe.packageName.startsWith(`${local.scope}/`)) return local;
  return (await proposalTestInstallAdmits(probe)) ? { ...local, publishedByThisInstance: true } : local;
}

/** `instanceLocalRegistry` (the install pipeline's trust reading) through
 *  `withProposalTestInstallTrust`: unchanged outside a private test install. */
export async function instanceLocalRegistryWithProposalTest(probe: ProposalTestInstallProbe) {
  return withProposalTestInstallTrust(await instanceLocalRegistry(probe), probe);
}

// ---------------------------------------------------------------------------
// The record of a test install.
// ---------------------------------------------------------------------------

export type ProposalTestInstallRecord = {
  requestId: string;
  orgId: string;
  creatorId: string;
  packageName: string;
  packageVersion: string;
  /** The digest of the installed version's bytes: with the version, it tells one test install of a request from the next. */
  integrity: string;
  templateId: string;
  installedAt: string;
};

function recordKey(packageName: string): string {
  return `agent_creation_test_install:${packageName}`;
}

function isRecord(value: unknown): value is ProposalTestInstallRecord {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  // `templateId` is "" while the install runs (the record is written before it).
  return (
    ["requestId", "orgId", "creatorId", "packageName", "packageVersion", "integrity", "installedAt"].every(
      (k) => typeof v[k] === "string" && (v[k] as string).length > 0,
    ) && typeof v.templateId === "string"
  );
}

/** The test install recorded for this package name, or null. */
export async function readProposalTestInstall(packageName: string): Promise<ProposalTestInstallRecord | null> {
  const { readMetadataValueFromDatabase } = await import("@/lib/database");
  const value = readMetadataValueFromDatabase<unknown>(recordKey(packageName), null);
  return isRecord(value) && value.packageName === packageName ? value : null;
}

export async function writeProposalTestInstall(record: ProposalTestInstallRecord): Promise<void> {
  const { writeMetadataValueToDatabase } = await import("@/lib/database");
  writeMetadataValueToDatabase(recordKey(record.packageName), record);
}

export async function clearProposalTestInstall(packageName: string): Promise<void> {
  const { writeMetadataValueToDatabase } = await import("@/lib/database");
  writeMetadataValueToDatabase(recordKey(packageName), null);
}

/**
 * Whether a run of this template is admitted for a platform administrator
 * although the template is personal to another user: true only for the private
 * test install of a proposal, read from its record (same template, same
 * organization, owned by the proposal's creator). Fail-closed: an unreadable
 * record admits nothing.
 */
export async function proposalTestInstallAdmitsAdministrators(template: {
  id: string;
  packageName: string | null;
  orgId: string | null;
  ownerLevel: string | null;
  ownerId: string | null;
}): Promise<boolean> {
  if (!template.packageName || template.ownerLevel !== "user" || !template.ownerId || !template.orgId) return false;
  try {
    const record = await readProposalTestInstall(template.packageName);
    return (
      !!record &&
      record.templateId === template.id &&
      record.orgId === template.orgId &&
      record.creatorId === template.ownerId
    );
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// cinatra#6310 — a run of a private test install may only read (maintainer
// decision of 2026-12-18: a test on real data sends or publishes nothing
// without a click). On every road a run's tool call takes (the MCP boundary,
// which every model step, sub-agent step and chat tool call of the run passes,
// and the passthrough route of flow steps), only a tool marked read-only in the
// inventory is served; every other tool, core's own included, is refused unless
// a person released the call on the publish card. A standing "do not confirm"
// or "do not ask me again" consent never applies to such a run: whoever reads
// such a consent asks `runIsProposalTestInstall` first and refuses instead.
// ---------------------------------------------------------------------------

/** The code and the plain sentence a refused call of a test-install run is answered with. */
export const PROPOSAL_TEST_INSTALL_REFUSED = "proposal_test_install_refused";
export const PROPOSAL_TEST_INSTALL_REFUSED_SENTENCE =
  "This agent is a proposal installed only for a test, so in its runs it may only read; " +
  "any other call waits until a person releases it on the publish card.";

/**
 * Whether the run runs the private test install of a proposal (its template is
 * the one the record of a test install names). Throws when the run or its
 * template cannot be read or is not there: what the run runs is then unknown,
 * and the callers refuse (fail-closed).
 */
export async function runIsProposalTestInstall(runId: string): Promise<boolean> {
  const { readRunScopeRef, readAgentTemplateById } = await import("@cinatra-ai/agents/store");
  const ref = await readRunScopeRef(runId);
  if (!ref) throw new Error(`the run '${runId}' could not be read`);
  const template = await readAgentTemplateById(ref.templateId);
  if (!template) throw new Error(`the agent of the run '${runId}' could not be read`);
  // An agent without a package was never installed, so it is no test install.
  if (!template.packageName) return false;
  const record = await readProposalTestInstall(template.packageName);
  // A record still without its template (the install is in flight) counts too (fail-closed).
  return !!record && (record.templateId === template.id || record.templateId === "");
}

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
// BOOT-SAFE CONTRACT: both helpers are safe to call from the boot
// path (`instrumentation.node.ts` → `runtime-package-loader.ts`). They perform NO
// auth gate, NO database I/O, and have no `next build` page-data hazard.
// `trustedActivationHosts` reads ONLY `publicRegistryUrl` — a public, non-secret
// policy field — so it does NOT require the caller auth gate the broader
// `loadDeploymentRegistryConfig` consumers run (see the note in
// `deployment-registry-config.ts`). Any failure to read the config fails closed.

import "server-only";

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

/** What the install pipeline asks about the package it resolved (cinatra#6316). */
export type InstanceLocalRegistryProbe = { packageName: string; version: string; integrity: string };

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
 * and the resolved sha512 SRI; `instance-local-publishes.ts`).
 *
 * Install-time only, NOT boot-safe: it reads the instance identity and the
 * publish record. Fail-closed → `null` (no local registry): the deployment
 * registry config cannot be read (the marketplace host could not be told
 * apart), the local host IS the marketplace host, no identity, no namespace,
 * the first-party scope, or any failure. Never a hard-coded host.
 */
export async function instanceLocalRegistry(
  probe: InstanceLocalRegistryProbe,
): Promise<InstanceLocalRegistry | null> {
  try {
    const marketplaceHost = registryHostOf(loadDeploymentRegistryConfig().publicRegistryUrl);
    if (!marketplaceHost) return null;
    const { loadVerdaccioConfigForServer } = await import("@/lib/verdaccio-config");
    const { readInstanceIdentity } = await import("@/lib/instance-identity-store");
    const { FIRST_PARTY_PACKAGE_SCOPE } = await import("@cinatra-ai/registries");
    const host = registryHostOf((await loadVerdaccioConfigForServer()).registryUrl);
    if (!host || host === marketplaceHost) return null;
    const identity = readInstanceIdentity() as { vendorName?: string; instanceNamespace?: string } | null;
    const segment = identity?.vendorName ?? identity?.instanceNamespace ?? null;
    if (!segment || !/^[a-z0-9][a-z0-9._-]*$/i.test(segment) || `@${segment}` === FIRST_PARTY_PACKAGE_SCOPE) return null;
    const { readInstanceLocalPublishIntegrity } = await import("@/lib/instance-local-publishes");
    const recorded = readInstanceLocalPublishIntegrity(probe.packageName, probe.version);
    return { host, scope: `@${segment}`, publishedByThisInstance: recorded !== null && recorded === probe.integrity };
  } catch {
    return null;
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

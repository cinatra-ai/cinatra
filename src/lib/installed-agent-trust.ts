import "server-only";

// cinatra#6407 — is an agent INSTALLED here at a version that passed the
// install's trust check?
//
// The question a new agent's proposal (and its approval) asks about every agent
// its flow names (maintainer decision of 2026-12-19: a new agent may combine
// only agent extensions installed on this instance at an approved version, from
// the instance's own local registry or from the marketplace).
//
// Nothing here is a new trust rule. The answer reads the install record the
// install pipeline wrote and judges it with the pipeline's own classifier:
//   - the record: `resolveInstallAnchor` (through the default resolver), which
//     returns an anchor only for a live, finalized, real-pipeline install row;
//   - the verdict: `classifyExtensionTrust` with the factors the install
//     pipeline passes at install time (the recorded registry, the recorded
//     signature through `resolveSignatureVerdict`, the instance's own local
//     registry and its publish record through `instanceLocalRegistry`, the
//     operator-supplied origin, the deployment's activation hosts and the
//     bootstrap lever). `integrityVerified` is the recorded fact that the
//     pipeline verified the tarball against its integrity before it wrote the
//     record; the bytes on disk are re-verified by the loader, not here.
// A row the pipeline did not write (a bundled image row, a legacy dispatcher
// row) resolves no anchor and is therefore not taken as passed.

export type InstalledAgentTrust =
  | { state: "installed-trusted"; version: string | null; tier: "trusted-signed" | "trusted-bootstrap" }
  | { state: "installed-untrusted"; reason: string }
  | { state: "not-installed" };

type Deps = {
  readRows: (packageName: string) => Promise<
    Array<{ status: string; kind: string; organizationId: string | null }>
  >;
  resolveAnchor: (packageName: string, orgId: string) => Promise<InstallTrustAnchor | null>;
  classify: (anchor: InstallTrustAnchor, packageName: string) => Promise<{
    trusted: boolean;
    tier: string;
    reason: string;
  }>;
};

type InstallTrustAnchor = import("@/lib/extension-package-store").InstallTrustAnchor;

/**
 * The install's trust check over a recorded install: `classifyExtensionTrust`
 * with the factors the install pipeline passes at install time, read from the
 * install record (`anchor`).
 */
export async function classifyRecordedInstall(
  anchor: InstallTrustAnchor,
  packageName: string,
): Promise<{ trusted: boolean; tier: string; reason: string }> {
  const { classifyExtensionTrust } = await import("@/lib/extension-trust");
  const { resolveSignatureVerdict } = await import("@/lib/extension-signature");
  const { trustedActivationHosts, allowMarketplaceBootstrapTrust, instanceLocalRegistry } = await import(
    "@/lib/extension-trust-config"
  );
  const version = anchor.version ?? "";
  return classifyExtensionTrust({
    packageName,
    registryUrl: anchor.registryUrl,
    integrityVerified: true,
    persistedTrustDecision: anchor.trustDecision,
    signatureVerified: resolveSignatureVerdict({
      packageName,
      version,
      integrity: anchor.integrity,
      signature: anchor.signature ?? null,
      closureHash: anchor.closureHash ?? null,
    }),
    ...(anchor.operatorSuppliedOrigin ? { operatorSuppliedOrigin: true } : {}),
    trustedActivationHosts: trustedActivationHosts(),
    instanceLocalRegistry: await instanceLocalRegistry({ packageName, version, integrity: anchor.integrity }),
    allowMarketplaceBootstrapTrust: allowMarketplaceBootstrapTrust(),
  });
}

const defaultDeps: Deps = {
  readRows: async (packageName) => {
    const { readInstalledExtensionsByPackageName } = await import("@cinatra-ai/extensions/canonical-store");
    return (await readInstalledExtensionsByPackageName(packageName)).map((r) => ({
      status: r.status,
      kind: r.kind,
      organizationId: r.organizationId ?? null,
    }));
  },
  // The org's own row, else the workspace row (the effective install for this
  // org), else a row without an organization (exact scope NULL).
  resolveAnchor: async (packageName, orgId) => {
    const { makeDefaultInstallAnchorResolver } = await import("@/lib/extension-install-anchor");
    return (
      (await (await makeDefaultInstallAnchorResolver(orgId, "org-then-workspace"))(packageName)) ??
      (await (await makeDefaultInstallAnchorResolver(null, "exact-org"))(packageName))
    );
  },
  classify: classifyRecordedInstall,
};

/**
 * Whether `packageName` is installed as an agent for `orgId` (its own row, a
 * workspace row or a row without an organization) at a version whose install
 * record passes the install's trust check. Fail-closed: a read that throws is
 * reported as not passed, with the error as the reason.
 */
export async function readInstalledAgentTrust(
  packageName: string,
  orgId: string,
  deps: Partial<Deps> = {},
): Promise<InstalledAgentTrust> {
  try {
    const d: Deps = { ...defaultDeps, ...deps };
    const live = (await d.readRows(packageName)).filter(
      (r) =>
        (r.status === "active" || r.status === "locked") &&
        (r.organizationId === orgId || r.organizationId === null),
    );
    if (live.length === 0) return { state: "not-installed" };
    if (!live.some((r) => r.kind === "agent")) {
      return { state: "installed-untrusted", reason: "it is installed, but not as an agent" };
    }
    const anchor = await d.resolveAnchor(packageName, orgId);
    if (!anchor) {
      return {
        state: "installed-untrusted",
        reason: "its install record does not show an install that passed the trust check",
      };
    }
    if (anchor.kind && anchor.kind !== "agent") {
      return { state: "installed-untrusted", reason: "it is installed, but not as an agent" };
    }
    const verdict = await d.classify(anchor, packageName);
    if (!verdict.trusted || (verdict.tier !== "trusted-signed" && verdict.tier !== "trusted-bootstrap")) {
      return { state: "installed-untrusted", reason: `its install does not pass the trust check (${verdict.reason})` };
    }
    return { state: "installed-trusted", version: anchor.version ?? null, tier: verdict.tier };
  } catch (err) {
    return {
      state: "installed-untrusted",
      reason: `its install could not be checked (${err instanceof Error ? err.message : String(err)})`,
    };
  }
}

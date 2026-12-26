import "server-only";
import { createHash } from "node:crypto";

// The marketplace client comes through the one allowlisted factory core
// already has for its marketplace approval sources, never through a new import
// of the vendored client package (scripts/audit/marketplace-mcp-client-banned.mjs).
import type { createMarketplaceClient } from "@/lib/approvals/sources/marketplace-shared";
import { projectSubmitNotices, type SubmitNotice } from "@/lib/marketplace-submit-notices";
import { isExactVersion } from "@cinatra-ai/registries/src/version-compare";

/**
 * Sends one version of an extension of this instance to the marketplace for
 * review (cinatra#6601). The marketplace records a PENDING submission; a
 * reviewer approves or rejects it there, and only an approval makes the
 * version public. This module never changes the local visibility of the
 * extension and never publishes to the public registry.
 *
 * Only a package under this instance's own publish scope is sent: the scope
 * is checked before any tarball is read or any byte leaves the instance.
 *
 * The steps follow `cinatra extensions submit` (the CLI): the package name
 * `@<namespace>/<extension>` gives the namespace and the extension name, and
 * the exact tarball bytes give the sha256 digest, the size and the base64
 * payload. The tarball comes from the instance's private registry, where the
 * version was published before.
 *
 * The marketplace login is the one the vendor application steps use: the
 * environment token first, then the stored login of an attached instance
 * (`resolveConsumerOrVendorMarketplaceToken`).
 */

export type MarketplaceSubmitInput = {
  packageName: string;
  packageVersion: string;
  description?: string;
};

export type MarketplaceSubmitErrorCode =
  | "invalid-package-name"
  | "invalid-version"
  | "not-own-package"
  | "identity-not-configured"
  | "credentials-missing"
  | "registry-not-configured"
  | "tarball-unavailable"
  | "submit-failed";

export type MarketplaceSubmitResult =
  | {
      ok: true;
      submissionId: string;
      status: string;
      targetFinalIdentity: string;
      idempotentReplay: boolean;
      /** What the marketplace says about the accepted submission; absent when it says nothing. */
      notices?: SubmitNotice[];
    }
  | { ok: false; code: MarketplaceSubmitErrorCode };

export type MarketplaceSubmitTokenResult =
  | { ok: true; token: string }
  | { ok: false; code: "identity-not-configured" | "credentials-missing" };

export type MarketplaceSubmitRegistry =
  | {
      ok: true;
      /** The instance's own publish scope, e.g. "@acme". */
      ownScope: string;
      /** The exact tarball bytes of one version in the private registry. */
      fetchTarball: (input: { packageName: string; packageVersion: string }) => Promise<Buffer>;
    }
  | { ok: false; code: "registry-not-configured" };

type MarketplaceSubmitClient = Pick<
  ReturnType<typeof createMarketplaceClient>,
  "extensionSubmitForReview"
>;

export type MarketplaceSubmitDeps = {
  resolveToken: () => Promise<MarketplaceSubmitTokenResult>;
  resolveRegistry: () => Promise<MarketplaceSubmitRegistry>;
  createClient: (token: string) => MarketplaceSubmitClient | Promise<MarketplaceSubmitClient>;
};

const SCOPED_PACKAGE_NAME = /^@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/;

/** A concrete, strict semver version written without a prefix (no "v", no "="). */
function isPlainExactVersion(version: string): boolean {
  return /^[0-9]/.test(version) && isExactVersion(version);
}

/** `@acme/foo` -> `["@acme", "foo"]`; null when the name is not scoped. */
export function splitScopedPackageName(packageName: string): [string, string] | null {
  if (!SCOPED_PACKAGE_NAME.test(packageName)) return null;
  const slash = packageName.indexOf("/");
  return [packageName.slice(0, slash), packageName.slice(slash + 1)];
}

export const marketplaceSubmitDefaultDeps: MarketplaceSubmitDeps = {
  async resolveToken() {
    const { readInstanceIdentity } = await import("@/lib/instance-identity-store");
    const { resolveConsumerOrVendorMarketplaceToken, VendorCredentialsMissingError } =
      await import("@/lib/marketplace-credentials");
    const identity = readInstanceIdentity();
    if (!identity) return { ok: false, code: "identity-not-configured" };
    try {
      return { ok: true, token: resolveConsumerOrVendorMarketplaceToken(identity) };
    } catch (err) {
      if (err instanceof VendorCredentialsMissingError) {
        return { ok: false, code: "credentials-missing" };
      }
      throw err;
    }
  },
  async resolveRegistry() {
    const { resolvePublishDestination, PublishDestinationNotConfiguredError } = await import(
      "./destination-resolver"
    );
    const { DeploymentRegistryConfigNotConfiguredError } = await import(
      "@/lib/deployment-registry-config"
    );
    let config: Awaited<ReturnType<typeof resolvePublishDestination>>;
    try {
      config = await resolvePublishDestination("private");
    } catch (err) {
      // A production instance without a deployment registry config throws
      // before any visibility branch (the resolver rethrows the loader error).
      if (
        err instanceof PublishDestinationNotConfiguredError ||
        err instanceof DeploymentRegistryConfigNotConfiguredError
      ) {
        return { ok: false, code: "registry-not-configured" };
      }
      throw err;
    }
    return {
      ok: true,
      ownScope: config.packageScope,
      async fetchTarball(input) {
        const { fetchExtensionTarballBytes } = await import("@cinatra-ai/registries");
        const { bytes } = await fetchExtensionTarballBytes(input, config);
        return bytes;
      },
    };
  },
  async createClient(token) {
    const { createMarketplaceClient } = await import("@/lib/approvals/sources/marketplace-shared");
    return createMarketplaceClient(token);
  },
};

export async function submitExtensionForMarketplaceReview(
  input: MarketplaceSubmitInput,
  deps: MarketplaceSubmitDeps = marketplaceSubmitDefaultDeps,
): Promise<MarketplaceSubmitResult> {
  const packageName = input.packageName.trim();
  const packageVersion = input.packageVersion.trim();
  const parts = splitScopedPackageName(packageName);
  if (!parts) return { ok: false, code: "invalid-package-name" };
  if (!isPlainExactVersion(packageVersion)) return { ok: false, code: "invalid-version" };
  const [namespace, extensionName] = parts;

  // Ownership before anything is read or sent: only this instance's own scope.
  const registry = await deps.resolveRegistry();
  if (!registry.ok) return registry;
  if (namespace !== registry.ownScope) return { ok: false, code: "not-own-package" };

  const token = await deps.resolveToken();
  if (!token.ok) return token;

  let bytes: Buffer;
  try {
    bytes = await registry.fetchTarball({ packageName, packageVersion });
  } catch (err) {
    console.error(
      "[marketplace-submit] tarball fetch failed:",
      err instanceof Error ? err.message : String(err),
    );
    return { ok: false, code: "tarball-unavailable" };
  }
  const description = input.description?.trim();
  try {
    const client = await deps.createClient(token.token);
    const out = await client.extensionSubmitForReview({
      namespace,
      extension_name: extensionName,
      version: packageVersion,
      artifact_digest_sha256: createHash("sha256").update(bytes).digest("hex"),
      artifact_size_bytes: bytes.byteLength,
      tarball_base64: bytes.toString("base64"),
      ...(description ? { description } : {}),
    });
    const notices = projectSubmitNotices(out.notices);
    return {
      ok: true,
      submissionId: out.submission_id,
      status: out.status,
      targetFinalIdentity: out.target_final_identity,
      idempotentReplay: out.idempotent_replay,
      ...(notices ? { notices } : {}),
    };
  } catch (err) {
    console.error(
      "[marketplace-submit] extension_submit_for_review failed:",
      err instanceof Error ? err.message : String(err),
    );
    return { ok: false, code: "submit-failed" };
  }
}

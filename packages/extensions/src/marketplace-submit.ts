import "server-only";
import { createHash } from "node:crypto";

import type { MarketplaceMcpClient } from "@cinatra-ai/marketplace-mcp-client";
import { createHttpMarketplaceMcpClient } from "@cinatra-ai/marketplace-mcp-client/http-client";

/**
 * Sends one version of an extension of this instance to the marketplace for
 * review (cinatra#6601). The marketplace records a PENDING submission; a
 * reviewer approves or rejects it there, and only an approval makes the
 * version public. This module never changes the local visibility of the
 * extension and never publishes to the public registry.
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
    }
  | { ok: false; code: MarketplaceSubmitErrorCode };

export type MarketplaceSubmitTokenResult =
  | { ok: true; token: string }
  | { ok: false; code: "identity-not-configured" | "credentials-missing" };

export type MarketplaceSubmitTarballResult =
  | { ok: true; bytes: Buffer }
  | { ok: false; code: "registry-not-configured" | "tarball-unavailable" };

export type MarketplaceSubmitDeps = {
  resolveToken: () => Promise<MarketplaceSubmitTokenResult>;
  fetchTarball: (input: {
    packageName: string;
    packageVersion: string;
  }) => Promise<MarketplaceSubmitTarballResult>;
  createClient: (token: string) => Pick<MarketplaceMcpClient, "extensionSubmitForReview">;
};

const SCOPED_PACKAGE_NAME = /^@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/;
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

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
  async fetchTarball(input) {
    const { resolvePublishDestination, PublishDestinationNotConfiguredError } = await import(
      "./destination-resolver"
    );
    const { fetchExtensionTarballBytes } = await import("@cinatra-ai/registries");
    let config: Awaited<ReturnType<typeof resolvePublishDestination>>;
    try {
      config = await resolvePublishDestination("private");
    } catch (err) {
      if (err instanceof PublishDestinationNotConfiguredError) {
        return { ok: false, code: "registry-not-configured" };
      }
      throw err;
    }
    try {
      const { bytes } = await fetchExtensionTarballBytes(input, config);
      return { ok: true, bytes };
    } catch (err) {
      console.error(
        "[marketplace-submit] tarball fetch failed:",
        err instanceof Error ? err.message : String(err),
      );
      return { ok: false, code: "tarball-unavailable" };
    }
  },
  createClient(token) {
    return createHttpMarketplaceMcpClient({ token });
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
  if (!SEMVER.test(packageVersion)) return { ok: false, code: "invalid-version" };
  const [namespace, extensionName] = parts;

  const token = await deps.resolveToken();
  if (!token.ok) return token;

  const tarball = await deps.fetchTarball({ packageName, packageVersion });
  if (!tarball.ok) return tarball;

  const bytes = tarball.bytes;
  const description = input.description?.trim();
  const client = deps.createClient(token.token);
  try {
    const out = await client.extensionSubmitForReview({
      namespace,
      extension_name: extensionName,
      version: packageVersion,
      artifact_digest_sha256: createHash("sha256").update(bytes).digest("hex"),
      artifact_size_bytes: bytes.byteLength,
      tarball_base64: bytes.toString("base64"),
      ...(description ? { description } : {}),
    });
    return {
      ok: true,
      submissionId: out.submission_id,
      status: out.status,
      targetFinalIdentity: out.target_final_identity,
      idempotentReplay: out.idempotent_replay,
    };
  } catch (err) {
    console.error(
      "[marketplace-submit] extension_submit_for_review failed:",
      err instanceof Error ? err.message : String(err),
    );
    return { ok: false, code: "submit-failed" };
  }
}

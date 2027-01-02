import "server-only";
import { createHash } from "node:crypto";
import * as tar from "tar";

// The marketplace client comes through the one allowlisted factory core
// already has for its marketplace approval sources, never through a new import
// of the vendored client package (scripts/audit/marketplace-mcp-client-banned.mjs).
import type { createMarketplaceClient } from "@/lib/approvals/sources/marketplace-shared";
import { findUnevenPart } from "@/lib/extension-materialization-plan-executor";
import { projectSubmitFailure } from "@/lib/marketplace-submit-failure";
import { projectSubmitNotices, type SubmitNotice } from "@/lib/marketplace-submit-notices";
import {
  CATALOG_PACKUMENT_TIMEOUT_MS, pickSha512Sri, resolveExtensionDistIntegrity, sha512SriMatchesRecord,
} from "@cinatra-ai/registries";
import {
  isValidVersionRange,
  maxSatisfyingVersion,
} from "@cinatra-ai/registries/src/version-compare";
import { isInstallBlockingEdge } from "./dependency-closure";
import { isPlainExactVersion } from "./screens/extension-settings-model";
import { parseManifestDependencyEdges, versionConstraintToRange } from "./manifest-dependencies";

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
 * The marketplace login is the key of the instance's connection when it is
 * connected (`submissionLogin`). Else it is the one the vendor application steps
 * use: the environment token first, then the stored login of an attached
 * instance (`resolveConsumerOrVendorMarketplaceToken`).
 */

export type MarketplaceSubmitInput = {
  packageName: string;
  packageVersion: string;
  description?: string;
};

type DependencyFailure = {
  ok: false;
  code: "dependency-lookup-failed" | "dependency-missing";
  packageName: string;
  message: string;
};

export type MarketplaceSubmitErrorCode =
  | DependencyFailure["code"]
  | "invalid-manifest"
  | "invalid-package-name"
  | "invalid-version"
  | "not-own-package"
  | "identity-not-configured"
  | "credentials-missing"
  | "registry-not-configured"
  | "tarball-unavailable"
  | "installed-contents-unknown"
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
  | DependencyFailure
  | { ok: false; code: "submit-failed"; message: string }
  | { ok: false; code: Exclude<MarketplaceSubmitErrorCode, DependencyFailure["code"] | "submit-failed"> };

export type MarketplaceSubmitTokenResult =
  | { ok: true; token: string }
  | { ok: false; code: "identity-not-configured" | "credentials-missing" }
  | { ok: false; code: "submit-failed"; message: string };

export type MarketplaceSubmitRegistry =
  | {
      ok: true;
      /** The instance's own publish scope, e.g. "@acme". */
      ownScope: string;
      resolveIntegrity: (input: MarketplaceSubmitInput) => Promise<string>;
      /** The exact tarball bytes of one version in the private registry. */
      fetchTarball: (input: { packageName: string; packageVersion: string }) => Promise<Buffer>;
    }
  | { ok: false; code: "registry-not-configured" };

type MarketplaceSubmitClient = Pick<
  ReturnType<typeof createMarketplaceClient>,
  "extensionSubmitForReview" | "extensionSubmissionListSelf" | "extensionGet"
>;

export type MarketplaceSubmitDeps = {
  resolveToken: () => Promise<MarketplaceSubmitTokenResult>;
  resolveRegistry: () => Promise<MarketplaceSubmitRegistry>;
  createClient: (token: string) => MarketplaceSubmitClient | Promise<MarketplaceSubmitClient>;
};

const SCOPED_PACKAGE_NAME = /^@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/;

/** False on a refusal; else whether at least one install record was compared. */
async function matchesInstalledContents(packageName: string, packageVersion: string, integrity: string) {
  try {
    let compared = false;
    const { readInstalledExtensionsByPackageName } = await import("./canonical-store");
    for (const row of await readInstalledExtensionsByPackageName(packageName)) {
      if (row.kind !== "artifact" && row.kind !== "skill") continue;
      const { source, status } = row;
      const version = source.type === "verdaccio" || source.type === "bundled" ? source.version : row.version;
      if (version !== packageVersion) continue;
      if (status !== "active" && status !== "locked") return false;
      if (!("integrity" in source) || !sha512SriMatchesRecord(source.integrity, integrity)) return false;
      // Default versions share a journal namespace, so a finalized op alone can belong to an older install.
      // The active digest is the hex sha512 of the installed archive: it must be that of the sent bytes.
      const sri = pickSha512Sri(integrity);
      if (!sri || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(sri)) return false;
      const sentDigest = Buffer.from(sri.slice("sha512-".length), "base64").toString("hex");
      if (!("activeDigest" in source) || source.activeDigest !== sentDigest) return false;
      const { readInstallOpForVersion } = await import("@/lib/extension-install-ops");
      const { selectActiveDigest } = await import("@/lib/extension-install-anchor");
      const namespace = row.isDefault === false ? row.version : "0.0.0";
      if (!namespace) return false;
      const op = await readInstallOpForVersion(packageName, row.organizationId ?? null, namespace);
      if (op?.phase !== "finalized") return false;
      if (!selectActiveDigest({ activeDigest: source.activeDigest, journalDigest: op.digest }).ok) return false;
      compared = true;
    }
    return compared ? "compared" : "no-record";
  } catch {
    return false;
  }
}

export async function canSubmitInstalledContents(input: MarketplaceSubmitInput): Promise<boolean> {
  const check = marketplaceSubmitDefaultDeps.resolveRegistry().then(async (registry) => {
    if (!registry.ok || splitScopedPackageName(input.packageName)?.[0] !== registry.ownScope) return false;
    // A record can be updated or removed after the page loaded it: without a compared record nothing is known.
    const integrity = await registry.resolveIntegrity(input);
    return (await matchesInstalledContents(input.packageName, input.packageVersion, integrity)) === "compared";
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), CATALOG_PACKUMENT_TIMEOUT_MS);
  });
  return Promise.race([check, timeout]).catch(() => false).finally(() => clearTimeout(timer));
}

/** `@acme/foo` -> `["@acme", "foo"]`; null when the name is not scoped. */
export function splitScopedPackageName(packageName: string): [string, string] | null {
  if (!SCOPED_PACKAGE_NAME.test(packageName)) return null;
  const slash = packageName.indexOf("/");
  return [packageName.slice(0, slash), packageName.slice(slash + 1)];
}

function errorCode(err: unknown): string | number {
  const { refusal, httpStatus } = (err ?? {}) as { refusal?: { code?: unknown }; httpStatus?: unknown };
  const code = refusal?.code;
  if (typeof code === "string" && code.length <= 100 && /^(cinatra\.|ability_)[a-z0-9_]+$/.test(code)) {
    return code;
  }
  return typeof httpStatus === "number" && Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599
    ? httpStatus
    : "unknown";
}

// List the archive in memory. Only the single regular manifest is buffered.
async function readNeededVersions(bytes: Buffer, packageName: string) {
  let source: Uint8Array | undefined;
  await tar.t({
    strict: true,
    input: bytes,
    async onEntry(entry) {
      if (entry.path !== "package/package.json") return;
      if (source || entry.type !== "File" || entry.size > 1024 * 1024 || entry.size <= 0) {
        throw new Error("Invalid package manifest");
      }
      source = await entry.bytes();
    },
  });
  const uneven = await findUnevenPart(bytes);
  if (uneven) throw new Error(`The archive has ${uneven}`);
  const manifest = JSON.parse(Buffer.from(source ?? []).toString("utf8"));
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return null;
  const { edges } = parseManifestDependencyEdges(manifest, { packageName });
  const needed: { name: string; value: string; exact: boolean }[] = [];
  for (const edge of edges) {
    if (!isInstallBlockingEdge(edge)) continue;
    const { packageName: name, versionConstraint } = edge;
    if (!SCOPED_PACKAGE_NAME.test(name) || versionConstraint.kind === "git-ref") return null;
    const value = versionConstraintToRange(versionConstraint);
    const exact = isPlainExactVersion(value);
    if (!exact && (
      versionConstraint.kind === "exact" || Buffer.byteLength(value) > 1024 || !isValidVersionRange(value)
    )) {
      return null;
    }
    needed.push({ name, value, exact });
  }
  return needed;
}

type Submissions = Awaited<ReturnType<MarketplaceSubmitClient["extensionSubmissionListSelf"]>>["submissions"];

async function ownSubmissions(client: MarketplaceSubmitClient) {
  const rows: Submissions = [];
  const limit = 100;
  for (let offset = 0; ; offset += limit) {
    const { submissions } = await client.extensionSubmissionListSelf({ limit, offset });
    rows.push(...submissions);
    if (submissions.length < limit) return rows;
  }
}

async function resolveRange(client: MarketplaceSubmitClient, rows: Submissions, name: string, range: string) {
  const published: string[] = [];
  const waiting: string[] = [];
  // The HTTP client maps missing packages to latestVersion: null. The mock throws 404.
  let latest: string | null = null;
  try {
    latest = (await client.extensionGet({ packageName: name })).latestVersion;
  } catch (err) {
    if ((err as { httpStatus?: unknown } | null)?.httpStatus !== 404) throw err;
  }
  let latestApproved = false;
  for (const { namespace, extension_name, version, status } of rows) {
    if (`${namespace}/${extension_name}` !== name || !isPlainExactVersion(version)) continue;
    if (status === "promoted") published.push(version);
    if (status === "approved" || status === "pending") waiting.push(version);
    if (status === "approved" && version === latest) latestApproved = true;
  }
  if (latest && !latestApproved && isPlainExactVersion(latest)) published.push(latest);
  return maxSatisfyingVersion(published, range) ?? maxSatisfyingVersion(waiting, range);
}

export const marketplaceSubmitDefaultDeps: MarketplaceSubmitDeps = {
  async resolveToken() {
    const { readInstanceIdentity } = await import("@/lib/instance-identity-store");
    const { resolveConsumerOrVendorMarketplaceToken, VendorCredentialsMissingError } =
      await import("@/lib/marketplace-credentials");
    const { submissionLogin, MarketplaceConnectionUnusableError } = await import("@/lib/marketplace-connection");
    const identity = readInstanceIdentity();
    if (!identity) return { ok: false, code: "identity-not-configured" };
    try {
      return { ok: true, token: submissionLogin(() => resolveConsumerOrVendorMarketplaceToken(identity)) };
    } catch (err) {
      if (err instanceof MarketplaceConnectionUnusableError) {
        console.error("[marketplace-submit] the marketplace connection cannot be used");
        return { ok: false, code: "submit-failed", message: projectSubmitFailure(err).message };
      }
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
      resolveIntegrity: async (input) => (await resolveExtensionDistIntegrity(input, config)).integrity,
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
    console.error("[marketplace-submit] tarball fetch failed:", errorCode(err));
    return { ok: false, code: "tarball-unavailable" };
  }
  const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
  if (!await matchesInstalledContents(packageName, packageVersion, integrity)) {
    return { ok: false, code: "installed-contents-unknown" };
  }
  const needed = await readNeededVersions(bytes, packageName).catch(() => null);
  if (!needed) return { ok: false, code: "invalid-manifest" };
  const description = input.description?.trim();
  try {
    const client = await deps.createClient(token.token);
    const identities: string[] = [];
    let rows: Submissions | undefined;
    for (const { name, value, exact } of needed) {
      let version: string | null = value;
      if (!exact) {
        try {
          rows ??= await ownSubmissions(client);
          version = await resolveRange(client, rows, name, value);
        } catch (err) {
          console.error("[marketplace-submit] needed extension lookup failed:", errorCode(err));
          return {
            ok: false, code: "dependency-lookup-failed", packageName: name,
            message: `Could not look up ${name} in the marketplace.`,
          };
        }
        if (!version) {
          return {
            ok: false, code: "dependency-missing", packageName: name,
            message: `Submit a matching version of ${name} first.`,
          };
        }
      }
      identities.push(`${name}@${version}`);
    }
    const out = await client.extensionSubmitForReview({
      namespace,
      extension_name: extensionName,
      version: packageVersion,
      artifact_digest_sha256: createHash("sha256").update(bytes).digest("hex"),
      artifact_size_bytes: bytes.byteLength,
      tarball_base64: bytes.toString("base64"),
      ...(identities.length ? { deps: identities } : {}),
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
    console.error("[marketplace-submit] extension_submit_for_review failed:", errorCode(err));
    return { ok: false, code: "submit-failed", message: projectSubmitFailure(err).message };
  }
}

// -----------------------------------------------------------------------------
// Read/write helper for the `cinatra.metadata` row keyed "instance_identity".
// The row is the single source of truth for instance namespace plus encrypted
// Verdaccio credentials.
//
// Back-compat field mapping:
//   vendorName → instanceNamespace
//   oldVendorNames → oldInstanceNamespaces
//   instanceDisplayName stores the human-readable display name.
//
// Back-compat read shim: rows that still contain a "vendorName" key are
// transparently mapped to the current shape. Once a write happens, the row is
// persisted with the current keys.
//
// Pattern mirrors `openai-connection-store.ts` — single metadata key, JSON
// payload, in-process cache invalidation on every write.
//
// Cache split rationale: `invalidateInstanceIdentityCache` lives in a SEPARATE
// module (`@/lib/instance-identity-cache`) so vitest can
// `vi.mock("@/lib/instance-identity-cache", ...)` and reliably spy on the
// invalidation call. Same-module mocking is unreliable in vitest, hence the
// split. Consumers that need to invalidate the cache directly should import
// it from the cache module — this file does NOT re-export it.
// -----------------------------------------------------------------------------

import { randomBytes, randomUUID } from "node:crypto";
import {
  getPostgresConnectionString,
  postgresSchema,
  readMetadataValueFromDatabase,
  writeMetadataValueToDatabase,
  readRawMetadataStringFromDatabase,
  compareAndSwapMetadataValueFromDatabase,
} from "@/lib/database";
// Cache lives in a SEPARATE module so vi.mock can spy on the call without
// same-module mocking unreliability.
import {
  invalidateInstanceIdentityCache,
  readInstanceIdentityCacheEntry,
  storeInstanceIdentityCacheEntry,
} from "@/lib/instance-identity-cache";
import { decryptSecret, encryptSecret } from "@/lib/instance-secrets";
import { withInstanceIdentityWriteLock } from "@/lib/instance-identity-write-lock";
import {
  casUpdateInstanceIdentityRow,
  type InstanceIdentityCasDeps,
  type InstanceIdentityCasOutcome,
} from "@/lib/instance-identity-cas";
import { quotePostgresIdentifier, runPostgresQueriesSync } from "@/lib/postgres-sync";

// -----------------------------------------------------------------------------
// Instance-attach proof-of-ownership secret.
//
// The plaintext is base64url(crypto.randomBytes(32)) — 256 bits of entropy
// expressed as a 43-character URL-safe string. Encrypted at rest under the
// existing AES-256-GCM helper with the AAD below; sent decrypted to the
// marketplace `instance_attach_self` ability only at attach/re-attach time.
// The marketplace stores ONLY sha256(secret) on
// `cinatra_instance_principals.attach_secret_hash`.
// -----------------------------------------------------------------------------
export const INSTANCE_ATTACH_SECRET_AAD = "consumer.instance-attach-secret";

// -----------------------------------------------------------------------------
// Partitioned-credential AADs. Each credential category uses its own AAD so a
// stored-field swap (e.g. someone renaming
// `consumerAttachment.marketplaceTokenCiphertext` to `tokenCiphertext`)
// cannot decrypt successfully into a wrong-context bearer.
// -----------------------------------------------------------------------------
export const CONSUMER_MARKETPLACE_TOKEN_AAD = "consumer.marketplace.token";
export const CONSUMER_VERDACCIO_TOKEN_AAD = "consumer.verdaccio.token";

/**
 * Derived vendor application state. Optional on the type for back-compat
 * with rows that pre-date the consumer/vendor split; mirrors
 * `cinatra_namespace_reservations.status` with this collapsing mapping:
 *
 *   "applied"   → "applied"   (locking — rename gate blocks)
 *   "approved"  → "approved"  (locking — rename gate blocks)
 *   "rejected"  → "rejected"  (NON-locking — operator can re-apply)
 *   "cancelled" → "none"
 *   "reset"     → "none"
 *
 * Rename-gate locking set = `{applied, approved}`. Rename-gate enforcement
 * lives in the vendor-application lifecycle work; this is a type-only
 * contract here.
 */
export type VendorState = "none" | "applied" | "approved" | "rejected";

/**
 * Marketplace consumer attachment state. Populated by a boot-time
 * `ensureMarketplaceAttachment` once the marketplace mints the consumer-tier
 * token via `instance_attach_self`. Both bearer ciphertexts use partitioned
 * AADs (see {@link CONSUMER_MARKETPLACE_TOKEN_AAD} +
 * {@link CONSUMER_VERDACCIO_TOKEN_AAD}).
 *
 * The Verdaccio read-token fields are OPTIONAL (staging). When gatekept install
 * is enabled, the marketplace no longer mints a deployment-wide Verdaccio read
 * token (install reads route through the broker via per-install grants), and the
 * one-shot scrub migration removes any previously-stored read-token fields. A
 * consumer attachment WITHOUT these fields is therefore a valid, intended shape
 * under the gatekept-install flag — not corruption. The marketplace consumer
 * bearer (`marketplaceToken*`) remains REQUIRED: it authenticates the
 * `extension_install_authorize` ability call that yields each grant.
 */
export type ConsumerAttachment = {
  /** Snapshot of the identity's instanceId at the time of first attach. */
  instanceIdAtAttach: string;
  attachedAt: string;
  lastRefreshedAt: string;
  marketplaceUsername: string;
  verdaccioUsername: string;
  marketplaceTokenCiphertext: string;
  marketplaceTokenIv: string;
  marketplaceTokenAlgo: "aes-256-gcm";
  /**
   * Encrypted deployment-wide Verdaccio read token. OPTIONAL: absent on
   * gatekept-install deployments (the broker holds the registry read credential;
   * the instance never receives a direct read token) and after the one-shot
   * scrub migration. Present on legacy direct-read deployments.
   */
  verdaccioReadTokenCiphertext?: string;
  verdaccioReadTokenIv?: string;
  verdaccioReadTokenAlgo?: "aes-256-gcm";
};

/** AAD of every key of a marketplace connection (marketplace#519). */
export const MARKETPLACE_CONNECTION_KEY_AAD = "marketplace.connection.key";

/** One key of a connection, encrypted, with the id the marketplace gave it. */
export type MarketplaceConnectionKey = {
  connectionId: string;
  keyCiphertext: string;
  keyIv: string;
  keyAlgo: "aes-256-gcm";
};

/** What the marketplace tells about an active connection. */
export type MarketplaceConnectionDetails = {
  accountName: string;
  vendorState: "none" | "applied" | "approved" | "suspended" | "rejected";
  vendorNamespace: string | null;
  connectedAt: string;
};

/**
 * The connection of this instance to an account on the marketplace. Written
 * only by {@link updateMarketplaceConnection}.
 */
export type MarketplaceConnection = {
  active: (MarketplaceConnectionKey & MarketplaceConnectionDetails) | null;
  /** Stored, not yet known to be activated. */
  pending: MarketplaceConnectionKey | null;
  /** Keys that are no longer used and still have to be ended. */
  replaced: MarketplaceConnectionKey[];
  /** Changed by every start and end, so that a write that read the record before one fails. */
  changed?: string;
};

// UUIDv4 — the version nibble is pinned to `4` because `randomUUID()` always
// emits v4. Validation rejects v1/v3/v5 / non-UUID corruption hard.
const UUID_V4_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const DURABLE_FIELD_NAMES = [
  "instanceId",
  "instanceAttachSecretCiphertext",
  "instanceAttachSecretIv",
  "instanceAttachSecretAlgo",
  // Consumer-attachment + derived vendor state — durable fields preserved by
  // the merge loop. Once the boot-time `ensureMarketplaceAttachment` hook
  // populates these, stale-snapshot writes from any caller must not clobber
  // them. The merge loop treats `undefined` as missing; a partial or empty
  // object from the caller is intentional and writes through.
  "consumerAttachment",
  "vendorState",
  "vendorScope",
  "vendorApplicationId",
  "vendorApplicationAppliedAt",
  "vendorApplicationRepairStuckAt",
  "vendorApplicationPersistNonce",
] as const;

// -----------------------------------------------------------------------------
// Public type for the persisted instance identity payload.
// -----------------------------------------------------------------------------

export type InstanceIdentity = {
  /** Machine-readable namespace ("vendor name" in registry/npm terms). */
  instanceNamespace: string;
  /** Human-readable display name shown wherever this Cinatra instance is referenced. */
  instanceDisplayName: string;
  /**
   * Stable machine identifier (UUIDv4) — generated once at identity creation
   * (setup wizard mode a/b/c) or backfilled at first post-upgrade boot via
   * {@link ensureInstanceId}. Survives `instanceNamespace` rename. The
   * marketplace `instance_attach_self` ability binds the consumer principal
   * to this UUID. NEVER exposed in UI.
   *
   * Optional in the type only for back-compat reads of legacy identity rows
   * predating the consumer/vendor split; once `ensureInstanceId()` resolves
   * it is guaranteed present. Use
   * {@link readInstanceIdentityRequiringInstanceId} for the narrowed type
   * that asserts presence.
   */
  instanceId?: string;
  /**
   * Encrypted instance-attach proof-of-ownership secret. Decrypted via
   * {@link decryptInstanceAttachSecret} only at attach/re-attach call sites;
   * never logged, never returned through any UI surface. The marketplace
   * stores only sha256(plaintext).
   */
  instanceAttachSecretCiphertext?: string;
  instanceAttachSecretIv?: string;
  instanceAttachSecretAlgo?: "aes-256-gcm";
  /**
   * Marketplace consumer attachment state. Populated by the boot hook AFTER
   * `instance_attach_self` runs. Absent on fresh installs pre-attach and on
   * pre-split legacy vendor identities (their bearer lives in the top-level
   * `tokenCiphertext` slot).
   */
  consumerAttachment?: ConsumerAttachment;
  /** See {@link MarketplaceConnection}; `null` after an end. */
  marketplaceConnection?: MarketplaceConnection | null;
  /**
   * Vendor application state. See {@link VendorState}. Type-only contract
   * here; the rename gate (vendor-application lifecycle work) reads this.
   */
  vendorState?: VendorState;
  /**
   * Proposed vendor scope captured at application time. Canonical form:
   * npm-scope notation `"@scope"` (NOT raw "scope"). Set by the cinatra-side
   * vendor-application action; mirrored from the cm-side reservation row.
   */
  vendorScope?: string | null;
  /**
   * cm-side application id for cross-reference.
   */
  vendorApplicationId?: string | null;
  /**
   * ISO timestamp of when THIS instance opened its current vendor application
   * (the "apply" moment). Stamped by `applyVendorApplicationAction` in the same
   * persist-first write that sets `vendorState: "applied"`, backfilled by the
   * status-refresh action, and cleared on cancel. It exists because the remote
   * self-status endpoint (`vendorApplicationStatus`) carries no applied/submitted
   * timestamp — only `decided_at`, which is null precisely while the application
   * is still `applied`. The unified approvals/notifications feed (cinatra#1555)
   * sorts the pending vendor-application row by this value; without it the row
   * shipped an unsortable empty `createdAt`. Durable (preserved by the merge
   * loop); a concrete `null` clears it.
   */
  vendorApplicationAppliedAt?: string | null;
  /**
   * ISO timestamp recorded when the marketplace reports this instance's
   * vendor application as terminally stuck in recovery (the recovery-attempt
   * cap was exhausted). While set, the reconcile worker stops driving
   * `vendor_application_complete_recovery` for this application — it would
   * only keep hammering a dead saga. The flag is tied to a specific
   * `vendorApplicationId`: it MUST be cleared whenever `vendorApplicationId`
   * changes (a fresh application must not inherit a stale stuck flag) or
   * `vendorState` becomes anything other than `"applied"` (an approved /
   * cancelled / reset application has no in-flight recovery to be stuck on).
   */
  vendorApplicationRepairStuckAt?: string | null;
  /**
   * Per-invocation ownership nonce for the PERSIST-FIRST vendor-application
   * marker (cinatra#468). `applyVendorApplicationAction` writes a fresh UUID
   * here when it stamps the transient "applied" marker before the cm call, and
   * every committing path (cm-success, cancel) clears it to a concrete value.
   * The rollback only reverts the marker while this nonce still equals the one
   * it stamped — and performs the clear as an atomic compare-and-swap — so a
   * concurrent cm-success can never have its real reservation marker erased,
   * regardless of whether `vendorScope` coincidentally matched. Null/absent on
   * any row not mid-stamp; unrelated writers preserve it (it is overwritten by
   * the next fresh application's stamp).
   */
  vendorApplicationPersistNonce?: string | null;
  tokenCiphertext?: string;
  tokenIv?: string;
  tokenAlgo?: "aes-256-gcm";
  /** ISO timestamp of when the registry token was last set via setInstanceTokenAction.
   *  Null when the value is absent on back-compat rows. */
  tokenUpdatedAt?: string | null;
  passwordCiphertext?: string;
  passwordIv?: string;
  registryUrl?: string;
  firstPublishedAt: string | null;
  createdAt: string;
  /** Audit log of namespaces this instance has been published under. */
  oldInstanceNamespaces?: Array<{
    name: string;
    frozenAt: string;
    lastTokenCiphertext: string;
    lastTokenIv: string;
  }>;
  /** Cinatra Network connection state. Superseded by `registries.remote.status` — preserved for back-compat reads. */
  registryStatus?: "pending" | "connected" | null;
  /** Superseded by `registries.remote.contactEmail` — preserved for back-compat reads. */
  registryContactEmail?: string | null;
  /** Superseded by `registries.remote.requestedAt` — preserved for back-compat reads. */
  registryRequestedAt?: string | null;
  /**
   * Multi-registry connection slots. The operator can configure both a local
   * Verdaccio (e.g. http://127.0.0.1:4873) and the remote Cinatra Network
   * (registry.cinatra.ai) independently. Each slot is independently encrypted
   * with `aad="vendor.token"` via `encryptSecret`.
   *
   * On first read, if `registries` is undefined and the legacy top-level
   * `tokenCiphertext` / `registryUrl` are populated, the read shim seeds
   * either `local` or `remote` based on the registryUrl pattern (loopback →
   * local; everything else → remote).
   *
   * Some downstream consumers (publish/install) still read from the legacy
   * top-level fields, so those fields remain part of the payload contract.
   */
  registries?: {
    local?: RegistryConnection | null;
    remote?: RemoteRegistryConnection | null;
  };
};

export type RegistryConnection = {
  /** Registry base URL — e.g. http://127.0.0.1:4873 (local) or https://registry.cinatra.ai (remote). */
  url: string;
  tokenCiphertext: string;
  tokenIv: string;
  tokenAlgo: "aes-256-gcm";
  /** ISO timestamp when this slot's token was last set. */
  tokenUpdatedAt?: string | null;
  /** Remote-only access-request lifecycle. Local registries are paste-and-save (no request flow). */
  status?: "pending" | "connected";
  /** Remote-only — email collected on the access-request form. */
  contactEmail?: string;
  /** Remote-only — ISO timestamp when the access request was submitted. */
  requestedAt?: string;
};

/**
 * Remote registry connection metadata.
 *
 * The cinatra app DB stores ONLY non-secret metadata for the remote (Cinatra
 * Network) registry slot. The npm token and the temporary `requestSecret`
 * live in Nango credentials; this row never carries `tokenCiphertext` /
 * `tokenIv` / `tokenAlgo`. Legacy rows that still carry those fields are
 * degraded to `{ status: "not_connected" }` on read by `deriveRegistriesShim`
 * so a stale plaintext-cipher value never reaches downstream consumers.
 *
 * The `local` slot continues to use the `RegistryConnection` (paste-token)
 * shape.
 */
export type RemoteRegistryConnection = {
  /** Registry base URL — e.g. https://registry.cinatra.ai. */
  url: string;
  /** Mirrored from `instance_identity.instanceNamespace` for ergonomic reads. */
  namespace: string;
  /** Registry-issued request id; null when status is not_connected. */
  requestId?: string | null;
  /** ISO timestamp; mirrors the registry's `expiresAt`. */
  expiresAt?: string | null;
  status: "not_connected" | "pending" | "connected" | "denied" | "expired" | "error";
  contactEmail?: string | null;
  requestedAt?: string | null;
  approvedAt?: string | null;
  deniedAt?: string | null;
  denyReason?: string | null;
  /** Set when status flipped to connected (npm token persisted to Nango). */
  tokenUpdatedAt?: string | null;
  lastPolledAt?: string | null;
  nextPollAt?: string | null;
  /** Human-readable copy for the `error` state. */
  terminalReason?: string | null;
  /** Nango connection id for the npm token; present when status === "connected". */
  nangoCredentialRef?: string | null;

  // ---------------------------------------------------------------------------
  // Marketplace-governed reconcile cache (P6a-2b)
  //
  // After the repoint, this `remote` slot caches the marketplace's view of the
  // vendor record. `status` above is the coarser app-local connection state
  // mapped from `marketplaceState` (see `mapVendorStateToRemoteStatus`); the
  // raw marketplace state is preserved here for diagnostics + UI. A failed
  // reconcile NEVER overwrites `status` — it only records the error so a
  // currently-connected operator does not see a spurious disconnect.
  // ---------------------------------------------------------------------------
  /** Raw marketplace vendor.state (active|pending|suspended|rejected|unregistered|...). */
  marketplaceState?: string;
  /** Marketplace-side vendor id, for cross-reference + audit. */
  marketplaceVendorId?: number;
  /** ISO timestamp of the last successful OR failed reconcile attempt. */
  marketplaceLastReconciledAt?: string;
  /** Human-readable error from the most recent reconcile failure (or null on success). */
  marketplaceLastReconcileError?: string | null;
};

// -----------------------------------------------------------------------------
// Constants
// -----------------------------------------------------------------------------

const METADATA_KEY = "instance_identity";

// -----------------------------------------------------------------------------
// Read / write primitives
// -----------------------------------------------------------------------------

/**
 * Read the persisted instance identity, or `null` when the metadata row has
 * not yet been written (i.e. setup wizard step 1 has not completed).
 *
 * Back-compat read shim: transparently maps rows that still use the legacy
 * key names (vendorName, oldVendorNames) onto the current InstanceIdentity
 * shape. Once writeInstanceIdentity is called, the row is persisted with the
 * current keys.
 *
 * Unlike `openai-connection-store.readOpenAIConnection`, this function does
 * NOT default-merge missing optional fields — callers explicitly differentiate
 * between "never configured" and "configured" by checking the null sentinel.
 */
export function readInstanceIdentity(): InstanceIdentity | null {
  return normalizeInstanceIdentityRow(readInstanceIdentityRow());
}

/**
 * The row read that ALWAYS goes to Postgres, bypassing (and refreshing) the
 * in-process cache. Reserved for the write paths, whose freeze check and
 * durable-field merge must be derived from the authoritative row — a
 * cross-process write inside the cache TTL would otherwise be merged away.
 */
function readInstanceIdentityUncached(): InstanceIdentity | null {
  return normalizeInstanceIdentityRow(readInstanceIdentityRowFromDatabase());
}

/**
 * Read the raw `instance_identity` row through the in-process cache
 * (cinatra#2539). A miss falls through to Postgres and publishes the result.
 *
 * Cloned on the way OUT of the cache and on the way IN: the entry is shared by
 * every later reader in this process, so neither the caller's row nor the
 * cached row may be the same object.
 */
function readInstanceIdentityRow(): Record<string, unknown> | null {
  const cached = readInstanceIdentityCacheEntry();
  if (cached) {
    return cloneInstanceIdentityRow(cached.value as Record<string, unknown> | null);
  }
  return readInstanceIdentityRowFromDatabase();
}

/** Read the raw row from Postgres and publish it to the in-process cache. */
function readInstanceIdentityRowFromDatabase(): Record<string, unknown> | null {
  const raw = readMetadataValueFromDatabase<Record<string, unknown> | null>(METADATA_KEY, null);
  storeInstanceIdentityCacheEntry(cloneInstanceIdentityRow(raw));
  return raw;
}

/**
 * Structural copy of a raw identity row. The row is parsed JSON (strings,
 * numbers, booleans, nulls, plain objects/arrays), so a structured clone is
 * total over its value space.
 */
function cloneInstanceIdentityRow(
  row: Record<string, unknown> | null,
): Record<string, unknown> | null {
  return row === null ? null : (structuredClone(row) as Record<string, unknown>);
}

/**
 * Project a raw metadata row onto the {@link InstanceIdentity} shape, applying
 * the legacy-key back-compat shim. Extracted from `readInstanceIdentity` so the
 * cached and authoritative reads share ONE normalization.
 */
function normalizeInstanceIdentityRow(
  raw: Record<string, unknown> | null,
): InstanceIdentity | null {
  if (!raw) return null;

  // Back-compat shim: prefer new key, fall back to legacy key for deployed rows.
  const namespace = (raw.instanceNamespace ?? raw.vendorName) as string | undefined;
  if (!namespace) return null;

  const oldList =
    (raw.oldInstanceNamespaces as InstanceIdentity["oldInstanceNamespaces"]) ??
    (raw.oldVendorNames as InstanceIdentity["oldInstanceNamespaces"]) ??
    undefined;

  return {
    instanceNamespace: namespace,
    instanceDisplayName: ((raw.instanceDisplayName as string | undefined) ?? "").trim(),
    instanceId: (raw.instanceId as string | undefined) ?? undefined,
    instanceAttachSecretCiphertext:
      (raw.instanceAttachSecretCiphertext as string | undefined) ?? undefined,
    instanceAttachSecretIv: (raw.instanceAttachSecretIv as string | undefined) ?? undefined,
    instanceAttachSecretAlgo:
      (raw.instanceAttachSecretAlgo as "aes-256-gcm" | undefined) ?? undefined,
    // Passthrough for consumer-attachment + vendor-state fields. Persisted
    // `null` is preserved as a distinct durable value (semantically
    // "explicitly cleared" vs. absent). The merge loop in
    // writeInstanceIdentity treats only `undefined` as missing, so null
    // values write through and are preserved on stale-snapshot writes.
    consumerAttachment: (raw.consumerAttachment as ConsumerAttachment | undefined) ?? undefined,
    marketplaceConnection: raw.marketplaceConnection as MarketplaceConnection | null | undefined,
    vendorState: (raw.vendorState as VendorState | undefined) ?? undefined,
    vendorScope:
      raw.vendorScope === undefined
        ? undefined
        : (raw.vendorScope as string | null),
    vendorApplicationId:
      raw.vendorApplicationId === undefined
        ? undefined
        : (raw.vendorApplicationId as string | null),
    vendorApplicationAppliedAt:
      raw.vendorApplicationAppliedAt === undefined
        ? undefined
        : (raw.vendorApplicationAppliedAt as string | null),
    vendorApplicationRepairStuckAt:
      raw.vendorApplicationRepairStuckAt === undefined
        ? undefined
        : (raw.vendorApplicationRepairStuckAt as string | null),
    vendorApplicationPersistNonce:
      raw.vendorApplicationPersistNonce === undefined
        ? undefined
        : (raw.vendorApplicationPersistNonce as string | null),
    tokenCiphertext: raw.tokenCiphertext as string,
    tokenIv: raw.tokenIv as string,
    tokenAlgo: "aes-256-gcm",
    tokenUpdatedAt: (raw.tokenUpdatedAt as string | null) ?? null,
    passwordCiphertext: raw.passwordCiphertext as string,
    passwordIv: raw.passwordIv as string,
    registryUrl: raw.registryUrl as string | undefined,
    firstPublishedAt: (raw.firstPublishedAt as string | null) ?? null,
    createdAt: raw.createdAt as string,
    oldInstanceNamespaces: oldList,
    registryStatus: (raw.registryStatus as "pending" | "connected" | null | undefined) ?? null,
    registryContactEmail: (raw.registryContactEmail as string | null | undefined) ?? null,
    registryRequestedAt: (raw.registryRequestedAt as string | null | undefined) ?? null,
    registries: deriveRegistriesShim(raw, namespace),
  };
}

/**
 * Read-shim for the multi-registry slot.
 *
 * - If the row has an explicit `registries` object, return it (with the
 *   remote-slot secret-field normalization applied — see below).
 * - Otherwise, if the legacy top-level token + registryUrl are populated,
 *   derive a single slot (local for loopback URLs, remote for everything
 *   else). Returns `undefined` when nothing is configured.
 *
 * Remote-slot secret-field normalization:
 *   When the persisted `registries.remote` slot carries any legacy secret
 *   fields (`tokenCiphertext`, `tokenIv`, `tokenAlgo`), the slot is degraded
 *   on read to `{ url, namespace, status: "not_connected" }`. The legacy
 *   plaintext-cipher fields never leave this function. The operator must
 *   re-request via the polling flow.
 *
 *   The `local` slot is unaffected — it still uses the paste-token shape.
 */
function deriveRegistriesShim(
  raw: Record<string, unknown>,
  instanceNamespace: string,
): InstanceIdentity["registries"] {
  const explicit = raw.registries as
    | { local?: unknown; remote?: unknown }
    | undefined;
  if (explicit && typeof explicit === "object") {
    const local = (explicit.local ?? undefined) as RegistryConnection | undefined;
    const rawRemote = (explicit.remote ?? undefined) as
      | (RemoteRegistryConnection & {
          tokenCiphertext?: unknown;
          tokenIv?: unknown;
          tokenAlgo?: unknown;
        })
      | undefined;

    let remote: RemoteRegistryConnection | undefined;
    if (rawRemote && typeof rawRemote === "object") {
      const hasLegacySecret =
        rawRemote.tokenCiphertext !== undefined ||
        rawRemote.tokenIv !== undefined ||
        rawRemote.tokenAlgo !== undefined;
      if (hasLegacySecret) {
        // Drop legacy secret fields and reset status to not_connected. The
        // operator must re-request via the polling flow.
        remote = {
          url: rawRemote.url,
          namespace: rawRemote.namespace ?? instanceNamespace,
          status: "not_connected",
        };
      } else {
        // New shape — pass through, but ensure namespace is mirrored from the
        // identity row when the persisted slot omits it (defensive default).
        remote = {
          ...rawRemote,
          namespace: rawRemote.namespace ?? instanceNamespace,
          tokenCiphertext: undefined,
          tokenIv: undefined,
          tokenAlgo: undefined,
        } as RemoteRegistryConnection;
        // Strip the (now-undefined) legacy keys so the returned object is
        // structurally clean.
        delete (remote as Record<string, unknown>).tokenCiphertext;
        delete (remote as Record<string, unknown>).tokenIv;
        delete (remote as Record<string, unknown>).tokenAlgo;
      }
    }

    const result: InstanceIdentity["registries"] = {};
    if (local !== undefined) result.local = local;
    if (remote !== undefined) result.remote = remote;
    return result;
  }

  const tokenCiphertext = raw.tokenCiphertext as string | undefined;
  const tokenIv = raw.tokenIv as string | undefined;
  const registryUrl = (raw.registryUrl as string | undefined)?.trim();

  if (!tokenCiphertext || !tokenIv || !registryUrl) return undefined;

  const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(
    registryUrl,
  );

  if (isLocal) {
    const localSlot: RegistryConnection = {
      url: registryUrl,
      tokenCiphertext,
      tokenIv,
      tokenAlgo: "aes-256-gcm",
      tokenUpdatedAt: (raw.tokenUpdatedAt as string | null | undefined) ?? null,
    };
    return { local: localSlot };
  }

  // Legacy top-level remote: plaintext-cipher remote tokens must not flow
  // forward. Degrade to not_connected and let the operator re-request via the
  // polling flow.
  const remote: RemoteRegistryConnection = {
    url: registryUrl,
    namespace: instanceNamespace,
    status: "not_connected",
  };
  return { remote };
}

/**
 * Persist the full instance identity payload to the `cinatra.metadata` row
 * keyed "instance_identity", then invalidate the in-process cache so the next
 * `readInstanceIdentity()` re-reads from the DB.
 *
 * Always writes current keys (instanceNamespace, instanceDisplayName,
 * oldInstanceNamespaces). After a write, the row is persisted away from the
 * legacy vendorName shape.
 *
 * Namespace-freeze invariant. Once `firstPublishedAt` is set the
 * `instanceNamespace` field becomes immutable. Callers that legitimately need
 * to rename a frozen namespace (e.g. `renameInstanceNamespaceAction`) MUST
 * pass `{ allowNamespaceRename: true }` and are then responsible for the
 * validation required before rename (orphaning old packages, appending to
 * `oldInstanceNamespaces`, resetting `firstPublishedAt`, etc.). Same-namespace
 * writes — display-name edits, registry slot updates, `firstPublishedAt`
 * flips, `oldInstanceNamespaces` append — are always allowed.
 *
 * The cache invalidation call lives in the separate `@/lib/instance-identity-cache`
 * module so tests can spy on it.
 */
export function writeInstanceIdentity(
  identity: InstanceIdentity,
  options?: { allowNamespaceRename?: boolean; allowMissingDurableFields?: boolean },
): void {
  // Re-read the persisted row once. We need it for the namespace-freeze check
  // AND for durable-field preservation; doing one combined read avoids a
  // double round-trip. UNCACHED deliberately (cinatra#2539): both derivations
  // must see the authoritative row, never a value another process may have
  // superseded inside the read cache's TTL.
  const current = readInstanceIdentityUncached();
  if (!options?.allowNamespaceRename) {
    if (
      current &&
      current.firstPublishedAt !== null &&
      current.instanceNamespace !== identity.instanceNamespace
    ) {
      throw new Error(
        `Instance namespace is frozen (firstPublishedAt = ${current.firstPublishedAt}); ` +
          `cannot rename "${current.instanceNamespace}" → "${identity.instanceNamespace}" without { allowNamespaceRename: true }.`,
      );
    }
  }

  // Durable-field preservation. A caller that spread a pre-ensureInstanceId
  // snapshot and then writes back AFTER ensureInstanceId populated the durable
  // fields would otherwise clobber them. Merge in any durable field present in
  // the persisted row but missing from the caller's input. The escape hatch
  // `allowMissingDurableFields` is for fixtures that intentionally exercise
  // pre-consumer-split row shapes.
  const merged: InstanceIdentity = { ...identity };
  let clobberDetected = false;
  // Preservation ALWAYS runs when a persisted row exists; the
  // `allowMissingDurableFields` option only suppresses the warn, NEVER the
  // merge — escaping the merge would let fixtures intentionally clobber
  // instanceId / attach-secret, which is the exact failure mode this guard
  // prevents.
  if (current) {
    for (const field of DURABLE_FIELD_NAMES) {
      const incoming = (merged as Record<string, unknown>)[field];
      const persisted = (current as Record<string, unknown>)[field];
      if (incoming === undefined && persisted !== undefined) {
        (merged as Record<string, unknown>)[field] = persisted;
        clobberDetected = true;
      }
    }
    if (clobberDetected && !options?.allowMissingDurableFields) {
      // Operator-visible warning: a caller spread a stale snapshot. The merge
      // auto-corrects, but the call site should re-read identity inside its
      // own write-lock to avoid the warning entirely.
      console.warn(
        "[writeInstanceIdentity] preserved durable instance-identity fields " +
          "from the persisted row — caller likely spread a pre-boot-hook " +
          "snapshot. Auto-corrected; consider re-reading identity inside the " +
          "caller's write-lock.",
      );
    }
  }

  // The connection has one writer. A caller's snapshot, also one that holds an
  // older connection, never replaces the stored one.
  // Every start creates the field before any key can be stored, so a row without
  // it is written as before.
  if (current?.marketplaceConnection !== undefined) {
    writeKeepingConnection(merged);
  } else {
    writeMetadataValueToDatabase(METADATA_KEY, merged);
  }
  invalidateInstanceIdentityCache();
}

/**
 * Writes the record with the connection as it stands at the write itself: a
 * compare-and-swap, so that another process's connection change is not lost.
 */
function writeKeepingConnection(identity: InstanceIdentity): void {
  for (let attempt = 0; attempt < 8; attempt++) {
    const raw = readRawInstanceIdentitySnapshot();
    if (raw === null) return writeMetadataValueToDatabase(METADATA_KEY, identity);
    const { marketplaceConnection } = JSON.parse(raw) as InstanceIdentity;
    if (compareAndSwapInstanceIdentity({ ...identity, marketplaceConnection }, raw)) return;
  }
  throw new Error("The instance identity changed on every attempt to write it.");
}

// -----------------------------------------------------------------------------
// Atomic persist-first rollback support (cinatra#468)
// -----------------------------------------------------------------------------

/**
 * Byte-accurate raw snapshot of the persisted instance-identity row's JSON
 * value, or null when no row exists. Pair with
 * {@link compareAndSwapInstanceIdentity} for an atomic read-modify-write.
 */
export function readRawInstanceIdentitySnapshot(): string | null {
  return readRawMetadataStringFromDatabase(METADATA_KEY);
}

/**
 * Atomically persist `next` ONLY IF the stored identity row is still byte-equal
 * to `expectedRaw` (a snapshot from {@link readRawInstanceIdentitySnapshot});
 * returns true iff the swap landed, false when a concurrent write changed the
 * bytes. Unlike {@link writeInstanceIdentity} this does NOT run the
 * durable-field merge — the caller passes the full row parsed from the same
 * snapshot, and the byte-equal guard guarantees no concurrent write is
 * clobbered. Used by the vendor-application persist-first rollback to clear
 * ONLY a marker that has not been advanced by a concurrent cm-success (#468).
 */
export function compareAndSwapInstanceIdentity(
  next: Record<string, unknown>,
  expectedRaw: string,
): boolean {
  const swapped = compareAndSwapMetadataValueFromDatabase(METADATA_KEY, next, expectedRaw);
  if (swapped) {
    // A landed swap makes any cached row stale. The CAS drivers
    // (`updateInstanceIdentityRegistries`, the provisioning write) already
    // invalidate via their `onSwapped` hook; invalidating here as well covers
    // the direct callers and is idempotent (cinatra#2539).
    invalidateInstanceIdentityCache();
  }
  return swapped;
}

/** The stored connection, read from the database and not from the cache. */
export function readMarketplaceConnection(): MarketplaceConnection | null {
  return readInstanceIdentityUncached()?.marketplaceConnection ?? null;
}

/**
 * Change ONLY `marketplaceConnection`, by compare-and-swap on the row. `mutate`
 * gets the stored value and returns the next one, or `undefined` to leave the
 * row as it is ("aborted").
 */
export function updateMarketplaceConnection(
  mutate: (current: MarketplaceConnection | null) => MarketplaceConnection | null | undefined,
): InstanceIdentityCasOutcome {
  return casUpdateInstanceIdentityRow(
    { readRawSnapshot: readRawInstanceIdentitySnapshot, compareAndSwap: compareAndSwapInstanceIdentity },
    (parsed) => {
      const next = mutate((parsed.marketplaceConnection as MarketplaceConnection | null | undefined) ?? null);
      return next === undefined ? null : { ...parsed, marketplaceConnection: next };
    },
  );
}

/** The non-optional shape of `InstanceIdentity.registries` (both slots optional). */
export type InstanceRegistries = NonNullable<InstanceIdentity["registries"]>;

/**
 * Atomically update ONLY the `registries` sub-object of the instance-identity
 * row, cross-process-safe via row-level CAS with bounded retry (cinatra#850).
 *
 * The lost-update bug this closes: the registry-poll background worker and the
 * foreground network-config actions each persisted `registries` with a
 * lock-free whole-row read-modify-write, serialised only by an IN-PROCESS mutex
 * — so a worker replica and a server request raced and silently clobbered each
 * other. Here every write is a byte-equal CAS against the exact snapshot it was
 * derived from; a concurrent commit to ANY field forces a re-read + re-apply
 * instead of a lost update, across processes/replicas.
 *
 * `mutateRegistries` receives the CURRENT registries derived from the freshly
 * re-read row EXACTLY as `readInstanceIdentity()` would (so a legacy row whose
 * slots are inferred from top-level `registryUrl`/token fields is preserved, not
 * dropped) and returns the next registries. Every OTHER field is carried forward
 * byte-for-byte from the snapshot.
 *
 * Bypassing `writeInstanceIdentity()` (durable-field merge + namespace-freeze
 * guard) is safe: untouched fields are preserved verbatim and `instanceNamespace`
 * is never mutated, so the freeze invariant cannot be violated. A concurrent
 * durable-field change flips the CAS bytes and is correctly re-merged on retry.
 *
 * Outcomes: "swapped" on success; "aborted" for a row with no usable namespace
 * (mirrors the `readInstanceIdentity()` null-guard); "exhausted" under sustained
 * contention — WITHOUT any clobbering fallback, so the "no lost update"
 * guarantee holds (callers log; the worker self-heals on its next tick).
 *
 * NOTE (scope, cinatra#850): this closes the race AMONG the registry-poll worker
 * and the network-config registry actions. Other whole-row writers that also
 * touch registries-adjacent state via `writeInstanceIdentity({ ...identity })`
 * after an await (marketplace publish/attach, vendor-application, setup) retain
 * their pre-existing narrow re-read→write window and are a separate follow-up;
 * they are not converted here.
 *
 * `deps` is injectable for unit tests; production callers omit it.
 */
export function updateInstanceIdentityRegistries(
  mutateRegistries: (current: InstanceRegistries) => InstanceRegistries,
  deps?: Partial<InstanceIdentityCasDeps>,
): InstanceIdentityCasOutcome {
  const resolved: InstanceIdentityCasDeps = {
    readRawSnapshot: deps?.readRawSnapshot ?? readRawInstanceIdentitySnapshot,
    compareAndSwap: deps?.compareAndSwap ?? compareAndSwapInstanceIdentity,
    onSwapped: deps?.onSwapped ?? invalidateInstanceIdentityCache,
  };
  return casUpdateInstanceIdentityRow(resolved, (parsed) => {
    const namespace = (parsed.instanceNamespace ?? parsed.vendorName) as
      | string
      | undefined;
    if (!namespace) return null; // no usable identity — decline to write
    const current = (deriveRegistriesShim(parsed, namespace) ??
      {}) as InstanceRegistries;
    const nextRegistries = mutateRegistries({ ...current });
    return { ...parsed, registries: nextRegistries };
  });
}

/** The write payload `applyInstanceIdentityProvisioningWrite` commits atomically. */
export type InstanceIdentityProvisioningWrite = {
  instanceNamespace: string;
  tokenCiphertext: string;
  tokenIv: string;
  tokenAlgo: "aes-256-gcm";
  passwordCiphertext: string;
  passwordIv: string;
};

/**
 * Atomically commit a namespace-changing provisioning write — the shared
 * final step of `provisionAndPersist` (`src/app/configuration/instance/actions.ts`,
 * called by both `editVendorAction`'s pre-publish path and
 * `renameInstanceNamespaceAction`'s post-freeze path) — via row-level CAS
 * with bounded retry, mirroring {@link updateInstanceIdentityRegistries}.
 *
 * Closes a lost-update class {@link updateInstanceIdentityRegistries}'s doc
 * comment explicitly scoped OUT as a follow-up:
 * `provisionAndPersist` used to build its write payload from a single
 * synchronous re-read with no CAS, which only serialises against an
 * IN-PROCESS writer with no intervening `await` of its own (e.g.
 * `editVendorAction`'s frozen display-name-only save). It did NOT protect
 * against a SECOND CONCURRENT `provisionAndPersist` call — two renames, or a
 * rename racing a pre-publish edit, each awaiting their OWN registry
 * round-trip — where the last plain `writeInstanceIdentity()` call would
 * silently win, discarding the other's namespace change. Worse, the archived
 * `oldInstanceNamespaces[]` entry was built from the CALLER's pre-await
 * closure (`current.instanceNamespace` / `current.tokenCiphertext`), which
 * could already be stale by the time the write actually landed, misrecording
 * the rename history.
 *
 * Every field OTHER than the ones this write intentionally changes
 * (`instanceNamespace`, the token/password ciphertext pairs,
 * `firstPublishedAt`, and — when `appendPreviousNamespace` is set —
 * `oldInstanceNamespaces`) is carried forward byte-for-byte from the
 * freshly re-read row on EVERY attempt, so a concurrent write to any other
 * field (a display-name save) is never clobbered — same contract as
 * {@link updateInstanceIdentityRegistries}. When `appendPreviousNamespace` is
 * set, the archived entry's `name` / `lastTokenCiphertext` / `lastTokenIv`
 * are read from the SAME freshly-parsed row this attempt is swapping
 * against — never a value captured before the caller's awaits — so the
 * archive always reflects the namespace/token that was actually live
 * immediately before this rename landed, even across a CAS retry.
 *
 * Bypassing `writeInstanceIdentity()`'s namespace-freeze guard is safe here
 * for the same reason `provisionAndPersist` already passed
 * `{ allowNamespaceRename: true }`: this function IS the canonical rename
 * path, called only after the caller's own freeze/marketplace/reservation
 * gates already ran.
 *
 * `deps` is injectable for unit tests; production callers omit it.
 */
export function applyInstanceIdentityProvisioningWrite(
  write: InstanceIdentityProvisioningWrite,
  opts: { appendPreviousNamespace: boolean },
  deps?: Partial<InstanceIdentityCasDeps>,
): InstanceIdentityCasOutcome {
  const resolved: InstanceIdentityCasDeps = {
    readRawSnapshot: deps?.readRawSnapshot ?? readRawInstanceIdentitySnapshot,
    compareAndSwap: deps?.compareAndSwap ?? compareAndSwapInstanceIdentity,
    onSwapped: deps?.onSwapped ?? invalidateInstanceIdentityCache,
  };
  return casUpdateInstanceIdentityRow(resolved, (parsed) => {
    const merged: Record<string, unknown> = {
      ...parsed,
      instanceNamespace: write.instanceNamespace,
      tokenCiphertext: write.tokenCiphertext,
      tokenIv: write.tokenIv,
      tokenAlgo: write.tokenAlgo,
      passwordCiphertext: write.passwordCiphertext,
      passwordIv: write.passwordIv,
      firstPublishedAt: null,
    };
    if (opts.appendPreviousNamespace) {
      // Back-compat: deployed legacy rows carry the namespace under
      // `vendorName` — same shim `readInstanceIdentity` and
      // `updateInstanceIdentityRegistries` apply. Without it a legacy row
      // aborts the rename after the registry user was already provisioned.
      const rawPrevious = parsed.instanceNamespace ?? parsed.vendorName;
      const previousNamespace = typeof rawPrevious === "string" ? rawPrevious : undefined;
      if (!previousNamespace) return null; // no usable prior namespace to archive — decline to write
      const existingOld = Array.isArray(parsed.oldInstanceNamespaces)
        ? (parsed.oldInstanceNamespaces as unknown[])
        : [];
      merged.oldInstanceNamespaces = [
        ...existingOld,
        {
          name: previousNamespace,
          frozenAt: new Date().toISOString(),
          lastTokenCiphertext:
            typeof parsed.tokenCiphertext === "string" ? parsed.tokenCiphertext : "",
          lastTokenIv: typeof parsed.tokenIv === "string" ? parsed.tokenIv : "",
        },
      ];
    }
    return merged;
  });
}

/**
 * Freeze-on-publish primitive. Call this with the package name we just
 * successfully published. If the package lives under the current instance
 * namespace AND `firstPublishedAt` is still null, flip it to `now()`. No-op
 * when already frozen or when the published package belongs to a different
 * scope (e.g. re-publishing a shipped `@cinatra/...` agent on a non-cinatra
 * instance).
 *
 * Idempotent. Never resets `firstPublishedAt` to null. Safe to call from
 * either publish path (agent_source_publish or agent_registry_publish).
 */
export function markFirstPublishedIfCurrentScope(publishedPackageName: string): void {
  if (typeof publishedPackageName !== "string" || publishedPackageName.length === 0) return;
  let identity: InstanceIdentity | null = null;
  try {
    identity = readInstanceIdentity();
  } catch {
    return;
  }
  if (!identity) return;
  if (identity.firstPublishedAt !== null) return;
  const expectedScope = `@${identity.instanceNamespace}/`;
  if (!publishedPackageName.startsWith(expectedScope)) return;
  // Go through writeInstanceIdentity so the namespace-freeze invariant is
  // enforced at a single boundary. This call is namespace-preserving (only
  // firstPublishedAt flips), so the invariant passes without an override.
  writeInstanceIdentity({
    ...identity,
    firstPublishedAt: new Date().toISOString(),
  });
}

// -----------------------------------------------------------------------------
// instanceId + instanceAttachSecret boot-time backfill.
// -----------------------------------------------------------------------------

/**
 * Narrowed type that asserts the post-ensureInstanceId presence of
 * `instanceId` + the three attach-secret fields. Returned by
 * {@link readInstanceIdentityRequiringInstanceId} and
 * {@link ensureInstanceId}; consumed by the marketplace `instance_attach_self`
 * call sites, the credential resolver, and the namespace-rename gate.
 */
export type EnsuredInstanceIdentity = InstanceIdentity & {
  instanceId: string;
  instanceAttachSecretCiphertext: string;
  instanceAttachSecretIv: string;
  instanceAttachSecretAlgo: "aes-256-gcm";
};

function isEnsuredInstanceIdentity(
  identity: InstanceIdentity,
): identity is EnsuredInstanceIdentity {
  return (
    typeof identity.instanceId === "string" &&
    UUID_V4_REGEX.test(identity.instanceId) &&
    typeof identity.instanceAttachSecretCiphertext === "string" &&
    identity.instanceAttachSecretCiphertext.length > 0 &&
    typeof identity.instanceAttachSecretIv === "string" &&
    identity.instanceAttachSecretIv.length > 0 &&
    identity.instanceAttachSecretAlgo === "aes-256-gcm"
  );
}

/**
 * Hard-validating narrowed reader. Returns null when no identity row exists.
 * Throws when the row exists but `instanceId` / attach-secret fields are
 * absent (call ensureInstanceId() first) OR corrupted (operator must repair).
 *
 * Corruption is treated as a hard error, not an auto-repair signal, so the
 * operator notices.
 */
export function readInstanceIdentityRequiringInstanceId(): EnsuredInstanceIdentity | null {
  const identity = readInstanceIdentity();
  if (!identity) return null;
  if (isEnsuredInstanceIdentity(identity)) return identity;

  // Distinguish "missing" from "corrupt" for diagnostic clarity.
  const hasInstanceId = typeof identity.instanceId === "string" && identity.instanceId.length > 0;
  const hasSecretParts =
    typeof identity.instanceAttachSecretCiphertext === "string" &&
    typeof identity.instanceAttachSecretIv === "string";

  if (!hasInstanceId || !hasSecretParts) {
    throw new Error(
      "Instance identity is missing instanceId and/or instanceAttachSecret. " +
        "Call ensureInstanceId() during boot before any consumer attach call site reads identity.",
    );
  }

  // Both present but failed the narrow check — corrupted/legacy shape.
  if (typeof identity.instanceId === "string" && !UUID_V4_REGEX.test(identity.instanceId)) {
    throw new Error(
      "Instance identity contains a non-UUIDv4 instanceId. Refusing to silently overwrite. " +
        "Operator must inspect the cinatra.metadata row 'instance_identity' and repair manually.",
    );
  }
  if (identity.instanceAttachSecretAlgo !== "aes-256-gcm") {
    throw new Error(
      "Instance identity contains an unrecognised instanceAttachSecretAlgo. " +
        "Refusing to silently overwrite. Operator must inspect the cinatra.metadata row " +
        "'instance_identity' and repair manually.",
    );
  }
  // Fallback (shouldn't reach): some other corruption.
  throw new Error(
    "Instance identity failed EnsuredInstanceIdentity validation for an unknown reason.",
  );
}

/**
 * Decrypt the persisted instance-attach proof-of-ownership secret.
 *
 * Plaintext MUST be passed to the marketplace `instance_attach_self` ability
 * inline with the call; it is never logged and never returned to UI code.
 *
 * @throws when the persisted secret is missing OR when the ciphertext / AAD
 *   has been tampered with (GCM auth-tag failure).
 */
export function decryptInstanceAttachSecret(identity: InstanceIdentity): string {
  if (
    !identity.instanceAttachSecretCiphertext ||
    !identity.instanceAttachSecretIv ||
    identity.instanceAttachSecretAlgo !== "aes-256-gcm"
  ) {
    throw new Error(
      "instanceAttachSecret is not populated. Call ensureInstanceId() during boot first.",
    );
  }
  return decryptSecret(
    {
      ciphertext: identity.instanceAttachSecretCiphertext,
      iv: identity.instanceAttachSecretIv,
    },
    INSTANCE_ATTACH_SECRET_AAD,
  );
}

/**
 * Helper for setup-wizard call sites — produce the new-row durable fields
 * inline so first-time identity writes (mode a/b/c in
 * `src/app/setup/name/actions.ts`) persist instanceId + the encrypted attach
 * secret in the SAME row write. Boot-time ensureInstanceId() then becomes
 * a no-op for any fresh install.
 */
export function buildFreshInstanceIdentityDurableFields(): {
  instanceId: string;
  instanceAttachSecretCiphertext: string;
  instanceAttachSecretIv: string;
  instanceAttachSecretAlgo: "aes-256-gcm";
} {
  const instanceId = randomUUID();
  const plaintext = randomBytes(32).toString("base64url");
  const enc = encryptSecret(plaintext, INSTANCE_ATTACH_SECRET_AAD);
  return {
    instanceId,
    instanceAttachSecretCiphertext: enc.ciphertext,
    instanceAttachSecretIv: enc.iv,
    instanceAttachSecretAlgo: "aes-256-gcm",
  };
}

/**
 * Boot-time backfill. Idempotent; cross-process safe via SQL-level CAS gates
 * on the persisted `instance_identity` metadata row.
 *
 * Behavior:
 * - Returns null when no identity row exists yet (fresh install pre-setup).
 *   The setup wizard will populate durable fields inline on its first write.
 * - When the row exists and both durable fields are present + valid →
 *   returns the existing EnsuredInstanceIdentity (no DB write).
 * - When either field is missing → conditionally adds the missing field-group
 *   via JSONB CAS UPDATE (`WHERE NOT (value::jsonb ? '<field>')`). A
 *   concurrent process that already won the race leaves the gate failing;
 *   we re-read and surface the canonical value.
 * - Existing-but-invalid (corrupted) fields cause
 *   {@link readInstanceIdentityRequiringInstanceId} to throw on the final
 *   re-read — operator-visible incident, no silent rotation.
 *
 * The in-process `withInstanceIdentityWriteLock` mutex prevents same-process
 * duplicate encryption work; the SQL CAS gate is the cross-process truth.
 *
 * SQL identifiers use {@link quotePostgresIdentifier} so the configured
 * `postgresSchema` (e.g. `cinatra` or per-worktree `cinatra_worktree_*`)
 * is interpolated safely.
 */
export async function ensureInstanceId(): Promise<EnsuredInstanceIdentity | null> {
  return withInstanceIdentityWriteLock(async () => {
    // UNCACHED (cinatra#2539): this section decides whether to mint durable
    // fields, so it must read the authoritative row — a cached value could
    // still show the pre-mint shape after another process won the race. The
    // post-CAS re-read below is equally fresh: the CAS branch invalidates
    // before re-reading, and the no-CAS branch returns `before` itself. The
    // read refreshes the cache rather than clearing it, so an untouched
    // instance stays a strict no-op (no SQL beyond this read, no invalidation).
    const before = readInstanceIdentityUncached();
    if (!before) return null;
    if (isEnsuredInstanceIdentity(before)) return before;

    const needsInstanceId = before.instanceId === undefined;
    const needsAttachSecret =
      before.instanceAttachSecretCiphertext === undefined ||
      before.instanceAttachSecretIv === undefined ||
      before.instanceAttachSecretAlgo !== "aes-256-gcm";

    const nextInstanceId = needsInstanceId ? randomUUID() : (before.instanceId as string);
    let nextSecretCiphertext = before.instanceAttachSecretCiphertext;
    let nextSecretIv = before.instanceAttachSecretIv;
    let nextSecretAlgo: "aes-256-gcm" | undefined = before.instanceAttachSecretAlgo;
    if (needsAttachSecret) {
      const plaintext = randomBytes(32).toString("base64url");
      const enc = encryptSecret(plaintext, INSTANCE_ATTACH_SECRET_AAD);
      nextSecretCiphertext = enc.ciphertext;
      nextSecretIv = enc.iv;
      nextSecretAlgo = "aes-256-gcm";
    }

    const schema = quotePostgresIdentifier(postgresSchema);
    const queries: Array<{ text: string; values: unknown[] }> = [];
    if (needsInstanceId) {
      queries.push({
        text: `
          UPDATE ${schema}.metadata
          SET value = (
            jsonb_set(value::jsonb, '{instanceId}', to_jsonb($1::text), true)
          )::text
          WHERE key = $2 AND NOT (value::jsonb ? 'instanceId')
        `,
        values: [nextInstanceId, METADATA_KEY],
      });
    }
    if (needsAttachSecret) {
      queries.push({
        text: `
          UPDATE ${schema}.metadata
          SET value = (
            jsonb_set(
              jsonb_set(
                jsonb_set(
                  value::jsonb,
                  '{instanceAttachSecretCiphertext}',
                  to_jsonb($1::text),
                  true
                ),
                '{instanceAttachSecretIv}',
                to_jsonb($2::text),
                true
              ),
              '{instanceAttachSecretAlgo}',
              to_jsonb($3::text),
              true
            )
          )::text
          WHERE key = $4 AND NOT (value::jsonb ? 'instanceAttachSecretCiphertext')
        `,
        values: [
          nextSecretCiphertext as string,
          nextSecretIv as string,
          nextSecretAlgo as string,
          METADATA_KEY,
        ],
      });
    }

    if (queries.length > 0) {
      runPostgresQueriesSync({
        connectionString: getPostgresConnectionString(),
        transaction: true,
        queries,
      });
      invalidateInstanceIdentityCache();
    }

    // Re-read post-CAS. If another process won the race on one of the fields
    // we'll see the canonical value here.
    return readInstanceIdentityRequiringInstanceId();
  });
}

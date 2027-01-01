import "server-only";

import { getActorContext } from "@cinatra-ai/llm/actor-context";
import { randomUUID } from "node:crypto";
import { runPostgresQueriesSync } from "@/lib/postgres-sync";
import {
  getPostgresConnectionString,
  ensurePostgresSchema,
  postgresSchema,
} from "@/lib/database";
import { isPrivateUrl } from "@/lib/url-policy";
import {
  getNangoCredentials,
  isNangoConfigured,
  ensureNangoIntegration,
  importNangoConnection,
  deleteNangoConnection,
} from "@/lib/nango-system";
import { getMcpPublicBaseUrl } from "@cinatra-ai/mcp-server/credentials";
import type { LlmMcpServerTool } from "@cinatra-ai/llm";
import type { ConnectionCall } from "@/lib/connection-use-gate";
import { listManagedExternalMcpEndpointUrls } from "@/lib/connector-client-providers";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const EXTERNAL_MCP_NANGO_PROVIDER_CONFIG_KEY = "cinatra-external-mcp";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

// Scope enum includes team-scoped rows even though global rows are the only
// rows injected by the registry-wide helper. Admins can create team-scoped
// rows now, and actor-aware paths can honor them where supported.
export type ExternalMcpServerScope = "global" | "org" | "team" | "user" | "workspace";

// ---------------------------------------------------------------------------
// Transport vocabulary (llm-providers S2, #1713). The MCP wire transport a
// server speaks, persisted as first-class data so the injection layer never
// INFERS transport from an HTTP URL (Gemini's documented MCP is
// Streamable-HTTP-only, but the rule stands on its own for every provider).
//   - "streamable-http" → the modern MCP Streamable HTTP transport.
//   - "sse"             → the legacy HTTP+SSE transport.
//   - "unknown"         → transport not classified. LEGACY rows (written before
//                         this column existed) and any unrecognized stored value
//                         land here; the adapter-facing injection refusal (wired
//                         in the post-#1707 adapter half) fails closed against
//                         "unknown" for providers whose declared capability does
//                         not accept it.
// ---------------------------------------------------------------------------
export const EXTERNAL_MCP_TRANSPORTS = ["streamable-http", "sse", "unknown"] as const;
export type ExternalMcpServerTransport = (typeof EXTERNAL_MCP_TRANSPORTS)[number];

/**
 * Coerce a raw stored / caller-supplied transport value to the closed
 * vocabulary. Any value that is not exactly `"streamable-http"` or `"sse"`
 * classifies as `"unknown"` — this is the single place legacy rows (a NULL /
 * absent column before the S2 migration) and unrecognized values become
 * `"unknown"`, fail-closed. Never infers from the URL.
 */
export function normalizeExternalMcpTransport(value: unknown): ExternalMcpServerTransport {
  return value === "streamable-http" || value === "sse" ? value : "unknown";
}

export type ExternalMcpServerRecord = {
  id: string;
  label: string;
  serverUrl: string;
  nangoConnectionId: string | null;
  scope: ExternalMcpServerScope;
  orgId: string | null;
  userId: string | null;
  enabled: boolean;
  /**
   * MCP wire transport this server speaks (llm-providers S2, #1713). Legacy
   * rows classify as `"unknown"` (the migration backfills the column default);
   * `toExternalMcpServerRecord` coerces any unexpected stored value through
   * `normalizeExternalMcpTransport`. Persisted end-to-end so the injection
   * layer never infers transport from the URL.
   */
  transport: ExternalMcpServerTransport;
  /**
   * Layer A — native MCP allowlist.
   * Filters which native MCP tools (e.g. `execute_tool`, `get_tool_catalog`)
   * are visible to the LLM provider. `null` = no filter, pass through every
   * authorized tool (legacy behavior, preserved for backward compatibility).
   */
  allowedTools: string[] | null;
  /**
   * Layer B — catalog toolName allowlist.
   * Validates the `toolName` argument inside `execute_tool({toolName, arguments})`
   * server-side via `src/lib/external-mcp/catalog-tool-allowlist.ts`. Twenty's
   * 244-tool workspace catalog is the load case. `null` = no filter at the proxy
   * layer (no catalog-tool enforcement).
   */
  allowedCatalogTools: string[] | null;
  createdAt: string;
  updatedAt: string;
};

export type ExternalMcpServerUpsertInput = Omit<
  ExternalMcpServerRecord,
  "createdAt" | "updatedAt" | "allowedTools" | "allowedCatalogTools" | "transport"
> & {
  /** Optional on upsert; defaults to null (legacy "no filter"). */
  allowedTools?: string[] | null;
  /** Optional on upsert; defaults to null (legacy "no filter"). */
  allowedCatalogTools?: string[] | null;
  /**
   * Optional on upsert; defaults to `"unknown"` (llm-providers S2, #1713). An
   * operator write surface may set it explicitly; an omitted value persists
   * `"unknown"` — the transport is never inferred from `serverUrl`.
   */
  transport?: ExternalMcpServerTransport;
};

// ---------------------------------------------------------------------------
// In-process cache — invalidated on every write
// ---------------------------------------------------------------------------

type CacheShape = { rows: ExternalMcpServerRecord[]; fetchedAt: number } | null;
const CACHE_TTL_MS = 30_000;
const CACHE_KEY = "__cinatraExternalMcpServerCache";
function getCache(): CacheShape {
  return (globalThis as unknown as Record<string, CacheShape>)[CACHE_KEY] ?? null;
}
function setCache(value: CacheShape): void {
  (globalThis as unknown as Record<string, CacheShape>)[CACHE_KEY] = value;
}
function invalidateCache(): void {
  setCache(null);
}

// ---------------------------------------------------------------------------
// Row mapping
// ---------------------------------------------------------------------------

export type ExternalMcpServerRow = {
  id: string;
  label: string;
  server_url: string;
  nango_connection_id: string | null;
  scope: string;
  org_id: string | null;
  user_id: string | null;
  enabled: boolean;
  allowed_tools: string[] | null;
  allowed_catalog_tools: string[] | null;
  transport: string | null;
  created_at: string | Date;
  updated_at: string | Date;
};

export function toExternalMcpServerRecord(row: ExternalMcpServerRow): ExternalMcpServerRecord {
  const scope: ExternalMcpServerScope =
    row.scope === "org" ||
    row.scope === "team" ||
    row.scope === "user" ||
    row.scope === "workspace"
      ? row.scope
      : "global";
  return {
    id: row.id,
    label: row.label,
    serverUrl: row.server_url,
    nangoConnectionId: row.nango_connection_id,
    scope,
    orgId: row.org_id,
    userId: row.user_id,
    enabled: row.enabled,
    allowedTools: Array.isArray(row.allowed_tools) ? row.allowed_tools : null,
    allowedCatalogTools: Array.isArray(row.allowed_catalog_tools)
      ? row.allowed_catalog_tools
      : null,
    transport: normalizeExternalMcpTransport(row.transport),
    createdAt: typeof row.created_at === "string" ? row.created_at : row.created_at.toISOString(),
    updatedAt: typeof row.updated_at === "string" ? row.updated_at : row.updated_at.toISOString(),
  };
}

/**
 * ONE reading of a row timestamp, for BOTH sides of a comparison (cinatra#3485).
 * The sync query worker hands a `timestamptz` back as a JSON string and a direct
 * client hands back a `Date`, so comparing one against the other by value is a
 * comparison that can never be true. Every caller that compares a stamp reads
 * BOTH sides through this, and gets the same ISO-8601 UTC reading of the same
 * instant. A value that is absent or unreadable is `null`, which a caller must
 * treat as "no witness at all", never as a match.
 *
 * The reading carries MILLISECOND resolution: a `timestamptz` reaches JavaScript
 * as a `Date`, which holds no finer unit. Two writes are therefore only
 * distinguishable when more than a millisecond separates them, which every write
 * that travels a separate query does.
 */
export function normalizeExternalMcpRowStamp(value: unknown): string | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (typeof value !== "string" || value.trim() === "") return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

/**
 * What a guarded write leaves behind: the stamps of the row IT wrote
 * (cinatra#3485). `createdAt` is the row's creation instant, which an UPDATE
 * never moves and an INSERT mints fresh, so it tells a caller whether the row
 * under an id is still the row it saved or a replacement somebody created at
 * the same id. `updatedAt` is the instant THIS write stamped. Either is `null`
 * when the store returned no readable value, and a caller that cannot read both
 * holds no witness.
 */
export type ExternalMcpServerWriteStamps = {
  createdAt: string | null;
  updatedAt: string | null;
};

function readWriteStamps(row: Record<string, unknown> | undefined): ExternalMcpServerWriteStamps {
  return {
    createdAt: normalizeExternalMcpRowStamp(row?.created_at),
    updatedAt: normalizeExternalMcpRowStamp(row?.updated_at),
  };
}

function q(text: string) {
  return text.replaceAll('"', '""');
}

// ---------------------------------------------------------------------------
// Managed-endpoint containment (cinatra#2015 S0 deliverable 3)
//
// Managed and BYO registrations of the same site endpoint must not coexist:
// a BYO `external_mcp_servers` row pointed at an endpoint a managed connector
// instance already owns would inject the same server twice (label collision at
// best, a second credential path at worst). Every registry write refuses such
// a row, and a once-per-process sweep disables pre-existing matches
// (audit-warn + admin notification). BYO rows for unrelated servers are
// untouched — this is containment, not capability-hiding.
// ---------------------------------------------------------------------------

/**
 * Canonicalize an MCP endpoint URL so equivalent forms compare equal:
 * scheme+host lower-cased, default ports dropped, trailing slashes trimmed,
 * and the WordPress query-string endpoint form
 * (`/index.php?rest_route=/R`) folded onto its pretty-permalink twin
 * (`/wp-json/R`). Paths stay case-sensitive. Returns null for anything that
 * is not an absolute http(s) URL.
 */
export function canonicalizeMcpEndpointUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  const scheme = url.protocol.slice(0, -1);
  const host = url.hostname.toLowerCase();
  const defaultPort = scheme === "https" ? "443" : "80";
  const port = url.port && url.port !== defaultPort ? `:${url.port}` : "";
  let path = url.pathname.replace(/\/+$/, "");
  const params = new URLSearchParams(url.search);
  const restRoute = params.get("rest_route");
  if (restRoute && path.endsWith("/index.php")) {
    path = `${path.slice(0, -"/index.php".length)}/wp-json${restRoute.replace(/\/+$/, "")}`;
    params.delete("rest_route");
  }
  params.sort();
  const query = params.toString();
  return `${scheme}://${host}${port}${path}${query ? `?${query}` : ""}`;
}

export class ExternalMcpServerManagedEndpointError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExternalMcpServerManagedEndpointError";
  }
}

/**
 * Canonical URLs of every endpoint a managed connector instance owns —
 * enumerated through the vendor-neutral capability surface
 * (`listManagedExternalMcpEndpointUrls`; both URL forms per instance
 * canonicalize onto one key). Absent provider (extension not active) or a
 * failed enumeration ⇒ empty set — fail-open for ENUMERATION only: a broken
 * provider must not take the whole BYO registry down; the write-path check
 * simply sees fewer managed endpoints and the sweep re-runs next process.
 */
function managedConnectorEndpointCanonicalUrls(): Set<string> {
  const out = new Set<string>();
  for (const endpoint of listManagedExternalMcpEndpointUrls()) {
    const canonical = canonicalizeMcpEndpointUrl(endpoint);
    if (canonical) out.add(canonical);
  }
  return out;
}

/** Refuse a BYO row targeting an endpoint a managed connector instance owns. */
function assertNotManagedConnectorEndpoint(serverUrl: string): void {
  const canonical = canonicalizeMcpEndpointUrl(serverUrl);
  if (canonical === null) return; // URL validity is the callers' concern
  if (managedConnectorEndpointCanonicalUrls().has(canonical)) {
    throw new ExternalMcpServerManagedEndpointError(
      "This endpoint is already managed by a connected site's connector instance — " +
        "it cannot also be registered as an external MCP server. Manage it through the connector instead.",
    );
  }
}

let managedEndpointSweepDone = false;

/** TEST-ONLY: re-arm the once-per-process managed-endpoint sweep so each test
 *  exercises the fresh-sweep path deterministically (module state survives
 *  across tests in one worker). Mirrors the `_reset*ForTests` convention. */
export function _resetManagedEndpointSweepForTests(): void {
  managedEndpointSweepDone = false;
}

/**
 * Once-per-process migration sweep: disable pre-existing ENABLED rows whose
 * canonical URL matches a managed connector endpoint. Each disabled row is
 * audit-warned; platform admins get one notification naming the rows. Runs
 * lazily off the first uncached list read; a failure is warned and retried on
 * the next process, never thrown into the read path.
 */
function sweepManagedEndpointRows(rows: ExternalMcpServerRecord[]): void {
  const managed = managedConnectorEndpointCanonicalUrls();
  if (managed.size === 0) return;
  const matches = rows.filter((row) => {
    if (!row.enabled) return false;
    const canonical = canonicalizeMcpEndpointUrl(row.serverUrl);
    return canonical !== null && managed.has(canonical);
  });
  if (matches.length === 0) return;
  runPostgresQueriesSync({
    connectionString: getPostgresConnectionString(),
    queries: [
      {
        text: `UPDATE "${q(postgresSchema)}"."external_mcp_servers" SET enabled = false, updated_at = now() WHERE id = ANY($1)`,
        values: [matches.map((row) => row.id)],
      },
    ],
  });
  for (const row of matches) {
    (row as { enabled: boolean }).enabled = false;
    console.warn(
      `[external-mcp-registry] AUDIT: disabled BYO external MCP server "${row.label}" (${row.id}) — ` +
        `its endpoint ${row.serverUrl} is owned by a managed connector instance (cinatra#2015 S0 sweep).`,
    );
  }
  // Session-less context → createNotification falls back to platform admins.
  void import("@/lib/notifications")
    .then(({ createNotification }) =>
      createNotification({
        title: "External MCP servers disabled",
        body:
          `${matches.length} externally registered MCP server${matches.length === 1 ? " was" : "s were"} ` +
          `disabled because ${matches.length === 1 ? "its endpoint is" : "their endpoints are"} already ` +
          `managed by a connected site: ${matches.map((row) => `"${row.label}"`).join(", ")}. ` +
          "Manage those sites through their connector instead.",
      }),
    )
    .catch((err) => {
      console.warn(
        "[external-mcp-registry] sweep notification failed",
        err instanceof Error ? err.message : String(err),
      );
    });
}

// ---------------------------------------------------------------------------
// CRUD
// ---------------------------------------------------------------------------

const identityTable = () => `"${q(postgresSchema)}"."nango_connection"`;
const serverTable = () => `"${q(postgresSchema)}"."external_mcp_servers"`;

/**
 * Is a registration, or the connection `connectionId`, one that a connector saved
 * (cinatra#7174)? Its record names the package of the connector; the record of a
 * server from the MCP Servers page names the host, whose namespace no extension can
 * have. A registration says it too, by its scope: the record goes when the person who
 * saved the connection is deleted, and only `saveConnectorServer` writes `org`.
 */
const isOfConnector = (connectionId?: string) =>
  `${connectionId ? "" : `(${serverTable()}.scope = 'org' OR `}EXISTS (SELECT 1 FROM ${identityTable()} owned WHERE owned.connector_key = 'externalMcp' AND owned.connection_id = ${connectionId ?? `${serverTable()}.nango_connection_id`} AND owned.connector_package_id NOT LIKE '@cinatra-ai/host:%')${connectionId ? "" : ")"}`;

/**
 * The registered servers, without the ones that a connector saved: those are
 * reached through their own functions only (`getServerForCall`).
 */
export function listExternalMcpServers(): ExternalMcpServerRecord[] {
  const cached = getCache();
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
    // The list is kept only after the sweep, also by another copy of this module.
    managedEndpointSweepDone = true;
    return cached.rows;
  }
  ensurePostgresSchema();
  const [result] = runPostgresQueriesSync({
    connectionString: getPostgresConnectionString(),
    queries: [
      {
        text: `SELECT id, label, server_url, nango_connection_id, scope, org_id, user_id, enabled, allowed_tools, allowed_catalog_tools, transport, ${isOfConnector()} AS of_connector, created_at, updated_at FROM ${serverTable()} ORDER BY created_at ASC`,
      },
    ],
  });
  const stored = (result?.rows ?? []) as (ExternalMcpServerRow & { of_connector?: boolean })[];
  const every = stored.map(toExternalMcpServerRecord);
  if (!managedEndpointSweepDone) {
    managedEndpointSweepDone = true;
    try {
      sweepManagedEndpointRows(every);
    } catch (err) {
      console.warn(
        "[external-mcp-registry] managed-endpoint sweep failed — retried next process",
        err instanceof Error ? err.message : String(err),
      );
    }
  }
  const rows = every.filter((_, at) => !stored[at].of_connector);
  setCache({ rows, fetchedAt: Date.now() });
  return rows;
}

/**
 * The first listing of a process switches off registrations at the address of a
 * connected site. The use of one server comes after it and needs no list of its own:
 * the listing reads the database synchronously, so no time limit of a caller can end it.
 */
export function ensureManagedEndpointSweep(): void {
  if (!managedEndpointSweepDone) listExternalMcpServers();
}

export function listEnabledGlobalExternalMcpServers(): ExternalMcpServerRecord[] {
  return listExternalMcpServers().filter(
    (row) => row.enabled && row.scope === "global",
  );
}

export function getExternalMcpServerById(id: string): ExternalMcpServerRecord | null {
  return listExternalMcpServers().find((row) => row.id === id) ?? null;
}

/**
 * TOCTOU-safe authorization read (Refs cinatra#658). `getExternalMcpServerById`
 * serves from the in-process 30s TTL cache (`listExternalMcpServers`), which is
 * invalidated ONLY on in-process writes — so under cross-worker staleness it can
 * return a row whose scope/owner has since changed (e.g. an admin promoted the
 * actor's own row to `global` on another worker). A privileged write action that
 * authorizes against that stale row and then writes unconditionally by id would
 * defeat the "global requires admin" / "modify your own" invariant.
 *
 * This reads the single row DIRECTLY from the database, bypassing AND not
 * populating the cache, so the pre-write authorization decision sees the current
 * row. (It is paired with the guarded compare-and-write helpers below; the fresh
 * read alone narrows but does not eliminate the window — the conditional write
 * closes it atomically.) Returns null when the row does not exist.
 */
export function getExternalMcpServerByIdFresh(id: string): ExternalMcpServerRecord | null {
  ensurePostgresSchema();
  const [result] = runPostgresQueriesSync({
    connectionString: getPostgresConnectionString(),
    queries: [
      {
        text: `SELECT id, label, server_url, nango_connection_id, scope, org_id, user_id, enabled, allowed_tools, allowed_catalog_tools, transport, created_at, updated_at FROM "${q(postgresSchema)}"."external_mcp_servers" WHERE id = $1 AND NOT ${isOfConnector()} LIMIT 1`,
        values: [id],
      },
    ],
  });
  const rows = (result?.rows ?? []) as ExternalMcpServerRow[];
  return rows.length > 0 ? toExternalMcpServerRecord(rows[0]) : null;
}

/** Gate one external-MCP row's connection use (cinatra#952 W2). Returns true
 * when the use-gate ALLOWS; false when the identity row is missing or the
 * gate denies (both fail closed to "no bearer"). Deny/allow are audited by
 * the gate; the deny row is durable + flood-controlled and lands BEFORE this
 * returns. */
async function gateExternalMcpConnectionUse(row: ExternalMcpServerRecord): Promise<boolean> {
  if (!row.nangoConnectionId) return false;
  const { readNangoConnectionByNaturalKey } = await import(
    "@cinatra-ai/extensions/connection-identity-store"
  );
  const { enforceConnectionUse, ConnectionUseDeniedError } = await import(
    "@/lib/connection-use-gate"
  );
  const { POLICY_VERSION } = await import("@/lib/authz/actor-context");
  const identity = await readNangoConnectionByNaturalKey("externalMcp", row.nangoConnectionId);
  if (!identity) return false;
  // The connection of a connector is judged for the call only (`readKeyForConnector`).
  if (!identity.connectorPackageId.startsWith("@cinatra-ai/host:")) return false;
  // A user-scoped (personal) row mints ONLY for its owner (cinatra#1407): resolve
  // the current human subject from the trusted context and let the gate's OWN
  // short-circuit (subjectUserId === identity.ownerUserId) authorize the mint for
  // the InternalWorker acting on the owner's behalf. A non-owner subject — or no
  // trusted subject (e.g. a server-side path with no human actor) — leaves
  // subjectUserId undefined and falls through to the owner-only grant, which
  // DENIES (defense-in-depth: an owner's personal key never mints for another
  // actor). Global/shared rows keep subjectUserId undefined and mint via their
  // org/workspace grant exactly as before (unchanged).
  let subjectUserId: string | undefined;
  if (row.scope === "user") {
    try {
      const { resolveExtensionActorSummary } = await import("@/lib/extension-host-actor");
      subjectUserId = (await resolveExtensionActorSummary())?.userId ?? undefined;
    } catch {
      subjectUserId = undefined;
    }
  }
  try {
    await enforceConnectionUse({
      identity,
      actor: {
        principalType: "InternalWorker",
        principalId: `worker:external-mcp:${row.id}`,
        organizationId: identity.organizationId ?? undefined,
        teamIds: [],
        projectGrants: [],
        projectIds: [],
        authSource: "worker",
        policyVersion: POLICY_VERSION,
      },
      subjectUserId,
      source: "external-mcp-registry",
    });
    return true;
  } catch (err) {
    if (err instanceof ConnectionUseDeniedError) return false;
    throw err;
  }
}

/**
 * Resolve the upstream bearer for an external MCP server row via Nango, for a
 * caller inside the host. A use for a person goes through
 * `decideExternalMcpServerUse` (cinatra#7169).
 *
 * Returns null when Nango is not configured, the row has no Nango connection,
 * or credential resolution fails. Callers must treat null as "no auth header"
 * (unauthenticated MCP call, upstream returns 401 if it requires auth).
 */
export async function resolveExternalMcpServerBearer(
  row: ExternalMcpServerRecord,
): Promise<string | null> {
  if (!row.nangoConnectionId) return null;
  if (!isNangoConfigured()) return null;
  // Per-connection use-gate (cinatra#952 W2, external-MCP identity special
  // case): external-MCP connections carry identity rows (connector_key
  // "externalMcp") but NO blob pointer record — they are connection-ADDRESSED
  // (use-gate only; no candidate selection; no blob lookup). The mint is
  // audited as an InternalWorker BOUND to the identity row's organization. A
  // missing identity row or a deny
  // fails CLOSED into the callers' `null = no auth header` contract — no
  // credential is ever fetched past a deny.
  const gated = await gateExternalMcpConnectionUse(row);
  if (!gated) return null;
  return readExternalMcpServerKey(row);
}

/** Read the saved key of a server whose use was already decided. Null without a key, or when it cannot be read. */
export async function readExternalMcpServerKey(
  row: Pick<ExternalMcpServerRecord, "nangoConnectionId">,
): Promise<string | null> {
  if (!row.nangoConnectionId || !isNangoConfigured()) return null;
  try {
    const credentials = await getNangoCredentials(
      EXTERNAL_MCP_NANGO_PROVIDER_CONFIG_KEY,
      row.nangoConnectionId,
    );
    if (credentials && typeof credentials === "object" && "apiKey" in credentials) {
      return (credentials as { apiKey: string }).apiKey;
    }
    if (typeof credentials === "string") {
      return credentials;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Persist an API key for a setup-page-created external MCP server into the
 * connection service (Nango), readback-verified, under the SHARED external-MCP
 * provider key — the SANCTIONED credential path (cinatra#1407 defect 1). The
 * setup-page create/upsert handler stores the returned connection id on the row
 * so the connector's `apiKeyConfigured` (nangoConnectionId != null) becomes true
 * and `resolveExternalMcpServerBearer` can later mint the bearer. Mirrors the
 * import and readback step of a connector's saved connection, minus the
 * Twenty-specific live probe (a generic MCP server has no standard probe URL).
 *
 * SECURITY: never logs, echoes, or returns the key; every failure throws a
 * GENERIC message (no key / no readback value in it) so a caller-side log of the
 * error cannot leak secret content. Fail-closed: throws when Nango is
 * unconfigured — the key MUST NOT be silently dropped (the connector advisory
 * promises "API keys are stored securely via the connection service").
 *
 * @param connectionId the Nango connection id to store under — the caller mints a
 *   UNIQUE id per write (so a rejected write never overwrites/cross-wires a
 *   credential another row still references) and rolls it back on failure.
 * @param apiKey the raw key, already trimmed + validated non-empty by the caller.
 * @param identity owner/org + grant seed for the `externalMcp` connection-identity
 *   row. REQUIRED because `gateExternalMcpConnectionUse` fails closed without a
 *   live identity — the stored key would never mint a bearer (apiKeyConfigured
 *   would be a lie). `seed:"owner"` for a per-user row (never auto-shares);
 *   `seed:"workspace"` for a shared (global) row minted by an org-bound
 *   InternalWorker an owner-only grant would deny.
 */
export async function importExternalMcpApiKeyConnection(
  connectionId: string,
  apiKey: string,
  identity: { ownerUserId: string; organizationId: string | null; seed: "owner" | "workspace" },
): Promise<void> {
  await storeExternalMcpKey(connectionId, apiKey);
  // Seed the `externalMcp` connection identity + one-time grant so the use-gate
  // can mint the bearer (a unique connectionId per write never collides with a
  // foreign identity row). A throw here leaves the credential written — the caller
  // rolls it back via `revokeExternalMcpApiKeyConnection`.
  const { registerSavedConnectionIdentity } = await import("@/lib/connection-identity-seam");
  await registerSavedConnectionIdentity({
    connectorKey: "externalMcp",
    connectionId,
    ownerUserId: identity.ownerUserId,
    organizationId: identity.organizationId,
    seed: identity.seed,
  });
}

/** Store a key under a connection id and read it back. No error carries the key. */
async function storeExternalMcpKey(
  connectionId: string,
  apiKey: string,
  onStep?: (step: "import" | "readback") => void,
): Promise<void> {
  onStep?.("import");
  if (!isNangoConfigured()) {
    throw new Error(
      "The connection service (Nango) is not configured — an administrator must configure it before an API key can be stored.",
    );
  }
  let readbackKey: unknown = null;
  try {
    // `private-api-bearer` is the generic Bearer-token template the shared
    // external-MCP provider uses (matches the Twenty import + the dev-auto-setup
    // mint under EXTERNAL_MCP_NANGO_PROVIDER_CONFIG_KEY, which `resolveBearer` reads).
    await ensureNangoIntegration({
      provider: "private-api-bearer",
      providerConfigKey: EXTERNAL_MCP_NANGO_PROVIDER_CONFIG_KEY,
      displayName: "Cinatra External MCP",
    });
    await importNangoConnection({
      providerConfigKey: EXTERNAL_MCP_NANGO_PROVIDER_CONFIG_KEY,
      connectionId,
      credentials: { type: "API_KEY", apiKey },
    });
    onStep?.("readback");
    // Readback-verify the write actually landed, so a silent connection-service
    // failure fails CLOSED instead of leaving a row that claims a key it can't mint.
    const readback = await getNangoCredentials(EXTERNAL_MCP_NANGO_PROVIDER_CONFIG_KEY, connectionId, {
      forceRefresh: true,
    });
    readbackKey =
      readback && typeof readback === "object" && "apiKey" in readback
        ? (readback as { apiKey?: unknown }).apiKey
        : null;
  } catch {
    // Map ANY connection-service failure to a GENERIC message — a vault error can
    // carry request payload, and this error propagates to the caller/log sink.
    throw new Error("The connection service could not store the API key. Please try again.");
  }
  if (readbackKey !== apiKey) {
    throw new Error(
      "The connection service did not store the API key correctly (readback mismatch). Please try again.",
    );
  }
}

/**
 * Revoke a setup-page-created external MCP server's stored API key + identity
 * when its row is deleted or a write is rolled back (cinatra#1407 defect 1).
 * In this order: soft-delete the
 * `externalMcp` IDENTITY row FIRST (revocation-next-use — the use-gate fails
 * closed immediately), then best-effort delete the upstream Nango token. NEVER
 * throws — the row (the only pointer to the credential) is already gone or was
 * never committed, so a residual credential is unreachable; each step is logged
 * NON-SECRETLY (the key value is never in scope for a delete) and swallowed.
 * No-op on an empty id. `deleteNangoConnection` already no-ops when Nango is
 * unconfigured, so no separate `isNangoConfigured` guard is needed.
 */
export async function revokeExternalMcpApiKeyConnection(
  connectionId: string | null | undefined,
): Promise<void> {
  if (!connectionId) return;
  try {
    const { readNangoConnectionByNaturalKey, softDeleteNangoConnection } = await import(
      "@cinatra-ai/extensions/connection-identity-store"
    );
    const identity = await readNangoConnectionByNaturalKey("externalMcp", connectionId);
    if (identity) await softDeleteNangoConnection(identity.id);
  } catch (err) {
    console.warn(
      "[external-mcp-registry] best-effort api-key identity revoke failed",
      err instanceof Error ? err.message : String(err),
    );
  }
  try {
    await deleteNangoConnection(EXTERNAL_MCP_NANGO_PROVIDER_CONFIG_KEY, connectionId);
  } catch (err) {
    console.warn(
      "[external-mcp-registry] best-effort api-key connection delete failed",
      err instanceof Error ? err.message : String(err),
    );
  }
}

/**
 * The connection id the `externalMcp` connection IDENTITY of a KEYLESS
 * external-MCP server row carries (cinatra#3485).
 *
 * A server registered through the MCP Servers connector's own Setup form with
 * the API-key field left blank stores NO credential — its row's
 * `nangoConnectionId` stays null, so `apiKeyConfigured` stays false and
 * `resolveExternalMcpServerBearer` mints nothing. The Sharing tab, however,
 * lists connection IDENTITY rows, so a keyless registration still needs one.
 * The id is DERIVED from the row id (stable, so the delete road addresses the
 * identity without a stored pointer) and lives in its OWN namespace — it can
 * never collide with the keyed road's unique `external-mcp-<uuid>` credential
 * ids, which address a real vault entry.
 */
const EXTERNAL_MCP_KEYLESS_CONNECTION_PREFIX = "external-mcp-keyless-";

export function externalMcpKeylessConnectionId(serverId: string): string {
  return `${EXTERNAL_MCP_KEYLESS_CONNECTION_PREFIX}${serverId}`;
}

/**
 * Refuse an id outside the derived keyless namespace. The three helpers below
 * read and retire identity rows WITHOUT a credential call, and the reconciling
 * caller retires a superseded one outright, so each of them must be unable to
 * address a real credential-backed connection by mistake.
 */
function assertKeylessConnectionId(connectionId: string, operation: string): void {
  if (!connectionId.startsWith(EXTERNAL_MCP_KEYLESS_CONNECTION_PREFIX)) {
    throw new Error(
      `${operation} was given "${connectionId}", which is not a derived keyless ` +
        `external-MCP connection id. Only ids from externalMcpKeylessConnectionId ` +
        `may travel this road.`,
    );
  }
}

/**
 * The LIVE `externalMcp` identity the derived keyless id addresses, or null
 * (cinatra#3485). The caller compares its owner and organization against the
 * ones the row's own save derived, so a row whose owner or workspace moved
 * does not keep an identity that describes who owned it before. A read only:
 * it decides nothing and writes nothing.
 */
export async function readExternalMcpKeylessConnectionIdentity(
  connectionId: string,
): Promise<{ id: string; ownerUserId: string; organizationId: string | null } | null> {
  assertKeylessConnectionId(connectionId, "readExternalMcpKeylessConnectionIdentity");
  const { readNangoConnectionByNaturalKey } = await import(
    "@cinatra-ai/extensions/connection-identity-store"
  );
  const identity = await readNangoConnectionByNaturalKey("externalMcp", connectionId);
  return identity
    ? {
        id: identity.id,
        ownerUserId: identity.ownerUserId,
        organizationId: identity.organizationId,
      }
    : null;
}

/**
 * Register the `externalMcp` connection identity of a KEYLESS external-MCP
 * server row (cinatra#3485) — the IDENTITY half of
 * `importExternalMcpApiKeyConnection` without its credential half: no Nango
 * integration, no import, no readback, no token. A keyless server therefore
 * never advertises a key it does not have, while still being one of the
 * person's saved connections on the connector's Sharing tab.
 *
 * Idempotent: the seam returns an existing live identity row unchanged and
 * seeds the one-time grant only when no policy row exists, so re-saving a
 * keyless server never mints a second identity or resets a widened policy.
 * Its foreign-row HARD-FAIL is preserved — the caller decides what a failure
 * means for its own write.
 *
 * WHAT THIS CALL DID (cinatra#3485 fix leg 5). `report` is handed the identity
 * row and whether THIS call INSERTED it or merely CONFIRMED one that was
 * already standing. Only the first is the caller's to take back: a confirmed
 * row was written by an earlier save and carries that save's sharing policy.
 * The answer arrives through the callback rather than the return value alone,
 * because the seam writes the identity row and seeds its grant as two writes:
 * a call that threw on the second has still left the first standing.
 */
export async function registerExternalMcpKeylessConnectionIdentity(
  connectionId: string,
  identity: { ownerUserId: string; organizationId: string | null; seed: "owner" | "workspace" },
  report?: (row: { identityId: string; created: boolean }) => void,
): Promise<{ created: boolean }> {
  assertKeylessConnectionId(connectionId, "registerExternalMcpKeylessConnectionIdentity");
  const { registerSavedConnectionIdentity } = await import("@/lib/connection-identity-seam");
  const row = await registerSavedConnectionIdentity({
    connectorKey: "externalMcp",
    connectionId,
    ownerUserId: identity.ownerUserId,
    organizationId: identity.organizationId,
    seed: identity.seed,
    onIdentityRow: (written) =>
      report?.({ identityId: written.id, created: written.created }),
  });
  return { created: row.created };
}

/**
 * Retire ONE witnessed keyless identity row, addressed by its own primary key
 * (cinatra#3485). Pass an id that came from
 * `readExternalMcpKeylessConnectionIdentity`, which is where the derived
 * namespace was proved: retiring by the natural key would re-resolve it, and a
 * concurrent request that replaced the identity in between would have its NEW
 * row retired instead of the one the caller read. Addressing the row itself
 * makes the retire a compare-and-retire: it either takes away exactly the row
 * that was witnessed, or nothing, because the store's soft delete passes over a
 * row that is already retired. Never a credential call, never a throw.
 *
 * `onlyWhile` carries the caller's OWN condition down to the write
 * (cinatra#3485 fix leg 5). Every right to retire on these roads depends on
 * state in the other store: that the row is still absent, or that the row that
 * stands is still the one this save wrote. Asked on an earlier read, such a
 * condition is an answer about an earlier moment, and the request that changed
 * it in between loses its panel. The store asks it once more with its query
 * prepared, so nothing else of this process runs between the answer and the
 * write.
 */
export async function retireExternalMcpKeylessConnectionIdentityRow(
  identityId: string,
  onlyWhile?: () => boolean,
): Promise<void> {
  try {
    const { softDeleteNangoConnection } = await import(
      "@cinatra-ai/extensions/connection-identity-store"
    );
    await softDeleteNangoConnection(identityId, onlyWhile);
  } catch (err) {
    console.warn(
      "[external-mcp-registry] best-effort witnessed keyless identity retire failed",
      err instanceof Error ? err.message : String(err),
    );
  }
}

/** Whether a provider reaches this server through the proxy route only. Its saved key stays with the proxy then. */
const usesProxyRoute = (row: ExternalMcpServerRecord): boolean => row.allowedCatalogTools !== null;

/**
 * Decide the URL to inject into the LLM provider's tool definition for an
 * external MCP server. Rows with a non-null `allowedCatalogTools` (Layer B
 * enforcement enabled) route through the cinatra-side proxy at
 * `<publicBaseUrl>/api/external-mcp/proxy/<rowId>` — the proxy validates the
 * `execute_tool` `toolName` against the allowlist before forwarding upstream.
 * Rows with null `allowedCatalogTools` continue to inject the raw
 * `row.serverUrl` (Layer A native MCP allowlist is sufficient on its own).
 *
 * Returns null when proxy-mode is needed but no public base URL is configured
 * — caller must drop the row from the toolbox (fail-closed; better than
 * silently leaking the upstream URL).
 */
export function resolveInjectedMcpServerUrl(
  row: ExternalMcpServerRecord,
  publicBaseUrl: string | null,
): string | null {
  if (!usesProxyRoute(row)) {
    return row.serverUrl;
  }
  if (!publicBaseUrl) return null;
  const base = publicBaseUrl.replace(/\/+$/, "");
  return `${base}/api/external-mcp/proxy/${encodeURIComponent(row.id)}`;
}

export function upsertExternalMcpServer(input: ExternalMcpServerUpsertInput): void {
  // No list shows a server of this scope, and no write by its id reaches it (`isOfConnector`).
  if (input.scope === "org") {
    throw new Error("A server of an organization is registered with its saved connection, not by its id.");
  }
  assertNotManagedConnectorEndpoint(input.serverUrl);
  ensurePostgresSchema();
  const [written] = runPostgresQueriesSync({
    connectionString: getPostgresConnectionString(),
    queries: [
      {
        text: `INSERT INTO "${q(postgresSchema)}"."external_mcp_servers" (id, label, server_url, nango_connection_id, scope, org_id, user_id, enabled, allowed_tools, allowed_catalog_tools, transport, created_at, updated_at)
               SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now(), now()
                WHERE NOT ${isOfConnector("$4")}
               ON CONFLICT (id) DO UPDATE SET
                 label = EXCLUDED.label,
                 server_url = EXCLUDED.server_url,
                 nango_connection_id = EXCLUDED.nango_connection_id,
                 scope = EXCLUDED.scope,
                 org_id = EXCLUDED.org_id,
                 user_id = EXCLUDED.user_id,
                 enabled = EXCLUDED.enabled,
                 allowed_tools = EXCLUDED.allowed_tools,
                 allowed_catalog_tools = EXCLUDED.allowed_catalog_tools,
                 transport = EXCLUDED.transport,
                 updated_at = now()
               WHERE NOT ${isOfConnector()}
               RETURNING id`,
        values: [
          input.id,
          input.label,
          input.serverUrl,
          input.nangoConnectionId,
          input.scope,
          input.orgId,
          input.userId,
          input.enabled,
          input.allowedTools ?? null,
          input.allowedCatalogTools ?? null,
          input.transport ?? "unknown",
        ],
      },
    ],
  });
  invalidateCache();
  if (!written?.rowCount) {
    throw new Error("This server or its connection was saved for a connector and is not changed here.");
  }
}

export function deleteExternalMcpServer(id: string): void {
  ensurePostgresSchema();
  runPostgresQueriesSync({
    connectionString: getPostgresConnectionString(),
    queries: [
      {
        text: `DELETE FROM "${q(postgresSchema)}"."external_mcp_servers" WHERE id = $1 AND NOT ${isOfConnector()}`,
        values: [id],
      },
    ],
  });
  invalidateCache();
}

// ---------------------------------------------------------------------------
// TOCTOU-safe guarded writes (Refs cinatra#658)
//
// The privileged write actions (`createExternalMcpServerAction` /
// `deleteExternalMcpServerAction` and the `createServerHandler` /
// `deleteServerHandler` connector-setup bindings) authorize against a row, then
// mutate by id. The plain helpers above mutate UNCONDITIONALLY by id, so a row
// that changed scope/owner between the authorization read and the write (cache
// staleness across workers + a concurrent admin promotion) could be
// overwritten/deleted in violation of the authorized precondition.
//
// These helpers make the mutation CONDITIONAL on the row STILL matching the
// witnessed (authorized) scope+owner, so the write is atomic with the
// re-validated precondition. They throw `ExternalMcpServerWriteConflictError`
// when the row no longer matches (changed or vanished) — the caller treats that
// as an authorization denial (fail-closed), NEVER as a best-effort write.
// ---------------------------------------------------------------------------

/** Thrown by the guarded writes when the row no longer matches the authorized
 *  scope/owner at write time (the TOCTOU race fired). Fail-closed: callers map
 *  this to a "not authorized" denial, never a silent best-effort mutation. */
export class ExternalMcpServerWriteConflictError extends Error {
  constructor(message = "External MCP server changed under the authorized operation.") {
    super(message);
    this.name = "ExternalMcpServerWriteConflictError";
  }
}

/** The witnessed scope+owner the authorization decision was made against. The
 *  guarded write only proceeds if the row STILL matches this. */
export type ExternalMcpServerGuard = {
  scope: ExternalMcpServerScope;
  userId: string | null;
  /**
   * Optional compare-and-write witness of the row's CURRENT `nango_connection_id`
   * (cinatra#1407). When provided (a `string` or `null`), the guarded write/delete
   * ALSO requires the row's stored connection to still match the witnessed value —
   * so a concurrent re-key or keyless edit that changed the connection between the
   * fresh authz read and this write FAILS CLOSED (conflict) instead of resurrecting
   * a revoked pointer, orphaning a credential, or landing a row that advertises a
   * key it cannot mint. Omitted (`undefined`) keeps the legacy scope+owner-only
   * guard — the campaigns server actions, which do not manage the key column, omit
   * it (backward compatible).
   */
  nangoConnectionId?: string | null;
};

/**
 * Strict INSERT of a BRAND-NEW row (Refs cinatra#658). Unlike
 * `upsertExternalMcpServer`, this NEVER updates an existing row: `ON CONFLICT
 * (id) DO NOTHING RETURNING id` makes a colliding id a no-op, and a zero-row
 * result is surfaced as a conflict. This closes the residual race where a
 * caller-supplied id resolves to "no row" on the fresh authz read but is created
 * by a concurrent worker before this insert — the plain upsert would have
 * silently clobbered it. (Detecting the conflict via `rowCount` is reliable
 * without relying on the sync worker to propagate the pg duplicate-key code.)
 *
 * Returns the stamps of the row it created (cinatra#3485), so a caller with more
 * to do after the write can tell that row apart from a replacement somebody
 * created at the same id.
 */
export function insertExternalMcpServerStrict(
  input: ExternalMcpServerUpsertInput,
): ExternalMcpServerWriteStamps {
  assertNotManagedConnectorEndpoint(input.serverUrl);
  ensurePostgresSchema();
  const [result] = runPostgresQueriesSync({
    connectionString: getPostgresConnectionString(),
    queries: [
      {
        text: `INSERT INTO "${q(postgresSchema)}"."external_mcp_servers" (id, label, server_url, nango_connection_id, scope, org_id, user_id, enabled, allowed_tools, allowed_catalog_tools, transport, created_at, updated_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now(), now())
               ON CONFLICT (id) DO NOTHING
               RETURNING id, created_at, updated_at`,
        values: [
          input.id,
          input.label,
          input.serverUrl,
          input.nangoConnectionId,
          input.scope,
          input.orgId,
          input.userId,
          input.enabled,
          input.allowedTools ?? null,
          input.allowedCatalogTools ?? null,
          input.transport ?? "unknown",
        ],
      },
    ],
  });
  if ((result?.rowCount ?? 0) === 0) {
    throw new ExternalMcpServerWriteConflictError(
      "An external MCP server with this id already exists.",
    );
  }
  invalidateCache();
  return readWriteStamps((result?.rows ?? [])[0] as Record<string, unknown> | undefined);
}

/**
 * Guarded UPDATE of an EXISTING row (Refs cinatra#658). Sets the caller's
 * DESIRED final column values, but only if the row STILL matches the witnessed
 * `expected` scope+owner — so a row promoted/re-owned/deleted between the authz
 * read and this write fails closed instead of being clobbered. A legitimate
 * admin promotion (e.g. user->global) still works: the guard matches the
 * witnessed `scope='user'`+owner, and the SET applies the new scope.
 *
 * `user_id IS NOT DISTINCT FROM $expectedUserId` is the NULL-safe equality the
 * global/shared rows (NULL owner) require. When `expected.nangoConnectionId` is
 * provided, the row's CURRENT connection must ALSO still match (NULL-safe) — a
 * concurrent re-key/keyless-edit that moved the connection fails closed instead
 * of resurrecting a revoked pointer (cinatra#1407). Throws
 * `ExternalMcpServerWriteConflictError` on a zero-row match.
 *
 * Returns the stamps of the row it wrote (cinatra#3485): the creation instant it
 * left untouched and the update instant it stamped, which together name the row
 * this write landed on.
 */
export function updateExternalMcpServerGuarded(
  input: ExternalMcpServerUpsertInput,
  expected: ExternalMcpServerGuard,
): ExternalMcpServerWriteStamps {
  assertNotManagedConnectorEndpoint(input.serverUrl);
  ensurePostgresSchema();
  const witnessNango = expected.nangoConnectionId !== undefined;
  const values: unknown[] = [
    input.id,
    input.label,
    input.serverUrl,
    input.nangoConnectionId,
    input.scope,
    input.orgId,
    input.userId,
    input.enabled,
    input.allowedTools ?? null,
    input.allowedCatalogTools ?? null,
    input.transport ?? "unknown",
    expected.scope,
    expected.userId,
  ];
  if (witnessNango) values.push(expected.nangoConnectionId ?? null);
  const [result] = runPostgresQueriesSync({
    connectionString: getPostgresConnectionString(),
    queries: [
      {
        text: `UPDATE "${q(postgresSchema)}"."external_mcp_servers" SET
                 label = $2,
                 server_url = $3,
                 nango_connection_id = $4,
                 scope = $5,
                 org_id = $6,
                 user_id = $7,
                 enabled = $8,
                 allowed_tools = $9,
                 allowed_catalog_tools = $10,
                 transport = $11,
                 updated_at = now()
               WHERE id = $1
                 AND NOT ${isOfConnector()}
                 AND scope = $12
                 AND user_id IS NOT DISTINCT FROM $13${
                   witnessNango ? "\n                 AND nango_connection_id IS NOT DISTINCT FROM $14" : ""
                 }
               RETURNING id, created_at, updated_at`,
        values,
      },
    ],
  });
  if ((result?.rowCount ?? 0) === 0) {
    throw new ExternalMcpServerWriteConflictError();
  }
  invalidateCache();
  return readWriteStamps((result?.rows ?? [])[0] as Record<string, unknown> | undefined);
}

/**
 * Guarded DELETE (Refs cinatra#658). Deletes by id only if the row STILL matches
 * the witnessed `expected` scope+owner. A row that changed scope/owner or
 * vanished since the authz read fails closed (a delete that no longer matches
 * the authorized precondition is refused, not silently treated as success).
 * When `expected.nangoConnectionId` is provided, the row's CURRENT connection
 * must ALSO still match (NULL-safe) — so a concurrent re-key that moved the
 * connection fails the delete closed rather than removing a row (and orphaning
 * the new credential) under a stale view (cinatra#1407). Throws
 * `ExternalMcpServerWriteConflictError` on a zero-row match.
 */
export function deleteExternalMcpServerGuarded(
  id: string,
  expected: ExternalMcpServerGuard,
): void {
  ensurePostgresSchema();
  const witnessNango = expected.nangoConnectionId !== undefined;
  const values: unknown[] = [id, expected.scope, expected.userId];
  if (witnessNango) values.push(expected.nangoConnectionId ?? null);
  const [result] = runPostgresQueriesSync({
    connectionString: getPostgresConnectionString(),
    queries: [
      {
        text: `DELETE FROM "${q(postgresSchema)}"."external_mcp_servers"
               WHERE id = $1
                 AND NOT ${isOfConnector()}
                 AND scope = $2
                 AND user_id IS NOT DISTINCT FROM $3${
                   witnessNango ? "\n                 AND nango_connection_id IS NOT DISTINCT FROM $4" : ""
                 }
               RETURNING id`,
        values,
      },
    ],
  });
  if ((result?.rowCount ?? 0) === 0) {
    throw new ExternalMcpServerWriteConflictError();
  }
  invalidateCache();
}

// ---------------------------------------------------------------------------
// Orchestration injection helper
// ---------------------------------------------------------------------------

/**
 * Build the tools of the servers that are registered for the whole installation and
 * switched on, for a model that is offered all of them. The use of each is decided for the call,
 * as for a server that an agent names (`buildSingleExternalMcpTool`). One that is
 * refused, or that cannot be offered, is left out, and the others stay.
 */
export async function buildRegisteredExternalMcpServerTools(call?: ConnectionCall): Promise<LlmMcpServerTool[]> {
  try {
    const askedBy = call ?? (await callOfActorFrame());
    const tools = await Promise.all(
      listEnabledGlobalExternalMcpServers().map((row) => buildSingleExternalMcpTool(row.id, askedBy, true)),
    );
    return tools.filter((tool) => tool !== null);
  } catch (err) {
    console.warn(
      "[external-mcp-registry] buildRegisteredExternalMcpServerTools failed — returning empty list",
      err instanceof Error ? err.message : String(err),
    );
    return [];
  }
}

/** The person and the organization of the actor frame this call runs in. */
async function callOfActorFrame(): Promise<ConnectionCall> {
  const { connectionSubjectUserId } = await import("@/lib/connection-use-gate");
  const actor = getActorContext();
  return {
    userId: (actor && connectionSubjectUserId(actor)) ?? null,
    organizationId: actor?.organizationId ?? null,
    authSource: actor?.authSource,
  };
}

/**
 * Build a single LlmMcpServerTool for the registered server that is named by its
 * id or its label: the server whose connection the call takes, by its label or
 * the package of its connector, then exact id match, then exact label match. An agent may name any
 * server. For a list that is offered to a model (`forAll`), only one that is
 * registered for the whole installation counts, also when its use is decided.
 *
 * Its use is decided for the call (cinatra#7169, `decideExternalMcpServerUse`):
 * for the `call` that is given, otherwise for the person and the organization of
 * the actor frame. The list this process holds only says which server is
 * meant. The address, the settings and the key are the ones that were decided on.
 *
 * Null when no server has the name, when its use is refused, when its saved key
 * cannot be read, or when it cannot be offered to a provider: the agent then works
 * without this one server.
 */
export async function buildSingleExternalMcpTool(
  idOrLabel: string,
  call?: ConnectionCall,
  forAll = false,
): Promise<LlmMcpServerTool | null> {
  try {
    const askedBy = call ?? (await callOfActorFrame());
    const own = forAll ? null : await connectorServerNamed(idOrLabel, askedBy);
    const allRows = forAll ? listEnabledGlobalExternalMcpServers() : listExternalMcpServers();
    const byId = own ?? allRows.find((r) => r.id === idOrLabel);
    const named = byId ?? allRows.find((r) => r.label === idOrLabel);
    if (!named) return null;

    const { decideExternalMcpServerUse } = await import("@/lib/external-mcp-server-use");
    const { server, readKey } = await decideExternalMcpServerUse(
      named.id,
      askedBy,
    );
    // The list can be older than the registration: a label must still be its label,
    // or the agent gets a server that it did not name.
    if (!byId && server.label !== idOrLabel) {
      console.warn(`[external-mcp-registry] the server "${idOrLabel}" is left out: it has another name now`);
      return null;
    }
    if (forAll && server.scope !== "global") {
      console.warn(`[external-mcp-registry] ${server.label} is left out: it is not registered for the whole installation any more`);
      return null;
    }
    if (isPrivateUrl(server.serverUrl)) {
      console.log(
        `[external-mcp-registry] skipping ${server.label} (${server.serverUrl}) — private URL not reachable by LLM provider`,
      );
      return null;
    }

    const { publicBaseUrl } = getMcpPublicBaseUrl();
    const injectedUrl = resolveInjectedMcpServerUrl(server, publicBaseUrl);
    if (injectedUrl === null) {
      // Proxy URL required (catalog allowlist present) but public base URL
      // is not configured. Fail-closed: drop the row from the toolbox.
      console.warn(
        `[external-mcp-registry] skipping ${server.label} — Layer B catalog allowlist requires a configured public base URL`,
      );
      return null;
    }

    // The proxy route decides each call again and adds the key itself.
    const throughProxy = usesProxyRoute(server);
    const key = throughProxy ? null : await readKey();
    if (!throughProxy && !key) {
      console.warn(`[external-mcp-registry] ${server.label} is left out: its saved key could not be read`);
      return null;
    }

    return {
      type: "mcp",
      serverLabel: `external-${server.id}`,
      serverUrl: injectedUrl,
      headers: key ? { Authorization: `Bearer ${key}` } : undefined,
      serverDescription: `External MCP server: ${server.label}`,
      allowedTools: server.allowedTools,
      approval: "auto_execute",
      // Transport persisted on the row (llm-providers S2, #1713); legacy rows
      // classify as "unknown". Never inferred from serverUrl.
      transport: server.transport,
    };
  } catch (err) {
    console.warn(
      `[external-mcp-registry] the server "${idOrLabel}" is left out:`,
      err instanceof Error ? err.message : String(err),
    );
    return null;
  }
}

// ---------------------------------------------------------------------------
// Servers of connectors (cinatra#7174).
//
// A connector that talks to an outside MCP server keeps a connection as every
// other connector does: a person saves it in an organization, its record names the
// package of the connector, and its sharing setting says who uses it. Several
// stand side by side. The registration row holds the address and the settings.
// The package is given by the host code that knows which connector calls
// (`FOR_CALLING_CONNECTOR`), never by the connector.
//
// Every save stores its key under a new connection id. What is in use then
// changes in ONE transaction, and the saves and disconnects of one person for one
// connector take turns. A key is deleted only when nothing points to it.
// ---------------------------------------------------------------------------

/** Who saves a connection of a connector, and in which organization. */
export type ConnectionHolder = { packageName: string; userId: string; organizationId: string };

/** Run statements on the database without blocking the process; `transaction` makes them one step. */
async function onDatabase(
  queries: { text: string; values?: unknown[] }[],
  transaction = false,
): Promise<Record<string, unknown>[][]> {
  ensurePostgresSchema();
  const { runPostgresQueriesAsync } = await import("@/lib/postgres-async");
  const results = await runPostgresQueriesAsync({
    connectionString: getPostgresConnectionString(),
    transaction,
    queries,
  });
  return results.map((result) => result.rows as Record<string, unknown>[]);
}

/** The record `c` of the connection that one person saved for one connector in one organization. */
const SAVED_BY_HOLDER = `c.connector_key = 'externalMcp' AND c.connector_package_id = $1
   AND c.organization_id = $2 AND c.owner_user_id = $3 AND c.deleted_at IS NULL`;
const holderValues = (holder: ConnectionHolder) => [holder.packageName, holder.organizationId, holder.userId];

/** The server that this person saved for the connector in this organization. Null without one. */
export async function readServerOfHolder(holder: ConnectionHolder): Promise<ExternalMcpServerRecord | null> {
  const [rows] = await onDatabase([
    {
      text: `SELECT r.* FROM ${serverTable()} r JOIN ${identityTable()} c ON c.connection_id = r.nango_connection_id WHERE ${SAVED_BY_HOLDER}`,
      values: holderValues(holder),
    },
  ]);
  return rows[0] ? { ...toExternalMcpServerRecord(rows[0] as ExternalMcpServerRow), userId: holder.userId } : null;
}

/** The person and the organization of the trusted context this call runs in. */
async function callOfTrustedContext(): Promise<ConnectionCall> {
  const { resolveExtensionActorSummary } = await import("@/lib/extension-host-actor");
  const context = await resolveExtensionActorSummary();
  return { userId: context?.userId ?? null, organizationId: context?.organizationId ?? null };
}

/**
 * The server of a connector whose connection a call takes, with the person who saved
 * it as its `userId`. `selectConnectionForCall` decides which one that is. Null when
 * the call may use none; an `AmbiguousSharedConnectionError` when several are shared
 * and none is its own.
 */
export async function getServerForCall(
  packageName: string,
  givenCall?: ConnectionCall,
): Promise<ExternalMcpServerRecord | null> {
  const { selectConnectionForCall } = await import("@/lib/connection-use-gate");
  const call = givenCall ?? (await callOfTrustedContext());
  // A save between the choice and the read renames the connection: then it is chosen once more.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const connection = await selectConnectionForCall(packageName, call);
    if (!connection) return null;
    const [rows] = await onDatabase([
      { text: `SELECT r.* FROM ${serverTable()} r WHERE r.nango_connection_id = $1`, values: [connection.connectionId] },
    ]);
    if (rows[0]) return { ...toExternalMcpServerRecord(rows[0] as ExternalMcpServerRow), userId: connection.ownerUserId };
  }
  return null;
}

/** The server that a call names by its label, or by the package of its connector. Null unless it is one. */
async function connectorServerNamed(name: string, call: ConnectionCall): Promise<ExternalMcpServerRecord | null> {
  if (!call.userId || !call.organizationId) return null;
  const [packages] = await onDatabase([
    {
      text: `SELECT DISTINCT c.connector_package_id AS name
               FROM ${serverTable()} r JOIN ${identityTable()} c ON c.connection_id = r.nango_connection_id
              WHERE c.connector_key = 'externalMcp' AND c.deleted_at IS NULL AND c.organization_id = $1
                AND c.connector_package_id NOT LIKE '@cinatra-ai/host:%' AND (r.label = $2 OR c.connector_package_id = $2)`,
      values: [call.organizationId, name],
    },
  ]);
  return packages.length === 1 ? getServerForCall(String(packages[0].name), call) : null;
}

/**
 * The key of a server for the connector that calls. For a server that a connector
 * saved, only that connector gets it, and only when the connection may be used in
 * the call: the decision of every outside server (`decideExternalMcpServerUse`),
 * on what the database holds now and not on the record that the caller has. Null
 * when it is refused.
 */
export async function readKeyForConnector(
  packageName: string,
  server: Pick<ExternalMcpServerRecord, "nangoConnectionId">,
  givenCall?: ConnectionCall,
): Promise<string | null> {
  if (!server.nangoConnectionId) return null;
  const [rows] = await onDatabase([
    {
      text: `SELECT r.*, c.connector_package_id AS package_name
               FROM ${serverTable()} r JOIN ${identityTable()} c ON c.connection_id = r.nango_connection_id
              WHERE c.connector_key = 'externalMcp' AND c.deleted_at IS NULL AND r.nango_connection_id = $1`,
      values: [server.nangoConnectionId],
    },
  ]);
  const stored = rows.find((row) => row.package_name === packageName) as ExternalMcpServerRow | undefined;
  if (!stored) return resolveExternalMcpServerBearer(server as ExternalMcpServerRecord);
  const { decideExternalMcpServerUse } = await import("@/lib/external-mcp-server-use");
  const { ConnectionUseDeniedError } = await import("@/lib/connection-use-gate");
  try {
    const { server: decided, readKey } = await decideExternalMcpServerUse(stored.id, givenCall ?? (await callOfTrustedContext()));
    // A save in between gives the same row another address and another key: the caller
    // still has the former address, so it gets no key.
    return decided.nangoConnectionId === server.nangoConnectionId ? await readKey() : null;
  } catch (err) {
    if (err instanceof ConnectionUseDeniedError) return null;
    throw err;
  }
}

/** The saves and disconnects of one person for one connector take turns until their transaction ends. */
const takeTurn = (holder: ConnectionHolder) => ({
  text: "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
  values: [JSON.stringify(["connector-server", postgresSchema, ...holderValues(holder)])],
});

/**
 * Delete a key that nothing points to. One that is in use stays. A failure is
 * logged with the connection id, by which the key can be found in the key store;
 * the key itself is not known here. Never throws.
 */
async function deleteUnusedKey(connectionId: string): Promise<void> {
  let unused = false;
  try {
    const [inUse] = await onDatabase([
      {
        text: `SELECT 1 FROM ${serverTable()} WHERE nango_connection_id = $1
               UNION ALL
               SELECT 1 FROM ${identityTable()} WHERE connector_key = 'externalMcp' AND connection_id = $1 AND deleted_at IS NULL`,
        values: [connectionId],
      },
    ]);
    if (inUse.length > 0) return;
    unused = true;
    await deleteNangoConnection(EXTERNAL_MCP_NANGO_PROVIDER_CONFIG_KEY, connectionId);
  } catch {
    console.error(
      unused
        ? `[external-mcp-registry] the key of the ended connection ${connectionId} could not be deleted from the key store. Nothing uses it any more.`
        : `[external-mcp-registry] it could not be read whether the connection ${connectionId} is in use. Its key stays in the key store.`,
    );
  }
}

/**
 * Save the connection of a person for a connector. The caller has checked that the
 * person may. It renews the one this person has, also with another address, and
 * touches no other one. The record of the connection stays the same one, so its
 * sharing setting stays as it is; the first save shares it with the workspace.
 *
 * A save that stops before the end changes nothing of what is in use.
 */
export async function saveConnectorServer(
  input: {
    holder: ConnectionHolder;
    label: string;
    serverUrl: string;
    apiKey: string;
    allowedTools: string[] | null;
    allowedCatalogTools: string[] | null;
  },
  onStep?: (step: "import" | "readback" | "row-upsert" | "cleanup") => void,
): Promise<void> {
  const { holder } = input;
  if (!holder.packageName || !holder.userId || !holder.organizationId) {
    throw new Error("A connection is saved for a connector, by a person, in an organization.");
  }
  assertNotManagedConnectorEndpoint(input.serverUrl);
  const { SHARED_CONNECTION_SEED } = await import("@/lib/connection-identity-seam");

  const connectionId = `external-mcp-${randomUUID()}`;
  // Written before the key, so that a process that ends in between leaves a trace of it.
  console.log(`[external-mcp-registry] a key is being stored under the connection ${connectionId}`);
  let former: Record<string, unknown>[];
  try {
    await storeExternalMcpKey(connectionId, input.apiKey, onStep);
    onStep?.("row-upsert");
    [, former] = await onDatabase(
      [
        takeTurn(holder),
        {
          text: `SELECT c.connection_id FROM ${identityTable()} c WHERE ${SAVED_BY_HOLDER}`,
          values: holderValues(holder),
        },
        {
          text: `UPDATE ${serverTable()} r
                    SET label = $4, server_url = $5, nango_connection_id = $6, enabled = true,
                        allowed_tools = $7, allowed_catalog_tools = $8, updated_at = now()
                   FROM ${identityTable()} c WHERE ${SAVED_BY_HOLDER} AND r.nango_connection_id = c.connection_id`,
          values: [
            ...holderValues(holder), input.label, input.serverUrl, connectionId, input.allowedTools, input.allowedCatalogTools,
          ],
        },
        {
          text: `INSERT INTO ${serverTable()} (id, label, server_url, nango_connection_id, scope, org_id, enabled, allowed_tools, allowed_catalog_tools)
                 SELECT $1, $2, $3, $4, 'org', $5, true, $6, $7
                  WHERE NOT EXISTS (SELECT 1 FROM ${serverTable()} WHERE nango_connection_id = $4)`,
          values: [
            randomUUID(), input.label, input.serverUrl, connectionId, holder.organizationId,
            input.allowedTools, input.allowedCatalogTools,
          ],
        },
        {
          text: `UPDATE ${identityTable()} c SET connection_id = $4 WHERE ${SAVED_BY_HOLDER}`,
          values: [...holderValues(holder), connectionId],
        },
        {
          text: `INSERT INTO ${identityTable()} (connector_package_id, organization_id, owner_user_id, connector_key, connection_id)
                 VALUES ($1, $2, $3, 'externalMcp', $4)
                 ON CONFLICT (connector_key, connection_id) WHERE deleted_at IS NULL DO NOTHING`,
          values: [...holderValues(holder), connectionId],
        },
        {
          text: `INSERT INTO "${q(postgresSchema)}"."extension_access_policy" (resource_kind, resource_id, policy, installed_by_user_id)
                 SELECT 'connection', c.id::text, $2::jsonb, $3 FROM ${identityTable()} c
                  WHERE c.connector_key = 'externalMcp' AND c.connection_id = $1 AND c.deleted_at IS NULL
                 ON CONFLICT (resource_kind, resource_id) DO NOTHING`,
          values: [connectionId, JSON.stringify(SHARED_CONNECTION_SEED), holder.userId],
        },
      ],
      true,
    );
  } catch (err) {
    await deleteUnusedKey(connectionId);
    throw err;
  }
  onStep?.("cleanup");
  for (const connection of former) await deleteUnusedKey(String(connection.connection_id));
}

/** End the connection of a person for a connector: its record, its registration and its key. No other one ends. */
export async function disconnectConnectorServer(holder: ConnectionHolder): Promise<void> {
  const [, , ended] = await onDatabase(
    [
      takeTurn(holder),
      {
        text: `DELETE FROM ${serverTable()} r USING ${identityTable()} c WHERE ${SAVED_BY_HOLDER} AND r.nango_connection_id = c.connection_id`,
        values: holderValues(holder),
      },
      {
        text: `UPDATE ${identityTable()} c SET deleted_at = now() WHERE ${SAVED_BY_HOLDER} RETURNING c.connection_id`,
        values: holderValues(holder),
      },
    ],
    true,
  );
  for (const connection of ended) await deleteUnusedKey(String(connection.connection_id));
}

// ---------------------------------------------------------------------------
// Twenty CRM connect flow (issue cinatra-ai/twenty-connector#39).
//
// An administrator gives an instance URL and an API key on the
// setup page of the connector. This code (a) guards and normalizes the URL,
// (b) asks the instance whether it takes the key, before anything is stored, and
// (c) saves the connection of that person (`saveConnectorServer`).
//
// It lives HERE (rather than a dedicated module) so the connect flow adds NO new
// module to the locked route graphs that reach the external-MCP registry.
//
// SECURITY (codex-converged, issue #39):
//   - The pasted key is NEVER logged (errors carry a generic message only).
//   - The key transits this SERVER action in-process only; it is stored sealed
//     at rest by Nango. cinatra keeps no plaintext copy (the row has no key
//     column — only the connection id).
//   - ALL authority is derived from the trusted session by the caller (the
//     "use server" action) — this code takes only the instance URL + key. It
//     NEVER accepts a caller-supplied Nango connection id / provider key / row
//     id / scope (a client-supplied pointer is a credential-routing hazard).
// ---------------------------------------------------------------------------

/** The label of a saved Twenty workspace, by which an agent can name it. */
export const TWENTY_ROW_LABEL = "Twenty CRM";
/**
 * Layer-B catalog allowlist — the read tools the Twenty MCP proxy permits on
 * every execute_tool. READ-ONLY at first; write verbs land with the
 * agent-rewrite cutover. Native MCP tools are controlled by Layer A allowedTools,
 * NOT Layer B — never include them here. Shared with dev-auto-setup.
 */
export const TWENTY_LAYER_B_CATALOG_TOOLS: readonly string[] = [
  "find_companies",
  "find_people",
  "find_one_company",
  "find_one_person",
  "get_views",
] as const;

/** A user-actionable Twenty connect failure. The message is safe to surface
 *  (never carries the key or a readback value). */
export class TwentyConnectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TwentyConnectionError";
  }
}

/**
 * True for a hostname that is loopback, RFC-1918 private, or link-local (incl.
 * the 169.254.169.254 cloud-metadata address). The probe + the LLM-facing proxy
 * both make server-side requests to serverUrl, so a private target is an SSRF
 * hazard. NOTE: checks the literal host only; a public DNS name that resolves to
 * a private address (DNS rebinding) is NOT caught here — that residual is shared
 * with the existing external-MCP proxy surface and is tracked as follow-up.
 */
function isPrivateOrLinkLocalHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return (
    h === "localhost" ||
    h === "::1" ||
    h.endsWith(".local") ||
    h.endsWith(".internal") ||
    /^127\./.test(h) ||
    /^10\./.test(h) ||
    /^192\.168\./.test(h) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(h) ||
    /^169\.254\./.test(h) ||
    h === "0.0.0.0" ||
    /^f[cd][0-9a-f]{2}:/.test(h) ||
    /^fe80:/.test(h)
  );
}

/**
 * Validate + normalize a Twenty instance URL and derive the REST base (for the
 * live probe) + the MCP endpoint (persisted as the row's serverUrl). Throws a
 * TwentyConnectionError on a bad URL. Guard: http only for localhost; https +
 * public otherwise (private/link-local/metadata rejected). A trailing slash and
 * any pasted /mcp suffix are normalized away.
 */
export function normalizeTwentyInstanceUrl(raw: string): { restBase: string; mcpUrl: string } {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) throw new TwentyConnectionError("Enter your Twenty instance URL.");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new TwentyConnectionError("Enter a valid instance URL, including https://.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new TwentyConnectionError("The instance URL must start with http:// or https://.");
  }
  const isLocalhost =
    url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !isLocalhost) {
    throw new TwentyConnectionError("The instance URL must use HTTPS.");
  }
  if (!isLocalhost && isPrivateOrLinkLocalHost(url.hostname)) {
    throw new TwentyConnectionError(
      "The instance URL must be a public address (private or link-local addresses are not allowed).",
    );
  }
  const path = url.pathname.replace(/\/+$/, "").replace(/\/mcp$/i, "");
  const restBase = `${url.origin}${path}`;
  return { restBase, mcpUrl: `${restBase}/mcp` };
}

/**
 * Live-probe a Twenty API key against the instance's REST surface. Returns
 * "ok" | "unauthorized" | "unreachable". Never logs the key.
 */
async function probeTwentyKey(
  restBase: string,
  apiKey: string,
  timeoutMs = 8000,
): Promise<"ok" | "unauthorized" | "unreachable"> {
  const url = `${restBase.replace(/\/+$/, "")}/rest/companies?limit=1`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
      signal: controller.signal,
    });
    if (res.ok) return "ok";
    if (res.status === 401 || res.status === 403) return "unauthorized";
    return "unreachable";
  } catch {
    return "unreachable";
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The step of `saveTwentyConnection` that was running when it stopped
 * (cinatra#4112). A caller that passes a `trace` reads it after a throw to
 * name the failing step with a fixed word; it never carries error text, a key
 * or an address.
 */
export type TwentySaveStage =
  | "key"
  | "url"
  | "nango-config"
  | "probe"
  | "probe-unauthorized"
  | "probe-unreachable"
  | "nango-import"
  | "readback"
  | "row-upsert"
  | "cleanup"
  | "done";

/**
 * Connect a person to a Twenty workspace, or connect it anew. The caller has
 * checked that the person may change connections of the connector. Somebody else
 * can be connected to the same address with a key of their own.
 *
 * `trace` (optional, cinatra#4112): the function writes the step it is running
 * into `trace.stage` before each step, so a caller can name the failing step
 * after a throw. It changes nothing else.
 */
export async function saveTwentyConnection(
  input: {
    instanceUrl: string;
    apiKey: string;
    /** The connector, the person who saves, and the organization. */
    holder: ConnectionHolder;
  },
  trace?: { stage: TwentySaveStage },
): Promise<void> {
  const at = (stage: TwentySaveStage) => {
    if (trace) trace.stage = stage;
  };
  at("key");
  const apiKey = (input.apiKey ?? "").trim();
  if (!apiKey) throw new TwentyConnectionError("Enter your Twenty API key.");
  at("url");
  const { restBase, mcpUrl } = normalizeTwentyInstanceUrl(input.instanceUrl);

  at("nango-config");
  if (!isNangoConfigured()) {
    throw new TwentyConnectionError(
      "The connection service (Nango) is not configured — an administrator must run `cinatra setup nango` first.",
    );
  }

  // MANDATORY live probe BEFORE any persistence (fail-closed).
  at("probe");
  const probe = await probeTwentyKey(restBase, apiKey);
  if (probe === "unauthorized") {
    at("probe-unauthorized");
    throw new TwentyConnectionError(
      "Twenty rejected that API key (401/403). Check the key and try again.",
    );
  }
  if (probe !== "ok") {
    at("probe-unreachable");
    throw new TwentyConnectionError(
      "Could not reach the Twenty instance to verify the key — check the instance URL and that Twenty is reachable.",
    );
  }

  await saveConnectorServer(
    {
      holder: input.holder,
      label: TWENTY_ROW_LABEL,
      serverUrl: mcpUrl,
      apiKey,
      allowedTools: null,
      allowedCatalogTools: [...TWENTY_LAYER_B_CATALOG_TOOLS],
    },
    (step) => at(step === "import" ? "nango-import" : step),
  );
  at("done");
}

// DEV-ONLY seeded-actor holder (cinatra#1238). The dev-boot shell
// (`dev-auto-setup.ts`) resolves the deterministic dev user+org and PUSHES it
// here via `setDevActorForExternalMcp` BEFORE invoking any connector devSetup
// hook. `devAttachTwentyBearerFromMintedKey` reads it instead of importing the
// wide dev-auto-setup module graph — that edge would grow the production
// route-graph of every route reachable through this broadly-imported registry.
// When the fixture account is not available on the boot (refused on a reachable
// instance, or by a closed registration), the shell pushes the instance's first
// administrator and their organisation instead (cinatra#4112,
// `adoptFirstAdministratorAsConnectionOwner`). Null off dev boot; the writer
// fails closed when unset.
//
// ONE HOLDER PER PROCESS (cinatra#4112): a production build (Next.js 16,
// Turbopack) can hold this module more than once. The build of the 2af80105
// preview carries it under three module ids, and the host binder
// (`register-host-connector-services.ts`) under three; the boot shell and the
// binder instrumentation loads share one instance, and the other two binders
// sit in chunks that 206 entries and 46 entries load. Each binder instance
// publishes the process-wide `@cinatra-ai/host:external-mcp-registry` provider
// once, and a later publication replaces an earlier one. With a module-local
// holder, an attach through another instance reads no owner. The holder is
// therefore on `globalThis`, as the row cache above is, under a `Symbol.for`
// key, as the capability registry's is, so every instance reads one holder.
type DevActorForExternalMcp = { userId: string; organizationId: string };
const DEV_ACTOR_HOLDER_KEY = Symbol.for("@cinatra-ai/host:external-mcp-registry/dev-actor/v1");
type DevActorHolder = { [k: symbol]: DevActorForExternalMcp | null | undefined };

function readSeededDevActorForExternalMcp(): DevActorForExternalMcp | null {
  return (globalThis as unknown as DevActorHolder)[DEV_ACTOR_HOLDER_KEY] ?? null;
}

/** DEV-ONLY: the dev-boot shell pushes (or clears) the seeded dev-actor owner. */
export function setDevActorForExternalMcp(actor: DevActorForExternalMcp | null): void {
  (globalThis as unknown as DevActorHolder)[DEV_ACTOR_HOLDER_KEY] = actor
    ? { userId: actor.userId, organizationId: actor.organizationId }
    : null;
}

/**
 * DEV-ONLY (cinatra#4387): the owner of the install-made connections that the
 * dev-boot shell pushed through `setDevActorForExternalMcp` on THIS boot — the
 * fixture account, or the first administrator and that administrator's
 * organisation (cinatra#4112). Null off a dev/preview boot, or when the boot
 * found no owner. A copy is returned, so a caller cannot change the holder.
 * The host binds it to a dev-hook instance save itself; a hook never sees it.
 */
export function getDevInstallConnectionOwner(): { userId: string; organizationId: string } | null {
  const actor = readSeededDevActorForExternalMcp();
  return actor ? { userId: actor.userId, organizationId: actor.organizationId } : null;
}

/**
 * DEV-ONLY (cinatra#1238): attach a freshly dev-minted Twenty workspace API key
 * through the SAME sanctioned path the setup-page connect flow uses
 * (`saveTwentyConnection`), then VERIFY the gated bearer resolver actually mints
 * it. This closes the demo-boot credential gap: the twenty-connector's dev-mint
 * used to import the raw Nango credential directly, and the key read of the
 * connector (`readKeyForConnector`) then refuses it: it requires the saved
 * connection + sharing that ONLY the sanctioned save writes (a raw
 * `getNangoCredentials` readback passes — a false positive — while the gated
 * resolver returns null → the agent 401s). `saveTwentyConnection` runs the live
 * key probe, the Nango import + readback, the save of the server and of the
 * connection with its sharing, and the prior-key cleanup — all bound to the
 * seeded dev actor.
 *
 * A connection is saved in an organization, so this fails CLOSED
 * (`resolved:false`) when no dev actor / org resolves. Never throws. SECRET BOUNDARY: the key is never logged or returned;
 * any thrown message (a generic `TwentyConnectionError`) is swallowed.
 *
 * NAMED FAILURE (cinatra#4112): a result that is not resolved carries
 * `failure`, one fixed word for the step that stopped it — `no-owner` (no
 * pushed owner with an organisation), the `TwentySaveStage` word of the
 * sanctioned save's step that threw (`key`, `url`, `nango-config`,
 * `probe-unauthorized`, `probe-unreachable`, `nango-import`, `readback`,
 * `row-upsert`), `no-row`,
 * `resolver-null` or `resolver-error` — and the host logs that word
 * once on the line `[dev-attach:twenty] not resolved: <word>`. The word never
 * carries error text, a key or an address.
 */
export type DevAttachTwentyFailure =
  | "no-owner"
  | TwentySaveStage
  | "no-row"
  | "resolver-null"
  | "resolver-error";

function devAttachNotResolved(
  failure: DevAttachTwentyFailure,
  connectionId: string | null,
): { resolved: false; connectionId: string | null; failure: DevAttachTwentyFailure } {
  try {
    console.log(`[dev-attach:twenty] not resolved: ${failure}`);
  } catch {
    // A throwing log sink never fails the attach.
  }
  return { resolved: false, connectionId, failure };
}

export async function devAttachTwentyBearerFromMintedKey(packageName: string, input: {
  instanceUrl: string;
  apiKey: string;
}): Promise<{ resolved: boolean; connectionId: string | null; failure?: DevAttachTwentyFailure }> {
  // The seeded dev-actor owner is PUSHED by the dev-boot shell
  // (`dev-auto-setup.ts` -> `setDevActorForExternalMcp`, seeded BEFORE any
  // connector devSetup hook runs). Reading it from the process-wide holder —
  // rather than importing the dev-auto-setup module — keeps that wide dev-boot
  // graph OUT of the production route-graph pressure (this registry is broadly
  // reachable from /api/mcp, /chat, etc.; the edge would grow every route).
  const actor = readSeededDevActorForExternalMcp();
  if (!actor?.userId || !actor.organizationId) {
    return devAttachNotResolved("no-owner", null);
  }
  const trace: { stage: TwentySaveStage } = { stage: "key" };
  try {
    await saveTwentyConnection(
      {
        instanceUrl: input.instanceUrl,
        apiKey: input.apiKey,
        holder: { packageName, ...actor },
      },
      trace,
    );
  } catch {
    return devAttachNotResolved(trace.stage, null);
  }
  // Verify the GATED resolver — not just the raw Nango readback — now mints a
  // bearer, so the returned `resolved` is honest end-to-end (the row is upserted
  // inside saveTwentyConnection, so it exists here on the first boot).
  let row: ExternalMcpServerRecord | null;
  try {
    row = await readServerOfHolder({ packageName, ...actor });
  } catch {
    return devAttachNotResolved("no-row", null);
  }
  if (!row) return devAttachNotResolved("no-row", null);
  let bearer: string | null;
  try {
    bearer = await readKeyForConnector(packageName, row, actor);
  } catch {
    return devAttachNotResolved("resolver-error", row.nangoConnectionId);
  }
  if (bearer == null) return devAttachNotResolved("resolver-null", row.nangoConnectionId);
  return { resolved: true, connectionId: row.nangoConnectionId };
}

/**
 * DEV/PREVIEW-ONLY (cinatra#4112, cinatra#4137): hand the install-made
 * connection of the connector `packageName` that the REFUSED development fixture
 * account saved to the owner the boot shell pushed (the instance's first
 * administrator), when both are in the same organization. An earlier, private boot made the
 * connection for the fixture account; on a boot that refuses that account the
 * connection must follow the new owner, or the connector's hook keeps a
 * connection nobody can change. Generic: the connector's own devSetup hook asks
 * for it through the host's dev-setup helpers, answering `checkKey` (does its
 * service still accept the stored key?); this registry names no connector.
 *
 * NARROW BY CONSTRUCTION: it acts only when an owner is pushed AND the row's
 * live `externalMcp` identity is owned by `refusedFixtureUserId`, the fixture
 * account the shell refused on THIS boot. Any other owner is left alone.
 *
 * NEVER WORSE THAN BEFORE. Only the connector's service rejecting the stored
 * key is a reason to remove anything; every other uncertainty leaves the
 * connection as it is for a later boot:
 *   - The stored key cannot be read (the gated resolver answers nothing — the
 *     connection service's reader cannot tell a missing key from a failed
 *     read), or the check cannot reach the service: nothing changes
 *     ("deferred").
 *   - The check answers "unauthorized": the connection is removed through
 *     `disconnectConnectorServer` ("cleared"), so the hook mints
 *     ONE fresh key and attaches it for the new owner.
 *   - The check answers "ok": the key, the Nango connection and the row stay
 *     exactly as they are and only the OWNERSHIP moves, in one statement and only
 *     while the fixture still owns the connection ("reowned"). Its sharing stays.
 *   - A check that throws, or any other failure: "failed".
 *
 * Never throws. SECRET BOUNDARY: the key is never logged or returned; it goes
 * to `checkKey` only.
 */
export async function devReownRefusedFixtureConnection(input: {
  packageName: string;
  refusedFixtureUserId: string;
  checkKey: (input: { apiKey: string; serverUrl: string }) => Promise<"ok" | "unauthorized" | "unreachable">;
}): Promise<
  "no-owner" | "no-connection" | "not-fixture-owned" | "deferred" | "reowned" | "cleared" | "failed"
> {
  const actor = readSeededDevActorForExternalMcp();
  const fixtureUserId = input.refusedFixtureUserId;
  if (!actor?.userId || !actor.organizationId || !fixtureUserId || actor.userId === fixtureUserId) {
    return "no-owner";
  }
  try {
    const { packageName } = input;
    const fixture: ConnectionHolder = { packageName, userId: fixtureUserId, organizationId: actor.organizationId };
    const row = await readServerOfHolder(fixture);
    if (!row) {
      const isConnected = await getServerForCall(packageName, actor).then(Boolean, async (error: unknown) => {
        const { AmbiguousSharedConnectionError } = await import("@/lib/connection-use-gate");
        if (error instanceof AmbiguousSharedConnectionError) return true; // several other people share theirs
        throw error;
      });
      return isConnected ? "not-fixture-owned" : "no-connection";
    }
    if (!isNangoConfigured()) return "deferred";

    // Read through the GATED resolver (the connection's own use-gate), never
    // a raw credential read. No answer is not proof the key is gone.
    const apiKey = await readKeyForConnector(packageName, row, actor);
    if (typeof apiKey !== "string" || apiKey.length === 0) return "deferred";
    const verdict = await input.checkKey({ apiKey, serverUrl: row.serverUrl });
    if (verdict === "unauthorized") {
      await disconnectConnectorServer(fixture);
      return "cleared";
    }
    if (verdict !== "ok") return "deferred";
    // A person has one connection for a connector, so one who has their own gets no second.
    const [, moved] = await onDatabase(
      [
        takeTurn({ ...fixture, userId: actor.userId }),
        {
          text: `UPDATE ${identityTable()} c SET owner_user_id = $4
                  WHERE ${SAVED_BY_HOLDER} AND c.connection_id = $5
                    AND NOT EXISTS (SELECT 1 FROM ${identityTable()} own
                         WHERE own.connector_key = 'externalMcp' AND own.connector_package_id = $1
                           AND own.organization_id = $2 AND own.owner_user_id = $4 AND own.deleted_at IS NULL)
                  RETURNING c.id`,
          values: [...holderValues(fixture), actor.userId, row.nangoConnectionId],
        },
        {
          // The sharing setting counts the person who installed like the owner.
          text: `UPDATE "${q(postgresSchema)}"."extension_access_policy" p SET installed_by_user_id = $2
                   FROM ${identityTable()} c
                  WHERE p.resource_kind = 'connection' AND p.resource_id = c.id::text AND p.installed_by_user_id = $3
                    AND c.connector_key = 'externalMcp' AND c.connection_id = $1 AND c.owner_user_id = $2 AND c.deleted_at IS NULL`,
          values: [row.nangoConnectionId, actor.userId, fixtureUserId],
        },
      ],
      true,
    );
    if (moved.length === 1) return "reowned";
    // The new owner has their own. Nobody could end the other one, which is still shared.
    await disconnectConnectorServer(fixture);
    return "not-fixture-owned";
  } catch {
    return "failed";
  }
}

/** Call-time row-only run-start read. No schema init, cache fill, endpoint
 * sweep, bearer retrieval, or identity creation. The existing use-gate decides
 * access after this reader; enabled row/address alone grants nobody use. */
export async function listExternalMcpServersForPreflight(): Promise<ExternalMcpServerRecord[]> {
  if (process.env.NEXT_PHASE === "phase-production-build") throw new Error("Connection metadata unavailable");
  try {
    const { runPostgresQueriesAsync } = await import("@/lib/postgres-async");
    const [result] = await runPostgresQueriesAsync({connectionString:getPostgresConnectionString(),transaction:false,queries:[{text:`SELECT id, label, server_url, nango_connection_id, scope, org_id, user_id, enabled, allowed_tools, allowed_catalog_tools, transport, created_at, updated_at FROM "${q(postgresSchema)}"."external_mcp_servers" ORDER BY created_at ASC`}]});
    if (!Array.isArray(result?.rows)) throw new Error();
    return (result.rows as ExternalMcpServerRow[]).map(toExternalMcpServerRecord);
  } catch { throw new Error("Connection metadata unavailable"); }
}

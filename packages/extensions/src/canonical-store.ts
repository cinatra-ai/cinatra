// Canonical installed_extension store.
// CRUD for the single source of truth manifest row.
//
// IMPORTANT: callers MUST NOT use this store to write `status` directly —
// every status mutation goes through `transitionExtensionLifecycle`
// (lifecycle-primitive.ts). Static checks enforce this boundary.
import "server-only";

import { sql, type SQLWrapper } from "drizzle-orm";
import { satisfiesVersionRange } from "@cinatra-ai/registries";
import { eq, and, inArray, asc, or } from "drizzle-orm";
import { pgSchema } from "drizzle-orm/pg-core";
import { text, timestamp, jsonb, boolean, integer } from "drizzle-orm/pg-core";

import type { ResolvedAssistantDeclaration } from "@cinatra-ai/sdk-extensions/assistant-declaration";
import type {
  DependencyEdgeType,
  DependencyRequirement,
  ExtensionDependency,
  ExtensionKind,
  ExtensionLifecycleStatus,
  ExtensionOwnerLevel,
  ExtensionSource,
  InstallRowOwnership,
  InstalledExtension,
  ReanchorConflict,
  ResolvedDependencyEdge,
  VersionConstraint,
} from "./canonical-types";
import { PLATFORM_OWNER_SENTINEL, findReanchorConflict } from "./canonical-types";

const schemaName = process.env.SUPABASE_SCHEMA?.trim() || "cinatra";
const canonicalSchema = pgSchema(schemaName);

// Drizzle table definition for `installed_extension`. Schema DDL lives in
// src/lib/drizzle-store.ts (the canonical place for migrations).
export const installedExtensionTable = canonicalSchema.table("installed_extension", {
  id: text("id").primaryKey(),
  packageName: text("package_name").notNull(),
  ownerLevel: text("owner_level").notNull(),
  ownerId: text("owner_id"),
  organizationId: text("organization_id"),
  kind: text("kind").notNull(),
  status: text("status").notNull().default("active"),
  source: jsonb("source").notNull(),
  // Version identity (cinatra#1040 S1). `version` is NOT NULL in the DB (the
  // core__0022 backfill floors legacy github/local rows to '0.0.0'); `is_default`
  // marks the version that owns the package's unversioned global name. Schema DDL
  // lives in src/lib/extension-grant-schema.ts (versionIdentitySchemaQueries) +
  // migrations/core/core__0022.
  version: text("version").notNull(),
  isDefault: boolean("is_default").notNull().default(true),
  requiredInProd: boolean("required_in_prod").notNull().default(false),
  // NOTE (cinatra#1040 S2): the legacy `dependencies` jsonb column was dropped
  // by core__0025 — edges live in `extension_dependency_edge` (below) and are
  // hydrated onto every canonical read.
  manifestHash: text("manifest_hash"),
  // Resolved connector access declaration (cinatra#951) — cached at
  // registration/materialize; NULL for non-connector kinds / legacy rows.
  accessDeclaration: jsonb("access_declaration"),
  // The widget-auth token keys the SRI-verified manifest DECLARES, recorded at
  // the install pipeline's ownership-grant seam (owner ruling 2026-07-23 —
  // widget-auth delivery fix, path B). The TAMPER-PROOF declaration source arm
  // (c) reads for P5; NULL = legacy row (arm (c) fails closed, never re-reads
  // the mutable store). Schema DDL lives in src/lib/drizzle-store.ts +
  // migrations/core/core__0075.
  widgetAuthTokenKeys: jsonb("widget_auth_token_keys"),
  // The connection fields a connector's own manifest DECLARES (cinatra#5317,
  // step 1), values as written; NULL for other kinds, for a connector that
  // declares none and for rows written before the column. Schema DDL lives in
  // src/lib/extension-grant-schema.ts + migrations/core/core__0145.
  connectorConnectionDeclaration: jsonb("connector_connection_declaration"),
  // What an agent package declares about the assistant it is (cinatra#1927);
  // written as the last step of an install or update.
  assistantDeclaration: jsonb("assistant_declaration"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// Drizzle table definition for `extension_dependency_edge` (cinatra#1040 S2):
// one row per DECLARED manifest edge of an installed row, plus the write-time
// RESOLUTION (which installed row satisfied it, and why). Declared order is
// preserved via `declared_index` (unique per dependent). Schema DDL lives in
// src/lib/extension-grant-schema.ts (dependencyEdgeSchemaQueries) +
// migrations/core/core__0025.
export const extensionDependencyEdgeTable = canonicalSchema.table("extension_dependency_edge", {
  id: text("id").primaryKey(),
  dependentInstallId: text("dependent_install_id").notNull(),
  declaredPackageName: text("declared_package_name").notNull(),
  declaredKind: text("declared_kind"),
  // The declared edge ROLE (cinatra#2090 S3) — which host surface a
  // `kind:"skill"` edge feeds. NULL = no role (the plain injectable delivery,
  // and every edge persisted before the vocabulary existed). Schema DDL lives
  // in src/lib/extension-grant-schema.ts (dependencyEdgeSchemaQueries) +
  // migrations/core/core__0086.
  declaredRole: text("declared_role"),
  edgeType: text("edge_type").notNull(),
  requirement: text("requirement").notNull(),
  versionConstraint: jsonb("version_constraint").notNull(),
  declaredIndex: integer("declared_index").notNull().default(0),
  resolvedInstallId: text("resolved_install_id"),
  resolutionReason: text("resolution_reason"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type InstalledExtensionRow = typeof installedExtensionTable.$inferSelect;
export type ExtensionDependencyEdgeRow = typeof extensionDependencyEdgeTable.$inferSelect;

/**
 * The WRITE half of the edge round-trip: one persisted row payload per declared
 * edge. Kept adjacent to (and unit-tested against) `edgeRowToResolved`, its
 * READ half — a field added to the canonical edge type and to only ONE of these
 * two is a silent data loss on every write/read cycle, which is exactly how the
 * declared ROLE nearly shipped unpersisted (cinatra#2090 S3, codex round 1).
 */
function resolvedEdgeToRowValues(
  id: string,
  dependentInstallId: string,
  edge: ResolvedDependencyEdge,
  declaredIndex: number,
) {
  return {
    id,
    dependentInstallId,
    declaredPackageName: edge.packageName,
    declaredKind: edge.kind ?? null,
    declaredRole: edge.role ?? null,
    edgeType: edge.edgeType,
    requirement: edge.requirement,
    versionConstraint: edge.versionConstraint as unknown,
    declaredIndex,
    resolvedInstallId: edge.resolvedInstallId,
    resolutionReason: edge.resolutionReason,
  };
}

function edgeRowToResolved(row: ExtensionDependencyEdgeRow): ResolvedDependencyEdge {
  return {
    packageName: row.declaredPackageName,
    ...(row.declaredKind ? { kind: row.declaredKind as ResolvedDependencyEdge["kind"] } : {}),
    ...(row.declaredRole ? { role: row.declaredRole as ResolvedDependencyEdge["role"] } : {}),
    edgeType: row.edgeType as DependencyEdgeType,
    versionConstraint: row.versionConstraint as VersionConstraint,
    requirement: row.requirement as DependencyRequirement,
    resolvedInstallId: row.resolvedInstallId,
    resolutionReason: row.resolutionReason,
  };
}

function rowToCanonical(
  row: InstalledExtensionRow,
  edges: readonly ResolvedDependencyEdge[],
): InstalledExtension {
  return {
    id: row.id,
    packageName: row.packageName,
    ownerLevel: row.ownerLevel as ExtensionOwnerLevel,
    ownerId: row.ownerId,
    organizationId: row.organizationId,
    kind: row.kind as ExtensionKind,
    status: row.status as ExtensionLifecycleStatus,
    source: row.source as ExtensionSource,
    version: row.version,
    isDefault: row.isDefault,
    requiredInProd: row.requiredInProd,
    // `dependencies` is the DECLARED projection of the hydrated edges — every
    // pre-#1040-S2 consumer keeps reading the exact shape it always did.
    dependencies: edges.map(
      ({ resolvedInstallId: _r, resolutionReason: _w, ...declared }) => declared,
    ),
    dependencyEdges: [...edges],
    manifestHash: row.manifestHash ?? null,
    accessDeclaration:
      (row.accessDeclaration as InstalledExtension["accessDeclaration"]) ?? null,
    // NULL column (legacy row) stays null so arm (c)'s P5 fails closed; a
    // recorded array (incl. []) is surfaced verbatim.
    widgetAuthTokenKeys: (row.widgetAuthTokenKeys as string[] | null) ?? null,
    connectorConnectionDeclaration:
      (row.connectorConnectionDeclaration as Record<string, unknown> | null) ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

// Lazy pool + drizzle bootstrap. Pool is created on first use (not at module
// import) so `next build` page-data collection — and any other import-time
// evaluation without SUPABASE_DB_URL — does not throw. Mirrors the pattern
// in packages/workflows/src/db.ts (the lazy-pool invariant guarded
// by src/lib/__tests__/db-pool-lazy-init.test.ts).
type CanonicalDb = ReturnType<typeof createCanonicalDb>;

declare global {
  // eslint-disable-next-line no-var
  var __cinatraCanonicalManifestPool: import("pg").Pool | undefined;
}

let canonicalPoolInstance: import("pg").Pool | undefined;
async function getCanonicalPool(): Promise<import("pg").Pool> {
  if (canonicalPoolInstance) return canonicalPoolInstance;
  if (globalThis.__cinatraCanonicalManifestPool) {
    return (canonicalPoolInstance = globalThis.__cinatraCanonicalManifestPool);
  }
  const connectionString = process.env.SUPABASE_DB_URL;
  if (!connectionString) {
    throw new Error("SUPABASE_DB_URL is required for canonical installed_extension store");
  }
  const { Pool } = await import("pg");
  const { poolTimeLimits } = await import("@/lib/db/pooled");
  const pool = new Pool({ connectionString, ...poolTimeLimits() });
  if (!pool.listenerCount("error")) {
    pool.on("error", (err) => {
      // eslint-disable-next-line no-console
      console.error("[extensions/canonical-store] pg pool idle error:", err.message);
    });
  }
  // pg-pool removes its own 'error' listener from a client while the client is
  // checked out, so a connection cut during a transaction would end the process
  // (cinatra#4151). One listener per client, added once when the pool creates the
  // client; it logs the pool name and the message only, and the pool discards the
  // dead client at release.
  pool.on("connect", (client) => {
    client.on("error", (err: Error) => {
      console.error("[extensions/canonical-store] pg pool client error:", err.message);
    });
  });
  canonicalPoolInstance = pool;
  if (process.env.NODE_ENV !== "production") {
    globalThis.__cinatraCanonicalManifestPool = pool;
  }
  return pool;
}

function createCanonicalDb(pool: import("pg").Pool) {
  // Dynamic import keeps drizzle out of the type-eager path so this module
  // can be referenced from static checks and unit tests without a live DB.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { drizzle } = require("drizzle-orm/node-postgres") as typeof import("drizzle-orm/node-postgres");
  return drizzle(pool, { schema: { installedExtensionTable, extensionDependencyEdgeTable } });
}

let canonicalDbInstance: CanonicalDb | undefined;
async function getDb(): Promise<CanonicalDb> {
  if (canonicalDbInstance) return canonicalDbInstance;
  const pool = await getCanonicalPool();
  return (canonicalDbInstance ??= createCanonicalDb(pool));
}

export type CanonicalIdentity = {
  organizationId: string | null;
  ownerLevel: ExtensionOwnerLevel;
  ownerId: string | null;
  packageName: string;
};

function platformizeOwnerId(ownerLevel: ExtensionOwnerLevel, ownerId: string | null): string {
  return ownerLevel === "platform" ? PLATFORM_OWNER_SENTINEL : (ownerId ?? PLATFORM_OWNER_SENTINEL);
}

// The drizzle handle both the module-level db and a transaction expose.
type CanonicalDbLike = Pick<CanonicalDb, "select" | "insert" | "update" | "delete">;

/**
 * Hydrate canonical rows with their persisted dependency edges (cinatra#1040
 * S2) — ONE batched IN query per read call, grouped by dependent, declared
 * order. EVERY reader and EVERY mutation return flows through here so a
 * canonical `InstalledExtension` always carries `dependencyEdges` + the
 * derived `dependencies` projection.
 */
async function hydrateInstalledRows(
  db: CanonicalDbLike,
  rows: InstalledExtensionRow[],
): Promise<InstalledExtension[]> {
  if (rows.length === 0) return [];
  const edgeRows = await db
    .select()
    .from(extensionDependencyEdgeTable)
    .where(
      inArray(
        extensionDependencyEdgeTable.dependentInstallId,
        rows.map((r) => r.id),
      ),
    )
    .orderBy(
      asc(extensionDependencyEdgeTable.declaredIndex),
      asc(extensionDependencyEdgeTable.id),
    );
  const byDependent = new Map<string, ResolvedDependencyEdge[]>();
  for (const e of edgeRows) {
    const bucket = byDependent.get(e.dependentInstallId);
    const resolved = edgeRowToResolved(e);
    if (bucket) bucket.push(resolved);
    else byDependent.set(e.dependentInstallId, [resolved]);
  }
  return rows.map((r) => rowToCanonical(r, byDependent.get(r.id) ?? []));
}

async function hydrateSingleRow(
  db: CanonicalDbLike,
  row: InstalledExtensionRow,
): Promise<InstalledExtension> {
  const [hydrated] = await hydrateInstalledRows(db, [row]);
  return hydrated!;
}

/**
 * Resolve declared edges against the CURRENT live rows for persistence
 * (cinatra#1040 S2) — the single write-time resolution rule, mirrored by the
 * core__0025 backfill and by the closure engine's name-lookup fallback:
 * the DECLARING row's own-org live (active|locked) row first, then the
 * platform row (a platform-scoped dependent binds only platform rows);
 * within a scope prefer the DEFAULT version, then deterministic id order.
 * A missing target persists unresolved (`resolvedInstallId: null`) — the
 * closure gates' name-fallback keeps "dependency installed later heals the
 * closure" semantics.
 */
async function resolveDeclaredEdges(
  db: CanonicalDbLike,
  dependencies: readonly ExtensionDependency[],
  organizationId: string | null,
): Promise<ResolvedDependencyEdge[]> {
  const names = [...new Set(dependencies.map((d) => d.packageName))];
  if (names.length === 0) return [];
  const candidates = await db
    .select()
    .from(installedExtensionTable)
    .where(
      and(
        inArray(installedExtensionTable.packageName, names),
        inArray(installedExtensionTable.status, ["active", "locked"]),
      ),
    );
  // Does a candidate row's installed VERSION satisfy the declared constraint
  // (cinatra#1040 S3 — side-by-side versions)? Evaluated on the canonical
  // `version` column (S1). Non-evaluable constraints (git-ref) and the
  // wildcard admit every candidate; a `0.0.0`-floored row (github/local
  // source) is presence-only and admits too — the closure gates keep their
  // own version validation on the resolved row.
  const satisfies = (dep: ExtensionDependency, version: string): boolean => {
    if (version === "0.0.0") return true;
    const vc = dep.versionConstraint;
    if (vc.kind === "semver-range") return vc.range === "*" || satisfiesVersionRange(version, vc.range);
    if (vc.kind === "exact") return vc.version === version;
    return true; // git-ref: not evaluable against a registry version
  };
  const pickInScope = (dep: ExtensionDependency, scopeOrg: string | null) => {
    const inScope = candidates
      .filter(
        (c) =>
          c.packageName === dep.packageName &&
          (scopeOrg === null ? c.organizationId === null : c.organizationId === scopeOrg),
      )
      .sort(
        (a, b) =>
          // A SATISFYING version outranks a non-satisfying one (side-by-side:
          // the dependent binds the sibling version that admits its range,
          // even when the default does not)…
          Number(satisfies(dep, b.version)) - Number(satisfies(dep, a.version)) ||
          // …then the DEFAULT version, then deterministic id order (the S2
          // rule, unchanged when zero or all candidates satisfy).
          Number(b.isDefault) - Number(a.isDefault) ||
          (a.id < b.id ? -1 : 1),
      );
    return inScope[0];
  };
  return dependencies.map((dep) => {
    const orgPick = organizationId != null ? pickInScope(dep, organizationId) : undefined;
    const pick = orgPick ?? pickInScope(dep, null);
    return {
      ...dep,
      resolvedInstallId: pick?.id ?? null,
      resolutionReason: pick ? (orgPick ? "scoped:org" : "scoped:platform") : null,
    };
  });
}

function newEdgeId(): string {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { randomUUID } = require("node:crypto") as typeof import("node:crypto");
  return `iede_${randomUUID()}`;
}

/**
 * REPLACE a dependent's persisted edges (delete + insert, declared order),
 * re-resolving each declared edge at write time. Runs INSIDE the caller's
 * transaction; the CALLER must already hold the dependent's ROW LOCK (both
 * callers do: the insert path created the row in this transaction, the
 * metadata path UPDATEd it first), which serializes concurrent replaces for
 * one row and makes row write + edge replacement + hydrated return ONE atomic
 * unit (a failed edge write can never leave a committed row without its
 * declared edges). Deliberately NO extra `FOR UPDATE` here: upgrading the
 * caller's ordinary (non-key) UPDATE lock to the strongest row lock would
 * CONFLICT with the FK `KEY SHARE` locks concurrent edge inserts take on
 * their resolution targets — two mutually-dependent replaces could deadlock
 * (codex round-2). The non-key lock the callers already hold is compatible
 * with `KEY SHARE`.
 */
async function replaceDependencyEdgesInTx(
  tx: CanonicalDbLike,
  dependentId: string,
  dependencies: readonly ExtensionDependency[],
  organizationId: string | null,
): Promise<void> {
  await writeDependencyEdgesInTx(tx, dependentId, await resolveDeclaredEdges(tx, dependencies, organizationId));
}

/** The writing half of the replacement: these edges, bound as they are. Same caller duty. */
async function writeDependencyEdgesInTx(
  tx: CanonicalDbLike,
  dependentId: string,
  resolved: readonly ResolvedDependencyEdge[],
): Promise<void> {
  await tx
    .delete(extensionDependencyEdgeTable)
    .where(eq(extensionDependencyEdgeTable.dependentInstallId, dependentId));
  if (resolved.length > 0) {
    await tx.insert(extensionDependencyEdgeTable).values(
      resolved.map((edge, index) => resolvedEdgeToRowValues(newEdgeId(), dependentId, edge, index)),
    );
  }
}

/**
 * The row and its edges as of one moment: a change committed between the two reads is not
 * seen, so what the source names and what the record depends on belong together.
 */
export async function readInstalledExtensionInOneReading(id: string): Promise<InstalledExtension | null> {
  const db = await getDb();
  return db.transaction(
    async (tx) => {
      const rows = await tx.select().from(installedExtensionTable).where(eq(installedExtensionTable.id, id)).limit(1);
      return rows[0] ? hydrateSingleRow(tx, rows[0]) : null;
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

export async function readInstalledExtensionById(id: string): Promise<InstalledExtension | null> {
  const db = await getDb();
  const rows = await db
    .select()
    .from(installedExtensionTable)
    .where(eq(installedExtensionTable.id, id))
    .limit(1);
  return rows[0] ? hydrateSingleRow(db, rows[0]) : null;
}

export async function readInstalledExtensionByIdentity(
  identity: CanonicalIdentity,
): Promise<InstalledExtension | null> {
  const db = await getDb();
  const ownerId = platformizeOwnerId(identity.ownerLevel, identity.ownerId);
  const orgClause = identity.organizationId
    ? eq(installedExtensionTable.organizationId, identity.organizationId)
    : sql`${installedExtensionTable.organizationId} IS NULL`;
  const rows = await db
    .select()
    .from(installedExtensionTable)
    .where(
      and(
        orgClause,
        eq(installedExtensionTable.ownerLevel, identity.ownerLevel),
        eq(installedExtensionTable.ownerId, ownerId),
        eq(installedExtensionTable.packageName, identity.packageName),
      ),
    )
    .limit(1);
  return rows[0] ? hydrateSingleRow(db, rows[0]) : null;
}

export async function readInstalledExtensionsByPackageName(
  packageName: string,
): Promise<InstalledExtension[]> {
  const db = await getDb();
  const rows = await db
    .select()
    .from(installedExtensionTable)
    .where(eq(installedExtensionTable.packageName, packageName));
  return hydrateInstalledRows(db, rows);
}

/** The content an install writes over, as the database holds it: the driver reads a stored
 *  JSON `null` and an empty column as the same value. */
export type StoredContent = Record<
  "source" | "accessDeclaration" | "widgetAuthTokenKeys" | "connectorConnectionDeclaration",
  string | null
>;

export async function readStoredContent(id: string): Promise<StoredContent | null> {
  const db = await getDb();
  const text = (column: unknown) => sql<string | null>`${column}::text`;
  const rows = await db
    .select({
      source: text(installedExtensionTable.source),
      accessDeclaration: text(installedExtensionTable.accessDeclaration),
      widgetAuthTokenKeys: text(installedExtensionTable.widgetAuthTokenKeys),
      connectorConnectionDeclaration: text(installedExtensionTable.connectorConnectionDeclaration),
    })
    .from(installedExtensionTable)
    .where(eq(installedExtensionTable.id, id));
  return rows[0] ?? null;
}

/** What the connection-declaration column of one installation holds. */
export type StoredConnectionDeclaration =
  | { state: "absent" | "malformed" }
  | { state: "object"; declaration: Record<string, unknown> };

/**
 * The connection declarations of a package's installations, by installation id.
 * The database tells the states apart: the driver returns the same `null` for an
 * empty column (absent) and for a stored JSON `null` (malformed, like every other
 * value that is no object).
 */
export async function readStoredConnectionDeclarations(
  packageName: string,
): Promise<Map<string, StoredConnectionDeclaration>> {
  const db = await getDb();
  const column = installedExtensionTable.connectorConnectionDeclaration;
  const rows = await db
    .select({
      id: installedExtensionTable.id,
      state: sql<StoredConnectionDeclaration["state"]>`CASE
        WHEN ${column} IS NULL THEN 'absent'
        WHEN jsonb_typeof(${column}) = 'object' THEN 'object'
        ELSE 'malformed' END`,
      declaration: column,
    })
    .from(installedExtensionTable)
    .where(eq(installedExtensionTable.packageName, packageName));
  return new Map(
    rows.map(({ id, state, declaration }) => [
      id,
      state === "object" ? { state, declaration: declaration as Record<string, unknown> } : { state },
    ]),
  );
}

/**
 * Batch reader: all canonical install rows for a SET of package names, grouped by
 * package name, in ONE query. Used by the connector-card index (cinatra#658) to
 * resolve the actor-scoped installed set without firing one read per catalog
 * entry (codex-converged: a single consistent read, not N reads + N outage logs).
 * A package name absent from the result has no rows (the caller treats that as
 * the bundled fallback). Returns the full canonical rows so the caller can apply
 * the SAME pure scope/status predicate (`pickActiveInstallId` /
 * `isInstallRowAddressableByActor`) the per-package path uses.
 */
export async function readInstalledExtensionsByPackageNames(
  packageNames: readonly string[],
): Promise<Map<string, InstalledExtension[]>> {
  const out = new Map<string, InstalledExtension[]>();
  if (packageNames.length === 0) return out;
  const db = await getDb();
  const rows = await db
    .select()
    .from(installedExtensionTable)
    .where(inArray(installedExtensionTable.packageName, [...packageNames]));
  for (const canonical of await hydrateInstalledRows(db, rows)) {
    const bucket = out.get(canonical.packageName);
    if (bucket) bucket.push(canonical);
    else out.set(canonical.packageName, [canonical]);
  }
  return out;
}

/**
 * Package-name effective-status reader (fail-safe aggregate).
 *
 * Used by `checkDependents` (uninstall-blocking) where only the package name is
 * available (AgentTemplateRecord does not expose owner_level/owner_id). The
 * aggregate errs toward "live" — a package is "active" if ANY canonical row is
 * `active` or `locked`, and "archived" only when it HAS rows and ALL are
 * archived. This is the SAFE direction for a dependency block (over-block, never
 * under-block). An absent package is not in the map → caller defaults to
 * "active" (fail-safe default).
 *
 * The marketplace readers in @cinatra-ai/agents use an EXACT-identity raw read
 * (org_id, owner_level, owner_id, package_name) instead — see
 * readEffectiveExtensionStatusByIdentity in packages/agents/src/store.ts — to
 * avoid status-bleed across scopes in listings.
 */
export async function readEffectiveStatusByPackageNames(
  packageNames: string[],
): Promise<Map<string, "active" | "archived">> {
  if (packageNames.length === 0) return new Map();
  const db = await getDb();
  const rows = await db
    .select({
      packageName: installedExtensionTable.packageName,
      status: installedExtensionTable.status,
    })
    .from(installedExtensionTable)
    .where(inArray(installedExtensionTable.packageName, packageNames));
  return aggregateEffectiveStatusByPackageName(rows);
}

/**
 * The PURE aggregation half of `readEffectiveStatusByPackageNames` (same
 * live-wins semantics, documented above), factored out so lifecycle-correctness
 * tests can chain primitive → aggregate → loader gate without a DB.
 */
export function aggregateEffectiveStatusByPackageName(
  rows: ReadonlyArray<{ packageName: string; status: string }>,
): Map<string, "active" | "archived"> {
  const result = new Map<string, "active" | "archived">();
  for (const row of rows) {
    const live = row.status === "active" || row.status === "locked";
    if (live) result.set(row.packageName, "active");
    else if (result.get(row.packageName) === undefined) result.set(row.packageName, "archived");
  }
  return result;
}

export async function listInstalledExtensions(filters: {
  kind?: ExtensionKind;
  status?: ExtensionLifecycleStatus;
  organizationId?: string | null;
} = {}): Promise<InstalledExtension[]> {
  const db = await getDb();
  const clauses = [] as ReturnType<typeof eq>[];
  if (filters.kind) clauses.push(eq(installedExtensionTable.kind, filters.kind));
  if (filters.status) clauses.push(eq(installedExtensionTable.status, filters.status));
  if (filters.organizationId !== undefined) {
    clauses.push(
      filters.organizationId === null
        ? (sql`${installedExtensionTable.organizationId} IS NULL` as unknown as ReturnType<typeof eq>)
        : eq(installedExtensionTable.organizationId, filters.organizationId),
    );
  }
  const where = clauses.length === 0 ? undefined : and(...clauses);
  const query = db.select().from(installedExtensionTable);
  const rows = where ? await query.where(where) : await query;
  return hydrateInstalledRows(db, rows);
}

/**
 * Derive the storage `version` from a source when the writer did not supply one
 * (cinatra#1040 S1). Mirrors the core__0022 backfill: verdaccio / bundled
 * sources carry `version`; git / local sources carry none, so they floor to
 * `0.0.0`. Keeping the derivation here means existing install-row writers do NOT
 * have to thread version through — the version-aware write path (a writer that
 * chooses version + default explicitly) is a later slice.
 */
function deriveVersionFromSource(source: ExtensionSource): string {
  const v = (source as { version?: unknown }).version;
  return typeof v === "string" && v.length > 0 ? v : "0.0.0";
}

// Internal — used only by the lifecycle primitive. Static checks prevent
// other callers from importing these functions.
/**
 * One database lock per package, held to the end of the transaction: a new record of the
 * package and the move of a record's version wait for each other (cinatra#4859).
 */
const packageRecordsLock = (packageName: SQLWrapper | string) =>
  sql`pg_advisory_xact_lock(hashtext('cinatra-installed-extension'), hashtext(${packageName}))`;

export async function _internalInsertInstalledExtension(
  // version / isDefault are OPTIONAL on the input (cinatra#1040 S1): the store
  // derives version from the source and defaults isDefault to true, matching the
  // DB column defaults, so no existing install-row writer has to supply them.
  row: Omit<
    InstalledExtension,
    "createdAt" | "updatedAt" | "version" | "isDefault" | "dependencyEdges"
  > & {
    version?: string;
    isDefault?: boolean;
  },
): Promise<InstalledExtension> {
  const db = await getDb();
  const ownerId = platformizeOwnerId(row.ownerLevel, row.ownerId);
  // ONE transaction for row + edges + hydrated return (cinatra#1040 S2): a
  // failed edge write rolls the row back too, and the returned shape can never
  // interleave with a concurrent replace.
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT ${packageRecordsLock(row.packageName)}`);
    const result = await tx
      .insert(installedExtensionTable)
      .values({
        id: row.id,
        packageName: row.packageName,
        ownerLevel: row.ownerLevel,
        ownerId,
        organizationId: row.organizationId,
        kind: row.kind,
        status: row.status,
        source: row.source as unknown,
        version: row.version ?? deriveVersionFromSource(row.source),
        isDefault: row.isDefault ?? true,
        requiredInProd: row.requiredInProd,
        manifestHash: row.manifestHash,
      })
      .returning();
    if (!result[0]) throw new Error("installed_extension insert returned no row");
    // Dependency edges are FIRST-CLASS rows since cinatra#1040 S2. Most install
    // writers seed `dependencies: []` (the finalize seam records the real edges
    // via recordExtensionDependencies); a writer that DOES carry edges persists
    // them here with write-time resolution.
    if (row.dependencies.length > 0) {
      await replaceDependencyEdgesInTx(tx, result[0].id, row.dependencies, result[0].organizationId);
    }
    return hydrateSingleRow(tx, result[0]);
  });
}

export async function _internalUpdateInstalledExtensionStatus(
  id: string,
  status: ExtensionLifecycleStatus,
): Promise<InstalledExtension> {
  const db = await getDb();
  // Update + hydration in one transaction: the returned edges are the ones
  // consistent with this write, never a concurrent replace's intermediate.
  return db.transaction(async (tx) => {
    const result = await tx
      .update(installedExtensionTable)
      .set({ status, updatedAt: new Date() })
      .where(eq(installedExtensionTable.id, id))
      .returning();
    if (!result[0]) throw new Error(`installed_extension ${id} not found for status update`);
    return hydrateSingleRow(tx, result[0]);
  });
}

/**
 * The `version` column follows the row's own source: one statement that writes only while
 * the source names `version`, the record has no organization and the package has no other
 * record without one, at any owner level. Among such records a dependency picks one by its version, so beside
 * another the column is left as it is; also when that record is being created at the same
 * moment. Returns null when nothing moved.
 */
export async function _internalFollowSourceVersion(
  id: string,
  version: string,
): Promise<InstalledExtension | null> {
  const db = await getDb();
  const row = installedExtensionTable;
  try {
    return await db.transaction(async (tx) => {
      // Taken first: the statement below then sees a record whose creation held the lock before.
      await tx.execute(sql`SELECT ${packageRecordsLock(row.packageName)} FROM ${row} WHERE ${row.id} = ${id}`);
      const result = await tx
        .update(row)
        .set({ version, updatedAt: new Date() })
        .where(
          sql`${row.id} = ${id} AND ${row.organizationId} IS NULL AND ${row.source}->>'version' = ${version} AND NOT EXISTS (
            SELECT 1 FROM ${row} AS other WHERE other.id <> ${row.id} AND other.organization_id IS NULL
              AND other.package_name = ${row.packageName})`,
        )
        .returning();
      return result[0] ? hydrateSingleRow(tx, result[0]) : null;
    });
  } catch (err) {
    const code = (err as { code?: unknown; cause?: { code?: unknown } }).cause?.code ?? (err as { code?: unknown }).code;
    if (code === "23505") return null;
    throw err;
  }
}

export async function _internalUpdateInstalledExtensionSource(
  id: string,
  source: ExtensionSource,
  version?: string,
): Promise<InstalledExtension> {
  const db = await getDb();
  return db.transaction(async (tx) => {
    const result = await tx
      .update(installedExtensionTable)
      .set({ source: source as unknown, ...(version ? { version } : {}), updatedAt: new Date() })
      .where(eq(installedExtensionTable.id, id))
      .returning();
    if (!result[0]) throw new Error(`installed_extension ${id} not found for source update`);
    return hydrateSingleRow(tx, result[0]);
  });
}

export async function _internalUpdateInstalledExtensionMetadata(
  id: string,
  patch: {
    dependencies?: ExtensionDependency[];
    requiredInProd?: boolean;
    manifestHash?: string | null;
    accessDeclaration?: InstalledExtension["accessDeclaration"];
    widgetAuthTokenKeys?: string[] | null;
    connectorConnectionDeclaration?: Record<string, unknown> | null;
    assistantDeclaration?: ResolvedAssistantDeclaration | null;
  },
  // `installedFiles`: the row must be live and hold the files with this digest in the
  // statement that writes it; otherwise nothing is written and the write is refused.
  onlyIf?: { installedFiles: string },
): Promise<InstalledExtension> {
  const db = await getDb();
  const setClause: Record<string, unknown> = { updatedAt: new Date() };
  if (patch.requiredInProd !== undefined) setClause.requiredInProd = patch.requiredInProd;
  if (patch.manifestHash !== undefined) setClause.manifestHash = patch.manifestHash;
  if (patch.accessDeclaration !== undefined) setClause.accessDeclaration = patch.accessDeclaration;
  if (patch.widgetAuthTokenKeys !== undefined) setClause.widgetAuthTokenKeys = patch.widgetAuthTokenKeys;
  if (patch.connectorConnectionDeclaration !== undefined) setClause.connectorConnectionDeclaration = patch.connectorConnectionDeclaration;
  if (patch.assistantDeclaration !== undefined) setClause.assistantDeclaration = patch.assistantDeclaration;
  // ONE transaction for the row patch + edge replacement + hydrated return
  // (cinatra#1040 S2): a failed edge write rolls the metadata patch back too.
  return db.transaction(async (tx) => {
    const result = await tx
      .update(installedExtensionTable)
      .set(setClause)
      .where(
        and(
          eq(installedExtensionTable.id, id),
          onlyIf ? inArray(installedExtensionTable.status, ["active", "locked"]) : undefined,
          onlyIf ? sql`${installedExtensionTable.source}->>'activeDigest' = ${onlyIf.installedFiles}` : undefined,
        ),
      )
      .returning();
    if (!result[0]) {
      throw new Error(
        `installed_extension ${id} ${onlyIf ? "is not live with the files just installed" : "not found for metadata update"}`,
      );
    }
    // A dependencies patch REPLACES the persisted edge rows (declared order,
    // write-time resolution) — cinatra#1040 S2.
    if (patch.dependencies !== undefined) {
      await replaceDependencyEdgesInTx(tx, id, patch.dependencies, result[0].organizationId);
    }
    return hydrateSingleRow(tx, result[0]);
  });
}

/**
 * Guarded HARD-DELETE of a SIDE-BY-SIDE (non-default) version row
 * (cinatra#1040 S3) — the ATOMICITY half of the teardown (the lifecycle
 * primitive owns the semantic guards). ONE transaction:
 *
 *  1. lock the target row `FOR UPDATE` — this conflicts with the FK
 *     `KEY SHARE` locks concurrent edge INSERTs take on their resolution
 *     targets, so a racing dependent install either committed its edge BEFORE
 *     the check below (→ refused) or blocks here and then fails its FK insert
 *     against the deleted row — closing the check-then-delete TOCTOU (codex
 *     round-1) where a dependent bound between check and delete would be
 *     silently SET-NULL-unbound;
 *  2. refuse when ANY dependent's persisted edge resolves to the row,
 *     REGARDLESS of the dependent's status (codex round-2): a status
 *     transition (archived → active restore) never creates an edge and takes
 *     no lock on this row, so a live-only check would race it — an archived
 *     dependent restored mid-delete would come back silently unbound. Since
 *     edges can only APPEAR via inserts (fenced by 1.), refusing on any
 *     existing edge makes the guard complete; a stale archived-dependent edge
 *     blocking teardown surfaces as a loud compensation failure (fail closed);
 *  3. delete the row — its own edge rows cascade.
 *
 * Internal — used only by the lifecycle primitive. Static checks prevent
 * other callers from importing this function.
 */
export async function _internalDeleteSideBySideRowIfUnbound(
  rowId: string,
): Promise<{ deleted: boolean; boundDependents: string[] }> {
  const db = await getDb();
  return db.transaction(async (tx) => {
    const target = await tx
      .select({ id: installedExtensionTable.id })
      .from(installedExtensionTable)
      .where(eq(installedExtensionTable.id, rowId))
      .for("update");
    if (!target[0]) return { deleted: false, boundDependents: [] }; // already gone — idempotent
    const bound = await tx
      .select({ packageName: installedExtensionTable.packageName })
      .from(extensionDependencyEdgeTable)
      .innerJoin(
        installedExtensionTable,
        eq(extensionDependencyEdgeTable.dependentInstallId, installedExtensionTable.id),
      )
      .where(eq(extensionDependencyEdgeTable.resolvedInstallId, rowId));
    if (bound.length > 0) {
      return { deleted: false, boundDependents: [...new Set(bound.map((b) => b.packageName))] };
    }
    await tx.delete(installedExtensionTable).where(eq(installedExtensionTable.id, rowId));
    return { deleted: true, boundDependents: [] };
  });
}

// ---------------------------------------------------------------------------
// THE §V RE-ANCHOR (cinatra#2694 / S5 #2802) — the ATOMICITY half.
//
// One database transaction carries the WHOLE operation: the destination-slot
// decision, the anchor move, the S4 supersession, the dependency-edge
// re-resolution and the access-policy write. Any refusal throws out of the
// transaction, so a refused re-anchor writes NOTHING — the owner's rule, made
// structural rather than promised.
//
// Why the decision runs INSIDE the transaction: the destination identity/default
// slots are guarded by partial unique indexes that no reader can hold open. The
// transaction locks every row of the package first (`FOR NO KEY UPDATE`, id
// order), then re-reads and decides against that locked snapshot, so a
// concurrent install cannot take the slot between the check and the move. The
// lock mode is deliberately NON-KEY: it is the same strength an ordinary UPDATE
// takes and it stays compatible with the `KEY SHARE` locks a concurrent
// dependency-edge insert holds on its resolution targets (the deadlock the
// edge-replacement helper documents).
//
// The semantic guards — who may move an anchor, which destination the audience
// resolves to, the connector ceiling — live in the lifecycle primitive and the
// permissions action. This function owns atomicity and the index arithmetic.
// ---------------------------------------------------------------------------

/** Why the store refused a re-anchor. Every code leaves the DB untouched. */
export type ReanchorStoreRefusal =
  | { code: "not_found" }
  | { code: "anchor_conflict"; conflict: ReanchorConflict }
  | { code: "closure_broken"; brokenBy: string[] };

export type ReanchorStoreResult =
  | { ok: true; row: InstalledExtension; supersededRowIds: string[] }
  | ({ ok: false } & ReanchorStoreRefusal);

/** Internal control-flow signal — never escapes this module. */
class ReanchorRollback extends Error {
  constructor(public readonly refusal: ReanchorStoreRefusal) {
    super(`re-anchor refused: ${refusal.code}`);
  }
}

/** The declared (resolution-free) projection of a row's persisted edges. */
function declaredEdgesOf(edges: readonly ResolvedDependencyEdge[]): ExtensionDependency[] {
  return edges.map(({ resolvedInstallId: _r, resolutionReason: _w, ...declared }) => declared);
}

/**
 * The REQUIRED edges of a row that were resolved before and are not after — the
 * closure a narrowing would break. Optional edges are ignored by design: an
 * unresolved optional edge is an ordinary state the closure gates already
 * tolerate.
 */
function brokenRequiredEdges(
  before: readonly ResolvedDependencyEdge[],
  after: readonly ResolvedDependencyEdge[],
): string[] {
  const beforeByName = new Map(before.map((e) => [`${e.packageName} ${e.edgeType}`, e]));
  const broken: string[] = [];
  for (const edge of after) {
    if (edge.requirement !== "required") continue;
    if (edge.resolvedInstallId !== null) continue;
    const prior = beforeByName.get(`${edge.packageName} ${edge.edgeType}`);
    if (prior && prior.resolvedInstallId !== null) broken.push(edge.packageName);
  }
  return broken;
}

/**
 * Move an install row to `destination`, apply the workspace supersession,
 * re-resolve the affected dependency edges and write the access policy — ALL in
 * ONE transaction.
 *
 * `supersedeOrganizationRows` is the S4 rule applied at re-anchor time: when the
 * destination is the workspace anchor, every OTHER `active` organization row of
 * the package is archived in place (id, permissions, provenance, settings,
 * secrets, connections and claims all retained — a status change preserves them
 * by construction). `locked` organization rows are left exactly as they are; the
 * effective-row rule still makes the workspace row the one in force, and the
 * lock stays the administrator's own decision to unwind.
 *
 * Internal — used only by the lifecycle primitive. Static checks prevent other
 * callers from importing this function.
 */
export async function _internalReanchorInstallRowAtomic(args: {
  rowId: string;
  destination: InstallRowOwnership;
  supersedeOrganizationRows: boolean;
  policy: { resourceKind: string; value: unknown };
}): Promise<ReanchorStoreResult> {
  const { rowId, destination, supersedeOrganizationRows, policy } = args;
  const db = await getDb();
  const policyTable = sql.raw(
    `"${schemaName.replaceAll('"', '""')}"."extension_access_policy"`,
  );
  const destOrg = destination.organizationId ?? null;
  const destOwnerId = platformizeOwnerIdForAnchor(destination);

  try {
    return await db.transaction(async (tx) => {
      // 1. LOCK every row of the package (id order — a stable acquisition order
      //    across concurrent re-anchors of the same package).
      const head = await tx
        .select({ packageName: installedExtensionTable.packageName })
        .from(installedExtensionTable)
        .where(eq(installedExtensionTable.id, rowId))
        .limit(1);
      if (!head[0]) throw new ReanchorRollback({ code: "not_found" });
      const packageName = head[0].packageName;
      // Before any row lock: a move changes which records stand without an organization.
      await tx.execute(sql`SELECT ${packageRecordsLock(packageName)}`);
      await tx.execute(sql`
        SELECT id FROM ${installedExtensionTable}
        WHERE package_name = ${packageName}
        ORDER BY id
        FOR NO KEY UPDATE`);

      // 2. RE-READ under the lock — the snapshot every decision is made on.
      const lockedRaw = await tx
        .select()
        .from(installedExtensionTable)
        .where(eq(installedExtensionTable.packageName, packageName));
      const locked = await hydrateInstalledRows(tx, lockedRaw);
      const moved = locked.find((r) => r.id === rowId);
      if (!moved) throw new ReanchorRollback({ code: "not_found" });

      // 3. DESTINATION SLOT — identity + one-default, ARCHIVED rows included.
      const conflict = findReanchorConflict(locked, moved, destination);
      if (conflict) throw new ReanchorRollback({ code: "anchor_conflict", conflict });

      // 4. The incoming edges pinned to this row — every dependent that names the
      //    package or currently resolves to this row. Locked in id order too, so
      //    their edge replacement below runs under the row lock the replacement
      //    helper's contract requires.
      const inbound = await tx
        .select({
          dependentInstallId: extensionDependencyEdgeTable.dependentInstallId,
        })
        .from(extensionDependencyEdgeTable)
        .where(
          or(
            eq(extensionDependencyEdgeTable.declaredPackageName, packageName),
            eq(extensionDependencyEdgeTable.resolvedInstallId, rowId),
          ),
        );
      const dependentIds = [
        ...new Set(inbound.map((e) => e.dependentInstallId).filter((id) => id !== rowId)),
      ].sort();
      const dependentsBefore =
        dependentIds.length === 0
          ? []
          : await hydrateInstalledRows(
              tx,
              await tx
                .select()
                .from(installedExtensionTable)
                .where(inArray(installedExtensionTable.id, dependentIds))
                .orderBy(asc(installedExtensionTable.id))
                .for("no key update"),
            );

      // 5. THE ANCHOR MOVE — same row, same id; only the ownership tuple changes.
      const movedRaw = await tx
        .update(installedExtensionTable)
        .set({
          ownerLevel: destination.ownerLevel,
          ownerId: destOwnerId,
          organizationId: destOrg,
          updatedAt: new Date(),
        })
        .where(eq(installedExtensionTable.id, rowId))
        .returning();
      if (!movedRaw[0]) throw new ReanchorRollback({ code: "not_found" });

      // 6. SUPERSESSION (S4's rule, inside THIS transaction).
      let supersededRowIds: string[] = [];
      if (supersedeOrganizationRows) {
        const archived = await tx
          .update(installedExtensionTable)
          .set({ status: "archived", updatedAt: new Date() })
          .where(
            and(
              eq(installedExtensionTable.packageName, packageName),
              eq(installedExtensionTable.status, "active"),
              sql`${installedExtensionTable.organizationId} IS NOT NULL`,
              sql`${installedExtensionTable.id} <> ${rowId}`,
            ),
          )
          .returning({ id: installedExtensionTable.id });
        supersededRowIds = archived.map((r) => r.id).sort();
      }

      // 7. RE-RESOLUTION — the moved row's own outgoing edges under its NEW
      //    scope, then every affected dependent's edges under its own scope.
      await replaceDependencyEdgesInTx(
        tx,
        rowId,
        declaredEdgesOf(moved.dependencyEdges ?? []),
        destOrg,
      );
      for (const dependent of dependentsBefore) {
        await replaceDependencyEdgesInTx(
          tx,
          dependent.id,
          declaredEdgesOf(dependent.dependencyEdges ?? []),
          dependent.organizationId,
        );
      }

      // 8. REQUIRED-CLOSURE gate — a narrowing that strands a required edge is
      //    refused, and the whole transaction unwinds with it.
      const afterRows = await hydrateInstalledRows(
        tx,
        await tx
          .select()
          .from(installedExtensionTable)
          .where(inArray(installedExtensionTable.id, [rowId, ...dependentIds])),
      );
      const afterById = new Map(afterRows.map((r) => [r.id, r]));
      const brokenBy: string[] = [];
      for (const before of [moved, ...dependentsBefore]) {
        const after = afterById.get(before.id);
        if (!after) continue;
        if (
          brokenRequiredEdges(before.dependencyEdges ?? [], after.dependencyEdges ?? []).length > 0
        ) {
          brokenBy.push(before.packageName);
        }
      }
      if (brokenBy.length > 0) {
        throw new ReanchorRollback({ code: "closure_broken", brokenBy: [...new Set(brokenBy)] });
      }

      // 9. THE ACCESS POLICY — the same upsert `writeExtensionAccessPolicy`
      //    performs, executed on THIS transaction's connection so the audience
      //    and the anchor land together or not at all. `installed_by_user_id` is
      //    deliberately untouched: a re-anchor never transfers the installer.
      await tx.execute(sql`
        INSERT INTO ${policyTable} (resource_kind, resource_id, policy, updated_at)
        VALUES (${policy.resourceKind}, ${rowId}, ${JSON.stringify(policy.value)}::jsonb, now())
        ON CONFLICT (resource_kind, resource_id) DO UPDATE
          SET policy = EXCLUDED.policy, updated_at = now()`);

      const row = await hydrateSingleRow(tx, movedRaw[0]);
      return { ok: true as const, row, supersededRowIds };
    });
  } catch (err) {
    if (err instanceof ReanchorRollback) return { ok: false as const, ...err.refusal };
    throw err;
  }
}

/**
 * The owner id an anchor tuple PERSISTS as. The workspace anchor already states
 * the `__platform__` sentinel the platform-invariant CHECK names; a null owner
 * at any org-NULL tier is normalized to it exactly as `platformizeOwnerId` does
 * on insert, so the two write paths persist byte-identical tuples.
 */
function platformizeOwnerIdForAnchor(anchor: InstallRowOwnership): string {
  return anchor.ownerId ?? PLATFORM_OWNER_SENTINEL;
}

/**
 * Write a record back as `row` and `stored` have it: status, source, version, declarations
 * and dependencies, in one transaction. The dependencies are bound as `row` has them, not
 * resolved again; one whose installation is gone by now, or belongs to another
 * organization, is bound to nothing.
 *
 * The targets are locked first and the record second, as a move to another owner locks
 * them. `FOR SHARE` makes this wait for a move of a target, and a move wait for this.
 */
export async function _internalUpdateInstalledExtensionStatusAndContent(
  row: InstalledExtension,
  stored: StoredContent,
): Promise<InstalledExtension> {
  const db = await getDb();
  const json = (text: string | null) => (text === null ? null : sql`${text}::jsonb`);
  return db.transaction(async (tx) => {
    const edges = row.dependencyEdges ?? [];
    const bound = edges.flatMap((edge) => edge.resolvedInstallId ?? []);
    const there = bound.length === 0 ? [] : await tx
      .select({ id: installedExtensionTable.id })
      .from(installedExtensionTable)
      .where(and(
        inArray(installedExtensionTable.id, bound),
        // Only a target this record may use: it can belong to another organization by now.
        or(
          sql`${installedExtensionTable.organizationId} IS NULL`,
          sql`${installedExtensionTable.organizationId} = ${row.organizationId}`,
        ),
      ))
      .orderBy(asc(installedExtensionTable.id))
      .for("share");
    const result = await tx
      .update(installedExtensionTable)
      .set({
        status: row.status,
        source: json(stored.source),
        version: row.version,
        accessDeclaration: json(stored.accessDeclaration),
        widgetAuthTokenKeys: json(stored.widgetAuthTokenKeys),
        connectorConnectionDeclaration: json(stored.connectorConnectionDeclaration),
        updatedAt: new Date(),
      })
      .where(eq(installedExtensionTable.id, row.id))
      .returning();
    if (!result[0]) throw new Error(`installed_extension ${row.id} not found`);
    const isThere = new Set<string | null>(there.map((target) => target.id));
    await writeDependencyEdgesInTx(tx, row.id, edges.map((edge) =>
      isThere.has(edge.resolvedInstallId) ? edge : { ...edge, resolvedInstallId: null },
    ));
    return hydrateSingleRow(tx, result[0]);
  });
}

export async function _internalDeleteInstalledExtension(id: string): Promise<void> {
  const db = await getDb();
  await db.delete(installedExtensionTable).where(eq(installedExtensionTable.id, id));
}

// Test-only exports of the two PURE halves of the dependency-edge round-trip.
// Not part of the production surface: every production caller goes through
// `replaceDependencyEdgesInTx` / `hydrateSingleRow`.
export const __test = {
  resolvedEdgeToRowValues,
  edgeRowToResolved,
};

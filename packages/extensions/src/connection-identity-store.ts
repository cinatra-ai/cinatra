import "server-only";

// ---------------------------------------------------------------------------
// Connection identity store (cinatra#950/#951).
//
// Thin read/write surface over the `nango_connection` identity table — one
// row per saved external connection, OWNED by its creator. The legacy Nango
// blob (metadata key `connector_config:nango_connections`) stays the TOKEN
// VAULT; this table is the identity the polymorphic permission tables grant
// against (`resource_kind='connection'`, `resource_id=<id>` — the _v3 CHECK).
//
// Storage: the same lazy async pg pool pattern as `canonical-store.ts`
// (deliberately NOT the runPostgresQueriesSync bridge — the sync-bridge
// inventory is a shrinking ratchet; new stores are async-first). Soft-delete
// via `deleted_at`: every reader here returns LIVE rows only, so a
// revoked/removed connection fails closed in the auth gate.
// ---------------------------------------------------------------------------

const schemaName = process.env.SUPABASE_SCHEMA?.trim() || "cinatra";
const TABLE = `"${schemaName.replaceAll('"', '""')}"."nango_connection"`;

declare global {
  // eslint-disable-next-line no-var
  var __cinatraConnectionIdentityPool: import("pg").Pool | undefined;
}

let poolInstance: import("pg").Pool | undefined;
async function getPool(): Promise<import("pg").Pool> {
  if (poolInstance) return poolInstance;
  if (globalThis.__cinatraConnectionIdentityPool) {
    return (poolInstance = globalThis.__cinatraConnectionIdentityPool);
  }
  const connectionString = process.env.SUPABASE_DB_URL;
  if (!connectionString) {
    throw new Error("SUPABASE_DB_URL is required for the nango_connection identity store");
  }
  const { Pool } = await import("pg");
  const pool = new Pool({ connectionString });
  if (!pool.listenerCount("error")) {
    pool.on("error", (err) => {
      // eslint-disable-next-line no-console
      console.error("[extensions/connection-identity-store] pg pool idle error:", err.message);
    });
  }
  poolInstance = pool;
  if (process.env.NODE_ENV !== "production") {
    globalThis.__cinatraConnectionIdentityPool = pool;
  }
  return pool;
}

export type NangoConnectionIdentity = {
  id: string;
  organizationId: string | null;
  connectorPackageId: string;
  connectorKey: string;
  connectionId: string;
  ownerUserId: string;
  createdAt: Date;
  deletedAt: Date | null;
};

type RawRow = {
  id: string;
  organization_id: string | null;
  connector_package_id: string;
  connector_key: string;
  connection_id: string;
  owner_user_id: string;
  created_at: Date;
  deleted_at: Date | null;
};

function toIdentity(row: RawRow): NangoConnectionIdentity {
  return {
    id: row.id,
    organizationId: row.organization_id,
    connectorPackageId: row.connector_package_id,
    connectorKey: row.connector_key,
    connectionId: row.connection_id,
    ownerUserId: row.owner_user_id,
    createdAt: row.created_at,
    deletedAt: row.deleted_at,
  };
}

const COLUMNS =
  "id, organization_id, connector_package_id, connector_key, connection_id, owner_user_id, created_at, deleted_at";

/** Read ONE live identity row by UUID; soft-deleted rows return null (fail closed). */
export async function readNangoConnectionById(
  id: string,
): Promise<NangoConnectionIdentity | null> {
  const pool = await getPool();
  const result = await pool.query<RawRow>(
    `SELECT ${COLUMNS} FROM ${TABLE} WHERE id = $1 AND deleted_at IS NULL`,
    [id],
  );
  const row = result.rows[0];
  return row ? toIdentity(row) : null;
}

/** All live identity rows for an owner (W2 resolver / owner usage view basis). */
export async function listNangoConnectionsByOwner(
  ownerUserId: string,
): Promise<NangoConnectionIdentity[]> {
  const pool = await getPool();
  const result = await pool.query<RawRow>(
    `SELECT ${COLUMNS} FROM ${TABLE}
      WHERE owner_user_id = $1 AND deleted_at IS NULL
      ORDER BY created_at ASC`,
    [ownerUserId],
  );
  return result.rows.map(toIdentity);
}

/**
 * All live identity rows for a connector within an organization (cinatra#952
 * W2 resolver candidate discovery).
 *
 * Org narrowing is deliberate (codex W2 round-2 finding 6 of the pre-stage):
 *   • organizationId non-null → rows of THAT org plus `organization_id IS
 *     NULL` legacy rows. Null-org rows are returned so the resolver can
 *     own-match them for their OWNER, but they must NEVER become shared
 *     candidates (the resolver enforces that; `workspace` grants have no
 *     cross-org guard to contain a null-org row).
 *   • organizationId null → ONLY null-org rows (an org-less actor never
 *     discovers org-owned rows).
 */
export async function listNangoConnectionsByConnector(
  organizationId: string | null,
  connectorKey: string,
): Promise<NangoConnectionIdentity[]> {
  const pool = await getPool();
  const result = organizationId
    ? await pool.query<RawRow>(
        `SELECT ${COLUMNS} FROM ${TABLE}
          WHERE connector_key = $1 AND deleted_at IS NULL
            AND (organization_id = $2 OR organization_id IS NULL)
          ORDER BY created_at ASC`,
        [connectorKey, organizationId],
      )
    : await pool.query<RawRow>(
        `SELECT ${COLUMNS} FROM ${TABLE}
          WHERE connector_key = $1 AND deleted_at IS NULL
            AND organization_id IS NULL
          ORDER BY created_at ASC`,
        [connectorKey],
      );
  return result.rows.map(toIdentity);
}

/**
 * Live identity rows feeding the `/connectors` SCOPE FILTER (cinatra#953 W3):
 * the rows whose grants may narrow the actor's card set — the actor's active
 * org's rows plus the actor's OWN rows. FAIL-CLOSED for null-org rows
 * (codex round-0 finding 3): a FOREIGN null-org row is never returned —
 * null-org rows are owner-only by construction (the seam force-seeds them
 * "owner") and must not contribute filter entries for anyone but their owner.
 * An org-less actor sees only their own rows.
 */
export async function listNangoConnectionsForScopeFilter(
  organizationId: string | null,
  ownerUserId: string,
): Promise<NangoConnectionIdentity[]> {
  const pool = await getPool();
  const result = organizationId
    ? await pool.query<RawRow>(
        `SELECT ${COLUMNS} FROM ${TABLE}
          WHERE deleted_at IS NULL
            AND (organization_id = $1 OR owner_user_id = $2)
          ORDER BY created_at ASC`,
        [organizationId, ownerUserId],
      )
    : await pool.query<RawRow>(
        `SELECT ${COLUMNS} FROM ${TABLE}
          WHERE deleted_at IS NULL AND owner_user_id = $1
          ORDER BY created_at ASC`,
        [ownerUserId],
      );
  return result.rows.map(toIdentity);
}

/**
 * Read ONE live identity row by its natural identity `(connector_key,
 * connection_id)` — the address every connection-ADDRESSED caller already
 * holds (instance flows, external-MCP rows). Soft-deleted rows return null
 * (fail closed at the use-gate).
 */
export async function readNangoConnectionByNaturalKey(
  connectorKey: string,
  connectionId: string,
): Promise<NangoConnectionIdentity | null> {
  const pool = await getPool();
  const result = await pool.query<RawRow>(
    `SELECT ${COLUMNS} FROM ${TABLE}
      WHERE connector_key = $1 AND connection_id = $2 AND deleted_at IS NULL`,
    [connectorKey, connectionId],
  );
  const row = result.rows[0];
  return row ? toIdentity(row) : null;
}

/**
 * Insert an identity row for a freshly-saved connection. Idempotent on the
 * live identity (connector_key, connection_id): a conflicting live row wins
 * (ON CONFLICT DO NOTHING against the partial-unique index) and the existing
 * row is returned, so a double-fired connect callback never duplicates
 * identity.
 */
export async function insertNangoConnection(input: {
  organizationId: string | null;
  connectorPackageId: string;
  connectorKey: string;
  connectionId: string;
  ownerUserId: string;
}): Promise<NangoConnectionIdentity & { created: boolean }> {
  const pool = await getPool();
  const inserted = await pool.query<RawRow>(
    `INSERT INTO ${TABLE}
       (organization_id, connector_package_id, connector_key, connection_id, owner_user_id)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (connector_key, connection_id) WHERE deleted_at IS NULL
     DO NOTHING
     RETURNING ${COLUMNS}`,
    [
      input.organizationId,
      input.connectorPackageId,
      input.connectorKey,
      input.connectionId,
      input.ownerUserId,
    ],
  );
  // `created` tells the caller what THIS statement did (cinatra#3485 fix leg
  // 5). The insert is atomic against the live-unique index, so a returned row
  // is one this call put there and a conflict is one that was already
  // standing. A caller that has to compensate for what it installed cannot
  // read that off an earlier lookup: another request can insert between the
  // two, and the caller would then take away a row it never wrote.
  if (inserted.rows[0]) return { ...toIdentity(inserted.rows[0]), created: true };
  // Conflict path: return the existing live row.
  const existing = await pool.query<RawRow>(
    `SELECT ${COLUMNS} FROM ${TABLE}
      WHERE connector_key = $1 AND connection_id = $2 AND deleted_at IS NULL`,
    [input.connectorKey, input.connectionId],
  );
  const existingRow = existing.rows[0];
  if (!existingRow) {
    throw new Error(
      `insertNangoConnection: conflict on (${input.connectorKey}, ${input.connectionId}) ` +
        `but no live row found — concurrent soft-delete race; retry the connect flow.`,
    );
  }
  return { ...toIdentity(existingRow), created: false };
}

/**
 * Save the record of a connector's ONE shared connection, in one transaction.
 *
 * The rule: when it is not certain which sharing applies, the connection is for the
 * person who saves it only, never for more people.
 *
 * What is saved now is read here, after the locks. The ids from before the save only
 * tell which connection was replaced: its record follows to the new id, with its owner
 * and its sharing, and the other replaced records are retired.
 * Null when a newer change has already replaced the saved connection.
 */
export async function saveSharedConnectionIdentity(input: {
  connectorKey: string;
  connectorPackageId: string;
  connectionId: string;
  ownerUserId: string;
  organizationId: string | null;
  /** The shared ids this save found before it wrote. Empty when they could not be read. */
  before: Set<string>;
  readPointers: () => { app: Set<string>; listed: Set<string> };
  checkConflict: (row: NangoConnectionIdentity) => void;
  seedPolicy: (scope: "owner" | "workspace") => object;
}) {
  const { connectorKey, connectorPackageId, connectionId, ownerUserId, organizationId, before } = input;
  const client = await (await getPool()).connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [connectorKey]);
    // Include the destination even if a different package owns it.
    const { rows } = await client.query<RawRow>(
      `SELECT ${COLUMNS} FROM ${TABLE}
       WHERE connector_key = $1 AND deleted_at IS NULL
         AND (connector_package_id = $2 OR connection_id = $3)
       ORDER BY organization_id IS NULL DESC, created_at, id FOR UPDATE`,
      [connectorKey, connectorPackageId, connectionId],
    );
    const { app, listed } = input.readPointers();
    if (!app.has(connectionId)) {
      await client.query("ROLLBACK");
      return null;
    }
    const existing = rows.find((row) => row.connection_id === connectionId);
    if (existing) input.checkConflict(toIdentity(existing));
    const absent = rows.filter((row) => !listed.has(row.connection_id));
    const former = absent.filter((row) => before.has(row.connection_id));
    const keeper = former.find((row) => row.organization_id === null
      ? row.owner_user_id === ownerUserId
      : row.organization_id === organizationId);

    // An id can come back that has an old record. When a younger record of another id is
    // still there, the old one is not known to be the connection that was in use.
    const outdated = existing && absent.some((other) => other.created_at > existing.created_at);
    const moves = keeper && !(existing && before.has(connectionId));
    if (existing && (moves || outdated)) {
      await client.query(`UPDATE ${TABLE} SET deleted_at = now() WHERE id = $1`, [existing.id]);
    }

    let row: RawRow;
    if (moves) {
      const moved = await client.query<RawRow>(
        `UPDATE ${TABLE} SET connection_id = $1 WHERE id = $2 RETURNING ${COLUMNS}`,
        [connectionId, keeper.id],
      );
      row = moved.rows[0];
    } else {
      row = existing && !outdated ? existing : (await client.query<RawRow>(
        `INSERT INTO ${TABLE}
           (organization_id, connector_package_id, connector_key, connection_id, owner_user_id)
         VALUES ($1, $2, $3, $4, $5) RETURNING ${COLUMNS}`,
        [organizationId, connectorPackageId, connectorKey, connectionId, ownerUserId],
      )).rows[0];
      // A missing grant already means owner-only. An unlisted row can also limit a new grant.
      const ownerOnly = !!existing || !organizationId || absent.some((prior) =>
        prior.owner_user_id === ownerUserId || prior.organization_id === organizationId);
      await client.query(
        `INSERT INTO "${schemaName.replaceAll('"', '""')}"."extension_access_policy"
           (resource_kind, resource_id, policy, installed_by_user_id, updated_at)
         VALUES ('connection', $1, $2::jsonb, $3, now())
         ON CONFLICT (resource_kind, resource_id) DO NOTHING`,
        [row.id, input.seedPolicy(ownerOnly ? "owner" : "workspace"), ownerUserId],
      );
    }

    const retire = former.filter((prior) => prior.id !== row.id).map((prior) => prior.id);
    if (retire.length) {
      await client.query(`UPDATE ${TABLE} SET deleted_at = now() WHERE id = ANY($1)`, [retire]);
    }
    // A save without a person takes no lock, so it can have replaced the connection meanwhile.
    if (!input.readPointers().app.has(connectionId)) {
      await client.query("ROLLBACK");
      return null;
    }
    await client.query("COMMIT");
    return { ...toIdentity(row), created: row !== existing && !moves };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Soft-delete an identity row (next-resolution revocation reads live rows only).
 *
 * `onlyWhile` is asked ONE LAST TIME with the query already prepared, and the
 * row is left alone when it answers false (cinatra#3485 fix leg 5). A caller
 * whose right to retire depends on state it does not own has to ask as late as
 * it can: the pool is resolved before the question, so nothing else of this
 * process runs between the answer and the write. What remains is the store's
 * own window, which only a guard inside this one statement could close, and
 * that would put the caller's own tables inside this file.
 */
export async function softDeleteNangoConnection(
  id: string,
  onlyWhile?: () => boolean,
): Promise<void> {
  const pool = await getPool();
  if (onlyWhile !== undefined && !onlyWhile()) return;
  await pool.query(
    `UPDATE ${TABLE} SET deleted_at = now() WHERE id = $1 AND deleted_at IS NULL`,
    [id],
  );
}

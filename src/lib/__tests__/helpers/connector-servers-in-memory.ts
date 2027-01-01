// The statements that `external-mcp-registry.ts` runs for the servers of connectors,
// answered from memory, for a unit test whose subject is something else. What the
// statements really do is proved on a database in
// `src/lib/__tests__/connector-server.integration.test.ts`. A statement this file
// does not know throws.

type Row = Record<string, unknown>;
type Call = { userId: string | null; organizationId: string | null };
export type ConnectorServersInMemory = {
  /** Rows of `external_mcp_servers`, by id. */
  servers: Map<string, Row>;
  identities: Array<{
    id: string;
    connectorKey: string;
    connectorPackageId: string;
    connectionId: string;
    ownerUserId: string;
    organizationId: string | null;
    deletedAt: Date | null;
  } & Row>;
  /** The ids of the identities that are shared. */
  grants: Set<string>;
};

/** A connection that somebody saved earlier, and is shared: its server and its record. */
export function savedEarlier(
  state: ConnectorServersInMemory,
  input: { packageName: string; userId: string; organizationId: string; connectionId: string; serverUrl: string },
): void {
  const { connectionId } = input;
  state.servers.set(`row-${connectionId}`, serverRow({
    id: `row-${connectionId}`, org_id: input.organizationId, server_url: input.serverUrl, nango_connection_id: connectionId,
  }));
  state.identities.push({
    id: `identity-${connectionId}`, connectorKey: "externalMcp", connectorPackageId: input.packageName, connectionId,
    ownerUserId: input.userId, organizationId: input.organizationId, deletedAt: null,
  });
  state.grants.add(`identity-${connectionId}`);
}

function serverRow(over: Row): Row {
  const at = new Date(0);
  return {
    label: "Unit server", scope: "org", user_id: null, enabled: true, allowed_tools: null,
    allowed_catalog_tools: null, transport: "unknown", created_at: at, updated_at: at, ...over,
  };
}

/** The one connection that a call takes: the person's own, else the only shared one of the organization. */
export function connectionForCall(state: ConnectorServersInMemory, packageName: string, call: Call) {
  const offered = state.identities.filter(
    (one) => !one.deletedAt && one.connectorPackageId === packageName && one.organizationId === call.organizationId,
  );
  const own = offered.find((one) => one.ownerUserId === call.userId);
  const shared = offered.filter((one) => state.grants.has(one.id));
  if (!own && shared.length > 1) throw Object.assign(new Error("several are shared"), { severalSharedConnections: true });
  return own ?? shared[0] ?? null;
}

export function answerForConnectorServers(
  state: ConnectorServersInMemory,
  { text, values = [] }: { text: string; values?: unknown[] },
): { rows: Row[] } {
  const sql = text.replace(/\s+/g, " ").trim();
  const live = state.identities.filter((one) => one.connectorKey === "externalMcp" && !one.deletedAt);
  const named = (connectionId: unknown) => live.find((one) => one.connectionId === connectionId);
  const server = (connectionId: unknown) => [...state.servers.values()].find((row) => row.nango_connection_id === connectionId);
  const found = (row: unknown) => ({ rows: row ? [row as Row] : [] });
  /** The record of the person whose connection the statement names with $1, $2 and $3. */
  const saved = () =>
    live.find((one) => one.connectorPackageId === values[0] && one.organizationId === values[1] && one.ownerUserId === values[2]);

  if (sql.startsWith("SELECT pg_advisory_xact_lock")) return { rows: [] };
  if (sql.startsWith("SELECT r.*, c.connector_package_id AS package_name")) {
    const one = named(values[0]);
    const row = server(values[0]);
    return found(one && row && { ...row, package_name: one.connectorPackageId });
  }
  if (sql.startsWith("SELECT r.*") && sql.includes("c.owner_user_id = $3")) return found(server(saved()?.connectionId));
  if (sql.startsWith("SELECT r.*")) return found(server(values[0]));
  if (sql.startsWith("SELECT 1")) return found(server(values[0]) ?? named(values[0]));
  if (sql.startsWith("SELECT c.connection_id")) {
    const one = saved();
    return found(one && { connection_id: one.connectionId });
  }
  if (sql.includes("SET label = $4")) {
    const row = server(saved()?.connectionId);
    if (row) {
      Object.assign(row, {
        label: values[3], server_url: values[4], nango_connection_id: values[5], enabled: true,
        allowed_tools: values[6], allowed_catalog_tools: values[7],
      });
    }
    return { rows: [] };
  }
  if (sql.startsWith("INSERT INTO") && sql.includes("(id, label, server_url")) {
    if (!server(values[3])) {
      state.servers.set(String(values[0]), serverRow({
        id: values[0], label: values[1], server_url: values[2], nango_connection_id: values[3], org_id: values[4],
        allowed_tools: values[5], allowed_catalog_tools: values[6],
      }));
    }
    return { rows: [] };
  }
  if (sql.includes("SET connection_id = $4")) {
    const one = saved();
    if (one) one.connectionId = String(values[3]);
    return { rows: [] };
  }
  if (sql.startsWith("INSERT INTO") && sql.includes("(connector_package_id, organization_id")) {
    if (!named(values[3])) {
      state.identities.push({
        id: `identity-${state.identities.length + 1}`, connectorKey: "externalMcp", connectorPackageId: String(values[0]),
        organizationId: String(values[1]), ownerUserId: String(values[2]), connectionId: String(values[3]), deletedAt: null,
      });
    }
    return { rows: [] };
  }
  if (sql.includes('"extension_access_policy"')) {
    const one = named(values[0]);
    if (one) state.grants.add(one.id);
    return { rows: [] };
  }
  if (sql.startsWith("DELETE FROM")) {
    const row = server(saved()?.connectionId);
    if (row) state.servers.delete(String(row.id));
    return { rows: [] };
  }
  if (sql.includes("SET deleted_at = now()")) {
    const one = saved();
    if (one) one.deletedAt = new Date();
    return found(one && { connection_id: one.connectionId });
  }
  if (sql.includes("SET owner_user_id = $4")) {
    const one = saved();
    const taken = live.some(
      (other) => other.connectorPackageId === values[0] && other.organizationId === values[1] && other.ownerUserId === values[3],
    );
    if (!one || one.connectionId !== values[4] || taken) return { rows: [] };
    one.ownerUserId = String(values[3]);
    return found({ id: one.id });
  }
  if (sql.includes("SET installed_by_user_id = $2")) return { rows: [] };
  throw new Error(`connector-servers-in-memory does not know this statement: ${sql.slice(0, 80)}`);
}

// The table of connection registrations as a list of rows, for tests that run
// the real store: it answers the statements that store sends.

export type ConnectionRow = {
  id: string; organization_id: string | null; connector_package_id: string; connector_key: string;
  connection_id: string; owner_user_id: string; created_at: Date; deleted_at: Date | null;
  ended_by_disconnect: boolean | null;
};

export async function queryConnectionTable(
  rows: ConnectionRow[],
  sql: string,
  values: unknown[],
  policies: Map<string, Record<string, unknown>>,
): Promise<{ rows: ConnectionRow[] }> {
  const live = (key: unknown, id: unknown) =>
    rows.filter((row) => !row.deleted_at && row.connector_key === key && row.connection_id === id);
  if (sql.includes("INSERT INTO")) {
    const [organization_id, connector_package_id, connector_key, connection_id, owner_user_id] = values as string[];
    if (live(connector_key, connection_id).length > 0) return { rows: [] };
    const row: ConnectionRow = {
      id: `row-${rows.length + 1}`, organization_id, connector_package_id, connector_key, connection_id,
      owner_user_id, created_at: new Date(), deleted_at: null, ended_by_disconnect: null,
    };
    rows.push(row);
    return { rows: [row] };
  }
  if (sql.includes("SET deleted_at = NULL")) {
    const [, , key, id, owner] = values;
    if (live(key, id).length > 0) return { rows: [] };
    const last = rows
      .filter((row) => row.connector_key === key && row.connection_id === id && row.owner_user_id === owner)
      .at(-1);
    if (!last || (sql.includes("AND ended_by_disconnect") && !last.ended_by_disconnect)) return { rows: [] };
    last.deleted_at = null;
    if (sql.includes("ended_by_disconnect = NULL")) last.ended_by_disconnect = null;
    if (sql.includes("DELETE FROM") && policies.get(last.id)?.seededDefault) policies.delete(last.id);
    return { rows: [last] };
  }
  if (sql.includes("SET deleted_at = now()")) {
    for (const row of rows) {
      if (row.id !== values[0] || row.deleted_at) continue;
      row.deleted_at = new Date();
      if (sql.includes("ended_by_disconnect = true")) row.ended_by_disconnect = true;
    }
    return { rows: [] };
  }
  if (sql.includes("connector_package_id = $1")) {
    return { rows: rows.filter((row) => !row.deleted_at && row.connector_package_id === values[0]) };
  }
  return { rows: live(values[0], values[1]) };
}

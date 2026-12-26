type Row = Record<string, unknown>
export type Query = { text: string; values?: unknown[] }
const identity = "id, organization_id, connector_package_id, connector_key, connection_id, owner_user_id, created_at, deleted_at"
const notice = "id, user_id, recipient_kind, recipient_id, topic, kind, title, body, href, metadata, source_job_id, source_job_name, dedupe_key, created_at, read_at"
const fields = "organization_id, connector_package_id, connector_key, connection_id, owner_user_id"
export const insertConnection = `INSERT INTO cinatra.nango_connection (${fields}) VALUES ($1, $2, $3, $4, $5) `
  + `ON CONFLICT (connector_key, connection_id) WHERE deleted_at IS NULL DO NOTHING RETURNING ${identity}`
export const insertPolicy = "INSERT INTO cinatra.extension_access_policy (resource_kind, resource_id, policy, installed_by_user_id, updated_at) "
  + "VALUES ($1, $2, $3::jsonb, $4, now()) ON CONFLICT (resource_kind, resource_id) DO NOTHING RETURNING resource_id"
export const insertSetting = "INSERT INTO cinatra.metadata (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING"
export const swap = "UPDATE cinatra.metadata SET value = $1 WHERE key = $2 AND value = $3 RETURNING key"
const upsert = "insert into cinatra.metadata (key, value) values ($1, $2) on conflict (key) do update set value = $3"
const installed = "SELECT id, owner_level, owner_id, organization_id, access_declaration FROM cinatra.installed_extension "
  + "WHERE package_name = $2 AND kind = 'connector' AND ( (organization_id = $1 AND owner_level = 'organization' AND owner_id = $1) "
  + "OR (organization_id IS NULL AND owner_level = 'workspace' AND owner_id = $3) ) ORDER BY CASE "
  + "WHEN organization_id IS NULL AND status IN ('active', 'locked') THEN 0 WHEN organization_id IS NOT NULL THEN 1 ELSE 2 END LIMIT 1"
export const insertNotice = `INSERT INTO cinatra.notifications (${notice}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, now(), NULL) `
  + `ON CONFLICT (user_id, source_job_id, kind) WHERE source_job_id IS NOT NULL AND user_id IS NOT NULL DO NOTHING RETURNING ${notice}`

const required = ["key", "value", "resource_kind", "resource_id", "policy",
  "connector_package_id", "connector_key", "connection_id", "owner_user_id"]

function inserted(sql: string, values: unknown[]): Row {
  const [, columns, expressions] = /\((.*?)\) values \((.*?)\) on conflict/i.exec(sql)!
  const parts = expressions.split(", ")
  return Object.fromEntries(columns.split(", ").map((column, i) => {
    const parameter = /^\$(\d+)/.exec(parts[i])
    return [column, parameter ? values[Number(parameter[1]) - 1] : parts[i]]
  }))
}

export function database(missing: (sql: string) => never, install?: Row) {
  const metadata = new Map<string, string>()
  const connections: Row[] = []
  const policies: Row[] = []
  const notifications: Row[] = []
  const changes: { table: string; change: "written" | "deleted"; row: Row }[] = []
  const result = (rows: Row[] = [], rowCount = rows.length) => ({ rows, rowCount })

  function run({ text, values: parameters = [] }: Query) {
    const sql = text.replaceAll('"', "").replace(/\s+/g, " ").trim()
    const values = Array.from(parameters, value => value ?? null)
    const [a, b, c] = values as string[]
    function write(row: Row, returning: Row[] = []) {
      const table = /cinatra\.(\w+)/.exec(sql)![1]
      const recorded = { ...row }
      for (const key of required) if (recorded[key] === null) missing(`NULL in ${table}.${key}`)
      for (const key of ["value", "policy", "metadata"]) {
        if (typeof recorded[key] === "string") recorded[key] = JSON.parse(recorded[key])
      }
      changes.push({ table, change: "written", row: recorded })
      return result(returning, 1)
    }
    switch (sql) {
      case "select value from cinatra.metadata where cinatra.metadata.key = $1 limit $2":
        return result(metadata.has(a) && values[1] !== 0 ? [{ value: metadata.get(a) }] : [])
      case insertSetting:
      case upsert: {
        if (metadata.has(a) && sql === insertSetting) return result()
        const value = metadata.has(a) ? c : b
        metadata.set(a, value)
        return write({ key: a, value })
      }
      case swap:
        if (!metadata.has(b) || metadata.get(b) !== c) return result()
        metadata.set(b, a)
        return write({ key: b, value: a }, [{ key: b }])
      case "DELETE FROM cinatra.metadata WHERE key = $1":
        if (!metadata.delete(a)) return result()
        changes.push({ table: "metadata", change: "deleted", row: { key: a } })
        return result([], 1)
      case "DELETE FROM cinatra.external_mcp_servers WHERE id = $1":
        changes.push({ table: "external_mcp_servers", change: "deleted", row: { id: a } })
        return result()
      case installed:
        return result(install && install.packageName === b && install.ownerId === c ? [{
          id: install.id, owner_level: install.ownerLevel, owner_id: install.ownerId,
          organization_id: install.organizationId, access_declaration: install.accessDeclaration,
        }] : [])
      case "SELECT resource_kind, resource_id, user_id, granted_by, granted_at FROM cinatra.extension_co_owners WHERE resource_kind = $1 AND resource_id = $2 ORDER BY granted_at ASC":
      case "SELECT user_id FROM cinatra.extension_co_owners WHERE resource_kind = 'connector' AND resource_id = $1":
        return result()
      case "SELECT policy, installed_by_user_id FROM cinatra.extension_access_policy WHERE resource_kind = 'connector' AND resource_id = $1":
        return result(policies.filter(r => r.resource_kind === "connector" && r.resource_id === a))
      case "SELECT installed_by_user_id FROM cinatra.extension_access_policy WHERE resource_kind = $1 AND resource_id = $2":
        return result(policies.filter(r => r.resource_kind === a && r.resource_id === b))
      case "SELECT resource_id, policy FROM cinatra.extension_access_policy WHERE resource_kind = $1 AND resource_id = ANY($2)":
        return result(policies.filter(r => r.resource_kind === a && (values[1] as unknown[]).includes(r.resource_id)))
      case insertPolicy: {
        if (policies.some(r => r.resource_kind === a && r.resource_id === b)) return result()
        const row = inserted(sql, values)
        policies.push({ ...row, policy: JSON.parse(c) })
        return write(row, [{ resource_id: b }])
      }
      case `SELECT ${identity} FROM cinatra.nango_connection WHERE connector_key = $1 AND connection_id = $2 AND deleted_at IS NULL`:
        return result(connections.filter(r => r.connector_key === a && r.connection_id === b))
      case insertConnection: {
        const row = inserted(sql, values)
        const id = JSON.stringify([row.connector_key, row.connection_id])
        if (connections.some(r => r.id === id)) return result()
        const saved = { ...row, id, created_at: new Date(0), deleted_at: null }
        connections.push(saved)
        return write(row, [saved])
      }
      case insertNotice: {
        const row = inserted(sql, values)
        if (row.source_job_id != null && row.user_id != null && notifications.some(r =>
          r.source_job_id === row.source_job_id && r.user_id === row.user_id && r.kind === row.kind)) return result()
        notifications.push(row)
        const metadata = JSON.parse(String(row.metadata))
        return write(row, [{ ...row, metadata, created_at: new Date(0), read_at: null }])
      }
      default: return missing(sql)
    }
  }
  return { changes, run }
}

import { credentials, privateValues } from "./made-up-keys"

export function forms(key: string) {
  const bytes = Buffer.from(key)
  const hex = bytes.toString("hex")
  const result = [key, bytes.toString("base64"), bytes.toString("base64url"), hex, hex.toUpperCase()]
  for (const n of [0, 1, 2]) {
    const padded = Buffer.concat([Buffer.alloc(n), bytes])
    for (const encoding of ["base64", "base64url"] as const) {
      result.push(padded.toString(encoding).slice(n && n + 1, Math.floor((n + key.length) * 8 / 6)))
    }
  }
  return result
}

const sensitive = Object.values(credentials).flatMap(forms)
const forbidden = Object.values(privateValues).flatMap(forms)

function decode(text: string) {
  return text.replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
}

export function redact(message: string, databaseUrl: string) {
  const password = new URL(databaseUrl).password
  const decoded = decode(message)
  const keys = password ? [...sensitive, password, decodeURIComponent(password)] : sensitive
  return keys.reduce((text, key) => text.replaceAll(key, "[redacted]"), decoded)
}

type Database = { table: string; row: Record<string, unknown> | null }[]
type Recording = { answer: unknown; requests: unknown; database: Database }

function contains(value: unknown, secrets: string[]) {
  const text = JSON.stringify(value) ?? ""
  const decoded = decode(text)
  return secrets.some(form => text.includes(form) || decoded.includes(form))
}

export function checkRaw({ answer, requests, database }: Recording) {
  for (const { table, row } of database) {
    for (const [column, value] of Object.entries(row ?? {})) {
      if (contains(value, sensitive)) throw new Error("Unsealed key in " + table + "." + column)
    }
  }
  if (contains(answer, sensitive) || contains(requests, forbidden)) {
    throw new Error("A test secret reached the recording.")
  }
}

const textField = /("((?:[^"\\]|\\.)*)"\s*:\s*)"(?:[^"\\]|\\.)*"/g

/** The JSON text without the empty lists in its field `name`. Text in another form stays as it is. */
function withoutEmptyLists(text: string, name: string) {
  let value: Record<string, unknown> | null
  try { value = JSON.parse(text) } catch { return text }
  const lists = value?.[name]
  if (typeof lists !== "object" || lists === null || Array.isArray(lists) || JSON.stringify(value) !== text) return text
  const kept = Object.entries(lists).filter(([, list]) => !Array.isArray(list) || list.length > 0)
  return JSON.stringify({ ...value, [name]: Object.fromEntries(kept) })
}

const emptyLists = ": []"

export function leaveOut(database: Database, list: Record<string, string>) {
  const used = new Set<string>()
  for (const { table, row } of database) {
    if (!row) continue
    for (const [column, value] of Object.entries(row)) {
      const field = table + "." + column
      if (Object.hasOwn(list, field)) {
        used.add(field)
        if (value !== null) row[column] = "not compared"
      } else if (typeof value === "string") {
        row[column] = value.replace(textField, (match, prefix, name) => {
          const entry = field + ": " + name
          if (!Object.hasOwn(list, entry)) return match
          used.add(entry)
          return prefix + '"not compared"'
        })
        // Such an entry names the one row it is for: "<table>.<column> of <key>: <field>: []".
        const start = field + " of " + row.key + ": "
        for (const entry of Object.keys(list)) {
          if (!entry.startsWith(start) || !entry.endsWith(emptyLists)) continue
          const text = String(row[column])
          row[column] = withoutEmptyLists(text, entry.slice(start.length, -emptyLists.length))
          if (row[column] !== text) used.add(entry)
        }
      }
    }
  }
  return used
}

const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

// The same random ID gets the same number, in every row and attempt.
export function numberIds(database: Database, list: Record<string, string>, ids: Map<string, number>) {
  const used = new Set<string>()
  for (const { table, row } of database) {
    for (const [column, value] of Object.entries(row ?? {})) {
      const field = table + "." + column
      if (!Object.hasOwn(list, field) || typeof value !== "string" || !uuid.test(value)) continue
      used.add(field)
      if (!ids.has(value)) ids.set(value, ids.size + 1)
      row![column] = { "random id": ids.get(value) }
    }
  }
  return used
}

export function unusedOf(list: Record<string, unknown>, used: Set<string>) {
  return Object.keys(list).filter(entry => !used.has(entry))
}

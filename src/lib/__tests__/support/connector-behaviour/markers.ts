import { isSealed, unsealOpenAIConnectionSecrets, type SealedSecretField } from "@/lib/connector-config-secret-fields"
import { credentials } from "./credentials"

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

function decode(text: string) {
  return text.replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
}

export function redact(message: string, database: string) {
  const password = new URL(database).password
  const decoded = decode(message)
  const keys = password ? [...sensitive, password, decodeURIComponent(password)] : sensitive
  return keys.reduce((text, key) => text.replaceAll(key, "[redacted]"), decoded)
}

export function checkSafe(text: string) {
  const decoded = decode(text)
  if (sensitive.some(form => text.includes(form) || decoded.includes(form))) {
    throw new Error("A test secret reached the recording.")
  }
  const unsealed = /<(first|second|third|service) key>/
  if (unsealed.test(text)) {
    JSON.parse(text, (key, value) => {
      if (key === "database" && Array.isArray(value)) {
        for (const { table, row } of value) {
          for (const [column, field] of Object.entries(row ?? {})) {
            if (unsealed.test(JSON.stringify(field))) throw new Error(`Unsealed key in ${table}.${column}`)
          }
        }
      }
      return value
    })
  }
}

const uuid = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/gi
const timestamp = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(Z|[+-]\d\d:\d\d)?/g
type Window = { reset: number; start: number; end: number }

function marker(kind: string) {
  const numbers = new Map<string, number>()
  return (value: string) => {
    if (!numbers.has(value)) numbers.set(value, numbers.size + 1)
    return `<${kind} ${numbers.get(value)}>`
  }
}

export function mask<T>({ reset, start, end, earlier, current }: Window & { earlier?: unknown; current: T }): T {
  const id = marker("id")
  const iv = marker("iv")
  function time(text: string, zone?: string) {
    // Date.parse truncates PostgreSQL microseconds to the same precision as Date.now().
    const ms = Date.parse(zone ? text : text + "Z")
    if (!(reset <= ms && ms <= end)) return text
    return `<${ms < start ? "earlier" : "now"} ${zone ?? "without zone"}>`
  }
  function ciphertext(field: SealedSecretField) {
    const opened = unsealOpenAIConnectionSecrets({ apiKey: field })
    if (opened.decryptFailed) return "<sealed, cannot be opened>"
    const { apiKey } = opened.value as { apiKey: string }
    for (const name of ["first key", "second key", "third key"]) {
      if (credentials[name] === apiKey) return `<sealed ${name}>`
    }
    throw new Error("Unexpected sealed test key")
  }
  function stored(text: string) {
    const fields: SealedSecretField[] = []
    try {
      JSON.parse(text, (_, value) => {
        if (isSealed(value)) fields.push(value)
        return value
      })
    } catch { return text }
    for (const field of fields) {
      text = text.replaceAll(JSON.stringify(field.ciphertext), JSON.stringify(ciphertext(field)))
        .replaceAll(JSON.stringify(field.iv), JSON.stringify(iv(field.iv)))
    }
    return text
  }
  const text = JSON.stringify({ earlier, current }, (_, item) => {
    if (isSealed(item)) return { ...item, ciphertext: ciphertext(item), iv: iv(item.iv) }
    if (typeof item !== "string") return item
    if (item.includes("__enc")) item = stored(item)
    for (const name of ["first key", "second key", "third key", "service key"]) {
      item = item.replaceAll(credentials[name], `<${name}>`)
    }
    return item.replace(timestamp, time).replace(uuid, id)
  })
  checkSafe(text)
  return JSON.parse(text).current
}

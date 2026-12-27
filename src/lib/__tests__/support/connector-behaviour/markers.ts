import { randomBytes } from "node:crypto"
import { isSealed, unsealOpenAIConnectionSecrets } from "@/lib/connector-config-secret-fields"
import { secretKey } from "./service"

export const secrets = ["first", "second", "third"].map(label => label + "_" + randomBytes(32).toString("hex"))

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

const sensitive = [...secrets, secretKey, process.env.CINATRA_ENCRYPTION_KEY!,
  process.env.BETTER_AUTH_SECRET!].flatMap(forms)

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
  const text = JSON.stringify({ earlier, current }, (_, item) => {
    if (isSealed(item)) {
      const opened = unsealOpenAIConnectionSecrets({ apiKey: item })
      const { apiKey } = opened.value as { apiKey: string }
      const index = secrets.indexOf(apiKey)
      if (!opened.decryptFailed && index < 0) throw new Error("Unexpected sealed test key")
      const ciphertext = opened.decryptFailed ? "<sealed, cannot be opened>"
        : ["<sealed first key>", "<sealed second key>", "<sealed third key>"][index]
      return { ...item, ciphertext, iv: iv(item.iv) }
    }
    if (typeof item !== "string") return item
    return item.replaceAll(secretKey, "<service key>")
      .replaceAll(secrets[0], "<first key>").replaceAll(secrets[1], "<second key>").replaceAll(secrets[2], "<third key>")
      .replace(timestamp, time).replace(uuid, id)
  })
  checkSafe(text)
  return JSON.parse(text).current
}

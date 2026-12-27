import { randomBytes } from "node:crypto"
import { afterAll, beforeEach, vi } from "vitest"
import type { ExtensionHostContext } from "@cinatra-ai/sdk-extensions"
import { isSealed, unsealOpenAIConnectionSecrets } from "@/lib/connector-config-secret-fields"
import { database } from "./database"
import { connection } from "./connection"
import { connectionService, readJson, secretKey } from "./service"
import answers from "./answers.json"

export type Requests = Record<"save" | "disconnect", { action: string; body: Record<string, unknown> }>
export type Entry = { register(ctx: ExtensionHostContext): void | Promise<void> }
export const secrets = ["first", "second", "third"].map(label => label + "_" + randomBytes(32).toString("hex"))

export function checkSafe(text: string) {
  const decoded = text.replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
  const keys = [...secrets, secretKey, process.env.CINATRA_ENCRYPTION_KEY!, process.env.BETTER_AUTH_SECRET!,
    process.env.OPENAI_API_KEY!]
  for (const key of keys) {
    const bytes = Buffer.from(key)
    const forms = [key, bytes.toString("base64"), bytes.toString("base64url"), bytes.toString("hex")]
    if (forms.some(form => text.includes(form) || decoded.includes(form))) throw new Error("A test secret reached the recording.")
  }
  const unsealed = /<(first|second|third) key>/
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

function series(kind: string) {
  const seen = new Map<string, number | "shared">()
  return {
    note(value: string, attempt: number) {
      if (!seen.has(value)) seen.set(value, attempt)
      else if (seen.get(value) !== attempt) seen.set(value, "shared")
    },
    markers() {
      const numbers = new Map<string, number>()
      return (value: string) => {
        if (seen.get(value) === "shared") return value
        if (!numbers.has(value)) numbers.set(value, numbers.size + 1)
        return `<${kind} ${numbers.get(value)}>`
      }
    },
  }
}

export function maskAttempts<T>(samples: (Window & { earlier?: unknown; current: T })[]): T[] {
  const ids = series("id")
  const ivs = series("iv")
  samples.forEach((sample, index) => {
    JSON.stringify(sample, (_, item) => {
      if (isSealed(item)) ivs.note(item.iv, index)
      if (typeof item === "string") for (const [id] of item.matchAll(uuid)) ids.note(id, index)
      return item
    })
  })
  return samples.map(({ earlier, current, reset, start, end }) => {
    const id = ids.markers()
    const iv = ivs.markers()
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
      return item.replaceAll(secrets[0], "<first key>").replaceAll(secrets[1], "<second key>")
        .replaceAll(secrets[2], "<third key>").replace(timestamp, time).replace(uuid, id)
    })
    checkSafe(text)
    return readJson<{ current: T }>(text).current
  })
}

const admin = { id: "administrator", orgRole: "org_admin" } as const
const other = { id: "another administrator", orgRole: "org_admin" } as const
const member = { id: "member", orgRole: "member" } as const
type Person = typeof admin | typeof other | typeof member | null

type Attempt = [person: Person, name: string, action: keyof Requests, owner?: Person, refuse?: boolean]
const attempts: Attempt[] = [
  [admin, "administrator: first save", "save"],
  [admin, "administrator: second save", "save", admin],
  [other, "administrator: second save by another administrator", "save", admin],
  [admin, "administrator: save that the connection service refuses", "save", admin, true],
  [admin, "administrator: disconnect", "disconnect", admin],
  [other, "administrator: disconnect by another administrator", "disconnect", admin],
  [member, "member: first save", "save"],
  [member, "member: second save over their own connection", "save", member],
  [member, "member: disconnect of their own connection", "disconnect", member],
  [member, "member: save over an administrator's connection", "save", admin],
  [member, "member: disconnect of an administrator's connection", "disconnect", admin],
  [null, "nobody signed in: first save", "save"],
  [null, "nobody signed in: save over an administrator's connection", "save", admin],
  [null, "nobody signed in: disconnect of an administrator's connection", "disconnect", admin],
]

let person: Person = null
const session = () => person && { user: { id: person.id }, session: { activeOrganizationId: "sample" } }
const install = { id: "sample-install", packageName: "" }
let fault: Error | undefined
beforeEach(() => { fault = undefined })
function missing(what: string): never {
  fault ??= new Error(install.packageName + " has no test answer for " + what)
  throw fault
}
let bridge: Awaited<ReturnType<typeof connection>>
let db: Awaited<ReturnType<typeof database>>
vi.mock("@/lib/extensions", () => ({}))
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }))
vi.mock("@/lib/postgres-sync", async original => ({
  ...await original<typeof import("@/lib/postgres-sync")>(),
  runPostgresQueriesSync: (input: Parameters<typeof bridge.run>[0]) => bridge.run(input),
}))
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: async () => session(),
  getActorContext: async () => {
    const { buildActorContext } = await import("@/lib/authz/enforce")
    return person ? buildActorContext(session(), { orgRole: person.orgRole, teamIds: [], projectGrants: [] }) : undefined
  },
}))

let loaded: ReturnType<typeof load> | undefined
let service: Awaited<ReturnType<typeof connectionService>>
export const setup = (gateway: string) => loaded ??= load(gateway)
async function load(gateway: string) {
  bridge = await connection(missing)
  db = await database(missing)
  for (const key of ["NANGO_SECRET_KEY", "NANGO_SERVER_URL", "NANGO_PUBLIC_CONNECT_URL"]) vi.stubEnv(key, "")
  const listed: Record<string, unknown> = answers
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input)
    if (!Object.hasOwn(listed, url)) missing(url)
    return Response.json(listed[url])
  })
  for (const level of ["warn", "error"] as const) {
    const log = console[level]
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      log.apply(console, args)
      for (const arg of args) {
        if ((typeof arg === "string" || arg instanceof Error) && String(arg).includes("[vitest]")) missing(String(arg))
      }
    })
  }
  install.packageName = gateway
  await import("@/lib/register-host-connector-services")
  await import("@/lib/register-extension-action-guard")
  const { createExtensionHostContext } = await import("@/lib/extension-host-context")
  const { POST } = await import("@/app/api/extensions/[installId]/actions/[actionId]/route")
  const generated = await import("@/lib/generated/extensions.server")
  const { writeConnectorConfigToDatabase } = await import("@/lib/database")
  const {
    installExtensionManifest,
    recordExtensionAccessDeclaration,
    recordExtensionConnectorConnectionDeclaration,
  } = await import("@cinatra-ai/extensions/lifecycle-primitive")
  const { staticBundleAnchorSource } = await import("@cinatra-ai/extensions/static-bundle-anchor")
  const { parseConnectorAccessConfig } = await import("@cinatra-ai/sdk-extensions/access-config")
  const { invalidateExtensionUiForPackage } = await import("@/lib/extension-ui-registry")
  service = await connectionService(missing)
  async function reset(name: string) {
    await db.reset()
    const record = generated.STATIC_EXTENSION_MANIFEST[name]
    const opts = { actor: { source: "connector-behaviour" }, reason: "Reset connector fixture" }
    await installExtensionManifest({
      id: install.id,
      packageName: name,
      ownerLevel: "workspace",
      ownerId: "__platform__",
      organizationId: null,
      kind: "connector",
      source: staticBundleAnchorSource(name, record.version ?? "0.0.0"),
      requiredInProd: false,
      dependencies: [],
      manifestHash: null,
    }, opts)
    const access = record.accessConfig == null ? null : parseConnectorAccessConfig(record.accessConfig, { packageName: name })
    await recordExtensionAccessDeclaration(install.id, access, opts)
    await recordExtensionConnectorConnectionDeclaration(
      install.id, generated.GENERATED_CONNECTOR_CONNECTION_DECLARATIONS[name] ?? null, opts,
    )
    service.reset()
    globalThis.__cinatraConnectorConfigCache?.clear()
    writeConnectorConfigToDatabase("nango", { secretKey, serverUrl: service.serverUrl })
  }
  async function activate(name: string, entry: Entry) {
    const record = generated.STATIC_EXTENSION_RECORDS.find(r => r.packageName === name)!
    await entry.register(createExtensionHostContext(name, record.requestedHostPorts,
      { envOverrides: record.envOverrides, resolution: record.resolution }, { imageCode: true }))
  }
  await reset(gateway)
  await activate(gateway, await generated.GENERATED_EXTENSION_SERVER_ENTRIES[gateway].load() as Entry)
  if (fault) throw fault

  async function observe(name: string, entry: Entry, requests: Requests, selected?: readonly string[]) {
    for (const label of selected ?? []) {
      if (!attempts.some(([, key]) => key === label)) throw new Error("Unknown attempt: " + label)
    }
    fault = undefined
    install.packageName = name
    async function send(who: Person, { action, body }: Requests["save"], key: string) {
      person = who
      const request = new Request(`http://localhost/api/extensions/${install.id}/actions/${action}`, {
        method: "POST", body: JSON.stringify(body).replaceAll("<key>", key),
      })
      const response = await POST(request, { params: Promise.resolve({ installId: install.id, actionId: action }) })
      const answer = { status: response.status, body: readJson(await response.text()) }
      await new Promise(resolve => setTimeout(resolve, 50))
      return answer
    }
    async function attempt(who: Person, action: keyof Requests, owner?: Person, refuse = false) {
      const resetAt = Date.now()
      await reset(name)
      await db.beginAttempt()
      let earlier
      if (owner) {
        const answer = await send(owner, requests.save, secrets[0])
        earlier = { answer, requests: service.requests.slice(), database: await db.changes() }
        await db.beginAttempt()
      }
      service.requests.length = 0
      if (refuse) service.refuse()
      const start = Date.now()
      const answer = await send(who, requests[action], secrets[refuse ? 2 : owner ? 1 : 0])
      const end = Date.now()
      if (fault) throw fault
      const current = { answer, "connection service": service.requests.slice(), database: await db.changes() }
      return { reset: resetAt, start, end, earlier, current }
    }
    try {
      person = null
      await reset(name)
      await activate(name, entry)
      const chosen = attempts.filter(([, label]) => !selected || selected.includes(label))
      const samples: Awaited<ReturnType<typeof attempt>>[] = []
      for (const [who, , action, owner, refuse] of chosen) {
        samples.push(await attempt(who, action, owner, refuse))
      }
      const rows: Record<string, Record<string, typeof samples[number]["current"]>> = {}
      const masked = maskAttempts(samples)
      chosen.forEach(([, label], index) => {
        const [group, step] = label.split(": ")
        rows[group] ??= {}
        rows[group][step] = masked[index]
      })
      return rows
    } catch (error) {
      throw fault ?? error
    } finally {
      invalidateExtensionUiForPackage(name)
    }
  }
  return { generated, observe, db, bridge }
}

afterAll(async () => {
  service?.close()
  await Promise.all([db?.close(), bridge?.close()])
  globalThis.__cinatraConnectorConfigCache?.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

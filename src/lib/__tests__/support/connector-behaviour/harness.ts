import { afterAll, vi } from "vitest"
import type { ExtensionHostContext } from "@cinatra-ai/sdk-extensions"
import { isSealed, unsealOpenAIConnectionSecrets } from "@/lib/connector-config-secret-fields"
import { database, type Query } from "./database"
import { connectionService } from "./service"
import answers from "./answers.json"

export type Requests = Record<"save" | "disconnect", { action: string; body: Record<string, unknown> }>
export type Entry = { register(ctx: ExtensionHostContext): void | Promise<void> }
const secretKey = "sample-service-secret"
const secrets = ["sample-private-first", "sample-private-second", "sample-private-third"]
const encryptionKey = "a3".repeat(32)
export function checkSafe(text: string) {
  if ([...secrets, encryptionKey, secretKey, "127.0.0.1"].some(key => text.includes(key)) ||
      /\d{4}-\d\d-\d\dT\d\d:\d\d:/.test(text)) {
    throw new Error("A test secret or timestamp reached the recording.")
  }
  if (text.includes("[vitest]")) throw new Error("A missing test double reached the recording: " + text)
}

export function mask<T>(value: T): T {
  return JSON.parse(JSON.stringify(value, (_, item) => {
    if (isSealed(item)) {
      const opened = unsealOpenAIConnectionSecrets({ apiKey: item })
      const { apiKey } = opened.value as { apiKey: string }
      const index = secrets.indexOf(apiKey)
      if (!opened.decryptFailed && index < 0) throw new Error("Unexpected sealed test key")
      const ciphertext = opened.decryptFailed ? "<sealed, cannot be opened>"
        : ["<sealed first key>", "<sealed second key>", "<sealed third key>"][index]
      return { ...item, ciphertext, iv: "<iv>" }
    }
    if (typeof item !== "string") return item
    return item.replaceAll(secrets[0], "<first key>").replaceAll(secrets[1], "<second key>")
      .replaceAll(secrets[2], "<third key>").replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)?/g, "<time>")
      .replace(/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/gi, "<id>")
  }))
}

const admin = { id: "administrator", orgRole: "org_admin" } as const
const other = { id: "another administrator", orgRole: "org_admin" } as const
const member = { id: "member", orgRole: "member" } as const
type Person = typeof admin | typeof other | typeof member | null
let person: Person = null
const session = () => person && { user: { id: person.id }, session: { activeOrganizationId: "sample" } }
const install = {
  id: "sample-install", packageName: "", status: "active", kind: "connector", ownerLevel: "workspace",
  ownerId: "__platform__", organizationId: null, connectorConnectionDeclaration: {} as Record<string, unknown>,
}
let fault: Error | undefined
function missing(what: string): never {
  fault ??= new Error(install.packageName + " has no test answer for " + what)
  throw fault
}
let db = database(missing)
vi.mock("@/lib/database", () => vi.importActual("../../../database"))
vi.mock("server-only", () => ({}))
vi.mock("@/lib/extensions", () => ({}))
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }))
vi.mock("@/lib/postgres-sync", () => ({
  runPostgresQueriesSync: ({ queries }: { queries: Query[] }) => queries.map(db.run),
}))
vi.mock("pg", async original => {
  const pg = await original<{ default: object }>()
  class Pool {
    on() { return this }
    listenerCount() { return 1 }
    async end() {}
    async query(q: string | Query, values?: unknown[]) {
      return db.run(typeof q === "string" ? { text: q, values } : { text: q.text, values: values ?? q.values })
    }
    async connect() { return { query: this.query, release() {}, on() {} } }
  }
  class Client {
    constructor() { missing("pg.Client") }
  }
  return { ...pg, Pool, Client, default: { ...pg.default, Pool, Client } }
})
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: async () => session(),
  getActorContext: async () => {
    const { buildActorContext } = await import("@/lib/authz/enforce")
    return person ? buildActorContext(session(), { orgRole: person.orgRole, teamIds: [], projectGrants: [] }) : undefined
  },
}))
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionById: async (id: string) => id === install.id ? install : null,
  listInstalledExtensions: async () => [install],
}))

let loaded: ReturnType<typeof load> | undefined
let service: Awaited<ReturnType<typeof connectionService>>
export const setup = (gateway: string) => loaded ??= load(gateway)
async function load(gateway: string) {
  vi.stubGlobal("__cinatraPostgresSchemaInitialized", true)
  vi.stubEnv("CINATRA_ENCRYPTION_KEY", encryptionKey)
  for (const key of ["SUPABASE_DB_URL", "DATABASE_URL"]) vi.stubEnv(key, "postgres://x:y@127.0.0.1:1/z")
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
  const { parseConnectorAccessConfig } = await import("@cinatra-ai/sdk-extensions/access-config")
  const { invalidateExtensionUiForPackage } = await import("@/lib/extension-ui-registry")
  service = await connectionService(missing)
  function reset(row?: Record<string, unknown>) {
    db = database(missing, row)
    service.reset()
    globalThis.__cinatraConnectorConfigCache?.clear()
    writeConnectorConfigToDatabase("nango", { secretKey, serverUrl: service.serverUrl })
  }
  async function activate(name: string, entry: Entry) {
    const record = generated.STATIC_EXTENSION_RECORDS.find(r => r.packageName === name)!
    await entry.register(createExtensionHostContext(name, record.requestedHostPorts,
      { envOverrides: record.envOverrides, resolution: record.resolution }, { imageCode: true }))
  }
  reset()
  await activate(gateway, await generated.GENERATED_EXTENSION_SERVER_ENTRIES[gateway].load() as Entry)
  if (fault) throw fault

  async function observe(name: string, entry: Entry, requests: Requests) {
    fault = undefined
    install.packageName = name
    install.connectorConnectionDeclaration = generated.GENERATED_CONNECTOR_CONNECTION_DECLARATIONS[name]
    const accessDeclaration = parseConnectorAccessConfig(generated.STATIC_EXTENSION_MANIFEST[name].accessConfig, { packageName: name })
    async function send(who: Person, { action, body }: Requests["save"], key: string) {
      person = who
      const request = new Request(`http://localhost/api/extensions/${install.id}/actions/${action}`, {
        method: "POST", body: JSON.stringify(body).replaceAll("<key>", key),
      })
      const response = await POST(request, { params: Promise.resolve({ installId: install.id, actionId: action }) })
      const answer = { status: response.status, body: await response.json() as unknown }
      await new Promise(resolve => setTimeout(resolve, 50))
      return answer
    }
    async function attempt(who: Person, action: keyof Requests, owner?: Person, refuse = false) {
      reset({ ...install, accessDeclaration })
      if (owner) await send(owner, requests.save, secrets[0])
      service.requests.length = db.changes.length = 0
      if (refuse) service.refuse()
      const answer = await send(who, requests[action], secrets[refuse ? 2 : owner ? 1 : 0])
      if (fault) throw fault
      return mask({ answer, "connection service": service.requests, database: db.changes })
    }
    async function overAdmin(who: Person) {
      return {
        "save over an administrator's connection": await attempt(who, "save", admin),
        "disconnect of an administrator's connection": await attempt(who, "disconnect", admin),
      }
    }
    try {
      person = null
      reset({ ...install, accessDeclaration })
      await activate(name, entry)
      const rows = {
        administrator: {
          "first save": await attempt(admin, "save"),
          "second save": await attempt(admin, "save", admin),
          "second save by another administrator": await attempt(other, "save", admin),
          "save that the connection service refuses": await attempt(admin, "save", admin, true),
          disconnect: await attempt(admin, "disconnect", admin),
          "disconnect by another administrator": await attempt(other, "disconnect", admin),
        },
        member: {
          "first save": await attempt(member, "save"),
          "second save over their own connection": await attempt(member, "save", member),
          "disconnect of their own connection": await attempt(member, "disconnect", member),
          ...await overAdmin(member),
        },
        "nobody signed in": { "first save": await attempt(null, "save"), ...await overAdmin(null) },
      }
      checkSafe(JSON.stringify(rows))
      return rows
    } catch (error) {
      throw fault ?? error
    } finally {
      invalidateExtensionUiForPackage(name)
    }
  }
  return { generated, observe }
}

afterAll(() => {
  service?.close()
  globalThis.__cinatraConnectorConfigCache?.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

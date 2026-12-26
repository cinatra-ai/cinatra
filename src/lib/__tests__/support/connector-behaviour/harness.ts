import { afterAll, beforeEach, vi } from "vitest"
import type { ExtensionHostContext } from "@cinatra-ai/sdk-extensions"
import { isSealed, unsealOpenAIConnectionSecrets } from "@/lib/connector-config-secret-fields"
import { database } from "./database"
import { connection } from "./connection"
import { connectionService, secretKey } from "./service"
import answers from "./answers.json"

export type Requests = Record<"save" | "disconnect", { action: string; body: Record<string, unknown> }>
export type Entry = { register(ctx: ExtensionHostContext): void | Promise<void> }
const secrets = ["sample-private-first", "sample-private-second", "sample-private-third"]
export function checkSafe(text: string) {
  const address = process.env.SUPABASE_DB_URL!
  const url = new URL(address)
  const password = url.password
  const keys = [...secrets, secretKey, process.env.CINATRA_ENCRYPTION_KEY!, process.env.BETTER_AUTH_SECRET!,
    address, password, decodeURIComponent(password), ...url.searchParams.getAll("password")]
  for (const key of keys.filter(Boolean)) {
    const bytes = Buffer.from(key)
    const forms = [key, encodeURIComponent(key), bytes.toString("base64"), bytes.toString("base64url"), bytes.toString("hex")]
    if (forms.some(form => text.includes(form) || text.includes(JSON.stringify(form).slice(1, -1)))) {
      throw new Error("A test secret reached the recording.")
    }
  }
  if (text.includes("127.0.0.1")) throw new Error("A local address reached the recording.")
  if (/\d{4}-\d\d-\d\dT\d\d:\d\d:/.test(text)) throw new Error("A timestamp reached the recording.")
  if (text.includes("[vitest]")) throw new Error("A missing test double reached the recording.")
  for (const [value] of text.matchAll(/[A-Za-z0-9_+=-]{24,}/g)) {
    if (/\d/.test(value) && /[a-z]/i.test(value)) throw new Error("An unmasked value reached the recording.")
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
      const answer = { status: response.status, body: await response.json() as unknown }
      await new Promise(resolve => setTimeout(resolve, 50))
      return answer
    }
    async function attempt(who: Person, action: keyof Requests, owner?: Person, refuse = false) {
      await reset(name)
      if (owner) await send(owner, requests.save, secrets[0])
      service.requests.length = 0
      await db.beginAttempt()
      if (refuse) service.refuse()
      const answer = await send(who, requests[action], secrets[refuse ? 2 : owner ? 1 : 0])
      if (fault) throw fault
      return mask({ answer, "connection service": service.requests, database: await db.changes() })
    }
    try {
      person = null
      await reset(name)
      await activate(name, entry)
      const rows: Record<string, Record<string, Awaited<ReturnType<typeof attempt>>>> = {}
      for (const [who, label, action, owner, refuse] of attempts) {
        if (selected && !selected.includes(label)) continue
        const [group, step] = label.split(": ")
        rows[group] ??= {}
        rows[group][step] = await attempt(who, action, owner, refuse)
      }
      checkSafe(JSON.stringify(rows))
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

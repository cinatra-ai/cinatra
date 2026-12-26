import { vi } from "vitest"
import type { ActorContext } from "@/lib/authz/actor-context"
import {
  type ExtensionUiAction, registerExtensionUiAction, resolveExtensionUiAction, invalidateExtensionUiForPackage,
} from "@/lib/extension-ui-registry"
import { setupForm, type Pressed } from "./form"
import { enforceConnectorActionPolicy, type ConnectorPolicyMode } from "@/lib/connector-policy"
import * as store from "@/lib/openai-connection-store"
import {
  isSealed, unsealOpenAIConnectionSecrets, type OpenAIConnectionMetadataPort, readUnsealedOpenAIConnectionRowVia,
  writeSealedOpenAIConnectionRowVia,
} from "@/lib/connector-config-secret-fields"
import { connectionService } from "./service"
import answers from "./answers.json"

const catalog = vi.hoisted(() => ({} as Record<string, unknown>))
vi.mock("@/lib/generated/extensions.server", async importOriginal => {
  const real = await importOriginal<typeof import("@/lib/generated/extensions.server")>()
  return { ...real, STATIC_EXTENSION_MANIFEST: Object.assign(catalog, real.STATIC_EXTENSION_MANIFEST) }
})
vi.mock("@/lib/connector-policy-store", () => ({ readConnectorAccessPolicy: () => null }))
vi.mock("@/lib/connector-access-resolver", () => ({ resolveConnectorCanonicalAccessSync: () => ({ status: "absent" }) }))
vi.mock("@/lib/runtime-mode", () => ({ isAppDevelopmentMode: () => false }))
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }))

// The real store is a singleton. Bind its metadata port to the current world.
let port: OpenAIConnectionMetadataPort
vi.mock("@/lib/database-metadata", () => ({
  readUnsealedOpenAIConnectionRow: () => readUnsealedOpenAIConnectionRowVia(port),
  writeSealedOpenAIConnectionRow: (next: unknown, options: { preserveExistingSecret?: boolean }) =>
    writeSealedOpenAIConnectionRowVia(port, next, options),
}))

type Action = Omit<ExtensionUiAction, "packageName">
type Provider = { impl: object }
type Context = {
  authSession: { getActor(): Promise<{ userId: string } | null> }
  ui: { registerAction(action: Action): void }
  capabilities: {
    registerProvider(name: string, provider: Provider): void
    resolveProviders(name: string): Provider[]
  }
}
export type Connector = {
  name: string
  pressed: Pressed
  schema: unknown
  module: { register(ctx: Context): void | Promise<void> }
}
const secrets = ["sample-private-first", "sample-private-second", "sample-private-third"]
const encryptionKey = "a3".repeat(32)
export function checkSafe(text: string) {
  if ([...secrets, encryptionKey].some(key => text.includes(key)) ||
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
  }))
}

function storage() {
  const rows = new Map<string, string>()
  const settings: unknown[] = []
  function read<T>(key: string, fallback: T): T {
    return rows.has(key) ? JSON.parse(rows.get(key)!) : structuredClone(fallback)
  }
  function storeRaw(row: string, raw: string) {
    rows.set(row, raw)
    settings.push({ call: "write", row, value: JSON.parse(raw) })
  }
  const write = (key: string, value: unknown) => storeRaw(key, JSON.stringify(value))
  port = {
    readValue: read,
    readRaw: key => rows.get(key) ?? null,
    insertIfAbsent(key, value) { if (!rows.has(key)) write(key, value) },
    compareAndSwap(key, raw, expected) {
      if (rows.get(key) !== expected) return false
      storeRaw(key, raw)
      return true
    },
  }
  return {
    settings,
    config: { read, write, delete(row: string) {
      rows.delete(row)
      settings.push({ call: "delete", row })
    } },
  }
}

const admin: ActorContext = {
  principalType: "HumanUser", principalId: "administrator", organizationId: "sample",
  orgRole: "org_admin", authSource: "ui", policyVersion: "1",
}
const otherAdmin: ActorContext = { ...admin, principalId: "another administrator" }
const member: ActorContext = { ...admin, principalId: "member", orgRole: "member" }
const noop = () => undefined

async function world({ name, schema, module, pressed }: Connector) {
  invalidateExtensionUiForPackage(name)
  const form = setupForm(name, schema, pressed)
  const servers: unknown[] = []
  const service = connectionService()
  const db = storage()
  const notifications: unknown[] = []
  const providers = new Map<string, Provider[]>()
  let actor: ActorContext | null = admin
  let fault: Error | undefined
  function missing(what: string): never {
    fault ??= new Error(name + " has no test answer for " + what)
    throw fault
  }
  function strict<T extends object>(label: string, value: T): T {
    return new Proxy(value, {
      get(target, key) {
        if (!Object.hasOwn(target, key)) missing(label + "." + String(key))
        return Reflect.get(target, key)
      },
    })
  }
  const listed: Record<string, unknown> = answers
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input)
    if (!Object.hasOwn(listed, url)) missing(url)
    return Response.json(listed[url])
  })
  const host = {
    "connector-config": db.config,
    "runtime-mode": { isDevelopment: () => false },
    "extension-action-guard": {
      async require(id: string, mode: ConnectorPolicyMode) {
        const decision = enforceConnectorActionPolicy(id, actor ?? undefined, mode)
        if (!decision.allowed) throw new Error("Access denied.")
      },
    },
    notifications: {
      async create(message: unknown) { notifications.push(structuredClone(message)) },
    },
    "external-mcp-registry": {
      upsertServer(...args: unknown[]) { servers.push({ call: "upsertServer", arguments: structuredClone(args) }) },
      deleteServer(...args: unknown[]) { servers.push({ call: "deleteServer", arguments: structuredClone(args) }) },
    },
    "mcp-self-client": { buildHeaders: () => ({}) },
    "anthropic-connection": { readRowFromDatabase: () => null },
    "anthropic-skill-config": { read: () => false, write: () => missing("anthropic-skill-config.write") },
    "openai-connection": {
      readRowFromDatabase: () => readUnsealedOpenAIConnectionRowVia(port),
      read: store.readOpenAIConnection, update: store.updateOpenAIConnection,
      clear: store.clearOpenAIConnection, updateLoggingEnabled: store.updateOpenAILoggingEnabled,
    },
  }
  const capabilities = strict("capabilities", {
    registerProvider(key: string, provider: Provider) {
      providers.set(key, [...providers.get(key) ?? [], provider])
    },
    resolveProviders(key: string) { return providers.get(key) ?? missing(key) },
  })
  for (const [key, impl] of Object.entries(host)) {
    capabilities.registerProvider("@cinatra-ai/host:" + key, { impl: strict(key, impl) })
  }
  capabilities.registerProvider("nango-system", { impl: strict("nango-system", service.impl) })
  const ctx = strict("context", {
    capabilities,
    ui: strict("ui", { registerAction(action: Action) {
      registerExtensionUiAction({ ...action, packageName: name })
    } }),
    authSession: strict("authSession", { getActor: async () => actor && ({
      userId: actor.principalId, organizationId: actor.organizationId, orgRole: actor.orgRole,
    }) }),
    logger: strict("logger", { info: noop, debug: noop, warn: noop, error: noop,
      capture: noop, captureDirectory: () => "" }),
    telemetry: strict("telemetry", { emitUsage: noop }),
  })
  try {
    await module.register(ctx)
  } catch (error) {
    throw fault ?? error
  }
  if (fault) throw fault

  async function direct(person: ActorContext | null, role: "connect" | "disconnect", input: unknown) {
    actor = person
    const { actionId } = form.buttons[role]
    const action = resolveExtensionUiAction(name, actionId) ?? missing(actionId)
    try {
      return { returned: await action.handler(structuredClone(input)) }
    } catch (error) {
      return { threw: error instanceof Error ? error.message : error }
    }
  }
  function effects() {
    if (fault) throw fault
    return { notifications: notifications.splice(0), "tool servers": servers.splice(0), settings: db.settings.splice(0) }
  }
  return {
    direct, effects, service,
    press(person: ActorContext, role: "connect" | "disconnect", secret?: string) {
      actor = person
      return form.press(person, role, secret)
    },
  }
}

export async function observe(connector: Connector) {
  const { name } = connector
  const sample = !Object.hasOwn(catalog, name)
  if (sample) catalog[name] = { kind: "connector", accessConfig: { formatVersion: 1, access: { scope: { only: "admin" } } } }
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  vi.stubEnv("CINATRA_ENCRYPTION_KEY", encryptionKey)
  try {
    async function prepare(owner?: ActorContext) {
      const { direct, effects, service, press } = await world(connector)
      if (owner) await direct(owner, "connect", first.input)
      effects() // Discard registration and setup writes.
      const finish = () => ({ ...effects(), "the service afterwards": service.snapshot() })
      return { direct, service, press, finish }
    }
    async function page(person: ActorContext, role: "connect" | "disconnect", owner?: ActorContext, refuse = false) {
      const { service, press, finish } = await prepare(owner)
      if (refuse) service.refuseNext()
      const secret = refuse ? secrets[2] : owner ? secrets[1] : secrets[0]
      const { input, form } = await press(person, role, role === "connect" ? secret : undefined)
      return { input, step: { form, ...finish() } }
    }
    const first = await page(admin, "connect")
    const second = await page(admin, "connect", admin)
    const disconnect = await page(admin, "disconnect", admin)
    async function directSteps(person: ActorContext | null) {
      async function attempt(role: "connect" | "disconnect", owner?: ActorContext) {
        const { direct, finish } = await prepare(owner)
        const payload = role === "disconnect" ? disconnect : owner ? second : first
        return { handler: await direct(person, role, payload.input), ...finish() }
      }
      return {
        "first save": await attempt("connect"),
        ...(person && {
          "second save over their own connection": await attempt("connect", person),
          "disconnect of their own connection": await attempt("disconnect", person),
        }),
        "save over an administrator's connection": await attempt("connect", admin),
        "disconnect of an administrator's connection": await attempt("disconnect", admin),
      }
    }
    const result = mask({
      administrator: {
        "first save": first.step,
        "second save": second.step,
        "second save by another administrator": (await page(otherAdmin, "connect", admin)).step,
        "save that the connection service refuses": (await page(admin, "connect", admin, true)).step,
        disconnect: disconnect.step,
        "disconnect by another administrator": (await page(otherAdmin, "disconnect", admin)).step,
      },
      member: await directSteps(member),
      "nobody signed in": await directSteps(null),
    })
    checkSafe(JSON.stringify(result))
    return result
  } finally {
    invalidateExtensionUiForPackage(name)
    if (sample) delete catalog[name]
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  }
}

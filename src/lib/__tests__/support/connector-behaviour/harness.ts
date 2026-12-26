import { isDeepStrictEqual } from "node:util"
import { vi } from "vitest"
import type { ActorContext } from "@/lib/authz/actor-context"
import type { ExtensionUiAction } from "@/lib/extension-ui-registry"
import { dispatchExtensionUiAction } from "@/lib/extension-action-dispatch"
import { enforceConnectorActionPolicy, type ConnectorPolicyMode } from "@/lib/connector-policy"
import { parseConnectorAccessConfig } from "@cinatra-ai/sdk-extensions/access-config"
import * as store from "@/lib/openai-connection-store"
import {
  type OpenAIConnectionMetadataPort, readUnsealedOpenAIConnectionRowVia,
  writeSealedOpenAIConnectionRowVia,
} from "@/lib/connector-config-secret-fields"
import { connectionIds, connectionService, providerConfigKeys } from "./service"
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

type Fields = { fields: { kind: string; key?: string; variants?: {name: string; message: string}[] }[] }
export type Schema = Fields & { tabs?: Fields[] }
type Action = Omit<ExtensionUiAction, "packageName">
type Provider = { impl: object }
type Context = {
  ui: { registerAction(action: Action): void }
  capabilities: {
    registerProvider(name: string, provider: Provider): void
    resolveProviders(name: string): Provider[]
  }
}
export type Connector = {
  name: string
  config: unknown
  schema: Schema
  module: { register(ctx: Context): void | Promise<void> }
}
const secrets = ["sample-private-first", "sample-private-second", "sample-private-third"]
const encryptionKey = "a3".repeat(32)
export function checkSafe(text: string) {
  if ([...secrets, encryptionKey].some(key => text.includes(key)) ||
      /\d{4}-\d\d-\d\dT\d\d:\d\d:/.test(text)) {
    throw new Error("A test secret or timestamp reached the recording.")
  }
}

function storage() {
  const rows = new Map<string, string>()
  const written = new Map<string, string>()
  const removed = new Map<string, Set<string>>()
  function read<T>(key: string, fallback: T): T {
    const raw = rows.get(key) ?? JSON.stringify(fallback)
    return raw === undefined ? fallback : JSON.parse(raw)
  }
  const fields = (key: string) => Object.keys(read(key, {}) ?? {})
  function change(key: string, raw?: string) {
    const prior = fields(key)
    if (raw === undefined) rows.delete(key)
    else rows.set(key, raw)
    const now = fields(key)
    written.set(key, raw === undefined ? "deleted" : now.sort().join(", ") || "emptied")
    for (const field of prior.filter(f => !now.includes(f))) {
      if (!removed.has(key)) removed.set(key, new Set())
      removed.get(key)!.add(field)
    }
  }
  const write = (key: string, value: unknown) => change(key, JSON.stringify(value))
  port = {
    readValue: read,
    readRaw: key => rows.get(key) ?? null,
    insertIfAbsent(key, value) { if (!rows.has(key)) write(key, value) },
    compareAndSwap(key, raw, expected) {
      if (rows.get(key) !== expected) return false
      change(key, raw)
      return true
    },
  }
  return {
    rows,
    config: { read, write, delete: (key: string) => change(key) },
    report() {
      const report = {
        "settings written": [...written].map(([k, value]) => k + ": " + value).sort(),
        "settings removed": [...removed].map(([k, names]) => k + ": " + [...names].sort().join(", ")).sort(),
      }
      written.clear()
      removed.clear()
      return report
    },
  }
}

const admin: ActorContext = {
  principalType: "HumanUser", principalId: "administrator", organizationId: "sample",
  orgRole: "org_admin", authSource: "ui", policyVersion: "1",
}
const member: ActorContext = { ...admin, principalId: "member", orgRole: "member" }
const noop = () => undefined
type Message = { title: string; body: string }

async function world({ name, schema, module }: Connector) {
  const fields = [schema, ...schema.tabs ?? []].flatMap(group => group.fields)
  const banners = new Map(fields.filter(f => f.kind === "banner")
    .flatMap(f => f.variants ?? []).map(v => [v.name, v.message]))
  const effects = {
    "tool servers added": new Set<string>(),
    "tool servers removed": new Set<string>(),
    "usage reported": new Set<string>(),
  }
  function record(line: keyof typeof effects, value: string) { effects[line].add(value) }
  const service = connectionService()
  const db = storage()
  const messages: Message[] = []
  const actions = new Map<string, ExtensionUiAction>()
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
    notifications: { async create({ title, body }: Message) { messages.push({ title, body }) } },
    "external-mcp-registry": {
      upsertServer: ({ id }: { id: string }) => record("tool servers added", id),
      deleteServer: (id: string) => record("tool servers removed", id),
    },
    "mcp-self-client": { buildHeaders: () => ({}) },
    "anthropic-connection": { readRowFromDatabase: () => null },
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
      actions.set(action.id, { ...action, packageName: name })
    } }),
    authSession: strict("authSession", { getActor: async () => actor && ({
      userId: actor.principalId, organizationId: actor.organizationId, orgRole: actor.orgRole,
    }) }),
    logger: strict("logger", { info: noop, debug: noop, warn: noop, error: noop,
      capture: noop, captureDirectory: () => "" }),
    telemetry: strict("telemetry", { emitUsage: ({ source }: { source: string }) => record("usage reported", source) }),
  })
  try {
    await module.register(ctx)
  } catch (error) {
    throw fault ?? error
  }
  if (fault) throw fault

  const state = () => structuredClone({ rows: db.rows, effects, ...service.snapshot() })
  async function act(person: ActorContext | null, secret?: string) {
    actor = person
    const actionId = secret ? "saveConnection" : "clearConnection"
    const action = actions.get(actionId) ?? missing(actionId)
    const input = secret ? Object.fromEntries(fields.filter(f => f.kind === "secret")
      .map(f => [f.key!, secret])) : {}
    const before = state()
    const reply: { status: number; result?: unknown; error?: string } = person === admin
      ? await dispatchExtensionUiAction({ installId: name, actionId, input, actor }, {
        resolveInstall: async () => ({ packageName: name, status: "active" }),
        authorize: async () => enforceConnectorActionPolicy(name, actor ?? undefined, "use").allowed,
        resolveAction: (_, id) => actions.get(id),
      })
      : await Promise.resolve().then(() => action.handler(input)).then(
        result => ({ status: 200, result }), () => ({ status: 500 }))
    if (fault) throw fault
    const answer = reply.result as { banner?: string; message?: string; error?: string; ok?: boolean } | null
    const failed = reply.status !== 200 || answer?.banner === "error" || answer?.ok === false || !!answer?.error
    const reason = reply.error ?? answer?.message ?? answer?.error
    const changed = !isDeepStrictEqual(before, state())
    const reported = Object.fromEntries(Object.entries(effects).map(([line, values]) => [line, [...values].sort()]))
    for (const values of Object.values(effects)) values.clear()
    return {
      changed,
      ...service.snapshot(),
      report: {
        outcome: failed ? "failed" : "done",
        sentence: banners.get(failed ? "error" : answer?.banner ?? "") ?? "none",
        ...(typeof reason === "string" && reason ? { "reason given": reason } : {}),
        messages: messages.splice(0),
        ...reported,
        ...db.report(),
      },
    }
  }
  return { act, service }
}

async function journey(connector: Connector) {
  const { act, service } = await world(connector)
  const first = await act(admin, secrets[0])
  const second = await act(admin, secrets[1])
  service.refuseNext()
  return [first, second, await act(admin, secrets[2]), await act(admin)]
}

async function permissions(connector: Connector, person: ActorContext | null) {
  // Call handlers directly so the dispatcher's denial cannot hide a missing guard.
  const { act } = await world(connector)
  const save = await act(person, secrets[0])
  if (!save.changed) await act(admin, secrets[1])
  return rights(save.changed, (await act(person)).changed)
}

function rights(save: boolean, clear: boolean) {
  return { save: save ? "allowed" : "denied", disconnect: clear ? "allowed" : "denied" }
}

const steps = ["first save", "second save", "save that the connection service refuses", "disconnect"]
const scopes = {
  admin: "administrators", workspace: "everyone in the workspace", user: "the person",
  project: "the project", organization: "the organization", team: "the team",
}

export async function observe(connector: Connector, neededBy: string[] = []) {
  const { name, config } = connector
  const access = parseConnectorAccessConfig(config, { packageName: name })
  const sample = !Object.hasOwn(catalog, name)
  if (sample) catalog[name] = { kind: "connector", accessConfig: config }
  vi.stubEnv("CINATRA_ENCRYPTION_KEY", encryptionKey)
  try {
    const run = await journey(connector)
    const repeat = await journey(connector)
    const reports = run.map(({ report, saved, held }, i) => {
      const row = saved[0]
      const previous = run[i - 1]?.saved[0]
      function describe(id: string, key: string, other?: string) {
        if (id === connectionIds[key]) return "the fixed one"
        return id === other ? "its own fixed one: " + id : "a new one"
      }
      function label(key: string, provider: string) {
        return key + (provider === providerConfigKeys[key] ? "" : " (under the provider entry " + provider + ")") + ": "
      }
      const savedNames = saved.map((s, j) => label(s.connectorKey, s.providerConfigKey) +
        describe(s.connectionId, s.connectorKey, repeat[i].saved[j]?.connectionId))
      const heldNames = held.map((h, j) => {
        const key = h.connectorKey ?? h.providerConfigKey.replace(/^provider for /, "")
        const id = describe(h.connectionId, key, repeat[i].held[j]?.connectionId)
        const which = secrets.indexOf((h.credentials as { apiKey: string })?.apiKey)
        const used = ["first key", "second key", "third key"][which] ?? "unrecognized key"
        return label(key, h.providerConfigKey) + id + ", " + used
      })
      const id = row && describe(row.connectionId, row.connectorKey, repeat[i].saved[0]?.connectionId)
      return [steps[i], {
        ...report,
        "connection id": !row ? "none" : !i ? id :
          previous?.connectionId === row.connectionId ? "the same" : "another one: " + id,
        scope: !row ? "none" : row.scope === "app" ? "the whole installation" : "the person",
        "saved connections": savedNames,
        "the service holds": heldNames.sort(),
      }] as const
    })
    const result = {
      installed: "yes",
      access: scopes[access.scope] + (access.mode === "only" ? " only" : " by default"),
      "needed by": neededBy,
      administrator: rights(run[0].changed, run[3].changed),
      member: await permissions(connector, member),
      "nobody signed in": await permissions(connector, null),
      ...Object.fromEntries(reports),
    }
    checkSafe(JSON.stringify(result))
    return result
  } finally {
    if (sample) delete catalog[name]
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  }
}

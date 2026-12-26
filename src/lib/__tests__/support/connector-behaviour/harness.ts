import { isDeepStrictEqual } from "node:util"
import { vi } from "vitest"
import type { ActorContext } from "@/lib/authz/actor-context"
import {
  type ExtensionUiAction, registerExtensionUiAction, resolveExtensionUiAction, invalidateExtensionUiForPackage,
} from "@/lib/extension-ui-registry"
import { setupForm } from "./form"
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
  config: unknown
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
const otherAdmin: ActorContext = { ...admin, principalId: "another administrator" }
const member: ActorContext = { ...admin, principalId: "member", orgRole: "member" }
const noop = () => undefined
type Message = { title: string; body: string; kind?: string; href?: string }

async function world({ name, schema, module }: Connector) {
  invalidateExtensionUiForPackage(name)
  const form = setupForm(name, schema)
  const effects = {
    "tool servers added": new Set<string>(),
    "tool servers removed": new Set<string>(),
    "usage reported": new Set<string>(),
  }
  function record(line: keyof typeof effects, value: string) { effects[line].add(value) }
  const service = connectionService()
  const db = storage()
  const notifications: { title: string; body: string; kind: string; link: string }[] = []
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
      async create({ title, body, kind, href }: Message) {
        notifications.push({ title, body, kind: kind ?? "none", link: href ?? "none" })
      },
    },
    "external-mcp-registry": {
      upsertServer: ({ id }: { id: string }) => record("tool servers added", id),
      deleteServer: (id: string) => record("tool servers removed", id),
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
    telemetry: strict("telemetry", { emitUsage: ({ source }: { source: string }) => record("usage reported", source) }),
  })
  try {
    await module.register(ctx)
  } catch (error) {
    throw fault ?? error
  }
  if (fault) throw fault

  async function run(person: ActorContext | null, role: "connect" | "disconnect",
                     request: { secret?: string } | { input: unknown }) {
    actor = person
    const state = () => structuredClone({ rows: db.rows, effects, notifications, ...service.snapshot() })
    const before = state()
    let input: unknown
    let report: Record<string, unknown> = {}
    if ("input" in request) {
      // Replay the form payload so route authorization cannot mask a missing guard.
      const { actionId } = form.buttons[role]
      const action = resolveExtensionUiAction(name, actionId) ?? missing(actionId)
      try { await action.handler(structuredClone(request.input)) } catch { /* Measure effects below. */ }
    } else {
      if (!person) throw new Error(name + " needs a signed-in form user")
      const pressed = await form.press(person, role, request.secret)
      input = pressed.input
      report = pressed.report
    }
    if (fault) throw fault
    const changed = !isDeepStrictEqual(before, state())
    const reported = Object.fromEntries(Object.entries(effects).map(([line, values]) => [line, [...values].sort()]))
    for (const values of Object.values(effects)) values.clear()
    return {
      changed, input, previous: before.saved.at(-1), ...service.snapshot(),
      report: { ...report, notifications: notifications.splice(0), ...reported, ...db.report() },
    }
  }
  return { run, service }
}

type Step = Awaited<ReturnType<Awaited<ReturnType<typeof world>>["run"]>>

function describe({ saved, held, previous }: Step, repeat: Step) {
  function identity(id: string, key: string, other?: string) {
    if (id === connectionIds[key]) return "the fixed one"
    return id === other ? "its own fixed one: " + id : "a new one"
  }
  function label(key: string, provider: string) {
    return key + (provider === providerConfigKeys[key] ? "" : " (under the provider entry " + provider + ")") + ": "
  }
  const savedNames = saved.map((s, j) => label(s.connectorKey, s.providerConfigKey) +
    identity(s.connectionId, s.connectorKey, repeat.saved[j]?.connectionId) +
    (s.scope === "user" ? " for " + (s.userId ?? "an unknown person") : ""))
  const heldNames = held.map((h, j) => {
    const key = h.connectorKey ?? h.providerConfigKey.replace(/^provider for /, "")
    const id = identity(h.connectionId, key, repeat.held[j]?.connectionId)
    const which = secrets.indexOf((h.credentials as { apiKey: string })?.apiKey)
    const used = ["first key", "second key", "third key"][which] ?? "unrecognized key"
    return label(key, h.providerConfigKey) + id + ", " + used
  })
  // A second connection is appended beside the original. Describe the new row.
  const row = saved.at(-1)
  const id = row && identity(row.connectionId, row.connectorKey, repeat.saved.at(-1)?.connectionId)
  return {
    "connection id": !row ? "none" : !previous ? id :
      previous.connectionId === row.connectionId ? "the same" : "another one: " + id,
    scope: !row ? "none" : row.scope === "app" ? "the whole installation" : "the person",
    "saved connections": savedNames,
    "the service holds": heldNames.sort(),
  }
}

const scopes = {
  admin: "administrators", workspace: "everyone in the workspace", user: "the person",
  project: "the project", organization: "the organization", team: "the team",
}

export async function observe(connector: Connector, neededBy: string[] = []) {
  const { name, config } = connector
  const access = parseConnectorAccessConfig(config, { packageName: name })
  const sample = !Object.hasOwn(catalog, name)
  if (sample) catalog[name] = { kind: "connector", accessConfig: config }
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  vi.stubEnv("CINATRA_ENCRYPTION_KEY", encryptionKey)
  try {
    // Seed each world with the first form submission, discarding its effects log.
    // Repeat nonstandard ids to distinguish a stable choice from a generated id.
    async function attempt(person: ActorContext | null, role: "connect" | "disconnect",
                           owner?: ActorContext, refuse = false) {
      const page = person === admin || person === otherAdmin
      async function once(): Promise<Step> {
        const { run, service } = await world(connector)
        if (owner) await run(owner, "connect", { input: first.input })
        if (refuse) service.refuseNext()
        if (page) return run(person, role, {
          secret: role === "disconnect" ? undefined : refuse ? secrets[2] : owner ? secrets[1] : secrets[0],
        })
        return run(person, role, { input: role === "disconnect" ? disconnect.input : owner ? second.input : first.input })
      }
      const step = await once()
      const repeat = [...step.saved, ...step.held].some(row =>
        row.connectionId !== connectionIds[row.connectorKey ?? row.providerConfigKey.replace(/^provider for /, "")])
        ? await once() : step
      const result = step.changed ? "allowed" : "denied"
      const details = describe(step, repeat)
      const full = { "anything changed": step.changed ? "yes" : "no", ...step.report, ...details }
      const short = step.changed && owner && owner !== person && role === "connect"
        ? { result, ...details } : result
      return { input: step.input, changed: step.changed, full, short }
    }
    const first = await attempt(admin, "connect")
    const second = await attempt(admin, "connect", admin)
    const disconnect = await attempt(admin, "disconnect", admin)
    const otherDisconnect = await attempt(otherAdmin, "disconnect", admin)
    async function permissions(person: ActorContext | null) {
      const save = await attempt(person, "connect")
      const own = async (role: "connect" | "disconnect") => person && save.changed
        ? (await attempt(person, role, person)).short : "no connection of their own"
      return {
        "first save": save.short,
        ...(person && { "second save over their own connection": await own("connect") }),
        "save over an administrator's connection": (await attempt(person, "connect", admin)).short,
        "disconnect of an administrator's connection": (await attempt(person, "disconnect", admin)).short,
        ...(person && { "disconnect of their own connection": await own("disconnect") }),
      }
    }
    const result = {
      installed: "yes",
      access: scopes[access.scope] + (access.mode === "only" ? " only" : " by default"),
      "needed by": neededBy,
      administrator: {
        "first save": first.full,
        "second save": second.full,
        "second save by another administrator": (await attempt(otherAdmin, "connect", admin)).full,
        "save that the connection service refuses": (await attempt(admin, "connect", admin, true)).full,
        disconnect: disconnect.full,
        "disconnect by another administrator": isDeepStrictEqual(disconnect.full, otherDisconnect.full)
          ? "the same as by the first administrator" : otherDisconnect.full,
      },
      member: await permissions(member),
      "nobody signed in": await permissions(null),
    }
    checkSafe(JSON.stringify(result))
    return result
  } finally {
    invalidateExtensionUiForPackage(name)
    if (sample) delete catalog[name]
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  }
}

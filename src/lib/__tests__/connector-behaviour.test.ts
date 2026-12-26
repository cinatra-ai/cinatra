// @vitest-environment jsdom
// red-first-expect: no such file or directory, open 'scripts/audit/connector-behaviour.recorded.json'
// Each step starts fresh. A prior save means an attempt, even if it threw.
// Administrator | first save | second save by same or other admin | refused second save | disconnect by same or other admin
// Member        | first save | second save and disconnect after own first save | save and disconnect after admin save
// Nobody        | first save | save and disconnect after admin save
//
// Admin form records disabled before press, confirmation, each POST body/status/reply,
// all toast kinds and arguments from opening, and data-connected, disconnect disabled
// and key value right after and on reopening. Others record handler return or throw.
// All record notifications, tool calls, settings writes/deletes and final provider,
// saved and held rows in order. Mask sample keys, ISO times and sealed ciphertext/IV.
//
// Limits
// Only pressed connectors, key and actions in jsdom with host doubles. First matching action wins.
// Required-only may skip missing names outside its lock and cannot update.
// Setup saves are direct and omitted. Members and nobody replay the first request,
// just the key for disabled buttons, or undefined for an enabled button with no request.
// Readiness falls back to the first status probe succeeding, then false, like the page.
// Only the pressed action's POSTs are recorded. Headers and other requests are omitted.
// Reads, logs, usage, refreshes and repeated provider requests are omitted.
// Order is per list. Service calls leave only state. Provider setup is idempotent.
// Saved rows group by connector, default to one app row, and primary takes the first match.
// Refusal affects one import per refusal attempt. A retry can succeed.
// JSON loses unsupported values. Unknown sealed plaintext fails the test.
// A fresh value each run would change the file each time. None of the five has one.
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { requiredOnlyTree } from "../../../scripts/ci/required-only-root-suite.mjs"
import { expect, it, onTestFinished, vi } from "vitest"
import { type Connector, checkSafe, mask, observe } from "./support/connector-behaviour/harness"
import { isDegradedExtensionLoad } from "../extension-load-guard"
import { STATIC_EXTENSION_MANIFEST as manifest, GENERATED_EXTENSION_SERVER_ENTRIES as entries } from "../generated/extensions.server"
import { type Rows, absent, compare, explain } from "./support/connector-behaviour/comparison"
import { sealOpenAIConnectionSecrets } from "../connector-config-secret-fields"
import type { connectionService } from "./support/connector-behaviour/service"

const file = "scripts/audit/connector-behaviour.recorded.json"
type Recording = { note: string; pressed: Record<string, Connector["pressed"]>; connectors: Rows }

function checkNames(names: string[], rows: Rows) {
  expect(Object.keys(rows).sort()).toEqual([...names].sort())
}

it("matches the recorded behaviour of the named connectors", async () => {
  const recorded: Recording = JSON.parse(readFileSync(file, "utf8"))
  const names = Object.keys(recorded.pressed)
  const connectors: Rows = {}
  onTestFinished(() => {
    const compared = Object.keys(connectors)
    console.log(`Compared ${compared.length} of ${names.length} recorded connectors: ${compared.join(", ")}`)
  })
  let required: Set<string> | undefined
  if (requiredOnlyTree()) {
    const lock: { packages: { packageName: string }[] } =
      JSON.parse(readFileSync("cinatra-required-extensions.lock.json", "utf8"))
    required = new Set(lock.packages.map(p => p.packageName))
  }
  const update = !required && process.env.UPDATE_CONNECTOR_BEHAVIOUR === "1" && process.env.CI === undefined
  if (!update) checkNames(names, recorded.connectors)
  for (const name of names) {
    const descriptor = manifest[name]
    if (descriptor?.kind !== "connector" || !existsSync(join(descriptor.sourceDir, "package.json"))) continue
    const entry = await entries[name]?.load().catch(cause => { throw new Error(`Could not load ${name}`, { cause }) })
    if (!entry || isDegradedExtensionLoad(entry)) continue
    connectors[name] = await observe({
      name, schema: descriptor.configSchema, pressed: recorded.pressed[name], module: entry as Connector["module"],
    })
  }
  if (update) {
    checkNames(names, connectors)
    const text = JSON.stringify({ ...recorded, connectors }, null, 2) + "\n"
    checkSafe(text)
    writeFileSync(file, text)
  } else {
    const differences = compare(recorded.connectors, connectors, required)
    if (differences.length) throw new Error(explain(differences))
  }
}, 90_000)

const name = "@sample/ink-connector"
const host = "@cinatra-ai/host:"
type Changes = Partial<Record<
  "tabs" | "generic" | "noConfirm" | "offline" | "repeat" | "alternate" | "errorBanner" | "earlyWrite" |
  "personal" | "servers" | "swap" | "color" | "retainField" | "skipGuard" | "leaveCredential" | "refactor" | "swallow",
  boolean
>> & {
  detail?: unknown
  hiddenError?: string
  recipient?: string
  guard?: "first only" | "no disconnect" | "signed in only" | "notify only"
  other?: "replacement" | "refused" | "personal" | "cannot disconnect"
  secondId?: string
  text?: string
  tone?: "info"
  thrown?: string
  memberError?: string
  unlisted?: string
}

function sample(change: Changes = {}): Connector {
  const pressed = { "key field": "token", save: "storeInk", disconnect: "removeInk" }
  const probe = "checkInk"
  const [status, key, connect, disconnect, banner] = [
    { kind: "status-probe", label: "Status", actionId: probe },
    { kind: "secret", label: "Ink key", key: pressed["key field"] },
    { kind: "named-action", label: "Save", role: change.generic ? undefined : "connect", actionId: pressed.save },
    { kind: "named-action", label: "Disconnect", ...(change.noConfirm ? {} : change.generic ? { confirm: "Disconnect?" } : { role: "disconnect" }), actionId: pressed.disconnect },
    { kind: "banner", label: "Result", variants: [
      { name: "saved", tone: change.tone ?? "success", message: change.text ?? "Ink is ready." },
      { name: "cleared", tone: "success", message: "Ink was disconnected." },
      { name: "error", tone: "destructive", message: "Ink could not be saved." },
    ] },
  ]
  const schema = change.tabs ? {
    fields: [status, banner],
    tabs: [
      { id: "ink", label: "Ink", fields: [key] },
      { id: "actions", label: "Actions", fields: [connect] },
      { id: "clear", label: "Clear", fields: [disconnect] },
    ],
  } : { fields: [status, banner, key, connect, disconnect] }
  return {
    name, pressed, schema,
    module: {
      register({ ui, capabilities, authSession }) {
        const resolve = (id: string) => capabilities.resolveProviders(id)[0].impl
        const service = resolve("nango-system") as ReturnType<typeof connectionService>["impl"]
        const db = resolve(host + "connector-config") as {
          read(key: string, fallback: null): unknown
          write(key: string, value: unknown): void
          delete(key: string): void
        }
        const guard = resolve(host + "extension-action-guard") as {
          require(name: string, mode: string): Promise<void>
        }
        const notifications = resolve(host + "notifications") as { create(message: object): Promise<void> }
        const notify = () => notifications.create({
          title: "Ink", body: "Ready", ...(change.recipient && { recipient: change.recipient }),
        })
        const providerConfigKey = service.providerConfigKeys.ink
        const fixed = service.connectionIds.ink
        const settings = { color: change.color ?? "blue" }
        const write = () => db.write("ink", settings)
        ui.registerAction({ id: probe, async handler() {
          if (change.offline || !service.getPrimarySavedNangoConnection("ink")) throw new Error("No ink.")
        } })
        ui.registerAction({ id: change.swap ? pressed.disconnect : pressed.save, async handler(input) {
          const user = await authSession.getActor()
          if (change.memberError && user?.userId === "member") throw new Error(change.memberError)
          if (change.repeat && user?.userId === "another administrator") {
            if ((input as { repeat?: boolean }).repeat) return false
            await fetch("/api/extensions/sample-install/actions/storeInk", { method: "POST", body: '{"repeat":true}' })
          }
          const other = user?.userId === "another administrator" && change.other
          const existing = service.getPrimarySavedNangoConnection("ink")
          if (change.guard === "notify only" && user?.userId === "member") return notify().then(() => false)
          if (!change.skipGuard && !(change.guard === "first only" && existing) &&
              !(change.guard === "signed in only" && !user)) await guard.require(name, "manage")
          try {
            const call = change.unlisted
            if (call?.startsWith("https:")) await fetch(call)
            else if (call === "nango-system.preview") Reflect.get(service, "preview")
            else if (call) resolve(call)
          } catch (error) {
            if (!change.swallow) throw error
          }
          if (other === "refused") throw new Error("Saving is paused.")
          const connectionId = other === "personal" || other === "replacement"
            ? "another ink" : existing ? change.secondId ?? fixed : fixed
          const credentials = { apiKey: (input as { token: string }).token }
          if (change.refactor) db.read("ink", null)
          try {
            await service.ensureNangoConnectorIntegration("ink")
            if (change.refactor) await service.ensureNangoIntegration({ providerConfigKey })
            await service.importNangoConnection({ connectionId, providerConfigKey, credentials })
          } catch (error) {
            if (change.errorBanner && error instanceof Error) return { banner: "error", error: error.message }
            if (change.thrown) throw new Error(change.thrown)
            throw error
          }
          if (change.earlyWrite) db.write("ink", { draft: true })
          if (change.alternate) await service.ensureNangoIntegration({ providerConfigKey: "another" })
          await service.saveNangoConnectionRecord("ink", { connectionId, providerConfigKey, ...(change.personal && { displayName: "Ink" }) },
            other === "personal" ? { scope: "user", userId: user?.userId, multiple: true } :
            change.personal ? { scope: "user", userId: "reader" } : undefined)
          if (change.refactor) write()
          else db.write("ink", settings)
          if (change.servers) {
            const registry = resolve(host + "external-mcp-registry") as {
              upsertServer(server: { id: string }): void
              deleteServer(id: string): void
            }
            registry.upsertServer({ id: "ink" })
            registry.deleteServer("ink")
            registry.upsertServer({ id: "ink" })
          }
          await notify()
          if (change.hiddenError) return { banner: "saved", message: "Ink is ready.", error: change.hiddenError }
          return { banner: "saved", detail: change.detail }
        } })
        ui.registerAction({ id: change.swap ? pressed.save : pressed.disconnect, async handler() {
          if (change.guard !== "no disconnect") await guard.require(name, "manage")
          if (change.other === "cannot disconnect" && (await authSession.getActor())?.userId === "another administrator") {
            throw new Error("Only the first administrator can disconnect.")
          }
          if (!change.leaveCredential) await service.deleteNangoConnection(providerConfigKey, fixed)
          await service.clearNangoConnectionRecords("ink")
          if (!change.retainField) db.delete("ink")
          return { banner: "cleared" }
        } })
      },
    },
  }
}

const first = "administrator: first save: "
const form = first + "form: "
const reply = form + "requests: 1: answered: result: "
const service = first + "the service afterwards: "
const saved = service + "saved connections: 1: "
const held = "the service afterwards: held connections: 1"
const disconnect = "administrator: disconnect: "
const refused = "administrator: save that the connection service refuses: form: requests: 1: "
const other = "administrator: second save by another administrator: "
const ink = { connectionId: "connection for ink", providerConfigKey: "provider for ink" }
const upsert = { call: "upsertServer", arguments: [{ id: "ink" }] }
type Check = [line: string, before: unknown, after: unknown]
const cases: [Changes, Check[], Changes?][] = [
  [{ offline: true }, [
    [disconnect + "form: button disabled", false, true],
    [disconnect + "form: requests: 1", { sent: { token: "" }, status: 200, answered: { result: { banner: "cleared" } } }, absent],
    [form + "opened again: disconnect disabled", false, true],
  ]],
  [{ noConfirm: true }, [[disconnect + "form: confirmation opened", true, false]]],
  [{ repeat: true }, [[other + "form: requests: 2", absent, { sent: { repeat: true }, status: 200, answered: { result: false } }]]],
  [{ detail: "false" }, [[reply + "detail", false, "false"]], { detail: false }],
  [{ detail: {} }, [[reply + "detail", [], {}]], { detail: [] }],
  [{ hiddenError: "second" }, [[reply + "error", "first", "second"]], { hiddenError: "first" }],
  [{ errorBanner: true }, [[refused + "status", 500, 200]]],
  [{ thrown: "Try again." }, [[refused + "answered: error", "The connection service refused the key.", "Try again."]]],
  [{ tone: "info", text: "Saved." }, [
    [form + "toasts: 1: kind", "success", "info"], [form + "toasts: 1: arguments: 1", "Ink is ready.", "Saved."],
  ]],
  [{ generic: true }, [[form + "right after: data-connected", "", null]]],
  [{ generic: true, offline: true }, [[form + "opened again: data-connected", "", null]], { generic: true }],
  [{ swap: true }, [
    [reply + "banner", "saved", "cleared"],
    [form + "opened again: disconnect disabled", false, true],
  ]],
  [{ servers: true, recipient: "reader" }, [
    [first + "notifications: 1: recipient", absent, "reader"],
    [first + "tool servers: 1", absent, upsert],
    [first + "tool servers: 2", absent, { call: "deleteServer", arguments: ["ink"] }],
    [first + "tool servers: 3", absent, upsert],
  ]],
  [{ color: false }, [[first + "settings: 1: value: color", "blue", false]]],
  [{ earlyWrite: true }, [
    [first + "settings: 1: value: draft", absent, true],
    [first + "settings: 2", absent, { call: "write", row: "ink", value: { color: "blue" } }],
  ]],
  [{ retainField: true }, [[disconnect + "settings: 1", { call: "delete", row: "ink" }, absent]]],
  [{ alternate: true, personal: true }, [
    [service + "provider entries: 2", absent, "another"],
    [saved + "scope", "app", "user"], [saved + "userId", absent, "reader"], [saved + "displayName", absent, "Ink"],
  ]],
  [{ leaveCredential: true }, [[disconnect + held, absent, { ...ink, credentials: { apiKey: "<first key>" } }]]],
  [{ secondId: "replacement" }, [["administrator: second save: " + held + ": credentials: apiKey", "<second key>", "<first key>"]]],
  [{ other: "replacement" }, [[other + "the service afterwards: saved connections: 1: connectionId", ink.connectionId, "another ink"]]],
  [{ other: "personal" }, [[other + "the service afterwards: saved connections: 2", absent,
    { ...ink, connectionId: "another ink", connectorKey: "ink", connectedAt: "<time>", scope: "user", userId: "another administrator" }]]],
  [{ other: "refused" }, [[other + "form: requests: 1: status", 200, 500]]],
  [{ other: "cannot disconnect" }, [
    ["administrator: disconnect by another administrator: form: requests: 1: status", 200, 500],
    ["administrator: disconnect by another administrator: form: right after: disconnect disabled", true, false],
  ]],
  [{ memberError: "Wait" }, [["member: first save: handler: threw", "Access denied.", "Wait"]]],
  [{ guard: "notify only" }, [["member: first save: handler: returned", absent, false]]],
  [{ guard: "first only" }, [["member: save over an administrator's connection: handler: returned", absent, { banner: "saved" }]]],
  [{ guard: "signed in only" }, [["nobody signed in: first save: handler: returned", absent, { banner: "saved" }]]],
  [{ guard: "no disconnect", skipGuard: true }, [
    ...["member", "nobody signed in"].map((who): Check =>
      [who + ": disconnect of an administrator's connection: handler: returned", absent, { banner: "cleared" }]),
    ["member: second save over their own connection: handler: threw", "Access denied.", absent],
    ["member: disconnect of their own connection: handler: threw", "Access denied.", absent],
    ["member: second save over their own connection: " + held, absent, { ...ink, credentials: { apiKey: "<second key>" } }],
  ]],
]

it.each(cases)("records %j", async (change, checks, base?: Changes) => {
  const row = async (options?: Changes) => ({ [name]: await observe(sample(options)) })
  const differences = compare(await row(base), await row(change))
  for (const [line, before, after] of checks) {
    expect(differences).toContainEqual({ connector: name, line, before, after })
  }
})

it("records the submitted and displayed key independently", async () => {
  const { administrator } = await observe(sample())
  const step = (key: "first save" | "second save") => ({ [name]: administrator[key] })
  const differences = compare(step("first save"), step("second save"))
  for (const line of ["form: requests: 1: sent: token", "form: right after: key field"]) {
    expect(differences).toContainEqual({ connector: name, line, before: "<first key>", after: "<second key>" })
  }
  const state = administrator["second save"].form
  expect(compare({ [name]: state["right after"] }, { [name]: state["opened again"] })).toContainEqual({
    connector: name, line: "key field", before: "<second key>", after: "",
  })
})

it("opens separate tabs for the key, save and disconnect", async () => {
  expect(await observe(sample({ generic: true, tabs: true }))).toEqual(await observe(sample({ generic: true })))
})

it("presses the named actions despite duplicate labels and sends both secret fields", async () => {
  const connector = sample({ generic: true })
  const { fields } = connector.schema as { fields: unknown[] }
  fields.unshift(
    { kind: "named-action", label: "Preview", actionId: "preview" },
    { kind: "named-action", label: "Save", actionId: "otherSave" },
    { kind: "named-action", label: "Disconnect", actionId: "otherDisconnect" },
    { kind: "secret", label: "Other key", key: "other" },
  )
  const row = await observe(connector)
  expect(row.administrator["first save"]).toMatchObject({ form: {
    requests: [{ sent: { token: "<first key>", other: "" }, answered: { result: { banner: "saved" } } }],
  } })
  expect(row.administrator.disconnect).toMatchObject({ form: { requests: [{ answered: { result: { banner: "cleared" } } }] } })
})

it.each([["actionId", "storeInk", "action"], ["key", "token", "field"]])(
  "reports a missing %s %s", async (property, id, label) => {
    const connector = sample()
    const schema = connector.schema as { fields: Record<string, unknown>[] }
    schema.fields = schema.fields.filter(f => f[property] !== id)
    await expect(observe(connector)).rejects.toThrow(`${name}: the form has no ${label} ${id}.`)
  })

it("keeps absent distinct from null and the string absent", () => {
  const changes = compare({ [name]: { a: null } }, { [name]: { b: "absent" } })
  expect(changes).toEqual([
    { connector: name, line: "a", before: null, after: absent },
    { connector: name, line: "b", before: absent, after: "absent" },
  ])
  expect(explain(changes)).toContain('before: absent\n  after: "absent"')
})

it("masks only the sample keys, times and sealed fields", () => {
  vi.stubEnv("CINATRA_ENCRYPTION_KEY", "a3".repeat(32))
  try {
    for (const key of ["first", "second", "third"]) {
      const apiKey = "sample-private-" + key
      expect(mask([false, 0, null, apiKey + " at 2026-01-02T03:04:05.000Z!", sealOpenAIConnectionSecrets({ apiKey })]))
        .toEqual([false, 0, null, `<${key} key> at <time>!`, { apiKey: { __enc: 1, ciphertext: `<sealed ${key} key>`, iv: "<iv>" } }])
    }
    expect(mask({ __enc: 1, ciphertext: "bad", iv: "bad" }))
      .toEqual({ __enc: 1, ciphertext: "<sealed, cannot be opened>", iv: "<iv>" })
  } finally {
    vi.unstubAllEnvs()
  }
})

it("rejects a name present only in pressed or only in the rows", () => {
  expect(() => checkNames([name], {})).toThrow()
  expect(() => checkNames([], { [name]: {} })).toThrow()
})

it("reports a missing connector unless absent from the required-only tree and lock", () => {
  const recorded = { [name]: {} }
  const missing = [{ connector: name, line: "installed", before: "yes", after: "no" }]
  expect(compare(recorded, {})).toEqual(missing)
  expect(compare(recorded, {}, new Set([name]))).toEqual(missing)
  expect(compare(recorded, {}, new Set())).toEqual([])
})

it("ignores repeated provider setup, an extra read, and a helper", async () => {
  expect(await observe(sample({ refactor: true }))).toEqual(await observe(sample()))
})

it.each(["https://ink.invalid/check", host + "printing", "nango-system.preview"])(
  "reports %s even if caught", async unlisted => {
    for (const swallow of [false, true]) {
      await expect(observe(sample({ unlisted, swallow }))).rejects.toThrow(name + " has no test answer for " + unlisted)
    }
  })

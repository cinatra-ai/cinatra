// @vitest-environment jsdom
// red-first-expect: no such file or directory, open 'scripts/audit/connector-behaviour.recorded.json'
// Each attempt starts in a fresh installation.
// Administrator — first save, second save by the same or another administrator,
// save over a connection with service refusal, disconnect by the same or another administrator.
// Member — first save, second save and disconnect on their own connection if
// allowed, save and disconnect on an administrator's connection.
// Nobody signed in — first save, save and disconnect on an administrator's connection.
//
// Administrator steps use the form and POST. Record whether anything changed,
// HTTP outcome and reply (no answer for a disabled button), toast text and kind,
// connection state and key field immediately and on reopening, settings
// field names written or removed, notifications, tool servers added or removed
// by id only, connection id, scope, saved connections and credentials by key label.
// Members and signed-out callers replay form input directly against the action,
// bypassing page and route. Record permission by observable effects, plus the
// connection details for allowed saves over another person's connection.
//
// Limits
// For repeated action ids we press the first matching named action.
// Without a registered readiness probe we use the first status probe.
// We replay only the first payload. Request fields and headers are not recorded.
// For disabled buttons we replay just the key field.
// Form state covers the disconnect button and key presence, not other controls.
// A reply text counts as shown if any toast from the press contains it.
// Toast options beyond text and kind are ignored.
// For members and nobody we record effects only, without the answer.
// We compare service state after the attempt and skip individual calls.
// Saved rows show id, scope, person for user scope and provider entry.
// We omit the saved name, email, timestamp and metadata.
// Of credential fields we identify only the sample key. Other keys read as unrecognized.
// Held rows are sorted for display. The primary lookup takes the first matching saved row.
// Generated ids are classified by repeating the attempt and comparing rows by position.
// The service refuses one import. A retry in the same attempt is accepted.
// "connection id" and "scope" describe the newest saved connection. "saved connections" lists all.
// Across connector keys, saved rows are grouped by key and the last group supplies the summary.
// Tool server changes show ids only. Settings show top-level field names only.
// Notifications use "none" for missing kind or link.
// Order is recorded within each kind of write, not between kinds.
// Reads, logs, page refreshes and other form requests are omitted.
// Connectors that the file does not name are not compared. The required-only
// job may omit absent connectors outside the required lock and cannot write.
// Only the named key and two actions are exercised. Other fields and actions
// are left as the page shows them. Usage that a connector reports is not recorded.
// No service refusal on first save or disconnect, empty keys, other administrator
// roles or other organizations. These connections are organization-wide.
// Provider entries at the service are not recorded. jsdom replaces the browser.
// Sign-in, actor, install, permission and database reads, host registration,
// storage, notifications, provider HTTP and the connection service use doubles.
// We observe toast calls and skip the surrounding page, router refresh, real
// transport and simultaneous saves.
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { requiredOnlyTree } from "../../../scripts/ci/required-only-root-suite.mjs"
import { expect, it, onTestFinished } from "vitest"
import { type Connector, checkSafe, observe } from "./support/connector-behaviour/harness"
import { isDegradedExtensionLoad } from "../extension-load-guard"
import { STATIC_EXTENSION_MANIFEST as manifest, GENERATED_EXTENSION_SERVER_ENTRIES as entries } from "../generated/extensions.server"
import { type Rows, compare, explain } from "./support/connector-behaviour/comparison"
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
type Changes = {
  tabs?: boolean
  generic?: boolean
  kind?: string
  errorBanner?: boolean
  hiddenError?: string
  recipient?: string
  earlyWrite?: boolean
  guard?: "first only" | "no disconnect" | "signed in only" | "notify only"
  other?: "replacement" | "refused" | "personal" | "cannot disconnect"
  secondId?: string
  personal?: boolean
  text?: string
  tone?: "info"
  servers?: boolean
  swap?: boolean
  thrown?: string
  extraField?: boolean
  retainField?: boolean
  skipGuard?: boolean
  leaveCredential?: boolean
  refactor?: boolean
  unlisted?: string
  swallow?: boolean
}

function sample(change: Changes = {}): Connector {
  const pressed = { "key field": "token", save: "storeInk", disconnect: "removeInk" }
  const probe = "checkInk"
  const [status, key, connect, disconnect, banner] = [
    { kind: "status-probe", label: "Status", actionId: probe },
    { kind: "secret", label: "Ink key", key: pressed["key field"] },
    { kind: "named-action", label: "Save", role: change.generic ? undefined : "connect", actionId: pressed.save },
    { kind: "named-action", label: "Disconnect", ...(change.generic ? { confirm: "Disconnect?" } : { role: "disconnect" }), actionId: pressed.disconnect },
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
          title: "Ink", body: "Ready", kind: change.kind, ...(change.recipient && { recipient: change.recipient }),
        })
        const providerConfigKey = service.providerConfigKeys.ink
        const fixed = service.connectionIds.ink
        const settings = { color: "blue", unused: undefined, ...(change.extraField && { size: "small" }) }
        const write = () => db.write("ink", settings)
        ui.registerAction({ id: probe, async handler() {
          if (!service.getPrimarySavedNangoConnection("ink")) throw new Error("No ink.")
        } })
        ui.registerAction({ id: change.swap ? pressed.disconnect : pressed.save, async handler(input) {
          const user = await authSession.getActor()
          const other = user?.userId === "another administrator" && change.other
          const existing = service.getPrimarySavedNangoConnection("ink")
          if (change.guard === "notify only" && user?.userId === "member") return notify()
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
          if (change.refactor) write()
          await service.saveNangoConnectionRecord("ink", { connectionId, providerConfigKey },
            other === "personal" ? { scope: "user", userId: user?.userId, multiple: true } :
            change.personal ? { scope: "user", userId: "reader" } : undefined)
          if (!change.refactor) db.write("ink", settings)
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
          return { banner: "saved" }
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

const notice = { title: "Ink", body: "Ready", kind: "none", link: "none" }
const cases: [Changes, string, unknown, unknown][] = [
  [{ servers: true }, "administrator: first save: tool servers changed", [], ["added ink", "removed ink", "added ink"]],
  [{ recipient: "reader" }, "administrator: first save: notifications", [notice], [{ ...notice, recipient: "reader" }]],
  [{ kind: "warning" }, "administrator: first save: notifications", [notice], [{ ...notice, kind: "warning" }]],
  [{ guard: "first only" }, "member: save over an administrator's connection", "denied", {
    result: "allowed", "connection id": "the same", scope: "the whole installation",
    "saved connections": ["ink: the fixed one"], "the service holds": ["ink: the fixed one, second key"],
  }],
  [{ guard: "no disconnect" }, "member: disconnect of an administrator's connection", "denied", "allowed"],
  [{ guard: "signed in only" }, "nobody signed in: first save", "denied", "allowed"],
  [{ guard: "no disconnect" }, "nobody signed in: disconnect of an administrator's connection", "denied", "allowed"],
  [{ guard: "notify only" }, "member: first save", "denied", "allowed"],
  [{ other: "replacement" }, "administrator: second save by another administrator: connection id",
    "the same", "another one: its own fixed one: another ink"],
  [{ other: "refused" }, "administrator: second save by another administrator: anything changed", "yes", "no"],
  [{ other: "personal" }, "administrator: second save by another administrator: saved connections",
    ["ink: the fixed one"], ["ink: the fixed one", "ink: its own fixed one: another ink for another administrator"]],
  [{ secondId: "replacement" }, "administrator: second save: connection id", "the same", "another one: its own fixed one: replacement"],
  [{ personal: true }, "administrator: first save: scope", "the whole installation", "the person"],
  [{ tone: "info" }, "administrator: first save: kind of message", "success", "info"],
  [{ text: "Ink was saved." }, "administrator: first save: message shown", "Ink is ready.", "Ink was saved."],
  [{ thrown: "Try again." }, "administrator: save that the connection service refuses: answer",
    ["status 500", "error: The connection service refused the key., not shown"], ["status 500", "error: Try again., not shown"]],
  [{ earlyWrite: true }, "administrator: first save: settings written", ["ink: color"], ["ink: draft", "ink: color"]],
  [{ earlyWrite: true }, "administrator: second save: settings removed", [], ["ink: color", "ink: draft"]],
  [{ extraField: true }, "administrator: first save: settings written", ["ink: color"], ["ink: color, size"]],
  [{ retainField: true }, "administrator: disconnect: settings removed", ["ink: color"], []],
  [{ leaveCredential: true }, "administrator: disconnect: the service holds", [],
    ["ink: the fixed one, first key"]],
]

it("opens separate tabs for the key, save and disconnect", async () => {
  expect(await observe(sample({ generic: true, tabs: true }))).toEqual(await observe(sample({ generic: true })))
})

it("ignores added buttons with duplicate labels and a second secret field", async () => {
  const connector = sample({ generic: true })
  const { fields } = connector.schema as { fields: unknown[] }
  fields.unshift(
    { kind: "named-action", label: "Preview", actionId: "preview" },
    { kind: "named-action", label: "Save", actionId: "otherSave" },
    { kind: "named-action", label: "Disconnect", actionId: "otherDisconnect" },
    { kind: "secret", label: "Other key", key: "other" },
  )
  expect(await observe(connector)).toEqual(await observe(sample({ generic: true })))
})

it.each([["actionId", "storeInk", "action"], ["key", "token", "field"]])(
  "reports a missing %s %s", async (property, id, label) => {
    const connector = sample()
    const schema = connector.schema as { fields: Record<string, unknown>[] }
    schema.fields = schema.fields.filter(f => f[property] !== id)
    await expect(observe(connector)).rejects.toThrow(`${name}: the form has no ${label} ${id}.`)
  })

it("reports a changed hidden error alongside the same visible message", async () => {
  const row = async (hiddenError: string) => ({ [name]: await observe(sample({ hiddenError })) })
  const answer = (error: string) => [
    "status 200", "result: banner: saved", "result: message: Ink is ready., shown", "result: error: " + error + ", not shown",
  ]
  expect(compare(await row("first"), await row("second"))).toContainEqual({
    connector: name, line: "administrator: first save: answer", before: answer("first"), after: answer("second"),
  })
})

it("distinguishes refusal from a successful HTTP answer with the same error", async () => {
  const refused = await observe(sample())
  const answered = await observe(sample({ errorBanner: true }))
  const step = "save that the connection service refuses"
  const expected = {
    "message shown": "Ink could not be saved.", "kind of message": "error",
  }
  expect(refused.administrator[step]).toMatchObject(expected)
  expect(answered.administrator[step]).toMatchObject(expected)
  const line = "administrator: " + step + ": "
  const reason = "error: The connection service refused the key., not shown"
  expect(compare({ [name]: refused }, { [name]: answered })).toEqual([
    { connector: name, line: line + "answered as", before: "refused", after: "done" },
    { connector: name, line: line + "answer", before: ["status 500", reason],
      after: ["status 200", "result: banner: error", "result: " + reason] },
  ])
})

it("reads the live form and a fresh form independently", async () => {
  const row = await observe(sample({ swap: true }))
  expect(row.administrator["first save"]).toMatchObject({
    "the form then shows": ["connected", "the key field still holds the key"],
    "opened again, the form shows": ["not connected", "the key field is empty"],
  })
})

it("tries both actions independently on a member's own connection only after an allowed first save", async () => {
  const denied = await observe(sample())
  const allowed = await observe(sample({ skipGuard: true, guard: "no disconnect" }))
  for (const line of ["second save over their own connection", "disconnect of their own connection"]) {
    expect(denied.member).toHaveProperty([line], "no connection of their own")
    expect(allowed.member).toHaveProperty([line], "allowed")
  }
})

it("expands a different disconnect by the second administrator", async () => {
  const ordinary = await observe(sample())
  const changed = await observe(sample({ other: "cannot disconnect" }))
  const line = "disconnect by another administrator"
  expect(ordinary.administrator[line]).toBe("the same as by the first administrator")
  expect(changed.administrator[line]).toMatchObject({
    "answered as": "refused", "connection id": "the same", "the service holds": ["ink: the fixed one, first key"],
  })
})

it.each(cases)("reports %j on %s", async (change, line, before, after) => {
  const differences = compare({ [name]: await observe(sample()) }, { [name]: await observe(sample(change)) })
  expect(differences).toContainEqual({ connector: name, line, before, after })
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

it("ignores repeated provider setup, an extra read, a helper and the order of independent writes", async () => {
  expect(await observe(sample({ refactor: true }))).toEqual(await observe(sample()))
})

it.each(["https://ink.invalid/check", host + "printing", "nango-system.preview"])(
  "reports %s even if caught", async unlisted => {
    for (const swallow of [false, true]) {
      await expect(observe(sample({ unlisted, swallow }))).rejects.toThrow(name + " has no test answer for " + unlisted)
    }
  })

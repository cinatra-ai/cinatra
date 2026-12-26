// @vitest-environment jsdom
// Closed table, each attempt in a fresh installation:
// Administrator — first save, second save by the same or another administrator,
// service refusal on save, disconnect by the same or another administrator.
// Member — first save, save and disconnect over the administrator's connection
// and over their own if the first save was allowed.
// Nobody signed in — first save, save and disconnect over the administrator's.
// Administrator steps use the form and POST. Record the HTTP answer, toast text
// and kind, hidden reason, connection and key field immediately and on reopening,
// settings fields written/removed, notifications, tool server changes, usage,
// connection id, scope, saved connections and credentials held by key label.
// A disabled button has no answer. Allowed means observable effects. Direct
// attempts record permission alone except allowed overwrites of another person's
// connection, which include the same connection details.
//
// Limits: members and signed-out callers replay real form input directly against
// the connector action, bypassing page and route. A service refusal is tried only
// by an administrator saving over a connection; not on a first save or a disconnect.
// Saving an empty key, other administrator roles and other organizations are not
// tried, and provider entries at the service are not recorded. These pins have
// organization-wide connections only, no personal ones. jsdom replaces the browser.
// Sign-in, actor, install, permission
// and database reads, host registration, storage, notifications, provider HTTP
// and the connection service use doubles. We observe toast calls, skip the
// surrounding page, router refresh, real transport and simultaneous saves.
// Settings record field names only. Unregistered probes use the setup card's
// action. Only the required-only job may omit dev pins.
import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { requiredOnlyTree } from "../../../scripts/ci/required-only-root-suite.mjs"
import { expect, it, onTestFinished } from "vitest"
import { getConnectorDescriptorByPackageId, packageIdForSlug } from "@cinatra-ai/connectors-catalog/descriptors.mjs"
import { compareFloorWithBase } from "../../../scripts/audit/lib/floor-base-guard.mjs"
import { type Connector, checkSafe, observe } from "./support/connector-behaviour/harness"
import { isDegradedExtensionLoad } from "../extension-load-guard"
import { STATIC_EXTENSION_MANIFEST as manifest, GENERATED_EXTENSION_SERVER_ENTRIES as entries } from "../generated/extensions.server"
import { type Observations, type Recording, addedExceptions, compare, explain } from "./support/connector-behaviour/comparison"
import type { connectionService } from "./support/connector-behaviour/service"

const file = "scripts/audit/connector-behaviour.recorded.json"
const read = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"))
function pins(lock: string) {
  const { packages } = read(`cinatra-${lock}-extensions.lock.json`) as { packages: { packageName: string }[] }
  return packages.map(p => p.packageName)
}

function exceptionsAtBase(head: Recording, env: Record<string, string | undefined> = process.env) {
  const repoRoot = process.cwd()
  const result = compareFloorWithBase({
    gate: "connector-behaviour", envVar: "CONNECTOR_BEHAVIOUR_BASE", repoRoot, env,
    floorPath: file, headFloor: Object.keys(head.notCoveredYet),
    parse: (text: string) => Object.keys((JSON.parse(text) as Recording).notCoveredYet),
    grown: addedExceptions,
  })
  if (result.status === "unreadable") {
    if (result.ref && result.lines.some(line => line.includes("is not on the base"))) {
      const paths = execFileSync("git", [
        "ls-tree", "--name-only", result.ref, "--", file, "src/lib/__tests__/connector-behaviour.test.ts",
      ], { cwd: repoRoot, encoding: "utf8" })
      if (!paths) return []
    }
    throw new Error(result.lines.join("\n"))
  }
  return result.growth ?? []
}

it("matches the recorded behaviour of the pinned connectors", async () => {
  const requiredOnly = requiredOnlyTree()
  const recorded = read(file) as Recording
  const connectors: Observations["connectors"] = {}
  let expected = recorded.connectors
  onTestFinished(() => {
    const compared = Object.keys(connectors)
    console.log(`Compared ${compared.length} of ${Object.keys(expected).length} recorded connectors: ${compared.join(", ")}`)
  })
  expect(() => checkSafe(JSON.stringify(recorded))).not.toThrow()
  const required = pins("required")
  const dev = pins("dev").filter(name => !required.includes(name))
  const all = [...required, ...dev].sort()
  const connectorNames = all.filter(name => manifest[name]?.kind === "connector")
  const modules = new Map<string, unknown>()
  for (const name of connectorNames) {
    // A generated row can outlive its checkout, including for a UI-only connector.
    if (!existsSync(join(manifest[name].sourceDir, "package.json"))) continue
    try {
      const entry = manifest[name].serverEntry ? await entries[name].load() : null
      if (!isDegradedExtensionLoad(entry)) modules.set(name, entry)
    } catch (cause) {
      throw new Error(`Could not load ${name}`, { cause })
    }
  }
  const installed = [...modules.keys()]
  const observed: Observations = {
    pins: all, devOnly: dev, installed, connectorNames, connectors, newExceptions: exceptionsAtBase(recorded),
  }
  const update = !requiredOnly && process.env.UPDATE_CONNECTOR_BEHAVIOUR === "1" && process.env.CI === undefined
  for (const [name, entry] of modules) {
    if (Object.hasOwn(recorded.notCoveredYet, name) || (!update && !recorded.connectors[name])) continue
    const neededBy = installed.filter(other => {
      const consumes = getConnectorDescriptorByPackageId(other)?.consumesConnectionFrom
      return (consumes && packageIdForSlug(consumes) === name) ||
        manifest[other].dependencies.some(d => d.packageName === name)
    })
    const { configSchema, accessConfig } = manifest[name]
    observed.connectors[name] = await observe({
      name, schema: configSchema, config: accessConfig,
      module: entry as Connector["module"],
    }, neededBy)
  }
  // Keep missing rows visible even on an update. Never turn absence into approval.
  const next = update ? {
    ...recorded,
    connectors: Object.fromEntries(Object.entries({ ...recorded.connectors, ...observed.connectors })
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)),
  } : recorded
  expected = next.connectors
  const differences = compare(next, observed, requiredOnly)
  if (differences.length) throw new Error(explain(differences))
  if (update) {
    const text = JSON.stringify(next, null, 2) + "\n"
    checkSafe(text)
    writeFileSync(file, text)
  }
}, 90_000)

const name = "@sample/ink-connector"
const host = "@cinatra-ai/host:"
type Changes = {
  tabs?: "together" | "actions" | "field" | "apart"
  generic?: boolean
  kind?: string
  href?: string
  errorBanner?: boolean
  guard?: "first only" | "no disconnect" | "signed in only" | "notify only"
  other?: "replacement" | "refused" | "personal" | "cannot disconnect"
  secondId?: string
  personal?: boolean
  refuseSecond?: boolean
  text?: string
  tone?: "info" | "warning"
  message?: string
  swap?: boolean
  thrown?: string
  extraField?: boolean
  retainField?: boolean
  skipGuard?: boolean
  skipProviderEntry?: boolean
  workspace?: boolean
  leaveCredential?: boolean
  refactor?: boolean
  unlisted?: string
  swallow?: boolean
}

function sample(change: Changes = {}): Connector {
  const save = "storeInk", clear = "removeInk", probe = "checkInk"
  const [status, key, connect, disconnect, banner] = [
    { kind: "status-probe", label: "Status", actionId: probe },
    { kind: "secret", label: "Ink key", key: "token" },
    { kind: "named-action", label: "Save", role: change.generic ? undefined : "connect", actionId: change.swap ? clear : save },
    { kind: "named-action", label: "Disconnect", ...(change.generic ? { confirm: "Disconnect?" } : { role: "disconnect" }), actionId: change.swap ? save : clear },
    { kind: "banner", label: "Result", variants: [
      { name: "saved", tone: change.tone ?? "success", message: change.text ?? "Ink is ready." },
      { name: "cleared", tone: "success", message: "Ink was disconnected." },
      { name: "error", tone: "destructive", message: "Ink could not be saved." },
    ] },
  ]
  const fields: unknown[] = [status, banner]
  const tabs: { id: string; label: string; fields: unknown[] }[] = []
  if (!change.tabs || change.tabs === "actions") fields.push(key)
  else if (change.tabs !== "together") tabs.push({ id: "ink", label: "Ink", fields: [key] })
  if (!change.tabs || change.tabs === "field") fields.push(connect, disconnect)
  else tabs.push({ id: "actions", label: "Actions", fields: change.tabs === "together"
    ? [key, connect, disconnect] : [connect, disconnect] })
  if (change.tabs && !change.generic) tabs.push({ id: "extra", label: "Extra", fields: [
    { kind: "named-action", label: "Preview", actionId: "preview" },
  ] })
  return {
    name,
    config: { formatVersion: 1, access: { scope: change.workspace ? { default: "workspace" } : { only: "admin" } } },
    schema: { fields, tabs },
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
        const notify = () => notifications.create({ title: "Ink", body: "Ready", kind: change.kind, href: change.href })
        const providerConfigKey = service.providerConfigKeys.ink
        const fixed = service.connectionIds.ink
        const settings = { color: "blue", unused: undefined, ...(change.extraField && { size: "small" }) }
        const write = () => db.write("ink", settings)
        ui.registerAction({ id: probe, async handler() {
          if (!service.getPrimarySavedNangoConnection("ink")) throw new Error("No ink.")
        } })
        ui.registerAction({ id: save, async handler(input) {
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
          if (existing && (change.refuseSecond || other === "refused")) throw new Error("Saving is paused.")
          const connectionId = other === "personal" || other === "replacement"
            ? "another ink" : existing ? change.secondId ?? fixed : fixed
          const credentials = { apiKey: (input as { token: string }).token }
          if (change.refactor) db.read("ink", null)
          try {
            if (!change.skipProviderEntry) await service.ensureNangoConnectorIntegration("ink")
            if (change.refactor) await service.ensureNangoIntegration({ providerConfigKey })
            await service.importNangoConnection({ connectionId, providerConfigKey, credentials })
          } catch (error) {
            if (change.errorBanner && error instanceof Error) return { banner: "error", error: error.message }
            if (change.thrown) throw new Error(change.thrown)
            throw error
          }
          if (change.refactor) write()
          await service.saveNangoConnectionRecord("ink", { connectionId, providerConfigKey },
            other === "personal" ? { scope: "user", userId: user?.userId, multiple: true } :
            change.personal ? { scope: "user", userId: "reader" } : undefined)
          if (!change.refactor) db.write("ink", settings)
          await notify()
          return { banner: "saved", message: change.message }
        } })
        ui.registerAction({ id: clear, async handler() {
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

function fixture(row: Record<string, unknown>) {
  const recorded: Recording = { note: "", connectors: { [name]: row }, notCoveredYet: {} }
  const observed: Observations = {
    pins: [name], devOnly: [], installed: [name], connectorNames: [name], connectors: { [name]: row },
  }
  return { recorded, observed }
}

const notice = { title: "Ink", body: "Ready", kind: "none", link: "none" }
const cases: [Changes, string, unknown, unknown][] = [
  [{ kind: "warning" }, "administrator: first save: notifications", [notice], [{ ...notice, kind: "warning" }]],
  [{ href: "/ink" }, "administrator: first save: notifications", [notice], [{ ...notice, link: "/ink" }]],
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
  [{ other: "refused" }, "administrator: second save by another administrator: answered as", "done", "refused"],
  [{ other: "personal" }, "administrator: second save by another administrator: saved connections",
    ["ink: the fixed one"], ["ink: the fixed one", "ink: its own fixed one: another ink for another administrator"]],
  [{ skipProviderEntry: true }, "administrator: first save: answered as", "done", "refused"],
  [{ secondId: "replacement" }, "administrator: second save: connection id", "the same", "another one: its own fixed one: replacement"],
  [{ personal: true }, "administrator: first save: scope", "the whole installation", "the person"],
  [{ refuseSecond: true }, "administrator: second save: answered as", "done", "refused"],
  [{ swap: true }, "administrator: first save: message shown", "Ink is ready.", "Ink was disconnected."],
  [{ tone: "info" }, "administrator: first save: kind of message", "success", "info"],
  [{ text: "Ink was saved." }, "administrator: first save: message shown", "Ink is ready.", "Ink was saved."],
  [{ thrown: "Try again." }, "administrator: save that the connection service refuses: reason not shown",
    "The connection service refused the key.", "Try again."],
  [{ extraField: true }, "administrator: first save: settings written", ["ink: color"], ["ink: color, size"]],
  [{ retainField: true }, "administrator: disconnect: settings removed", ["ink: color"], []],
  [{ skipGuard: true }, "member: first save", "denied", "allowed"],
  [{ workspace: true }, "access", "administrators only", "everyone in the workspace by default"],
  [{ leaveCredential: true }, "administrator: disconnect: the service holds", [],
    ["ink: the fixed one, first key"]],
]

it.each(["together", "actions", "field", "apart"] as const)("follows the key and actions across tabs (%s)", async tabs => {
  expect(await observe(sample({ tabs }))).toEqual(await observe(sample()))
})

it("finds untagged actions across groups and rejects ambiguity by name", async () => {
  const split = sample({ generic: true, tabs: "apart" })
  const { tabs } = split.schema as { tabs: { fields: unknown[] }[] }
  tabs[0].fields.push(tabs[1].fields.pop())
  expect(await observe(split)).toEqual(await observe(sample({ generic: true })))
  tabs[0].fields.push({ kind: "named-action", label: "Preview", actionId: "preview" })
  await expect(observe(split)).rejects.toThrow(name + " needs exactly one setup action for connect")
})

it("distinguishes refusal from a successful HTTP answer with the same error in either direction", async () => {
  const refused = await observe(sample())
  const answered = await observe(sample({ errorBanner: true }))
  const step = "save that the connection service refuses"
  const expected = {
    "message shown": "Ink could not be saved.", "kind of message": "error",
    "reason not shown": "The connection service refused the key.",
  }
  expect(refused.administrator[step]).toMatchObject(expected)
  expect(answered.administrator[step]).toMatchObject(expected)
  const difference = { connector: name, line: "administrator: " + step + ": answered as" }
  expect(compare(fixture(refused).recorded, fixture(answered).observed)).toEqual([
    { ...difference, before: "refused", after: "done" },
  ])
  expect(compare(fixture(answered).recorded, fixture(refused).observed)).toEqual([
    { ...difference, before: "done", after: "refused" },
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

it("records the warning the action supplied", async () => {
  const row = await observe(sample({ tone: "warning", message: "Ink is low." }))
  expect(row.administrator).toMatchObject({ "first save": {
    "answered as": "done", "message shown": "Ink is low.", "kind of message": "warning",
  } })
  expect(row.administrator).not.toHaveProperty(["first save", "reason not shown"])
})

it("fails closed when the merge group's event names an unavailable base", () => {
  const dir = mkdtempSync(join(tmpdir(), "connector-base-"))
  try {
    const event = join(dir, "event.json")
    const sha = "a".repeat(40)
    writeFileSync(event, JSON.stringify({ merge_group: { base_sha: sha } }))
    const env = { GITHUB_EVENT_NAME: "merge_group", GITHUB_EVENT_PATH: event, FLOOR_BASE_FETCH: "0" }
    expect(() => exceptionsAtBase(fixture({}).recorded, env)).toThrow(sha)
  } finally {
    rmSync(dir, { recursive: true })
  }
})

it("explains a difference and the approval it needs", () => {
  const text = explain([{ connector: name, line: "member: first save", before: "denied", after: "allowed" }])
  expect(text).toContain(`${name} — member: first save\n  before: "denied"\n  after: "allowed"`)
  expect(text).toContain(`A change of ${file} is a change of behaviour and needs a maintainer's approval.`)
})

it.each(cases)("reports %j on %s", async (change, line, before, after) => {
  const { recorded, observed } = fixture(await observe(sample()))
  observed.connectors[name] = await observe(sample(change))
  expect(compare(recorded, observed)).toContainEqual({ connector: name, line, before, after })
})

it("reports a missing connector", async () => {
  const { recorded, observed } = fixture(await observe(sample()))
  observed.installed = []
  observed.connectorNames = []
  observed.connectors = {}
  expect(compare(recorded, observed)).toEqual([
    { connector: name, line: "installed", before: "yes", after: "no" },
  ])
})

it("ignores repeated provider setup, an extra read, a helper and the order of independent writes", async () => {
  const { recorded, observed } = fixture(await observe(sample()))
  observed.connectors[name] = await observe(sample({ refactor: true }))
  expect(compare(recorded, observed)).toEqual([])
})

it.each(["https://ink.invalid/check", host + "printing", "nango-system.preview"])(
  "reports %s even if caught", async unlisted => {
    for (const swallow of [false, true]) {
      await expect(observe(sample({ unlisted, swallow }))).rejects.toThrow(name + " has no test answer for " + unlisted)
    }
  })

it("allows exceptions to disappear and reports new ones", () => {
  const { recorded, observed } = fixture({})
  recorded.connectors = {}
  recorded.notCoveredYet[name] = "Needs a printer."
  observed.newExceptions = addedExceptions([], Object.keys(recorded.notCoveredYet))
  expect(compare(recorded, observed)).toEqual([
    { connector: name, line: "exception", before: "none", after: "new exception" },
  ])
  observed.newExceptions = addedExceptions([name], [])
  recorded.notCoveredYet = {}
  recorded.connectors = observed.connectors
  expect(compare(recorded, observed)).toEqual([])
})

it("allows missing development connectors only with the required-only signal", () => {
  const consumer = "@sample/paper-connector"
  const other = "@sample/paint-connector"
  const { recorded, observed } = fixture({ "needed by": [consumer] })
  recorded.connectors[consumer] = { installed: "yes" }
  recorded.notCoveredYet[other] = "Needs paint."
  observed.pins.push(consumer, other)
  observed.devOnly = [consumer, other]
  observed.connectors[name] = { "needed by": [] }
  expect(compare(recorded, observed, false)).toEqual([
    { connector: name, line: "needed by", before: [consumer], after: [] },
    { connector: other, line: "installed", before: "yes", after: "no" },
    { connector: consumer, line: "installed", before: "yes", after: "no" },
  ])
  expect(compare(recorded, observed, true)).toEqual([])
  expect(compare(recorded, { ...observed, installed: [] }, true)).toContainEqual(
    { connector: name, line: "installed", before: "yes", after: "no" },
  )
  observed.connectorNames.push(consumer, other)
  observed.installed.push(other)
  expect(compare(recorded, observed, true)).toEqual([])
})

it("requires one place for each pinned connector and removes stale names from either list", () => {
  const { recorded, observed } = fixture({})
  recorded.notCoveredYet[name] = "Needs a printer."
  expect(compare(recorded, observed)).toEqual([
    { connector: name, line: "coverage", before: "one list only", after: "both recorded and excepted" },
  ])
  recorded.connectors = {}
  observed.pins = []
  const stale = { connector: name, line: "pinned", before: "yes", after: "no longer in either lock file" }
  expect(compare(recorded, observed)).toEqual([stale])
  recorded.notCoveredYet = {}
  recorded.connectors = observed.connectors
  expect(compare(recorded, observed)).toEqual([stale])
  recorded.connectors = {}
  observed.pins = [name]
  expect(compare(recorded, observed)).toEqual([
    { connector: name, line: "coverage", before: "neither recorded nor excepted", after: "pinned connector" },
  ])
})

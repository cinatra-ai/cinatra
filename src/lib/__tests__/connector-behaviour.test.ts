// For each pinned connector we check who can save and disconnect, what changes
// after two saves, a refused save and a disconnect, and the sentence people see.
//
// The comparison is complete in the required check
// "Perpetual core invariants (loops, ratchets, unit tiers)". It runs the whole
// root suite in two shards with every pinned extension installed. A missing
// connector fails the check.
// "Presence-degraded root unit suite" installs only the extensions in the
// required lock file. It skips connectors pinned only by the dev lock file.
//
// Next stage: connectors under notCoveredYet, setting values (we keep only field
// names), the page itself beyond that sentence, and saves at the same time.
import { readFileSync, writeFileSync } from "node:fs"
import { expect, it } from "vitest"
import { getConnectorDescriptorByPackageId, packageIdForSlug } from "@cinatra-ai/connectors-catalog/descriptors.mjs"
import { compareFloorWithBase, readFileAtBase } from "../../../scripts/audit/lib/floor-base-guard.mjs"
import { type Connector, type Schema, checkSafe, observe } from "./support/connector-behaviour/harness"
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

function exceptionsAtBase(head: Recording) {
  const repoRoot = process.cwd()
  const result = compareFloorWithBase({
    gate: "connector-behaviour", envVar: "CONNECTOR_BEHAVIOUR_BASE", repoRoot,
    floorPath: file, headFloor: Object.keys(head.notCoveredYet),
    parse: (text: string) => Object.keys((JSON.parse(text) as Recording).notCoveredYet),
    grown: addedExceptions,
  })
  if (result.status === "unreadable") {
    if (result.ref) {
      const absent = (path: string) => {
        const base = readFileAtBase(repoRoot, result.ref!, path)
        return !base.ok && /is not on the base/.test(base.reason ?? "")
      }
      if (absent(file) && absent("src/lib/__tests__/connector-behaviour.test.ts")) return []
    }
    throw new Error(result.lines.join("\n"))
  }
  return result.growth ?? []
}

it("matches the recorded behaviour of the pinned connectors", async () => {
  const recorded = read(file) as Recording
  expect(() => checkSafe(JSON.stringify(recorded))).not.toThrow()
  const required = pins("required")
  const dev = pins("dev").filter(name => !required.includes(name))
  const all = [...required, ...dev].sort()
  const connectorNames = all.filter(name => manifest[name]?.kind === "connector")
  // A row without a server entry cannot prove the dev tree is present.
  const devOnly = dev.filter(name => !manifest[name] || (connectorNames.includes(name) && manifest[name].serverEntry))
  const modules = new Map<string, unknown>()
  for (const name of connectorNames) {
    try {
      const entry = manifest[name].serverEntry ? await entries[name].load() : null
      if (!isDegradedExtensionLoad(entry)) modules.set(name, entry)
    } catch (cause) {
      throw new Error(`Could not load ${name}`, { cause })
    }
  }
  const installed = [...modules.keys()]
  const observed: Observations = {
    pins: all, devOnly, installed, connectorNames, connectors: {}, newExceptions: exceptionsAtBase(recorded),
  }
  const update = process.env.UPDATE_CONNECTOR_BEHAVIOUR === "1" && process.env.CI === undefined
  for (const [name, entry] of modules) {
    if (Object.hasOwn(recorded.notCoveredYet, name) || (!update && !recorded.connectors[name])) continue
    const neededBy = installed.filter(other => {
      const consumes = getConnectorDescriptorByPackageId(other)?.consumesConnectionFrom
      return (consumes && packageIdForSlug(consumes) === name) ||
        manifest[other].dependencies.some(d => d.packageName === name)
    })
    const { configSchema, accessConfig } = manifest[name]
    observed.connectors[name] = await observe({
      name, schema: configSchema as Schema, config: accessConfig,
      module: entry as Connector["module"],
    }, neededBy)
  }
  // Keep missing rows visible even on an update. Never turn absence into approval.
  const next = update ? {
    ...recorded,
    connectors: Object.fromEntries(Object.entries({ ...recorded.connectors, ...observed.connectors })
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)),
  } : recorded
  const differences = compare(next, observed, update)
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
  secondId?: string
  personal?: boolean
  refuseSecond?: boolean
  sentence?: string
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
  return {
    name,
    config: { formatVersion: 1, access: { scope: change.workspace ? { default: "workspace" } : { only: "admin" } } },
    schema: {
      fields: [{ kind: "banner", variants: [
        { name: "saved", message: change.sentence ?? "Ink is ready." },
        { name: "cleared", message: "Ink was disconnected." },
        { name: "error", message: "Ink could not be saved." },
      ] }],
      tabs: [{ fields: [{ kind: "secret", key: "token" }] }],
    },
    module: {
      register({ ui, capabilities }) {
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
        const providerConfigKey = service.providerConfigKeys.ink
        const fixed = service.connectionIds.ink
        const settings = { color: "blue", unused: undefined, ...(change.extraField && { size: "small" }) }
        const write = () => db.write("ink", settings)
        ui.registerAction({ id: "saveConnection", async handler(input) {
          if (!change.skipGuard) await guard.require(name, "manage")
          try {
            const call = change.unlisted
            if (call?.startsWith("https:")) await fetch(call)
            else if (call === "nango-system.preview") Reflect.get(service, "preview")
            else if (call) resolve(call)
          } catch (error) {
            if (!change.swallow) throw error
          }
          const current = service.getPrimarySavedNangoConnection("ink")
          if (current && change.refuseSecond) throw new Error("Saving is paused.")
          const connectionId = current ? change.secondId ?? fixed : fixed
          const credentials = { apiKey: (input as { token: string }).token }
          if (change.refactor) db.read("ink", null)
          try {
            if (!change.skipProviderEntry) await service.ensureNangoConnectorIntegration("ink")
            if (change.refactor) await service.ensureNangoIntegration({ providerConfigKey })
            await service.importNangoConnection({ connectionId, providerConfigKey, credentials })
          } catch (error) {
            if (change.thrown) throw new Error(change.thrown)
            throw error
          }
          if (change.refactor) write()
          await service.saveNangoConnectionRecord("ink", { connectionId, providerConfigKey },
            change.personal ? { scope: "user", userId: "reader" } : undefined)
          if (!change.refactor) db.write("ink", settings)
          return { banner: "saved" }
        } })
        ui.registerAction({ id: "clearConnection", async handler() {
          await guard.require(name, "manage")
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

const cases: [Changes, string, unknown, unknown][] = [
  [{ skipProviderEntry: true }, "first save: outcome", "done", "failed"],
  [{ secondId: "replacement" }, "second save: connection id", "the same", "another one: its own fixed one: replacement"],
  [{ personal: true }, "first save: scope", "the whole installation", "the person"],
  [{ refuseSecond: true }, "second save: outcome", "done", "failed"],
  [{ sentence: "Ink was saved." }, "first save: sentence", "Ink is ready.", "Ink was saved."],
  [{ thrown: "Try again." }, "save that the connection service refuses: reason given",
    "The connection service refused the key.", "Try again."],
  [{ extraField: true }, "first save: settings written", ["ink: color"], ["ink: color, size"]],
  [{ retainField: true }, "disconnect: settings removed", ["ink: color"], []],
  [{ skipGuard: true }, "member: save", "denied", "allowed"],
  [{ workspace: true }, "access", "administrators only", "everyone in the workspace by default"],
  [{ leaveCredential: true }, "disconnect: the service holds", [],
    ["ink: the fixed one, second key"]],
]

it("explains a difference and the approval it needs", () => {
  const text = explain([{ connector: name, line: "member: save", before: "denied", after: "allowed" }])
  expect(text).toContain(`${name} — member: save\n  before: "denied"\n  after: "allowed"`)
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

it("ignores absent development connectors only while the whole development tree is absent", () => {
  const consumer = "@sample/paper-connector"
  const other = "@sample/paint-connector"
  const { recorded, observed } = fixture({ "needed by": [consumer] })
  recorded.connectors[consumer] = { installed: "yes" }
  recorded.notCoveredYet[other] = "Needs paint."
  observed.pins.push(consumer, other)
  observed.devOnly = [consumer, other]
  observed.connectors[name] = { "needed by": [] }
  expect(compare(recorded, observed)).toEqual([])
  observed.connectorNames.push(consumer, other)
  expect(compare(recorded, observed)).toEqual([])
  observed.installed.push(other)
  expect(compare(recorded, observed)).toEqual([
    { connector: name, line: "needed by", before: [consumer], after: [] },
    { connector: consumer, line: "installed", before: "yes", after: "no" },
  ])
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

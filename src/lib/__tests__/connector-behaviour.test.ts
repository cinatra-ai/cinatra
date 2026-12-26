// Scope
// Route reply        | HTTP status and JSON body for each attempt
// Connection service | Method, path, query and body for every request, including reads
// Database           | Table, change and row for each write or delete, including notifications and grants
//
// Next stage
// Setup page on opening and what the form sends. Personal and multiple connections.
// Connectors outside the file. The same run in the connector repositories.
//
// Limits
// Doubles supply Postgres rows, sessions, the installed connector, a local HTTP connection
// service and fixed provider replies. Extension bootstrap, cache invalidation and the
// server-only marker are stubbed. Request bodies in the file are handwritten.
// No headers, provider requests, database reads, unchanged statements or setup saves.
// We wait 50 ms after reading each reply. Later work is not waited for.
// We record external_mcp_servers deletes even without a row because that table is absent.
// The id of a connection row is made up from its two keys.
// Order is local to each list. JSON drops unsupported values. Keys, sealed values, UUIDs
// and ISO times are masked. Required-only runs can skip missing connectors outside the lock.
// red-first-expect: no such file or directory, open 'scripts/audit/connector-behaviour.recorded.json'
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { request } from "node:http"
import { join } from "node:path"
import { beforeEach, expect, it, onTestFinished, vi } from "vitest"
import type {
  HostConnectorConfigService, HostExtensionActionGuardService, HostExternalMcpRegistryService,
  HostNotificationsService, NormalizedExtensionRecord,
} from "@cinatra-ai/sdk-extensions"
import { requiredOnlyTree } from "../../../scripts/ci/required-only-root-suite.mjs"
import { checkSafe, mask, setup, type Entry, type Requests } from "./support/connector-behaviour/harness"
import { database, insertConnection, insertNotice, insertPolicy, insertSetting, swap } from "./support/connector-behaviour/database"
import { connectionService } from "./support/connector-behaviour/service"
import { type Rows, absent, compare, explain } from "./support/connector-behaviour/comparison"
import { sealOpenAIConnectionSecrets } from "../connector-config-secret-fields"

const file = "scripts/audit/connector-behaviour.recorded.json"
const timeout = 300_000
let recorded: { note: string; "connection service": string; requests: Record<string, Requests>; connectors: Rows }
beforeEach(() => {
  recorded = JSON.parse(readFileSync(file, "utf8"))
})

function checkNames(names: string[], rows: Rows) {
  expect(Object.keys(rows).sort()).toEqual([...names].sort())
}

it("matches the recorded behaviour of the named connectors", async () => {
  const { generated, observe } = await setup(recorded["connection service"])
  const { STATIC_EXTENSION_MANIFEST: manifest, GENERATED_EXTENSION_SERVER_ENTRIES: entries } = generated
  const { isDegradedExtensionLoad } = await import("../extension-load-guard")
  const names = Object.keys(recorded.requests)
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
    connectors[name] = await observe(name, entry as Entry, recorded.requests[name])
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
}, timeout)

const name = "@sample/ink-connector"
const record: NormalizedExtensionRecord = {
  packageName: name, scope: "sample", kind: "connector", version: "1.0.0", sourceDir: "", serverEntry: "./register",
  hasOas: false, hasMcpModule: false, hasSetupPage: false, hasSettingsPage: false, uiSurface: null,
  configSchema: null, requestedHostPorts: ["capabilities", "ui", "authSession"], providesExternalMcpToolbox: false,
  sdkAbiRange: null, dependencies: [], displayName: "Ink", logo: null,
  accessConfig: { formatVersion: 1, access: { scope: { only: "admin" } } },
}
const requests: Requests = {
  save: { action: "storeInk", body: { token: "<key>" } },
  disconnect: { action: "removeInk", body: { token: "" } },
}
const unknownAddress = "https://ink.invalid/check"
type Change = "normal" | "throw" | "string" | "object" | "skip setup" | "provider" | "display" | "repeat setup" | "retry"
  | "leave credential" | "extra field" | "different id" | "color" | "draft" | "keep row" | "personal"
  | "title" | "remove server" | "no guard" | "allow first" | "allow replacement" | "allow disconnect" | "refuse other"
  | "second connection" | "helper" | "read" | "maps" | "unknown address" | "unknown request"
  | "missing capability" | "unknown statement" | "missing export" | "late" | "client"

function sample(change: Change, swallow: boolean): Entry {
  return {
    register({ ui, capabilities, authSession }) {
      const service = capabilities.resolveProviders("nango-system")[0].impl
      const host = (id: string) => capabilities.resolveProviders("@cinatra-ai/host:" + id)[0].impl
      const config = host("connector-config") as HostConnectorConfigService
      const guard = host("extension-action-guard") as HostExtensionActionGuardService
      const notifications = host("notifications") as HostNotificationsService
      const providerConfigKey = "ink"
      const integration = {
        providerConfigKey, provider: change === "provider" ? "paper" : "ink",
        displayName: change === "display" ? "Paper" : "Ink",
      }
      const fixed = "ink-main"
      const write = (value: unknown) => config.write("ink", value)
      if (change === "maps") {
        const key = Object.keys(service.providerConfigKeys)[0]
        expect(Object.hasOwn(service.providerConfigKeys, key)).toBe(true)
        expect(key in service.providerConfigKeys).toBe(true)
      }
      ui.registerAction({ id: requests.save.action, async handler(input) {
        const skip = change === "no guard"
          || (change === "allow first" && !service.getPrimarySavedNangoConnection("ink"))
          || (change === "allow replacement" && service.getPrimarySavedNangoConnection("ink"))
        if (!skip) await guard.require(name, "manage")
        const actor = await authSession.getActor()
        const other = actor?.userId === "another administrator"
        if (change === "throw" || (other && change === "refuse other")) throw new Error("Paused")
        if (change === "missing capability") return capabilities.resolveProviders("sample-printing")
        try {
          if (change === "unknown address") await fetch(unknownAddress)
          if (change === "client") {
            const { Client } = await import("pg")
            new Client()
          }
          if (change === "unknown request") await service.getNangoOAuth2IntegrationCredentials(providerConfigKey)
          if (change === "unknown statement") {
            const { runPostgresQueriesSync } = await import("../postgres-sync")
            runPostgresQueriesSync({ connectionString: "", queries: [{ text: "SELECT 42" }] })
          }
          if (change === "missing export") console.warn(new Error("[vitest] missing export"))
        } catch (error) {
          if (!swallow) throw error
        }
        const second = other && change === "second connection"
        const connectionId = second || change === "different id" ? "ink-other" : fixed
        const credentials = { apiKey: (input as { token: string }).token, ...(change === "extra field" && { region: "west" }) }
        if (change === "read") config.read("ink", null)
        if (change !== "skip setup") await service.ensureNangoIntegration(integration)
        const send = () => service.importNangoConnection({ providerConfigKey, connectionId, credentials })
        if (change === "retry") await send().catch(send)
        else await send()
        if (change === "repeat setup") await service.ensureNangoIntegration(integration)
        await service.saveNangoConnectionRecord("ink", { providerConfigKey, connectionId },
          second || change === "personal" ? { scope: "user", userId: actor!.userId!, multiple: second } : undefined)
        const settings = { color: change === "color" ? false : "blue" }
        if (change === "draft") write({ draft: true })
        if (change === "helper") write(settings)
        else config.write("ink", settings)
        await notifications.create({ title: change === "title" ? "Paper" : "Ink", body: "Ready" })
        if (change === "remove server") (host("external-mcp-registry") as HostExternalMcpRegistryService).deleteServer("ink")
        if (change === "late") void service.ensureNangoIntegration(integration)
        return { flag: change === "string" ? "false" : false, items: change === "object" ? {} : [] }
      } })
      ui.registerAction({ id: requests.disconnect.action, async handler() {
        if (change !== "no guard" && change !== "allow disconnect") await guard.require(name, "manage")
        if (change !== "leave credential") await service.deleteNangoConnection(providerConfigKey, fixed)
        await service.clearNangoConnectionRecords("ink")
        if (change !== "keep row") config.delete("ink")
        return true
      } })
    },
  }
}

async function run(change: Change = "normal", swallow = false, actions = requests) {
  const { generated, observe } = await setup(recorded["connection service"])
  const { STATIC_EXTENSION_MANIFEST: manifest, STATIC_EXTENSION_RECORDS: records,
    GENERATED_CONNECTOR_CONNECTION_DECLARATIONS: declarations } = generated
  manifest[name] = record
  records.push(record)
  declarations[name] = { connectionKeys: ["ink"] }
  try {
    return await observe(name, sample(change, swallow), actions)
  } finally {
    records.pop()
    delete manifest[name]
    delete declarations[name]
  }
}

const first = "administrator: first save: "
const service = first + "connection service: "
const db = first + "database: "
const saved = "database: 1: row: value: connections: ink: "
const disconnect = "administrator: disconnect: "
const other = "administrator: second save by another administrator: "
const member = "member: first save: answer: status"
const replacing = "member: save over an administrator's connection: answer: status"
const removing = "member: disconnect of an administrator's connection: answer: status"
type Check = [line: string, before: unknown, after: unknown]
const cases: [Change, Check[]][] = [
  ["throw", [[first + "answer: status", 200, 500]]],
  ["string", [[first + "answer: body: result: flag", false, "false"]]],
  ["object", [[first + "answer: body: result: items", [], {}]]],
  ["skip setup", [
    [service + "1: method", "GET", "POST"],
    [service + "1: path", "/integrations", "/connections"],
  ]],
  ["provider", [[service + "2: body: provider", "ink", "paper"]]],
  ["display", [[service + "2: body: display_name", "Ink", "Paper"]]],
  ["repeat setup", [[service + "4", absent, { method: "GET", path: "/integrations" }]]],
  ["late", [[service + "4", absent, { method: "GET", path: "/integrations" }]]],
  ["leave credential", [[disconnect + "connection service: 1",
    { method: "DELETE", path: "/connections/ink-main", query: { provider_config_key: "ink" } }, absent]]],
  ["extra field", [[service + "3: body: credentials: region", absent, "west"]]],
  ["different id", [[service + "3: body: connection_id", "ink-main", "ink-other"]]],
  ["color", [[db + "4: row: value: color", "blue", false]]],
  ["draft", [[db + "4: row: value: draft", absent, true], [db + "5: row: value", absent, { color: "blue" }]]],
  ["keep row", [[disconnect + "database: 2",
    { table: "metadata", change: "deleted", row: { key: "connector_config:ink" } }, absent]]],
  ["personal", [[first + saved + "1: scope", "app", "user"]]],
  ["title", [[db + "5: row: title", "Ink", "Paper"]]],
  ["remove server", [[db + "6", absent, { table: "external_mcp_servers", change: "deleted", row: { id: "ink" } }]]],
  ["allow first", [[member, 500, 200]]],
  ["no guard", [[member, 500, 200], [replacing, 500, 200], [removing, 500, 200],
    ["member: second save over their own connection: answer: status", 500, 200],
    ["member: disconnect of their own connection: answer: status", 500, 200]]],
  ["allow replacement", [[replacing, 500, 200]]],
  ["allow disconnect", [[removing, 500, 200]]],
  ["refuse other", [[other + "answer: status", 200, 500]]],
  ["second connection", [[other + saved + "2", absent, {
    connectorKey: "ink", providerConfigKey: "ink", connectionId: "ink-other",
    connectedAt: "<time>", scope: "user", userId: "another administrator",
  }]]],
]

it.each(cases)("records %s", async (change, checks) => {
  const before = await run()
  const after = await run(change)
  const differences = compare({ [name]: before }, { [name]: after })
  for (const [line, from, to] of checks) {
    expect(differences).toContainEqual({ connector: name, line, before: from, after: to })
  }
  if (change === "no guard") {
    expect(after["nobody signed in"]).toEqual(before["nobody signed in"])
    for (const step of Object.values(after["nobody signed in"])) expect(step.answer.status).toBe(401)
  }
  if (change === "allow replacement") expect(after.member["first save"]).toEqual(before.member["first save"])
}, timeout)

it.each(["helper", "read", "maps"] as const)("ignores %s", async change => {
  expect(await run(change)).toEqual(await run())
}, timeout)

it("records only the current save and keeps refusing every import during a refusal", async () => {
  const { administrator } = await run("retry")
  const refused = administrator["save that the connection service refuses"]
  const credentials = (step: typeof refused) => step["connection service"]
    .filter(r => r.method === "POST" && r.path === "/connections")
    .map(r => typeof r.body === "object" ? r.body?.credentials : undefined)
  expect(credentials(administrator["first save"])).toEqual([{ apiKey: "<first key>" }])
  expect(credentials(administrator["second save"])).toEqual([{ apiKey: "<second key>" }])
  expect(credentials(refused)).toEqual([{ apiKey: "<third key>" }, { apiKey: "<third key>" }])
  expect(refused.answer.status).toBe(500)
  expect(refused.database).toEqual([])
}, timeout)

it("records unregistered actions and unprovided capabilities as route answers", async () => {
  const missing = await run("normal", false, { ...requests, save: { ...requests.save, action: "unknown" } })
  expect(missing.administrator["first save"].answer.status).toBe(404)
  const empty = await run("missing capability")
  expect(empty.administrator["first save"].answer).toEqual({ status: 200, body: { result: [] } })
}, timeout)

const faults: [Change, string][] = [
  ["unknown address", unknownAddress],
  ["unknown request", "GET /integrations/ink"],
  ["unknown statement", "SELECT 42"],
  ["client", "pg.Client"],
  ["missing export", "Error: [vitest] missing export"],
]
it.each(faults)("reports %s even when caught", async (change, what) => {
  for (const swallow of [false, true]) {
    await expect(run(change, swallow)).rejects.toThrow(name + " has no test answer for " + what)
  }
}, timeout)

async function localService() {
  const missing = vi.fn((what: string): never => { throw new Error(what) })
  const local = await connectionService(missing)
  onTestFinished(() => { local.close() })
  function send(path: string, body?: string) {
    return new Promise<void>((resolve, reject) => {
      request(local.serverUrl + path, { method: body ? "POST" : "GET" }, res => {
        res.on("end", resolve).resume()
      }).on("error", reject).end(body)
    })
  }
  return { send, missing, requests: local.requests }
}

it("records broken JSON as text and reports the request", async () => {
  const { send, requests, missing } = await localService()
  await send("/connections", "{")
  expect(requests).toEqual([{ method: "POST", path: "/connections", body: "{" }])
  expect(missing).toHaveBeenCalledWith(expect.stringContaining("POST /connections"))
})

it("ignores query name order and keeps repeated values in order", async () => {
  const { send, requests } = await localService()
  await send("/integrations?a=1&b=2&a=3")
  await send("/integrations?b=2&a=1&a=3")
  expect(requests[0]).toEqual({ method: "GET", path: "/integrations", query: { a: ["1", "3"], b: "2" } })
  expect(requests[1]).toEqual(requests[0])
})

it("compares notification metadata by property", () => {
  function notice(metadata: object) {
    const { run, changes } = database(sql => { throw new Error(sql) })
    const { rows } = run({ text: insertNotice, values: ["id", "reader", null, null, null, "info", "Ink", "Ready", null,
      JSON.stringify(metadata), null, null, null] })
    expect(rows[0].metadata).toEqual(metadata)
    return { [name]: { database: changes } }
  }
  const before = notice({ color: "blue", count: 1 })
  expect(compare(before, notice({ count: 1, color: "blue" }))).toEqual([])
  expect(compare(before, notice({ count: 2, color: "blue" }))).toEqual([
    { connector: name, line: "database: 1: row: metadata: count", before: 1, after: 2 },
  ])
})

it("records undefined parameters as SQL null", () => {
  function rows(value: undefined | null) {
    const { run, changes } = database(sql => { throw new Error(sql) })
    run({ text: insertConnection, values: [value, name, "ink", "ink-main", "reader"] })
    return changes
  }
  expect(rows(undefined)).toStrictEqual(rows(null))
  expect(rows(null)[0].row.organization_id).toBeNull()
})

it("reports NULL in a column that the real table requires", () => {
  const { run } = database(sql => { throw new Error(sql) })
  expect(() => run({ text: insertSetting, values: ["ink", undefined] })).toThrow("NULL in metadata.value")
})

it("records only successful inserts and matching compare-and-swap updates", () => {
  const { run, changes } = database(sql => { throw new Error(sql) })
  for (const query of [
    { text: insertConnection, values: ["sample", name, "ink", "ink-main", "reader"] },
    { text: insertPolicy, values: ["connection", "ink-main", "{}", "reader"] },
    { text: insertSetting, values: ["ink", "false"] },
  ]) {
    expect(run(query).rowCount).toBe(1)
    expect(run(query).rowCount).toBe(0)
  }
  expect(run({ text: swap, values: ["true", "ink", "null"] }).rows).toEqual([])
  expect(run({ text: swap, values: ["true", "ink", "false"] }).rows).toEqual([{ key: "ink" }])
  expect(run({ text: swap, values: ["null", "ink", "false"] }).rows).toEqual([])
  expect(changes).toHaveLength(4)
  expect(changes[3].row).toEqual({ key: "ink", value: true })
})

it("keeps absent distinct from null and the string absent", () => {
  const changes = compare({ [name]: { a: null } }, { [name]: { b: "absent" } })
  expect(changes).toEqual([
    { connector: name, line: "a", before: null, after: absent },
    { connector: name, line: "b", before: absent, after: "absent" },
  ])
  expect(explain(changes)).toContain('before: absent\n  after: "absent"')
})

it("masks the sample keys, times, UUIDs and sealed fields", () => {
  expect(mask("12345678-1234-1234-1234-123456789abc")).toBe("<id>")
  expect(() => checkSafe("127.0.0.1")).toThrow()
  expect(() => checkSafe("sample-service-secret")).toThrow()
  vi.stubEnv("CINATRA_ENCRYPTION_KEY", "a3".repeat(32))
  for (const key of ["first", "second", "third"]) {
    const apiKey = "sample-private-" + key
    expect(mask([false, 0, null, apiKey + " at 2026-01-02T03:04:05.000Z!", sealOpenAIConnectionSecrets({ apiKey })]))
      .toEqual([false, 0, null, `<${key} key> at <time>!`, { apiKey: { __enc: 1, ciphertext: `<sealed ${key} key>`, iv: "<iv>" } }])
  }
  expect(mask({ __enc: 1, ciphertext: "bad", iv: "bad" }))
    .toEqual({ __enc: 1, ciphertext: "<sealed, cannot be opened>", iv: "<iv>" })
})

it("rejects a name present only in requests or only in the rows", () => {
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

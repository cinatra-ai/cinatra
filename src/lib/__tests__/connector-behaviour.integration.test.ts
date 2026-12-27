// Scope
// Route status and JSON, connection service requests without headers, and changed rows
// in a fresh PostgreSQL database per run. One open connection serves synchronous calls.
//
// Next stage
// Setup forms, personal and multiple connections, more connectors and runs in their repositories.
//
// Limits
// Handwritten requests, fixed sessions and replies. No extension bootstrap or Next.js cache
// invalidation. The service omits provider templates and checks, real connection shapes,
// request limits, timeouts and broken connections.
// No database reads or statements that change nothing. Updates show only the new row.
// An attempt ends when no HTTP request, pool connection, import or referenced timer is open.
// Referenced intervals fail. File or unreferenced timer callbacks that start after the run go unseen.
// We mask keys and times within each attempt and number UUIDs and IVs unique to it.
import { once } from "node:events"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { createServer, get } from "node:http"
import { join } from "node:path"
import { beforeEach, expect, it, onTestFinished, vi } from "vitest"
import type {
  HostConnectorConfigService, HostExtensionActionGuardService, HostExternalMcpRegistryService,
  HostNotificationsService, NormalizedExtensionRecord,
} from "@cinatra-ai/sdk-extensions"
import { setup, type Entry, type Requests } from "./support/connector-behaviour/harness"
import { type Rows, absent, compare, explain } from "./support/connector-behaviour/comparison"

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
  const update = process.env.UPDATE_CONNECTOR_BEHAVIOUR === "1" && process.env.CI === undefined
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
    writeFileSync(file, text)
  } else {
    const differences = compare(recorded.connectors, connectors)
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
const models = "https://api.openai.com/v1/models"
type Change = "normal" | "throw" | "string" | "object" | "skip setup" | "provider" | "display" | "repeat setup" | "retry"
  | "leave credential" | "extra field" | "different id" | "color" | "draft" | "keep row" | "personal"
  | "title" | "write server" | "no guard" | "allow first" | "allow replacement" | "allow disconnect" | "refuse other"
  | "second connection" | "helper" | "read" | "maps" | "unknown address" | "unknown request"
  | "missing capability" | "missing export" | "late" | "plaintext key" | "base64 key" | "kept time" | "new time"
  | "delayed request" | "delayed setting" | "pooled write" | "late import" | "work from the registration"
  | "slow answer" | "GET /integrations" | "database connection" | "bridge.run" | "fetch"

async function samplePool() {
  const { getPooledDb, __resetPooledDbForTests } = await import("@/lib/db/pooled")
  const poolName = "connector-behaviour"
  const pool = getPooledDb({ name: poolName })
  onTestFinished(async () => {
    await pool.end()
    __resetPooledDbForTests(poolName)
  })
  return pool
}

let slowUrl: string
let timer: Promise<unknown>
function unreferenced(work: () => unknown) {
  timer = new Promise<void>(resolve => setTimeout(resolve, 200).unref()).then(work)
}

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
      let registered = change !== "work from the registration"
      if (!registered) setTimeout(async () => {
        await service.ensureNangoIntegration(integration)
        registered = true
      }, 1000)
      const write = (value: unknown) => config.write("ink", value)
      if (change === "maps") {
        const key = Object.keys(service.providerConfigKeys)[0]
        expect(Object.hasOwn(service.providerConfigKeys, key)).toBe(true)
        expect(key in service.providerConfigKeys).toBe(true)
      }
      ui.registerAction({ id: requests.save.action, async handler(input) {
        if (!registered) throw new Error("The registration has not finished")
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
          if (change === "unknown request") await service.getNangoOAuth2IntegrationCredentials(providerConfigKey)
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
        if (change === "kept time" || change === "new time") {
          const previous = change === "kept time" ? config.read<{ savedAt?: string }>("ink", {}).savedAt : undefined
          write({ ...settings, savedAt: previous ?? new Date().toISOString() })
        } else if (change === "plaintext key") write({ ...settings, token: credentials.apiKey })
        else if (change === "base64 key") write({ ...settings, token: Buffer.from(credentials.apiKey).toString("base64") })
        else if (change === "helper") write(settings)
        else config.write("ink", settings)
        await notifications.create({ title: change === "title" ? "Paper" : "Ink", body: "Ready" })
        if (change === "write server") (host("external-mcp-registry") as HostExternalMcpRegistryService).upsertServer({
          id: "ink", label: "Ink", serverUrl: "https://ink.invalid/mcp", scope: "global", enabled: true })
        if (change === "late") void service.ensureNangoIntegration(integration)
        if (change === "delayed request") setTimeout(() => void service.ensureNangoIntegration(integration), 200)
        if (change === "delayed setting") setTimeout(() => write({ color: "red" }), 200)
        if (change === "slow answer") {
          get(slowUrl, response => response.resume().once("end", () => write({ color: "red" })))
        }
        if (change === "late import") void import("@/lib/email-thread-key").then(() => write({ color: "red" }))
        if (change === "pooled write") {
          const pool = await samplePool()
          void pool.query(`
            UPDATE cinatra.metadata SET value = '{"color":"red"}'
            FROM pg_sleep(0.2) WHERE key = 'connector_config:ink'
          `)
        }
        if (change === "GET /integrations") {
          const { serverUrl } = config.read("nango", { serverUrl: "" })
          unreferenced(() => new Promise<void>(resolve => {
            get(serverUrl + "/integrations", response => response.resume()).once("close", resolve)
          }))
        }
        if (change === "database connection") {
          const pool = await samplePool()
          unreferenced(() => pool.query("SELECT 1"))
        }
        if (change === "bridge.run") unreferenced(() => write({ color: "red" }))
        if (change === "fetch") unreferenced(() => fetch(models))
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

async function run(change: Change = "normal", attempts?: string[], swallow = false, actions = requests) {
  const { generated, observe } = await setup(recorded["connection service"])
  const { STATIC_EXTENSION_MANIFEST: manifest, STATIC_EXTENSION_RECORDS: records,
    GENERATED_CONNECTOR_CONNECTION_DECLARATIONS: declarations } = generated
  manifest[name] = record
  records.push(record)
  declarations[name] = { connectionKeys: ["ink"] }
  try {
    return await observe(name, sample(change, swallow), actions, attempts)
  } finally {
    records.pop()
    delete manifest[name]
    delete declarations[name]
  }
}

const first = "administrator: first save"
const second = "administrator: second save"
const disconnect = "administrator: disconnect"
const other = "administrator: second save by another administrator"
const member = "member: first save"
const ownSave = "member: second save over their own connection"
const ownDisconnect = "member: disconnect of their own connection"
const replacing = "member: save over an administrator's connection"
const removing = "member: disconnect of an administrator's connection"
const signedOut = [
  "nobody signed in: first save",
  "nobody signed in: save over an administrator's connection",
  "nobody signed in: disconnect of an administrator's connection",
]
const service = first + ": connection service: "
const db = first + ": database: "
const saved = ": database: 1: row: value: connections: ink: "
const status = ": answer: status"
type Check = [line: string, before: unknown, after: unknown]

// Every recorded connector runs all 14 attempts. Each sample case shows that
// one break is detected, so it runs only the attempts that demonstrate it.
const settingWrite: Check = [db + "6", absent, {
  table: "metadata", change: "updated", row: { key: "connector_config:ink", value: { color: "red" } },
}]
const cases: [change: Change, attempts: string[], checks: Check[]][] = [
  ["throw", [first], [[first + status, 200, 500]]],
  ["string", [first], [[first + ": answer: body: result: flag", false, "false"]]],
  ["object", [first], [[first + ": answer: body: result: items", [], {}]]],
  ["skip setup", [first], [
    [service + "1: method", "GET", "POST"],
    [service + "1: path", "/integrations", "/connections"],
  ]],
  ["provider", [first], [[service + "2: body: provider", "ink", "paper"]]],
  ["display", [first], [[service + "2: body: display_name", "Ink", "Paper"]]],
  ["repeat setup", [first], [[service + "4", absent, { method: "GET", path: "/integrations" }]]],
  ["late", [first], [[service + "4", absent, { method: "GET", path: "/integrations" }]]],
  ["delayed request", [first, disconnect], [[service + "4", absent, { method: "GET", path: "/integrations" }]]],
  ["delayed setting", [first], [settingWrite]],
  ["slow answer", [first], [settingWrite]],
  ["late import", [first], [settingWrite]],
  ["pooled write", [first], [settingWrite]],
  ["leave credential", [disconnect], [[disconnect + ": connection service: 1",
    { method: "DELETE", path: "/connections/ink-main", query: { provider_config_key: "ink" } }, absent]]],
  ["extra field", [first], [[service + "3: body: credentials: region", absent, "west"]]],
  ["different id", [first], [[service + "3: body: connection_id", "ink-main", "ink-other"]]],
  ["color", [first], [[db + "4: row: value: color", "blue", false]]],
  ["draft", [first], [
    [db + "4: row: value: draft", absent, true],
    [db + "5: change", "inserted", "updated"],
    [db + "5: row: value", absent, { color: "blue" }],
  ]],
  ["keep row", [disconnect], [[disconnect + ": database: 2",
    { table: "metadata", change: "deleted", row: { key: "connector_config:ink", value: { color: "blue" } } }, absent]]],
  ["personal", [first], [[first + saved + "1: scope", "app", "user"]]],
  ["title", [first], [[db + "5: row: title", "Ink", "Paper"]]],
  ["write server", [first], [[db + "6", absent, {
    table: "external_mcp_servers", change: "inserted", row: {
      id: "ink", label: "Ink", server_url: "https://ink.invalid/mcp", nango_connection_id: null,
      scope: "global", org_id: null, user_id: null, enabled: true, allowed_tools: null,
      allowed_catalog_tools: null, transport: "unknown", created_at: "<now +00:00>", updated_at: "<now +00:00>",
    },
  }]]],
  ["allow first", [member], [[member + status, 500, 200]]],
  ["no guard", [member, ownSave, ownDisconnect, replacing, removing, ...signedOut], [
    [member + status, 500, 200], [replacing + status, 500, 200], [removing + status, 500, 200],
    [ownSave + status, 500, 200],
    [ownDisconnect + status, 500, 200]]],
  ["allow replacement", [member, replacing], [[replacing + status, 500, 200]]],
  ["allow disconnect", [ownDisconnect, removing], [[removing + status, 500, 200]]],
  ["refuse other", [other], [[other + status, 200, 500]]],
  ["second connection", [other], [[other + saved + "2", absent, {
    connectorKey: "ink", providerConfigKey: "ink", connectionId: "ink-other",
    connectedAt: "<now Z>", scope: "user", userId: "another administrator",
  }]]],
]

let unchanged: ReturnType<typeof run> | undefined
async function baseline(attempts: string[]) {
  const all = await (unchanged ??= run())
  const rows: typeof all = {}
  for (const label of attempts) {
    const [group, step] = label.split(": ")
    rows[group] ??= {}
    rows[group][step] = all[group][step]
  }
  return rows
}

it.each(cases)("records %s", async (change, attempts, checks) => {
  const lines = checks.map(([line]) => line)
  if (change === "no guard") lines.push(...signedOut)
  if (change === "allow replacement") lines.push(member)
  for (const line of lines) {
    if (!attempts.some(label => line === label || line.startsWith(label + ": "))) {
      throw new Error(`${change} checks a line outside its selected attempts: ${line}`)
    }
  }
  if (change === "slow answer") {
    const server = createServer((_, response) => {
      setTimeout(() => response.end("ok"), 200).unref()
    })
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    onTestFinished(() => server[Symbol.asyncDispose]())
    const address = server.address()
    if (!address || typeof address === "string") throw new Error("Expected a TCP address")
    slowUrl = `http://127.0.0.1:${address.port}`
  }
  const after = await run(change, attempts)
  const before = await baseline(attempts)
  const differences = compare({ [name]: before }, { [name]: after })
  for (const [line, from, to] of checks) {
    expect(differences).toContainEqual({ connector: name, line, before: from, after: to })
  }
  if (change === "no guard") {
    expect(after["nobody signed in"]).toEqual(before["nobody signed in"])
    for (const step of Object.values(after["nobody signed in"])) expect(step.answer.status).toBe(401)
  }
  if (change === "delayed request") expect(after.administrator.disconnect).toEqual(before.administrator.disconnect)
  if (change === "allow replacement") expect(after.member["first save"]).toEqual(before.member["first save"])
}, timeout)

const unreferencedCases: [Change, string][] = [
  ["GET /integrations", "GET /integrations"],
  ["database connection", "database connection"],
  ["bridge.run", "database call"],
  ["fetch", "fetch of " + models],
]
it.each(unreferencedCases)("reports %s from an unreferenced timer against the finished save", async (change, what) => {
  const before = await baseline([first])
  expect(await run(change, [first])).toEqual(before)
  await timer
  await expect(run("normal", [disconnect])).rejects.toThrow(
    `${name} started ${what} after "${first}" had finished`,
  )
}, timeout)

it("reports a second save that replaces the earlier settings time", async () => {
  const before = await run("kept time", [second])
  const after = await run("new time", [second])
  const position = before.administrator["second save"].database.findIndex(
    ({ row }) => row?.key === "connector_config:ink") + 1
  expect(compare({ [name]: before }, { [name]: after })).toContainEqual({
    connector: name, line: second + `: database: ${position}: row: value: savedAt`, before: "<earlier Z>", after: "<now Z>",
  })
}, timeout)

it.each([
  ["refers to a different connection", "gen_random_uuid()"],
  ["capitalizes the connection id", "upper(NEW.resource_id)"],
])("reports a policy that %s", async (_, expression) => {
  const before = await baseline([first])
  const { db: { client } } = await setup(recorded["connection service"])
  await client.query(`
    CREATE FUNCTION recording.change_resource_id() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      NEW.resource_id := ${expression};
      RETURN NEW;
    END $$;
    CREATE TRIGGER change_resource_id BEFORE INSERT ON cinatra.extension_access_policy
      FOR EACH ROW EXECUTE FUNCTION recording.change_resource_id();
  `)
  try {
    const after = await run("normal", [first])
    expect(compare({ [name]: before }, { [name]: after })).toContainEqual({
      connector: name, line: db + "3: row: resource_id", before: "<id 1>", after: "<id 2>",
    })
  } finally {
    await client.query(`
      DROP TRIGGER change_resource_id ON cinatra.extension_access_policy;
      DROP FUNCTION recording.change_resource_id();
    `)
  }
}, timeout)

const equivalent: [Change, string[]][] = [
  ["work from the registration", [first]],
  ["helper", [first, second, disconnect]],
  ["read", [first, second, disconnect]],
  ["maps", [first, second, disconnect]],
]
it.each(equivalent)("ignores %s", async (change, attempts) => {
  expect(await run(change, attempts)).toEqual(await baseline(attempts))
}, timeout)

it("records only the current save and keeps refusing every import during a refusal", async () => {
  const { administrator } = await run("retry", [first, second, "administrator: save that the connection service refuses"])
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
  const missing = await run("normal", [first], false, { ...requests, save: { ...requests.save, action: "unknown" } })
  expect(missing.administrator["first save"].answer.status).toBe(404)
  const empty = await run("missing capability", [first])
  expect(empty.administrator["first save"].answer).toEqual({ status: 200, body: { result: [] } })
}, timeout)

const faults: [Change, string[], string][] = [
  ["unknown address", [first], unknownAddress],
  ["unknown request", [first], "GET /integrations/ink"],
  ["missing export", [first], "Error: [vitest] missing export"],
]
it.each(faults)("reports %s even when caught", async (change, attempts, what) => {
  for (const swallow of [false, true]) {
    await expect(run(change, attempts, swallow)).rejects.toThrow(name + " has no test answer for " + what)
  }
}, timeout)

const leaks: [Change, string[], string][] = [
  ["plaintext key", [first], "Unsealed key in metadata.value"],
  ["base64 key", [first], "A test secret reached the recording."],
]
it.each(leaks)("rejects a %s in settings", async (change, attempts, message) => {
  await expect(run(change, attempts)).rejects.toThrow(message)
}, timeout)

it("matches the product bridge for results, errors, transactions and session state", async () => {
  const { bridge, db } = await setup(recorded["connection service"])
  await db.reset()
  const product = await vi.importActual<typeof import("../postgres-sync")>("../postgres-sync")
  const connectionString = process.env.SUPABASE_DB_URL!
  const insert = "INSERT INTO cinatra.metadata VALUES ('probe', 'false')"
  function compareCalls(sql: string[], transaction = false) {
    const input = { connectionString, queries: sql.map(text => ({ text })), transaction }
    function answer(run: typeof bridge.run) {
      try { return run(input) }
      catch (error) {
        if (!(error instanceof Error)) throw error
        return { name: error.name, message: error.message }
      }
    }
    const expected = answer(product.runPostgresQueriesSync)
    expect(answer(bridge.run)).toStrictEqual(expected)
    return expected
  }
  expect(compareCalls([`SELECT '2026-01-02'::date AS d, NULL AS n, '{"n":1}'::jsonb AS j,
                        9007199254740993::bigint AS b`])).toMatchObject([{ rowCount: 1 }])
  expect(compareCalls(["SELECT FROM"])).toHaveProperty("message")
  expect(compareCalls(["INSERT INTO cinatra.metadata VALUES ('probe', NULL)"])).toHaveProperty("message")
  expect(compareCalls([insert, "SELECT FROM"], true)).toHaveProperty("message")
  expect(compareCalls(["SELECT * FROM cinatra.metadata"])).toEqual([{ rows: [], rowCount: 0 }])
  expect(compareCalls(["SET application_name = 'connector-test'", "SHOW application_name"])).toEqual([
    { rows: [], rowCount: 0 }, { rows: [{ application_name: "connector-test" }], rowCount: 0 },
  ])
  expect(compareCalls(["SHOW application_name"])).toEqual([
    { rows: [{ application_name: expect.not.stringMatching(/^connector-test$/) }], rowCount: 0 },
  ])
  expect(() => bridge.run({ connectionString: "", queries: [] })).toThrow("another database connection")
})

it("distinguishes SQL NULL from JSON null in notification metadata", async () => {
  const { db } = await setup(recorded["connection service"])
  await db.reset()
  await db.client.query(`
    INSERT INTO cinatra.notifications (id, created_at, metadata)
    VALUES ('sql', NULL, NULL), ('json', NULL, 'null'::jsonb)
  `)
  const row = {
    body: null, href: null, kind: null, title: null, topic: null, payload: null, read_at: null,
    user_id: null, metadata: null, created_at: null, dedupe_key: null, recipient_id: null,
    source_job_id: null, recipient_kind: null, source_job_name: null,
  }
  expect(await db.changes()).toStrictEqual([
    { table: "notifications", change: "inserted", row: { ...row, id: "sql" } },
    { table: "notifications", change: "inserted", row: { ...row, id: "json" }, "JSON null": ["metadata"] },
  ])
})

it("records only committed row changes and truncation in order", async () => {
  const { db } = await setup(recorded["connection service"])
  await db.reset()
  for (const sql of [
    "INSERT INTO cinatra.metadata VALUES ('ink', 'false')",
    "INSERT INTO cinatra.metadata VALUES ('ink', 'true') ON CONFLICT DO NOTHING",
    "UPDATE cinatra.metadata SET value = 'blue' WHERE key = 'ink'",
    "DELETE FROM cinatra.metadata WHERE key = 'ink'",
    "BEGIN", "INSERT INTO cinatra.metadata VALUES ('ink', 'true')", "ROLLBACK",
    "TRUNCATE cinatra.metadata",
    "INSERT INTO cinatra.metadata VALUES ('ink', '[1.0, 1]')",
    `INSERT INTO recording.changes ("table", change, "row") VALUES ('sample', 'inserted', '{"n": 9007199254740993}')`,
  ]) await db.client.query(sql)
  expect(await db.changes()).toStrictEqual([
    { table: "metadata", change: "inserted", row: { key: "ink", value: false } },
    { table: "metadata", change: "updated", row: { key: "ink", value: { "not JSON": "blue" } } },
    { table: "metadata", change: "deleted", row: { key: "ink", value: { "not JSON": "blue" } } },
    { table: "metadata", change: "emptied", row: null },
    { table: "metadata", change: "inserted", row: { key: "ink", value: [{ number: "1.0" }, 1] } },
    { table: "sample", change: "inserted", row: { n: { number: "9007199254740993" } } },
  ])
  await db.client.query("DELETE FROM recording.changes WHERE \"table\" = 'sample'")
})

it("reports a table created after recording began", async () => {
  const { db } = await setup(recorded["connection service"])
  await db.client.query("CREATE TABLE public.late_table (id int)")
  try {
    await expect(db.changes()).rejects.toThrow("public.late_table")
  } finally {
    await db.client.query("DROP TABLE public.late_table")
  }
})

it("rejects a name present only in requests or only in the rows", () => {
  expect(() => checkNames([name], {})).toThrow()
  expect(() => checkNames([], { [name]: {} })).toThrow()
})

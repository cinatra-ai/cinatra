// Each process sends one action. Record the route answer, ordered HTTP requests
// (excluding runtime headers), and committed row changes until the process exits.
// This misses work behind timers that don't keep the process alive and programs
// the connector starts itself. A fixed UUID can stand in for a random one.
// It doesn't record database reads, other roles or people, or two requests in one
// process. The registration of the built-in assistants is left out.
// scripts/audit/connector-behaviour.connectors.json lists the connectors this test runs.
// To rewrite the recording outside CI, set SUPABASE_DB_URL to a scratch PostgreSQL server
// and run UPDATE_CONNECTOR_BEHAVIOUR=1 pnpm test:connector-behaviour.
import type { Metafile } from "esbuild"
import { readFileSync, writeFileSync } from "node:fs"
import { request } from "node:http"
import { createConnection } from "node:net"
import { connect as connectTls } from "node:tls"
import { afterAll, beforeAll, expect, it } from "vitest"
import { ROOT_SUITE_PLACEHOLDER_DB_URL } from "../../../vitest.placeholder-db-url"
import { sealOpenAIConnectionSecrets } from "../connector-config-secret-fields"
import { checkInputs } from "./support/connector-behaviour/bundle"
import { absent, compare, explain, type Rows } from "./support/connector-behaviour/comparison"
import { credentials } from "./support/connector-behaviour/credentials"
import { adminUrl, changes, connect, freshDatabase } from "./support/connector-behaviour/database"
import { checkSafe, forms, mask as normalize } from "./support/connector-behaviour/markers"
import { harness, type Connector } from "./support/connector-behaviour/run"
import { readJson, serve } from "./support/connector-behaviour/service"

const file = "scripts/audit/connector-behaviour.recorded.json"
const { "connection service": service, connectors }: {
  "connection service": string; connectors: Record<string, Connector>
} = JSON.parse(readFileSync("scripts/audit/connector-behaviour.connectors.json", "utf8"))
const name = "@sample/ink-connector"
const names = Object.keys(connectors)
let run: ReturnType<typeof harness>
let metafile: Metafile
type Sample = Awaited<ReturnType<typeof run.sample>>
let samples: PromiseSettledResult<Sample>[]
let observed: PromiseSettledResult<Awaited<ReturnType<typeof run.observe>>>[]

function checkConnectors(list: string[], connectionService: string) {
  if (!list.length) throw new Error("Empty connector list")
  const pinned = ["cinatra-required-extensions.lock.json", "cinatra-dev-extensions.lock.json"].flatMap(path =>
    JSON.parse(readFileSync(path, "utf8")).packages.map((row: { packageName: string }) => row.packageName))
  for (const key of [...list, connectionService]) {
    if (!pinned.includes(key)) throw new Error("Unpinned connector: " + key)
  }
}

beforeAll(async () => {
  checkConnectors(names, service)
  run = harness(service)
  metafile = await run.setup(names)
  const modes = ["normal", "same", "changed", "elsewhere", "unknown", "key in a row", "session", "tunnel"]
  const real = Promise.allSettled(names.map(key => run.observe(key, connectors[key])))
  samples = await Promise.allSettled(modes.map(run.sample))
  observed = await real
})
afterAll(() => run?.close())

it("rejects an empty list and an unpinned connector in either role", () => {
  expect(() => checkConnectors([], service)).toThrow("Empty connector list")
  expect(() => checkConnectors([name], service)).toThrow(name)
  expect(() => checkConnectors(names, name)).toThrow(name)
})

it("runs the code that this run bundled from this tree", () => {
  checkInputs(metafile, names, service)
  expect(() => checkInputs({ ...metafile, inputs: {} }, names, service)).toThrow("Missing bundle input")
  expect(run.ids).toHaveLength(1 + samples.length + 6 * names.length)
  run.ids.forEach(run.checkId)
  expect(() => run.checkId("wrong")).toThrow("ran another bundle")
  expect(() => run.checkId()).toThrow("ran another bundle")
})

function value<T>(result: PromiseSettledResult<T>) {
  if (result.status === "rejected") throw result.reason
  return result.value
}

function checkNames(expected: string[], rows: Rows) {
  if (!Object.keys(rows).length) throw new Error("Empty connector recording")
  expect(Object.keys(rows).sort()).toEqual([...expected].sort())
}

it("matches every listed connector and writes a new record only on request outside CI", () => {
  const update = process.env.UPDATE_CONNECTOR_BEHAVIOUR === "1" && process.env.CI === undefined
  const recorded: { note: string; connectors: Rows } = JSON.parse(readFileSync(file, "utf8"))
  const actual = Object.fromEntries(names.map((key, index) => [key, value(observed[index])]))
  checkNames(names, actual)
  const text = JSON.stringify({ note: recorded.note, connectors: actual }, null, 2) + "\n"
  checkSafe(text)
  if (update) return writeFileSync(file, text)
  checkSafe(JSON.stringify(recorded))
  checkNames(names, recorded.connectors)
  const differences = compare(recorded.connectors, actual)
  if (differences.length) throw new Error(explain(differences))
})

it("rejects empty records and connectors missing from either side", () => {
  expect(() => checkNames([], {})).toThrow("Empty")
  expect(() => checkNames([name, "other"], { [name]: {} })).toThrow()
  expect(() => checkNames([name], { [name]: {}, other: {} })).toThrow()
})

it("records only Ink's writes in order on a normal run", () => {
  expect(value(samples[0]).database.map(({ table, change }) => [table, change])).toEqual([
    ["metadata", "inserted"],
    ["notifications", "inserted"],
  ])
})

it("keeps the answer, rows and requests equal after an extra read and native fetch", () => {
  const normal = value(samples[0])
  expect(normal.answer.status).toBe(200)
  expect(normal.requests).toHaveLength(3)
  expect(compare({ [name]: normal }, { [name]: value(samples[1]) })).toEqual([])
})

it("reports the changed answer, body, header, setting, JSON null and both delayed effects separately", () => {
  const normal = value(samples[0])
  const changed = value(samples[2])
  const differences = compare({ [name]: normal }, { [name]: changed })
  const setting = normal.database.findIndex(change => change.row?.key === "connector_config:ink") + 1
  const notification = normal.database.findIndex(change => change.table === "notifications" && change.row?.id === "ink") + 1
  const checks: [string, unknown, unknown][] = [
    ["answer: body: result: flag", false, "false"],
    ["requests: 2: body", expect.stringContaining('"display_name":"Ink"'), expect.stringContaining('"display_name":"Paper"')],
    ["requests: 3: headers: x-ink", absent, ["paper"]],
    ["database: " + setting + ": row: value", '{"color":"blue"}', '{"color":"blue","draft":true}'],
    ["database: " + notification + ": JSON null", absent, ["metadata"]],
    ["requests: 4", absent, expect.objectContaining({ method: "GET", address: "http://connection-service.invalid/integrations" })],
    ["database: " + (normal.database.length + 1), absent, {
      table: "metadata", change: "updated", row: { key: "connector_config:ink", value: '{"color":"red"}' },
    }],
  ]
  for (const [line, before, after] of checks) {
    expect(differences).toContainEqual({ connector: name, line, before, after })
    expect(explain(differences).split("\n")).toContain(name + " — " + line)
  }
})

it("reports an unlisted address even when a private agent's error is caught", () => {
  expect(() => value(samples[3])).toThrow("ink.invalid:80")
})

it("names an unanswered service request even when its error is caught", () => {
  expect(() => value(samples[4])).toThrow("GET http://connection-service.invalid/unknown")
})

it("reports the table and column without showing the key", () => {
  expect(() => value(samples[5])).toThrow(/^Unsealed key in metadata\.value$/)
})

it("refuses a session cookie sent to the service", () => {
  expect(() => value(samples[6])).toThrow("A test secret reached the recording.")
})

it("reports a tunnel even when its error is caught", () => {
  expect(() => value(samples[7])).toThrow("No answer for CONNECT")
})

it("refuses an unset or placeholder database address before connecting", () => {
  for (const address of [undefined, "", ROOT_SUITE_PLACEHOLDER_DB_URL]) {
    expect(() => adminUrl(address)).toThrow("requires a real SUPABASE_DB_URL")
  }
})

it("refuses a missing, malformed or mismatched database marker", () => {
  const name = "connector_behaviour_0123456789abcdef"
  for (const [marker, target] of [[undefined, name], ["other", "other"], [name, "postgres"]]) {
    expect(() => freshDatabase({
      CONNECTOR_BEHAVIOUR_DATABASE: marker, SUPABASE_DB_URL: "postgres://localhost/" + target,
    })).toThrow("A fresh database is required")
  }
})

async function record(headers: Record<string, string | string[]> = {}, body?: string | Buffer, path = "/connections") {
  const server = await serve({})
  try {
    await new Promise<void>((resolve, reject) => {
      request({
        hostname: "127.0.0.1", port: server.plain, method: "POST", path,
        headers: { host: "connection-service.invalid", ...headers },
      }, response => {
        response.on("end", resolve).on("error", reject).resume()
      }).on("error", reject).end(body)
    })
    return server.requests[0]
  } finally {
    server.close()
  }
}

const getInk = "GET /integrations HTTP/1.1\r\nHost: connection-service.invalid\r\n"
it.each([
  ["an upgrade", getInk + "Connection: Upgrade\r\nUpgrade: ink\r\n\r\n", "No answer for GET http://connection-service.invalid/integrations"],
  ["an expectation", getInk + "Connection: close\r\nExpect: ink\r\n\r\n", ""],
  ["bytes that are not HTTP", "???\r\n", "A connection without a request"],
  ["bytes that are not HTTP after a request", getInk + "\r\n???\r\n", "Unreadable request: HPE_"],
  ["a connection that sends nothing", "", "A connection without a request"],
  ["a client that refuses the certificate", "TLS", "A connection without a request"],
])("keeps a trace of %s", async (_, data, error) => {
  const server = await serve(run.tls())
  try {
    await new Promise<void>((resolve, reject) => {
      if (data === "TLS") {
        connectTls({ port: Number(server.secure), host: "127.0.0.1" }).on("error", () => resolve())
      } else {
        const socket = createConnection(Number(server.plain), "127.0.0.1", () => data ? socket.write(data) : socket.end())
        socket.on("error", reject).on("close", () => resolve()).resume()
      }
    })
    if (error) await expect.poll(() => server.errors).toEqual([expect.stringContaining(error)])
    else {
      expect(server.errors).toEqual([])
      expect(server.requests).toMatchObject([{ method: "GET", headers: { expect: ["ink"] } }])
    }
  } finally {
    server.close()
  }
})

it("records the address with its query as sent", async () => {
  const path = "/connections?b=%78&a=+&a&b="
  expect((await record({}, "", path)).address).toBe("http://connection-service.invalid" + path)
})

it("distinguishes no body, JSON null and non-UTF-8 bytes", async () => {
  const records = await Promise.all([record(), record({}, "null"), record({}, Buffer.from([0xff]))])
  expect(records.map(row => row.body)).toEqual(["", "null", { base64: "/w==" }])
})

it("records both authorization headers in order", async () => {
  const row = await record({ authorization: ["first", "second"] })
  expect(row.headers).toEqual({ authorization: ["first", "second"] })
})

it("records an unknown header", async () => {
  expect((await record({ "x-unknown": "ink" })).headers).toEqual({ "x-unknown": ["ink"] })
})

it("records accept application/json", async () => {
  expect((await record({ accept: "application/json" })).headers).toEqual({ accept: ["application/json"] })
})

it.each(["*/*", "application/json, text/plain, */*"])("omits the client default accept %s", async accept => {
  expect((await record({ accept })).headers).toEqual({})
})

it.each(["1.0", "1e0", "9007199254740993"])("keeps the number %s as written", source => {
  expect(readJson(source)).toEqual({ number: source })
})

it("numbers list positions from one and explains removals and changed values", () => {
  const diff = compare({ ink: { items: [1, null] } }, { ink: { items: [2] } })
  expect(explain(diff)).toContain("ink — items: 1\n  before: 1\n  after: 2\nink — items: 2\n  before: null\n  after: absent")
})

it("masks keys within authorization headers", () => {
  expect(mask(["Bearer " + credentials["first key"], "Bearer " + credentials["service key"]]))
    .toEqual(["Bearer <first key>", "Bearer <service key>"])
})

it("keeps absent distinct from null and the string absent", () => {
  const changes = compare({ [name]: { a: null } }, { [name]: { b: "absent" } })
  expect(changes).toEqual([
    { connector: name, line: "a", before: null, after: absent },
    { connector: name, line: "b", before: absent, after: "absent" },
  ])
  expect(explain(changes)).toContain('before: absent\n  after: "absent"')
})

const times = {
  reset: Date.parse("2026-01-02T03:04:03Z"),
  start: Date.parse("2026-01-02T03:04:05Z"),
  end: Date.parse("2026-01-02T03:04:06Z"),
}
const mask = (current: unknown, earlier?: unknown) => normalize({ ...times, earlier, current })
const first = "12345678-1234-1234-1234-123456789abc"

it("numbers UUIDs by exact spelling across both saves", () => {
  const second = "12345678-1234-1234-1234-123456789def"
  expect(mask([second, first, `ids=${first.toUpperCase()}/${second}`], { id: first }))
    .toEqual(["<id 2>", "<id 1>", "ids=<id 3>/<id 2>"])
  expect(mask(second)).toBe("<id 1>")
})

it("keeps the text around a sealed key and shares its IV with the object", () => {
  const sealed = sealOpenAIConnectionSecrets({ apiKey: credentials["first key"] })
  const text = `{ "z": [ ${JSON.stringify(sealed)} ], "a": 1.0 }`
  expect(mask([text, sealed])).toEqual([
    '{ "z": [ {"apiKey":{"__enc":1,"ciphertext":"<sealed first key>","iv":"<iv 1>"}} ], "a": 1.0 }',
    { apiKey: { __enc: 1, ciphertext: "<sealed first key>", iv: "<iv 1>" } },
  ])
})

it("distinguishes a kept IV from fresh encryption of the same key", () => {
  const seal = () => sealOpenAIConnectionSecrets({ apiKey: credentials["first key"] })
  const earlier = seal()
  expect(mask([earlier, seal()], earlier)).toMatchObject([
    { apiKey: { iv: "<iv 1>" } }, { apiKey: { iv: "<iv 2>" } },
  ])
})

it.each([
  ["2026-01-02T03:04:05Z", "<now Z>"],
  ["2026-01-02T03:04:06.000999+00:00", "<now +00:00>"],
  ["2026-01-02T03:04:05.1", "<now without zone>"],
  ["2026-01-02T03:04:04Z", "<earlier Z>"],
  ["2026-01-02T04:04:04+01:00", "<earlier +01:00>"],
  ["2026-01-02T03:04:03", "<earlier without zone>"],
  ["2025-01-02T03:04:05Z", "2025-01-02T03:04:05Z"],
  ["2026-01-02T03:04:06.001Z", "2026-01-02T03:04:06.001Z"],
])("records %s as %s", (source, expected) => {
  expect(mask(source)).toBe(expected)
})

it("masks the sample keys, times and sealed fields", () => {
  for (const key of ["first", "second", "third"]) {
    const apiKey = credentials[key + " key"]
    expect(mask([false, 0, null, apiKey + " at 2026-01-02T03:04:05.000Z!", sealOpenAIConnectionSecrets({ apiKey })]))
      .toEqual([false, 0, null, `<${key} key> at <now Z>!`, { apiKey: { __enc: 1, ciphertext: `<sealed ${key} key>`, iv: "<iv 1>" } }])
  }
  expect(mask({ __enc: 1, ciphertext: "bad", iv: "bad" }))
    .toEqual({ __enc: 1, ciphertext: "<sealed, cannot be opened>", iv: "<iv 1>" })
})

it("rejects every test secret in plain and encoded forms", () => {
  for (const key of Object.values(credentials)) {
    for (const form of forms(key)) {
      expect(() => checkSafe(JSON.stringify(form))).toThrow("test secret")
      expect(() => checkSafe(JSON.stringify(encodeURIComponent(form)))).toThrow("test secret")
    }
  }
})

it.each(["a", "ab", "abc"])("rejects a key in Basic authorization for user %s", user => {
  const header = "Basic " + Buffer.from(user + ":" + credentials["first key"] + ":end").toString("base64")
  expect(() => checkSafe(header)).toThrow("test secret")
})

it("allows ordinary words and the database address", () => {
  expect(() => checkSafe("administrator")).not.toThrow()
  expect(() => checkSafe(process.env.SUPABASE_DB_URL!)).not.toThrow()
})

it("names the column holding an unsealed key and allows sealed keys", () => {
  const recording = (key: string) => JSON.stringify({
    database: [{ table: "metadata", row: { value: JSON.stringify({ apiKey: key }) } }],
  })
  for (const which of ["first", "second", "third"]) {
    expect(() => checkSafe(recording(`<${which} key>`))).toThrow("metadata.value")
    expect(() => checkSafe(recording(`<sealed ${which} key>`))).not.toThrow()
  }
})

it("reports a missing connector", () => {
  const recorded = { [name]: {} }
  const missing = [{ connector: name, line: "installed", before: "yes", after: "no" }]
  expect(compare(recorded, {})).toEqual(missing)
})

it("distinguishes SQL NULL from JSON null in notification metadata", async () => connect(await run.scratch(), async client => {
  await client.query(`
    INSERT INTO cinatra.notifications (id, created_at, metadata)
    VALUES ('sql', NULL, NULL), ('json', NULL, 'null'::jsonb)
  `)
  const row = {
    body: null, href: null, kind: null, title: null, topic: null, payload: null, read_at: null,
    user_id: null, metadata: null, created_at: null, dedupe_key: null, recipient_id: null,
    source_job_id: null, recipient_kind: null, source_job_name: null,
  }
  expect(await changes(client)).toStrictEqual([
    { table: "notifications", change: "inserted", row: { ...row, id: "sql" } },
    { table: "notifications", change: "inserted", row: { ...row, id: "json" }, "JSON null": ["metadata"] },
  ])
}))

it("reports changes in setting spacing and name order", async () => connect(await run.scratch(), async client => {
  const before = '{"a":1,"b":2}'
  async function setting(text: string) {
    await client.query("INSERT INTO cinatra.metadata VALUES ('ink', $1)", [text])
    const rows = await changes(client)
    await client.query("DELETE FROM cinatra.metadata WHERE key = 'ink'")
    return { ink: rows.at(-1)! }
  }
  const original = await setting(before)
  for (const after of ['{"a":1, "b":2}', '{"b":2,"a":1}']) {
    expect(compare(original, await setting(after))).toEqual([
      { connector: "ink", line: "row: value", before, after },
    ])
  }
}))

it("records only committed row changes and truncation in order", async () => connect(await run.scratch(), async client => {
  for (const sql of [
    "INSERT INTO cinatra.metadata VALUES ('ink', 'false')",
    "INSERT INTO cinatra.metadata VALUES ('ink', 'true') ON CONFLICT DO NOTHING",
    "UPDATE cinatra.metadata SET value = 'blue' WHERE key = 'ink'",
    "DELETE FROM cinatra.metadata WHERE key = 'ink'",
    "BEGIN", "INSERT INTO cinatra.metadata VALUES ('ink', 'true')", "ROLLBACK",
    "TRUNCATE cinatra.metadata",
    "INSERT INTO cinatra.metadata VALUES ('ink', '[1.0, 1]')",
    `INSERT INTO recording.changes ("table", change, "row") VALUES ('sample', 'inserted', '{"n": 9007199254740993}')`,
  ]) await client.query(sql)
  expect(await changes(client)).toStrictEqual([
    { table: "metadata", change: "inserted", row: { key: "ink", value: "false" } },
    { table: "metadata", change: "updated", row: { key: "ink", value: "blue" } },
    { table: "metadata", change: "deleted", row: { key: "ink", value: "blue" } },
    { table: "metadata", change: "emptied", row: null },
    { table: "metadata", change: "inserted", row: { key: "ink", value: "[1.0, 1]" } },
    { table: "sample", change: "inserted", row: { n: { number: "9007199254740993" } } },
  ])
}))

it("reports a table created after recording began", async () => connect(await run.scratch(), async client => {
  await client.query("CREATE TABLE public.late_table (id int)")
  try {
    await expect(changes(client)).rejects.toThrow("public.late_table")
  } finally {
    await client.query("DROP TABLE public.late_table")
  }
}))

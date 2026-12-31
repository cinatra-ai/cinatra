// Each process sends one action. Record the route answer, ordered HTTP requests
// (excluding what the runtime and the client libraries put into the headers by themselves), and committed row changes until the process exits.
// This misses work behind timers that don't keep the process alive and programs
// the connector starts itself.
// Each child process has a fixed clock. The recorded file lists what is not compared,
// and random IDs, which are numbered in the order in which they first appear.
// It doesn't record the headers of the answer, database reads, other roles or people, or two requests in one
// process. It keeps no order between a request and a row change, or between two headers of one request, and not that
// a page was refreshed or a cookie set. The registration of the built-in assistants is left out.
// scripts/audit/connector-behaviour.connectors.json lists the connectors this test runs. The merge queue also runs it with
// only the required extensions present: then it runs the listed connectors that the required lock names, and no others.
// To rewrite the recording outside CI, set SUPABASE_DB_URL to a scratch PostgreSQL server
// and run UPDATE_CONNECTOR_BEHAVIOUR=1 pnpm test:connector-behaviour.
import type { Metafile } from "esbuild"
import { readFileSync, writeFileSync } from "node:fs"
import { request } from "node:http"
import { request as secureRequest } from "node:https"
import { createConnection } from "node:net"
import { connect as connectTls } from "node:tls"
import { afterAll, beforeAll, expect, it } from "vitest"
import { requiredOnlyTree } from "../../../scripts/ci/required-only-root-suite.mjs"
import { ROOT_SUITE_PLACEHOLDER_DB_URL } from "../../../vitest.placeholder-db-url"
import { checkInputs } from "./support/connector-behaviour/bundle"
import { absent, compare, explain, type Rows } from "./support/connector-behaviour/comparison"
import { credentials, keys, privateValues } from "./support/connector-behaviour/made-up-keys"
import { adminUrl, changes, connect, freshDatabase } from "./support/connector-behaviour/database"
import { observedOf, unexplained } from "./support/connector-behaviour/present"
import { pageAnswer } from "./support/connector-behaviour/page-answer"
import { checkRaw, leaveOut, numberIds, unusedOf } from "./support/connector-behaviour/recording"
import { answers } from "./support/connector-behaviour/outside-answers"
import { answers as inkAnswers } from "./support/connector-behaviour/ink"
import { harness } from "./support/connector-behaviour/run"
import type { Connector } from "./support/connector-behaviour/steps"
import { addConnection, emptyState, readJson, serve } from "./support/connector-behaviour/service"

const file = "scripts/audit/connector-behaviour.recorded.json"
const recorded: {
  note: string
  "not compared": Record<string, string>
  "random ids": Record<string, string>
  connectors: Rows
} = JSON.parse(readFileSync(file, "utf8"))
const { "connection service": service, connectors }: {
  "connection service": string; connectors: Record<string, Connector>
} = JSON.parse(readFileSync("scripts/audit/connector-behaviour.connectors.json", "utf8"))
const name = "@sample/ink-connector"
const pinnedIn = (lock: string): string[] =>
  JSON.parse(readFileSync(lock, "utf8")).packages.map((row: { packageName: string }) => row.packageName)
const requiredLock = "cinatra-required-extensions.lock.json"
const listed = Object.keys(connectors)
const requiredOnly = requiredOnlyTree()
const names = observedOf(listed, pinnedIn(requiredLock), requiredOnly)
let run: ReturnType<typeof harness>
// The sample runs in a harness of its own, so it neither changes nor uses an entry of the connectors.
let ink: ReturnType<typeof harness>
const idleAnswer = "GET https://api.ink.invalid/v1/idle"
let metafile: Metafile
type Sample = Awaited<ReturnType<typeof ink.sample>>
let samples: PromiseSettledResult<Sample>[]
const saves = ["kept", "kept personal", "kept anew", "kept for all"] as const
let kept: PromiseSettledResult<Awaited<ReturnType<typeof ink.sampleSaves>>>[]
let observed: PromiseSettledResult<Awaited<ReturnType<typeof run.observe>>>[]

function checkConnectors(list: string[], connectionService: string) {
  if (!list.length) throw new Error("Empty connector list")
  const pinned = [requiredLock, "cinatra-dev-extensions.lock.json"].flatMap(pinnedIn)
  for (const key of [...list, connectionService]) {
    if (!pinned.includes(key)) throw new Error("Unpinned connector: " + key)
  }
}

beforeAll(async () => {
  checkConnectors(listed, service)
  run = harness(service, recorded["not compared"], recorded["random ids"], answers)
  ink = harness(service, recorded["not compared"], recorded["random ids"], { ...inkAnswers, [idleAnswer]: {} })
  const present = Object.fromEntries(names.map(key => [key, connectors[key]]))
  metafile = await run.setup(present)
  await ink.setup(present)
  const modes = ["normal", "same", "changed", "elsewhere", "unknown", "key in a row", "session", "tunnel", "key as ciphertext",
    "silent connection", "key in the answer", "account", "account, newer library", "account, other page", "account, other headers", "another route"]
  const real = Promise.allSettled(names.map(key => run.observe(key, connectors[key])))
  samples = await Promise.allSettled(modes.map(ink.sample))
  kept = await Promise.allSettled(saves.map(ink.sampleSaves))
  observed = await real
})
afterAll(() => Promise.all([run?.close(), ink?.close()]))

it("rejects an empty list and an unpinned connector in either role", () => {
  expect(() => checkConnectors([], service)).toThrow("Empty connector list")
  expect(() => checkConnectors([name], service)).toThrow(name)
  expect(() => checkConnectors(names, name)).toThrow(name)
})

it("runs the code that this run bundled from this tree", () => {
  checkInputs(metafile, names, service)
  expect(() => checkInputs({ ...metafile, inputs: {} }, names, service)).toThrow("Missing bundle input")
  expect(run.ids).toHaveLength(1 + 5 * names.length + names.filter(key => connectors[key].disconnect).length)
  run.ids.forEach(run.checkId)
  expect(ink.ids).toHaveLength(1 + samples.length + 3 * kept.length)
  // Only the sample with another route ends without an answer, so it names no bundle.
  const named = ink.ids.filter(id => id !== undefined)
  expect(named).toHaveLength(ink.ids.length - 1)
  named.forEach(ink.checkId)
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
  if (update && requiredOnly) throw new Error("A new record needs every listed connector")
  const actual = Object.fromEntries(names.map((key, index) => [key, value(observed[index])]))
  checkNames(names, actual)
  expect(unexplained(run.unused(), recorded.connectors, listed, names)).toEqual([])
  if (update) return writeFileSync(file, JSON.stringify({ ...recorded, connectors: actual }, null, 2) + "\n")
  checkNames(listed, recorded.connectors)
  const differences = compare(Object.fromEntries(names.map(key => [key, recorded.connectors[key]])), actual)
  if (differences.length) throw new Error(explain(differences))
})

it("runs all listed connectors, or with only the required extensions those of the required lock, and never none", () => {
  expect(observedOf(["pen", "ink"], ["ink", "paper"], false)).toEqual(["pen", "ink"])
  expect(observedOf(["pen", "ink"], ["ink", "paper"], true)).toEqual(["ink"])
  expect(() => observedOf(["pen"], ["ink"], true)).toThrow("No listed connector is present in this run")
  expect(() => observedOf([], ["ink"], false)).toThrow("No listed connector is present in this run")
})

it("explains an unused entry only by the record of a listed connector that is left out", () => {
  const explained = ["GET https://api.pen.invalid/v1/me", "metadata.value: iv", "metadata.value of pen: lists: []", "pen.id"]
  const others = ["POST https://api.pen.invalid/v1/me", "GET https://api.pen.invalid/v1", "metadata.key: iv", "pen.empty", "ink.id"]
  const pen = { person: { save: {
    requests: [{ method: "GET", address: "https://api.pen.invalid/v1/me?page=1" }],
    database: [{ table: "metadata", row: { value: "{}" } }, { table: "pen", row: { id: 1, empty: null } }],
  } } }
  const all = [...explained, ...others]
  expect(unexplained(all, { pen, ink: {} }, ["pen", "ink"], ["ink"])).toEqual(others)
  expect(unexplained(all, { pen, ink: {} }, ["pen", "ink"], ["pen", "ink"])).toEqual(all)
  // Taken off the list, and still in the record: a new record is written only when nothing is unused.
  expect(unexplained(all, { pen, ink: {} }, ["ink"], ["ink"])).toEqual(all)
})

it("rejects empty records and connectors missing from either side", () => {
  expect(() => checkNames([], {})).toThrow("Empty")
  expect(() => checkNames([name, "other"], { [name]: {} })).toThrow()
  expect(() => checkNames([name], { [name]: {}, other: {} })).toThrow()
})

it("records only Ink's writes in order on a normal run", () => {
  const { database } = value(samples[0])
  expect(database.find(change => change.table === "notifications")?.row?.id).toBe("ink")
  expect(database.map(({ table, change }) => [table, change])).toEqual([
    ["metadata", "inserted"],
    ["notifications", "inserted"],
  ])
})

it("keeps the answer, rows and requests equal after an extra read and native fetch", () => {
  const normal = value(samples[0])
  expect(normal.answer.status).toBe(200)
  expect(normal.requests).toHaveLength(3)
  expect(normal.requests[0]).toMatchObject({ headers: { authorization: ["Bearer " + keys["service key"]] } })
  expect(compare({ [name]: normal }, { [name]: value(samples[1]) })).toEqual([])
})

it("reports the changed answer, body, header, time format in a setting, JSON null and both delayed effects separately", () => {
  const normal = value(samples[0])
  const changed = value(samples[2])
  const differences = compare({ [name]: normal }, { [name]: changed })
  const setting = normal.database.findIndex(change => change.row?.key === "connector_config:ink") + 1
  const notification = normal.database.findIndex(change => change.table === "notifications") + 1
  const checks: [string, unknown, unknown][] = [
    ["answer: body: result: flag", false, "false"],
    ["requests: 2: body", expect.stringContaining('"display_name":"Ink"'), expect.stringContaining('"display_name":"Paper"')],
    ["requests: 3: headers: x-ink", absent, ["paper"]],
    ["database: " + setting + ": row: value",
      '{"color":"blue","at":"2026-01-02T03:04:05.678Z"}',
      '{"color":"blue","at":"2026-01-02T03:04:05.678000Z"}'],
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

const sample = () => ({ administrator: {
  answer: { status: 200, body: { flag: false } },
  requests: [
    { method: "GET", address: "http://one.invalid/", headers: { "x-ink": ["blue"] }, body: "/w==" },
    { method: "POST", address: "http://two.invalid/", headers: {}, body: "" },
  ],
  database: [
    { table: "metadata", change: "inserted", row: { id: { "random id": 1 } } },
    { table: "metadata", change: "deleted", row: null },
  ],
} })
it.each<[string, unknown, unknown]>([
  ["answer: status", 200, 201],
  ["answer: body: flag", false, null],
  ["requests: 1: method", "GET", "POST"],
  ["requests: 1: address", "http://one.invalid/", "http://one.invalid/?"],
  ["requests: 1: headers: x-ink: 1", "blue", "paper"],
  ["requests: 1: body", "/w==", { base64: "/w==" }],
  ["database: 1: table", "metadata", "public.metadata"],
  ["database: 1: change", "inserted", "updated"],
  ["database: 1: row: id: random id", 1, 2],
  ["database: 2: row", null, {}],
  ["answer: status", 200, "200"],
])("reports a change of nothing but %s", (line, before, after) => {
  const changed = sample()
  const steps = line.split(": ").map(step => /^\d+$/.test(step) ? Number(step) - 1 : step)
  const last = steps.pop()!
  type Level = Record<string | number, unknown>
  const parent = steps.reduce((value, step) => value[step] as Level, changed.administrator as Level)
  expect(parent[last]).toEqual(before)
  parent[last] = after
  expect(compare({ [name]: sample() }, { [name]: changed })).toEqual([
    { connector: name, line: "administrator: " + line, before, after },
  ])
})

it("reports two requests or two rows in another order, and another person", () => {
  const { administrator } = sample()
  const { requests, database } = administrator
  const lines = (row: Rows[string]) => compare({ [name]: sample() }, { [name]: row }).map(({ line }) => line)
  expect(lines({ administrator: { ...administrator, requests: requests.toReversed() } })).toEqual(
    ["1: method", "1: address", "1: headers: x-ink", "1: body", "2: method", "2: address", "2: headers: x-ink", "2: body"]
      .map(line => "administrator: requests: " + line))
  expect(lines({ administrator: { ...administrator, database: database.toReversed() } })).toEqual(
    ["1: change", "1: row", "2: change", "2: row"].map(line => "administrator: database: " + line))
  expect(lines({ member: administrator })).toEqual(["administrator", "member"])
})

it("reports an unlisted address even when a private agent's error is caught", () => {
  expect(() => value(samples[3])).toThrow("ink.invalid:80")
})

it("names an unanswered service request even when its error is caught", () => {
  expect(() => value(samples[4])).toThrow("GET http://connection-service.invalid/unknown")
})

it("answers a listed outside address, and records the request with its query and its key", () => {
  const { answer, requests } = value(samples[11])
  expect(answer).toEqual({ status: 200, body: { result: { name: "Made-up account" } } })
  expect(requests.at(-1)).toEqual({
    method: "GET", address: "https://api.ink.invalid/v1/account?fields=name",
    headers: { "x-api-key": [keys["first key"]], "x-ink": ["blue"], "x-stainless-retry-count": ["0"] }, body: "",
  })
})

it("records the same with another version of a client library or of the system it runs on", () => {
  expect(compare({ [name]: value(samples[11]) }, { [name]: value(samples[12]) })).toEqual([])
})

it("records a header that the runtime sets too when the connector gives it another value", () => {
  expect(compare({ [name]: value(samples[11]) }, { [name]: value(samples[14]) })).toEqual(["accept-language", "user-agent"].map(header =>
    ({ connector: name, line: `requests: 4: headers: ${header}`, before: absent, after: [header === "user-agent" ? "ink/1" : "fr"] })))
})

it("runs no other route than the one it knows", () => {
  expect(() => value(samples[15])).toThrow("No such route in this test: /api/nango/connections/other")
})

it("names an address of a listed outside service that has no answer", () => {
  expect(() => value(samples[13])).toThrow("No answer for GET https://api.ink.invalid/v1/account/other")
})

it("reports the table and column without showing the key", () => {
  expect(() => value(samples[5])).toThrow(/^Unsealed key in metadata\.value$/)
})

it("refuses a session cookie sent to the service", () => {
  expect(() => value(samples[6])).toThrow("A test secret reached the recording.")
})

it("refuses a key in the answer of a run", () => {
  expect(() => value(samples[10])).toThrow("A test secret reached the recording.")
})

it("reports a connection that says nothing until the process has ended", () => {
  expect(() => value(samples[9])).toThrow("A connection without a request")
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

async function record(headers: Record<string, string | string[]> = {}, body?: string | Buffer, path = "/connections", secure = false) {
  const server = await serve(secure ? run.tls() : {})
  try {
    await new Promise<void>((resolve, reject) => {
      const send = secure ? secureRequest : request
      send({
        hostname: "127.0.0.1", port: secure ? server.secure : server.plain, method: "POST", path,
        ...(secure && { ca: run.tls().cert, servername: "connection-service.invalid" }),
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
  ["fields after the body", getInk + "Connection: close\r\nTransfer-Encoding: chunked\r\n\r\n0\r\nX-Ink: 1\r\n\r\n",
    "No answer for GET http://connection-service.invalid/integrations"],
  ["bytes that are not HTTP", "???\r\n", "A connection without a request"],
  ["bytes that are not HTTP after a request", getInk + "\r\n???\r\n", "Unreadable request: HPE_"],
  ["a connection that sends nothing", "", "A connection without a request"],
  ["a client that refuses the certificate", "TLS", "A connection without a request"],
  ["bytes that are not TLS", "???\r\n", "A connection without a request: ERR_SSL_"],
])("keeps a trace of %s", async (title, data, error) => {
  const server = await serve(run.tls())
  try {
    await new Promise<void>((resolve, reject) => {
      if (data === "TLS") {
        connectTls({ port: Number(server.secure), host: "127.0.0.1" }).on("error", () => resolve())
      } else {
        const socket = createConnection(Number(title.endsWith("TLS") ? server.secure : server.plain), "127.0.0.1", () => data ? socket.write(data) : socket.end())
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

it.each([["HTTP", false], ["HTTPS", true]])("reports a change in a header after 2,100 others over %s", async (_, secure) => {
  const [blue, paper] = await Promise.all(["blue", "paper"].map(ink =>
    record({ a: Array(2100).fill(""), "x-ink": ink }, undefined, undefined, secure)))
  expect(compare({ [name]: blue }, { [name]: paper })).toEqual([
    { connector: name, line: "headers: x-ink: 1", before: "blue", after: "paper" },
  ])
})

it("records accept application/json", async () => {
  expect((await record({ accept: "application/json" })).headers).toEqual({ accept: ["application/json"] })
})

const LIBRARY = "nango-node-client/0.71.4 (linux/6.12.107+deb13-amd64; node.js/24.20.0)"
it.each<[string, string[], (string | string[])[]]>([
  ["accept", ["*/*", "application/json, text/plain, */*"], ["text/plain", "*/*, text/plain", ["*/*", "text/plain"]]],
  ["accept-encoding", ["gzip, deflate", "br, gzip, deflate", "gzip, compress, deflate, br"], ["identity", "gzip"]],
  ["accept-language", ["*"], ["fr", "*, fr"]],
  ["connection", ["keep-alive", "close"], ["close, x-ink"]],
  ["sec-fetch-mode", ["cors"], ["navigate", "no-cors"]],
  ["user-agent", ["node", LIBRARY], ["ink/1", "node/24", "a node", LIBRARY + " ink", "ink " + LIBRARY, "nango-node-client/0.71.4"]],
])("omits %s only with the value that the runtime or a client library gives it", async (header, given, others) => {
  for (const value of given) expect([value, (await record({ [header]: value })).headers]).toEqual([value, {}])
  const longer = given.flatMap(value => ["ink, " + value, value + ", ink"])
  for (const value of [...others, ...longer]) expect([value, (await record({ [header]: value })).headers]).toEqual([value, { [header]: [value].flat() }])
})

it.each(["1.0", "1e0", "9007199254740993"])("keeps the number %s as written", source => {
  expect(readJson(source)).toEqual({ number: source })
})

it.each([
  ['{"number":"1.0"}', "1.0"], ['{"number":"1.0"}', '{"object":1.0}'],
])("never takes the object %s for something else", (first, second) => {
  expect(readJson(first)).not.toEqual(readJson(second))
})

/** The answer of a page function as a run keeps it: written in the child, read and compared here. */
const pageRun = async (run: () => unknown) => {
  const { status, body } = await pageAnswer(run)
  return { [name]: { status, body: readJson(body) } }
}
it("keeps every field of an object with texts, and each text as it is", async () => {
  const texts = { status: "connected", ...{ ["__proto__"]: "a" }, "": "", " a": "null", quote: '"\\\n\u2028\ud800', number: "1" }
  expect(await pageAnswer(() => texts)).toEqual({ status: 200, body: JSON.stringify({ result: texts }) })
  expect(await pageRun(() => texts)).toEqual({ [name]: { status: 200, body: { result: texts } } })
  expect(compare(await pageRun(() => ({ status: "connected" })), await pageRun(() => ({ status: "incomplete" })))).toEqual(
    [{ connector: name, line: "body: result: status", before: "connected", after: "incomplete" }])
})

it("ends the run for a text that stands alone", async () => {
  await expect(pageRun(() => "connected")).rejects.toThrow("something else than an object with texts")
})

class Ink { color = "blue" }
it.each<[string, unknown]>([
  ["undefined", undefined],
  ["null", null],
  ["a boolean", true],
  ["a number", 1],
  ["NaN", NaN],
  ["a large integer", BigInt(1)],
  ["a symbol", Symbol("ink")],
  ["a registered symbol", Symbol.for("ink")],
  ["a function", () => "ink"],
  ["a list", ["ink"]],
  ["an empty list", []],
  ["a date", new Date(0)],
  ["a map", new Map([["a", "b"]])],
  ["a set", new Set(["a"])],
  ["bytes", new Uint8Array(1)],
  ["an address", new URL("http://ink.invalid")],
  ["an error", new Error("ink")],
  ["an error of another class", new TypeError("ink")],
  ["an error under another name", Object.assign(new Error("ink"), { name: "AbortError" })],
  ["a text as an object", Object("ink")],
  ["an object of a class", new Ink()],
  ["an object that stands on another one", Object.assign(Object.create({ get color() { return "blue" } }), { a: "b" })],
  ["a proxy that computes its texts", new Proxy({ status: "connected" }, { get: () => "incomplete" })],
  ["a proxy that changes nothing", new Proxy({ status: "connected" }, {})],
  ["an object without a prototype", Object.assign(Object.create(null), { a: "b" })],
])("ends the run for %s, returned or in a field", async (_, value) => {
  await expect(pageRun(() => value)).rejects.toThrow("something else than an object with texts")
  await expect(pageRun(() => ({ status: "connected", ink: value }))).rejects.toThrow("a field that is no text: ink")
})

it.each<[string, unknown, string]>([
  ["an object in a field", { ink: { a: "b" } }, "ink"],
  ["a hidden field", Object.defineProperty({}, "ink", { value: "a" }), "ink"],
  ["a computed field", { get ink() { return "a" } }, "ink"],
  ["a field named by a symbol", { [Symbol("ink")]: "a" }, "Symbol(ink)"],
  ["a form of its own for JSON", { ink: "a", toJSON: () => ({ ink: "b" }) }, "toJSON"],
  ["a form of its own as a text", { ink: "a", [Symbol.toPrimitive]: () => "b" }, "Symbol(Symbol.toPrimitive)"],
])("ends the run for %s", async (_, value, field) => {
  await expect(pageRun(() => value)).rejects.toThrow("a field that is no text: " + field)
})

it("records what a page function returns, and how it leads on in the product, from the process that runs it", async () => {
  const names = ["a text", "what it gets", "a move", "a move that replaces", "a lasting move"]
  const leads = (history: string, status: number) => ({ status: 303, body: { redirect: { to: "/ink", history, status } } })
  expect(await Promise.all(names.map(ink.samplePage))).toEqual([
    { status: 200, body: { result: { status: "connected" } } }, { status: 200, body: { result: { got: "[object FormData]" } } }, leads("push", 307), leads("replace", 307), leads("replace", 308),
  ])
  await expect(ink.samplePage("an undefined field")).rejects.toThrow(/^Child exit 1 without an answer\n[^]*a field that is no text: error/)
  await expect(ink.samplePage("an object of a class")).rejects.toThrow(/^Child exit 1 without an answer\n[^]*something else than an object with texts/)
})

const leads = (digest: unknown) => () => { throw Object.assign(new Error("ink"), { digest }) }
it("keeps where, how and with which status a page function leads on", async () => {
  const first = await pageRun(leads("NEXT_REDIRECT;push;/ink?a=1;2;307;"))
  expect(first).toEqual({ [name]: { status: 303, body: { redirect: { to: "/ink?a=1;2", history: "push", status: 307 } } } })
  for (const [digest, lines] of [
    ["NEXT_REDIRECT;push;/ink?a=1;2;307;", []],
    ["NEXT_REDIRECT;push;/ink?a=1;307;", ["body: redirect: to"]],
    ["NEXT_REDIRECT;replace;/ink?a=1;2;307;", ["body: redirect: history"]],
    ["NEXT_REDIRECT;push;/ink?a=1;2;308;", ["body: redirect: status"]],
    ["NEXT_REDIRECT;push;/ink?a=1;2;303;", ["body: redirect: status"]],
  ] as const) expect(compare(first, await pageRun(leads(digest))).map(({ line }) => line)).toEqual(lines)
})

it.each<[string, unknown]>([
  ["without a digest", undefined],
  ["with a digest that is no text", ["NEXT_REDIRECT;push;/ink;307;"]],
  ["with another digest", "NEXT_HTTP_ERROR_FALLBACK;404"],
  ["with a longer code", "NEXT_REDIRECTED;push;/ink;307;"],
  ["with text before the code", "a NEXT_REDIRECT;push;/ink;307;"],
  ["with the code alone", "NEXT_REDIRECT"],
  ["without a kind", "NEXT_REDIRECT;/ink;307;"],
  ["with another kind", "NEXT_REDIRECT;reload;/ink;307;"],
  ["without an address", "NEXT_REDIRECT;push;307;"],
  ["with an empty address", "NEXT_REDIRECT;push;;307;"],
  ["without a status", "NEXT_REDIRECT;push;/ink;"],
  ["with an empty status", "NEXT_REDIRECT;push;/ink;;"],
  ["with another status", "NEXT_REDIRECT;push;/ink;200;"],
  ["without the end", "NEXT_REDIRECT;push;/ink;307"],
  ["with text after the end", "NEXT_REDIRECT;push;/ink;307;a"],
])("ends the run on an error %s", async (_, digest) => {
  await expect(pageRun(leads(digest))).rejects.toThrow("ink")
})

it("ends the run when a page function throws no error", async () => {
  for (const thrown of [null, "NEXT_REDIRECT;push;/ink;307;"]) await expect(pageRun(() => { throw thrown })).rejects.toBe(thrown)
})

it("numbers list positions from one and explains removals and changed values", () => {
  const diff = compare({ ink: { items: [1, null] } }, { ink: { items: [2] } })
  expect(explain(diff)).toContain("ink — items: 1\n  before: 1\n  after: 2\nink — items: 2\n  before: null\n  after: absent")
})

it("keeps absent distinct from null and the string absent", () => {
  const changes = compare({ [name]: { a: null } }, { [name]: { b: "absent" } })
  expect(changes).toEqual([
    { connector: name, line: "a", before: null, after: absent },
    { connector: name, line: "b", before: absent, after: "absent" },
  ])
  expect(explain(changes)).toContain('before: absent\n  after: "absent"')
})

it("rejects a key stored as ciphertext before leaving it out", () => {
  expect(() => value(samples[8])).toThrow(/^Unsealed key in metadata\.value$/)
})

// Written out here, not taken from the code under test. The base64 of a longer
// text shifts the key by none, one or two bytes.
function encoded(key: string) {
  const bytes = Buffer.from(key)
  const longer = ["", "a", "ab"].map(start => Buffer.from(start + key + ":end"))
  return [
    key, bytes.toString("hex"), bytes.toString("hex").toUpperCase(),
    ...[bytes, ...longer].flatMap(text => [text.toString("base64"), text.toString("base64url")]),
  ]
}

it("allows made-up keys only in requests, even when encoded or stored as ciphertext", () => {
  for (const [kind, key] of Object.entries(credentials)) {
    for (const form of encoded(key)) {
      const value = JSON.stringify({ apiKey: { __enc: 1, ciphertext: form, iv: "x" } })
      const database = [{ table: "metadata", row: { value } }]
      expect(() => checkRaw({ answer: null, requests: [], database })).toThrow(/^Unsealed key in metadata\.value$/)
      if (kind in keys) checkRaw({ answer: null, requests: ["Bearer " + form], database: [] })
      expect(() => checkRaw({ answer: form, requests: [], database: [] })).toThrow("A test secret reached the recording.")
    }
  }
})

it("refuses sessions, signatures and environment secrets in requests", () => {
  for (const key of Object.values(privateValues)) {
    for (const form of encoded(key)) {
      for (const text of [form, encodeURIComponent(form)]) {
        expect(() => checkRaw({ answer: null, requests: [text], database: [] })).toThrow("A test secret reached the recording.")
      }
    }
  }
})

it.each(["a", "ab", "abc"])("rejects a session inside Basic authorization for user %s", user => {
  const header = "Basic " + Buffer.from(user + ":" + privateValues["member session"] + ":end").toString("base64")
  expect(() => checkRaw({ answer: null, requests: [header], database: [] })).toThrow("test secret")
})

it("leaves out only listed text and keeps other bytes, non-text values and nulls", () => {
  const value = '{ "z": [ {"iv" : "x\\"y"}, {"iv":2} ], "a": 1.0, "other":"x\\"y" }'
  const database = [
    { table: "metadata", row: { value } },
    { table: "other", row: { value } },
    { table: "notifications", row: { id: null } },
  ]
  leaveOut(database, { "metadata.value: iv": "random", "notifications.id": "random" })
  expect(database.map(entry => entry.row)).toEqual([
    { value: '{ "z": [ {"iv" : "not compared"}, {"iv":2} ], "a": 1.0, "other":"x\\"y" }' },
    { value }, { id: null },
  ])
})

it("leaves out the empty lists of the connections, and keeps every list with an entry, of any connector", () => {
  const entry = "metadata.value of connector_config:nango_connections: connections: []"
  const left = (value: string, table = "metadata", key = "connector_config:nango_connections") => {
    const database = [{ table, row: { key, value } as Record<string, unknown> }]
    // An entry is for the row that it names.
    const used = leaveOut(database, { [entry]: "says nothing", "metadata.value of connector_config:pen: connections: []": "another row" })
    return [database[0].row.value, [...used]]
  }
  const full = '{"models":[],"connections":{"ink":[{"id":1,"tags":[]}],"paper":[null],"pen":{}},"secret":null}'
  expect(left(full.replace('"ink"', '"chat":[],"ink"').replace('"pen"', '"mail":[],"pen"'))).toEqual([full, [entry]])
  expect(left('{"connections":{"ink":[]}}')).toEqual(['{"connections":{}}', [entry]])
  for (const value of [full, '{ "connections": {"ink":[]} }', '{"connections":[]}', '{"connections":[[]]}', '{"connections":null}',
    '{"other":{"connections":{"ink":[]}}}', 'null', 'connections', '{"connections":{"ink":[]}'
  ]) expect(left(value)).toEqual([value, []])
  expect(left('{"connections":{"ink":[]}}', "other")).toEqual(['{"connections":{"ink":[]}}', []])
  expect(left('{"connections":{"ink":[]}}', "metadata", "connector_config:ink")).toEqual(['{"connections":{"ink":[]}}', []])
})

it("shows whether two rows carry the same random ID, also in a later attempt", () => {
  const list = { "connection.id": "random", "policy.resource_id": "random" }
  const [a, b, c] = ["a", "b", "c"].map(letter => letter.repeat(8) + "-0000-4000-8000-000000000000")
  const known = new Map<string, number>()
  const rows = (...ids: [string, string]) => {
    const database = [{ table: "connection", row: { id: ids[0] } }, { table: "policy", row: { resource_id: ids[1] } }]
    numberIds(database, list, known)
    return database.map(({ row }) => Object.values(row)[0])
  }
  expect(rows(a, a)).toEqual([{ "random id": 1 }, { "random id": 1 }])
  expect(rows(a, b)).toEqual([{ "random id": 1 }, { "random id": 2 }])
  expect(rows(c, "fixed")).toEqual([{ "random id": 3 }, "fixed"])
})

it("names an unused entry of either list when the named value is never text", async () => {
  const list = { "metadata.value: iv": "random" }
  const used = leaveOut([{ table: "metadata", row: { value: '{"iv":1}' } }], list)
  expect(unusedOf(list, used)).toEqual(["metadata.value: iv"])
  const ids = { "metadata.key": "random" }
  const numbered = numberIds([{ table: "metadata", row: { key: "ink" } }], ids, new Map())
  expect(unusedOf(ids, numbered)).toEqual(["metadata.key"])
  const idle = harness(service, {}, ids, {})
  try {
    expect(idle.unused()).toEqual(["metadata.key"])
  } finally {
    await idle.close()
  }
})

const saved = { status: 200, body: { result: { flag: false } } }
const second = "administrator: second save: database: "
const [firstTime, secondTime] = ["2026-01-02T03:04:05.678Z", "2026-01-02T04:04:05.678Z"]
const linesOf = (at: string, side: "before" | "after", row: Record<string, unknown>) => Object.entries(row)
  .map(([column, written]) => ({ connector: name, line: at + column, before: absent, after: absent, [side]: written }))
const connection = (connectionId: string, connectedAt: string, owner: Record<string, string>) =>
  ({ connectedAt, ...owner, providerConfigKey: "ink", connectionId, connectorKey: "ink" })
// The setting that lists the saved connections; the empty lists of the other connectors are left out.
const savedList = (...connections: Record<string, string>[]) => JSON.stringify({ connections: { ink: connections } })
const notification = {
  body: null, href: null, kind: null, title: null, topic: null, payload: null, read_at: null, user_id: null,
  metadata: null, created_at: null, dedupe_key: null, recipient_id: null, source_job_id: null, recipient_kind: null, source_job_name: null,
}
const setting = (at: string) => ({ key: "connector_config:ink", value: JSON.stringify({ color: "blue", at }) })
const workspace = ["workspace"]
// The row of a new connection and the row of who may use it. The number says which random ID of the attempt both carry.
const connectionRow = (number: number, connectionId: string, owner: string) => ({
  id: { "random id": number }, created_at: "not compared", deleted_at: null, connection_id: connectionId, connector_key: "ink",
  owner_user_id: owner, organization_id: "sample", connector_package_id: name,
})
const accessRow = (number: number, owner: string) => ({
  policy: {
    seededDefault: true, allowRunSharing: false, runDataVisibility: workspace, runListVisibility: workspace, runExecuteVisibility: workspace,
  },
  updated_at: "not compared", resource_id: { "random id": number }, resource_kind: "connection", installed_by_user_id: owner,
})

it("answers the first and the second save of each variant that also saves the connection in core", () => {
  expect(kept.map(result => value(result).administrator).map(attempts => [attempts["first save"].answer, attempts["second save"].answer]))
    .toStrictEqual([[saved, saved], [saved, saved], [saved, saved], [saved, saved]])
})

it("reports a connection that is saved as a personal one: its owner in the list, and who may use it", () => {
  const list = (save: string, time: string) => ({
    connector: name, line: "administrator: " + save + ": database: 1: row: value",
    before: savedList(connection("ink-main", time, { scope: "app" })),
    after: savedList(connection("ink-main", time, { scope: "user", userId: "administrator" })),
  })
  const right = (field: string) =>
    ({ connector: name, line: "administrator: first save: database: 3: row: policy: " + field + ": 1", before: "workspace", after: "owner" })
  expect(compare({ [name]: value(kept[0]) }, { [name]: value(kept[1]) })).toStrictEqual([
    list("first save", firstTime),
    right("runDataVisibility"), right("runListVisibility"), right("runExecuteVisibility"),
    list("second save", secondTime),
  ])
})

it("reports a second save under a new connection id: the request, the longer list, and the two new rows before the other ones", () => {
  const app = { scope: "app" }
  const sent = (id: string) =>
    JSON.stringify({ provider_config_key: "ink", connection_id: id, credentials: { apiKey: credentials["second key"] } })
  expect(compare({ [name]: value(kept[0]) }, { [name]: value(kept[2]) })).toStrictEqual([
    { connector: name, line: "administrator: second save: requests: 3: body", before: sent("ink-main"), after: sent("ink-again") },
    {
      connector: name, line: second + "1: row: value", before: savedList(connection("ink-main", secondTime, app)),
      after: savedList(connection("ink-main", firstTime, app), connection("ink-again", secondTime, app)),
    },
    { connector: name, line: second + "2: table", before: "metadata", after: "nango_connection" },
    { connector: name, line: second + "2: change", before: "updated", after: "inserted" },
    ...linesOf(second + "2: row: ", "before", setting(secondTime)),
    ...linesOf(second + "2: row: ", "after", connectionRow(2, "ink-again", "administrator")),
    { connector: name, line: second + "3: table", before: "notifications", after: "extension_access_policy" },
    ...linesOf(second + "3: row: ", "before", { id: "ink-again", ...notification }),
    ...linesOf(second + "3: row: ", "after", accessRow(2, "administrator")),
    ...linesOf(second, "after", {
      4: { table: "metadata", change: "updated", row: setting(secondTime) },
      5: { table: "notifications", change: "inserted", row: { id: "ink-again", ...notification } },
    }),
  ])
})

// What a member's first save does where nobody asks who saves: that of the administrator, with the member as the owner.
const url = "http://connection-service.invalid"
const authorization = ["Bearer " + credentials["service key"]]
const json = { authorization, "content-type": ["application/json"] }
const letThrough = {
  answer: saved,
  requests: [
    { method: "GET", address: url + "/integrations", headers: { authorization }, body: "" },
    { method: "POST", address: url + "/integrations", headers: json, body: JSON.stringify({ provider: "ink", unique_key: "ink", display_name: "Ink" }) },
    {
      method: "POST", address: url + "/connections", headers: json,
      body: JSON.stringify({ provider_config_key: "ink", connection_id: "ink-main", credentials: { apiKey: credentials["first key"] } }),
    },
  ],
  database: [
    { table: "metadata", change: "inserted", row: { key: "connector_config:nango_connections", value: savedList(connection("ink-main", firstTime, { scope: "app" })) } },
    { table: "nango_connection", change: "inserted", row: connectionRow(1, "ink-main", "member") },
    { table: "extension_access_policy", change: "inserted", row: accessRow(1, "member") },
    { table: "metadata", change: "inserted", row: setting(firstTime) },
    { table: "notifications", change: "inserted", row: { id: "ink", ...notification } },
  ],
}

it("refuses a member's save with no request and no row where the connector asks who saves, and lets it through where it does not", () => {
  const refused = { answer: { status: 403, body: { error: "You do not have permission to change this connector." } }, requests: [], database: [] }
  expect(kept.map(result => value(result).member["first save"])).toStrictEqual([refused, refused, refused, letThrough])
})

it("reports a member's save that is no longer refused: the answer, each request and each row, and nothing of the administrator", () => {
  const line = (at: string, before: unknown, after: unknown) => ({ connector: name, line: "member: first save: " + at, before, after })
  expect(compare({ [name]: value(kept[0]) }, { [name]: value(kept[3]) })).toStrictEqual([
    line("answer: status", 403, 200),
    line("answer: body: error", "You do not have permission to change this connector.", absent),
    line("answer: body: result", absent, { flag: false }),
    ...letThrough.requests.map((request, i) => line("requests: " + (i + 1), absent, request)),
    ...letThrough.database.map((change, i) => line("database: " + (i + 1), absent, change)),
  ])
})

it("names a listed answer that was never sent, and only that one", () => {
  expect(ink.unused().filter(entry => entry.includes("://"))).toEqual([idleAnswer])
})

it("answers for the integration and the connection that a request names, and for no other", async () => {
  const state = emptyState()
  state.integrations.push({ unique_key: "ink" }, { unique_key: "pen" })
  addConnection(state, { provider_config_key: "pen", connection_id: "first" })
  const server = await serve(run.tls(), state)
  const ask = (path: string, headers: Record<string, string> = {}) => new Promise<unknown[]>((resolve, reject) => {
    request({ port: server.plain, path, headers: { host: "connection-service.invalid", authorization: "Bearer " + credentials["service key"], ...headers } }, res => {
      let text = ""
      res.setEncoding("utf8").on("data", part => { text += part }).on("end", () => resolve([res.statusCode, JSON.parse(text)]))
    }).on("error", reject).end()
  })
  const account = (key: string, id: string) => ask("/proxy/oauth2/v3/userinfo", { "provider-config-key": key, "connection-id": id })
  try {
    expect(await ask("/integrations/pen")).toEqual([200, { data: { unique_key: "pen" } }])
    expect((await ask("/integrations/paper"))[0]).toBe(404)
    expect(await account("pen", "first")).toEqual([200, { sub: "made-up-account", email: "account@example.invalid", email_verified: true }])
    expect((await account("pen", "second"))[0]).toBe(404)
    expect((await account("ink", "first"))[0]).toBe(404)
  } finally {
    server.close()
  }
})

it("counts a listed answer as used only when the request was answered", async () => {
  const server = await serve(run.tls(), undefined, false, { "POST http://ink.invalid/sent": { sent: true }, "POST http://ink.invalid/unsent": {} })
  const send = (path: string, trailers: Record<string, string>) => new Promise<number | undefined>((resolve, reject) => {
    const req = request({ port: server.plain, path, method: "POST", headers: { host: "ink.invalid", "transfer-encoding": "chunked", trailer: "x-end" } }, res => {
      res.resume().on("end", () => resolve(res.statusCode))
    }).on("error", reject)
    req.addTrailers(trailers)
    req.end("ink")
  })
  try {
    // A request that ends with trailers is not answered.
    expect([await send("/sent", {}), await send("/unsent", { "x-end": "1" })]).toEqual([200, 500])
    expect(server.errors).toHaveLength(1)
    expect(server.requests).toHaveLength(2)
    expect([...server.served]).toEqual(["POST http://ink.invalid/sent"])
  } finally {
    server.close()
  }
})

it("refuses a listed answer at the address of the connection service", async () => {
  for (const address of ["http://connection-service.invalid/integrations", "https://connection-service.invalid:8443/"]) {
    await expect(serve(run.tls(), undefined, false, { ["GET " + address]: {} })).rejects.toThrow("No outside service: connection-service.invalid")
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

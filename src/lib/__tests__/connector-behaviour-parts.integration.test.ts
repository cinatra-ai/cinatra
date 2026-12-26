// Standalone tests for the connection service, recording helpers and database guard.
// These also pass with only the required extensions.
import { randomBytes } from "node:crypto"
import { request } from "node:http"
import { expect, it, onTestFinished, vi } from "vitest"
import { ROOT_SUITE_PLACEHOLDER_DB_URL } from "../../../vitest.placeholder-db-url"
import { connection } from "./support/connector-behaviour/connection"
import { database } from "./support/connector-behaviour/database"
import { checkSafe, createMask, secrets } from "./support/connector-behaviour/harness"
import { connectionService, secretKey } from "./support/connector-behaviour/service"
import { absent, compare, explain } from "./support/connector-behaviour/comparison"
import setupServer from "./support/connector-behaviour/server"
import { sealOpenAIConnectionSecrets } from "../connector-config-secret-fields"

vi.mock("pg", () => ({
  Client: class {
    constructor() { throw new Error("Unexpected PostgreSQL client") }
  },
}))

it("refuses an unset or placeholder SUPABASE_DB_URL before connecting", async () => {
  try {
    vi.stubEnv("SUPABASE_DB_URL", undefined)
    await expect(setupServer()).rejects.toThrow("requires a real SUPABASE_DB_URL")
    vi.stubEnv("SUPABASE_DB_URL", ROOT_SUITE_PLACEHOLDER_DB_URL)
    await expect(setupServer()).rejects.toThrow("requires a real SUPABASE_DB_URL")
  } finally {
    vi.unstubAllEnvs()
  }
})

const freshName = "connector_behaviour_" + randomBytes(8).toString("hex")
it.each([
  ["unset", undefined, freshName],
  ["mismatched", freshName, "connector_behaviour_" + randomBytes(8).toString("hex")],
  ["malformed", "other", "other"],
])("refuses a database marker that is %s before connecting", async (_, marker, target) => {
  const missing = (what: string): never => { throw new Error(what) }
  try {
    vi.stubEnv("CONNECTOR_BEHAVIOUR_DATABASE", marker)
    vi.stubEnv("SUPABASE_DB_URL", "postgres://localhost/" + target)
    await expect(database(missing)).rejects.toThrow("pnpm test:connector-behaviour")
    await expect(connection(missing)).rejects.toThrow("pnpm test:connector-behaviour")
  } finally {
    vi.unstubAllEnvs()
  }
})

async function localService() {
  const missing = vi.fn((what: string): never => { throw new Error(what) })
  const local = await connectionService(missing)
  onTestFinished(() => { local.close() })
  function send(path: string, body?: string, method = body ? "POST" : "GET", key = secretKey) {
    const headers = key ? { Authorization: "Bearer " + key } : {}
    return new Promise<number>((resolve, reject) => {
      request(local.serverUrl + path, { method, headers }, res => {
        res.on("end", () => resolve(res.statusCode!)).resume()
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

const integration = JSON.stringify({ unique_key: "ink" })
const ink = JSON.stringify({ provider_config_key: "ink", connection_id: "main" })

it("records requests without recording headers and requires the service bearer", async () => {
  const { send, requests } = await localService()
  expect(await send("/integrations", undefined, "GET", "")).toBe(401)
  expect(await send("/integrations", integration, "POST", "wrong")).toBe(401)
  expect(requests).toEqual([
    { method: "GET", path: "/integrations" },
    { method: "POST", path: "/integrations", body: { unique_key: "ink" } },
  ])
})

it("refuses duplicate integration keys", async () => {
  const { send } = await localService()
  expect(await send("/integrations", integration)).toBe(200)
  expect(await send("/integrations", integration)).toBe(400)
})

it("requires both connection keys and an existing integration", async () => {
  const { send } = await localService()
  expect(await send("/connections", ink)).toBe(400)
  await send("/integrations", integration)
  expect(await send("/connections", '{"provider_config_key":"ink"}')).toBe(400)
  expect(await send("/connections", '{"connection_id":"main"}')).toBe(400)
})

it("removes connections with their integration", async () => {
  const { send } = await localService()
  const path = "/connections/main?provider_config_key=ink"
  await send("/integrations", integration)
  await send("/connections", ink)
  expect(await send(path)).toBe(200)
  expect(await send("/integrations/ink", undefined, "DELETE")).toBe(200)
  expect(await send(path)).toBe(404)
})

const name = "@sample/ink-connector"

it("keeps absent distinct from null and the string absent", () => {
  const changes = compare({ [name]: { a: null } }, { [name]: { b: "absent" } })
  expect(changes).toEqual([
    { connector: name, line: "a", before: null, after: absent },
    { connector: name, line: "b", before: absent, after: "absent" },
  ])
  expect(explain(changes)).toContain('before: absent\n  after: "absent"')
})

it("numbers UUIDs across the earlier save and the recorded action of each attempt", () => {
  const first = "12345678-1234-1234-1234-123456789abc"
  const second = "12345678-1234-1234-1234-123456789def"
  const mask = createMask()
  expect(mask([{ id: first }])).toEqual([{ id: "<id 1>" }])
  expect(mask([second, first, `ids=${first.toUpperCase()}/${second}`]))
    .toEqual(["<id 2>", "<id 1>", "ids=<id 1>/<id 2>"])
  expect(createMask()(second)).toBe("<id 1>")
})

it("masks the sample keys, times and sealed fields", () => {
  const mask = createMask()
  for (const [index, key] of ["first", "second", "third"].entries()) {
    const apiKey = secrets[index]
    expect(mask([false, 0, null, apiKey + " at 2026-01-02T03:04:05.000Z!", sealOpenAIConnectionSecrets({ apiKey })]))
      .toEqual([false, 0, null, `<${key} key> at <time>!`, { apiKey: { __enc: 1, ciphertext: `<sealed ${key} key>`, iv: "<iv>" } }])
  }
  expect(mask({ __enc: 1, ciphertext: "bad", iv: "bad" }))
    .toEqual({ __enc: 1, ciphertext: "<sealed, cannot be opened>", iv: "<iv>" })
})

it("rejects every test secret in plain and encoded forms", () => {
  for (const key of [...secrets, secretKey, process.env.CINATRA_ENCRYPTION_KEY!,
    process.env.BETTER_AUTH_SECRET!, process.env.OPENAI_API_KEY!]) {
    const bytes = Buffer.from(key)
    for (const form of [key, bytes.toString("base64"), bytes.toString("base64url"), bytes.toString("hex")]) {
      expect(() => checkSafe(JSON.stringify(form))).toThrow("test secret")
    }
  }
})

it("allows ordinary words and the database address", () => {
  expect(() => checkSafe("administrator")).not.toThrow()
  expect(() => checkSafe(process.env.SUPABASE_DB_URL!)).not.toThrow()
})

it("names the column holding an unsealed key and allows sealed keys", () => {
  const recording = (key: string) => JSON.stringify({
    database: [{ table: "metadata", row: { value: { apiKey: key } } }],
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

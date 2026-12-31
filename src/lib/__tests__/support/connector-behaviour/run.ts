import { execFileSync, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { bundle, checkInputs, support } from "./bundle"
import { credentials } from "./made-up-keys"
import { changes, connect, databases, installTriggers, type Database } from "./database"
import { checkRaw, leaveOut, numberIds, redact, unusedOf } from "./recording"
import { functionsOf, type Connector, type Step } from "./steps"
import { hostsOf, readJson, serve, addConnection, emptyState, type Answers } from "./service"

type Answer = { status: number; body: string; runId?: string }
type Snapshot = { db: Database; state?: ReturnType<typeof emptyState>; ids?: Map<string, number> }

function queue() {
  const waiting: (() => void)[] = []
  let free = 3
  return async function run<T>(work: () => Promise<T>) {
    if (free) free--
    else await new Promise<void>(resolve => waiting.push(resolve))
    try {
      return await work()
    } finally {
      if (waiting.length) waiting.shift()!()
      else free++
    }
  }
}

export function harness(service: string, list: Record<string, string>, idList: Record<string, string>, answers: Answers) {
  const hosts = hostsOf(answers)
  const used = new Set<string>()
  const clock = Date.parse("2026-01-02T03:04:05.678Z")
  const runId = randomUUID()
  const ids: (string | undefined)[] = []
  function checkId(id?: string) {
    if (id !== runId) throw new Error("ran another bundle")
  }
  const keys = [credentials["first key"], credentials["second key"], credentials["third key"]]
  const pool = databases()
  const enqueue = queue()
  mkdirSync("node_modules/.cache", { recursive: true })
  const out = mkdtempSync(resolve("node_modules/.cache/connector-"))
  const temp = mkdtempSync(join(tmpdir(), "connector-"))
  const cert = join(temp, "cert.pem")
  const key = join(temp, "key.pem")
  const tls = () => ({ cert: readFileSync(cert), key: readFileSync(key) })
  let seed: Snapshot

  async function child(db: Database, env: Record<string, string | undefined>, server?: Awaited<ReturnType<typeof serve>>) {
    const errors = server?.errors ?? []
    const blocked = join(temp, db.name)
    writeFileSync(blocked, "")
    const { PATH, HOME, BETTER_AUTH_URL,
      CINATRA_RUNTIME_MODE, REDIS_URL, SUPABASE_SCHEMA, TZ } = process.env
    const worker = spawn(process.execPath, ["--import", join(support, "lock.mjs"), join(out, "child.mjs")], {
      stdio: ["ignore", "ignore", "pipe", "ipc"],
      env: {
        NODE_ENV: "development", PATH, HOME, TZ, BETTER_AUTH_URL,
        BETTER_AUTH_SECRET: credentials["session secret"], CINATRA_ENCRYPTION_KEY: credentials["encryption key"],
        CINATRA_RUNTIME_MODE, REDIS_URL, SUPABASE_SCHEMA, SUPABASE_DB_URL: db.url,
        CONNECTOR_BEHAVIOUR_DATABASE: db.name, CONNECTION_SERVICE: service, OUTSIDE_HOSTS: hosts.join(), BLOCKED: blocked,
        CINATRA_EXTENSION_DATA_ROOT: join(temp, "data"), NODE_EXTRA_CA_CERTS: cert, NODE_COMPILE_CACHE: join(out, "cc"), ...env,
      },
    })
    let answer: Answer | undefined
    let stderr = ""
    worker.stderr!.setEncoding("utf8").on("data", chunk => { stderr += chunk })
    worker.on("message", (message: Answer) => { answer = message })
    const timer = setTimeout(() => {
      errors.push("had not ended after 60 s")
      worker.kill("SIGKILL")
    }, 60_000)
    const [code] = await once(worker, "close").finally(() => clearTimeout(timer))
    await server?.ended()
    ids.push(answer?.runId)
    if (answer) checkId(answer.runId)
    const refused = readFileSync(blocked, "utf8")
    if (refused) errors.push("Blocked " + refused)
    if (code !== 0 || !answer || errors.length) {
      const message = [...errors, "Child exit " + code + (answer ? "" : " without an answer"), stderr].join("\n")
      throw new Error(redact(message, db.url))
    }
    return { status: answer.status, body: readJson(answer.body) }
  }

  async function setup(connectors: Record<string, Connector>) {
    const names = Object.keys(connectors)
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
      "-subj", "/CN=test", "-addext", "subjectAltName=DNS:api.openai.com,DNS:connection-service.invalid",
      "-keyout", key, "-out", cert,
    ].map(arg => arg.startsWith("subjectAltName=") ? [arg, ...hosts].join(",DNS:") : arg), { stdio: "pipe" })
    const metafile = await bundle(out, runId, functionsOf(connectors))
    checkInputs(metafile, names, service)
    seed = { db: await pool.create() }
    await enqueue(() => child(seed.db, { CLOCK: String(clock), CONNECTORS: names.join(",") }))
    await connect(seed.db, installTriggers)
    return metafile
  }

  function attempt(name: string, written: Step, person = "administrator", from = seed, index = 0, ink?: string) {
    return enqueue(async () => {
      const db = await pool.create(from.db)
      await connect(db, client => client.query("DELETE FROM recording.changes"))
      const step: Step = JSON.parse(JSON.stringify(written).replaceAll("<key>", keys[index]))
      const state = structuredClone(from.state) ?? emptyState()
      // The person has just logged in elsewhere, so the service has the connection before core is told of it.
      // A refused save names one that the service does not have.
      if ("connection" in step) {
        if (index === 2) state.connections.clear()
        else addConnection(state, step.connection)
      }
      const server = await serve(tls(), state, index === 2, answers)
      try {
        const answer = await child(db, {
          CLOCK: String(from === seed ? clock : clock + 3_600_000),
          CONNECTOR: name, STEP: JSON.stringify(step), PERSON: person, INK: ink,
          PLAIN_PORT: server.plain, SECURE_PORT: server.secure,
        }, server)
        const database = await connect(db, changes)
        const result = { answer, requests: server.requests, database }
        checkRaw(result)
        const known = new Map(from.ids)
        server.served.forEach(key => used.add(key))
        for (const entry of [...leaveOut(database, list), ...numberIds(database, idList, known)]) used.add(entry)
        return { db, state: server.state, ids: known, result }
      } finally {
        server.close()
      }
    })
  }

  async function observe(name: string, { save, disconnect }: Connector) {
    const first = attempt(name, save)
    const results = await Promise.allSettled([
      first, attempt(name, save, "member"), attempt(name, save, ""),
      first.then(snapshot => attempt(name, save, "administrator", snapshot, 1)),
      first.then(snapshot => attempt(name, save, "administrator", snapshot, 2)),
      ...(disconnect ? [first.then(snapshot => attempt(name, disconnect, "administrator", snapshot))] : []),
    ])
    const labels = ["first save", "member save", "signed out", "second save", "refused save", "disconnect"]
    const [saved, member, nobody, second, refused, cleared] = results.map((item, index) => {
      if (item.status === "rejected") throw new Error(name + " " + labels[index] + ": " + item.reason)
      return item.value.result
    })
    return {
      administrator: { "first save": saved, "second save": second, "refused save": refused, ...(cleared && { disconnect: cleared }) },
      member: { "first save": member }, "nobody signed in": { "first save": nobody },
    }
  }

  const ink = "@sample/ink-connector"
  const saveInk = { action: "storeInk", body: { token: "<key>" } }
  async function sample(mode: string) {
    const step = mode === "another route" ? { route: "/api/nango/connections/other", body: {}, connection: {} } : saveInk
    return (await attempt(ink, step, "administrator", seed, 0, mode)).result
  }

  async function samplePage(name: string) {
    return (await attempt(ink, { function: name })).result.answer
  }

  async function sampleSaves(mode: string) {
    const [first, member] = await Promise.all(["administrator", "member"].map(person => attempt(ink, saveInk, person, seed, 0, mode)))
    const second = await attempt(ink, saveInk, "administrator", first, 1, mode)
    return { administrator: { "first save": first.result, "second save": second.result }, member: { "first save": member.result } }
  }

  async function close() {
    try { await pool.close() }
    finally {
      for (const dir of [out, temp]) rmSync(dir, { recursive: true, force: true })
    }
  }
  return {
    setup, tls, observe, sample, samplePage, sampleSaves, close, ids, checkId,
    unused: () => unusedOf({ ...list, ...idList, ...answers }, used), scratch: () => pool.create(seed.db),
  }
}

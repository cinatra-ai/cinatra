import { appendFileSync } from "node:fs"
import { createRequire } from "node:module"
import { Socket } from "node:net"
import { mock } from "node:test"

mock.timers.enable({ apis: ["Date"], now: Number(process.env.CLOCK) })

const db = new URL(process.env.SUPABASE_DB_URL)
const database = db.hostname.replace(/^\[|\]$/g, "") + ":" + (db.port || "5432")
const ports = new Map([
  ["api.openai.com:443", process.env.SECURE_PORT],
  ...process.env.OUTSIDE_HOSTS.split(",").map(host => [host + ":443", process.env.SECURE_PORT]),
  ["connection-service.invalid:80", process.env.PLAIN_PORT],
])
const connect = Socket.prototype.connect
Socket.prototype.connect = function (...args) {
  // Node also passes a normalized [options, callback] with a private symbol.
  const normalized = Array.isArray(args[0])
  const first = normalized ? args[0][0] : args[0]
  const options = typeof first === "object" ? first
    : typeof first === "string" && !/^\d+$/.test(first) ? { path: first }
    : { port: first, host: typeof args[1] === "string" ? args[1] : "localhost" }
  const address = options.path ?? (options.host ?? "localhost") + ":" + options.port
  if (options.path == null && address === database) return connect.apply(this, args)
  const port = options.path == null && ports.get(address)
  if (!port) {
    appendFileSync(process.env.BLOCKED, address + "\n")
    queueMicrotask(() => this.destroy(new Error("Blocked " + address)))
    return this
  }
  const local = { ...options, host: "127.0.0.1", port: Number(port) }
  if (normalized) {
    args[0][0] = local
    return connect.apply(this, args)
  }
  const callback = args.at(-1)
  return connect.call(this, local, typeof callback === "function" ? callback : undefined)
}

const { Pool } = createRequire(import.meta.url)("pg")
const acquire = Pool.prototype.connect
Pool.prototype.connect = function (...args) {
  this.options.allowExitOnIdle = true
  return acquire.apply(this, args)
}

import { isUtf8 } from "node:buffer"
import { once } from "node:events"
import { createServer, type IncomingMessage, type RequestListener } from "node:http"
import { createServer as secureServer, type ServerOptions } from "node:https"
import { TLSSocket } from "node:tls"
import type { Duplex } from "node:stream"
import type { AddressInfo } from "node:net"
import { credentials } from "./made-up-keys"
import { libraryHeaders } from "./library-headers"

type Body = Record<string, unknown>

export function readJson<T = unknown>(text: string): T {
  return JSON.parse(text, (_, value, context?: { source?: string }) => {
    if (typeof value === "number") {
      const source = context!.source
      return source === JSON.stringify(value) ? value : { number: source }
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) return value
    // An object that looks like a number kept as written gets a wrapper.
    const [name, ...others] = Object.keys(value)
    return !others.length && (name === "number" || name === "object") ? { object: value } : value
  })
}

export function emptyState() {
  return { integrations: Array<Body>(), connections: new Map<string, Body>() }
}

export function addConnection({ connections }: ReturnType<typeof emptyState>, body: Body) {
  connections.set(JSON.stringify([body.provider_config_key, body.connection_id]), body)
}

// The answers of outside services, by method and address without the query.
export type Answers = Record<string, unknown>
export const hostsOf = (answers: Answers) => [...new Set(Object.keys(answers).map(key => new URL(key.split(" ")[1]).hostname))]
export const answerKey = (method: string, address: string) => method + " " + address.split("?")[0]

const serviceHost = "connection-service.invalid"

/** The host stands in the address, and the other two only say how the body is sent. */
const carried = new Set(["host", "content-length", "transfer-encoding"])
/**
 * The values that the runtime and the client libraries give these headers by themselves. A header with one of them is
 * left out, whoever set it; with another value it comes from the connector and is recorded.
 */
const defaults: Record<string, RegExp> = {
  accept: /^(\*\/\*|application\/json, text\/plain, \*\/\*)$/,
  "accept-encoding": /^((br, )?gzip, deflate|gzip, compress, deflate, br)$/,
  "accept-language": /^\*$/,
  connection: /^(keep-alive|close)$/,
  "sec-fetch-mode": /^cors$/,
  // The client of the connection service names its version and the system.
  "user-agent": /^(node|nango-node-client\/[\w.+-]+ \([^()]*; node\.js\/[\w.+-]+\))$/,
}
const isDefault = (name: string, values: string[] = []) => Object.hasOwn(defaults, name) && values.length === 1 && defaults[name].test(values[0])

export async function serve(tls: ServerOptions, state = emptyState(), refuse = false, outside: Answers = {}) {
  // It answers by itself: the list is read first, so an entry would replace its answer.
  if (hostsOf(outside).includes(serviceHost)) throw new Error("No outside service: " + serviceHost)
  const requests: Record<string, unknown>[] = []
  const errors: string[] = []
  const served = new Set<string>() // the entries of `outside` that were answered
  const refused = { error: { message: "The connection service refused the key." } }

  function answer(method: string, url: URL, authorized: boolean, body?: Body, headers: NodeJS.Dict<string[]> = {}): [number, unknown] {
    const { integrations, connections } = authorized ? state : structuredClone(state)
    const ok: [number, unknown] = [200, { success: true }]
    const absent: [number, unknown] = [404, { error: { message: "Not found" } }]
    // A refused key can stand in the settings of an integration, too.
    if (refuse && body?.credentials) return [400, refused]
    if (url.pathname === "/integrations") {
      if (method === "GET") return [200, { data: integrations }]
      if (method === "POST" && body) {
        if (integrations.some(entry => entry.unique_key === body.unique_key)) return [400, refused]
        integrations.push(body)
        return ok
      }
    }
    if (url.pathname === "/connections" && method === "POST") {
      if (refuse || !body?.connection_id || !body.provider_config_key ||
          !integrations.some(entry => entry.unique_key === body.provider_config_key)) return [400, refused]
      const { provider_config_key, connection_id } = body
      connections.set(JSON.stringify([provider_config_key, connection_id]), body)
      return [200, { connection_id, provider_config_key }]
    }
    // A request to a service in the name of a connection.
    if (url.pathname === "/proxy/oauth2/v3/userinfo" && method === "GET") {
      const key = JSON.stringify([headers["provider-config-key"]?.[0], headers["connection-id"]?.[0]])
      return connections.has(key) ? [200, { sub: "made-up-account", email: "account@example.invalid", email_verified: true }] : absent
    }
    const match = /^\/(integrations|connections)\/([^/]+)$/.exec(url.pathname)
    if (match) {
      const id = decodeURIComponent(match[2])
      if (match[1] === "integrations" && method === "GET") {
        const integration = integrations.find(entry => entry.unique_key === id)
        return integration ? [200, { data: integration }] : absent
      }
      if (match[1] === "integrations" && (method === "PATCH" || method === "DELETE")) {
        const index = integrations.findIndex(entry => entry.unique_key === id)
        if (index < 0) return absent
        if (method === "DELETE") {
          integrations.splice(index, 1)
          for (const [key, connection] of connections) {
            if (connection.provider_config_key === id) connections.delete(key)
          }
        } else integrations[index] = { ...integrations[index], ...body }
        return ok
      }
      if (match[1] === "connections" && url.searchParams.has("provider_config_key")) {
        const key = JSON.stringify([url.searchParams.get("provider_config_key"), id])
        if (method === "GET") return connections.has(key) ? [200, connections.get(key)] : absent
        if (method === "DELETE") return connections.delete(key) ? ok : absent
      }
    }
    throw new Error("Unknown request")
  }

  function site(req: IncomingMessage) {
    const protocol = req.socket instanceof TLSSocket ? "https" : "http"
    return protocol + "://" + req.headersDistinct.host?.[0]
  }

  const used = new WeakSet<Duplex>()
  const handle: RequestListener = async (req, res) => {
    used.add(req.socket)
    const method = req.method!
    const origin = site(req)
    const address = origin + req.url!
    const headers = Object.fromEntries(Object.entries(req.headersDistinct).filter(([key, values]) =>
      !carried.has(key) && !libraryHeaders.has(key) && !isDefault(key, values)))
    const request = { method, address, headers, body: "" as string | { base64: string } }
    requests.push(request)
    try {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk)
      if (req.rawTrailers.length) throw new Error()
      const bytes = Buffer.concat(chunks)
      request.body = isUtf8(bytes) ? bytes.toString() : { base64: bytes.toString("base64") }
      if (method === "GET" && address === "https://api.openai.com/v1/models") {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ data: [{ id: "gpt-5.5" }] }))
        return
      }
      const key = answerKey(method, address)
      if (Object.hasOwn(outside, key)) {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify(outside[key]))
        served.add(key)
        return
      }
      if (origin !== "http://" + serviceHost) throw new Error()
      const authorized = headers.authorization?.[0] === "Bearer " + credentials["service key"]
      const body = typeof request.body === "string" && request.body ? JSON.parse(request.body) : undefined
      const [status, response] = answer(method, new URL(address), authorized, body, headers)
      if (!authorized) {
        res.writeHead(401).end()
        return
      }
      res.writeHead(status, { "content-type": "application/json" })
      res.end(JSON.stringify(response))
    } catch {
      errors.push("No answer for " + method + " " + address)
      res.writeHead(500).end()
    }
  }
  function reject(req: IncomingMessage, socket: Duplex) {
    used.add(socket)
    const address = req.method === "CONNECT" ? req.url : site(req) + req.url
    errors.push("No answer for " + req.method + " " + address)
    socket.destroy()
  }

  const https = secureServer(tls, handle)
  https.on("tlsClientError", (error: NodeJS.ErrnoException) => {
    errors.push("A connection without a request: " + error.code)
  })
  const servers = [createServer(handle), https]
  for (const server of servers) {
    server.maxHeadersCount = 0 // No limit: Node's default ends at 2,000 headers.
    server.on(server === https ? "secureConnection" : "connection", (socket: Duplex) => {
      socket.once("close", () => { if (!used.has(socket)) errors.push("A connection without a request") })
    })
    server.on("connect", reject)
    server.on("upgrade", reject)
    server.on("checkExpectation", handle)
    server.on("clientError", (error: NodeJS.ErrnoException, socket: Duplex) => {
      if (error.code?.startsWith("HPE_") && used.has(socket)) errors.push("Unreadable request: " + error.code)
      socket.destroy()
    })
  }
  // The process is gone, so its connections end by themselves.
  const ended = () => Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))))
  function close() {
    for (const server of servers) {
      server.close()
      server.closeAllConnections()
    }
  }
  try {
    const [plain, secure] = await Promise.all(servers.map(async server => {
      server.listen(0, "127.0.0.1")
      await once(server, "listening")
      return String((server.address() as AddressInfo).port)
    }))
    return { plain, secure, requests, errors, served, state, ended, close }
  } catch (error) {
    close()
    throw error
  }
}

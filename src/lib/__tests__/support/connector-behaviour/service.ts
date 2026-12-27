import { once } from "node:events"
import { createServer, type RequestListener } from "node:http"
import { createServer as secureServer, type ServerOptions } from "node:https"
import { TLSSocket } from "node:tls"
import type { AddressInfo } from "node:net"
import { randomBytes } from "node:crypto"

export const secretKey = "service_" + randomBytes(32).toString("hex")
type Body = Record<string, unknown>
type Parameter = string | null

export function readJson<T = unknown>(text: string, record = true): T {
  return JSON.parse(text, (_, value, context?: { source?: string }) => {
    if (!record || typeof value !== "number") return value
    const source = context!.source
    return source === JSON.stringify(value) ? value : { number: source }
  })
}

export function query(raw: string) {
  const groups = new Map<string, Parameter[]>()
  for (const pair of raw.split("&")) {
    const equal = pair.indexOf("=")
    const key = equal < 0 ? pair : pair.slice(0, equal)
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key)!.push(equal < 0 ? null : pair.slice(equal + 1))
  }
  return Object.fromEntries([...groups.keys()].sort().map(key => {
    const values = groups.get(key)!
    return [key, values.length === 1 ? values[0] : values]
  }))
}

export function emptyState() {
  return { integrations: Array<Body>(), connections: new Map<string, Body>() }
}

const ignored = new Set(["host", "connection", "content-length", "user-agent",
  "accept-encoding", "accept-language", "sec-fetch-mode"])

export async function serve(tls: ServerOptions, state = emptyState(), refuse = false) {
  const requests: Record<string, unknown>[] = []
  const errors: string[] = []
  const refused = { error: { message: "The connection service refused the key." } }

  function answer(method: string, url: URL, authorized: boolean, body?: Body): [number, unknown] {
    const { integrations, connections } = authorized ? state : structuredClone(state)
    const ok: [number, unknown] = [200, { success: true }]
    const absent: [number, unknown] = [404, { error: { message: "Not found" } }]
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
    const match = /^\/(integrations|connections)\/([^/]+)$/.exec(url.pathname)
    if (match) {
      const id = decodeURIComponent(match[2])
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

  const handle: RequestListener = async (req, res) => {
    const method = req.method!
    const [path, ...search] = req.url!.split("?")
    const protocol = req.socket instanceof TLSSocket ? "https" : "http"
    const origin = protocol + "://" + req.headers.host
    const address = origin + path
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([key]) => !ignored.has(key)))
    const request = { method, address, query: search.length ? query(search.join("?")) : {}, headers, body: null as unknown }
    requests.push(request)
    try {
      let raw = ""
      for await (const chunk of req.setEncoding("utf8")) raw += chunk
      if (raw) {
        try { request.body = readJson(raw) }
        catch { request.body = raw }
      }
      if (method === "GET" && address === "https://api.openai.com/v1/models") {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ data: [{ id: "gpt-5.5" }] }))
        return
      }
      if (origin !== "http://connection-service.invalid") throw new Error()
      const authorized = headers.authorization === "Bearer " + secretKey
      const [status, response] = answer(method, new URL(req.url!, origin), authorized, raw ? readJson<Body>(raw, false) : undefined)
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
  const servers = [createServer(handle), secureServer(tls, handle)]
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
    return { plain, secure, requests, errors, state, close }
  } catch (error) {
    close()
    throw error
  }
}

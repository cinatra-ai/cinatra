import { randomBytes } from "node:crypto"
import { createServer } from "node:http"

export const secretKey = "service_" + randomBytes(32).toString("hex")
type Body = Record<string, unknown>
type RecordedRequest = { method: string; path: string; query?: Record<string, string | string[]>; body?: Body | string }
export async function connectionService(missing: (what: string) => never) {
  const requests: RecordedRequest[] = []
  const integrations: Body[] = []
  const connections = new Map<string, Body>()
  const refused = { error: { message: "The connection service refused the key." } }
  let refuse = false

  function answer(method: string, url: URL, body?: Body): [number, unknown] {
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

  const server = createServer(async (req, res) => {
    const request: RecordedRequest = { method: req.method!, path: req.url! }
    requests.push(request)
    try {
      const url = new URL(request.path, "http://localhost")
      request.path = url.pathname
      const params = url.searchParams
      if (params.size) {
        request.query = Object.fromEntries(Array.from(new Set(params.keys()), key => {
          const values = params.getAll(key)
          return [key, values.length === 1 ? values[0] : values]
        }))
      }
      let raw = ""
      for await (const chunk of req.setEncoding("utf8")) raw += chunk
      let body: Body | undefined
      const authorized = req.headers.authorization === `Bearer ${secretKey}`
      if (raw) {
        request.body = raw
        try {
          body = JSON.parse(raw)
          request.body = body
        } catch (error) {
          if (authorized) throw error
        }
      }
      if (!authorized) {
        res.writeHead(401).end()
        return
      }
      const [status, response] = answer(request.method, url, body)
      res.writeHead(status, { "content-type": "application/json" })
      res.end(JSON.stringify(response))
    } catch (error) {
      try {
        missing(request.method + " " + req.url + ": " + String(error))
      } catch (fault) {
        res.writeHead(500).end(String(fault))
      }
    }
  })
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Missing test port")
  return {
    serverUrl: "http://127.0.0.1:" + address.port, requests,
    close: () => server.close(),
    reset() { integrations.length = requests.length = 0; connections.clear(); refuse = false },
    refuse() { refuse = true },
  }
}

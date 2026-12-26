import { createServer } from "node:http"

type Body = Record<string, unknown>
export async function connectionService(missing: (what: string) => never) {
  const requests: { method: string; path: string; body?: Body }[] = []
  const integrations: Body[] = []
  const connections = new Map<string, Body>()
  const refused = { error: { message: "The connection service refused the key." } }
  let refuse = false

  function answer(method: string, path: string, body?: Body): [number, unknown] {
    const url = new URL(path, "http://localhost")
    const ok: [number, unknown] = [200, { success: true }]
    const absent: [number, unknown] = [404, { error: { message: "Not found" } }]
    if (url.pathname === "/integrations") {
      if (method === "GET") return [200, { data: integrations }]
      if (method === "POST" && body) {
        integrations.push(body)
        return ok
      }
    }
    if (url.pathname === "/connections" && method === "POST" && body) {
      if (refuse) return [400, refused]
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
        if (method === "DELETE") integrations.splice(index, 1)
        else integrations[index] = { ...integrations[index], ...body }
        return ok
      }
      if (match[1] === "connections" && url.searchParams.has("provider_config_key")) {
        const key = JSON.stringify([url.searchParams.get("provider_config_key"), id])
        if (method === "GET") return connections.has(key) ? [200, connections.get(key)] : absent
        if (method === "DELETE") return connections.delete(key) ? ok : absent
      }
    }
    return missing(method + " " + path)
  }

  const server = createServer(async (req, res) => {
    try {
      let raw = ""
      for await (const chunk of req.setEncoding("utf8")) raw += chunk
      const method = req.method!, path = req.url!
      const body: Body | undefined = raw ? JSON.parse(raw) : undefined
      requests.push(raw ? { method, path, body } : { method, path })
      const [status, response] = answer(method, path, body)
      res.writeHead(status, { "content-type": "application/json" })
      res.end(JSON.stringify(response))
    } catch (error) {
      res.writeHead(500).end(String(error))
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

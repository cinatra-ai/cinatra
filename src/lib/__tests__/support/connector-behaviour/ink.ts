import { once } from "node:events"
import { Agent, get, request } from "node:http"
import { createConnection } from "node:net"
import { permanentRedirect, redirect, RedirectType } from "next/navigation"
import { requireExtensionAction } from "@cinatra-ai/sdk-extensions"
import type { ExtensionHostContext, HostConnectorConfigService, NormalizedExtensionRecord } from "@cinatra-ai/sdk-extensions"
import { credentials as keys } from "./made-up-keys"
import { headers as requestHeaders } from "./headers"
import { connect, freshDatabase } from "./database"

const name = "@sample/ink-connector"
export const answers = { "GET https://api.ink.invalid/v1/account": { name: "Made-up account" } }
export const record: NormalizedExtensionRecord = {
  packageName: name, scope: "sample", kind: "connector", version: "1.0.0", sourceDir: "", serverEntry: "./register",
  hasOas: false, hasMcpModule: false, hasSetupPage: false, hasSettingsPage: false, uiSurface: null,
  configSchema: null, requestedHostPorts: ["capabilities", "ui", "authSession"], providesExternalMcpToolbox: false,
  sdkAbiRange: null, dependencies: [], displayName: "Ink", logo: null,
  accessConfig: { formatVersion: 1, access: { scope: { only: "admin" } } },
}

/** What the functions of a page of its own end with. */
export const pageFunctions: Record<string, (input: unknown) => Promise<unknown>> = {
  "what it gets": async input => ({ got: String(input) }),
  "a text": async () => ({ status: "connected" }),
  "an undefined field": async () => ({ error: undefined }),
  "an object of a class": async () => new (class Ink { color = "blue" })(),
  "a move": async () => redirect("/ink"),
  "a move that replaces": async () => redirect("/ink", RedirectType.replace),
  "a lasting move": async () => permanentRedirect("/ink"),
}

export function register({ ui, capabilities }: ExtensionHostContext) {
  const service = capabilities.resolveProviders("nango-system")[0].impl
  const config = capabilities.resolveProviders("@cinatra-ai/host:connector-config")[0].impl as HostConnectorConfigService
  const mode = process.env.INK
  const changed = mode === "changed"
  const url = "http://connection-service.invalid"
  const headers = { authorization: "Bearer " + keys["service key"] }

  ui.registerAction({ id: "storeInk", async handler(input) {
    const credentials = { apiKey: (input as { token: string }).token }
    const providerConfigKey = "ink"
    // The kept modes also save the connection in core: for the workspace, as a personal one, and at the second save
    // under a new id beside the first connection (`multiple`; without it core puts the new one in its place in the list).
    // "kept for all" does not ask who saves.
    const kept = ["kept", "kept personal", "kept anew", "kept for all"].includes(mode!)
    if (kept && mode !== "kept for all") await requireExtensionAction(name, "manage")
    const again = kept && config.read("ink", null) !== null
    const connectionId = mode === "kept anew" && again ? "ink-again" : "ink-main"
    await service.ensureNangoIntegration({ providerConfigKey, provider: "ink", displayName: changed ? "Paper" : "Ink" })
    if (mode === "same" || changed) {
      if (!changed) config.read("ink", null)
      const response = await fetch(url + "/connections", {
        method: "POST",
        headers: { ...headers, "content-type": "application/json", ...(changed && { "x-ink": "paper" }) },
        body: JSON.stringify({ provider_config_key: providerConfigKey, connection_id: connectionId, credentials }),
      })
      await response.json()
      if (!response.ok) throw new Error("Import failed")
    } else {
      await service.importNangoConnection({ providerConfigKey, connectionId, credentials })
    }
    if (kept) {
      const scope = mode === "kept personal" ? "user" as const : "app" as const
      await service.saveNangoConnectionRecord("ink" as never, { providerConfigKey, connectionId }, { scope, userId: "administrator", multiple: mode === "kept anew" })
    }
    const at = new Date().toISOString()
    config.write("ink", {
      color: "blue", at: changed ? at.replace("Z", "000Z") : at,
      ...(mode === "key in a row" && credentials),
      ...(mode === "key as ciphertext" && { apiKey: { __enc: 1, ciphertext: credentials.apiKey, iv: "x" } }),
    })
    await connect(freshDatabase(), client =>
      client.query("INSERT INTO cinatra.notifications (id, created_at, metadata) VALUES ($1, NULL, $2::jsonb)", [again ? "ink-again" : "ink", changed ? "null" : null]))
    // The process closes this channel only after it has sent the route's answer.
    if (changed) process.once("disconnect", () => {
      void fetch(url + "/integrations", { headers })
      config.write("ink", { color: "red" })
    })
    if (mode === "elsewhere") {
      await new Promise<void>((resolve, reject) => {
        get("http://ink.invalid/check", { agent: new Agent() }, res => {
          res.resume()
          resolve()
        }).on("error", reject)
      }).catch(() => undefined)
    }
    const account = "https://api.ink.invalid/v1/account"
    if (mode?.startsWith("account")) {
      const version = mode === "account, newer library" ? "2.0.0" : "1.0.0"
      const response = await fetch(account + (mode === "account, other page" ? "/other" : "?fields=name"), {
        headers: {
          ...(mode === "account, other headers" && { "accept-language": "fr", "user-agent": "ink/1" }),
          "x-api-key": credentials.apiKey, "x-ink": "blue", "x-stainless-retry-count": "0",
          // Written out here, and not taken from the list that leaves them out.
          "x-goog-api-client": version, "x-stainless-arch": version, "x-stainless-lang": version, "x-stainless-os": version,
          "x-stainless-package-version": version, "x-stainless-runtime": version, "x-stainless-runtime-version": version,
        },
      })
      return await response.json()
    }
    if (mode === "unknown") {
      await fetch(url + "/unknown", { headers }).then(response => response.json()).catch(() => undefined)
    }
    if (mode === "session") {
      const cookie = (await requestHeaders()).get("cookie")!
      await fetch(url + "/integrations", { headers: { ...headers, "x-session": cookie } })
    }
    if (mode === "tunnel") {
      await new Promise<void>(resolve => {
        request(url, { method: "CONNECT", path: "connection-service.invalid:80" })
          .on("error", () => resolve()).end()
      })
    }
    if (mode === "silent connection") {
      const socket = createConnection({ host: "connection-service.invalid", port: 80 })
      await once(socket, "connect")
      socket.unref()
    }
    return { flag: changed ? "false" : false, ...(mode === "key in the answer" && credentials) }
  } })
}

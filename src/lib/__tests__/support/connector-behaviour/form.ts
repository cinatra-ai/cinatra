import { act, createElement } from "react"
import { createRoot } from "react-dom/client"
import { vi } from "vitest"
import { SchemaConfigConnectorForm } from "@/components/extensions/schema-config-connector-form"
import { POST } from "@/app/api/extensions/[installId]/actions/[actionId]/route"
import { resolveSchemaConfigInitialValues } from "@/lib/extension-config-hydration"
import { parseSchemaConfig, type ConnectorActionRole } from "@/lib/extension-schema-config"
import { resolveExtensionUiAction } from "@/lib/extension-ui-registry"
import "@/lib/connector-readiness.server"
import { hasConnectorReadinessProbe, resolveConnectorBadgeState } from "@/lib/connectors-registry.server"
import type { ActorContext } from "@/lib/authz/actor-context"

// Keep unrelated host probes and install discovery out of the readiness import.
vi.mock("@/lib/extension-install-resolution", () => ({}))
vi.mock("@/lib/nango-system", () => ({}))
vi.mock("@/lib/connector-client-providers", () => ({}))
vi.mock("@/lib/widget-auth-provider", () => ({}))
vi.mock("@/lib/better-auth-oauth-client", () => ({}))
vi.mock("@/lib/external-mcp-registry", () => ({}))
vi.mock("@cinatra-ai/google-oauth-connection", () => ({}))

vi.mock("next/navigation", async importOriginal => ({
  ...await importOriginal<typeof import("next/navigation")>(), useRouter: () => ({ refresh() {} }),
}))
vi.mock("@/lib/extensions", () => ({}))
vi.mock("@/lib/auth-session", () => ({ getAuthSession: async () => ({}) }))
const installId = "sample-install"
let packageName: string
let administrator: ActorContext
vi.mock("@/lib/extension-host-actor", () => ({ resolveExtensionActorContext: async () => administrator }))
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionById: async (id: string) => id !== installId ? null : ({
    id, packageName, status: "active", kind: "connector",
    ownerLevel: "organization", ownerId: administrator.organizationId, organizationId: administrator.organizationId,
  }),
}))
vi.mock("@cinatra-ai/extensions/permissions-store", () => ({
  readExtensionAccessPolicy: async () => null,
  readExtensionCoOwners: async () => [],
  readExtensionInstalledBy: async () => null,
}))

const notices = vi.hoisted(() => [] as { kind: string; text: string }[])
vi.mock("@/lib/cinatra-toast", () => {
  const show = (kind: string) => (text: string) => { notices.push({ kind, text }) }
  const toast = Object.assign(show("plain"), {
    message: show("plain"), success: show("success"), error: show("error"),
    warning: show("warning"), info: show("info"),
  })
  return { toast, cinatraToast: toast }
})

export type Pressed = { "key field": string; save: string; disconnect: string }

function singleOrList<T>(values: T[]) {
  return values.length === 1 ? values[0] : values
}

function lines(value: unknown, key = ""): string[] {
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value)
    if (!entries.length) return [Array.isArray(value) ? "[]" : "{}"]
    return entries.flatMap(([name, child]) => lines(child, name).map(line => name + ": " + line))
  }
  if ((key === "message" || key === "error") && typeof value === "string") {
    return [value + (notices.some(n => n.text.includes(value)) ? ", shown" : ", not shown")]
  }
  return [String(value)]
}

export function setupForm(name: string, schema: unknown, pressed: Pressed) {
  packageName = name
  const parsed = parseSchemaConfig(schema)
  if (!parsed.ok) throw new Error(name + ": " + parsed.errors.join(", "))
  const surface = structuredClone(parsed.surface)
  const groups = [surface.fields, ...surface.tabs?.map(t => t.fields) ?? []]
  const fields = groups.flat()
  const keyField = fields.find(f => f.kind === "secret" && f.key === pressed["key field"])
  if (!keyField) throw new Error(`${name}: the form has no field ${pressed["key field"]}.`)
  function action(id: string) {
    const field = fields.find(f => f.kind === "named-action" && f.actionId === id)
    if (field?.kind !== "named-action") throw new Error(`${name}: the form has no action ${id}.`)
    // Relabel only the first matching field, on the same copy activate() searches.
    let label = "test action " + id
    while (fields.some(f => f.label === label)) label += "_"
    field.label = label
    return field
  }
  const buttons = { connect: action(pressed.save), disconnect: action(pressed.disconnect) }
  const probe = fields.find(f => f.kind === "status-probe")

  const press = async (admin: ActorContext, role: ConnectorActionRole, secret?: string) => {
    administrator = admin
    const field = buttons[role]
    const props = { surface, installId, packageName: name }
    const container = document.body.appendChild(document.createElement("div"))
    const root = createRoot(container)
    const external = globalThis.fetch
    const pending: Promise<Response>[] = []
    let input: unknown
    const calls: { outcome: string; status: number; reply: unknown }[] = []
    async function route(url: string, init: RequestInit) {
      const actionId = decodeURIComponent(url.split("/").pop()!)
      const { method, headers, body } = init
      const request = new Request(new URL(url, "http://localhost"), { method, headers, body })
      const responsePromise = POST(request, { params: Promise.resolve({ installId, actionId }) })
      if (actionId !== field.actionId) return responsePromise
      const index = calls.length++
      if (!index) input = JSON.parse(String(body))
      const response = await responsePromise
      calls[index] = {
        outcome: response.ok ? "done" : "refused", status: response.status, reply: await response.clone().json(),
      }
      return response
    }
    vi.stubGlobal("fetch", (url: RequestInfo | URL, init?: RequestInit) => {
      if (typeof url !== "string" || !url.startsWith(`/api/extensions/${installId}/actions/`) ||
          init?.method !== "POST") return external(url, init)
      const result = route(url, init)
      pending.push(result)
      return result
    })
    async function flush() {
      while (pending.length) await act(async () => { await Promise.all(pending.splice(0)) })
    }
    async function open(key: string) {
      const status = probe && resolveExtensionUiAction(name, probe.actionId)
      const initialConnected = hasConnectorReadinessProbe(name)
        ? (await resolveConnectorBadgeState(name, { userId: admin.principalId })).connected
        : status ? await status.handler({}).then(() => true, () => false) : false
      const initialValues = await resolveSchemaConfigInitialValues(props, { resolveAction: resolveExtensionUiAction })
      await act(async () => root.render(createElement(SchemaConfigConnectorForm, {
        key, ...props, initialConnected, initialValues,
        isAdmin: admin.platformRole === "platform_admin", omitFieldKinds: ["status-probe"],
      })))
      await flush()
    }
    // Setup and Sharing precede the declared tabs. All panels stay mounted.
    async function activate(target: typeof fields[number]) {
      const group = groups.findIndex(g => g.includes(target))
      const tab = container.querySelectorAll<HTMLButtonElement>('[role="tab"]')[group ? group + 1 : 0]
      if (!tab) throw new Error(name + " has no tab for " + target.kind)
      if (tab.dataset.state !== "active") {
        await act(async () => {
          tab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }))
          tab.click()
        })
        await flush()
      }
      const panel = container.querySelector('[role="tabpanel"][data-state="active"]')
      if (!panel || tab.getAttribute("aria-controls") !== panel.id) throw new Error(name + " cannot open " + target.kind)
      return panel
    }
    function keyInput(parent: ParentNode) {
      const matches = [...parent.querySelectorAll<HTMLInputElement>('input[type="password"]')]
        .filter(el => el.name === pressed["key field"])
      if (matches.length !== 1) throw new Error(`${name}: the form has no field ${pressed["key field"]}.`)
      return matches[0]
    }
    function buttonFor(parent: ParentNode, action: typeof field) {
      const matches = [...parent.querySelectorAll("button")].filter(b =>
        b.textContent === action.label && (!action.role || b.dataset.testid === "connector-" + action.role))
      if (matches.length !== 1) throw new Error(`${name}: the form has no action ${action.actionId}.`)
      return matches[0]
    }
    function visibleState() {
      const connection = buttons.disconnect.role
        ? buttonFor(container, buttons.disconnect).disabled ? "not connected" : "connected"
        : "the form shows no connection state"
      const value = keyInput(container).value
      return [connection, !value ? "the key field is empty" :
        value === secret ? "the key field still holds the key" : "the key field contains another value"]
    }
    async function finish(details: Record<string, unknown>) {
      const immediate = visibleState()
      await open("reopened")
      return { input, report: { ...details, "the form then shows": immediate, "opened again, the form shows": visibleState() } }
    }
    try {
      await open("initial")
      if (secret) {
        const el = keyInput(await activate(keyField))
        el.value = secret
        el.dispatchEvent(new Event("input", { bubbles: true }))
      }
      const button = buttonFor(await activate(field), field)
      if (button.disabled) {
        input = { [pressed["key field"]]: keyInput(container).value }
        return await finish({ button: "off" })
      }
      notices.splice(0)
      await act(async () => button.click())
      if (field.role === "disconnect" || (!field.role && field.confirm)) {
        const id = field.role ? "connector-disconnect-confirm" : "named-action-confirm"
        const confirm = document.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)
        if (!confirm) throw new Error(name + " has no confirmation for " + role)
        await act(async () => confirm.click())
      }
      await flush()
      if (!calls.length) throw new Error(name + " received no answer for " + role)
      if (!notices.length) throw new Error(name + " expected a toast for " + role)
      return await finish({
        "answered as": singleOrList(calls.map(call => call.outcome)),
        answer: singleOrList(calls.map(({ status, reply }) => ["status " + status, ...lines(reply)])),
        "message shown": singleOrList(notices.map(n => n.text)),
        "kind of message": singleOrList(notices.map(n => n.kind)),
      })
    } finally {
      act(() => root.unmount())
      container.remove()
      vi.stubGlobal("fetch", external)
    }
  }
  return { buttons, press }
}

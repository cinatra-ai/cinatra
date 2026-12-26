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

export function setupForm(name: string, schema: unknown, admin: ActorContext) {
  packageName = name
  administrator = admin
  const parsed = parseSchemaConfig(schema)
  if (!parsed.ok) throw new Error(name + ": " + parsed.errors.join(", "))
  const { surface } = parsed
  const actions = surface.fields.filter(f => f.kind === "named-action")
  function choose(role: ConnectorActionRole) {
    const tagged = actions.filter(f => f.role === role)
    const candidates = tagged.length ? tagged : actions.filter(f => !f.role && !!f.confirm === (role === "disconnect"))
    if (candidates.length !== 1) throw new Error(name + " needs exactly one setup action for " + role)
    return candidates[0]
  }
  const buttons = { connect: choose("connect"), disconnect: choose("disconnect") }
  const probe = [surface.fields, ...surface.tabs?.map(t => t.fields) ?? []]
    .flat().find(f => f.kind === "status-probe")

  async function press(role: ConnectorActionRole, secret?: string) {
    const field = buttons[role]
    const props = { surface, installId, packageName: name }
    // Without a host registration, use the same success signal as the setup card.
    const status = probe && resolveExtensionUiAction(name, probe.actionId)
    const initialConnected = hasConnectorReadinessProbe(name)
      ? (await resolveConnectorBadgeState(name, { userId: admin.principalId })).connected
      : status ? await status.handler({}).then(() => true, () => false) : false
    const initialValues = await resolveSchemaConfigInitialValues(props, { resolveAction: resolveExtensionUiAction })
    const container = document.body.appendChild(document.createElement("div"))
    const root = createRoot(container)
    const external = globalThis.fetch
    const pending: Promise<Response>[] = []
    let input: unknown
    let reason: unknown
    async function route(url: string, init: RequestInit) {
      const actionId = decodeURIComponent(url.split("/").pop()!)
      const { method, headers, body } = init
      const request = new Request(new URL(url, "http://localhost"), { method, headers, body })
      const response = await POST(request, { params: Promise.resolve({ installId, actionId }) })
      if (actionId === field.actionId) {
        input = JSON.parse(String(init.body))
        const reply = await response.clone().json()
        reason = reply.error ?? reply.result?.message ?? reply.result?.error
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
    try {
      await act(async () => root.render(createElement(SchemaConfigConnectorForm, {
        ...props, initialConnected, initialValues,
        isAdmin: admin.platformRole === "platform_admin", omitFieldKinds: ["status-probe"],
      })))
      await flush()
      const panel = container.querySelector('[role="tabpanel"][data-state="active"]')
      if (!panel) throw new Error(name + " has no active setup panel")
      if (secret) {
        for (const el of panel.querySelectorAll<HTMLInputElement>('input[type="password"]')) {
          el.value = secret
          el.dispatchEvent(new Event("input", { bubbles: true }))
        }
      }
      const matches = [...panel.querySelectorAll("button")].filter(b =>
        field.role ? b.dataset.testid === "connector-" + role : b.textContent === field.label)
      if (matches.length !== 1) throw new Error(name + " cannot identify the " + role + " button")
      const [button] = matches
      if (button.disabled) return { input, report: { outcome: "the button is off" } }
      notices.splice(0)
      await act(async () => button.click())
      if (field.role === "disconnect" || (!field.role && field.confirm)) {
        const id = field.role ? "connector-disconnect-confirm" : "named-action-confirm"
        const confirm = document.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)
        if (!confirm) throw new Error(name + " has no confirmation for " + role)
        await act(async () => confirm.click())
      }
      await flush()
      if (notices.length !== 1) throw new Error(name + " expected one toast for " + role)
      const [{ kind, text }] = notices
      return { input, report: {
        outcome: kind === "error" ? "failed" : kind === "warning" ? "done, with a warning" : "done",
        "message shown": text, "kind of message": kind,
        ...(typeof reason === "string" && reason && !text.includes(reason) ? { "reason not shown": reason } : {}),
      } }
    } finally {
      act(() => root.unmount())
      container.remove()
      vi.stubGlobal("fetch", external)
    }
  }
  return { buttons, press }
}

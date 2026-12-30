import "next/dist/server/node-environment-baseline"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { ExtensionHostContext } from "@cinatra-ai/sdk-extensions"
import { actionAsyncStorage } from "next/dist/server/app-render/action-async-storage.external"
import { credentials } from "./made-up-keys"
import { signIn } from "./headers"
import { connect, freshDatabase } from "./database"
import * as ink from "./ink"
import { pageAnswer } from "./page-answer"
import type { Step } from "./steps"

async function main() {
  const db = freshDatabase()
  const seed = !process.env.STEP
  if (seed) await connect(db, async client => {
    await client.query(readFileSync("tests/e2e/rbac/fixtures/public-schema.sql", "utf8"))
    const now = new Date()
    await client.query(`
      INSERT INTO public."user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
      SELECT id, id, id || '@example.invalid', true, $1, $1 FROM unnest(ARRAY['administrator','member']) AS people(id)
    `, [now])
    await client.query(`
      INSERT INTO public.organization (id, name, slug, "createdAt") VALUES ('sample','Sample','sample',$1)
    `, [now])
    await client.query(`
      INSERT INTO public.member (id, "userId", "organizationId", role, "createdAt")
      VALUES ('m1','administrator','sample','admin',$1), ('m2','member','sample','member',$1)
    `, [now])
    await client.query(`
      INSERT INTO public.session (id, token, "userId", "expiresAt", "createdAt", "updatedAt", "activeOrganizationId")
      SELECT id, token, id, $4, $3, $3, 'sample'
      FROM (VALUES ('administrator', $1), ('member', $2)) AS people(id, token)
    `, [credentials["administrator session"], credentials["member session"], now, new Date(Date.now() + 86_400_000)])
  })
  signIn(process.env.PERSON)
  await import("@/lib/register-host-connector-services")
  await import("@/lib/register-extension-action-guard")
  await import("@/lib/register-extension-connector-config-store")
  const { createExtensionHostContext } = await import("@/lib/extension-host-context")
  const { POST } = await import("@/app/api/extensions/[installId]/actions/[actionId]/route")
  const generated = await import("@/lib/generated/extensions.server")
  const { STATIC_EXTENSION_MANIFEST: manifest, GENERATED_CONNECTOR_CONNECTION_DECLARATIONS: declarations } = generated
  const sample = ink.record.packageName
  manifest[sample] = ink.record
  generated.STATIC_EXTENSION_RECORDS.push(ink.record)
  declarations[sample] = { connectionKeys: ["ink"] }
  const install = (name: string) => name.replace("/", "-").slice(1)

  if (seed) {
    const { ensurePostgresSchema } = await import("@/lib/postgres-schema-init")
    ensurePostgresSchema()
    const { getAuthSession } = await import("@/lib/auth-session")
    for (const id of ["administrator", "member"]) {
      signIn(id)
      if ((await getAuthSession())?.user.id !== id) throw new Error("No session for " + id)
    }
    const lifecycle = await import("@cinatra-ai/extensions/lifecycle-primitive")
    const { staticBundleAnchorSource } = await import("@cinatra-ai/extensions/static-bundle-anchor")
    const { parseConnectorAccessConfig } = await import("@cinatra-ai/sdk-extensions/access-config")
    const opts = { actor: { source: "connector-behaviour" }, reason: "Seed connector fixture" }
    for (const name of [...process.env.CONNECTORS!.split(","), sample]) {
      const record = manifest[name]
      if (record?.kind !== "connector" || (name !== sample && !existsSync(join(record.sourceDir, "package.json")))) {
        throw new Error("Connector not installed: " + name)
      }
      const id = install(name)
      await lifecycle.installExtensionManifest({
        id, packageName: name, ownerLevel: "workspace", ownerId: "__platform__", organizationId: null,
        kind: "connector", source: staticBundleAnchorSource(name, record.version ?? "0.0.0"),
        requiredInProd: false, dependencies: [], manifestHash: null,
      }, opts)
      const access = record.accessConfig == null ? null : parseConnectorAccessConfig(record.accessConfig, { packageName: name })
      await lifecycle.recordExtensionAccessDeclaration(id, access, opts)
      await lifecycle.recordExtensionConnectorConnectionDeclaration(id, declarations[name] ?? null, opts)
    }
    const { writeConnectorConfigToDatabase } = await import("@/lib/database")
    writeConnectorConfigToDatabase("nango", { secretKey: credentials["service key"], serverUrl: "http://connection-service.invalid" })
    return { status: 200, body: "null" }
  }

  const connector = process.env.CONNECTOR!
  const { isDegradedExtensionLoad } = await import("@/lib/extension-load-guard")
  for (const name of [process.env.CONNECTION_SERVICE!, connector]) {
    const record = manifest[name]
    const entry = name === sample ? ink : await generated.GENERATED_EXTENSION_SERVER_ENTRIES[name]?.load()
    // A connector may have functions of its page only.
    if (!record.serverEntry) continue
    if (!entry || isDegradedExtensionLoad(entry)) throw new Error("Could not load " + name)
    const { register } = entry as { register(ctx: ExtensionHostContext): void | Promise<void> }
    await register(createExtensionHostContext(name, record.requestedHostPorts,
      { envOverrides: record.envOverrides, resolution: record.resolution }, { imageCode: true }))
  }
  const step: Step = JSON.parse(process.env.STEP!)
  if ("function" in step) return callFunction(connector + "/" + step.function, step)
  const post = (path: string) => new Request("http://localhost" + path, { method: "POST", body: JSON.stringify(step.body) })
  if ("route" in step) {
    if (step.route !== "/api/nango/connections/save") throw new Error("No such route in this test: " + step.route)
    const { POST: save } = await import("@/app/api/nango/connections/save/route")
    const response = await save(post(step.route))
    return { status: response.status, body: await response.text() }
  }
  const installId = install(connector)
  const actionId = step.action
  const request = post(`/api/extensions/${installId}/actions/${actionId}`)
  const response = await POST(request, { params: Promise.resolve({ installId, actionId }) })
  return { status: response.status, body: await response.text() }
}

/**
 * Calls a function of a connector's own page with a form, as the page does. Such a function is a server action, in which
 * the framework takes another kind of move for one that names none.
 */
async function callFunction(name: string, step: Extract<Step, { function: string }>) {
  const { functions } = await import("connector-functions")
  const form = new FormData()
  for (const [field, value] of Object.entries(step.form ?? {})) form.set(field, value)
  const run = name.startsWith(ink.record.packageName + "/") ? ink.pageFunctions[step.function] : await functions[name]()
  return actionAsyncStorage.run({ isAction: true }, () => pageAnswer(() => run(form)))
}

declare const __CONNECTOR_RUN_ID__: string
main().then(answer => process.send!({ ...answer, runId: __CONNECTOR_RUN_ID__ }), error => {
  console.error(error)
  process.exitCode = 1
}).finally(() => process.disconnect())

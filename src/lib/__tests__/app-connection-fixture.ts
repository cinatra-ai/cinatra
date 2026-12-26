import { expect, vi } from "vitest";
import { NANGO_SYSTEM_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";
import { createExtensionHostContext } from "@/lib/extension-host-context";
import { __resetCapabilityRegistry, registerCapabilityProvider } from "@/lib/extension-capabilities-registry";

export const packageId = "@cinatra-ai/sample-connector";
export const actor = {
  user: "first", org: "workspace" as string | null, platformAdmin: false,
  session: "ok" as "ok" | "missing" | "throws",
};

vi.mock("@/lib/auth-session", () => ({
  isPlatformAdmin: () => actor.platformAdmin,
  resolveOrgRoleForSession: async () => actor.org ? "org_admin" : undefined,
  getAuthSession: async () => {
    if (actor.session === "missing") return null;
    if (actor.session === "throws") throw new Error("No request");
    return { user: { id: actor.user }, session: { activeOrganizationId: actor.org } };
  },
}));

vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  listInstalledExtensions: async () => [{
    packageName: packageId, kind: "connector", status: "active",
    connectorConnectionDeclaration: { connectionKeys: ["sample"] },
  }],
  readInstalledExtensionsByPackageName: async () => [{ organizationId: "workspace" }],
}));

type Pointer = { connectionId: string; scope?: "user" | "app" };

export function setupConnector() {
  __resetCapabilityRegistry();
  Object.assign(actor, { user: "first", org: "workspace", platformAdmin: false, session: "ok" });
  const definition = { multiple: false };
  let pointers: Pointer[] = [];
  const controls = {
    afterWrite: () => {},
    readable: true,
    overrideId: "",
    failNote: false,
    onRead: () => {},
  };
  const impl = {
    isNangoConfigured: () => true,
    getNangoStatus: () => ({ status: "connected", detail: "" }),
    getNangoSettings: () => ({}),
    providerConfigKeys: {},
    async handleNangoConnectionSaveRequest(request: Request) {
      const connectionId = controls.overrideId || (await request.json()).connectionId;
      await impl.saveNangoConnectionRecord("sample", { connectionId });
      controls.afterWrite();
      return { status: 201, body: { success: true, connection: { connectionId } } };
    },
    connectorDefinitions: { sample: definition },
    listSavedNangoConnections: (_key?: string, options?: { scope?: string }) => {
      if (!options?.scope) controls.onRead();
      if (controls.failNote && options?.scope === "app") throw new Error("sample sensitive-id");
      return controls.readable ? pointers.filter((row) => !options?.scope || (row.scope ?? "app") === options.scope) : [];
    },
    saveNangoConnectionRecord: async (_key: string, record: Pointer) => {
      if (!definition.multiple && record.scope !== "user") {
        pointers = pointers.filter((p) => p.scope === "user");
      }
      pointers.push(record);
      return "saved";
    },
  };
  registerCapabilityProvider(NANGO_SYSTEM_CAPABILITY, { packageName: "@made-up/connection-gateway", impl });
  // Only code compiled into the host image may resolve the connection service.
  const ctx = createExtensionHostContext(packageId, ["capabilities"], {}, { imageCode: true });
  const surface = ctx.capabilities.resolveProviders(NANGO_SYSTEM_CAPABILITY)[0].impl as unknown as typeof impl;
  return {
    surface, definition, controls,
    disconnect() { pointers = []; },
    replacePointer(connectionId: string) { pointers = [{ connectionId }]; },
    async dialog(connectionId: string) {
      const { POST } = await import("@/app/api/nango/connections/save/route");
      return POST(new Request("http://localhost/api/nango/connections/save", {
        method: "POST",
        body: JSON.stringify({ connectorKey: "sample", connectionId }),
      }));
    },
    save: (connectionId: string, scope?: "user" | "app") =>
      surface.saveNangoConnectionRecord("sample", { connectionId, scope }),
  };
}

type Role = "org_admin" | "member" | undefined;

// Use discovery and the grant check without a remote presence probe.
export async function shared(user: string, org: string | null, orgRole: Role) {
  const { buildActorContext } = await import("@/lib/authz/enforce");
  const { listNangoConnectionsForScopeFilter } = await import("@cinatra-ai/extensions/connection-identity-store");
  const { decideConnectionUse } = await import("@/lib/connection-use-gate");
  const reader = buildActorContext(
    { user: { id: user }, session: { activeOrganizationId: org } },
    { orgRole, teamIds: user === "teammate" ? ["sample"] : [], projectGrants: [] },
  );
  const rows = await listNangoConnectionsForScopeFilter(org, user);
  const allowed: typeof rows = [];
  for (const identity of rows) {
    if (identity.connectorPackageId !== packageId || identity.connectorKey !== "sample") continue;
    if ((await decideConnectionUse({ identity, actor: reader, subjectUserId: user })).allowed) {
      allowed.push(identity);
    }
  }
  return allowed;
}

/** Who may use which connection: two administrators and a member, and both roles of another organization. */
export async function access() {
  const firstOrg = actor.user === "first" ? actor.org : "workspace";
  const allowed: Record<string, string[]> = {};
  for (const [user, org, role] of [
    ["first", firstOrg, firstOrg ? "org_admin" : undefined], ["second", "workspace", "org_admin"],
    ["teammate", "workspace", "member"], ["outsider", "other", "org_admin"], ["colleague", "other", "member"],
  ] as const) {
    for (const { connectionId } of await shared(user, org, role)) (allowed[connectionId] ??= []).push(user);
  }
  return allowed;
}

export async function expectUse(id: string, ...users: string[]) {
  expect((await access())[id] ?? [], "users of " + id).toEqual(users);
}

export async function narrow(id: string) {
  const { writeExtensionAccessPolicy } = await import("@cinatra-ai/extensions/permissions-store");
  const row = (await shared(actor.user, actor.org, actor.org ? "org_admin" : undefined)).find((row) => row.connectionId === id)!;
  await writeExtensionAccessPolicy("connection", row.id, {
    runListVisibility: ["owner"], runDataVisibility: ["owner"],
    runExecuteVisibility: ["owner"], allowRunSharing: false,
  });
  return row.id;
}

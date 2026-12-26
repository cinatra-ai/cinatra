import type { ActorContext } from "@/lib/authz";
import { expect, vi } from "vitest";
import { NANGO_SYSTEM_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";
import { createExtensionHostContext } from "@/lib/extension-host-context";
import { __resetCapabilityRegistry, registerCapabilityProvider } from "@/lib/extension-capabilities-registry";

export const packageId = "@cinatra-ai/sample-connector";
export const actor = { user: "first", org: "workspace" as string | null, boot: false };

vi.mock("@/lib/auth-session", () => ({
  isPlatformAdmin: () => true,
  resolveOrgRoleForSession: async () => "org_admin",
  getAuthSession: async () => {
    if (actor.boot) throw new Error("No request");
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
  Object.assign(actor, { user: "first", org: "workspace", boot: false });
  const definition = { multiple: false };
  let pointers: Pointer[] = [];
  const delays = {
    afterWrite: async () => {},
  };
  const impl = {
    isNangoConfigured: () => true,
    getNangoStatus: () => ({ status: "connected", detail: "" }),
    getNangoSettings: () => ({}),
    providerConfigKeys: {},
    async handleNangoConnectionSaveRequest(request: Request) {
      const { connectionId } = await request.json();
      await impl.saveNangoConnectionRecord("sample", { connectionId });
      await delays.afterWrite();
      return { status: 201, body: { success: true, connection: { connectionId } } };
    },
    connectorDefinitions: { sample: definition },
    listSavedNangoConnections: (_key?: string, options?: { scope?: string }) =>
      pointers.filter((row) => !options?.scope || (row.scope ?? "app") === options.scope),
    saveNangoConnectionRecord: async (_key: string, record: Pointer) => {
      if (!definition.multiple && record.scope !== "user") {
        pointers = pointers.filter((p) => p.scope === "user");
      }
      pointers.push(record);
      return "saved";
    },
    removeNangoConnectionRecord: async (_key: string, id: string) => {
      pointers = pointers.filter((p) => p.connectionId !== id);
      return "removed";
    },
    clearNangoConnectionRecords: async (_key: string) => {
      pointers = pointers.filter((p) => p.scope === "user");
      return "cleared";
    },
  };
  registerCapabilityProvider(NANGO_SYSTEM_CAPABILITY, { packageName: "@made-up/connection-gateway", impl });
  // Only code compiled into the host image may resolve the connection service.
  const ctx = createExtensionHostContext(packageId, ["capabilities"], {}, { imageCode: true });
  const surface = ctx.capabilities.resolveProviders(NANGO_SYSTEM_CAPABILITY)[0].impl as unknown as typeof impl;
  return {
    surface, definition, delays,
    async dialog(connectionId: string) {
      const { POST } = await import("@/app/api/nango/connections/save/route");
      return POST(new Request("http://localhost/api/nango/connections/save", {
        method: "POST",
        body: JSON.stringify({ connectorKey: "sample", connectionId }),
      }));
    },
    save: (connectionId: string, scope?: "user" | "app") =>
      surface.saveNangoConnectionRecord("sample", { connectionId, scope }),
    clear: () => surface.clearNangoConnectionRecords("sample"),
    remove: (id: string) => surface.removeNangoConnectionRecord("sample", id),
  };
}

export function pauseOnce() {
  let entered!: () => void;
  let resume!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const blocked = new Promise<void>((resolve) => { resume = resolve; });
  let first = true;
  return {
    started, resume,
    async wait() {
      if (!first) return;
      first = false;
      entered();
      await blocked;
    },
  };
}

// Use discovery and the grant check without a remote presence probe.
export async function shared(user: string, org: string | null) {
  const { listNangoConnectionsForScopeFilter } = await import("@cinatra-ai/extensions/connection-identity-store");
  const { decideConnectionUse } = await import("@/lib/connection-use-gate");
  const member = {
    principalType: "HumanUser", principalId: user, organizationId: org,
    orgRole: "member", teamIds: user === "teammate" ? ["sample"] : [], projectIds: [], projectGrants: [],
    authSource: "ui", policyVersion: "v2",
  } as ActorContext;
  const rows = await listNangoConnectionsForScopeFilter(org, user);
  const allowed: typeof rows = [];
  for (const identity of rows) {
    if (identity.connectorPackageId !== packageId || identity.connectorKey !== "sample") continue;
    if ((await decideConnectionUse({ identity, actor: member, subjectUserId: user })).allowed) {
      allowed.push(identity);
    }
  }
  return allowed;
}

export async function expectUse(id: string, ...users: string[]) {
  for (const [user, org] of [
    ["first", actor.user === "first" ? actor.org : "workspace"], ["second", "workspace"], ["teammate", "workspace"],
    ["outsider", "other"], ["colleague", "other"],
  ] as const) {
    const rows = await shared(user, org);
    expect(rows.some((row) => row.connectionId === id), user + " using " + id).toBe(users.includes(user));
  }
}

export async function narrow(id: string) {
  const { writeExtensionAccessPolicy } = await import("@cinatra-ai/extensions/permissions-store");
  const row = (await shared(actor.user, actor.org)).find((row) => row.connectionId === id)!;
  await writeExtensionAccessPolicy("connection", row.id, {
    runListVisibility: ["owner"], runDataVisibility: ["owner"],
    runExecuteVisibility: ["owner"], allowRunSharing: false,
  });
  return row.id;
}

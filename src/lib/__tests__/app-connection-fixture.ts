import { vi } from "vitest";
import { NANGO_SYSTEM_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";
import { createExtensionHostContext } from "@/lib/extension-host-context";
import { __resetCapabilityRegistry, registerCapabilityProvider } from "@/lib/extension-capabilities-registry";

export const packageId = "@cinatra-ai/sample-connector";
export const actor = { user: "first", org: "workspace" as string | null, boot: false };

// Only a compiled-in connector may resolve the connection service.
vi.mock("@/lib/generated/extensions.server", async (importOriginal) => {
  const actual = await importOriginal<{ STATIC_EXTENSION_MANIFEST: Record<string, unknown> }>();
  const packageName = "@cinatra-ai/sample-connector";
  return {
    ...actual,
    STATIC_EXTENSION_MANIFEST: { ...actual.STATIC_EXTENSION_MANIFEST, [packageName]: { packageName, kind: "connector" } },
  };
});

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
    beforeWrite: async () => {},
    afterWrite: async () => {},
  };
  const impl = {
    isNangoConfigured: () => true,
    getNangoStatus: () => ({ status: "connected", detail: "" }),
    getNangoSettings: () => ({}),
    providerConfigKeys: {},
    async handleNangoConnectionSaveRequest(request: Request) {
      const { connectionId } = await request.json();
      await delays.beforeWrite();
      await impl.saveNangoConnectionRecord("sample", { connectionId });
      await delays.afterWrite();
      return { status: 201, body: { success: true, connection: { connectionId } } };
    },
    connectorDefinitions: { sample: definition },
    listSavedNangoConnections: () => pointers,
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
  const ctx = createExtensionHostContext(packageId, ["capabilities"]);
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

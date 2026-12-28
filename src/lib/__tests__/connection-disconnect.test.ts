// A person's disconnect ends the registration of the connection, through the
// real action route and the connector's real save road. Only the tables, the
// session and the connector are stand-ins; no connector is named.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { PACKAGE, KEY, ID } = vi.hoisted(() => ({
  PACKAGE: "@example/made-up-connector",
  KEY: "madeUp",
  ID: "made-up-connection",
}));
const ORG = "org-1";

type Row = {
  id: string; organization_id: string | null; connector_package_id: string; connector_key: string;
  connection_id: string; owner_user_id: string; created_at: Date; deleted_at: Date | null;
};
const state = vi.hoisted(() => ({
  user: "admin-a",
  rows: [] as Row[],
  policies: new Map<string, Record<string, unknown>>(),
  saved: [] as string[],
  role: "disconnect" as string | undefined,
  storeFails: "" as "" | "reading" | "ending",
  place: "fields" as "fields" | "tab" | "image",
  connectedMeanwhile: false,
}));

/** The table under the real store: the statements it sends, on a list of rows. */
async function query(sql: string, values: unknown[]): Promise<{ rows: Row[] }> {
  const live = (key: unknown, id: unknown) =>
    state.rows.filter((row) => !row.deleted_at && row.connector_key === key && row.connection_id === id);
  if (sql.includes("INSERT INTO")) {
    const [organization_id, connector_package_id, connector_key, connection_id, owner_user_id] = values as string[];
    if (live(connector_key, connection_id).length > 0) return { rows: [] };
    const row: Row = {
      id: `row-${state.rows.length + 1}`, organization_id, connector_package_id, connector_key, connection_id,
      owner_user_id, created_at: new Date(), deleted_at: null,
    };
    state.rows.push(row);
    return { rows: [row] };
  }
  if (sql.includes("SET deleted_at = NULL")) {
    const [, , key, id, owner] = values;
    if (live(key, id).length > 0) return { rows: [] };
    const former = state.rows.filter((row) => row.connector_key === key && row.connection_id === id && row.owner_user_id === owner);
    const last = former.at(-1);
    if (last) last.deleted_at = null;
    return { rows: last ? [last] : [] };
  }
  if (sql.includes("SET deleted_at = now()")) {
    if (state.storeFails === "ending") throw new Error("the store is unreachable");
    for (const row of state.rows) if (row.id === values[0]) row.deleted_at = new Date();
    return { rows: [] };
  }
  if (sql.includes("connector_package_id = $1")) {
    if (state.storeFails === "reading") throw new Error("the store is unreachable");
    return { rows: state.rows.filter((row) => !row.deleted_at && row.connector_package_id === values[0]) };
  }
  return { rows: live(values[0], values[1]) };
}

vi.mock("@cinatra-ai/extensions/permissions-store", () => ({
  seedExtensionAccessPolicyIfAbsent: async (_kind: string, id: string, policy: Record<string, unknown>, _by: string, options?: { replaceUntouched?: boolean }) => {
    const stored = state.policies.get(id);
    if (stored && !(options?.replaceUntouched && stored.seededDefault)) return false;
    state.policies.set(id, policy);
    return true;
  },
}));
vi.mock("@cinatra-ai/extensions/canonical-store", () => {
  const install = {
    id: "install-1", packageName: PACKAGE, kind: "connector", status: "active", version: "1.0.0",
    ownerLevel: "platform", ownerId: null, organizationId: null, isDefault: true,
    connectorConnectionDeclaration: { connectionKeys: [KEY] },
  };
  return {
    readInstalledExtensionById: async (id: string) => (id === install.id ? install : null),
    readInstalledExtensionsByPackageName: async (name: string) => (name === PACKAGE ? [install] : []),
    listInstalledExtensions: async () => [install],
  };
});
vi.mock("@cinatra-ai/extensions/enforce-extension-access", () => ({ canExtensionAccess: async () => ({ allowed: true }) }));
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: async () => ({ user: { id: state.user }, session: { activeOrganizationId: ORG } }),
}));
vi.mock("@/lib/extension-host-actor", () => ({ resolveExtensionActorContext: async () => ({ principalId: state.user }) }));
vi.mock("@/lib/extensions", () => ({}));
const surface = (place: string) => {
  const connect = { kind: "named-action", label: "Connect", actionId: "save", role: "connect" };
  const disconnect = { kind: "named-action", label: "Disconnect", actionId: "clear", ...(state.role ? { role: state.role } : {}) };
  return {
    uiSurface: "schema-config",
    configSchema: {
      title: "Made up",
      fields: place === "tab" ? [{ kind: "named-action", label: "Check", actionId: "check" }] : [connect, disconnect],
      ...(place === "tab" ? { tabs: [{ id: "more", label: "More", fields: [connect, disconnect] }] } : {}),
    },
  };
};
vi.mock("@/lib/generated/extensions.server", () => ({
  STATIC_EXTENSION_MANIFEST: {
    get [PACKAGE]() {
      return surface("fields");
    },
  },
}));
vi.mock("@/lib/extension-install-resolution", () => ({
  resolveRuntimeConnectorUiRecord: async () => {
    if (state.connectedMeanwhile) state.saved = [ID];
    return state.place === "image" ? null : surface(state.place);
  },
}));

import { POST } from "@/app/api/extensions/[installId]/actions/[actionId]/route";
import { __resetCapabilityRegistry, registerCapabilityProvider } from "@/lib/extension-capabilities-registry";
import { createExtensionHostContext } from "@/lib/extension-host-context";
import { __resetExtensionUiRegistry, registerExtensionUiAction } from "@/lib/extension-ui-registry";
import { NANGO_SYSTEM_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";

type Surface = {
  saveNangoConnectionRecord(key: string, record: { connectionId: string; providerConfigKey: string; scope?: "user" }): Promise<void>;
  clearNangoConnectionRecords(key: string): Promise<void>;
};

/** The connector: "save" and "clear" make the same call to drop the record. */
function registerConnector() {
  const gateway = () =>
    createExtensionHostContext(PACKAGE, ["capabilities"], {}, { imageCode: true })
      .capabilities.resolveProviders(NANGO_SYSTEM_CAPABILITY)[0].impl as Surface;
  registerExtensionUiAction({
    packageName: PACKAGE,
    id: "save",
    handler: async (input) => {
      if (input === "bad key") {
        await gateway().clearNangoConnectionRecords(KEY);
        return { banner: "error" };
      }
      await gateway().saveNangoConnectionRecord(KEY, {
        connectionId: ID,
        providerConfigKey: "made-up",
        ...(input === "for me only" ? { scope: "user" } : {}),
      });
      return { banner: "saved" };
    },
  });
  registerExtensionUiAction({
    packageName: PACKAGE,
    id: "clear",
    handler: async (input) => {
      if (input === "fails") throw new Error("the service is unreachable");
      if (input === "one of two") {
        state.saved = state.saved.filter((id) => id !== ID);
        return { banner: "cleared" };
      }
      if (input === "late") await new Promise((resolve) => setTimeout(resolve, 45_000));
      if (input !== "stays") await gateway().clearNangoConnectionRecords(KEY);
      if (input === "fails late") throw new Error("the page could not be refreshed");
      return { banner: "cleared" };
    },
  });
}

const press = async (actionId: string, input?: string) => {
  const response = await POST(
    new Request("http://localhost", { method: "POST", body: JSON.stringify(input ?? null) }),
    { params: Promise.resolve({ installId: "install-1", actionId }) },
  );
  return response.status;
};
const live = () => state.rows.filter((row) => !row.deleted_at);
const narrowed = { runListVisibility: ["team:t-1"], runDataVisibility: ["team:t-1"], runExecuteVisibility: ["team:t-1"] };

beforeEach(async () => {
  Object.assign(state, { user: "admin-a", rows: [], saved: [], role: "disconnect", storeFails: "", place: "fields", connectedMeanwhile: false });
  state.policies.clear();
  vi.stubGlobal("__cinatraConnectionIdentityPool", { query });
  __resetCapabilityRegistry();
  __resetExtensionUiRegistry();
  registerCapabilityProvider(NANGO_SYSTEM_CAPABILITY, {
    packageName: "@cinatra-ai/nango-connector",
    impl: {
      isNangoConfigured: () => true,
      getNangoStatus: () => ({ status: "connected", detail: "" }),
      getNangoSettings: () => ({}),
      providerConfigKeys: { [KEY]: "made-up" },
      connectionIds: { [KEY]: ID },
      listSavedNangoConnections: (key: string) =>
        state.saved
          .map((connectionId) => ({ connectionId, connectorKey: connectionId === "other" ? "otherKey" : KEY }))
          .filter((saved) => saved.connectorKey === key),
      saveNangoConnectionRecord: async (_: string, record: { connectionId: string }) => {
        state.saved = [record.connectionId];
      },
      clearNangoConnectionRecords: async () => {
        state.saved = [];
      },
    },
  });
  registerConnector();
  expect(await press("save")).toBe(200);
  expect(live()).toMatchObject([{ owner_user_id: "admin-a", connector_package_id: PACKAGE }]);
  state.policies.set(live()[0].id, narrowed);
});
afterEach(() => {
  __resetCapabilityRegistry();
  __resetExtensionUiRegistry();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("ends the registration on a disconnect and gives the same owner the former sharing back", async () => {
  expect(await press("clear")).toBe(200);
  expect(live()).toEqual([]);
  expect(await press("save")).toBe(200);
  expect(live()).toMatchObject([{ owner_user_id: "admin-a" }]);
  expect(state.policies.get(live()[0].id)).toEqual(narrowed);
});

it("does not bring back a default sharing that nobody had chosen", async () => {
  const [row] = live();
  state.policies.set(row.id, { runListVisibility: ["workspace"], seededDefault: true });
  expect(await press("clear")).toBe(200);
  expect(await press("save", "for me only")).toBe(200);
  expect(live()).toMatchObject([{ id: row.id }]);
  expect(state.policies.get(row.id)).toMatchObject({ seededDefault: true });
  expect(JSON.stringify(state.policies.get(row.id))).not.toContain("workspace");
});

it.each(["tab", "image"] as const)("reads the role where the setup page reads it: %s", async (place) => {
  state.place = place;
  expect(await press("clear")).toBe(200);
  expect(live()).toEqual([]);
});

it("ends the registration of an action that settles after the answer was given", async () => {
  vi.useFakeTimers();
  try {
    const answer = press("clear", "late");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await answer).toBe(504);
    expect(live()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(live()).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps the other connection of the same connector", async () => {
  state.rows.push({ ...state.rows[0], id: "second", connection_id: "second" });
  state.saved.push("second");
  expect(await press("clear", "one of two")).toBe(200);
  expect(live().map((row) => row.id)).toEqual(["second"]);
});

it("registers another person who connects next, with the default sharing", async () => {
  expect(await press("clear")).toBe(200);
  state.user = "admin-b";
  expect(await press("save")).toBe(200);
  expect(live()).toMatchObject([{ owner_user_id: "admin-b" }]);
  expect(state.policies.get(live()[0].id)).toMatchObject({ runListVisibility: ["workspace"], seededDefault: true });
});

it("keeps the registration when saving a new key fails, although the record is dropped", async () => {
  expect(await press("save", "bad key")).toBe(200);
  expect(state.saved).toEqual([]);
  expect(live()).toHaveLength(1);
});

it.each([
  ["fails", 500],
  ["stays", 200],
])("keeps the registration while the record is still there: %s", async (input, status) => {
  expect(await press("clear", input)).toBe(status);
  expect(live()).toHaveLength(1);
});

it("ends the registration when the record is gone although the action ends in an error", async () => {
  expect(await press("clear", "fails late")).toBe(500);
  expect(live()).toEqual([]);
});

it("keeps a registration whose record was missing before the disconnect", async () => {
  await press("save", "bad key");
  expect(await press("clear")).toBe(200);
  expect(live()).toHaveLength(1);
});

it("keeps the registration when a connect saves a new record before the write", async () => {
  state.connectedMeanwhile = true;
  expect(await press("clear")).toBe(200);
  expect(live()).toHaveLength(1);
});

it("keeps the registration for an action without the declared role", async () => {
  state.role = undefined;
  expect(await press("clear")).toBe(200);
  expect(live()).toHaveLength(1);
});

it("leaves the registrations of other connectors alone", async () => {
  state.rows.push({ ...state.rows[0], id: "other", connector_package_id: "@example/other", connector_key: "otherKey", connection_id: "other" });
  state.saved.push("other");
  expect(await press("clear")).toBe(200);
  expect(live().map((row) => row.id)).toEqual(["other"]);
});

it.each(["reading", "ending"] as const)("lets the disconnect happen when the store fails: %s", async (step) => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  state.storeFails = step;
  expect(await press("clear")).toBe(200);
  expect(state.saved).toEqual([]);
  expect(logged).toHaveBeenCalled();
});

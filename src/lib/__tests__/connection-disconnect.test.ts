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

type ConnectionRow = {
  id: string; organization_id: string | null; connector_package_id: string; connector_key: string;
  connection_id: string; owner_user_id: string; created_at: Date; deleted_at: Date | null;
};

const state = vi.hoisted(() => ({
  user: "admin-a",
  rows: [] as ConnectionRow[],
  policies: new Map<string, Record<string, unknown>>(),
  saved: [] as string[],
  role: "disconnect" as string | undefined,
  storeFails: "" as "" | "reading" | "ending",
  place: "image fields" as "image fields" | "image tab" | "store fields" | "store tab",
  installs: [] as Record<string, unknown>[],
  trusted: true,
  connectedMeanwhile: false,
}));

/** The table of registrations: it answers the statements the real store sends. */
const query = async (sql: string, values: unknown[]) => {
  const { rows } = state;
  const live = (key: unknown, id: unknown) =>
    rows.filter((row) => !row.deleted_at && row.connector_key === key && row.connection_id === id);
  if (sql.includes("INSERT INTO")) {
    const [organization_id, connector_package_id, connector_key, connection_id, owner_user_id] = values as string[];
    if (live(connector_key, connection_id).length > 0) return { rows: [] };
    const row: ConnectionRow = {
      id: `row-${rows.length + 1}`, organization_id, connector_package_id, connector_key, connection_id,
      owner_user_id, created_at: new Date(), deleted_at: null,
    };
    rows.push(row);
    return { rows: [row] };
  }
  if (sql.includes("SET deleted_at = now()")) {
    if (state.storeFails === "ending") throw new Error("the store is unreachable");
    for (const row of rows) if (row.id === values[0] && !row.deleted_at) row.deleted_at = new Date();
    return { rows: [] };
  }
  if (sql.includes("connector_package_id = $1")) {
    if (state.storeFails === "reading") throw new Error("the store is unreachable");
    const every = !sql.includes("deleted_at IS NULL");
    return { rows: rows.filter((row) => row.connector_package_id === values[0] && (every || !row.deleted_at)) };
  }
  return { rows: live(values[0], values[1]) };
};

vi.mock("@cinatra-ai/extensions/permissions-store", () => ({
  seedExtensionAccessPolicyIfAbsent: async (_kind: string, id: string, policy: Record<string, unknown>) => {
    if (state.policies.has(id)) return false;
    state.policies.set(id, policy);
    return true;
  },
}));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionById: async (id: string) => state.installs.find((install) => install.id === id) ?? null,
  readInstalledExtensionsByPackageName: async (name: string) => (name === PACKAGE ? state.installs : []),
  listInstalledExtensions: async () => state.installs,
}));
vi.mock("@cinatra-ai/extensions/enforce-extension-access", () => ({ canExtensionAccess: async () => ({ allowed: true }) }));
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: async () => ({ user: { id: state.user }, session: { activeOrganizationId: ORG } }),
}));
vi.mock("@/lib/extension-host-actor", () => ({ resolveExtensionActorContext: async () => ({ principalId: state.user }) }));
vi.mock("@/lib/extensions", () => ({}));
/** A manifest. "swapped": the same two actions with the roles the other way round. */
const surface = (kind: "fields" | "tab" | "none" | "swapped") => {
  const [save, clear] = kind === "swapped" ? ["clear", "save"] : ["save", "clear"];
  const connect = { kind: "named-action", label: "Connect", actionId: save, role: "connect" };
  const disconnect = { kind: "named-action", label: "Disconnect", actionId: clear, ...(state.role ? { role: state.role } : {}) };
  const check = { kind: "named-action", label: "Check", actionId: "check" };
  return {
    uiSurface: "schema-config",
    configSchema: {
      title: "Made up",
      fields: kind === "tab" || kind === "none" ? [check] : [connect, disconnect],
      ...(kind === "tab" ? { tabs: [{ id: "more", label: "More", fields: [connect, disconnect] }] } : {}),
    },
  };
};
/** The surface at the place under test, and none at the other one. */
const surfaceIn = (home: "image" | "store") =>
  surface(!state.place.startsWith(home) ? "none" : state.place.endsWith("tab") ? "tab" : "fields");
vi.mock("@/lib/generated/extensions.server", () => ({
  STATIC_EXTENSION_MANIFEST: {
    get [PACKAGE]() {
      if (state.connectedMeanwhile) state.saved = [ID];
      return { version: "1.0.0", ...surfaceIn("image") };
    },
  },
}));
// The installed files and the journal of installs; the choice between them is real.
vi.mock("@/lib/extension-store-io", async (original) => ({
  ...(await original<object>()),
  discoverStoreRecordsV2: async () => [
    { packageName: PACKAGE, kind: "connector", declaredDigest: "digest-of-the-sibling", ...surface("swapped") },
    { packageName: PACKAGE, kind: "connector", declaredDigest: "digest-of-the-default", ...surfaceIn("store") },
  ],
}));
vi.mock("@/lib/extension-install-ops", async (original) => {
  const op = async (_: string, __: string | null, version = "0.0.0") =>
    ({ phase: "finalized", digest: version === "0.0.0" ? "digest-of-the-default" : "digest-of-the-sibling" });
  return { ...(await original<object>()), readInstallOp: op, readInstallOpForVersion: op };
});
vi.mock("@/lib/extension-package-store", async (original) => ({
  ...(await original<object>()),
  verifyMaterializedPackageIntegrity: async () => true,
}));
vi.mock("@/lib/extension-trust", async (original) => ({
  ...(await original<object>()),
  classifyExtensionTrust: () => ({ trusted: state.trusted }),
}));

import { POST } from "@/app/api/extensions/[installId]/actions/[actionId]/route";
import { __resetCapabilityRegistry, registerCapabilityProvider } from "@/lib/extension-capabilities-registry";
import { createExtensionHostContext } from "@/lib/extension-host-context";
import { __resetExtensionUiRegistry, registerExtensionUiAction } from "@/lib/extension-ui-registry";
import { beginVersionKeyedRegistration } from "@/lib/extension-version-keyed-serving";
import { NANGO_SYSTEM_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";

type Surface = {
  saveNangoConnectionRecord(key: string, record: { connectionId: string; providerConfigKey: string; scope?: "user" }): Promise<void>;
  clearNangoConnectionRecords(key: string): Promise<void>;
};

const installed = (id: string, version: string, isDefault: boolean, type: "bundled" | "verdaccio") => ({
  id, version, isDefault, packageName: PACKAGE, kind: "connector", status: "active",
  ownerLevel: "platform", ownerId: null, organizationId: null,
  source: { type, version, integrity: "sha512-made-up", contentHash: "made-up", registryUrl: "https://registry.example.com" },
  connectorConnectionDeclaration: { connectionKeys: [KEY] },
});

/** The connector: "save" and "clear" make the same call to drop the record. */
function registerConnector() {
  const gateway = () =>
    createExtensionHostContext(PACKAGE, ["capabilities"], {}, { imageCode: true })
      .capabilities.resolveProviders(NANGO_SYSTEM_CAPABILITY)[0].impl as Surface;
  const actions = [{
    id: "save",
    handler: async (input: unknown) => {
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
  }, {
    id: "clear",
    handler: async (input: unknown) => {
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
  }];
  for (const action of actions) registerExtensionUiAction({ packageName: PACKAGE, ...action });
  for (const version of ["1.0.0", "2.0.0"]) {
    const sibling = beginVersionKeyedRegistration(PACKAGE, version);
    for (const action of actions) sibling.retainUiAction(action);
    sibling.commit();
  }
}

const press = async (actionId: string, input?: string, installId = "install-1") => {
  const response = await POST(
    new Request("http://localhost", { method: "POST", body: JSON.stringify(input ?? null) }),
    { params: Promise.resolve({ installId, actionId }) },
  );
  return response.status;
};
const live = () => state.rows.filter((row) => !row.deleted_at);
const narrowed = { runListVisibility: ["team:t-1"], runDataVisibility: ["team:t-1"], runExecuteVisibility: ["team:t-1"] };

beforeEach(async () => {
  Object.assign(state, { user: "admin-a", rows: [], saved: [], role: "disconnect", storeFails: "", place: "image fields", connectedMeanwhile: false, trusted: true });
  state.installs = [installed("install-1", "1.0.0", true, "bundled")];
  state.policies.clear();
  vi.stubGlobal("__cinatraConnectionIdentityPool", { query });
  __resetCapabilityRegistry();
  __resetExtensionUiRegistry();
  registerCapabilityProvider(NANGO_SYSTEM_CAPABILITY, {
    packageName: "@example/connection-service",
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

/** What is stored for the live connections, without the id and the time of the row. */
const stored = () =>
  live().map((row) => ({ ...row, id: null, created_at: null, sharing: state.policies.get(row.id) }));

it.each([
  ["the workspace", undefined, "workspace"],
  ["one person", "for me only", "owner"],
])("stores for a connect after a disconnect what a first connect stores: %s", async (_, input, visibility) => {
  Object.assign(state, { rows: [], saved: [] });
  state.policies.clear();
  expect(await press("save", input)).toBe(200);
  const first = stored();
  expect(first).toMatchObject([
    { owner_user_id: "admin-a", sharing: { runListVisibility: [visibility], runExecuteVisibility: [visibility], seededDefault: true } },
  ]);
  const [{ id }] = live();
  state.policies.set(id, narrowed);

  expect(await press("clear")).toBe(200);
  expect(live()).toEqual([]);
  expect(await press("save", input)).toBe(200);
  expect(stored()).toEqual(first);
  expect(live()[0].id).not.toBe(id);
});

it.each(["image fields", "image tab", "store fields", "store tab"] as const)(
  "reads the role where the setup page reads it: %s",
  async (place) => {
    state.place = place;
    if (place.startsWith("store")) state.installs = [installed("install-1", "1.0.0", true, "verdaccio")];
    expect(await press("clear")).toBe(200);
    expect(live()).toEqual([]);
  },
);

it.each([
  ["the default's disconnect", "install-1", "clear", undefined, 0],
  ["the default's refused new key", "install-1", "save", "bad key", 1],
  ["the sibling's disconnect", "install-2", "save", "bad key", 0],
  ["the sibling's other action", "install-2", "clear", undefined, 1],
])("reads the role from the addressed version: %s", async (_, installId, actionId, input, left) => {
  state.place = "store fields";
  state.installs = [installed("install-1", "1.0.0", true, "verdaccio"), installed("install-2", "2.0.0", false, "verdaccio")];
  expect(await press(actionId, input, installId)).toBe(200);
  expect(state.saved).toEqual([]);
  expect(live()).toHaveLength(left);
});

it.each([
  ["the refreshed source is ahead of the column", "1.0.0"],
  ["the refresh failed as well", "0.9.0"],
])("ends the registration of a built-in connector after an image update: %s", async (_, recorded) => {
  state.installs = [{ ...installed("install-1", recorded, true, "bundled"), version: "0.9.0" }];
  expect(await press("clear")).toBe(200);
  expect(live()).toEqual([]);
});

it.each([
  ["another version than the image's", "3.0.0", true],
  ["a sibling of the image's version", "1.0.0", false],
])("does not take the image's manifest for an installation without a trusted one: %s", async (_, version, isDefault) => {
  state.trusted = false;
  state.installs = [installed("install-1", version, isDefault, "verdaccio")];
  expect(await press("clear")).toBe(200);
  expect(state.saved).toEqual([]);
  expect(live()).toHaveLength(1);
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

// Another admin connects after a connection lost its saved record. The save goes
// through the gateway that the host hands to a connector, and through the real save
// road. The tables, the session and the connection service are stand-ins.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { PACKAGE, KEY, ID } = vi.hoisted(() => ({ PACKAGE: "@example/made-up-connector", KEY: "madeUp", ID: "made-up-connection" }));

type Row = {
  id: string; organization_id: string | null; connector_package_id: string; connector_key: string;
  connection_id: string; owner_user_id: string; created_at: Date; deleted_at: Date | null;
};
const state = vi.hoisted(() => ({
  user: "admin-a",
  organization: "org-1" as string | null,
  rows: [] as Row[],
  policies: new Map<string, Record<string, unknown>>(),
  saved: [] as string[],
  users: [] as string[],
  /** The stored value with the saved records, as the database hands it out. */
  stored: undefined as undefined | (() => string | null),
  readingFails: false,
  replacingFails: false,
  duringSave: undefined as undefined | (() => void),
}));

/** The table of registrations: it answers the statements the real store sends. */
const query = async (sql: string, values: string[]) => {
  const live = (key: string, id: string) =>
    state.rows.filter((row) => !row.deleted_at && row.connector_key === key && row.connection_id === id);
  if (sql.includes("WITH ended")) {
    if (state.replacingFails) throw new Error("the store is unreachable");
    const former = state.rows.find((row) => row.id === values[0] && !row.deleted_at);
    if (!former) return { rows: [] };
    former.deleted_at = new Date();
    const row = { ...former, id: `row-${state.rows.length + 1}`, owner_user_id: values[1], deleted_at: null };
    state.rows.push(row);
    return { rows: [row] };
  }
  if (sql.includes("INSERT INTO")) {
    const [organization_id, connector_package_id, connector_key, connection_id, owner_user_id] = values;
    if (live(connector_key, connection_id).length > 0) return { rows: [] };
    const row = {
      id: `row-${state.rows.length + 1}`, organization_id, connector_package_id, connector_key, connection_id,
      owner_user_id, created_at: new Date(), deleted_at: null,
    };
    state.rows.push(row);
    return { rows: [row] };
  }
  if (sql.includes("SET deleted_at = now()")) {
    for (const row of state.rows) if (row.id === values[0] && !row.deleted_at) row.deleted_at = new Date();
    return { rows: [] };
  }
  return { rows: live(values[0], values[1]) };
};

vi.mock("@cinatra-ai/extensions/permissions-store", () => ({
  seedExtensionAccessPolicyIfAbsent: async (_kind: string, id: string, policy: Record<string, unknown>) => {
    if (!state.policies.has(id)) state.policies.set(id, policy);
  },
  readExtensionAccessPolicy: async (_kind: string, id: string) => {
    if (state.readingFails) throw new Error("the store is unreachable");
    return state.policies.get(id) ?? null;
  },
}));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  listInstalledExtensions: async () => [
    { packageName: PACKAGE, kind: "connector", status: "active", connectorConnectionDeclaration: { connectionKeys: [KEY] } },
  ],
}));
vi.mock("@/lib/db/pooled", () => ({
  runPostgresQueriesAsync: async () => {
    const value = state.stored
      ? state.stored()
      : JSON.stringify({ connections: { [KEY]: state.saved.map((connectionId) => ({ connectionId, connectorKey: KEY })) } });
    return [{ rows: value === null ? [] : [{ value }] }];
  },
}));
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: async () => ({ user: { id: state.users.shift() ?? state.user }, session: { activeOrganizationId: state.organization } }),
}));

import { __resetCapabilityRegistry, registerCapabilityProvider } from "@/lib/extension-capabilities-registry";
import { findLeftRegistration } from "@/lib/connection-identity-seam";
import { EXTERNAL_MCP_CONNECTOR_PACKAGE_SENTINEL } from "@/lib/connection-use-gate";
import { createExtensionHostContext } from "@/lib/extension-host-context";
import { NANGO_SYSTEM_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";

type Gateway = {
  saveNangoConnectionRecord(key: string, record: { connectionId: string; providerConfigKey: string; scope?: "user" }): Promise<void>;
  clearNangoConnectionRecords(key: string): Promise<void>;
};
const gateway = () =>
  createExtensionHostContext(PACKAGE, ["capabilities"], {}, { imageCode: true })
    .capabilities.resolveProviders(NANGO_SYSTEM_CAPABILITY)[0].impl as Gateway;
const connect = (scope?: "user") =>
  gateway().saveNangoConnectionRecord(KEY, { connectionId: ID, providerConfigKey: "made-up", ...(scope ? { scope } : {}) });
const live = () => state.rows.filter((row) => !row.deleted_at).map((row) => [row.id, row.owner_user_id]);
const sharing = (...visibility: string[]) => ({ runListVisibility: visibility, runDataVisibility: visibility, runExecuteVisibility: visibility });
let logged: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  Object.assign(state, { user: "admin-a", organization: "org-1", rows: [], saved: [], users: [], stored: undefined, readingFails: false, replacingFails: false, duringSave: undefined });
  state.policies.clear();
  logged = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal("__cinatraConnectionIdentityPool", { query });
  __resetCapabilityRegistry();
  registerCapabilityProvider(NANGO_SYSTEM_CAPABILITY, {
    packageName: "@example/connection-service",
    impl: {
      providerConfigKeys: { [KEY]: "made-up" },
      listSavedNangoConnections: (key: string) => (key === KEY ? state.saved.map((connectionId) => ({ connectionId, connectorKey: KEY })) : []),
      saveNangoConnectionRecord: async (_: string, record: { connectionId: string }) => {
        state.saved = [record.connectionId];
        state.duringSave?.();
      },
      clearNangoConnectionRecords: async () => {
        state.saved = [];
      },
    },
  });
  await connect();
  expect(live()).toEqual([["row-1", "admin-a"]]);
});
afterEach(() => {
  __resetCapabilityRegistry();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("registers another admin of the organization, with the default sharing, when the saved record was gone", async () => {
  state.policies.set("row-1", sharing("workspace", "team:t-1"));
  await gateway().clearNangoConnectionRecords(KEY);
  state.user = "admin-b";
  await connect();
  expect(live()).toEqual([["row-2", "admin-b"]]);
  expect(state.policies.get("row-2")).toMatchObject({ ...sharing("workspace"), seededDefault: true });
  expect(logged).not.toHaveBeenCalled();
});

it("keeps the registration and its sharing when the same person connects again", async () => {
  state.policies.set("row-1", sharing("workspace", "team:t-1"));
  await gateway().clearNangoConnectionRecords(KEY);
  await connect();
  expect(live()).toEqual([["row-1", "admin-a"]]);
  expect(state.policies.get("row-1")).toEqual(sharing("workspace", "team:t-1"));
});

it.each<[string, () => void, "user"?]>([
  ["the saved record is there", () => { state.saved = [ID]; }],
  ["the other person is in another organization", () => { state.organization = "org-2"; }],
  ["the other person has no organization", () => { state.organization = null; }],
  ["the registration has no organization", () => { state.rows[0].organization_id = null; }],
  ["neither has an organization", () => { state.rows[0].organization_id = null; state.organization = null; }],
  ["it is shared with a team only", () => { state.policies.set("row-1", sharing("team:t-1")); }],
  ["it is its owner's only", () => { state.policies.set("row-1", sharing("owner")); }],
  ["it has no stored sharing", () => { state.policies.delete("row-1"); }],
  ["the other person connects for that person only", () => {}, "user"],
  ["its sharing cannot be read", () => { state.readingFails = true; }],
])("refuses another person as before when %s", async (_, given, scope) => {
  await gateway().clearNangoConnectionRecords(KEY);
  state.user = "admin-b";
  given();
  await connect(scope);
  expect(state.saved).toEqual([ID]);
  expect(live()).toEqual([["row-1", "admin-a"]]);
  expect(logged).toHaveBeenCalledOnce();
});

it.each<[string, () => void]>([
  ["the database does not answer", () => { state.stored = () => { throw new Error("the database is unreachable"); }; }],
  ["the stored value is broken", () => { state.stored = () => '{"connections":'; }],
  ["there is no stored value", () => { state.stored = () => null; }],
  ["there is no list of this connector's records", () => { state.stored = () => JSON.stringify({ connections: {} }); }],
  ["the list is not a list", () => { state.stored = () => JSON.stringify({ connections: { [KEY]: {} } }); }],
  ...[{}, null, ID, { connectionId: null }, { connectionId: 1 }, { connectionId: "" }].map((entry): [string, () => void] => [
    `an entry of the list names no connection: ${JSON.stringify(entry)}`,
    () => { state.stored = () => JSON.stringify({ connections: { [KEY]: [{ connectionId: "another" }, entry] } }); },
  ]),
])("never takes an unclear read for a missing record: %s", async (_, given) => {
  await gateway().clearNangoConnectionRecords(KEY);
  state.user = "admin-b";
  given();
  await connect();
  expect(state.saved).toEqual([ID]);
  expect(live()).toEqual([["row-1", "admin-a"]]);
  expect(logged).toHaveBeenCalledOnce();
});

it.each<[string, string, unknown]>([
  ["a list", "0", [[]]],
  ["an empty list", "0", []],
  ["a text", "0", "saved"],
  ["a number", "0", 1],
  ["true", "0", true],
  ["null", "0", null],
  ["an object that only inherits the name", "constructor", {}],
  ["an object that only inherits the name of its prototype", "__proto__", {}],
])("reads no missing record out of %s in the place of the lists (connection key %s)", async (_, key, connections) => {
  state.rows[0].connector_key = key;
  state.stored = () => JSON.stringify({ connections });
  expect(await findLeftRegistration(key, ID).catch(() => null)).toBeNull();
  state.stored = () => `{"connections":{"${key}":[]}}`;
  expect(await findLeftRegistration(key, ID)).toBe("row-1");
});

it("needs only the id of each entry to see that the saved record is missing", async () => {
  await gateway().clearNangoConnectionRecords(KEY);
  state.user = "admin-b";
  state.stored = () => JSON.stringify({ connections: { [KEY]: [{ connectionId: "another" }, { connectionId: " " }] } });
  await connect();
  expect(live()).toEqual([["row-2", "admin-b"]]);
});

it("never takes over an external MCP server, which has no saved record while it works", async () => {
  Object.assign(state.rows[0], { connector_key: "externalMcp", connector_package_id: EXTERNAL_MCP_CONNECTOR_PACKAGE_SENTINEL });
  state.stored = () => JSON.stringify({ connections: { externalMcp: [] } });
  state.user = "admin-b";
  await gateway().saveNangoConnectionRecord("externalMcp", { connectionId: ID, providerConfigKey: "made-up-server" });
  expect(state.saved).toEqual([ID]);
  expect(live()).toEqual([["row-1", "admin-a"]]);
  expect(logged).toHaveBeenCalledOnce();
});

it("leaves the former registration standing when the new one cannot be written", async () => {
  await gateway().clearNangoConnectionRecords(KEY);
  state.user = "admin-b";
  state.replacingFails = true;
  await connect();
  expect(state.saved).toEqual([ID]);
  expect(live()).toEqual([["row-1", "admin-a"]]);
  expect(logged).toHaveBeenCalledOnce();
});

it("registers only one of two people who connect at the same moment", async () => {
  await gateway().clearNangoConnectionRecords(KEY);
  state.users = ["admin-b", "admin-c"];
  await Promise.all([connect(), connect()]);
  expect(state.users).toEqual([]);
  expect(live()).toEqual([["row-2", "admin-b"]]);
  expect(logged).toHaveBeenCalledOnce();
});

it("ends only the registration it saw before the save, not one made since", async () => {
  await gateway().clearNangoConnectionRecords(KEY);
  state.user = "admin-b";
  state.duringSave = () => {
    state.rows[0].deleted_at = new Date();
    state.rows.push({ ...state.rows[0], id: "row-2", owner_user_id: "admin-c", deleted_at: null });
    state.policies.set("row-2", sharing("workspace"));
  };
  await connect();
  expect(live()).toEqual([["row-2", "admin-c"]]);
  expect(logged).toHaveBeenCalledOnce();
});

import { afterEach, beforeEach, expect, it, vi } from "vitest";

const query = vi.fn();
const runPostgresQueriesSync = vi.hoisted(() => vi.fn());
vi.mock("@/lib/postgres-sync", () => ({ runPostgresQueriesSync }));
vi.mock("@/lib/database", () => ({ getPostgresConnectionString: () => "postgres://test", postgresSchema: "cinatra" }));
beforeEach(() => {
  query.mockReset();
  vi.stubGlobal("__cinatraConnectionIdentityPool", { query });
});
afterEach(() => vi.unstubAllGlobals());

const row = {
  id: "row-1", organization_id: null, connector_package_id: "@example/a", connector_key: "a",
  connection_id: "c-1", owner_user_id: "u-1", created_at: new Date(0), deleted_at: null,
};

const address = {
  organizationId: null, connectorPackageId: "@example/a", connectorKey: "a", connectionId: "c-1", ownerUserId: "u-1",
};
const insert = async () => (await import("../connection-identity-store")).insertNangoConnection(address);

it("brings the former identity of the same owner back instead of writing a new one", async () => {
  query.mockResolvedValueOnce({ rows: [row] });
  expect(await insert()).toMatchObject({ id: "row-1", ownerUserId: "u-1", created: true, revived: true });
  expect(query).toHaveBeenCalledOnce();
  const [sql, values] = query.mock.calls[0];
  // The whole statement: the last former row of exactly this connection and
  // owner, and only while no live row holds the connection.
  const table = `"cinatra"."nango_connection"`;
  expect(sql.replace(/\s+/g, " ").replace(/ RETURNING .*/, "")).toBe(
    `UPDATE ${table} SET deleted_at = NULL, ended_by_disconnect = NULL WHERE deleted_at IS NOT NULL AND ended_by_disconnect AND id = (SELECT id FROM ${table} ` +
      "WHERE organization_id IS NOT DISTINCT FROM $1 AND connector_package_id = $2 AND connector_key = $3 " +
      "AND connection_id = $4 AND owner_user_id = $5 AND deleted_at IS NOT NULL ORDER BY deleted_at DESC LIMIT 1) " +
      `AND NOT EXISTS (SELECT 1 FROM ${table} WHERE connector_key = $3 AND connection_id = $4 AND deleted_at IS NULL)`,
  );
  expect(values).toEqual([null, "@example/a", "a", "c-1", "u-1"]);
});

it.each([
  ["the declared disconnect", { byDisconnect: true }, "SET deleted_at = now(), ended_by_disconnect = true WHERE"],
  ["every other road", undefined, "SET deleted_at = now() WHERE"],
])("marks the end of an identity by %s", async (_, options, statement) => {
  query.mockResolvedValueOnce({ rows: [] });
  await (await import("../connection-identity-store")).softDeleteNangoConnection("row-1", undefined, options);
  expect(query.mock.calls[0][0]).toContain(statement);
});

it("writes a new identity when there is no former one", async () => {
  query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [row] });
  expect(await insert()).toMatchObject({ created: true });
  expect(query.mock.calls.map(([sql]) => /UPDATE|INSERT/.exec(sql)?.[0])).toEqual(["UPDATE", "INSERT"]);
});

it("returns the live identity when another request was faster", async () => {
  query
    .mockRejectedValueOnce(Object.assign(new Error("duplicate key"), { code: "23505" }))
    .mockResolvedValueOnce({ rows: [] })
    .mockResolvedValueOnce({ rows: [row] });
  expect(await insert()).toMatchObject({ id: "row-1", created: false });
});

it("passes any other store error on", async () => {
  query.mockRejectedValueOnce(new Error("the store is unreachable"));
  await expect(insert()).rejects.toThrow("the store is unreachable");
  expect(query).toHaveBeenCalledOnce();
});

it.each([
  ["replaces only an untouched default when asked to", { replaceUntouched: true },
    "DO UPDATE SET policy = EXCLUDED.policy, updated_at = now() " +
      "WHERE extension_access_policy.policy ->> 'seededDefault' = 'true' RETURNING resource_id"],
  ["leaves every stored sharing alone otherwise", undefined, "DO NOTHING RETURNING resource_id"],
])("%s", async (_, options, onConflict) => {
  runPostgresQueriesSync.mockReturnValueOnce([{ rows: [], rowCount: 0 }]);
  const { seedExtensionAccessPolicyIfAbsent } = await import("../permissions-store");
  const policy: Parameters<typeof seedExtensionAccessPolicyIfAbsent>[2] = {
    runListVisibility: ["workspace"], runDataVisibility: ["workspace"], runExecuteVisibility: ["workspace"], allowRunSharing: false,
  };
  expect(await seedExtensionAccessPolicyIfAbsent("connection", "row-1", policy, "u-1", options)).toBe(false);
  const [{ text }] = runPostgresQueriesSync.mock.lastCall![0].queries;
  expect(text.replace(/\s+/g, " ").split("ON CONFLICT (resource_kind, resource_id) ")[1]).toBe(onConflict);
});

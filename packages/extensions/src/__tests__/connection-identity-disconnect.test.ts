import { afterEach, beforeEach, expect, it, vi } from "vitest";

const query = vi.fn();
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
  expect(await insert()).toMatchObject({ id: "row-1", ownerUserId: "u-1", created: true });
  expect(query).toHaveBeenCalledOnce();
  const [sql, values] = query.mock.calls[0];
  expect(sql).toContain("SET deleted_at = NULL");
  expect(values).toEqual([null, "@example/a", "a", "c-1", "u-1"]);
  for (const condition of [
    "organization_id IS NOT DISTINCT FROM $1", "connector_package_id = $2", "connector_key = $3",
    "connection_id = $4", "owner_user_id = $5", "NOT EXISTS",
  ]) expect(sql).toContain(condition);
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

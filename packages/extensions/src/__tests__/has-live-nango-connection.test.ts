import { expect, it, vi } from "vitest";

const query = vi.fn();
// red-first-expect: hasLiveConnectionIdentity is not a function
it("finds a live identity of any organization", async () => {
  vi.stubGlobal("__cinatraConnectionIdentityPool", { query });
  const { hasLiveConnectionIdentity } = await import("../connection-identity-store");
  query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{}] });
  expect(await hasLiveConnectionIdentity("github")).toBe(false);
  expect(await hasLiveConnectionIdentity("github")).toBe(true);
  const [sql, values] = query.mock.calls[0];
  expect(values).toEqual(["github"]);
  expect(sql).toContain("deleted_at IS NULL");
  expect(sql).not.toContain("organization_id");
  vi.unstubAllGlobals();
});

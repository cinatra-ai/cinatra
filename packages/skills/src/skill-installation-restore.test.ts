import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({ rows: [] as object[], written: [] as object[] }));
const install = vi.hoisted(() => vi.fn());
vi.mock("./verdaccio", () => ({ installSkillPackageFromVerdaccio: install }));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({ listInstalledExtensions: async () => store.rows }));
vi.mock("@/lib/postgres-config", () => ({ getPostgresConnectionString: () => "made-up", postgresSchema: "made_up" }));
vi.mock("@/lib/postgres-async", () => ({ runPostgresQueriesAsync: async () => [{ rows: store.written }] }));

let loaded: typeof import("./skill-installation-restore") | null = null;
beforeAll(async () => {
  const specifier = "./skill-installation-restore";
  loaded = await import(/* @vite-ignore */ specifier).catch(() => null);
});
const restore = async () => {
  expect(loaded, "the restore module").not.toBeNull();
  await loaded!.writeMissingSkillInstallationEntries();
};

const row = (packageName: string, organizationId: string | null, status = "active", type = "verdaccio") =>
  ({ packageName, organizationId, status, source: { type } });

beforeEach(() => {
  store.rows = [];
  store.written = [];
  install.mockReset();
});
afterEach(() => vi.restoreAllMocks());

describe("writing the missing entries of installed skills", () => {
  it("writes each live installation without entries at its own scope, once", async () => {
    store.rows = [
      row("@test/one", "A"), row("@test/one", "A", "locked"), row("@test/one", null),
      row("@test/two", "B", "locked", "local"),
    ];
    await restore();
    expect(install.mock.calls.map(([input]) => input)).toEqual([
      { packageName: "@test/one", orgId: "A" },
      { packageName: "@test/one", orgId: null },
      { packageName: "@test/two", orgId: "B" },
    ]);
  });

  it("leaves written, removed and bundled installations alone", async () => {
    store.written = [
      { package_id: "verdaccio:@test/one", organization_id: "A" },
      { package_id: "verdaccio:@test/one", organization_id: null },
    ];
    store.rows = [
      row("@test/one", "A"), row("@test/one", null), row("@test/one", "B"),
      row("@test/two", "A", "archived"), row("@test/three", null, "active", "bundled"),
    ];
    await restore();
    expect(install.mock.calls.map(([input]) => input)).toEqual([{ packageName: "@test/one", orgId: "B" }]);
  });

  it("names an installation it could not write and goes on with the others", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    store.rows = [row("@test/one", "A"), row("@test/two", null)];
    install.mockRejectedValueOnce(new Error("no payload"));
    await restore();
    expect(install).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain("@test/one (A)");
  });
});

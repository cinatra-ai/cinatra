// cinatra#7017: the check warns for the retired kind `workflow`; a row of that
// kind that is stored already is read as before, its dependency edge included.
import { getTableColumns } from "drizzle-orm";
import { afterEach, expect, it, vi } from "vitest";

import { extensionDependencyEdgeTable, installedExtensionTable, listInstalledExtensions } from "../canonical-store";

afterEach(() => vi.unstubAllGlobals());

/** One stored row as the driver gives it: the values in the order of the table's columns. */
const stored = (table: Parameters<typeof getTableColumns>[0], values: Record<string, unknown>) => Object.keys(getTableColumns(table)).map((key) => values[key] ?? null);

// red-first-pin: a stored row of the retired kind is read with its kind and its edge
it("a stored row of the retired kind is read with its kind and its edge", async () => {
  const now = new Date(0).toISOString();
  const query = vi.fn(async ({ text }: { text: string }) => ({
    rows: text.includes("extension_dependency_edge")
      ? [stored(extensionDependencyEdgeTable, { id: "e1", dependentInstallId: "w1", declaredPackageName: "@example-org/other-flow", declaredKind: "workflow", edgeType: "runtime", requirement: "optional", versionConstraint: { kind: "semver-range", range: "*" }, declaredIndex: 0, createdAt: now, updatedAt: now })]
      : [stored(installedExtensionTable, { id: "w1", packageName: "@example-org/flow", ownerLevel: "workspace", ownerId: "__platform__", kind: "workflow", status: "active", version: "1.0.0", isDefault: true, requiredInProd: false, source: { type: "local" }, createdAt: now, updatedAt: now })],
  }));
  vi.stubGlobal("__cinatraCanonicalManifestPool", { query });

  const rows = await listInstalledExtensions({ kind: "workflow" });
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ id: "w1", packageName: "@example-org/flow", kind: "workflow", status: "active", dependencies: [{ packageName: "@example-org/other-flow", kind: "workflow" }] });
  expect(query).toHaveBeenCalledTimes(2);
});

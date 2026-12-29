// cinatra#7017: the check warns for the retired kind `workflow`; a row of that
// kind that is stored already is read as before, its dependency edge included.
import { afterEach, expect, it, vi } from "vitest";

import { listInstalledExtensions } from "../canonical-store";

afterEach(() => vi.unstubAllGlobals());

/** One stored row as the driver gives it: the values in the order of the columns that the query names. */
const stored = (text: string, values: Record<string, unknown>) =>
  text.slice(0, text.indexOf(" from ")).split(", ").map((column) => values[column.split('"').at(-2)!] ?? null);

// red-first-pin: a stored row of the retired kind is read with its kind and its edge
it("a stored row of the retired kind is read with its kind and its edge", async () => {
  const now = new Date(0).toISOString();
  const query = vi.fn(async ({ text }: { text: string }) => ({
    rows: text.includes("extension_dependency_edge")
      ? [stored(text, { id: "e1", dependent_install_id: "w1", declared_package_name: "@example-org/other-flow", declared_kind: "workflow", edge_type: "runtime", requirement: "optional", version_constraint: { kind: "semver-range", range: "*" }, declared_index: 0, created_at: now, updated_at: now })]
      : [stored(text, { id: "w1", package_name: "@example-org/flow", owner_level: "workspace", owner_id: "__platform__", kind: "workflow", status: "active", version: "1.0.0", is_default: true, required_in_prod: false, source: { type: "local" }, created_at: now, updated_at: now })],
  }));
  vi.stubGlobal("__cinatraCanonicalManifestPool", { query });

  const rows = await listInstalledExtensions({ kind: "workflow" });
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ id: "w1", packageName: "@example-org/flow", kind: "workflow", status: "active", dependencies: [{ packageName: "@example-org/other-flow", kind: "workflow" }] });
  expect(query).toHaveBeenCalledTimes(2);
});

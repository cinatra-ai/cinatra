// cinatra#7017: the check warns for the retired kind `workflow`; a row of that
// kind that is stored already is read as before, its dependency edge included.
import { afterEach, expect, it, vi } from "vitest";

import { listInstalledExtensions } from "../canonical-store";

afterEach(() => vi.unstubAllGlobals());

type Row = Record<string, unknown>;
const now = new Date(0).toISOString();
const install = { owner_level: "workspace", owner_id: "__platform__", status: "active", version: "1.0.0", is_default: true, required_in_prod: false, source: { type: "local" }, created_at: now, updated_at: now };
const edge = { edge_type: "runtime", requirement: "optional", version_constraint: { kind: "semver-range", range: "*" }, declared_index: 0, created_at: now, updated_at: now };
/** What is stored: a row of the retired kind and one of another kind, each with an edge. */
const tables: Record<string, Row[]> = {
  installed_extension: [
    { ...install, id: "w1", package_name: "@example-org/flow", kind: "workflow" },
    { ...install, id: "a1", package_name: "@example-org/helper", kind: "agent" },
  ],
  extension_dependency_edge: [
    { ...edge, id: "e1", dependent_install_id: "w1", declared_package_name: "@example-org/other-flow", declared_kind: "workflow" },
    { ...edge, id: "e2", dependent_install_id: "a1", declared_package_name: "@example-org/other-helper", declared_kind: "agent" },
  ],
};

/**
 * Answers a select from the stored rows as the database does: only the rows that meet
 * every condition with its bound value, the values in the order of the named columns.
 * A statement or a condition that it cannot read is an error, never a match.
 */
function select(text: string, values: unknown[]): unknown[][] {
  const statement = /^select (.+?) from (?:"\w+"\.)?"(\w+)"(?: where (.+?))?(?: order by [^()]+)?$/.exec(text);
  if (!statement || !tables[statement[2]]) throw new Error(`not read: ${text}`);
  const conditions = (statement[3] ?? "").replace(/^\((.*)\)$/, "$1").split(" and ").filter(Boolean).map((condition) => {
    const parts = /^(?:"\w+"\.)*"(\w+)" (=|<>|in|not in) \(?(\$\d+(?:, \$\d+)*)\)?$/.exec(condition);
    if (!parts) throw new Error(`not read: ${condition}`);
    const bound = parts[3].split(", ").map((place) => values[Number(place.slice(1)) - 1]);
    return (row: Row) => bound.includes(row[parts[1]]) === (parts[2] === "=" || parts[2] === "in");
  });
  const columns = statement[1].split(", ").map((column) => column.split('"').at(-2)!);
  return tables[statement[2]].filter((row) => conditions.every((meets) => meets(row)))
    .map((row) => columns.map((column) => row[column] ?? null));
}

// red-first-pin: a stored row of the retired kind is read with its kind and its edge
it("a stored row of the retired kind is read with its kind and its edge", async () => {
  vi.stubGlobal("__cinatraCanonicalManifestPool", {
    query: async ({ text }: { text: string }, values: unknown[]) => ({ rows: select(text, values) }),
  });

  const flow = { id: "w1", packageName: "@example-org/flow", kind: "workflow", status: "active", dependencies: [{ packageName: "@example-org/other-flow", kind: "workflow" }] };
  const asked = await listInstalledExtensions({ kind: "workflow" });
  expect(asked).toEqual([expect.objectContaining({ ...flow, dependencies: [expect.objectContaining(flow.dependencies[0])] })]);
  const all = await listInstalledExtensions();
  expect(all.map((row) => row.id)).toEqual(["w1", "a1"]);
});

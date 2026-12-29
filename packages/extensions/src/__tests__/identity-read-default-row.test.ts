import { afterAll, beforeEach, describe, expect, it } from "vitest";

// cinatra#8353: the identity read answers with the default row, never with a copy
// beside it. The install screen and the upload take its answer as the row that
// gets the access rights and as the row an undo deletes. The REAL read runs here;
// only the connection is a double, which answers each query from `table`, in the
// order the rows stand in it, and obeys a LIMIT.

type Stored = Record<string, unknown>;
let table: Stored[] = [];
const slot = globalThis as unknown as { __cinatraCanonicalManifestPool?: unknown };
const before = slot.__cinatraCanonicalManifestPool;
slot.__cinatraCanonicalManifestPool = {
  query: async (query: { text: string }) => {
    if (!/from (?:"\w+"\.)?"installed_extension"/.test(query.text)) return { rows: [] };
    const columns = [...query.text.slice(0, query.text.indexOf(" from ")).matchAll(/"(\w+)"(?=,|$)/g)].map((m) => m[1]!);
    const rows = / limit /.test(query.text) ? table.slice(0, 1) : table;
    return { rows: rows.map((r) => columns.map((c) => r[c] ?? null)) };
  },
};
afterAll(() => {
  slot.__cinatraCanonicalManifestPool = before;
});

import { readInstalledExtensionByIdentity } from "../canonical-store";

const identity = { organizationId: "org-1", ownerLevel: "organization" as const, ownerId: "org-1", packageName: "@acme/harbor-thing" };
const stored = (id: string, isDefault: boolean, version: string): Stored => ({
  id,
  package_name: identity.packageName,
  owner_level: "organization",
  owner_id: "org-1",
  organization_id: "org-1",
  kind: "connector",
  status: "active",
  version,
  is_default: isDefault,
  source: { type: "verdaccio", version },
  dependencies: [],
});

beforeEach(() => {
  table = [];
});

describe("the identity read answers with the default row (cinatra#8353)", () => {
  it("a copy that stands first is passed over", async () => {
    table = [stored("copy", false, "0.9.0"), stored("default", true, "1.0.0")];
    expect(await readInstalledExtensionByIdentity(identity)).toMatchObject({ id: "default", version: "1.0.0", isDefault: true });
  });
  it("only a copy is no row", async () => {
    table = [stored("copy", false, "0.9.0")];
    expect(await readInstalledExtensionByIdentity(identity)).toBeNull();
  });
  it("a lone default and an empty place answer as before", async () => {
    table = [stored("default", true, "1.0.0")];
    expect((await readInstalledExtensionByIdentity(identity))?.id).toBe("default");
    table = [];
    expect(await readInstalledExtensionByIdentity(identity)).toBeNull();
  });
});

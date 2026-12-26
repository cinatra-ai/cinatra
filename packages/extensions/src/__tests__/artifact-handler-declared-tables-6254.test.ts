import { describe, it, expect, vi } from "vitest";

// The handler imports the objects registry for its listActive facet; validate()
// never touches it (the artifact-handler-cross-kind-logo precedent).
vi.mock("@cinatra-ai/objects", () => ({
  objectTypeRegistry: { listArtifacts: () => [] },
}));

import { parseDeclaredTables } from "@cinatra-ai/sdk-extensions/manifest";
import { createArtifactExtensionHandler } from "../artifact-handler";

// cinatra#6254 (owner ruling "3410 B": the artifact extension owns the table of
// its items). An artifact extension may declare `cinatra.declaredTables` exactly
// as an agent does, and a broken declaration is refused with the SAME message
// the shared parser gives an agent's declaration. The names are made up.

const handler = createArtifactExtensionHandler();
if (!handler.validate) throw new Error("artifact handler must expose validate()");
const validate = handler.validate.bind(handler);

const PKG = "@fixture-vendor/x6254-ledger";
const baseArtifact = { accepts: { file: { mimeTypes: ["text/markdown"] } } };

const VALID_TABLES = [
  {
    name: "items",
    organizationColumn: "org_id",
    columns: [
      { name: "id", type: "text", notNull: true, primaryKey: true },
      { name: "org_id", type: "text", notNull: true },
      { name: "title", type: "text" },
    ],
    indexes: [{ name: "items_by_org", columns: ["org_id"] }],
  },
];

// A nullable organisation column: the parser refuses it for every kind.
const INVALID_TABLES = [
  {
    name: "items",
    organizationColumn: "org_id",
    columns: [
      { name: "id", type: "text", notNull: true, primaryKey: true },
      { name: "org_id", type: "text" },
    ],
  },
];

function agentRefusal(tables: unknown): string {
  try {
    parseDeclaredTables(tables, PKG);
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error("the fixture declaration was expected to be refused");
}

describe("artifact-handler validate() — cinatra.declaredTables (cinatra#6254)", () => {
  it("accepts an artifact manifest that declares its own table", async () => {
    const result = await validate({
      name: PKG,
      cinatra: { kind: "artifact", artifact: baseArtifact, declaredTables: VALID_TABLES },
    });
    expect(result.valid, result.errors?.join("; ")).toBe(true);
  });

  it("refuses an invalid table declaration with the message the shared parser gives an agent", async () => {
    const expected = agentRefusal(INVALID_TABLES);
    const result = await validate({
      name: PKG,
      cinatra: { kind: "artifact", artifact: baseArtifact, declaredTables: INVALID_TABLES },
    });
    expect(result.valid).toBe(false);
    expect(result.errors).toEqual([expected]);
  });

  it("refuses a declaredTables value that is not a list, with the parser's message", async () => {
    const expected = agentRefusal({ name: "items" });
    const result = await validate({
      name: PKG,
      cinatra: { kind: "artifact", artifact: baseArtifact, declaredTables: { name: "items" } },
    });
    expect(result.valid).toBe(false);
    expect(result.errors).toEqual([expected]);
  });

  // red-first-pin: an artifact manifest without declaredTables stays valid
  it("an artifact manifest without declaredTables stays valid", async () => {
    const result = await validate({ name: PKG, cinatra: { kind: "artifact", artifact: baseArtifact } });
    expect(result.valid, result.errors?.join("; ")).toBe(true);
  });

  // red-first-pin: a near-miss key of declaredTables is still refused
  it("a near-miss key of declaredTables is still refused", async () => {
    for (const key of ["declaredTable", "tables", "declared_tables"]) {
      const result = await validate({
        name: PKG,
        cinatra: { kind: "artifact", artifact: baseArtifact, [key]: VALID_TABLES },
      });
      expect(result.valid, key).toBe(false);
      expect(result.errors?.some((e) => e.includes(`unexpected key(s): ${key}`)), key).toBe(true);
    }
  });
});

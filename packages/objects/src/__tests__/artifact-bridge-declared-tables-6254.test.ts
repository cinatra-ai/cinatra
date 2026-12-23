import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { objectTypeRegistry, matcherManifestRegistry } from "../registry";
import { registerArtifactExtensions } from "../integration/register-artifact-extensions";

// cinatra#6254 (owner ruling "3410 B"): an artifact extension may declare the
// tables it owns (`cinatra.declaredTables`). The boot bridge must therefore
// register such a pack like any other, not skip it as a pack with a
// disallowed key. The names are made up.

const PKG = "@fixture-vendor/x6254-ledger";
const TYPE = `${PKG}:entry`;

function writeExt(root: string, dir: string, cinatraExtra: Record<string, unknown>): void {
  mkdirSync(path.join(root, dir), { recursive: true });
  writeFileSync(
    path.join(root, dir, "package.json"),
    JSON.stringify(
      {
        name: PKG,
        version: "0.0.1",
        cinatra: {
          kind: "artifact",
          artifact: {
            accepts: { file: { mimeTypes: ["text/markdown"] } },
            objectTypes: [{ type: TYPE, claim: "dedicated", schema: { type: "object" } }],
          },
          ...cinatraExtra,
        },
      },
      null,
      2,
    ),
  );
}

const DECLARED_TABLES = [
  {
    name: "items",
    organizationColumn: "org_id",
    columns: [
      { name: "id", type: "text", notNull: true, primaryKey: true },
      { name: "org_id", type: "text", notNull: true },
    ],
  },
];

describe("registerArtifactExtensions — an artifact pack that declares its own tables (cinatra#6254)", () => {
  let root: string;
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "artifact-bridge-6254-"));
    objectTypeRegistry._clearForTests();
    matcherManifestRegistry._clearForTests();
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    objectTypeRegistry._clearForTests();
    matcherManifestRegistry._clearForTests();
    warn.mockRestore();
  });

  it("registers the declared type of a pack that declares cinatra.declaredTables", () => {
    writeExt(root, "x6254-ledger", { declaredTables: DECLARED_TABLES });
    expect(registerArtifactExtensions(root)).toBe(1);
    expect(objectTypeRegistry.listArtifacts().map((d) => d.type)).toContain(TYPE);
    expect(warn.mock.calls.flat().join(" ")).not.toContain("disallowed cinatra key");
  });

  // red-first-pin: a pack with a near-miss key of declaredTables is still skipped
  it("a pack with a near-miss key of declaredTables is still skipped", () => {
    writeExt(root, "x6254-ledger", { declaredTable: DECLARED_TABLES });
    expect(registerArtifactExtensions(root)).toBe(0);
    expect(objectTypeRegistry.listArtifacts().map((d) => d.type)).not.toContain(TYPE);
    expect(warn.mock.calls.flat().join(" ")).toContain("disallowed cinatra key(s) [declaredTable]");
  });
});

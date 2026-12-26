import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runConformanceGate } from "../conformance-gate.mjs";

// cinatra#6254 (owner ruling "3410 B"): an artifact extension may declare the
// tables it owns (`cinatra.declaredTables`). The shared extension conformance
// gate reads the artifact kind's closed key list from the live SDK source, so a
// pack that declares its tables must not be flagged as carrying an extraneous
// key. The names are made up.

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..", "..", "..");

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

function artifactFixture(cinatraExtra) {
  const root = mkdtempSync(join(tmpdir(), "conformance-6254-"));
  const files = {
    "package.json": JSON.stringify(
      {
        name: "@fixture-vendor/x6254-ledger",
        version: "0.0.1",
        license: "Apache-2.0",
        files: ["src", "cinatra"],
        main: "src/index.ts",
        cinatra: {
          kind: "artifact",
          apiVersion: "cinatra.ai/v1",
          artifact: { accepts: { file: { mimeTypes: ["text/markdown"] } } },
          ...cinatraExtra,
        },
      },
      null,
      2,
    ),
    "README.md": "# Fixture Ledger\n",
    "src/index.ts": "export {};\n",
  };
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return root;
}

const extraneous = (result) =>
  result.blocking.filter((f) => f.rule === "manifest.artifact-extraneous-keys");

describe("conformance gate — an artifact extension that declares its own tables (cinatra#6254)", () => {
  it("does not flag cinatra.declaredTables on an artifact extension as an extraneous key", () => {
    const pkgDir = artifactFixture({ declaredTables: DECLARED_TABLES });
    try {
      const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
      expect(extraneous(result)).toEqual([]);
    } finally {
      rmSync(pkgDir, { recursive: true, force: true });
    }
  });

  // red-first-pin: still flags a near-miss key of declaredTables on an artifact extension
  it("still flags a near-miss key of declaredTables on an artifact extension", () => {
    const pkgDir = artifactFixture({ declaredTable: DECLARED_TABLES });
    try {
      const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
      expect(extraneous(result).map((f) => f.detail).join(" ")).toContain("unexpected key(s): declaredTable.");
    } finally {
      rmSync(pkgDir, { recursive: true, force: true });
    }
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// cinatra#6254 (owner ruling "3410 B": the artifact extension owns the table of
// its items). The development scan's artifact branch puts an artifact
// extension's declared tables in place through the same host activation the
// agent road uses (cinatra#3462). The activation is injected here; the real
// database half is in
// integration/artifact-declared-tables-provisioning-6254.integration.test.ts.
// The names are made up.

vi.mock("@cinatra-ai/skills", () => ({
  registerColocatedWorkspaceSkills: vi.fn(async () => []),
  deriveSkillRegistration: vi.fn(),
  registerExtensionSkill: vi.fn(),
  registerPackageAgentSkill: vi.fn(),
}));
vi.mock("@cinatra-ai/objects/register-artifact-extensions", () => ({
  registerArtifactExtensions: vi.fn(() => 0),
}));

import { __loadOnePackageForTests as loadOnePackage } from "@/lib/extensions-dev-watcher";

const PKG = "@fixture-vendor/x6254-ledger";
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

let tmpRoot: string;

function writePkg(cinatra: Record<string, unknown>): string {
  const dir = path.join(tmpRoot, "x6254-ledger");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: PKG, version: "0.0.1", cinatra }, null, 2));
  return dir;
}

beforeEach(() => {
  tmpRoot = mkdtempSync(path.join(tmpdir(), "dev-watcher-6254-"));
});
afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("development scan — an artifact extension's declared tables (cinatra#6254)", () => {
  it("activates the declared tables of an artifact package that declares them", async () => {
    const dir = writePkg({ kind: "artifact", artifact: {}, declaredTables: DECLARED_TABLES });
    const activate = vi.fn(async () => {});
    const res = await loadOnePackage(dir, { activateArtifactDeclaredTables: activate });
    expect(res.kind).toBe("artifact");
    expect(activate).toHaveBeenCalledTimes(1);
    expect(activate).toHaveBeenCalledWith({ packageName: PKG, packageDir: dir });
  });

  it("a failed activation is logged with the package name and does not break the scan", async () => {
    const dir = writePkg({ kind: "artifact", artifact: {}, declaredTables: DECLARED_TABLES });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const activate = vi.fn(async () => {
      throw new Error("x6254 database unreachable");
    });
    const res = await loadOnePackage(dir, { activateArtifactDeclaredTables: activate });
    expect(res.kind).toBe("artifact");
    expect(activate).toHaveBeenCalledTimes(1);
    const logged = warn.mock.calls.flat().join(" ");
    expect(logged).toContain(PKG);
    expect(logged).toContain("x6254 database unreachable");
  });

  // red-first-pin: an artifact package that declares no tables never reaches the activation
  it("an artifact package that declares no tables never reaches the activation", async () => {
    const dir = writePkg({ kind: "artifact", artifact: {} });
    const activate = vi.fn(async () => {});
    const res = await loadOnePackage(dir, { activateArtifactDeclaredTables: activate });
    expect(res.kind).toBe("artifact");
    expect(activate).not.toHaveBeenCalled();
  });
});

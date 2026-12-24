import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// cinatra#5197: a development boot repairs a MISSING canonical install record
// for a loaded `kind:"skill"` package, the way it already does for artifact
// packages (cinatra#2536). Without a record, an agent that requires the skill
// extension is refused at start ("requires ... which is not installed").
//
// The statuses the product writes are active, archived and locked; the rows
// seeded here use those only. The repair has the behaviour of the artifact
// repair: it writes a record where NONE exists and never touches an existing
// one. A package that was hard-uninstalled but still lies in the development
// folder has no row either and gets a record again, as artifacts do today (a
// separate, older fault, not part of this change).
//
// These tests drive the REAL boot scan (`loadAllSkillPackagesAtBoot`,
// `loadAllExtensionPackages`) and the REAL repair (`healMissingInstallRecord`)
// against a temp extensions tree. Only the canonical store's two seams (the
// row read and the lifecycle write) are replaced, by one in-memory table.

type Row = {
  id: string;
  packageName: string;
  status: string;
  organizationId: string | null;
  kind: string | null;
  isDefault: boolean;
  version: string | null;
  source?: { type?: string; path?: string; version?: string };
};

const { table, installCalls } = vi.hoisted(() => ({
  table: [] as Array<Record<string, unknown>>,
  installCalls: [] as Array<Record<string, unknown>>,
}));

vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionsByPackageName: vi.fn(async (packageName: string) =>
    table.filter((r) => r.packageName === packageName),
  ),
}));
vi.mock("@cinatra-ai/extensions/lifecycle-primitive", () => ({
  installExtensionManifest: vi.fn(async (row: Record<string, unknown>) => {
    installCalls.push(row);
    table.push({
      id: row.id,
      packageName: row.packageName,
      status: "active",
      organizationId: row.organizationId ?? null,
      kind: row.kind,
      isDefault: true,
      version: row.version,
      source: row.source,
    });
  }),
}));
vi.mock("@cinatra-ai/extensions/dev-version", () => ({
  recordDevExtensionVersion: vi.fn(async () => ({ ok: true, updated: 0, skipped: [] })),
}));
vi.mock("@cinatra-ai/skills", () => ({
  registerExtensionSkill: vi.fn(),
  registerPackageAgentSkill: vi.fn(),
  deriveSkillRegistration: vi.fn(),
  registerColocatedWorkspaceSkills: vi.fn(async () => []),
}));
vi.mock("@cinatra-ai/objects/register-artifact-extensions", () => ({
  registerArtifactExtensions: vi.fn(() => 0),
}));

import * as watcher from "@/lib/extensions-dev-watcher";

const PKG = "@example-vendor/some-skill";
let tmpRoot: string;
let pkgDir: string;
const priorMode = process.env.CINATRA_RUNTIME_MODE;
const priorKill = process.env.CINATRA_DISABLE_INSTALL_RECORD_HEAL;

function writeSkillPackage(name = PKG, kind = "skill"): void {
  const [vendor, slug] = name.replace(/^@/, "").split("/");
  pkgDir = path.join(tmpRoot, vendor!, slug!);
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(
    path.join(pkgDir, "package.json"),
    JSON.stringify({ name, version: "1.2.3", cinatra: { kind } }),
  );
}

function row(partial: Partial<Row>): Record<string, unknown> {
  return {
    id: "iext_existing",
    packageName: PKG,
    status: "active",
    organizationId: null,
    kind: "skill",
    isDefault: true,
    version: "1.2.3",
    ...partial,
  };
}

beforeEach(() => {
  tmpRoot = mkdtempSync(path.join(tmpdir(), "skill-record-heal-"));
  table.length = 0;
  installCalls.length = 0;
  process.env.CINATRA_RUNTIME_MODE = "development";
  delete process.env.CINATRA_DISABLE_INSTALL_RECORD_HEAL;
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
  vi.restoreAllMocks();
  if (priorMode === undefined) delete process.env.CINATRA_RUNTIME_MODE;
  else process.env.CINATRA_RUNTIME_MODE = priorMode;
  if (priorKill === undefined) delete process.env.CINATRA_DISABLE_INSTALL_RECORD_HEAL;
  else process.env.CINATRA_DISABLE_INSTALL_RECORD_HEAL = priorKill;
});

describe("dev boot repairs a missing install record for a loaded skill package (cinatra#5197)", () => {
  it("creates one live platform record of kind skill when none exists", async () => {
    writeSkillPackage();
    await watcher.loadAllSkillPackagesAtBoot(tmpRoot);

    expect(installCalls).toHaveLength(1);
    expect(installCalls[0]).toMatchObject({
      packageName: PKG,
      kind: "skill",
      ownerLevel: "platform",
      organizationId: null,
      version: "1.2.3",
    });
    expect(table).toHaveLength(1);
    expect(table[0]).toMatchObject({ packageName: PKG, kind: "skill", status: "active" });
  });

  it("writes nothing on a second boot (idempotent)", async () => {
    writeSkillPackage();
    await watcher.loadAllSkillPackagesAtBoot(tmpRoot);
    await watcher.loadAllSkillPackagesAtBoot(tmpRoot);
    expect(installCalls).toHaveLength(1);
    expect(table).toHaveLength(1);
  });

  it("never re-activates a record a person archived", async () => {
    writeSkillPackage();
    table.push(row({ status: "archived" }));
    await watcher.loadAllSkillPackagesAtBoot(tmpRoot);
    expect(installCalls).toHaveLength(0);
    expect(table).toHaveLength(1);
    expect(table[0]).toMatchObject({ status: "archived" });
  });

  it("never broadens an organization-only install into an instance-wide one", async () => {
    writeSkillPackage();
    table.push(row({ organizationId: "org_1" }));
    await watcher.loadAllSkillPackagesAtBoot(tmpRoot);
    expect(installCalls).toHaveLength(0);
    expect(table).toHaveLength(1);
  });

  it("leaves a live record alone", async () => {
    writeSkillPackage();
    table.push(row({}));
    await watcher.loadAllSkillPackagesAtBoot(tmpRoot);
    expect(installCalls).toHaveLength(0);
  });

  it("honours the existing kill switch", async () => {
    writeSkillPackage();
    process.env.CINATRA_DISABLE_INSTALL_RECORD_HEAL = "true";
    await watcher.loadAllSkillPackagesAtBoot(tmpRoot);
    expect(installCalls).toHaveLength(0);
  });

  it("changes nothing outside development, even when the scan asks to heal", async () => {
    writeSkillPackage();
    process.env.CINATRA_RUNTIME_MODE = "production";
    await watcher.loadAllExtensionPackages(tmpRoot, { healInstallRecords: true });
    expect(installCalls).toHaveLength(0);
    expect(table).toHaveLength(0);
  });

  it("changes nothing when the scan does not ask to heal (fixture-driven loader paths)", async () => {
    writeSkillPackage();
    await watcher.loadAllExtensionPackages(tmpRoot);
    expect(installCalls).toHaveLength(0);
  });

  it("does not create a record for a package that is not a skill", async () => {
    writeSkillPackage("@example-vendor/some-connector", "connector");
    await watcher.loadAllSkillPackagesAtBoot(tmpRoot);
    expect(installCalls).toHaveLength(0);
  });

  it("the single-package reload helper repairs the same way and never throws", async () => {
    writeSkillPackage();
    await expect(
      watcher.healSkillInstallRecordForLoadedPackage(
        { kind: "skill", packageName: PKG, packageVersion: "1.2.3" },
        pkgDir,
      ),
    ).resolves.toBeUndefined();
    expect(installCalls).toHaveLength(1);

    // A store failure is reported, not thrown.
    table.length = 0;
    installCalls.length = 0;
    const store = await import("@cinatra-ai/extensions/canonical-store");
    vi.mocked(store.readInstalledExtensionsByPackageName).mockRejectedValueOnce(new Error("db down"));
    await expect(
      watcher.healSkillInstallRecordForLoadedPackage(
        { kind: "skill", packageName: PKG, packageVersion: "1.2.3" },
        pkgDir,
      ),
    ).resolves.toBeUndefined();
    expect(installCalls).toHaveLength(0);
  });
});

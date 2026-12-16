import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// cinatra#5197: a development boot repairs a MISSING canonical install record
// for a loaded `kind:"skill"` package, the way it does for artifact packages
// (cinatra#2536). Without a record, an agent that requires the skill extension
// is refused at start ("requires ... which is not installed").
//
// The repair must never undo an operator's decision. The product writes three
// statuses only (active, archived, locked), and a hard uninstall of an on-disk
// package deletes its row while the folder under extensions/ stays. So these
// tests drive the REAL boot scan, the REAL repair, the REAL development-version
// record and the REAL lifecycle primitive (`uninstall`) over one in-memory
// canonical table, and assert what the next boot does after a real uninstall.

type Stored = { id: string; packageName: string; status: string; source?: unknown } & Record<string, unknown>;
const { table, inserts } = vi.hoisted(() => ({
  table: [] as Stored[],
  inserts: { count: 0 },
}));

vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionsByPackageName: vi.fn(async (packageName: string) =>
    table.filter((r) => r.packageName === packageName),
  ),
  readInstalledExtensionById: vi.fn(async (id: string) => table.find((r) => r.id === id) ?? null),
  _internalInsertInstalledExtension: vi.fn(async (row: Stored) => {
    inserts.count += 1;
    const stored = { isDefault: true, ...row, createdAt: new Date(), updatedAt: new Date() };
    table.push(stored);
    return stored;
  }),
  _internalUpdateInstalledExtensionStatus: vi.fn(async (id: string, status: string) => {
    const r = table.find((x) => x.id === id)!;
    r.status = status;
    return r;
  }),
  _internalUpdateInstalledExtensionSource: vi.fn(async (id: string, source: unknown) => {
    const r = table.find((x) => x.id === id)!;
    r.source = source;
    return r;
  }),
  _internalDeleteInstalledExtension: vi.fn(async (id: string) => {
    const i = table.findIndex((x) => x.id === id);
    if (i >= 0) table.splice(i, 1);
  }),
}));
vi.mock("../../../packages/extensions/src/permissions-store", () => ({
  deleteExtensionPermissions: vi.fn(async () => undefined),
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
import { healMissingInstallRecord } from "@/lib/extension-install-anchor";
import { transitionExtensionLifecycle } from "@cinatra-ai/extensions/lifecycle-primitive";

const PKG = "@example-vendor/some-skill";
const ADMIN = { actor: { source: "test" }, reason: "unit-test" };
// The dev tree is `<cwd>/extensions`; the fixture tree keeps that shape.
let cwdRoot: string;
let tmpRoot: string;
let pkgDir: string;
const priorMode = process.env.CINATRA_RUNTIME_MODE;
const priorKill = process.env.CINATRA_DISABLE_INSTALL_RECORD_HEAL;

function writePackage(name = PKG, kind = "skill"): void {
  const [vendor, slug] = name.replace(/^@/, "").split("/");
  pkgDir = path.join(tmpRoot, vendor!, slug!);
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(
    path.join(pkgDir, "package.json"),
    JSON.stringify({ name, version: "1.2.3", cinatra: { kind } }),
  );
}

function seed(partial: Partial<Stored>): void {
  table.push({
    id: "iext_existing",
    packageName: PKG,
    ownerLevel: "platform",
    ownerId: null,
    organizationId: null,
    kind: "skill",
    status: "active",
    isDefault: true,
    version: "1.2.3",
    source: { type: "verdaccio", registryUrl: "r", packageName: PKG, version: "1.2.3", integrity: "x" },
    ...partial,
  });
}

/** What the platform admin's package-wide uninstall does to every row. */
async function uninstallEveryRow(): Promise<void> {
  for (const row of [...table]) {
    await transitionExtensionLifecycle(row.id, "uninstall", ADMIN);
  }
}

beforeEach(() => {
  cwdRoot = mkdtempSync(path.join(tmpdir(), "skill-record-heal-"));
  tmpRoot = path.join(cwdRoot, "extensions");
  mkdirSync(tmpRoot, { recursive: true });
  table.length = 0;
  inserts.count = 0;
  process.env.CINATRA_RUNTIME_MODE = "development";
  delete process.env.CINATRA_DISABLE_INSTALL_RECORD_HEAL;
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  rmSync(cwdRoot, { recursive: true, force: true });
  vi.restoreAllMocks();
  if (priorMode === undefined) delete process.env.CINATRA_RUNTIME_MODE;
  else process.env.CINATRA_RUNTIME_MODE = priorMode;
  if (priorKill === undefined) delete process.env.CINATRA_DISABLE_INSTALL_RECORD_HEAL;
  else process.env.CINATRA_DISABLE_INSTALL_RECORD_HEAL = priorKill;
});

describe("dev boot repairs a missing install record for a loaded skill package (cinatra#5197)", () => {
  it("creates one live platform record of kind skill when none exists", async () => {
    writePackage();
    await watcher.loadAllSkillPackagesAtBoot(tmpRoot);

    expect(inserts.count).toBe(1);
    expect(table).toHaveLength(1);
    expect(table[0]).toMatchObject({
      packageName: PKG,
      kind: "skill",
      status: "active",
      ownerLevel: "platform",
      organizationId: null,
      version: "1.2.3",
    });
  });

  it("writes nothing on a second boot (idempotent)", async () => {
    writePackage();
    await watcher.loadAllSkillPackagesAtBoot(tmpRoot);
    await watcher.loadAllSkillPackagesAtBoot(tmpRoot);
    expect(inserts.count).toBe(1);
    expect(table).toHaveLength(1);
  });

  it("never re-activates a record a person archived", async () => {
    writePackage();
    seed({ status: "archived" });
    await watcher.loadAllSkillPackagesAtBoot(tmpRoot);
    expect(inserts.count).toBe(0);
    expect(table).toHaveLength(1);
    expect(table[0]).toMatchObject({ status: "archived" });
  });

  it("never broadens an organization-only install into an instance-wide one", async () => {
    writePackage();
    seed({ ownerLevel: "organization", ownerId: "org_1", organizationId: "org_1" });
    await watcher.loadAllSkillPackagesAtBoot(tmpRoot);
    expect(inserts.count).toBe(0);
    expect(table).toHaveLength(1);
  });

  it("leaves a live record alone", async () => {
    writePackage();
    seed({});
    await watcher.loadAllSkillPackagesAtBoot(tmpRoot);
    expect(inserts.count).toBe(0);
  });

  it("honours the existing kill switch", async () => {
    writePackage();
    process.env.CINATRA_DISABLE_INSTALL_RECORD_HEAL = "true";
    await watcher.loadAllSkillPackagesAtBoot(tmpRoot);
    expect(inserts.count).toBe(0);
  });

  it("changes nothing outside development, even when the scan asks to heal", async () => {
    writePackage();
    process.env.CINATRA_RUNTIME_MODE = "production";
    await watcher.loadAllExtensionPackages(tmpRoot, { healInstallRecords: true });
    expect(inserts.count).toBe(0);
    expect(table).toHaveLength(0);
  });

  it("changes nothing when the scan does not ask to heal (fixture-driven loader paths)", async () => {
    writePackage();
    await watcher.loadAllExtensionPackages(tmpRoot);
    expect(inserts.count).toBe(0);
  });

  it("does not create a record for a package that is not a skill", async () => {
    writePackage("@example-vendor/some-connector", "connector");
    await watcher.loadAllSkillPackagesAtBoot(tmpRoot);
    expect(inserts.count).toBe(0);
  });

  it("the single-package reload helper repairs the same way and never throws", async () => {
    writePackage();
    await expect(
      watcher.healSkillInstallRecordForLoadedPackage(
        { kind: "skill", packageName: PKG, packageVersion: "1.2.3" },
        pkgDir,
      ),
    ).resolves.toBeUndefined();
    expect(inserts.count).toBe(1);

    // A store failure is reported, not thrown.
    table.length = 0;
    inserts.count = 0;
    const store = await import("@cinatra-ai/extensions/canonical-store");
    vi.mocked(store.readInstalledExtensionsByPackageName).mockRejectedValueOnce(new Error("db down"));
    await expect(
      watcher.healSkillInstallRecordForLoadedPackage(
        { kind: "skill", packageName: PKG, packageVersion: "1.2.3" },
        pkgDir,
      ),
    ).resolves.toBeUndefined();
    expect(inserts.count).toBe(0);
  });
});

describe("a real uninstall is a lasting decision the next boot does not undo (cinatra#5197)", () => {
  it("skill: boot, dev-version record, uninstall, boot again leaves an archived record and writes none", async () => {
    writePackage();
    await watcher.loadAllSkillPackagesAtBoot(tmpRoot); // repair
    await watcher.loadAllSkillPackagesAtBoot(tmpRoot); // dev-version record rewrites the source
    expect(table).toHaveLength(1);

    await uninstallEveryRow();
    inserts.count = 0;
    await watcher.loadAllSkillPackagesAtBoot(tmpRoot);

    expect(inserts.count).toBe(0);
    expect(table).toHaveLength(1);
    expect(table[0]).toMatchObject({ packageName: PKG, status: "archived" });
  });

  it("skill: the single-package reload after an uninstall writes none either", async () => {
    writePackage();
    await watcher.loadAllSkillPackagesAtBoot(tmpRoot);
    await uninstallEveryRow();
    inserts.count = 0;
    await watcher.healSkillInstallRecordForLoadedPackage(
      { kind: "skill", packageName: PKG, packageVersion: "1.2.3" },
      pkgDir,
    );
    expect(inserts.count).toBe(0);
    expect(table[0]).toMatchObject({ status: "archived" });
  });

  it("artifact (same shared repair): repair, uninstall, repair again writes none", async () => {
    const name = "@example-vendor/some-artifact";
    writePackage(name, "artifact");
    const repaired = await healMissingInstallRecord({
      packageName: name,
      kind: "artifact",
      packageDir: pkgDir,
      version: "1.2.3",
    });
    expect(repaired.outcome).toBe("repaired");

    await uninstallEveryRow();
    inserts.count = 0;
    const again = await healMissingInstallRecord({
      packageName: name,
      kind: "artifact",
      packageDir: pkgDir,
      version: "1.2.3",
    });
    expect(again.outcome).toBe("refused-archived");
    expect(inserts.count).toBe(0);
  });

  it("a hard factory reset (force_delete) still lets the next boot repair the record", async () => {
    writePackage();
    await watcher.loadAllSkillPackagesAtBoot(tmpRoot);
    await transitionExtensionLifecycle(table[0]!.id, "force_delete", ADMIN);
    expect(table).toHaveLength(0);
    await watcher.loadAllSkillPackagesAtBoot(tmpRoot);
    expect(table).toHaveLength(1);
    expect(table[0]).toMatchObject({ status: "active" });
  });

  it("an uninstall of a package that is NOT in the development tree still deletes its row", async () => {
    seed({
      source: { type: "local", path: "/srv/installed-packages/some-skill", resolvedCommitOrTreeHash: "abc" },
    });
    await uninstallEveryRow();
    expect(table).toHaveLength(0);
  });
});

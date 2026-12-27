/**
 * WHICH PACKAGE'S TABLES A CALL OF THE EXTENSION-DATA TOOL REACHES (cinatra#6254).
 *
 * A focused unit test of `resolveExtensionDataTarget`: the caller's own tables,
 * the declared tables of an installed artifact extension the caller's own
 * manifest depends on, and a refusal for every other case. The install rows and
 * the pinned manifest of the target are injected; nothing reaches a database.
 *
 * Every package name here is made up.
 *
 *   pnpm exec vitest run src/lib/__tests__/extension-data-dependency-6254.test.ts
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db/pooled", () => ({
  getPooledDb: () => {
    throw new Error("no database in this unit test");
  },
}));
vi.mock("@/lib/postgres-config", () => ({
  getPostgresConnectionString: () => "postgres://unused",
  postgresSchema: "cinatra",
}));
vi.mock("@/lib/postgres-schema-init", () => ({ ensurePostgresSchema: () => {} }));
vi.mock("@/lib/extension-run-package", () => ({
  loadPinnedExtensionManifest: async () => {
    throw new Error("the manifest loader is injected in this test");
  },
}));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionsByPackageName: async () => {
    throw new Error("the install rows are injected in this test");
  },
}));

import { ExtensionDataRefusal } from "@/lib/extension-data-tool";

// Imported inside each call, so that on a tree without the module this file
// fails by assertion rather than by a load error.
type Resolve = typeof import("@/lib/extension-data-dependency").resolveExtensionDataTarget;
type ExtensionDataInstallRow = {
  packageName: string;
  kind: string;
  status: string;
  organizationId: string | null;
  source?: import("@cinatra-ai/extensions/canonical-types").ExtensionSource;
  version?: string;
  isDefault?: boolean;
};

async function resolveExtensionDataTarget(...args: Parameters<Resolve>): ReturnType<Resolve> {
  const mod = await import("@/lib/extension-data-dependency");
  return mod.resolveExtensionDataTarget(...args);
}

const AGENT = "@fixture-scope/fixture-finder-agent";
const ARTIFACT = "@fixture-scope/fixture-record-artifacts";
const UNRELATED_ARTIFACT = "@fixture-scope/fixture-other-artifacts";
const CONNECTOR = "@fixture-scope/fixture-connector";
const ORG = "org-1";

const RECORDS_TABLE = {
  name: "records",
  organizationColumn: "org_id",
  runColumn: "run_id",
  columns: [
    { name: "id", type: "text", notNull: true, primaryKey: true },
    { name: "org_id", type: "text", notNull: true },
    { name: "run_id", type: "text", notNull: true },
    { name: "original", type: "jsonb" },
  ],
};

const NOTES_TABLE = {
  name: "notes",
  organizationColumn: "org_id",
  columns: [
    { name: "id", type: "text", notNull: true, primaryKey: true },
    { name: "org_id", type: "text", notNull: true },
    { name: "body", type: "text" },
  ],
};

function edge(packageName: string, kind = "artifact") {
  return {
    packageName,
    kind,
    edgeType: "depends",
    versionConstraint: { kind: "semver-range", range: "^2.0.0" },
    requirement: "required",
  };
}

function caller(cinatraOver: Record<string, unknown> = {}) {
  return {
    packageName: AGENT,
    packageVersion: "1.0.0",
    cinatra: {
      kind: "agent",
      declaredTables: [NOTES_TABLE],
      dependencies: [edge(ARTIFACT), edge(CONNECTOR, "connector")],
      ...cinatraOver,
    },
  };
}

function row(over: Partial<ExtensionDataInstallRow> = {}): ExtensionDataInstallRow {
  return {
    packageName: ARTIFACT,
    kind: "artifact",
    status: "active",
    organizationId: null,
    version: "2.1.0",
    ...over,
  };
}

const ARTIFACT_MANIFEST = { cinatra: { kind: "artifact", declaredTables: [RECORDS_TABLE] } };

function deps(
  rows: readonly ExtensionDataInstallRow[] = [row()],
  manifest: Record<string, unknown> | null = ARTIFACT_MANIFEST,
) {
  const readInstallRows = vi.fn(async () => rows);
  const loadManifest = vi.fn(async () => manifest);
  return { readInstallRows, loadManifest };
}

async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(ExtensionDataRefusal);
    return (err as ExtensionDataRefusal).reason;
  }
  throw new Error("expected a refusal");
}

describe("resolveExtensionDataTarget (cinatra#6254)", () => {
  it("no package: the caller's own declared tables, without reading any install row", async () => {
    const d = deps();
    const target = await resolveExtensionDataTarget(
      { caller: caller(), requestedPackage: undefined, orgId: ORG },
      d,
    );
    expect(target.packageName).toBe(AGENT);
    expect(target.tables.map((t) => t.name)).toEqual(["notes"]);
    expect(target.callerPackageName).toBeUndefined();
    expect(d.readInstallRows).not.toHaveBeenCalled();
    expect(d.loadManifest).not.toHaveBeenCalled();
  });

  it("the caller's own name: the caller's own declared tables", async () => {
    const target = await resolveExtensionDataTarget(
      { caller: caller(), requestedPackage: AGENT, orgId: ORG },
      deps(),
    );
    expect(target.packageName).toBe(AGENT);
    expect(target.tables.map((t) => t.name)).toEqual(["notes"]);
  });

  it("own tables: a caller that declares none is refused", async () => {
    expect(
      await refusal(
        resolveExtensionDataTarget(
          { caller: caller({ declaredTables: [] }), requestedPackage: undefined, orgId: ORG },
          deps(),
        ),
      ),
    ).toBe("declares-no-tables");
  });

  it("an installed artifact dependency: that package's declared tables, at its governing version", async () => {
    const d = deps();
    const target = await resolveExtensionDataTarget(
      { caller: caller(), requestedPackage: ARTIFACT, orgId: ORG },
      d,
    );
    expect(target).toMatchObject({ packageName: ARTIFACT, callerPackageName: AGENT });
    expect(target.tables.map((t) => t.name)).toEqual(["records"]);
    expect(d.readInstallRows).toHaveBeenCalledWith(ARTIFACT);
    expect(d.loadManifest).toHaveBeenCalledWith({ packageName: ARTIFACT, packageVersion: "2.1.0" });
  });

  it("the default version decides among several installed versions", async () => {
    const d = deps([
      row({ version: "2.0.0", isDefault: false }),
      row({
        version: "1.0.0", isDefault: true, organizationId: ORG,
        source: { type: "verdaccio", packageName: ARTIFACT, version: "2.1.0", registryUrl: "https://r.example", integrity: "sha512-x" },
      }),
    ]);
    await resolveExtensionDataTarget({ caller: caller(), requestedPackage: ARTIFACT, orgId: ORG }, d);
    expect(d.loadManifest).toHaveBeenCalledWith({ packageName: ARTIFACT, packageVersion: "2.1.0" });
  });

  it("refuses a package field that is not a package name", async () => {
    for (const requestedPackage of ["", "   ", 7, null, {}]) {
      expect(
        await refusal(
          resolveExtensionDataTarget({ caller: caller(), requestedPackage, orgId: ORG }, deps()),
        ),
      ).toBe("invalid-request");
    }
  });

  it("refuses a package the caller does not declare as an artifact dependency", async () => {
    const d = deps();
    for (const requestedPackage of [UNRELATED_ARTIFACT, CONNECTOR]) {
      expect(
        await refusal(resolveExtensionDataTarget({ caller: caller(), requestedPackage, orgId: ORG }, d)),
      ).toBe("package-not-an-artifact-dependency");
    }
    expect(d.readInstallRows).not.toHaveBeenCalled();
  });

  it("refuses a dependency that is not installed for the organisation", async () => {
    const cases: ExtensionDataInstallRow[][] = [
      [],
      [row({ status: "disabled" })],
      [row({ organizationId: "org-2" })],
      [row({ kind: "agent" })],
      [row({ version: "" })],
    ];
    for (const rows of cases) {
      expect(
        await refusal(
          resolveExtensionDataTarget(
            { caller: caller(), requestedPackage: ARTIFACT, orgId: ORG },
            deps(rows),
          ),
        ),
      ).toBe("dependency-not-an-installed-artifact");
    }
  });

  it("refuses when reading the install rows fails", async () => {
    const d = { readInstallRows: vi.fn(async () => Promise.reject(new Error("down"))), loadManifest: vi.fn() };
    expect(
      await refusal(
        resolveExtensionDataTarget({ caller: caller(), requestedPackage: ARTIFACT, orgId: ORG }, d),
      ),
    ).toBe("dependency-not-an-installed-artifact");
    expect(d.loadManifest).not.toHaveBeenCalled();
  });

  it("refuses several installed versions that no default flag tells apart", async () => {
    expect(
      await refusal(
        resolveExtensionDataTarget(
          { caller: caller(), requestedPackage: ARTIFACT, orgId: ORG },
          deps([row({ version: "2.0.0" }), row({ version: "2.1.0" })]),
        ),
      ),
    ).toBe("dependency-install-ambiguous");
  });

  it("refuses when the installed version's manifest is missing, unreadable or not an artifact", async () => {
    const manifests: (Record<string, unknown> | null)[] = [
      null,
      {},
      { cinatra: { kind: "connector", declaredTables: [RECORDS_TABLE] } },
    ];
    for (const manifest of manifests) {
      expect(
        await refusal(
          resolveExtensionDataTarget(
            { caller: caller(), requestedPackage: ARTIFACT, orgId: ORG },
            deps([row()], manifest),
          ),
        ),
      ).toBe("dependency-not-an-installed-artifact");
    }
    const throwing = { readInstallRows: vi.fn(async () => [row()]), loadManifest: vi.fn(async () => Promise.reject(new Error("x"))) };
    expect(
      await refusal(
        resolveExtensionDataTarget({ caller: caller(), requestedPackage: ARTIFACT, orgId: ORG }, throwing),
      ),
    ).toBe("dependency-not-an-installed-artifact");
  });

  it("refuses an artifact dependency that declares no tables", async () => {
    expect(
      await refusal(
        resolveExtensionDataTarget(
          { caller: caller(), requestedPackage: ARTIFACT, orgId: ORG },
          deps([row()], { cinatra: { kind: "artifact" } }),
        ),
      ),
    ).toBe("declares-no-tables");
  });
});

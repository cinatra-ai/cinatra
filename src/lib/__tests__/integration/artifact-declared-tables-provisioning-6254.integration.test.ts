/**
 * cinatra#6254 (owner ruling "3410 B": the artifact extension owns the table of
 * its items) — AN ARTIFACT EXTENSION'S DECLARED TABLES ARE PUT IN PLACE, ON A
 * REAL POSTGRES, THE SAME WAY AS AN AGENT'S.
 *
 * Two host roads create an extension's role and declared tables:
 *   - the install pipeline's migration step (`applyExtensionMigrationsFromStore`),
 *     which reads the declaration from the materialized manifest whatever its
 *     kind; and
 *   - the development scan. For an agent that is `ensureAgentPackageFromGitFile`
 *     (cinatra#3462); for an artifact it is the artifact branch of the scan's
 *     per-package loader, which this change wires to the same host activation.
 *
 * The claims are claims about the DATABASE (a role in `pg_roles`, a table in the
 * schema, the role's grants), so nothing about the role or the tables is
 * doubled. The names are made up.
 *
 * Run: CINATRA_DB_INTEGRATION_TESTS=1 SUPABASE_DB_URL=<live> \
 *   pnpm exec vitest run --config vitest.config.ts --no-coverage \
 *   src/lib/__tests__/integration/artifact-declared-tables-provisioning-6254.integration.test.ts
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "pg";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

vi.mock("@/lib/postgres-schema-init", () => ({ ensurePostgresSchema: () => {} }));
// The scan's co-located skill walk is not part of this claim.
vi.mock("@cinatra-ai/skills", () => ({
  registerColocatedWorkspaceSkills: vi.fn(async () => []),
  deriveSkillRegistration: vi.fn(),
  registerExtensionSkill: vi.fn(),
  registerPackageAgentSkill: vi.fn(),
}));

const DB_URL = process.env.SUPABASE_DB_URL;
const HAS_DB =
  typeof DB_URL === "string" &&
  DB_URL.length > 0 &&
  !isPlaceholderDbUrl(DB_URL) &&
  !DB_URL.includes("build:build@127.0.0.1:5432/build");
const describeDb = HAS_DB ? describe : describe.skip;

const SUFFIX = randomUUID().replace(/-/g, "").slice(0, 8);
const TEST_SCHEMA = `cinatra_x6254_${SUFFIX}`;
const DEV_PACKAGE = `@fixture-vendor/x6254-dev-${SUFFIX}`;
const INSTALL_PACKAGE = `@fixture-vendor/x6254-inst-${SUFFIX}`;
const q = (s: string) => `"${s.replaceAll('"', '""')}"`;

const DECLARED_TABLES = [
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

let admin: Client;
let fixtureRoot: string;
const roles: string[] = [];

async function writeArtifactPackage(dirName: string, packageName: string, cinatraExtra: Record<string, unknown>) {
  const dir = join(fixtureRoot, dirName);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify(
      {
        name: packageName,
        version: "0.0.1",
        license: "Apache-2.0",
        cinatra: {
          apiVersion: "cinatra.ai/v1",
          kind: "artifact",
          artifact: { accepts: { file: { mimeTypes: ["text/markdown"] } } },
          ...cinatraExtra,
        },
      },
      null,
      2,
    ),
  );
  return dir;
}

async function names(packageName: string) {
  const { extensionDatabaseRoleName, declaredTablePhysicalName } = await import(
    "@cinatra-ai/sdk-extensions/manifest"
  );
  const roleName = extensionDatabaseRoleName(packageName);
  if (!roles.includes(roleName)) roles.push(roleName);
  return { roleName, table: declaredTablePhysicalName(packageName, "items") };
}

async function roleExists(roleName: string): Promise<boolean> {
  const { rowCount } = await admin.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [roleName]);
  return (rowCount ?? 0) > 0;
}

async function tableExists(table: string): Promise<boolean> {
  const { rowCount } = await admin.query(
    "SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2",
    [TEST_SCHEMA, table],
  );
  return (rowCount ?? 0) > 0;
}

async function grantsOn(roleName: string, table: string): Promise<string[]> {
  const { rows } = await admin.query(
    `SELECT privilege_type FROM information_schema.role_table_grants
      WHERE grantee = $1 AND table_schema = $2 AND table_name = $3
      ORDER BY privilege_type`,
    [roleName, TEST_SCHEMA, table],
  );
  return rows.map((r: { privilege_type: string }) => r.privilege_type);
}

beforeAll(async () => {
  if (!HAS_DB) return;
  process.env.SUPABASE_SCHEMA = TEST_SCHEMA;
  admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS ${q(TEST_SCHEMA)} CASCADE`);
  await admin.query(`CREATE SCHEMA ${q(TEST_SCHEMA)}`);
  fixtureRoot = await mkdtemp(join(tmpdir(), "x6254-pkg-"));
  for (const pkg of [DEV_PACKAGE, INSTALL_PACKAGE]) {
    const { roleName } = await names(pkg);
    await admin.query(`DROP ROLE IF EXISTS ${q(roleName)}`);
  }
}, 180_000);

afterAll(async () => {
  if (!HAS_DB) return;
  await admin?.query(`DROP SCHEMA IF EXISTS ${q(TEST_SCHEMA)} CASCADE`).catch(() => {});
  for (const roleName of roles) {
    await admin?.query(`DROP OWNED BY ${q(roleName)} CASCADE`).catch(() => {});
    await admin?.query(`DROP ROLE IF EXISTS ${q(roleName)}`).catch(() => {});
  }
  await admin?.end().catch(() => {});
  if (fixtureRoot) await rm(fixtureRoot, { recursive: true, force: true }).catch(() => {});
  vi.restoreAllMocks();
});

describeDb("cinatra#6254 — an artifact extension's declared tables on a real database", () => {
  it("the development scan creates the artifact extension's role and declared table", async () => {
    const dir = await writeArtifactPackage("x6254-dev", DEV_PACKAGE, { declaredTables: DECLARED_TABLES });
    const { roleName, table } = await names(DEV_PACKAGE);
    expect(await roleExists(roleName)).toBe(false);
    expect(await tableExists(table)).toBe(false);

    const { __loadOnePackageForTests: loadOnePackage } = await import("@/lib/extensions-dev-watcher");
    const res = await loadOnePackage(dir);

    expect(res.kind).toBe("artifact");
    expect(await roleExists(roleName)).toBe(true);
    expect(await tableExists(table)).toBe(true);
    const granted = await grantsOn(roleName, table);
    expect(granted).toEqual(expect.arrayContaining(["DELETE", "INSERT", "SELECT", "UPDATE"]));
  }, 120_000);

  // red-first-pin: the install road creates the artifact extension's role and declared table
  it("the install road creates the artifact extension's role and declared table", async () => {
    const dir = await writeArtifactPackage("x6254-inst", INSTALL_PACKAGE, { declaredTables: DECLARED_TABLES });
    const { roleName, table } = await names(INSTALL_PACKAGE);
    expect(await tableExists(table)).toBe(false);

    const { applyExtensionMigrationsFromStore } = await import("@/lib/extension-migration-host");
    await applyExtensionMigrationsFromStore({
      storeDir: dir,
      packageName: INSTALL_PACKAGE,
      installedPackageNames: [],
    });

    expect(await roleExists(roleName)).toBe(true);
    expect(await tableExists(table)).toBe(true);
    const granted = await grantsOn(roleName, table);
    expect(granted).toEqual(expect.arrayContaining(["DELETE", "INSERT", "SELECT", "UPDATE"]));
  }, 120_000);

  // red-first-pin: the install preflight refuses an invalid artifact declaration with the agent's message
  it("the install preflight refuses an invalid artifact declaration with the agent's message", async () => {
    const invalid = [{ name: "items", organizationColumn: "org_id", columns: [{ name: "org_id", type: "text" }] }];
    const artifactDir = await writeArtifactPackage("x6254-bad-artifact", INSTALL_PACKAGE, { declaredTables: invalid });
    const agentDir = join(fixtureRoot, "x6254-bad-agent");
    await mkdir(agentDir, { recursive: true });
    await writeFile(
      join(agentDir, "package.json"),
      JSON.stringify({ name: INSTALL_PACKAGE, version: "0.0.1", cinatra: { kind: "agent", declaredTables: invalid } }),
    );
    const { preflightExtensionDeclaredTablesFromStore } = await import("@/lib/extension-migration-host");
    const refusal = async (storeDir: string) => {
      try {
        await preflightExtensionDeclaredTablesFromStore({ storeDir, packageName: INSTALL_PACKAGE, installedPackageNames: [] });
      } catch (err) {
        return (err as Error).message;
      }
      return null;
    };
    const agentMessage = await refusal(agentDir);
    expect(agentMessage).toContain("[declared-tables]");
    expect(await refusal(artifactDir)).toBe(agentMessage);
  }, 60_000);
});

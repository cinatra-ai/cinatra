/**
 * AN AGENT WRITES AND READS THE TABLE OF AN ARTIFACT EXTENSION IT DEPENDS ON,
 * ON A REAL POSTGRES (cinatra#6254, piece 2).
 *
 * The whole road from the passthrough down: the run's template names the agent
 * package, the agent's pinned manifest declares a `kind: "artifact"` edge, the
 * artifact is installed for the organisation, and its declared table is the
 * one written. The database half is real: the table and the artifact
 * package's own role are put in place by the host's activation, and the
 * statement runs under that role. Only the registry read and the install-row
 * read are stubbed. Every package name here is made up.
 *
 *   CINATRA_DB_INTEGRATION_TESTS=1 SUPABASE_DB_URL=<live> \
 *     pnpm exec vitest run src/lib/__tests__/extension-data-artifact-dependency-6254.integration.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Client, Pool } from "pg";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const describeDb = HAS_DB ? describe : describe.skip;

const SCHEMA = "cinatra_x6254";
const q = (s: string) => `"${s.replaceAll('"', '""')}"`;

const AGENT = "@fixture-scope/fixture-finder-agent";
const ARTIFACT = "@fixture-scope/fixture-record-artifacts";
const ARTIFACT_ROLE = "ext_fixture_scope_fixture_record_artifacts";
const AGENT_ROLE = "ext_fixture_scope_fixture_finder_agent";
const ARTIFACT_TABLE = "ext_fixture_scope_fixture_record_artifacts_records";
const ORG = "org-6254";
const OTHER_ORG = "org-6254-other";
const RUN = { id: "run-6254", orgId: ORG, runBy: "user-6254", templateId: "tmpl-6254", packageVersion: null };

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
  ],
};
const MANIFESTS: Record<string, Record<string, unknown>> = {
  [AGENT]: {
    cinatra: {
      kind: "agent",
      declaredTables: [NOTES_TABLE],
      dependencies: [
        {
          packageName: ARTIFACT,
          kind: "artifact",
          edgeType: "depends",
          versionConstraint: { kind: "semver-range", range: "^2.0.0" },
          requirement: "required",
        },
      ],
    },
  },
  [ARTIFACT]: { cinatra: { kind: "artifact", declaredTables: [RECORDS_TABLE] } },
};

const shared: { pool?: Pool } = {};
vi.mock("@/lib/db/pooled", async () => ({
  ...(await vi.importActual<typeof import("@/lib/db/pooled")>("@/lib/db/pooled")),
  getPooledDb: () => (shared.pool ??= new Pool({ connectionString: process.env.SUPABASE_DB_URL })),
}));
vi.mock("@/lib/postgres-config", () => ({
  getPostgresConnectionString: () => process.env.SUPABASE_DB_URL,
  postgresSchema: "cinatra_x6254",
}));
vi.mock("@/lib/postgres-schema-init", () => ({ ensurePostgresSchema: () => {} }));
vi.mock("@cinatra-ai/registries", () => ({
  getAgentPackage: async ({ packageName }: { packageName: string }) => ({
    manifest: MANIFESTS[packageName],
  }),
}));
vi.mock("@/lib/verdaccio-config", () => ({ loadVerdaccioConfigForReads: async () => ({}) }));
vi.mock("@cinatra-ai/agents/installed-oas-path", () => ({
  probeInstalledOasPathForRead: () => ({ path: null }),
}));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionsByPackageName: async (packageName: string) => [
    {
      id: `install-${packageName}`,
      packageName,
      kind: "artifact",
      status: "active",
      organizationId: null,
      version: "2.1.0",
      isDefault: true,
    },
  ],
}));
vi.mock("@/lib/authz/audit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authz/audit")>()),
  logAuditEvent: async () => {},
}));

let admin: Client;

async function dispatch(input: Record<string, unknown>) {
  const { dispatchExtensionScopedTool } = await import("@/lib/extension-scoped-tools");
  return dispatchExtensionScopedTool({ tool: "extension_data", input, run: RUN });
}

describeDb("an agent uses its artifact dependency's table on a real store (cinatra#6254)", () => {
  beforeAll(async () => {
    admin = new Client({ connectionString: DB_URL });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${q(SCHEMA)} CASCADE`);
    await admin.query(`CREATE SCHEMA ${q(SCHEMA)}`);
    for (const role of [ARTIFACT_ROLE, AGENT_ROLE]) {
      await admin.query(`DROP ROLE IF EXISTS ${q(role)}`);
    }
    await admin.query(
      `CREATE TABLE ${q(SCHEMA)}."agent_templates" (id text PRIMARY KEY, package_name text, package_version text)`,
    );
    await admin.query(
      `INSERT INTO ${q(SCHEMA)}."agent_templates" VALUES ($1, $2, '1.0.0')`,
      [RUN.templateId, AGENT],
    );
    const { planExtensionDeclaredTables, ensureExtensionDatabaseObjects } = await import(
      "@/lib/extension-migration-host"
    );
    for (const [packageName, table] of [
      [ARTIFACT, RECORDS_TABLE],
      [AGENT, NOTES_TABLE],
    ] as const) {
      const plan = planExtensionDeclaredTables({ packageName, declaredTables: [table] });
      if (!plan) throw new Error(`${packageName} declares a table — the plan must not be null`);
      await ensureExtensionDatabaseObjects({ client: admin as never, schemaName: SCHEMA, plan });
    }
    // Another organisation's row and another run's row, written by the HOST.
    await admin.query(
      `INSERT INTO ${q(SCHEMA)}.${q(ARTIFACT_TABLE)} (id, org_id, run_id) VALUES ` +
        `('foreign-org', $1, $2), ('foreign-run', $3, 'run-other')`,
      [OTHER_ORG, RUN.id, ORG],
    );
  }, 120_000);

  afterAll(async () => {
    await shared.pool?.end().catch(() => {});
    if (!admin) return;
    await admin.query(`DROP SCHEMA IF EXISTS ${q(SCHEMA)} CASCADE`).catch(() => {});
    for (const role of [ARTIFACT_ROLE, AGENT_ROLE]) {
      await admin.query(`DROP ROLE IF EXISTS ${q(role)}`).catch(() => {});
    }
    await admin.end().catch(() => {});
  });

  it("writes the row with the run's organisation and run, and reads back only this run's rows", async () => {
    const written = await dispatch({
      operation: "insert",
      package: ARTIFACT,
      table: "records",
      values: { id: "r1", original: { name: "Example" } },
    });
    expect(written).toEqual({
      ok: true,
      result: { rows: [{ id: "r1", org_id: ORG, original: { name: "Example" } }], rowCount: 1, table: ARTIFACT_TABLE },
    });
    const stored = await admin.query(
      `SELECT org_id, run_id FROM ${q(SCHEMA)}.${q(ARTIFACT_TABLE)} WHERE id = 'r1'`,
    );
    expect(stored.rows).toEqual([{ org_id: ORG, run_id: RUN.id }]);

    const read = await dispatch({
      operation: "select",
      package: ARTIFACT,
      table: "records",
      where: { run_id: { boundRun: true } },
    });
    expect(read).toMatchObject({ ok: true, result: { rows: [{ id: "r1" }], rowCount: 1 } });

    // The organisation floor holds without the run marker too.
    const wide = await dispatch({ operation: "select", package: ARTIFACT, table: "records" });
    expect(wide.ok).toBe(true);
    if (wide.ok) {
      const ids = (wide.result as { rows: Array<{ id: string }> }).rows.map((r) => r.id).sort();
      expect(ids).toEqual(["foreign-run", "r1"]);
    }
  });
});

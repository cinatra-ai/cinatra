/**
 * AN AGENT USES THE TABLE OF AN ARTIFACT EXTENSION IT DEPENDS ON (cinatra#6254,
 * piece 2; owner entry 3410 B: the artifact extension owns the table of its
 * items).
 *
 * Through the existing `extension_data` tool, a request may name the package
 * whose declared table it uses. Admitted only for an installed, live artifact
 * extension that the run's OWN pinned manifest declares as a `kind: "artifact"`
 * dependency, and only for that package's declared tables. The organisation and
 * run columns are bound by the host exactly as for the agent's own tables, and
 * the statement runs under the artifact package's own database role. Everything
 * else is refused before any statement reaches the database.
 *
 * Every package name here is made up.
 *
 *   pnpm exec vitest run src/lib/__tests__/extension-data-artifact-dependency-6254.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const poolQuery = vi.fn();
const clientQuery = vi.fn();
const getAgentPackage = vi.fn();
const readInstalledExtensionsByPackageName = vi.fn();
const auditEvents: Record<string, unknown>[] = [];

vi.mock("@/lib/db/pooled", async () => ({
  ...(await vi.importActual<typeof import("@/lib/db/pooled")>("@/lib/db/pooled")),
  getPooledDb: () => ({
    query: (...a: unknown[]) => poolQuery(...a),
    connect: async () => ({ query: (...a: unknown[]) => clientQuery(...a), release: () => {} }),
  }),
}));
vi.mock("@/lib/postgres-config", () => ({
  getPostgresConnectionString: () => "postgres://unused",
  postgresSchema: "cinatra",
}));
vi.mock("@/lib/postgres-schema-init", () => ({ ensurePostgresSchema: () => {} }));
vi.mock("@cinatra-ai/registries", () => ({
  getAgentPackage: (...a: unknown[]) => getAgentPackage(...a),
}));
vi.mock("@/lib/verdaccio-config", () => ({ loadVerdaccioConfigForReads: async () => ({}) }));
vi.mock("@cinatra-ai/agents/installed-oas-path", () => ({
  probeInstalledOasPathForRead: () => ({ path: null }),
}));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionsByPackageName: (...a: unknown[]) =>
    readInstalledExtensionsByPackageName(...a),
}));
vi.mock("@/lib/authz/audit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authz/audit")>()),
  logAuditEvent: async (e: Record<string, unknown>) => {
    auditEvents.push(e);
  },
}));

const AGENT = "@fixture-scope/fixture-finder-agent";
const ARTIFACT = "@fixture-scope/fixture-record-artifacts";
const UNRELATED_ARTIFACT = "@fixture-scope/fixture-other-artifacts";
const CONNECTOR = "@fixture-scope/fixture-connector";

const ARTIFACT_ROLE = "ext_fixture_scope_fixture_record_artifacts";
const AGENT_ROLE = "ext_fixture_scope_fixture_finder_agent";
const ARTIFACT_TABLE = "ext_fixture_scope_fixture_record_artifacts_records";
const AGENT_TABLE = "ext_fixture_scope_fixture_finder_agent_notes";

const RUN = {
  id: "run-1",
  orgId: "org-1",
  runBy: "user-1",
  templateId: "tmpl-1",
  packageVersion: "1.0.0",
};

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

function artifactEdge(packageName: string) {
  return {
    packageName,
    kind: "artifact",
    edgeType: "depends",
    versionConstraint: { kind: "semver-range", range: "^2.0.0" },
    requirement: "required",
  };
}

const MANIFESTS: Record<string, Record<string, unknown>> = {
  [AGENT]: {
    cinatra: {
      kind: "agent",
      declaredTables: [NOTES_TABLE],
      dependencies: [
        artifactEdge(ARTIFACT),
        // An edge on a connector, declared as what it is: never a table road.
        { ...artifactEdge(CONNECTOR), kind: "connector" },
      ],
    },
  },
  [ARTIFACT]: { cinatra: { kind: "artifact", declaredTables: [RECORDS_TABLE] } },
  [UNRELATED_ARTIFACT]: { cinatra: { kind: "artifact", declaredTables: [RECORDS_TABLE] } },
  [CONNECTOR]: { cinatra: { kind: "connector", declaredTables: [RECORDS_TABLE] } },
};

function installRow(packageName: string, over: Record<string, unknown> = {}) {
  return {
    id: `install-${packageName}`,
    packageName,
    kind: "artifact",
    status: "active",
    organizationId: null,
    version: "2.1.0",
    isDefault: true,
    ...over,
  };
}

/** The statements the tool ran on its own connection, without the transaction frame. */
function dataStatements(): Array<{ text: string; values: unknown[] }> {
  return clientQuery.mock.calls
    .map(([text, values]) => ({ text: String(text), values: (values ?? []) as unknown[] }))
    .filter((s) => !/^(BEGIN|COMMIT|ROLLBACK)$/.test(s.text) && !s.text.startsWith("SET LOCAL ROLE"));
}

function roleStatements(): string[] {
  return clientQuery.mock.calls
    .map(([text]) => String(text))
    .filter((t) => t.startsWith("SET LOCAL ROLE"));
}

async function dispatch(input: Record<string, unknown>) {
  const { dispatchExtensionScopedTool } = await import("@/lib/extension-scoped-tools");
  return dispatchExtensionScopedTool({ tool: "extension_data", input, run: RUN });
}

beforeEach(() => {
  auditEvents.length = 0;
  poolQuery.mockReset();
  clientQuery.mockReset();
  getAgentPackage.mockReset();
  readInstalledExtensionsByPackageName.mockReset();
  poolQuery.mockResolvedValue({ rows: [{ package_name: AGENT, package_version: "1.0.0" }] });
  getAgentPackage.mockImplementation(async ({ packageName }: { packageName: string }) => ({
    manifest: MANIFESTS[packageName],
  }));
  readInstalledExtensionsByPackageName.mockImplementation(async (packageName: string) =>
    packageName === CONNECTOR
      ? [installRow(packageName, { kind: "connector" })]
      : [installRow(packageName)],
  );
  clientQuery.mockImplementation(async (text: string) =>
    /^(BEGIN|COMMIT|ROLLBACK)$/.test(text) || text.startsWith("SET LOCAL ROLE")
      ? { rows: [], rowCount: null }
      : { rows: [{ id: "r1" }], rowCount: 1 },
  );
});

afterEach(() => {
  vi.resetModules();
});

describe("an agent uses the declared table of an artifact extension it depends on", () => {
  it("writes the dependency's table under the artifact's own role, organisation and run bound by the host", async () => {
    const outcome = await dispatch({
      operation: "insert",
      package: ARTIFACT,
      table: "records",
      values: { id: "r1", original: { name: "Example" } },
    });
    expect(outcome).toEqual({ ok: true, result: { rows: [{ id: "r1" }], rowCount: 1, table: ARTIFACT_TABLE } });
    expect(roleStatements()).toEqual([`SET LOCAL ROLE "${ARTIFACT_ROLE}"`]);
    const [insert] = dataStatements();
    expect(insert.text).toContain(`INSERT INTO "cinatra"."${ARTIFACT_TABLE}" ("org_id", "run_id", "id", "original")`);
    expect(insert.values.slice(0, 3)).toEqual([RUN.orgId, RUN.id, "r1"]);
    // The installed artifact's manifest was read at its INSTALLED version.
    expect(getAgentPackage).toHaveBeenCalledWith(
      expect.objectContaining({ packageName: ARTIFACT, packageVersion: "2.1.0" }),
      expect.anything(),
    );
    // The audit names the table's owner AND the calling agent.
    const allowed = auditEvents.find((e) => e.decision === "allowed" && e.resourceType === "extension_table");
    expect(allowed?.metadata).toMatchObject({ extension: ARTIFACT, callerExtension: AGENT, table: ARTIFACT_TABLE });
  });

  it("reads the dependency's table inside the run's organisation and this run's rows", async () => {
    const outcome = await dispatch({
      operation: "select",
      package: ARTIFACT,
      table: "records",
      where: { run_id: { boundRun: true } },
    });
    expect(outcome.ok).toBe(true);
    const [select] = dataStatements();
    expect(select.text).toBe(
      `SELECT "id", "org_id", "original" FROM "cinatra"."${ARTIFACT_TABLE}" ` +
        `WHERE "org_id" = $1 AND "run_id" = $2 LIMIT 100`,
    );
    expect(select.values).toEqual([RUN.orgId, RUN.id]);
  });

  it("refuses a package the agent does not declare as an artifact dependency", async () => {
    const outcome = await dispatch({ operation: "select", package: UNRELATED_ARTIFACT, table: "records" });
    expect(outcome).toMatchObject({ ok: false, status: 403 });
    if (outcome.ok) return;
    expect(outcome.error).toBe(
      `extension_data: ${AGENT} does not declare ${UNRELATED_ARTIFACT} as an artifact dependency — ` +
        `the tool reaches only the caller's own tables and the tables of the artifact extensions it depends on`,
    );
    expect(clientQuery).not.toHaveBeenCalled();
    expect(readInstalledExtensionsByPackageName).not.toHaveBeenCalled();
  });

  it("refuses a package that is no artifact extension, declared as such or not", async () => {
    const asConnector = await dispatch({ operation: "select", package: CONNECTOR, table: "records" });
    expect(asConnector).toMatchObject({ ok: false, status: 403 });
    if (!asConnector.ok) expect(asConnector.error).toMatch(/does not declare .* as an artifact dependency/);

    // The agent's edge CLAIMS artifact, but the installed package is not one.
    MANIFESTS[AGENT] = {
      cinatra: { ...(MANIFESTS[AGENT].cinatra as object), dependencies: [artifactEdge(CONNECTOR)] },
    };
    try {
      const claimed = await dispatch({ operation: "select", package: CONNECTOR, table: "records" });
      expect(claimed).toMatchObject({ ok: false, status: 403 });
      if (!claimed.ok) {
        expect(claimed.error).toBe(
          `extension_data: ${CONNECTOR} is not an installed artifact extension for this organisation`,
        );
      }
      // An installed artifact row whose manifest is no artifact is refused too.
      readInstalledExtensionsByPackageName.mockResolvedValue([installRow(CONNECTOR)]);
      const manifestSays = await dispatch({ operation: "select", package: CONNECTOR, table: "records" });
      expect(manifestSays).toMatchObject({ ok: false, status: 403 });
    } finally {
      MANIFESTS[AGENT] = {
        cinatra: {
          kind: "agent",
          declaredTables: [NOTES_TABLE],
          dependencies: [artifactEdge(ARTIFACT), { ...artifactEdge(CONNECTOR), kind: "connector" }],
        },
      };
    }
    expect(clientQuery).not.toHaveBeenCalled();
  });

  it("refuses an artifact that is not installed for the run's organisation", async () => {
    readInstalledExtensionsByPackageName.mockResolvedValue([
      installRow(ARTIFACT, { organizationId: "org-other" }),
      installRow(ARTIFACT, { status: "archived" }),
    ]);
    const outcome = await dispatch({ operation: "select", package: ARTIFACT, table: "records" });
    expect(outcome).toMatchObject({ ok: false, status: 403 });
    if (!outcome.ok) expect(outcome.error).toMatch(/is not an installed artifact extension for this organisation/);
    expect(clientQuery).not.toHaveBeenCalled();
  });

  it("refuses a table the artifact does not declare", async () => {
    const outcome = await dispatch({ operation: "select", package: ARTIFACT, table: "notes" });
    expect(outcome).toMatchObject({ ok: false, status: 403 });
    if (!outcome.ok) {
      expect(outcome.error).toBe(
        `extension_data: ${ARTIFACT} does not declare a table named "notes" — ` +
          `the tool operates only on that package's declared tables`,
      );
    }
    expect(clientQuery).not.toHaveBeenCalled();
  });

  it("refuses a request that names another organisation's or another run's rows", async () => {
    const otherOrg = await dispatch({
      operation: "select",
      package: ARTIFACT,
      table: "records",
      where: { org_id: "org-other" },
    });
    expect(otherOrg).toMatchObject({ ok: false, status: 403 });
    if (!otherOrg.ok) expect(otherOrg.error).toMatch(/organisation column "org_id" is injected by the host/);

    const otherRun = await dispatch({
      operation: "insert",
      package: ARTIFACT,
      table: "records",
      values: { id: "r2", run_id: "run-other" },
    });
    expect(otherRun).toMatchObject({ ok: false, status: 403 });
    if (!otherRun.ok) expect(otherRun.error).toMatch(/run column "run_id" is bound by the host/);
    expect(clientQuery).not.toHaveBeenCalled();
  });

  it("leaves the agent's own tables as they were", async () => {
    const outcome = await dispatch({ operation: "select", table: "notes" });
    expect(outcome.ok).toBe(true);
    expect(roleStatements()).toEqual([`SET LOCAL ROLE "${AGENT_ROLE}"`]);
    const [select] = dataStatements();
    expect(select.text).toBe(
      `SELECT "id", "org_id", "body" FROM "cinatra"."${AGENT_TABLE}" WHERE "org_id" = $1 LIMIT 100`,
    );
    expect(readInstalledExtensionsByPackageName).not.toHaveBeenCalled();

    // Naming its own package is the same call.
    clientQuery.mockClear();
    const named = await dispatch({ operation: "select", package: AGENT, table: "notes" });
    expect(named.ok).toBe(true);
    expect(roleStatements()).toEqual([`SET LOCAL ROLE "${AGENT_ROLE}"`]);

    // And its own tables are still not reachable under the artifact's name.
    clientQuery.mockClear();
    const crossed = await dispatch({ operation: "select", package: ARTIFACT, table: "notes" });
    expect(crossed.ok).toBe(false);
    expect(clientQuery).not.toHaveBeenCalled();
  });
});

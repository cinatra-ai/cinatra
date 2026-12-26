import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Deterministic producer-assertion resolution. Security-critical: a
// missing or CROSS-ORG createdByRunId
// must yield `validatedRunId: null` (so the creation path never
// persists a cross-tenant provenance pointer) AND empty produces.

const { runPostgresQueriesSyncMock, getAgentPackageMock, readProducesMock, writeAllowedMock, readUploadedMock } =
  vi.hoisted(() => ({
    runPostgresQueriesSyncMock: vi.fn(),
    getAgentPackageMock: vi.fn(),
    readProducesMock: vi.fn(),
    writeAllowedMock: vi.fn<(ext: string) => Promise<boolean>>(async () => true),
    // cinatra#5559: null = the package was not uploaded, so the registry is read.
    readUploadedMock: vi.fn(async (): Promise<unknown> => null),
  }));

// The reader of an uploaded agent's installed copy; its own checks run in
// materialize-tool-artifact.test.ts, and the two together against the real store
// in lifecycle-c-w8-image-tool.integration.test.ts.
vi.mock("../run-artifact-materializer", () => ({ readUploadedAgentPackage: readUploadedMock }));

vi.mock("@/lib/postgres-sync", () => ({
  runPostgresQueriesSync: runPostgresQueriesSyncMock,
}));

vi.mock("@/lib/database", () => ({
  getPostgresConnectionString: () => "postgres://test",
  ensurePostgresSchema: () => {},
  postgresSchema: "cinatra",
}));

vi.mock("@cinatra-ai/registries", () => ({
  getAgentPackage: getAgentPackageMock,
}));

// getAgentPackage now requires an explicit VerdaccioConfig (cinatra#1454);
// resolveProducerAssertionPlan loads it via this host wrapper. The mocked
// getAgentPackage ignores the value, so a stub config suffices.
vi.mock("@/lib/verdaccio-config", () => ({
  loadVerdaccioConfigForReads: vi.fn(async () => ({
    registryUrl: "http://registry.test",
    token: "test-token",
  })),
}));

vi.mock("@cinatra-ai/extensions/agent-produces-reader", () => ({
  readAgentProducesFromPackageManifest: readProducesMock,
}));

// CG-4 (cinatra#661): produces entries are filtered through the install-active
// write gate. Mock it; default allow, override per test.
vi.mock("../artifact-extension-access", () => ({
  isArtifactExtensionWriteAllowed: writeAllowedMock,
}));

import { resolveProducerAssertionPlan } from "../producer-assertions";

// Helper: stage the two scoped SELECTs (agent_runs row, then
// agent_templates row). Each runPostgresQueriesSync call returns one
// result per query — these helpers shape the single-query results.
function stageRunRow(
  row:
    | { org_id: string; package_version: string | null; template_id: string }
    | undefined,
) {
  runPostgresQueriesSyncMock.mockReturnValueOnce([
    { rows: row ? [row] : [], rowCount: row ? 1 : 0 },
  ]);
}
function stageTemplateRow(row: { package_name?: string | null } | undefined) {
  runPostgresQueriesSyncMock.mockReturnValueOnce([
    { rows: row ? [row] : [], rowCount: row ? 1 : 0 },
  ]);
}

describe("resolveProducerAssertionPlan", () => {
  beforeEach(() => {
    runPostgresQueriesSyncMock.mockReset();
    getAgentPackageMock.mockReset();
    readProducesMock.mockReset();
    writeAllowedMock.mockReset().mockResolvedValue(true);
  });

  it("no createdByRunId → no DB calls, empty plan", async () => {
    const plan = await resolveProducerAssertionPlan({
      createdByRunId: null,
      orgId: "org-a",
    });
    expect(plan).toEqual({ validatedRunId: null, produces: [] });
    expect(runPostgresQueriesSyncMock).not.toHaveBeenCalled();
  });

  it("run not found → validatedRunId null, empty produces", async () => {
    stageRunRow(undefined);
    const plan = await resolveProducerAssertionPlan({
      createdByRunId: "run-x",
      orgId: "org-a",
    });
    expect(plan).toEqual({ validatedRunId: null, produces: [] });
  });

  it("CROSS-ORG run → validatedRunId null (provenance dropped), empty produces", async () => {
    stageRunRow({
      org_id: "org-OTHER",
      package_version: "1.0.0",
      template_id: "tpl-1",
    });
    const plan = await resolveProducerAssertionPlan({
      createdByRunId: "run-x",
      orgId: "org-a",
    });
    // The cross-tenant run id must NEVER be persisted.
    expect(plan).toEqual({ validatedRunId: null, produces: [] });
    // No template lookup / manifest read happens after the org gate.
    expect(getAgentPackageMock).not.toHaveBeenCalled();
  });

  it("same-org run but template has no package_name → validatedRunId kept, empty produces", async () => {
    stageRunRow({
      org_id: "org-a",
      package_version: "1.0.0",
      template_id: "tpl-1",
    });
    stageTemplateRow({ package_name: null });
    const plan = await resolveProducerAssertionPlan({
      createdByRunId: "run-x",
      orgId: "org-a",
    });
    // Provenance still recorded (same-org), but no assertions.
    expect(plan).toEqual({ validatedRunId: "run-x", produces: [] });
    expect(getAgentPackageMock).not.toHaveBeenCalled();
  });

  it("same-org run → resolves package, extracts produces, de-dupes", async () => {
    stageRunRow({
      org_id: "org-a",
      package_version: "2.3.1",
      template_id: "tpl-1",
    });
    stageTemplateRow({ package_name: "@vendor/the-agent" });
    getAgentPackageMock.mockResolvedValue({ manifest: { cinatra: {} } });
    readProducesMock.mockReturnValue([
      { extension: "@cinatra-ai/marketing-icp-artifact" },
      { extension: "@cinatra-ai/marketing-icp-artifact" }, // dup
      { extension: "@vendor/brand-voice-artifact" },
    ]);
    const plan = await resolveProducerAssertionPlan({
      createdByRunId: "run-x",
      orgId: "org-a",
    });
    expect(plan.validatedRunId).toBe("run-x");
    expect(plan.produces).toEqual([
      "@cinatra-ai/marketing-icp-artifact",
      "@vendor/brand-voice-artifact",
    ]);
    // cinatra#1454: the resolved VerdaccioConfig is threaded as the 2nd arg.
    expect(getAgentPackageMock).toHaveBeenCalledWith(
      {
        packageName: "@vendor/the-agent",
        packageVersion: "2.3.1",
      },
      expect.objectContaining({ registryUrl: expect.any(String) }),
    );
  });

  it("CG-4: drops a produces entry whose artifact extension is archived (install-active gate)", async () => {
    stageRunRow({ org_id: "org-a", package_version: "2.3.1", template_id: "tpl-1" });
    stageTemplateRow({ package_name: "@vendor/the-agent" });
    getAgentPackageMock.mockResolvedValue({ manifest: { cinatra: {} } });
    readProducesMock.mockReturnValue([
      { extension: "@cinatra-ai/marketing-icp-artifact" }, // active
      { extension: "@vendor/archived-artifact" }, // archived → dropped
    ]);
    writeAllowedMock.mockImplementation(async (ext: string) => ext !== "@vendor/archived-artifact");

    const plan = await resolveProducerAssertionPlan({
      createdByRunId: "run-x",
      orgId: "org-a",
    });
    expect(plan.validatedRunId).toBe("run-x");
    // The archived artifact extension is NOT asserted onto the new artifact.
    expect(plan.produces).toEqual(["@cinatra-ai/marketing-icp-artifact"]);
  });

  it("null package_version → getAgentPackage called with undefined (dist-tag default)", async () => {
    stageRunRow({
      org_id: "org-a",
      package_version: null,
      template_id: "tpl-1",
    });
    stageTemplateRow({ package_name: "@vendor/the-agent" });
    getAgentPackageMock.mockResolvedValue({ manifest: {} });
    readProducesMock.mockReturnValue([{ extension: "@vendor/x-artifact" }]);
    const plan = await resolveProducerAssertionPlan({
      createdByRunId: "run-x",
      orgId: "org-a",
    });
    // cinatra#1454: the resolved VerdaccioConfig is threaded as the 2nd arg.
    expect(getAgentPackageMock).toHaveBeenCalledWith(
      {
        packageName: "@vendor/the-agent",
        packageVersion: undefined,
      },
      expect.objectContaining({ registryUrl: expect.any(String) }),
    );
    expect(plan.produces).toEqual(["@vendor/x-artifact"]);
  });

  it("manifest read throws → validatedRunId kept, empty produces (never blocks creation)", async () => {
    stageRunRow({
      org_id: "org-a",
      package_version: "1.0.0",
      template_id: "tpl-1",
    });
    stageTemplateRow({ package_name: "@vendor/the-agent" });
    getAgentPackageMock.mockRejectedValue(new Error("registry 503"));
    const plan = await resolveProducerAssertionPlan({
      createdByRunId: "run-x",
      orgId: "org-a",
    });
    expect(plan).toEqual({ validatedRunId: "run-x", produces: [] });
  });

  it("uploaded agent: produces from its installed copy, asked for this run, never from the registry (cinatra#5559)", async () => {
    stageRunRow({ org_id: "org-a", package_version: null, template_id: "tpl-1" });
    stageTemplateRow({ package_name: "@vendor/uploaded-agent" });
    const manifest = { name: "@vendor/uploaded-agent" };
    readUploadedMock.mockResolvedValueOnce({ ok: true, manifest, payload: {} });
    readProducesMock.mockReturnValue([{ extension: "@vendor/x-artifact" }]);
    expect(await resolveProducerAssertionPlan({ createdByRunId: "run-x", orgId: "org-a" })).toEqual({
      validatedRunId: "run-x",
      produces: ["@vendor/x-artifact"],
    });
    expect(readUploadedMock).toHaveBeenLastCalledWith({
      packageName: "@vendor/uploaded-agent",
      packageVersion: null,
      orgId: "org-a",
      runId: "run-x",
    });
    expect(readProducesMock).toHaveBeenCalledWith(manifest);
    expect(getAgentPackageMock).not.toHaveBeenCalled();
  });

  it("uploaded agent whose copy is refused, or cannot be read: no produces, and the registry is not asked (cinatra#5559)", async () => {
    getAgentPackageMock.mockResolvedValue({ manifest: {} });
    readProducesMock.mockReturnValue([{ extension: "@vendor/x-artifact" }]);
    for (const answer of [
      async () => ({ ok: false, error: "changed" }),
      async () => {
        throw new Error("db down");
      },
    ]) {
      stageRunRow({ org_id: "org-a", package_version: null, template_id: "tpl-1" });
      stageTemplateRow({ package_name: "@vendor/uploaded-agent" });
      readUploadedMock.mockImplementationOnce(answer);
      expect(await resolveProducerAssertionPlan({ createdByRunId: "run-x", orgId: "org-a" })).toEqual({
        validatedRunId: "run-x",
        produces: [],
      });
    }
    expect(getAgentPackageMock).not.toHaveBeenCalled();
  });

  it("agent_runs lookup throws → fully empty (degrade, never throw)", async () => {
    runPostgresQueriesSyncMock.mockImplementationOnce(() => {
      throw new Error("db down");
    });
    const plan = await resolveProducerAssertionPlan({
      createdByRunId: "run-x",
      orgId: "org-a",
    });
    expect(plan).toEqual({ validatedRunId: null, produces: [] });
  });
});

// cinatra#4223: the page capture tool (and every other caller of the writer) reaches these reads. A thrown value's
// message can carry a host, a url or a credential, so a failed read logs a fixed line and the caller's ids, never
// text taken from the thrown value.
describe("resolveProducerAssertionPlan: a failed read logs no text of its error", () => {
  const SECRET = "producer-secret-host";
  let warned: ReturnType<typeof vi.spyOn>;
  let errored: ReturnType<typeof vi.spyOn>;
  const logLines = () => JSON.stringify([...warned.mock.calls, ...errored.mock.calls]);

  beforeEach(() => {
    runPostgresQueriesSyncMock.mockReset();
    getAgentPackageMock.mockReset();
    readProducesMock.mockReset();
    writeAllowedMock.mockReset().mockResolvedValue(true);
    warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    errored = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    warned.mockRestore();
    errored.mockRestore();
  });

  it("the agent_runs lookup throws: an empty plan, and a log line without the error's text", async () => {
    runPostgresQueriesSyncMock.mockImplementationOnce(() => {
      throw new Error(`connect ECONNREFUSED ${SECRET}:5432`);
    });
    const plan = await resolveProducerAssertionPlan({ createdByRunId: "run-x", orgId: "org-a" });
    expect(plan).toEqual({ validatedRunId: null, produces: [] });
    expect(warned).toHaveBeenCalledTimes(1);
    expect(logLines()).not.toContain(SECRET);
  });

  it("the agent_templates lookup throws: the run kept, no produces, and a log line without the error's text", async () => {
    stageRunRow({ org_id: "org-a", package_version: "1.0.0", template_id: "tpl-1" });
    runPostgresQueriesSyncMock.mockImplementationOnce(() => {
      throw new Error(`connect ECONNREFUSED ${SECRET}:5432`);
    });
    const plan = await resolveProducerAssertionPlan({ createdByRunId: "run-x", orgId: "org-a" });
    expect(plan).toEqual({ validatedRunId: "run-x", produces: [] });
    expect(warned).toHaveBeenCalledTimes(1);
    expect(logLines()).not.toContain(SECRET);
  });

  it("the package manifest read throws: the run kept, no produces, and a log line without the error's text", async () => {
    stageRunRow({ org_id: "org-a", package_version: "1.0.0", template_id: "tpl-1" });
    stageTemplateRow({ package_name: "@vendor/the-agent" });
    getAgentPackageMock.mockRejectedValue(new Error(`GET https://${SECRET}/@vendor%2fthe-agent failed`));
    const plan = await resolveProducerAssertionPlan({ createdByRunId: "run-x", orgId: "org-a" });
    expect(plan).toEqual({ validatedRunId: "run-x", produces: [] });
    expect(warned).toHaveBeenCalledTimes(1);
    expect(logLines()).toContain("@vendor/the-agent");
    expect(logLines()).not.toContain(SECRET);
  });
});

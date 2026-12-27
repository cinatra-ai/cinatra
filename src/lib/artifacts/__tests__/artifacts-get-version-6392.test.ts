import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// cinatra#6392: the one-row artifact read returns the row's version.
//
// A flow step that reads an artifact, decides, and then writes onto it passes
// the version it read back as `objects_update.expectedVersion`, so the write
// lands only if nobody wrote the row in between (cinatra#6694). The version is
// on the one-row read (`getArtifact`, the run-scoped `artifacts_get`, the MCP
// `artifacts_get`), never on a listing. A declared published field never
// replaces it. Every type below is made up. Object store mocked (no DB), with
// the same mocks as artifacts-get-declared-published-fields-6401.test.ts.

const listObjectsByFilter = vi.fn();
const getObjectById = vi.fn();

vi.mock("@/lib/objects-store", () => ({
  listObjectsByFilter: (...a: unknown[]) => listObjectsByFilter(...a),
  getObjectById: (...a: unknown[]) => getObjectById(...a),
}));
vi.mock("../artifact-retention", () => ({
  tombstoneArtifact: vi.fn(),
}));
vi.mock("../artifact-creation", () => ({
  createSemanticArtifact: vi.fn(),
}));
vi.mock("../semantic-assertion-store", () => ({
  listEligibleAssertions: vi.fn().mockReturnValue([]),
  listEligibleAssertionsForArtifacts: vi.fn().mockReturnValue(new Map()),
  listArtifactIdsForExtension: vi.fn(),
  primaryExtensionFor: vi.fn().mockReturnValue("@cinatra-ai/default-artifact"),
  listActiveAssertions: vi.fn(),
  getAssertionByIdForReplay: vi.fn(),
}));
vi.mock("../representation-store", () => ({
  listRepresentations: vi.fn(),
  getLatestRepresentation: vi.fn(),
  getRepresentationByIdForReplay: vi.fn(),
}));
vi.mock("@/lib/objects/effective-identity", () => ({
  resolveArtifactEffectiveIdentities: vi.fn().mockReturnValue(new Map()),
  resolveArtifactEffectiveIdentity: vi.fn().mockReturnValue({
    identity: { kind: "default-artifact", selectable: false, assertionId: null },
    eligibleExtensions: [],
  }),
}));
// The live presentation resolver opens a Postgres session; this unit suite
// must never reach a database, so it is mocked like the effective identity.
vi.mock("@/lib/objects/presentation-identity", () => ({
  resolveArtifactPresentationIdentities: vi.fn().mockReturnValue(new Map()),
  resolveArtifactPresentationIdentity: vi.fn().mockReturnValue({
    identity: { kind: "default-artifact", selectable: false, assertionId: null },
    tier: "claim-backed",
    suggestions: [],
  }),
}));
vi.mock("@/lib/register-all-object-types", () => ({
  registerAllObjectTypes: vi.fn(),
}));
vi.mock("@/lib/authz/build-actor-context", () => ({
  buildActorContextFromPrimitive: () => ({
    principalType: "ServiceAccount",
    principalId: "svc",
  }),
}));
// The MCP tool reads its organization from the request scope.
vi.mock("@/lib/mcp-tool-scope", () => ({
  resolveScope: () => ({ orgId: "org1", userId: null, actor: undefined }),
}));

const PACK = "@fixture-scope/notice-artifact";
const NOTICE = `${PACK}:notice`;

function noticeSchema(declaration?: Record<string, string>) {
  return {
    type: "object",
    properties: {
      title: { type: "string" },
      noticePostedId: { type: "string" },
      version: { type: "string" },
    },
    additionalProperties: true,
    ...(declaration ? { "x-cinatra-published": declaration } : {}),
  };
}

async function registerType(schema: Record<string, unknown>) {
  const { registerParsedArtifactManifest } = await import(
    "@cinatra-ai/objects/register-artifact-extensions"
  );
  registerParsedArtifactManifest(
    {
      accepts: { file: { mimeTypes: ["text/markdown"] } },
      objectTypes: [
        {
          type: NOTICE,
          claim: "dedicated",
          dispositions: { projection: "artifact-safe", pinnable: true },
          schema,
        },
      ],
    },
    PACK,
  );
}

function row(data: Record<string, unknown>, version?: unknown) {
  return {
    id: "row-1",
    type: NOTICE,
    data: {
      artifactType: "file",
      title: "The lighthouse",
      mime: "text/markdown",
      size: 12,
      originKind: "agent_generated",
      ...data,
    },
    createdAt: "2026-09-01T00:00:00Z",
    updatedAt: "2026-09-02T00:00:00Z",
    ...(version !== undefined ? { version } : {}),
  };
}

/** The notice type, with a declared published field named version, registered
 *  without the manifest parse. */
async function registerVersionDeclaringType() {
  await registerType(noticeSchema());
  const { objectTypeRegistry } = await import("@cinatra-ai/objects/registry");
  const def = objectTypeRegistry.resolve(NOTICE)!;
  objectTypeRegistry.register(
    {
      ...def,
      publishedFields: [
        { field: "version", kind: "text" },
        { field: "noticePostedId", kind: "text" },
      ] as never,
    },
    PACK,
  );
}

beforeEach(() => {
  listObjectsByFilter.mockReset();
  getObjectById.mockReset();
});
afterEach(() => vi.resetModules());

describe("cinatra#6392: the one-row artifact read returns the row's version", () => {
  it("getArtifact returns the row's version", async () => {
    await registerType(noticeSchema());
    const { getArtifact } = await import("../artifact-service");
    getObjectById.mockReturnValue(row({}, 7));
    expect(getArtifact({ artifactId: "row-1", orgId: "org1" })?.version).toBe(7);
  });

  it("the run-scoped artifacts_get returns the row's version", async () => {
    await registerType(noticeSchema());
    const { extensionArtifactGet } = await import("../extension-artifact-reads");
    getObjectById.mockReturnValue(row({}, 12));
    const artifact = await extensionArtifactGet(
      {
        admission: {
          packageName: "@fixture-scope/reader-agent",
          packageVersion: "1.0.0",
          admittedPackages: [PACK],
          admittedTypes: [NOTICE],
          declarationDigest: "0".repeat(64),
        },
        orgId: "org1",
        runId: "run-6392",
        audit: async () => {},
      },
      { artifactId: "row-1", objectType: NOTICE },
    );
    expect(artifact.version).toBe(12);
  });

  it("the MCP artifacts_get tool returns the row's version", async () => {
    await registerType(noticeSchema());
    const { createArtifactsModule } = await import("../mcp");
    const handlers = new Map<string, (input: unknown) => Promise<unknown>>();
    const server = {
      registerTool: (name: string, _meta: unknown, handler: (input: unknown) => Promise<unknown>) =>
        handlers.set(name, handler),
    } as never;
    createArtifactsModule().registerCapabilities(server);
    getObjectById.mockReturnValue(row({}, 3));
    const result = (await handlers.get("artifacts_get")!({ artifactId: "row-1" })) as {
      structuredContent: { artifact: Record<string, unknown> };
    };
    expect(result.structuredContent.artifact.version).toBe(3);
  });

  it("a declared published field named version never replaces the row's version", async () => {
    // Registered without the manifest parse, so the declaration of a field
    // named version reaches the read as it stands.
    await registerVersionDeclaringType();
    const { getArtifact } = await import("../artifact-service");
    getObjectById.mockReturnValue(row({ version: "99", noticePostedId: "4711" }, 5));
    const summary = getArtifact({ artifactId: "row-1", orgId: "org1" });
    expect(summary?.version).toBe(5);
    expect(summary).toHaveProperty("noticePostedId", "4711");
  });

  it("a declared published field named version never supplies a version a get lacks", async () => {
    await registerVersionDeclaringType();
    const { getArtifact } = await import("../artifact-service");
    getObjectById.mockReturnValue(row({ version: "99", noticePostedId: "4711" }));
    const summary = getArtifact({ artifactId: "row-1", orgId: "org1" });
    expect(summary).not.toHaveProperty("version");
    expect(summary).toHaveProperty("noticePostedId", "4711");
  });

  it("a declared published field named version never puts a version on a listing", async () => {
    // A type may declare a published text field named version through its
    // manifest; the listing still carries no version key.
    await registerType(noticeSchema({ version: "text", noticePostedId: "text" }));
    const { listArtifacts } = await import("../artifact-service");
    listObjectsByFilter.mockImplementation((filter: { type?: string }) =>
      filter?.type === NOTICE ? [row({ version: "99", noticePostedId: "4711" }, 7)] : [],
    );
    const rows = listArtifacts({ orgId: "org1" }) as unknown as Array<Record<string, unknown>>;
    const listed = rows.find((r) => r.artifactId === "row-1");
    expect(listed).toHaveProperty("noticePostedId", "4711");
    expect(listed).not.toHaveProperty("version");
  });

  it("a type whose manifest declares version reads the row's version on a get", async () => {
    await registerType(noticeSchema({ version: "text", noticePostedId: "text" }));
    const { getArtifact } = await import("../artifact-service");
    getObjectById.mockReturnValue(row({ version: "99", noticePostedId: "4711" }, 5));
    const summary = getArtifact({ artifactId: "row-1", orgId: "org1" });
    expect(summary?.version).toBe(5);
    expect(summary).toHaveProperty("noticePostedId", "4711");
  });

  it("a row without a whole-number version gets no version key", async () => {
    await registerType(noticeSchema());
    const { getArtifact } = await import("../artifact-service");
    for (const version of [undefined, "7", 1.5, null]) {
      getObjectById.mockReturnValue(row({}, version));
      const summary = getArtifact({ artifactId: "row-1", orgId: "org1" });
      expect(summary).not.toBeNull();
      expect(summary, String(version)).not.toHaveProperty("version");
    }
  });

  it("the listing carries no version", async () => {
    await registerType(noticeSchema());
    const { listArtifacts } = await import("../artifact-service");
    listObjectsByFilter.mockImplementation((filter: { type?: string }) =>
      filter?.type === NOTICE ? [row({}, 7)] : [],
    );
    const rows = listArtifacts({ orgId: "org1" }) as unknown as Array<Record<string, unknown>>;
    const listed = rows.find((r) => r.artifactId === "row-1");
    expect(listed).toBeDefined();
    expect(listed).not.toHaveProperty("version");
  });
});

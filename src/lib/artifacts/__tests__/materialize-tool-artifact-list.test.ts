/**
 * The list form of `artifact_materialize` (cinatra#5276): the existing single
 * filing (`materializeToolArtifact`, real) repeated once per member, each
 * member under its own ledger output id. The ledger below is an in-memory
 * stand-in keyed as the real one is (run, output id, extension, content hash),
 * finalized by the write's own finalize query, so a repeat reuses what an
 * earlier call filed.
 *
 *   npx vitest run src/lib/artifacts/__tests__/materialize-tool-artifact-list.test.ts
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  poolQueryMock,
  getAgentPackageMock,
  createSemanticArtifactMock,
  claimMaterializationMock,
  buildFinalizeMaterializationQueryMock,
  resolveBoundArtifactTargetMock,
  ledger,
} = vi.hoisted(() => {
  const ledger = {
    rows: new Map<string, { ledgerId: string; artifactId?: string; representationRevisionId?: string }>(),
    byLedgerId: new Map<string, string>(),
    claims: [] as Array<{ outputId: string; nodeId: string | null }>,
    next: 0,
  };
  return {
    poolQueryMock: vi.fn(),
    getAgentPackageMock: vi.fn(),
    createSemanticArtifactMock: vi.fn(),
    claimMaterializationMock: vi.fn(
      async (input: { runId: string; outputId: string; nodeId: string | null; extension: string; contentHash: string }) => {
        ledger.claims.push({ outputId: input.outputId, nodeId: input.nodeId });
        const key = [input.runId, input.outputId, input.extension, input.contentHash].join("|");
        const row = ledger.rows.get(key);
        if (row?.artifactId && row.representationRevisionId) {
          return {
            kind: "finalized",
            artifactId: row.artifactId,
            representationRevisionId: row.representationRevisionId,
            path: "materialize_tool",
          };
        }
        if (row) return { kind: "claimed", ledgerId: row.ledgerId, path: "materialize_tool" };
        ledger.next += 1;
        const ledgerId = `led-${ledger.next}`;
        ledger.rows.set(key, { ledgerId });
        ledger.byLedgerId.set(ledgerId, key);
        return { kind: "claimed", ledgerId };
      },
    ),
    buildFinalizeMaterializationQueryMock: vi.fn(
      (input: { ledgerId: string; artifactId: string; representationRevisionId: string }) => {
        const key = ledger.byLedgerId.get(input.ledgerId)!;
        ledger.rows.set(key, {
          ledgerId: input.ledgerId,
          artifactId: input.artifactId,
          representationRevisionId: input.representationRevisionId,
        });
        return { text: "UPDATE finalize", values: [] };
      },
    ),
    resolveBoundArtifactTargetMock: vi.fn(),
    ledger,
  };
});

/** The run that the writer reads: its stored scope is the organization. */
const { readAgentRunByIdMock } = vi.hoisted(() => ({
  readAgentRunByIdMock: vi.fn(async (_runId: string): Promise<unknown> => ({
    projectId: null,
    oboCeiling: [{ tier: "organization", id: "org-a" }],
  })),
}));
vi.mock("@cinatra-ai/agents/store", () => ({ readAgentRunById: readAgentRunByIdMock }));
vi.mock("@/lib/db/pooled", async () => ({
  ...await vi.importActual<typeof import("@/lib/db/pooled")>("@/lib/db/pooled"),
  getPooledDb: () => ({ query: poolQueryMock, connect: async () => ({ query: poolQueryMock, release: () => {} }) }),
}));
vi.mock("@/lib/postgres-config", () => ({
  getPostgresConnectionString: () => "postgres://test",
  postgresSchema: "public",
}));
vi.mock("@/lib/postgres-schema-init", () => ({ ensurePostgresSchema: vi.fn() }));
// cinatra#5559: no install row of the package, so its declaration is read from the registry.
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionsByPackageName: async () => [],
}));
vi.mock("@cinatra-ai/registries", () => ({ getAgentPackage: getAgentPackageMock }));
vi.mock("@/lib/verdaccio-config", () => ({
  loadVerdaccioConfigForReads: vi.fn(async () => ({ registryUrl: "http://registry.test", token: "t" })),
}));
vi.mock("@cinatra-ai/objects/registry", () => ({ objectTypeRegistry: { listArtifacts: () => [] } }));
vi.mock("@/lib/register-all-object-types", () => ({ registerAllObjectTypes: vi.fn() }));
vi.mock("../resolve-bound-artifact-type", () => ({
  resolveBoundArtifactTarget: resolveBoundArtifactTargetMock,
}));
vi.mock("../artifact-creation", () => ({ createSemanticArtifact: createSemanticArtifactMock }));
vi.mock("../materialization-ledger", async () => ({
  restampReusedRevision: (await vi.importActual<typeof import("../materialization-ledger")>("../materialization-ledger")).restampReusedRevision,
  claimMaterialization: claimMaterializationMock,
  buildFinalizeMaterializationQuery: buildFinalizeMaterializationQueryMock,
  readFinalizedMaterialization: vi.fn(async () => null),
  isMaterializationFinalizeConflict: () => false,
}));
vi.mock("../artifact-extension-access", () => ({ isArtifactExtensionWriteAllowed: vi.fn(async () => true) }));
vi.mock("../matcher-enqueue", () => ({ enqueueArtifactMatchRun: vi.fn(async () => {}) }));
vi.mock("../artifact-authoring", () => ({
  MAX_AUTHORED_CONTENT_BYTES: 10 * 1024 * 1024,
  TEXT_AUTHORING_COMPATIBLE_MIMES: new Set(["text/markdown", "text/plain", "application/json"]),
}));

import { __resetRunPackageBindingsCacheForTests } from "../run-artifact-materializer";

const EXT = "@example-co/note-artifacts";

const BASE = {
  runId: "run-1",
  orgId: "org-a",
  templateId: "tpl-1",
  packageVersion: "1.0.0",
  createdBy: "user-1",
  nodeId: "file_items",
  extension: EXT,
  mime: "text/markdown",
};

const THREE = [
  { title: "First", content: "# One" },
  { title: "Second", content: "# Two" },
  { title: "Third", content: "# Three" },
];

type ListFn = (
  input: typeof BASE & {
    members: Array<{ title: string; content: string; echo?: Record<string, string | number | boolean | null> }>;
  },
) => Promise<
  | { ok: true; artifacts: Array<{ artifactId: string; representationRevisionId: string; deduped: boolean } & Record<string, unknown>> }
  | { ok: false; reason: string; memberIndex?: number; error: string }
>;

/** The list filing, loaded where a test runs so a missing module is an assertion failure. */
async function loadListFiling(): Promise<ListFn> {
  const mod = (await import("../materialize-tool-artifact-list").catch(() => ({}))) as {
    materializeToolArtifactList?: ListFn;
  };
  expect(typeof mod.materializeToolArtifactList).toBe("function");
  return mod.materializeToolArtifactList!;
}

let refuseTitle: string | null = null;

beforeEach(() => {
  vi.clearAllMocks();
  __resetRunPackageBindingsCacheForTests();
  ledger.rows.clear();
  ledger.byLedgerId.clear();
  ledger.claims = [];
  ledger.next = 0;
  refuseTitle = null;
  poolQueryMock.mockResolvedValue({ rows: [{ package_name: "@example-co/note-agent" }] });
  getAgentPackageMock.mockResolvedValue({
    manifest: { name: "@example-co/note-agent", cinatra: { produces: [{ extension: EXT }] } },
    payload: null,
  });
  resolveBoundArtifactTargetMock.mockResolvedValue({
    ok: true,
    target: { objectTypeId: "@example-co/notes:note", acceptedFileMimeTypes: ["text/markdown"] },
  });
  let created = 0;
  createSemanticArtifactMock.mockImplementation(
    async (input: {
      title: string;
      additionalTx2Queries: (ids: { artifactId: string; representationRevisionId: string }) => unknown[];
    }) => {
      if (input.title === refuseTitle) throw new Error(`the type refuses "${input.title}"`);
      created += 1;
      const ids = { artifactId: `art-${created}`, representationRevisionId: `rev-${created}` };
      input.additionalTx2Queries(ids);
      return ids;
    },
  );
});

describe("materializeToolArtifactList (cinatra#5276)", () => {
  it("claims each member with its key and leaves the echo out of the ledger", async () => {
    const list = await loadListFiling();
    const members = THREE.map((item, i) => ({ ...item, memberKey: `key of ${item.title}`, echo: { label: item.title } }));
    expect((await list({ ...BASE, members })).ok).toBe(true);
    for (const [i, [claim]] of claimMaterializationMock.mock.calls.entries()) {
      expect(claim).toMatchObject({ outputId: `file_items[${i}]`, memberKey: `key of ${THREE[i]!.title}` });
      expect(claim).not.toHaveProperty("echo");
    }
    expect(claimMaterializationMock).toHaveBeenCalledTimes(3);
  });

  it("files three members in order, each under its own ledger id, and returns three targets", async () => {
    const list = await loadListFiling();
    const outcome = await list({ ...BASE, members: THREE });
    expect(outcome).toEqual({
      ok: true,
      artifacts: [
        { artifactId: "art-1", representationRevisionId: "rev-1", deduped: false },
        { artifactId: "art-2", representationRevisionId: "rev-2", deduped: false },
        { artifactId: "art-3", representationRevisionId: "rev-3", deduped: false },
      ],
    });
    expect(ledger.claims).toEqual([
      { outputId: "file_items[0]", nodeId: "file_items" },
      { outputId: "file_items[1]", nodeId: "file_items" },
      { outputId: "file_items[2]", nodeId: "file_items" },
    ]);
    expect(createSemanticArtifactMock.mock.calls.map((c) => (c[0] as { title: string }).title)).toEqual([
      "First",
      "Second",
      "Third",
    ]);
  });

  it("a refused member fails the call with its index and no targets; a repeat files only the rest", async () => {
    const list = await loadListFiling();
    refuseTitle = "Third";
    const failed = await list({ ...BASE, members: THREE });
    expect(failed).toMatchObject({ ok: false, reason: "member_refused", memberIndex: 2 });
    expect(failed).not.toHaveProperty("artifacts");
    if (failed.ok) return;
    expect(failed.error).toContain("member 2 of the list was not filed");
    expect(failed.error).toContain('the type refuses "Third"');
    expect(failed.error).toContain("Members 0 to 1 stay filed as unreviewed drafts; a repeat of the step files only the rest.");
    // Members 0 and 1 stay filed.
    expect(createSemanticArtifactMock).toHaveBeenCalledTimes(3);

    refuseTitle = null;
    createSemanticArtifactMock.mockClear();
    const repeated = await list({ ...BASE, members: THREE });
    expect(repeated).toEqual({
      ok: true,
      artifacts: [
        { artifactId: "art-1", representationRevisionId: "rev-1", deduped: true },
        { artifactId: "art-2", representationRevisionId: "rev-2", deduped: true },
        { artifactId: "art-3", representationRevisionId: "rev-3", deduped: false },
      ],
    });
    // Only the member that was not filed is created again: no duplicate.
    expect(createSemanticArtifactMock).toHaveBeenCalledTimes(1);
    expect((createSemanticArtifactMock.mock.calls[0][0] as { title: string }).title).toBe("Third");
  });

  it("a key conflict does not promise that a repeat files the rest", async () => {
    const list = await loadListFiling();
    claimMaterializationMock
      .mockImplementationOnce(claimMaterializationMock.getMockImplementation()!)
      .mockImplementationOnce(async () => {
        throw new Error("artifact_materializations claim has a different member key");
      });
    const failed = await list({ ...BASE, members: THREE });
    expect(failed).toMatchObject({ ok: false, reason: "member_refused", memberIndex: 1 });
    if (failed.ok) return;
    expect(failed.error).toContain("different member key");
    expect(failed.error).toContain("Members 0 to 0 stay filed as unreviewed drafts.");
    expect(failed.error).not.toContain("a repeat of the step");
  });

  it("a refusal of the single filing's own checks stops the call at that member", async () => {
    const list = await loadListFiling();
    const outcome = await list({
      ...BASE,
      members: [
        { title: "First", content: "# One" },
        { title: "   ", content: "# Two" },
      ],
    });
    expect(outcome).toMatchObject({ ok: false, reason: "member_refused", memberIndex: 1 });
    expect(createSemanticArtifactMock).toHaveBeenCalledTimes(1);
  });

  it("refuses 51 members before filing any", async () => {
    const list = await loadListFiling();
    const members = Array.from({ length: 51 }, (_, i) => ({ title: `T${i}`, content: `# ${i}` }));
    expect(await list({ ...BASE, members })).toMatchObject({ ok: false, reason: "too_many_members" });
    expect(createSemanticArtifactMock).not.toHaveBeenCalled();
  });

  it("refuses an empty list rather than answering an empty success", async () => {
    const list = await loadListFiling();
    expect(await list({ ...BASE, members: [] })).toMatchObject({ ok: false, reason: "empty_list" });
    expect(createSemanticArtifactMock).not.toHaveBeenCalled();
  });
});

describe("materializeToolArtifactList echoes each member's fields (cinatra#5278)", () => {
  const ECHOED = [
    { title: "First", content: "# Same", echo: { code: "c-1", label: "Alpha" } },
    { title: "Second", content: "# Two", echo: { code: "c-2", label: null } },
    { title: "Third", content: "# Same", echo: { code: "c-3", label: "Gamma" } },
  ];

  it("each entry carries the fields of the member filed at its index, also for identical content", async () => {
    const list = await loadListFiling();
    expect(await list({ ...BASE, members: ECHOED })).toEqual({
      ok: true,
      artifacts: [
        { artifactId: "art-1", representationRevisionId: "rev-1", deduped: false, code: "c-1", label: "Alpha" },
        { artifactId: "art-2", representationRevisionId: "rev-2", deduped: false, code: "c-2", label: null },
        { artifactId: "art-3", representationRevisionId: "rev-3", deduped: false, code: "c-3", label: "Gamma" },
      ],
    });
    // The echo is not filed: the filing sees only title and content.
    for (const call of createSemanticArtifactMock.mock.calls) {
      expect(JSON.stringify(call[0])).not.toContain("c-");
    }
    // The ledger ids are the same as without an echo.
    expect(ledger.claims.map((c) => c.outputId)).toEqual(["file_items[0]", "file_items[1]", "file_items[2]"]);
  });

  it("a repeat that reuses the filed artifacts still pairs each with its own member's fields", async () => {
    const list = await loadListFiling();
    await list({ ...BASE, members: ECHOED });
    createSemanticArtifactMock.mockClear();
    const repeated = await list({ ...BASE, members: ECHOED });
    expect(repeated).toEqual({
      ok: true,
      artifacts: [
        { artifactId: "art-1", representationRevisionId: "rev-1", deduped: true, code: "c-1", label: "Alpha" },
        { artifactId: "art-2", representationRevisionId: "rev-2", deduped: true, code: "c-2", label: null },
        { artifactId: "art-3", representationRevisionId: "rev-3", deduped: true, code: "c-3", label: "Gamma" },
      ],
    });
    expect(createSemanticArtifactMock).not.toHaveBeenCalled();
  });

  // red-first-pin: a refused member still answers no entries
  it("a refused member still answers no entries", async () => {
    const list = await loadListFiling();
    refuseTitle = "Second";
    const failed = await list({ ...BASE, members: ECHOED });
    expect(failed).toMatchObject({ ok: false, reason: "member_refused", memberIndex: 1 });
    expect(failed).not.toHaveProperty("artifacts");
  });
});

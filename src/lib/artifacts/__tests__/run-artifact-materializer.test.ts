/**
 * Run-completion artifact materializer (cinatra#923) unit tests.
 *
 *   npx vitest run src/lib/artifacts/__tests__/run-artifact-materializer.test.ts
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  poolQueryMock,
  getAgentPackageMock,
  getPublishedExtensionSummaryMock,
  listArtifactsMock,
  registerAllObjectTypesMock,
  createSemanticArtifactMock,
  claimMaterializationMock,
  buildFinalizeMaterializationQueryMock,
  readFinalizedMaterializationMock,
  isWriteAllowedMock,
  resolveBoundArtifactTargetMock,
  enqueueArtifactMatchRunMock,
} = vi.hoisted(() => ({
  poolQueryMock: vi.fn(),
  getAgentPackageMock: vi.fn(),
  getPublishedExtensionSummaryMock: vi.fn(),
  listArtifactsMock: vi.fn(),
  registerAllObjectTypesMock: vi.fn(),
  resolveBoundArtifactTargetMock: vi.fn(),
  createSemanticArtifactMock: vi.fn(),
  claimMaterializationMock: vi.fn(),
  buildFinalizeMaterializationQueryMock: vi.fn(() => ({
    text: "UPDATE finalize",
    values: [],
  })),
  readFinalizedMaterializationMock: vi.fn(async (): Promise<unknown> => null),
  isWriteAllowedMock: vi.fn(async () => true),
  enqueueArtifactMatchRunMock: vi.fn(async (): Promise<void> => {}),
}));

vi.mock("@/lib/db/pooled", async () => ({
  ...await vi.importActual<typeof import("@/lib/db/pooled")>("@/lib/db/pooled"),
  getPooledDb: () => ({ query: poolQueryMock, connect: async () => ({ query: poolQueryMock, release: () => {} }) }),
}));
vi.mock("@/lib/postgres-config", () => ({
  getPostgresConnectionString: () => "postgres://test",
  postgresSchema: "public",
}));
vi.mock("@/lib/postgres-schema-init", () => ({
  ensurePostgresSchema: vi.fn(),
}));
vi.mock("@cinatra-ai/registries", () => ({
  getAgentPackage: getAgentPackageMock,
  // cinatra#2497: the NAME-level, metadata-only absence probe the wholesale
  // failure classifier runs to confirm a 404 really means "no such package".
  getPublishedExtensionSummary: getPublishedExtensionSummaryMock,
}));
// getAgentPackage now requires an explicit VerdaccioConfig (cinatra#1454); the
// materializer loads it via this host wrapper. The mocked getAgentPackage
// ignores the value, so a stub config suffices.
vi.mock("@/lib/verdaccio-config", () => ({
  loadVerdaccioConfigForReads: vi.fn(async () => ({
    registryUrl: "http://registry.test",
    token: "test-token",
  })),
}));
vi.mock("@cinatra-ai/objects/registry", () => ({
  objectTypeRegistry: { listArtifacts: listArtifactsMock },
}));
vi.mock("@/lib/register-all-object-types", () => ({
  registerAllObjectTypes: registerAllObjectTypesMock,
}));
// The declared-type resolution seam (cinatra#1454). Its own eligibility +
// accepts sourcing is unit-tested in resolve-bound-artifact-type.test.ts; here
// the materializer's downstream (ledger/write/accepts) is exercised by mirroring
// the legacy `${EXT}:artifact` def lookup off `listArtifactsMock` so every
// existing case still drives behavior through the same fixture.
vi.mock("../resolve-bound-artifact-type", () => ({
  resolveBoundArtifactTarget: resolveBoundArtifactTargetMock,
}));
vi.mock("../artifact-creation", () => ({
  createSemanticArtifact: createSemanticArtifactMock,
}));
vi.mock("../materialization-ledger", async () => ({
  // cinatra#4762: the reused revision's restamp, as the module ships it.
  restampReusedRevision: (await vi.importActual<typeof import("../materialization-ledger")>("../materialization-ledger")).restampReusedRevision,
  claimMaterialization: claimMaterializationMock,
  buildFinalizeMaterializationQuery: buildFinalizeMaterializationQueryMock,
  readFinalizedMaterialization: readFinalizedMaterializationMock,
  // Real predicate logic (message-marker match) so the recovery path is
  // exercised against the same contract the ledger module ships.
  isMaterializationFinalizeConflict: (err: unknown) =>
    err instanceof Error && err.message.includes("materialization-finalize-conflict"),
}));
vi.mock("../artifact-extension-access", () => ({
  isArtifactExtensionWriteAllowed: isWriteAllowedMock,
}));
// cinatra#1891 A3: the write core POST-COMMIT enqueues the meaning-matcher via
// `./matcher-enqueue` (a dynamic import). Stub it so these UNIT tests stay
// hermetic — the real seam opens a live BullMQ/Redis connection (and hangs on an
// unreachable broker), which is proven separately by the enqueue seam's own
// suite and the live walk, not by the materializer unit tests.
vi.mock("../matcher-enqueue", () => ({
  enqueueArtifactMatchRun: enqueueArtifactMatchRunMock,
  artifactMatchJobId: (p: { orgId: string; artifactId: string; representationRevisionId: string }) =>
    `artifact-match__${p.orgId}__${p.artifactId}__${p.representationRevisionId}`,
  ARTIFACT_MATCH_RETRY_POLICY: { attempts: 3, backoff: { type: "exponential", delay: 5_000 } },
}));
// artifact-authoring pulls the full authoring stack; the materializer needs
// only its two exported constants. Values mirror the real module; the
// REAL-module set equality with the grammar module is pinned in
// artifact-authoring.test.ts.
vi.mock("../artifact-authoring", () => ({
  MAX_AUTHORED_CONTENT_BYTES: 10 * 1024 * 1024,
  TEXT_AUTHORING_COMPATIBLE_MIMES: new Set([
    "text/markdown",
    "text/plain",
    "text/html",
    "application/json",
    "application/xml",
  ]),
}));

import {
  materializeRunArtifacts,
  __resetRunPackageBindingsCacheForTests,
} from "../run-artifact-materializer";

const EXT = "@example/field-note-artifact";

function packageFixture(opts?: {
  binding?: Record<string, unknown> | null;
  produces?: Array<{ extension: string }>;
}) {
  const binding =
    opts?.binding === undefined
      ? {
          extension: EXT,
          contentFrom: "draft",
          declaredMime: "text/markdown",
          titleFrom: "title",
        }
      : opts.binding;
  const draftOutput: Record<string, unknown> = { title: "draft", type: "string" };
  if (binding) draftOutput.cinatra = { artifact: binding };
  return {
    manifest: {
      name: "@test/agent",
      cinatra: { produces: opts?.produces ?? [{ extension: EXT }] },
    },
    payload: {
      component_type: "Flow",
      $referenced_components: {
        endNode: {
          component_type: "EndNode",
          id: "endNode",
          name: "End",
          outputs: [
            draftOutput,
            { title: "title", type: "string" },
            { title: "structured", type: "object" },
          ],
        },
      },
    },
  };
}

function artifactDef(mimes: string[] = ["text/markdown", "application/json"]) {
  return {
    type: `${EXT}:artifact`,
    isArtifact: { accepts: { file: { mimeTypes: mimes } } },
  };
}

/** A pacote-shaped registry 404 (`code`/`statusCode`), the only 404 shape the
 *  wholesale-failure classifier recognises. */
function notFoundError(message: string): Error {
  return Object.assign(new Error(message), { code: "E404", statusCode: 404 });
}

const BASE_INPUT = {
  runId: "run-1",
  orgId: "org-a",
  templateId: "tpl-1",
  packageVersion: "1.2.3",
  createdBy: "user-1",
  endNodeOutputs: { draft: "# Hello", title: "My Draft" } as Record<string, unknown>,
};

/** The stored scope of a run of the organization (`agent_runs.obo_ceiling`). */
const STORED_SCOPE = JSON.stringify([{ tier: "organization", id: "org-a" }]);

beforeEach(() => {
  vi.clearAllMocks();
  __resetRunPackageBindingsCacheForTests();
  poolQueryMock.mockResolvedValue({ rows: [{ package_name: "@test/agent", obo_ceiling: STORED_SCOPE }] });
  getAgentPackageMock.mockResolvedValue(packageFixture());
  listArtifactsMock.mockReturnValue([artifactDef()]);
  // Mirror the legacy `${extension}:artifact` lookup off the same fixture: the
  // resolved target's accepts are the def's accepts; an absent def fails closed.
  resolveBoundArtifactTargetMock.mockImplementation(
    async ({ extension }: { extension: string }) => {
      const defs = listArtifactsMock() as Array<{
        type: string;
        isArtifact?: { accepts?: { file?: { mimeTypes?: string[] } } };
      }>;
      const def = defs.find((d) => d.type === `${extension}:artifact`);
      if (!def) {
        return {
          ok: false,
          error: `artifact extension "${extension}" is not installed/registered on this host`,
        };
      }
      return {
        ok: true,
        target: {
          objectTypeId: def.type,
          acceptedFileMimeTypes: def.isArtifact?.accepts?.file?.mimeTypes ?? [],
        },
      };
    },
  );
  isWriteAllowedMock.mockResolvedValue(true);
  claimMaterializationMock.mockResolvedValue({ kind: "claimed", ledgerId: "led-1" });
  createSemanticArtifactMock.mockResolvedValue({
    artifactId: "art-1",
    representationRevisionId: "rep-1",
  });
});

describe("materializeRunArtifacts — scope-derived ownership (#1885 C1 / D10)", () => {
  // Route pool queries by SQL so the materializer resolves the run's anchor.
  function anchorMock(anchor: {
    owner_level: string | null;
    owner_id: string | null;
    project_id?: string | null;
    scope: Array<{ tier: string; id: string }>;
  }) {
    poolQueryMock.mockImplementation((sql: string) => {
      if (sql.includes("package_name")) {
        return Promise.resolve({ rows: [{ package_name: "@test/agent", obo_ceiling: STORED_SCOPE }] });
      }
      if (sql.includes("owner_level")) {
        return Promise.resolve({
          rows: [{ owner_level: anchor.owner_level, owner_id: anchor.owner_id }],
        });
      }
      if (sql.includes("project_id")) {
        return Promise.resolve({ rows: [{ project_id: anchor.project_id ?? null, obo_ceiling: JSON.stringify(anchor.scope) }] });
      }
      return Promise.resolve({ rows: [] });
    });
  }

  it("team-anchored run → team-owned / team-visible row (was hard-coded organization)", async () => {
    anchorMock({ owner_level: "team", owner_id: "team-9", scope: [{ tier: "team", id: "team-9" }, { tier: "organization", id: "org-a" }] });
    await materializeRunArtifacts(BASE_INPUT);
    expect(createSemanticArtifactMock.mock.calls[0][0]).toMatchObject({
      ownerLevel: "team",
      ownerId: "team-9",
      visibility: "team",
    });
  });

  it("user-anchored run → user-owned / private row", async () => {
    anchorMock({ owner_level: "user", owner_id: "u-7", scope: [{ tier: "user", id: "u-7" }, { tier: "organization", id: "org-a" }] });
    await materializeRunArtifacts(BASE_INPUT);
    expect(createSemanticArtifactMock.mock.calls[0][0]).toMatchObject({
      ownerLevel: "user",
      ownerId: "u-7",
      visibility: "private",
    });
  });

  it("project-anchored run → organization-owned, PRIVATE, project-refined", async () => {
    anchorMock({ owner_level: "project", owner_id: "proj-42", scope: [{ tier: "project", id: "proj-42" }, { tier: "organization", id: "org-a" }] });
    await materializeRunArtifacts(BASE_INPUT);
    expect(createSemanticArtifactMock.mock.calls[0][0]).toMatchObject({
      ownerLevel: "organization",
      ownerId: "org-a",
      visibility: "private",
      runScopeProjectId: "proj-42",
    });
  });

  it("project-anchored run in another project: a failed outcome per binding, no claim, no write, no throw", async () => {
    anchorMock({
      owner_level: "project",
      owner_id: "proj-42",
      project_id: "proj-7",
      scope: [{ tier: "project", id: "proj-42" }, { tier: "organization", id: "org-a" }, { tier: "project", id: "proj-7" }],
    });
    const outcomes = await materializeRunArtifacts(BASE_INPUT);
    expect(outcomes).toEqual([expect.objectContaining({ ok: false, error: expect.stringContaining("outside the stored scope of the run") })]);
    expect(claimMaterializationMock).not.toHaveBeenCalled();
    expect(createSemanticArtifactMock).not.toHaveBeenCalled();
  });

  it("null anchor (pre-backfill) → organization-owned / org-visible (safe default, no throw)", async () => {
    anchorMock({ owner_level: null, owner_id: null, scope: [{ tier: "organization", id: "org-a" }] });
    const outcomes = await materializeRunArtifacts(BASE_INPUT);
    expect(outcomes[0]).toMatchObject({ ok: true });
    expect(createSemanticArtifactMock.mock.calls[0][0]).toMatchObject({
      ownerLevel: "organization",
      ownerId: "org-a",
      visibility: "organization",
    });
  });
});

describe("materializeRunArtifacts", () => {
  it("materializes a declared binding through createSemanticArtifact with the ledger finalize op", async () => {
    const outcomes = await materializeRunArtifacts(BASE_INPUT);
    expect(outcomes).toEqual([
      {
        ok: true,
        outputId: "draft",
        nodeId: "endNode",
        extension: EXT,
        artifactId: "art-1",
        representationRevisionId: "rep-1",
        deduped: false,
      },
    ]);
    expect(claimMaterializationMock).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: "org-a",
        runId: "run-1",
        outputId: "draft",
        nodeId: "endNode",
        path: "end_node_binding",
        extension: EXT,
      }),
    );
    // cinatra#1891 A3: the meaning-matcher is enqueued POST-COMMIT with the
    // freshly-committed artifact/representation ids (best-effort, off the
    // committed write). The seam is stubbed above so this stays hermetic.
    expect(enqueueArtifactMatchRunMock).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: "org-a",
        artifactId: "art-1",
        representationRevisionId: "rep-1",
        createdByRunId: "run-1",
      }),
    );
    const createInput = createSemanticArtifactMock.mock.calls[0][0];
    expect(createInput).toMatchObject({
      orgId: "org-a",
      createdBy: "user-1",
      ownerLevel: "organization",
      ownerId: "org-a",
      title: "My Draft",
      declaredMime: "text/markdown",
      originKind: "agent_generated",
      createdByRunId: "run-1",
      producerAssertionExtension: EXT,
      skipFallbackClassification: true,
    });
    // The additional Tx2 composer wires the finalize op with the freshly
    // allocated ids.
    const composed = createInput.additionalTx2Queries({
      artifactId: "art-1",
      representationRevisionId: "rep-1",
    });
    expect(composed).toEqual([{ text: "UPDATE finalize", values: [] }]);
    expect(buildFinalizeMaterializationQueryMock).toHaveBeenCalledWith({
      ledgerId: "led-1",
      orgId: "org-a",
      artifactId: "art-1",
      representationRevisionId: "rep-1",
    });
  });

  it("warms the object-type registry BEFORE resolving the bound target (cinatra#1866)", async () => {
    // Pins the materializer callsite (run-artifact-materializer.ts L387/L615):
    // the host `registerAllObjectTypes` warm — which since #1866 also registers
    // the host CLAIM types (@cinatra-ai/email:body) — MUST run before
    // `resolveBoundArtifactTarget` intersects the winning claim with the
    // registry. Without the warm-first order a cold worker resolves
    // `declares: [none]` and materializes zero artifacts. This assertion fails
    // if either registration callsite is dropped.
    await materializeRunArtifacts(BASE_INPUT);
    expect(registerAllObjectTypesMock).toHaveBeenCalled();
    expect(resolveBoundArtifactTargetMock).toHaveBeenCalled();
    const registeredAt = Math.min(
      ...registerAllObjectTypesMock.mock.invocationCallOrder,
    );
    const resolvedAt = Math.min(
      ...resolveBoundArtifactTargetMock.mock.invocationCallOrder,
    );
    expect(registeredAt).toBeLessThan(resolvedAt);
  });

  it("returns the finalized refs without writing when the ledger dedupes (re-drive)", async () => {
    claimMaterializationMock.mockResolvedValue({
      kind: "finalized",
      artifactId: "art-prev",
      representationRevisionId: "rep-prev",
      // cinatra#1893: the finalized claim now carries the winning row's `path`
      // (the ledger SELECT surfaces it); the Q3 alias guard compares it to this
      // write's path. A normal same-path dedupe returns the refs unchanged.
      path: "end_node_binding",
    });
    const outcomes = await materializeRunArtifacts(BASE_INPUT);
    expect(outcomes).toEqual([
      expect.objectContaining({
        ok: true,
        artifactId: "art-prev",
        representationRevisionId: "rep-prev",
        deduped: true,
      }),
    ]);
    expect(createSemanticArtifactMock).not.toHaveBeenCalled();
  });

  it("returns [] when the template has no package or the package no bindings", async () => {
    poolQueryMock.mockResolvedValue({ rows: [] });
    expect(await materializeRunArtifacts(BASE_INPUT)).toEqual([]);

    poolQueryMock.mockResolvedValue({ rows: [{ package_name: "@test/agent", obo_ceiling: STORED_SCOPE }] });
    getAgentPackageMock.mockResolvedValue(packageFixture({ binding: null }));
    expect(await materializeRunArtifacts(BASE_INPUT)).toEqual([]);
    expect(createSemanticArtifactMock).not.toHaveBeenCalled();
  });

  it("records a visible failure when the run surfaced no structured declared outputs", async () => {
    const outcomes = await materializeRunArtifacts({
      ...BASE_INPUT,
      endNodeOutputs: null,
    });
    expect(outcomes).toEqual([
      expect.objectContaining({
        ok: false,
        outputId: "draft",
        extension: EXT,
        // cinatra#2497: the reason is now runtime-neutral — the same absence is
        // reachable from the WayFlow sentinel AND the external-A2A data parts.
        error: expect.stringContaining("no structured declared outputs"),
      }),
    ]);
  });

  it("fails the output when titleFrom does not resolve to a non-empty string", async () => {
    const outcomes = await materializeRunArtifacts({
      ...BASE_INPUT,
      endNodeOutputs: { draft: "# Hello", title: "   " },
    });
    expect(outcomes[0]).toMatchObject({
      ok: false,
      error: expect.stringContaining('titleFrom output "title"'),
    });
    expect(createSemanticArtifactMock).not.toHaveBeenCalled();
  });

  it("fails when the extension is not installed or does not accept the MIME", async () => {
    listArtifactsMock.mockReturnValue([]);
    let outcomes = await materializeRunArtifacts(BASE_INPUT);
    expect(outcomes[0]).toMatchObject({
      ok: false,
      error: expect.stringContaining("not installed"),
    });

    listArtifactsMock.mockReturnValue([artifactDef(["text/html"])]);
    outcomes = await materializeRunArtifacts(BASE_INPUT);
    expect(outcomes[0]).toMatchObject({
      ok: false,
      error: expect.stringContaining("accepts [text/html]"),
    });
  });

  it("fails closed when the extension is not write-allowed for the org", async () => {
    isWriteAllowedMock.mockResolvedValue(false);
    const outcomes = await materializeRunArtifacts(BASE_INPUT);
    expect(outcomes[0]).toMatchObject({
      ok: false,
      error: expect.stringContaining("not write-allowed"),
    });
    expect(createSemanticArtifactMock).not.toHaveBeenCalled();
  });

  it("JSON-serializes a structured output ONLY for application/json bindings", async () => {
    getAgentPackageMock.mockResolvedValue(
      packageFixture({
        binding: {
          extension: EXT,
          contentFrom: "structured",
          declaredMime: "application/json",
          titleFrom: "title",
        },
      }),
    );
    const outcomes = await materializeRunArtifacts({
      ...BASE_INPUT,
      endNodeOutputs: { structured: { a: 1 }, title: "T" },
    });
    expect(outcomes[0]).toMatchObject({ ok: true });

    // Same structured value under text/markdown → refused (no invention).
    __resetRunPackageBindingsCacheForTests();
    getAgentPackageMock.mockResolvedValue(
      packageFixture({
        binding: {
          extension: EXT,
          contentFrom: "structured",
          declaredMime: "text/markdown",
          titleFrom: "title",
        },
      }),
    );
    const refused = await materializeRunArtifacts({
      ...BASE_INPUT,
      endNodeOutputs: { structured: { a: 1 }, title: "T" },
    });
    expect(refused[0]).toMatchObject({
      ok: false,
      error: expect.stringContaining("structured values are only accepted for application/json"),
    });
  });

  it("surfaces binding-collection errors as failed outcomes (never throws)", async () => {
    getAgentPackageMock.mockResolvedValue(
      packageFixture({
        binding: {
          extension: "@cinatra-ai/not-produced-artifact",
          contentFrom: "draft",
          declaredMime: "text/markdown",
          titleFrom: "title",
        },
      }),
    );
    const outcomes = await materializeRunArtifacts(BASE_INPUT);
    expect(outcomes).toEqual([
      expect.objectContaining({
        ok: false,
        outputId: "(binding-validation)",
        error: expect.stringContaining("cinatra.produces"),
      }),
    ]);
  });

  it("fails CLOSED when the package manifest declares no produces at all", async () => {
    getAgentPackageMock.mockResolvedValue(packageFixture({ produces: [] }));
    const outcomes = await materializeRunArtifacts(BASE_INPUT);
    expect(outcomes).toEqual([
      expect.objectContaining({
        ok: false,
        outputId: "(binding-validation)",
        error: expect.stringContaining("cinatra.produces"),
      }),
    ]);
    expect(createSemanticArtifactMock).not.toHaveBeenCalled();
  });

  it("recovers the winner's refs when a concurrent drive finalized the claim first", async () => {
    createSemanticArtifactMock.mockRejectedValue(
      new Error(
        'invalid input syntax for type integer: "materialization-finalize-conflict: claim already finalized by a concurrent writer; rows=0"',
      ),
    );
    readFinalizedMaterializationMock.mockResolvedValue({
      artifactId: "art-winner",
      representationRevisionId: "rep-winner",
    });
    const outcomes = await materializeRunArtifacts(BASE_INPUT);
    expect(outcomes).toEqual([
      expect.objectContaining({
        ok: true,
        artifactId: "art-winner",
        representationRevisionId: "rep-winner",
        deduped: true,
      }),
    ]);
    expect(readFinalizedMaterializationMock).toHaveBeenCalledWith({
      orgId: "org-a",
      ledgerId: "led-1",
    });
  });

  it("a NON-conflict create failure stays a visible per-output failure", async () => {
    createSemanticArtifactMock.mockRejectedValue(new Error("disk full"));
    const outcomes = await materializeRunArtifacts(BASE_INPUT);
    expect(outcomes).toEqual([
      expect.objectContaining({
        ok: false,
        error: expect.stringContaining("disk full"),
      }),
    ]);
    expect(readFinalizedMaterializationMock).not.toHaveBeenCalled();
  });

  it("degrades a wholesale package-fetch failure to one visible outcome", async () => {
    getAgentPackageMock.mockRejectedValue(new Error("registry unreachable"));
    const outcomes = await materializeRunArtifacts(BASE_INPUT);
    expect(outcomes).toEqual([
      expect.objectContaining({
        ok: false,
        outputId: "(binding-resolution)",
        error: expect.stringContaining("registry unreachable"),
        // cinatra#2497: evidence-free by default — callers must not read this
        // as "the run declared no bindings".
        bindingResolution: "unavailable",
      }),
    ]);
  });

  it("classifies a 404 CONFIRMED by the name-level probe as package-not-found (cinatra#2497)", async () => {
    // pacote reports "this package does not exist" as E404/404, but
    // getAgentPackage also extracts a tarball — so the 404 is only proof once a
    // NAME-level, metadata-only packument read 404s too. That is the only
    // wholesale failure the external-A2A terminal path may tolerate.
    getAgentPackageMock.mockRejectedValue(notFoundError("404 Not Found - GET .../@peer%2fagent"));
    getPublishedExtensionSummaryMock.mockRejectedValue(notFoundError("404 Not Found"));
    const outcomes = await materializeRunArtifacts(BASE_INPUT);
    expect(outcomes).toEqual([
      expect.objectContaining({
        ok: false,
        outputId: "(binding-resolution)",
        bindingResolution: "package-not-found",
      }),
    ]);
    expect(getPublishedExtensionSummaryMock).toHaveBeenCalledWith(
      { packageName: "@test/agent" },
      expect.anything(),
    );
  });

  it("a 404 from the TARBALL of a package that exists stays unavailable, never package-not-found", async () => {
    // The regression this probe closes: a present package whose tarball 404s is
    // indistinguishable from an absent one at the getAgentPackage boundary, and
    // tolerating it would reopen the #2486 silent success.
    getAgentPackageMock.mockRejectedValue(notFoundError("404 Not Found - GET .../agent-1.2.3.tgz"));
    getPublishedExtensionSummaryMock.mockResolvedValue({
      kind: "agent",
      resolvedVersion: "1.2.3",
      manifest: {},
    });
    const outcomes = await materializeRunArtifacts(BASE_INPUT);
    expect(outcomes).toEqual([
      expect.objectContaining({
        ok: false,
        outputId: "(binding-resolution)",
        bindingResolution: "unavailable",
      }),
    ]);
  });

  it("keeps a 5xx / auth failure classified as unavailable, and never probes for it", async () => {
    const serverError = Object.assign(new Error("503 Service Unavailable"), {
      code: "E503",
      statusCode: 503,
    });
    getAgentPackageMock.mockRejectedValue(serverError);
    const outcomes = await materializeRunArtifacts(BASE_INPUT);
    expect(outcomes).toEqual([
      expect.objectContaining({
        ok: false,
        outputId: "(binding-resolution)",
        bindingResolution: "unavailable",
      }),
    ]);
    expect(getPublishedExtensionSummaryMock).not.toHaveBeenCalled();
  });

  // cinatra#2498 — the locally-persisted binding-presence authority. The test
  // above ("degrades a wholesale package-fetch failure...") already pins the
  // UNKNOWN case (no has_artifact_bindings column value in the row fixture,
  // matching a legacy/no-backfill row): the registry is still consulted and a
  // reachability failure still fails the run — the pre-#2498 posture,
  // unchanged. These pin the NEW directions the local authority adds —
  // including the version-pin guard a codex round-1 review caught: the flag
  // is TEMPLATE-scoped (mutable, overwritten on every reinstall) but a run is
  // PINNED to the packageVersion it was created against, so the flag is only
  // trusted when the row's CURRENT package_version still equals the run's pin.
  describe("cinatra#2498 — locally-persisted binding-presence authority", () => {
    it("a run whose package is locally known to declare NO bindings survives a registry outage (never calls the registry)", async () => {
      poolQueryMock.mockResolvedValue({
        rows: [
          { package_name: "@test/agent", package_version: "1.2.3", has_artifact_bindings: false, obo_ceiling: STORED_SCOPE },
        ],
      });
      getAgentPackageMock.mockRejectedValue(new Error("registry unreachable"));
      const outcomes = await materializeRunArtifacts(BASE_INPUT);
      expect(outcomes).toEqual([]);
      expect(getAgentPackageMock).not.toHaveBeenCalled();
      // The short-circuit runs BEFORE #2497's wholesale-failure classifier, so
      // the name-level absence probe is never reached either: this run has no
      // registry interaction of any kind to classify.
      expect(getPublishedExtensionSummaryMock).not.toHaveBeenCalled();
    });

    it("a run whose package is locally known to declare bindings still fails closed on a registry outage", async () => {
      poolQueryMock.mockResolvedValue({
        rows: [
          { package_name: "@test/agent", package_version: "1.2.3", has_artifact_bindings: true, obo_ceiling: STORED_SCOPE },
        ],
      });
      getAgentPackageMock.mockRejectedValue(new Error("registry unreachable"));
      const outcomes = await materializeRunArtifacts(BASE_INPUT);
      expect(outcomes).toEqual([
        expect.objectContaining({
          ok: false,
          outputId: "(binding-resolution)",
          error: expect.stringContaining("registry unreachable"),
        }),
      ]);
      expect(getAgentPackageMock).toHaveBeenCalled();
    });

    it("a STALE false (template reinstalled to a different version since this run was pinned) does NOT short-circuit — falls through to the registry", async () => {
      // BASE_INPUT is pinned to packageVersion "1.2.3"; the template row now
      // reflects a DIFFERENT installed version ("2.0.0") whose compile found
      // no bindings. Trusting that false for the 1.2.3-pinned run would be
      // exactly the silent under-materialization codex flagged: 1.2.3 may
      // still declare a binding this run owes.
      poolQueryMock.mockResolvedValue({
        rows: [
          { package_name: "@test/agent", package_version: "2.0.0", has_artifact_bindings: false, obo_ceiling: STORED_SCOPE },
        ],
      });
      const outcomes = await materializeRunArtifacts(BASE_INPUT);
      // Falls through to the (default-mocked, successful) registry path and
      // materializes normally — proving the stale flag was NOT trusted.
      expect(getAgentPackageMock).toHaveBeenCalled();
      expect(outcomes.some((o) => o.ok)).toBe(true);
    });

    it("an UNPINNED run (no packageVersion) never trusts the template's current flag — always falls through", async () => {
      poolQueryMock.mockResolvedValue({
        rows: [
          { package_name: "@test/agent", package_version: "1.2.3", has_artifact_bindings: false, obo_ceiling: STORED_SCOPE },
        ],
      });
      getAgentPackageMock.mockRejectedValue(new Error("registry unreachable"));
      const outcomes = await materializeRunArtifacts({ ...BASE_INPUT, packageVersion: null });
      expect(getAgentPackageMock).toHaveBeenCalled();
      expect(outcomes).toEqual([
        expect.objectContaining({ ok: false, outputId: "(binding-resolution)" }),
      ]);
    });
  });

  // cinatra#5629 — a run started from the Run link pins no package version, so
  // the template's flag cannot decide for it (the test above). The run's OWN
  // record does: at dispatch the installer's compile is applied to the source
  // the loader mounted for THIS run, and its binding presence is bound with that
  // source. A run whose bound source declares no artifact output owes none.
  describe("cinatra#5629 — an unpinned run whose bound source declares no artifact output", () => {
    function boundRunMock(pauseSteps: Record<string, unknown> | undefined) {
      poolQueryMock.mockImplementation((sql: string) => {
        if (sql.includes("agent_run_outward_action_policies")) {
          return Promise.resolve({
            rows: [{ policy: { version: 1, contextId: "ctx", ...(pauseSteps ? { pauseSteps } : {}) } }],
          });
        }
        return Promise.resolve({
          rows: [{ package_name: "@test/agent", package_version: "1.0.0", has_artifact_bindings: false, obo_ceiling: STORED_SCOPE }],
        });
      });
    }
    const namespaceError = () =>
      new Error("Instance namespace is not configured. Run /setup/name to provision a registry identity.");

    it("ends with nothing to produce and never asks the registry", async () => {
      boundRunMock({ version: 1, approvalPolicy: { steps: [] }, hasArtifactBindings: false });
      getAgentPackageMock.mockRejectedValue(namespaceError());
      const outcomes = await materializeRunArtifacts({ ...BASE_INPUT, packageVersion: null });
      expect(outcomes).toEqual([]);
      expect(getAgentPackageMock).not.toHaveBeenCalled();
      expect(getPublishedExtensionSummaryMock).not.toHaveBeenCalled();
    });

    it("a bound source that declares an artifact output still reads the registry and fails closed", async () => {
      boundRunMock({ version: 1, approvalPolicy: { steps: [] }, hasArtifactBindings: true });
      getAgentPackageMock.mockRejectedValue(namespaceError());
      const outcomes = await materializeRunArtifacts({ ...BASE_INPUT, packageVersion: null });
      expect(getAgentPackageMock).toHaveBeenCalled();
      expect(outcomes).toEqual([
        expect.objectContaining({ ok: false, outputId: "(binding-resolution)" }),
      ]);
    });

    it("a binding written before the presence was bound reads as unknown and falls through to the registry", async () => {
      boundRunMock({ version: 1, approvalPolicy: { steps: [] } });
      getAgentPackageMock.mockRejectedValue(namespaceError());
      const outcomes = await materializeRunArtifacts({ ...BASE_INPUT, packageVersion: null });
      expect(getAgentPackageMock).toHaveBeenCalled();
      expect(outcomes).toEqual([
        expect.objectContaining({ ok: false, outputId: "(binding-resolution)" }),
      ]);
    });

    it("a PINNED run keeps the version-pin rule: a stale template flag still falls through to the registry", async () => {
      boundRunMock({ version: 1, approvalPolicy: { steps: [] }, hasArtifactBindings: false });
      const outcomes = await materializeRunArtifacts({ ...BASE_INPUT, packageVersion: "1.2.3" });
      expect(getAgentPackageMock).toHaveBeenCalled();
      expect(outcomes.some((o) => o.ok)).toBe(true);
    });
  });

  it("continues past a failing binding to materialize the rest", async () => {
    const pkg = packageFixture();
    const endNode = (
      pkg.payload.$referenced_components as Record<string, { outputs: unknown[] }>
    ).endNode;
    endNode.outputs = [
      ...endNode.outputs,
      {
        title: "second",
        type: "string",
        cinatra: {
          artifact: {
            extension: EXT,
            contentFrom: "missing_output",
            declaredMime: "text/markdown",
            titleFrom: "title",
          },
        },
      },
    ];
    getAgentPackageMock.mockResolvedValue(pkg);
    const outcomes = await materializeRunArtifacts(BASE_INPUT);
    // "missing_output" fails collection (does not name an EndNode output);
    // the draft binding still materializes.
    expect(outcomes).toHaveLength(2);
    expect(outcomes.filter((o) => o.ok)).toHaveLength(1);
    expect(outcomes.filter((o) => !o.ok)).toHaveLength(1);
  });

  it("caches bindings per pinned package version only", async () => {
    await materializeRunArtifacts(BASE_INPUT);
    await materializeRunArtifacts(BASE_INPUT);
    expect(getAgentPackageMock).toHaveBeenCalledTimes(1);

    await materializeRunArtifacts({ ...BASE_INPUT, packageVersion: null });
    await materializeRunArtifacts({ ...BASE_INPUT, packageVersion: null });
    // Unpinned (dist-tag default) is never cached.
    expect(getAgentPackageMock).toHaveBeenCalledTimes(3);
  });
});

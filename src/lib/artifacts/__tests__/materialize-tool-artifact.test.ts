/**
 * Deterministic `artifact_materialize` tool path (cinatra#925) unit tests —
 * `materializeToolArtifact` shares the write core + idempotency ledger with
 * the #923 run-completion path; here we pin the tool-specific contract:
 * fail-closed produces parity, ledger identity (`path:'materialize_tool'`,
 * output_id = the calling node id), and the concurrent-loser recovery.
 *
 *   npx vitest run src/lib/artifacts/__tests__/materialize-tool-artifact.test.ts
 */
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { materializeSuppliedPackageToStore } from "@/lib/extension-package-store";
import { buildNpmLayoutTarball } from "@/lib/supplied-package-tarball";

const {
  poolQueryMock,
  getAgentPackageMock,
  listArtifactsMock,
  registerAllObjectTypesMock,
  createSemanticArtifactMock,
  claimMaterializationMock,
  buildFinalizeMaterializationQueryMock,
  readFinalizedMaterializationMock,
  isWriteAllowedMock,
  resolveBoundArtifactTargetMock,
  enqueueArtifactMatchRunMock,
  installedRowsMock,
  installOpMock,
} = vi.hoisted(() => ({
  // cinatra#5559: the install rows and the install journal an upload leaves.
  installedRowsMock: vi.fn(async (): Promise<unknown[]> => []),
  installOpMock: vi.fn(async (): Promise<unknown> => null),
  poolQueryMock: vi.fn(),
  getAgentPackageMock: vi.fn(),
  listArtifactsMock: vi.fn(),
  registerAllObjectTypesMock: vi.fn(),
  createSemanticArtifactMock: vi.fn(),
  claimMaterializationMock: vi.fn(),
  buildFinalizeMaterializationQueryMock: vi.fn(() => ({
    text: "UPDATE finalize",
    values: [],
  })),
  readFinalizedMaterializationMock: vi.fn(async (): Promise<unknown> => null),
  isWriteAllowedMock: vi.fn(async () => true),
  resolveBoundArtifactTargetMock: vi.fn(),
  enqueueArtifactMatchRunMock: vi.fn(async (): Promise<void> => {}),
}));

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
vi.mock("@/lib/postgres-schema-init", () => ({
  ensurePostgresSchema: vi.fn(),
}));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionsByPackageName: installedRowsMock,
}));
vi.mock("@/lib/extension-install-ops", () => ({ readInstallOp: installOpMock }));
vi.mock("@/lib/extension-host-port-grants", () => ({ readGrant: async () => null }));
vi.mock("@cinatra-ai/registries", () => ({
  getAgentPackage: getAgentPackageMock,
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
// cinatra#1891 A3: the shared write core POST-COMMIT enqueues the meaning-matcher
// via `./matcher-enqueue` (dynamic import). Stub it so this UNIT suite stays
// hermetic — the real seam opens a live BullMQ/Redis connection (hangs on an
// unreachable broker); its behavior is covered by the enqueue suite + live walk.
vi.mock("../matcher-enqueue", () => ({
  enqueueArtifactMatchRun: enqueueArtifactMatchRunMock,
  artifactMatchJobId: (p: { orgId: string; artifactId: string; representationRevisionId: string }) =>
    `artifact-match__${p.orgId}__${p.artifactId}__${p.representationRevisionId}`,
  ARTIFACT_MATCH_RETRY_POLICY: { attempts: 3, backoff: { type: "exponential", delay: 5_000 } },
}));
// artifact-authoring pulls the full authoring stack; the materializer needs
// only its two exported constants (values mirror the real module).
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
  authorizeToolMaterializeWrite,
  loadRunImageWriteFacts,
  materializeToolArtifact,
  __resetRunPackageBindingsCacheForTests,
} from "../run-artifact-materializer";
import { materializeToolArtifactList } from "../materialize-tool-artifact-list";

const EXT = "@example/field-note-artifact";

function artifactDef(mimes: string[] = ["text/markdown", "application/json"]) {
  return {
    type: `${EXT}:artifact`,
    isArtifact: { accepts: { file: { mimeTypes: mimes } } },
  };
}

/** The run and the extension an image write names (cinatra#5559). */
const IMAGE_WRITE = { runId: "run-1", orgId: "org-a", extension: EXT };

const BASE_INPUT = {
  runId: "run-1",
  orgId: "org-a",
  templateId: "tpl-1",
  packageVersion: "1.2.3",
  createdBy: "user-1",
  nodeId: "persist_draft",
  extension: EXT,
  title: "My Draft",
  mime: "text/markdown",
  content: "# Hello",
};

beforeEach(() => {
  vi.clearAllMocks();
  installedRowsMock.mockResolvedValue([]);
  __resetRunPackageBindingsCacheForTests();
  poolQueryMock.mockResolvedValue({ rows: [{ package_name: "@test/agent" }] });
  getAgentPackageMock.mockResolvedValue({
    manifest: {
      name: "@test/agent",
      cinatra: { produces: [{ extension: EXT }] },
    },
    // No OAS payload needed by the tool path — produces comes from the
    // manifest even when the payload is absent.
    payload: null,
  });
  listArtifactsMock.mockReturnValue([artifactDef()]);
  // Mirror the legacy `${extension}:artifact` lookup off the same fixture.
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

describe("materializeToolArtifact", () => {
  it("answers a create the in-flight fence refuses with the retryable reason, never a failed write (cinatra#4762)", async () => {
    createSemanticArtifactMock.mockRejectedValueOnce(
      Object.assign(new Error('invalid input syntax for type integer: "cinatra_publish_call_in_flight"'), { code: "22P02" }),
    );
    expect(await materializeToolArtifact(BASE_INPUT)).toEqual({
      ok: false,
      reason: "publish_call_in_flight",
      error: "a publishing call of this run is in flight; try again once it has ended",
    });
  });

  it("writes through createSemanticArtifact under the materialize_tool ledger identity", async () => {
    const outcome = await materializeToolArtifact(BASE_INPUT);
    expect(outcome).toEqual({
      ok: true,
      artifactId: "art-1",
      representationRevisionId: "rep-1",
      deduped: false,
    });
    expect(claimMaterializationMock).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: "org-a",
        runId: "run-1",
        outputId: "persist_draft",
        nodeId: "persist_draft",
        path: "materialize_tool",
        extension: EXT,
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

  it("FAILS CLOSED when the extension is not in the run package's produces", async () => {
    const outcome = await materializeToolArtifact({
      ...BASE_INPUT,
      extension: "@cinatra-ai/other-artifact",
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error).toContain("@cinatra-ai/other-artifact");
    expect(outcome.error).toContain("cinatra.produces");
    expect(createSemanticArtifactMock).not.toHaveBeenCalled();
    expect(claimMaterializationMock).not.toHaveBeenCalled();
  });

  it("FAILS CLOSED on an empty/absent produces block", async () => {
    getAgentPackageMock.mockResolvedValue({
      manifest: { name: "@test/agent" },
      payload: null,
    });
    const outcome = await materializeToolArtifact(BASE_INPUT);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error).toContain("cinatra.produces");
  });

  it("fails when the run's template has no package name", async () => {
    poolQueryMock.mockResolvedValue({ rows: [] });
    const outcome = await materializeToolArtifact(BASE_INPUT);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error).toContain("has no package name");
  });

  it("rejects a non-text-authorable MIME", async () => {
    const outcome = await materializeToolArtifact({
      ...BASE_INPUT,
      mime: "image/png",
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error).toContain("not text-authorable");
  });

  it("rejects a MIME the extension does not accept", async () => {
    const outcome = await materializeToolArtifact({
      ...BASE_INPUT,
      mime: "text/plain",
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error).toContain("the call declared MIME");
  });

  it("rejects an uninstalled extension and a write-denied org", async () => {
    listArtifactsMock.mockReturnValue([]);
    let outcome = await materializeToolArtifact(BASE_INPUT);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error).toContain("not installed/registered");
    }

    listArtifactsMock.mockReturnValue([artifactDef()]);
    isWriteAllowedMock.mockResolvedValue(false);
    outcome = await materializeToolArtifact(BASE_INPUT);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error).toContain("not write-allowed");
    }
  });

  it("rejects over-cap content and an empty title", async () => {
    let outcome = await materializeToolArtifact({
      ...BASE_INPUT,
      content: "x".repeat(10 * 1024 * 1024 + 1),
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error).toContain("exceeds the");

    outcome = await materializeToolArtifact({ ...BASE_INPUT, title: "   " });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error).toContain("title must be a non-empty string");
  });

  it("returns the finalized refs without writing on a ledger dedupe (retry)", async () => {
    claimMaterializationMock.mockResolvedValue({
      kind: "finalized",
      artifactId: "art-prev",
      representationRevisionId: "rep-prev",
      // cinatra#1893: the finalized claim now carries the winning row's `path`
      // (the ledger SELECT surfaces it); the Q3 alias guard compares it to this
      // write's path. A normal same-path dedupe returns the refs unchanged.
      path: "materialize_tool",
    });
    const outcome = await materializeToolArtifact(BASE_INPUT);
    expect(outcome).toEqual({
      ok: true,
      artifactId: "art-prev",
      representationRevisionId: "rep-prev",
      deduped: true,
    });
    expect(createSemanticArtifactMock).not.toHaveBeenCalled();
  });

  it("recovers the winner's refs when the finalize guard aborts a concurrent loser", async () => {
    createSemanticArtifactMock.mockRejectedValue(
      new Error("materialization-finalize-conflict: claim already finalized"),
    );
    readFinalizedMaterializationMock.mockResolvedValue({
      artifactId: "art-winner",
      representationRevisionId: "rep-winner",
    });
    const outcome = await materializeToolArtifact(BASE_INPUT);
    expect(outcome).toEqual({
      ok: true,
      artifactId: "art-winner",
      representationRevisionId: "rep-winner",
      deduped: true,
    });
  });

  it("never throws — infra failures come back as error outcomes", async () => {
    claimMaterializationMock.mockRejectedValue(new Error("db down"));
    const outcome = await materializeToolArtifact(BASE_INPUT);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error).toContain("materialization failed: db down");
  });
});

// ---------------------------------------------------------------------------
// cinatra#3035: the origin of a mid-run write follows a marked review gate THAT
// EXECUTES after it — read with the compiler's topology, never from a
// marker-shaped value anywhere in the document.
// ---------------------------------------------------------------------------

type Doc = Record<string, unknown>;
const ref = (id: string) => ({ $component_ref: id });
const control = (from: string, to: string) => ({
  component_type: "ControlFlowEdge",
  name: `${from}->${to}`,
  from_node: ref(from),
  to_node: ref(to),
});
const data = (from: string, output: string, to: string, input: string) => ({
  component_type: "DataFlowEdge",
  name: `${from}.${output}->${to}.${input}`,
  source_node: ref(from),
  source_output: output,
  destination_node: ref(to),
  destination_input: input,
});
const port = (title: string) => ({ title, type: "array" });
const collector = (id: string) => ({
  component_type: "ApiNode",
  id,
  name: id,
  inputs: [port("items")],
  outputs: [port("reviewTargets")],
});
const writeNode = (id: string) => ({
  component_type: "ApiNode",
  id,
  name: id,
  metadata: { cinatra: { extension: EXT } },
  data: { tool: "artifact_materialize" },
  outputs: [port("artifact")],
});
const gate = (targetsInput: unknown, inputs = [port("review_targets")]) => ({
  component_type: "InputMessageNode",
  id: "review_gate",
  name: "review_gate",
  metadata: { cinatra: { artifactReview: { targetsInput } } },
  inputs,
  outputs: [{ title: "userResponse", type: "string" }],
});

/** A flow: start -> each `order` node -> end, with the given data edges. */
function flow(order: string[], components: Doc, dataEdges: unknown[], extra: Doc = {}): Doc {
  const ids = ["start", ...order, "end"];
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id: "flow",
    name: "flow",
    metadata: { cinatra: { type: "flow" } },
    inputs: [],
    outputs: [],
    start_node: ref("start"),
    nodes: ids.map(ref),
    control_flow_connections: ids.slice(1).map((id, i) => control(ids[i]!, id)),
    data_flow_connections: dataEdges,
    $referenced_components: {
      start: { component_type: "StartNode", id: "start", name: "start" },
      end: { component_type: "EndNode", id: "end", name: "end" },
      ...components,
    },
    ...extra,
  };
}

/** The reviewed shape: write -> marked gate, the gate's targets fed by the write. */
function reviewedFlow(): Doc {
  return flow(
    ["persist_draft", "review_gate"],
    { persist_draft: writeNode("persist_draft"), review_gate: gate("review_targets") },
    [data("persist_draft", "artifact", "review_gate", "review_targets")],
  );
}

function withPayload(payload: Doc | null, manifestName = "@test/agent") {
  return {
    manifest: { name: manifestName, cinatra: { produces: [{ extension: EXT }] } },
    payload,
  };
}

/** The origin of a write by `nodeId`, called from the verified step `step`
 *  (by default the same node, as the runtime signs it; null = no verified step). */
async function originOf(
  payload: Doc,
  nodeId = "persist_draft",
  step: string | null = nodeId,
): Promise<unknown> {
  getAgentPackageMock.mockResolvedValue(withPayload(payload));
  const outcome = await materializeToolArtifact({
    ...BASE_INPUT,
    nodeId,
    ...(step === null ? {} : { verifiedStepId: step }),
  });
  expect(outcome.ok).toBe(true);
  return (createSemanticArtifactMock.mock.calls[0]?.[0] as { originKind?: unknown }).originKind;
}

describe("cinatra#3035 — a mid-run write under an executed marked review gate", () => {
  it("writes with the intermediate origin when a reachable marked gate after the write takes its targets from it", async () => {
    expect(await originOf(reviewedFlow())).toBe("live_generator");
  });

  // Pre-review 2, finding 3 (and NOTE 5: real inner edges and an export). The
  // subflow runs writers A and B and exports only B's reference, which the
  // outer marked gate takes. A is not under the gate; B's place is the
  // FlowNode, which the reading does not trace into, so B keeps the default
  // review too (fail-closed: a duplicate review, never a skipped one).
  function subflowExportingOnlyB(): Doc {
    return flow(
      ["drafting", "review_gate"],
      {
        drafting: {
          component_type: "FlowNode",
          id: "drafting",
          name: "drafting",
          subflow: ref("drafting_flow"),
          outputs: [port("reviewTargets")],
        },
        drafting_flow: {
          component_type: "Flow",
          id: "drafting_flow",
          name: "drafting_flow",
          start_node: ref("inner_start"),
          nodes: [ref("inner_start"), ref("write_a"), ref("write_b"), ref("inner_end")],
          outputs: [port("reviewTargets")],
          control_flow_connections: [
            control("inner_start", "write_a"),
            control("write_a", "write_b"),
            control("write_b", "inner_end"),
          ],
          data_flow_connections: [data("write_b", "artifact", "inner_end", "reviewTargets")],
        },
        inner_start: { component_type: "StartNode", id: "inner_start", name: "inner_start" },
        write_a: writeNode("write_a"),
        write_b: writeNode("write_b"),
        inner_end: {
          component_type: "EndNode",
          id: "inner_end",
          name: "inner_end",
          inputs: [port("reviewTargets")],
        },
        review_gate: gate("review_targets"),
      },
      [data("drafting", "reviewTargets", "review_gate", "review_targets")],
    );
  }

  it("keeps the durable origin for a subflow writer whose artifact the FlowNode does not export into the gate", async () => {
    expect(await originOf(subflowExportingOnlyB(), "write_a")).toBe("agent_generated");
  });

  it("keeps the durable origin for a subflow writer even when the FlowNode exports its artifact into the gate", async () => {
    expect(await originOf(subflowExportingOnlyB(), "write_b")).toBe("agent_generated");
  });

  it("keeps the durable origin when the flow marks no review gate", async () => {
    const payload = flow(
      ["persist_draft", "review_gate"],
      {
        persist_draft: writeNode("persist_draft"),
        review_gate: { ...gate("review_targets"), metadata: { cinatra: {} } },
      },
      [data("persist_draft", "artifact", "review_gate", "review_targets")],
    );
    expect(await originOf(payload)).toBe("agent_generated");
  });

  it("keeps the durable origin for a decoy marked gate in the flow's own metadata", async () => {
    const payload = flow(["persist_draft"], { persist_draft: writeNode("persist_draft") }, [], {
      metadata: { cinatra: { type: "flow", decoy: gate("review_targets") } },
    });
    expect(await originOf(payload)).toBe("agent_generated");
  });

  it("keeps the durable origin for a marker-shaped value in another node's data", async () => {
    const payload = flow(
      ["persist_draft"],
      {
        persist_draft: {
          ...writeNode("persist_draft"),
          data: { example: gate("review_targets") },
        },
      },
      [],
    );
    expect(await originOf(payload)).toBe("agent_generated");
  });

  it("keeps the durable origin for a marked gate that is an unused component", async () => {
    const payload = flow(
      ["persist_draft"],
      { persist_draft: writeNode("persist_draft"), review_gate: gate("review_targets") },
      [data("persist_draft", "artifact", "review_gate", "review_targets")],
    );
    expect(await originOf(payload)).toBe("agent_generated");
  });

  it("keeps the durable origin for a marked gate inside a subflow no reachable node calls", async () => {
    const payload = flow(
      ["persist_draft"],
      {
        persist_draft: writeNode("persist_draft"),
        uncalled: { component_type: "FlowNode", id: "uncalled", name: "uncalled", subflow: ref("uncalled_flow") },
        uncalled_flow: {
          component_type: "Flow",
          id: "uncalled_flow",
          name: "uncalled_flow",
          nodes: [ref("review_gate")],
        },
        review_gate: gate("review_targets"),
      },
      [data("persist_draft", "artifact", "review_gate", "review_targets")],
    );
    expect(await originOf(payload)).toBe("agent_generated");
  });

  it("keeps the durable origin for a marked gate nested in a called subflow (the compiler propagates no nested marker)", async () => {
    const payload = flow(
      ["persist_draft", "reviewing"],
      {
        persist_draft: writeNode("persist_draft"),
        reviewing: {
          component_type: "FlowNode",
          id: "reviewing",
          name: "reviewing",
          subflow: ref("reviewing_flow"),
          inputs: [port("review_targets")],
        },
        reviewing_flow: {
          component_type: "Flow",
          id: "reviewing_flow",
          name: "reviewing_flow",
          nodes: [ref("review_gate")],
        },
        review_gate: gate("review_targets"),
      },
      [data("persist_draft", "artifact", "reviewing", "review_targets")],
    );
    expect(await originOf(payload)).toBe("agent_generated");
  });

  it("keeps the durable origin for a marked gate that runs before the write", async () => {
    const payload = flow(
      ["review_gate", "persist_draft"],
      { persist_draft: writeNode("persist_draft"), review_gate: gate("review_targets") },
      [data("persist_draft", "artifact", "review_gate", "review_targets")],
    );
    expect(await originOf(payload)).toBe("agent_generated");
  });

  it("keeps the durable origin for a marker naming an input the gate does not declare", async () => {
    const payload = flow(
      ["persist_draft", "review_gate"],
      { persist_draft: writeNode("persist_draft"), review_gate: gate("review_targets", []) },
      [data("persist_draft", "artifact", "review_gate", "review_targets")],
    );
    expect(await originOf(payload)).toBe("agent_generated");
  });

  it("keeps the durable origin for a blank marker", async () => {
    const payload = flow(
      ["persist_draft", "review_gate"],
      { persist_draft: writeNode("persist_draft"), review_gate: gate("   ", [port("   ")]) },
      [data("persist_draft", "artifact", "review_gate", "   ")],
    );
    expect(await originOf(payload)).toBe("agent_generated");
  });

  it("keeps the durable origin for a write the gate's targets do not come from", async () => {
    const payload = flow(
      ["persist_draft", "persist_other", "review_gate"],
      {
        persist_draft: writeNode("persist_draft"),
        persist_other: writeNode("persist_other"),
        review_gate: gate("review_targets"),
      },
      [data("persist_other", "artifact", "review_gate", "review_targets")],
    );
    expect(await originOf(payload)).toBe("agent_generated");
  });

  it("writes with the intermediate origin when a collector between the write and the gate gathers the targets", async () => {
    const payload = flow(
      ["persist_draft", "gather", "review_gate"],
      { persist_draft: writeNode("persist_draft"), gather: collector("gather"), review_gate: gate("review_targets") },
      [
        data("persist_draft", "artifact", "gather", "items"),
        data("gather", "reviewTargets", "review_gate", "review_targets"),
      ],
    );
    expect(await originOf(payload)).toBe("live_generator");
  });

  it("writes with the intermediate origin through two collectors", async () => {
    const payload = flow(
      ["persist_draft", "gather_one", "gather_two", "review_gate"],
      {
        persist_draft: writeNode("persist_draft"),
        gather_one: collector("gather_one"),
        gather_two: collector("gather_two"),
        review_gate: gate("review_targets"),
      },
      [
        data("persist_draft", "artifact", "gather_one", "items"),
        data("gather_one", "reviewTargets", "gather_two", "items"),
        data("gather_two", "reviewTargets", "review_gate", "review_targets"),
      ],
    );
    expect(await originOf(payload)).toBe("live_generator");
  });

  it("keeps the durable origin when the collector feeding the gate does not take the write's output", async () => {
    const payload = flow(
      ["persist_draft", "persist_other", "gather", "review_gate"],
      {
        persist_draft: writeNode("persist_draft"),
        persist_other: writeNode("persist_other"),
        gather: collector("gather"),
        review_gate: gate("review_targets"),
      },
      [
        data("persist_other", "artifact", "gather", "items"),
        data("gather", "reviewTargets", "review_gate", "review_targets"),
      ],
    );
    expect(await originOf(payload)).toBe("agent_generated");
  });

  it("keeps the durable origin for a writer the start node never reaches", async () => {
    const payload = flow(
      ["review_gate"],
      { persist_draft: writeNode("persist_draft"), review_gate: gate("review_targets") },
      [data("persist_draft", "artifact", "review_gate", "review_targets")],
    );
    // The writer runs into the gate, but nothing runs into the writer.
    (payload.control_flow_connections as unknown[]).push(control("persist_draft", "review_gate"));
    expect(await originOf(payload)).toBe("agent_generated");
  });

  it("keeps the durable origin for a node id that also stands in a place no gate reviews", async () => {
    const payload = flow(
      ["persist_draft", "review_gate", "other_flow"],
      {
        persist_draft: writeNode("persist_draft"),
        review_gate: gate("review_targets"),
        other_flow: {
          component_type: "FlowNode",
          id: "other_flow",
          name: "other_flow",
          subflow: ref("other_subflow"),
        },
        other_subflow: {
          component_type: "Flow",
          id: "other_subflow",
          name: "other_subflow",
          nodes: [ref("persist_draft")],
        },
      },
      [data("persist_draft", "artifact", "review_gate", "review_targets")],
    );
    expect(await originOf(payload)).toBe("agent_generated");
  });

  it("answers the append road (no writing node named) as unreviewed", async () => {
    getAgentPackageMock.mockResolvedValue(withPayload(reviewedFlow()));
    const authorized = await authorizeToolMaterializeWrite({
      orgId: "org-a",
      templateId: "tpl-1",
      packageVersion: "1.2.3",
      extension: EXT,
      mime: "text/markdown",
      content: "# Hello",
    });
    expect(authorized).toMatchObject({ ok: true, reviewed: false });
  });
});

describe("cinatra#3035 pre-review 2 — the gate reviews only the write it in fact reviews", () => {
  // Finding 1: draft_writer -> marked gate -> picture_writer. The picture step
  // claims node_id "draft_writer" while its signed step is picture_writer.
  function draftGatePicture(): Doc {
    return flow(
      ["draft_writer", "review_gate", "picture_writer"],
      {
        draft_writer: writeNode("draft_writer"),
        review_gate: gate("review_targets"),
        picture_writer: writeNode("picture_writer"),
      },
      [data("draft_writer", "artifact", "review_gate", "review_targets")],
    );
  }

  it("keeps the durable origin when the request names a reviewed node but the signed step is another", async () => {
    expect(await originOf(draftGatePicture(), "draft_writer", "picture_writer")).toBe(
      "agent_generated",
    );
  });

  it("keeps the durable origin when no signed step verified", async () => {
    expect(await originOf(draftGatePicture(), "draft_writer", null)).toBe("agent_generated");
  });

  it("writes with the intermediate origin when the signed step is the reviewed node", async () => {
    expect(await originOf(draftGatePicture(), "draft_writer")).toBe("live_generator");
  });

  // Finding 2: writer A's artifact id feeds writer B's parentArtifactId; B's
  // reference feeds the gate. The gate pins only B.
  function writerFeedsWriter(): Doc {
    return flow(
      ["write_a", "write_b", "review_gate"],
      {
        write_a: writeNode("write_a"),
        write_b: { ...writeNode("write_b"), inputs: [port("parentArtifactId")] },
        review_gate: gate("review_targets"),
      },
      [
        data("write_a", "artifact", "write_b", "parentArtifactId"),
        data("write_b", "artifact", "review_gate", "review_targets"),
      ],
    );
  }

  it("keeps the durable origin for a writer whose artifact only feeds another writer's input", async () => {
    expect(await originOf(writerFeedsWriter(), "write_a")).toBe("agent_generated");
  });

  it("still writes with the intermediate origin for the writer whose artifact the gate takes", async () => {
    expect(await originOf(writerFeedsWriter(), "write_b")).toBe("live_generator");
  });

  it("keeps the durable origin through a collector that never executes", async () => {
    const payload = flow(
      ["persist_draft", "review_gate"],
      { persist_draft: writeNode("persist_draft"), gather: collector("gather"), review_gate: gate("review_targets") },
      [
        data("persist_draft", "artifact", "gather", "items"),
        data("gather", "reviewTargets", "review_gate", "review_targets"),
      ],
    );
    expect(await originOf(payload)).toBe("agent_generated");
  });

  // Finding 4: writer -> BranchingNode; branch "default" reaches the marked
  // gate, branch "autonomous" reaches End directly.
  function branching(bothBranchesReview: boolean): Doc {
    const payload = flow(
      ["persist_draft", "route"],
      {
        persist_draft: writeNode("persist_draft"),
        route: { component_type: "BranchingNode", id: "route", name: "route", inputs: [port("mode")] },
        review_gate: gate("review_targets"),
      },
      [data("persist_draft", "artifact", "review_gate", "review_targets")],
    );
    // Replace route -> end with the two branches.
    payload.control_flow_connections = [
      control("start", "persist_draft"),
      control("persist_draft", "route"),
      { ...control("route", "review_gate"), from_branch: "default" },
      { ...control("route", bothBranchesReview ? "review_gate" : "end"), from_branch: "autonomous" },
      control("review_gate", "end"),
    ];
    return payload;
  }

  it("keeps the durable origin when one branch after the write skips the gate", async () => {
    expect(await originOf(branching(false))).toBe("agent_generated");
  });

  it("writes with the intermediate origin when every branch after the write passes the gate", async () => {
    expect(await originOf(branching(true))).toBe("live_generator");
  });
});

describe("cinatra#3035 — the image road's write facts come from one reading", () => {
  it("takes the produces refs and the review answer from the same registry result while the tag moves", async () => {
    // An unpinned run: the tag first resolves to a version whose flow marks no
    // gate, then moves to one that does. Each reading is one registry read, and
    // both answers of a reading come from that one result.
    getAgentPackageMock
      .mockResolvedValueOnce(withPayload(flow(["persist_draft"], { persist_draft: writeNode("persist_draft") }, [])))
      .mockResolvedValueOnce(withPayload(reviewedFlow()));
    const before = await loadRunImageWriteFacts({
      ...IMAGE_WRITE,
      templateId: "tpl-1",
      packageVersion: null,
      nodeId: "persist_draft",
    });
    expect(getAgentPackageMock).toHaveBeenCalledTimes(1);
    expect(before).toEqual({ producesRefs: [{ extension: EXT }], reviewed: false });

    const after = await loadRunImageWriteFacts({
      ...IMAGE_WRITE,
      templateId: "tpl-1",
      packageVersion: null,
      nodeId: "persist_draft",
    });
    expect(getAgentPackageMock).toHaveBeenCalledTimes(2);
    expect(after).toEqual({ producesRefs: [{ extension: EXT }], reviewed: true });
  });

  it("reads nothing reviewed for a template with no package", async () => {
    poolQueryMock.mockResolvedValue({ rows: [{ package_name: null }] });
    const facts = await loadRunImageWriteFacts({
      ...IMAGE_WRITE,
      templateId: "tpl-1",
      packageVersion: "1.2.3",
      nodeId: "persist_draft",
    });
    expect(facts).toEqual({ producesRefs: [], reviewed: false });
    expect(getAgentPackageMock).not.toHaveBeenCalled();
  });
});

describe("cinatra#3035 — the shipped blog pipeline's wiring (writes -> collector -> marked gate)", () => {
  // The shape of the blog pipeline's own flow: the draft and its picture are
  // written, a collector gathers their references into the draft gate's review
  // targets; the LinkedIn post is written after that gate and its own collector
  // feeds the LinkedIn gate.
  function pipelineFlow(): Doc {
    const linkedinGate = {
      ...gate("reviewTargets", [port("linkedinPost"), port("linkedinTitle"), port("reviewTargets")]),
      id: "linkedin_review_gate",
      name: "linkedin_review_gate",
    };
    return flow(
      [
        "write_draft",
        "file_image",
        "complete_relation",
        "draft_review_gate",
        "write_linkedin",
        "gather_linkedin_review",
        "linkedin_review_gate",
      ],
      {
        write_draft: writeNode("write_draft"),
        file_image: { ...writeNode("file_image"), inputs: [port("postArtifactId")] },
        complete_relation: {
          ...collector("complete_relation"),
          inputs: [port("draftArtifactId"), port("draftRevisionId"), port("imageArtifactId"), port("imageRevisionId")],
        },
        draft_review_gate: {
          ...gate("reviewTargets", [port("reviewTargets")]),
          id: "draft_review_gate",
          name: "draft_review_gate",
        },
        write_linkedin: writeNode("write_linkedin"),
        gather_linkedin_review: {
          ...collector("gather_linkedin_review"),
          inputs: [port("linkedinArtifactId"), port("linkedinRevisionId")],
        },
        linkedin_review_gate: linkedinGate,
      },
      [
        data("write_draft", "artifactId", "file_image", "postArtifactId"),
        data("write_draft", "artifactId", "complete_relation", "draftArtifactId"),
        data("write_draft", "representationRevisionId", "complete_relation", "draftRevisionId"),
        data("file_image", "artifactId", "complete_relation", "imageArtifactId"),
        data("file_image", "representationRevisionId", "complete_relation", "imageRevisionId"),
        data("complete_relation", "reviewTargets", "draft_review_gate", "reviewTargets"),
        data("write_linkedin", "artifactId", "gather_linkedin_review", "linkedinArtifactId"),
        data("write_linkedin", "representationRevisionId", "gather_linkedin_review", "linkedinRevisionId"),
        data("gather_linkedin_review", "reviewTargets", "linkedin_review_gate", "reviewTargets"),
      ],
    );
  }

  it("writes the draft with the intermediate origin", async () => {
    expect(await originOf(pipelineFlow(), "write_draft")).toBe("live_generator");
  });

  it("writes the LinkedIn post with the intermediate origin", async () => {
    expect(await originOf(pipelineFlow(), "write_linkedin")).toBe("live_generator");
  });

  it("reads the picture's write as reviewed on the image road", async () => {
    getAgentPackageMock.mockResolvedValue(withPayload(pipelineFlow()));
    const facts = await loadRunImageWriteFacts({
      ...IMAGE_WRITE,
      templateId: "tpl-1",
      packageVersion: "1.2.3",
      nodeId: "file_image",
    });
    expect(facts).toEqual({ producesRefs: [{ extension: EXT }], reviewed: true });
  });
});

// cinatra#5559: an agent an administrator uploaded is in no registry. The copy
// its install put in the store is the real one here (the real unpacking, hash
// and install anchor); only the rows the database holds are given.
describe("cinatra#5559 - an uploaded agent's write is decided by its installed copy", () => {
  const AGENT = "@quorvane/vellith-page-agent";
  const PAGE = "@quorvane/vellith-page-artifact";
  const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
  const INPUT = { ...BASE_INPUT, packageVersion: null, extension: PAGE, objectTypeId: `${PAGE}:page`, verifiedStepId: "persist_draft" };
  let root: string;
  let storeDir: string;
  let row: Record<string, unknown> & { source: Record<string, unknown> };
  let flowText: string;
  /** The digest of the flow the run was dispatched with; null: none recorded. */
  let dispatched: string | null;

  async function upload(payload: Doc, version = "1.0.0"): Promise<void> {
    flowText = JSON.stringify(payload);
    const manifest = {
      name: AGENT,
      version,
      cinatra: { kind: "agent", apiVersion: "cinatra.ai/v1", produces: [{ extension: PAGE, objectTypeId: `${PAGE}:page` }] },
    };
    const stored = await materializeSuppliedPackageToStore({
      packageName: AGENT,
      version,
      storeRoot: root,
      expectedKind: "agent",
      tarball: buildNpmLayoutTarball([
        ["package.json", Buffer.from(JSON.stringify(manifest))],
        ["cinatra/oas.json", Buffer.from(flowText)],
      ]),
    });
    storeDir = stored.storeDir;
    const digest = path.basename(storeDir);
    row = {
      id: "install-1", packageName: AGENT, kind: "agent", status: "active", isDefault: true, version: "0.0.0",
      organizationId: null, ownerLevel: "workspace", ownerId: "__platform__",
      source: {
        type: "local", path: "upload.tgz", contentDigest: "a".repeat(64),
        integrity: stored.integrity, contentHash: stored.contentHash, activeDigest: digest,
      },
    };
    installedRowsMock.mockImplementation(async () => [row]);
    installOpMock.mockResolvedValue({ phase: "finalized", digest });
  }

  async function refusal(input: Partial<typeof INPUT> = {}): Promise<string> {
    const outcome = await materializeToolArtifact({ ...INPUT, ...input });
    expect(outcome.ok).toBe(false);
    expect(createSemanticArtifactMock).not.toHaveBeenCalled();
    expect(getAgentPackageMock).not.toHaveBeenCalled();
    return outcome.ok ? "" : outcome.error;
  }

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "uploaded-agent-5559-"));
    vi.stubEnv("CINATRA_EXTENSION_DATA_ROOT", root);
    await upload(reviewedFlow());
    dispatched = sha256(flowText);
    poolQueryMock.mockImplementation(async (text: string) =>
      text.includes("agent_run_outward_action_policies")
        ? { rows: dispatched === null ? [] : [{ flow_sha256: dispatched }] }
        : { rows: [{ package_name: AGENT }] },
    );
    // What the registry answers for a package it never held.
    getAgentPackageMock.mockRejectedValue(Object.assign(new Error("404 Not Found"), { code: "E404" }));
    resolveBoundArtifactTargetMock.mockImplementation(async (i: { bindingObjectTypeId?: string }) => ({
      ok: true,
      target: { objectTypeId: i.bindingObjectTypeId, acceptedFileMimeTypes: ["text/markdown"] },
    }));
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  it("stores the file as the declared type, without asking the registry", async () => {
    expect(await materializeToolArtifact(INPUT)).toMatchObject({ ok: true, artifactId: "art-1" });
    expect(resolveBoundArtifactTargetMock).toHaveBeenCalledWith(
      expect.objectContaining({ extension: PAGE, producesObjectTypeId: `${PAGE}:page` }),
    );
    expect(getAgentPackageMock).not.toHaveBeenCalled();
  });

  it("counts a write as reviewed exactly when the same flow of a published agent does", async () => {
    const flows: Array<[Doc, string]> = [
      [reviewedFlow(), "live_generator"],
      [flow(["persist_draft"], { persist_draft: writeNode("persist_draft") }, []), "agent_generated"],
    ];
    for (const [payload, origin] of flows) {
      await upload(payload);
      dispatched = sha256(flowText);
      createSemanticArtifactMock.mockClear();
      expect(await materializeToolArtifact(INPUT)).toMatchObject({ ok: true });
      expect(createSemanticArtifactMock.mock.calls[0][0].originKind).toBe(origin);
      __resetRunPackageBindingsCacheForTests();
      installedRowsMock.mockResolvedValue([]);
      getAgentPackageMock.mockResolvedValueOnce(withPayload(payload));
      createSemanticArtifactMock.mockClear();
      expect(await originOf(payload)).toBe(origin);
    }
    // A request that names the reviewed step, signed by another, is not reviewed.
    await upload(reviewedFlow());
    dispatched = sha256(flowText);
    createSemanticArtifactMock.mockClear();
    expect(await materializeToolArtifact({ ...INPUT, verifiedStepId: "other_step" })).toMatchObject({ ok: true });
    expect(createSemanticArtifactMock.mock.calls[0][0].originKind).toBe("agent_generated");
  });

  it("refuses a type or an extension its own installed manifest does not declare", async () => {
    expect(await refusal({ objectTypeId: `${PAGE}:ledger` })).toContain(`object type "${PAGE}:ledger" is not declared`);
    expect(await refusal({ extension: EXT, objectTypeId: undefined })).toContain("is not declared in");
  });

  it("refuses a copy whose files were changed after the install, or that is gone", async () => {
    await writeFile(
      path.join(storeDir, "package.json"),
      JSON.stringify({ name: AGENT, version: "1.0.0", cinatra: { produces: [{ extension: EXT }] } }),
    );
    expect(await refusal({ extension: EXT, objectTypeId: undefined })).toContain("missing or was changed");
    await rm(storeDir, { recursive: true, force: true });
    expect(await refusal()).toContain("missing or was changed");
  });

  it("refuses when the package was installed again since the run started, or the run recorded no flow", async () => {
    await upload(flow(["persist_draft"], { persist_draft: writeNode("persist_draft") }, []), "1.1.0");
    expect(await refusal()).toContain("not the one this run was started with");
    dispatched = null;
    expect(await refusal()).toContain("not the one this run was started with");
  });

  it("refuses an install that is ambiguous, not finalized or of another version", async () => {
    const own = { organizationId: "org-a", ownerLevel: "team" };
    installedRowsMock.mockResolvedValue([{ ...row, ...own, ownerId: "t1" }, { ...row, ...own, ownerId: "t2" }]);
    expect(await refusal()).toContain("no single finalized install");
    installedRowsMock.mockResolvedValue([row]);
    expect(await refusal({ packageVersion: "9.9.9" as never })).toContain("not the version this run pins");
    installOpMock.mockResolvedValue({ phase: "materialized", digest: path.basename(storeDir) });
    expect(await refusal()).toContain("no single finalized install");
  });

  it("refuses a caller that names no run", async () => {
    expect(await authorizeToolMaterializeWrite({ ...INPUT, runId: undefined })).toMatchObject({ ok: false, error: expect.stringContaining("names no run") });
  });

  it("decides the image road from the installed copy, by the same rule", async () => {
    const write = { ...IMAGE_WRITE, extension: PAGE, templateId: "tpl-1", packageVersion: null, nodeId: "persist_draft" };
    const producesRefs = [{ extension: PAGE, objectTypeId: `${PAGE}:page` }];
    expect(await loadRunImageWriteFacts(write)).toEqual({ producesRefs, reviewed: true });
    expect(await loadRunImageWriteFacts({ ...write, nodeId: "other_step" })).toEqual({ producesRefs, reviewed: false });
    expect((await loadRunImageWriteFacts({ ...write, objectTypeId: `${PAGE}:ledger` })).refused).toContain("is not declared");
    dispatched = null;
    expect((await loadRunImageWriteFacts(write)).refused).toContain("not the one this run was started with");
    await rm(storeDir, { recursive: true, force: true });
    expect(await loadRunImageWriteFacts(write)).toMatchObject({
      producesRefs: [],
      reviewed: false,
      refused: expect.stringContaining("missing or was changed"),
    });
    expect(getAgentPackageMock).not.toHaveBeenCalled();
  });

  it("reads the files once for the members of a list, and still checks the run for each; the next call reads again", async () => {
    const members = [1, 2, 3].map((n) => ({ title: `Page ${n}`, content: `# ${n}` }));
    // The copy goes away once the first member is filed: only a second reading would notice.
    createSemanticArtifactMock.mockImplementation(async () => {
      await rm(storeDir, { recursive: true, force: true });
      return { artifactId: "art-1", representationRevisionId: "rep-1" };
    });
    expect(await materializeToolArtifactList({ ...INPUT, members })).toMatchObject({ ok: true, artifacts: [{}, {}, {}] });
    expect(await materializeToolArtifactList({ ...INPUT, members })).toMatchObject({
      ok: false,
      memberIndex: 0,
      error: expect.stringContaining("missing or was changed"),
    });
    // The run's own record is asked for every member.
    await upload(reviewedFlow());
    createSemanticArtifactMock.mockImplementation(async () => {
      dispatched = null;
      return { artifactId: "art-1", representationRevisionId: "rep-1" };
    });
    expect(await materializeToolArtifactList({ ...INPUT, members })).toMatchObject({
      ok: false,
      memberIndex: 1,
      error: expect.stringContaining("not the one this run was started with"),
    });
  });

  it("keeps the registry's answer for an organization with no uploaded copy of its own, whatever others uploaded under the name", async () => {
    const orgB = { ...row, organizationId: "org-b", ownerLevel: "organization", ownerId: "org-b" };
    const ownFromRegistry = {
      ...row, id: "install-a", organizationId: "org-a", ownerLevel: "organization", ownerId: "org-a",
      source: { type: "verdaccio", version: "1.0.0" },
    };
    const image = { ...IMAGE_WRITE, extension: PAGE, templateId: "tpl-1", packageVersion: null, nodeId: "persist_draft" };
    for (const rows of [
      [orgB], // org-a holds no install row: its agent runs from its own template
      [orgB, { ...ownFromRegistry, status: "archived" }],
      [orgB, ownFromRegistry],
      [{ ...row, kind: "connector" }], // the name of something that is no agent
    ]) {
      installedRowsMock.mockResolvedValue(rows);
      getAgentPackageMock.mockReset().mockResolvedValue({
        manifest: { name: AGENT, cinatra: { produces: [{ extension: PAGE, objectTypeId: `${PAGE}:page` }] } },
        payload: reviewedFlow(),
      });
      expect(await materializeToolArtifact(INPUT)).toMatchObject({ ok: true });
      expect(await loadRunImageWriteFacts(image)).toEqual({
        producesRefs: [{ extension: PAGE, objectTypeId: `${PAGE}:page` }],
        reviewed: true,
      });
      expect(getAgentPackageMock).toHaveBeenCalledTimes(2);
    }
    // The organization that uploaded it still reads its own copy only, and an
    // instance-wide upload is in force beside an organization's registry row.
    for (const [orgId, rows] of [["org-b", [orgB, ownFromRegistry]], ["org-a", [row, ownFromRegistry]]] as const) {
      installedRowsMock.mockResolvedValue([...rows]);
      getAgentPackageMock.mockClear();
      readAgentRunByIdMock.mockResolvedValueOnce({ projectId: null, oboCeiling: [{ tier: "organization", id: orgId }] });
      expect(await materializeToolArtifact({ ...INPUT, orgId })).toMatchObject({ ok: true });
      expect(getAgentPackageMock).not.toHaveBeenCalled();
    }
  });

  it("notices a reinstall in the middle of a list call", async () => {
    const members = [1, 2].map((n) => ({ title: `Page ${n}`, content: `# ${n}` }));
    // The same flow in another version: only the new copy's own files tell them apart.
    createSemanticArtifactMock.mockImplementation(async () => {
      await upload(reviewedFlow(), "1.1.0");
      return { artifactId: "art-1", representationRevisionId: "rep-1" };
    });
    expect(await materializeToolArtifactList({ ...INPUT, packageVersion: "1.0.0" as never, members })).toMatchObject({
      ok: false,
      memberIndex: 1,
      error: expect.stringContaining("not the version this run pins"),
    });
  });

  it("reads a registry install as before", async () => {
    installedRowsMock.mockResolvedValue([{ ...row, source: { type: "verdaccio", version: "1.2.3" } }]);
    poolQueryMock.mockResolvedValue({ rows: [{ package_name: "@test/agent" }] });
    getAgentPackageMock.mockResolvedValue(withPayload(reviewedFlow()));
    expect(await materializeToolArtifact(BASE_INPUT)).toMatchObject({ ok: true });
    expect(getAgentPackageMock).toHaveBeenCalledTimes(1);
  });
});

// cinatra#6285: a JSON document form (`application/<x>+json`) the resolved type
// declares is written as JSON text; the closed set stays as it is otherwise.
describe("authorizeToolMaterializeWrite — a declared application/<x>+json type (cinatra#6285)", () => {
  const JSON_MIME = "application/vnd.fixture.template+json";
  const WRITE = {
    orgId: "org-a",
    templateId: "tpl-1",
    packageVersion: "1.2.3",
    extension: EXT,
    mime: JSON_MIME,
    content: JSON.stringify({ tasks: [{ id: "t1" }] }),
  };

  it("admits JSON content of a +json type the target declares", async () => {
    listArtifactsMock.mockReturnValue([artifactDef([JSON_MIME])]);
    expect(await authorizeToolMaterializeWrite(WRITE)).toMatchObject({ ok: true });
  });

  it("refuses content of that type that does not parse as JSON", async () => {
    listArtifactsMock.mockReturnValue([artifactDef([JSON_MIME])]);
    const out = await authorizeToolMaterializeWrite({ ...WRITE, content: "tasks: t1" });
    expect(out).toMatchObject({ ok: false, error: expect.stringContaining("is not JSON") });
  });

  it("refuses a +json type the target does not declare", async () => {
    listArtifactsMock.mockReturnValue([artifactDef(["text/markdown"])]);
    const out = await authorizeToolMaterializeWrite(WRITE);
    expect(out).toMatchObject({ ok: false, error: expect.stringContaining("does not declare it") });
  });

  it("refuses a +xml type and a +json type with parameters, even when declared", async () => {
    const XML_MIME = "application/vnd.fixture.template+xml";
    listArtifactsMock.mockReturnValue([artifactDef([XML_MIME, `${JSON_MIME}; charset=utf-8`])]);
    expect(await authorizeToolMaterializeWrite({ ...WRITE, mime: XML_MIME, content: "<a/>" })).toMatchObject({
      ok: false,
      error: expect.stringContaining("not text-authorable"),
    });
    expect(
      await authorizeToolMaterializeWrite({ ...WRITE, mime: `${JSON_MIME}; charset=utf-8` }),
    ).toMatchObject({ ok: false, error: expect.stringContaining("not text-authorable") });
  });
});

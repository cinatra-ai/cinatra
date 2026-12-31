import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// ---------------------------------------------------------------------------
// cinatra#5630 — THE WHOLE END of a run of an uploaded, never-published made-up
// agent (scope `example-org`) that binds an end output to a made-up artifact
// type. The run pins no package version (a run started from the agent's Run
// link), and the registry holds nothing for the package.
//
// The run's bound record is made by the REAL dispatch compile
// (`compileMountedPauseSteps`) of the mounted source with the manifest mounted
// beside it, as the first dispatch binds it. The end then drives the REAL
// terminal path: `handleWayflowTaskState` with the REAL materializer, the REAL
// default-road runner and the REAL write core (`writeClaimedArtifact`). Stood
// in: the store, the database pool, the run folder, the registry, the artifact
// creator and the materialization ledger (the harness of
// uploaded-run-end-stable-targets-5629.test.ts).
// ---------------------------------------------------------------------------

const h = vi.hoisted(() => ({
  pauseSteps: undefined as Record<string, unknown> | undefined,
  registry: "no-identity" as "no-identity" | "answers" | "not-found" | "transient",
  ledger: new Map<string, { id: string; phase: string; path: string; artifactId?: string; revId?: string }>(),
  ledgerById: new Map<string, string>(),
  created: [] as Array<{ objectType: string; producerAssertionExtension: string; title: string }>,
}));

const {
  publishAgUiEventSpy,
  poolQueryMock,
  loadVerdaccioConfigForReadsSpy,
  getAgentPackageSpy,
  getPublishedExtensionSummarySpy,
} = vi.hoisted(() => ({
  publishAgUiEventSpy: vi.fn(async () => undefined),
  poolQueryMock: vi.fn(),
  loadVerdaccioConfigForReadsSpy: vi.fn(),
  getAgentPackageSpy: vi.fn(),
  getPublishedExtensionSummarySpy: vi.fn(),
}));

const AGENT = "@example-org/made-up-agent";
const DECLARED = "@example-org/made-up-artifact";
const BASE = "@example-org/structured-base";

vi.mock("@cinatra-ai/agent-ui-protocol/server", async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    publishAgUiEvent: publishAgUiEventSpy,
    enrichSchemaWithResolvedData: vi.fn(async (schema: unknown) => ({ ...(schema as object) })),
    DualAdapterDispatch: class MockDualAdapterDispatch {
      onInterrupt = vi.fn();
      onText = vi.fn();
      onTextChunk = vi.fn();
      onToolCall = vi.fn();
      onState = vi.fn();
      onError = vi.fn();
      onFinish = vi.fn();
      onResume = vi.fn();
    },
  };
});

// The pool: the template row (an uploaded package, a version the run does not
// pin) and the run's binding row.
vi.mock("@/lib/db/pooled", async () => ({
  ...(await vi.importActual<typeof import("@/lib/db/pooled")>("@/lib/db/pooled")),
  getPooledDb: () => ({
    query: poolQueryMock,
    connect: async () => ({ query: poolQueryMock, release: () => {} }),
  }),
}));
vi.mock("@/lib/postgres-config", () => ({
  getPostgresConnectionString: () => "postgres://test",
  postgresSchema: "public",
}));
vi.mock("@/lib/postgres-schema-init", () => ({ ensurePostgresSchema: vi.fn() }));

// THE REGISTRY, in four states.
vi.mock("@/lib/verdaccio-config", () => ({
  loadVerdaccioConfigForReads: loadVerdaccioConfigForReadsSpy,
}));
vi.mock("@cinatra-ai/registries", async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  getAgentPackage: getAgentPackageSpy,
  getPublishedExtensionSummary: getPublishedExtensionSummarySpy,
}));

// Write targets: the agent's declared kind and the form's base are DIFFERENT
// extensions, both accepting the form, so the chosen target is visible.
vi.mock("@/lib/register-all-object-types", () => ({ registerAllObjectTypes: vi.fn() }));
vi.mock("@cinatra-ai/objects/registry", () => ({
  objectTypeRegistry: { listArtifacts: vi.fn(() => []), getRegisteringPackage: vi.fn(() => BASE) },
}));
vi.mock("@/lib/artifacts/upload-artifact-type-map", () => ({
  resolveUploadArtifactType: vi.fn(() => ({ ok: true, objectTypeId: `${BASE}:artifact` })),
}));
vi.mock("@/lib/artifacts/resolve-bound-artifact-type", () => ({
  resolveBoundArtifactTarget: vi.fn(async ({ extension }: { extension: string }) => ({
    ok: true,
    target: {
      objectTypeId: `${extension}:artifact`,
      acceptedFileMimeTypes: ["application/json", "text/markdown", "text/plain"],
    },
  })),
}));
vi.mock("@/lib/artifacts/artifact-creation", () => ({
  createSemanticArtifact: vi.fn(
    async (input: {
      objectType: string;
      producerAssertionExtension: string;
      title: string;
      additionalTx2Queries?: (ids: { artifactId: string; representationRevisionId: string }) => unknown[];
    }) => {
      const n = h.created.length + 1;
      const ids = { artifactId: `art-${n}`, representationRevisionId: `rev-${n}` };
      input.additionalTx2Queries?.(ids);
      h.created.push({
        objectType: input.objectType,
        producerAssertionExtension: input.producerAssertionExtension,
        title: input.title,
      });
      return ids;
    },
  ),
}));
// The ledger, in memory, with the real unique key and the real phases.
vi.mock("@/lib/artifacts/materialization-ledger", async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    claimMaterialization: vi.fn(
      async (input: { runId: string; outputId: string; extension: string; contentHash: string; path: string }) => {
        const key = [input.runId, input.outputId, input.extension, input.contentHash].join("|");
        const row = h.ledger.get(key);
        if (row) {
          if (row.phase === "finalized") {
            return { kind: "finalized", artifactId: row.artifactId, representationRevisionId: row.revId, path: row.path };
          }
          return { kind: "claimed", ledgerId: row.id, path: row.path };
        }
        const id = `led-${h.ledger.size + 1}`;
        h.ledger.set(key, { id, phase: "claimed", path: input.path });
        h.ledgerById.set(id, key);
        return { kind: "claimed", ledgerId: id };
      },
    ),
    buildFinalizeMaterializationQuery: vi.fn(
      (input: { ledgerId: string; artifactId: string; representationRevisionId: string }) => {
        const row = h.ledger.get(h.ledgerById.get(input.ledgerId) ?? "");
        if (row) Object.assign(row, { phase: "finalized", artifactId: input.artifactId, revId: input.representationRevisionId });
        return { text: "UPDATE finalize", values: [] };
      },
    ),
    readFinalizedMaterialization: vi.fn(async () => null),
    restampReusedRevision: vi.fn(async () => undefined),
  };
});
vi.mock("@/lib/artifacts/artifact-extension-access", () => ({
  isArtifactExtensionWriteAllowed: vi.fn(async () => true),
}));
vi.mock("@/lib/artifacts/matcher-enqueue", () => ({ enqueueArtifactMatchRun: vi.fn(async () => undefined) }));
vi.mock("@/lib/artifacts/artifact-authoring", () => ({
  MAX_AUTHORED_CONTENT_BYTES: 10 * 1024 * 1024,
  TEXT_AUTHORING_COMPATIBLE_MIMES: new Set(["text/markdown", "text/plain", "application/json"]),
}));

// The run folder holds no emitted file.
vi.mock("@/lib/artifacts/run-folder", async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  listRunOutputFiles: vi.fn(async () => []),
  readRunOutputFile: vi.fn(async () => null),
  markRunFolderPickedUp: vi.fn(async () => undefined),
}));
vi.mock("@/lib/artifacts/run-folder-retention", () => ({
  sweepRunFolders: vi.fn(async () => ({ deleted: 0 })),
}));
vi.mock("@/lib/artifacts/run-artifact-titles", () => ({
  readAgentTemplateName: vi.fn(async () => "Made-up Agent"),
}));

const storeMock = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readAgentTemplateById: vi.fn(async () => null),
  readAgentTemplates: vi.fn(async () => []),
  readAgentTemplateVersionBySemver: vi.fn(async () => null),
  readAgentTemplateVersionById: vi.fn(async () => null),
  transitionRunStatus: vi.fn(async () => undefined),
  RunTransitionError: class RunTransitionError extends Error {
    code: string;
    constructor(args: { code: string }) {
      super(args.code);
      this.code = args.code;
    }
  },
  findSavedConnectionForAgentUrl: vi.fn(async () => null),
  updateAgentRunA2ATaskId: vi.fn(async () => undefined),
  updateAgentRunA2AContextId: vi.fn(async () => undefined),
}));
// Nothing holds this run for a produced review (the inert stand-in every
// terminal-tail unit suite in this package uses).
vi.mock("../run-produced-review-hold", () => ({
  holdRunForProducedReview: vi.fn(async () => ({ held: false, reason: "no-produced-output" })),
  releaseHeldRun: vi.fn(async () => ({ released: false, reason: "not-parked" })),
  readGateRunOwner: vi.fn(async () => null),
  listReleasableHeldRuns: vi.fn(async () => []),
}));
vi.mock("../store", () => storeMock);
vi.mock("../trigger-gate", () => ({ isTriggerReleased: vi.fn(async () => true) }));
vi.mock("../skill-autosave", () => ({
  runSkillAutosaveOnRunCompletion: vi.fn(async () => undefined),
}));
vi.mock("../wayflow-url", () => ({
  WAYFLOW_UNDICI_TIMEOUT_MS: 60_000,
  resolveWayflowUrl: vi.fn(() => "http://wayflow.test"),
  AGENT_RUN_TIMEOUT_MAX_SECONDS: 86_400,
}));
vi.mock("@cinatra-ai/a2a", async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    rememberLatestWayflowGateTask: vi.fn(async () => undefined),
    rememberWayflowGateTask: vi.fn(async () => undefined),
    getOrAddWayflowRendererGateIndex: vi.fn(async () => 0),
  };
});
vi.mock("@/lib/background-jobs", () => ({ enqueueBackgroundJob: vi.fn(async () => undefined) }));
// The host agents store pulls the agent-source tree; nothing on this path reads it.
vi.mock("@/lib/agents-store", () => ({}));

import * as execution from "../execution";
import type { AgentRunRecord } from "../store";
import { runDefaultRoadPickup } from "@/lib/artifacts/default-road-pickup-run";

const { handleWayflowTaskState, registerDefaultRoadPickupRunner, CINATRA_ENDNODE_OUTPUTS_SENTINEL } = execution;
type DispatchCompile = (
  source: string,
  packageName: string,
  manifest?: string,
) => Promise<{ approvalPolicy: unknown; hasArtifactBindings: boolean; artifactBindings?: string } | undefined>;

const TEST_AUTHORITY = { orgId: "org-up", can: () => true };

// THE MADE-UP AGENT as uploaded: its mounted source binds the end output
// `draft` to the made-up artifact type, titled from `title`; its manifest
// declares that type in `produces`.
const MOUNTED_SOURCE = JSON.stringify({
  agentspec_version: "26.1.0", component_type: "Flow", id: "made-up-flow", name: "Made-up Flow",
  metadata: { cinatra: { type: "flow" } }, inputs: [],
  outputs: [
    { title: "draft", type: "string", cinatra: { artifact: { extension: DECLARED, contentFrom: "draft", declaredMime: "text/markdown", titleFrom: "title" } } },
    { title: "title", type: "string" },
  ],
  start_node: { $component_ref: "startNode" },
  nodes: [{ $component_ref: "startNode" }, { $component_ref: "endNode" }],
  control_flow_connections: [
    { component_type: "ControlFlowEdge", name: "e1", from_node: { $component_ref: "startNode" }, to_node: { $component_ref: "endNode" } },
  ],
  $referenced_components: {
    startNode: { component_type: "StartNode", id: "startNode", name: "Setup", inputs: [], metadata: { cinatra: { required: [], hidden: [] } } },
    endNode: {
      component_type: "EndNode", id: "endNode", name: "End",
      outputs: [
        { title: "draft", type: "string", cinatra: { artifact: { extension: DECLARED, contentFrom: "draft", declaredMime: "text/markdown", titleFrom: "title" } } },
        { title: "title", type: "string" },
      ],
    },
  },
});
const MANIFEST = (produces: unknown[], name = AGENT) =>
  JSON.stringify({ name, version: "0.1.0", cinatra: { produces } });

const END_OUTPUTS = { draft: "# Made-up report\n\nThe made-up agent wrote this.", title: "Made-up report" };

function makeRun(): AgentRunRecord {
  return {
    id: "run-up-1",
    templateId: "tmpl-up-1",
    versionId: null,
    runBy: "user-a",
    status: "running",
    inputParams: {},
    stepResults: null,
    startedAt: null,
    completedAt: null,
    error: null,
    title: null,
    createdAt: new Date("2026-01-01"),
    sourceType: "agent_builder",
    sourceId: null,
    // THE RUN LINK pins no package version.
    packageVersion: null,
    a2aTaskId: "task-up-1",
    a2aContextId: "ctx-up-1",
    parentRunId: null,
    agUiEnabled: null,
    lgThreadId: null,
    traceId: null,
    timeoutSeconds: null,
    streamedText: null,
    authPolicy: null,
    orgId: "org-up",
    projectId: null,
    idempotencyKey: null,
    oboCeiling: null,
    dependentInstallId: null,
  } as unknown as AgentRunRecord;
}

function completedTask() {
  return {
    id: "task-up-1",
    contextId: "ctx-up-1",
    status: { state: "completed", message: { parts: [] } },
    metadata: {},
    history: [
      { role: "agent", parts: [{ kind: "text", text: "done" }] },
      { role: "agent", parts: [{ kind: "data", data: { [CINATRA_ENDNODE_OUTPUTS_SENTINEL]: END_OUTPUTS } }] },
    ],
  };
}

/** The record the first dispatch binds, from the real dispatch compile. */
async function bindAtDispatch(manifest: string | undefined): Promise<void> {
  const compile = (execution as unknown as Record<string, unknown>).compileMountedPauseSteps as DispatchCompile | undefined;
  expect(typeof compile).toBe("function");
  const steps = await compile!(MOUNTED_SOURCE, AGENT, manifest);
  expect(steps).toBeDefined();
  h.pauseSteps = {
    version: 1,
    approvalPolicy: steps!.approvalPolicy ?? null,
    hasArtifactBindings: steps!.hasArtifactBindings,
    ...(steps!.artifactBindings === undefined ? {} : { artifactBindings: steps!.artifactBindings }),
  };
}

async function driveEnd(): Promise<{ to: string; meta: Record<string, unknown> | undefined; step: Record<string, unknown> }> {
  await handleWayflowTaskState({
    authority: TEST_AUTHORITY,
    runId: "run-up-1",
    run: makeRun(),
    fromStatus: "running",
    task: completedTask(),
  });
  const calls = storeMock.transitionRunStatus.mock.calls;
  const [, , to, meta] = calls[calls.length - 1] as unknown as [string, string, string, Record<string, unknown> | undefined];
  const step = ((meta?.stepResults ?? []) as Array<Record<string, unknown>>)[0] ?? {};
  return { to, meta, step };
}

function notFound(): Error {
  return Object.assign(new Error("404 Not Found - " + AGENT), { code: "E404", statusCode: 404 });
}

beforeEach(async () => {
  vi.clearAllMocks();
  (await import("@/lib/artifacts/run-artifact-materializer")).__resetRunPackageBindingsCacheForTests();
  h.pauseSteps = undefined;
  h.registry = "no-identity";
  h.ledger.clear();
  h.ledgerById.clear();
  h.created.length = 0;
  poolQueryMock.mockImplementation(async (sql: string) => {
    if (sql.includes("agent_run_outward_action_policies")) {
      return { rows: h.pauseSteps ? [{ policy: { version: 1, contextId: "ctx-up-1", pauseSteps: h.pauseSteps } }] : [] };
    }
    if (sql.includes("package_name")) {
      return { rows: [{ package_name: AGENT, package_version: "0.1.0", has_artifact_bindings: true, artifact_bindings: null }] };
    }
    // The scope stored with the run: its results are filed only inside it (cinatra#7632).
    if (sql.includes("obo_ceiling")) {
      return { rows: [{ project_id: null, obo_ceiling: JSON.stringify([{ tier: "organization", id: "org-up" }]) }] };
    }
    return { rows: [] };
  });
  loadVerdaccioConfigForReadsSpy.mockImplementation(async () => {
    if (h.registry === "no-identity") {
      throw Object.assign(
        new Error("Instance namespace is not configured. Run /setup/name to provision a registry identity."),
        { code: "INSTANCE_NAMESPACE_NOT_CONFIGURED" },
      );
    }
    return { registryUrl: "http://registry.test", token: "t" };
  });
  getAgentPackageSpy.mockImplementation(async () => {
    throw notFound();
  });
  getPublishedExtensionSummarySpy.mockImplementation(async () => {
    throw notFound();
  });
  registerDefaultRoadPickupRunner({
    pickup: runDefaultRoadPickup as unknown as Parameters<typeof registerDefaultRoadPickupRunner>[0]["pickup"],
  });
});

afterEach(() => {
  globalThis.__cinatraDefaultRoadPickupRunner = undefined;
});

describe("cinatra#5630 — an uploaded, never-published made-up agent that binds an artifact output, run to its end", () => {
  it("the end resolves the bound output from the declaration the run's own dispatch bound, never from the registry", async () => {
    const { serializeArtifactBindingDeclaration } = await import("../artifact-binding");
    const binding = { extension: DECLARED, contentFrom: "draft", declaredMime: "text/markdown", titleFrom: "title" };
    h.pauseSteps = {
      version: 1,
      approvalPolicy: { steps: [] },
      hasArtifactBindings: true,
      artifactBindings: serializeArtifactBindingDeclaration({
        bindings: [{ nodeId: "endNode", outputId: "draft", binding } as never],
        producesRefs: [{ extension: DECLARED }],
      }),
    };
    const { to, meta } = await driveEnd();
    expect(meta?.error ?? null).toBeNull();
    expect(to).toBe("completed");
    expect(h.created).toContainEqual({ objectType: `${DECLARED}:artifact`, producerAssertionExtension: DECLARED, title: "Made-up report" });
    expect(loadVerdaccioConfigForReadsSpy).not.toHaveBeenCalled();
  });

  it("no registry identity: the run ends completed and its bound output is stored as the declared made-up type", async () => {
    await bindAtDispatch(MANIFEST([{ extension: DECLARED }]));
    const { to, meta, step } = await driveEnd();
    expect(meta?.error ?? null).toBeNull();
    expect(to).toBe("completed");
    expect(step.artifact_materializations).toEqual([
      expect.objectContaining({ ok: true, outputId: "draft", extension: DECLARED }),
    ]);
    expect(h.created).toContainEqual({
      objectType: `${DECLARED}:artifact`,
      producerAssertionExtension: DECLARED,
      title: "Made-up report",
    });
    // The registry, which never held the package, is not asked for it.
    expect(getAgentPackageSpy).not.toHaveBeenCalled();
  });

  it("the registry confirms it does not hold the package: the same, the declaration is the run's own", async () => {
    h.registry = "not-found";
    await bindAtDispatch(MANIFEST([{ extension: DECLARED }]));
    const { to, step } = await driveEnd();
    expect(to).toBe("completed");
    expect(step.artifact_materializations).toEqual([
      expect.objectContaining({ ok: true, outputId: "draft", extension: DECLARED }),
    ]);
    expect(getAgentPackageSpy).not.toHaveBeenCalled();
  });

  it("a manifest whose produces does not declare the bound type binds no declaration: the end reads the registry and fails as before", async () => {
    await bindAtDispatch(MANIFEST([{ extension: "@example-org/other-artifact" }]));
    expect(h.pauseSteps).not.toHaveProperty("artifactBindings");
    const { to, meta } = await driveEnd();
    expect(to).toBe("failed");
    expect(String(meta?.error)).toContain("binding-resolution");
    expect(h.created).toEqual([]);
  });

  it("a manifest that names another package binds no declaration", async () => {
    await bindAtDispatch(MANIFEST([{ extension: DECLARED }], "@example-org/another-agent"));
    expect(h.pauseSteps).not.toHaveProperty("artifactBindings");
    expect(h.pauseSteps).toMatchObject({ hasArtifactBindings: true });
  });

  it("no manifest sent (an older loader): no declaration is bound and the end fails as before", async () => {
    await bindAtDispatch(undefined);
    expect(h.pauseSteps).not.toHaveProperty("artifactBindings");
    const { to } = await driveEnd();
    expect(to).toBe("failed");
    expect(h.created).toEqual([]);
  });
});

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// ---------------------------------------------------------------------------
// cinatra#5629 — THE WHOLE END of a run that pins no package version (a run
// started from the agent's Run link) and whose own dispatch stored that the
// source it executed binds no output to an artifact.
//
// Drives the REAL terminal path: `handleWayflowTaskState` with the REAL
// materializer (`materializeRunArtifacts`) and the REAL default-road runner
// (`runDefaultRoadPickup`) registered into its boot slot. Only the store, the
// database, the run folder and the registry are stood in. The registry is the
// state of an uploaded, never-published package on an instance without a
// registry identity: every read of it throws.
// ---------------------------------------------------------------------------

const h = vi.hoisted(() => ({
  pauseSteps: undefined as Record<string, unknown> | undefined,
  produces: [] as Array<{ extension: string }>,
  registryThrows: true,
}));

const {
  publishAgUiEventSpy,
  poolQueryMock,
  loadVerdaccioConfigForReadsSpy,
  getAgentPackageSpy,
  getPublishedExtensionSummarySpy,
  pickUpDefaultRoadOutputsSpy,
} = vi.hoisted(() => ({
  publishAgUiEventSpy: vi.fn(async () => undefined),
  poolQueryMock: vi.fn(),
  loadVerdaccioConfigForReadsSpy: vi.fn(),
  getAgentPackageSpy: vi.fn(),
  getPublishedExtensionSummarySpy: vi.fn(),
  pickUpDefaultRoadOutputsSpy: vi.fn(),
}));

const NAMESPACE_ERROR =
  "Instance namespace is not configured. Run /setup/name to provision a registry identity.";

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

// The database the materializer reads through its pool: the template row (an
// uploaded package, no persisted declaration, version unknown to the run) and
// the run's binding row (agent_run_outward_action_policies).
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

// THE REGISTRY: every entry point the run end can reach is a spy.
vi.mock("@/lib/verdaccio-config", () => ({
  loadVerdaccioConfigForReads: loadVerdaccioConfigForReadsSpy,
}));
vi.mock("@cinatra-ai/registries", async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  getAgentPackage: getAgentPackageSpy,
  getPublishedExtensionSummary: getPublishedExtensionSummarySpy,
}));

// The artifact write stack (nothing in these runs reaches a write: every end
// output is below the document floor), stood in as the materializer suite does.
vi.mock("@/lib/register-all-object-types", () => ({ registerAllObjectTypes: vi.fn() }));
vi.mock("@cinatra-ai/objects/registry", () => ({
  objectTypeRegistry: { listArtifacts: vi.fn(() => []), getRegisteringPackage: vi.fn(() => null) },
}));
vi.mock("@/lib/artifacts/upload-artifact-type-map", () => ({
  resolveUploadArtifactType: vi.fn(() => ({ ok: false })),
}));
vi.mock("@/lib/artifacts/resolve-bound-artifact-type", () => ({
  resolveBoundArtifactTarget: vi.fn(async () => ({ ok: false, error: "not installed" })),
}));
vi.mock("@/lib/artifacts/artifact-creation", () => ({ createSemanticArtifact: vi.fn() }));
vi.mock("@/lib/artifacts/artifact-extension-access", () => ({
  isArtifactExtensionWriteAllowed: vi.fn(async () => true),
}));
vi.mock("@/lib/artifacts/matcher-enqueue", () => ({ enqueueArtifactMatchRun: vi.fn(async () => undefined) }));
vi.mock("@/lib/artifacts/artifact-authoring", () => ({
  MAX_AUTHORED_CONTENT_BYTES: 10 * 1024 * 1024,
  TEXT_AUTHORING_COMPATIBLE_MIMES: new Set(["text/markdown", "text/plain"]),
}));

// The run folder: empty, and the retention sweep inert.
vi.mock("@/lib/artifacts/run-folder", async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  listRunOutputFiles: vi.fn(async () => []),
  markRunFolderPickedUp: vi.fn(async () => undefined),
  readRunOutputFile: vi.fn(async () => null),
}));
vi.mock("@/lib/artifacts/run-folder-retention", () => ({
  sweepRunFolders: vi.fn(async () => ({ deleted: 0 })),
}));
vi.mock("@/lib/artifacts/run-artifact-titles", () => ({
  readAgentTemplateName: vi.fn(async () => "Tarnwick Agent"),
}));
// The pure pickup, wrapped so the test can read the declaration it was handed;
// its own behaviour is the real one.
vi.mock("@/lib/artifacts/default-road-pickup", async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  pickUpDefaultRoadOutputsSpy.mockImplementation(
    actual.pickUpDefaultRoadOutputs as (...args: unknown[]) => unknown,
  );
  return { ...actual, pickUpDefaultRoadOutputs: pickUpDefaultRoadOutputsSpy };
});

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
// Nothing holds this run for a produced review (the same inert stand-in every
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

import {
  handleWayflowTaskState,
  registerDefaultRoadPickupRunner,
  CINATRA_ENDNODE_OUTPUTS_SENTINEL,
} from "../execution";
import type { AgentRunRecord } from "../store";
import { runDefaultRoadPickup } from "@/lib/artifacts/default-road-pickup-run";

const TEST_AUTHORITY = { orgId: "org-up", can: () => true };
const END_OUTPUTS = { startAnswer: "a short start answer", gateAnswer: "a short verdict" };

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

function lastTransition() {
  const calls = storeMock.transitionRunStatus.mock.calls;
  return calls[calls.length - 1] as unknown as [string, string, string, Record<string, unknown> | undefined];
}

function registryCalls(): number {
  return loadVerdaccioConfigForReadsSpy.mock.calls.length + getAgentPackageSpy.mock.calls.length;
}

beforeEach(async () => {
  vi.clearAllMocks();
  (await import("@/lib/artifacts/run-artifact-materializer")).__resetRunPackageBindingsCacheForTests();
  h.pauseSteps = undefined;
  h.produces = [];
  h.registryThrows = true;
  poolQueryMock.mockImplementation(async (sql: string) => {
    if (sql.includes("agent_run_outward_action_policies")) {
      return { rows: h.pauseSteps ? [{ policy: { version: 1, contextId: "ctx-up-1", pauseSteps: h.pauseSteps } }] : [] };
    }
    if (sql.includes("package_name")) {
      return { rows: [{ package_name: "@tarnwick/agent", package_version: "1.0.0", has_artifact_bindings: false, artifact_bindings: null }] };
    }
    return { rows: [] };
  });
  loadVerdaccioConfigForReadsSpy.mockImplementation(async () => {
    if (h.registryThrows) throw new Error(NAMESPACE_ERROR);
    return { registryUrl: "http://registry.test", token: "t" };
  });
  getAgentPackageSpy.mockImplementation(async () => ({
    manifest: { name: "@tarnwick/agent", cinatra: { produces: h.produces } },
    payload: { component_type: "Flow", $referenced_components: {} },
  }));
  registerDefaultRoadPickupRunner({
    pickup: runDefaultRoadPickup as unknown as Parameters<typeof registerDefaultRoadPickupRunner>[0]["pickup"],
  });
});

afterEach(() => {
  globalThis.__cinatraDefaultRoadPickupRunner = undefined;
});

const STORED_NONE = { version: 1, approvalPolicy: { steps: [] }, hasArtifactBindings: false };
const STORED_SOME = { version: 1, approvalPolicy: { steps: [] }, hasArtifactBindings: true };
const STORED_UNSAID = { version: 1, approvalPolicy: { steps: [] } };

describe("cinatra#5629 — the whole end of an unpinned run whose stored dispatch fact says it binds nothing", () => {
  it("the run ends completed, no road records a failure, and the default road looks at its end outputs", async () => {
    h.pauseSteps = STORED_NONE;
    await handleWayflowTaskState({
      authority: TEST_AUTHORITY,
      runId: "run-up-1",
      run: makeRun(),
      fromStatus: "running",
      task: completedTask(),
    });
    const [, , to, meta] = lastTransition();
    expect(to).toBe("completed");
    expect(meta?.error ?? null).toBeNull();
    const step = ((meta?.stepResults ?? []) as Array<Record<string, unknown>>)[0] ?? {};
    // The binding road owes nothing and records nothing.
    expect(step).not.toHaveProperty("artifact_materializations");
    // The default road RAN: it looked at both end outputs (each below the
    // document floor, so each takes no road) and recorded no error.
    const pickups = (step.default_road_pickups ?? []) as Array<Record<string, unknown>>;
    expect(pickups.filter((p) => typeof p.error === "string")).toEqual([]);
    expect(pickups.map((p) => [p.outputId, p.skipped]).sort()).toEqual([
      ["gateAnswer", "below_floor"],
      ["startAnswer", "below_floor"],
    ]);
    // One registry contact across the whole end: the default road's read of the
    // package's declared kind, whose failure reached no outcome above. The
    // binding road never asks.
    expect(loadVerdaccioConfigForReadsSpy).toHaveBeenCalledTimes(1);
    expect(getAgentPackageSpy).not.toHaveBeenCalled();
    expect(getPublishedExtensionSummarySpy).not.toHaveBeenCalled();
  });

});

describe("cinatra#5629 — the default road alone, for the same run", () => {
  const input = () => ({
    runId: "run-up-1",
    orgId: "org-up",
    templateId: "tmpl-up-1",
    packageVersion: null,
    createdBy: "user-a",
    endNodeOutputs: END_OUTPUTS as Record<string, unknown>,
    boundOutputIds: [] as string[],
  });

  it("stored fact false, registry throws: the road runs with the declaration of a package that declares nothing", async () => {
    h.pauseSteps = STORED_NONE;
    const outcomes = await runDefaultRoadPickup(input());
    expect(outcomes.filter((o) => typeof (o as { error?: unknown }).error === "string")).toEqual([]);
    expect(pickUpDefaultRoadOutputsSpy).toHaveBeenCalledTimes(1);
    const handed = pickUpDefaultRoadOutputsSpy.mock.calls[0]![0] as { declaredKindExtension: unknown; fileBindings: unknown };
    expect(handed.declaredKindExtension).toBeNull();
    expect(handed.fileBindings).toEqual([]);
  });

  it("stored fact false, registry answers: the package's one declared kind is still the road's first preference", async () => {
    h.pauseSteps = STORED_NONE;
    h.registryThrows = false;
    h.produces = [{ extension: "@example/report-artifact" }];
    await runDefaultRoadPickup(input());
    const handed = pickUpDefaultRoadOutputsSpy.mock.calls[0]![0] as { declaredKindExtension: unknown };
    expect(handed.declaredKindExtension).toBe("@example/report-artifact");
  });

  it("stored fact true: the registry IS read for the bindings, and its failure stops the road as before", async () => {
    h.pauseSteps = STORED_SOME;
    const outcomes = await runDefaultRoadPickup(input());
    expect(registryCalls()).toBeGreaterThan(0);
    expect(pickUpDefaultRoadOutputsSpy).not.toHaveBeenCalled();
    expect(outcomes).toEqual([expect.objectContaining({ ok: false, outputId: "(default-road)" })]);
  });

  it("no stored fact: the registry IS read for the bindings, and its failure stops the road as before", async () => {
    h.pauseSteps = STORED_UNSAID;
    const outcomes = await runDefaultRoadPickup(input());
    expect(registryCalls()).toBeGreaterThan(0);
    expect(pickUpDefaultRoadOutputsSpy).not.toHaveBeenCalled();
    expect(outcomes).toEqual([expect.objectContaining({ ok: false, outputId: "(default-road)" })]);
  });
});

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// ---------------------------------------------------------------------------
// cinatra#5629 — THE WHOLE END of a run that pins no package version (a run
// started from the agent's Run link) and whose own dispatch stored that the
// source it executed binds no output to an artifact.
//
// Drives the REAL terminal path: `handleWayflowTaskState` with the REAL
// materializer and the REAL default-road runner registered into its boot slot,
// the REAL pure pickup and the REAL write core (`writeClaimedArtifact`). Stood
// in: the store, the database pool, the run folder, the registry, the artifact
// creator and the materialization ledger. The ledger is an in-memory table with
// the real unique key (run, output, extension, content hash), so a redrive meets
// what the first drive left, exactly as in the product.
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

const DECLARED = "@example/report-artifact";
const BASE = "@example/structured-base";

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

// The pool: the template row (an uploaded package, no persisted declaration, a
// version the run does not pin) and the run's binding row.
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

// The run folder holds one emitted file.
const EMITTED = Buffer.from(JSON.stringify({ rows: Array.from({ length: 80 }, (_, i) => ({ row: i, note: "emitted" })) }));
vi.mock("@/lib/artifacts/run-folder", async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  listRunOutputFiles: vi.fn(async () => [{ relPath: "report.json", byteLength: EMITTED.byteLength }]),
  readRunOutputFile: vi.fn(async () => ({ relPath: "report.json", byteLength: EMITTED.byteLength, bytes: EMITTED })),
  markRunFolderPickedUp: vi.fn(async () => undefined),
}));
vi.mock("@/lib/artifacts/run-folder-retention", () => ({
  sweepRunFolders: vi.fn(async () => ({ deleted: 0 })),
}));
vi.mock("@/lib/artifacts/run-artifact-titles", () => ({
  readAgentTemplateName: vi.fn(async () => "Tarnwick Agent"),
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

import {
  handleWayflowTaskState,
  registerDefaultRoadPickupRunner,
  CINATRA_ENDNODE_OUTPUTS_SENTINEL,
} from "../execution";
import type { AgentRunRecord } from "../store";
import { runDefaultRoadPickup } from "@/lib/artifacts/default-road-pickup-run";

const TEST_AUTHORITY = { orgId: "org-up", can: () => true };
// One end output ABOVE the document floor (a structured report), one below it.
const END_OUTPUTS = {
  report: { items: Array.from({ length: 60 }, (_, i) => ({ item: i, verdict: "accepted" })) },
  gateAnswer: "a short verdict",
};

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

/** One drive of the terminal step, as a redrive after a crash runs it again. */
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

function pickups(step: Record<string, unknown>): Array<Record<string, unknown>> {
  return (step.default_road_pickups ?? []) as Array<Record<string, unknown>>;
}

function notFound(): Error {
  return Object.assign(new Error("404 Not Found - @tarnwick/agent"), { code: "E404", statusCode: 404 });
}

beforeEach(async () => {
  vi.clearAllMocks();
  (await import("@/lib/artifacts/run-artifact-materializer")).__resetRunPackageBindingsCacheForTests();
  h.pauseSteps = { version: 1, approvalPolicy: { steps: [] }, hasArtifactBindings: false };
  h.registry = "no-identity";
  h.ledger.clear();
  h.ledgerById.clear();
  h.created.length = 0;
  poolQueryMock.mockImplementation(async (sql: string) => {
    if (sql.includes("agent_run_outward_action_policies")) {
      return { rows: h.pauseSteps ? [{ policy: { version: 1, contextId: "ctx-up-1", pauseSteps: h.pauseSteps } }] : [] };
    }
    if (sql.includes("package_name")) {
      return { rows: [{ package_name: "@tarnwick/agent", package_version: "1.0.0", has_artifact_bindings: false, artifact_bindings: null }] };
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
    if (h.registry === "not-found") throw notFound();
    if (h.registry === "transient") throw Object.assign(new Error("503 Service Unavailable"), { statusCode: 503 });
    return {
      manifest: { name: "@tarnwick/agent", cinatra: { produces: [{ extension: DECLARED }] } },
      payload: { component_type: "Flow", $referenced_components: {} },
    };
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

describe("cinatra#5629 — an unpinned run whose stored dispatch fact says it binds nothing", () => {
  it("no registry identity: the run ends completed, nothing is written, and the road records one skip, no failure", async () => {
    const { to, meta, step } = await driveEnd();
    expect(to).toBe("completed");
    expect(meta?.error ?? null).toBeNull();
    expect(step).not.toHaveProperty("artifact_materializations");
    expect(pickups(step).filter((p) => typeof p.error === "string")).toEqual([]);
    expect(pickups(step)).toEqual([
      expect.objectContaining({ ok: false, outputId: "(default-road)", skipped: "declaration_unknown" }),
    ]);
    expect(h.created).toEqual([]);
    expect(h.ledger.size).toBe(0);
    // The binding road never reads the registry.
    expect(getAgentPackageSpy).not.toHaveBeenCalled();
  });

  it("a redrive with the registry now answering writes each item ONCE with the declared kind, and a third drive writes nothing more", async () => {
    const first = await driveEnd();
    // The first drive (no registry identity) ends the run and writes nothing:
    // no target is chosen without the registry's answer.
    expect(first.to).toBe("completed");
    expect(h.created).toEqual([]);
    h.registry = "answers";
    const second = await driveEnd();
    expect(second.to).toBe("completed");
    expect(pickups(second.step).filter((p) => typeof p.error === "string")).toEqual([]);
    // The above-floor end output and the emitted file, each once, each with the
    // declared kind (never the base).
    expect(h.created).toHaveLength(2);
    expect(h.created.map((c) => c.producerAssertionExtension)).toEqual([DECLARED, DECLARED]);
    const third = await driveEnd();
    expect(third.to).toBe("completed");
    expect(h.created).toHaveLength(2);
    expect(pickups(third.step).filter((p) => p.ok === true).every((p) => p.deduped === true)).toBe(true);
  });

  it("the package confirmed absent from the registry (never published): the same single skip, nothing written", async () => {
    h.registry = "not-found";
    const { to, step } = await driveEnd();
    expect(to).toBe("completed");
    expect(pickups(step)).toEqual([
      expect.objectContaining({ ok: false, outputId: "(default-road)", skipped: "declaration_unknown" }),
    ]);
    expect(h.created).toEqual([]);
  });

  it("the registry answers from the start: as today, the declared kind, one artifact per item", async () => {
    h.registry = "answers";
    const { to, step } = await driveEnd();
    expect(to).toBe("completed");
    expect(h.created).toHaveLength(2);
    expect(h.created.every((c) => c.producerAssertionExtension === DECLARED)).toBe(true);
    expect(pickups(step).some((p) => p.skipped === "declaration_unknown")).toBe(false);
  });

  it("a transient registry failure keeps today's default-road failure; the run still completes and nothing is written", async () => {
    h.registry = "transient";
    const { to, step } = await driveEnd();
    expect(to).toBe("completed");
    expect(pickups(step)).toEqual([
      expect.objectContaining({ ok: false, outputId: "(default-road)", error: expect.stringContaining("503") }),
    ]);
    expect(h.created).toEqual([]);
  });

  it("stored fact true: the registry is read for the bindings and its failure stops both roads as before", async () => {
    h.pauseSteps = { version: 1, approvalPolicy: { steps: [] }, hasArtifactBindings: true };
    const { to, meta } = await driveEnd();
    expect(to).toBe("failed");
    expect(String(meta?.error)).toContain("binding-resolution");
    expect(loadVerdaccioConfigForReadsSpy).toHaveBeenCalled();
    expect(h.created).toEqual([]);
  });

  it("no stored fact: the registry is read for the bindings and its failure stops both roads as before", async () => {
    h.pauseSteps = { version: 1, approvalPolicy: { steps: [] } };
    const { to, meta } = await driveEnd();
    expect(to).toBe("failed");
    expect(String(meta?.error)).toContain("binding-resolution");
    expect(loadVerdaccioConfigForReadsSpy).toHaveBeenCalled();
    expect(h.created).toEqual([]);
  });
});

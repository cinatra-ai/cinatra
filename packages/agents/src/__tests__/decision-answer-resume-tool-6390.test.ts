// The resume tool (`agent_run_resume`) answers a paused step with its text
// alone. A step that declares a decision takes exactly one of its declared
// answers there too (cinatra#6390): a blank or undeclared decision, or none, is
// refused before the pause is claimed and nothing is sent. The harness is the
// one of publish-gate-mcp-road.test.ts. Made-up run and step.
import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import { pauseClaimFake } from "./pause-claim-test-fake";

// cinatra#4245: the resume road's pause claim always wins here unless a case says otherwise.
vi.mock("../run-pause-claim", async (orig) => ({
  ...(await orig<typeof import("../run-pause-claim")>()),
  ...(await import("./pause-claim-test-fake")).pauseClaimFake,
}));

const authSessionMock = vi.hoisted(() => ({
  getAuthSession: vi.fn(async (): Promise<unknown> => null),
  isPlatformAdmin: vi.fn(() => false),
  requireAuthSession: vi.fn(),
  resolveOrgRoleForUser: vi.fn(async () => "member"),
}));
vi.mock("@/lib/auth-session", () => authSessionMock);

const storeMock = vi.hoisted(() => ({
  createAgentTemplate: vi.fn(),
  createAgentVersion: vi.fn(),
  readAgentVersionsByTemplate: vi.fn(),
  createAgentRun: vi.fn(),
  readAgentTemplates: vi.fn(async () => []),
  readAgentTemplateById: vi.fn(),
  readAgentRunById: vi.fn(),
  readAgentRunByTaskId: vi.fn(),
  readAgentRuns: vi.fn(),
  readAgentRunsByTemplate: vi.fn(),
  readAgentRunsByTemplateRaw: vi.fn(async () => ({ items: [], total: 0 })),
  readAgentRunMessages: vi.fn(),
  appendAgentRunMessage: vi.fn(),
  transitionRunStatus: vi.fn(async () => undefined),
  RunTransitionError: class RunTransitionError extends Error {
    code: string;
    constructor(args: { code: string }) {
      super(args.code);
      this.code = args.code;
    }
  },
  updateAgentTemplate: vi.fn(),
  deleteAgentTemplate: vi.fn(),
  resolveDefaultOrgId: vi.fn(async () => "org-1"),
  readAgentTemplateVersions: vi.fn(),
  readAgentTemplateVersionById: vi.fn(async () => null),
  readAgentTemplateVersionBySemver: vi.fn(async () => null),
  diffSnapshots: vi.fn(),
  createAgentTemplateVersionIfChanged: vi.fn(),
  rollbackAgentTemplateToVersion: vi.fn(),
  setAgentTemplatePackageName: vi.fn(),
  bulkStopAgentRuns: vi.fn(),
  bulkStopAgentRunsByTemplate: vi.fn(),
  readAgentTemplateByPackageName: vi.fn(),
  updateAgentTemplatePackageVersion: vi.fn(),
  writeHitlPrompt: vi.fn(async () => undefined),
  readRunCoOwners: vi.fn(async () => []),
  resolveRunCoOwnerUserIds: vi.fn(async () => []),
  setAgentRunTokenHash: vi.fn(async () => {}),
  findSavedConnectionForAgentUrl: vi.fn(async () => null),
  updateAgentRunA2ATaskId: vi.fn(async () => ({ written: true })),
  updateAgentRunA2AContextId: vi.fn(async () => undefined),
  readRunPauseSteps: vi.fn(async () => null),
}));

const gateMock = vi.hoisted(() => ({
  readDurableHitlGateForContinue: vi.fn(),
  capture: vi.fn(async (_row: { submittedValues?: unknown }) => "captured-prompt"),
}));
// Stubbed whole, not over the original: loading the original pulls the a2a barrel in ahead of the leaf mock below.
vi.mock("../agent-run-hitl-prompts", () => ({
  readDurableHitlGateForContinue: gateMock.readDurableHitlGateForContinue,
  writeHitlPrompt: vi.fn(async () => undefined),
  captureHitlPromptForContinue: gateMock.capture,
  updateHitlPromptExcluded: vi.fn(async () => undefined),
  readHitlPromptsForRun: vi.fn(async () => []),
  readAllHitlPromptsForRun: vi.fn(async () => []),
  readReviewGateTimesForRun: vi.fn(async () => []),
  updateHitlPromptsExcludedForRunAgent: vi.fn(async () => undefined),
  readNonExcludedAgentIdsForRun: vi.fn(async () => []),
  continueBindingDigest: () => "",
  continueGateDigest: () => "",
  recordSuccessfulContinue: vi.fn(async () => undefined),
  readConfirmedContextGates: vi.fn(async () => []),
}));
vi.mock("../store", () => storeMock);

const enforceRunAccessSpy = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../auth-policy", async (orig) => ({
  ...(await orig<typeof import("../auth-policy")>()),
  enforceRunAccess: enforceRunAccessSpy,
}));

const holdSpy = vi.hoisted(() =>
  vi.fn(async () => ({ held: true, reason: "hold-unpersisted" }) as {
    held: boolean;
    reason: string;
  }),
);
vi.mock("../run-produced-review-hold", () => ({
  holdRunForProducedReview: holdSpy,
  releaseHeldRun: vi.fn(async () => ({ released: false, reason: "not-parked" })),
  readGateRunOwner: vi.fn(async () => null),
  listReleasableHeldRuns: vi.fn(async () => []),
}));

const enqueueSpy = vi.hoisted(() => vi.fn(async () => "queued"));
vi.mock("@/lib/background-jobs", () => ({
  enqueueBackgroundJob: enqueueSpy,
  BACKGROUND_JOB_NAMES: {
    AGENT_BUILDER_EXECUTION: "agent-builder-execution",
    UNBOUND_OUTPUT_DERIVE: "unbound-output-derive",
  },
}));

const { publishAgUiEventSpy, materializeSpy } = vi.hoisted(() => ({
  publishAgUiEventSpy: vi.fn(async () => undefined),
  materializeSpy: vi.fn(async () => [] as Array<Record<string, unknown>>),
}));
vi.mock("@cinatra-ai/agent-ui-protocol/server", async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    publishAgUiEvent: publishAgUiEventSpy,
    readLatestAgUiInterrupt: vi.fn(async () => null),
    enrichSchemaWithResolvedData: vi.fn(async (schema: unknown) => ({ ...(schema as object) })),
    DualAdapterDispatch: class {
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
vi.mock("@/lib/artifacts/run-artifact-materializer", () => ({
  materializeRunArtifacts: materializeSpy,
}));
vi.mock("../skill-autosave", () => ({
  runSkillAutosaveOnRunCompletion: vi.fn(async () => undefined),
}));
vi.mock("../trigger-gate", () => ({ isTriggerReleased: vi.fn(async () => true) }));
vi.mock("../agent-run-serde", async (orig) => ({
  ...(await orig<typeof import("../agent-run-serde")>()),
  assertAgentRunScopeAuthorized: vi.fn(async () => undefined),
  assertAgentRunDispatchAuthorized: vi.fn(async () => undefined),
}));
vi.mock("../wayflow-url", () => ({
  WAYFLOW_UNDICI_TIMEOUT_MS: 60_000,
  resolveWayflowUrl: vi.fn(() => "http://wayflow.test"),
  WAYFLOW_A2A_TIMEOUT_MS: 86_400_000,
  createWayflowFetch: vi.fn(() => globalThis.fetch),
  AGENT_RUN_TIMEOUT_MAX_SECONDS: 86_400,
}));
vi.mock("../wayflow-run-token-carrier", () => ({
  mintResumeRunTokenMetadata: vi.fn(async () => ({})),
}));
vi.mock("../compiler", () => ({ compileWorkflow: vi.fn() }));
vi.mock("../verdaccio/client", () => ({
  deleteAgentPackageVersion: vi.fn(),
  deprecateAgentPackageVersion: vi.fn(),
  publishAgentPackage: vi.fn(),
  publishAgentPackageFromGitDir: vi.fn(),
}));
vi.mock("../verdaccio/publish-metadata", () => ({
  derivePublishMetadataFromSnapshot: vi.fn(),
}));
vi.mock("../install-from-package", () => ({ installAgentFromPackage: vi.fn() }));
vi.mock("@cinatra-ai/registries", () => ({
  isSafePathSegment: (s: unknown): boolean =>
    typeof s === "string" && s !== "." && s !== ".." && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(s),
  assertSafePathSegment: (): void => undefined,
  listAgentPackages: vi.fn(async () => []),
}));
vi.mock("@cinatra-ai/skills", () => ({
  upsertSkill: vi.fn(),
  parseFrontmatter: vi.fn(() => ({ attributes: {}, body: "" })),
}));
vi.mock("../trigger-service", () => ({
  setRunTriggerForActor: vi.fn(),
  getRunTriggerForActor: vi.fn(),
  deleteRunTriggerForActor: vi.fn(),
}));
vi.mock("@/lib/better-auth-db", () => ({
  readTeamsForUser: vi.fn(async () => []),
  readProjectGrantsForUser: vi.fn(async () => []),
  readProjectsForUser: vi.fn(async () => []),
  listAccessibleOrgIdsForUser: vi.fn(async () => []),
  readUserById: vi.fn(async () => null),
}));

const sendTaskSpy = vi.hoisted(() => vi.fn(async (_req: unknown) => ({}) as unknown));
// The A2A transport is stubbed at its LEAF rather than at the package barrel:
// this handler is itself reachable from the barrel's own module graph, so a
// barrel factory that loads the original would pull this module in ahead of its
// own mock and the handler would end up holding the real client.
vi.mock("../../../a2a/src/external-client", () => ({
  createExternalA2AClient: vi.fn(async () => ({ sendTask: sendTaskSpy })),
}));

const decisions = vi.hoisted(() => ({
  readLatestDecisionForRun: vi.fn(async (): Promise<unknown> => null),
}));
vi.mock("../publish-decision-store", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  readLatestDecisionForRun: decisions.readLatestDecisionForRun,
}));

const ACTOR = { actorType: "human" as const, source: "ui" as const, userId: "user-a" };

function pausedRun() {
  return {
    id: "run-1",
    templateId: "tmpl-1",
    status: "pending_approval",
    a2aTaskId: "task-1",
    a2aContextId: "ctx-1",
    orgId: "org-1",
    runBy: "user-a",
    authPolicy: null,
    packageVersion: "1.0.0",
    inputParams: {},
    createdAt: new Date("2026-01-01"),
    sourceType: "internal",
  };
}

async function resume(answer: string | Record<string, unknown> = {}): Promise<unknown> {
  const { createAgentBuilderPrimitiveHandlers } = await import("../mcp/handlers");
  const handlers = createAgentBuilderPrimitiveHandlers();
  return handlers.agent_run_resume({
    primitiveName: "agent_run_resume",
    input: { runId: "run-1", ...(typeof answer === "string" ? { userResponse: answer } : answer) },
    actor: ACTOR,
    mode: "deterministic",
  } as never);
}

/** The decision step's schema, as the flow declares it and the gate stores it. */
const declaration = () => ({
  type: "object",
  properties: {
    summary: { type: "string", title: "Summary", readOnly: true },
    decision: {
      type: "string",
      title: "Decision",
      oneOf: [
        { const: "approve", title: "Approve" },
        { const: "reject", title: "Reject" },
      ],
      "x-required": true,
    },
    note: { type: "string", title: "Note", "x-multiline": true },
  },
  required: ["decision"],
});

describe("agent_run_resume at a step that declares a decision (cinatra#6390)", () => {
  // The tool's module graph is large: it is loaded once, before the first case's clock starts.
  beforeAll(async () => {
    await import("../mcp/handlers");
  }, 180_000);

  beforeEach(() => {
    vi.clearAllMocks();
    authSessionMock.getAuthSession.mockResolvedValue(null);
    authSessionMock.isPlatformAdmin.mockReturnValue(false);
    authSessionMock.resolveOrgRoleForUser.mockResolvedValue("member");
    enforceRunAccessSpy.mockResolvedValue(undefined);
    storeMock.readAgentRunById.mockResolvedValue(pausedRun());
    storeMock.readAgentTemplateById.mockResolvedValue({
      id: "tmpl-1",
      packageName: "@cinatra-ai/made-up-agent",
      sourceType: "internal",
      agentAuthPolicy: null,
      approvalPolicy: { steps: [{ nodeType: "input_message", stepNumber: 1, inputMessageSchema: declaration() }] },
    });
    gateMock.readDurableHitlGateForContinue.mockResolvedValue({
      runId: "run-1",
      reviewTaskId: "wayflow-task-1",
      xRenderer: "made-up:renderer",
      inputSchema: declaration(),
      values: {},
      materializedAt: "2026-12-19T00:00:00.000Z",
    });
    sendTaskSpy.mockResolvedValue({
      id: "task-1",
      contextId: "ctx-1",
      status: { state: "completed", message: { parts: [] } },
      metadata: {},
      history: [{ role: "agent", parts: [{ kind: "text", text: "done" }] }],
    });
    holdSpy.mockResolvedValue({ held: false, reason: "no-review" });
    decisions.readLatestDecisionForRun.mockResolvedValue(null);
  });

  it.each([
    ["a blank decision", JSON.stringify({ decision: "   " }), /"decision" is not one of its declared answers/],
    ["an undeclared decision", JSON.stringify({ decision: "maybe" }), /"decision" is not one of its declared answers/],
    ["no decision", undefined, /"decision" has no answer/],
  ])("refuses %s before the claim and sends nothing", async (_what, userResponse, reason) => {
    const answer = (await resume(userResponse)) as { error?: string };
    expect(answer.error ?? "sent").toMatch(reason);
    expect(pauseClaimFake.claimPause).not.toHaveBeenCalled();
    expect(sendTaskSpy).not.toHaveBeenCalled();
  });

  it("refuses when the paused step's record cannot be read", async () => {
    gateMock.readDurableHitlGateForContinue.mockRejectedValue(new Error("db down"));
    const answer = (await resume(JSON.stringify({ decision: "approve" }))) as { error?: string };
    expect(answer.error ?? "sent").toMatch(/record cannot be read/);
    expect(sendTaskSpy).not.toHaveBeenCalled();
  });

  it("sends exactly one declared answer", async () => {
    await resume(JSON.stringify({ decision: "reject", note: "Wrong rows" })).catch(() => undefined);
    expect(sendTaskSpy).toHaveBeenCalledTimes(1);
  });

  // cinatra#8711: what the tool records is the fields it was given, never read out of a text.
  describe("the fields that were answered", () => {
    const asks = (...names: string[]) =>
      gateMock.readDurableHitlGateForContinue.mockResolvedValue({
        runId: "run-1",
        reviewTaskId: "wayflow-task-1",
        xRenderer: "",
        inputSchema: { type: "object", properties: Object.fromEntries(names.map((n) => [n, { type: "string" }])) },
        values: {},
        materializedAt: "2026-12-19T00:00:00.000Z",
      });
    beforeEach(() => {
      storeMock.readAgentTemplateById.mockResolvedValue({ id: "tmpl-1", packageName: "@cinatra-ai/made-up-agent", sourceType: "internal", agentAuthPolicy: null });
    });
    const sentText = () => (sendTaskSpy.mock.calls[0]?.[0] as { message: { parts: { text: string }[] } }).message.parts[0]!.text;
    const recorded = () => gateMock.capture.mock.calls[0]?.[0]?.submittedValues;

    it.each(["anna@example.com", "42", '{"a":1}', '{"userResponse":"x"}'])("one text field, named or as a text alone: %s", async (typed) => {
      for (const name of ["userResponse", "address", "answeredFields"]) {
        for (const answer of [{ userResponse: typed }, { answeredFields: { [name]: typed } }]) {
          sendTaskSpy.mockClear();
          gateMock.capture.mockClear();
          asks(name);
          await resume(answer);
          expect(sentText()).toBe(typed);
          expect(recorded()).toEqual({ [name]: typed });
        }
      }
    });

    it("several fields are sent as one object and recorded by name", async () => {
      const answeredFields = { userResponse: "42", note: "second" };
      asks("userResponse", "note");
      await resume({ answeredFields });
      expect(sentText()).toBe(JSON.stringify(answeredFields));
      expect(recorded()).toEqual(answeredFields);
    });

    it("an answer given twice is refused with a sentence, and the run still waits", async () => {
      asks("address");
      const answer = (await resume({ userResponse: "42", answeredFields: { address: "42" } })) as { error?: string };
      expect(answer.error).toMatch(/either answeredFields or userResponse, not both/);
      expect(pauseClaimFake.claimPause).not.toHaveBeenCalled();
      expect(sendTaskSpy).not.toHaveBeenCalled();
      expect(gateMock.capture).not.toHaveBeenCalled();
    });

    it("the tool says so in its own description", async () => {
      const { AGENT_BUILDER_TOOL_META } = await import("../mcp/schemas");
      expect(AGENT_BUILDER_TOOL_META.agent_run_resume!.description).toMatch(/either as answeredFields or as userResponse, never both/);
    });
  });
});

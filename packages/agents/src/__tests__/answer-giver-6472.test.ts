/**
 * Every answer to a paused step is stored with who gave it: a person in Cinatra, or a service (cinatra#6472). The entry
 * the answer comes in through says it. One case per entry, each through its real functions down to the inserted row.
 * Doubles: the database, Redis, the run store, the sign-in and token checks, the flow service. Made-up run and step.
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";

// cinatra#4245: the resume road's pause claim always wins here unless a case says otherwise.
vi.mock("../run-pause-claim", async (orig) => ({
  ...(await orig<typeof import("../run-pause-claim")>()),
  ...(await import("./pause-claim-test-fake")).pauseClaimFake,
}));

const authSessionMock = vi.hoisted(() => ({
  getAuthSession: vi.fn(async (): Promise<unknown> => null),
  isPlatformAdmin: vi.fn(() => false),
  requireAuthSession: vi.fn(),
  requireActorContext: vi.fn(),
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

// The real write of the answer runs down to the row it inserts; only the database is a double.
const rows = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock("../db", () => ({
  db: {
    insert: () => ({ values: async (row: Record<string, unknown>) => { rows.push(row); } }),
    update: () => ({ set: () => ({ where: () => Object.assign(Promise.resolve(), { returning: async () => [] }) }) }),
  },
  agentBuilderPool: { on: () => {}, listenerCount: () => 1 },
}));
const gate = vi.hoisted(() => ({
  runId: "run-1", reviewTaskId: "wayflow-task-1", xRenderer: "made-up:renderer",
  inputSchema: { type: "object", properties: { answer: { type: "string" } } }, values: {},
  materializedAt: "2026-12-29T00:00:00.000Z",
}));
vi.mock("../agent-run-hitl-prompts", async (orig) => ({
  ...(await orig<typeof import("../agent-run-hitl-prompts")>()),
  readDurableHitlGateForContinue: vi.fn(async () => gate),
  recordSuccessfulContinue: vi.fn(async () => undefined),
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
  isParkedOnProducedReview: vi.fn(() => false),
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


const { widgetActor, a2aToken } = vi.hoisted(() => ({ widgetActor: vi.fn(), a2aToken: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("ioredis", () => {
  // The run's event log and pause records are not looked at here: every command answers that nothing is stored.
  class NoRedis {
    constructor() { return new Proxy(this, { get: (_, name) => (name === "then" ? undefined : name === "on" ? () => undefined : async () => null) }); }
  }
  return { Redis: NoRedis, default: NoRedis };
});
vi.mock("@/lib/lifecycle/widget-lifecycle-actor", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  resolveWidgetLifecycleActorContext: widgetActor,
}));
vi.mock("@/lib/assistant-widget-handles", () => ({ resolveAssistantWidgetBinding: () => ({ agentSlug: "made-up" }) }));
vi.mock("@/lib/a2a-auth", () => ({ verifyA2AAccessToken: a2aToken }));
vi.mock("@/lib/a2a-cors", () => ({ corsHeaders: () => ({}) }));
vi.mock("../agent-hitl-screen-core", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  agentHitlScreenStateForRun: vi.fn(async () => ({ state: "asking", gate: { reviewTaskId: "wayflow-task-1" } })),
}));
// The two routes reach the package by its name. They get the real functions, without the rest of the barrel.
vi.mock("@cinatra-ai/agents", async () => ({
  approveReviewTaskInternal: (await import("../review-task-actions")).approveReviewTaskInternal,
}));
vi.mock("@cinatra-ai/agents/agent-hitl-screen-submit", async () => await import("../agent-hitl-screen-submit"));

const TASK = "wayflow-task-1";
// The answer itself names a giver. It is part of the answer, and says nothing about who gave it.
const answer = (giver: string) => ({ userResponse: JSON.stringify({ answer: "yes", answeredBy: giver, answered_by: giver }) });

const run = () => ({
  id: "run-1", templateId: "tmpl-1", status: "pending_approval", a2aTaskId: "task-1", a2aContextId: "ctx-1", orgId: "org-1",
  runBy: "user-a", authPolicy: null, packageVersion: "1.0.0", inputParams: {}, createdAt: new Date("2026-01-01"), sourceType: "internal",
});

async function formOfTheApp(): Promise<void> {
  const { approveReviewTask } = await import("../hitl-actions");
  expect(await approveReviewTask(TASK, answer("service"))).toEqual({ ok: true });
}

async function screenOfTheChat(): Promise<void> {
  const { POST } = await import("@/app/api/lifecycle-views/hitl-screen/submit/route");
  const res = await POST(new Request("http://localhost/api/lifecycle-views/hitl-screen/submit", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Cinatra-Widget-User-Token": "made-up", "X-Cinatra-Assistant": "made-up" },
    body: JSON.stringify({ runId: "run-1", reviewTaskId: TASK, values: answer("service") }),
  }));
  expect(await res.json()).toEqual({ outcome: { ok: true } });
}

async function resumeRoute(): Promise<void> {
  const { POST } = await import("@/app/api/a2a/resume/route");
  const res = await POST(new Request("http://localhost/api/a2a/resume", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer made-up" },
    body: JSON.stringify({ reviewTaskId: TASK, values: answer("person"), answeredBy: "person" }),
  }));
  expect(res.status).toBe(200);
}

async function resumeTool(): Promise<void> {
  const { createAgentBuilderPrimitiveHandlers } = await import("../mcp/handlers");
  // Also when a person's own assistant calls the tool for that person.
  await createAgentBuilderPrimitiveHandlers().agent_run_resume({
    primitiveName: "agent_run_resume",
    input: { runId: "run-1", ...answer("person"), answeredBy: "person" },
    actor: { actorType: "human", source: "ui", userId: "user-a" },
    mode: "deterministic",
  } as never);
}

describe("who gave the stored answer (cinatra#6472)", () => {
  // The module graphs are large: they are loaded once, before the first case's clock starts.
  beforeAll(async () => {
    vi.stubEnv("CINATRA_AGUI_EXTERNAL_ENABLED", "true");
    await import("../mcp/handlers");
    await import("../hitl-actions");
    await import("@/app/api/lifecycle-views/hitl-screen/submit/route");
    await import("@/app/api/a2a/resume/route");
  }, 180_000);

  beforeEach(() => {
    vi.clearAllMocks();
    rows.length = 0;
    authSessionMock.requireAuthSession.mockResolvedValue({ user: { id: "user-a" }, session: { activeOrganizationId: "org-1" } });
    authSessionMock.requireActorContext.mockResolvedValue({ principalType: "HumanUser", principalId: "user-a", organizationId: "org-1" });
    widgetActor.mockResolvedValue({ ok: true, claims: { userId: "user-a", orgId: "org-1" },
      actorCtx: { actor: { actorType: "human", source: "ui", userId: "user-a" }, roleHints: {} } });
    a2aToken.mockResolvedValue({ ok: true, subject: "user-a", actorContext: { principalType: "ServiceAccount", principalId: "user-a",
      organizationId: "org-1", authSource: "a2a", tokenScopes: ["run.approveHitl", "run.resume"] } });
    storeMock.readAgentRunById.mockResolvedValue(run());
    storeMock.readAgentRunByTaskId.mockResolvedValue(run());
    storeMock.readAgentTemplateById.mockResolvedValue({ id: "tmpl-1", packageName: "@cinatra-ai/made-up-agent", sourceType: "internal",
      agentAuthPolicy: null, approvalPolicy: { steps: [] } });
    sendTaskSpy.mockResolvedValue({ id: "task-1", contextId: "ctx-1", status: { state: "completed", message: { parts: [] } },
      metadata: {}, history: [{ role: "agent", parts: [{ kind: "text", text: "done" }] }] });
    holdSpy.mockResolvedValue({ held: false, reason: "no-review" });
  });

  it.each([
    ["the form of the app", formOfTheApp, "person"],
    ["the screen in the chat", screenOfTheChat, "person"],
    ["the resume route", resumeRoute, "service"],
    ["the resume tool", resumeTool, "service"],
  ])("%s stores its answer once, with its own giver", async (_entry, give, giver) => {
    await give();
    expect(sendTaskSpy).toHaveBeenCalledTimes(1);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ runId: "run-1", stepKey: "task-1", answeredBy: giver });
    expect(rows[0]!.submittedValues).toMatchObject({ answer: "yes" });
    const { isParkedOnProducedReview } = await import("../run-produced-review-hold");
    expect(isParkedOnProducedReview).toHaveBeenCalled();
  });

  it("an answer whose entry says nothing is a service's", async () => {
    const { approveReviewTaskInternal } = await import("../review-task-actions");
    await approveReviewTaskInternal(TASK, "user-a", answer("person"));
    expect(rows.map((row) => row.answeredBy)).toEqual(["service"]);
  });

  it("a row written without a giver has none", async () => {
    const { writeHitlPrompt } = await import("../agent-run-hitl-prompts");
    await writeHitlPrompt({ runId: "run-1", agentId: "@cinatra-ai/made-up-agent", stepKey: "task-1", message: "" });
    expect(rows.map((row) => row.answeredBy)).toEqual([null]);
  });
});

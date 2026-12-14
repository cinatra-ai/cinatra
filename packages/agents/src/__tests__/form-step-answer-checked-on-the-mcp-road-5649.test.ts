/**
 * cinatra#5649 — agent_run_resume (MCP) checks a form step's answer as the
 * approve road does: an answer is untrusted whichever road brings it. The
 * answer the resume text carries (a JSON object of the answered fields, or for
 * a step of one text field the text itself) to a step that published a form
 * surface is judged against the stored gate's schema before the pause is
 * claimed: a refused answer claims nothing, fences nothing and sends nothing,
 * and the run does not resume. A well-formed answer resumes the run once with
 * that text. A step that published no form surface is not checked here; a form
 * surface with no stored gate, or an unreadable frame log for a schema that
 * takes a form surface, is refused. Made-up flows and steps only.
 *
 * red-first-expect: to not be called at all
 * red-first-pin: a well-formed answer resumes the run once with its text
 * red-first-pin: a step that published no form surface is not checked here
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { pauseClaimFake } from "./pause-claim-test-fake";
import { translateFormStepToA2Ui } from "@cinatra-ai/agent-ui-protocol/choice-translator";
import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";

vi.mock("../publish-decision-store", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  readLatestDecisionForRun: async () => null,
}));
const authSessionMock = vi.hoisted(() => ({
  getAuthSession: vi.fn(async (): Promise<unknown> => null),
  isPlatformAdmin: vi.fn(() => false),
  requireAuthSession: vi.fn(),
  resolveOrgRoleForUser: vi.fn(async () => "member"),
}));
vi.mock("../run-pause-claim", async (orig) => ({
  ...(await orig<typeof import("../run-pause-claim")>()),
  ...(await import("./pause-claim-test-fake")).pauseClaimFake,
}));
vi.mock("@/lib/auth-session", () => authSessionMock);

const gate = vi.hoisted(() => ({ current: null as null | { xRenderer: string; inputSchema: Record<string, unknown> } }));
const gateReads = vi.hoisted(() => vi.fn());
vi.mock("../agent-run-hitl-prompts", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  captureHitlPromptForContinue: vi.fn(async () => "captured-prompt"),
  readDurableHitlGateForContinue: async (runId: string, reviewTaskId: string) => {
    gateReads(runId, reviewTaskId);
    return gate.current === null
      ? null
      : { runId, reviewTaskId, values: {}, materializedAt: "2026-12-14T00:00:00.000Z", ...gate.current };
  },
  recordSuccessfulContinue: vi.fn(async () => {}),
}));

const storeMock = vi.hoisted(() => ({
  readAgentTemplates: vi.fn(async () => []),
  readAgentTemplateById: vi.fn(),
  readAgentRunById: vi.fn(),
  readAgentRunByTaskId: vi.fn(),
  readAgentRunsByTemplateRaw: vi.fn(async () => ({ items: [], total: 0 })),
  transitionRunStatus: vi.fn(async () => undefined),
  RunTransitionError: class RunTransitionError extends Error {
    code: string;
    constructor(args: { code: string }) {
      super(args.code);
      this.code = args.code;
    }
  },
  resolveDefaultOrgId: vi.fn(async () => "org-1"),
  readAgentTemplateVersionById: vi.fn(async () => null),
  readAgentTemplateVersionBySemver: vi.fn(async () => null),
  writeHitlPrompt: vi.fn(async () => undefined),
  readRunCoOwners: vi.fn(async () => []),
  resolveRunCoOwnerUserIds: vi.fn(async () => []),
  setAgentRunTokenHash: vi.fn(async () => {}),
  findSavedConnectionForAgentUrl: vi.fn(async () => null),
  updateAgentRunA2ATaskId: vi.fn(async () => ({ written: true })),
  updateAgentRunA2AContextId: vi.fn(async () => undefined),
}));
vi.mock("../store", () => storeMock);
vi.mock("../auth-policy", async (orig) => ({
  ...(await orig<typeof import("../auth-policy")>()),
  enforceRunAccess: vi.fn(async () => undefined),
}));
vi.mock("../run-produced-review-hold", () => ({
  holdRunForProducedReview: vi.fn(async () => ({ held: false, reason: "no-review" })),
  releaseHeldRun: vi.fn(async () => ({ released: false, reason: "not-parked" })),
  readGateRunOwner: vi.fn(async () => null),
  listReleasableHeldRuns: vi.fn(async () => []),
}));
vi.mock("@/lib/background-jobs", () => ({
  enqueueBackgroundJob: vi.fn(async () => "queued"),
  BACKGROUND_JOB_NAMES: { AGENT_BUILDER_EXECUTION: "agent-builder-execution", UNBOUND_OUTPUT_DERIVE: "unbound-output-derive" },
}));
/** The step's published surface in the run's frame log: its frames, none, or a read that fails. */
const surface = vi.hoisted(() => ({ current: null as null | "unreadable" | unknown[] }));
const surfaceReads = vi.hoisted(() => vi.fn());
vi.mock("@cinatra-ai/agent-ui-protocol/server", async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  publishAgUiEvent: vi.fn(async () => undefined),
  readLatestAgUiInterrupt: vi.fn(async () => null),
  enrichSchemaWithResolvedData: vi.fn(async (schema: unknown) => ({ ...(schema as object) })),
  readRunGateSurfaceFrames: async (runId: string, reviewTaskId: string) => {
    surfaceReads(runId, reviewTaskId);
    if (surface.current === "unreadable") throw new Error("the run log cannot be read");
    return surface.current === null ? null : { creation: "1-0", frames: surface.current };
  },
}));
vi.mock("@/lib/artifacts/run-artifact-materializer", () => ({ materializeRunArtifacts: vi.fn(async () => []) }));
vi.mock("../skill-autosave", () => ({ runSkillAutosaveOnRunCompletion: vi.fn(async () => undefined) }));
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
vi.mock("../wayflow-run-token-carrier", () => ({ mintResumeRunTokenMetadata: vi.fn(async () => ({})) }));
vi.mock("../run-transition", () => ({ bindResumeLegToTask: vi.fn(async () => false) }));
vi.mock("../compiler", () => ({ compileWorkflow: vi.fn() }));
vi.mock("../verdaccio/client", () => ({
  deleteAgentPackageVersion: vi.fn(),
  deprecateAgentPackageVersion: vi.fn(),
  publishAgentPackage: vi.fn(),
  publishAgentPackageFromGitDir: vi.fn(),
}));
vi.mock("../verdaccio/publish-metadata", () => ({ derivePublishMetadataFromSnapshot: vi.fn() }));
vi.mock("../install-from-package", () => ({ installAgentFromPackage: vi.fn() }));
vi.mock("@cinatra-ai/registries", () => ({
  isSafePathSegment: (s: unknown): boolean => typeof s === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(s),
  assertSafePathSegment: (): void => undefined,
  listAgentPackages: vi.fn(async () => []),
}));
vi.mock("@cinatra-ai/skills", () => ({ upsertSkill: vi.fn(), parseFrontmatter: vi.fn(() => ({ attributes: {}, body: "" })) }));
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
const sendTaskSpy = vi.hoisted(() => vi.fn<(req: unknown) => Promise<unknown>>(async () => ({})));
// Stubbed at its leaf, as the other tests of this handler do (the barrel reaches the handler).
vi.mock("../../../a2a/src/external-client", () => ({
  createExternalA2AClient: vi.fn(async () => ({ sendTask: sendTaskSpy })),
}));

const ACTOR = { actorType: "human" as const, source: "ui" as const, userId: "user-a" };
const SCHEMA = {
  type: "object",
  properties: {
    zorbel: { type: "string", title: "Zorbel name", minLength: 2, maxLength: 12 },
    mail: { type: "string", title: "Quill mail", format: "email", maxLength: 120 },
    weight: { type: "number", title: "Plinth weight", minimum: 1, maximum: 9 },
    keep: { type: "boolean", title: "Keep the plinth" },
  },
  required: ["zorbel"],
};
const ONE_TEXT = { type: "object", properties: { plinth: { type: "string", title: "Plinth note", maxLength: 12 } }, required: ["plinth"] };
/** The form surface a schema compiles to, as the frame log hands its frames out. */
const formFrames = (schema: unknown) => (translateFormStepToA2Ui("a2ui-gate-surface", schema) ?? []).map((message) => ({ message }));
/** A step stored with this schema that published its form surface. */
function formStep(schema: Record<string, unknown>) {
  gate.current = { xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID, inputSchema: schema };
  surface.current = formFrames(schema);
}

function pausedRun() {
  return {
    id: "run-1",
    templateId: "tmpl-1",
    status: "pending_approval",
    a2aTaskId: "task-1",
    a2aContextId: "ctx-1",
    executionAttemptId: "attempt-1",
    pauseGeneration: 1,
    orgId: "org-1",
    runBy: "user-a",
    authPolicy: null,
    inputParams: {},
    createdAt: new Date("2026-01-01"),
    sourceType: "internal",
  };
}

async function resume(input: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { createAgentBuilderPrimitiveHandlers } = await import("../mcp/handlers");
  return (await createAgentBuilderPrimitiveHandlers().agent_run_resume({
    primitiveName: "agent_run_resume",
    input: { runId: "run-1", ...input },
    actor: ACTOR,
    mode: "deterministic",
  } as never)) as Record<string, unknown>;
}

const sentText = () => (sendTaskSpy.mock.calls[0]?.[0] as { message?: { parts?: Array<{ text?: string }> } } | undefined)?.message?.parts?.[0]?.text;

/** Nothing was claimed, fenced or sent: the run did not resume. */
function notResumed() {
  expect(pauseClaimFake.claimPause).not.toHaveBeenCalled();
  expect(storeMock.transitionRunStatus).not.toHaveBeenCalled();
  expect(sendTaskSpy).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  formStep(SCHEMA);
  authSessionMock.resolveOrgRoleForUser.mockResolvedValue("member");
  storeMock.readAgentRunById.mockResolvedValue(pausedRun());
  storeMock.readAgentTemplateById.mockResolvedValue({
    id: "tmpl-1",
    packageName: "@example/zorbel-agent",
    sourceType: "internal",
    agentAuthPolicy: null,
  });
  sendTaskSpy.mockResolvedValue({ id: "task-1", contextId: "ctx-1", status: { state: "completed", message: { parts: [] } }, metadata: {}, history: [] });
});

describe("cinatra#5649 — agent_run_resume checks a form step's answer before the claim", () => {
  const json = (o: Record<string, unknown>) => ({ userResponse: JSON.stringify(o) });
  const refused: [string, Record<string, unknown>, string][] = [
    ["an approval note and no answer", { approvalNote: "fine" }, 'the answer to "Zorbel name" breaks its check: Required'],
    ["a resume text that is no JSON object", { userResponse: "free text" }, 'the answer to "Zorbel name" breaks its check: Required'],
    ["a required value missing", json({ weight: 2 }), 'the answer to "Zorbel name" breaks its check: Required'],
    ["a text too short", json({ zorbel: "p" }), 'the answer to "Zorbel name" breaks its check: Enter 2 to 12 characters.'],
    ["a number out of its range", json({ zorbel: "plinth", weight: 12 }), 'the answer to "Plinth weight" breaks its check: Enter a number from 1 to 9.'],
    ["a number given as text", json({ zorbel: "plinth", weight: "2" }), 'the answer to "Plinth weight" is not a number'],
    ["an address that is none", json({ zorbel: "plinth", mail: "not an address" }), 'the answer to "Quill mail" breaks its check: Enter a valid email address.'],
    ["a yes/no given as text", json({ zorbel: "plinth", keep: "yes" }), 'the answer to "Keep the plinth" is not a yes or no'],
  ];

  it.each(refused)("refuses %s, and the run does not resume", async (_why, input, reason) => {
    const result = await resume(input);
    expect(pauseClaimFake.claimPause).not.toHaveBeenCalled();
    expect(String(result.error)).toContain(reason);
    expect(gateReads).toHaveBeenCalledWith("run-1", "wayflow-task-1");
    expect(surfaceReads).toHaveBeenCalledWith("run-1", "wayflow-task-1");
    notResumed();
  });

  it("refuses an answer to a form surface whose step has no stored gate to judge it by", async () => {
    gate.current = null;
    const result = await resume({ userResponse: "free text" });
    expect(String(result.error)).toContain("the step's question cannot be read to check the answer");
    notResumed();
  });

  it("refuses an answer when the frame log cannot be read and the stored schema takes a form surface", async () => {
    surface.current = "unreadable";
    const result = await resume({ userResponse: "free text" });
    expect(String(result.error)).toContain("the step's form cannot be read to check the answer");
    notResumed();
  });

  it("refuses a one-text step's text past its bound; the text itself is that field's answer", async () => {
    formStep(ONE_TEXT);
    const result = await resume({ userResponse: "a much too long plinth" });
    expect(pauseClaimFake.claimPause).not.toHaveBeenCalled();
    expect(String(result.error)).toContain('the answer to "Plinth note" breaks its check: Enter at most 12 characters.');
    notResumed();
  });

  it("a well-formed answer resumes the run once with its text", async () => {
    const userResponse = JSON.stringify({ zorbel: "plinth", weight: 4, keep: false });
    await resume({ userResponse }).catch(() => undefined);
    expect(pauseClaimFake.claimPause).toHaveBeenCalledTimes(1);
    expect(sendTaskSpy).toHaveBeenCalledTimes(1);
    expect(sentText()).toBe(userResponse);
    vi.clearAllMocks();
    formStep(ONE_TEXT);
    await resume({ userResponse: "plinth note" }).catch(() => undefined);
    expect(sendTaskSpy).toHaveBeenCalledTimes(1);
    expect(sentText()).toBe("plinth note");
  });

  it("a step that published no form surface is not checked here", async () => {
    surface.current = null;
    await resume({ userResponse: "free text" }).catch(() => undefined);
    expect(sendTaskSpy).toHaveBeenCalledTimes(1);
  });
});

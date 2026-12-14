/**
 * cinatra#5649 — the answer to a form surface is judged by the checks that
 * surface was compiled with, on the server, before the run goes on: the
 * person's browser is not trusted. Read on the Continue road
 * (`approveReviewTaskInternal`, the `wayflow-` branch): when the step published
 * a form surface (the run's frame log), an answer that breaks a constraint of
 * the stored gate's schema is refused before the pause is claimed, so nothing
 * is fenced, recorded or sent and the run does not resume; a well-formed answer
 * resumes the run once, with the resume text the generic schema form sends. A
 * step that published no form surface is not checked here. A form surface with
 * no stored gate, or a frame log that cannot be read for a schema that takes a
 * form surface, is refused. Made-up flows and steps only.
 *
 * red-first-expect: promise resolved "undefined" instead of rejecting
 * red-first-pin: a well-formed answer resumes the run once
 * red-first-pin: a required text of spaces only is given
 * red-first-pin: a step that published no form surface is not checked here
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";

import { translateFormStepToA2Ui } from "@cinatra-ai/agent-ui-protocol/choice-translator";
import { RunTransitionError } from "../run-status";
import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";
import { buildSchemaFieldGatePayload } from "../hitl-gate-submit";

const row = vi.hoisted(() => ({ status: "pending_approval" as string }));
const gate = vi.hoisted(() => ({ current: null as null | { xRenderer: string; inputSchema: Record<string, unknown> } }));
/** The step's published surface in the run's frame log: its frames, none, or a read that fails. */
const surface = vi.hoisted(() => ({ current: null as null | "unreadable" | unknown[], reads: [] as string[][] }));
vi.mock("@cinatra-ai/agent-ui-protocol/server", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  readRunGateSurfaceFrames: async (runId: string, reviewTaskId: string) => {
    surface.reads.push([runId, reviewTaskId]);
    if (surface.current === "unreadable") throw new Error("the run log cannot be read");
    return surface.current === null ? null : { creation: "1-0", frames: surface.current };
  },
}));
const storeMock = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readAgentRunByTaskId: vi.fn(),
  readAgentTemplateById: vi.fn(),
  readRunCoOwners: vi.fn(async () => []),
  setAgentRunTokenHash: vi.fn(async () => {}),
  writeHitlPrompt: vi.fn(async () => undefined),
  transitionRunStatus: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("../run-pause-claim", async (orig) => ({
  ...(await orig<typeof import("../run-pause-claim")>()),
  ...(await import("./pause-claim-test-fake")).pauseClaimFake,
}));
vi.mock("../agent-run-serde", async (orig) => ({
  ...(await orig<typeof import("../agent-run-serde")>()),
  assertAgentRunScopeAuthorized: vi.fn(async () => undefined),
  assertAgentRunDispatchAuthorized: vi.fn(async () => undefined),
}));
vi.mock("../store", () => storeMock);
vi.mock("../publish-decision-store", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  readLatestDecisionForRun: async () => null,
}));
vi.mock("../agent-run-hitl-prompts", () => ({
  captureHitlPromptForContinue: async (input: never) => {
    await (storeMock.writeHitlPrompt as unknown as (value: unknown) => Promise<void>)(input);
    return "captured-prompt";
  },
  readDurableHitlGateForContinue: async (runId: string, reviewTaskId: string) =>
    gate.current === null
      ? null
      : { runId, reviewTaskId, values: {}, materializedAt: "2026-12-14T00:00:00.000Z", ...gate.current },
  recordSuccessfulContinue: async () => {},
  continueBindingDigest: () => "",
  continueGateDigest: () => "",
}));
vi.mock("../db", () => {
  const query: Record<string, unknown> = {};
  query.from = () => query;
  query.where = () => query;
  query.limit = async () => [];
  return {
    db: { select: () => query },
    agentBuilderPool: { on: () => {}, listenerCount: () => 1 },
  };
});
vi.mock("../resume-run-from-setup-approval", () => ({
  resumeRunFromSetupApproval: vi.fn(async () => undefined),
}));
vi.mock("@/lib/background-jobs", () => ({
  enqueueBackgroundJob: vi.fn(async () => undefined),
  BACKGROUND_JOB_NAMES: { AGENT_BUILDER_EXECUTION: "agent-builder-execution" },
}));
vi.mock("../wayflow-url", async (orig) => ({
  ...(await orig<typeof import("../wayflow-url")>()),
  resolveWayflowUrl: vi.fn(() => "http://wayflow.test"),
  createWayflowFetch: vi.fn(() => globalThis.fetch),
}));
vi.mock("@/lib/auth-session", async (orig) => ({
  ...(await orig<typeof import("@/lib/auth-session")>()),
  resolveOrgRoleForUser: vi.fn(async () => "member"),
}));
vi.mock("../wayflow-run-token-carrier", () => ({
  mintResumeRunTokenMetadata: vi.fn(async () => ({ token: "t" })),
}));
const sendTask = vi.hoisted(() => vi.fn());
vi.mock("@cinatra-ai/a2a", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  createExternalA2AClient: vi.fn(async () => ({ sendTask })),
  resolveRunIdByWayflowTaskId: vi.fn(async () => null),
  resolveLatestWayflowGateTaskId: vi.fn(async () => null),
  rememberLatestWayflowGateTask: vi.fn(async () => undefined),
  rememberAnsweredGateSubmission: vi.fn(async () => undefined),
}));
const handleWayflowTaskState = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../execution", () => ({ handleWayflowTaskState }));

import { approveReviewTaskInternal } from "../review-task-actions";

const RUN = {
  id: "run-form-5649",
  templateId: "tpl-form-5649",
  orgId: "org-1",
  runBy: "reader-form",
  authPolicy: null,
  a2aContextId: "ctx-form-5649",
  a2aTaskId: "task-form-5649",
  pauseGeneration: 1,
};
const TASK = "wayflow-gate-form-5649";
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
const NOW = "2026-12-14T00:00:00.000Z";
/** The form surface the step's schema compiles to, as the frame log hands its frames out. */
const FORM_FRAMES = (translateFormStepToA2Ui("a2ui-gate-surface", SCHEMA) ?? []).map((message) => ({ message }));
/** A surface of the step that is no form: a table of rows. */
const TABLE_FRAMES = [
  { message: { version: "v0.9", updateComponents: { surfaceId: "a2ui-gate-surface", components: [{ id: "root", component: "Table" }] } } },
  { message: { version: "v0.9", updateDataModel: { surfaceId: "a2ui-gate-surface", path: "/", value: { rows: [] } } } },
];
const liveRun = () => ({ ...RUN, status: row.status });
const fenceCalls = () => storeMock.transitionRunStatus.mock.calls.filter((c) => c[1] === "pending_approval" && c[2] === "running");
const sentText = () => (sendTask.mock.calls[0]?.[0] as { message?: { parts?: Array<{ text?: string }> } } | undefined)?.message?.parts?.[0]?.text;

function arrange() {
  row.status = "pending_approval";
  gate.current = { xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID, inputSchema: SCHEMA };
  surface.current = FORM_FRAMES;
  surface.reads = [];
  storeMock.readAgentRunByTaskId.mockImplementation(async () => liveRun());
  storeMock.readAgentRunById.mockImplementation(async () => liveRun());
  storeMock.readAgentTemplateById.mockResolvedValue({
    id: RUN.templateId,
    packageName: "@example/zorbel-agent",
    sourceType: "internal",
    agentAuthPolicy: null,
  });
  storeMock.transitionRunStatus.mockImplementation(async (runId: string, from: string, to: string) => {
    if (row.status !== from) {
      throw new RunTransitionError({ code: "stale_from_status", runId, from: from as never, to: to as never });
    }
    row.status = to;
  });
  sendTask.mockImplementation(async () => ({ id: "task-next", contextId: RUN.a2aContextId, status: { state: "input-required" } }));
}

/** The run did not resume: no fence, no record, no send, the pause still open. */
function notResumed() {
  expect(fenceCalls()).toEqual([]);
  expect(storeMock.writeHitlPrompt).not.toHaveBeenCalled();
  expect(sendTask).not.toHaveBeenCalled();
  expect(row.status).toBe("pending_approval");
}

beforeAll(async () => {
  // The first call loads the whole road; it is not a case of its own.
  arrange();
  await approveReviewTaskInternal(TASK, RUN.runBy, buildSchemaFieldGatePayload({ schema: SCHEMA, next: { zorbel: "plinth" } })).catch(() => undefined);
}, 60_000);

beforeEach(() => {
  vi.clearAllMocks();
  arrange();
});

describe("cinatra#5649 — a form step's answer is checked on the server", () => {
  const answer = (next: Record<string, unknown>) => buildSchemaFieldGatePayload({ schema: SCHEMA, next, now: NOW });
  const refused: [string, unknown, string][] = [
    ["a required value missing", answer({ weight: 2 }), 'the answer to "Zorbel name" breaks its check: Required'],
    ["a bare approval", { approved: true }, 'the answer to "Zorbel name" breaks its check: Required'],
    ["no values at all", undefined, 'the answer to "Zorbel name" breaks its check: Required'],
    ["a text too short", answer({ zorbel: "p" }), 'the answer to "Zorbel name" breaks its check: Enter 2 to 12 characters.'],
    ["a text too long", answer({ zorbel: "a much too long plinth" }), 'the answer to "Zorbel name" breaks its check: Enter 2 to 12 characters.'],
    ["a number below its range", answer({ zorbel: "plinth", weight: 0.5 }), 'the answer to "Plinth weight" breaks its check: Enter a number from 1 to 9.'],
    ["a number above its range", answer({ zorbel: "plinth", weight: 12 }), 'the answer to "Plinth weight" breaks its check: Enter a number from 1 to 9.'],
    ["a number given as text", answer({ zorbel: "plinth", weight: "2" }), 'the answer to "Plinth weight" is not a number'],
    ["an address that is none", answer({ zorbel: "plinth", mail: "not an address" }), 'the answer to "Quill mail" breaks its check: Enter a valid email address.'],
    ["a yes/no given as text", answer({ zorbel: "plinth", keep: "yes" }), 'the answer to "Keep the plinth" is not a yes or no'],
    ["a resume text that is not the answer", { zorbel: "plinth", userResponse: "free text" }, "the answer is not of the shape the step asks for"],
  ];

  it.each(refused)("refuses %s before the claim, and the run does not resume", async (_why, values, reason) => {
    await expect(approveReviewTaskInternal(TASK, RUN.runBy, values)).rejects.toThrow(reason);
    notResumed();
    expect(surface.reads).toEqual([[RUN.id, TASK]]);
  });

  it("refuses an answer to a form surface whose step has no stored gate to judge it by", async () => {
    gate.current = null;
    await expect(approveReviewTaskInternal(TASK, RUN.runBy, { userResponse: "free text" })).rejects.toThrow(
      "the step's question cannot be read to check the answer",
    );
    notResumed();
  });

  it("refuses an answer when the frame log cannot be read and the stored schema takes a form surface", async () => {
    surface.current = "unreadable";
    await expect(approveReviewTaskInternal(TASK, RUN.runBy, { userResponse: "free text" })).rejects.toThrow(
      "the step's form cannot be read to check the answer",
    );
    notResumed();
  });

  it("a well-formed answer resumes the run once, with the resume text the generic schema form sends", async () => {
    const values = answer({ zorbel: "plinth", weight: 4, keep: false, mail: "quill@example.org" });
    await approveReviewTaskInternal(TASK, RUN.runBy, values);
    expect(sendTask).toHaveBeenCalledTimes(1);
    expect(fenceCalls()).toHaveLength(1);
    expect(sentText()).toBe(values.userResponse);
    expect(JSON.parse(String(values.userResponse))).toEqual({ zorbel: "plinth", weight: 4, keep: false, mail: "quill@example.org" });
  });

  it("a required text of spaces only is given, as the browser's check takes it, and the run resumes", async () => {
    await approveReviewTaskInternal(TASK, RUN.runBy, answer({ zorbel: "   ", weight: 4 }));
    expect(sendTask).toHaveBeenCalledTimes(1);
  });

  it("a step that published no form surface is not checked here: none, a surface that is no form, or an unreadable log for a schema that takes none", async () => {
    // None published: its own screen, a setup question, a schema the form does not draw.
    surface.current = null;
    await approveReviewTaskInternal(TASK, RUN.runBy, { userResponse: "free text" });
    expect(sendTask).toHaveBeenCalledTimes(1);
    vi.clearAllMocks();
    arrange();
    surface.current = TABLE_FRAMES;
    await approveReviewTaskInternal(TASK, RUN.runBy, { userResponse: "free text" });
    expect(sendTask).toHaveBeenCalledTimes(1);
    vi.clearAllMocks();
    arrange();
    gate.current = { xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID, inputSchema: { type: "object", properties: { tags: { type: "array", items: { type: "string" } } } } };
    surface.current = "unreadable";
    await approveReviewTaskInternal(TASK, RUN.runBy, { userResponse: "free text" });
    expect(sendTask).toHaveBeenCalledTimes(1);
  });
});

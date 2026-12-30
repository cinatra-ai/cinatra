/**
 * Agent-run A2A resume + WayFlow text-only user envelope contract.
 *
 * The HITL approval may submit `userResponse` as a JSON-stringified
 * envelope `{text: string, attachments?: LlmAttachmentRef[]}` to round-trip
 * artifact refs back into the agent run. The cinatra side passes this
 * payload through to the A2A sendTask as a TEXT-ONLY part — A2A messages
 * stay text-only by design. WayFlow then forwards body verbatim to
 * /api/llm-bridge; if WayFlow sets `body.user_envelope=true`, the bridge
 * opt-in parser extracts the embedded attachments.
 *
 * These tests assert the cinatra-side invariants:
 *   (a) sendTask.parts has a single text part.
 *   (b) the text content equals the userResponse envelope verbatim.
 *   (c) submittedValues parses the {text, attachments} JSON correctly.
 *   (d) the legacy plain-string userResponse path is unchanged.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

// cinatra#4150: every resume road reads the run's newest publish decision before it
// sends. This suite is about another question, so no publish decision holds its run.
vi.mock("../publish-decision-store", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  readLatestDecisionForRun: async () => null,
}));

type SendTaskInput = {
  message?: { parts?: Array<{ kind?: string; text?: string }> };
};
const sendTaskMock = vi.fn(async (_input: SendTaskInput) => ({
  id: "task-resume",
  status: { state: "completed" },
  contextId: "ctx-r1",
}));

// cinatra#2485 C: the install-scope run gate reads the agent_runs /
// agent_templates rows straight from the DB (no live Postgres in this suite).
// The gate's own behavior is proven in `agent-template-scope.test.ts`,
// `agent-run-scope-guard.test.ts` and `agent-run-scope-enforcement-wiring.test.ts`
// (which pins that THIS call site keeps its assertion).
// cinatra#4245: the resume road's pause claim always wins here.
vi.mock("../run-pause-claim", async (orig) => ({
  ...(await orig<typeof import("../run-pause-claim")>()),
  ...(await import("./pause-claim-test-fake")).pauseClaimFake,
}));
vi.mock("../agent-run-serde", async (orig) => ({
  ...(await orig<typeof import("../agent-run-serde")>()),
  assertAgentRunScopeAuthorized: vi.fn(async () => undefined),
  assertAgentRunDispatchAuthorized: vi.fn(async () => undefined),
}));

vi.mock("server-only", () => ({}));

const dbWrites: Array<{ op: string; table: string; set: unknown }> = [];
const dbMock = vi.hoisted(() => {
  const update = vi.fn((_table: unknown) => ({
    set: vi.fn((payload: unknown) => ({
      where: vi.fn(async () => {
        // captured via dbWrites in beforeEach scope below.
      }),
    })),
  }));
  return { update };
});
vi.mock("../db", () => ({
  db: dbMock,
  agentBuilderPool: { on: () => {}, listenerCount: () => 1 },
}));

vi.mock("@/lib/background-jobs", () => ({
  enqueueBackgroundJob: vi.fn(),
  BACKGROUND_JOB_NAMES: { AGENT_BUILDER_EXECUTION: "agent-builder-execution" },
}));

type WriteHitlPromptInput = {
  submittedValues?: { text?: string; attachments?: unknown };
};
const storeMock = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readAgentRunByTaskId: vi.fn(),
  // #1193: each resume leg mints + records its own per-run credential before the
  // blocking sendTask. Recording is ADDITIVE (earlier legs stay valid).
  setAgentRunTokenHash: vi.fn(async () => {}),
  readAgentTemplateById: vi.fn(),
  writeHitlPrompt: vi.fn(async (_input: { submittedValues?: unknown }) => undefined),
  // cinatra#3423: the answer CLAIMS the gate with one conditional transition
  // before it records anything or dispatches. This suite is about the envelope
  // on the wire, so the claim simply succeeds here — the race it settles has its
  // own suite (review-gate-decided-once-3423).
  transitionRunStatus: vi.fn(async () => undefined),
}));
vi.mock("../store", () => storeMock);
const storedGate = vi.hoisted(() => ({ current: null as null | { inputSchema: unknown; xRenderer: string } }));
vi.mock("../agent-run-hitl-prompts", () => ({
  readDurableHitlGateForContinue: async () => storedGate.current,
  captureHitlPromptForContinue: async (input: never) => {
    await storeMock.writeHitlPrompt(input); return "captured-prompt";
  },
  recordSuccessfulContinue: async () => {},
  continueBindingDigest: () => "", continueGateDigest: () => "",
}));

vi.mock("../wayflow-url", () => ({
  resolveWayflowUrl: vi.fn(() => "http://wayflow.test"),
  WAYFLOW_UNDICI_TIMEOUT_MS: 60_000,
  WAYFLOW_A2A_TIMEOUT_MS: 60_000,
  createWayflowFetch: () => globalThis.fetch,
}));

vi.mock("@cinatra-ai/a2a", () => ({
  createExternalA2AClient: vi.fn(async () => ({
    sendTask: sendTaskMock,
  })),
  // #1987 — the wayflow- resume mints answered-gate provenance (and re-asserts
  // the latest-task join key) before dispatch; stub both so the resume proceeds.
  rememberLatestWayflowGateTask: vi.fn(async () => {}),
  rememberAnsweredGateSubmission: vi.fn(async () => {}),
}));

// Avoid pulling the full execution graph for downstream state handling.
vi.mock("../execution", () => ({
  handleWayflowTaskState: vi.fn(async () => undefined),
  handleResumedLegTaskState: vi.fn(async () => undefined),
}));

// cinatra#1939 wave 2: the wayflow resume mints the resuming-principal
// authority (§2d) via resolveOrgRoleForUser. Stub only that membership read (a
// DB call) so the mint stays DB-free; sessionAuthorityFromResolvedRole remains
// the real (pure) function. Owner ruling 2026-07-26 (ruling 2): a non-member
// principal (resolveOrgRoleForUser → undefined) now fails closed.
vi.mock("@/lib/auth-session", async (orig) => ({
  ...(await orig<typeof import("@/lib/auth-session")>()),
  resolveOrgRoleForUser: vi.fn(async () => "member"),
}));

import { approveReviewTaskInternal } from "../review-task-actions";
import { liftRendererApprovalNote } from "../hitl-gate-submit";
import { resolveOrgRoleForUser } from "@/lib/auth-session";

const REF = {
  artifactId: "art-1",
  // The bridge user_envelope schema strictly requires
  // `representationRevisionId`. The envelope is
  // forwarded verbatim by WayFlow to /api/llm-bridge with
  // user_envelope=true, so this test fixture must mirror the bridge's
  // post-rename strict schema or the resume turn would 400 in prod.
  representationRevisionId: "ver-1",
  digest: "sha256:abc",
  mime: "application/pdf",
  originKind: "upload" as const,
  filename: "report.pdf",
};

function setupRun(): void {
  storeMock.readAgentRunByTaskId.mockResolvedValue({
    id: "run-r1",
    templateId: "tpl-int",
    status: "pending_approval",
    a2aContextId: "ctx-r1",
  });
  storeMock.readAgentTemplateById.mockResolvedValue({
    id: "tpl-int",
    packageName: "@example/outreach-agent",
    sourceType: "internal",
  });
}

describe("agent-run resume + WayFlow text-only envelope", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbWrites.length = 0;
    setupRun();
  });

  it("legacy plain-string userResponse: sendTask part text equals the string verbatim", async () => {
    await approveReviewTaskInternal("wayflow-task-r1", "actor-1", {
      userResponse: "approve",
    });
    expect(sendTaskMock).toHaveBeenCalledTimes(1);
    const call = sendTaskMock.mock.calls[0]?.[0] as unknown as {
      message?: { parts?: Array<{ kind?: string; text?: string }> };
    };
    expect(call?.message?.parts).toHaveLength(1);
    expect(call?.message?.parts?.[0]?.kind).toBe("text");
    expect(call?.message?.parts?.[0]?.text).toBe("approve");
  });

  it("envelope userResponse: sendTask STAYS text-only; text is the JSON envelope verbatim", async () => {
    const envelope = JSON.stringify({ text: "see attached", attachments: [REF] });
    await approveReviewTaskInternal("wayflow-task-r1", "actor-1", {
      userResponse: envelope,
    });
    expect(sendTaskMock).toHaveBeenCalledTimes(1);
    const call = sendTaskMock.mock.calls[0]?.[0] as unknown as {
      message?: { parts?: Array<{ kind?: string; text?: string }> };
    };
    // A2A invariant — exactly ONE text part, no file parts.
    expect(call?.message?.parts).toHaveLength(1);
    expect(call?.message?.parts?.[0]?.kind).toBe("text");
    expect(call?.message?.parts?.[0]?.text).toBe(envelope);
  });

  it.each([
    ["the named fields, without the files, when the stored question declares them", true],
    ["only the text when no question is stored", false],
  ])("envelope userResponse: writeHitlPrompt records %s", async (_what, isStored) => {
    storedGate.current = isStored
      ? { inputSchema: { type: "object", properties: { comment: { type: "string" } } }, xRenderer: "" } : null;
    const userResponse = JSON.stringify({ text: "see attached", attachments: [REF] });
    await approveReviewTaskInternal("wayflow-task-r1", "actor-1", { userResponse },
      undefined, undefined, undefined, undefined, { answeredFields: { comment: "see attached" } });
    storedGate.current = null;
    expect(storeMock.writeHitlPrompt).toHaveBeenCalledTimes(1);
    const arg = storeMock.writeHitlPrompt.mock.calls[0]?.[0] as unknown as { submittedValues?: unknown };
    expect(arg?.submittedValues).toEqual(isStored ? { comment: "see attached" } : { userResponse });
    expect(sendTaskMock.mock.calls[0]?.[0].message).toMatchObject({ parts: [{ kind: "text", text: userResponse }] });
  });

  it("bare approval (no userResponse, no note): sendTask text is the canonical marker", async () => {
    await approveReviewTaskInternal("wayflow-task-r1", "actor-1", undefined);
    expect(sendTaskMock).toHaveBeenCalledTimes(1);
    const call = sendTaskMock.mock.calls[0]?.[0] as unknown as {
      message?: { parts?: Array<{ kind?: string; text?: string }> };
    };
    expect(call?.message?.parts?.[0]?.text).toBe("[Approved by operator]");
  });

  // Owner ruling 2026-07-26 (ruling 2): cross-org run management is unsupported.
  // A resuming principal who is NOT a member of the run's org (resolveOrgRoleForUser
  // → undefined) fails closed BEFORE any WayFlow send — no non-member mint.
  it("non-member principal (ruling 2): refuses and dispatches NO WayFlow send", async () => {
    (resolveOrgRoleForUser as ReturnType<typeof vi.fn>).mockResolvedValueOnce(undefined);
    await expect(
      approveReviewTaskInternal("wayflow-task-r1", "actor-1", { userResponse: "approve" }),
    ).rejects.toThrow(/cross-org run management is unsupported/);
    expect(sendTaskMock).not.toHaveBeenCalled();
  });
});

// cinatra#5291: the resume payload is not rewritten by the name of one pack's step.
describe("a gate under the former list step's name", () => {
  it("gets no approval note built from its values", () => {
    expect(liftRendererApprovalNote("@cinatra-test/pack-agent:list-picker", { listIds: ["L1"] })).toBeNull();
  });
});

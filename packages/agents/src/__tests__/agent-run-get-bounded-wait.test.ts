/**
 * `agent_run_get` with a bounded wait (cinatra#6984).
 *
 * The store is replaced, so a "read" here is one call of `readAgentRunById`,
 * which is where the real store runs `enforceRunAccess`. The clock is Vitest's
 * fake one: no test sleeps.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AGENT_BUILDER_TOOL_META } from "../mcp/schemas";
import { AGENT_RUN_GET_MAX_WAIT_MS, AGENT_RUN_GET_MIN_WAIT_MS } from "../run-status";

const authSessionMock = vi.hoisted(() => ({
  getAuthSession: vi.fn(async (): Promise<unknown> => ({
    user: { id: "reader-1" },
    session: { activeOrganizationId: "org-1" },
  })),
  isPlatformAdmin: vi.fn(() => false),
  requireAuthSession: vi.fn(),
}));
vi.mock("@/lib/auth-session", () => authSessionMock);

const storeMock = vi.hoisted(() => ({ readAgentRunById: vi.fn() }));
vi.mock("../store", () => storeMock);

const authzMock = vi.hoisted(() => ({
  logAuditEvent: vi.fn(async () => undefined),
  POLICY_VERSION: "1.0",
  AuthzError: class extends Error {
    statusCode: number;
    reason: string;
    constructor({ statusCode, reason, message }: { statusCode: number; reason: string; message: string }) {
      super(message);
      this.statusCode = statusCode;
      this.reason = reason;
    }
  },
}));
vi.mock("@/lib/authz", () => authzMock);

const betterAuthDbMock = vi.hoisted(() => ({
  readTeamsForUser: vi.fn(async (): Promise<Array<{ id: string }>> => []),
  readProjectGrantsForUser: vi.fn(async () => []),
  readProjectsForUser: vi.fn(async () => []),
  readUserById: vi.fn(async () => null),
}));
vi.mock("@/lib/better-auth-db", () => betterAuthDbMock);

vi.mock("../auth-policy", () => ({ enforceRunAccess: vi.fn(async () => undefined) }));
vi.mock("../compiler", () => ({ compileWorkflow: vi.fn() }));
vi.mock("../wayflow-url", () => ({
  resolveWayflowUrl: vi.fn(),
  WAYFLOW_UNDICI_TIMEOUT_MS: 60_000,
  AGENT_RUN_TIMEOUT_MAX_SECONDS: 86_400,
}));
vi.mock("../verdaccio/client", () => ({
  deleteAgentPackageVersion: vi.fn(),
  deprecateAgentPackageVersion: vi.fn(),
  publishAgentPackage: vi.fn(),
  publishAgentPackageFromGitDir: vi.fn(),
}));
vi.mock("../verdaccio/publish-metadata", () => ({ derivePublishMetadataFromSnapshot: vi.fn() }));
vi.mock("../install-from-package", () => ({ installAgentFromPackage: vi.fn() }));
vi.mock("@cinatra-ai/registries", () => ({
  isSafePathSegment: () => true,
  assertSafePathSegment: () => undefined,
  listAgentPackages: vi.fn(),
}));
vi.mock("@cinatra-ai/skills", () => ({ upsertSkill: vi.fn(), parseFrontmatter: vi.fn() }));
vi.mock("../review-task-actions", () => ({ approveReviewTaskInternal: vi.fn() }));
vi.mock("../trigger-service", () => ({
  setRunTriggerForActor: vi.fn(),
  getRunTriggerForActor: vi.fn(),
  deleteRunTriggerForActor: vi.fn(),
}));
vi.mock("@cinatra-ai/objects", () => ({ createDeterministicObjectsClient: vi.fn(() => ({})) }));
vi.mock("../agent-runtime-mount", () => ({ resolveAgentRuntimeMountDir: vi.fn(), resolveDevExtensionSourceRoot: vi.fn() }));
vi.mock("../zip-helpers", () => ({ createZipBuffer: vi.fn() }));
vi.mock("../validate-agent-json", () => ({ validateOasAgentJson: vi.fn() }));
vi.mock("../oas-compiler", () => ({ compileOasAgentJson: vi.fn() }));
vi.mock("@/lib/background-jobs", () => ({
  enqueueBackgroundJob: vi.fn(async () => undefined),
  BACKGROUND_JOB_NAMES: { AGENT_BUILDER_EXECUTION: "agent_builder_execution" },
}));
vi.mock("@/lib/primitive-handlers", () => ({ collectAllPrimitiveHandlers: vi.fn(() => ({})) }));
vi.mock("@/lib/mcp-pagination", () => ({ decodeCursor: vi.fn(() => 0), buildListPage: vi.fn() }));

type Handler = (request: Record<string, unknown>) => Promise<unknown>;

const ACTOR = { userId: "reader-1", actorType: "human", source: "mcp" };

const run = (status: string) => ({ id: "run-1", templateId: "tpl-1", orgId: "org-1", status, error: null });

/** The statuses the reads answer in turn; the last one repeats. */
function readsAnswer(...statuses: string[]): void {
  let next = 0;
  storeMock.readAgentRunById.mockImplementation(async () => run(statuses[Math.min(next++, statuses.length - 1)]!));
}

const reads = () => storeMock.readAgentRunById.mock.calls.length;

let agentRunGet: Handler;

/** Starts one call and says whether it has answered yet. */
function call(input: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const state: { answered: boolean; answer?: unknown } = { answered: false };
  void agentRunGet({
    primitiveName: "agent_run_get",
    input: { runId: "run-1", ...input },
    actor: ACTOR,
    mode: "deterministic",
    ...extra,
  }).then((answer) => {
    state.answered = true;
    state.answer = answer;
  });
  return state;
}

beforeEach(async () => {
  vi.clearAllMocks();
  betterAuthDbMock.readTeamsForUser.mockResolvedValue([]);
  const { createAgentBuilderPrimitiveHandlers } = await import("../mcp/handlers");
  agentRunGet = (createAgentBuilderPrimitiveHandlers() as unknown as Record<string, Handler>)["agent_run_get"]!;
  vi.useFakeTimers();
  // The first import of the handlers is slow on a loaded machine.
}, 60_000);

afterEach(() => {
  vi.useRealTimers();
});

describe("agent_run_get bounded wait", { timeout: 30_000 }, () => {
  // red-first-pin: without waitMs the run is read once and answered at once
  it("without waitMs the run is read once and answered at once", async () => {
    readsAnswer("running");
    const state = call({});
    await vi.advanceTimersByTimeAsync(0);
    expect(state.answer).toEqual(run("running"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reads()).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  // red-first-pin: with waitMs an ended run is answered at once
  it("with waitMs an ended run is answered at once", async () => {
    for (const status of ["completed", "failed", "stopped"]) {
      storeMock.readAgentRunById.mockClear();
      readsAnswer(status);
      const state = call({ waitMs: 30_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(state.answer, status).toEqual(run(status));
      expect(reads(), status).toBe(1);
    }
  });

  // red-first-pin: with waitMs a run that already waits on a person is answered at once
  it("with waitMs a run that already waits on a person is answered at once", async () => {
    for (const status of ["pending_approval", "pending_input", "pending_trigger"]) {
      storeMock.readAgentRunById.mockClear();
      readsAnswer(status);
      const state = call({ waitMs: 30_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(state.answer, status).toEqual(run(status));
      expect(reads(), status).toBe(1);
    }
  });

  it("a run that ends during the wait is answered when it has ended", async () => {
    readsAnswer("queued", "running", "completed");
    const state = call({ waitMs: 30_000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(state.answered).toBe(false);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(state.answer).toEqual(run("completed"));
    expect(reads()).toBe(3);
  });

  it("a run that comes to wait on a person during the wait is answered then", async () => {
    readsAnswer("running", "pending_approval");
    const state = call({ waitMs: 30_000 });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(state.answer).toEqual(run("pending_approval"));
    expect(reads()).toBe(2);
  });

  it("a run that waits on a trigger is waited for, not answered as waiting on a person", async () => {
    for (const status of ["armed", "waiting_trigger"]) {
      readsAnswer(status);
      const state = call({ waitMs: 5_000 });
      await vi.advanceTimersByTimeAsync(4_999);
      expect(state.answered, status).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(state.answer, status).toEqual(run(status));
    }
  });

  it("a time that runs out is no error and answers with the status of that moment", async () => {
    const over = Date.now() + 5_000;
    storeMock.readAgentRunById.mockImplementation(async () => run(Date.now() < over ? "queued" : "running"));
    const state = call({ waitMs: 5_000 });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(state.answered).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.answer).toEqual(run("running"));
  });

  it("access withdrawn during the wait answers like an unreadable run, with one denial audit", async () => {
    let allowed = true;
    storeMock.readAgentRunById.mockImplementation(async () => {
      if (!allowed) {
        throw new authzMock.AuthzError({ statusCode: 403, reason: "forbidden", message: "Run access denied." });
      }
      return run("running");
    });
    const state = call({ waitMs: 30_000 });
    await vi.advanceTimersByTimeAsync(0);
    allowed = false;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(state.answer).toEqual({ error: "Run access denied." });
    expect(reads()).toBe(2);
    expect(authzMock.logAuditEvent).toHaveBeenCalledTimes(1);
    expect(authzMock.logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ decision: "denied", operation: "read", resourceId: "run-1" }),
    );
  });

  it("every read of a wait resolves the role hints anew and passes them to the access check", async () => {
    betterAuthDbMock.readTeamsForUser.mockResolvedValueOnce([{ id: "team-1" }]);
    readsAnswer("running", "completed");
    call({ waitMs: 30_000 });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(storeMock.readAgentRunById.mock.calls.map(([, actor, roles]) => [actor, roles?.teamIds])).toEqual([
      [ACTOR, ["team-1"]],
      [ACTOR, []],
    ]);
  });

  it("a caller that goes away ends its wait and no further read happens", async () => {
    readsAnswer("running");
    const caller = new AbortController();
    const state = call({ waitMs: 30_000 }, { signal: caller.signal });
    await vi.advanceTimersByTimeAsync(0);
    expect(state.answered).toBe(false);
    caller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(state.answer).toEqual(run("running"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reads()).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a waitMs above the maximum from an in-process caller is held to the maximum", async () => {
    readsAnswer("running");
    const state = call({ waitMs: 10 * AGENT_RUN_GET_MAX_WAIT_MS });
    await vi.advanceTimersByTimeAsync(AGENT_RUN_GET_MAX_WAIT_MS - 1);
    expect(state.answered).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.answer).toEqual(run("running"));
  });

  it("the tool takes waitMs as a whole number inside its bounds and says when to use it", () => {
    const meta = AGENT_BUILDER_TOOL_META["agent_run_get"]!;
    const takes = (waitMs?: number) => meta.inputSchema.safeParse({ runId: "run-1", waitMs }).success;
    expect([takes(), takes(AGENT_RUN_GET_MIN_WAIT_MS), takes(AGENT_RUN_GET_MAX_WAIT_MS)]).toEqual([true, true, true]);
    expect([takes(999), takes(AGENT_RUN_GET_MAX_WAIT_MS + 1), takes(1_500.5)]).toEqual([false, false, false]);
    expect(meta.description).toMatch(/started another agent[^.]*pass waitMs/);
  });
});

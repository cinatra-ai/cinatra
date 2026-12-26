// cinatra#5983 step 2: the dead-sender sweep's question to the flow runtime and how it hands the answer on. The
// statements against a real database, the take-over and the ordinary handler running for real are in
// dead-sender-sweep-5983.integration.test.ts; here the runtime's client and the handler are doubles, so each answer
// of the runtime can be named:
//   - a final state (completed or failed) of the very task and context the run names goes to the ordinary handler as
//     the runtime sent it, under the sweep's own token;
//   - "task not found" (the SDK's TaskNotFoundError, or its JSON-RPC code) ends the run failed with that reason;
//   - any other state, another task or context, or a runtime that cannot be reached ends it failed with its own reason;
//   - one run's error never stops the pass for the others.
import { beforeEach, describe, expect, it, vi } from "vitest";

const claims = vi.hoisted(() => ({
  takeOverDeadSend: vi.fn(),
  settlePauseSend: vi.fn(async () => "already-cleared"),
}));
vi.mock("../run-pause-claim", () => ({ ...claims, deadSendPredicate: () => undefined }));
const storeMock = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readAgentTemplateById: vi.fn(),
  transitionRunStatus: vi.fn(async () => undefined),
}));
vi.mock("../store", () => storeMock);
const candidates = vi.hoisted(() => ({ rows: [] as Array<{ runId: string; orgId: string | null; token: string | null }> }));
vi.mock("../db", () => {
  const query: Record<string, unknown> = {};
  query.from = () => query;
  query.where = () => query;
  query.limit = async () => candidates.rows;
  return { db: { select: () => query } };
});
vi.mock("../wayflow-url", () => ({ resolveWayflowUrl: () => "http://wayflow.test", createWayflowFetch: () => globalThis.fetch }));
const getTask = vi.hoisted(() => vi.fn());
const createClient = vi.hoisted(() => vi.fn());
vi.mock("@cinatra-ai/a2a", () => ({ createExternalA2AClient: createClient }));
const handleWayflowTaskState = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../execution", () => ({ handleWayflowTaskState }));

let sweep: typeof import("../run-dead-sender-sweep");

const RUN = { id: "run-1", orgId: "org-1", templateId: "tpl-1", status: "running", a2aTaskId: "task-1", a2aContextId: "ctx-1" };
const AUTH = { orgId: "org-1", can: () => true } as never;
const CANDIDATE = { runId: "run-1", orgId: "org-1", token: "tok-old" };

beforeEach(async () => {
  sweep = await import("../run-dead-sender-sweep");
  vi.clearAllMocks();
  candidates.rows = [];
  claims.takeOverDeadSend.mockResolvedValue({ kind: "taken", token: "tok-sweep" });
  storeMock.readAgentRunById.mockResolvedValue({ ...RUN });
  storeMock.readAgentTemplateById.mockResolvedValue({ packageName: "@example/flow", sourceType: "internal" });
  createClient.mockImplementation(async () => ({ getTask }));
});

describe("cinatra#5983 the runtime's answer about the run's task", () => {
  it.each(["completed", "failed"])("a %s state of the run's own task and context is final", async (state) => {
    getTask.mockResolvedValueOnce({ id: "task-1", contextId: "ctx-1", status: { state } });
    expect(await sweep.askFlowRuntime(RUN as never)).toEqual({ kind: "final", task: { id: "task-1", contextId: "ctx-1", status: { state } } });
    expect(getTask).toHaveBeenCalledWith("task-1", { signal: expect.any(AbortSignal) });
  });

  it.each([
    ["the task still waits for the answer", { id: "task-1", contextId: "ctx-1", status: { state: "input-required" } }],
    ["the task works", { id: "task-1", contextId: "ctx-1", status: { state: "working" } }],
    ["a state the handler would read as success", { id: "task-1", contextId: "ctx-1", status: { state: "canceled" } }],
    ["another context", { id: "task-1", contextId: "ctx-other", status: { state: "completed" } }],
    ["another task", { id: "task-other", contextId: "ctx-1", status: { state: "completed" } }],
  ])("%s is not final", async (_why, task) => {
    getTask.mockResolvedValueOnce(task);
    expect(await sweep.askFlowRuntime(RUN as never)).toEqual({ kind: "not-final" });
  });

  it("a task the runtime does not know (the SDK's error, or its JSON-RPC code)", async () => {
    getTask.mockRejectedValueOnce(Object.assign(new Error("Task not found"), { name: "TaskNotFoundError" }));
    expect(await sweep.askFlowRuntime(RUN as never)).toEqual({ kind: "unknown" });
    getTask.mockRejectedValueOnce({ errorResponse: { error: { code: -32001 } } });
    expect(await sweep.askFlowRuntime(RUN as never)).toEqual({ kind: "unknown" });
  });

  it("the whole probe is bounded: an agent-card discovery that never answers ends within the bound as 'could not be asked'", async () => {
    // Creating the client discovers the agent card before any task read; here that discovery never answers.
    let discoverySignal: AbortSignal | undefined;
    createClient.mockImplementationOnce((options: { signal?: AbortSignal }) => {
      discoverySignal = options.signal;
      return new Promise(() => undefined);
    });
    const started = Date.now();
    const answer = await Promise.race([
      sweep.askFlowRuntime(RUN as never, { timeoutMs: 50 }),
      new Promise((resolve) => setTimeout(() => resolve("still waiting after two seconds"), 2_000)),
    ]);
    expect(answer).toEqual({ kind: "unreachable" });
    expect(Date.now() - started).toBeLessThan(1_500);
    // The same bound aborts the discovery's own requests.
    expect(discoverySignal?.aborted).toBe(true);
  });

  it("a discovery that never answers ends the run with the 'could not be asked' reason", async () => {
    createClient.mockImplementationOnce(() => new Promise(() => undefined));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let outcome: unknown;
    try {
      outcome = await Promise.race([
        sweep.endDeadSend(CANDIDATE, AUTH, { askRuntime: (run) => sweep.askFlowRuntime(run, { timeoutMs: 50 }) }),
        new Promise((resolve) => setTimeout(() => resolve("still waiting after two seconds"), 2_000)),
      ]);
    } finally {
      warn.mockRestore();
    }
    expect(outcome).toBe("failed");
    expect(handleWayflowTaskState).toHaveBeenCalledWith(expect.objectContaining({
      task: expect.objectContaining({ status: { state: "failed", message: { parts: [{ kind: "text", text: sweep.DEAD_SEND_REASON.unreachable }] } } }),
    }));
  });

  it("a runtime that cannot be reached, or a template that names no flow", async () => {
    getTask.mockRejectedValueOnce(new TypeError("fetch failed"));
    expect(await sweep.askFlowRuntime(RUN as never)).toEqual({ kind: "unreachable" });
    storeMock.readAgentTemplateById.mockResolvedValueOnce(null);
    expect(await sweep.askFlowRuntime(RUN as never)).toEqual({ kind: "unreachable" });
  });
});

describe("cinatra#5983 one dead send", () => {
  it("clears the wait left by a dead automatic read without a failure notice", async () => {
    const { setRunWaitNotifier } = await import("../run-wait-notifier");
    const leave = vi.fn();
    const failure = vi.fn();
    setRunWaitNotifier({ onEnterHumanWait: vi.fn(), onLeaveHumanWait: leave, onHumanWaitFailed: failure });
    try {
      expect(await sweep.endDeadSend(CANDIDATE, AUTH, { askRuntime: async () => ({ kind: "unknown" }) })).toBe("failed");
      expect(leave).toHaveBeenCalledExactlyOnceWith({ runId: RUN.id });
      expect(failure).not.toHaveBeenCalled();
    } finally {
      setRunWaitNotifier(null);
    }
  });

  it("a final state goes to the ordinary handler as the runtime sent it, under the sweep's token", async () => {
    const task = { id: "task-1", contextId: "ctx-1", status: { state: "completed" }, history: [] };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect(await sweep.endDeadSend(CANDIDATE, AUTH, { askRuntime: async () => ({ kind: "final", task }) })).toBe("handed-final");
    } finally {
      warn.mockRestore();
    }
    expect(claims.takeOverDeadSend).toHaveBeenCalledWith(CANDIDATE, AUTH);
    expect(handleWayflowTaskState).toHaveBeenCalledWith(expect.objectContaining({
      runId: "run-1", fromStatus: "running", task, authority: AUTH, pauseClaimToken: "tok-sweep",
    }));
    expect(claims.settlePauseSend).toHaveBeenCalledWith({ runId: "run-1", orgId: "org-1", token: "tok-sweep" }, AUTH);
  });

  it.each(["unknown", "notFinal", "unreachable"] as const)("%s: the ordinary handler ends the run failed with a reason a person can read", async (which) => {
    const reason = sweep.DEAD_SEND_REASON[which];
    const kind = which === "notFinal" ? "not-final" : which;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect(await sweep.endDeadSend(CANDIDATE, AUTH, { askRuntime: async () => ({ kind }) })).toBe("failed");
    } finally {
      warn.mockRestore();
    }
    expect(handleWayflowTaskState).toHaveBeenCalledWith(expect.objectContaining({
      pauseClaimToken: "tok-sweep",
      task: { id: "task-1", contextId: "ctx-1", status: { state: "failed", message: { parts: [{ kind: "text", text: reason }] } } },
    }));
    expect(reason).not.toMatch(/run-1|task-1|ctx-1|tok/);
  });

  it("a run that names no task is failed by the fenced status edge itself", async () => {
    storeMock.readAgentRunById.mockResolvedValueOnce({ ...RUN, a2aTaskId: null });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect(await sweep.endDeadSend(CANDIDATE, AUTH, { askRuntime: async () => ({ kind: "not-final" }) })).toBe("failed");
    } finally {
      warn.mockRestore();
    }
    expect(handleWayflowTaskState).not.toHaveBeenCalled();
    expect(storeMock.transitionRunStatus).toHaveBeenCalledWith("run-1", "running", "failed",
      expect.objectContaining({ error: sweep.DEAD_SEND_REASON.notFinal, sendFence: { token: "tok-sweep" } }), AUTH);
  });

  it("a take-over that does not land asks nothing and writes nothing", async () => {
    claims.takeOverDeadSend.mockResolvedValueOnce({ kind: "alive" });
    const ask = vi.fn();
    expect(await sweep.endDeadSend(CANDIDATE, AUTH, { askRuntime: ask })).toBe("alive");
    expect(ask).not.toHaveBeenCalled();
    expect(handleWayflowTaskState).not.toHaveBeenCalled();
  });
});

describe("cinatra#5983 one pass of the sweep", () => {
  it("one run's error is logged by its name and counted; the others are still ended", async () => {
    candidates.rows = [
      { runId: "run-1", orgId: "org-1", token: "tok-a" },
      { runId: "run-2", orgId: "org-2", token: null },
    ];
    claims.takeOverDeadSend.mockRejectedValueOnce(new TypeError("db down at run-1"));
    storeMock.readAgentRunById.mockResolvedValue({ ...RUN, id: "run-2", orgId: "org-2" });
    const authorityFor = vi.fn((orgId: string) => ({ orgId }) as never);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const summary = await sweep.sweepDeadSenders({ authorityFor, askRuntime: async () => ({ kind: "unknown" }) });
      expect(summary).toEqual({ swept: 2, alive: 0, gone: 0, handedFinal: 0, failed: 1, errors: 1 });
      expect(error.mock.calls.flat().map(String).join("\n")).not.toMatch(/db down/);
    } finally {
      error.mockRestore();
      warn.mockRestore();
    }
    expect(authorityFor).toHaveBeenCalledWith("org-2");
  });
});

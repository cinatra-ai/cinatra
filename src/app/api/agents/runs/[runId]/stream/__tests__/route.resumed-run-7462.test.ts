// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAgUiRunStream } from "../../../../../../../../packages/agents/src/use-ag-ui-run-stream";
import { GET } from "../route";

const readAgentRunById = vi.fn();
const subscribeToRunStreamWithId = vi.fn();

vi.mock("@/lib/auth-session", () => ({
  requireAuthSession: async () => ({ user: { id: "user-self" }, session: { activeOrganizationId: "org-1" } }),
  isPlatformAdmin: () => false,
  resolveActorGrantsForUserInOrg: async () => ({ projectGrants: [], teamIds: [], orgRole: "member" }),
}));
vi.mock("@cinatra-ai/agents", () => ({
  readAgentRunById: (...args: unknown[]) => readAgentRunById(...args),
  deriveRecommendationHoldSnapshot: async () => ({ status: "unknown" }),
  declaresLifecycleInteraction: () => false,
  readRecommendationHoldFromEvent: () => null,
  buildRecommendationHoldRetirement: () => null,
  recommendationHoldThreadId: (run: { id: string }) => run.id,
}));
vi.mock("@cinatra-ai/agent-ui-protocol/server", () => ({
  subscribeToRunStreamWithId: (...args: unknown[]) => subscribeToRunStreamWithId(...args),
}));

const runId = "run-7462";
const question = { reviewTaskId: "task-moonbeam", xRenderer: "question", schema: { type: "object" }, values: {} };
const interrupt = { type: "INTERRUPT", ...question };
const stopped = { type: "RUN_FINISHED", status: "stopped" };

const started = { type: "RUN_STARTED" };
const completed = { type: "RUN_FINISHED", status: "completed" };
const failed = { type: "RUN_ERROR", message: "Frost" };

async function replay(events: { type: string }[] = [interrupt, stopped], lastId?: string) {
  const log = events.map((event, i) => ({ id: `${i + 1}-0`, event }));
  subscribeToRunStreamWithId.mockImplementation(async function* (_runId, { fromId }) {
    const start = log.findIndex(item => item.id === fromId) + 1;
    for (const item of log.slice(start)) {
      yield item;
      if (item.event.type === "RUN_FINISHED" || item.event.type === "RUN_ERROR") return;
    }
  });
  const response = await GET(new Request(`https://app.test/api/agents/runs/${runId}/stream`, {
    headers: lastId ? { "Last-Event-ID": lastId } : {},
  }), {
    params: Promise.resolve({ runId }),
  });
  return (await response.text()).split("\n").filter(line => line.startsWith("data: ")).map(line => line.slice(6));
}

beforeEach(() => {
  vi.clearAllMocks();
  readAgentRunById.mockReset();
  readAgentRunById.mockResolvedValue({ id: runId, status: "pending_approval" });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("replays the question and reads past the old stop even when publication failed", async () => {
  expect(await replay()).toEqual([JSON.stringify(interrupt)]);
  expect(subscribeToRunStreamWithId).toHaveBeenNthCalledWith(2, runId, {
    fromId: "2-0", signal: subscribeToRunStreamWithId.mock.calls[0][1].signal,
  });
});

it("also delivers the interrupt published after the old stop", async () => {
  const reopened = { ...interrupt, timestamp: 3 };
  expect(await replay([interrupt, stopped, reopened])).toEqual([JSON.stringify(interrupt), JSON.stringify(reopened)]);
});

it("rereads the row and delivers a live stop last", async () => {
  readAgentRunById
    .mockResolvedValueOnce({ id: runId, status: "running" })
    .mockResolvedValueOnce({ id: runId, status: "pending_approval" })
    .mockResolvedValueOnce({ id: runId, status: "stopped" });
  expect(await replay([interrupt, stopped])).toEqual([JSON.stringify(interrupt), JSON.stringify(stopped)]);
  expect(readAgentRunById).toHaveBeenCalledTimes(3);
  expect(readAgentRunById.mock.calls[2]).toEqual(readAgentRunById.mock.calls[0]);
  expect(readAgentRunById.mock.calls[1]).toEqual(readAgentRunById.mock.calls[0]);
});

// red-first-pin: 'stopped' 'sends' 'stopped'
// red-first-pin: 'pending_approval' 'sends' 'INTERRUPT'
// red-first-pin: 'running' 'sends' 'RUN_STARTED'
// red-first-pin: 'completed' 'sends' 'completed'
// red-first-pin: 'failed' 'sends' 'RUN_ERROR'
it.each([
  { status: "stopped", decision: "skips", name: "INTERRUPT", event: interrupt },
  { status: "stopped", decision: "skips", name: "RUN_STARTED", event: started },
  { status: "stopped", decision: "sends", name: "stopped", event: stopped },
  { status: "pending_approval", decision: "sends", name: "INTERRUPT", event: interrupt },
  { status: "pending_approval", decision: "skips", name: "stopped", event: stopped },
  { status: "running", decision: "sends", name: "RUN_STARTED", event: started },
  { status: "running", decision: "skips", name: "stopped", event: stopped },
  { status: "completed", decision: "sends", name: "completed", event: completed },
  { status: "failed", decision: "sends", name: "RUN_ERROR", event: failed },
])("$status $decision $name", async ({ status, decision, event }) => {
  readAgentRunById.mockResolvedValue({ id: runId, status });
  const next = status === "pending_approval" && event === stopped ? [interrupt] : [];
  const expected = decision === "sends" ? [event] : next;
  expect(await replay([event, ...next])).toEqual(expected.map(frame => JSON.stringify(frame)));
});

function openPage() {
  class Source {
    onmessage: ((event: MessageEvent<string>) => void) | null = null;
    addEventListener() {}
    close() {}
  }
  const source = new Source();
  vi.stubGlobal("EventSource", vi.fn(function () { return source; }));
  const { result } = renderHook(() => useAgUiRunStream(runId, { enabled: true, initialStatus: "pending_approval" }));
  function deliver(frames: string[]) {
    act(() => {
      for (const data of frames) source.onmessage?.(new MessageEvent("message", { data }));
    });
  }
  return { result, deliver };
}

it("keeps the seeded wait and its question when the hook receives the route's replay", async () => {
  const { result, deliver } = openPage();
  deliver(await replay());
  expect(result.current.status).toBe("pending_approval");
  expect(result.current.interruptContext).toEqual(question);
});

it("ignores a late question after the second stop and shows it only after another resume", async () => {
  const { result, deliver } = openPage();
  const reopened = { ...interrupt, timestamp: 3 };
  const late = { ...interrupt, timestamp: 5 };
  const log = [interrupt, stopped, reopened, stopped, late];
  const statuses = ["pending_approval", "stopped", "pending_approval", "stopped", "stopped"];
  let lastId: string | undefined;
  for (const [index, status] of statuses.entries()) {
    readAgentRunById.mockResolvedValue({ id: runId, status });
    const frames = await replay(log.slice(0, index + 1), lastId);
    deliver(frames);
    if (frames.length) lastId = `${index + 1}-0`;
    expect(result.current.status).toBe(status);
    if (index === 4) expect(frames).toEqual([]);
  }

  readAgentRunById.mockResolvedValue({ id: runId, status: "pending_approval" });
  const resumed = { ...interrupt, values: { answer: "Moonbeam" }, timestamp: 6 };
  deliver(await replay([...log, resumed], lastId));
  expect(result.current.status).toBe("pending_approval");
  expect(result.current.interruptContext).toEqual({ ...question, values: resumed.values });
});

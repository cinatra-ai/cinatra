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
const question = { reviewTaskId: "wayflow-task", xRenderer: "question", schema: { type: "object" }, values: {} };
const interrupt = { type: "INTERRUPT", ...question };
const stopped = { type: "RUN_FINISHED", status: "stopped" };

async function replay(events = [interrupt, stopped], stopLive = false) {
  const log = events.map((event, i) => ({ id: `${i + 1}-0`, event }));
  subscribeToRunStreamWithId.mockImplementation(async function* (_runId, { fromId }) {
    const start = log.findIndex(item => item.id === fromId) + 1;
    for (const item of log.slice(start)) {
      if (stopLive && item.event === stopped) readAgentRunById.mockResolvedValue({ id: runId, status: "stopped" });
      yield item;
      if (item.event.type === "RUN_FINISHED" || item.event.type === "RUN_ERROR") return;
    }
  });
  const response = await GET(new Request(`https://app.test/api/agents/runs/${runId}/stream`), {
    params: Promise.resolve({ runId }),
  });
  return (await response.text()).split("\n").filter(line => line.startsWith("data: ")).map(line => line.slice(6));
}

beforeEach(() => {
  vi.clearAllMocks();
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
  expect(await replay([interrupt, stopped], true)).toEqual([JSON.stringify(interrupt), JSON.stringify(stopped)]);
  expect(readAgentRunById).toHaveBeenCalledTimes(2);
  expect(readAgentRunById.mock.calls[1]).toEqual(readAgentRunById.mock.calls[0]);
});

it("keeps the seeded wait and its question when the hook receives the route's replay", async () => {
  const frames = await replay();
  class Source {
    onmessage: ((event: MessageEvent<string>) => void) | null = null;
    addEventListener() {}
    close() {}
  }
  const source = new Source();
  vi.stubGlobal("EventSource", vi.fn(function () { return source; }));
  const { result } = renderHook(() => useAgUiRunStream(runId, { enabled: true, initialStatus: "pending_approval" }));
  act(() => {
    for (const data of frames) source.onmessage?.(new MessageEvent("message", { data }));
  });
  expect(result.current.status).toBe("pending_approval");
  expect(result.current.interruptContext).toEqual(question);
});

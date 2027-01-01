// @vitest-environment jsdom
/**
 * cinatra#7462: a stop in the run's log that is older than the run's state is left out, and the log is read on behind it.
 * So a run that was resumed while its start could not be published still shows its question.
 */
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
const nextInterrupt = { type: "INTERRUPT", ...question, reviewTaskId: "task-sunrise" };
const stopped = { type: "RUN_FINISHED", status: "stopped" };
const started = { type: "RUN_STARTED" };
const completed = { type: "RUN_FINISHED", status: "completed" };

/** What the page gets of this log. Like the real reader, one reading ends at an end. */
async function replay(events: { type: string }[]) {
  const log = events.map((event, i) => ({ id: `${i + 1}-0`, event }));
  subscribeToRunStreamWithId.mockImplementation(async function* (_runId, { fromId }) {
    for (const item of log.slice(log.findIndex(({ id }) => id === fromId) + 1)) {
      yield item;
      if (item.event.type === "RUN_FINISHED" || item.event.type === "RUN_ERROR") return;
    }
  });
  const response = await GET(new Request(`https://app.test/api/agents/runs/${runId}/stream`), { params: Promise.resolve({ runId }) });
  return (await response.text()).split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)));
}
const inState = (status: string) => readAgentRunById.mockResolvedValue({ id: runId, status });

beforeEach(() => { readAgentRunById.mockReset(); subscribeToRunStreamWithId.mockReset(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it.each([
  ["pending_approval", [interrupt, stopped], [interrupt]],
  ["pending_approval", [interrupt, stopped, started, interrupt], [interrupt, started, interrupt]],
  // An answer came before the resume could write its start: the log names the next question alone.
  ["pending_approval", [interrupt, stopped, nextInterrupt], [interrupt, nextInterrupt]],
  ["running", [started, stopped], [started]],
  ["completed", [started, stopped, completed], [started, completed]],
  ["stopped", [started, interrupt, stopped], [started, interrupt, stopped]],
])("a run that is %s: of %j the page gets %j", async (status, log, sent) => {
  inState(status);
  expect(await replay(log)).toEqual(sent);
});

it("sends the stop of a run that was stopped while the page reads", async () => {
  readAgentRunById.mockResolvedValueOnce({ id: runId, status: "pending_approval" }).mockResolvedValueOnce({ id: runId, status: "stopped" });
  expect(await replay([interrupt, stopped])).toEqual([interrupt, stopped]);
  expect(readAgentRunById.mock.calls[1]).toEqual(readAgentRunById.mock.calls[0]);
});

it("a loaded page shows the question of a run that waits again when nothing of its resume reached the log", async () => {
  const source = { onmessage: null as ((event: MessageEvent<string>) => void) | null, addEventListener() {}, close() {} };
  vi.stubGlobal("EventSource", vi.fn(function () { return source; }));
  inState("pending_approval");
  const { result } = renderHook(() => useAgUiRunStream(runId, { enabled: true, initialStatus: "pending_approval" }));
  const frames = await replay([started, interrupt, stopped]);
  act(() => frames.forEach((frame, i) => source.onmessage?.(new MessageEvent("message", { data: JSON.stringify(frame), lastEventId: `${i + 1}-0` }))));
  expect(result.current).toMatchObject({ status: "pending_approval", interruptContext: question });
});

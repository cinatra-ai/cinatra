// cinatra#7964: an agent that an answer started is kept with that answer.
// `src/lib/__tests__/started-agent-7964.integration.test.ts` drives the whole road.
import { beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({ changeEndedAnswer: vi.fn(), noteRanTool: vi.fn() }));
vi.mock("@/lib/assistant-answer-store", () => store);
// The runtime of the assistant: only its list of hidden tools is asked.
vi.mock("@/lib/assistant-runtime/runtime", () => ({
  isHiddenTool: (name: string, steps: Map<string, { hidden: boolean | null }>) => steps.get(name)?.hidden ?? name === "agent_run_list",
}));
vi.mock("node:timers/promises", () => {
  const wait = async () => {};
  return { setTimeout: wait, default: { setTimeout: wait } };
});

// Loaded here, so a missing module is a failed test and not a file that does not load.
const { keepStartedAgent, keepWhatRan, withStartedAgent } = (await import("@/lib/assistant-runtime/started-agent")
  .catch(() => ({}))) as typeof import("@/lib/assistant-runtime/started-agent");

const result = (value: unknown) => ({ content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }] });
const agent = { kind: "agent_run", toolCallId: "started-r-9", runId: "r-9" };
const call = { type: "tool_call", id: "started-r-9", name: "agent_run" };
const end = { type: "tool_result", id: "started-r-9", name: "agent_run" };

describe("an agent that an answer started", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    store.changeEndedAnswer.mockResolvedValue(true);
    expect(withStartedAgent, "a started agent is added to its answer").toBeTypeOf("function");
  });

  it("is added behind the text of the answer", () => {
    const text = { type: "text", text: "I start it." };
    expect(withStartedAgent({ format: "assistant-turn-v1", content: "I start it.", parts: [text] }, "agent_run", "r-9"))
      .toEqual({ format: "assistant-turn-v1", content: "I start it.", parts: [text, call, end], dataParts: [agent] });
  });

  it("is all of an answer that has nothing else", () => {
    expect(withStartedAgent(null, "agent_run", "r-9"))
      .toEqual({ format: "assistant-turn-v1", role: "assistant", content: "", parts: [call, end], dataParts: [agent] });
  });

  it("finishes the call that the answer had already begun", () => {
    const parts = [
      { type: "tool_call", id: "c-1", name: "agent_run" }, { type: "tool_result", id: "c-1", name: "agent_run" },
      { type: "tool_call", id: "c-2", name: "agent_run" },
    ];
    expect(withStartedAgent({ parts }, "agent_run", "r-9")).toEqual({
      parts: [...parts, { type: "tool_result", id: "c-2", name: "agent_run" }], dataParts: [{ ...agent, toolCallId: "c-2" }],
    });
  });

  it("keeps the lists in step that have one entry for each card", () => {
    const view = { viewType: "v", ref: "x" };
    expect(withStartedAgent({ parts: [], dataParts: [view], dataPartSlots: ["c-1"] }, "agent_run", "r-9"))
      .toMatchObject({ dataParts: [view, agent], dataPartSlots: ["c-1", null] });
  });

  it("is not added twice", () => {
    expect(withStartedAgent({ parts: [], dataParts: [{ kind: "agent_run", toolCallId: "c-1", runId: "r-9" }] }, "agent_run", "r-9")).toBeNull();
  });

  it("waits for the end of the answer, and tries again after an error", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    store.changeEndedAnswer.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error("database away"));
    await keepStartedAgent("r-1", "agent_named_start", result({ runId: "r-9" }));
    expect(store.changeEndedAnswer.mock.calls.map(([runId]) => runId)).toEqual(["r-1", "r-1", "r-1"]);
    expect(store.changeEndedAnswer.mock.calls[0]![1](null)).toMatchObject({ dataParts: [agent] });
    expect(said).toHaveBeenCalledOnce();
    said.mockRestore();
  });

  it("does nothing for another tool, or for a start that failed", async () => {
    await keepStartedAgent("r-1", "agent_run_get", result({ runId: "r-9" }));
    await keepStartedAgent("r-1", "agent_run", result({ error: "not allowed" }));
    await keepStartedAgent("r-1", "agent_run", result("not json"));
    await keepStartedAgent("r-1", "agent_run", undefined);
    expect(store.changeEndedAnswer).not.toHaveBeenCalled();
  });
});

describe("another tool that an answer called", () => {
  const noted = () => store.noteRanTool.mock.calls.map(([runId, { id, ...tool }]) => [runId, id.startsWith("ran-"), tool]);
  beforeEach(() => {
    vi.clearAllMocks();
    expect(keepWhatRan, "the server keeps what ran").toBeTypeOf("function");
  });

  it("is noted by its name and its end, without its result", async () => {
    await keepWhatRan("r-1", "save_it", result("saved, and a secret"));
    await keepWhatRan("r-1", "save_it", { ...result("no right"), isError: true });
    expect(noted()).toEqual([["r-1", true, { name: "save_it" }], ["r-1", true, { name: "save_it", failed: true }]]);
    expect(new Set(store.noteRanTool.mock.calls.map(([, { id }]) => id)).size).toBe(2);
  });

  it("is not noted when the chat shows no step for it", async () => {
    await keepWhatRan("r-1", "agent_run_list", result([]));
    await keepWhatRan("r-1", "save_it", result("saved"), true);
    expect(store.noteRanTool).not.toHaveBeenCalled();
    await keepWhatRan("r-1", "agent_run_list", result([]), false);
    expect(noted()).toEqual([["r-1", true, { name: "agent_run_list" }]]);
  });

  it("is noted when an agent did not start, and an agent that runs is kept as an agent", async () => {
    store.changeEndedAnswer.mockResolvedValue(true);
    await keepWhatRan("r-1", "agent_run", result({ error: "not allowed" }));
    expect([noted(), store.changeEndedAnswer.mock.calls.length]).toEqual([[["r-1", true, { name: "agent_run" }]], 0]);
    await keepWhatRan("r-1", "agent_run", result({ runId: "r-9" }));
    expect([noted().length, store.changeEndedAnswer.mock.calls.length]).toEqual([1, 1]);
  });
});

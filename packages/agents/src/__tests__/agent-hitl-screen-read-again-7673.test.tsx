// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Input } from "@/components/ui/input";
import { AgentHitlScreenCard, useAgentHitlScreenState } from "../agent-hitl-screen-card";
import { fieldRendererRegistry } from "../field-renderer-registry";
import { LifecycleCardSurfaceProvider, type LifecycleCardAuth } from "../lifecycle-card-runtime";

const read = vi.fn();
vi.mock("../agent-hitl-screen-actions", () => ({
  getAgentHitlScreenStateAction: () => read(),
}));
vi.mock("../server-actions", () => ({
  getFieldRendererContextForAgentBuilderAction: async () => ({ connectedApps: [] }),
}));
vi.mock("../hitl-actions", () => ({ approveReviewTask: vi.fn(), rejectReviewTask: vi.fn() }));

const asking = {
  state: "asking",
  runId: "run-7673",
  screenRef: null,
  gate: {
    reviewTaskId: "task-7673",
    xRenderer: "text",
    inputSchema: { type: "string" },
    currentValues: {},
    fieldName: "answer",
  },
};
const none = { state: "none" };
const fields = '[data-conformance-id="hitl-screen-fields"] input';

function card(wireRef: string | null = "task-7673") {
  return (
    <LifecycleCardSurfaceProvider host="chat_thread">
      <AgentHitlScreenCard runId={asking.runId} wireRef={wireRef} />
    </LifecycleCardSurfaceProvider>
  );
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  read.mockReset();
  fieldRendererRegistry.register({
    id: "test-answer",
    priority: 90,
    condition: (_field, _schema, context) => context.xRenderer === asking.gate.xRenderer,
    renderer: () => <Input name="answer" />,
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  fieldRendererRegistry.clear();
  vi.useRealTimers();
});

it.each(["error", "none"])("shows the form after an initial %s and stops reading", async (first) => {
  read.mockResolvedValue(asking);
  if (first === "error") read.mockRejectedValueOnce(new Error("offline"));
  else read.mockResolvedValueOnce(none);
  const { container } = render(card());
  await advance(2999);
  expect(read).toHaveBeenCalledTimes(1);
  expect(container.innerHTML).toBe("");
  await advance(1);
  expect(container.querySelector(fields)).not.toBeNull();
  await advance(30000);
  expect(read).toHaveBeenCalledTimes(2);
});

it.each(["error", "none"])("stays empty after six reads returning %s", async (answer) => {
  if (answer === "error") read.mockRejectedValue(new Error("offline"));
  else read.mockResolvedValue(none);
  const { container } = render(card());
  await advance(15000);
  expect(read).toHaveBeenCalledTimes(6);
  await advance(30000);
  expect(read).toHaveBeenCalledTimes(6);
  expect(container.innerHTML).toBe("");
});

it("keeps the mounted form through six failed reads", async () => {
  read.mockResolvedValueOnce(asking).mockRejectedValue(new Error("offline"));
  const { container, rerender } = render(card());
  await advance(0);
  const form = container.querySelector(fields);
  expect(form).not.toBeNull();
  rerender(card("next"));
  await advance(30000);
  expect(read).toHaveBeenCalledTimes(7);
  expect(container.querySelector(fields)).toBe(form);
});

it("cancels retries when the signal clears and reads once for a null signal", async () => {
  read.mockResolvedValue(none);
  const { rerender } = render(card());
  await advance(3000);
  expect(read).toHaveBeenCalledTimes(2);
  rerender(card(null));
  await advance(30000);
  expect(read).toHaveBeenCalledTimes(3);
});

it("waits for the read to finish and cancels the next wait on unmount", async () => {
  const pending = Promise.withResolvers<typeof none>();
  read.mockReturnValueOnce(pending.promise).mockResolvedValue(none);
  const { unmount } = render(card());
  await advance(6000);
  expect(read).toHaveBeenCalledTimes(1);
  pending.resolve(none);
  await advance(3000);
  expect(read).toHaveBeenCalledTimes(2);
  unmount();
  await advance(30000);
  expect(read).toHaveBeenCalledTimes(2);
});

it("waits for an open repeated read when the window gets the focus", async () => {
  const pending = Promise.withResolvers<typeof none>();
  read.mockResolvedValueOnce(none).mockReturnValueOnce(pending.promise).mockResolvedValue(asking);
  const { container } = render(card());
  await advance(3000);
  expect(read).toHaveBeenCalledTimes(2);
  fireEvent.focus(window);
  fireEvent.focus(window);
  await advance(30000);
  expect(read).toHaveBeenCalledTimes(2);
  pending.resolve(none);
  await advance(0);
  expect(read).toHaveBeenCalledTimes(3);
  expect(container.querySelector(fields)).not.toBeNull();
});

it("waits for an open read when a new signal comes", async () => {
  const pending = Promise.withResolvers<typeof none>();
  read.mockReturnValueOnce(pending.promise).mockResolvedValue(asking);
  const { container, rerender } = render(card());
  await advance(0);
  rerender(card("next"));
  await advance(30000);
  expect(read).toHaveBeenCalledTimes(1);
  pending.resolve(none);
  await advance(0);
  expect(read).toHaveBeenCalledTimes(2);
  expect(container.querySelector(fields)).not.toBeNull();
});

it("reads once per focus after the five further reads are used up", async () => {
  read.mockResolvedValue(none);
  render(card());
  await advance(30000);
  expect(read).toHaveBeenCalledTimes(6);
  fireEvent.focus(window);
  await advance(30000);
  expect(read).toHaveBeenCalledTimes(7);
  fireEvent.focus(window);
  await advance(30000);
  expect(read).toHaveBeenCalledTimes(8);
});

it("goes on with the reads that are left after a focus", async () => {
  read.mockResolvedValue(none);
  render(card());
  await advance(6000);
  expect(read).toHaveBeenCalledTimes(3);
  fireEvent.focus(window);
  await advance(30000);
  // The first read, five further reads and the one of the focus.
  expect(read).toHaveBeenCalledTimes(7);
});

it("does not use up a further read that a focus came before", async () => {
  read.mockResolvedValue(none);
  render(card());
  for (let i = 0; i < 6; i += 1) {
    await advance(1000);
    fireEvent.focus(window);
  }
  await advance(0);
  expect(read).toHaveBeenCalledTimes(7);
  await advance(30000);
  expect(read).toHaveBeenCalledTimes(12);
});

it("gives a new signal its own five further reads", async () => {
  read.mockResolvedValue(none);
  const { rerender } = render(card());
  await advance(30000);
  expect(read).toHaveBeenCalledTimes(6);
  rerender(card("next"));
  await advance(30000);
  expect(read).toHaveBeenCalledTimes(12);
});

it("gives another run its own five further reads, also under the same reference", async () => {
  read.mockResolvedValue(none);
  const { rerender } = renderHook(
    ({ runId }) => useAgentHitlScreenState({ runId, wireRef: "task-7673", reloadToken: 0, auth: null }),
    { initialProps: { runId: asking.runId } },
  );
  await advance(30000);
  expect(read).toHaveBeenCalledTimes(6);
  rerender({ runId: "another-run" });
  await advance(30000);
  expect(read).toHaveBeenCalledTimes(12);
});

it("counts a signal that was cleared and comes again as a new one", async () => {
  read.mockResolvedValue(none);
  const { rerender } = render(card());
  await advance(30000);
  expect(read).toHaveBeenCalledTimes(6);
  rerender(card(null));
  await advance(30000);
  expect(read).toHaveBeenCalledTimes(7);
  rerender(card());
  await advance(30000);
  expect(read).toHaveBeenCalledTimes(13);
});

it("gives the same signal no new further reads after a reload", async () => {
  read.mockResolvedValue(none);
  const { rerender } = renderHook(
    ({ reloadToken }) =>
      useAgentHitlScreenState({ runId: asking.runId, wireRef: "task-7673", reloadToken, auth: null }),
    { initialProps: { reloadToken: 0 } },
  );
  await advance(30000);
  expect(read).toHaveBeenCalledTimes(6);
  rerender({ reloadToken: 1 });
  await advance(30000);
  expect(read).toHaveBeenCalledTimes(7);
});

it("gives the same signal no new further reads with a renewed credential", async () => {
  const sent = vi.fn(async () => new Response(JSON.stringify(none), { status: 200 }));
  vi.stubGlobal("fetch", sent);
  const credential = (): LifecycleCardAuth => ({ headers: () => ({}), credentials: "omit" });
  const { rerender } = renderHook(
    ({ auth }) =>
      useAgentHitlScreenState({ runId: asking.runId, wireRef: "task-7673", reloadToken: 0, auth }),
    { initialProps: { auth: credential() } },
  );
  await advance(30000);
  expect(sent).toHaveBeenCalledTimes(6);
  rerender({ auth: credential() });
  await advance(30000);
  expect(sent).toHaveBeenCalledTimes(7);
});

// True before the change too, when both reads were sent at once.
// red-first-pin: throws away the late answer of an outdated read
it("throws away the late answer of an outdated read", async () => {
  fieldRendererRegistry.register({
    id: "test-outdated",
    priority: 90,
    condition: (_field, _schema, context) => context.xRenderer === "outdated",
    renderer: () => <Input name="outdated" />,
  });
  const older = Promise.withResolvers<typeof asking>();
  const newer = Promise.withResolvers<typeof asking>();
  read.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
  const { container, rerender } = render(card());
  await advance(0);
  rerender(card("next"));
  older.resolve({ ...asking, gate: { ...asking.gate, xRenderer: "outdated" } });
  await advance(0);
  // The newer read is open now, and the form of the older one is not shown.
  expect(read).toHaveBeenCalledTimes(2);
  expect(container.innerHTML).toBe("");
  newer.resolve(asking);
  await advance(0);
  expect(container.querySelector(fields)?.getAttribute("name")).toBe("answer");
});

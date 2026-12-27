// @vitest-environment jsdom

import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Input } from "@/components/ui/input";
import { AgentHitlScreenCard } from "../agent-hitl-screen-card";
import { fieldRendererRegistry } from "../field-renderer-registry";
import { LifecycleCardSurfaceProvider } from "../lifecycle-card-runtime";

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

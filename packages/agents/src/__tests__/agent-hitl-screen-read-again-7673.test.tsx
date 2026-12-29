// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Input } from "@/components/ui/input";
import { AgentHitlScreenCard, useAgentHitlScreenState, type AgentHitlScreenCarrier } from "../agent-hitl-screen-card";
import { approveReviewTask } from "../hitl-actions";
import { fieldRendererRegistry } from "../field-renderer-registry";
import { LifecycleCardSurfaceProvider, type LifecycleCardAuth } from "../lifecycle-card-runtime";

const read = vi.fn();
vi.mock("../agent-hitl-screen-actions", () => ({
  getAgentHitlScreenStateAction: (input: { runId: string }) => read(input),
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

function card(wireRef: string | null = "task-7673", carrier?: AgentHitlScreenCarrier) {
  return (
    <LifecycleCardSurfaceProvider host="chat_thread">
      <AgentHitlScreenCard runId={asking.runId} wireRef={wireRef} carrier={carrier} />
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

it("keeps the form of the signal before through six failed reads of a new signal", async () => {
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

// True before the change too, when nothing was repeated.
// red-first-pin: does not repeat a failed read while the form of this signal is on the screen
it("does not repeat a failed read while the form of this signal is on the screen", async () => {
  // A repeat would answer "nothing" here and take the form away.
  read.mockResolvedValueOnce(asking).mockRejectedValueOnce(new Error("offline")).mockResolvedValue(none);
  const { container } = render(card());
  await advance(0);
  const form = container.querySelector(fields);
  expect(form).not.toBeNull();
  fireEvent.focus(window);
  await advance(30000);
  expect(read).toHaveBeenCalledTimes(2);
  expect(container.querySelector(fields)).toBe(form);
});

it("reads again for a new signal when the card was moved with the form of the signal before", async () => {
  const carrier: AgentHitlScreenCarrier = { current: null };
  read.mockResolvedValueOnce(asking).mockRejectedValueOnce(new Error("offline")).mockResolvedValue(none);
  const before = render(card("task-7673", carrier));
  await advance(0);
  before.unmount();
  const { container } = render(card("next", carrier));
  await advance(2999);
  // The form comes along, and the first read of the new signal failed.
  expect(container.querySelector(fields)).not.toBeNull();
  expect(read).toHaveBeenCalledTimes(2);
  await advance(1);
  expect(read).toHaveBeenCalledTimes(3);
  expect(container.querySelector(fields)).toBeNull();
});

it("keeps the older signal with the form through a second move", async () => {
  const carrier: AgentHitlScreenCarrier = { current: null };
  read.mockResolvedValueOnce(asking).mockRejectedValue(new Error("offline"));
  const first = render(card("task-7673", carrier));
  await advance(0);
  first.unmount();
  const second = render(card("next", carrier));
  await advance(30000);
  expect(read).toHaveBeenCalledTimes(7);
  second.unmount();
  const { container } = render(card("next", carrier));
  await advance(30000);
  expect(read).toHaveBeenCalledTimes(13);
  expect(container.querySelector(fields)).not.toBeNull();
});

// True before the change too, when nothing was repeated.
// red-first-pin: does not repeat a failed read of a card that was moved with the form of the same signal
it("does not repeat a failed read of a card that was moved with the form of the same signal", async () => {
  const carrier: AgentHitlScreenCarrier = { current: null };
  read.mockResolvedValueOnce(asking).mockRejectedValueOnce(new Error("offline")).mockResolvedValue(none);
  const before = render(card("task-7673", carrier));
  await advance(0);
  before.unmount();
  const { container } = render(card("task-7673", carrier));
  await advance(30000);
  expect(read).toHaveBeenCalledTimes(2);
  expect(container.querySelector(fields)).not.toBeNull();
});

/** A form that hands its value on, and the form after it. */
const typed = { ...asking, gate: { ...asking.gate, xRenderer: "typed" } };
const next = { ...asking, gate: { ...asking.gate, xRenderer: "next" } };

function registerTypedForms() {
  vi.mocked(approveReviewTask).mockResolvedValue({ ok: true } as never);
  fieldRendererRegistry.register({
    id: "test-next",
    priority: 90,
    condition: (_field, _schema, context) => context.xRenderer === "next",
    renderer: () => <Input name="next" />,
  });
  fieldRendererRegistry.register({
    id: "test-typed",
    priority: 90,
    condition: (_field, _schema, context) => context.xRenderer === "typed",
    renderer: ({ onChange }) => <Input name="typed" onChange={(event) => onChange(event.target.value)} />,
  });
}

async function typeAndSend(container: HTMLElement) {
  fireEvent.change(container.querySelector(fields)!, { target: { value: "my answer" } });
  await advance(0);
  const press = container.querySelector('[data-action="submit-hitl-screen"]');
  expect(press, "the card draws its Continue").not.toBeNull();
  const before = vi.mocked(approveReviewTask).mock.calls.length;
  fireEvent.click(press!);
  await advance(500);
  expect(vi.mocked(approveReviewTask)).toHaveBeenCalledTimes(before + 1);
}

it("reads again after the card's own answer, until the next form comes", async () => {
  registerTypedForms();
  read.mockResolvedValueOnce(typed).mockResolvedValueOnce(none).mockResolvedValue(next);
  const { container } = render(card());
  await advance(0);
  await typeAndSend(container);
  expect(read).toHaveBeenCalledTimes(2);
  expect(container.querySelector(fields)).toBeNull();
  await advance(3000);
  expect(read).toHaveBeenCalledTimes(3);
  expect(container.querySelector(fields)?.getAttribute("name")).toBe("next");
});

it("reads on after the card's own answer when a read fails after the form has gone", async () => {
  registerTypedForms();
  read
    .mockResolvedValueOnce(typed)
    .mockResolvedValueOnce(none)
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue(next);
  const { container } = render(card());
  await advance(0);
  await typeAndSend(container);
  await advance(6000);
  expect(read).toHaveBeenCalledTimes(4);
  expect(container.querySelector(fields)?.getAttribute("name")).toBe("next");
});

// True before the change too, when nothing was repeated.
// red-first-pin: does not repeat a failed read after the card's own answer
it("does not repeat a failed read after the card's own answer", async () => {
  registerTypedForms();
  read.mockResolvedValueOnce(typed).mockRejectedValueOnce(new Error("offline")).mockResolvedValue(none);
  const { container } = render(card());
  await advance(0);
  await typeAndSend(container);
  await advance(30000);
  expect(read).toHaveBeenCalledTimes(2);
  expect(container.querySelector(fields)?.getAttribute("name")).toBe("typed");
});

// True before the change too, when nothing was repeated.
// red-first-pin: does not repeat a failed read after an answer to the form of the signal before
it("does not repeat a failed read after an answer to the form of the signal before", async () => {
  registerTypedForms();
  read
    .mockResolvedValueOnce(typed)
    .mockRejectedValueOnce(new Error("offline"))
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue(none);
  const { container, rerender } = render(card());
  await advance(0);
  rerender(card("next"));
  await advance(0);
  expect(read).toHaveBeenCalledTimes(2);
  await typeAndSend(container);
  expect(read).toHaveBeenCalledTimes(3);
  await advance(30000);
  // A repeat would answer "nothing" here and take the answered form away.
  expect(read).toHaveBeenCalledTimes(3);
  expect(container.querySelector(fields)?.getAttribute("name")).toBe("typed");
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

it("starts one new round of at most six reads with a focus after the limit", async () => {
  read.mockResolvedValue(none);
  render(card());
  await advance(30000);
  expect(read).toHaveBeenCalledTimes(6);
  fireEvent.focus(window);
  await advance(60000);
  expect(read).toHaveBeenCalledTimes(12);
});

it("ends the round before with a focus, so two rounds never run together", async () => {
  read.mockResolvedValue(none);
  render(card());
  await advance(7000);
  expect(read).toHaveBeenCalledTimes(3);
  fireEvent.focus(window);
  await advance(2999);
  // The next read of the round before was due 2 seconds after the focus.
  expect(read).toHaveBeenCalledTimes(4);
  await advance(60000);
  expect(read).toHaveBeenCalledTimes(9);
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
  expect(read.mock.calls.map(([input]) => input.runId)).toEqual([
    ...Array(6).fill(asking.runId),
    ...Array(6).fill("another-run"),
  ]);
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

it("gives a run and a signal that were cleared together their full round when they come again", async () => {
  read.mockResolvedValue(none);
  const shown = { runId: asking.runId, wireRef: "task-7673" as string | null };
  const { rerender } = renderHook(
    (props: typeof shown) => useAgentHitlScreenState({ ...props, reloadToken: 0, auth: null }),
    { initialProps: shown },
  );
  await advance(30000);
  expect(read).toHaveBeenCalledTimes(6);
  rerender({ runId: "", wireRef: null });
  await advance(30000);
  expect(read).toHaveBeenCalledTimes(6);
  rerender(shown);
  await advance(30000);
  expect(read).toHaveBeenCalledTimes(12);
});

it("ends a request of the widget that hangs, so a focus reads at once", async () => {
  const order: string[] = [];
  const sent = vi
    .fn()
    .mockImplementationOnce((_path: string, init: RequestInit) => {
      order.push("first sent");
      return new Promise((_resolve, reject) =>
        init.signal?.addEventListener("abort", () => {
          order.push("first ended");
          reject(new DOMException("ended", "AbortError"));
        }),
      );
    })
    .mockImplementation(async () => {
      order.push("next sent");
      return new Response(JSON.stringify(asking), { status: 200 });
    });
  vi.stubGlobal("fetch", sent);
  const auth: LifecycleCardAuth = { headers: () => ({}), credentials: "omit" };
  const { result } = renderHook(() =>
    useAgentHitlScreenState({ runId: asking.runId, wireRef: "task-7673", reloadToken: 0, auth }),
  );
  await advance(30000);
  expect(order).toEqual(["first sent"]);
  fireEvent.focus(window);
  await advance(0);
  expect(order).toEqual(["first sent", "first ended", "next sent"]);
  expect(result.current).toMatchObject({ state: "asking" });
});

it("reads the same way in the widget: another credential object starts one new round", async () => {
  const sent = vi.fn(async () => new Response(JSON.stringify(none), { status: 200 }));
  vi.stubGlobal("fetch", sent);
  const credential = (): LifecycleCardAuth => ({ headers: () => ({}), credentials: "omit" });
  const { rerender } = renderHook(
    ({ auth }) => useAgentHitlScreenState({ runId: asking.runId, wireRef: "task-7673", reloadToken: 0, auth }),
    { initialProps: { auth: credential() } },
  );
  await advance(30000);
  expect(sent).toHaveBeenCalledTimes(6);
  rerender({ auth: credential() });
  await advance(60000);
  expect(sent).toHaveBeenCalledTimes(12);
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

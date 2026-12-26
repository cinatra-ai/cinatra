// @vitest-environment jsdom
// red-first-pin: reads once when visibility returns before focus -6981
// red-first-pin: reads once when focus returns before visibility -6981
// red-first-pin: reads once on focus during the 500 ms wait -6981
// red-first-pin: skips a read without a delay and cancels it on unmount -6981
/**
 * The card of a one-off that did not start (cinatra#6981) draws the server's
 * sentence in its one line on the floor, beside a form that takes a new time.
 */
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import type { TriggerScheduleProposalViewBody } from "@cinatra-ai/agent-ui-protocol/renderable-views/trigger-schedule-proposal-view";
import { LifecycleCardSurfaceProvider } from "../lifecycle-card-runtime";
import { ScheduleProposalCard } from "../schedule-proposal-card";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// red-first-pin: draws the sentence once and sends the new time -6981
it("draws the sentence once and sends the new time -6981", async () => {
  const sentence = "This run did not start at its set time. Missing connection: Made-up CRM. Connect it, then set a new time.";
  const body: TriggerScheduleProposalViewBody = {
    phase: "settled", version: 1, agentName: "Made-up agent", runId: "run-6981", triggerType: "scheduled",
    schedule: { kind: "scheduled", runAt: "2020-03-04T09:00", timezone: "UTC" },
    scheduleCopy: "Once, at 2020-03-04 09:00", timezone: "UTC", gatedSteps: [],
    released: false, arming: false, canSave: true, canCancel: false, saveRefusal: sentence,
  };
  const sent: Array<Record<string, unknown>> = [];
  globalThis.fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
    const decision = typeof init?.body === "string" && init.body.includes('"op"');
    if (decision) sent.push(JSON.parse(init!.body as string));
    return new Response(
      JSON.stringify(decision ? { outcome: { kind: "saved", runId: "run-6981" } } : { kind: "trigger_schedule_proposal", state: { state: "settled" }, body }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as unknown as typeof fetch;
  const { container } = render(
    <LifecycleCardSurfaceProvider host="run_card">
      <ScheduleProposalCard view={{ viewType: "trigger_schedule_proposal", schemaVersion: 1, ref: "run-scoped-ref" }} />
    </LifecycleCardSurfaceProvider>,
  );
  await waitFor(() => expect(container.querySelector('[data-action="save-schedule-changes"]')).not.toBeNull());
  const lines = container.querySelectorAll('[data-conformance-id="schedule-proposal-refusal"]');
  expect([...lines].map((line) => line.textContent)).toEqual([sentence]);
  fireEvent.change(container.querySelector('[data-field="schedule-run-at"]')!, { target: { value: "2099-03-04T10:00" } });
  fireEvent.click(container.querySelector('[data-action="save-schedule-changes"]')!);
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]).toMatchObject({ op: "save", schedule: { kind: "scheduled", runAt: "2099-03-04T10:00" } });
});

const DAY = 86_400_000;
const missed = "This run did not start at its set time. Set a new time.";
const missing = "This run did not start at its set time. Missing connection: CRM. Connect it, then set a new time.";

async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

async function mountCard(delay?: number, blocked = false) {
  vi.useFakeTimers({ now: Date.parse("2027-01-12T10:00:00Z") });
  const due = Date.now() + (delay ?? DAY * 2);
  const ask = vi.fn(async () => {
    const elapsed = Date.now() - due;
    const nextReadInMs = delay === undefined || elapsed > 60_000 ? undefined
      : elapsed < 0 ? -elapsed : 60_001 - elapsed;
    const saveRefusal = elapsed < 0 ? undefined : blocked ? missing : elapsed > 60_000 ? missed : undefined;
    const runAt = new Date(due).toISOString().slice(0, 16);
    return Response.json({
      kind: "trigger_schedule_proposal", state: { state: "settled" }, nextReadInMs,
      body: {
        phase: "settled", version: 1, agentName: "Agent", runId: "run-6981", triggerType: "scheduled",
        schedule: { kind: "scheduled", runAt, timezone: "UTC" },
        scheduleCopy: "Once, at " + runAt, timezone: "UTC", gatedSteps: [],
        released: false, arming: false, canSave: true, canCancel: false, saveRefusal,
      },
    });
  });
  vi.stubGlobal("fetch", ask);
  const { container, unmount } = render(
    <LifecycleCardSurfaceProvider host="run_card">
      <ScheduleProposalCard view={{ viewType: "trigger_schedule_proposal", schemaVersion: 1, ref: "run-scoped-ref" }} />
    </LifecycleCardSurfaceProvider>,
  );
  await advance(0);
  const row = () => container.querySelector<HTMLInputElement>('[data-field="schedule-run-at"]')!;
  const line = () => container.querySelector('[data-conformance-id="schedule-proposal-refusal"]')?.textContent;
  expect(row()).not.toBeNull();
  expect(ask).toHaveBeenCalledTimes(1);
  return { ask, row, line, unmount };
}

it("reads at the set time and just after the grace minute -6981", async () => {
  const { ask, line } = await mountCard(60_000);
  await advance(60_499);
  expect(ask).toHaveBeenCalledTimes(1);
  expect(line()).toBeUndefined();
  await advance(1);
  expect(ask).toHaveBeenCalledTimes(2);
  expect(line()).toBeUndefined();
  await advance(60_000);
  expect(ask).toHaveBeenCalledTimes(2);
  await advance(1);
  expect(ask).toHaveBeenCalledTimes(3);
  expect(line()).toBe(missed);
  await advance(DAY);
  expect(ask).toHaveBeenCalledTimes(3);
});

it("shows the missing connection and keeps the unsaved time -6981", async () => {
  const { ask, row, line } = await mountCard(60_000, true);
  fireEvent.change(row(), { target: { value: "2099-03-04T10:00" } });
  await advance(60_500);
  expect(ask).toHaveBeenCalledTimes(2);
  expect(line()).toBe(missing);
  expect(row().value).toBe("2099-03-04T10:00");
});

async function hiddenPastDue() {
  const { ask } = await mountCard(60_000);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  await advance(61_000);
  expect(ask).toHaveBeenCalledTimes(1);
  function show() {
    visibility.mockReturnValue("visible");
    fireEvent(document, new Event("visibilitychange"));
  }
  return { ask, show };
}

it("waits for the hidden tab to become visible -6981", async () => {
  const { ask, show } = await hiddenPastDue();
  show();
  await advance(499);
  expect(ask).toHaveBeenCalledTimes(1);
  await advance(1);
  expect(ask).toHaveBeenCalledTimes(2);
});

it("reads once when visibility returns before focus -6981", async () => {
  const { ask, show } = await hiddenPastDue();
  show();
  fireEvent(window, new Event("focus"));
  await advance(500);
  expect(ask).toHaveBeenCalledTimes(2);
});

it("reads once when focus returns before visibility -6981", async () => {
  const { ask, show } = await hiddenPastDue();
  fireEvent(window, new Event("focus"));
  show();
  await advance(500);
  expect(ask).toHaveBeenCalledTimes(2);
});

it("reads once on focus during the 500 ms wait -6981", async () => {
  const { ask } = await mountCard(60_000);
  await advance(60_250);
  fireEvent(window, new Event("focus"));
  await advance(500);
  expect(ask).toHaveBeenCalledTimes(2);
});

it("keeps the wait when an early focus read fails -6981", async () => {
  const { ask } = await mountCard(60_000);
  await advance(30_000);
  ask.mockRejectedValueOnce(new Error("read failed"));
  fireEvent(window, new Event("focus"));
  await advance(30_499);
  expect(ask).toHaveBeenCalledTimes(2);
  await advance(1);
  expect(ask).toHaveBeenCalledTimes(3);
});

it("waits all 40 days before reading again -6981", async () => {
  const { ask } = await mountCard(40 * DAY);
  await advance(40 * DAY + 499);
  expect(ask).toHaveBeenCalledTimes(1);
  await advance(1);
  expect(ask).toHaveBeenCalledTimes(2);
});

it("skips a read without a delay and cancels it on unmount -6981", async () => {
  const idle = await mountCard();
  await advance(DAY);
  expect(idle.ask).toHaveBeenCalledTimes(1);
  idle.unmount();
  vi.useRealTimers();
  const waiting = await mountCard(60_000);
  waiting.unmount();
  await advance(DAY);
  expect(waiting.ask).toHaveBeenCalledTimes(1);
});

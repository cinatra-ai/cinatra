// @vitest-environment jsdom
/**
 * The card of a one-off that did not start (cinatra#6981) draws the server's
 * sentence in its one line on the floor, beside a form that takes a new time.
 */
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import type { TriggerScheduleProposalViewBody } from "@cinatra-ai/agent-ui-protocol/renderable-views/trigger-schedule-proposal-view";
import { LifecycleCardSurfaceProvider } from "../lifecycle-card-runtime";
import { ScheduleProposalCard } from "../schedule-proposal-card";

afterEach(() => {
  cleanup();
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

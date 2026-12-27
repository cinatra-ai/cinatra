// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { TriggerScheduleProposalViewBody } from "@cinatra-ai/agent-ui-protocol/renderable-views/trigger-schedule-proposal-view";
import { LifecycleCardSurfaceProvider } from "../lifecycle-card-runtime";
import { ScheduleProposalCard } from "../schedule-proposal-card";

const first = "2027-01-12T09:00";
const next = "2027-01-12T12:00";
const sentence = "This run did not start at its set time. Missing connection: CRM. Connect it, then set a new time.";
const saved = [expect.stringMatching(/^Saved\b/)];
const unavailable = () => new Response(null, { status: 503 });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function reading(runAt: string, missingConnection = true) {
  const body: TriggerScheduleProposalViewBody = {
    phase: "settled", version: 1, agentName: "Agent", runId: "run-6981", triggerType: "scheduled",
    schedule: { kind: "scheduled", runAt, timezone: "UTC" },
    scheduleCopy: "Once, at " + runAt, timezone: "UTC", gatedSteps: [],
    released: false, arming: false, canSave: true, canCancel: false,
    saveRefusal: missingConnection && Date.parse(runAt + "Z") <= Date.now() ? sentence : undefined,
  };
  return Response.json({ kind: "trigger_schedule_proposal", state: { state: "settled" }, body });
}

async function mount(now = "2027-01-12T10:00Z") {
  vi.setSystemTime(new Date(now));
  const read = vi.fn(async () => reading(first));
  const sent: unknown[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const request = JSON.parse(String(init.body));
    if (!request.op) return read();
    sent.push(request);
    return Response.json({ outcome: { kind: "saved", runId: "run-6981" } });
  });
  const { container, findByText } = render(
    <LifecycleCardSurfaceProvider host="run_card">
      <ScheduleProposalCard view={{ viewType: "trigger_schedule_proposal", schemaVersion: 1, ref: "run-scoped-ref" }} />
    </LifecycleCardSurfaceProvider>,
  );
  const button = await findByText("Save changes");
  const field = (name = "run-at") => container.querySelector<HTMLInputElement>(`[data-field="schedule-${name}"]`)!;
  const lines = () => [...container.querySelectorAll('[data-conformance-id="schedule-proposal-floor"] p')].map(p => p.textContent);
  const edit = (value = next) => fireEvent.change(field(), { target: { value } });
  const focus = async () => {
    const before = read.mock.calls.length;
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(read).toHaveBeenCalledTimes(before + 1);
  };
  const save = async (runAt = next, afterSave = reading(runAt)) => {
    const sentBefore = sent.length;
    edit(runAt);
    expect(Date.parse(runAt + "Z")).toBeGreaterThan(Date.now());
    const before = read.mock.calls.length;
    read.mockResolvedValueOnce(afterSave);
    await act(async () => { fireEvent.click(button); });
    expect(sent.slice(sentBefore)).toMatchObject([{ op: "save", schedule: { kind: "scheduled", runAt, timezone: "UTC" } }]);
    expect(read).toHaveBeenCalledTimes(before + 1);
  };
  return { read, field, lines, edit, focus, save };
}

// red-first-pin: draws the sentence once and sends the new time -6981
it("draws the sentence once and sends the new time -6981", async () => {
  const card = await mount();
  expect(card.lines()).toEqual([sentence]);
  await card.save();
});

it("a failed refresh and an edit after saving keep the old warning hidden -6981", async () => {
  const card = await mount();
  expect(card.lines()).toEqual([sentence]);
  const late = Promise.withResolvers<Response>();
  card.read.mockReturnValueOnce(late.promise);
  await card.focus();
  await card.save(next, unavailable());
  expect(card.lines()).toEqual(saved);
  await act(async () => { late.resolve(reading(first)); });
  expect(card.lines()).toEqual(saved);
  fireEvent.change(card.field("timezone"), { target: { value: "Europe/Berlin" } });
  expect(card.lines()).toEqual([]);
  card.read.mockResolvedValueOnce(reading(next));
  await card.focus();
  expect(card.lines()).toEqual([]);
});

it("focus replaces Saved with just the warning when the new time is missed too -6981", async () => {
  const card = await mount();
  expect(card.lines()).toEqual([sentence]);
  await card.save();
  expect(card.lines()).toEqual(saved);
  vi.setSystemTime(new Date("2027-01-12T12:05Z"));
  card.read.mockResolvedValueOnce(reading(next));
  await card.focus();
  expect(card.lines()).toEqual([sentence]);
  card.read.mockResolvedValueOnce(reading(next, false));
  await card.focus();
  expect(card.lines()).toEqual([]);
  await card.save("2027-01-12T13:00");
  expect(card.lines()).toEqual(saved);
});

// red-first-pin: a failed focus read keeps the form, edit and warning -6981
it("a failed focus read keeps the form, edit and warning -6981", async () => {
  const card = await mount();
  card.edit();
  expect(card.lines()).toEqual([sentence]);
  card.read.mockResolvedValueOnce(unavailable());
  await card.focus();
  expect(card.field().value).toBe(next);
  expect(card.lines()).toEqual([sentence]);
});

// red-first-pin: focus brings the warning and keeps the edit -6981
it("focus brings the warning and keeps the edit -6981", async () => {
  const card = await mount("2027-01-12T08:00Z");
  card.edit();
  expect(card.lines()).toEqual([]);
  vi.setSystemTime(new Date("2027-01-12T09:05Z"));
  await card.focus();
  expect(card.field().value).toBe(next);
  expect(card.lines()).toEqual([sentence]);
});

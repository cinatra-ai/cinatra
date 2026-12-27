// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { TriggerScheduleProposalViewBody } from "@cinatra-ai/agent-ui-protocol/renderable-views/trigger-schedule-proposal-view";
import { LifecycleCardSurfaceProvider } from "../lifecycle-card-runtime";
import { toast } from "@/lib/cinatra-toast";
import { ScheduleProposalCard } from "../schedule-proposal-card";

vi.mock("@/lib/cinatra-toast", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const first = "2027-01-12T09:00";
const next = "2027-01-12T12:00";
const sentence = "Missing connection: CRM. Connect it, then set a new time.";
const unavailable = () => new Response(null, { status: 503 });

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function reading(runAt: string, missingConnection = true) {
  const body: TriggerScheduleProposalViewBody = {
    phase: "settled", version: 1, agentName: "Agent", runId: "run-6981", triggerType: "scheduled",
    schedule: { kind: "scheduled", runAt, timezone: "UTC" },
    scheduleCopy: "Once, at " + runAt, timezone: "UTC", gatedSteps: [],
    released: false, arming: false, canSave: true, canCancel: false,
    problem: missingConnection && Date.parse(runAt + "Z") <= Date.now()
      ? { title: "The run on 12.01.2027, " + runAt.slice(11) + " did not start.", text: sentence }
      : undefined,
  };
  return Response.json({ kind: "trigger_schedule_proposal", state: { state: "settled" }, body });
}

async function mount(now = "2027-01-12T10:00Z", failure?: string) {
  vi.setSystemTime(new Date(now));
  const read = vi.fn(async () => reading(first));
  const sent: unknown[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const request = JSON.parse(String(init.body));
    if (!request.op) return read();
    sent.push(request);
    if (failure) return Response.json({ outcome: { kind: "error", message: failure } });
    return Response.json({ outcome: { kind: "saved", runId: "run-6981" } });
  });
  const { container, findByText } = render(
    <LifecycleCardSurfaceProvider host="run_card">
      <ScheduleProposalCard view={{ viewType: "trigger_schedule_proposal", schemaVersion: 1, ref: "run-scoped-ref" }} />
    </LifecycleCardSurfaceProvider>,
  );
  const button = await findByText("Save changes");
  const field = (name = "run-at") => container.querySelector<HTMLInputElement>(`[data-field="schedule-${name}"]`)!;
  const lines = () => [...container.querySelectorAll('[role="alert"] [data-slot="alert-description"]')].map(p => p.textContent);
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
  return { container, button, read, field, lines, edit, focus, save };
}

it("shows the problem before the rows and reports a save only by toast (#6981)", async () => {
  const card = await mount();
  const floor = card.container.querySelector('[data-conformance-id="schedule-proposal-floor"]')!;
  const rows = card.container.querySelector('[data-conformance-id="schedule-option-rows"]')!;
  const alert = card.container.querySelector('[data-conformance-id="schedule-problem"]')!;
  expect(rows.parentElement?.firstElementChild).toBe(alert);
  expect(alert.textContent).toContain("The run on 12.01.2027, 09:00 did not start.");
  expect(card.lines()).toEqual([sentence]);
  expect([...floor.children]).toEqual([card.button]);
  await card.save();
  expect(toast.success).toHaveBeenCalledWith("The schedule is saved.");
  expect(card.lines()).toEqual([]);
  expect([...floor.children]).toEqual([card.button]);
});

it.each([false, true])("a finished run keeps its alert when frozen is %s (#6981)", async (firedOnce) => {
  const card = await mount();
  const answer = await reading(first).json();
  answer.body.problem = { title: "This run has already finished.", text: "It can't be run again. Start a new run instead." };
  answer.body.canSave = false;
  answer.body.saveRefusal = "You can't change this schedule.";
  card.read.mockResolvedValueOnce(Response.json({ ...answer, firedOnce }));
  await card.focus();
  expect(card.lines()).toEqual([answer.body.problem.text]);
  const floor = card.container.querySelector('[data-conformance-id="schedule-proposal-floor"]');
  if (firedOnce) {
    expect(floor).toBeNull();
  } else {
    const hint = floor?.querySelector('[data-conformance-id="schedule-proposal-restricted-reason"]');
    expect(hint?.textContent).toBe(answer.body.saveRefusal);
    expect([...floor!.children]).toEqual([hint, card.button]);
  }
});

it("a failed save replaces the warning with an alert and an error toast (#6981)", async () => {
  const card = await mount(undefined, "Pick a later time.");
  card.edit();
  await act(async () => { fireEvent.click(card.button); });
  expect(card.lines()).toEqual(["Pick a later time."]);
  const alert = card.container.querySelector('[role="alert"]')!;
  expect(alert.parentElement?.firstElementChild).toBe(alert);
  expect(alert.textContent).toContain("The schedule was not saved.");
  expect(toast.error).toHaveBeenCalledWith("The schedule was not saved.", { description: "Pick a later time." });
});

it("only its own missed start refreshes the card and keeps the edit (#6981)", async () => {
  const card = await mount("2027-01-12T08:00Z");
  card.edit();
  vi.setSystemTime(new Date("2027-01-12T09:05Z"));
  const before = card.read.mock.calls.length;
  const push = (runId: string) => act(async () => {
    window.dispatchEvent(new CustomEvent("cinatra:missed-start", { detail: { runId } }));
  });
  await push("other");
  expect(card.read).toHaveBeenCalledTimes(before);
  await push("run-6981");
  expect(card.read).toHaveBeenCalledTimes(before + 1);
  expect(card.field().value).toBe(next);
  expect(card.lines()).toEqual([sentence]);
});

it("a failed refresh and an edit after saving keep the old warning hidden -6981", async () => {
  const card = await mount();
  expect(card.lines()).toEqual([sentence]);
  const late = Promise.withResolvers<Response>();
  card.read.mockReturnValueOnce(late.promise);
  await card.focus();
  await card.save(next, unavailable());
  expect(card.lines()).toEqual([]);
  await act(async () => { late.resolve(reading(first)); });
  expect(card.lines()).toEqual([]);
  fireEvent.change(card.field("timezone"), { target: { value: "Europe/Berlin" } });
  expect(card.lines()).toEqual([]);
  card.read.mockResolvedValueOnce(reading(next));
  await card.focus();
  expect(card.lines()).toEqual([]);
});

it("focus shows the warning when the new time is missed too (#6981)", async () => {
  const card = await mount();
  expect(card.lines()).toEqual([sentence]);
  await card.save();
  expect(card.lines()).toEqual([]);
  vi.setSystemTime(new Date("2027-01-12T12:05Z"));
  card.read.mockResolvedValueOnce(reading(next));
  await card.focus();
  expect(card.lines()).toEqual([sentence]);
  card.read.mockResolvedValueOnce(reading(next, false));
  await card.focus();
  expect(card.lines()).toEqual([]);
  await card.save("2027-01-12T13:00");
  expect(card.lines()).toEqual([]);
});

it("a failed focus read keeps the form, edit and warning -6981", async () => {
  const card = await mount();
  card.edit();
  expect(card.lines()).toEqual([sentence]);
  card.read.mockResolvedValueOnce(unavailable());
  await card.focus();
  expect(card.field().value).toBe(next);
  expect(card.lines()).toEqual([sentence]);
});

it("focus brings the warning and keeps the edit -6981", async () => {
  const card = await mount("2027-01-12T08:00Z");
  card.edit();
  expect(card.lines()).toEqual([]);
  vi.setSystemTime(new Date("2027-01-12T09:05Z"));
  await card.focus();
  expect(card.field().value).toBe(next);
  expect(card.lines()).toEqual([sentence]);
});

it("two tabs: an untouched card follows a schedule set in the other tab, an edited one keeps its edit -6981", async () => {
  vi.setSystemTime(new Date("2027-01-12T10:00Z"));
  let armed = first;
  const sent: string[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const request = JSON.parse(String(init.body));
    if (!request.op) return reading(armed);
    armed = request.schedule.runAt;
    sent.push(armed);
    return Response.json({ outcome: { kind: "saved", runId: "run-6981" } });
  });
  const tab = async () => {
    const { container } = render(
      <LifecycleCardSurfaceProvider host="run_card">
        <ScheduleProposalCard view={{ viewType: "trigger_schedule_proposal", schemaVersion: 1, ref: "run-scoped-ref" }} />
      </LifecycleCardSurfaceProvider>,
    );
    await vi.waitFor(() => expect(container.querySelector('[data-field="schedule-run-at"]')).not.toBeNull());
    const field = () => container.querySelector<HTMLInputElement>('[data-field="schedule-run-at"]')!;
    const button = () => container.querySelector<HTMLButtonElement>('[data-action="save-schedule-changes"]')!;
    return {
      edit: (value: string) => fireEvent.change(field(), { target: { value } }),
      save: () => act(async () => { fireEvent.click(button()); }),
      shows: () => ({
        time: field().value,
        lines: [...container.querySelectorAll('[role="alert"] [data-slot="alert-description"]')].map((p) => p.textContent),
        canSave: !button().disabled,
      }),
    };
  };
  const focus = () => act(async () => { window.dispatchEvent(new Event("focus")); });
  const one = await tab();
  const two = await tab();
  expect(one.shows()).toEqual({ time: first, lines: [sentence], canSave: false });

  // Nothing unsaved: the time and the line belong to the same schedule.
  two.edit(next);
  await two.save();
  await focus();
  expect(one.shows()).toEqual({ time: next, lines: [], canSave: false });
  vi.setSystemTime(new Date("2027-01-12T12:05Z"));
  await focus();
  expect(one.shows()).toEqual({ time: next, lines: [sentence], canSave: false });

  // An unsaved edit stays, and the line about the replaced schedule goes.
  one.edit("2027-01-12T15:00");
  two.edit("2027-01-12T14:00");
  await two.save();
  await focus();
  expect(one.shows()).toEqual({ time: "2027-01-12T15:00", lines: [], canSave: true });
  expect(two.shows()).toEqual({ time: "2027-01-12T14:00", lines: [], canSave: false });

  // The edit is measured against the schedule that stands now.
  one.edit("2027-01-12T14:00");
  expect(one.shows()).toMatchObject({ canSave: false });
  one.edit(next);
  expect(one.shows()).toMatchObject({ canSave: true });
  one.edit("2027-01-12T16:00");
  await one.save();
  await focus();
  expect(two.shows()).toEqual({ time: "2027-01-12T16:00", lines: [], canSave: false });
  expect(sent).toEqual([next, "2027-01-12T14:00", "2027-01-12T16:00"]);
});

it("the button of the card has the normal size of the shared button (#6981)", async () => {
  const { button } = await mount();
  expect(button.closest("button")!.getAttribute("data-size")).toBe("default");
});

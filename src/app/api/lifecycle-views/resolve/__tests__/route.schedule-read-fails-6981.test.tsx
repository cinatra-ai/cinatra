// @vitest-environment jsdom
/**
 * The schedule card over the real endpoint while a read of the server fails
 * (cinatra#6981). REAL CODE: the card, the endpoint, the card's resolver and the
 * proposal service. DOUBLES: the stores below them and the reader's session.
 */
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { LifecycleCardSurfaceProvider } from "@cinatra-ai/agents/lifecycle-card-runtime";
import { ScheduleProposalCard } from "@cinatra-ai/agents/schedule-proposal-card";
import { AuthzError } from "@/lib/authz";
import { encodeScheduleRunRef } from "@/lib/lifecycle/lifecycle-card-ref";
import { POST } from "../route";

// The stores behind the real endpoint, for the cases that go through it.
const store = vi.hoisted(() => ({ scheduledAt: new Date(0), run: null as object | null, intent: null as object | null, fails: {} as Record<string, unknown> }));
const read = vi.hoisted(() => (name: string, value: () => unknown) => async () => {
  if (name in store.fails) throw store.fails[name];
  return value();
});
vi.mock("../../../../../../packages/agents/src/store", () => ({
  readAgentRunById: read("run", () => store.run),
  readAgentTemplateById: read("template", () => ({ id: "t", orgId: "org", name: "Agent", packageName: "@test/agent" })),
}));
vi.mock("../../../../../../packages/agents/src/trigger-store", () => ({
  readRunTriggerByRunId: read("trigger", () => ({
    runId: "run-6981", triggerType: "scheduled", scheduledAt: store.scheduledAt, timezone: "UTC",
    enabled: true, releasedAt: null, stoppedAt: null, lastFiredAt: null, cronExpression: null,
  })),
}));
vi.mock("../../../../../../packages/agents/src/trigger-schedule-proposal-store", () => ({
  readProposalConsumeByRunId: read("consumed", () => null),
  readInstallIntent: read("intent", () => store.intent),
}));
vi.mock("../../../../../../packages/agents/src/trigger-duration-estimate", () => ({ estimateRunDuration: async () => null }));
vi.mock("../../../../../../packages/agents/src/runtime-install-gate", () => ({ assertAgentPackageRunnable: async () => null }));
vi.mock("@/app/agents/[vendor]/[packageName]/[instanceId]/review/[reviewTaskId]/review-actor", () => ({
  resolveReviewActorContext: async () => ({ actor: { actorType: "human", userId: "owner", source: "route" }, orgId: "org", roleHints: {} }),
}));
vi.mock("@/lib/lifecycle/widget-lifecycle-actor", () => ({}));
vi.mock("@/lib/assistant-widget-handles", () => ({}));
vi.mock("@/lib/lifecycle/lifecycle-card-refetch", () => ({}));
vi.mock("@/lib/lifecycle/lifecycle-suggestion-chips", () => ({}));
vi.mock("@/lib/lifecycle/lifecycle-settled-outcome", () => ({}));
vi.mock("@/lib/lifecycle/lifecycle-target-headers", () => ({}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function mountOverTheEndpoint() {
  vi.stubEnv("BETTER_AUTH_SECRET", "test-secret-6981");
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  store.fails = {};
  store.intent = null;
  store.run = { id: "run-6981", orgId: "org", runBy: "owner", status: "armed", templateId: "t" };
  store.scheduledAt = new Date(Date.now() + 60_000);
  const statuses: number[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const response = await POST(new Request("https://app.example/api/lifecycle-views/resolve", { method: "POST", body: init.body }));
    statuses.push(response.status);
    return response;
  });
  const ref = encodeScheduleRunRef({ runId: "run-6981" })!;
  const { container } = render(
    <LifecycleCardSurfaceProvider host="run_card">
      <ScheduleProposalCard view={{ viewType: "trigger_schedule_proposal", schemaVersion: 1, ref }} />
    </LifecycleCardSurfaceProvider>,
  );
  const row = () => container.querySelector<HTMLInputElement>('[data-field="schedule-run-at"]');
  const lines = () => [...container.querySelectorAll('[data-conformance-id="schedule-proposal-floor"] p')].map(p => p.textContent);
  await waitFor(() => expect(row()).not.toBeNull());
  const draft = "2099-03-04T10:00";
  fireEvent.change(row()!, { target: { value: draft } });
  const focus = async (status: number) => {
    const index = statuses.length;
    window.dispatchEvent(new Event("focus"));
    await waitFor(() => expect(statuses[index]).toBe(status));
  };
  const saveButton = () => [...container.querySelectorAll("button")].find((b) => b.textContent === "Save changes");
  return { focus, row, lines, saveButton, draft };
}

for (const name of ["consumed", "run", "template", "trigger", "intent"]) {
  it(`a failed ${name} read keeps the open card and its edit, and the next read finds a missed time that takes it -6981`, async () => {
    const { focus, row, lines, saveButton, draft } = await mountOverTheEndpoint();
    // Its time passes while it is still being installed, so the save is off until the last read.
    store.scheduledAt = new Date(Date.now() - 120_000);
    store.intent = { status: "installing", triggerType: "scheduled", scheduledAt: store.scheduledAt, cronExpression: null, timezone: "UTC" };
    await focus(200);
    await waitFor(() => expect(saveButton()?.disabled).toBe(true));
    store.intent = null;
    store.fails = { [name]: new Error("store down") };
    for (let i = 0; i < 2; i++) {
      await focus(503);
      expect(saveButton()?.disabled).toBe(true);
      expect(row()?.value).toBe(draft);
      expect(lines()).toEqual([]);
    }
    store.fails = {};
    await focus(200);
    expect(row()?.value).toBe(draft);
    await waitFor(() => expect(saveButton()?.disabled).toBe(false));
    // The card says no more than it did.
    expect(lines()).toEqual([]);
  });
}

// red-first-pin: a run that is not there, or that the reader may not see: the card goes away -6981
it("a run that is not there, or that the reader may not see: the card goes away -6981", async () => {
  for (const gone of [() => { store.run = null; }, () => { store.fails = { run: new AuthzError({ statusCode: 403, reason: "forbidden" }) }; }]) {
    const { focus, row } = await mountOverTheEndpoint();
    gone();
    await focus(200);
    await waitFor(() => expect(row()).toBeNull());
    cleanup();
  }
});

// red-first-pin: a one-off whose run has ended keeps its form with the save off, and says nothing beside it -6981
it("a one-off whose run has ended keeps its form with the save off, and says nothing beside it -6981", async () => {
  const { focus, row, lines, saveButton, draft } = await mountOverTheEndpoint();
  await waitFor(() => expect(saveButton()?.disabled).toBe(false));
  store.run = { ...store.run, status: "completed" };
  store.scheduledAt = new Date(Date.now() - 120_000);
  await focus(200);
  await waitFor(() => expect(saveButton()?.disabled).toBe(true));
  expect(row()?.value).toBe(draft);
  expect(lines()).toEqual([]);
});

// @vitest-environment jsdom
/**
 * The schedule card over the real endpoint while a read of the server fails
 * (cinatra#6981). REAL CODE: the card, the endpoint, the card's resolver and the
 * proposal service. DOUBLES: the stores below them and the reader's session.
 */
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { LifecycleCardSurfaceProvider } from "@cinatra-ai/agents/lifecycle-card-runtime";
import { ScheduleProposalCard } from "@cinatra-ai/agents/schedule-proposal-card";
import { AuthzError } from "@/lib/authz";
import { encodeScheduleRunRef } from "@/lib/lifecycle/lifecycle-card-ref";
import { POST } from "../route";

// The stores behind the real endpoint, for the cases that go through it.
const store = vi.hoisted(() => ({ scheduledAt: new Date(0), run: null as object | null, fails: {} as Record<string, unknown> }));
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
  readInstallIntent: read("intent", () => null),
}));
vi.mock("../../../../../../packages/agents/src/trigger-duration-estimate", () => ({ estimateRunDuration: async () => null }));
vi.mock("../../../../../../packages/agents/src/runtime-install-gate", () => ({ assertAgentPackageRunnable: async () => null }));
vi.mock("@/lib/agent-run-readiness", () => ({ assertAgentRunReadyByPackage: async () => null }));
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
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

/** The card over the real endpoint. Imports finish in real time, so only the clock and its timers are fake. */
async function mountOverTheEndpoint() {
  vi.stubEnv("BETTER_AUTH_SECRET", "test-secret-6981");
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.useFakeTimers({
    now: Date.parse("2027-01-12T10:00:00Z"),
    toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"],
  });
  store.fails = {};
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
  const pass = async (ms: number) => {
    await advance(ms);
    await act(async () => {
      for (let i = 0; i < 30; i++) await new Promise((resolve) => setImmediate(resolve));
    });
  };
  const row = () => container.querySelector<HTMLInputElement>('[data-field="schedule-run-at"]');
  const line = () => container.querySelector('[data-conformance-id="schedule-proposal-refusal"]')?.textContent;
  await pass(0);
  expect(row()).not.toBeNull();
  fireEvent.change(row()!, { target: { value: "2099-03-04T10:00" } });
  return { pass, row, line, statuses };
}

for (const name of ["consumed", "run", "template", "trigger", "intent"]) {
  it(`the ${name} read of the server fails: the form, the input and the repeated read stay -6981`, async () => {
    const { pass, row, line, statuses } = await mountOverTheEndpoint();
    store.fails = { [name]: new Error("store down") };
    await pass(60_000);
    for (let i = 0; i < 3; i++) await pass(30_000);
    expect(statuses.slice(-2)).toEqual([503, 503]);
    expect(row()?.value).toBe("2099-03-04T10:00");
    store.fails = {};
    await pass(30_000);
    expect(line()).toBe("This run did not start at its set time. Set a new time.");
    expect(row()?.value).toBe("2099-03-04T10:00");
    const reads = statuses.length;
    await pass(86_400_000);
    expect(statuses).toHaveLength(reads);
  });
}

it("a run that is not there, or that the reader may not see: the card goes away -6981", async () => {
  for (const gone of [() => { store.run = null; }, () => { store.fails = { run: new AuthzError({ statusCode: 403, reason: "forbidden" }) }; }]) {
    const { pass, row, statuses } = await mountOverTheEndpoint();
    gone();
    await pass(60_000);
    await pass(30_000);
    expect(statuses.at(-1)).toBe(200);
    expect(row()).toBeNull();
    cleanup();
    vi.useRealTimers();
  }
});

// @vitest-environment jsdom
/**
 * The schedule card over the real endpoint while a read of the server fails
 * (cinatra#6981). REAL CODE: the card, the endpoint, the card's resolver, the
 * proposal service and the check of the connections. DOUBLES: the stores below
 * them, two connectors with their own checks, and the reader's session.
 */
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { LifecycleCardSurfaceProvider } from "@cinatra-ai/agents/lifecycle-card-runtime";
import { ScheduleProposalCard } from "@cinatra-ai/agents/schedule-proposal-card";
import { AuthzError } from "@/lib/authz";
import { registerConnectorReadinessProbe } from "@/lib/connectors-registry.server";
import { encodeScheduleRunRef } from "@/lib/lifecycle/lifecycle-card-ref";
import { POST } from "../route";

// The stores behind the real endpoint, for the cases that go through it.
const store = vi.hoisted(() => ({ scheduledAt: new Date(0), run: null as object | null, fails: {} as Record<string, unknown>, needs: [] as string[] }));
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
vi.mock("@cinatra-ai/extensions/canonical-store", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  readInstalledExtensionsByPackageName: async (packageName: string) => [{
    kind: "agent",
    packageName,
    dependencies: store.needs.map((need) => ({
      packageName: `@example/${need}-connector`, kind: "connector", edgeType: "runtime",
      versionConstraint: { kind: "semver-range", range: "*" }, requirement: "required",
    })),
  }],
}));
vi.mock("@cinatra-ai/connectors-catalog/descriptors.mjs", async (importOriginal) => {
  const real = await importOriginal<typeof import("@cinatra-ai/connectors-catalog/descriptors.mjs")>();
  const made = ["crm", "mail"].map((need) => ({ packageId: `@example/${need}-connector`, slug: `${need}-connector`, displayName: need.toUpperCase() }));
  return {
    ...real,
    getConnectorDescriptorBySlug: (slug: string) => made.find((d) => d.slug === slug) ?? real.getConnectorDescriptorBySlug(slug),
    getConnectorDescriptorByPackageId: (id: string) => made.find((d) => d.packageId === id) ?? real.getConnectorDescriptorByPackageId(id),
  };
});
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
  store.needs = [];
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
  return { focus, row, lines, draft };
}

for (const name of ["consumed", "run", "template", "trigger", "intent"]) {
  it(`a failed ${name} read keeps the edit until focus recovers the warning -6981`, async () => {
    const { focus, row, lines, draft } = await mountOverTheEndpoint();
    store.scheduledAt = new Date(Date.now() - 120_000);
    store.fails = { [name]: new Error("store down") };
    for (let i = 0; i < 2; i++) {
      await focus(503);
      expect(row()?.value).toBe(draft);
      expect(lines()).toEqual([]);
    }
    store.fails = {};
    await focus(200);
    await waitFor(() => expect(lines()).toEqual(["This run did not start at its set time. Set a new time."]));
    expect(row()?.value).toBe(draft);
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

it("a connection whose own check fails is not called missing -6981", async () => {
  const { focus, lines } = await mountOverTheEndpoint();
  let connected: () => boolean = () => { throw new Error("the vault is down"); };
  registerConnectorReadinessProbe("@example/crm-connector", async () => ({ connected: connected() }));
  registerConnectorReadinessProbe("@example/mail-connector", async () => ({ connected: false }));
  const says = async (needs: string[], secondsAgo: number, line: string[]) => {
    store.needs = needs;
    store.scheduledAt = new Date(Date.now() - secondsAgo * 1000);
    await focus(200);
    await waitFor(() => expect(lines()).toEqual(line));
  };
  const missing = (name: string) => [`This run did not start at its set time. Missing connection: ${name}. Connect it, then set a new time.`];
  const unnamed = ["This run did not start at its set time. Set a new time."];
  await says(["crm"], 120, unnamed);
  await says(["crm"], 20, []);
  await says(["crm", "mail"], 20, missing("MAIL"));
  await says(["mail", "crm"], 120, missing("MAIL"));
  connected = () => false;
  await says(["crm"], 20, missing("CRM"));
  connected = () => true;
  await says(["crm"], 120, unnamed);
});

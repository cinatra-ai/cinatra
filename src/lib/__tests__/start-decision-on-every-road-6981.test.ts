/**
 * cinatra#6981: a connection that could not be read does not refuse a start, a missing one does,
 * also beside one that could not be read. The same on every road that asks before a start: the
 * release job of a schedule, "Run right after setup", and the start from the chat.
 *
 * Real: the three roads up to their answer, the start check, and the reading of each connection.
 * Doubles: the stores, the queue, and the four made-up connectors.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const RUN = "run-1";
const { AGENT, state, row } = vi.hoisted(() => ({
  AGENT: "@example/agent-6981",
  state: { needs: [] as string[], runStatus: "", started: [] as string[] },
  row: { runId: "run-1", triggerType: "scheduled", enabled: true, stoppedAt: null, releasedAt: null, jobSchedulerId: null },
}));

vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/connectors-catalog/descriptors.mjs", async (importOriginal) => {
  const real = await importOriginal<typeof import("@cinatra-ai/connectors-catalog/descriptors.mjs")>();
  return {
    ...real,
    getConnectorDescriptorBySlug: (slug: string) =>
      /^(missing|unreadable|present|silent)-connector$/.test(slug)
        ? { packageId: `@example/${slug}`, slug, displayName: slug }
        : real.getConnectorDescriptorBySlug(slug),
  };
});
vi.mock("@cinatra-ai/extensions/canonical-store", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  readInstalledExtensionsByPackageName: async (packageName: string) => [
    {
      kind: "agent",
      packageName,
      dependencies: state.needs.map((need) => ({
        packageName: `@example/${need}-connector`,
        kind: "connector",
        edgeType: "runtime",
        versionConstraint: { kind: "semver-range", range: "*" },
        requirement: "required",
      })),
    },
  ],
}));
vi.mock("../../../packages/agents/src/store", async (importOriginal) => {
  const template = { id: "template-1", name: "Agent", packageName: AGENT, packageVersion: null, triggerMode: "full", gatedSteps: [] };
  return {
    ...(await importOriginal<object>()),
    readAgentTemplateById: async () => template,
    readAgentTemplateByPackageName: async () => template,
    readAgentRunById: async () => ({ id: "run-1", templateId: "template-1", status: state.runStatus, runBy: "user-1", orgId: "org-1", inputParams: {} }),
    transitionRunStatus: async (_runId: string, _from: string, to: string) => void (state.runStatus = to),
    recordRunLifecycleMoment: async () => undefined,
  };
});
vi.mock("../../../packages/agents/src/trigger-store", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  readRunTriggerByRunId: async () => (state.runStatus === "armed" ? row : null),
  createOrUpdateRunTrigger: async () => undefined,
  markTriggerReleasedInDb: async () => undefined,
  markTriggerFiredInDb: async () => undefined,
}));
vi.mock("../../../packages/agents/src/trigger-claim", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  withTriggerClaim: async (_runId: string, body: (live: unknown) => Promise<unknown>) => body(state.runStatus === "armed" ? row : null),
}));
vi.mock("../../../packages/agents/src/pm-link-store", () => ({ deletePmLinkByRunId: async () => undefined }));
vi.mock("../../../packages/agents/src/recommendation-hold", () => ({ maybeHoldRunForRecommendation: async () => ({ held: false }) }));
vi.mock("@/lib/pm-integration-providers", () => ({
  readRunTriggerPmState: async () => ({ kind: "no-provider" }),
  syncRunTriggerPmTask: async () => undefined,
  deleteRunTriggerPmTask: async () => undefined,
}));
vi.mock("@/lib/agent-run-enqueue", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  enqueueAgentRun: async (input: { runId: string }) => void state.started.push(input.runId),
}));
vi.mock("@/lib/background-jobs", async () => ({
  BACKGROUND_JOB_NAMES: (await import("@/lib/background-jobs-names")).BACKGROUND_JOB_NAMES,
  enqueueBackgroundJob: async () => "job-1",
  ensureBackgroundJobRuntime: async () => ({ queue: { getJob: async () => null, removeJobScheduler: async () => undefined } }),
  getRedisConnection: async () => ({ exists: async () => 0, set: async () => undefined, del: async () => undefined }),
}));
vi.mock("@/lib/authz", async (importOriginal) => ({ ...(await importOriginal<object>()), logAuditEvent: async () => undefined }));
vi.mock("@/lib/org-write/authority", async (importOriginal) => ({ ...(await importOriginal<object>()), verifySessionAuthority: async () => ({}) }));
vi.mock("@/lib/org-write/agent-run-authority-mint", async (importOriginal) => ({ ...(await importOriginal<object>()), mintTriggerReleaseAuthority: () => ({}) }));
vi.mock("@/lib/org-write/dispatch-freeze", async (importOriginal) => ({ ...(await importOriginal<object>()), readOrgArchivedAtForDispatch: async () => false }));
vi.mock("@/lib/auth-session", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getAuthSession: async () => ({ user: { id: "user-1" }, session: { activeOrganizationId: "org-1" } }),
  isPlatformAdmin: () => false,
  resolveOrgRoleForUser: async () => "member",
}));
vi.mock("../../../packages/agents/src/runtime-install-gate", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  assertAgentPackageRunnable: async () => null,
}));
// The question the chat's tool asks after the connections: who may start the agent. The reading ends here.
vi.mock("../../../packages/agents/src/agent-start-access", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  decideAgentStart: async () => {
    state.started.push("run-1");
    throw new Error("past the connections");
  },
}));

import { registerConnectorReadinessProbe } from "@/lib/connectors-registry.server";
import { createAgentBuilderPrimitiveHandlers } from "../../../packages/agents/src/mcp/handlers";
import { runAgentRunTriggerReleaseJob } from "../../../packages/agents/src/trigger-release-job";
import { setRunTriggerForActor } from "../../../packages/agents/src/trigger-service";

registerConnectorReadinessProbe("@example/missing-connector", async () => ({ connected: false }));
registerConnectorReadinessProbe("@example/present-connector", async () => ({ connected: true }));
registerConnectorReadinessProbe("@example/unreadable-connector", async () => {
  throw new Error("the store is down");
});

registerConnectorReadinessProbe("@example/silent-connector", async () => {
  throw Object.defineProperty(new Error(), "message", {
    get() { throw new Error("cannot read the message"); },
  });
});

/** Each road, and what it says when it refuses. */
const ROADS: Record<string, () => Promise<string>> = {
  "the release job": async () => {
    state.runStatus = "armed";
    await runAgentRunTriggerReleaseJob({ runId: RUN }, `trigger-release-${RUN}`);
    return vi.mocked(console.warn).mock.calls.map((line) => line.join(" ")).filter((line) => line.includes("NOT fired")).join();
  },
  "a run right after setup": async () => {
    state.runStatus = "pending_trigger";
    const answer = await setRunTriggerForActor({ userId: "user-1", source: "ui" }, { runId: RUN, triggerType: "immediate" });
    return answer.ok ? "" : answer.error;
  },
  "a start from the chat": async () => {
    try {
      const answer = await createAgentBuilderPrimitiveHandlers()["agent_run"]!({
        primitiveName: "agent_run",
        input: { packageName: AGENT },
        actor: { actorType: "human", source: "mcp", userId: "user-1", orgId: "org-1" },
        mode: "deterministic",
      } as never);
      return (answer as { error: string }).error;
    } catch (err) {
      if ((err as Error).message === "past the connections") return "";
      throw err;
    }
  },
};
const PAIRS = [
  { pair: "missing beside unreadable is refused", needs: ["missing", "unreadable"], starts: false },
  { pair: "missing beside present is refused", needs: ["missing", "present"], starts: false },
  { pair: "unreadable beside present starts", needs: ["unreadable", "present"], starts: true },
  { pair: "missing beside an error with an unreadable message is refused", needs: ["missing", "silent"], starts: false },
];

beforeEach(() => {
  state.started.length = 0;
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  return () => vi.restoreAllMocks();
});

// red-first-pin: the release job 'missing beside present is refused' -6981
// red-first-pin: a run right after setup 'missing beside present is refused' -6981
// red-first-pin: a start from the chat 'missing beside present is refused' -6981
describe.each(Object.keys(ROADS))("%s", (road) => {
  it.each(PAIRS)("$pair -6981", async ({ needs, starts }) => {
    state.needs = needs;
    const said = await ROADS[road]!();
    expect(state.started).toEqual(starts ? [RUN] : []);
    if (starts) expect(said).toBe("");
    const named = new Set(said.match(/\b[\w-]+-connector\b/g) ?? []);
    expect([...named]).toEqual(starts ? [] : ["missing-connector"]);
  });
});

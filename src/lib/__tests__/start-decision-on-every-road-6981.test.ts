/**
 * cinatra#6981: the first check on each road refuses a start only for a known missing connection.
 * The release job and "Run right after setup" then enqueue without another check. Chat
 * checks again at enqueue and refuses an unread connection because a person is there to try again.
 *
 * Real: the three roads, the chat launch, enqueueAgentRun and both connection checks.
 * Doubles: stores, permissions, outside services, the queue and the connectors.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const RUN = "run-1";
const { AGENT, state, row } = vi.hoisted(() => ({
  AGENT: "@example/agent-6981",
  state: { needs: [] as string[], runStatus: "", started: [] as string[], status: {} as unknown },
  row: { runId: "run-1", triggerType: "scheduled", enabled: true, stoppedAt: null, releasedAt: null, jobSchedulerId: null },
}));

vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/connectors-catalog/descriptors.mjs", async (importOriginal) => {
  const real = await importOriginal<typeof import("@cinatra-ai/connectors-catalog/descriptors.mjs")>();
  const descriptors = ["missing", "unreadable", "present", "silent", "late", "odd", "unchecked", "apollo", "gemini"].map((need) => {
    const slug = `${need}-connector`;
    return { packageId: `@example/${slug}`, slug, displayName: slug, connectionConfigurationOnly: true };
  });
  return {
    ...real,
    getConnectorDescriptorBySlug: (slug: string) =>
      descriptors.find((d) => d.slug === slug) ?? real.getConnectorDescriptorBySlug(slug),
    getConnectorDescriptorByPackageId: (id: string) =>
      descriptors.find((d) => d.packageId === id) ?? real.getConnectorDescriptorByPackageId(id),
  };
});
// The built-in check of one connector reads this answer; every other module is not loaded.
vi.mock("@/lib/connector-modules.server", () => ({
  loadConnectorModule: async (slug: string) => (slug === "apollo-connector" ? { getApolloAPIStatus: () => state.status } : null),
}));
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
  const template = {
    id: "template-1", name: "Agent", packageName: AGENT, packageVersion: null, triggerMode: "full", gatedSteps: [],
    get connectorDependencies() {
      return Object.fromEntries(state.needs.map((need) => [`@example/${need}-connector`, { range: "*", requirement: "required" }]));
    },
  };
  const run = () => ({ id: "run-1", templateId: template.id, status: state.runStatus, runBy: "user-1", orgId: "org-1", inputParams: {} });
  return {
    ...(await importOriginal<object>()),
    readAgentTemplateById: async () => template,
    readAgentTemplateByPackageName: async () => template,
    readAgentVersionsByTemplate: async () => [],
    createAgentRun: async ({ initialStatus }: { initialStatus: string }) => {
      state.runStatus = initialStatus;
      return run();
    },
    readAgentRunById: async () => run(),
    assertAgentRunDispatchAuthorized: async () => undefined,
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
vi.mock("@/lib/background-jobs", async () => {
  const { BACKGROUND_JOB_NAMES } = await import("@/lib/background-jobs-names");
  return {
    BACKGROUND_JOB_NAMES,
    enqueueBackgroundJob: async (name: string, payload: { runId: string }) => {
      if (name === BACKGROUND_JOB_NAMES.AGENT_BUILDER_EXECUTION) state.started.push(payload.runId);
      return "job-1";
    },
    ensureBackgroundJobRuntime: async () => ({ queue: { getJob: async () => null, removeJobScheduler: async () => undefined } }),
    getRedisConnection: async () => ({ exists: async () => 0, set: async () => undefined, del: async () => undefined }),
  };
});
vi.mock("@/lib/better-auth-db", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  readOrgsWithTeamsForUser: async () => [{ id: "org-1", teams: [] }],
  readProjectGrantsForUser: async () => [],
  readUserIsPlatformAdmin: async () => false,
}));
vi.mock("@/lib/connector-access-resolver", () => ({
  resolveConnectorCanonicalAccessSync: () => ({
    status: "found",
    access: {
      owner: { ownerLevel: "workspace", ownerId: null, organizationId: null },
      policy: null, coOwnerUserIds: [], installedByUserId: null,
      accessDeclaration: { formatVersion: 1, mode: "default", scope: "workspace", source: "declared" },
    },
  }),
}));
vi.mock("@/lib/authz/audit", async (importOriginal) => ({ ...(await importOriginal<object>()), logAuditEvent: async () => undefined }));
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
vi.mock("../../../packages/agents/src/wayflow-preflight", () => ({ preflightWayflowAgent: async () => ({ code: "OK" }) }));
vi.mock("../../../packages/agents/src/agent-start-access", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  decideAgentStart: async () => ({ allowed: true, viaProject: null }),
}));

import "@/lib/connector-readiness.server";
import { registerCapabilityProvider } from "@/lib/extension-capabilities-registry";
import { registerConnectorReadinessProbe, resolveConnectorBadgeState } from "@/lib/connectors-registry.server";
import { createAgentBuilderPrimitiveHandlers } from "../../../packages/agents/src/mcp/handlers";
import { runAgentRunTriggerReleaseJob } from "../../../packages/agents/src/trigger-release-job";
import { setRunTriggerForActor } from "../../../packages/agents/src/trigger-service";

const unreadable = async () => { throw new Error("the store is down"); };
const silent = async () => {
  throw Object.defineProperty(new Error(), "message", {
    get() { throw new Error("cannot read the message"); },
  });
};
const present = async () => ({ state: "present" });
function connector(need: string, probe: () => Promise<{ connected: boolean }>, readPresence: () => Promise<unknown>) {
  const packageName = `@example/${need}-connector`;
  registerConnectorReadinessProbe(packageName, probe);
  registerCapabilityProvider("connection-configuration-presence", { packageName, impl: { readPresence } });
}
connector("missing", async () => ({ connected: false }), async () => ({ state: "absent" }));
connector("present", async () => ({ connected: true }), present);
connector("unreadable", unreadable, unreadable);
connector("silent", silent, silent);
connector("late", unreadable, present);
connector("odd", async () => ({ connected: "yes" }) as never, present);
for (const need of ["unchecked", "apollo", "gemini"]) {
  registerCapabilityProvider("connection-configuration-presence", { packageName: `@example/${need}-connector`, impl: { readPresence: present } });
}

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
    const answer = await createAgentBuilderPrimitiveHandlers()["agent_run"]!({
      primitiveName: "agent_run",
      input: { packageName: AGENT },
      actor: { actorType: "human", source: "mcp", userId: "user-1", orgId: "org-1" },
      mode: "deterministic",
    } as never);
    return (answer as { error?: string }).error ?? "";
  },
};
const PAIRS = (road: string) => [
  { pair: "missing beside unreadable is refused", needs: ["missing", "unreadable"], starts: false },
  { pair: "missing beside present is refused", needs: ["missing", "present"], starts: false },
  road === "a start from the chat"
    ? {
        pair: "unreadable beside present is refused at enqueue",
        needs: ["unreadable", "present"],
        starts: false,
        error: "Run failed: Connection availability could not be confirmed. Try again later.",
      }
    : { pair: "unreadable beside present starts", needs: ["unreadable", "present"], starts: true },
  { pair: "late beside present starts", needs: ["late", "present"], starts: true },
  { pair: "missing beside an error with an unreadable message is refused", needs: ["missing", "silent"], starts: false },
  { pair: "unreadable beside missing is refused", needs: ["unreadable", "missing"], starts: false },
  { pair: "present beside missing is refused", needs: ["present", "missing"], starts: false },
  { pair: "an answer nobody defines beside missing is refused", needs: ["odd", "missing"], starts: false },
  { pair: "missing beside an answer nobody defines is refused", needs: ["missing", "odd"], starts: false },
];

beforeEach(() => {
  state.started.length = 0;
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  return () => vi.restoreAllMocks();
});

it("a check that throws is not readable, one that says no is missing -6981", async () => {
  const read = (need: string) => resolveConnectorBadgeState(`@example/${need}-connector`, { userId: "user-1", organizationId: null });
  for (const need of ["unreadable", "silent", "late"]) expect(await read(need)).toEqual({ connected: false, unknown: true });
  expect(await read("missing")).toEqual({ connected: false });
  expect(await read("present")).toEqual({ connected: true });
});

it.each(Object.keys(ROADS))("%s asks for the connections in the organization of the run", async (road) => {
  const asked: unknown[] = [];
  registerConnectorReadinessProbe("@example/present-connector", async (ctx) => {
    asked.push(ctx);
    return { connected: true };
  });
  state.needs = ["present"];
  await ROADS[road]!();
  expect(state.started).toEqual([RUN]);
  expect(asked).toEqual([{ userId: "user-1", organizationId: "org-1" }]);
});

// red-first-pin: the release job 'missing beside present is refused' -6981
// red-first-pin: a run right after setup 'missing beside present is refused' -6981
// red-first-pin: a start from the chat 'missing beside present is refused' -6981
describe.each(Object.keys(ROADS))("%s", (road) => {
  it.each(PAIRS(road))("$pair -6981", async ({ needs, starts, error }) => {
    state.needs = needs;
    const said = await ROADS[road]!();
    expect(state.started).toEqual(starts ? [RUN] : []);
    if (starts || error) expect(said).toBe(error ?? "");
    const named = new Set(said.match(/\b[\w-]+-connector\b/g) ?? []);
    expect([...named]).toEqual(starts || error ? [] : ["missing-connector"]);
  });
});

// Each kind of answer on each road. The enqueue of the chat reads these connections as present.
const ANSWERS = [
  { kind: "status connected", need: "apollo", status: { status: "connected" }, starts: true },
  { kind: "status not_connected", need: "apollo", status: { status: "not_connected" }, starts: false },
  { kind: "status incomplete", need: "apollo", status: { status: "incomplete" }, starts: false },
  { kind: "a status the connectors do not define", need: "apollo", status: { status: "unknown" }, starts: true },
  { kind: "an empty status", need: "apollo", status: { status: "" }, starts: true },
  { kind: "no status", need: "apollo", status: {}, starts: true },
  { kind: "neither true nor false", need: "odd", starts: true },
  { kind: "no check", need: "unchecked", starts: true },
  { kind: "a module that is not loaded", need: "gemini", starts: true },
];
// red-first-pin: one answer, the release job 'status connected' -6981
// red-first-pin: one answer, the release job 'status not_connected' -6981
// red-first-pin: one answer, the release job 'status incomplete' -6981
// red-first-pin: one answer, a run right after setup 'status connected' -6981
// red-first-pin: one answer, a run right after setup 'status not_connected' -6981
// red-first-pin: one answer, a run right after setup 'status incomplete' -6981
// red-first-pin: one answer, a start from the chat 'status connected' -6981
// red-first-pin: one answer, a start from the chat 'status not_connected' -6981
// red-first-pin: one answer, a start from the chat 'status incomplete' -6981
describe.each(Object.keys(ROADS))("one answer, %s", (road) => {
  it.each(ANSWERS)("$kind -6981", async ({ need, status, starts }) => {
    state.needs = [need];
    state.status = status;
    const said = await ROADS[road]!();
    expect(state.started).toEqual(starts ? [RUN] : []);
    if (starts) expect(said).toBe("");
    else expect(said).toContain(`${need}-connector`);
  });
});

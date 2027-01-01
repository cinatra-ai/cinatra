/**
 * cinatra#7093: choosing when a run starts is a start of the agent, so the access set on the agent
 * is asked there too, and a refused choice leaves nothing behind.
 *
 * Real: the schedule setter and the access decision. Doubles: the stores, the queue, the
 * memberships, the session authority and the trigger gate. All people are made up.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { triggerConfigSetSchema } from "../../../trigger/src/mcp/schemas";
import { assertAgentStartAllowed } from "../agent-start-access";
import { resolveActorGrantsForUserInOrg } from "@/lib/auth-session";
import { syncRunTriggerPmTask } from "@/lib/pm-integration-providers";

const RUN_ID = "run-7093";
const ORG = "org-7093";

const state = vi.hoisted(() => ({
  status: "pending_trigger",
  runBy: "member",
  startedByRunId: null as string | null,
  previous: null as { triggerType: string; enabled: boolean; jobSchedulerId: string } | null,
  admins: [] as string[],
}));
const store = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readAgentTemplateById: vi.fn(),
  transitionRunStatus: vi.fn(async (_runId: string, from: string, to: string) => {
    if (from !== state.status) throw new store.RunTransitionError("stale_from_status");
    state.status = to;
  }),
  RunTransitionError: class RunTransitionError extends Error {
    code: string;
    constructor(code: string) {
      super(code);
      this.code = code;
    }
  },
}));
const triggerStore = vi.hoisted(() => ({
  createOrUpdateRunTrigger: vi.fn(async () => undefined),
  readRunTriggerByRunId: vi.fn(async () => state.previous),
  deleteRunTriggerByRunId: vi.fn(async () => undefined),
  stopRunTriggerInDb: vi.fn(async () => undefined),
}));
const schedule = vi.hoisted(() => ({
  scheduleTrigger: vi.fn(async () => ({ jobSchedulerId: "sched-7093" })),
  cancelTriggerSchedule: vi.fn(async () => undefined),
}));
const enqueue = vi.hoisted(() => ({
  enqueueAgentRun: vi.fn(async () => ({ runId: "", jobId: "", status: "queued" as const })),
  enqueueDepsForTemplate: vi.fn(() => ({})),
}));

vi.mock("server-only", () => ({}));
vi.mock("../agent-start-access", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agent-start-access")>();
  return { ...actual, assertAgentStartAllowed: vi.fn(actual.assertAgentStartAllowed) };
});
vi.mock("../trigger-claim", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  withTriggerClaim: async (_runId: string, body: (live: typeof state.previous) => Promise<unknown>) => body(state.previous),
}));
vi.mock("../store", () => store);
vi.mock("../trigger-store", () => triggerStore);
vi.mock("../trigger-schedule", () => schedule);
vi.mock("../trigger-gate", () => ({ clearTriggerReleased: async () => undefined, openTriggerGateFlag: async () => undefined }));
vi.mock("../recommendation-hold", () => ({ maybeHoldRunForRecommendation: vi.fn(async () => ({ held: false })) }));
vi.mock("@/lib/org-write/authority", () => ({ verifySessionAuthority: vi.fn(async () => ({ ok: true })) }));
vi.mock("@/lib/pm-integration-providers", () => ({
  syncRunTriggerPmTask: vi.fn(async () => undefined),
  deleteRunTriggerPmTask: vi.fn(async () => undefined),
}));
vi.mock("@/lib/agent-run-enqueue", () => enqueue);
vi.mock("@/lib/auth-session", () => ({
  resolveActorGrantsForUserInOrg: vi.fn(async () => ({ orgRole: "member", teamIds: [], projectGrants: [] })),
  resolveOrgRoleForUser: vi.fn(async () => "member"),
}));
vi.mock("@/lib/better-auth-db", () => ({ readUserIsPlatformAdminStrict: vi.fn(async (id: string) => state.admins.includes(id)) }));
vi.mock("@cinatra-ai/extensions/permissions-store", () => ({
  readExtensionInstalledBy: vi.fn(async () => null),
  readExtensionCoOwners: vi.fn(async () => []),
}));
vi.mock("@/lib/authz", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  logAuditEvent: vi.fn(async () => undefined),
}));

import { AGENT_TEMPLATE_SCOPE_START_REFUSAL } from "../auth-policy";
import { setRunTriggerForActor, type SetTriggerForActorArgs } from "../trigger-service";

const ownerOnly = {
  runListVisibility: ["owner"],
  runDataVisibility: ["owner"],
  runExecuteVisibility: ["owner"],
  allowRunSharing: false,
};
const tomorrow = () => new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 16);
const KINDS: Record<string, () => SetTriggerForActorArgs> = {
  "run now": () => ({ runId: RUN_ID, triggerType: "immediate" }),
  "a later time": () => ({ runId: RUN_ID, triggerType: "scheduled", scheduledAt: tomorrow(), timezone: "UTC" }),
  "a repeating time": () => ({ runId: RUN_ID, triggerType: "recurring", cronExpression: "0 9 * * *", timezone: "UTC" }),
};
const nothingIsLeft = () => {
  expect(triggerStore.createOrUpdateRunTrigger).not.toHaveBeenCalled();
  expect(triggerStore.deleteRunTriggerByRunId).not.toHaveBeenCalled();
  expect(triggerStore.stopRunTriggerInDb).not.toHaveBeenCalled();
  expect(schedule.cancelTriggerSchedule).not.toHaveBeenCalled();
  expect(syncRunTriggerPmTask).not.toHaveBeenCalled();
  expect(schedule.scheduleTrigger).not.toHaveBeenCalled();
  expect(enqueue.enqueueAgentRun).not.toHaveBeenCalled();
  expect(store.transitionRunStatus).not.toHaveBeenCalled();
};

beforeEach(() => {
  vi.clearAllMocks();
  state.previous = null;
  Object.assign(state, { status: "pending_trigger", runBy: "member", startedByRunId: null, admins: [] });
  store.readAgentRunById.mockImplementation(async () => ({
    id: RUN_ID,
    runBy: state.runBy,
    templateId: "tpl-7093",
    orgId: ORG,
    status: state.status,
    startedByRunId: state.startedByRunId,
  }));
  store.readAgentTemplateById.mockImplementation(async () => ({
    id: "tpl-7093",
    ownerLevel: "organization",
    ownerId: ORG,
    creatorId: "creator",
    agentAuthPolicy: ownerOnly,
  }));
});

describe("the schedule step asks the access set on the agent (cinatra#7093)", () => {
  it.each(Object.keys(KINDS))("refuses %s to a person the setting does not name", async (kind) => {
    const result = await setRunTriggerForActor({ userId: "member", source: "ui" }, KINDS[kind]!());
    expect(result).toEqual({ ok: false, error: AGENT_TEMPLATE_SCOPE_START_REFUSAL });
    nothingIsLeft();
  });

  it("lets a person the setting names choose a later time", async () => {
    state.runBy = "creator";
    const result = await setRunTriggerForActor({ userId: "creator", source: "ui" }, KINDS["a later time"]!());
    expect(result).toMatchObject({ ok: true });
    expect(triggerStore.createOrUpdateRunTrigger).toHaveBeenCalled();
  });

  it.each(Object.keys(KINDS))("answers %s with an error that can be tried again when the memberships cannot be read", async (kind) => {
    state.runBy = "creator";
    vi.mocked(resolveActorGrantsForUserInOrg).mockRejectedValueOnce(new Error("connection lost"));
    const result = await setRunTriggerForActor({ userId: "creator", source: "ui" }, KINDS[kind]!());
    expect(result).toEqual({
      ok: false,
      error: "Who may start this agent could not be read. Nothing was started. Try again.",
      retryable: true,
    });
    nothingIsLeft();
    // The same choice, once the memberships can be read again.
    expect(await setRunTriggerForActor({ userId: "creator", source: "ui" }, KINDS[kind]!())).toMatchObject({ ok: true });
    if (kind === "run now") expect(enqueue.enqueueAgentRun).toHaveBeenCalledTimes(1);
    else expect(triggerStore.createOrUpdateRunTrigger).toHaveBeenCalled();
  });

  it("asks a tool call under the role of a member as a member", async () => {
    state.admins = ["member"];
    const caller = { actorType: "human", source: "mcp", userId: "member", platformRole: "member" };
    const result = await setRunTriggerForActor({ userId: "member", source: "mcp", caller }, KINDS["a later time"]!());
    expect(result).toEqual({ ok: false, error: AGENT_TEMPLATE_SCOPE_START_REFUSAL });
    nothingIsLeft();
  });

  it.each([
    ["immediate", true, "refused"],
    ["immediate", false, "refused"],
    ["scheduled", true, "refused"],
    ["scheduled", false, "disabled"],
    ["recurring", true, "refused"],
    ["recurring", false, "disabled"],
  ] as const)("MCP %s with enabled=%s is %s", async (triggerType, enabled, expected) => {
    state.previous = { triggerType: "recurring", enabled: true, jobSchedulerId: "previous" };
    const scheduledAt = new Date(Date.now() + 86_400_000).toISOString();
    const input = triggerConfigSetSchema.parse({
      runId: RUN_ID,
      triggerType,
      enabled,
      scheduledAt: triggerType === "scheduled" ? scheduledAt : undefined,
      cronExpression: triggerType === "recurring" ? "0 9 * * *" : undefined,
    });
    const caller = { actorType: "human", source: "mcp", userId: "member", platformRole: "member" };
    const result = await setRunTriggerForActor({ userId: caller.userId, role: null, source: caller.source, caller }, {
      ...input,
      scheduledAt: input.scheduledAt ?? undefined,
      cronExpression: input.cronExpression ?? undefined,
    });
    if (expected === "refused") {
      expect(assertAgentStartAllowed).toHaveBeenCalledWith({
        templateId: "tpl-7093", orgId: ORG, userId: "member", caller,
      });
      expect(result).toEqual({ ok: false, error: AGENT_TEMPLATE_SCOPE_START_REFUSAL });
      nothingIsLeft();
      return;
    }

    expect(assertAgentStartAllowed).not.toHaveBeenCalled();
    expect(result).toEqual({ ok: true, runId: RUN_ID, jobSchedulerId: "sched-7093" });
    expect(triggerStore.createOrUpdateRunTrigger).toHaveBeenCalledTimes(1);
    expect(triggerStore.createOrUpdateRunTrigger).toHaveBeenCalledWith(expect.objectContaining({
      runId: RUN_ID,
      triggerType,
      enabled: false,
      scheduledAt: triggerType === "scheduled" ? new Date(scheduledAt) : null,
      jobSchedulerId: "sched-7093",
    }));
    expect(schedule.cancelTriggerSchedule).toHaveBeenCalledWith({ triggerType: "recurring", jobSchedulerId: "previous" });
    expect(enqueue.enqueueAgentRun).not.toHaveBeenCalled();
  });

  it("checks a new start even when another run initiated this run", async () => {
    state.startedByRunId = "earlier-run";
    const result = await setRunTriggerForActor({ userId: "member", source: "ui" }, KINDS["run now"]!());
    expect(result).toEqual({ ok: false, error: AGENT_TEMPLATE_SCOPE_START_REFUSAL });
    nothingIsLeft();
  });
});

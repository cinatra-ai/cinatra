// Real release job, recurring launch, start decision and membership reader.
// Persistence, dispatch, membership lookup and external services are doubles.
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  status: "armed",
  child: false,
  visibility: "team:blue",
  midRun: false,
  setupQueued: false,
  replaceOnExit: false,
  failedSchedule: null as string | null,
  trigger: {
    runId: "run", triggerType: "scheduled", enabled: true, stoppedAt: null,
    jobSchedulerId: "trigger-release-run", updatedAt: new Date(),
    releasedAt: null as Date | null, lastFiredAt: null as Date | null,
  },
}));
const doubles = vi.hoisted(() => ({
  grants: vi.fn(async () => ({ teamIds: ["blue"], projectGrants: [] })),
  audit: vi.fn(),
  preflight: vi.fn(async () => ({ kind: "no-link" })),
  create: vi.fn(async () => ({ id: "copy", status: "pending_input", orgId: "org" })),
  fail: vi.fn(async () => { state.failedSchedule = state.trigger.jobSchedulerId; }),
  gate: vi.fn(),
  stamp: vi.fn(),
  enqueue: vi.fn(),
  advance: vi.fn(),
  stale: class extends Error { code = "stale_from_status"; },
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth-session", () => ({
  resolveActorGrantsForUserInOrg: doubles.grants,
  resolveOrgRoleForUser: async () => "member",
  isPlatformAdmin: () => false,
}));
vi.mock("@/lib/authz", async (original) => ({ ...await original<object>(), logAuditEvent: doubles.audit }));
vi.mock("@/lib/better-auth-db", () => ({ readUserIsPlatformAdmin: async () => false }));
vi.mock("@cinatra-ai/extensions/permissions-store", () => ({
  readExtensionInstalledBy: async () => null, readExtensionCoOwners: async () => [],
}));
vi.mock("../store", () => ({
  readAgentRunById: async () => ({
    id: "run", templateId: "tpl", orgId: "org", runBy: "person", status: state.status,
    startedByRunId: state.child ? "parent" : null,
    startedAt: state.midRun ? new Date() : null,
    lifecycleMoment: state.setupQueued ? "hitl" : null,
  }),
  readAgentTemplateById: async () => ({
    id: "tpl", ownerLevel: "user", ownerId: "other", creatorId: "other",
    triggerMode: "full", gatedSteps: ["step"],
    agentAuthPolicy: {
      runExecuteVisibility: [state.visibility], runListVisibility: ["owner"],
      runDataVisibility: ["owner"], allowRunSharing: false,
    },
  }),
  createAgentRunPendingInput: doubles.create,
  transitionRunStatus: doubles.fail,
  RunTransitionError: doubles.stale,
}));
vi.mock("../trigger-store", () => ({
  readRunTriggerByRunId: async () => ({ ...state.trigger }),
  createOrUpdateRunTrigger: vi.fn(),
  markTriggerFiredInDb: doubles.stamp,
}));
vi.mock("../trigger-claim", () => ({
  withTriggerClaim: async (_id: string, body: (live: unknown) => Promise<unknown>) => {
    try {
      return await body({ ...state.trigger });
    } finally {
      // A waiting save takes the claim at the earliest possible instant.
      // The service refuses a replacement once the run has failed.
      if (state.replaceOnExit && !state.failedSchedule) state.trigger.jobSchedulerId = "trigger-release-run-new";
    }
  },
  TriggerClaimUnavailableError: class extends Error {},
}));
vi.mock("../trigger-gate", () => ({ markTriggerReleased: doubles.gate }));
vi.mock("../trigger-schedule", () => ({ scheduleTrigger: vi.fn(), cancelTriggerSchedule: vi.fn() }));
vi.mock("../pm-link-store", () => ({ deletePmLinkByRunId: vi.fn() }));
vi.mock("../recommendation-hold", () => ({ maybeHoldRunForRecommendation: vi.fn() }));
vi.mock("@/lib/org-write/run-creation-authority", () => ({ resolveRunCreationAuthority: vi.fn() }));
vi.mock("../lifecycle-part-outbox", () => ({ emitLifecycleMomentOpened: vi.fn() }));
vi.mock("../lifecycle-coordinator", async (original) => ({
  ...await original<object>(), advanceAgentRun: doubles.advance, clearRunLifecycleMoment: vi.fn(),
}));
vi.mock("@/lib/agent-run-enqueue", () => ({ enqueueAgentRun: doubles.enqueue }));
vi.mock("@/lib/background-jobs", () => ({ ensureBackgroundJobRuntime: vi.fn() }));
vi.mock("@/lib/pm-integration-providers", () => ({ readRunTriggerPmState: doubles.preflight }));
vi.mock("@/lib/org-write/agent-run-authority-mint", () => ({ mintTriggerReleaseAuthority: () => ({}) }));
vi.mock("@/lib/org-write/dispatch-freeze", () => ({ readOrgArchivedAtForDispatch: async () => false }));

import { runAgentRunTriggerReleaseJob } from "../trigger-release-job";

const fire = () => runAgentRunTriggerReleaseJob({ runId: "run" },
  state.trigger.triggerType === "scheduled" ? "trigger-release-run" : "repeat:trigger-release-run:123");

beforeEach(() => {
  vi.clearAllMocks();
  // Released jobs and open setups may leave a one-shot lookup unused.
  doubles.grants.mockReset().mockResolvedValue({ teamIds: ["blue"], projectGrants: [] });
  Object.assign(state, {
    midRun: false, setupQueued: false,
    status: "armed", child: false, visibility: "team:blue", replaceOnExit: false, failedSchedule: null,
  });
  Object.assign(state.trigger, {
    triggerType: "scheduled", jobSchedulerId: "trigger-release-run", releasedAt: null, lastFiredAt: null,
  });
  doubles.advance.mockImplementation(async ({ run }) => {
    if (run.id === "run" && state.status !== "armed") throw new doubles.stale();
  });
});

const answers = ["yes", "no", "unreadable"] as const;
function answer(value: typeof answers[number]) {
  if (value === "unreadable") doubles.grants.mockRejectedValueOnce(new Error("offline"));
  if (value === "no") doubles.grants.mockResolvedValueOnce({ teamIds: [], projectGrants: [] });
}
function noStart() {
  for (const fn of [doubles.gate, doubles.create, doubles.stamp, doubles.advance, doubles.enqueue]) {
    expect(fn).not.toHaveBeenCalled();
  }
}

describe("one-off access at fire time", () => {
  // Setting a time arms pending_input/pending_trigger. Setup can still be open
  // (pending_approval). A released gate can precede both setup completion and
  // armed -> queued. Running and ended runs cannot take a new one-off start.
  for (const status of ["armed", "queued", "pending_approval", "queued during setup"]) {
    for (const phase of ["first", "released"]) {
      it.each(answers)(status + " / " + phase + " / %s", async (value) => {
        state.setupQueued = status === "queued during setup";
        state.status = state.setupQueued ? "queued" : status;
        const retry = phase === "released";
        if (retry) state.trigger.releasedAt = new Date();
        answer(value);
        if (!retry && value === "unreadable") {
          await expect(fire()).rejects.toThrow("Could not read memberships");
          noStart();
          expect(doubles.fail).not.toHaveBeenCalled();
          expect(doubles.audit).not.toHaveBeenCalledWith(expect.objectContaining({ decision: "denied", resourceType: "agent_run" }));
          await fire(); // next BullMQ attempt, with memberships available again
        } else {
          await fire();
        }
        expect(doubles.grants).toHaveBeenCalledTimes(retry ? 0 : value === "unreadable" ? 2 : 1);
        if (!retry && value === "no") {
          noStart();
          expect(doubles.fail).toHaveBeenCalledWith("run", state.status, "failed", expect.anything(), {},
            { unreleasedTrigger: state.trigger });
        } else {
          expect(doubles.fail).not.toHaveBeenCalled();
          expect(doubles.gate).toHaveBeenCalledWith("run");
          expect(doubles.enqueue).toHaveBeenCalledTimes(status === "pending_approval" ? 0 : 1);
        }
      });
    }
  }

  // A retry can arrive after execution has progressed or the run has ended.
  // None of these states can be the target of a new one-off start.
  for (const status of ["running", "waiting_trigger", "mid-run approval", "completed", "failed", "stopped"]) {
    it.each(answers)(status + " / released / %s", async (value) => {
      state.midRun = status === "mid-run approval";
      state.status = state.midRun ? "pending_approval" : status;
      state.trigger.releasedAt = new Date();
      answer(value);
      await fire();
      expect(doubles.grants).not.toHaveBeenCalled();
      expect(doubles.fail).not.toHaveBeenCalled();
      expect(doubles.enqueue).not.toHaveBeenCalled();
    });
  }

  it("a save waiting at refusal cannot install its replacement before the failure", async () => {
    state.replaceOnExit = true;
    answer("no");
    await fire();
    expect(state.failedSchedule).toBe("trigger-release-run");
    noStart();
  });

  it("leaves a replacement installed during preflight alone", async () => {
    doubles.preflight.mockImplementationOnce(async () => {
      state.trigger.jobSchedulerId = "trigger-release-run-new";
      return { kind: "no-link" };
    });
    answer("no");
    await fire();
    expect(doubles.fail).not.toHaveBeenCalled();
    expect(doubles.grants).not.toHaveBeenCalled();
    noStart();
  });

  it("does not ask again for a child run", async () => {
    state.child = true;
    await fire();
    expect(doubles.grants).not.toHaveBeenCalled();
    expect(doubles.enqueue).toHaveBeenCalledOnce();
  });
});

// Recurrence never releases the source. lastFiredAt records a previous copy,
// so even a later tick or a retry before creation must ask for a fresh start.
describe("recurring access at fire time", () => {
  for (const status of [
    "armed", "queued", "running", "waiting_trigger", "completed", "failed", "stopped",
    "pending_approval", "queued during setup", "mid-run approval",
  ]) {
    for (const phase of ["first tick", "later tick"]) {
      it.each(answers)(status + " / " + phase + " / %s", async (value) => {
        state.midRun = status === "mid-run approval";
        state.setupQueued = status === "queued during setup";
        state.status = state.midRun ? "pending_approval" : state.setupQueued ? "queued" : status;
        state.trigger.triggerType = "recurring";
        if (phase === "later tick") state.trigger.lastFiredAt = new Date();
        answer(value);
        if (status === "pending_approval" || state.setupQueued) {
          await fire(); // setup still open
          expect(doubles.grants).not.toHaveBeenCalled();
          noStart();
        } else if (value === "no") {
          await expect(fire()).rejects.toMatchObject({ code: "AGENT_TEMPLATE_SCOPE_DENIED" });
          noStart();
        } else {
          if (value === "unreadable") {
            await expect(fire()).rejects.toThrow("Could not read memberships");
            noStart();
          }
          await fire();
          expect(doubles.create).toHaveBeenCalledOnce();
          expect(doubles.gate).toHaveBeenCalledWith("copy");
          expect(doubles.advance).toHaveBeenCalledOnce();
          expect(doubles.stamp).toHaveBeenCalledWith("run");
        }
        expect(doubles.fail).not.toHaveBeenCalled();
      });
    }
  }
});

it.each(["scheduled", "recurring"])("%s allows workspace access while memberships are unavailable", async (kind) => {
  state.trigger.triggerType = kind;
  state.visibility = "workspace";
  answer("unreadable");
  await fire();
  expect(doubles.grants).toHaveBeenCalledWith("person", "org");
  expect(doubles.gate).toHaveBeenCalledWith(kind === "scheduled" ? "run" : "copy");
});

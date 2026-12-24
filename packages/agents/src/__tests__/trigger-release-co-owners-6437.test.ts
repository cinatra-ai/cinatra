/**
 * cinatra#6437 — a run a schedule starts carries the co-owners of the run that
 * defines the schedule. The REAL release job runs; the stores are doubles that
 * record what reaches them. The policy, the agent's own access, the account kind
 * and the membership are the ones an add by hand asks.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  log: [] as string[],
  coOwners: [] as Array<{ userId: string; grantedBy: string }>,
  template: null as unknown,
  agentPolicy: null as unknown,
  humans: [] as string[],
  members: [] as string[],
  failFor: null as string | null,
  sourceRun: {} as Record<string, unknown>,
  /** Runs while the tick waits for the trigger claim. */
  whileWaiting: null as (() => void) | null,
}));

vi.mock("server-only", () => ({}));
vi.mock("../trigger-claim", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../trigger-claim")>();
  const { readRunTriggerByRunId } = await import("../trigger-store");
  return {
    ...actual,
    withTriggerClaim: async (runId: string, body: (live: unknown) => Promise<unknown>) => {
      h.whileWaiting?.();
      return body(await readRunTriggerByRunId(runId));
    },
  };
});
vi.mock("../trigger-store", () => ({
  readRunTriggerByRunId: vi.fn(async () => ({
    runId: "run-source",
    triggerType: "recurring",
    enabled: true,
    timezone: "UTC",
    jobSchedulerId: "sched_1",
    stoppedAt: null,
    updatedAt: new Date("2026-06-24T09:00:00.000Z"),
  })),
  createOrUpdateRunTrigger: vi.fn(async () => undefined),
  deleteRunTriggerByRunId: vi.fn(async () => undefined),
}));
vi.mock("../trigger-gate", () => ({
  markTriggerReleased: vi.fn(async (runId: string) => {
    h.log.push(`release:${runId}`);
  }),
}));
vi.mock("../store", () => ({
  readAgentRunById: vi.fn(async () => h.sourceRun),
  readAgentTemplateById: vi.fn(async () => h.template),
  createAgentRunPendingInput: vi.fn(async (input: Record<string, unknown>) => ({ ...input, id: "run-clone" })),
  transitionRunStatus: vi.fn(async () => undefined),
  RunTransitionError: class extends Error {},
}));
vi.mock("../db", () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ orderBy: async () => h.coOwners }) }) }),
    insert: () => ({
      values: (row: { runId: string; userId: string; grantedBy: string }) => ({
        onConflictDoNothing: async () => {
          h.log.push(`run-list:${row.runId}:${row.userId}:${row.grantedBy}`);
        },
      }),
    }),
  },
}));
vi.mock("@cinatra-ai/extensions/permissions-store", () => ({
  readExtensionAccessPolicy: vi.fn(async () => h.agentPolicy),
  addExtensionCoOwner: vi.fn(async (kind: string, runId: string, userId: string, grantedBy: string) => {
    if (h.failFor === userId) throw new Error("insert failed");
    h.log.push(`${kind}:${runId}:${userId}:${grantedBy}`);
  }),
}));
vi.mock("@/lib/better-auth-db", async () => {
  const { pgTable, text } = await import("drizzle-orm/pg-core");
  return {
    betterAuthUsers: pgTable("user", { id: text("id"), userType: text("userType") }),
    betterAuthDb: {
      select: () => ({ from: () => ({ where: async () => h.humans.map((id) => ({ id })) }) }),
    },
  };
});
vi.mock("@/lib/auth-session", () => ({
  resolveOrgRoleForUser: vi.fn(async (_org: string, userId: string) =>
    h.members.includes(userId) ? "member" : undefined,
  ),
}));
vi.mock("../pm-link-store", () => ({ deletePmLinkByRunId: vi.fn(async () => undefined) }));
vi.mock("../trigger-schedule", () => ({
  scheduleTrigger: vi.fn(async () => ({ jobSchedulerId: "s" })),
  cancelTriggerSchedule: vi.fn(async () => undefined),
}));
vi.mock("@/lib/background-jobs", () => ({
  enqueueBackgroundJob: vi.fn(async () => undefined),
  BACKGROUND_JOB_NAMES: {},
}));
vi.mock("@/lib/pm-integration-providers", () => ({
  readRunTriggerPmState: vi.fn(async () => ({ kind: "no-provider" })),
}));
vi.mock("@/lib/agent-run-enqueue", () => ({ enqueueAgentRun: vi.fn(async () => undefined) }));

const policy = (allowRunSharing: boolean, list = ["organization"]) => ({
  runListVisibility: list,
  runDataVisibility: list,
  runExecuteVisibility: list,
  allowRunSharing,
});

async function fire() {
  const { runAgentRunTriggerReleaseJob } = await import("../trigger-release-job");
  await runAgentRunTriggerReleaseJob({ runId: "run-source" }, "job-1");
}
const RELEASED = "release:run-clone";
const carried = (userId: string) => [
  `agent_run:run-clone:${userId}:granter`,
  `run-list:run-clone:${userId}:granter`,
];

beforeEach(() => {
  h.log.length = 0;
  h.coOwners = [
    { userId: "co-1", grantedBy: "granter" },
    { userId: "co-2", grantedBy: "granter" },
  ];
  h.template = { id: "tpl-1", agentAuthPolicy: policy(true) };
  h.agentPolicy = policy(true);
  h.humans = ["starter", "co-1", "co-2"];
  h.members = ["starter", "co-1", "co-2"];
  h.failFor = null;
  h.whileWaiting = null;
  h.sourceRun = {
    id: "run-source",
    templateId: "tpl-1",
    runBy: "starter",
    orgId: "org-1",
    projectId: null,
    inputParams: {},
    authPolicy: null,
  };
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("cinatra#6437 — a scheduled run carries the defining run's co-owners", () => {
  it("both co-owners are on the new run before it is released", async () => {
    await fire();
    expect(h.log).toEqual([...carried("co-1"), ...carried("co-2"), RELEASED]);
  });

  it("the owner is not written as a co-owner of their own run", async () => {
    h.coOwners.unshift({ userId: "starter", grantedBy: "granter" });
    await fire();
    expect(h.log).toEqual([...carried("co-1"), ...carried("co-2"), RELEASED]);
  });

  it("a person who left the organization, or is no human account, is not carried", async () => {
    h.members = ["starter", "co-2"];
    await fire();
    expect(h.log).toEqual([...carried("co-2"), RELEASED]);

    h.log.length = 0;
    h.members = ["starter", "co-1", "co-2"];
    h.humans = ["starter", "co-1"];
    await fire();
    expect(h.log).toEqual([...carried("co-1"), RELEASED]);
  });

  it("a person removed, or sharing switched off, while the tick waits for the claim gives nobody a right on the new run", async () => {
    h.whileWaiting = () => { h.coOwners = h.coOwners.filter((row) => row.userId !== "co-1"); };
    await fire();
    expect(h.log).toEqual([...carried("co-2"), RELEASED]);

    for (const switchOff of [
      () => { h.template = { id: "tpl-1", agentAuthPolicy: policy(false) }; },
      () => { h.sourceRun = { ...h.sourceRun, authPolicy: policy(false) }; },
      () => { h.members = []; },
    ]) {
      h.log.length = 0;
      h.template = { id: "tpl-1", agentAuthPolicy: policy(true) };
      h.sourceRun = { ...h.sourceRun, authPolicy: null };
      h.whileWaiting = switchOff;
      await fire();
      expect(h.log).toEqual([RELEASED]);
    }
  });

  it("one failed write stops neither the other co-owner nor the run", async () => {
    h.failFor = "co-1";
    await fire();
    expect(h.log).toEqual([...carried("co-2"), RELEASED]);
  });

  it("nobody is carried when the agent's policy, the run's own policy or the agent's access refuses an add", async () => {
    // The switch on, first: the refusals below are the policy's, not an empty list's.
    await fire();
    expect(h.log).toEqual([...carried("co-1"), ...carried("co-2"), RELEASED]);

    const refuse = async (change: () => void) => {
      h.log.length = 0;
      h.template = { id: "tpl-1", agentAuthPolicy: policy(true) };
      h.agentPolicy = policy(true);
      h.sourceRun.authPolicy = null;
      change();
      await fire();
      expect(h.log).toEqual([RELEASED]);
    };
    await refuse(() => { h.template = { id: "tpl-1", agentAuthPolicy: policy(false) }; });
    await refuse(() => { h.template = { id: "tpl-1", agentAuthPolicy: null }; });
    await refuse(() => { h.sourceRun.authPolicy = policy(false); });
    await refuse(() => { h.agentPolicy = policy(true, ["owner"]); });
    await refuse(() => { h.agentPolicy = null; });
  });
});

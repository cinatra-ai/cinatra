/**
 * cinatra#6437 — a run a schedule starts carries the co-owners of the run that
 * defines the schedule. The REAL release job runs; the stores are doubles that
 * record what reaches them. What the one deciding statement answers against real rows
 * (a removal, a switch-off, a departure) is in run-owners-told-6437.integration.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  log: [] as string[],
  coOwners: [] as Array<{ userId: string; grantedBy: string }>,
  /** The policies as stored, as the one read of them answers. */
  basis: null as Record<string, string | null> | null,
  failFor: null as string | null,
  sourceRun: {} as Record<string, unknown>,
}));

vi.mock("server-only", () => ({}));
vi.mock("../trigger-claim", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../trigger-claim")>();
  const { readRunTriggerByRunId } = await import("../trigger-store");
  return {
    ...actual,
    withTriggerClaim: async (runId: string, body: (live: unknown) => Promise<unknown>) => {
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
  readAgentTemplateById: vi.fn(async () => ({ id: "tpl-1" })),
  createAgentRunPendingInput: vi.fn(async (input: Record<string, unknown>) => ({ ...input, id: "run-clone" })),
  transitionRunStatus: vi.fn(async () => undefined),
  RunTransitionError: class extends Error {},
}));
vi.mock("../db", async () => {
  const { PgDialect } = await import("drizzle-orm/pg-core");
  type Query = Parameters<InstanceType<typeof PgDialect>["sqlToQuery"]>[0];
  return {
    db: {
      select: () => ({ from: () => ({ where: () => ({ orderBy: async () => h.coOwners }) }) }),
      execute: async (query: Query) => {
        const { sql, params } = new PgDialect().sqlToQuery(query);
        if (!sql.includes("INSERT INTO")) return { rows: h.basis ? [h.basis] : [] };
        const person = h.coOwners.find((row) => params.includes(row.userId))!.userId;
        if (h.failFor === person) throw new Error("insert failed");
        expect(params).toEqual(expect.arrayContaining(["run-source", "run-clone", h.basis!.agent_access]));
        h.log.push(`grant:${person}`);
        return { rows: [] };
      },
    },
  };
});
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

const policy = (allowRunSharing: boolean, list = ["org"]) =>
  JSON.stringify({
    runListVisibility: list,
    runDataVisibility: list,
    runExecuteVisibility: list,
    allowRunSharing,
  });
const SHARING_ON = { run_policy: null, run_access: null, agent_policy: policy(true), agent_access: policy(true) };

async function fire() {
  const { runAgentRunTriggerReleaseJob } = await import("../trigger-release-job");
  await runAgentRunTriggerReleaseJob({ runId: "run-source" }, "job-1");
}
const RELEASED = "release:run-clone";

beforeEach(() => {
  h.log.length = 0;
  h.coOwners = [
    { userId: "co-1", grantedBy: "granter" },
    { userId: "co-2", grantedBy: "granter" },
  ];
  h.basis = SHARING_ON;
  h.failFor = null;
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
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("cinatra#6437 — a scheduled run carries the defining run's co-owners", () => {
  it("each co-owner is carried in one statement of their own, before the new run is released", async () => {
    await fire();
    expect(h.log).toEqual(["grant:co-1", "grant:co-2", RELEASED]);
  });

  it("one failed write stops neither the other co-owner nor the run", async () => {
    h.failFor = "co-1";
    await fire();
    expect(h.log).toEqual(["grant:co-2", RELEASED]);
  });

  it("nobody is carried when a policy of the run or of the agent, in either place it is stored, refuses an add", async () => {
    // The switch on, first: the refusals below are the policy's, not an empty list's.
    h.basis = { ...SHARING_ON, run_policy: policy(true), run_access: policy(true) };
    await fire();
    expect(h.log).toEqual(["grant:co-1", "grant:co-2", RELEASED]);

    for (const refused of [
      null,
      { ...SHARING_ON, agent_policy: policy(false) },
      { ...SHARING_ON, agent_policy: null },
      { ...SHARING_ON, agent_access: policy(false) },
      { ...SHARING_ON, agent_access: policy(true, ["owner"]) },
      { ...SHARING_ON, agent_access: "not a policy" },
      { ...SHARING_ON, run_policy: policy(false) },
      { ...SHARING_ON, run_access: policy(false) },
      { ...SHARING_ON, run_access: "not a policy" },
    ]) {
      h.log.length = 0;
      h.basis = refused;
      await fire();
      expect(h.log).toEqual([RELEASED]);
    }
  });
});

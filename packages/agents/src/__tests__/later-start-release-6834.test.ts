/**
 * The release job and the job of a later start (cinatra#6834).
 *
 * A later start has a job id of its own, and that job lets its run go only while
 * the run's schedule row names it. Every other job is let through as before,
 * also when its row names no job: the installer of an accepted schedule proposal
 * can leave exactly that behind (armed, its record failed at the last write), and
 * its run still has to start.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const RUN = "run-6834";
const h = vi.hoisted(() => ({
  status: "armed",
  /** The row as each read finds it; the last one stays. */
  rows: [] as (Record<string, unknown> | null)[],
  executed: [] as string[],
  pmAsked: 0,
}));

vi.mock("../trigger-store", () => ({
  readRunTriggerByRunId: vi.fn(async () => (h.rows.length > 1 ? h.rows.shift() : h.rows[0])),
  createOrUpdateRunTrigger: vi.fn(),
  deleteRunTriggerByRunId: vi.fn(),
}));
vi.mock("../trigger-claim", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../trigger-claim")>()),
  withTriggerClaim: async (runId: string, body: (live: unknown) => Promise<unknown>) =>
    body(await (await import("../trigger-store")).readRunTriggerByRunId(runId)),
}));
vi.mock("../store", () => ({
  RunTransitionError: class extends Error {},
  readAgentRunById: vi.fn(async () => ({ id: RUN, templateId: "tpl", runBy: "user", orgId: "org", status: h.status })),
  transitionRunStatus: vi.fn(async (_id: string, _from: string, to: string) => { h.status = to; }),
  recordRunLifecycleMoment: vi.fn(),
  createAgentRunPendingInput: vi.fn(),
  createAgentRun: vi.fn(),
  readAgentTemplateById: vi.fn(async () => null),
}));
vi.mock("../trigger-gate", () => ({ markTriggerReleased: vi.fn() }));
vi.mock("../pm-link-store", () => ({ deletePmLinkByRunId: vi.fn() }));
vi.mock("../trigger-schedule", () => ({ scheduleTrigger: vi.fn(), cancelTriggerSchedule: vi.fn() }));
vi.mock("@/lib/agent-run-enqueue", () => ({
  enqueueAgentRun: vi.fn(async ({ runId }: { runId: string }) => { h.executed.push(runId); }),
  enqueueDepsForTemplate: vi.fn(() => ({})),
}));
vi.mock("@/lib/background-jobs", () => ({
  ensureBackgroundJobRuntime: vi.fn(async () => ({ queue: { removeJobScheduler: vi.fn() } })),
  BACKGROUND_JOB_NAMES: { AGENT_BUILDER_EXECUTION: "agent-builder-execution", AGENT_RUN_TRIGGER_RELEASE: "agent-run-trigger-release" },
}));
vi.mock("@/lib/pm-integration-providers", () => ({ readRunTriggerPmState: vi.fn(async () => { h.pmAsked += 1; return { kind: "no-provider" }; }) }));
vi.mock("@/lib/org-write/agent-run-authority-mint", () => ({ mintTriggerReleaseAuthority: vi.fn(() => ({ kind: "system" })) }));
vi.mock("@/lib/org-write/dispatch-freeze", () => ({ readOrgArchivedAtForDispatch: vi.fn(async () => false) }));
vi.mock("@/lib/org-write/run-creation-authority", () => ({ resolveRunCreationAuthority: vi.fn(async () => ({ kind: "system" })) }));
vi.mock("../recommendation-hold", () => ({
  maybeHoldRunForRecommendation: vi.fn(async () => ({ held: false })),
  readRecommendationParkForRun: vi.fn(async () => null),
}));

/** The id ../later-start gives its job; later-start-6834.test.ts pins the same one. */
const LATER = `later-start-release-${RUN}`;
const ORDINARY = `trigger-release-${RUN}`;
const naming = (jobSchedulerId: string | null) => ({
  runId: RUN, triggerType: "scheduled", enabled: true, timezone: "UTC",
  scheduledAt: new Date("2026-09-01T09:00:00.000Z"), cronExpression: null, jobSchedulerId,
});

/** Deliver one job, with the row each read finds, and say whether the run was let go. */
async function letsGo(jobId: string, ...rows: (Record<string, unknown> | null)[]): Promise<boolean> {
  h.rows = rows;
  const { runAgentRunTriggerReleaseJob } = await import("../trigger-release-job");
  await runAgentRunTriggerReleaseJob({ runId: RUN }, jobId);
  return h.executed.length > 0;
}

beforeEach(() => {
  h.status = "armed";
  h.executed = [];
  h.pmAsked = 0;
});

describe("the job of a later start", () => {
  // red-first-pin: lets its run go when the row names this very job
  // red-first-pin: starts nothing when there is no row
  it("lets its run go when the row names this very job", async () => {
    expect(await letsGo(LATER, naming(LATER))).toBe(true);
    expect(h.status).toBe("queued");
  });

  it.each([
    ["there is no row", [null]],
    ["the row names no job", [naming(null)]],
    ["the row names the job of another schedule", [naming(ORDINARY)]],
    ["another schedule takes the row before the release", [naming(LATER), naming(ORDINARY)]],
  ])("starts nothing when %s", async (_when, rows) => {
    expect(await letsGo(LATER, ...rows)).toBe(false);
    expect(h.status).toBe("armed");
  });

  it("does nothing at all for a repeating schedule a person set instead", async () => {
    expect(await letsGo(LATER, { ...naming(ORDINARY), triggerType: "recurring", scheduledAt: null, cronExpression: "0 9 * * *" })).toBe(false);
    // Nor does it act for that schedule in a project tool.
    expect(h.pmAsked).toBe(0);
  });
});

describe("every other job of a one-off schedule", () => {
  // Unchanged by this change, so each passes without it too.
  // red-first-pin: is let through when the row names it
  // red-first-pin: is let through when the row names no job
  it.each([
    ["the row names it", naming(ORDINARY)],
    ["the row names no job, as the installer leaves it when its last write fails", naming(null)],
  ])("is let through when %s", async (_when, row) => {
    expect(await letsGo(ORDINARY, row)).toBe(true);
  });

  it("starts nothing when the row names another job -6981", async () => {
    expect(await letsGo(ORDINARY, naming(LATER))).toBe(false);
    expect(await letsGo(ORDINARY, naming(ORDINARY), naming(`${ORDINARY}-another`))).toBe(false);
    expect(h.status).toBe("armed");
  });
});

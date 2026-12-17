import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// cinatra#5961 — the completer escalates a dispatched repair when nothing is
// claimable for it AND its run's execution is over (`runExecutionIsOver`): its
// last leg recorded its own end, or it never began, or it is parked on its own
// work with its leg ended. Never from the status alone. And the owed-notice pass
// hands each owed notice to the notifier, or discharges it when the reviewed run
// names no one to tell.
//
// The database is a small fake that answers by TABLE (no database, no run). The
// escalation is a spy here; its locked re-read, its re-asked claim and the
// notice's fenced write run on a real database in
// packages/agents/src/__tests__/repair-ended-notice-5961.integration.test.ts.

type Row = Record<string, unknown>;
const fake: {
  candidates: Array<{ id: string; createdAt: string }>;
  run: Row | null;
  owed: Row[];
  gate: Row | null;
  reviewed: Row | null;
  updates: Array<Record<string, unknown>>;
} = { candidates: [], run: null, owed: [], gate: null, reviewed: null, updates: [] };
let tables: { lifecycleRepair: unknown; agentRuns: unknown; artifactProducedOutbox: unknown; artifactReviewGates: unknown };
let lastSelect: Record<string, unknown> | null = null;

const ports = {
  readRepair: vi.fn(),
  submitRepairResponse: vi.fn(),
  readDeliveredRepairRequest: vi.fn(),
  escalateRepairOfEndedRun: vi.fn(),
  escalateRegenerateRepairOfUndeclaredRun: vi.fn(),
  told: vi.fn(),
};

const MOCKED = ["server-only", "../db", "../lifecycle-repair-store", "../lifecycle-repair-dispatch-store", "@/lib/auth-session"] as const;

function answer(table: unknown): Row[] {
  if (table === tables.lifecycleRepair) {
    // The completer's candidate scan reads ids; the notice pass reads owed rows.
    return lastSelect && "gateId" in lastSelect ? fake.owed : fake.candidates;
  }
  if (table === tables.agentRuns) {
    if (lastSelect && "runBy" in lastSelect) return fake.reviewed ? [fake.reviewed] : [];
    return fake.run ? [fake.run] : [];
  }
  if (table === tables.artifactReviewGates) return fake.gate ? [fake.gate] : [];
  // The produced outbox: the repair run wrote nothing.
  return [];
}

const runOf = (id: string) => `lifecycle-repair-run:${id}`;

function oneRepairWhoseRunIs(run: Row) {
  fake.candidates = [{ id: "repair-1", createdAt: "2026-12-15 10:00:00.000001+00" }];
  fake.run = { inputParams: "{}", producedReviewPark: null, stepResults: "[]", executionLegEndedAt: null, executionAttemptId: "att-1", executionLeg: 1, ...run };
}

async function completer() {
  const { completeDispatchedProducerRepairs } = await import("../lifecycle-repair-producer-completion-store");
  return completeDispatchedProducerRepairs;
}

beforeEach(async () => {
  fake.candidates = [];
  fake.run = null;
  fake.owed = [];
  fake.gate = null;
  fake.reviewed = null;
  fake.updates = [];
  lastSelect = null;
  tables = await import("../schema");
  vi.doMock("server-only", () => ({}));
  vi.doMock("../db", () => ({
    db: {
      select: (columns?: Record<string, unknown>) => {
        let table: unknown;
        const query = {
          from: (t: unknown) => { table = t; lastSelect = columns ?? null; return query; },
          where: () => query,
          orderBy: () => query,
          limit: async () => answer(table),
        };
        return query;
      },
      update: () => ({
        set: (payload: Record<string, unknown>) => ({
          where: async () => { fake.updates.push(payload); return undefined; },
        }),
      }),
    },
  }));
  vi.doMock("../lifecycle-repair-store", () => ({ readRepair: ports.readRepair, submitRepairResponse: ports.submitRepairResponse }));
  vi.doMock("../lifecycle-repair-dispatch-store", () => ({
    repairRunId: runOf,
    readDeliveredRepairRequest: ports.readDeliveredRepairRequest,
    escalateRepairOfEndedRun: ports.escalateRepairOfEndedRun,
    escalateRegenerateRepairOfUndeclaredRun: ports.escalateRegenerateRepairOfUndeclaredRun,
  }));
  vi.doMock("@/lib/auth-session", () => ({ resolveOrgRoleForUser: vi.fn(async () => "member") }));
  ports.readRepair.mockImplementation(async (id: string) => ({
    id, orgId: "org-1", gateId: `gate-${id}`, lineageId: `lineage-${id}`, attempt: 1,
    route: "producer_repair", status: "dispatched",
    baseArtifactId: "art-base", baseRepresentationRevisionId: "rev-base", expectedBaseRevisionId: "rev-base",
    findings: [{ id: "prompt-window", message: "fix the title" }],
    successorGateId: null, successorArtifactId: null, successorRepresentationRevisionId: null,
    findingOutcomes: null, changeSummary: null, regenerateNodeId: null,
  }));
  ports.escalateRepairOfEndedRun.mockResolvedValue(true);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  const { setRunWaitNotifier } = await import("../run-wait-notifier");
  setRunWaitNotifier(null);
  for (const path of MOCKED) vi.doUnmock(path);
  vi.resetModules();
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

describe("cinatra#5961 — the completer escalates only when the run's execution is over", () => {
  for (const status of ["completed", "failed", "stopped"]) {
    // red-first-expect: expected +0 to be 1
    it(`a ${status} repair run whose last leg recorded its end, with nothing claimable, is escalated`, async () => {
      oneRepairWhoseRunIs({ status, executionLegEndedAt: "2026-12-15 10:00:00+00" });
      const summary = await (await completer())();
      expect(summary.escalated).toBe(1);
      expect(ports.escalateRepairOfEndedRun).toHaveBeenCalledWith("repair-1", expect.any(Function));
    });
  }

  // red-first-expect: expected +0 to be 1
  it("a repair run stopped before it ever began (no attempt, no leg), with nothing claimable, is escalated", async () => {
    oneRepairWhoseRunIs({ status: "stopped", executionAttemptId: null, executionLeg: null });
    const summary = await (await completer())();
    expect(summary.escalated).toBe(1);
  });

  // red-first-expect: expected +0 to be 1
  it("a repair run parked on the review of its own work, its leg ended, with nothing claimable, is escalated", async () => {
    oneRepairWhoseRunIs({
      status: "pending_approval",
      producedReviewPark: JSON.stringify({ status: "completed" }),
      executionLegEndedAt: "2026-12-15 10:00:00+00",
    });
    const summary = await (await completer())();
    expect(summary.escalated).toBe(1);
  });

  // red-first-expect: expected +0 to be 1
  it("a repair run whose first leg failed with nothing (its first dispatch recorded the end) is escalated", async () => {
    oneRepairWhoseRunIs({ status: "failed", executionLeg: 1, executionLegEndedAt: "2026-12-15 10:00:00+00" });
    const summary = await (await completer())();
    expect(summary.escalated).toBe(1);
    expect(summary.unresolved).toBe(0);
  });

  // red-first-pin: a repair run resumed at least once that ends with nothing stays open: no resume records its end
  it("a repair run resumed at least once that ends with nothing stays open: no resume records its end", async () => {
    // Its first leg paused at a question and a person answered: the resume started leg 2 and cleared the record, and
    // that leg recorded no end of its own, so the run reads as one that may still write.
    oneRepairWhoseRunIs({ status: "failed", executionLeg: 2, executionLegEndedAt: null });
    const summary = await (await completer())();
    expect(summary).toMatchObject({ escalated: 0, unresolved: 1 });
    expect(ports.escalateRepairOfEndedRun).not.toHaveBeenCalled();
  });

  // red-first-pin: a run moved to failed while its leg still runs is not escalated: its leg recorded no end
  it("a run moved to failed while its leg still runs is not escalated: its leg recorded no end", async () => {
    oneRepairWhoseRunIs({ status: "failed", executionLegEndedAt: null });
    const summary = await (await completer())();
    expect(summary).toMatchObject({ escalated: 0, unresolved: 1 });
    expect(ports.escalateRepairOfEndedRun).not.toHaveBeenCalled();
  });

  // red-first-pin: a run waiting at a gate for a person is not escalated, though its leg ended
  it("a run waiting at a gate for a person is not escalated, though its leg ended", async () => {
    oneRepairWhoseRunIs({ status: "pending_approval", executionLegEndedAt: "2026-12-15 10:00:00+00" });
    const summary = await (await completer())();
    expect(summary).toMatchObject({ escalated: 0, unresolved: 1 });
    expect(ports.escalateRepairOfEndedRun).not.toHaveBeenCalled();
  });

  // red-first-pin: an escalation the locked re-read refused is not counted
  it("an escalation the locked re-read refused is not counted", async () => {
    oneRepairWhoseRunIs({ status: "completed", executionLegEndedAt: "2026-12-15 10:00:00+00" });
    ports.escalateRepairOfEndedRun.mockResolvedValue(false);
    const summary = await (await completer())();
    expect(summary).toMatchObject({ escalated: 0, unresolved: 1 });
  });

  // red-first-expect: expected +0 to be 1
  it("the claim the escalation asks again is the completer's own: nothing claimable answers true", async () => {
    oneRepairWhoseRunIs({ status: "completed", executionLegEndedAt: "2026-12-15 10:00:00+00" });
    let recheck: (() => Promise<boolean>) | undefined;
    ports.escalateRepairOfEndedRun.mockImplementation(async (_id: string, again: () => Promise<boolean>) => {
      recheck = again;
      return true;
    });
    const summary = await (await completer())();
    expect(summary.escalated).toBe(1);
    expect(await recheck!()).toBe(true);
  });
});

describe("cinatra#5961 — the owed-notice pass", () => {
  // red-first-expect: is not a function
  it("hands an owed notice to the notifier for the reviewed run", async () => {
    fake.owed = [{ id: "repair-1", gateId: "gate-1", orgId: "org-1" }];
    fake.gate = { runId: "run-reviewed" };
    fake.reviewed = { runBy: "user-1" };
    const { sendOwedRepairEndedNotices } = await import("../lifecycle-repair-producer-completion-store");
    const { setRunWaitNotifier } = await import("../run-wait-notifier");
    setRunWaitNotifier({
      onEnterHumanWait: async () => undefined,
      onLeaveHumanWait: async () => undefined,
      onRepairEndedWithoutWork: ports.told,
    } as Parameters<typeof setRunWaitNotifier>[0]);
    expect(await sendOwedRepairEndedNotices()).toEqual({ attempted: 1, none: 0 });
    expect(ports.told).toHaveBeenCalledWith({ runId: "run-reviewed", repairId: "repair-1" });
    expect(fake.updates).toEqual([]);
  });

  // red-first-expect: is not a function
  it("discharges an owed notice as 'none' when the reviewed run names no one to tell", async () => {
    fake.owed = [{ id: "repair-1", gateId: "gate-1", orgId: "org-1" }];
    fake.gate = { runId: "run-reviewed" };
    fake.reviewed = { runBy: null };
    const { sendOwedRepairEndedNotices } = await import("../lifecycle-repair-producer-completion-store");
    expect(await sendOwedRepairEndedNotices()).toEqual({ attempted: 0, none: 1 });
    expect(fake.updates).toEqual([expect.objectContaining({ endedNotice: "none" })]);
  });
});

describe("cinatra#5961 — the notice's fence", () => {
  // red-first-expect: is not a function
  it("gates the insert on the repair still owing the notice, holds its row, and marks it sent only with the inserted row", async () => {
    const { buildRepairEndedNoticeFence } = await import("../run-wait-notifier");
    const fence = buildRepairEndedNoticeFence({ schema: 'we"ird', repairId: "repair-1", insertedCte: "notification_write" });
    expect(fence.values).toEqual(["repair-1"]);
    expect(fence.guard).toBe(
      `SELECT id FROM "we""ird"."lifecycle_repair" WHERE id = $1 AND status = 'escalated' AND ended_notice = 'owed' LIMIT 1 FOR UPDATE`,
    );
    expect(fence.mark).toBe(
      `UPDATE "we""ird"."lifecycle_repair" SET ended_notice = 'sent' WHERE id = $1 AND status = 'escalated' AND ended_notice = 'owed' ` +
        `AND EXISTS (SELECT 1 FROM "notification_write")`,
    );
  });
});

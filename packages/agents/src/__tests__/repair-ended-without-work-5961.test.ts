import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";

// cinatra#5961 — a repair whose repair run has ENDED without new work is
// escalated, and the reviewed run's initiator is told; a repair run still
// working, or parked waiting for a person, is left as it was.
//
// The database is the same small fake the completer's other unit suite uses
// (lifecycle-repair-producer-completion-fix1-3862.test.ts): it answers by TABLE
// and by the rendered query's parameters. The escalation and the notice are
// spies; the real store road is in
// lifecycle-c-w11-picture-regenerate-parks-run-3035.integration.test.ts.

const dialect = new PgDialect();

type Row = Record<string, unknown>;
const fake: { candidates: Array<{ id: string; createdAt: string }>; runStatus: Record<string, string> } = {
  candidates: [],
  runStatus: {},
};
let tables: { lifecycleRepair: unknown; agentRuns: unknown; artifactProducedOutbox: unknown };

const ports = {
  readRepair: vi.fn(),
  submitRepairResponse: vi.fn(),
  readDeliveredRepairRequest: vi.fn(),
  escalateRepairOfEndedRun: vi.fn(),
  dispatchRepairEndedWithoutWork: vi.fn(),
};

const MOCKED = [
  "server-only",
  "../db",
  "../lifecycle-repair-store",
  "../lifecycle-repair-dispatch-store",
  "@/lib/auth-session",
] as const;

function params(where: unknown): unknown[] {
  return where ? dialect.sqlToQuery(where as Parameters<PgDialect["sqlToQuery"]>[0]).params : [];
}

function answer(table: unknown, where: unknown, n: number): Row[] {
  const p = params(where);
  if (table === tables.lifecycleRepair) {
    // A later pass reads from the cursor the pass before it left (and wraps to
    // the head without the ids already read), as the fix1 suite's fake does.
    const sqlText = where ? dialect.sqlToQuery(where as Parameters<PgDialect["sqlToQuery"]>[0]).sql : "";
    if (/not in/i.test(sqlText)) return fake.candidates.filter((c) => !p.includes(c.id)).slice(0, n);
    const at = fake.candidates.findIndex((c) => p.includes(c.id));
    return (at >= 0 ? fake.candidates.slice(at + 1) : fake.candidates).slice(0, n);
  }
  if (table === tables.agentRuns) {
    const runId = p.find((v) => typeof v === "string" && v in fake.runStatus) as string | undefined;
    return runId ? [{ status: fake.runStatus[runId], inputParams: "{}" }] : [];
  }
  // A write the repair run recorded after a stop (cinatra#5961, review 1).
  if (table === tables.artifactProducedOutbox && lateWrite.row) return [lateWrite.row];
  // The produced outbox: the repair run wrote nothing.
  return [];
}

/** cinatra#5961, review 1: what the repair run's still-running step recorded
 *  after its run was stopped; null while it has recorded nothing. */
const lateWrite: { row: Row | null } = { row: null };

const runOf = (id: string) => `lifecycle-repair-run:${id}`;

/** The completer, with a host double wired into the REAL notifier seam's slot
 * AFTER the completer's own graph has loaded: the notice is the double's
 * `onRepairEndedWithoutWork`. */
async function completer() {
  const { completeDispatchedProducerRepairs } = await import("../lifecycle-repair-producer-completion-store");
  const { setRunWaitNotifier } = await import("../run-wait-notifier");
  setRunWaitNotifier({
    onEnterHumanWait: async () => undefined,
    onLeaveHumanWait: async () => undefined,
    onRepairEndedWithoutWork: ports.dispatchRepairEndedWithoutWork,
  } as Parameters<typeof setRunWaitNotifier>[0]);
  return completeDispatchedProducerRepairs;
}

function oneRepairWhoseRunIs(status: string) {
  fake.candidates = [{ id: "repair-1", createdAt: "2026-12-15 10:00:00.000001+00" }];
  fake.runStatus[runOf("repair-1")] = status;
}

beforeEach(async () => {
  fake.candidates = [];
  fake.runStatus = {};
  lateWrite.row = null;
  tables = await import("../schema");
  vi.doMock("server-only", () => ({}));
  vi.doMock("../db", () => ({
    db: {
      select: () => {
        let table: unknown;
        let where: unknown;
        const query = {
          from: (t: unknown) => { table = t; return query; },
          where: (w: unknown) => { where = w; return query; },
          orderBy: () => query,
          limit: async (n: number) => answer(table, where, n),
        };
        return query;
      },
    },
  }));
  vi.doMock("../lifecycle-repair-store", () => ({
    readRepair: ports.readRepair,
    submitRepairResponse: ports.submitRepairResponse,
  }));
  vi.doMock("../lifecycle-repair-dispatch-store", () => ({
    repairRunId: runOf,
    readDeliveredRepairRequest: ports.readDeliveredRepairRequest,
    escalateRepairOfEndedRun: ports.escalateRepairOfEndedRun,
  }));
  vi.doMock("@/lib/auth-session", () => ({ resolveOrgRoleForUser: vi.fn(async () => "member") }));
  ports.readRepair.mockImplementation(async (id: string) => ({
    id, orgId: "org-1", gateId: `gate-${id}`, lineageId: `lineage-${id}`, attempt: 1,
    route: "producer_repair", status: "dispatched",
    baseArtifactId: "art-base", baseRepresentationRevisionId: "rev-base", expectedBaseRevisionId: "rev-base",
    findings: [{ id: "prompt-window", message: "Make the sky darker" }],
    successorGateId: null, successorArtifactId: null, successorRepresentationRevisionId: null,
    findingOutcomes: null, changeSummary: null, regenerateNodeId: null,
  }));
  ports.escalateRepairOfEndedRun.mockResolvedValue({ reviewedRunId: "run-reviewed" });
  ports.dispatchRepairEndedWithoutWork.mockResolvedValue(undefined);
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

describe("cinatra#5961 — a repair run that ends with nothing is escalated", () => {
  // Only the statuses the run's own worker writes at its terminal edge (review 1:
  // a stopped run's worker may still be finishing its current step).
  for (const status of ["failed", "completed"]) {
    // red-first-expect: expected +0 to be 1
    it(`a repair run that ended ${status} with no new work: the repair is escalated and the reviewed run's initiator is told`, async () => {
      oneRepairWhoseRunIs(status);

      const completeDispatchedProducerRepairs = await completer();
      const summary = await completeDispatchedProducerRepairs();

      expect(summary.escalated).toBe(1);
      expect(summary).toMatchObject({ completed: 0, unresolved: 0, failed: 0 });
      expect(ports.escalateRepairOfEndedRun).toHaveBeenCalledWith(
        "repair-1",
        `the repair run ended (${status}) without new work`,
      );
      expect(ports.dispatchRepairEndedWithoutWork).toHaveBeenCalledWith({ runId: "run-reviewed", repairId: "repair-1" });
      expect(ports.submitRepairResponse).not.toHaveBeenCalled();
    });
  }

  // red-first-pin: a repair run still working is never escalated
  it("a repair run still working is never escalated", async () => {
    oneRepairWhoseRunIs("running");

    const completeDispatchedProducerRepairs = await completer();
    const summary = await completeDispatchedProducerRepairs();

    expect(summary).toMatchObject({ pending: 1, escalated: 0 });
    expect(ports.escalateRepairOfEndedRun).not.toHaveBeenCalled();
    expect(ports.dispatchRepairEndedWithoutWork).not.toHaveBeenCalled();
  });

  // red-first-pin: a repair run parked waiting for a person is never escalated
  it("a repair run parked waiting for a person is never escalated", async () => {
    oneRepairWhoseRunIs("pending_input");

    const completeDispatchedProducerRepairs = await completer();
    const summary = await completeDispatchedProducerRepairs();

    expect(summary).toMatchObject({ unresolved: 1, escalated: 0 });
    expect(ports.escalateRepairOfEndedRun).not.toHaveBeenCalled();
    expect(ports.dispatchRepairEndedWithoutWork).not.toHaveBeenCalled();
  });

  // red-first-pin: a repair another pass already moved is not counted and nobody is told twice
  it("a repair another pass already moved is not counted and nobody is told twice", async () => {
    oneRepairWhoseRunIs("failed");
    ports.escalateRepairOfEndedRun.mockResolvedValue(null);

    const completeDispatchedProducerRepairs = await completer();
    const summary = await completeDispatchedProducerRepairs();

    expect(summary.escalated).toBe(0);
    expect(ports.dispatchRepairEndedWithoutWork).not.toHaveBeenCalled();
  });

  // review 1: a stop marks the run while its worker may still be finishing its
  // current step, and nothing records when that worker has ended.

  // red-first-pin: a stopped repair run with nothing recorded yet is not escalated
  it("a stopped repair run with nothing recorded yet is not escalated: its repair stays open and nobody is told", async () => {
    oneRepairWhoseRunIs("stopped");

    const completeDispatchedProducerRepairs = await completer();
    const summary = await completeDispatchedProducerRepairs();

    expect(summary).toMatchObject({ escalated: 0, unresolved: 1, completed: 0 });
    expect(ports.escalateRepairOfEndedRun).not.toHaveBeenCalled();
    expect(ports.dispatchRepairEndedWithoutWork).not.toHaveBeenCalled();
  });

  // red-first-pin: a write a stopped repair run records after the stop is taken as the repair's answer
  it("a write a stopped repair run records after the stop is taken as the repair's answer, and the repair completes", async () => {
    oneRepairWhoseRunIs("stopped");
    ports.readDeliveredRepairRequest.mockResolvedValue({ originatingRunBy: "user-1" });
    ports.submitRepairResponse.mockResolvedValue({ ok: true, successorGateId: "gate-next", successorTaskId: "task-next" });
    const completeDispatchedProducerRepairs = await completer();

    // First pass: the step has recorded nothing yet.
    expect(await completeDispatchedProducerRepairs()).toMatchObject({ escalated: 0, unresolved: 1, completed: 0 });
    // The step, still running after the stop, records the new revision of the reviewed artifact.
    lateWrite.row = { artifactId: "art-base", representationRevisionId: "rev-late" };
    expect(await completeDispatchedProducerRepairs()).toMatchObject({ escalated: 0, completed: 1 });

    expect(ports.submitRepairResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        repairId: "repair-1",
        response: expect.objectContaining({ successorTarget: { artifactId: "art-base", representationRevisionId: "rev-late" } }),
      }),
    );
    expect(ports.escalateRepairOfEndedRun).not.toHaveBeenCalled();
    expect(ports.dispatchRepairEndedWithoutWork).not.toHaveBeenCalled();
  });
});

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
  if (table === tables.lifecycleRepair) return fake.candidates.slice(0, n);
  if (table === tables.agentRuns) {
    const runId = p.find((v) => typeof v === "string" && v in fake.runStatus) as string | undefined;
    return runId ? [{ status: fake.runStatus[runId], inputParams: "{}" }] : [];
  }
  // The produced outbox: the repair run wrote nothing.
  return [];
}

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
  for (const status of ["failed", "stopped", "completed"]) {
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
});

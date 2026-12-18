import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";

// cinatra#5959 — the repair completer reads a repair run parked on the review of
// its OWN work (the hold for produced work, which withholds the terminal write)
// as finished producing, and completes the repair from its latest write. A run
// parked at a gate its flow declares carries no withheld write and is still
// waiting for a person, so its repair stays open as before.
//
// The database is the small fake the completer's other unit suite uses
// (lifecycle-repair-producer-completion-fix1-3862.test.ts); the real road is in
// repair-run-finishes-5959.integration.test.ts.

const dialect = new PgDialect();

type Row = Record<string, unknown>;
const fake: { run: Row | null; production: Row | null } = { run: null, production: null };
let tables: { lifecycleRepair: unknown; agentRuns: unknown; artifactProducedOutbox: unknown };

const ports = {
  readRepair: vi.fn(),
  submitRepairResponse: vi.fn(),
  readDeliveredRepairRequest: vi.fn(),
  resolveOrgRoleForUser: vi.fn(),
  refileRevisionOntoArtifact: vi.fn(),
  advanceArtifactPointerOntoRevision: vi.fn(),
};

class FakeRefusal extends Error {}

const MOCKED = [
  "server-only",
  "../db",
  "../lifecycle-repair-store",
  "../lifecycle-repair-dispatch-store",
  "@/lib/auth-session",
  "@/lib/artifacts/artifact-revision-append",
] as const;

function params(where: unknown): unknown[] {
  return where ? dialect.sqlToQuery(where as Parameters<PgDialect["sqlToQuery"]>[0]).params : [];
}

function answer(table: unknown, where: unknown): Row[] {
  if (table === tables.lifecycleRepair) return [{ id: "repair-1", createdAt: "2026-12-15 10:00:00.000001+00" }];
  if (table === tables.agentRuns) return fake.run ? [fake.run] : [];
  if (table === tables.artifactProducedOutbox) return fake.production && params(where).length > 0 ? [fake.production] : [];
  // objects: the base artifact's liveness and pointer
  return [{ deletedAt: null, pointer: "rev-base" }];
}

const PARK = JSON.stringify({ status: "completed" });

beforeEach(async () => {
  fake.run = null;
  fake.production = { artifactId: "art-run", representationRevisionId: "rev-run" };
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
          limit: async () => answer(table, where),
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
    repairRunId: (id: string) => `lifecycle-repair-run:${id}`,
    readDeliveredRepairRequest: ports.readDeliveredRepairRequest,
  }));
  vi.doMock("@/lib/auth-session", () => ({ resolveOrgRoleForUser: ports.resolveOrgRoleForUser }));
  vi.doMock("@/lib/artifacts/artifact-revision-append", () => ({
    refileRevisionOntoArtifact: ports.refileRevisionOntoArtifact,
    advanceArtifactPointerOntoRevision: ports.advanceArtifactPointerOntoRevision,
    SemanticArtifactRevisionAppendRefusal: FakeRefusal,
  }));
  ports.readRepair.mockImplementation(async (id: string) => ({
    id, orgId: "org-1", gateId: `gate-${id}`, lineageId: `lineage-${id}`, attempt: 1,
    route: "producer_repair", status: "dispatched",
    baseArtifactId: "art-base", baseRepresentationRevisionId: "rev-base", expectedBaseRevisionId: "rev-base",
    findings: [{ id: "prompt-window", message: "fix the title" }],
    successorGateId: null, successorArtifactId: null, successorRepresentationRevisionId: null,
    findingOutcomes: null, changeSummary: null, regenerateNodeId: null,
  }));
  ports.readDeliveredRepairRequest.mockResolvedValue({ originatingRunBy: "user-1" });
  ports.resolveOrgRoleForUser.mockResolvedValue("member");
  ports.refileRevisionOntoArtifact.mockReturnValue({ artifactId: "art-base", representationRevisionId: "rev-refiled" });
  ports.advanceArtifactPointerOntoRevision.mockReturnValue("advanced");
  ports.submitRepairResponse.mockResolvedValue({ ok: true, successorGateId: "gate-next", successorTaskId: "task-next" });
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  for (const path of MOCKED) vi.doUnmock(path);
  vi.resetModules();
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

describe("cinatra#5959 — the completer reads a repair run parked on its own work as finished", () => {
  // red-first-expect: expected +0 to be 1
  it("a repair run parked on the review of its own work: the repair is completed from its latest write", async () => {
    fake.run = { status: "pending_approval", inputParams: "{}", producedReviewPark: PARK, stepResults: "[]" };

    const { completeDispatchedProducerRepairs } = await import("../lifecycle-repair-producer-completion-store");
    const summary = await completeDispatchedProducerRepairs();

    expect(summary.completed).toBe(1);
    expect(ports.submitRepairResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        repairId: "repair-1",
        response: expect.objectContaining({ successorTarget: { artifactId: "art-base", representationRevisionId: "rev-refiled" } }),
      }),
    );
  });

  // red-first-pin: a repair run parked at a gate its flow declares is still waiting for a person
  it("a repair run parked at a gate its flow declares is still waiting for a person", async () => {
    fake.run = { status: "pending_approval", inputParams: "{}", producedReviewPark: null, stepResults: "[]" };

    const { completeDispatchedProducerRepairs } = await import("../lifecycle-repair-producer-completion-store");
    const summary = await completeDispatchedProducerRepairs();

    expect(summary).toMatchObject({ completed: 0, unresolved: 1 });
    expect(ports.submitRepairResponse).not.toHaveBeenCalled();
  });

  // red-first-pin: a repair run still working is not answered yet
  it("a repair run still working is not answered yet", async () => {
    fake.run = { status: "running", inputParams: "{}", producedReviewPark: null, stepResults: null };

    const { completeDispatchedProducerRepairs } = await import("../lifecycle-repair-producer-completion-store");
    const summary = await completeDispatchedProducerRepairs();

    expect(summary).toMatchObject({ completed: 0, pending: 1 });
    expect(ports.submitRepairResponse).not.toHaveBeenCalled();
  });
});

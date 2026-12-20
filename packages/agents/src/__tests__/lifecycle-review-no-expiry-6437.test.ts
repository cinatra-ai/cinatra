import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// cinatra#6437 (maintainer decision of 2026-12-19): a review the policy raises does not lapse. Before, the maintenance
// drain resolved an automatic review whose seven-day expiry had passed: an optional one as APPROVED although nobody
// approved it (a synthetic `expiry:<gateId>` fingerprint), a required or outward one left held with a log line. Now it
// waits like a review a flow declares: past the time a former expiry named, nothing is resolved and nothing counts as
// approved, so the protected effect stays held.
//
// The database is a double that answers each read by the columns it selects: the gates whose expiry is due (a gate an
// earlier version created, eight days old), the produced event behind it (an artifact that stays inside the product,
// class none: the case that lapsed into an approval), and its objects row. Every write is recorded. The other steps of
// the drain find nothing to do. No database. The mocks are registered per case (vi.doMock) and removed after it.

const AUTO_TASK_PREFIX = "lifecycle-review:";
const EVENT_ID = "event-6437";

const writes: Array<Record<string, unknown>> = [];
const resolvedNotices: unknown[] = [];

const MOCKED = [
  "server-only",
  "../db",
  "@/lib/lifecycle/lifecycle-activation",
  "../lifecycle-continuation-park-store",
  "../lifecycle-repair-dispatch-store",
  "../lifecycle-repair-producer-completion-store",
  "../lifecycle-policy-store",
  "../run-wait-notifier",
] as const;

function chainOf(rows: () => unknown[]): Record<string, unknown> {
  const chain: Record<string, unknown> = {};
  for (const step of ["from", "where", "orderBy", "innerJoin", "leftJoin", "groupBy", "for"]) chain[step] = () => chain;
  chain.limit = async (cap: number) => rows().slice(0, cap);
  chain.then = (resolve: (value: unknown[]) => unknown, reject?: (err: unknown) => unknown) =>
    Promise.resolve(rows()).then(resolve, reject);
  return chain;
}

function selectRows(columns: Record<string, unknown>): unknown[] {
  const keys = Object.keys(columns ?? {}).sort();
  const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  // The gates whose expiry is due: one automatic review an earlier version created, its seven-day expiry past.
  if (keys.join(",") === "id,reviewTaskId,runId") {
    return [{ id: "gate-6437", runId: "run-6437", reviewTaskId: `${AUTO_TASK_PREFIX}${EVENT_ID}`, createdAt: eightDaysAgo }];
  }
  if (keys.includes("destinationClass") && keys.includes("emitter")) {
    return [{
      eventId: EVENT_ID, orgId: "org-6437", artifactId: "art-6437", representationRevisionId: "rev-1", emitter: "agent",
      producerRunId: null, producerAgentId: null, originKind: "agent_produced", destinationClass: "none",
      continuationMode: "async_effects_gated", continuationAddress: "gate-6437", status: "processed",
    }];
  }
  if (keys.join(",") === "deletedAt,type") return [{ type: "document", deletedAt: null }];
  return [];
}

beforeEach(() => {
  writes.length = 0;
  resolvedNotices.length = 0;
  vi.doMock("server-only", () => ({}));
  const update = () => ({
    set: (values: Record<string, unknown>) => {
      writes.push(values);
      const chain = chainOf(() => (values.status === "resolved" ? [{ id: "gate-6437" }] : []));
      chain.returning = async () => (values.status === "resolved" ? [{ id: "gate-6437" }] : []);
      return chain;
    },
  });
  vi.doMock("../db", () => ({
    db: {
      select: (columns: Record<string, unknown>) => chainOf(() => selectRows(columns)),
      update,
      insert: () => chainOf(() => []),
    },
    agentBuilderPool: {
      query: async () => ({ rows: [], rowCount: 0 }),
      connect: async () => ({ query: async () => ({ rows: [], rowCount: 0 }), release: () => {} }),
    },
  }));
  vi.doMock("@/lib/lifecycle/lifecycle-activation", () => ({ isLifecycleReviewOrchestrationActive: () => true }));
  vi.doMock("../lifecycle-continuation-park-store", () => ({
    sweepParks: async () => ({ released: 0, blocked: 0 }),
    maybeParkCheckpoint: async () => undefined,
  }));
  vi.doMock("../lifecycle-repair-dispatch-store", () => ({
    dispatchPendingProducerRepairs: async () => ({ dispatched: 0, escalated: 0 }),
    repairIdFromRunId: () => null,
  }));
  vi.doMock("../lifecycle-repair-producer-completion-store", () => ({
    completeDispatchedProducerRepairs: async () => ({ completed: 0, unresolved: 0, escalated: 0 }),
    sendOwedRepairEndedNotices: async () => undefined,
  }));
  // The organization says nothing about this review: it is optional, the case that lapsed into an approval.
  vi.doMock("../lifecycle-policy-store", () => ({ resolveOrgPolicyRule: async () => ({ bound: "silent" }) }));
  vi.doMock("../run-wait-notifier", async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    dispatchAutoGateOpen: async () => undefined,
    dispatchAutoGateResolved: async (input: unknown) => {
      resolvedNotices.push(input);
    },
  }));
});

afterEach(() => {
  for (const path of MOCKED) vi.doUnmock(path);
  vi.resetModules();
  vi.restoreAllMocks();
});

describe("cinatra#6437 — a review the policy raises does not lapse", () => {
  it("past its former seven-day expiry an optional review is not resolved, and nothing counts as approved", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { sweepLifecycleGateMaintenance } = await import("../lifecycle-review-orchestration-store");
    const summary = await sweepLifecycleGateMaintenance();

    // No write resolves a gate: no approval with nobody behind it, no synthetic expiry fingerprint.
    expect(writes.filter((w) => w.status === "resolved" || w.disposition !== undefined || w.fingerprint !== undefined)).toEqual([]);
    // The review's open notice stays: nothing announced it as over.
    expect(resolvedNotices).toEqual([]);
    // Nothing expired, so nothing is counted or logged as expired.
    expect(Object.keys(summary).filter((key) => /expired/i.test(key))).toEqual([]);
    expect(warn.mock.calls.map((c) => String(c[0])).filter((line) => /EXPIRED/.test(line))).toEqual([]);
  });
});

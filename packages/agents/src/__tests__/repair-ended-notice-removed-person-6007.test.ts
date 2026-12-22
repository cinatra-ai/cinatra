import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// cinatra#6007 — the owed-notice pass never tells a person who is no longer a
// member of the organization (maintainer decision of 2026-12-15: no notice goes
// to the removed person). Such a notice is discharged as 'none'; a member is
// still told.
//
// The database is a small fake that answers by TABLE (no database). The
// notifier is a spy; the real notifier and its fenced write run on a real
// database in repair-ended-notice-5961.integration.test.ts.

type Row = Record<string, unknown>;
const fake: { updates: Row[] } = { updates: [] };
const ports = { told: vi.fn(), role: vi.fn() };
let tables: { lifecycleRepair: unknown; agentRuns: unknown; artifactReviewGates: unknown };

const MOCKED = ["server-only", "../db", "@/lib/auth-session"] as const;

function answer(table: unknown): Row[] {
  if (table === tables.lifecycleRepair) return [{ id: "repair-1", gateId: "gate-1", orgId: "org-1" }];
  if (table === tables.artifactReviewGates) return [{ runId: "run-reviewed" }];
  if (table === tables.agentRuns) return [{ runBy: "user-1" }];
  return [];
}

beforeEach(async () => {
  fake.updates = [];
  tables = await import("../schema");
  vi.doMock("server-only", () => ({}));
  vi.doMock("../db", () => ({
    db: {
      select: () => {
        let table: unknown;
        const query = {
          from: (t: unknown) => { table = t; return query; },
          where: () => query,
          orderBy: () => query,
          limit: async () => answer(table),
        };
        return query;
      },
      update: () => ({
        set: (payload: Row) => ({
          where: async () => { fake.updates.push(payload); return undefined; },
        }),
      }),
    },
  }));
  vi.doMock("@/lib/auth-session", () => ({ resolveOrgRoleForUser: ports.role }));
  ports.role.mockResolvedValue("member");
});

/** The pass, with the spy as the wired notifier. */
async function owedNoticePass() {
  const { sendOwedRepairEndedNotices } = await import("../lifecycle-repair-producer-completion-store");
  const { setRunWaitNotifier } = await import("../run-wait-notifier");
  setRunWaitNotifier({
    onEnterHumanWait: async () => undefined,
    onLeaveHumanWait: async () => undefined,
    onRepairEndedWithoutWork: ports.told,
  } as Parameters<typeof setRunWaitNotifier>[0]);
  return sendOwedRepairEndedNotices();
}

afterEach(async () => {
  const { setRunWaitNotifier } = await import("../run-wait-notifier");
  setRunWaitNotifier(null);
  for (const path of MOCKED) vi.doUnmock(path);
  vi.resetModules();
  vi.resetAllMocks();
});

describe("cinatra#6007 — the owed-notice pass never tells a removed person", () => {
  // red-first-expect: to deeply equal { attempted: +0, none: 1 }
  it("discharges an owed notice as 'none' when the reviewed run's initiator is no longer a member", async () => {
    ports.role.mockResolvedValue(null);
    expect(await owedNoticePass()).toEqual({ attempted: 0, none: 1 });
    expect(ports.role).toHaveBeenCalledWith("org-1", "user-1");
    expect(ports.told).not.toHaveBeenCalled();
    expect(fake.updates).toEqual([expect.objectContaining({ endedNotice: "none" })]);
  });

  // red-first-pin: a member is still told
  it("a member is still told", async () => {
    expect(await owedNoticePass()).toEqual({ attempted: 1, none: 0 });
    expect(ports.told).toHaveBeenCalledWith({ runId: "run-reviewed", repairId: "repair-1" });
    expect(fake.updates).toEqual([]);
  });
});

// cinatra#6437 (maintainer decision of 2026-12-19): a publish decision does not expire. It waits for a person without
// end, like a review a flow declares; no sweep ends it because of its age. The sweep still closes the open decision of a
// run that left its gate (stopped, cancelled, failed), whatever the decision's age, and does not move that run.
//
// The store is a double over in-memory rows that answers both page reads by their contracts: the open decisions past
// their expiry (the read the 24-hour expiry used) and the open decisions no longer waited for (the read that replaced
// it). The sweep is looked up by either name, so the file loads on the code before the change and fails there for the
// behaviour, not for a missing export.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

type Row = {
  id: string;
  orgId: string;
  runId: string;
  nodeId: string;
  gateTaskId: string;
  a2aContextId: string;
  status: string;
  surfacedValues: Record<string, unknown>;
  decidedBy: string | null;
  decidedAt: Date | null;
  decisionNote: string | null;
  createdAt: Date;
  expiresAt: Date | null;
  runGeneration: number;
};
type Run = { id: string; templateId: string; orgId: string; runBy: string; authPolicy: null; status: string };

const world = vi.hoisted(() => ({ rows: [] as Row[], runs: new Map<string, Run>() }));

const HELD = new Set(["pending_approval", "running"]);
const newestOf = (runId: string): Row | null =>
  world.rows.filter((r) => r.runId === runId).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0] ?? null;
const page = (rows: Row[], limit: number, after?: string) =>
  rows.sort((a, b) => a.id.localeCompare(b.id)).filter((r) => after === undefined || r.id > after).slice(0, limit);

const storeMock = vi.hoisted(() => ({
  readAgentRunById: vi.fn(async (id: string) => world.runs.get(id) ?? null),
  readAgentTemplateById: vi.fn(async () => null),
  readRunCoOwners: vi.fn(async () => [] as Array<{ userId: string }>),
  transitionRunStatus: vi.fn(async (runId: string, from: string, to: string) => {
    const run = world.runs.get(runId);
    if (!run || run.status !== from) throw Object.assign(new Error("stale"), { code: "stale_from_status" });
    run.status = to;
  }),
}));
vi.mock("../store", () => storeMock);

const decisions = vi.hoisted(() => ({
  decide: vi.fn(async (id: string, change: { from: string; to: string; actor: string | null; note?: string | null }) => {
    const row = world.rows.find((r) => r.id === id);
    if (!row || row.status !== change.from) return { outcome: "lost", currentStatus: row?.status ?? "parked" };
    Object.assign(row, { status: change.to, decidedBy: change.actor, decidedAt: new Date(), decisionNote: change.note ?? null });
    return { outcome: "won", decision: { ...row } };
  }),
  readLatestDecisionForRun: vi.fn(async (runId: string) => {
    const row = newestOf(runId);
    return row ? { ...row, current: true } : null;
  }),
  readOpenDecisionForRun: vi.fn(async (runId: string) => {
    const row = newestOf(runId);
    return row && row.status === "parked" ? { ...row } : null;
  }),
  // The read the 24-hour expiry used: open decisions whose expiry is due.
  listDueParked: vi.fn(async (limit: number, now?: Date, after?: string) =>
    page(world.rows.filter((r) => r.status === "parked" && r.expiresAt !== null && r.expiresAt.getTime() <= (now ?? new Date()).getTime()), limit, after)),
  // The read that replaced it: open decisions whose run is gone or not held, or that a newer decision of the run follows.
  listParkedOfEndedRuns: vi.fn(async (limit: number, after?: string) =>
    page(world.rows.filter((r) => r.status === "parked" &&
      (!HELD.has(world.runs.get(r.runId)?.status ?? "") || newestOf(r.runId)?.id !== r.id)), limit, after)),
  // Held runs whose newest decision is declined (or expired by an earlier version): their unmade stops.
  listSettledWithWaitingRun: vi.fn(async (limit: number, after?: string) =>
    page(world.rows.filter((r) => (r.status === "declined" || r.status === "expired") &&
      HELD.has(world.runs.get(r.runId)?.status ?? "") && newestOf(r.runId)?.id === r.id), limit, after)),
}));
vi.mock("../publish-decision-store", () => decisions);

const enforceRunAccess = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../auth-policy", () => ({ enforceRunAccess, resolveEffectivePolicy: () => "owner-only" }));
const resolveOrgRoleForUser = vi.hoisted(() => vi.fn(async () => "member" as string | undefined));
vi.mock("@/lib/auth-session", () => ({ resolveOrgRoleForUser }));

import * as decisionActions from "../publish-decision-actions";
import { declinePublishDecision } from "../publish-decision-actions";

type Sweep = (opts: { authorityFor: (orgId: string) => unknown }) => Promise<unknown>;
const actions = decisionActions as unknown as Record<string, Sweep | undefined>;
const sweep: Sweep = (opts) => (actions.sweepPublishDecisions ?? actions.sweepExpiredPublishDecisions)!(opts);
const authorityFor = (orgId: string) => ({ orgId, kind: "system" });

const ACTOR = { actorType: "human" as const, source: "ui" as const, userId: "user-a" };
const HOUR = 60 * 60 * 1000;

function seed(runStatus: string, ageMs: number, formerTtlMs = 24 * HOUR): Row {
  const run: Run = { id: "run-1", templateId: "tmpl-1", orgId: "org-1", runBy: "user-a", authPolicy: null, status: runStatus };
  world.runs.set(run.id, run);
  const createdAt = new Date(Date.now() - ageMs);
  const row: Row = {
    id: "d1", orgId: "org-1", runId: run.id, nodeId: "publish", gateTaskId: "task-1", a2aContextId: "ctx-1", status: "parked",
    surfacedValues: { what: "the post" }, decidedBy: null, decidedAt: null, decisionNote: null, createdAt,
    // What a row written before the change carries: the time its former 24-hour expiry named.
    expiresAt: new Date(createdAt.getTime() + formerTtlMs), runGeneration: 0,
  };
  world.rows.push(row);
  return row;
}

beforeEach(() => {
  world.rows.length = 0;
  world.runs.clear();
  vi.clearAllMocks();
});

describe("cinatra#6437 — a publish decision does not expire", () => {
  it("a decision older than 24 hours of a held run stays open after the sweep, and its run still waits", async () => {
    const row = seed("pending_approval", 25 * HOUR);
    await sweep({ authorityFor });
    expect(row.status).toBe("parked");
    expect(world.runs.get("run-1")!.status).toBe("pending_approval");
    expect(decisions.decide).not.toHaveBeenCalled();
    expect(storeMock.transitionRunStatus).not.toHaveBeenCalled();
  });

  it("a decision a month old is still decidable by a person who may decide it: Do not allow declines it and stops the run", async () => {
    const row = seed("pending_approval", 30 * 24 * HOUR);
    await sweep({ authorityFor });
    const answer = await declinePublishDecision({ runId: "run-1", actorContext: ACTOR });
    expect(answer).toEqual({ ok: true, runStopped: true });
    expect(row).toMatchObject({ status: "declined", decidedBy: "user-a" });
    expect(world.runs.get("run-1")!.status).toBe("stopped");
    // The person check is the one it was: execute and approveHitl on the run, through the run access door.
    expect(enforceRunAccess).toHaveBeenCalledWith(expect.objectContaining({ id: "run-1" }), ACTOR, "approveHitl", undefined);
  });

  it("a person the run refuses still cannot decide an old decision", async () => {
    const row = seed("pending_approval", 25 * HOUR);
    enforceRunAccess.mockRejectedValueOnce(Object.assign(new Error("forbidden"), { name: "AuthzError" }));
    await expect(declinePublishDecision({ runId: "run-1", actorContext: ACTOR })).rejects.toThrow();
    expect(row.status).toBe("parked");
    expect(world.runs.get("run-1")!.status).toBe("pending_approval");
  });
});

describe("cinatra#6437 — a run that is stopped closes its waiting decision", () => {
  it.each(["stopped", "cancelled", "failed"])(
    "the open decision of a %s run closes run_ended on the next sweep, whatever its age, and the run is not moved",
    async (status) => {
      const row = seed(status, 60 * 1000);
      await sweep({ authorityFor });
      expect(row).toMatchObject({ status: "run_ended", decidedBy: null });
      expect(world.runs.get("run-1")!.status).toBe(status);
      expect(storeMock.transitionRunStatus).not.toHaveBeenCalled();
    },
  );

  it("a run stopped by a person's decline is stopped by the sweep when the decline's own stop did not land", async () => {
    const row = seed("pending_approval", 25 * HOUR);
    row.status = "declined";
    await sweep({ authorityFor });
    expect(world.runs.get("run-1")!.status).toBe("stopped");
  });
});

describe("cinatra#6437 — the loop no longer names the expiry", () => {
  it("the boot loop registration and the loop's pass name no expiry sweep", () => {
    const root = join(__dirname, "..", "..", "..", "..");
    const phase = readFileSync(join(root, "src/lib/boot/phases/system-loops.ts"), "utf8");
    const delivery = readFileSync(join(root, "packages/agents/src/artifact-review-resume-delivery.ts"), "utf8");
    for (const source of [phase, delivery]) {
      expect(source).not.toContain("sweepExpiredPublishDecisions");
      expect(source).not.toContain("[publish-decision-expiry]");
    }
  });
});

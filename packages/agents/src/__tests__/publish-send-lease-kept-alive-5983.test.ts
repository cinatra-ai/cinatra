/**
 * cinatra#5983 — the publish card's Allow keeps a SHORT send lease alive, so a dead or hung sender frees the pause.
 *
 * Publish's fence writes the short lease (PAUSE_SEND_KEEPALIVE_SECONDS) and starts, in its compare-and-set, the keeper
 * that renews it every third of that length while the runtime answers. A sender whose process ends at any point after
 * the fence frees the pause within that length, and a stop then lands. Read here on Publish with the real keeper and
 * the real kept-alive send; the claim writers, the status seam and the runtime are doubles. The renewal runs through a
 * fake database that behaves as Postgres does for this question (the claim's own rules are proven against a real
 * database in run-pause-claim.integration.test.ts): its transaction starts, then waits for the org lock (as the
 * guard does), then the UPDATE; `now()` is the transaction's start and `clock_timestamp()` the moment the statement
 * runs; `SET LOCAL statement_timeout` bounds every later statement of that transaction, the lock wait included; the
 * WHERE is honoured against the run row (token and `sending` phase); and a connection can be slow to come from the
 * pool, which no statement bound covers. The status seam's double calls `onFenced` as the real compare-and-set does
 * (run-pause-claim-seam-4245.test.ts pins that it calls it only when it wins), and writes the fence's short lease.
 *
 * Run: cd packages/agents && pnpm exec vitest run src/__tests__/publish-send-lease-kept-alive-5983.test.ts
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";

const DAY_MS = 24 * 60 * 60 * 1000;
const LEASE_MS = 300_000; // the short lease
const RENEW_EVERY_MS = 100_000; // a third of it

// The run row's claim and what the fake database saw. `faults` makes the next renewal statements throw; `lockWaitMs`
// is how long a transaction waits for the org lock; `connectWaitMs` how long a transaction waits for a connection.
const lease = vi.hoisted(() => ({
  row: { token: null as string | null, phase: null as string | null, expiresAt: 0 },
  faults: 0,
  lockWaitMs: 0,
  connectWaitMs: 0,
  started: 0,
  open: 0,
  maxOpen: 0,
  // Renewals asked for and not yet over, a connection's wait included, and when each was asked for.
  pending: 0,
  maxPending: 0,
  startedAt: [] as number[],
  timedOut: 0,
  // The fence's own transaction is open: it holds the run row (and the org lock) until it commits or rolls back.
  fenceOpen: false,
  renewals: [] as Array<{ at: number; expiresAt: number; landed: boolean }>,
}));
const ORG_LOCK = "-- the guard waits for the org lock";
const dialect = new PgDialect();
const render = (q: SQL) => dialect.sqlToQuery(q);
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const fakeDb = vi.hoisted(() => ({ transaction: (fn: (tx: unknown) => Promise<unknown>) => Promise.resolve(fn) as unknown as Promise<unknown> }));
fakeDb.transaction = async (fn: (tx: unknown) => Promise<unknown>) => {
  lease.started += 1;
  lease.startedAt.push(Date.now());
  lease.pending += 1;
  lease.maxPending = Math.max(lease.maxPending, lease.pending);
  try {
    return await openTransaction(fn);
  } finally {
    lease.pending -= 1;
  }
};
const openTransaction = async (fn: (tx: unknown) => Promise<unknown>) => {
  if (lease.connectWaitMs > 0) await wait(lease.connectWaitMs); // a pooled connection: no statement bound applies
  lease.open += 1;
  lease.maxOpen = Math.max(lease.maxOpen, lease.open);
  const startedAt = Date.now();
  let timeoutMs: number | null = null;
  const tx = {
    execute: async (q: SQL | string) => {
      const text = typeof q === "string" ? q : render(q).sql;
      const bound = /SET LOCAL statement_timeout = (\d+)/.exec(text);
      if (bound) {
        timeoutMs = Number(bound[1]);
        return undefined;
      }
      if (text === ORG_LOCK && lease.lockWaitMs > 0) {
        if (timeoutMs !== null && lease.lockWaitMs > timeoutMs) {
          await wait(timeoutMs);
          lease.timedOut += 1;
          throw new Error("canceling statement due to statement timeout");
        }
        await wait(lease.lockWaitMs);
      }
      return undefined;
    },
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: (cond: SQL) => ({
          returning: async () => {
            if (!("pauseClaimExpiresAt" in values) || "pauseClaimToken" in values) {
              throw new Error("this fake reads only the send lease's renewal");
            }
            if (lease.faults > 0) {
              lease.faults -= 1;
              throw new Error("the database is unreachable");
            }
            // The fence's transaction holds the row: this UPDATE waits for it, within this transaction's bound.
            for (let waited = 0; lease.fenceOpen; waited += 1000) {
              if (timeoutMs !== null && waited >= timeoutMs) {
                lease.timedOut += 1;
                throw new Error("canceling statement due to statement timeout");
              }
              await wait(1000);
            }
            const expr = /^(clock_timestamp\(\)|now\(\)) \+ make_interval\(secs => (\d+)\)$/.exec(render(values.pauseClaimExpiresAt as SQL).sql);
            if (!expr) throw new Error("this fake reads a lease of the form <clock> + make_interval(secs => n)");
            const expiresAt = (expr[1] === "now()" ? startedAt : Date.now()) + Number(expr[2]) * 1000;
            const params = render(cond).params;
            const holds = lease.row.token !== null && params.includes(lease.row.token) && params.includes("sending") && lease.row.phase === "sending";
            lease.renewals.push({ at: Date.now(), expiresAt, landed: holds });
            if (!holds) return [];
            lease.row.expiresAt = expiresAt;
            return [{ id: "run-1" }];
          },
        }),
      }),
    }),
  };
  try {
    return await fn(tx);
  } finally {
    lease.open -= 1;
  }
};
// The guard as the kernel runs it: the transaction of the database it is given (the package db, or the caller's
// override), then the org lock, then the caller's statements.
vi.mock("../org-write-run-seam", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  guardedRunWrite: vi.fn(async (_authority: unknown, opts: { db?: typeof fakeDb }, fn: (tx: { execute(q: string): Promise<unknown> }) => Promise<unknown>) =>
    (opts.db ?? fakeDb).transaction(async (tx) => {
      const t = tx as { execute(q: string): Promise<unknown> };
      await t.execute(ORG_LOCK);
      return fn(t);
    }),
  ),
}));
vi.mock("../db", () => {
  const query: Record<string, unknown> = {};
  query.from = () => query;
  query.where = () => query;
  query.limit = async () => [];
  return {
    db: { transaction: (fn: (tx: unknown) => Promise<unknown>) => fakeDb.transaction(fn), select: () => query },
    agentBuilderPool: { on: () => {}, listenerCount: () => 1, query: async () => ({ rows: [] }) },
  };
});
/** A stop that lands once the lease ran out: the status change clears the claim. */
const takeLease = () => {
  lease.row.token = null;
  lease.row.phase = null;
};

const storeMock = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readAgentTemplateById: vi.fn(),
  readRunCoOwners: vi.fn(async () => [] as Array<{ userId: string }>),
  transitionRunStatus: vi.fn(),
}));
vi.mock("../store", () => storeMock);

const decisions = vi.hoisted(() => ({
  withRunRowLock: vi.fn(async (_runId: string, fn: (tx: unknown, run: unknown) => Promise<unknown>) =>
    fn("the run-row lock's transaction", { orgId: "org-1", resetGeneration: 0 })),
  decide: vi.fn(),
  readLatestDecisionForRun: vi.fn(),
  readOpenDecisionForRun: vi.fn(),
  readRunBoundGraph: vi.fn(async (_runId: string): Promise<string | null> => null),
}));
vi.mock("../publish-decision-store", async (importOriginal) => ({ ...(await importOriginal<object>()), ...decisions }));

// The graph the run is bound to execute, every publishing call to a checked host route (as publish-decision-approve).
const CHECKED_GRAPH = JSON.stringify({
  component_type: "Flow", id: "pack", name: "pack", start_node: { $component_ref: "start" },
  nodes: ["start", "cinatra_publish_gate__publish", "publish", "end"].map((id) => ({ $component_ref: id })),
  control_flow_connections: [], data_flow_connections: [],
  $referenced_components: {
    start: { component_type: "StartNode", id: "start", name: "start" },
    cinatra_publish_gate__publish: { component_type: "InputMessageNode", id: "cinatra_publish_gate__publish", name: "gate" },
    publish: { component_type: "ParallelFlowNode", id: "publish", name: "publish", metadata: { cinatra: { publishes: true } },
      subflows: [{ component_type: "Flow", id: "b0", name: "b0", start_node: { $component_ref: "s" },
        nodes: [{ $component_ref: "s" }, { $component_ref: "call_0" }],
        $referenced_components: { s: { component_type: "StartNode", id: "s", name: "s" },
          call_0: { component_type: "ApiNode", id: "call_0", name: "call_0", url: "{{CINATRA_BASE_URL}}/api/llm-bridge", http_method: "POST", data: {} } } }] },
    end: { component_type: "EndNode", id: "end", name: "end" },
  },
});

vi.mock("../auth-policy", () => ({ enforceRunAccess: vi.fn(async () => undefined), resolveEffectivePolicy: () => "owner-only" }));
vi.mock("@/lib/auth-session", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  resolveOrgRoleForUser: vi.fn(async () => "member"),
}));
vi.mock("../agent-run-serde", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  assertAgentRunDispatchAuthorized: vi.fn(async () => undefined),
}));
vi.mock("../wayflow-url", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  resolveWayflowUrl: (pkg: string) => `http://wayflow.test/${pkg}`,
}));

// The runtime: the send answers after `sendMs` (or fails then); a reply names the run's context and is settled.
const runtime = vi.hoisted(() => ({ sendMs: 0, fail: null as Error | null }));
const sendTask = vi.hoisted(() => vi.fn());
const getTask = vi.hoisted(() => vi.fn());
const PREPARED = { client: { sendTask, getTask }, metadata: { token: "t" }, messageId: "m-1" };
vi.mock("../review-task-actions", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  prepareWayflowResume: vi.fn(async () => PREPARED),
}));
vi.mock("@cinatra-ai/a2a", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  resolveLatestWayflowGateTaskId: vi.fn(async () => "task-1"),
}));
const handleWayflowTaskState = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../execution", () => ({ handleWayflowTaskState }));

// The claim writers are doubles (their rules are run-pause-claim's own suites); the keeper is the real one.
const claims = vi.hoisted(() => ({ claimPause: vi.fn(), releasePauseClaim: vi.fn(), settlePauseSend: vi.fn() }));
vi.mock("../run-pause-claim", async (orig) => ({ ...(await orig<Record<string, unknown>>()), ...claims }));
const CLAIMED = { kind: "claimed" as const, token: "tok-1", generation: 4, expiresAt: new Date("2026-11-01T00:01:00Z") };

import { approvePublishDecision } from "../publish-decision-actions";

const reviewSeam = { listReviews: vi.fn(), hasPendingProducedReview: vi.fn() };
const APPROVED_REVIEW = { id: "gate-1", status: "resolved", disposition: "approve", createdAt: new Date("2026-11-01T00:00:00Z"),
  runGeneration: 0, fingerprint: "e".repeat(64), resolvedBy: "user-reviewer", successorGateId: null };
const seamSlot = globalThis as { __cinatraArtifactReviewGateSeam?: unknown };
const previousSeam = seamSlot.__cinatraArtifactReviewGateSeam;
beforeAll(() => { seamSlot.__cinatraArtifactReviewGateSeam = reviewSeam; });
// Publish reaches these modules through DYNAMIC imports; they are loaded here, with real timers, so that no test's
// fake clock holds up their first load.
beforeAll(async () => {
  await Promise.all([
    import("../agent-run-serde"),
    import("../oas-compiler"),
    import("../review-task-actions"),
    import("../execution"),
    import("@cinatra-ai/a2a"),
  ]);
}, 120_000);
afterAll(() => { seamSlot.__cinatraArtifactReviewGateSeam = previousSeam; });

const ACTOR = { actorType: "human" as const, source: "ui" as const, userId: "user-a" };
const run = (overrides: Record<string, unknown> = {}) => ({
  id: "run-1", templateId: "tmpl-1", orgId: "org-1", runBy: "user-a", authPolicy: null,
  status: "pending_approval", a2aContextId: "ctx-1", a2aTaskId: "task-1", pauseGeneration: 3, ...overrides,
});
const decision = (overrides: Record<string, unknown> = {}) => ({
  id: "d1", orgId: "org-1", runId: "run-1", nodeId: "publish", gateTaskId: "task-1", a2aContextId: "ctx-1",
  status: "parked", surfacedValues: { what: "the post" }, decidedBy: null, decidedAt: null, decisionNote: null,
  createdAt: new Date("2026-11-01T00:00:00Z"), expiresAt: new Date("2026-11-02T00:00:00Z"), ...overrides,
});
const moves = () => storeMock.transitionRunStatus.mock.calls.map((c) => (c as unknown[]).slice(0, 3));
/** The status seam's double, delayable at every step of the fence call: `preUpdateMs` before the UPDATE (the org lock
 *  wait), then the UPDATE writes the lease and calls `onFenced` as the real compare-and-set that won does, then
 *  `fenceMs` with the transaction still open (its later statements and its commit: the row stays held), or
 *  `fenceError` there (a rollback), then `postCommitMs` after the commit (the seam's post-commit steps). */
const seam = vi.hoisted(() => ({ preUpdateMs: 0, fenceMs: 0, postCommitMs: 0, fenceError: null as Error | null }));
const allow = () => approvePublishDecision({ runId: "run-1", actorContext: ACTOR });

beforeEach(() => {
  vi.clearAllMocks();
  lease.row = { token: null, phase: null, expiresAt: 0 };
  lease.faults = 0;
  lease.lockWaitMs = 0;
  lease.connectWaitMs = 0;
  lease.started = 0;
  lease.open = 0;
  lease.maxOpen = 0;
  lease.pending = 0;
  lease.maxPending = 0;
  lease.startedAt = [];
  lease.timedOut = 0;
  lease.fenceOpen = false;
  lease.renewals = [];
  runtime.sendMs = 0;
  runtime.fail = null;
  seam.preUpdateMs = 0;
  seam.fenceMs = 0;
  seam.postCommitMs = 0;
  seam.fenceError = null;
  reviewSeam.listReviews.mockResolvedValue([APPROVED_REVIEW]);
  reviewSeam.hasPendingProducedReview.mockResolvedValue(false);
  decisions.readRunBoundGraph.mockResolvedValue(CHECKED_GRAPH);
  storeMock.readAgentRunById.mockResolvedValue(run());
  storeMock.readAgentTemplateById.mockResolvedValue({ id: "tmpl-1", packageName: "@acme/poster", sourceType: "internal", agentAuthPolicy: null });
  storeMock.transitionRunStatus.mockImplementation(async (_runId: string, _from: string, to: string, meta?: { pauseFence?: { keptAlive?: { onFenced: (issuedAt: number) => void } } }) => {
    if (to !== "running") return undefined;
    if (seam.preUpdateMs > 0) await wait(seam.preUpdateMs);
    // The fence's UPDATE: the claim's token in the `sending` phase with its lease, timed when the UPDATE runs
    // (run-pause-claim-seam-4245.test.ts pins that expression).
    lease.row = { token: "tok-1", phase: "sending", expiresAt: Date.now() + (meta?.pauseFence?.keptAlive ? LEASE_MS : 86_700_000) };
    lease.fenceOpen = true;
    // The seam hands the keeper the moment its UPDATE was issued, on the process's monotonic clock.
    meta?.pauseFence?.keptAlive?.onFenced(performance.now());
    try {
      if (seam.fenceError) {
        lease.row = { token: "tok-1", phase: "claimed", expiresAt: 0 }; // the rollback
        throw seam.fenceError;
      }
      if (seam.fenceMs > 0) await wait(seam.fenceMs);
    } finally {
      lease.fenceOpen = false;
    }
    if (seam.postCommitMs > 0) await wait(seam.postCommitMs);
    return undefined;
  });
  decisions.readOpenDecisionForRun.mockResolvedValue(decision());
  decisions.readLatestDecisionForRun.mockResolvedValue(null);
  decisions.decide.mockImplementation(async (id: string, change: { to: string }) => ({ outcome: "won", decision: decision({ id, status: change.to }) }));
  sendTask.mockImplementation(() => new Promise((resolve, reject) => setTimeout(() => (
    runtime.fail ? reject(runtime.fail) : resolve({ id: "task-2", contextId: "ctx-1", status: { state: "completed" } })
  ), runtime.sendMs)));
  claims.claimPause.mockResolvedValue(CLAIMED);
  claims.releasePauseClaim.mockResolvedValue("released");
  claims.settlePauseSend.mockResolvedValue("settled");
  // The keeper counts on the monotonic clock (performance.now()), so the fake clock moves it too.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate", "clearImmediate", "Date", "performance"] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("cinatra#5983 — Publish keeps its short send lease alive", () => {
  // red-first-expect: a renewal at least every third of the short lease
  it("a send the runtime answers after a day keeps the lease renewed the whole time, and the renewals stop at the settle", async () => {
    runtime.sendMs = DAY_MS;
    const start = Date.now();
    const answer = allow();
    await vi.advanceTimersByTimeAsync(DAY_MS);
    expect(await answer).toEqual({ ok: true, resumed: true });
    const stamps = [start, ...lease.renewals.map((r) => r.at), start + DAY_MS];
    const longestGap = Math.max(...stamps.slice(1).map((t, i) => t - stamps[i]!));
    expect(longestGap <= RENEW_EVERY_MS, "a renewal at least every third of the short lease").toBe(true);
    expect(handleWayflowTaskState).toHaveBeenCalledTimes(1);
    expect(claims.settlePauseSend).toHaveBeenCalledTimes(1);
    const renewalsAtSettle = lease.renewals.length;
    await vi.advanceTimersByTimeAsync(DAY_MS);
    expect(lease.renewals).toHaveLength(renewalsAtSettle);
  });

  // red-first-expect: renewed while the fence's post-commit step hung
  it("the keeper runs from the compare-and-set: a fence whose post-commit step hangs for ten minutes keeps its lease renewed, and nothing is sent before it returns", async () => {
    seam.postCommitMs = 10 * 60 * 1000;
    const answer = allow();
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000 - 1);
    expect(lease.renewals.length >= 5, "renewed while the fence's post-commit step hung").toBe(true);
    expect(sendTask).not.toHaveBeenCalled();
    // The fence returns, then the send (answered at once on the fake clock).
    await vi.advanceTimersByTimeAsync(1000);
    expect(await answer).toEqual({ ok: true, resumed: true });
    expect(sendTask).toHaveBeenCalledTimes(1);
  });

  // red-first-expect: the reply of a lost lease reached the handler
  it("a lease lost while the runtime answers: the reply reaches no handler, and the person is answered as before", async () => {
    runtime.sendMs = 2 * 60 * 60 * 1000;
    const answer = allow();
    // A status change clears the claim after an hour (a stop once the lease had lapsed, say).
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    takeLease();
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(await answer).toEqual({ ok: true, resumed: true });
    expect(handleWayflowTaskState.mock.calls.length, "the reply of a lost lease reached the handler").toBe(0);
    expect(claims.settlePauseSend).toHaveBeenCalledTimes(1);
  });

  // red-first-expect: renewed again after the failed renewal
  it("a renewal that throws during the send is tried again on the next tick and never read as a lost lease", async () => {
    runtime.sendMs = 10 * 60 * 1000;
    lease.faults = 2;
    const answer = allow();
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(await answer).toEqual({ ok: true, resumed: true });
    expect(lease.renewals.length > 2, "renewed again after the failed renewal").toBe(true);
    expect(handleWayflowTaskState).toHaveBeenCalledTimes(1);
  });
});

describe("cinatra#5983 — time, a blocked renewal and the pool cannot defeat the short lease", () => {
  // red-first-expect: a renewal after a lock wait writes its lease from the clock after the wait
  it("a renewal that waited for the org lock writes a lease of 300 seconds from the clock after the wait", async () => {
    runtime.sendMs = 150_000;
    lease.lockWaitMs = 15_000; // below the renewal's bound
    const answer = allow();
    // The reply at 150 s, then the check after it, which waits 15 s for the lock too.
    await vi.advanceTimersByTimeAsync(200_000);
    expect(await answer).toEqual({ ok: true, resumed: true });
    const first = lease.renewals[0];
    expect(first !== undefined && first.expiresAt - first.at === LEASE_MS, "a renewal after a lock wait writes its lease from the clock after the wait").toBe(true);
    expect(first!.landed).toBe(true);
  });

  // red-first-expect: two renewals were in flight at once
  it("a renewal blocked (waiting for a pooled connection) when the reply comes: the check after the reply waits for it, then runs its own, and two are never in flight", async () => {
    runtime.sendMs = 150_000;
    lease.connectWaitMs = 200_000; // the tick at 100 s gets its connection only at 300 s
    const answer = allow();
    await vi.advanceTimersByTimeAsync(450_000);
    // The pool frees up after the check's own renewal got in line (300 s, its connection at 500 s).
    lease.connectWaitMs = 0;
    await vi.advanceTimersByTimeAsync(150_000);
    expect(lease.maxPending, "two renewals were in flight at once").toBe(1);
    // The tick at 200 s did nothing; the check after the reply (150 s) waited for the tick's renewal and then ran a
    // renewal of its own, which STARTED after the reply.
    expect(lease.startedAt.length >= 2).toBe(true);
    expect(lease.startedAt[1]! >= 150_000, "the check after the reply ran a renewal of its own, started after the reply").toBe(true);
    expect(await answer).toEqual({ ok: true, resumed: true });
    expect(handleWayflowTaskState).toHaveBeenCalledTimes(1);
  });

  // red-first-expect: a renewal that blocked past its bound failed and the next tick retried
  it("a renewal that blocks past its bound fails, gives its connection back, and the next tick retries", async () => {
    runtime.sendMs = 350_000;
    lease.lockWaitMs = 60_000; // longer than the renewal's 20-second bound
    const answer = allow();
    await vi.advanceTimersByTimeAsync(340_000);
    expect(lease.timedOut >= 2, "a renewal that blocked past its bound failed and the next tick retried").toBe(true);
    expect(lease.open).toBe(0);
    expect(lease.maxOpen).toBeLessThanOrEqual(1);
    // The lock frees up before the reply; the check after the reply lands (no stop took the run).
    lease.lockWaitMs = 0;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await answer).toEqual({ ok: true, resumed: true });
    expect(handleWayflowTaskState).toHaveBeenCalledTimes(1);
  });

  // red-first-expect: renewals kept failing for longer than the lease
  it("renewals that keep failing for longer than the lease let it run out: a stop takes the run, and the reply reaches no handler", async () => {
    runtime.sendMs = 600_000;
    lease.lockWaitMs = 60_000; // every renewal fails at its bound
    const answer = allow();
    await vi.advanceTimersByTimeAsync(350_000);
    expect(lease.timedOut >= 3, "renewals kept failing for longer than the lease").toBe(true);
    // The lease has run out while the sender is alive: a stop may take the run now, which clears the claim.
    expect(lease.row.expiresAt < Date.now()).toBe(true);
    takeLease();
    lease.lockWaitMs = 0;
    await vi.advanceTimersByTimeAsync(250_000);
    // The lost-lease road: the check after the reply is refused, the reply reaches no handler, the person is answered
    // as before.
    expect(await answer).toEqual({ ok: true, resumed: true });
    expect(handleWayflowTaskState).not.toHaveBeenCalled();
    expect(lease.renewals.at(-1)?.landed).toBe(false);
  });
});

describe("cinatra#5983 — a send starts only while the lease has at least a minute left, however the fence was delayed", () => {
  /** Run one Allow to its answer, `ms` of fake time; its answer, or the error it threw. */
  const allowFor = async (ms: number) => {
    const answer = allow().then((value) => value, (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(ms);
    return answer;
  };

  // red-first-expect: sent with too little of the lease left
  it("a fence whose transaction (its later statements, its commit) stays open 250 s sends nothing, and the Allow ends as a failed send", async () => {
    seam.fenceMs = 250_000; // the row stays held: no renewal can land, the lease written at the UPDATE has 50 s left
    const out = await allowFor(300_000);
    expect(sendTask.mock.calls.length, "sent with too little of the lease left").toBe(0);
    expect(out).toMatchObject({ code: "publish_resume_failed" });
    // The state of a failed send, as on main: the decision released, the run running with its lease settled (a stop
    // lands at once), nothing given back.
    expect(moves()).toEqual([["run-1", "pending_approval", "running"]]);
    expect(claims.settlePauseSend).toHaveBeenCalledTimes(1);
    expect(claims.releasePauseClaim).not.toHaveBeenCalled();
    expect(handleWayflowTaskState).not.toHaveBeenCalled();
  });

  // red-first-expect: sent after the post-commit step with too little of the lease left
  it("a post-commit step that hangs 250 s while no renewal can land (the org lock is held elsewhere) sends nothing", async () => {
    seam.postCommitMs = 250_000;
    lease.lockWaitMs = 60_000; // every renewal fails at its 20-second bound
    const out = await allowFor(300_000);
    expect(sendTask.mock.calls.length, "sent after the post-commit step with too little of the lease left").toBe(0);
    expect(out).toMatchObject({ code: "publish_resume_failed" });
    expect(lease.timedOut >= 2).toBe(true);
  });

  // red-first-expect: sent after a wall-clock jump on too little of the lease
  it("a wall clock set back 100 s while the fence stays open 250 s does not lengthen the lease: nothing is sent", async () => {
    seam.fenceMs = 250_000;
    const answer = allow().then((value) => value, (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(200_000);
    vi.setSystemTime(Date.now() - 100_000); // the wall clock jumps back; the monotonic clock does not
    await vi.advanceTimersByTimeAsync(100_000);
    const out = await answer;
    expect(sendTask.mock.calls.length, "sent after a wall-clock jump on too little of the lease").toBe(0);
    expect(out).toMatchObject({ code: "publish_resume_failed" });
  });

  // red-first-pin: a fence that waits 280 s for the org lock before its UPDATE, then stays open 200 s, still sends: the wait before the UPDATE takes nothing from the lease
  it("a fence that waits 280 s for the org lock before its UPDATE, then stays open 200 s, still sends: the wait before the UPDATE takes nothing from the lease", async () => {
    seam.preUpdateMs = 280_000;
    seam.fenceMs = 200_000; // 100 s of the lease left when the fence returns
    const out = await allowFor(500_000);
    expect(out).toEqual({ ok: true, resumed: true });
    expect(sendTask).toHaveBeenCalledTimes(1);
  });

  // red-first-pin: a post-commit step that hangs 250 s while the renewals land still sends
  it("a post-commit step that hangs 250 s while the renewals land still sends", async () => {
    seam.postCommitMs = 250_000;
    const out = await allowFor(300_000);
    expect(out).toEqual({ ok: true, resumed: true });
    expect(sendTask).toHaveBeenCalledTimes(1);
  });
});

describe("cinatra#5983 — Publish's exits that send nothing or fail, as on main", () => {
  // red-first-pin: a fence whose transaction fails after its compare-and-set stops the keeper it started and sends nothing
  it("a fence whose transaction fails after its compare-and-set stops the keeper it started and sends nothing", async () => {
    seam.fenceError = new Error("the commit failed");
    await expect(allow()).rejects.toMatchObject({ code: "publish_resume_failed" });
    expect(sendTask).not.toHaveBeenCalled();
    const renewalsAtExit = lease.renewals.length;
    await vi.advanceTimersByTimeAsync(DAY_MS);
    expect(lease.renewals).toHaveLength(renewalsAtExit);
  });

  // red-first-pin: a send that fails leaves the decision released and the run running with its lease settled, and an Allow again sends nothing, as on main
  it("a send that fails leaves the decision released and the run running with its lease settled, and an Allow again sends nothing, as on main", async () => {
    runtime.sendMs = 60 * 60 * 1000;
    runtime.fail = new Error("the runtime went away");
    const answer = allow();
    const failed = expect(answer).rejects.toMatchObject({ code: "publish_resume_failed" });
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    await failed;
    // The state: one release of the decision, the run moved to running by the fence and nowhere else, the send's
    // lease settled (so a stop lands at once), nothing given back.
    expect(decisions.decide).toHaveBeenCalledTimes(1);
    expect(decisions.decide.mock.calls[0]![1]).toMatchObject({ from: "parked", to: "released" });
    expect(moves()).toEqual([["run-1", "pending_approval", "running"]]);
    expect(claims.settlePauseSend).toHaveBeenCalledTimes(1);
    expect(claims.releasePauseClaim).not.toHaveBeenCalled();
    expect(handleWayflowTaskState).not.toHaveBeenCalled();
    const renewalsAtSettle = lease.renewals.length;
    await vi.advanceTimersByTimeAsync(DAY_MS);
    expect(lease.renewals).toHaveLength(renewalsAtSettle);
    // An Allow again: the run is running, so the pause cannot be claimed; the newest decision is released.
    storeMock.readAgentRunById.mockResolvedValue(run({ status: "running", pauseGeneration: 5 }));
    decisions.readOpenDecisionForRun.mockResolvedValue(null);
    decisions.readLatestDecisionForRun.mockResolvedValue(decision({ status: "released", releasedPauseGeneration: 4 }));
    claims.claimPause.mockResolvedValue({ kind: "refused", reason: "not-pending", status: "running", generation: 5 });
    expect(await allow()).toEqual({ ok: true, resumed: false });
    expect(sendTask).toHaveBeenCalledTimes(1);
  });
});

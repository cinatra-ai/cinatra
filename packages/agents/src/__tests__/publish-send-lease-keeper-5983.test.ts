// cinatra#5983: the keeper of the short send lease that the publish card's Allow takes at its fence. Each renewal is
// ONE guarded UPDATE of the run row, only while the sender's token is still in phase `sending`; at most one renewal is
// in flight; a renewal that finds no row stops the keeper; one that throws is logged and tried again at the next tick.
// Here the guarded write is a recording double and the clock is vitest's; the statement against a real database is in
// run-pause-claim.integration.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect, getTableConfig } from "drizzle-orm/pg-core";
import { SQL } from "drizzle-orm";

const seam = vi.hoisted(() => ({
  calls: [] as Array<{ capability: string; orgId: string; runId: string; set: Record<string, unknown>; where: unknown }>,
  answer: (async () => [{ id: "run-1" }]) as () => Promise<Array<{ id: string }>>,
}));
vi.mock("../org-write-run-seam", () => ({
  guardedRunWrite: vi.fn(async (_authority: unknown, opts: { capability: string; orgId: string; runId: string },
    fn: (tx: unknown) => Promise<unknown>) => {
    const call = { capability: opts.capability, orgId: opts.orgId, runId: opts.runId, set: {}, where: undefined as unknown };
    seam.calls.push(call);
    const tx = {
      update: () => ({
        set: (payload: Record<string, unknown>) => {
          call.set = payload;
          return { where: (cond: unknown) => { call.where = cond; return { returning: () => seam.answer() }; } };
        },
      }),
    };
    return fn(tx);
  }),
}));

import { SHORT_SEND_LEASE_RENEW_MS, SHORT_SEND_LEASE_SECONDS, keepSendLeaseAlive } from "../run-pause-claim";
import { agentRuns } from "../schema";

const RUNS = `"${getTableConfig(agentRuns).schema}"."agent_runs"`;
const dialect = new PgDialect();
const render = (value: unknown) => dialect.sqlToQuery(value as SQL);
const REF = { runId: "run-1", orgId: "org-1", token: "tok-1" };
const SESSION = { orgId: "org-1", can: () => true } as never;
/** Lets the renewal's promise chain settle under the fake clock. */
const settle = async () => { for (let i = 0; i < 5; i += 1) await Promise.resolve(); };

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.useFakeTimers();
  seam.calls.length = 0;
  seam.answer = async () => [{ id: "run-1" }];
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  warn.mockRestore();
  vi.useRealTimers();
});

describe("cinatra#5983 the keeper of the short send lease", () => {
  it("renews every 100 seconds with ONE guarded statement, only while the token is still sending, to five minutes on the statement clock", async () => {
    expect(SHORT_SEND_LEASE_RENEW_MS).toBe(100_000);
    expect(SHORT_SEND_LEASE_SECONDS).toBe(300);
    const keeper = keepSendLeaseAlive(REF, SESSION);
    await vi.advanceTimersByTimeAsync(99_999);
    expect(seam.calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(seam.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200_000);
    expect(seam.calls).toHaveLength(3);
    const call = seam.calls[0]!;
    expect(call).toMatchObject({ capability: "run.execute", orgId: "org-1", runId: "run-1" });
    expect(Object.keys(call.set)).toEqual(["pauseClaimExpiresAt"]);
    expect(render(call.set.pauseClaimExpiresAt).sql).toBe("clock_timestamp() + make_interval(secs => 300)");
    const where = render(call.where);
    expect(where.sql).toContain(`${RUNS}."pause_claim_token" = $`);
    expect(where.sql).toContain(`${RUNS}."pause_claim_phase" = $`);
    expect(where.sql).not.toContain("expires_at");
    expect(where.params).toEqual(["run-1", "org-1", "tok-1", "sending"]);
    keeper.stop();
  });

  it("never starts a second renewal while one is in flight, however long it is blocked", async () => {
    let unblock!: () => void;
    seam.answer = () => new Promise((resolve) => { unblock = () => resolve([{ id: "run-1" }]); });
    const keeper = keepSendLeaseAlive(REF, SESSION);
    await vi.advanceTimersByTimeAsync(10 * SHORT_SEND_LEASE_RENEW_MS);
    expect(seam.calls, "a second renewal started while one was in flight").toHaveLength(1);
    unblock();
    await settle();
    seam.answer = async () => [{ id: "run-1" }];
    await vi.advanceTimersByTimeAsync(SHORT_SEND_LEASE_RENEW_MS);
    expect(seam.calls).toHaveLength(2);
    keeper.stop();
  });

  it("stops when a renewal finds no row: a stop, the send's next status edge or the settle cleared the token", async () => {
    const keeper = keepSendLeaseAlive(REF, SESSION);
    await vi.advanceTimersByTimeAsync(SHORT_SEND_LEASE_RENEW_MS);
    expect(seam.calls).toHaveLength(1);
    seam.answer = async () => [];
    await vi.advanceTimersByTimeAsync(SHORT_SEND_LEASE_RENEW_MS);
    expect(seam.calls).toHaveLength(2);
    seam.answer = async () => [{ id: "run-1" }];
    await vi.advanceTimersByTimeAsync(10 * SHORT_SEND_LEASE_RENEW_MS);
    expect(seam.calls, "the keeper renewed again after its token was gone").toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
    keeper.stop();
  });

  it("a renewal that throws is logged by its error name only and tried again at the next tick", async () => {
    seam.answer = async () => { throw Object.assign(new Error("the database at host x is down"), { name: "Error" }); };
    const keeper = keepSendLeaseAlive(REF, SESSION);
    await vi.advanceTimersByTimeAsync(SHORT_SEND_LEASE_RENEW_MS);
    expect(seam.calls).toHaveLength(1);
    const logged = warn.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(logged).toMatch(/renewal .* failed; tried again at the next tick: Error$/m);
    expect(logged).not.toContain("host x");
    seam.answer = async () => [{ id: "run-1" }];
    await vi.advanceTimersByTimeAsync(SHORT_SEND_LEASE_RENEW_MS);
    expect(seam.calls).toHaveLength(2);
    keeper.stop();
  });

  it("after stop nothing more is renewed, and a renewal already in flight only finishes", async () => {
    let unblock!: () => void;
    seam.answer = () => new Promise((resolve) => { unblock = () => resolve([{ id: "run-1" }]); });
    const keeper = keepSendLeaseAlive(REF, SESSION);
    await vi.advanceTimersByTimeAsync(SHORT_SEND_LEASE_RENEW_MS);
    expect(seam.calls).toHaveLength(1);
    keeper.stop();
    unblock();
    await settle();
    await vi.advanceTimersByTimeAsync(10 * SHORT_SEND_LEASE_RENEW_MS);
    expect(seam.calls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

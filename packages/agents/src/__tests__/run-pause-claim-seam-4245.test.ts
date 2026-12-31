/**
 * cinatra#4245 (A2): the pause claim rules of the status seam, the claim
 * clears of the other status writers, and the claim module's pure parts.
 *
 * No Postgres: the status compare-and-set runs on a recording fake tx, and its
 * SET and WHERE are rendered with drizzle's PgDialect, so the rules are read as
 * the SQL the database would get. The claim statements against a real database
 * are in run-pause-claim.integration.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { PgDialect, getTableConfig } from "drizzle-orm/pg-core";
import { SQL } from "drizzle-orm";
import {
  wrapTxWithOrgWriteKernel,
  type KernelQueryAnswers,
} from "@cinatra-ai/org-write-kernel/testing";
import type { OrgWriteDb, OrgWriteTx } from "@cinatra-ai/org-write-kernel";

const shared = vi.hoisted(() => ({
  kernelAnswers: {
    organization: { archivedAt: null as string | null, archiveEpoch: 0 },
    leaseHeld: false,
  },
  returningRows: [] as Array<Array<{ id: string }>>,
  setPayloads: [] as Array<Record<string, unknown>>,
  whereConds: [] as unknown[],
  executed: [] as unknown[],
  executeRows: [] as Array<Record<string, unknown>>,
  updateCalls: 0,
  selectRows: [] as Array<Record<string, unknown>>,
  returningError: null as Error | null,
}));

vi.mock("../db", async () => {
  const { wrapTxWithOrgWriteKernel: wrap } = await import("@cinatra-ai/org-write-kernel/testing");
  const update = () => {
    shared.updateCalls += 1;
    return {
      set: (payload: Record<string, unknown>) => {
        shared.setPayloads.push(payload);
        return {
          where: (cond: unknown) => {
            shared.whereConds.push(cond);
            const rows = shared.returningRows.length > 0 ? shared.returningRows.shift()! : [{ id: "run-1" }];
            return Object.assign(Promise.resolve(undefined), {
              returning: async () => {
                if (shared.returningError) throw shared.returningError;
                return rows;
              },
            });
          },
        };
      },
    };
  };
  const insert = () => ({ values: () => ({ onConflictDoNothing: async () => undefined }) });
  const tx = wrap(
    {
      update,
      insert,
      // The park clear on a pending_approval exit reads the row: no park here.
      // claimPause's refusal read gets shared.selectRows.
      select: () => ({ from: () => ({ where: () => ({ limit: async () => shared.selectRows }) }) }),
      execute: async (q: unknown) => {
        shared.executed.push(q);
        return { rows: shared.executeRows };
      },
    },
    shared.kernelAnswers,
  );
  return {
    db: { transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx) },
    agentBuilderPool: { end: vi.fn() },
  };
});

vi.mock("@cinatra-ai/a2a", async (orig) => {
  const actual = await orig<typeof import("@cinatra-ai/a2a")>();
  return { ...actual, expireRunStream: vi.fn(async () => undefined) };
});
vi.mock("../run-wait-notifier", async (orig) => {
  const actual = await orig<typeof import("../run-wait-notifier")>();
  return { ...actual, dispatchRunWaitTransition: vi.fn(async () => undefined) };
});

import { transitionRunStatus } from "../store";
import { updateAgentRunStatusConditional } from "../run-transition";
import { PAUSE_CLAIM_LEASE_SECONDS, PAUSE_SEND_LEASE_SECONDS } from "../run-status";
import { WAYFLOW_A2A_TIMEOUT_MS } from "../wayflow-url";
import {
  PauseClaimReleaseError,
  claimPause,
  fencePauseInPlace,
  releasePauseClaim,
  settlePauseSend,
} from "../run-pause-claim";
import { resumeRunFromSetupApproval } from "../resume-run-from-setup-approval";
import { agentRuns } from "../schema";

const ORG = "org-1";
const RUN = "run-1";
const SESSION = { orgId: ORG, can: () => true };
const dialect = new PgDialect();
/**
 * agent_runs as the dialect names it. The table lives in a pgSchema whose name is
 * SUPABASE_SCHEMA (default "cinatra"), so every column renders schema-qualified;
 * the expectations take the schema from the table, never a literal.
 */
const RUNS = `"${getTableConfig(agentRuns).schema}"."agent_runs"`;

/** Render a WHERE condition the way the database receives it. */
function render(cond: unknown): { sql: string; params: unknown[] } {
  const q = dialect.sqlToQuery(cond as SQL);
  return { sql: q.sql, params: q.params };
}

/** Render one SET value: a SQL expression as text, any other value as itself. */
function setValue(payload: Record<string, unknown>, key: string): unknown {
  const v = payload[key];
  return v instanceof SQL ? render(v).sql : v;
}

/** A fake guarded tx for a direct call of the status compare-and-set. */
function casTx(rows: Array<{ id: string }> = [{ id: RUN }]) {
  const rec = { set: [] as Array<Record<string, unknown>>, where: [] as unknown[], order: [] as Array<SQL | "UPDATE"> };
  const tx = {
    execute: async (statement: SQL) => {
      rec.order.push(statement);
      return { rows: [] };
    },
    update: () => ({
      set: (p: Record<string, unknown>) => {
        rec.order.push("UPDATE");
        rec.set.push(p);
        return {
          where: (c: unknown) => {
            rec.where.push(c);
            return { returning: async () => rows };
          },
        };
      },
    }),
  } as unknown as OrgWriteTx;
  return { tx, rec };
}

beforeEach(() => {
  shared.returningRows = [];
  shared.setPayloads.length = 0;
  shared.whereConds.length = 0;
  shared.executed.length = 0;
  shared.executeRows = [];
  shared.updateCalls = 0;
  shared.selectRows = [];
  shared.returningError = null;
});

describe("the lease constants", () => {
  it("the send lease covers the A2A timeout plus five minutes; the claim lease is two minutes", () => {
    expect(PAUSE_SEND_LEASE_SECONDS).toBe(WAYFLOW_A2A_TIMEOUT_MS / 1000 + 300);
    expect(PAUSE_CLAIM_LEASE_SECONDS).toBe(120);
  });
});

describe("rule 1: every status change clears the claim", () => {
  it("an ordinary edge NULLs token, phase and expiry and leaves the generation alone", async () => {
    const { tx, rec } = casTx();
    await updateAgentRunStatusConditional(RUN, "pending_input", "queued", undefined, ORG, tx);
    expect(rec.set[0]).toMatchObject({ pauseClaimToken: null, pauseClaimPhase: null, pauseClaimExpiresAt: null });
    expect(rec.set[0]).not.toHaveProperty("pauseGeneration");
  });

  it("the derivation-outbox delegate (→ completed) clears the claim in its own write", async () => {
    await transitionRunStatus(
      RUN,
      "running",
      "completed",
      {
        derivationOutbox: {
          orgId: ORG,
          templateId: "tmpl-1",
          packageVersion: null,
          createdBy: "user-1",
          content: "final output",
          contentIsJson: false,
          contentHash: "abc123",
        },
      },
      SESSION,
    );
    expect(shared.setPayloads[0]).toMatchObject({
      status: "completed",
      pauseClaimToken: null,
      pauseClaimPhase: null,
      pauseClaimExpiresAt: null,
    });
  });
});

describe("rule 2: every entry into pending_approval raises the generation", () => {
  it("raises pause_generation by 1 and clears the claim", async () => {
    const { tx, rec } = casTx();
    await updateAgentRunStatusConditional(RUN, "running", "pending_approval", undefined, ORG, tx);
    expect(setValue(rec.set[0]!, "pauseGeneration")).toBe(`${RUNS}."pause_generation" + 1`);
    expect(rec.set[0]).toMatchObject({ pauseClaimToken: null, pauseClaimPhase: null, pauseClaimExpiresAt: null });
    expect(rec.set[0]).not.toHaveProperty("a2aTaskId");
  });

  it("writes the pause's task id when the caller names it", async () => {
    const { tx, rec } = casTx();
    await updateAgentRunStatusConditional(RUN, "running", "pending_approval", undefined, ORG, tx, {
      pauseTaskId: "task-7",
    });
    expect(rec.set[0]).toHaveProperty("a2aTaskId", "task-7");
  });

  it("refuses a task id on another edge, and an empty one", async () => {
    const { tx } = casTx();
    await expect(
      updateAgentRunStatusConditional(RUN, "running", "completed", undefined, ORG, tx, { pauseTaskId: "t" }),
    ).rejects.toThrow(/pauseTaskId supplied for running→completed/);
    await expect(
      updateAgentRunStatusConditional(RUN, "running", "pending_approval", undefined, ORG, tx, { pauseTaskId: "" }),
    ).rejects.toThrow(/empty pauseTaskId/);
  });
});

describe("rule 3: the fence", () => {
  it("lands only under the live claimed lease of the token at the generation", async () => {
    const { tx, rec } = casTx();
    await updateAgentRunStatusConditional(RUN, "pending_approval", "running", undefined, ORG, tx, {
      pauseFence: { token: "tok-1", generation: 4 },
    });
    const where = render(rec.where[0]);
    expect(where.sql).toContain(`${RUNS}."pause_claim_token" = $`);
    expect(where.sql).toContain(`${RUNS}."pause_claim_phase" = 'claimed'`);
    expect(where.sql).toContain(`${RUNS}."pause_generation" = $`);
    expect(where.sql).toContain(`${RUNS}."pause_claim_expires_at" > now()`);
    expect(where.params).toEqual(expect.arrayContaining(["tok-1", 4]));
  });

  it("sets the phase sending, raises the generation, sets the send lease and keeps the token", async () => {
    const { tx, rec } = casTx();
    await updateAgentRunStatusConditional(RUN, "pending_approval", "running", undefined, ORG, tx, {
      pauseFence: { token: "tok-1", generation: 4 },
    });
    const set = rec.set[0]!;
    expect(set).toHaveProperty("status", "running");
    expect(set).toHaveProperty("pauseClaimPhase", "sending");
    expect(set).not.toHaveProperty("pauseClaimToken");
    expect(setValue(set, "pauseGeneration")).toBe(`${RUNS}."pause_generation" + 1`);
    expect(setValue(set, "pauseClaimExpiresAt")).toBe(`now() + make_interval(secs => ${PAUSE_SEND_LEASE_SECONDS})`);
  });

  // red-first-expect: locks the run row
  it("locks the run row before saving or restoring working time (#7240)", async () => {
    for (const [from, to] of [["running", "pending_approval"], ["pending_approval", "running"]] as const) {
      const { tx, rec } = casTx();
      const pause = to === "running" ? { pauseFence: { token: "tok-1", generation: 4 } } : undefined;
      await updateAgentRunStatusConditional(RUN, from, to, undefined, ORG, tx, pause);
      expect(rec.order, "locks the run row").toEqual([expect.any(SQL), "UPDATE"]);
      const lock = render(rec.order[0]);
      expect(lock.sql.replace(/\s+/g, " ")).toBe(`SELECT id FROM ${RUNS} WHERE id = $1 AND org_id = $2 FOR NO KEY UPDATE`);
      expect(lock.params).toEqual([RUN, ORG]);
    }
    const { tx, rec } = casTx();
    await updateAgentRunStatusConditional(RUN, "running", "failed", undefined, ORG, tx);
    expect(rec.order).toEqual(["UPDATE"]);
  });

  // red-first-expect: executionSecondsLeft
  it("sets the deadline from the seconds saved at the wait of this attempt, and clears them (#7240)", async () => {
    const { tx, rec } = casTx();
    await updateAgentRunStatusConditional(RUN, "pending_approval", "running", undefined, ORG, tx, {
      pauseFence: { token: "tok-1", generation: 4 },
    });
    const set = rec.set[0]!;
    expect(set).toHaveProperty("executionSecondsLeft", null);
    expect(String(setValue(set, "executionDeadlineAt")).replace(/\s+/g, " ")).toBe(
      `CASE WHEN ${RUNS}."human_wait_attempt_id" = ${RUNS}."execution_attempt_id" ` +
        `AND ${RUNS}."execution_seconds_left" > 0 ` +
        `THEN clock_timestamp() + make_interval(secs => ${RUNS}."execution_seconds_left") END`,
    );
  });

  it("without a fence the edge is refused before any write", async () => {
    const { tx, rec } = casTx();
    await expect(updateAgentRunStatusConditional(RUN, "pending_approval", "running", undefined, ORG, tx)).rejects.toThrow(
      /pending_approval→running requires pauseFence/,
    );
    expect(rec.set).toEqual([]);
  });

  it("refuses a fence on another edge and a malformed fence, before any write", async () => {
    const { tx, rec } = casTx();
    await expect(
      updateAgentRunStatusConditional(RUN, "pending_approval", "queued", undefined, ORG, tx, {
        pauseFence: { token: "tok-1", generation: 1 },
      }),
    ).rejects.toThrow(/pauseFence supplied for pending_approval→queued/);
    await expect(
      updateAgentRunStatusConditional(RUN, "pending_approval", "running", undefined, ORG, tx, {
        pauseFence: { token: "", generation: 1 },
      }),
    ).rejects.toThrow(/malformed pauseFence/);
    await expect(
      updateAgentRunStatusConditional(RUN, "pending_approval", "running", undefined, ORG, tx, {
        pauseFence: { token: "tok-1", generation: -1 },
      }),
    ).rejects.toThrow(/malformed pauseFence/);
    expect(rec.set).toHaveLength(0);
  });
});

describe("rule 4: no stop under a live send", () => {
  it("every → stopped compare-and-set refuses a live sending lease (NULL-safe)", async () => {
    const { tx, rec } = casTx();
    await updateAgentRunStatusConditional(RUN, "pending_approval", "stopped", undefined, ORG, tx);
    expect(render(rec.where[0]).sql).toContain(
      `(${RUNS}."pause_claim_phase" IS DISTINCT FROM 'sending' OR ${RUNS}."pause_claim_expires_at" <= now())`,
    );
  });

  it("a lost stop under a live send throws pause_resume_in_flight", async () => {
    shared.returningRows = [[]];
    shared.executeRows = [{ live: true }];
    await expect(transitionRunStatus(RUN, "pending_approval", "stopped", undefined, SESSION)).rejects.toMatchObject({
      name: "RunTransitionError",
      code: "pause_resume_in_flight",
    });
    const probe = render(shared.executed.at(-1)).sql;
    expect(probe).toContain(`"pause_claim_phase" = 'sending'`);
    expect(probe).toContain(`"pause_claim_expires_at" > now()`);
  });

  it("a lost stop without a live send stays stale_from_status", async () => {
    shared.returningRows = [[]];
    shared.executeRows = [{ live: false }];
    await expect(transitionRunStatus(RUN, "pending_approval", "stopped", undefined, SESSION)).rejects.toMatchObject({
      code: "stale_from_status",
    });
  });

  it("a lost compare-and-set of another edge is stale_from_status without the probe", async () => {
    shared.returningRows = [[]];
    shared.executeRows = [{ live: true }];
    const before = shared.executed.length;
    await expect(transitionRunStatus(RUN, "running", "completed", undefined, SESSION)).rejects.toMatchObject({
      code: "stale_from_status",
    });
    const probes = shared.executed.slice(before).filter((q) => q instanceof SQL && render(q).sql.includes(" AS live "));
    expect(probes).toHaveLength(0);
  });
});

describe("rule 4 and the sender's own stop (cinatra#5983)", () => {
  const sendFence = { token: "tok-1" };

  it("a stop that carries the live sender's token is bound to that token, not refused by its lease", async () => {
    const { tx, rec } = casTx();
    await updateAgentRunStatusConditional(RUN, "running", "stopped", undefined, ORG, tx, { sendFence });
    const where = render(rec.where[0]);
    expect(where.sql).not.toContain(`"pause_claim_phase" IS DISTINCT FROM 'sending'`);
    expect(where.sql).toContain(`${RUNS}."pause_claim_token" = `);
    expect(where.params).toEqual(expect.arrayContaining(["tok-1", "sending"]));
  });

  it("such a stop whose token is gone is a stale read, also while a newer send is live", async () => {
    shared.returningRows = [[]];
    shared.executeRows = [{ live: true }];
    await expect(transitionRunStatus(RUN, "running", "stopped", { sendFence }, SESSION)).rejects.toMatchObject({
      code: "stale_from_status",
    });
  });
});

describe("rule 5: the change-request end mark", () => {
  it("→ stopped with pauseEndMark lands only at that generation's end mark", async () => {
    const { tx, rec } = casTx();
    await updateAgentRunStatusConditional(RUN, "pending_approval", "stopped", undefined, ORG, tx, {
      pauseEndMark: { generation: 6 },
    });
    const where = render(rec.where[0]);
    expect(where.sql).toContain(`${RUNS}."pause_claim_phase" = 'changes_requested'`);
    expect(where.params).toContain(6);
  });

  it("refuses an end mark on another edge", async () => {
    const { tx } = casTx();
    await expect(
      updateAgentRunStatusConditional(RUN, "pending_approval", "running", undefined, ORG, tx, {
        pauseEndMark: { generation: 6 },
      }),
    ).rejects.toThrow(/pauseEndMark supplied for pending_approval→running/);
  });

  it("refuses a malformed end mark before any write", async () => {
    for (const generation of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, undefined]) {
      const { tx, rec } = casTx();
      await expect(
        updateAgentRunStatusConditional(RUN, "pending_approval", "stopped", undefined, ORG, tx, {
          pauseEndMark: { generation } as { generation: number },
        }),
      ).rejects.toThrow(/malformed pauseEndMark/);
      expect(rec.set).toHaveLength(0);
    }
  });
});

describe("transitionRunStatus: the control fields", () => {
  it("passes the fence to the compare-and-set and writes no control key as a column", async () => {
    await transitionRunStatus(
      RUN,
      "pending_approval",
      "running",
      { pauseFence: { token: "tok-1", generation: 2 } },
      SESSION,
    );
    expect(shared.setPayloads).toHaveLength(1);
    expect(shared.setPayloads[0]).toHaveProperty("pauseClaimPhase", "sending");
    for (const p of shared.setPayloads) {
      expect(p).not.toHaveProperty("pauseFence");
      expect(p).not.toHaveProperty("pauseEndMark");
      expect(p).not.toHaveProperty("pauseTaskId");
    }
  });

  it("refuses a pause field together with the derivation outbox", async () => {
    await expect(
      transitionRunStatus(
        RUN,
        "running",
        "completed",
        {
          pauseTaskId: "task-1",
          derivationOutbox: {
            orgId: ORG,
            templateId: "tmpl-1",
            packageVersion: null,
            createdBy: "user-1",
            content: "x",
            contentIsJson: false,
            contentHash: "h",
          },
        },
        SESSION,
      ),
    ).rejects.toThrow(/pause claim fields supplied with derivationOutbox/);
    expect(shared.updateCalls).toBe(0);
  });
});

describe("the setup resume (a direct status writer)", () => {
  function setupDb(answers: KernelQueryAnswers) {
    const rec = { set: [] as Array<Record<string, unknown>>, where: [] as unknown[] };
    const update = () => ({
      set: (p: Record<string, unknown>) => {
        rec.set.push(p);
        return {
          where: (c: unknown) => {
            rec.where.push(c);
            return { returning: async () => [{ id: RUN }] };
          },
        };
      },
    });
    // The locked read of the run, and the read of its publish decisions, of which it has none (cinatra#6469).
    const select = () => ({ from: () => ({ where: () => ({
      for: async () => [{ id: RUN, status: "pending_approval", a2aTaskId: null, pauseGeneration: 1 }],
      orderBy: () => ({ limit: async () => [] }),
    }) }) });
    const tx = wrapTxWithOrgWriteKernel({ select, update, execute: async () => ({ rows: [] }) }, answers);
    const db = { transaction: async <R,>(fn: (t: typeof tx) => Promise<R>) => fn(tx) } as unknown as OrgWriteDb<OrgWriteTx>;
    return { db, rec };
  }

  it("clears the claim and lands only on a free pause", async () => {
    const { db, rec } = setupDb({ organization: { archivedAt: null, archiveEpoch: 0 } });
    await resumeRunFromSetupApproval(RUN, null, SESSION, { db, readAt: { pauseGeneration: 1 } });
    expect(rec.set[0]).toMatchObject({
      status: "queued",
      pauseClaimToken: null,
      pauseClaimPhase: null,
      pauseClaimExpiresAt: null,
    });
    expect(render(rec.where[0]).sql).toContain(
      `(${RUNS}."pause_claim_token" IS NULL OR (${RUNS}."pause_claim_phase" IN ('claimed', 'sending') AND ${RUNS}."pause_claim_expires_at" <= now()))`,
    );
  });
});

describe("the claim module's guards", () => {
  const REF = { runId: RUN, orgId: ORG, generation: 2 };
  const OWN = { runId: RUN, orgId: ORG, token: "tok" };

  it("claimPause and fencePauseInPlace refuse a malformed generation before any write", async () => {
    for (const generation of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
      await expect(claimPause({ ...REF, generation }, SESSION)).rejects.toThrow(/malformed generation/);
      await expect(fencePauseInPlace({ ...REF, generation, token: "tok" }, SESSION)).rejects.toThrow(/malformed generation/);
    }
    expect(shared.updateCalls).toBe(0);
  });

  it("all four refuse an empty token before any write", async () => {
    await expect(claimPause(REF, SESSION, { token: "" })).rejects.toThrow(/empty claim token/);
    await expect(fencePauseInPlace({ ...REF, token: "" }, SESSION)).rejects.toThrow(/empty claim token/);
    await expect(releasePauseClaim({ ...OWN, token: "" }, SESSION)).rejects.toThrow(/empty claim token/);
    await expect(settlePauseSend({ ...OWN, token: "" }, SESSION)).rejects.toThrow(/empty claim token/);
    expect(shared.updateCalls).toBe(0);
  });

  it("claimPause throws on a row count over one, and on a returned row without an expiry", async () => {
    const at = new Date();
    shared.returningRows = [[{ expiresAt: at }, { expiresAt: at }] as unknown as { id: string }[]];
    await expect(claimPause(REF, SESSION)).rejects.toThrow(/unexpected result/);
    shared.returningRows = [[{ expiresAt: null }] as unknown as { id: string }[]];
    await expect(claimPause(REF, SESSION)).rejects.toThrow(/unexpected result/);
  });

  it("a refusal reads the generation as a number, and names one it cannot read as null", async () => {
    shared.returningRows = [[]];
    shared.selectRows = [{ status: "pending_approval", generation: "9007199254740993", phase: null }];
    expect(await claimPause(REF, SESSION)).toEqual({
      kind: "refused",
      reason: "moved-on",
      status: "pending_approval",
      generation: null,
    });
    shared.returningRows = [[]];
    shared.selectRows = [{ status: "pending_approval", generation: "2", phase: "claimed" }];
    expect(await claimPause(REF, SESSION)).toEqual({
      kind: "refused",
      reason: "held",
      status: "pending_approval",
      generation: 2,
    });
  });

  // cinatra#4758: a claim taken for a named gate task lands only while the run waits at that task, in the same statement
  // that checks the generation, and a refusal at another task is "moved-on".
  it("a claim bound to a gate task lands only at that task, and a refusal at another task is moved-on", async () => {
    shared.returningRows = [[{ expiresAt: new Date() }] as unknown as { id: string }[]];
    await claimPause({ ...REF, taskId: "task-1" }, SESSION);
    const where = render(shared.whereConds[0]);
    expect(where.sql).toContain(`${RUNS}."a2a_task_id" = $`);
    expect(where.params).toContain("task-1");
    shared.returningRows = [[]];
    shared.selectRows = [{ status: "pending_approval", generation: 2, phase: null, task: "task-7" }];
    expect(await claimPause({ ...REF, taskId: "task-1" }, SESSION)).toEqual({
      kind: "refused",
      reason: "moved-on",
      status: "pending_approval",
      generation: 2,
    });
    await expect(claimPause({ ...REF, taskId: "" }, SESSION)).rejects.toThrow(/empty pause task id/);
  });

  it("all four throw a database error", async () => {
    shared.returningError = new Error("the database went away");
    await expect(claimPause(REF, SESSION)).rejects.toThrow("the database went away");
    await expect(fencePauseInPlace({ ...REF, token: "tok" }, SESSION)).rejects.toThrow("the database went away");
    await expect(releasePauseClaim(OWN, SESSION)).rejects.toThrow("the database went away");
    await expect(settlePauseSend(OWN, SESSION)).rejects.toThrow("the database went away");
  });
});

describe("PauseClaimReleaseError", () => {
  it("names both failures and when the lease frees itself", () => {
    const at = new Date("2026-10-30T01:02:03.000Z");
    const e = new PauseClaimReleaseError({
      stepError: new Error("prompt insert failed"),
      releaseError: new Error("connection reset"),
      expiresAt: at,
    });
    expect(e.name).toBe("PauseClaimReleaseError");
    expect(e.message).toContain("prompt insert failed");
    expect(e.message).toContain("connection reset");
    expect(e.message).toContain("2026-10-30T01:02:03.000Z");
    expect(e.expiresAt).toBe(at);
  });
});

describe("cinatra#5961: the execution leg and the record that it ended", () => {
  it("an edge into running raises the leg in the CAS, clears the end record, and hands the leg back", async () => {
    const { tx, rec } = casTx([{ id: RUN, executionLeg: 4 } as never]);
    const legs: number[] = [];
    await updateAgentRunStatusConditional(
      RUN, "queued", "running", { attemptId: "att-1" }, ORG, tx,
      undefined, undefined, undefined, undefined, undefined, (leg) => legs.push(leg),
    );
    expect(rec.set[0]!.executionLegEndedAt).toBe(null);
    expect(setValue(rec.set[0]!, "executionLeg")).toBe(`COALESCE(${RUNS}."execution_leg", 0) + 1`);
    expect(legs).toEqual([4]);
  });

  // red-first-pin: an edge that does not enter running leaves the leg and the end record alone
  it("an edge that does not enter running leaves the leg and the end record alone", async () => {
    const { tx, rec } = casTx();
    const legs: number[] = [];
    await updateAgentRunStatusConditional(
      RUN, "running", "completed", undefined, ORG, tx,
      undefined, undefined, undefined, undefined, undefined, (leg) => legs.push(leg),
    );
    expect(rec.set[0]).not.toHaveProperty("executionLeg");
    expect(rec.set[0]).not.toHaveProperty("executionLegEndedAt");
    expect(legs).toEqual([]);
  });

  it("transitionRunStatus hands the started leg to its caller and never writes the callback as a column", async () => {
    shared.returningRows = [[{ id: RUN, executionLeg: 2 } as never]];
    let leg: number | undefined;
    await transitionRunStatus(RUN, "queued", "running", {
      dispatch: { attemptId: "att-2" },
      onLegStarted: (n) => { leg = n; },
    } as never, SESSION as never);
    expect(leg).toBe(2);
    for (const payload of shared.setPayloads) expect(payload).not.toHaveProperty("onLegStarted");
  });

  it("the end record lands only on the leg it names, and a write that fails answers false", async () => {
    const { recordExecutionLegEnded } = await import("../run-transition");
    expect(await recordExecutionLegEnded({ runId: RUN, orgId: ORG, leg: 3, attemptGeneration: 5 }, SESSION as never)).toBe(true);
    const set = shared.setPayloads.at(-1)!;
    // The statement's own clock, not the start of the guarded transaction.
    expect(setValue(set, "executionLegEndedAt")).toBe("clock_timestamp()");
    const where = render(shared.whereConds.at(-1));
    expect(where.sql).toContain(`${RUNS}."execution_leg" = $`);
    expect(where.params).toContain(3);
    // A retry sets the run back without a new leg.
    expect(where.sql).toContain(`${RUNS}."reset_generation" = $`);
    expect(where.params).toContain(5);
    // No row at that leg (a newer leg started): nothing is recorded.
    shared.returningRows = [[]];
    expect(await recordExecutionLegEnded({ runId: RUN, orgId: ORG, leg: 3, attemptGeneration: 5 }, SESSION as never)).toBe(false);
    // No authority: refused before any write, answered, never thrown.
    expect(await recordExecutionLegEnded({ runId: RUN, orgId: ORG, leg: 3, attemptGeneration: 5 }, undefined)).toBe(false);
  });
});

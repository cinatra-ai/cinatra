// cinatra#6437 (maintainer decision of 2026-12-20): the wait of a run for a person to choose its skills at its start has
// no time limit. Before, the run-start recommendation park got the 24-hour default TTL and the sweeper ended it as
// `policy_unresolved` once that passed, so the person could no longer choose. Now the park is written with no expiry
// (`infinity`, the column being NOT NULL), the sweeper's TTL step never ends it, and it ends only once its run has ended
// (completed, failed, stopped) or is gone, when nobody can choose for it any more.
//
// The database is a double that records every write and every condition; a read answers no rows. The real Postgres
// proof (a held skill choice older than 24 hours is swept, stays open and is then answered; a stopped run's park ends at
// the next pass) is in recommendation-hold.integration.test.ts.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";

const seen = vi.hoisted(() => ({ values: [] as Array<Record<string, unknown>>, wheres: [] as unknown[] }));

vi.mock("../db", () => {
  // Every step returns the chain; awaiting it answers no rows (an insert answers its new row's id).
  const chain = (rows: unknown[]): Record<string, unknown> => {
    const c: Record<string, unknown> = {};
    for (const step of ["from", "orderBy", "limit", "for", "innerJoin", "leftJoin", "set", "onConflictDoNothing", "as"]) {
      c[step] = () => c;
    }
    c.where = (condition: unknown) => {
      seen.wheres.push(condition);
      return c;
    };
    c.values = (v: Record<string, unknown>) => {
      seen.values.push(v);
      return c;
    };
    c.returning = async () => rows;
    c.then = (resolve: (r: unknown[]) => unknown, reject?: (e: unknown) => unknown) => Promise.resolve(rows).then(resolve, reject);
    return c;
  };
  return {
    db: {
      insert: () => chain([{ id: "park-1" }]),
      select: () => chain([]),
      update: () => chain([]),
      transaction: async (fn: (tx: unknown) => unknown) => fn({ insert: () => chain([{ id: "park-1" }]), select: () => chain([]), update: () => chain([]) }),
    },
  };
});

import { maybeParkCheckpoint, sweepParks } from "../lifecycle-continuation-park-store";

const dialect = new PgDialect();
const query = (value: unknown): { sql: string; params: unknown[] } | null => {
  try {
    const q = dialect.sqlToQuery(value as SQL);
    return { sql: q.sql.replace(/\s+/g, " "), params: q.params };
  } catch {
    return null;
  }
};

const recommendationPark = {
  kind: "park",
  checkpoint: "recommendation",
  protectedEffect: "none",
  reevaluationIntent: false,
} as unknown as Parameters<typeof maybeParkCheckpoint>[0];

beforeEach(() => {
  seen.values.length = 0;
  seen.wheres.length = 0;
});

describe("cinatra#6437 — a run waiting at its start for a person's skill choice has no time limit", () => {
  it("a recommendation park is written with no expiry", async () => {
    expect(await maybeParkCheckpoint(recommendationPark, { runId: "run-1", eventId: "recommendation:run-start:run-1" })).toMatchObject({
      parked: true,
    });
    expect(query(seen.values[0]!.ttlExpiresAt)?.sql).toBe("'infinity'::timestamptz");
  });

  it("the sweeper's TTL step never ends a recommendation park, whatever time its TTL names", async () => {
    await sweepParks({ limit: 10 });
    const due = seen.wheres.map(query).filter((q): q is { sql: string; params: unknown[] } => q !== null && q.sql.includes("ttl_expires_at"));
    expect(due).toHaveLength(1);
    // The TTL comparison sits beside `checkpoint <> 'review'` and `checkpoint <> 'recommendation'`, never alone.
    const ttlArm = due[0]!.sql.match(/"ttl_expires_at" <= now\(\) and [^()]*"checkpoint" <> \$(\d+) and [^()]*"checkpoint" <> \$(\d+)\)/);
    expect(ttlArm).not.toBeNull();
    const excluded = [due[0]!.params[Number(ttlArm![1]) - 1], due[0]!.params[Number(ttlArm![2]) - 1]];
    expect(excluded.sort()).toEqual(["recommendation", "review"]);
  });

  it("a recommendation park ends at the next sweep only when its run has ended or is gone", async () => {
    await sweepParks({ limit: 10 });
    // The run the park still waits for: the run row with the park's run id whose status is not an ended one. The
    // sweep ends the park only where no such row exists.
    const live = seen.wheres
      .map(query)
      .find((q) => q !== null && /"agent_runs"\."id" = "[a-z_]+"\."lifecycle_continuation_park"\."run_id"/.test(q.sql));
    expect(live).toBeDefined();
    expect(live!.sql).toMatch(/"agent_runs"\."status" not in \(\$\d+, \$\d+, \$\d+\)/);
    expect([...live!.params].sort()).toEqual(["completed", "failed", "stopped"]);
    // That arm of the due list names the recommendation checkpoint and asks that no such run row exists.
    const due = seen.wheres.map(query).find((q) => q !== null && q.sql.includes("ttl_expires_at"));
    const arm = due!.sql.match(/"checkpoint" = \$(\d+) and not exists/);
    expect(arm).not.toBeNull();
    expect(due!.params[Number(arm![1]) - 1]).toBe("recommendation");
  });
});

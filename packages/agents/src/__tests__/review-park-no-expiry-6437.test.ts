// cinatra#6437 (maintainer decision of 2026-12-19): a park that waits for a person's review decision has no expiry.
// Before, a checkpointed automatic review's park got the 24-hour default TTL, and the sweeper ended every due park as
// `policy_unresolved`, after which a person's approval could no longer release the protected effect. Now a review park is
// written with no expiry (`infinity`, the column being NOT NULL) and the sweeper's TTL step never ends a review park,
// whatever time an older row's TTL named. A verification park keeps its TTL; the run-start recommendation park has no
// expiry either (cinatra#6437, maintainer decision of 2026-12-20; recommendation-hold-no-expiry-6437.test.ts).
//
// The database is a double that records every write and every condition; a read answers no rows. The real Postgres
// proof (a review left unanswered past 24 hours, swept, then approved: the effect is released) is in
// lifecycle-review-orchestration.integration.test.ts.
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
const rendered = (value: unknown): string | null => {
  try {
    return dialect.sqlToQuery(value as SQL).sql.replace(/\s+/g, " ");
  } catch {
    return null;
  }
};

function park(checkpoint: "review" | "recommendation" | "verification") {
  return { kind: "park", checkpoint, protectedEffect: "external_publish", reevaluationIntent: false } as unknown as Parameters<
    typeof maybeParkCheckpoint
  >[0];
}

beforeEach(() => {
  seen.values.length = 0;
  seen.wheres.length = 0;
});

describe("cinatra#6437 — a park that waits for a person's review decision has no expiry", () => {
  it("a review park is written with no expiry", async () => {
    expect(await maybeParkCheckpoint(park("review"), { runId: "run-1", eventId: "ev-1", policyDecisionId: "gate-1" })).toMatchObject({
      parked: true,
    });
    expect(rendered(seen.values[0]!.ttlExpiresAt)).toBe("'infinity'::timestamptz");
  });

  it("a verification park keeps its 24-hour default, a recommendation park has none, and an explicit TTL is stored as given", async () => {
    await maybeParkCheckpoint(park("verification"), { runId: "run-1", eventId: "ev-1" });
    const verification = dialect.sqlToQuery(seen.values[0]!.ttlExpiresAt as SQL);
    expect(verification.sql).toContain("milliseconds");
    expect(verification.params).toEqual([24 * 60 * 60 * 1000]);
    // cinatra#6437 (maintainer decision of 2026-12-20): the run-start skill choice waits for a person too.
    await maybeParkCheckpoint(park("recommendation"), { runId: "run-1", eventId: "ev-3" });
    expect(rendered(seen.values[1]!.ttlExpiresAt)).toBe("'infinity'::timestamptz");
    await maybeParkCheckpoint(park("review"), { runId: "run-1", eventId: "ev-2", ttlMs: 5 });
    expect(dialect.sqlToQuery(seen.values[2]!.ttlExpiresAt as SQL).params).toEqual([5]);
  });

  it("the sweeper's TTL step never ends a review park, whatever time its TTL names", async () => {
    await sweepParks({ limit: 10 });
    const due = seen.wheres.map(rendered).filter((text): text is string => text !== null && text.includes("ttl_expires_at"));
    expect(due).toHaveLength(1);
    expect(due[0]).toMatch(/"checkpoint" <> \$\d/);
    const params = dialect.sqlToQuery(seen.wheres.find((w) => rendered(w)?.includes("ttl_expires_at")) as SQL).params;
    expect(params).toContain("review");
  });
});

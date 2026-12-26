/**
 * cinatra#1938 — kernel core: capability table totality + archived denials,
 * global lock order, the shared live-attempt predicate (incl. the
 * reset-to-input refusal design review forced), and runtime permit
 * unforgeability (the WeakSet claim, not the type brand).
 */
import { describe, it, expect } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import {
  ORG_WRITE_CAPABILITIES,
  ORG_LIFECYCLE_STATES,
  ORG_WRITE_CAPABILITY_TABLE,
  lifecycleStateOf,
  ruleFor,
  orgLockQueries,
  orgLockStatements,
  ORG_WRITE_LOCK_NAMESPACE,
  ORG_ARCHIVE_EPOCH_LOCK_NAMESPACE,
  isLiveAttempt,
  liveAttemptSqlCondition,
  snapshotLeasesQuery,
  assertPermitUsable,
  guardOrgMutation,
  guardOrgLifecycleMutation,
  OrgWriteRefusedError,
  OrgWritePermitError,
  type OrgWritePermit,
  type OrgWriteAuthority,
  type OrgWriteCapability,
  type OrgWriteDb,
  type OrgWriteTx,
  type LiveAttemptRow,
} from "../src/index";
import { mintPermit, revokePermit } from "../src/permit";

const NOW = { nowMs: Date.parse("2026-07-22T12:00:00Z") };
const FUTURE = new Date(NOW.nowMs + 60_000).toISOString();
const PAST = new Date(NOW.nowMs - 60_000).toISOString();

function liveRow(overrides: Partial<LiveAttemptRow> = {}): LiveAttemptRow {
  return {
    status: "running",
    executionAttemptId: "attempt-1",
    executionDeadlineAt: FUTURE,
    humanWaitAttemptId: null,
    ...overrides,
  };
}

describe("capability table (#1938)", () => {
  it("is total over every state × capability", () => {
    for (const state of ORG_LIFECYCLE_STATES) {
      for (const capability of ORG_WRITE_CAPABILITIES) {
        expect(["allow", "deny", "lease-gated"]).toContain(
          ORG_WRITE_CAPABILITY_TABLE[state][capability],
        );
      }
    }
  });

  it("archived denies everything except lease-gated completion and lifecycle exits", () => {
    expect(ruleFor("archived", "content.write")).toBe("deny");
    expect(ruleFor("archived", "run.execute")).toBe("deny");
    expect(ruleFor("archived", "membership.write")).toBe("deny");
    expect(ruleFor("archived", "org.settings")).toBe("deny");
    expect(ruleFor("archived", "run.complete")).toBe("lease-gated");
    expect(ruleFor("archived", "org.lifecycle")).toBe("allow");
    expect(ruleFor("archived", "org.delete")).toBe("allow");
  });

  it("active allows every capability except org.delete and run.lease-expire (both archived-only, #1939/#1940)", () => {
    const activeDenies = new Set<string>(["org.delete", "run.lease-expire"]);
    for (const capability of ORG_WRITE_CAPABILITIES) {
      expect(ruleFor("active", capability)).toBe(
        activeDenies.has(capability) ? "deny" : "allow",
      );
    }
  });

  it("org.delete is archived-only and distinct from org.lifecycle (#1939 wave 3)", () => {
    // The whole reason org.delete is a SEPARATE capability: org.lifecycle is
    // active-allow (it authorizes archiving an active org), so one capability
    // could never express "archive active: yes, delete active: no".
    expect(ruleFor("active", "org.delete")).toBe("deny");
    expect(ruleFor("archived", "org.delete")).toBe("allow");
    expect(ruleFor("active", "org.lifecycle")).toBe("allow");
    expect(ruleFor("active", "org.delete")).not.toBe(
      ruleFor("active", "org.lifecycle"),
    );
  });

  it("run.lease-expire is a system-only, fence-only settle capability: active deny / archived allow (#1940)", () => {
    // Leases exist ONLY for archived orgs (minted by the archive snapshot,
    // killed on the unarchive epoch bump), so an active-org lease-expiry write
    // is a bug/forgery ⇒ deny (fail-closed). Archived ⇒ allow — NOT lease-gated:
    // the settled lease is EXPIRED, so the lease-gated machinery cannot admit
    // it; the finalizer re-verifies the expired row FOR UPDATE in-fence.
    expect(ruleFor("active", "run.lease-expire")).toBe("deny");
    expect(ruleFor("archived", "run.lease-expire")).toBe("allow");
    // Distinct from run.complete's archived cell (lease-gated) BY DESIGN — the
    // whole reason a new capability exists rather than reusing run.complete.
    expect(ruleFor("archived", "run.complete")).toBe("lease-gated");
    expect(ruleFor("archived", "run.lease-expire")).not.toBe(
      ruleFor("archived", "run.complete"),
    );
  });

  it("derives state from the archive marker", () => {
    expect(lifecycleStateOf({ archivedAt: null })).toBe("active");
    expect(lifecycleStateOf({ archivedAt: new Date() })).toBe("archived");
  });
});

describe("org locks (#1938)", () => {
  it("epoch lock always precedes the write lock (global order)", () => {
    const queries = orgLockQueries({ orgId: "org-1", epoch: true });
    expect(queries).toHaveLength(2);
    expect(queries[0].values[0]).toBe(ORG_ARCHIVE_EPOCH_LOCK_NAMESPACE);
    expect(queries[1].values[0]).toBe(ORG_WRITE_LOCK_NAMESPACE);
    expect(orgLockStatements({ orgId: "org-1", epoch: true })).toHaveLength(2);
  });

  it("write-only requests never touch the epoch namespace", () => {
    const queries = orgLockQueries({ orgId: "org-1", epoch: false });
    expect(queries).toHaveLength(1);
    expect(queries[0].values[0]).toBe(ORG_WRITE_LOCK_NAMESPACE);
  });

  it("uses the two-argument lock space (disjoint from single-key bigint locks)", () => {
    for (const q of orgLockQueries({ orgId: "org-1", epoch: true })) {
      expect(q.text).toContain("pg_advisory_xact_lock(hashtext($1), hashtext($2))");
    }
  });

  it("namespaces are novel (never reused from existing lock sites)", () => {
    expect(ORG_WRITE_LOCK_NAMESPACE).toBe("cinatra-org-write");
    expect(ORG_ARCHIVE_EPOCH_LOCK_NAMESPACE).toBe("cinatra-org-archive-epoch");
    for (const taken of ["cinatra", "cinatra-migrations", "cinatra-team-members"]) {
      expect(ORG_WRITE_LOCK_NAMESPACE).not.toBe(taken);
      expect(ORG_ARCHIVE_EPOCH_LOCK_NAMESPACE).not.toBe(taken);
    }
  });
});

describe("live-attempt predicate (#1938, shared by leases AND authority)", () => {
  it("running and waiting_trigger with a live deadline are live (mid-attempt beyond doubt)", () => {
    for (const status of ["running", "waiting_trigger"]) {
      expect(isLiveAttempt(liveRow({ status }), NOW)).toBe(true);
    }
  });

  it("never-dispatched runs are not live regardless of status", () => {
    expect(
      isLiveAttempt(liveRow({ executionAttemptId: null }), NOW),
    ).toBe(false);
  });

  it("an expired execution deadline kills liveness", () => {
    expect(isLiveAttempt(liveRow({ executionDeadlineAt: PAST }), NOW)).toBe(false);
  });

  // red-first-expect: a waiting run gets a lease
  it("leaves human waits out of the archive snapshot", () => {
    const { text } = snapshotLeasesQuery({ schema: "app", orgId: "org", archiveEpoch: 1 });
    expect(text, "a waiting run gets a lease").toContain(`${liveAttemptSqlCondition("r")} AND r.status <> 'pending_approval'`);
  });

  it("pending_approval is live ONLY under a matching mid-attempt marker (the one ambiguous state)", () => {
    expect(
      isLiveAttempt(
        liveRow({ status: "pending_approval", humanWaitAttemptId: "attempt-1" }),
        NOW,
      ),
    ).toBe(true);
    // Setup interrupt (queued→pending_approval): marker cleared — parked.
    expect(
      isLiveAttempt(
        liveRow({ status: "pending_approval", humanWaitAttemptId: null }),
        NOW,
      ),
    ).toBe(false);
    // A marker from a PREVIOUS attempt does not carry into a new one.
    expect(
      isLiveAttempt(
        liveRow({ status: "pending_approval", humanWaitAttemptId: "attempt-0" }),
        NOW,
      ),
    ).toBe(false);
  });

  it("parked, pre-dispatch, and terminal states are never live — including queued and ALL pending_input", () => {
    for (const status of [
      "queued",
      "pending_input",
      "completed",
      "failed",
      "stopped",
      "armed",
      "pending_trigger",
    ]) {
      expect(isLiveAttempt(liveRow({ status }), NOW)).toBe(false);
    }
    // Even a (stale) marker cannot make pending_input live — the state is
    // categorically parked (the #1058 human wait fires pre-dispatch).
    expect(
      isLiveAttempt(
        liveRow({ status: "pending_input", humanWaitAttemptId: "attempt-1" }),
        NOW,
      ),
    ).toBe(false);
  });

  it("the SQL condition mirrors the predicate structure (single source)", () => {
    const cond = liveAttemptSqlCondition("r");
    expect(cond).toContain("r.execution_attempt_id IS NOT NULL");
    expect(cond).toContain("r.execution_deadline_at IS NOT NULL AND r.execution_deadline_at > now()");
    expect(cond).toContain("'running','waiting_trigger'");
    expect(cond).toContain("r.status = 'pending_approval'");
    expect(cond).toContain("r.human_wait_attempt_id = r.execution_attempt_id");
  });
});

// ---------------------------------------------------------------------------
// cinatra#1940 P1 (Decision 5) — the live-attempt predicate stays byte-identical
// while `pending_trigger` GAINS terminal outbound edges (->stopped, ->failed) in
// the agents run-status table. Adding OUTBOUND edges must NOT change which states
// are mid-attempt: a future edit that (accidentally or otherwise) smuggled
// `pending_trigger` into lease eligibility would fail here.
// ---------------------------------------------------------------------------
describe("live-attempt: pending_trigger never live + SQL byte-identical (#1940 P1 Decision 5)", () => {
  it("liveAttemptSqlCondition('r') is EXACTLY the pinned text (no drift)", () => {
    expect(liveAttemptSqlCondition("r")).toBe(
      "(r.execution_attempt_id IS NOT NULL" +
        " AND r.execution_deadline_at IS NOT NULL AND r.execution_deadline_at > now()" +
        " AND (r.status IN ('running','waiting_trigger')" +
        " OR (r.status = 'pending_approval'" +
        " AND r.human_wait_attempt_id IS NOT NULL" +
        " AND r.human_wait_attempt_id = r.execution_attempt_id)))",
    );
    // pending_trigger must not even be MENTIONED by the eligibility SQL.
    expect(liveAttemptSqlCondition("r")).not.toContain("pending_trigger");
  });

  it("isLiveAttempt(pending_trigger) is false for EVERY attempt/deadline/marker combination", () => {
    const attemptIds = [null, "attempt-1"] as const;
    const deadlines = [null, PAST, FUTURE] as const;
    const markers = [null, "attempt-1", "attempt-0"] as const;
    for (const executionAttemptId of attemptIds) {
      for (const executionDeadlineAt of deadlines) {
        for (const humanWaitAttemptId of markers) {
          expect(
            isLiveAttempt(
              {
                status: "pending_trigger",
                executionAttemptId,
                executionDeadlineAt,
                humanWaitAttemptId,
              },
              NOW,
            ),
            `pending_trigger must be parked for attempt=${executionAttemptId} deadline=${String(
              executionDeadlineAt,
            )} marker=${humanWaitAttemptId}`,
          ).toBe(false);
        }
      }
    }
  });
});

describe("permit unforgeability (#1938, runtime WeakSet)", () => {
  const tx = {};
  const fields = {
    txIdentity: tx,
    orgId: "org-1",
    capability: "content.write" as const,
    archiveEpoch: 0,
  };

  it("a minted, live permit asserts cleanly for its exact binding", () => {
    const permit = mintPermit(fields);
    expect(() => assertPermitUsable(permit, fields)).not.toThrow();
  });

  it("a forged cast fails WeakSet membership", () => {
    const forged = {
      txIdentity: tx,
      orgId: "org-1",
      capability: "content.write",
      archiveEpoch: 0,
    } as unknown as OrgWritePermit;
    expect(() => assertPermitUsable(forged, fields)).toThrow(OrgWritePermitError);
    expect(() => assertPermitUsable(forged, fields)).toThrow(/forged/);
  });

  it("a revoked permit (guard callback exited) is unusable", () => {
    const permit = mintPermit(fields);
    revokePermit(permit);
    expect(() => assertPermitUsable(permit, fields)).toThrow(/already exited/);
  });

  it("binding mismatches are each refused: tx, org, capability, epoch", () => {
    const permit = mintPermit(fields);
    expect(() =>
      assertPermitUsable(permit, { ...fields, txIdentity: {} }),
    ).toThrow(/different transaction/);
    expect(() =>
      assertPermitUsable(permit, { ...fields, orgId: "org-2" }),
    ).toThrow(/different organization/);
    expect(() =>
      assertPermitUsable(permit, { ...fields, capability: "org.settings" }),
    ).toThrow(/different capability/);
    expect(() =>
      assertPermitUsable(permit, { ...fields, archiveEpoch: 1 }),
    ).toThrow(/epoch changed/);
  });

  it("permits are frozen values", () => {
    const permit = mintPermit(fields);
    expect(Object.isFrozen(permit)).toBe(true);
  });
});

describe("null execution deadline is fail-closed", () => {
  it("a run with no deadline is never live — a bounded window needs a bound", () => {
    expect(
      isLiveAttempt(liveRow({ executionDeadlineAt: null }), NOW),
    ).toBe(false);
    const cond = liveAttemptSqlCondition("r");
    expect(cond).toContain("r.execution_deadline_at IS NOT NULL");
    expect(cond).not.toContain("execution_deadline_at IS NULL OR");
  });
});

// ---------------------------------------------------------------------------
// guardOrgLifecycleMutation — the epoch→write (BOTH-locks) entry point
// (#1939 wave 3). Pins the exclusive lock order and refusal parity with the
// write-only guardOrgMutation. A recording fake renders every kernel query to
// real SQL so the lock ORDER (what makes a second write deterministically
// block behind a lifecycle mutation) is asserted on the wire, not on intent.
// ---------------------------------------------------------------------------
describe("guardOrgLifecycleMutation (#1939 wave 3)", () => {
  const dialect = new PgDialect();

  type Recorded = { text: string; params: unknown[] };
  function recordingDb(
    org: { archivedAt: Date | string | null; archiveEpoch?: number } | null,
  ): { db: OrgWriteDb<OrgWriteTx>; executed: Recorded[] } {
    const executed: Recorded[] = [];
    const tx: OrgWriteTx = {
      execute: async (query: SQL | string) => {
        const rendered =
          typeof query === "string"
            ? { sql: query, params: [] as unknown[] }
            : dialect.sqlToQuery(query);
        executed.push({ text: rendered.sql, params: rendered.params });
        if (rendered.sql.includes('COALESCE("archiveEpoch"')) {
          return org === null
            ? { rows: [] }
            : { rows: [{ archivedAt: org.archivedAt, archiveEpoch: org.archiveEpoch ?? 0 }] };
        }
        return { rows: [] };
      },
    };
    return {
      db: { transaction: async <R>(fn: (t: OrgWriteTx) => Promise<R>) => fn(tx) },
      executed,
    };
  }

  const authorityFor = (
    orgId: string,
    caps: readonly OrgWriteCapability[],
  ): OrgWriteAuthority => ({ orgId, can: (c) => caps.includes(c) });

  const ORG = "org-life";

  it("acquires epoch→write (both locks, global order) BEFORE the locked state read", async () => {
    const { db, executed } = recordingDb({ archivedAt: new Date() });
    const out = await guardOrgLifecycleMutation(
      db,
      { orgId: ORG, capability: "org.delete", authority: authorityFor(ORG, ["org.delete"]) },
      async () => "done",
    );
    expect(out).toBe("done");
    // Epoch lock first, write lock second (the redeemCompletionTicket order).
    expect(executed[0].params[0]).toBe(ORG_ARCHIVE_EPOCH_LOCK_NAMESPACE);
    expect(executed[1].params[0]).toBe(ORG_WRITE_LOCK_NAMESPACE);
    // The locked lifecycle-state read comes AFTER both locks.
    expect(executed[2].text).toContain('COALESCE("archiveEpoch"');
  });

  it("the write-only guardOrgMutation never takes the epoch lock (the two entry points differ only in lock set)", async () => {
    const { db, executed } = recordingDb({ archivedAt: null });
    await guardOrgMutation(
      db,
      { orgId: ORG, capability: "content.write", authority: authorityFor(ORG, ["content.write"]) },
      async () => undefined,
    );
    expect(executed[0].params[0]).toBe(ORG_WRITE_LOCK_NAMESPACE);
    for (const q of executed) {
      expect(q.params).not.toContain(ORG_ARCHIVE_EPOCH_LOCK_NAMESPACE);
    }
  });

  it("refusal parity with guardOrgMutation: org-not-found, org-mismatch, lacks-capability all refuse identically", async () => {
    for (const guard of [guardOrgMutation, guardOrgLifecycleMutation]) {
      // organization-not-found (locked state read returns no row)
      await expect(
        guard(
          recordingDb(null).db,
          { orgId: ORG, capability: "org.lifecycle", authority: authorityFor(ORG, ["org.lifecycle"]) },
          async () => undefined,
        ),
      ).rejects.toMatchObject({ reason: "organization-not-found" });
      // authority minted for a different org
      await expect(
        guard(
          recordingDb({ archivedAt: null }).db,
          { orgId: ORG, capability: "org.lifecycle", authority: authorityFor("other-org", ["org.lifecycle"]) },
          async () => undefined,
        ),
      ).rejects.toMatchObject({ reason: "authority-org-mismatch" });
      // authority lacks the demanded capability
      await expect(
        guard(
          recordingDb({ archivedAt: null }).db,
          { orgId: ORG, capability: "org.lifecycle", authority: authorityFor(ORG, []) },
          async () => undefined,
        ),
      ).rejects.toBeInstanceOf(OrgWriteRefusedError);
    }
  });

  it("org.delete ruling under the lifecycle fence: active org DENIES (capability-denied), archived org RUNS the callback", async () => {
    // active → deny
    let ran = false;
    await expect(
      guardOrgLifecycleMutation(
        recordingDb({ archivedAt: null }).db,
        { orgId: ORG, capability: "org.delete", authority: authorityFor(ORG, ["org.delete"]) },
        async () => {
          ran = true;
        },
      ),
    ).rejects.toMatchObject({ reason: "capability-denied" });
    expect(ran).toBe(false);
    // archived → allow, callback runs under the permit
    const result = await guardOrgLifecycleMutation(
      recordingDb({ archivedAt: new Date() }).db,
      { orgId: ORG, capability: "org.delete", authority: authorityFor(ORG, ["org.delete"]) },
      async (_tx, permit) => {
        expect(permit).toBeDefined();
        return "deleted";
      },
    );
    expect(result).toBe("deleted");
  });
});

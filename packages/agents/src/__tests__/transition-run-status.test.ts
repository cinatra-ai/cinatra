/**
 * Behavioral tests for transitionRunStatus under the org-write kernel guard
 * (cinatra#1939 wave 2, Commit B). The writer now runs its CAS + delegated meta
 * write inside guardOrgMutation's org-locked transaction, requires a host-minted
 * authority (the per-writer ratchet), and fires all non-transactional
 * side-effects POST-COMMIT.
 *
 * Harness (mirrors the dashboards conversion tests): `../db` is mocked so
 * `db.transaction(fn)` hands the writer a fake drizzle tx that (a) answers the
 * kernel's own queries via `wrapTxWithOrgWriteKernel` from `state.kernelAnswers`,
 * and (b) records the writer's CAS/meta `.set()` payloads + derivation inserts.
 * `expireRunStream` (@cinatra-ai/a2a) and `dispatchRunWaitTransition`
 * (../run-wait-notifier) are spied so the POST-COMMIT side-effect contract is
 * observable. No live Postgres / Redis.
 *
 * Covers §4 (a)–(g): illegal pre-guard, stale CAS, capability proofs (archived
 * deny / lease-required / active allow), CAS org-scope fail-closed, dispatch
 * stamping, derivationOutbox on the guarded tx, POST-COMMIT firing + suppression,
 * plus the active-org RUN-authority split-safety proofs (codex #11) and the
 * cinatra#1937/#1938 dispatch + wait-marker contracts.
 */
import { SQL } from "drizzle-orm";
import { describe, it, expect, vi, beforeEach } from "vitest";

const shared = vi.hoisted(() => ({
  // Mutated per test (fields, NOT reassigned — the kernel wrap holds this ref).
  kernelAnswers: {
    organization: { archivedAt: null as string | null, archiveEpoch: 0 } as
      | { archivedAt: string | null; archiveEpoch: number }
      | null,
    leaseHeld: false,
  },
  // Queue of CAS `.returning()` results; empty → default win ([{ id }]).
  returningRows: [] as Array<Array<{ id: string }>>,
  setPayloads: [] as unknown[],
  /** The table and the WHERE of each update, in order (cinatra#4150: the reset's CAS and its decision close). */
  updateTables: [] as unknown[],
  wheres: [] as unknown[],
  inserted: [] as unknown[],
  updateCalls: 0,
  // 1-indexed update-call ordinal whose write should REJECT (meta-write-failure sim).
  failOnUpdateCall: null as number | null,
  expireRunStream: vi.fn(async () => undefined),
  keepRunStream: vi.fn(async () => undefined),
  dispatchRunWaitTransition: vi.fn(async () => undefined),
  /** The status a later read of the run finds. */
  committedStatus: undefined as string | undefined,
  /** The run was stopped at a question and keeps its conversation. */
  keptConversation: false,
}));

vi.mock("../db", async () => {
  // Sanctioned kernel fakes: answer the guard's own queries (org locks,
  // lifecycle read, lease probe) from state.kernelAnswers; delegate everything
  // else (the writer's own drizzle statements) to the base fake below.
  const { wrapTxWithOrgWriteKernel } = await import(
    "@cinatra-ai/org-write-kernel/testing"
  );
  const update = (table?: unknown) => {
    shared.updateCalls += 1;
    shared.updateTables.push(table);
    const thisCall = shared.updateCalls;
    return {
      set: (payload: unknown) => {
        shared.setPayloads.push(payload);
        return {
          // The CAS calls `.returning()`; the meta write awaits `.where()` directly.
          where: (w?: unknown) => {
            shared.wheres.push(w);
            if (shared.failOnUpdateCall === thisCall) {
              const rej = () => {
                const r = Promise.reject(new Error("simulated write failure"));
                r.catch(() => {});
                return r;
              };
              return Object.assign(rej(), { returning: rej });
            }
            const rows =
              shared.returningRows.length > 0
                ? shared.returningRows.shift()!
                : [{ id: "run-1" }];
            return Object.assign(Promise.resolve(undefined), {
              returning: async () => rows,
            });
          },
        };
      },
    };
  };
  const insert = () => ({
    values: (v: unknown) => ({
      onConflictDoNothing: async () => {
        shared.inserted.push(v);
      },
    }),
  });
  // The run is not parked on a produced review, and no sender holds it.
  const none = () => Object.assign(Promise.resolve([]), { limit: () => none(), for: () => none() });
  const tx = wrapTxWithOrgWriteKernel(
    { update, insert, select: () => ({ from: () => ({ where: none }) }), execute: async () => ({ rows: [] }) },
    shared.kernelAnswers,
  );
  // cinatra#2485 C: the `→queued` dispatch edge now asserts the run's install
  // scope before the org-write guard runs, so the fake answers the guard's two
  // reads — the run row and its org-scoped template.
  const { agentRuns, agentRunWaitingConversations, agentTemplates } = await import("../schema");
  const select = () => ({
    from: (table: unknown) => ({
      where: () => Object.assign(Promise.resolve(
        table === agentRunWaitingConversations ? (shared.keptConversation ? [{ runId: "run-1" }] : [])
          : shared.committedStatus ? [{ status: shared.committedStatus }] : []), {
        limit: async () =>
          table === agentRuns
            ? [{ id: "run-1", templateId: "tmpl-1", orgId: "org-1", runBy: "user-1" }]
            : table === agentTemplates
              ? [
                  {
                    id: "tmpl-1",
                    orgId: "org-1",
                    ownerLevel: "organization",
                    ownerId: "org-1",
                    creatorId: "user-1",
                  },
                ]
              : [],
      }),
    }),
  });
  return {
    db: {
      select,
      transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
    },
    agentBuilderPool: { end: vi.fn() },
  };
});

// cinatra#2485 C: the scope guard probes LIVE org membership, then resolves the
// run owner's actor. Both stubbed to "plain member of the run's org" — this
// suite proves TRANSITION mechanics, not the scope rule.
vi.mock("@/lib/auth-session", () => ({
  resolveOrgRoleForUser: async () => "member",
}));

vi.mock("@/lib/authz/build-actor-context-from-run", () => ({
  buildActorContextFromRun: async (run: {
    id: string;
    runBy: string | null;
    orgId: string;
  }) => ({
    principalType: "HumanUser",
    principalId: run.runBy ?? "user-1",
    organizationId: run.orgId,
    teamIds: [],
    projectIds: [],
    projectGrants: [],
    orgRole: "member",
    platformRole: "member",
    authSource: "worker",
    policyVersion: "v2",
  }),
}));

vi.mock("@cinatra-ai/a2a", async (orig) => {
  const actual = await orig<typeof import("@cinatra-ai/a2a")>();
  return { ...actual, expireRunStream: shared.expireRunStream, keepRunStream: shared.keepRunStream };
});
vi.mock("../run-wait-notifier", async (orig) => {
  const actual = await orig<typeof import("../run-wait-notifier")>();
  return { ...actual, dispatchRunWaitTransition: shared.dispatchRunWaitTransition };
});

import { transitionRunStatus, type AgentRunStatus } from "../store";
import { LEGAL_TRANSITIONS, TERMINAL_RUN_STATUSES } from "../run-status";
// Error identity is asserted by the deterministic `.name` (+ `.reason`/`.code`)
// via toMatchObject — the same shape the seam suite pins — so the error classes
// need not be imported here.

const ORG = "org-1";
const RUN = "run-1";
// Member session (grants every capability). System = the agent-run-dispatch
// grant. RUN = a VerifiedRunRef-shaped authority (self-bound; run.complete only).
const SESSION = { orgId: ORG, can: () => true };
const RUN_AUTH = {
  orgId: ORG,
  runId: RUN,
  can: (c: string) => c === "content.write" || c === "run.complete",
};

const expireRunStream = shared.expireRunStream;
const dispatchRunWaitTransition = shared.dispatchRunWaitTransition;

function derivationCapture() {
  return {
    orgId: ORG,
    templateId: "tmpl-1",
    packageVersion: null,
    createdBy: "user-1",
    content: "final output",
    contentIsJson: false,
    contentHash: "abc123",
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  shared.setPayloads.length = 0;
  shared.updateTables.length = 0;
  shared.wheres.length = 0;
  shared.inserted.length = 0;
  shared.returningRows = [];
  shared.updateCalls = 0;
  shared.failOnUpdateCall = null;
  shared.kernelAnswers.organization = { archivedAt: null, archiveEpoch: 0 };
  shared.kernelAnswers.leaseHeld = false;
  shared.committedStatus = undefined;
  shared.keptConversation = false;
});

describe("transitionRunStatus — an ended run that goes on keeps its log (cinatra#7854)", () => {
  it.each([
    ["Retry", "failed", "pending_input", { resetGeneration: 0 }],
    ["Resume", "stopped", "queued", undefined],
  ] as const)("keepRunStream fires once for %s", async (_name, from, to, meta) => {
    shared.committedStatus = to;
    await transitionRunStatus(RUN, from, to, meta, SESSION);
    await new Promise((done) => setTimeout(done, 20));
    expect(shared.keepRunStream.mock.calls).toEqual([[RUN]]);
    expect(expireRunStream).not.toHaveBeenCalled();
  });

  // Two processes: the first one's change of the expiry reaches the store after the second one's.
  it.each([
    ["a run that ended again expires", ["stopped", "queued"], ["queued", "stopped"], true],
    ["a run that goes on again is kept", ["queued", "stopped"], ["stopped", "queued"], false],
  ] as const)("%s, also when the change of the writer before comes last", async (_name, first, second, expires) => {
    const stored: boolean[] = [];
    let late: (() => void) | undefined;
    const store = (value: boolean) => async () => {
      if (value !== expires) await new Promise<void>((go) => (late = go));
      stored.push(value);
      return undefined;
    };
    expireRunStream.mockImplementation(store(true));
    shared.keepRunStream.mockImplementation(store(false));
    try {
      shared.committedStatus = first[1];
      await transitionRunStatus(RUN, first[0], first[1], undefined, SESSION);
      shared.committedStatus = second[1];
      await transitionRunStatus(RUN, second[0], second[1], undefined, SESSION);
      await vi.waitFor(() => expect(stored).toEqual([expires]));
      late!();
      // The late change is stored, and the right one is stored after it.
      await vi.waitFor(() => expect(stored).toEqual([expires, !expires, expires]));
    } finally {
      expireRunStream.mockImplementation(async () => undefined);
      shared.keepRunStream.mockImplementation(async () => undefined);
    }
  });

  it.each([
    ["stopped", true, [[RUN], [RUN, 30 * 86400]]],
    ["stopped", false, [[RUN]]],
    ["failed", true, [[RUN]]],
  ] as const)("a run that ends as %s, its conversation kept: %s, gets the expiry that fits", async (to, kept, set) => {
    shared.committedStatus = to;
    shared.keptConversation = kept;
    await transitionRunStatus(RUN, "pending_approval", to, undefined, SESSION);
    await new Promise((done) => setTimeout(done, 20));
    expect(expireRunStream.mock.calls).toEqual(set);
    expect(shared.keepRunStream).not.toHaveBeenCalled();
  });

  it("a look follows the change that corrects too", async () => {
    const stored: string[] = [];
    shared.keepRunStream.mockImplementation(async () => void stored.push("keep"));
    expireRunStream.mockImplementation(async () => {
      stored.push("expire");
      // The run goes on again while the expiry is set anew.
      shared.committedStatus = "queued";
      return undefined;
    });
    try {
      // The first look finds the run ended again.
      shared.committedStatus = "stopped";
      await transitionRunStatus(RUN, "stopped", "queued", undefined, SESSION);
      await vi.waitFor(() => expect(stored).toEqual(["keep", "expire", "keep"]));
    } finally {
      expireRunStream.mockImplementation(async () => undefined);
      shared.keepRunStream.mockImplementation(async () => undefined);
    }
  });

  // Read from the transition table, so an edge or a way on added later is held too.
  const edges = [...LEGAL_TRANSITIONS].map((edge) => edge.split("->") as [AgentRunStatus, AgentRunStatus]);
  const waysOn = edges.filter(([from, to]) => TERMINAL_RUN_STATUSES.has(from) && !TERMINAL_RUN_STATUSES.has(to));
  const otherEdges = edges.filter((edge) => !waysOn.includes(edge));

  it("leaves Retry and Resume to the tests of the ways on", () => {
    expect(waysOn).toEqual(expect.arrayContaining([["failed", "pending_input"], ["stopped", "queued"]]));
  });

  it.each(otherEdges)("%s -> %s clears no expiry", async (from, to) => {
    shared.committedStatus = to;
    const meta = to !== "running" ? undefined
      : from === "queued" ? { dispatch: { attemptId: "att-1" } }
      : from === "pending_approval" ? { pauseFence: { token: "tok", generation: 1 } } : undefined;
    await transitionRunStatus(RUN, from, to, meta, SESSION);
    await new Promise((done) => setTimeout(done, 20));
    // The step was taken, and only an end sets an expiry.
    expect(shared.setPayloads[0]).toMatchObject({ status: to });
    expect(expireRunStream).toHaveBeenCalledTimes(TERMINAL_RUN_STATUSES.has(to) ? 1 : 0);
    expect(shared.keepRunStream).not.toHaveBeenCalled();
  });

  it("a store that cannot clear the expiry is told in the server log and does not refuse the Retry", async () => {
    const told = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const fault = new Error("store down");
    shared.keepRunStream.mockRejectedValueOnce(fault);
    await transitionRunStatus(RUN, "failed", "pending_input", { resetGeneration: 0 }, SESSION);
    await vi.waitFor(() => expect(told).toHaveBeenCalledWith(expect.stringContaining("expiry of the log"), RUN, fault));
    told.mockRestore();
  });

  it("a Retry that lost to another writer clears nothing", async () => {
    shared.returningRows = [[]];
    await expect(transitionRunStatus(RUN, "failed", "pending_input", { resetGeneration: 0 }, SESSION))
      .rejects.toMatchObject({ code: "stale_from_status" });
    expect(shared.keepRunStream).not.toHaveBeenCalled();
  });
});

describe("transitionRunStatus — required authority + pre-guard (§1b)", () => {
  it("(a) illegal edge throws illegal_transition BEFORE the guard; no DB, no side-effects", async () => {
    await expect(
      transitionRunStatus(RUN, "completed" as AgentRunStatus, "running" as AgentRunStatus, undefined, SESSION),
    ).rejects.toMatchObject({ name: "RunTransitionError", code: "illegal_transition" });
    expect(shared.updateCalls).toBe(0);
    expect(expireRunStream).not.toHaveBeenCalled();
    expect(dispatchRunWaitTransition).not.toHaveBeenCalled();
  });

  it("fail-closed: a missing authority throws AgentRunOrgWriteAuthorityError('missing'); no DB", async () => {
    await expect(
      transitionRunStatus(RUN, "pending_input", "queued", undefined, undefined),
    ).rejects.toMatchObject({ name: "AgentRunOrgWriteAuthorityError", reason: "missing" });
    expect(shared.updateCalls).toBe(0);
  });

  it("(b) a lost CAS (0 rows) throws stale_from_status and fires NO post-commit side-effects", async () => {
    shared.returningRows = [[]];
    await expect(
      transitionRunStatus(RUN, "queued", "running", { dispatch: { attemptId: "att-1" } }, SESSION),
    ).rejects.toMatchObject({ code: "stale_from_status" });
    expect(expireRunStream).not.toHaveBeenCalled();
    expect(dispatchRunWaitTransition).not.toHaveBeenCalled();
  });
});

describe("transitionRunStatus — per-transition capability proofs (§3, item c)", () => {
  it("archived org + non-terminal edge → OrgWriteRefusedError('capability-denied'); no write", async () => {
    shared.kernelAnswers.organization = { archivedAt: "2026-07-01T00:00:00Z", archiveEpoch: 1 };
    await expect(
      transitionRunStatus(RUN, "pending_input", "queued", undefined, SESSION),
    ).rejects.toMatchObject({ name: "OrgWriteRefusedError", reason: "capability-denied" });
    expect(shared.setPayloads).toHaveLength(0);
    expect(expireRunStream).not.toHaveBeenCalled();
  });

  it("archived org + terminal edge w/ session (no runId, no lease) → 'lease-required-but-not-held'", async () => {
    shared.kernelAnswers.organization = { archivedAt: "2026-07-01T00:00:00Z", archiveEpoch: 1 };
    await expect(
      transitionRunStatus(RUN, "queued", "stopped", undefined, SESSION),
    ).rejects.toMatchObject({ name: "OrgWriteRefusedError", reason: "lease-required-but-not-held" });
    expect(shared.setPayloads).toHaveLength(0);
  });

  it("active org → both a non-terminal and a terminal edge succeed", async () => {
    await transitionRunStatus(RUN, "pending_input", "queued", undefined, SESSION);
    await transitionRunStatus(RUN, "queued", "stopped", undefined, SESSION);
    expect(shared.updateCalls).toBeGreaterThanOrEqual(2);
  });
});

describe("transitionRunStatus — CAS org-scope fail-closed (§1d, item d)", () => {
  it("a wrong-org authority yields a 0-row org-scoped CAS → stale_from_status, no derivation insert", async () => {
    // The CAS is `AND org_id = authority.orgId`; a run in another org matches 0
    // rows. Simulated here as a 0-row CAS — the security-relevant outcome is
    // fail-closed (no mutation, no capture) rather than cross-org write.
    shared.returningRows = [[]];
    await expect(
      transitionRunStatus(RUN, "running", "completed", { derivationOutbox: derivationCapture() }, SESSION),
    ).rejects.toMatchObject({ code: "stale_from_status" });
    expect(shared.inserted).toHaveLength(0);
    expect(expireRunStream).not.toHaveBeenCalled();
    expect(dispatchRunWaitTransition).not.toHaveBeenCalled();
  });
});

describe("transitionRunStatus — POST-COMMIT side-effects (§1b, codex #2/#13, item g)", () => {
  it("(e) dispatch stamps executionAttemptId in the guarded CAS UPDATE", async () => {
    await transitionRunStatus(RUN, "queued", "running", { dispatch: { attemptId: "att-xyz" } }, SESSION);
    const cas = shared.setPayloads[0] as Record<string, unknown>;
    expect(cas.status).toBe("running");
    expect(cas.executionAttemptId).toBe("att-xyz");
    expect(cas.executionDeadlineAt).toBeDefined();
  });

  it("success terminal (non-derivation) fires expireRunStream AND dispatchRunWaitTransition once each", async () => {
    await transitionRunStatus(RUN, "queued", "stopped", undefined, SESSION);
    expect(expireRunStream).toHaveBeenCalledTimes(1);
    expect(expireRunStream).toHaveBeenCalledWith(RUN);
    expect(dispatchRunWaitTransition).toHaveBeenCalledTimes(1);
  });

  it("success non-terminal fires dispatchRunWaitTransition but NOT expireRunStream", async () => {
    await transitionRunStatus(RUN, "pending_input", "queued", undefined, SESSION);
    expect(expireRunStream).not.toHaveBeenCalled();
    expect(dispatchRunWaitTransition).toHaveBeenCalledTimes(1);
  });

  it("(f) derivationOutbox branch writes the outbox on the guarded tx, fires expire, SKIPS dispatch", async () => {
    await transitionRunStatus(RUN, "running", "completed", { derivationOutbox: derivationCapture() }, SESSION);
    expect(shared.inserted).toHaveLength(1);
    expect(shared.inserted[0]).toMatchObject({ runId: RUN, orgId: ORG, status: "pending" });
    // Terminal ⇒ expire fires post-commit; derivationOutbox path never notifies (parity).
    expect(expireRunStream).toHaveBeenCalledTimes(1);
    expect(dispatchRunWaitTransition).not.toHaveBeenCalled();
  });

  it("a meta-write failure rolls the tx back AND suppresses the post-commit side-effects", async () => {
    // running→completed with meta ⇒ CAS (update #1, wins) then meta write
    // (update #2) — force the meta write to reject.
    shared.failOnUpdateCall = 2;
    await expect(
      transitionRunStatus(RUN, "running", "completed", { stepResults: [{ ok: true }] }, SESSION),
    ).rejects.toThrow(/simulated write failure/);
    expect(expireRunStream).not.toHaveBeenCalled();
    expect(dispatchRunWaitTransition).not.toHaveBeenCalled();
  });

  it("terminal meta (stepResults) is forwarded through the guarded meta write", async () => {
    await transitionRunStatus(RUN, "running", "completed", { stepResults: [{ ok: true, step: "final" }] }, SESSION);
    expect(shared.setPayloads).toHaveLength(2);
    expect(shared.setPayloads[1]).toMatchObject({
      status: "completed",
      stepResults: JSON.stringify([{ ok: true, step: "final" }]),
    });
  });

  it("expireRunStream fires for every terminal `to`, and never for a non-terminal `to`", async () => {
    for (const [from, to] of [["queued", "stopped"], ["running", "completed"], ["running", "failed"]] as const) {
      vi.clearAllMocks();
      await transitionRunStatus(RUN, from, to, undefined, SESSION);
      expect(expireRunStream, `terminal ${from}->${to}`).toHaveBeenCalledTimes(1);
    }
    for (const [from, to] of [["pending_input", "queued"], ["running", "pending_approval"]] as const) {
      vi.clearAllMocks();
      await transitionRunStatus(RUN, from, to, undefined, SESSION);
      expect(expireRunStream, `non-terminal ${from}->${to}`).not.toHaveBeenCalled();
    }
  });
});

describe("transitionRunStatus — active-org RUN-authority split-safety (codex #11)", () => {
  it("a RUN authority may LAND its OWN run's terminal state (run.complete, self-bound)", async () => {
    await transitionRunStatus(RUN, "running", "completed", undefined, RUN_AUTH);
    expect(shared.updateCalls).toBeGreaterThanOrEqual(1);
    expect(expireRunStream).toHaveBeenCalledTimes(1);
  });

  it("a RUN authority CANNOT drive a NON-terminal edge (lacks run.execute)", async () => {
    await expect(
      transitionRunStatus(RUN, "queued", "running", { dispatch: { attemptId: "att-1" } }, RUN_AUTH),
    ).rejects.toMatchObject({ name: "OrgWriteRefusedError", reason: "authority-lacks-capability" });
    expect(shared.setPayloads).toHaveLength(0);
  });

  it("a RUN authority CANNOT terminal-transition ANOTHER same-org run (§1a run-binding)", async () => {
    await expect(
      transitionRunStatus("run-OTHER", "running", "completed", undefined, RUN_AUTH),
    ).rejects.toMatchObject({ name: "AgentRunOrgWriteAuthorityError", reason: "run-mismatch" });
    expect(shared.updateCalls).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// cinatra#1937 dispatch bookkeeping + cinatra#1938 wait-marker contracts,
// re-verified under the guarded-tx conversion.
// ---------------------------------------------------------------------------
describe("queued→running dispatch fields (cinatra#1937)", () => {
  it("queued→running WITHOUT dispatch fields throws; the CAS UPDATE never runs", async () => {
    await expect(
      transitionRunStatus(RUN, "queued", "running", undefined, SESSION),
    ).rejects.toThrow(/requires dispatch fields/);
    expect(shared.setPayloads).toHaveLength(0);
  });

  it("REFUSES dispatch fields on a non-dispatch transition (inverse guard)", async () => {
    await expect(
      transitionRunStatus(RUN, "running", "completed", { dispatch: { attemptId: "att-misuse" } }, SESSION),
    ).rejects.toThrow(/non-dispatch transition/);
  });

  it("strips control keys from the delegated meta write (dispatch/humanWaitGate never reach the DB)", async () => {
    await transitionRunStatus(
      RUN,
      "queued",
      "running",
      { startedAt: new Date("2026-07-21T00:00:00Z"), dispatch: { attemptId: "att-abc" } },
      SESSION,
    );
    expect(shared.setPayloads).toHaveLength(2);
    const delegated = shared.setPayloads[1] as Record<string, unknown>;
    expect(delegated.startedAt).toBeInstanceOf(Date);
    expect("dispatch" in delegated).toBe(false);
    expect("humanWaitGate" in delegated).toBe(false);
  });
});

describe("mid-attempt wait marker stamping (#1938)", () => {
  type CasPayload = { humanWaitAttemptId?: unknown };
  it("running→pending_approval stamps the marker from the row's own attempt id", async () => {
    await transitionRunStatus(RUN, "running", "pending_approval", undefined, SESSION);
    const cas = shared.setPayloads[0] as CasPayload;
    expect(cas.humanWaitAttemptId).not.toBeNull();
    expect(cas.humanWaitAttemptId).toBeTypeOf("object");
  });

  it("queued→pending_approval (setup interrupt) clears the marker", async () => {
    await transitionRunStatus(RUN, "queued", "pending_approval", undefined, SESSION);
    expect(shared.setPayloads[0]).toHaveProperty("humanWaitAttemptId", null);
  });

  it("pending_input edges never touch the marker column", async () => {
    await transitionRunStatus(RUN, "failed", "pending_input", { resetGeneration: 0 }, SESSION);
    const cas = shared.setPayloads[0] as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(cas, "humanWaitAttemptId")).toBe(false);
  });
});

describe("working time across human waits (#7240)", () => {
  it("saves seconds in SQL and keeps the deadline while waiting", async () => {
    await transitionRunStatus(RUN, "running", "pending_approval", undefined, SESSION);
    expect(shared.setPayloads[0]).toHaveProperty("executionSecondsLeft", expect.any(SQL));
    expect(shared.setPayloads[0]).not.toHaveProperty("executionDeadlineAt");
  });

  it.each([
    ["queued", "pending_approval"],
    ["queued", "running"],
    ["running", "completed"],
  ] as const)("clears saved seconds on %s to %s", async (from, to) => {
    const meta = to === "running" ? { dispatch: { attemptId: "attempt" } } : undefined;
    await transitionRunStatus(RUN, from, to, meta, SESSION);
    expect(shared.setPayloads[0]).toHaveProperty("executionSecondsLeft", null);
  });
});

// ---------------------------------------------------------------------------
// cinatra#4150 round 20: a retry's reset ends its attempt at the reset generation it read, in ONE guarded transaction:
// the CAS lands only at that generation and raises it, and the attempt's open publish decisions close in the same
// transaction. A lost or refused reset writes nothing.
// ---------------------------------------------------------------------------
describe("failed→pending_input: the reset generation (cinatra#4150)", () => {
  const sqlOf = async (w: unknown) => {
    const { PgDialect } = await import("drizzle-orm/pg-core");
    return new PgDialect().sqlToQuery(w as import("drizzle-orm").SQL);
  };

  it("the CAS lands only at the generation read and raises it by 1; the attempt's open decisions close in the same transaction", async () => {
    const { agentRuns, agentRunPublishDecisions } = await import("../schema");
    await transitionRunStatus(RUN, "failed", "pending_input", { resetGeneration: 3 }, SESSION);
    expect(shared.updateTables[0]).toBe(agentRuns);
    expect(shared.setPayloads[0]).toMatchObject({ status: "pending_input", resetGeneration: 4 });
    const cas = await sqlOf(shared.wheres[0]);
    expect(cas.sql).toMatch(/"agent_runs"\."reset_generation" = \$\d+/);
    expect(cas.params).toEqual(expect.arrayContaining([RUN, "failed", ORG, 3]));
    // The decision close rides the same guarded transaction, after the CAS won.
    expect(shared.updateTables[1]).toBe(agentRunPublishDecisions);
    expect(shared.setPayloads[1]).toMatchObject({ status: "run_ended", decidedBy: null, decisionNote: null });
    const close = await sqlOf(shared.wheres[1]);
    // A row with no generation (an old node's park during a rolling deploy) is the ended attempt's too: it closes...
    expect(close.sql).toMatch(/"agent_run_publish_decisions"\."status" = \$\d+ and coalesce\("[^"]+"\."agent_run_publish_decisions"\."run_generation", \$\d+\) <= \$\d+/);
    expect(close.params).toEqual([RUN, "parked", 3, 3]);
    // ...and every row with no generation is stamped the ended one, so no read takes it for the retry's.
    expect(shared.updateTables[2]).toBe(agentRunPublishDecisions);
    expect(shared.setPayloads[2]).toEqual({ runGeneration: 3 });
    const stamp = await sqlOf(shared.wheres[2]);
    expect(stamp.sql).toMatch(/"agent_run_publish_decisions"\."run_generation" is null/);
    expect(stamp.params).toEqual([RUN]);
    // The generation is a control key: it never reaches the delegated meta write.
    expect(shared.setPayloads.slice(3).some((p) => Object.prototype.hasOwnProperty.call(p, "resetGeneration"))).toBe(false);
  });

  it("a reset that lost its CAS (another reset, or a newer failure's newer generation) closes no decision", async () => {
    shared.returningRows = [[]];
    await expect(
      transitionRunStatus(RUN, "failed", "pending_input", { resetGeneration: 0 }, SESSION),
    ).rejects.toMatchObject({ code: "stale_from_status" });
    expect(shared.updateCalls).toBe(1);
    expect(dispatchRunWaitTransition).not.toHaveBeenCalled();
  });

  it("a reset of an archived org is refused before any write, decisions included", async () => {
    shared.kernelAnswers.organization = { archivedAt: "2026-07-01T00:00:00Z", archiveEpoch: 1 };
    await expect(
      transitionRunStatus(RUN, "failed", "pending_input", { resetGeneration: 0 }, SESSION),
    ).rejects.toMatchObject({ name: "OrgWriteRefusedError", reason: "capability-denied" });
    expect(shared.setPayloads).toHaveLength(0);
  });

  it("a reset must name a generation, and only a reset may: refused before any write", async () => {
    for (const [from, to, meta] of [
      ["failed", "pending_input", undefined],
      ["failed", "pending_input", { resetGeneration: -1 }],
      ["failed", "pending_input", { resetGeneration: 1.5 }],
      ["pending_input", "queued", { resetGeneration: 0 }],
    ] as const) {
      await expect(
        transitionRunStatus(RUN, from as AgentRunStatus, to as AgentRunStatus, meta as never, SESSION),
      ).rejects.toMatchObject({ name: "RunTransitionError", code: "illegal_transition" });
    }
    expect(shared.updateCalls).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// cinatra#4762: an edge of one attempt names that attempt's reset generation; the CAS lands only while the run is still
// at it, so a callback of an attempt a retry's reset ended writes nothing on the next attempt's row. The reset itself
// writes the generation and nothing else that bounds an attempt.
// ---------------------------------------------------------------------------
describe("an edge fenced to its attempt's reset generation (cinatra#4762)", () => {
  const sqlOf = async (w: unknown) => {
    const { PgDialect } = await import("drizzle-orm/pg-core");
    return new PgDialect().sqlToQuery(w as import("drizzle-orm").SQL);
  };

  it("the CAS lands only at the named generation, and the generation never reaches the meta write", async () => {
    await transitionRunStatus(RUN, "running", "stopped", { error: "no review", completedAt: new Date(), attemptGeneration: 2 }, SESSION);
    const cas = await sqlOf(shared.wheres[0]);
    expect(cas.sql).toMatch(/"agent_runs"\."reset_generation" = \$\d+/);
    expect(cas.params).toEqual(expect.arrayContaining([RUN, "running", ORG, 2]));
    expect(shared.setPayloads.some((p) => Object.prototype.hasOwnProperty.call(p, "attemptGeneration"))).toBe(false);
  });

  it("a lost fenced edge (a reset moved the run on) writes nothing", async () => {
    shared.returningRows = [[]];
    await expect(
      transitionRunStatus(RUN, "running", "stopped", { completedAt: new Date(), attemptGeneration: 0 }, SESSION),
    ).rejects.toMatchObject({ code: "stale_from_status" });
    expect(shared.updateCalls).toBe(1);
  });

  it("the generation must be a safe integer >= 0, and is not legal on the reset: refused before any write", async () => {
    for (const [from, to, meta] of [
      ["running", "stopped", { attemptGeneration: -1 }],
      ["running", "stopped", { attemptGeneration: 0.5 }],
      ["failed", "pending_input", { resetGeneration: 0, attemptGeneration: 0 }],
    ] as const) {
      await expect(
        transitionRunStatus(RUN, from as AgentRunStatus, to as AgentRunStatus, meta as never, SESSION),
      ).rejects.toMatchObject({ name: "RunTransitionError", code: "illegal_transition" });
    }
    expect(shared.updateCalls).toBe(0);
  });

  it("a stop that ends its attempt closes the attempt's parked decisions in the same transaction, after the CAS", async () => {
    const { agentRuns, agentRunPublishDecisions } = await import("../schema");
    await transitionRunStatus(RUN, "running", "stopped", { error: "no review", completedAt: new Date(), attemptGeneration: 2, endParkedDecisions: true }, SESSION);
    expect(shared.updateTables[0]).toBe(agentRuns);
    expect(shared.updateTables[1]).toBe(agentRunPublishDecisions);
    expect(shared.setPayloads[1]).toMatchObject({ status: "run_ended", decidedBy: null, decisionNote: null });
    const close = await sqlOf(shared.wheres[1]);
    expect(close.sql).toMatch(/"agent_run_publish_decisions"\."status" = \$\d+ and coalesce\("[^"]+"\."agent_run_publish_decisions"\."run_generation", \$\d+\) <= \$\d+/);
    expect(close.params).toEqual([RUN, "parked", 2, 2]);
    expect(shared.setPayloads.some((p) => Object.prototype.hasOwnProperty.call(p, "endParkedDecisions"))).toBe(false);
    // A lost CAS closes nothing.
    shared.updateTables.length = 0;
    shared.setPayloads.length = 0;
    shared.returningRows = [[]];
    await expect(
      transitionRunStatus(RUN, "running", "stopped", { completedAt: new Date(), attemptGeneration: 0, endParkedDecisions: true }, SESSION),
    ).rejects.toMatchObject({ code: "stale_from_status" });
    expect(shared.updateTables.includes(agentRunPublishDecisions)).toBe(false);
  });

  it("closing the parked decisions needs the attempt's generation and an edge that ends it: refused before any write", async () => {
    for (const [from, to, meta] of [
      ["running", "stopped", { endParkedDecisions: true }],
      ["running", "pending_approval", { attemptGeneration: 0, endParkedDecisions: true }],
      ["running", "stopped", { attemptGeneration: 0, endParkedDecisions: false }],
    ] as const) {
      await expect(
        transitionRunStatus(RUN, from as AgentRunStatus, to as AgentRunStatus, meta as never, SESSION),
      ).rejects.toMatchObject({ name: "RunTransitionError", code: "illegal_transition" });
    }
    expect(shared.updateCalls).toBe(0);
  });

  it("the reset raises the generation and leaves the start stamp to the dispatch", async () => {
    await transitionRunStatus(RUN, "failed", "pending_input", { resetGeneration: 1 }, SESSION);
    expect(shared.setPayloads[0]).toMatchObject({ resetGeneration: 2 });
    expect(Object.prototype.hasOwnProperty.call(shared.setPayloads[0], "startedAt")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Source-scan guard (codex-adopted): every queued→running transition CALL in the
// tree supplies dispatch fields, so `running` rows never carry a stale attempt.
// ---------------------------------------------------------------------------
describe("queued→running caller discipline (source scan)", () => {
  it("EVERY queued→running caller in the tree supplies dispatch fields", async () => {
    const { readdirSync, readFileSync, statSync } = await import("node:fs");
    const { join, resolve } = await import("node:path");
    const repoRoot = resolve(__dirname, "../../../..");
    const roots = [join(repoRoot, "packages/agents/src"), join(repoRoot, "src/lib")];
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (name === "__tests__" || name === "node_modules") continue;
        const p = join(dir, name);
        if (statSync(p).isDirectory()) {
          walk(p);
          continue;
        }
        if (!/\.(ts|tsx)$/.test(name)) continue;
        const text = readFileSync(p, "utf-8");
        let idx = 0;
        while ((idx = text.indexOf('"queued", "running"', idx)) !== -1) {
          const windowText = text.slice(Math.max(0, idx - 200), idx + 300);
          const isCall = /transitionRunStatus\(|updateAgentRunStatusConditional\(/.test(windowText);
          if (isCall && !windowText.includes("dispatch")) {
            offenders.push(p.slice(repoRoot.length + 1));
          }
          idx += 1;
        }
      }
    };
    for (const root of roots) walk(root);
    expect(offenders).toEqual([]);
  });
});

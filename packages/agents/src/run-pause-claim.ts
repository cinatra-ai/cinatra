import "server-only";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { OrgWriteAuthority, OrgWriteDb, OrgWriteTx } from "@cinatra-ai/org-write-kernel";
import { db } from "./db";
import { agentRuns } from "./schema";
import { guardedRunWrite, type GuardedRunTx } from "./org-write-run-seam";
import { PAUSE_CLAIM_LEASE_SECONDS, PAUSE_SEND_KEEPALIVE_SECONDS, PAUSE_SEND_LEASE_SECONDS } from "./run-status";

// ---------------------------------------------------------------------------
// THE PAUSE CLAIM (cinatra#4245): one generation-stamped lease per pause.
// ---------------------------------------------------------------------------
//
// A run paused at `pending_approval` can be resumed by several roads (the MCP
// resume, the review page's Continue, the resume delivery worker), stopped, or
// ended by a change request. They must exclude each other on ONE pause, and a
// resume must never act on a later pause than the one it read. Every one of
// them serializes on the run row: the columns of core__0126 hold the pause's
// generation (`pause_generation`, raised on every entry into
// `pending_approval` and at every fence) and its holder (`pause_claim_token`,
// `pause_claim_phase` `claimed` | `sending` | `changes_requested`,
// `pause_claim_expires_at`, compared with the database clock).
//
// This module writes those claim columns and never the status. Each claimer's
// write is one guarded statement. The change request's end mark
// (markPauseChangesRequestedInTx) is the exception: it runs on its caller's
// guarded transaction, locks and reads the run row first, may read the
// latest-task record, and its one UPDATE also rewrites a stale `a2a_task_id`
// (the heal). The status edges and their claim rules are in the status seam
// (run-transition.ts, rules 1-5). The order every claimer follows:
//   1. read the run (status, generation, the pause's task);
//   2. claimPause at the generation read; a refusal answers the caller;
//   3. the pre-send bookkeeping; on any failure, releasePauseClaim, then
//      rethrow (or throw PauseClaimReleaseError when the release fails);
//   4. the fence: the status seam's `pauseFence` (`pending_approval → running`;
//      the resume delivery's claim of the run rides on it with its intent's
//      lease, cinatra#3745) or fencePauseInPlace (a road whose run stays
//      `pending_approval`); a lost fence sends nothing;
//   5. the send; 6. its handling; 7. settlePauseSend in a `finally`.
//
// Recovery of a dead claimer is lazy: an expired `claimed` or `sending` lease
// is free to the next claimer, which takes it over in the same single UPDATE
// that claims it. Two takers race on the row lock, and the loser's WHERE is
// re-checked on the new row version (READ COMMITTED), so exactly one wins. No
// sweeper is needed. The change request's end mark (`changes_requested`) never
// expires: only a status change clears it.
//
// A database error is never an answer: every function here throws it.

export { PAUSE_CLAIM_LEASE_SECONDS, PAUSE_SEND_LEASE_SECONDS };

/** One pause: the run and the generation its claimer read. */
export type PauseRef = { readonly runId: string; readonly orgId: string; readonly generation: number };

/**
 * A claim bound to the gate task it is taken for (cinatra#4758). `taskId` given, the claim lands only while the run
 * waits at that task (`a2a_task_id`), in the same statement that checks the generation: a claimer that resumes one
 * named gate never holds a pause the run took at another task. Absent, the claim checks the generation only.
 */
export type TaskBoundPauseRef = PauseRef & { readonly taskId?: string };

export type PauseClaimRefusalReason =
  /** The run is not `pending_approval` (or there is no such run in this org). */
  | "not-pending"
  /** `pending_approval`, but at another generation than the one read, or at another task than the one named. */
  | "moved-on"
  /** A live `claimed` or `sending` lease of another claimer. */
  | "held"
  /** The pause ended by a change request (the end mark). */
  | "changes-requested";

export type PauseClaim =
  | { readonly kind: "claimed"; readonly token: string; readonly generation: number; readonly expiresAt: Date }
  | {
      readonly kind: "refused";
      readonly reason: PauseClaimRefusalReason;
      /** The status read after the refusal; "absent" when no row matched. */
      readonly status: string;
      /** The generation read after the refusal; null when no row matched. */
      readonly generation: number | null;
    };

export type PauseClaimWriteOptions = {
  /** TEST-ONLY database override (production always uses the package db). */
  readonly db?: OrgWriteDb<OrgWriteTx>;
  /** TEST-ONLY token override (production mints a fresh randomUUID()). */
  readonly token?: string;
};

function assertPauseRef(ref: PauseRef): void {
  if (!Number.isSafeInteger(ref.generation) || ref.generation < 0) {
    throw new Error(`run-pause-claim: malformed generation for run ${ref.runId}`);
  }
}

function assertToken(runId: string, token: string): void {
  if (typeof token !== "string" || token.length === 0) {
    throw new Error(`run-pause-claim: empty claim token for run ${runId}`);
  }
}

const leaseFromNow = (seconds: number) => sql`now() + make_interval(secs => ${sql.raw(String(seconds))})`;

/** A lease that no claimer holds any more: no claim, or an expired one. The end
 *  mark (`changes_requested`, no expiry) is never free. */
const pauseIsFree = sql`(${agentRuns.pauseClaimToken} IS NULL OR (${agentRuns.pauseClaimPhase} IN ('claimed', 'sending') AND ${agentRuns.pauseClaimExpiresAt} <= now()))`;

/**
 * Claim the pause at the generation the caller read (and, when named, at the task it is taken for), for
 * PAUSE_CLAIM_LEASE_SECONDS.
 *
 * One statement. It succeeds only while the run is `pending_approval` at that
 * generation and no live claim holds it; an expired lease is taken over. On a
 * refusal the row is read once, in the same transaction, to name the reason.
 * Nothing returns `claimed` unless the UPDATE returned its row.
 */
export async function claimPause(
  ref: TaskBoundPauseRef,
  authority: OrgWriteAuthority | undefined,
  opts?: PauseClaimWriteOptions,
): Promise<PauseClaim> {
  assertPauseRef(ref);
  if (ref.taskId !== undefined && (typeof ref.taskId !== "string" || ref.taskId.length === 0)) {
    throw new Error(`run-pause-claim: empty pause task id for run ${ref.runId}`);
  }
  const token = opts?.token ?? randomUUID();
  assertToken(ref.runId, token);
  return guardedRunWrite(
    authority,
    { orgId: ref.orgId, runId: ref.runId, capability: "run.execute", db: opts?.db },
    async (tx): Promise<PauseClaim> => {
      const dtx = tx as unknown as typeof db;
      const won = await dtx
        .update(agentRuns)
        .set({
          pauseClaimToken: token,
          pauseClaimPhase: "claimed",
          pauseClaimExpiresAt: leaseFromNow(PAUSE_CLAIM_LEASE_SECONDS),
        })
        .where(
          and(
            eq(agentRuns.id, ref.runId),
            eq(agentRuns.orgId, ref.orgId),
            eq(agentRuns.status, "pending_approval"),
            eq(agentRuns.pauseGeneration, ref.generation),
            ...(ref.taskId !== undefined ? [eq(agentRuns.a2aTaskId, ref.taskId)] : []),
            pauseIsFree,
          ),
        )
        .returning({ expiresAt: agentRuns.pauseClaimExpiresAt });
      const expiresAt = won[0]?.expiresAt;
      if (won.length === 1 && expiresAt instanceof Date) {
        return { kind: "claimed", token, generation: ref.generation, expiresAt };
      }
      if (won.length !== 0) {
        // One row by primary key, or none; anything else is not a claim.
        throw new Error(`run-pause-claim: claimPause read an unexpected result for run ${ref.runId}`);
      }
      const rows = await dtx
        .select({
          status: agentRuns.status,
          generation: agentRuns.pauseGeneration,
          phase: agentRuns.pauseClaimPhase,
          task: agentRuns.a2aTaskId,
        })
        .from(agentRuns)
        .where(and(eq(agentRuns.id, ref.runId), eq(agentRuns.orgId, ref.orgId)))
        .limit(1);
      const row = rows[0];
      if (!row) return { kind: "refused", reason: "not-pending", status: "absent", generation: null };
      const generation = typeof row.generation === "number" ? row.generation : Number(row.generation);
      const reason: PauseClaimRefusalReason =
        row.status !== "pending_approval"
          ? "not-pending"
          : generation !== ref.generation || (ref.taskId !== undefined && row.task !== ref.taskId)
            ? "moved-on"
            : row.phase === "changes_requested"
              ? "changes-requested"
              : "held";
      return { kind: "refused", reason, status: row.status, generation: Number.isSafeInteger(generation) ? generation : null };
    },
  );
}

/**
 * The in-place fence, for a road whose run stays `pending_approval` while it
 * sends (the resume delivery used it until cinatra#3745 moved its claim of the
 * run onto the status seam's `pauseFence`; no product road calls it now). Under the live `claimed` lease of this token at this
 * generation it sets the phase `sending`, raises the generation by 1 and sets
 * the send lease; the token stays. `lost` when the lease is gone (expired and
 * taken, cleared by a status change, or never held).
 */
export async function fencePauseInPlace(
  ref: PauseRef & { readonly token: string },
  authority: OrgWriteAuthority | undefined,
  opts?: Pick<PauseClaimWriteOptions, "db">,
): Promise<"fenced" | "lost"> {
  assertPauseRef(ref);
  assertToken(ref.runId, ref.token);
  return guardedRunWrite(
    authority,
    { orgId: ref.orgId, runId: ref.runId, capability: "run.execute", db: opts?.db },
    async (tx) => {
      const dtx = tx as unknown as typeof db;
      const rows = await dtx
        .update(agentRuns)
        .set({
          pauseClaimPhase: "sending",
          pauseGeneration: sql`${agentRuns.pauseGeneration} + 1`,
          pauseClaimExpiresAt: leaseFromNow(PAUSE_SEND_LEASE_SECONDS),
        })
        .where(
          and(
            eq(agentRuns.id, ref.runId),
            eq(agentRuns.orgId, ref.orgId),
            eq(agentRuns.status, "pending_approval"),
            eq(agentRuns.pauseClaimToken, ref.token),
            eq(agentRuns.pauseClaimPhase, "claimed"),
            eq(agentRuns.pauseGeneration, ref.generation),
            sql`${agentRuns.pauseClaimExpiresAt} > now()`,
          ),
        )
        .returning({ id: agentRuns.id });
      return rows.length === 1 ? "fenced" : "lost";
    },
  );
}

/** Clear this token's lease in one phase. No status edge, so no wait notice is
 *  re-sent and no produced-review park is touched. */
async function clearOwnLease(
  ref: { readonly runId: string; readonly orgId: string; readonly token: string },
  phase: "claimed" | "sending",
  authority: OrgWriteAuthority | undefined,
  opts: Pick<PauseClaimWriteOptions, "db"> | undefined,
): Promise<boolean> {
  assertToken(ref.runId, ref.token);
  return guardedRunWrite(
    authority,
    { orgId: ref.orgId, runId: ref.runId, capability: "run.execute", db: opts?.db },
    async (tx) => {
      const dtx = tx as unknown as typeof db;
      const rows = await dtx
        .update(agentRuns)
        .set({ pauseClaimToken: null, pauseClaimPhase: null, pauseClaimExpiresAt: null })
        .where(
          and(
            eq(agentRuns.id, ref.runId),
            eq(agentRuns.orgId, ref.orgId),
            eq(agentRuns.pauseClaimToken, ref.token),
            eq(agentRuns.pauseClaimPhase, phase),
          ),
        )
        .returning({ id: agentRuns.id });
      return rows.length === 1;
    },
  );
}

/**
 * Give back a `claimed` lease before its fence (a pre-send step failed).
 * `released` when this token still held it; `lost` when it did not (the lease
 * expired and was taken, or a status change cleared it). A database error throws.
 */
export async function releasePauseClaim(
  ref: { readonly runId: string; readonly orgId: string; readonly token: string },
  authority: OrgWriteAuthority | undefined,
  opts?: Pick<PauseClaimWriteOptions, "db">,
): Promise<"released" | "lost"> {
  return (await clearOwnLease(ref, "claimed", authority, opts)) ? "released" : "lost";
}

/**
 * End a `sending` lease after the blocking send returned or threw.
 * `already-cleared` is the normal answer when the send's own handling already
 * moved the status (a status change clears the claim). A database error throws.
 */
export async function settlePauseSend(
  ref: { readonly runId: string; readonly orgId: string; readonly token: string },
  authority: OrgWriteAuthority | undefined,
  opts?: Pick<PauseClaimWriteOptions, "db">,
): Promise<"settled" | "already-cleared"> {
  return (await clearOwnLease(ref, "sending", authority, opts)) ? "settled" : "already-cleared";
}

/** cinatra#5983: the bound of every statement of one renewal's transaction, the org lock's wait included. Shorter
 *  than the keeper's tick (a third of the short lease, 100 s), so a renewal that cannot finish fails within one tick,
 *  gives its connection back and is tried again at the next tick; it leaves two more ticks before the lease ends. */
export const PAUSE_SEND_RENEWAL_TIMEOUT_MS = 20_000;

/** The package database for one renewal: its transaction first sets its own statement bound (SET LOCAL, so it ends
 *  with the transaction and never touches another user of the connection), BEFORE the guard waits for the org lock,
 *  so that wait is bounded too. */
function renewalDb(): OrgWriteDb<OrgWriteTx> {
  const base = db as unknown as OrgWriteDb<OrgWriteTx>;
  return {
    transaction: (fn) =>
      base.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL statement_timeout = ${sql.raw(String(PAUSE_SEND_RENEWAL_TIMEOUT_MS))}`);
        return fn(tx);
      }),
  };
}

/**
 * cinatra#5983 — extend this token's `sending` lease to PAUSE_SEND_KEEPALIVE_SECONDS from the moment this UPDATE runs
 * (`clock_timestamp()`, NOT `now()`: the guarded transaction starts before it waits for the org lock, and after a long
 * wait `now()` would write a lease that has already run out). Lands only while the token still holds the row in the
 * `sending` phase, whether or not the lease ran out (a lease that ran out with nobody acting on it is still this
 * sender's). A status change (a stop, the sender's own handling) clears the claim, and the renewal is then refused:
 * false. One guarded statement, run.execute, org scoped, every statement bounded (renewalDb). A database error, the
 * bound's included, throws.
 */
async function renewPauseSend(
  ref: { readonly runId: string; readonly orgId: string; readonly token: string },
  authority: OrgWriteAuthority | undefined,
): Promise<boolean> {
  assertToken(ref.runId, ref.token);
  const scope = { orgId: ref.orgId, runId: ref.runId, capability: "run.execute" as const, db: renewalDb() };
  return guardedRunWrite(authority, scope, async (tx) => {
    const dtx = tx as unknown as typeof db;
    const rows = await dtx
      .update(agentRuns)
      .set({
        pauseClaimExpiresAt: sql`clock_timestamp() + make_interval(secs => ${sql.raw(String(PAUSE_SEND_KEEPALIVE_SECONDS))})`,
      })
      .where(
        and(
          eq(agentRuns.id, ref.runId),
          eq(agentRuns.orgId, ref.orgId),
          eq(agentRuns.pauseClaimToken, ref.token),
          eq(agentRuns.pauseClaimPhase, "sending"),
        ),
      )
      .returning({ id: agentRuns.id });
    return rows.length === 1;
  });
}

/** A `sending` lease kept alive while its sender waits for the runtime (keepPauseSendAlive). */
export type PauseSendKeeper = {
  /** Does the sender still hold the lease NOW? Waits for a renewal in flight to settle, then runs its own (one that
   *  started after this call), through the same one-at-a-time renewal as the ticks: true when it landed, false once
   *  a renewal was refused (and ever after). A database error, the statement bound's included, throws. */
  fence(): Promise<boolean>;
  /** Synchronous, never waits and never throws: true while the lease is known to have at least `ms` left, by this
   *  process's monotonic clock, counted from the moment before the fence's UPDATE or the last landed renewal was issued (so never
   *  later than the lease's end in the database); false once a renewal was refused. */
  holdsFor(ms: number): boolean;
  /** Stops the renewals and waits for a renewal in flight (at most one lease length). */
  stop(): Promise<void>;
};

/**
 * cinatra#5983 — keep a fenced send's short `sending` lease alive while its sender waits for the runtime. The fence
 * wrote the short lease (PauseFence.keptAlive) and starts this keeper in its compare-and-set (`onFenced`, with the
 * moment its UPDATE was issued), so the lease is short and renewed from the fence on: it renews every third of
 * PAUSE_SEND_KEEPALIVE_SECONDS, and the lease ends that long after the sender stopped renewing (its process ended, or
 * it hung).
 *
 * ONE renewal at a time, whoever asks (a tick, or the check after the reply): a tick that finds one in flight does
 * nothing, and `fence()` waits for it and then runs its own. So a renewal that blocks (for a pooled connection, which
 * the statement bound does not cover) never piles up connections. A refused renewal stops the timer, and every later
 * `fence()` and `holdsFor()` answer false; a renewal that throws (its statement bound, PAUSE_SEND_RENEWAL_TIMEOUT_MS,
 * included) is logged and tried again on the next tick, never read as a lost lease. Renewals that keep failing for
 * longer than the short lease let it run out while the sender is alive: a stop can then take the run, which clears the
 * claim; `holdsFor()` then answers false before a send, and the check after a reply is refused, so the reply reaches
 * no handler (the lost-lease road). `stop()` clears the timer and waits for a renewal in flight, bounded by one lease
 * length, so no renewal writes after the sender settled. The timer is unref'd: it never keeps a process alive. Used
 * only by the publish card's Allow (publish-decision-actions.ts).
 */
export function keepPauseSendAlive(
  ref: { readonly runId: string; readonly orgId: string; readonly token: string },
  authority: OrgWriteAuthority | undefined,
  fencedFrom: number,
): PauseSendKeeper {
  const leaseMs = PAUSE_SEND_KEEPALIVE_SECONDS * 1000;
  let lost = false;
  let stopped = false;
  // No later than the lease's end in the database: each moment is taken before the statement that reads its clock,
  // on this process's MONOTONIC clock (performance.now(): a wall-clock jump cannot make it optimistic).
  let heldUntil = fencedFrom + leaseMs;
  let inFlight: Promise<boolean> | null = null;
  /** The ONE renewal: never two at once (callers check `inFlight` first). */
  const renewNow = (): Promise<boolean> => {
    const issuedAt = performance.now();
    const renewal = (async () => {
      if (lost) return false;
      const ok = await renewPauseSend(ref, authority);
      if (ok) heldUntil = Math.max(heldUntil, issuedAt + leaseMs);
      else lost = true;
      return ok;
    })();
    inFlight = renewal;
    void renewal.then(
      () => undefined,
      () => undefined,
    ).finally(() => {
      if (inFlight === renewal) inFlight = null;
    });
    return renewal;
  };
  const timer = setInterval(() => {
    if (stopped || inFlight) return;
    renewNow().then(
      (ok) => {
        if (!ok) clearInterval(timer);
      },
      (err: unknown) => {
        console.warn(
          `[run-pause-claim] run=${ref.runId} the send lease could not be renewed (${err instanceof Error ? err.name : "error"}); retried on the next tick`,
        );
      },
    );
  }, Math.floor(leaseMs / 3));
  (timer as { unref?: () => void }).unref?.();
  return {
    fence: async () => {
      // A renewal in flight started before this question: wait for it, then ask again with a renewal of our own.
      while (inFlight) await inFlight.then(() => undefined, () => undefined);
      if (lost) return false;
      return renewNow();
    },
    holdsFor: (ms: number) => !lost && performance.now() + ms <= heldUntil,
    stop: async () => {
      stopped = true;
      clearInterval(timer);
      if (!inFlight) return;
      let bound: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        inFlight.then(() => undefined, () => undefined),
        new Promise<void>((resolve) => {
          bound = setTimeout(resolve, leaseMs);
          (bound as { unref?: () => void }).unref?.();
        }),
      ]);
      clearTimeout(bound);
    },
  };
}

/** Why a change request may not end the pause; the caller rolls its transaction back. */
export type PauseEndMarkRefusal =
  /** The run is not `pending_approval` (or there is no such run in this org). */
  | "pause-not-pending"
  /** A live `claimed` or `sending` lease: a resume holds the pause. */
  | "pause-held"
  /** The run waits at another task than the gate's. */
  | "pause-moved-on"
  /** The task the run waits at cannot be read (no latest-task record, or Redis failed). */
  | "pause-unverifiable";

/**
 * End the pause by a change request: the end mark (`changes_requested`, token
 * `cr:<generation>`, no expiry). It never expires; only a status change clears
 * it, so no claimer can resume this pause after the mark commits.
 *
 * It runs on the CALLER's transaction (spec-rev1 MF5): the caller opened it with
 * guardedRunWrite for this run's org, and the gate's compare-and-set and the
 * repair row commit or roll back with the mark. It locks the run row first and
 * reads it again under the lock:
 *   1. not `pending_approval` -> `pause-not-pending`;
 *   2. a live `claimed` or `sending` lease -> `pause-held` (an expired lease is
 *      overwritten by the mark, so its holder's fence and release find it gone);
 *   3. the end mark already set for the gate's task -> the same generation (a
 *      second record of the same pause); set for another task -> `pause-moved-on`;
 *   4. `a2a_task_id` names the gate's task -> the mark;
 *   5. otherwise the Redis latest-task record decides: the gate's task -> the
 *      mark rewrites the stale column (heal); another task -> `pause-moved-on`;
 *      none, or a Redis error -> `pause-unverifiable`.
 * The returned generation is the one the mark holds: the drain's stop is
 * conditioned on it. A database error throws.
 */
export async function markPauseChangesRequestedInTx(
  tx: GuardedRunTx,
  args: { readonly runId: string; readonly orgId: string; readonly gatePauseTaskId: string },
): Promise<{ readonly kind: "marked"; readonly generation: number } | { readonly kind: "refused"; readonly code: PauseEndMarkRefusal }> {
  if (typeof args.gatePauseTaskId !== "string" || args.gatePauseTaskId.length === 0) {
    throw new Error(`run-pause-claim: empty pause task id for run ${args.runId}`);
  }
  const refused = (code: PauseEndMarkRefusal) => ({ kind: "refused", code }) as const;
  const dtx = tx as unknown as typeof db;
  const rows = await dtx
    .select({
      status: agentRuns.status,
      generation: agentRuns.pauseGeneration,
      phase: agentRuns.pauseClaimPhase,
      live: sql<boolean | null>`${agentRuns.pauseClaimExpiresAt} > now()`,
      task: agentRuns.a2aTaskId,
    })
    .from(agentRuns)
    .where(and(eq(agentRuns.id, args.runId), eq(agentRuns.orgId, args.orgId)))
    .limit(1)
    .for("update");
  const row = rows[0];
  if (!row || row.status !== "pending_approval") return refused("pause-not-pending");
  const generation = typeof row.generation === "number" ? row.generation : Number(row.generation);
  if (!Number.isSafeInteger(generation) || generation < 0) {
    throw new Error(`run-pause-claim: unreadable pause generation for run ${args.runId}`);
  }
  if (row.phase === "changes_requested") {
    return row.task === args.gatePauseTaskId ? { kind: "marked", generation } : refused("pause-moved-on");
  }
  if (row.phase !== null) {
    if (row.phase !== "claimed" && row.phase !== "sending") {
      throw new Error(`run-pause-claim: unknown claim phase on run ${args.runId}`);
    }
    // An expiry that does not read as passed holds the pause (fail closed).
    if (row.live !== false) return refused("pause-held");
  }
  if (row.task !== args.gatePauseTaskId) {
    let latest: string | null;
    try {
      const { resolveLatestWayflowGateTaskId } = await import("@cinatra-ai/a2a");
      latest = await resolveLatestWayflowGateTaskId(args.runId);
    } catch {
      return refused("pause-unverifiable");
    }
    if (latest === null) return refused("pause-unverifiable");
    if (latest !== args.gatePauseTaskId) return refused("pause-moved-on");
  }
  const marked = await dtx
    .update(agentRuns)
    .set({
      a2aTaskId: args.gatePauseTaskId,
      pauseClaimToken: `cr:${generation}`,
      pauseClaimPhase: "changes_requested",
      pauseClaimExpiresAt: null,
    })
    .where(
      and(
        eq(agentRuns.id, args.runId),
        eq(agentRuns.orgId, args.orgId),
        eq(agentRuns.status, "pending_approval"),
        eq(agentRuns.pauseGeneration, generation),
      ),
    )
    .returning({ id: agentRuns.id });
  if (marked.length !== 1) {
    // The row is locked by this transaction; anything but its one row is not a mark.
    throw new Error(`run-pause-claim: the locked run ${args.runId} did not take the end mark`);
  }
  return { kind: "marked", generation };
}

/**
 * A pre-send step failed AND the claim could not be given back. Both errors are
 * kept; the lease frees itself at `expiresAt`. A caller surfaces this error; a
 * log line is never its only effect.
 */
export class PauseClaimReleaseError extends Error {
  /** The pre-send step's own failure. */
  readonly stepError: unknown;
  /** The failure of releasePauseClaim. */
  readonly releaseError: unknown;
  /** When the lease frees itself (the database clock's expiry). */
  readonly expiresAt: Date;

  constructor(args: { stepError: unknown; releaseError: unknown; expiresAt: Date }) {
    const describe = (e: unknown) => (e instanceof Error ? e.message : String(e));
    super(
      `the step before the send failed (${describe(args.stepError)}), and the claim on this pause could not be given back ` +
        `(${describe(args.releaseError)}); it frees itself at ${args.expiresAt.toISOString()}`,
    );
    this.name = "PauseClaimReleaseError";
    this.stepError = args.stepError;
    this.releaseError = args.releaseError;
    this.expiresAt = args.expiresAt;
  }
}

import "server-only";
import { randomUUID } from "node:crypto";
import { and, eq, sql, type SQL } from "drizzle-orm";
import type { OrgWriteAuthority, OrgWriteDb, OrgWriteTx } from "@cinatra-ai/org-write-kernel";
import { db } from "./db";
import { agentRuns } from "./schema";
import { guardedRunWrite, type GuardedRunTx } from "./org-write-run-seam";
import { PAUSE_CLAIM_LEASE_SECONDS, PAUSE_SEND_LEASE_SECONDS } from "./run-status";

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
// re-checked on the new row version (READ COMMITTED), so exactly one wins. The
// change request's end mark (`changes_requested`) never expires: only a status
// change clears it.
//
// A dead SENDER is the exception (cinatra#5983): its run is `running`, which no
// claimer takes. A sender that keeps its alive time (keepSenderAlive) is ended
// by the dead-sender sweep (run-dead-sender-sweep.ts) once that time is older
// than SENDER_ALIVE_STALE_SECONDS; the sweep takes the send over first
// (takeOverDeadSend), so every fenced write of the old sender fails after it.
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
  | {
      readonly kind: "claimed";
      readonly token: string;
      readonly generation: number;
      readonly expiresAt: Date;
      /** cinatra#6074: had the leg before this pause recorded its end when the claim landed? Read by the claim's own
       *  UPDATE: no leg starts between a claim and its fence, so it holds for the leg the fence starts. */
      readonly previousLegEnded: boolean;
    }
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
        .returning({ expiresAt: agentRuns.pauseClaimExpiresAt, legEndedAt: agentRuns.executionLegEndedAt });
      const expiresAt = won[0]?.expiresAt;
      if (won.length === 1 && expiresAt instanceof Date) {
        return { kind: "claimed", token, generation: ref.generation, expiresAt, previousLegEnded: won[0]!.legEndedAt != null };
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
          // cinatra#5983: this road keeps no alive time; an earlier send's time never stands for this one.
          pauseSendAliveAt: null,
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
 *  re-sent and no produced-review park is touched. The sender's alive time is
 *  cleared too, except after a failed send of a sender that keeps it
 *  (`sendFailed`): then it is set to the epoch, so the dead-sender sweep reads the
 *  send as ended with nobody handling its reply and ends the run at its next pass
 *  (cinatra#5983). A road that keeps no alive time (NULL) stays out of the sweep. */
async function clearOwnLease(
  ref: { readonly runId: string; readonly orgId: string; readonly token: string },
  phase: "claimed" | "sending",
  authority: OrgWriteAuthority | undefined,
  opts: (Pick<PauseClaimWriteOptions, "db"> & { readonly sendFailed?: boolean }) | undefined,
): Promise<boolean> {
  assertToken(ref.runId, ref.token);
  return guardedRunWrite(
    authority,
    { orgId: ref.orgId, runId: ref.runId, capability: "run.execute", db: opts?.db },
    async (tx) => {
      const dtx = tx as unknown as typeof db;
      const rows = await dtx
        .update(agentRuns)
        .set({
          pauseClaimToken: null,
          pauseClaimPhase: null,
          pauseClaimExpiresAt: null,
          pauseSendAliveAt:
            opts?.sendFailed === true
              ? sql`CASE WHEN ${agentRuns.pauseSendAliveAt} IS NULL THEN NULL ELSE 'epoch'::timestamptz END`
              : null,
        })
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
 * cinatra#5983: `sendFailed` after a send (or its handling) that threw: the run
 * may still be `running` with nobody to handle a reply, so a sender that kept its
 * alive time hands the run to the dead-sender sweep (see clearOwnLease).
 */
export async function settlePauseSend(
  ref: { readonly runId: string; readonly orgId: string; readonly token: string },
  authority: OrgWriteAuthority | undefined,
  opts?: Pick<PauseClaimWriteOptions, "db"> & { readonly sendFailed?: boolean },
): Promise<"settled" | "already-cleared"> {
  return (await clearOwnLease(ref, "sending", authority, opts)) ? "settled" : "already-cleared";
}

/** cinatra#5983: how often the keeper of a send writes that its sender is alive. */
export const SENDER_ALIVE_EVERY_MS = 100_000;

/**
 * cinatra#5983 — one write of the time at which the sender of a send showed it is alive: ONE guarded UPDATE that sets
 * `pause_send_alive_at` to the statement clock (clock_timestamp(), not the start of a transaction that waited for the
 * org lock), only while this token still has the row in phase `sending`. `gone` when it does not: a stop, the send's
 * own next status edge or the settle cleared the token (every status change clears it, seam rule 1). It writes no
 * other column; the send lease is not touched. A database error throws.
 */
async function writeSenderAlive(
  ref: { readonly runId: string; readonly orgId: string; readonly token: string },
  authority: OrgWriteAuthority | undefined,
  opts: Pick<PauseClaimWriteOptions, "db"> | undefined,
): Promise<"written" | "gone"> {
  assertToken(ref.runId, ref.token);
  return guardedRunWrite(
    authority,
    { orgId: ref.orgId, runId: ref.runId, capability: "run.execute", db: opts?.db },
    async (tx) => {
      const dtx = tx as unknown as typeof db;
      const rows = await dtx
        .update(agentRuns)
        .set({ pauseSendAliveAt: sql`clock_timestamp()` })
        .where(
          and(
            eq(agentRuns.id, ref.runId),
            eq(agentRuns.orgId, ref.orgId),
            eq(agentRuns.pauseClaimToken, ref.token),
            eq(agentRuns.pauseClaimPhase, "sending"),
          ),
        )
        .returning({ id: agentRuns.id });
      return rows.length === 1 ? "written" : "gone";
    },
  );
}

/**
 * cinatra#5983: an alive time older than this says the sender is dead: six writes of the keeper missed. A sender that
 * is only slow (a suspended process, a held row lock) and is taken for dead loses its send: the sweep takes the send
 * over (takeOverDeadSend), so every write of its late reply is refused by the send fence (run-send-fence.ts).
 */
export const SENDER_ALIVE_STALE_SECONDS = 600;

/**
 * cinatra#5983 — the row of a dead send, read in ONE place for the sweep's list and its take-over:
 *   - no token and the alive time at the epoch: the sender settled after its send threw (settlePauseSend
 *     `sendFailed`), and nobody handles a reply;
 *   - phase `sending`, an alive time older than SENDER_ALIVE_STALE_SECONDS, and not older than the fence of THIS send
 *     (the send lease's end minus its length): the time was written for the token that holds the send, by its fence or
 *     its keeper, never left over from an earlier send of the run (a row written before the fence cleared the time).
 * The status is checked by the caller.
 */
export function deadSendPredicate(): SQL {
  return sql`((${agentRuns.pauseClaimToken} IS NULL AND ${agentRuns.pauseSendAliveAt} = 'epoch'::timestamptz)
    OR (${agentRuns.pauseClaimPhase} = 'sending'
      AND ${agentRuns.pauseSendAliveAt} <= now() - make_interval(secs => ${sql.raw(String(SENDER_ALIVE_STALE_SECONDS))})
      AND ${agentRuns.pauseSendAliveAt} >= ${agentRuns.pauseClaimExpiresAt} - make_interval(secs => ${sql.raw(String(PAUSE_SEND_LEASE_SECONDS))})))`;
}

/** A send the dead-sender sweep took over: its own token, in phase `sending`. */
export type DeadSendTakeOver = { readonly kind: "taken"; readonly token: string } | { readonly kind: "alive" };

/**
 * cinatra#5983 — the dead-sender sweep takes over ONE send whose sender is dead: ONE guarded UPDATE that lands only
 * while the run is `running`, still holds the token the sweep read (`token`; null: the sender settled after its send
 * failed) and is still a dead send (deadSendPredicate, by the database clock). It writes the sweep's own token in
 * phase `sending`, starts the alive time at the statement clock and gives the send lease SENDER_ALIVE_STALE_SECONDS,
 * so a sweep that dies in turn leaves the run to a later pass and a stop lands once that lease ends. The status is not
 * touched.
 *
 * A fenced write of the old sender holds the row FOR SHARE while it checks the token, so this UPDATE waits for it and
 * then reads the row again (READ COMMITTED): a write of the keeper that landed in between makes the time fresh and the
 * take-over does not land (`alive`). Once it lands, every later fenced write of the old sender, its keeper's next write
 * and its settle find another token and write nothing. A database error throws.
 */
export async function takeOverDeadSend(
  ref: { readonly runId: string; readonly orgId: string; readonly token: string | null },
  authority: OrgWriteAuthority | undefined,
  opts?: PauseClaimWriteOptions,
): Promise<DeadSendTakeOver> {
  if (ref.token !== null) assertToken(ref.runId, ref.token);
  const token = opts?.token ?? randomUUID();
  assertToken(ref.runId, token);
  return guardedRunWrite(
    authority,
    { orgId: ref.orgId, runId: ref.runId, capability: "run.execute", db: opts?.db },
    async (tx) => {
      const dtx = tx as unknown as typeof db;
      const rows = await dtx
        .update(agentRuns)
        .set({
          pauseClaimToken: token,
          pauseClaimPhase: "sending",
          pauseClaimExpiresAt: leaseFromNow(SENDER_ALIVE_STALE_SECONDS),
          pauseSendAliveAt: sql`clock_timestamp()`,
        })
        .where(
          and(
            eq(agentRuns.id, ref.runId),
            eq(agentRuns.orgId, ref.orgId),
            eq(agentRuns.status, "running"),
            ref.token === null ? sql`${agentRuns.pauseClaimToken} IS NULL` : eq(agentRuns.pauseClaimToken, ref.token),
            deadSendPredicate(),
          ),
        )
        .returning({ id: agentRuns.id });
      return rows.length === 1 ? { kind: "taken", token } : { kind: "alive" };
    },
  );
}

/** A running keeper of a send's alive time. `stop` ends it; a write already in flight finishes on its own. */
export type SenderAliveKeeper = { stop(): void };

/**
 * cinatra#5983 — records, while the sender of a send that won its fence lives, that it is alive: one write at once
 * and then one every SENDER_ALIVE_EVERY_MS (writeSenderAlive, one atomic statement). At most one write is in flight: a
 * tick that finds one still pending does nothing, so a blocked write never stacks a second connection. A write
 * answered `gone` stops the keeper. A write that throws is logged and tried again at the next tick. No write has a
 * time limit of its own. The sender starts it right after its fence won and stops it before it settles; a sender that
 * dies takes its timer with it, so the time stops moving.
 *
 * The fence of the send starts the time (`keepsSenderAlive`, seam rule 3), so it always belongs to the token that
 * holds the send; every status change clears it. The dead-sender sweep reads it (run-dead-sender-sweep.ts). The send
 * lease that refuses a stop is unchanged (the day-long one of the fence).
 */
export function keepSenderAlive(
  ref: { readonly runId: string; readonly orgId: string; readonly token: string },
  authority: OrgWriteAuthority | undefined,
  opts?: Pick<PauseClaimWriteOptions, "db"> & {
    /** TEST-ONLY interval override (production writes every SENDER_ALIVE_EVERY_MS). */
    readonly everyMs?: number;
  },
): SenderAliveKeeper {
  assertToken(ref.runId, ref.token);
  let stopped = false;
  let inFlight = false;
  const tick = () => {
    if (stopped || inFlight) return;
    inFlight = true;
    writeSenderAlive(ref, authority, opts).then(
      (answer) => {
        if (answer === "gone") stop();
      },
      (err: unknown) => {
        console.warn(`[pause-claim] a sender-alive write of run ${ref.runId} failed; tried again at the next tick: ${err instanceof Error ? err.name : "error"}`);
      },
    ).finally(() => {
      inFlight = false;
    });
  };
  const timer = setInterval(tick, opts?.everyMs ?? SENDER_ALIVE_EVERY_MS);
  timer.unref?.();
  function stop(): void {
    stopped = true;
    clearInterval(timer);
  }
  tick();
  return { stop };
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
): Promise<{ readonly kind: "mark-written"; readonly generation: number } | { readonly kind: "refused"; readonly code: PauseEndMarkRefusal }> {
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
    return row.task === args.gatePauseTaskId ? { kind: "mark-written", generation } : refused("pause-moved-on");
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
  return { kind: "mark-written", generation };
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

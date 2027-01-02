// ---------------------------------------------------------------------------
// Canonical agent-run status-transition primitive (extracted from store.ts,
// cinatra#1939 wave 2 file-size ratchet).
// ---------------------------------------------------------------------------
//
// `transitionRunStatus` — the single entry point for every agent_runs.status
// change — together with its two CAS/meta primitives
// (updateAgentRunStatusConditional, updateAgentRunStatus) and the per-dispatch
// bookkeeping type. Moved verbatim from packages/agents/src/store.ts (the
// wave-2 org-write-seam restructure) so the transition primitive has a home
// independent of the persistence hub; store.ts re-exports every symbol below so
// its public `./store` surface is unchanged for existing importers and for
// `vi.mock("../store")` in tests.
//
// The ONLY store.ts dependency is the `AgentRunRecord` TYPE (an `import type`,
// erased at build) — there is no runtime import of ./store, so no module-init
// cycle. Every other dependency is imported from its SOURCE module.
// ---------------------------------------------------------------------------
import { expireRunStream } from "@cinatra-ai/a2a";
import type { InterruptEvent } from "@cinatra-ai/agent-ui-protocol";
import { and, eq, isNull, sql, type SQL } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import type { OrgWriteAuthority, OrgWriteCapability, OrgWriteDb, OrgWriteTx } from "@cinatra-ai/org-write-kernel";
// cinatra#1940 P1 (Decision 4): the per-run, epoch-agnostic lease-settle shape,
// folded into the terminal transaction so status + lease settlement commit as
// one guarded tx. `orgWriteLeaseSchemaName` is the same lease-schema resolver
// the run-write seam already consults (already in this module's transitive
// graph via ./org-write-run-seam — a direct import here adds no new graph edge).
import { settleLeaseForRunStatement } from "@cinatra-ai/org-write-kernel";
// cinatra#1940 P4: the lease-expiry finalizer's phase-2 fenced settle. It
// consumes wave-3's `guardOrgLifecycleMutation` (never forks it) and the
// kernel's own in-fence re-verify shape + `rowsOf` result helper.
import { guardOrgLifecycleMutation, expiredLeaseForUpdateStatement, rowsOf } from "@cinatra-ai/org-write-kernel";
import { orgWriteLeaseSchemaName } from "@/lib/org-write/schema-name";
// The finalizer's sole minting module (kept OUT of agent-run-authority-mint.ts
// so its audit domain stays disjoint from normal run dispatch — see that
// module's own comment). Same host-import posture as `orgWriteLeaseSchemaName`
// above — packages/agents already reaches into src/lib/org-write/* directly.
import { mintLeaseExpiryFinalizerAuthority } from "@/lib/org-write/lease-expiry-authority-mint";
import { db } from "./db";
import { agentRunPublishDecisions, agentRuns, agentRunWaitingConversations } from "./schema";
import { dispatchRunWaitTransition } from "./run-wait-notifier"; // #1559/E9: zero-dep leaf seam
import { LEGAL_TRANSITIONS, TERMINAL_RUN_STATUSES, RunTransitionError, PAUSE_SEND_LEASE_SECONDS, WAITING_CONVERSATION_MAX_AGE_DAYS } from "./run-status";
import type { AgentRunStatus, PauseFence, PauseEndMark, SendFence } from "./run-status";
import { settleRunLogExpiry } from "./run-log-expiry";
import { assertSendFence, sendFenceLost, sendFenceHolds } from "./run-send-fence";
// cinatra#1939 wave 2 — the agent-run org-write seam. transitionRunStatus runs
// its CAS + delegated meta write inside guardOrgMutation's org-locked
// transaction; the required `authority` param is the compile-time ratchet that
// forces every caller to thread a host-minted authority in the SAME commit.
import { guardedRunWrite, AgentRunOrgWriteAuthorityError, type GuardedRunTx } from "./org-write-run-seam";
// cinatra#1893 (epic #1883 A5): terminal-success-with-derivation-outbox seam
// (file-size ratchet #1893); transitionRunStatus delegates its `derivationOutbox`
// branch here (option type re-used in the unchanged public signature).
import { transitionRunToCompletedWithDerivationOutbox, type DerivationOutboxCapture } from "./run-terminal-derivation-outbox";
// The AgentRunRecord shape stays in ./store (the persistence hub); imported as a
// TYPE only (erased) for updateAgentRunStatus's `patch` — no runtime ./store dep.
import type { AgentRunRecord } from "./store";
import type { WithheldTerminal } from "./run-produced-review-hold";

export async function updateAgentRunStatus(
  id: string,
  status: string,
  patch: Partial<AgentRunRecord> | undefined,
  tx: GuardedRunTx,
): Promise<void> {
  // unified terminal-status detection via TERMINAL_RUN_STATUSES
  // (defined below). This was once a local `terminalStatuses` array;
  // unifying prevents drift if a new terminal state is ever added.
  const isTerminal = TERMINAL_RUN_STATUSES.has(status as AgentRunStatus);
  const updates: Partial<typeof agentRuns.$inferInsert> = { status };

  if (isTerminal) {
    updates.completedAt = new Date();
  }

  if (patch?.stepResults !== undefined) {
    updates.stepResults = JSON.stringify(patch.stepResults);
  }
  // THE PARK RIDES THE STATUS EDGE (cinatra#3046, fix leg 12). It is written and
  // cleared HERE, inside transitionRunStatus's guarded transaction, so the park
  // and the status it is a park in are ONE commit — a reader can never see a
  // parked status with no park, or a terminal status still carrying one. The
  // value is already JSON-as-text (the column's storage), so it is passed
  // through, not re-serialised; `null` is the explicit clear the release writes.
  if (patch?.producedReviewPark !== undefined) {
    updates.producedReviewPark = patch.producedReviewPark;
  }
  if (patch?.error !== undefined) {
    updates.error = patch.error;
  }
  if (patch?.startedAt !== undefined) {
    updates.startedAt = patch.startedAt ?? undefined;
  }

  // cinatra#1939 wave 2: DB-ONLY, and REQUIRED to run inside transitionRunStatus's
  // guarded transaction on the passed `tx` (no `?? db` fallback — the org-write
  // seam is the only supplier, so the un-guarded API is closed). The terminal
  // Redis Streams TTL sweep (`expireRunStream`) that used to fire here is
  // relocated to transitionRunStatus's POST-COMMIT side-effects: no non-
  // transactional side-effect runs inside the guard, and the "single terminal
  // hook" invariant is preserved one level up (all status changes flow through
  // transitionRunStatus). The tx is cast to the drizzle surface (kernel hands
  // back its minimal contract type; the runtime tx is the real drizzle tx).
  const dtx = tx as unknown as typeof db;
  await dtx.update(agentRuns).set(updates).where(eq(agentRuns.id, id));
}

/**
 * THE PARK IS CLEARED ON EVERY EXIT FROM THE PARKED STATUS (cinatra#3046, fix
 * leg 12, convergence round).
 *
 * The park is written with the `pending_approval` edge and cleared by
 * `releaseHeldRun` with the terminal write it owes. But `pending_approval` has
 * FIVE legal exits, and the release is only one of them: a parked run can be
 * STOPPED (`agent_run_stop`), RESUMED (`->running`), FAILED, or terminalised by
 * the resume path — and each of those left the park's column, and the legacy
 * marker inside `step_results`, exactly where they were. A run stopped while
 * parked and then re-driven would reach an ORDINARY approval carrying a stale
 * park: the route would call that ordinary question a produced-review park, the
 * sweep would select it, and the release could land the OLD attempt's withheld
 * terminal write on the NEW one.
 *
 * So the exit clears it, at the SAME seam and inside the SAME guarded
 * transaction as the status edge that leaves the park — both halves together, so
 * the column-first reader and the legacy-marker fallback can never disagree
 * about a run that is no longer parked. It is a no-op on the release (which has
 * already written the cleared halves in this very transaction) and on every
 * ordinary `pending_approval` exit that never carried a park.
 */
async function clearProducedReviewParkOnExit(
  tx: GuardedRunTx,
  runId: string,
  orgId: string,
): Promise<ClearedProducedReviewPark | null> {
  // Dynamic, and deliberately: run-produced-review-hold imports this module for
  // `transitionRunStatus`, so a static edge back would close a module-init
  // cycle. Same posture as the `./agent-run-serde` dispatch-guard import above.
  const { readWithheldTerminal, stripWithheldTerminal } = await import(
    "./run-produced-review-hold"
  );
  const dtx = tx as unknown as typeof db;
  const [row] = await dtx
    .select({ stepResults: agentRuns.stepResults, producedReviewPark: agentRuns.producedReviewPark })
    .from(agentRuns)
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.orgId, orgId)))
    .limit(1);
  if (!row) return null;
  const updates: Partial<typeof agentRuns.$inferInsert> = {};
  if (row.producedReviewPark !== null && row.producedReviewPark !== undefined) {
    updates.producedReviewPark = null;
  }
  // The column is TEXT: both readers below take the parsed array, and handing
  // them the raw string answers "no marker" about a row that has one (and would
  // strip a payload to nothing if it ever wrote). Parsed once, here.
  const parsedSteps: unknown = typeof row.stepResults === "string"
    ? (() => {
        try {
          return JSON.parse(row.stepResults as string);
        } catch {
          return null;
        }
      })()
    : row.stepResults;
  const withheldTerminal = Array.isArray(parsedSteps) ? readWithheldTerminal(parsedSteps) : null;
  if (withheldTerminal !== null) {
    updates.stepResults = JSON.stringify(stripWithheldTerminal(parsedSteps));
  }
  // Nothing to clear is the common case — an ordinary approval that was never a
  // park pays one read and no write.
  if (Object.keys(updates).length === 0) return null;
  await dtx
    .update(agentRuns)
    .set(updates)
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.orgId, orgId)));
  // What this exit cleared, so a gate claim that is put back can restore it
  // (cinatra#3745, restoreProducedReviewParkInTx).
  return {
    producedReviewPark: updates.producedReviewPark === null ? (row.producedReviewPark as string) : null,
    withheldTerminal,
  };
}

/** The produced-review park one exit from `pending_approval` cleared (cinatra#3745). */
export type ClearedProducedReviewPark = {
  /** The park's own column as it was (JSON-as-text), or null when the row had none. */
  producedReviewPark: string | null;
  /** The legacy marker stripped from `step_results`, or null when the row had none. */
  withheldTerminal: WithheldTerminal | null;
};

/**
 * PUT BACK A PARK THAT A RELEASED GATE CLAIM CLEARED (cinatra#3745).
 *
 * A gate claim (`pending_approval -> running`) is an exit from the parked status,
 * so it clears the produced-review park above. When the claim is then released
 * (`running -> pending_approval`, nothing was sent), the gate goes back the way it
 * was found: in the release's own transaction, the column is written back and
 * the marker is attached again, each only when the row does not carry one now (a
 * park written since then is kept: first writer wins, as in the hold).
 */
async function restoreProducedReviewParkInTx(
  tx: GuardedRunTx,
  runId: string,
  orgId: string,
  park: ClearedProducedReviewPark,
): Promise<void> {
  const { attachWithheldTerminal, readWithheldTerminal } = await import("./run-produced-review-hold");
  const dtx = tx as unknown as typeof db;
  const [row] = await dtx
    .select({ stepResults: agentRuns.stepResults, producedReviewPark: agentRuns.producedReviewPark })
    .from(agentRuns)
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.orgId, orgId)))
    .limit(1);
  if (!row) return;
  const updates: Partial<typeof agentRuns.$inferInsert> = {};
  if (park.producedReviewPark !== null && (row.producedReviewPark === null || row.producedReviewPark === undefined)) {
    updates.producedReviewPark = park.producedReviewPark;
  }
  if (park.withheldTerminal !== null) {
    let steps: unknown = row.stepResults;
    if (typeof steps === "string") {
      try {
        steps = JSON.parse(steps);
      } catch {
        steps = null;
      }
    }
    const current = Array.isArray(steps) ? steps : [];
    if (readWithheldTerminal(current) === null) {
      updates.stepResults = JSON.stringify(attachWithheldTerminal(current, park.withheldTerminal));
    }
  }
  if (Object.keys(updates).length === 0) return;
  await dtx
    .update(agentRuns)
    .set(updates)
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.orgId, orgId)));
}

/**
 * Atomically transition an agent run's status from a specific expected
 * state to a new state. Returns true if exactly one row was updated
 * (i.e. the previous status matched), false otherwise.
 *
 * This is the compare-and-swap primitive that triggerAgentRun uses to
 * guarantee that two concurrent "Run" clicks cannot both enqueue a job:
 * only the first request whose UPDATE matches `pending_input` succeeds.
 */
export async function updateAgentRunStatusConditional(
  id: string,
  expectedStatus: string,
  nextStatus: string,
  dispatch: AgentRunDispatchFields | undefined,
  orgId: string,
  tx: GuardedRunTx,
  pause?: PauseSeamFields,
  gate?: ResumeGateIdentity,
  runningAttempt?: string,
  resetGeneration?: number,
  attemptGeneration?: number,
  /** cinatra#5961: called with the number of the leg a won edge into `running`
   *  started. The guarded transaction may still roll back after it; a caller
   *  uses the number only once the transition returned. */
  onLegStarted?: (leg: number) => void,
): Promise<boolean> {
  assertPauseSeamFields(id, expectedStatus, nextStatus, pause);
  if (expectedStatus === "pending_approval" && nextStatus === "running" && pause?.pauseFence === undefined) {
    throw new Error(`updateAgentRunStatusConditional: pending_approval→running requires pauseFence on run ${id}`);
  }
  // cinatra#1937: a queued→running CAS IS a dispatch — it stamps per-dispatch
  // bookkeeping ATOMICALLY with the status flip at the deepest layer, so no
  // caller can bypass it and `running` rows never carry stale attempt ids.
  const isDispatchTransition = expectedStatus === "queued" && nextStatus === "running";
  if (isDispatchTransition && !dispatch) {
    throw new Error(
      `updateAgentRunStatusConditional: queued→running for run ${id} requires dispatch fields (executionAttemptId; the deadline is computed in SQL)`,
    );
  }
  // Inverse guard: dispatch bookkeeping belongs ONLY to the dispatch edge.
  if (!isDispatchTransition && dispatch) {
    throw new Error(
      `updateAgentRunStatusConditional: dispatch fields supplied for non-dispatch transition ${expectedStatus}→${nextStatus} on run ${id}`,
    );
  }
  // cinatra#1939 wave 2: runs inside transitionRunStatus's guarded transaction on
  // the passed `tx` (cast to the drizzle surface). The CAS `WHERE` is ORG-SCOPED
  // (`AND org_id = orgId`, G1 Finding F): a mismatched-org runId returns 0 rows →
  // `stale_from_status` (fail-closed) instead of mutating another org's row under
  // org A's lock + permit. Dispatch bookkeeping (set clause) unchanged.
  const dtx = tx as unknown as typeof db;
  if (
    (expectedStatus === "running" && nextStatus === "pending_approval") ||
    (expectedStatus === "pending_approval" && nextStatus === "running")
  ) {
    await tx.execute(
      sql`SELECT id FROM ${agentRuns} WHERE id = ${id} AND org_id = ${orgId} FOR NO KEY UPDATE`,
    );
  }
  // Reopening a question passes through running without dispatching work.
  const startsLeg = nextStatus === "running" && !dispatch?.startsNoLeg;
  const result = await dtx
    .update(agentRuns)
    .set({
      status: nextStatus,
      ...(dispatch
        ? {
            executionAttemptId: dispatch.attemptId,
            // DB clock: the row's own timeout (COALESCE default 24h) from now().
            executionDeadlineAt: sql`now() + make_interval(secs => COALESCE(${agentRuns.timeoutSeconds}, 86400))`,
            humanWaitAttemptId: null, // #1938: a fresh dispatch drops any wait marker
            // cinatra#3062: THE START STAMP IS PART OF THE DISPATCH BOOKKEEPING.
            // `started_at` is the fact "this run has executed" — the one fact that
            // tells the two producers of `pending_approval` apart (the pre-execution
            // setup interrupt, versus an interrupt raised mid-flight), which the
            // status string cannot. It is stamped HERE, in the same CAS as the
            // status flip and the attempt id, for exactly the reason the attempt id
            // is: this is the deepest layer, so no dispatching caller can bypass it
            // and no `running` row can carry a missing stamp. Every dispatch used to
            // leave the column NULL unless a caller happened to pass one, so the
            // only rows that ever carried a stamp were the synthetic content-editor
            // carrier's — and a run interrupted mid-flight was indistinguishable
            // from one parked before it ever ran. COALESCE, never a bare `now()`:
            // a re-dispatch keeps the run's FIRST start, and a reset that cleared
            // the column (`clearAgentRunFailureMetadata`) legitimately re-stamps.
            startedAt: sql`COALESCE(${agentRuns.startedAt}, now())`,
            // cinatra#4150: the publish rows of the plan THIS dispatch runs, when the dispatcher states them; a dispatch
            // that states none (a resume of the same flow) keeps the rows of the attempt it continues.
            ...(dispatch.publishRows !== undefined ? { dispatchPublishRows: dispatch.publishRows } : {}),
          }
        : {}),
      // cinatra#1938: durable in-attempt wait marker (rationale on the agent_runs
      // column). running→pending_approval stamps the attempt id; else clears.
      ...(nextStatus === "pending_approval"
        ? { humanWaitAttemptId: expectedStatus === "running" ? sql`${agentRuns.executionAttemptId}` : null }
        : {}),
      // cinatra#7240: the time a run waits for a person is not working time. The
      // edge into the wait saves the seconds the attempt has left; the claimed
      // answer sets the deadline from them and clears them, in this one UPDATE,
      // so a second answer (it loses the CAS) adds nothing. No saved seconds, or
      // a wait of another attempt: no deadline, which every reader refuses.
      // Lock first because UPDATE computes its values before waiting for the
      // row and keeps them if the holder only locked it. clock_timestamp()
      // reads the time after the wait. now() gives the transaction start.
      // Zero seconds would give a deadline after this transaction's own now().
      executionSecondsLeft: expectedStatus === "running" && nextStatus === "pending_approval"
        ? sql`GREATEST(EXTRACT(EPOCH FROM (${agentRuns.executionDeadlineAt} - clock_timestamp())), 0)::double precision`
        : null,
      ...(expectedStatus === "pending_approval" && nextStatus === "running"
        ? { executionDeadlineAt: sql`CASE WHEN ${agentRuns.humanWaitAttemptId} = ${agentRuns.executionAttemptId}
              AND ${agentRuns.executionSecondsLeft} > 0
              THEN clock_timestamp() + make_interval(secs => ${agentRuns.executionSecondsLeft}) END` }
        : {}),
      ...pauseClaimSet(nextStatus, pause),
      // cinatra#4150: a retry's reset starts a new attempt: the generation it read, plus 1.
      ...(resetGeneration !== undefined ? { resetGeneration: resetGeneration + 1 } : {}),
      // cinatra#5961: every edge into `running` that starts work starts a leg of
      // the run's execution. Its number is raised here, in the CAS itself, and the
      // record that the previous leg ended is cleared, so no leg starts without both.
      ...(startsLeg
        ? { executionLeg: sql`COALESCE(${agentRuns.executionLeg}, 0) + 1`, executionLegEndedAt: null }
        : {}),
    })
    .where(
      and(
        eq(agentRuns.id, id),
        eq(agentRuns.status, expectedStatus),
        eq(agentRuns.orgId, orgId),
        ...pauseClaimWhere(nextStatus, pause),
        // cinatra#3745: a gate claim or release is bound to the gate its caller read
        // (the A2A task the run paused on, in its execution attempt), and an edge of
        // a claimed resume leg to that leg, not only to the status. A later gate
        // differs because handleWayflowTaskState writes each answer's task id
        // before the run can park at that answer and, from `running`, stops when
        // that write fails. On the resume delivery (from `pending_approval`, no
        // claim) the write stays best effort: a failed write leaves the earlier
        // gate's id on a run parked at the later gate, and a claim of it wins.
        ...(gate
          ? [
              eq(agentRuns.a2aTaskId, gate.a2aTaskId),
              gate.executionAttemptId === null
                ? isNull(agentRuns.executionAttemptId)
                : eq(agentRuns.executionAttemptId, gate.executionAttemptId),
            ]
          : []),
        // cinatra#3745: an edge out of `running` bound to one execution attempt.
        ...(runningAttempt !== undefined ? [eq(agentRuns.executionAttemptId, runningAttempt)] : []),
        // cinatra#4150: a reset lands only on the attempt its caller read.
        ...(resetGeneration !== undefined ? [eq(agentRuns.resetGeneration, resetGeneration)] : []),
        // cinatra#4762: an edge of one attempt lands only while the run is still at that attempt's generation.
        ...(attemptGeneration !== undefined ? [eq(agentRuns.resetGeneration, attemptGeneration)] : []),
      ),
    )
    .returning({ id: agentRuns.id, executionLeg: agentRuns.executionLeg });
  // cinatra#5961: the leg this edge started, handed to the caller that drives it.
  if (result.length === 1 && startsLeg && onLegStarted) {
    onLegStarted(Number(result[0]!.executionLeg));
  }
  return result.length === 1;
}

/**
 * cinatra#5961 — record that the handling of leg `leg` of run `runId` has ended:
 * the runtime answered its task in a final state (`taskStateEndsExecutionLeg`)
 * and the leg's handler returned, its produced work written and its status move
 * decided (work it started without awaiting, such as the skill autosave, is not
 * covered; see the column comment in ./schema.ts). ONE caller only: the
 * leg handler in execution.ts, for the worker's first dispatch and the three resume
 * roads on which one handler runs per leg (see the column comment in ./schema.ts). Written only while `execution_leg` is still `leg`, so
 * it never marks a later leg, and cleared again by the next edge into `running`. A retry sets the run back without a
 * new leg, so the run must also still be at `attemptGeneration`, the reset generation the leg belongs to.
 * The time is the database clock when this UPDATE runs (`clock_timestamp()`),
 * not the start of the guarded transaction. Best-effort: a failure is logged and
 * leaves the record empty, which reads as "not verifiably ended"; it never fails
 * the leg. The repair completer reads the record (`runExecutionIsOver`,
 * ./run-status.ts).
 */
export async function recordExecutionLegEnded(
  input: { runId: string; orgId: string; leg: number; attemptGeneration: number },
  authority: OrgWriteAuthority | undefined,
): Promise<boolean> {
  const { runId, orgId, leg, attemptGeneration } = input;
  try {
    let written = false;
    await guardedRunWrite(authority, { orgId, runId, capability: "run.execute" }, async (guardedTx) => {
      const dtx = guardedTx as unknown as typeof db;
      const rows = await dtx
        .update(agentRuns)
        .set({ executionLegEndedAt: sql`clock_timestamp()` })
        .where(and(eq(agentRuns.id, runId), eq(agentRuns.orgId, orgId), eq(agentRuns.executionLeg, leg),
          eq(agentRuns.resetGeneration, attemptGeneration)))
        .returning({ id: agentRuns.id });
      written = rows.length === 1;
    });
    return written;
  } catch (err) {
    console.warn(
      `[run-transition] run ${runId}: the end of execution leg ${leg} was not recorded (${err instanceof Error ? err.name : typeof err})`,
    );
    return false;
  }
}

// ---------------------------------------------------------------------------
// THE PAUSE CLAIM RULES OF THE STATUS SEAM (cinatra#4245)
// ---------------------------------------------------------------------------
//
// A run paused at `pending_approval` carries a generation-stamped lease on its
// own row (core__0126; the claim writers are ./run-pause-claim). The rules sit in
// the ONE status compare-and-set, so no status writer that goes through it can
// skip them:
//   1. every status change clears the claim (token, phase, expiry) and the
//      sender's alive time (cinatra#5983), except the fence (rule 3);
//   2. every entry into `pending_approval` raises `pause_generation` by 1, and
//      writes `a2a_task_id` when the caller names the pause's task;
//   3. the fence: `pending_approval → running` requires `pauseFence` and lands
//      only under the live `claimed` lease of that token at that generation; it
//      sets the phase `sending`, raises the generation by 1, keeps the token
//      and sets the send lease; it starts the sender's alive time when the
//      sender keeps it (`keepsSenderAlive`) and clears it otherwise (cinatra#5983);
//   4. no `→ stopped` edge lands while a live `sending` lease holds the row
//      (transitionRunStatus then throws `pause_resume_in_flight`), except the
//      stop of the sender that owns the lease: its `sendFence` names the token
//      the row must hold (cinatra#5983);
//   5. `pauseEndMark` on `→ stopped` lands only while the pause carries the
//      change-request end mark at that generation.
// Every expiry is compared with the database clock (`now()`). The other inline
// status writers (the setup resume, the derivation-outbox delegate) apply rule
// 1 themselves.

/** The control fields of the pause claim rules. None is a column. */
export type PauseSeamFields = {
  /** Rule 3: legal only on `pending_approval → running`. */
  readonly pauseFence?: PauseFence;
  /** Rule 5: legal only on `→ stopped`. */
  readonly pauseEndMark?: PauseEndMark;
  /** Rule 2: the pause's A2A task id, legal only on `→ pending_approval`. */
  readonly pauseTaskId?: string;
  /** cinatra#5983: an edge out of `running` that handles a sender's reply lands only while the run still holds that
   *  sender's token in phase `sending` (run-send-fence.ts). Legal only on an edge out of `running`. */
  readonly sendFence?: SendFence;
};

/** A misplaced control field is a programmer error, as the dispatch guard's. */
function assertPauseSeamFields(
  id: string,
  expectedStatus: string,
  nextStatus: string,
  pause: PauseSeamFields | undefined,
): void {
  if (!pause) return;
  if (pause.pauseFence !== undefined) {
    if (!(expectedStatus === "pending_approval" && nextStatus === "running")) {
      throw new Error(
        `updateAgentRunStatusConditional: pauseFence supplied for ${expectedStatus}→${nextStatus} on run ${id}; it is legal only on pending_approval→running`,
      );
    }
    const { token, generation } = pause.pauseFence;
    if (typeof token !== "string" || token.length === 0 || !Number.isSafeInteger(generation) || generation < 0) {
      throw new Error(`updateAgentRunStatusConditional: malformed pauseFence on run ${id}`);
    }
  }
  if (pause.pauseEndMark !== undefined) {
    if (nextStatus !== "stopped") {
      throw new Error(
        `updateAgentRunStatusConditional: pauseEndMark supplied for ${expectedStatus}→${nextStatus} on run ${id}; it is legal only on a →stopped edge`,
      );
    }
    const { generation } = pause.pauseEndMark;
    if (!Number.isSafeInteger(generation) || generation < 0) {
      throw new Error(`updateAgentRunStatusConditional: malformed pauseEndMark on run ${id}`);
    }
  }
  if (pause.sendFence !== undefined) {
    if (expectedStatus !== "running") {
      throw new Error(
        `updateAgentRunStatusConditional: sendFence supplied for ${expectedStatus}→${nextStatus} on run ${id}; it is legal only on an edge out of running`,
      );
    }
    assertSendFence(id, pause.sendFence);
  }
  if (pause.pauseTaskId !== undefined) {
    if (nextStatus !== "pending_approval") {
      throw new Error(
        `updateAgentRunStatusConditional: pauseTaskId supplied for ${expectedStatus}→${nextStatus} on run ${id}; it is legal only on a →pending_approval edge`,
      );
    }
    if (typeof pause.pauseTaskId !== "string" || pause.pauseTaskId.length === 0) {
      throw new Error(`updateAgentRunStatusConditional: empty pauseTaskId on run ${id}`);
    }
  }
}

/** Rules 1-3: the claim and generation columns the compare-and-set writes. */
function pauseClaimSet(
  nextStatus: string,
  pause: PauseSeamFields | undefined,
): PgUpdateSetSource<typeof agentRuns> {
  if (pause?.pauseFence) {
    return {
      pauseClaimPhase: "sending",
      pauseGeneration: sql`${agentRuns.pauseGeneration} + 1`,
      pauseClaimExpiresAt: sql`now() + make_interval(secs => ${sql.raw(String(PAUSE_SEND_LEASE_SECONDS))})`,
      // cinatra#5983: the alive time belongs to THIS token's send: started here for a sender that keeps it, else
      // cleared, so an earlier send's time never stands for this one.
      pauseSendAliveAt: pause.pauseFence.keepsSenderAlive === true ? sql`clock_timestamp()` : null,
    };
  }
  return {
    pauseClaimToken: null,
    pauseClaimPhase: null,
    pauseClaimExpiresAt: null,
    pauseSendAliveAt: null,
    ...(nextStatus === "pending_approval"
      ? {
          pauseGeneration: sql`${agentRuns.pauseGeneration} + 1`,
          ...(pause?.pauseTaskId !== undefined ? { a2aTaskId: pause.pauseTaskId } : {}),
        }
      : {}),
  };
}

/** Rules 3-5: the claim predicates the compare-and-set adds to its WHERE. */
function pauseClaimWhere(nextStatus: string, pause: PauseSeamFields | undefined): SQL[] {
  const where: SQL[] = [];
  if (pause?.pauseFence) {
    where.push(
      sql`${agentRuns.pauseClaimToken} = ${pause.pauseFence.token}`,
      sql`${agentRuns.pauseClaimPhase} = 'claimed'`,
      sql`${agentRuns.pauseGeneration} = ${pause.pauseFence.generation}`,
      sql`${agentRuns.pauseClaimExpiresAt} > now()`,
    );
  }
  if (nextStatus === "stopped" && !pause?.sendFence) {
    // NULL-safe: a row with no claim has phase NULL, and `NOT (NULL AND x)`
    // would be NULL and refuse every ordinary stop.
    where.push(sql`(${agentRuns.pauseClaimPhase} IS DISTINCT FROM 'sending' OR ${agentRuns.pauseClaimExpiresAt} <= now())`);
  }
  if (pause?.sendFence) where.push(...sendFenceHolds(pause.sendFence));
  if (pause?.pauseEndMark) {
    where.push(
      sql`${agentRuns.pauseClaimPhase} = 'changes_requested'`,
      sql`${agentRuns.pauseGeneration} = ${pause.pauseEndMark.generation}`,
    );
  }
  return where;
}

/** After a lost `→ stopped` compare-and-set, inside the same transaction: does a
 *  live `sending` lease hold the row (rule 4)? Any other state is a stale read. */
async function heldBySend(tx: GuardedRunTx, runId: string, orgId: string): Promise<boolean> {
  const result = await tx.execute(
    sql`SELECT (${agentRuns.pauseClaimPhase} = 'sending' AND ${agentRuns.pauseClaimExpiresAt} > now()) AS live FROM ${agentRuns} WHERE ${agentRuns.id} = ${runId} AND ${agentRuns.orgId} = ${orgId}`,
  );
  return rowsOf(result)[0]?.live === true;
}

/** Per-dispatch bookkeeping stamped by the queued→running CAS (cinatra#1937). */
export type AgentRunDispatchFields = {
  /** Fresh per-dispatch id — mint with crypto.randomUUID() at each dispatch. */
  attemptId: string;
  /** cinatra#3745: a resume's dispatch carries the run's bound step-tool graph to `attemptId` in THIS transaction (carryRunStepToolPolicyInTx). */
  carryBoundStepToolPolicy?: true;
  /** The edge reopens a question and dispatches nothing: the record of the last leg stays. */
  startsNoLeg?: true;
  /** cinatra#4150: the publish rows map of the template object this dispatch runs, as JSON text (agent_runs.dispatch_publish_rows). */
  publishRows?: string;
};

/**
 * Settle (revoke) EVERY archive lease a run holds, on the caller's ALREADY-OPEN
 * guarded transaction — cinatra#1940 P1 (Decision 4, the terminal-tx fold).
 *
 * Runs on `tx` right after the status CAS + delegated meta write, so status +
 * meta + (derivation-outbox) + LEASE SETTLEMENT commit as ONE guarded
 * transaction: a CAS/meta failure rolls the settle back with them (the lease
 * row survives → the lease-expiry finalizer settles it later), and an in-window
 * completion under an archived org leaves zero lingering lease residue.
 * Epoch-agnostic per-run DELETE (see settleLeaseForRunStatement); on the
 * `org_archive_lease` table which is EMPTY except under archive, so this is a
 * measurable-zero indexed DELETE on the hot path for active orgs.
 *
 * Shared by BOTH transitionRunStatus branches: the plain terminal path calls it
 * directly; the derivationOutbox delegate receives it THREADED (avoiding a
 * run-transition ⇄ run-terminal-derivation-outbox import cycle) and calls it on
 * the same guarded tx. The tx exposes the kernel's minimal `.execute()` surface
 * (the same one guardOrgMutation runs the lease probe through).
 */
async function settleLeaseInTx(
  tx: GuardedRunTx,
  orgId: string,
  runId: string,
  keepPausedTask = false,
): Promise<void> {
  await tx.execute(
    settleLeaseForRunStatement({ schema: orgWriteLeaseSchemaName(), orgId, runId }),
  );
  // cinatra#5989: an ended or stopped run waits no longer; its kept conversation goes in the same transaction. Only a run
  // stopped at an unanswered question keeps the one of that question: Resume can open it again (cinatra#7462).
  const schema = sql.identifier(orgWriteLeaseSchemaName());
  const stale = keepPausedTask ? sql`AND NOT EXISTS (
    SELECT 1 FROM ${schema}.agent_runs r WHERE r.id = w.run_id AND r.org_id = w.org_id
      AND r.a2a_task_id = w.task_id AND r.a2a_context_id = w.context_id
      AND NOT EXISTS (
        SELECT 1 FROM ${schema}.agent_run_hitl_prompts p
        WHERE p.run_id = w.run_id AND p.step_key = w.task_id
      )
  )` : sql``;
  await tx.execute(sql`DELETE FROM ${schema}.agent_run_waiting_conversations w WHERE run_id = ${runId} ${stale}`);
  // cinatra#6469: nor do its calls that wait for a person. They have no expiry, so the run's end is what closes them.
  await tx.execute(sql`UPDATE ${schema}.connector_instance_pending_call SET status = 'cancelled', args = NULL, updated_at = now() WHERE run_id = ${runId} AND status = 'pending'`);
}

/** cinatra#5989: remove the kept conversations past the longest age (the daily retention job). Returns how many went.
 *  Here and not in waiting-conversation-store.ts: the job registry is on every route's module graph, this file too. */
export async function dropOldWaitingConversations(): Promise<number> {
  const rows = await db
    .delete(agentRunWaitingConversations)
    .where(sql`${agentRunWaitingConversations.createdAt} < now() - make_interval(days => ${WAITING_CONVERSATION_MAX_AGE_DAYS})`)
    .returning({ runId: agentRunWaitingConversations.runId });
  return rows.length;
}

// ---------------------------------------------------------------------------
// cinatra#3745 — the resume delivery's run edges, fenced by its intent's lease
// ---------------------------------------------------------------------------
//
// When the caller passes `resumeIntentLease`, the intent row is updated under the
// held lease (its token; the expiry time is not read) in the run's own guarded
// transaction, right after the CAS, so a run
// edge the delivery writes (its claim, its release, its scope-refusal failure)
// lands only while the worker still holds the gate's lease, and the claim mark
// moves with the edge:
//
//   pending_approval -> running   claim:   run_claimed_at = now(), resume_task_result = NULL
//   running -> pending_approval   release: run_claimed_at = NULL,  resume_task_result = NULL
//   pending_approval -> failed    fence only
//   running -> failed             fence only
//
// No row under the lease throws `resume_intent_lease_lost`, which rolls the run
// CAS back with it. The outbox table is not on the org axis.
//
// Every edge INTO `running` also clears the claim marks of the run's OTHER
// intents: from then on another driver advances the run, so an earlier delivery
// whose handler moved the run on and died before its mark-done closes on its
// recorded task, which the clear keeps as the witness of a delivered resume, and
// never replays it into that run (a replay needs the mark).

export type ResumeIntentLease = { gateId: string; leaseToken: string };

const RESUME_LEASED_EDGES = new Set([
  "pending_approval->running",
  "running->pending_approval",
  "pending_approval->failed",
  "running->failed",
]);

/** Pre-guard: the lease key is legal only on the four delivery edges. */
function assertResumeIntentLeaseEdge(runId: string, from: AgentRunStatus, to: AgentRunStatus): void {
  if (!RESUME_LEASED_EDGES.has(`${from}->${to}`)) {
    throw new RunTransitionError({
      code: "illegal_transition",
      runId,
      from,
      to,
      message: `transitionRunStatus(${runId}) illegal_transition: resumeIntentLease is not legal on ${from} → ${to}`,
    });
  }
}

// The intent writes themselves live in the gate store, which owns every write to
// the resume outbox. It is imported at the call (as ./agent-run-serde is below):
// the store imports ./store, which imports this module.
async function fenceResumeIntentLeaseInTx(
  tx: GuardedRunTx,
  input: { runId: string; from: AgentRunStatus; to: AgentRunStatus; lease: ResumeIntentLease },
): Promise<void> {
  const { runId, from, to, lease } = input;
  const claimMark =
    from === "pending_approval" && to === "running"
      ? "claim"
      : from === "running" && to === "pending_approval"
        ? "release"
        : "none";
  const { fenceResumeIntentLeaseInRunTx } = await import("./artifact-review-gate-store");
  const fenced = await fenceResumeIntentLeaseInRunTx(tx, {
    runId,
    gateId: lease.gateId,
    leaseToken: lease.leaseToken,
    claimMark,
  });
  if (!fenced) {
    throw new RunTransitionError({
      code: "resume_intent_lease_lost",
      runId,
      from,
      to,
      message: `transitionRunStatus(${runId}) resume_intent_lease_lost: gate ${lease.gateId} is not under this lease`,
    });
  }
}

// ---------------------------------------------------------------------------
// cinatra#3745 — a gate claim and its release are bound to the gate
// ---------------------------------------------------------------------------
//
// A resume that claims a paused run's gate (`pending_approval -> running`) read
// the gate first. The status alone does not name it: between the read and the
// claim another resume can answer that gate, send, and see the run park at its
// NEXT gate, back in `pending_approval`. So the claim names the gate it read (the
// run's `a2a_task_id`, in its `execution_attempt_id`) in the CAS itself, and a
// later gate is a lost claim (`stale_from_status`). The release of a claim
// (`running -> pending_approval`, the preparation failed and nothing was sent)
// is bound the same way, so it never moves a newer execution of the run back,
// and it puts back the produced-review park the claim cleared.

/** The gate a claim or a release is bound to. */
export type ResumeGateIdentity = { a2aTaskId: string; executionAttemptId: string | null };

export type ResumeGate = ResumeGateIdentity & {
  /** Claim only: receives the produced-review park the claim cleared, if any. */
  onParkCleared?: (park: ClearedProducedReviewPark) => void;
  /** Release only: the park the claim cleared, put back in the release's transaction. */
  restorePark?: ClearedProducedReviewPark | null;
};

/** Pre-guard: the gate key is legal only on the claim and its release. */
function assertResumeGateEdge(runId: string, from: AgentRunStatus, to: AgentRunStatus, gate: ResumeGate): void {
  const claim = from === "pending_approval" && to === "running";
  const release = from === "running" && to === "pending_approval";
  const why =
    !claim && !release
      ? `resumeGate is not legal on ${from} → ${to}`
      : claim && gate.restorePark !== undefined
        ? "restorePark is legal only on the release"
        : release && gate.onParkCleared !== undefined
          ? "onParkCleared is legal only on the claim"
          : null;
  if (why !== null) {
    throw new RunTransitionError({
      code: "illegal_transition",
      runId,
      from,
      to,
      message: `transitionRunStatus(${runId}) illegal_transition: ${why}`,
    });
  }
}

// ---------------------------------------------------------------------------
// cinatra#3745 — the response of a claimed resume leg answers only its claim
// ---------------------------------------------------------------------------
//
// After a won gate claim the resume sends and then hands WayFlow's answer to
// `handleWayflowTaskState`. The send can block for a long time; meanwhile the
// run can be stopped, queued and dispatched again under a fresh execution
// attempt. So the answer is bound to the claim: `bindResumeLegToTask` first
// writes the answer's task (the next gate's identity) only while the row is
// still `running` at the claimed gate in the claimed attempt, and every edge the
// handler then writes carries `resumeLeg` (that task, that attempt) in its CAS.
// An old answer finds no row and changes nothing.

/** Pre-guard: the attempt key is legal only on an edge out of `running`, with a named attempt, alone among the CAS keys. */
function assertRunningAttemptEdge(
  runId: string,
  from: AgentRunStatus,
  to: AgentRunStatus,
  meta: { runningAttempt?: unknown; resumeGate?: unknown; resumeLeg?: unknown; derivationOutbox?: unknown },
): void {
  const why =
    from !== "running"
      ? `runningAttempt is not legal on ${from} → ${to}`
      : typeof meta.runningAttempt !== "string" || meta.runningAttempt === ""
        ? "runningAttempt must name an attempt"
        : meta.resumeGate !== undefined || meta.resumeLeg !== undefined || meta.derivationOutbox !== undefined
          ? "runningAttempt is not legal with resumeGate, resumeLeg or derivationOutbox"
          : null;
  if (why !== null) {
    throw new RunTransitionError({
      code: "illegal_transition",
      runId,
      from,
      to,
      message: `transitionRunStatus(${runId}) illegal_transition: ${why}`,
    });
  }
}

/** Pre-guard: the leg key is legal only on an edge out of `running`, alone among the CAS keys. */
function assertResumeLegEdge(
  runId: string,
  from: AgentRunStatus,
  to: AgentRunStatus,
  meta: { resumeGate?: unknown; derivationOutbox?: unknown },
): void {
  const why =
    from !== "running"
      ? `resumeLeg is not legal on ${from} → ${to}`
      : meta.resumeGate !== undefined
        ? "resumeLeg and resumeGate are not legal together"
        : meta.derivationOutbox !== undefined
          ? "resumeLeg is not legal with derivationOutbox"
          : null;
  if (why !== null) {
    throw new RunTransitionError({
      code: "illegal_transition",
      runId,
      from,
      to,
      message: `transitionRunStatus(${runId}) illegal_transition: ${why}`,
    });
  }
}

/**
 * Binds the answer of a claimed resume leg to its claim (cinatra#3745). One
 * conditional write: the run's `a2a_task_id` (and `a2a_context_id`, when the
 * answer names one) take the answer's values only while the row is `running` at
 * the claimed gate's task in the claimed execution attempt. `false`: the run
 * left that claim (stopped, failed, retried under a fresh attempt, or moved on
 * by another driver), and nothing was written. A database error is thrown: the
 * caller writes nothing more, and the run stays `running`.
 * cinatra#5983: with `sendFence` the row must also still hold that sender's
 * token in phase `sending`; a lost token is logged as a skipped write.
 */
export async function bindResumeLegToTask(input: {
  runId: string;
  orgId: string;
  claimed: ResumeGateIdentity;
  taskId: string;
  contextId?: string | null;
  sendFence?: SendFence;
}): Promise<boolean> {
  const { runId, claimed } = input;
  const bound = await bindAnswerTask(input, [
    eq(agentRuns.status, "running"),
    eq(agentRuns.a2aTaskId, claimed.a2aTaskId),
    claimed.executionAttemptId === null
      ? isNull(agentRuns.executionAttemptId)
      : eq(agentRuns.executionAttemptId, claimed.executionAttemptId),
    ...(input.sendFence ? sendFenceHolds(input.sendFence) : []),
  ]);
  if (!bound && input.sendFence) sendFenceLost(runId, input.sendFence, "the leg's task");
  return bound !== null;
}

/**
 * Binds the answer of a first dispatch to the generation of the run that sent it (cinatra#6469): the run takes the
 * answer's task (and context) only while no retry has set it back since.
 * The generation is the whole condition: a stopped run keeps the task of its answer, and a stopped run that was resumed
 * goes on in the same conversation, whose first answer still belongs to it. So the run can be in a later attempt than the
 * one that sent: returned is the attempt it is in, or null when nothing was written. A database error is thrown.
 */
export async function bindDispatchAnswer(input: {
  runId: string;
  orgId: string;
  attemptGeneration: number;
  taskId: string;
  contextId?: string | null;
}): Promise<{ executionAttemptId: string | null } | null> {
  return bindAnswerTask(input, [eq(agentRuns.resetGeneration, input.attemptGeneration)]);
}

/** The one write of an answer's task and context on the run's row, only while every condition holds. */
async function bindAnswerTask(
  input: { runId: string; orgId: string; taskId: string; contextId?: string | null },
  conditions: SQL[],
): Promise<{ executionAttemptId: string | null } | null> {
  const { runId, orgId, taskId } = input;
  if (!runId || !taskId) throw new Error("bindAnswerTask: runId and taskId are required");
  const MAX_ATTEMPTS = 3;
  for (let attempt = 1; ; attempt++) {
    try {
      const rows = await db
        .update(agentRuns)
        .set({ a2aTaskId: taskId, ...(input.contextId ? { a2aContextId: input.contextId } : {}) })
        .where(and(eq(agentRuns.id, runId), eq(agentRuns.orgId, orgId), ...conditions))
        .returning({ executionAttemptId: agentRuns.executionAttemptId });
      return rows[0] ?? null;
    } catch (err) {
      // The same transient collision updateAgentRunA2ATaskId retries (store.ts).
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes("tuple concurrently updated") || attempt === MAX_ATTEMPTS) throw err;
      await new Promise((r) => setTimeout(r, 25 * attempt + Math.random() * 25));
    }
  }
}

/**
 * On every edge whose target is `running`, after the CAS and the lease fence.
 * `keepGateId` is the delivery's own gate on its claim (null on any other
 * entry). One statement on the tx's `execute` surface, so the run writes of the
 * CAS and the meta patch stay exactly as they were.
 */
async function clearOtherResumeClaimsInTx(
  tx: GuardedRunTx,
  input: { runId: string; keepGateId: string | null },
): Promise<void> {
  const { clearOtherResumeClaimsInRunTx } = await import("./artifact-review-gate-store");
  await clearOtherResumeClaimsInRunTx(tx, input);
}

// ---------------------------------------------------------------------------
// canonical run-status transition primitive
// ---------------------------------------------------------------------------
//
// transitionRunStatus is the single entry point for every agent_runs.status
// change. It enforces:
//   (1) the from→to edge is one of LEGAL_TRANSITIONS (illegal → throws, pre-guard);
//   (2) a host-minted org-write authority grounds the transition under the
//       org-write kernel guard (cinatra#1939 wave 2): org locks → per-transition
//       lifecycle ruling (run.complete for terminal edges, else run.execute) →
//       permit — the CAS + delegated meta write land as ONE guarded transaction;
//   (3) the DB row is still in the expected `from` state (stale → throws, rolls
//       back the tx);
//   (4) terminal-state side-effects fire exactly once, POST-COMMIT (after the
//       guarded tx returns): expireRunStream on terminal + dispatchRunWaitTransition.
//       An ended run that goes on (Retry, Resume) gets keepRunStream instead
//       (settleRunLogExpiry orders the two across processes).
//
// The `authority` param is REQUIRED (the compile-time per-writer ratchet): every
// caller threads a host-minted authority in the SAME commit as this conversion.
// DO NOT call updateAgentRunStatusConditional directly from any other file.
// DO NOT call updateAgentRunStatus for status CHANGES from any other file —
// use transitionRunStatus. updateAgentRunStatus is still the correct call for
// the narrow meta-only case handled by updateAgentRunMeta below (now tx-scoped).

// ---------------------------------------------------------------------------
// THE RESET GENERATION (cinatra#4150)
// ---------------------------------------------------------------------------
//
// A retry's reset (`failed -> pending_input`) is the one edge that ends an
// attempt and starts the next. It names the run's reset_generation G its caller
// read (`resetGeneration`); the compare-and-set lands only while the row is
// still `failed` at G and sets G + 1, and, in the same guarded transaction, the
// run's publish decisions still open from generation G or earlier close
// run_ended with no person. A publish decision belongs to the run's current
// attempt only while its run_generation equals the run's generation, so the
// settled decisions of G stop counting at the same commit. A reset that lost
// (another reset moved the run on, so a newer failure has a newer G), or that
// the org-write kernel refused (an archived org), writes nothing.

/** Pre-guard: the generation is legal only on `failed -> pending_input`, which always names one (a safe integer >= 0). */
function assertResetGenerationEdge(runId: string, from: AgentRunStatus, to: AgentRunStatus, generation: unknown): void {
  const isReset = from === "failed" && to === "pending_input";
  const why =
    isReset && generation === undefined
      ? "a reset must name the reset generation it read"
      : !isReset && generation !== undefined
        ? `resetGeneration is not legal on ${from} → ${to}`
        : isReset && !(Number.isSafeInteger(generation) && (generation as number) >= 0)
          ? "resetGeneration must be a safe integer >= 0"
          : null;
  if (why !== null) {
    throw new RunTransitionError({
      code: "illegal_transition",
      runId,
      from,
      to,
      message: `transitionRunStatus(${runId}) illegal_transition: ${why}`,
    });
  }
}

/** Inside the reset's guarded transaction, after its compare-and-set: the run's decisions still open from generation
 *  `generation` or earlier, or with no generation (written by code older than the column), close run_ended with no
 *  person; then every row with no generation is stamped `generation`, so it belongs to the attempt this reset ended. */
async function endResetAttemptDecisionsInTx(tx: GuardedRunTx, runId: string, generation: number): Promise<void> {
  const d = agentRunPublishDecisions;
  await (tx as unknown as typeof db)
    .update(d)
    .set({ status: "run_ended", decidedBy: null, decidedAt: sql`now()`, decisionNote: null })
    .where(and(eq(d.runId, runId), eq(d.status, "parked"), sql`coalesce(${d.runGeneration}, ${generation}) <= ${generation}`));
  await (tx as unknown as typeof db)
    .update(d)
    .set({ runGeneration: generation })
    .where(and(eq(d.runId, runId), sql`${d.runGeneration} is null`));
}

/** Inside the guarded transaction of an edge that ends an attempt (cinatra#4762), after its compare-and-set won at
 *  `generation`: the run's decisions still parked from that generation or earlier, or with no generation, close
 *  run_ended with no person, so no parked row outlives the attempt the edge ended. */
async function endAttemptParkedDecisionsInTx(tx: GuardedRunTx, runId: string, generation: number): Promise<void> {
  const d = agentRunPublishDecisions;
  await (tx as unknown as typeof db)
    .update(d)
    .set({ status: "run_ended", decidedBy: null, decidedAt: sql`now()`, decisionNote: null })
    .where(and(eq(d.runId, runId), eq(d.status, "parked"), sql`coalesce(${d.runGeneration}, ${generation}) <= ${generation}`));
}

/** Pre-guard (cinatra#4762): `attemptGeneration` names the generation of the attempt an edge belongs to (a safe
 *  integer >= 0). It is not legal on the reset, which names its own, nor with derivationOutbox, whose delegate runs its
 *  own compare-and-set. `endParkedDecisions` is legal only with it, on an edge that ends the attempt (to stopped or
 *  failed). */
function assertAttemptGenerationEdge(
  runId: string,
  from: AgentRunStatus,
  to: AgentRunStatus,
  meta: { attemptGeneration?: unknown; resetGeneration?: unknown; derivationOutbox?: unknown; endParkedDecisions?: unknown },
): void {
  const g = meta.attemptGeneration;
  const why =
    meta.endParkedDecisions !== undefined && (g === undefined || meta.endParkedDecisions !== true || (to !== "stopped" && to !== "failed"))
      ? "endParkedDecisions is legal only as true, with attemptGeneration, on an edge to stopped or failed"
      : g === undefined
        ? null
        : !(Number.isSafeInteger(g) && (g as number) >= 0)
          ? "attemptGeneration must be a safe integer >= 0"
          : meta.resetGeneration !== undefined || meta.derivationOutbox !== undefined
            ? "attemptGeneration is not legal with resetGeneration or derivationOutbox"
            : null;
  if (why !== null) {
    throw new RunTransitionError({ code: "illegal_transition", runId, from, to, message: `transitionRunStatus(${runId}) illegal_transition: ${why}` });
  }
}

/** cinatra#6469: the run row, locked for the edge, still waits at the pause its caller read; else the edge is stale. */
async function assertStillAtWaitInTx(tx: GuardedRunTx, edge: { runId: string; orgId: string; from: AgentRunStatus; to: AgentRunStatus }, waitGeneration: number): Promise<void> {
  const { runId, orgId, from, to } = edge;
  const [row] = await (tx as unknown as typeof db)
    .select({ status: agentRuns.status, pauseGeneration: agentRuns.pauseGeneration })
    .from(agentRuns)
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.orgId, orgId)))
    .for("no key update");
  if (row?.status !== from || row.pauseGeneration !== waitGeneration) throw new RunTransitionError({ code: "stale_from_status", runId, from, to });
}

/**
 * The CONTROL keys of transitionRunStatus's meta: `dispatch` and `pauseTaskId`
 * are written BY the status compare-and-set, `pauseFence` and `pauseEndMark`
 * only guard it, and `humanWaitGate` only feeds the wait notifier. The
 * cinatra#3745 keys `resumeIntentLease`, `resumeGate` and `resumeLeg` guard the
 * compare-and-set and its transaction, and the cinatra#6469 key `waitGeneration`
 * guards the transaction. None is a meta column, so the delegated meta write
 * never receives them.
 */
const CONTROL_META_KEYS = [
  "dispatch",
  "humanWaitGate",
  "pauseFence",
  "pauseEndMark",
  "pauseTaskId",
  "sendFence",
  "resumeIntentLease",
  "resumeGate",
  "resumeLeg",
  "runningAttempt",
  "resetGeneration",
  "attemptGeneration",
  "endParkedDecisions",
  "onLegStarted",
  "inTransaction",
  "waitGeneration",
] as const;

/**
 * single canonical entry point for agent_runs.status changes.
 *
 * @throws {RunTransitionError} code="illegal_transition" when (from, to) ∉ LEGAL_TRANSITIONS (pre-guard)
 * @throws {AgentRunOrgWriteAuthorityError} when `authority` is missing / for another org / bound to another run (seam)
 * @throws {OrgWriteRefusedError} when the kernel refuses the per-transition capability (e.g. archived org)
 * @throws {RunTransitionError} code="stale_from_status" when the org-scoped CAS row-count is 0 (rolls back the tx)
 */
export async function transitionRunStatus(
  runId: string,
  from: AgentRunStatus,
  to: AgentRunStatus,
  meta:
    | {
        error?: string;
        startedAt?: Date;
        completedAt?: Date;
        stepResults?: unknown[];
        /** cinatra#3046 fix leg 12: the produced-review park's own column, written or cleared ATOMICALLY with this status edge. JSON-as-text (the withheld terminal write), or `null` to clear. Absent for every transition that is not a park or its release. */
        producedReviewPark?: string | null;
        /** Flags the ONE genuine human-wait `→pending_input` (stop-run-hitl, #1058) so it notifies; every other `pending_input` reason leaves it unset. Not a DB column — only feeds the run-wait-notifier classification below. (The archive program's durable in-attempt marker is edge-derived on `→pending_approval` inside the CAS — cinatra#1938 — and deliberately independent of this flag: the #1058 wait fires pre-dispatch from `queued`, so it is parked, not in-flight.) */
        humanWaitGate?: boolean;
        /** REQUIRED on queued→running (cinatra#1937): per-dispatch bookkeeping stamped atomically with the CAS. The primitive below throws without it. */
        dispatch?: AgentRunDispatchFields;
        /** cinatra#1893 (epic #1883 A5): when present, delegate to transitionRunToCompletedWithDerivationOutbox — terminal CAS + final-output snapshot + derivation-outbox INSERT in ONE transaction (legal ONLY for `to === "completed"`). Absent for every other caller — the historical two-write path is unchanged. */
        derivationOutbox?: DerivationOutboxCapture;
        /** cinatra#4245 pause claim rule 3 (see PauseSeamFields): `pending_approval → running` only under this live `claimed` lease. Not a DB column. */
        pauseFence?: PauseFence;
        /** cinatra#4245 pause claim rule 5: `→ stopped` only while the pause carries the change-request end mark at this generation. Not a DB column. */
        pauseEndMark?: PauseEndMark;
        /** cinatra#4245 pause claim rule 2: the pause's A2A task id, written with a `→ pending_approval` edge. Written by the CAS, stripped from the meta write. */
        pauseTaskId?: string;
        /** cinatra#6469: the `pause_generation` of the wait the caller read. The edge lands only while the run still waits at it: every entry into `pending_approval` raises it, in a later attempt too. Legal only on an edge out of `pending_approval`. Not a DB column. */
        waitGeneration?: number;
        /** cinatra#5983: the edge handles a sender's reply and lands only while the run still holds that sender's token in phase `sending`, in the CAS. Legal only on an edge out of `running`, not with derivationOutbox. Not a DB column. */
        sendFence?: SendFence;
        /** cinatra#3745: the resume delivery's lease. The edge lands only while the intent row is `delivering` under this token, in the same transaction (fenceResumeIntentLeaseInTx); legal only on the delivery's four edges. Not a DB column. */
        resumeIntentLease?: ResumeIntentLease;
        /** cinatra#3745: the gate a resume claim (`pending_approval -> running`) or its release (`running -> pending_approval`) is bound to, in the CAS; the claim reports the park it cleared and the release puts it back. Legal only on those two edges. Not a DB column. */
        resumeGate?: ResumeGate;
        /** cinatra#3745: the claimed resume leg an edge out of `running` belongs to (the task its answer named, in the claim's execution attempt), in the CAS, so an old answer never moves a newer execution. Legal only on an edge out of `running`, not with `resumeGate` or `derivationOutbox`. Not a DB column. */
        resumeLeg?: ResumeGateIdentity;
        /** cinatra#3745: the edge out of `running` lands only while the run runs under this execution attempt, in the CAS, so the compensation of one dispatch claim never moves a newer one. Legal only on an edge out of `running`, alone among the CAS keys. Not a DB column. */
        runningAttempt?: string;
        /** cinatra#4150: REQUIRED on `failed -> pending_input` (a retry's reset), legal only there: the reset_generation the caller read. The CAS lands only at it and sets it + 1; the run's decisions still open from it close run_ended in the same transaction. Not a meta column. */
        resetGeneration?: number;
        /** cinatra#4762: the reset_generation of the attempt this edge belongs to. The CAS lands only while the run is
         *  still at it, so a callback of an attempt a retry's reset ended writes nothing on the next attempt's row. Not
         *  legal on the reset or with derivationOutbox. Not a meta column. */
        attemptGeneration?: number;
        /** cinatra#4762: with attemptGeneration, on an edge to stopped or failed: the run's decisions still parked from
         *  that generation close run_ended in the same transaction, so a stopped attempt leaves no parked row. Not a
         *  meta column. */
        endParkedDecisions?: true;
        /** cinatra#5961: on an edge into `running`, called with the number of the
         *  execution leg the edge started (raised in the CAS). The worker's first
         *  dispatch and three resume roads ask for it, and hand it to the end record
         *  (`recordExecutionLegEnded`). Not a meta column. */
        onLegStarted?: (leg: number) => void;
        /** cinatra#6469: runs in the transaction of this edge, right after its CAS won, while the run row is locked. What
         *  it throws rolls the edge back with it. Not legal with derivationOutbox. Not a meta column. */
        inTransaction?: (tx: typeof db) => Promise<void>;
      }
    | undefined,
  // cinatra#1939 wave 2 — REQUIRED host-minted authority (the compile-time
  // per-writer ratchet: no default, no `?`, so every caller must thread one in
  // this commit). Typed `| undefined` because the ONE frame-forwarded caller
  // (mcp/handlers.ts agent_run_stop, §2e) threads its possibly-absent frame
  // authority so the seam fail-closes it uniformly; every other caller passes a
  // concrete host-side mint (§2a member session, §2b system). Cross-org
  // run management was dropped (owner ruling 2026-07-26) — non-member run-management
  // flows fail closed at their call site / the seam, never via a special mint.
  authority: OrgWriteAuthority | undefined,
  // cinatra#2485 C — the HUMAN driving THIS transition, when they are not the
  // run's owner. Only the `→queued` dispatch guard reads it (§2b). Optional
  // because most callers have no human initiator at all (workers, sweepers,
  // scheduled fires); an INTERACTIVE caller that admits a non-owner — a
  // co-owner, an org admin — MUST pass it, or the guard would check only
  // `run_by` and let an actor outside the agent's team/project drive the
  // dispatch. See `resumeStoppedOrchestratorAction`.
  opts?: { actingUserId?: string | null },
): Promise<void> {
  // (1) Legal-transition pre-guard — an illegal edge is a programmer error, not
  // an authority refusal, so it throws BEFORE any org-write work.
  if (!LEGAL_TRANSITIONS.has(`${from}->${to}` as const)) {
    throw new RunTransitionError({ code: "illegal_transition", runId, from, to });
  }
  if (meta?.resumeIntentLease) assertResumeIntentLeaseEdge(runId, from, to);
  if (meta?.resumeGate) assertResumeGateEdge(runId, from, to, meta.resumeGate);
  if (meta?.resumeLeg) assertResumeLegEdge(runId, from, to, meta);
  if (meta?.runningAttempt !== undefined) assertRunningAttemptEdge(runId, from, to, meta);
  assertResetGenerationEdge(runId, from, to, meta?.resetGeneration);
  if (meta?.attemptGeneration !== undefined || meta?.endParkedDecisions !== undefined) assertAttemptGenerationEdge(runId, from, to, meta);
  const waitGeneration = meta?.waitGeneration;
  if (waitGeneration !== undefined && (from !== "pending_approval" || !Number.isSafeInteger(waitGeneration) || waitGeneration < 0)) {
    throw new RunTransitionError({ code: "illegal_transition", runId, from, to,
      message: `transitionRunStatus(${runId}) illegal_transition: waitGeneration must be a safe integer >= 0, on an edge out of pending_approval` });
  }
  // (2) Fail-closed: every status transition requires a host-minted authority.
  // The org (lock + CAS scope) is the authority's org — a wrong-org authority
  // fails closed as `stale_from_status` via the §1d org-scoped CAS.
  if (!authority) throw new AgentRunOrgWriteAuthorityError("missing");
  // (2b) cinatra#2485 C (layer 2): the SHARED DISPATCH GUARD on every
  // non-running→dispatch edge. `→queued` is the one edge that hands a parked
  // run (pending_input / pending_approval / armed / failed-retry) to the
  // execution plane, so it is where a LATER-SET scope must be honored: the run
  // may have been created while its actor was in scope and dispatched long
  // after the agent was re-scoped or the actor was removed from the team /
  // project / org. Terminal edges are deliberately NOT gated — a descoped run
  // must still be able to land its own failure, otherwise a scope change would
  // strand in-flight runs forever.
  if (to === "queued") {
    const { assertAgentRunDispatchAuthorized } = await import(
      "./agent-run-serde"
    );
    await assertAgentRunDispatchAuthorized({
      runId,
      stage: "dispatch",
      actingUserId: opts?.actingUserId ?? null,
    });
  }
  const orgId = authority.orgId;
  const isTerminal = TERMINAL_RUN_STATUSES.has(to);
  // cinatra#3046 fix leg 12 (convergence): EVERY exit from the parked status
  // clears the park, not only the release. See clearProducedReviewParkOnExit.
  const leavingProducedReviewPark = from === "pending_approval" && to !== "pending_approval";
  // Per-transition capability (§3): terminal edges LAND a run's outputs
  // (`run.complete`); every other edge is a dispatch / lifecycle move
  // (`run.execute`). Combined with the seam's §1a run-binding, a run/OBO
  // authority (run.complete only, self-bound) can land its OWN terminal state
  // but can never dispatch, park, or drive another same-org run.
  const capability: OrgWriteCapability = isTerminal ? "run.complete" : "run.execute";

  // cinatra#1893 terminal-success-with-derivation-outbox branch (to==="completed"):
  // the CAS + final-output snapshot + derivation-outbox INSERT commit as ONE
  // guarded transaction on the guarded tx (org-scoped inside the delegate).
  if (meta?.derivationOutbox) {
    // cinatra#4245: the pause claim control fields ride only the plain CAS
    // below; the outbox delegate (→completed) clears the claim itself (rule 1).
    if (meta.pauseFence || meta.pauseEndMark || meta.pauseTaskId !== undefined || meta.sendFence !== undefined || meta.inTransaction) {
      throw new Error(
        `transitionRunStatus: pause claim fields supplied with derivationOutbox for ${from}→${to} on run ${runId}`,
      );
    }
    const derivationOutbox = meta.derivationOutbox;
    await guardedRunWrite(authority, { orgId, runId, capability }, async (guardedTx) => {
      if (waitGeneration !== undefined) await assertStillAtWaitInTx(guardedTx, { runId, orgId, from, to }, waitGeneration);
      await transitionRunToCompletedWithDerivationOutbox(
        runId,
        from,
        to,
        meta,
        derivationOutbox,
        orgId,
        guardedTx,
        // cinatra#1940 P1 fold: settle the lease INSIDE the delegate's terminal
        // tx (→completed is terminal), threaded to avoid an import cycle. The
        // CAS + outbox INSERT + lease DELETE commit atomically.
        settleLeaseInTx,
      );
      // cinatra#3046 fix leg 12 (convergence): the derivation-outbox delegate
      // commits its OWN terminal UPDATE and never names the park's column, so a
      // parked run released WITH a derivation capture used to land `completed`
      // still carrying its park. The clear rides this transaction too.
      if (leavingProducedReviewPark) {
        await clearProducedReviewParkOnExit(guardedTx, runId, orgId);
      }
    });
    // POST-COMMIT (codex #2/#13): the guarded tx committed ⇒ the transition
    // happened. Best-effort Redis TTL sweep on terminal. NO dispatchRunWaitTransition
    // — parity with today's derivationOutbox path (it returned before the notify).
    if (isTerminal) void expireRunStream(runId).catch(() => { /* best-effort */ });
    return;
  }

  await guardedRunWrite(authority, { orgId, runId, capability }, async (guardedTx) => {
    if (waitGeneration !== undefined) await assertStillAtWaitInTx(guardedTx, { runId, orgId, from, to }, waitGeneration);
    // cinatra#3745: the binding moves with the dispatch CAS or not at all;
    // the prior attempt is the run row locked inside, never a caller value.
    if (meta?.dispatch?.carryBoundStepToolPolicy && from === "queued" && to === "running") {
      const { carryRunStepToolPolicyInTx } = await import("./agent-run-serde");
      await carryRunStepToolPolicyInTx(guardedTx, { orgId, runId, executionAttemptId: meta.dispatch.attemptId });
    }
    const resumeGate = meta?.resumeGate;
    const casGate = resumeGate ?? meta?.resumeLeg;
    const won = await updateAgentRunStatusConditional(
      runId, from, to, meta?.dispatch, orgId, guardedTx,
      {
        pauseFence: meta?.pauseFence,
        pauseEndMark: meta?.pauseEndMark,
        pauseTaskId: meta?.pauseTaskId,
        sendFence: meta?.sendFence,
      },
      casGate ? { a2aTaskId: casGate.a2aTaskId, executionAttemptId: casGate.executionAttemptId } : undefined,
      meta?.runningAttempt,
      meta?.resetGeneration,
      meta?.attemptGeneration,
      meta?.onLegStarted,
    );
    if (!won) {
      // Rolls back the guarded tx; the meta write below never runs and the
      // post-commit side-effects never fire (codex #2 — the transition did not
      // commit, so no waiter wakeup / stream expiry). cinatra#4245 rule 4: a stop
      // refused by a live send says so; every other lost CAS is a stale read. A stop that carries its own sender's
      // token (cinatra#5983) is never refused by a lease, only by a lost token: a stale read.
      if (to === "stopped" && !meta?.sendFence && (await heldBySend(guardedTx, runId, orgId))) {
        throw new RunTransitionError({ code: "pause_resume_in_flight", runId, from, to });
      }
      // cinatra#5983: a reply's edge that lost its sender's token is logged as a skipped write (no token, no value).
      if (meta?.sendFence) sendFenceLost(runId, meta.sendFence, `the move ${from} → ${to}`);
      throw new RunTransitionError({ code: "stale_from_status", runId, from, to });
    }
    // cinatra#3745: no lease, no edge — a lost lease rolls the CAS back with it.
    if (meta?.resumeIntentLease) {
      await fenceResumeIntentLeaseInTx(guardedTx, { runId, from, to, lease: meta.resumeIntentLease });
    }
    if (meta?.inTransaction) await meta.inTransaction(guardedTx as unknown as typeof db);
    // cinatra#4150: the reset won at its generation; the attempt it ended leaves no open publish decision.
    if (meta?.resetGeneration !== undefined) {
      await endResetAttemptDecisionsInTx(guardedTx, runId, meta.resetGeneration);
    }
    // cinatra#4762: the edge ended its attempt; that attempt leaves no parked publish decision.
    if (meta?.endParkedDecisions === true && meta.attemptGeneration !== undefined) {
      await endAttemptParkedDecisionsInTx(guardedTx, runId, meta.attemptGeneration);
    }
    if (to === "running") {
      await clearOtherResumeClaimsInTx(guardedTx, { runId, keepGateId: meta?.resumeIntentLease?.gateId ?? null });
    }
    // Delegate the meta patch to updateAgentRunStatus on the SAME guarded tx. The
    // CAS already wrote the status column; re-writing it is a no-op that still
    // runs the meta-patch logic. The CONTROL keys (`dispatch` — written BY the
    // CAS — and `humanWaitGate` — not a DB column) are stripped first: only
    // genuine DB meta reaches the delegated write (cinatra#4245 adds the three
    // pause keys: the CAS reads or writes them, none is a meta column;
    // cinatra#3745 adds `resumeIntentLease`, `resumeGate`, `resumeLeg` and `runningAttempt`).
    const dbMeta: NonNullable<typeof meta> = { ...(meta ?? {}) };
    for (const key of CONTROL_META_KEYS) delete dbMeta[key];
    const hasDelegatedMeta =
      dbMeta.error !== undefined ||
      dbMeta.startedAt !== undefined ||
      dbMeta.completedAt !== undefined ||
      dbMeta.stepResults !== undefined ||
      dbMeta.producedReviewPark !== undefined;
    if (hasDelegatedMeta || isTerminal) {
      await updateAgentRunStatus(runId, to, dbMeta as Partial<AgentRunRecord>, guardedTx);
    }
    // cinatra#3046 fix leg 12 (convergence): and the park never outlives the
    // parked status. A no-op when the release has already cleared both halves
    // in this same transaction.
    let keepPausedTask = false;
    if (leavingProducedReviewPark) {
      const cleared = await clearProducedReviewParkOnExit(guardedTx, runId, orgId);
      // A review of finished output has no flow to reopen.
      keepPausedTask = to === "stopped" && !cleared;
      // cinatra#3745: a gate claim keeps what it cleared, so its release can put it back.
      if (cleared && resumeGate?.onParkCleared) resumeGate.onParkCleared(cleared);
    }
    // cinatra#3745: the release of a gate claim puts back the park the claim cleared.
    if (resumeGate?.restorePark) {
      await restoreProducedReviewParkInTx(guardedTx, runId, orgId, resumeGate.restorePark);
    }
    // cinatra#1940 P1 fold (Decision 4): a terminal landing settles the run's
    // lease in the SAME guarded tx as the CAS + meta — status and lease
    // settlement commit atomically (order: CAS → meta → lease DELETE).
    if (isTerminal) {
      await settleLeaseInTx(guardedTx, orgId, runId, keepPausedTask);
    }
  });

  // POST-COMMIT side-effects only (codex #2/#13): the guarded tx committed ⇒ the
  // transition happened. A meta-write failure would have rolled the tx back and
  // thrown, so reaching here means the write is durable. `expireRunStream` is the
  // single terminal Redis-TTL hook (relocated up from updateAgentRunStatus);
  // `dispatchRunWaitTransition` is the run-wait notify (#1559/E9), best-effort.
  // cinatra#7854: `settleRunLogExpiry` calls it for an ended run, and clears the expiry for one that goes on.
  if (isTerminal || TERMINAL_RUN_STATUSES.has(from)) settleRunLogExpiry(runId, isTerminal);
  await dispatchRunWaitTransition({ runId, from, to, humanWaitGate: meta?.humanWaitGate === true });
}

/** What the interrupt of a reopened question carries. */
export type ReopenedQuestion = Pick<InterruptEvent, "schema" | "values" | "xRenderer" | "reviewTaskId" | "fieldName">;

/**
 * Tell the log that a stopped run waits at its question again: a start, which makes every reader pass over the old end
 * (cinatra#7462), then the question. The run's row is locked meanwhile, so a Stop that comes now announces its end after
 * them. A run that was stopped again is not announced; one that an answer already took on gets the start alone. After
 * five seconds the lock goes: the run waits at its question all the same, and an event already sent can still arrive.
 */
async function announceReopened(runId: string, reopened: SQL, question: ReopenedQuestion): Promise<void> {
  try {
    await db.transaction(async tx => {
      const [run] = await tx.select({ status: agentRuns.status }).from(agentRuns).where(reopened).for("update");
      if (!run || TERMINAL_RUN_STATUSES.has(run.status as AgentRunStatus)) return;
      const { publishAgUiEvent } = await import("@cinatra-ai/agent-ui-protocol/server");
      let late = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const announce = async () => {
        await publishAgUiEvent(runId, { type: "RUN_STARTED", runId, threadId: runId, timestamp: Date.now() });
        if (!late && run.status === "pending_approval") await publishAgUiEvent(runId, { type: "INTERRUPT", runId, threadId: runId, timestamp: Date.now(), ...question });
      };
      try {
        await Promise.race([
          announce(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("the event log did not answer in time")), 5000);
          }),
        ]);
      } finally {
        late = true;
        clearTimeout(timer);
      }
    });
  } catch (error) {
    console.error("[resumeStoppedRun] the reopened question could not be announced for run", runId, error);
  }
}

/** Reopen a recorded human wait. No intermediate status is visible to Stop or a worker. */
export async function resumeStoppedRun(
  runId: string, gate: ResumeGateIdentity, authority: OrgWriteAuthority, actingUserId: string,
  readQuestion: (tx: typeof db) => Promise<ReopenedQuestion | null>,
): Promise<boolean> {
  const { orgId } = authority;
  const { assertAgentRunDispatchAuthorized, carryRunStepToolPolicyInTx } = await import("./agent-run-serde");
  await assertAgentRunDispatchAuthorized({ runId, stage: "dispatch", actingUserId });
  const attemptId = crypto.randomUUID();
  const edges = [["stopped", "queued"], ["queued", "running"], ["running", "pending_approval"]] as const;
  const question = await guardedRunWrite(authority, { orgId, runId, capability: "run.execute" }, async tx => {
    const record = await readQuestion(tx as unknown as typeof db);
    if (!record) return null;
    for (const [from, to] of edges) {
      if (!LEGAL_TRANSITIONS.has(`${from}->${to}` as const)) {
        throw new RunTransitionError({ code: "illegal_transition", runId, from, to });
      }
      if (to === "running") {
        await carryRunStepToolPolicyInTx(tx, { orgId, runId, executionAttemptId: attemptId });
      }
      const won = await updateAgentRunStatusConditional(
        runId, from, to, to === "running" ? { attemptId, carryBoundStepToolPolicy: true, startsNoLeg: true } : undefined,
        orgId, tx, to === "pending_approval" ? { pauseTaskId: gate.a2aTaskId } : undefined,
        from === "running" ? { ...gate, executionAttemptId: attemptId } : gate,
      );
      if (!won) throw new RunTransitionError({ code: "stale_from_status", runId, from, to });
      if (to === "running") await clearOtherResumeClaimsInTx(tx, { runId, keepGateId: null });
    }
    return record;
  });
  if (!question) return false;
  settleRunLogExpiry(runId, false);
  // Before the notice: who is told of the wait depends on the question that stands in the log.
  await announceReopened(runId, and(
    eq(agentRuns.id, runId), eq(agentRuns.orgId, orgId),
    eq(agentRuns.a2aTaskId, gate.a2aTaskId), eq(agentRuns.executionAttemptId, attemptId),
  )!, question);
  for (const [from, to] of edges) {
    await dispatchRunWaitTransition({ runId, from, to, humanWaitGate: false });
  }
  return true;
}

// ---------------------------------------------------------------------------
// finalizeExpiredLeaseRun — cinatra#1940 P4, phase 2 (the lease-expiry
// finalizer's fenced settle).
// ---------------------------------------------------------------------------
//
// A SIBLING of transitionRunStatus (same module, same discipline), NOT a
// second parallel transition API: the ONE entry point for the lease-expiry
// finalizer's audited settle under the exclusive fence. Called from phase 1
// (packages/agents/src/lease-expiry-finalizer.ts) AFTER the durable
// attempts-increment + best-effort runtime-cancel bookkeeping — this function
// is the fenced, idempotent settle only.
//
// Every step is re-verified IN-TX (never trusts the sweep's stale read):
//   1. mint a purpose-scoped system authority (no run identity — the
//      finalizer holds no lease of its own to bind to);
//   2. acquire the EXCLUSIVE epoch+write fence (guardOrgLifecycleMutation) —
//      "drain admitted writers" IS holding the write lock exclusively;
//   3. inside the fence, re-verify the exact lease row is STILL expired FOR
//      UPDATE at the fence's OWN locked-state epoch (never the sweep's) —
//      no row ⇒ benign skip (epoch moved / already settled / not actually
//      expired); already-terminal run ⇒ lease-only delete (settle-orphan);
//      else CAS the run to `failed` (never `stopped` — an expired window is a
//      failure of the run to complete in time, not user intent) + lease
//      DELETE, atomically.
export type FinalizeExpiredLeaseOutcome =
  | { readonly outcome: "skipped"; readonly reason: "lease-gone" }
  /** cinatra#3007 — the run still owes a produced-output review, so this
   *  finalizer may not terminalize it and may not settle its lease either (a
   *  non-terminal run never loses its lease). Not a dead end: the gate
   *  maintenance drain resolves an expired gate and the release drain then
   *  performs the withheld terminal write, after which the next pass settles the
   *  lease through the already-terminal branch. */
  | { readonly outcome: "skipped"; readonly reason: "produced-review-unresolved" }
  | { readonly outcome: "settled"; readonly mode: "lease-only" }
  | {
      readonly outcome: "settled";
      readonly mode: "run-and-lease";
      readonly from: AgentRunStatus;
      /** False on the defensive lost-CAS fallback (another writer already
       *  terminalized the row under the same fence-serialized write lock —
       *  structurally near-unreachable since the fence holds the write lock
       *  for the whole tx). The lease DELETE still ran (harmless no-op if the
       *  other writer's own terminal fold already deleted it); post-commit
       *  notify/audit fire ONLY when `won` — a call that did not actually
       *  land the transition must not redundantly notify (the winner's own
       *  transitionRunStatus call already did). */
      readonly won: boolean;
    };

export async function finalizeExpiredLeaseRun(
  orgId: string,
  runId: string,
): Promise<FinalizeExpiredLeaseOutcome> {
  const authority = mintLeaseExpiryFinalizerAuthority(orgId);
  const schema = orgWriteLeaseSchemaName();
  const outcome = await guardOrgLifecycleMutation(
    db as unknown as OrgWriteDb<OrgWriteTx>,
    { orgId, capability: "run.lease-expire", authority, schema },
    async (tx, permit): Promise<FinalizeExpiredLeaseOutcome> => {
      // Re-verify at the FENCE's own locked-state epoch (permit.archiveEpoch)
      // — an unarchive between the sweep read and this fence self-resolves
      // here: the row no longer exists at the new epoch.
      const leaseResult = await tx.execute(
        expiredLeaseForUpdateStatement({ schema, orgId, archiveEpoch: permit.archiveEpoch, runId }),
      );
      const leaseRows = rowsOf(leaseResult);
      if (leaseRows.length === 0) {
        return { outcome: "skipped", reason: "lease-gone" };
      }
      const leasedAttemptId = String(leaseRows[0]?.execution_attempt_id ?? "unknown");

      const dtx = tx as unknown as typeof db;
      const runRows = await dtx
        .select({ status: agentRuns.status })
        .from(agentRuns)
        .where(and(eq(agentRuns.id, runId), eq(agentRuns.orgId, orgId)));
      const row = runRows[0];

      // No row (deleted) OR already terminal ⇒ settle-orphan: the ONLY
      // lease-only-delete path — a non-terminal run never loses its lease
      // without being terminalized in the SAME tx.
      if (!row || TERMINAL_RUN_STATUSES.has(row.status as AgentRunStatus)) {
        await settleLeaseInTx(tx, orgId, runId);
        return { outcome: "settled", mode: "lease-only" };
      }

      const from = row.status as AgentRunStatus;
      // cinatra#3007 — DOES THIS RUN STILL OWE A PRODUCED-OUTPUT REVIEW?
      //
      // The run's own executor asks this before every terminal edge it owns; the
      // lease-expiry finalizer is the ONE other writer that can terminalize a run,
      // and it used to write `failed` without asking. That is the same defect from
      // the other side: a run parked on an undecided review, or one whose produced
      // events are still unorchestrated, would be terminalized by an unrelated
      // sweep and the review would then have nothing left to release.
      //
      // Asked on THIS transaction so the answer is the one the fenced snapshot
      // sees, and fail-closed inside the helper (an unreadable answer is "held").
      // Refusing is convergent rather than a dead end — see the outcome's own
      // note — and it is bounded to the narrow case: an active org's runs never
      // reach here at all (the fence refuses `run.lease-expire`).
      const { hasUnresolvedProducedReview } = await import("./run-produced-review-hold");
      if (await hasUnresolvedProducedReview(orgId, runId, dtx)) {
        console.log(
          `[lease-expiry-finalizer] run ${runId} still owes a produced-output review — ` +
            `no terminal write, lease left for a later pass`,
        );
        return { outcome: "skipped", reason: "produced-review-unresolved" };
      }
      // Defensive legality pre-guard: every non-terminal status now has a
      // `->failed` edge so this can never throw in production — kept as a
      // guard, not a silent cast, so a future status addition that
      // forgets its `->failed` edge fails loudly here instead of corrupting a
      // lease-holding run into an illegal state.
      if (!LEGAL_TRANSITIONS.has(`${from}->failed`)) {
        throw new RunTransitionError({ code: "illegal_transition", runId, from, to: "failed" });
      }
      // Org-scoped CAS to `failed` (never `stopped` — an expired window is a
      // failure, not user intent). A lost CAS (another writer already
      // terminalized the row under the same fence-serialized write lock) is
      // benign: fall through to the lease settle regardless — that writer's
      // OWN terminal transition already folded its own settle, so this
      // DELETE is a harmless zero-row no-op.
      const won = await updateAgentRunStatusConditional(runId, from, "failed", undefined, orgId, tx);
      if (won) {
        // cinatra#6469: this exit clears the park too, as every exit from the parked status does.
        if (from === "pending_approval") await clearProducedReviewParkOnExit(tx, runId, orgId);
        await updateAgentRunStatus(
          runId,
          "failed",
          { error: `organization archive lease expired (attempt ${leasedAttemptId})` },
          tx,
        );
      }
      await settleLeaseInTx(tx, orgId, runId);
      return { outcome: "settled", mode: "run-and-lease", from, won };
    },
  );

  // POST-COMMIT (parity with transitionRunStatus's own post-commit block):
  // the guarded fence tx committed ⇒ whatever it decided is durable.
  // Best-effort only — the DURABLE record is the settled row
  // itself (status + error + completedAt) plus the lease deletion; an in-tx
  // audit INSERT was the rejected runner-up (a new pattern no other
  // transition uses). `expireRunStream` / `dispatchRunWaitTransition` / the
  // audit event only fire for a `run-and-lease` settle that ACTUALLY WON its
  // CAS — a lease-only settle-orphan touched no run status, and a lost CAS
  // (the defensive fallback) means this call landed nothing: the OTHER
  // writer's own transitionRunStatus call already fired its own notify/audit,
  // so redundantly firing here would double-report the same transition.
  if (outcome.outcome === "settled" && (outcome.mode === "lease-only" || outcome.won)) {
    if (outcome.mode === "run-and-lease") {
      settleRunLogExpiry(runId, true);
      await dispatchRunWaitTransition({ runId, from: outcome.from, to: "failed", humanWaitGate: false });
    }
    try {
      const { logAuditEvent, POLICY_VERSION } = await import("@/lib/authz");
      void logAuditEvent({
        actorPrincipalType: "system",
        authSource: "scheduler",
        resourceType: "agent_run",
        resourceId: runId,
        operation: "lease_expire",
        decision: "allowed",
        policyVersion: POLICY_VERSION,
        runId,
        organizationId: orgId,
        metadata: { via: "lease-expiry-finalizer", mode: outcome.mode },
      });
    } catch (auditErr) {
      console.warn(
        `[lease-expiry-finalizer] post-settle audit write failed for run ${runId} (continuing):`,
        auditErr instanceof Error ? auditErr.message : auditErr,
      );
    }
  }
  return outcome;
}

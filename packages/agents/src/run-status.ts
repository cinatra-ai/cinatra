// ---------------------------------------------------------------------------
// Run-status state machine (extracted from store.ts, #1037 P1 file-size ratchet)
// ---------------------------------------------------------------------------
//
// The pure, zero-dependency run-status domain: the AgentRunStatus union, the
// terminal-status set, the legal from->to transition table (and its test-only
// read-only view), the two structured lifecycle error classes, and the pure
// TERMINAL-OUTCOME resolution the run panels render (cinatra#2482, second
// section below). Extracted verbatim from packages/agents/src/store.ts so the
// state machine has a home independent of the persistence hub; store.ts
// re-exports the state-machine symbols so its public surface is unchanged for
// existing `./store` importers.
//
// This module imports nothing (no DB, no drizzle) — it is a leaf.
// ---------------------------------------------------------------------------

export type AgentRunStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "pending_approval"
  | "pending_input"
  | "stopped"
  // gated state for runs whose trigger has not yet released.
  // The pending_input → armed flip pairs with the armed → queued
  // transition fired by the release job to close the loop.
  | "armed"
  // first-step form open, awaiting submit.
  // Transient waiting state; not terminal. Used by the trigger UI to mark
  // a run that the user is actively configuring before it transitions to
  // armed (scheduled/recurring) or queued (immediate).
  | "pending_trigger"
  // IN-FLIGHT WayFlow run paused at a TriggerWaitNode.
  // Distinct from `pending_trigger` (which is the pre-dispatch form-open
  // state). A `waiting_trigger` run has an active a2aContextId held open by
  // the WayFlow worker; the trigger-release-job resumes it by sending an A2A
  // message into that same context (NOT by re-dispatching from start).
  | "waiting_trigger";

export const TERMINAL_RUN_STATUSES: ReadonlySet<AgentRunStatus> = new Set([
  "completed",
  "failed",
  "stopped",
]);

/** The statuses that move again only when a person acts. */
export const PERSON_WAIT_RUN_STATUSES: ReadonlySet<AgentRunStatus> = new Set([
  "pending_approval",
  "pending_input",
  "pending_trigger",
]);

/** The bounds of `agent_run_get`'s `waitMs` (cinatra#6984). */
export const AGENT_RUN_GET_MIN_WAIT_MS = 1_000;
export const AGENT_RUN_GET_MAX_WAIT_MS = 30_000;

/**
 * Reads a run, then again every two seconds, until it has ended or waits on a
 * person, the answer carries no status, `waitMs` has passed since the start or
 * the caller has gone away. The answer is what the last read brought, and a read
 * that throws goes to the caller. A read is not cut short.
 */
export async function readRunUntilItMovedOn<T>(read: () => Promise<T>, waitMs: number, signal?: AbortSignal): Promise<T> {
  const until = Date.now() + Math.min(Number(waitMs) || 0, AGENT_RUN_GET_MAX_WAIT_MS);
  for (;;) {
    const answer = await read();
    const status = (answer as { status?: AgentRunStatus }).status;
    if (!status || TERMINAL_RUN_STATUSES.has(status) || PERSON_WAIT_RUN_STATUSES.has(status)) return answer;
    if (Date.now() >= until || signal?.aborted) return answer;
    await pauseUnlessAborted(2_000, signal);
    if (signal?.aborted) return answer;
  }
}

function pauseUnlessAborted(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** cinatra#5961: the task states in which the runtime has stopped executing a
 *  leg's task: it ended (completed, failed, canceled, rejected) or it waits for
 *  an answer (input-required, auth-required). A `submitted` or `working` answer,
 *  or none, is not one: the runtime may still be executing and writing. */
const LEG_ENDED_TASK_STATES: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "canceled",
  "rejected",
  "input-required",
  "auth-required",
]);

/** cinatra#5961: did the runtime's answer to a leg's task end that leg? */
export function taskStateEndsExecutionLeg(state: string | null | undefined): boolean {
  return typeof state === "string" && LEG_ENDED_TASK_STATES.has(state);
}

/**
 * cinatra#5961 — IS THIS RUN'S EXECUTION OVER: no leg still running, and no
 * later leg expected? Read from three recorded facts, never from who wrote the
 * status or from any text:
 *   - `executionLegEndedAt`: the run's latest leg ended, and no later leg started
 *     (every edge into `running` clears it). The worker's first dispatch writes it
 *     and, since cinatra#6074, the resume tool, Continue and the publish card's Allow,
 *     each after its one handler returned on a final answer; a resume only when the leg
 *     before it had recorded its end too. A run whose latest leg another road started
 *     (the review-gate resume delivery) falls into the "NOT over" row: its repair stays open;
 *   - `executionAttemptId` and `executionLeg`: written only by an edge into
 *     `running`, never cleared; both empty means no leg ever started;
 *   - `parkedOnItsOwnWork`: the caller's reading with the hold's own reader
 *     (`isParkedOnProducedReview`).
 *
 *   status                      leg ended   no leg ever   answer
 *   completed, failed, stopped  yes         -             over
 *   completed, failed, stopped  no          yes           over (never began)
 *   completed, failed, stopped  no          no            NOT over: a leg may
 *                                                         still be executing
 *   pending_approval, parked
 *     on its own work           yes         -             over: only the release
 *                                                         moves it, and that only
 *                                                         performs the withheld
 *                                                         terminal write
 *   pending_approval, at a gate
 *     or a setup screen         any         any           NOT over: a person's
 *                                                         answer starts a leg
 *   pending_input               any         any           NOT over: waits for a
 *                                                         person, then is queued
 *   queued                      any         any           NOT over: a worker
 *                                                         starts it
 *   armed, pending_trigger,
 *     waiting_trigger           any         any           NOT over: a trigger
 *                                                         starts it
 *   running                     any         any           NOT over
 *
 * A terminal run can still be started again by a person (a retry's reset, an
 * orchestrator resume); a leg started after an escalation writes work no open
 * repair claims, and the orchestration reviews it like any other.
 */
export function runExecutionIsOver(run: {
  status: string;
  executionLegEndedAt: Date | string | null;
  executionAttemptId: string | null;
  executionLeg: number | null;
  parkedOnItsOwnWork: boolean;
}): boolean {
  const legEnded = run.executionLegEndedAt !== null;
  if (TERMINAL_RUN_STATUSES.has(run.status as AgentRunStatus)) {
    return legEnded || (run.executionAttemptId === null && (run.executionLeg ?? 0) === 0);
  }
  if (run.status === "pending_approval" && run.parkedOnItsOwnWork) return legEnded;
  return false;
}

/**
 * The run statuses a run holds BEFORE it has ever run (cinatra#2788, S9d).
 *
 * `armed` and `pending_trigger` are the schedule's own states — the trigger is
 * set and the agent is waiting for it — and `pending_input` is the setup that
 * precedes both. None of them can carry an execution record, so none of them
 * has run progress to show.
 *
 * Lives here beside `TERMINAL_RUN_STATUSES`, the other run-status set, so the
 * screens that ask the question and the tests that pin the answer can both read
 * it without importing a screen's whole module graph.
 */
export const PRE_EXECUTION_RUN_STATUSES: ReadonlySet<string> = new Set<AgentRunStatus>([
  "pending_input",
  "pending_trigger",
  "armed",
]);


/**
 * HAS THIS RUN STARTED RUNNING? (cinatra#3047, review point 1.)
 *
 * The ONE place the boundary is expressed, so the resolver that publishes it,
 * the screen that reads it, the store's own guarded write and the suite that
 * pins it cannot answer it four ways. A run in one of the pre-execution statuses
 * above has not begun executing — it is at its setup, at its schedule, or at any
 * other pre-start moment — and every other status means it has. The FIRST status
 * on the far side is `queued`, which is the dispatch CAS itself
 * (`pending_input->queued`, `armed->queued`).
 *
 * `pending_trigger` IS PRE-START ON BOTH OF ITS ENTRY EDGES, and the objection is
 * worth answering rather than leaving to be discovered. The state is reached from
 * `pending_input` (the reader opened the trigger form) AND from `queued`
 * (`execution.ts`: setup finished with no trigger chosen yet), so a
 * `pending_trigger` run may have been `queued` before. It still has not
 * EXECUTED: it leaves this state for execution through `pending_trigger->queued`
 * ("the user chose Run right after setup"), and the work itself begins at the
 * `queued->running` dispatch CAS after that. The trigger step is therefore a
 * pre-start moment however it was reached, which is exactly what this set has
 * always claimed of it - "none of them can carry an execution record".
 *
 * AN UNKNOWN OR ABSENT STATUS READS AS NOT STARTED, which is the decidable side.
 * That is deliberate and it is the same direction the rest of this reading takes:
 * the resolver's own `canDecide` derives FAIL-OPEN, and the authority that
 * actually decides is the decision path. Withholding an editable box from a
 * reader who may in fact still edit is a regression; showing one to a reader
 * whose run has moved on costs one honest refusal - and that refusal is real
 * rather than assumed: the selection write tests the run's status INSIDE its own
 * transaction and refuses a started run outright, so the screen being wrong
 * about the moment can never make the STORE wrong about it.
 */
export function recommendationRunHasStarted(status: string | null | undefined): boolean {
  if (typeof status !== "string" || status.length === 0) return false;
  return !PRE_EXECUTION_RUN_STATUSES.has(status);
}

/**
 * THE ONE STATUS THAT CANNOT ANSWER THE QUESTION ON ITS OWN (cinatra#3062).
 *
 * `pending_approval` has TWO producers in the transition table below, and that
 * table's own comments name them: `queued->pending_approval` is "the setup
 * interrupt, nothing has executed", and `running->pending_approval` is "an
 * interrupt raised mid-flight". One of those moments is BEFORE the run has
 * executed and the other is AFTER it, and the status string is byte-identical in
 * both. `RUN_START_AWAITING_APPROVAL_CLAUSE` below already says so in words: its
 * sentence "does not claim the run has yet to start" precisely because the
 * status alone cannot tell.
 *
 * The skills recommendation hold parks the run on the FIRST of the two, so the
 * status-only boundary above read a run held at the very question the card is
 * asking as "started" — and the card then drew the once-it-has-started reading
 * over a run that had not started.
 *
 * The ROW settles it. `started_at` is stamped inside the `queued->running`
 * dispatch CAS and nowhere else, so a `pending_approval` row with no stamp has
 * not executed and one with a stamp has.
 */
export const START_AMBIGUOUS_RUN_STATUSES: ReadonlySet<string> = new Set<AgentRunStatus>([
  "pending_approval",
]);

/**
 * HAS THIS RUN STARTED RUNNING — ASKED OF THE ROW (cinatra#3062).
 *
 * THE AUTHORITY IS THE RUN'S OWN `started_at`, never a status string alone and
 * never a local flag a screen kept across a reload. The stamp is written once,
 * inside the `queued->running` dispatch CAS, so its presence is the fact "this
 * run has executed".
 *
 * The status is still read, for the two things the stamp cannot answer by
 * itself:
 *
 *   - a status in `START_AMBIGUOUS_RUN_STATUSES` with NO stamp has NOT started
 *     — the case the card was getting wrong;
 *   - `queued` with NO stamp has NOT started either (cinatra#3062, fix leg 5).
 *     `queued` is the dispatch waiting for its worker, and the stamp is written
 *     in the `queued->running` CAS that ends it — so until that CAS no work step
 *     has run, which is what §V calls "before the run starts". The status-only
 *     answer calls it started, and the card drew the read-only reading with no
 *     Continue for as long as the row sat there right after the one Continue;
 *   - a row that carries the in-attempt wait marker `humanWaitAttemptId`
 *     (cinatra#1938) HAS started, whatever its stamp says. The marker is set
 *     only on `running->pending_approval`, the interrupt raised mid-flight, so
 *     its presence is the fact "this run executed". It tells a run dispatched
 *     BEFORE the stamp existed (its `started_at` was left NULL) and paused
 *     mid-flight at a gate apart from a run parked before it ever ran: both
 *     read `pending_approval` with no stamp;
 *   - anything else with no stamp keeps the status-only answer
 *     `recommendationRunHasStarted` gives, so a row whose stamp is missing for
 *     any other reason never becomes editable on that account.
 *
 * `recommendationRunHasStarted` is unchanged and is still the boundary for a
 * caller holding nothing but a status. This is THE SAME BOUNDARY asked of a
 * caller that holds the row — which is what the resolver holds, on every read
 * and therefore on every reload.
 */
export function recommendationRunHasStartedForRow(
  run:
    | { status?: string | null; startedAt?: Date | string | null; humanWaitAttemptId?: string | null }
    | null
    | undefined,
): boolean {
  if (!run) return false;
  if (run.startedAt !== null && run.startedAt !== undefined) return true;
  if (run.humanWaitAttemptId !== null && run.humanWaitAttemptId !== undefined) return true;
  const status = run.status;
  if (typeof status === "string" && START_AMBIGUOUS_RUN_STATUSES.has(status)) return false;
  if (status === "queued") return false;
  return recommendationRunHasStarted(status);
}

/**
 * THE SAME BOUNDARY, FOR A GUARD THAT LIVES IN SQL (cinatra#3062).
 *
 * A statement cannot call the function above, and the pre-start selection write
 * puts its status test INSIDE the DELETE and the INSERT on purpose — so a
 * dispatch cannot land between a status read and the write. That statement needs
 * the boundary as a VALUE, and this is it: the statuses a run can hold while it
 * has not executed. Paired with `started_at IS NULL` and
 * `human_wait_attempt_id IS NULL` in the same predicate it is
 * `recommendationRunHasStartedForRow` negated, expressed in SQL, except for
 * `queued` (below) and for an absent status (NULL or empty), which that
 * function reads as not started and the predicate refuses (`status = ANY(...)`
 * is not true for it).
 *
 * `pending_approval` is in it because the recommendation hold's own park is
 * BEFORE execution — see `START_AMBIGUOUS_RUN_STATUSES` — and leaving it out is
 * what refused a returning reader's change on a run that had not started, while
 * the screen was offering them the box to make it with.
 *
 * `queued` IS DELIBERATELY NOT IN IT, although an unstamped queued row reads as
 * not started above (cinatra#3062, fix leg 5). The dispatch reads the run's
 * selected skill revisions for its ledger snapshot while the row is still
 * `queued`, BEFORE the `queued->running` CAS, so a selection written in that
 * window could miss the snapshot the run is materialized from. The store stays
 * the conservative authority there. A confirm's replace answers `false` for a
 * row that is `queued` when its probe reads it, but the probe takes no lock: a
 * run that moves into the set (the setup interrupt, `queued` to
 * `pending_approval`) between the probe and the replace's DELETE and INSERT
 * gets those writes while the answer is `false`. A skip (an all-clear Continue)
 * locks the run row and reads the same predicate from it in its own
 * transaction, and gets none of its writes when the locked row is not before
 * its start. A `false` and a `run_started` are each answered with the
 * run-started refusal, and the card draws it.
 */
export const PRE_START_RUN_STATUSES_WITHOUT_A_START_STAMP: ReadonlySet<string> = new Set<string>([
  ...PRE_EXECUTION_RUN_STATUSES,
  ...START_AMBIGUOUS_RUN_STATUSES,
]);

// Derived from exhaustive grep of existing updateAgentRunStatus* callsites
// Transition table includes cancel/reject edges from any live state so
// user-cancel works consistently.
// and <non-terminal>→failed edges so user-cancel works from any live state).
// Exported so store.ts (which retains transitionRunStatus) can import it for the
// illegal-transition guard. NOT re-exported from ./store — the public `./store`
// surface never exposed LEGAL_TRANSITIONS (only the __LEGAL_TRANSITIONS__ view).
export const LEGAL_TRANSITIONS = new Set<`${AgentRunStatus}->${AgentRunStatus}`>([
  // Setup / dispatch
  "pending_input->queued",        // run-actions.ts: triggerAgentRun, createAndTriggerRunCore, startDevChildPreviewRun
  "queued->pending_input",        // run-actions.ts: compensation reverts (x2)
  "queued->pending_approval",     // execution.ts: setup-interrupt loop (per-field + grouped)
  "queued->running",              // execution.ts: dispatch CAS (langgraph + external branches)
  "pending_approval->running",    // langgraph-execution.ts:89 (resume CAS)

  // Running transitions
  "running->pending_approval",    // langgraph-stream-handler: interrupt paths A/B/C
  "running->completed",           // langgraph-execution.ts:253; execution.ts:439 (external proxy)
  "running->failed",              // many — OAS compile, SSE error, timeout, missing lgThreadId, outer catch, etc.
  "running->stopped",             // langgraph-execution.ts: outcome.kind === "stopped_rejected"

  // Early failures from queued
  "queued->failed",               // execution.ts: template not found, snapshot corrupt, orchestrator gate, etc.

  // Successes from paused states (resume terminal-success).
  // A WayFlow run that returns task.status.state === "completed" on resume must
  // transition pending_approval -> completed without an intermediate hop. The
  // multi-gate handler (handleWayflowTaskState in execution.ts) calls
  // transitionRunStatus(runId, "pending_approval", "completed", ...) directly
  // when fromStatus === "pending_approval" and the task state is terminal-success.
  // Without this edge, the helper would throw RunTransitionError code="illegal_transition"
  // (NOT swallowable).
  "pending_approval->completed",  // execution.ts: handleWayflowTaskState (resume terminal-success path)

  // Failures from paused states
  "pending_approval->failed",     // execution.ts, publish-decision-actions.ts, artifact-review-resume-delivery.ts, run-produced-review-hold.ts, run-transition.ts (finalizeExpiredLeaseRun)
  "pending_input->failed",        // run-transition.ts: finalizeExpiredLeaseRun

  // User-driven resets / resumes
  "failed->pending_input",        // run-actions.ts: resetAgentRun
  "stopped->queued",              // orchestrator-actions.ts: resumeStoppedOrchestratorAction
  "queued->stopped",              // orchestrator-actions.ts:165 (compensation) + mcp/handlers.ts + orchestrator-execution.ts cancel

  // Cancel paths — user-press-Stop must work from any non-terminal state (Pitfall 3)
  "pending_approval->stopped",    // mcp/handlers.ts: agent_run_stop + orchestrator-execution.ts cancel
  "pending_input->stopped",       // mcp/handlers.ts: agent_run_stop

  // gated trigger lifecycle.
  // transitions pending_input → armed when the user submits a
  // scheduled/recurring trigger; the release job transitions
  // armed → queued when the gate opens and then enqueues
  // AGENT_BUILDER_EXECUTION. Cancel/fail edges mirror the pattern used
  // by other gated states.
  "pending_input->armed",         // run-actions.ts:setRunTrigger
  "armed->queued",                // trigger-release-job.ts
  "armed->stopped",               // run-actions.ts:cancelRun  + bulk stop paths
  "armed->failed",                // defensive — failure during arming/release
  "armed->pending_input",         // user removes trigger, returns to setup
  // pending_trigger lifecycle (form-open transient state).
  "pending_input->pending_trigger",   // user opens the trigger form
  "pending_trigger->pending_input",   // user navigates away without submitting
  "pending_trigger->armed",           // form submit with scheduled/recurring fallback
  // cinatra#1940 P1 (Decision 5): terminal edges from the form-open state.
  "pending_trigger->stopped",         // cancel/bulk-stop from the form-open state (single CAS, no pending_input detour)
  "pending_trigger->failed",          // defensive — arming/template failure while the form is open (mirrors armed->failed)
  // cinatra#2523 (owner ruling 2026-08-09, remedy (c)) — the setup -> trigger
  // hand-off becomes a REAL pair of edges.
  //
  // Before this, a run whose setup form was submitted fell straight through to
  // dispatch. On an agent with no gated steps (`gatedSteps: []` — every agent
  // whose steps carry no side-effect risk class) the trigger gate does not
  // apply, so the run EXECUTED and landed `completed` before the user ever
  // reached the trigger form; "Run right after setup" then had nothing left to
  // dispatch and the refusal was swallowed. `pending_trigger` already MEANS
  // "the trigger step is open, awaiting the user's choice" — it simply had no
  // producer, which is why `pending_trigger->armed` sat unreachable. These two
  // edges give it one, and give the immediate choice a legal dispatch edge, so
  // no caller has to fake a transition out of a terminal status.
  "queued->pending_trigger",          // execution.ts: setup finished, no trigger chosen yet
  "pending_trigger->queued",          // trigger-service.ts: the user chose "Run right after setup"
  // TriggerWaitNode pause/resume in-flight WayFlow run.
  // Distinct lifecycle from `armed` (clone-on-tick); `waiting_trigger` resumes
  // the same a2aContextId.
  "running->waiting_trigger",         // execution.ts: WayFlow yielded at TriggerWaitNode
  "waiting_trigger->running",         // trigger-release-job.ts: A2A resume into existing context
  "waiting_trigger->stopped",         // user-press-Stop during the trigger wait
  "waiting_trigger->failed",          // timeout expiry, stale release, or A2A resume failure
]);

// Test-only export: lets transition-coverage.test.ts import the set without
// re-typing it. Named with double-underscore to signal "internal".
export const __LEGAL_TRANSITIONS__: ReadonlySet<string> = LEGAL_TRANSITIONS;

/**
 * Structured error thrown by transitionRunStatus. Callers differentiate via
 * `code`:
 *   - "illegal_transition"  — programmer error; the from→to pair is not in
 *                              LEGAL_TRANSITIONS. Do NOT catch and swallow.
 *   - "stale_from_status"   — race; the DB row changed between read and CAS.
 *                              Usually benign (another worker won); log + continue.
 *   - "pause_resume_in_flight" — a `→stopped` edge met a live `sending` pause
 *                              claim (cinatra#4245): a resumed answer is on the
 *                              wire, so the stop did not land. Not a stale read;
 *                              a caller that tolerates only "stale_from_status"
 *                              propagates it (fail-closed).
 *   - "resume_intent_lease_lost" — cinatra#3745: an edge that carries a resume
 *                              intent's lease found no row under that lease; the
 *                              CAS rolled back with it. The delivery stops.
 */
/**
 * thrown when ownership reassignment is attempted on a template
 * that has already been run (first_run_at IS NOT NULL). The pre-run gate is
 * enforced atomically in SQL via WHERE first_run_at IS NULL. Callers (UI,
 * server actions) should catch this and surface a clear error to the user
 * suggesting they uninstall + reinstall to change ownership.
 */
export class CannotReassignAfterFirstRun extends Error {
  readonly code = "CANNOT_REASSIGN_AFTER_FIRST_RUN" as const;
  readonly templateId: string;
  constructor(templateId: string) {
    super(
      `Agent template ${templateId} has been run and cannot be reassigned. ` +
        `Uninstall and reinstall to change ownership.`,
    );
    this.name = "CannotReassignAfterFirstRun";
    this.templateId = templateId;
  }
}

export type RunTransitionErrorCode =
  | "illegal_transition"
  | "stale_from_status"
  | "pause_resume_in_flight"
  | "resume_intent_lease_lost";

// ---------------------------------------------------------------------------
// THE PAUSE CLAIM (cinatra#4245): the lease constants and the two control
// fields of the status seam. The claim lives on the run row (core__0126); its
// writers are packages/agents/src/run-pause-claim.ts and the seam rules in
// run-transition.ts. Every expiry is compared with the database clock.
// ---------------------------------------------------------------------------

/** Claim to fence: one prompt insert, two Redis writes and one token mint. */
export const PAUSE_CLAIM_LEASE_SECONDS = 120;
/** A fenced send: the blocking sendTask cannot outlive WAYFLOW_A2A_TIMEOUT_MS
 *  (wayflow-url.ts, 86 400 000 ms); five minutes more cover the handling of its
 *  answer. Written as a number so this module stays dependency-free; a unit test
 *  pins it to WAYFLOW_A2A_TIMEOUT_MS / 1000 + 300. */
export const PAUSE_SEND_LEASE_SECONDS = 86_700;

/** The longest the host keeps a waiting run's conversation (cinatra#5989,
 *  waiting-conversation-store.ts). An answer after it ends the run with the
 *  plain restart reason when the runtime restarted in the meantime; a runtime
 *  that did not restart needs no row. */
export const WAITING_CONVERSATION_MAX_AGE_DAYS = 30;

/** `pending_approval → running` under a live `claimed` lease of this token at
 *  this generation (seam rule 3). `keepsSenderAlive`: the sender keeps its alive time
 *  (run-pause-claim.ts keepSenderAlive), so the fence starts that time at its own clock
 *  (cinatra#5983); without it the fence clears the time and no sweep reads the send. */
export type PauseFence = { readonly token: string; readonly generation: number; readonly keepsSenderAlive?: true };
/** `→ stopped` only while the pause carries the change-request end mark at this
 *  generation (seam rule 5). */
export type PauseEndMark = { readonly generation: number };
/** cinatra#5983: the claim token of the sender whose reply is being handled. A write of that handling lands only while
 *  the run still holds this token in phase `sending` (run-send-fence.ts). A stop, a sweep, any status change and a newer
 *  claim all replace or clear the token, so a write fenced by it never lands on a run that was ended or fenced again. */
export type SendFence = {
  readonly token: string;
  /** Called once per write that was skipped because the run no longer holds the token (the handler then applies
   *  nothing more of the reply and records no end of its leg). */
  readonly onLost?: () => void;
};

export class RunTransitionError extends Error {
  readonly code: RunTransitionErrorCode;
  readonly runId: string;
  readonly from: AgentRunStatus;
  readonly to: AgentRunStatus;

  constructor(args: {
    code: RunTransitionErrorCode;
    runId: string;
    from: AgentRunStatus;
    to: AgentRunStatus;
    message?: string;
  }) {
    super(
      args.message ??
        `transitionRunStatus(${args.runId}) ${args.code}: ${args.from} → ${args.to}`,
    );
    this.name = "RunTransitionError";
    this.code = args.code;
    this.runId = args.runId;
    this.from = args.from;
    this.to = args.to;
  }
}

/** The gate a resume read: the A2A task the run paused on, in its execution attempt. */
export type GateClaimIdentity = { a2aTaskId: string; executionAttemptId: string | null };

/**
 * The run-status writer (transitionRunStatus), passed in by a caller already
 * inside the org-write perimeter. `P` is the produced-review park the claim
 * clears; this leaf only carries it from the claim to the release.
 */
type GateTransition<A, P> = (
  runId: string,
  from: "pending_approval" | "running",
  to: "running" | "pending_approval",
  meta: { resumeGate: GateClaimIdentity & { onParkCleared?: (park: P) => void; restorePark?: P | null } },
  authority: A,
) => Promise<unknown>;

/**
 * Claims a paused run's gate for one resume before anything is recorded or
 * dispatched (cinatra#3745).
 *
 * One conditional write moves the run `pending_approval -> running` — the
 * resume edge, which keeps the execution attempt its step-tool policy is bound
 * to — so the resumed leg's callbacks find the run running under that attempt.
 * The write is bound to the gate the caller read (`gate`: the run's
 * `a2a_task_id` and `execution_attempt_id`), so a gate that was answered, and a
 * run that has since paused at a later gate, is a lost claim
 * (`stale_from_status`): `{ claimed: false }`, nothing recorded or sent.
 * `prepare` (minting the leg's run token) runs only after a won claim. If it
 * fails, the release (`running -> pending_approval`, bound to the same gate)
 * puts back the produced-review park the claim cleared, and the error is
 * rethrown; a release that fails is logged, and the run then stays `running`
 * with nothing sent (`agent_run_stop` is the operator road). A failure of the
 * dispatch itself is the caller's and does not release the claim (WayFlow may
 * already have taken the message).
 */
export async function claimGateForResume<A, T, P>(
  transitionRunStatus: GateTransition<A, P>,
  runId: string,
  gate: GateClaimIdentity,
  authority: A,
  prepare: () => Promise<T>,
): Promise<{ claimed: false } | { claimed: true; value: T }> {
  const cleared: { park: P | null } = { park: null };
  const identity: GateClaimIdentity = { a2aTaskId: gate.a2aTaskId, executionAttemptId: gate.executionAttemptId };
  try {
    await transitionRunStatus(runId, "pending_approval", "running", {
      resumeGate: { ...identity, onParkCleared: (park) => { cleared.park = park; } },
    }, authority);
  } catch (claimErr) {
    if ((claimErr as { code?: string } | null)?.code === "stale_from_status") return { claimed: false };
    throw claimErr;
  }
  try {
    return { claimed: true, value: await prepare() };
  } catch (prepareErr) {
    await transitionRunStatus(runId, "running", "pending_approval", {
      resumeGate: { ...identity, restorePark: cleared.park },
    }, authority).catch((releaseErr) => {
      console.warn(`[claimGateForResume] could not release the gate claim run=${runId}`, releaseErr);
    });
    throw prepareErr;
  }
}

/**
 * The HITL gate is no longer pending (cinatra#3219).
 *
 * `approveReviewTaskInternal` refuses an approval whose run has already left
 * `pending_approval` by the time the status is read. That refusal is an
 * EXPECTED race — someone pressed Continue in the small window where the run
 * had already moved on — and the run surface draws a ratified blocked state
 * for it, so it has to reach the caller as something the caller can act on.
 *
 * The carrier is `code` (and the observed `currentStatus`), never the message:
 * an ordinary error thrown by a Server Action crosses the App Router boundary
 * in production as a generic masked error carrying an opaque digest, so the
 * original text is not there to read. The boundary maps this class to a
 * returned discriminated result BEFORE the mask is applied.
 *
 * `message` is preserved verbatim from the throw site for logs and for the
 * non-Server-Action caller (the A2A resume route) that still reads it.
 */
export class GateNotPendingError extends Error {
  readonly code = "gate_not_pending" as const;
  readonly runId: string;
  /** The status the run was actually in when the guard read it. */
  readonly currentStatus: string;

  constructor(args: {
    runId: string;
    currentStatus: string;
    message: string;
  }) {
    super(args.message);
    this.name = "GateNotPendingError";
    this.runId = args.runId;
    this.currentStatus = args.currentStatus;
  }
}

// ---------------------------------------------------------------------------
// Terminal-run OUTCOME resolution (folded in from run-terminal-outcome.ts,
// cinatra#2482 — route-graph ratchet: the locked routes carry this graph, so
// the decision lives in the existing pure run-status leaf rather than in a
// net-new module)
// ---------------------------------------------------------------------------
//
// A `completed` run used to render NOTHING actionable on the canonical run
// view: `OrchestratorStepperPanel` set `stageCard = null` for every terminal
// status that was not `failed`/`stopped`, and `AgenticRunPanel` fell through to
// a bare "No messages yet." — so the immediate-trigger flow ("Run right after
// setup" -> Continue) landed the user on a frozen stepper with all steps marked
// complete, no output, and no way forward.
//
// This section is the PURE half of the fix: given the run's terminal status and
// the evidence the run actually left behind, it names which of the three states
// the issue's acceptance criteria enumerate applies —
//
//   1. still progressing        -> `not-terminal` (the spinner/gate cards own it)
//   2. produced output          -> `completed-with-output` (link the outputs, or
//                                  point at the transcript rendered below)
//   3. terminated with nothing  -> `completed-no-output` (say so, offer the next
//                                  action)
//
// No React, no I/O — the decision stays unit-testable on its own, and the card
// (`run-completion-affordances.tsx`) only renders what this returns.
// ---------------------------------------------------------------------------

/**
 * A provenance-linked output object produced by a run (`objects.run_id = runId`),
 * reduced to what the completion card needs to link it.
 */
export type RunProducedOutput = {
  /** `objects.id` — the artifact detail route is `/artifacts/<id>`. */
  id: string;
  /**
   * Resolved artifact type. Not rendered — it is the input to the title
   * fallback (see {@link deriveProducedOutputTitle}) for a row whose data
   * carries no usable label.
   */
  type: string;
  /** Human title, already derived (see {@link deriveProducedOutputTitle}). */
  title: string;
};

/**
 * Evidence the run left behind, read fresh at card-mount time rather than
 * captured at SSR — a run that completes while the user watches would otherwise
 * be judged on a snapshot taken while it was still `queued`.
 */
/**
 * DOES THIS RUN HAVE A TRANSCRIPT? (cinatra#3002)
 *
 * The one rule, in one place. A run page shows a transcript when the run
 * accumulated streamed text (the external-peer proxy path writes
 * `agent_runs.streamed_text`) or when `agent_run_messages` holds rows for it
 * (every other path, including the receipt a completed runtime-executed run
 * writes). `readRunOutputEvidence` reads the two facts from the database and
 * asks this; `deriveRunOutcome` below turns the answer into the reading the
 * completion card draws.
 *
 * It lives here, in the pure domain, because a test that proves the joined
 * path — a completed run writes its row, the card then names a transcript —
 * must apply the PRODUCT's rule rather than restate it (convergence finding).
 */
export function hasTranscriptEvidence(input: {
  streamedText: string | null | undefined;
  messageCount: number;
}): boolean {
  return (input.streamedText ?? "") !== "" || input.messageCount > 0;
}

export type RunOutputEvidence = {
  /** Provenance-linked output objects, newest first. */
  outputs: readonly RunProducedOutput[];
  /** Persisted run messages or accumulated streamed text exist. */
  hasTranscript: boolean;
  /** `agent_runs.step_results` is a non-empty array. */
  hasStepResults: boolean;
  /**
   * True when the produced-output read FAILED, so `outputs: []` means "we could
   * not look", not "there was nothing".
   *
   * Without this the fail-soft catch turned an infrastructure error into a
   * confident "this run produced no output" — the same false claim this module
   * exists to prevent, just arriving by a different route (codex round-2
   * finding). An empty-but-unavailable read takes the conservative branch.
   */
  outputsUnavailable?: boolean;
  /**
   * True when the run DID write provenance-linked rows but NONE of them could be
   * linked — every candidate was non-artifact-typed or read-denied, or the scan
   * window filled with such rows.
   *
   * Distinct from {@link outputsUnavailable}: the read SUCCEEDED, so this is not
   * an infrastructure failure. It is the stronger statement "this run saved
   * something we cannot open from here" — and it must never be collapsed into
   * `outputs: []` meaning "the run produced nothing", because that is a flat
   * falsehood about a run that demonstrably saved rows (confirmation-round
   * finding).
   */
  unlinkableOutputs?: boolean;
};

export type RunTerminalOutcome =
  | { kind: "not-terminal" }
  | {
      kind: "completed-with-output";
      outputs: readonly RunProducedOutput[];
      /**
       * True when the ONLY evidence is transcript/step-results, i.e. the output
       * is already rendered further down the panel and the card should point at
       * it rather than claim there is nothing.
       */
      outputRenderedBelow: boolean;
      /**
       * WHICH evidence the outcome rests on (cinatra#3002).
       *
       * `hasTranscript` and `hasStepResults` are two independent facts, and this
       * resolver used to fold them into one boolean — so a run whose only record
       * of output was a step result was reported exactly like a run with a
       * transcript, and the card told the reader to look at a transcript that
       * was never written. The two hosts render DIFFERENT things (one draws the
       * message thread, the other keeps output behind the step rail), so the
       * caller has to know which fact it is holding before it names a place.
       *
       *   `outputs`      provenance-linked output objects (the card links them)
       *   `transcript`   message rows / accumulated streamed text exist
       *   `step-results` `agent_runs.step_results` only — recorded, but not the
       *                  transcript, and not every host can point at it
       *   `none`         nothing established (the read is in flight, failed, or
       *                  returned only unlinkable rows)
       */
      outputEvidence: "outputs" | "transcript" | "step-results" | "none";
      /**
       * True when we could NOT establish what the run left behind: the read is
       * still in flight, it failed, or it returned only rows we cannot link.
       *
       * The card MUST NOT make a definite claim in this state. Before this flag
       * every conservative branch reused the "its output is in the run
       * transcript below" copy, so a failed read told the user to look at a
       * transcript that was not there — the panel even suppresses its "No
       * messages yet." line under the card, so the user was pointed at blank
       * space (confirmation-round finding).
       */
      evidenceIndeterminate: boolean;
      /**
       * True when the read that would settle the question is STILL RUNNING
       * (cinatra#3002, fix leg 5).
       *
       * A strict subset of {@link evidenceIndeterminate}, and the distinction is
       * the whole point. The indeterminate flag alone covered two states that
       * owe the reader different sentences: a read that CAME BACK and could not
       * establish anything, and a read that has not come back yet. The fifth
       * proof round read a conversation at the live completion instant and saw
       * the first state's sentence — "its output could not be loaded" — over a
       * run whose transcript row had been written seconds earlier and which
       * drew that row seconds later with no reload. Nothing had failed; the
       * card had simply asked, and not yet been answered.
       *
       * A caller holding this flag must stay as conservative as it is for any
       * indeterminate outcome — name no place, claim no emptiness — but must
       * NOT assert a failure that has not happened.
       */
      evidencePending: boolean;
    }
  | { kind: "completed-no-output" };

/**
 * The one terminal status this module speaks for. `failed` and `stopped` have
 * their own dedicated cards (FailedCard / CancelledCard) with their own
 * recovery affordances — re-deciding them here would double-render them.
 */
export const COMPLETED_STATUS = "completed";

/**
 * Resolve which terminal state a run is in.
 *
 * Only `completed` resolves to a terminal outcome. Any other status — including
 * `failed`/`stopped`, which are terminal but separately handled — returns
 * `not-terminal` so the caller's existing branch keeps ownership.
 */
export function resolveRunTerminalOutcome(input: {
  status: string;
  evidence: RunOutputEvidence | null;
  /**
   * Whether the caller's evidence read has come back (cinatra#3002, fix leg 5).
   *
   * Only consulted when `evidence` is null, where it is the difference between
   * "still asking" and "asked, and could not be told". Omitted means `pending`:
   * a caller that does not track its read has, by construction, one outstanding
   * — and the conservative reading of an untracked null is the one that asserts
   * no failure.
   */
  evidenceRead?: "pending" | "settled";
}): RunTerminalOutcome {
  if (input.status !== COMPLETED_STATUS) return { kind: "not-terminal" };
  const evidence = input.evidence;
  // Evidence not resolved yet (the read is in flight or failed). Treat it as
  // "output may exist" rather than asserting the run produced nothing — a false
  // "no output" claim on a run that DID produce output is the worse error.
  if (evidence === null) {
    return {
      kind: "completed-with-output",
      outputs: [],
      outputRenderedBelow: false,
      outputEvidence: "none",
      evidenceIndeterminate: true,
      // …and, unless the caller says its read has landed, it is still running.
      evidencePending: input.evidenceRead !== "settled",
    };
  }
  if (evidence.outputs.length > 0) {
    return {
      kind: "completed-with-output",
      outputs: evidence.outputs,
      outputRenderedBelow: false,
      outputEvidence: "outputs",
      evidenceIndeterminate: false,
      evidencePending: false,
    };
  }
  // Ordered BEFORE the indeterminate branches on purpose: transcript/step
  // evidence is positively known, so "its output is below" is a TRUE statement
  // even if the object read separately came back unusable.
  //
  // The two are reported SEPARATELY (cinatra#3002). A transcript is the thing
  // the transcript host renders; a step result is not, and a run executed on the
  // agent runtime leaves exactly one. Folding them into `outputRenderedBelow`
  // alone let the card name the transcript for a run that never wrote one.
  // Transcript first: it is the stronger claim, and a run holding both is a run
  // whose text IS below.
  if (evidence.hasTranscript) {
    return {
      kind: "completed-with-output",
      outputs: [],
      outputRenderedBelow: true,
      outputEvidence: "transcript",
      evidenceIndeterminate: false,
      evidencePending: false,
    };
  }
  if (evidence.hasStepResults) {
    return {
      kind: "completed-with-output",
      outputs: [],
      outputRenderedBelow: true,
      outputEvidence: "step-results",
      evidenceIndeterminate: false,
      evidencePending: false,
    };
  }
  // Either the produced-output read failed, or it succeeded but every row it
  // found is unlinkable. In both cases an empty `outputs` proves nothing, so
  // stay conservative rather than assert the run produced nothing — and mark
  // the state indeterminate so the card does not point at output it cannot
  // vouch for.
  if (evidence.outputsUnavailable || evidence.unlinkableOutputs) {
    return {
      kind: "completed-with-output",
      outputs: [],
      outputRenderedBelow: false,
      outputEvidence: "none",
      evidenceIndeterminate: true,
      // The read is BACK — it just could not settle the question. This is the
      // state the load-failure sentence belongs to, and the only one.
      evidencePending: false,
    };
  }
  return { kind: "completed-no-output" };
}

/**
 * Derive a display title for a produced output object.
 *
 * `objects.data` is free-form JSONB; the library surface uses `title` and falls
 * back to the id. Accept the handful of keys the artifact writers actually use,
 * then degrade to `<type> <short-id>` so a link is never blank.
 */
export function deriveProducedOutputTitle(input: {
  data: unknown;
  type: string;
  id: string;
}): string {
  const data = input.data;
  if (data !== null && typeof data === "object") {
    const bag = data as Record<string, unknown>;
    for (const key of ["title", "name", "headline", "subject"]) {
      const value = bag[key];
      if (typeof value === "string" && value.trim() !== "") return value.trim();
    }
  }
  const shortId = input.id.length > 8 ? input.id.slice(0, 8) : input.id;
  return `${input.type} ${shortId}`;
}

// ---------------------------------------------------------------------------
// THE REPORT A START ANSWERS WITH (cinatra#2935, lifecycle-b W5d).
// ---------------------------------------------------------------------------
// From the plan (PLAN: Agents Lifecycle (B), "The card is the visible truth"):
//
//   "The assistant's line reports what came back and adds nothing. Where the
//    sentence and the card could disagree, the card is right."
//
// THAT RULE PRESUPPOSES THERE IS SOMETHING TO SAY BACK, and until this change
// there was not. A start answered with machine fields alone — a run id and a
// status — so an assistant told to report the answer and add nothing to it had
// only the envelope to report, and inside a third-party application that is
// exactly what a reader was shown: the tool result, printed. The same model on
// the same call relayed the REFUSAL as a sentence, because a refusal already
// answered with one. The difference was never the host and never the model; it
// was whether the platform's answer carried a sentence.
//
// SO THE PLATFORM WRITES IT, HERE, ONCE, and both doors onto the start road
// carry the same bytes: `agent_run`, which the conversation's assistant calls,
// and the site widget's `agent_named_start`, which relays this primitive's
// answer through its own narrower door. One wording, wherever it appears.
//
// CHOSEN BY THE STATUS THE START ANSWERED — never by anything a caller said, and
// never derived — so the two clauses cannot both be true of one turn: a run that
// parked is described as parked, a run that did not is described as running.
//
// EVENT TENSE WHERE THERE IS AN EVENT: this line is persisted with the turn and
// re-read long after the card beside it has settled, while the run it names goes
// on changing under it.
// "The run paused" and "The run started" record what happened; "the agent is
// running" would keep asserting a state that stopped being true the moment the
// run finished.
// A status that has NOT run has no event to record, and that is the one case
// where a state reading is the honest one (cinatra#3147): the line names the
// state the answer carried, the status it names is printed in the same
// sentence, and the card beside it is what a reader follows from there. What is
// never allowed is the reverse of both — an event sentence for a run that has
// not had the event.
//
// IT NAMES THE RUN. The card carries the run's own link, but the line is what
// makes the turn readable beside it — and a turn that never names the run it
// started cannot be read back later without the card.
// ---------------------------------------------------------------------------

/**
 * THE ONE REPLY RULE A START ANSWERS WITH — the same bytes on every door.
 *
 * From the plan (PLAN: Agents Lifecycle (B), "The card is the visible truth"):
 *
 *   "After the action fires, the card re-reads its state from the server and
 *    settles in place. The assistant's line reports what came back and adds
 *    nothing. Where the sentence and the card could disagree, the card is
 *    right."
 *
 * IT IS ONE RULE, AND THAT IS THE WHOLE POINT. `agent_run`'s description used to
 * carry two: say the platform's sentence back exactly, AND follow the start with
 * `agent_run_get` polling until a terminal status. In the turns the final W5d
 * pictures caught, the second one is what the model did: the widget's door, which
 * carried the reply rule ALONE, relayed the platform's sentence word for word on
 * every capture, while the chat host, whose door carried both, polled the run and
 * then wrote prose of its own about what it had found. Same platform, same
 * sentence on the wire, two sets of instructions, two answers. That is an
 * observation about what happened, not a law about models — and it is enough:
 * one rule cannot lose to a second rule that is not there.
 *
 * SO THE PROGRESS IS THE CARD'S JOB, SAID OUTRIGHT. The card re-reads the run and
 * settles in place; a model chasing the same run in the same turn can only
 * produce a second, staler account of it beside the card that is right. The read
 * primitive is still there for a person who asks how a run is doing — what is
 * gone is the ORDER to call it after a start.
 *
 * IT LIVES BESIDE THE SENTENCE IT GOVERNS, in this leaf that imports nothing, so
 * the primitive's own schema and the widget's narrower door can both carry the
 * identical bytes without either pulling a graph.
 */
export const RUN_START_REPLY_RULE =
  "The run's own card in the conversation re-reads the run's state and shows its progress, " +
  "so do not poll the run after a start and do not describe its progress yourself. " +
  "The answer carries `message` — the platform's own sentence about what happened — and that " +
  "sentence is your reply: say it back exactly as it is written, add nothing to it, and never " +
  "print the answer itself. When it refuses, relay the refusal the same way and do not try " +
  "another way.";

/** The clause for a start that parked on its recommendation checkpoint. */
export const RUN_START_PARKED_CLAUSE =
  "The run paused for a decision on the recommended skills.";

/**
 * The clause for a start that did not park.
 *
 * IT REPORTS THE EVENT, NOT A STATE, and that is what makes it safe to say
 * back later. "The agent is running" is a claim about NOW: the answer names a
 * status the moment the start returned, the card beside the line goes on
 * re-reading the run after the turn is written, and a run can also come back
 * already settled when a concurrent writer won the dispatch. Any of those makes
 * a present-tense claim false by the time a person reads it. "The run started"
 * is true from the moment it happens and stays true; the status the answer
 * actually named is in the sentence beside it, which is where a reader who
 * wants the state should get it.
 */
export const RUN_START_STARTED_CLAUSE = "The run started.";

/**
 * The clause for a start whose run is waiting for its schedule (cinatra#3044).
 *
 * THE TURN THAT INTRODUCES THE CARD MAY NOT CONTRADICT IT. A run that reaches
 * its schedule moment has not started: it stands at a card that is still asking
 * "When should this run?", and a line above that card reading "The run started."
 * — with a status token of `queued` beside it — is the one reading in the turn
 * that is false. This clause says what is true of the run AND points at the
 * thing that decides it, which is the card itself: where the sentence and the
 * card could disagree, the card is right, so the sentence defers to it in words.
 *
 * IT STAYS TRUE FOR THE WHOLE WAIT. The wait does not end at Confirm — a
 * confirmed schedule is armed, not started — so the same clause is correct
 * while the card is pending and after it has settled, and the turn does not
 * change its wording underneath a person who is reading it.
 */
export const RUN_START_SCHEDULE_WAIT_CLAUSE =
  "The run has not started: it is waiting for its schedule, and the card in " +
  "this conversation is where that schedule is decided.";

/**
 * The line the ratified drawing puts over a schedule that has not fired
 * (cinatra#2853 fix leg 2).
 *
 * Section VI gives a turn that carries a schedule card exactly one prose line,
 * and it is the section's own: "the first shown, configured and expired
 * readings drawn below all carry" this sentence word for word, in place of the
 * assistant's own lead-in. A schedule that has fired, or that was stopped,
 * carries its own sentence instead — see the fired and stopped sentences of
 * this file.
 */
export const RUN_START_SCHEDULE_PROPOSAL_SENTENCE =
  "Schedule proposal is ready. Confirm it on the card below and I will arm it; " +
  "change the rows first if it is not right.";

/**
 * Is this reading of a run one of a run WAITING FOR ITS SCHEDULE?
 *
 * ONE definition, so the sentence the start mints and the correction the
 * conversation applies cannot disagree about which runs are waiting. The
 * moment must be the schedule's own, and the run must be in one of the statuses
 * it holds before it has ever run (`PRE_EXECUTION_RUN_STATUSES` above) — which
 * is what keeps a `pending_trigger` reached for another reason, and a run that
 * has moved on past its schedule, out of it.
 */
export function runIsWaitingForItsSchedule(reading: {
  status: string | null | undefined;
  moment: string | null | undefined;
}): boolean {
  return (
    reading.moment === "schedule" &&
    typeof reading.status === "string" &&
    PRE_EXECUTION_RUN_STATUSES.has(reading.status)
  );
}

/**
 * THE STATUSES ONLY EXECUTION CAN REACH.
 *
 * A run is in one of these because a worker took it and ran it — there is no
 * road into `running`, `waiting_trigger` or `completed` that does not go
 * through the dispatch itself. `pending_approval` is deliberately NOT here: the
 * setup-interrupt loop reaches it straight from `queued`, before any step has
 * run. `failed` and `stopped` are not here either, and cannot be: both are
 * reachable from every live state, including the ones a run holds before it has
 * ever started.
 */
export const EXECUTED_RUN_STATUSES: ReadonlySet<string> = new Set<AgentRunStatus>([
  "running",
  "waiting_trigger",
  "completed",
]);

/**
 * DID THIS RUN ACTUALLY RUN (cinatra#3174 fix leg 1)?
 *
 * The question a spent one-off schedule turns on. Section VI gives the fired
 * reading its words — "It ran at the time you set" — and the first graded proof
 * round drew them over a run that never ran: its gate had been opened, the task
 * failed, and the run row carried no start stamp at all. The gate stamp answers
 * "the schedule was released", which is a different question, and the
 * transition table's own `armed->failed` edge ("defensive — failure during
 * arming/release") is the road that separates the two.
 *
 * TWO READINGS OF ONE RECORD, and the run's own row carries both. `startedAt`
 * is stamped when the run is dispatched into execution and stays stamped
 * whatever the run became afterwards, so a run that started and then failed HAS
 * run. Where the stamp is absent the status still answers for the statuses only
 * execution can reach, which keeps a producer that has not stamped it from
 * reading as a run that never happened.
 *
 * PURE, and in this leaf, so the resolver that elects the card's reading and
 * the sentence the turn says over it cannot come to two different answers.
 */
export function runHasActuallyRun(
  run: { status?: string | null; startedAt?: Date | string | null } | null | undefined,
): boolean {
  if (!run) return false;
  if (run.startedAt !== null && run.startedAt !== undefined) return true;
  return typeof run.status === "string" && EXECUTED_RUN_STATUSES.has(run.status);
}

/**
 * The clause for a start whose run was enqueued and has not been picked up.
 *
 * `queued` is pre-dispatch: the job is on the queue and no worker has taken it
 * yet. The line is composed at that instant and said back without a read of the
 * run, so "The run started." was a claim about something that had not happened.
 * This says the two things that ARE true then — the run is on the queue, and
 * nobody has to do anything more for it to run — so a reader is neither misled
 * nor left wondering whether the start needs chasing.
 */
export const RUN_START_QUEUED_CLAUSE = "The run is queued and will start on its own.";

/**
 * The clause for a start that landed on a human decision before running.
 *
 * `pending_approval` has TWO producers in the transition table above —
 * `queued->pending_approval` (the setup interrupt, nothing has executed) and
 * `running->pending_approval` (an interrupt raised mid-flight) — and a start
 * answer can carry either, because the lost-dispatch-race branch re-reads
 * whatever state the winning writer left. So this clause says only what is
 * true of BOTH: a decision is outstanding. It does not claim the run has yet
 * to start, and it does not name who may make the decision — standing is the
 * approval surface's own answer, not this sentence's.
 */
export const RUN_START_AWAITING_APPROVAL_CLAUSE = "The run is waiting for an approval.";

/**
 * The clause for a start held by a trigger that IS set — `armed`.
 *
 * `armed` is the one status where a trigger has actually been established
 * (`pending_trigger->armed` is its only producer besides `pending_input->armed`,
 * both of them a submitted trigger), and the release job is what moves it on.
 * Deliberately GENERIC about WHICH trigger: the schedule's own moment-specific
 * wording is a separate concern layered above this choice, and this clause has
 * to stay true of every trigger a run can wait on rather than describe one of
 * them.
 */
export const RUN_START_AWAITING_TRIGGER_CLAUSE =
  "The run is waiting for its trigger and has not started.";

/**
 * The clause for a start sitting in the trigger FORM — `pending_trigger`.
 *
 * Not the same state as `armed`, and this is why it cannot share its sentence:
 * `pending_trigger` means the trigger step is open and awaiting the person's
 * choice (see its own comment on the status union above), so no trigger exists
 * yet for the run to be waiting on. Saying it were "waiting for its trigger"
 * would hand a reader the same shape of untruth this whole block answers —
 * a sentence describing a thing that has not happened.
 */
export const RUN_START_TRIGGER_NOT_SET_CLAUSE =
  "The run has not started: its trigger is not set yet.";

/**
 * The clauses for a start that answered with a TERMINAL status.
 *
 * A start answer reaches these only through the lost-dispatch-race branch,
 * which re-reads the row a concurrent writer settled — and `failed` and
 * `stopped` are both reachable WITHOUT the run ever executing
 * (`queued->failed`, `pending_input->failed`, `armed->failed`,
 * `pending_trigger->failed`, and the matching `->stopped` cancel edges). So
 * neither may say "The run started."; each reports the outcome the status
 * names, which is true whether or not there was an execution. `completed` is
 * the terminal status that DOES imply one, and it keeps the started clause.
 */
export const RUN_START_FAILED_CLAUSE = "The run ended in failure.";
export const RUN_START_STOPPED_CLAUSE = "The run was stopped.";

/**
 * The floor for a status outside the vocabulary entirely.
 *
 * `describeStartedRun` takes `status: string` because the value crosses a wire,
 * so a string the union does not name can still arrive. It falls here rather
 * than back to `RUN_START_STARTED_CLAUSE` — the defect this whole block answers
 * was exactly a fallback that claimed a start for statuses nobody had
 * considered — and this clause errs the safe way, toward the card, which the
 * plan makes right wherever the two could disagree. A status ADDED to
 * `AgentRunStatus` never reaches this line: the clause table below is
 * exhaustive and will not compile without it.
 */
export const RUN_START_NOT_STARTED_CLAUSE = "The run has not started yet.";

/**
 * The clause EVERY run status is described with — one entry per status, and
 * exhaustive by the type checker.
 *
 * TYPED `Record<AgentRunStatus, string>` ON PURPOSE. The defect this block
 * answers was a fallback: a status nobody had considered fell through to a
 * sentence claiming a start. A lookup table keyed by `string` with a default
 * would have rebuilt exactly that, one status later. Here a status added to
 * `AgentRunStatus` fails to compile until somebody writes what is true of it,
 * which is the only guarantee that scales past this change.
 *
 * READ BY THE STATUS ALONE, so the sentence a person is handed cannot disagree
 * with the status printed beside it in the same line. Note this table is NOT
 * `PRE_EXECUTION_RUN_STATUSES`: that set answers a different question (which
 * statuses can never carry an execution record) and is deliberately not
 * consulted here.
 */
const RUN_START_CLAUSES: Readonly<Record<AgentRunStatus, string>> = {
  queued: RUN_START_QUEUED_CLAUSE,
  pending_input: RUN_START_PARKED_CLAUSE,
  pending_approval: RUN_START_AWAITING_APPROVAL_CLAUSE,
  pending_trigger: RUN_START_TRIGGER_NOT_SET_CLAUSE,
  armed: RUN_START_AWAITING_TRIGGER_CLAUSE,
  // These three DID start: `running` by definition, `waiting_trigger` only ever
  // from `running` (its single producer in the table above), and `completed`
  // only from `running` or a WayFlow resume that executed.
  running: RUN_START_STARTED_CLAUSE,
  waiting_trigger: RUN_START_STARTED_CLAUSE,
  completed: RUN_START_STARTED_CLAUSE,
  failed: RUN_START_FAILED_CLAUSE,
  stopped: RUN_START_STOPPED_CLAUSE,
};

/**
 * The platform's own report for a started run — the sentence the assistant says
 * back, on every host.
 *
 * PURE, and deliberately in this leaf: the report is chosen by the run status
 * whose vocabulary lives here, and this module imports nothing, so the sentence
 * can be read by a test, by the primitive that mints it and by the surfaces that
 * pin it without any of them pulling a graph.
 */
export function describeStartedRun(input: {
  agentTitle?: string | null;
  packageName: string;
  runId: string;
  status: string;
  /**
   * The lifecycle moment the run stands at, where the caller already knows it.
   * Absent means "not known here", which is the ordinary dispatch case: the
   * schedule moment opens later, and the turn's own correction below is what
   * reconciles the sentence with the card when it does.
   */
  moment?: string | null;
}): string {
  // THE SENTENCE MAY NOT OUTRANK THE CARD BENEATH IT. A run waiting for its
  // schedule has not started and is not queued, so neither word is said and
  // the status token — the one that read `queued` over a card still asking
  // "When should this run?" — is not printed at all.
  //
  // NARROWED TO THE READING THE DRAWING DRAWS, NOT TO A STATUS (cinatra#3174,
  // criterion 3, as this branch reconciles with cinatra#3044). #3174 first
  // keyed the plain-prose line on `armed` and `pending_trigger` alone, which is
  // one status too wide: the immediate-trigger release road leaves a run
  // `pending_trigger` with no lifecycle moment at all, there is no card beneath
  // THAT turn, and its line is the only place a reader can pick the run up
  // from. The reading the drawing draws is the one `runIsWaitingForItsSchedule`
  // names, and it is this branch — already, on `main` — that the status token
  // is not printed in.
  //
  // AND THE DISPATCH HEAD GOES WITH IT (cinatra#3174 fix leg 1). The first
  // graded proof round measured what was left: the status token was gone and
  // the line still drew "Dispatched" over two monospace code chips — the
  // package and the run id — above a card the drawing draws with plain prose
  // over it. Section VI's own examples speak in words and carry no chip and no
  // token in any of their five pictures, and its rule for the turn is that the
  // card "is the only thing drawn". So this reading is the clause, whole, and
  // nothing else.
  //
  // THE CHAIN THAT KEPT THE RUN ID IS KEPT ANOTHER WAY. The two corrections
  // this module mints are a chain — a turn corrected to the wait is corrected
  // again to the fired reading when the one-off fires — and the second pass
  // used to find the first pass's sentence through the run id in it. It now
  // finds the STANDING clause instead, and refuses where a turn carries more
  // than one of them; see `correctRunStartSentenceForFiredSchedule`.
  if (runIsWaitingForItsSchedule({ status: input.status, moment: input.moment ?? null })) {
    return RUN_START_SCHEDULE_WAIT_CLAUSE;
  }
  // The status decides, and every status the vocabulary knows has its own
  // sentence — no status falls through to another status's claim. `status` is
  // widened to `string` on this boundary (the answer crosses a wire), so a
  // value outside the vocabulary lands on the floor rather than on a start it
  // cannot vouch for: the sentence still prints the status the answer named,
  // and the card beside the line is right where the two could disagree.
  const title = input.agentTitle?.replace(/`/g, "").replace(/\s+/g, " ").trim();
  const agent = title ? `agent: \`${title}\`, ` : "";
  const clause = RUN_START_CLAUSES[input.status as AgentRunStatus] ?? RUN_START_NOT_STARTED_CLAUSE;
  return (
    `Dispatched \`${input.packageName}\` (${agent}runId: \`${input.runId}\`, ` +
    `status: \`${input.status}\`). ${clause}`
  );
}

/**
 * THE LINE THE RATIFIED DRAWING PUTS OVER A FIRED ONE-OFF'S READING
 * (cinatra#3044).
 *
 * Section VI's fifth reading gives the card its own words, and its example
 * draws them as the assistant's whole line above the read-only rows:
 *
 *   "It ran at the time you set. A one-time schedule is spent once it fires, so
 *    the rows below are the record of it and cannot be changed."
 *
 * IT REPLACES THE PLATFORM'S SENTENCE RATHER THAN CLAUSING IT. Every other
 * correction in this module swaps the CLAUSE after a head that names the
 * package and the run, because in each of those readings the run is still the
 * subject: it is queued, waiting, parked. Over a spent one-off the subject is
 * the schedule, and the drawing writes it as one standing sentence with no
 * dispatch head at all -- so the head goes with the clause. A line that kept
 * "Dispatched `pkg` (runId: `...`, status: `queued`)." over a schedule that has
 * already run would be the same untruth this module exists to answer, said in
 * the tense the drawing explicitly retires.
 *
 * ONLY A ONE-OFF EVER REACHES IT. "Only a one-off -- Run right after setup or
 * Schedule for later -- reaches this reading. A recurring schedule is never
 * spent by firing." The decision is not taken here: this leaf is pure and the
 * one thing that knows a schedule was spent is the CARD's own resolved reading,
 * which is what asks for this sentence.
 */
export const RUN_START_SCHEDULE_FIRED_SENTENCE =
  "It ran at the time you set. A one-time schedule is spent once it fires, " +
  "so the rows below are the record of it and cannot be changed.";

/**
 * THE LINE THE RATIFIED DRAWING PUTS OVER A FIRED RECURRING SCHEDULE
 * (cinatra#3174 fix leg 3, criterion 4).
 *
 * Section VI's fifth reading is not the fourth one. Its own example draws the
 * assistant's whole line above the still-editable rows:
 *
 *   "It is still recurring, so the rows below still take a change — it applies
 *    to the runs still to come."
 *
 * and its note-line says why the two readings cannot share a sentence: "A
 * recurring schedule is never spent by firing: its past runs are history and
 * its runs still to come stay changeable, so it keeps editable rows over Save
 * changes, and gains Cancel schedule beside them."
 *
 * THE SECOND GRADED ROUND MEASURED THE NEVER-FIRED SENTENCE HERE. A recurring
 * schedule that had genuinely fired drew the wait clause, which says the run
 * has not started — of a schedule that had already run once and will run again.
 *
 * IT REPLACES THE PLATFORM'S SENTENCE WHOLE, for the same reason the spent
 * one-off's does: the drawing writes it as one standing sentence with no
 * dispatch head, and the subject is the schedule rather than the run.
 */
export const RUN_START_SCHEDULE_FIRED_RECURRING_SENTENCE =
  "It is still recurring, so the rows below still take a change — " +
  "it applies to the runs still to come.";

/**
 * THE LINE THE RATIFIED DRAWING PUTS OVER A SCHEDULE THAT WAS STOPPED
 * (cinatra#3174 fix leg 8, criterion 4; the words corrected in cinatra#3304).
 *
 * SECTION VI GIVES THE STOPPED READING ITS OWN PAST-TENSE LINE. Cancel schedule
 * "appears only where the schedule is recurring, and it stops the recurring
 * schedule and then leaves the rows no longer editable", and the section's note
 * for the reading it leaves behind reads:
 *
 *   "Once it is stopped, the turn says so in the past tense. Above a stopped
 *    recurring card the one line the rule above fixes for every reading is The
 *    recurring schedule was stopped; its rows are no longer editable. — it
 *    reports the press that was already taken, and it is never the description
 *    of the control itself, which speaks of a press still to come."
 *
 * So this sentence is a REPORT. By the time the turn carrying it is drawn the
 * press has been made, and the line says what happened to the schedule.
 *
 * THE CONTROL'S DESCRIPTION IS NOT THIS READING'S SENTENCE. The words about
 * pressing Cancel schedule belong to section VI's FIRED-RECURRING note, where
 * the control still stands on the floor and the press is still to come. Fix leg
 * 8 took that description as this reading's sentence, and the seventh graded
 * round of cinatra#3193 measured what it reads like after the stop: a settled
 * turn describing an action the reader had already taken. The description stays
 * where the drawing puts it, and this reading takes the report above.
 *
 * WHY IT CANNOT SHARE THE FIRED-RECURRING SENTENCE. The fourth graded round
 * pressed Cancel schedule, confirmed it, and measured the card go read-only and
 * floorless exactly as the section draws it — over a turn that still said "It is
 * still recurring, so the rows below still take a change". A schedule that was
 * just stopped has no runs still to come and its rows take nothing, so that
 * sentence is the same untruth the two fired sentences exist to answer, said
 * one reading later.
 *
 * THE FIRING DOES NOT DECIDE IT. `firedOnce` stays true after the stop — it is
 * history and history does not un-happen — so the stopped reading is elected
 * off the schedule's own durable `stopped`, which is also what the card's rows
 * already freeze on. A stopped schedule that never fired reads the same way for
 * the same reason: what the sentence says is that the rows are not editable.
 */
export const RUN_START_SCHEDULE_STOPPED_RECURRING_SENTENCE =
  "The recurring schedule was stopped; its rows are no longer editable.";

/** Regex-escape a literal. */
function escapeLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Every clause the platform mints after the start head, longest first (see below). */
const PLATFORM_START_CLAUSES: readonly string[] = [
  ...new Set([
    ...Object.values(RUN_START_CLAUSES),
    RUN_START_NOT_STARTED_CLAUSE,
    RUN_START_PARKED_CLAUSE,
    RUN_START_SCHEDULE_WAIT_CLAUSE,
  ]),
].sort((a, b) => b.length - a.length);

/**
 * THE PLATFORM'S OWN SENTENCE FOR ONE RUN, as a pattern.
 *
 * EVERY CLAUSE THIS MODULE MINTS, and nothing else. The set is read off the
 * status table itself rather than listed by hand, so a status given its own
 * sentence is correctable the day it is added: a platform sentence a corrector
 * does not recognise is a sentence left claiming a tense the run's row does not
 * support, which is the whole defect these functions answer, and a hand-kept
 * list is how one gets missed.
 *
 * THE CORRECTED CLAUSES ARE IN THE SET TOO, which is what makes the corrections
 * idempotent: a turn that has already been corrected matches WHOLE and is
 * replaced by the identical bytes, rather than matching its head and growing a
 * second clause.
 *
 * LONGEST FIRST. Alternation is ordered, and three of these clauses share the
 * head "The run has not started"; a shorter one placed first would match that
 * head and leave the rest of a longer clause standing beside the replacement.
 *
 * ONE definition, so the two corrections below cannot come to disagree about
 * which sentences are the platform's to rewrite.
 */
function platformStartSentencePattern(runId?: string): RegExp {
  const clauses = PLATFORM_START_CLAUSES.map(escapeLiteral).join("|");
  const id = runId === undefined ? "[^`\\r\\n]+" : escapeLiteral(runId);
  return new RegExp(
    "Dispatched\\s+`([^`\\n]+)`\\s+\\((?:agent:\\s*`([^`\\n]*)`,\\s*)?runId:\\s*`" +
      id +
      "`(?:,\\s*status:\\s*`([^`\\n]*)`)?\\)\\.(?:[ \\t]*(" +
      clauses +
      "))?",
    "g",
  );
}

/**
 * A CLAUSE-LESS SENTENCE IS ONLY THE PLATFORM'S WHEN IT STANDS ALONE. One door
 * mints the head with no clause after it, and that door writes the sentence as
 * the whole line. The same characters INSIDE prose are a quotation of the line,
 * not the line, so a clause-less match counts only when nothing but whitespace
 * shares its line. A match that carries one of the minted clauses is the
 * platform's wherever it stands.
 *
 * A line ends at LF or at CRLF: a carriage return just before the line break
 * is part of the break, not a word that shares the line.
 *
 * ONE rule, read by both the renderer's question below and the corrections'
 * rewrite, so the two take the same complete matches as the platform's sentence.
 */
function isThePlatformsOwnMatch(
  text: string,
  match: string,
  clause: string | undefined,
  offset: number,
): boolean {
  if (clause !== undefined) return true;
  const before = text.slice(0, offset);
  const after = text.slice(offset + match.length);
  return /(?:^|\n)[ \t]*$/.test(before) && /^[ \t]*\r?(?:\n|$)/.test(after);
}

/**
 * A LINE STILL ARRIVING. While the model streams the line back, the text part
 * grows chunk by chunk, so the renderer reads states such as "Dispatched … ).
 * The run": the head is complete and the clause is not yet. Such a state ends
 * the text with a strict prefix of one of the minted clauses and nothing else
 * after the head. Read as the platform's line, it keeps the line where the
 * finished line will stand, so the line does not drop beneath the run's row
 * and come back up inside one streamed sentence. A text that goes on past the
 * prefix, or whose words leave every minted clause, is not this state.
 *
 * KNOWN LIMIT: this holds only for a line that stands alone. The state does not
 * read what stands before the head. So a line that follows other words on its
 * line ("Sure. Dispatched … ).") is not read while its head ends the text, and
 * is read from the first letters of its clause on; a head quoted inside prose
 * that ends the text in a clause prefix is read as the platform's line; and a
 * paraphrased line is read while its words still begin a minted clause and not
 * after they leave it. Such a line can move while it streams in; the finished
 * text is drawn as the stands-alone rule and the clauses read it.
 */
function endsInAMintedClauseStillArriving(after: string): boolean {
  const rest = after.replace(/^[ \t]+/, "");
  if (rest.length === 0 || /[\r\n]/.test(rest)) return false;
  return PLATFORM_START_CLAUSES.some(
    (clause) => clause.length > rest.length && clause.startsWith(rest),
  );
}

/**
 * DOES THIS TEXT CARRY THE PLATFORM'S OWN START SENTENCE FOR THIS RUN?
 * (cinatra#3062, §V: "the assistant says it dispatched the agent and that the
 * run paused for a decision on the recommended skills — … — and that same turn
 * carries the chip-row beneath the line".)
 *
 * The conversation reads downwards, so the line that says the run was
 * dispatched stands above the run's own cards. The start's tool result reaches
 * the turn BEFORE the model says the line back, so the turn's ordered trace
 * carries the run's part first and the line after it; the renderer asks this to
 * draw that one line above the run's slot. It reads the same pattern and the
 * same stands-alone rule (`isThePlatformsOwnMatch`) as the corrections below,
 * so a finished clause-less sentence quoted inside prose is not the platform's
 * here either. It takes one state more than the corrections: a line still
 * arriving (`endsInAMintedClauseStillArriving`), which the corrections leave
 * alone, because they rewrite a finished sentence. That state does NOT apply
 * the stands-alone rule (see its known limit). Pure: it reads, it rewrites
 * nothing.
 */
export function textCarriesRunStartSentence(text: string, runId: string): boolean {
  if (!runId) return false;
  for (const m of text.matchAll(platformStartSentencePattern(runId))) {
    const offset = m.index ?? 0;
    if (isThePlatformsOwnMatch(text, m[0], m[4], offset)) return true;
    if (m[4] === undefined && endsInAMintedClauseStillArriving(text.slice(offset + m[0].length))) {
      return true;
    }
  }
  return false;
}

// Compare only the fixed parts of a head, ignoring the values between backticks.
function unfinishedStartHead(line: string): boolean {
  if (!line.startsWith("Dispatched `")) return false;
  const skeleton = line.replace(/`[^`\r\n]*`?/g, "`");
  return ["", "agent: `, "].some((agent) =>
    ["", ", status: `"].some((status) => {
      const head = `Dispatched \` (${agent}runId: \`${status}).`;
      return skeleton !== head && head.startsWith(skeleton);
    }),
  );
}

/**
 * CORE'S SENTENCE BEGINS ITS LINE, because the assistant is told to say it back
 * with nothing added. Before it stands at most one list marker, or the sentence
 * drawn just before it. With anything else there, in a quote block or in a code
 * block, it is a quotation and keeps its characters.
 */
function beginsItsLine(text: string, drawnTo: number, offset: number): boolean {
  const earlier = text.slice(0, offset).split("\n");
  const line = earlier.pop()!;
  const opens = drawnTo > offset - line.length
    ? /^[ \t]*$/.test(text.slice(drawnTo, offset))
    : /^ {0,3}(?:(?:[-*+•]|\d+[.)])(?: {1,4}| ?\t))?$/.test(line);
  if (!opens) return false;
  let fence = "";
  let least = 0;
  let most = 0;
  let quoted = false; // an open quote block goes on until a blank line or a fence
  // The lines above as the chat reads them: the four list rules of `normalizeCoreMarkdown`, in its order.
  const above = earlier.join("\n").replace(/([^\n]) • /g, "$1\n• ").replace(/^• /gm, "- ")
    .replace(/^•\n(?=[^\n])/gm, "- ").replace(/^(\d+\.)\n(?=[^\n])/gm, "$1 ");
  for (const before of above.split("\n")) {
    const mark = /^(\s*(?:(?:[-*+]|\d+[.)])\s+)*)(`{3,}(?=[^`\n]*$)|~{3,})([^\n]*)$/.exec(before);
    if (fence) {
      // A closing fence has no list marker. After a fence on a list marker it stands in that item's text column
      // or up to three spaces deeper; otherwise no deeper than the opening one or three spaces.
      const at = mark && !mark[1]!.trim() ? mark[1]!.length : -1;
      if (at >= least && at <= most && mark![2]!.startsWith(fence) && !mark![3]!.trim()) fence = "";
    } else if (mark) {
      fence = mark[2]!;
      const listed = Boolean(mark[1]!.trim());
      least = listed ? mark[1]!.length : 0;
      most = listed ? mark[1]!.length + 3 : Math.max(mark[1]!.length, 3);
      quoted = false;
    } else if (before.trim() === "") {
      quoted = false;
    } else if (/^\s*(?:(?:[-*+]|\d+[.)])\s+)*>/.test(before)) {
      quoted = true;
    }
  }
  return !fence && !quoted;
}

/**
 * Keep run identifiers in the transcript until the last step before Markdown.
 * The drawn line names the agent and says what the stored status says: that it
 * has started, or that status's own sentence. `plain` gives the words as a
 * person reads them; without it the name is written as character references, so
 * Markdown reads no mark in it.
 */
export function drawRunStartSentence(text: string, { streaming = false, plain = false } = {}): string {
  if (!text.includes("Dispatched")) return text;
  let drawn = "";
  let cursor = 0;
  for (const match of text.matchAll(platformStartSentencePattern())) {
    const [, packageName, title, status, clause] = match;
    const offset = match.index ?? 0;
    const end = offset + match[0].length;
    const after = text.slice(end);
    const arriving = clause === undefined && endsInAMintedClauseStillArriving(after);
    // Core writes the status into every sentence. Without its clause, the sentence is all its line says.
    if (status === undefined || (clause === undefined && !arriving && !/^[ \t]*\r?(?:\n|$)/.test(after))) continue;
    if (!beginsItsLine(text, cursor, offset)) continue;

    const name = title?.trim() || packageName!.split("/").pop()!
      .split(/[-_.]+/)
      .filter(Boolean)
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join(" ");
    const shown = plain ? name : name.replace(/[\p{P}\p{S}]/gu, (mark) => `&#${mark.codePointAt(0)};`);
    drawn += text.slice(cursor, offset) + (EXECUTED_RUN_STATUSES.has(status)
      ? `${shown} has started.`
      : `${shown}: ${RUN_START_CLAUSES[status as AgentRunStatus] ?? RUN_START_NOT_STARTED_CLAUSE}`);
    cursor = arriving ? text.length : end;
  }
  // A line that is still arriving shows no identifier: it waits until its head is whole.
  if (streaming) {
    const lineStart = text.lastIndexOf("\n") + 1;
    const at = text.indexOf("Dispatched `", Math.max(cursor, lineStart));
    if (at >= 0 && unfinishedStartHead(text.slice(at)) && beginsItsLine(text, cursor, at)) {
      return drawn + text.slice(cursor, Math.max(cursor, lineStart));
    }
  }
  return drawn + text.slice(cursor);
}

/**
 * Rewrite the platform's own start sentence for ONE run, wherever it stands in
 * a turn's text, and leave everything else byte-identical.
 *
 * A clause-less match is taken only when it stands alone on its line
 * (`isThePlatformsOwnMatch` above): a corrector that rewrote a quotation of the
 * line would be a second author of the turn.
 */
function rewritePlatformStartSentence(input: {
  text: string;
  runId: string;
  replace: (packageName: string) => string;
}): string {
  return input.text.replace(
    platformStartSentencePattern(input.runId),
    (
      match: string,
      packageName: string,
      _title: string | undefined,
      _status: string | undefined,
      clause: string | undefined,
      offset: number,
    ) => {
      if (!isThePlatformsOwnMatch(input.text, match, clause, offset)) return match;
      return input.replace(packageName);
    },
  );
}

/**
 * THE SENTENCE THE PLATFORM ALREADY MINTED, CORRECTED AT THE CARD
 * (cinatra#3044).
 *
 * WHY A CORRECTION AND NOT A BETTER CHOICE AT THE START. The start answers the
 * instant the run is dispatched, and the schedule moment opens later — after
 * the setup card's own Continue, in the executor. The sentence is frozen into
 * the turn before the park exists, so no clause chosen at that instant can know
 * about it. What the conversation CAN know, at the moment it draws the card, is
 * that this very run is standing at its schedule moment; so the turn's line is
 * re-read against the run's own row there, and a line that claims a tense the
 * row does not support is replaced with the one it does.
 *
 * NARROW BY CONSTRUCTION. It rewrites only the platform's OWN sentence, only
 * for the run named in it, and only where that sentence carries one of the
 * clauses this module mints. Prose the model wrote, another run's sentence, and
 * a sentence already corrected are all returned untouched — a correction that
 * could reach arbitrary text would be a second author of the turn.
 *
 * PURE, and in this leaf, so the surface that draws the card and the primitive
 * that mints the sentence say the same words without either pulling a graph.
 */
export function correctRunStartSentenceForScheduleWait(input: {
  text: string;
  runId: string;
}): string {
  return rewritePlatformStartSentence({
    text: input.text,
    runId: input.runId,
    replace: (packageName) =>
      describeStartedRun({
        packageName,
        runId: input.runId,
        status: "pending_trigger",
        moment: "schedule",
      }),
  });
}

/**
 * THE SAME SENTENCE, OVER A ONE-OFF THAT HAS ALREADY FIRED (cinatra#3044).
 *
 * The wait correction above answers a run standing AT its schedule. This one
 * answers the reading after it: the one-off fired, the run moved on, and the
 * card beneath the line settled into the record of a schedule that is spent.
 * The line frozen into the turn at dispatch still said the run was queued and
 * would start on its own, which is now false in both halves — it has started,
 * and nothing is waiting to start it.
 *
 * IT IS THE DRAWING'S SENTENCE, WHOLE. See
 * `RUN_START_SCHEDULE_FIRED_SENTENCE` for why the dispatch head goes with the
 * clause rather than staying above it.
 *
 * IDEMPOTENT AND NARROW, on exactly the same terms as the wait correction: the
 * replacement carries no dispatch head, so a corrected line no longer matches
 * the platform's own pattern and a second pass changes nothing at all. The
 * headless fallback is narrow for a second reason as well — it refuses unless
 * the caller can name this run as the turn's only schedule run; see
 * `thisRunIsTheOnlyScheduleRun`.
 *
 * THE TWO CORRECTIONS CANNOT BOTH APPLY TO ONE RUN. A run is either standing at
 * its schedule or past it, and the container that reports these two answers
 * reads both off the same reading — so whichever runs first, the other finds no
 * platform sentence left for that run to rewrite.
 */
export function correctRunStartSentenceForFiredSchedule(input: {
  text: string;
  runId: string;
  /**
   * EVERY SCHEDULE RUN THIS TURN IS DRAWING A CARD FOR, this one included.
   *
   * The headless fallback below has no run id to key on, so its narrowness has
   * to come from the caller: it may only rewrite a standing clause where this
   * run is the ONLY schedule run in the turn, because a turn with a second one
   * may be holding that second run's line. Omitted reads as unknown, and an
   * unknown turn refuses — a correction that cannot prove whose line it is
   * rewriting does not rewrite one.
   */
  scheduleRunIds?: readonly string[];
  /**
   * WHICH OF THEM HAVE FIRED, this one included (converge round).
   *
   * The refusal above is the right answer while another run in the turn is
   * still waiting — its line must go on saying so. It is the WRONG answer once
   * every schedule run in the turn has fired: each standing clause then belongs
   * to a run that has fired, the drawing gives all of them the same sentence,
   * and refusing would leave a turn saying "the run has not started" about runs
   * that all have — permanently, because a corrected line carries no run id for
   * the keyed road to find later. Omitted reads as unknown, which refuses.
   */
  firedScheduleRunIds?: readonly string[];
}): string {
  return correctRunStartSentenceForFiredReading(input, RUN_START_SCHEDULE_FIRED_SENTENCE);
}

/**
 * THE SAME CORRECTION, OVER A RECURRING SCHEDULE THAT HAS FIRED (cinatra#3174
 * fix leg 3, criterion 4).
 *
 * Section VI gives this reading its own sentence — see
 * `RUN_START_SCHEDULE_FIRED_RECURRING_SENTENCE` — and the second graded proof
 * round measured the never-fired wait clause over it. The narrowness is
 * IDENTICAL to the spent one-off's, and deliberately shares its implementation:
 * the keyed road rewrites only the platform's own sentence for the run named in
 * it, and the headless road refuses unless the caller can prove whose standing
 * clause it is rewriting.
 *
 * THE TWO FIRED READINGS CANNOT COLLIDE ON THE HEADLESS ROAD. A caller passes
 * `firedScheduleRunIds` for the reading it is correcting, so the "every run has
 * fired" lift is only taken where every schedule run in the turn is in THAT
 * reading; a turn holding one spent one-off and one fired recurring schedule
 * lifts neither, and each keyed sentence is still corrected by run id.
 */
export function correctRunStartSentenceForFiredRecurringSchedule(input: {
  text: string;
  runId: string;
  scheduleRunIds?: readonly string[];
  firedScheduleRunIds?: readonly string[];
}): string {
  return correctRunStartSentenceForFiredReading(
    input,
    RUN_START_SCHEDULE_FIRED_RECURRING_SENTENCE,
  );
}

/** The body both fired corrections share; only the drawing's sentence differs. */
function correctRunStartSentenceForFiredReading(
  input: {
    text: string;
    runId: string;
    scheduleRunIds?: readonly string[];
    firedScheduleRunIds?: readonly string[];
  },
  sentence: string,
): string {
  const keyed = rewritePlatformStartSentence({
    text: input.text,
    runId: input.runId,
    replace: () => sentence,
  });
  if (keyed !== input.text) return keyed;
  const onlyThisRun = thisRunIsTheOnlyScheduleRun(input.runId, input.scheduleRunIds);
  const everyRunFired = everyScheduleRunHasFired(
    input.scheduleRunIds,
    input.firedScheduleRunIds,
  );
  if (!onlyThisRun && !everyRunFired) return input.text;
  return rewriteStandingWaitClause(keyed, sentence, everyRunFired && !onlyThisRun);
}

/**
 * IS EVERY SCHEDULE RUN IN THIS TURN PAST ITS SCHEDULE (converge round)?
 *
 * The second road to an unambiguous rewrite, and it does not need to tell the
 * clauses apart: where every schedule run the turn draws has fired, every
 * standing clause in it belongs to a fired run, and §VI gives them all one
 * sentence — so rewriting all of them says nothing about any run that is not
 * true of it. Unknown on either side refuses, and an empty turn is not a turn
 * whose runs have all fired.
 */
function everyScheduleRunHasFired(
  scheduleRunIds: readonly string[] | undefined,
  firedScheduleRunIds: readonly string[] | undefined,
): boolean {
  if (scheduleRunIds === undefined || firedScheduleRunIds === undefined) return false;
  if (scheduleRunIds.length === 0) return false;
  return scheduleRunIds.every((id) => firedScheduleRunIds.includes(id));
}

/**
 * IS THE STANDING CLAUSE PROVABLY THIS RUN'S (cinatra#3174 fix leg 1, converge)?
 *
 * A standing wait clause names no run, so a turn drawing TWO schedule runs can
 * hold either one's line — and the caller applies this correction for every
 * fired run against every text part it draws, so the run whose sentence is not
 * in this part would otherwise reach into the part that holds the OTHER run's
 * line and tell the reader that a run still waiting has already run. That is
 * the same false reading fix leg 1 exists to remove.
 *
 * So the fallback is bought with the caller's own knowledge: it applies only
 * where this run is the single schedule run the turn is drawing. Unknown
 * refuses. The cost of refusing is a line that still says the run is waiting —
 * visibly stale, and correctable by the keyed road on the next mint; the cost
 * of guessing is a sentence about the wrong run.
 */
function thisRunIsTheOnlyScheduleRun(
  runId: string,
  scheduleRunIds: readonly string[] | undefined,
): boolean {
  if (scheduleRunIds === undefined) return false;
  return scheduleRunIds.every((id) => id === runId);
}

/**
 * THE SECOND HALF OF THE CHAIN, OVER A LINE THAT NO LONGER NAMES ITS RUN
 * (cinatra#3174 fix leg 1).
 *
 * The wait reading is now the clause alone — section VI draws no chip and no
 * token over this card — so a turn already corrected to it carries nothing to
 * key on. This finds that standing clause and replaces it with the drawing's
 * own sentence for the reading that follows it.
 *
 * IT REFUSES RATHER THAN GUESSES. Narrowness is what the run id used to buy,
 * and it is bought here by ambiguity instead: a turn carrying TWO standing wait
 * clauses has two runs waiting and this function cannot tell which one fired,
 * so it changes nothing at all. A turn with one is unambiguous, and the caller
 * only asks about a run whose card it is drawing.
 *
 * `all` LIFTS THAT REFUSAL, and only its caller may lift it: it is set where
 * every schedule run in the turn has fired, which is the one arrangement in
 * which telling the clauses apart does not matter — each of them belongs to a
 * run that has fired and the drawing gives every one of them this sentence.
 *
 * AND ONLY WHERE THE CLAUSE OWNS ITS LINE, the same rule the keyed rewrite
 * takes for a clause-less head: the same characters inside prose are a
 * quotation of the line, not the line, and rewriting a quotation would make
 * this a second author of the turn.
 */
function rewriteStandingWaitClause(
  text: string,
  sentence: string,
  all: boolean = false,
): string {
  const clause = escapeLiteral(RUN_START_SCHEDULE_WAIT_CLAUSE);
  const standing = new RegExp("(?:^|\\n)[ \\t]*" + clause + "[ \\t]*(?=\\n|$)", "g");
  const hits = text.match(standing);
  if (hits === null) return text;
  if (!all && hits.length !== 1) return text;
  return text.replace(standing, (match) =>
    match.replace(RUN_START_SCHEDULE_WAIT_CLAUSE, sentence),
  );
}

// ---------------------------------------------------------------------------
// THE ONE GRAMMAR of the optional start key of `agent_run` (cinatra#6285 step 4;
// the start-key rules live in ./run-start-creation-preflight). The tool schema
// (./mcp/schemas) and the handler both read it from here, a leaf that imports
// nothing, so the handler does not load the schema module, and tests that mock
// ./wayflow-url need to know nothing about the key.
// ---------------------------------------------------------------------------
export const AGENT_RUN_START_KEY_RE = /^[A-Za-z0-9._:/-]{1,200}$/;
export const AGENT_RUN_START_KEY_GRAMMAR = "1 to 200 characters: letters, digits and . _ : / -";

/** A caller can explain a refused start without quoting the handler's error. */
export const START_REFUSAL = {
  unavailable: "AGENT_START_UNAVAILABLE",
  notInstalled: "AGENT_NOT_INSTALLED",
  past: "START_AT_PAST",
  project: "AGENT_START_PROJECT_DENIED",
  otherAgent: "AGENT_RUN_START_KEY_OTHER_AGENT",
  otherScope: "AGENT_RUN_START_KEY_OTHER_SCOPE",
  notCompared: "AGENT_RUN_START_KEY_NOT_COMPARED",
  unreadable: "AGENT_RUN_START_KEY_UNREADABLE",
} as const;

export const START_AT_PAST =
  "startAt is in the past or less than a second away. A run can only be set to start later. Nothing was started.";

/** The one sentence a refused run tool call is answered with. */
export const RUN_ACTION_REFUSED = "The run's tool call was refused.";

// The refusal of an item used before a retry of the failed run (cinatra#7272), and its sentence. The MCP boundary and the
// passthrough both answer it; they live here because this module imports nothing.
export const EARLIER_RELEASE = "action_already_used_in_run";
export const SETTLED_ITEM = "This item was already sent, or sending it was tried, earlier in this run. It is settled. Do not call again for this item. It can be sent in a new run.";

/** The sentences of a refused call that a flow step makes without a model of a tool declared `passthroughStep`
 * (cinatra#3745), by the refusal's code. Fixed texts: no tool, step or stored value is named. */
export const PASSTHROUGH_STEP_REFUSALS: Readonly<Record<string, string>> = {
  passthrough_step_unverified: "The host could not verify which step of the running agent made this call.",
  passthrough_step_tool_not_listed: "This step of the agent's flow does not call this tool.",
  passthrough_step_not_publishing: "This tool writes outside, so only a top-level publishing step of the agent's flow may call it.",
  passthrough_step_declaration_refused: "The connector's declaration of this tool does not allow a flow step to call it.",
  passthrough_step_arguments_invalid: "The tool does not accept the arguments of this call.",
  passthrough_step_argument_unreadable: "The flow writes an argument of this call in a form the host cannot compare with what the person released.",
  passthrough_step_argument_not_released: "An argument of this call is not what the person released.",
  passthrough_step_argument_not_shown: "An argument of this call was not shown to the person who released it.",
  passthrough_step_not_authorized: "The person this run works for may not call this tool here.",
  action_executed_source_missing_or_stale: "The run has stopped, or it no longer runs the flow this step belongs to.",
  action_run_source_stale: "The run has stopped, or it no longer runs the flow this step belongs to.",
  action_person_decision_already_consumed: "This release was already used for one call. A person must release the step again.",
  action_release_on_earlier_reviews: "This release rests on a review of an earlier run, so a flow step cannot write with it.",
  [EARLIER_RELEASE]: SETTLED_ITEM,
};

/** The sentence that answers a refused call of that road; the general one for a code without its own. */
export function passthroughStepRefusalText(code: string): string {
  return Object.prototype.hasOwnProperty.call(PASSTHROUGH_STEP_REFUSALS, code) ? PASSTHROUGH_STEP_REFUSALS[code]! : RUN_ACTION_REFUSED;
}

// The address is HOST_PASSTHROUGH_URL of artifact-binding.ts, written out: this module is loaded by the pages.
const refusalPrefix = "error executing POST request to {{CINATRA_BASE_URL}}/api/agents/passthrough: 403, ";

/** Read a fixed host refusal from the runtime's failed POST message. */
export function readPassthroughStepRefusal(text: string): { code: string; sentence: string } | null {
  if (typeof text !== "string" || !text.startsWith(refusalPrefix)) return null;
  const payload = text.slice(refusalPrefix.length);
  if (!/^\{.*\}$/.test(payload)) return null;
  try {
    const body: Record<string, unknown> = JSON.parse(payload);
    const { code } = body;
    if (typeof code !== "string" || !Object.hasOwn(PASSTHROUGH_STEP_REFUSALS, code)) return null;
    const sentence = PASSTHROUGH_STEP_REFUSALS[code]!;
    if (body.error !== sentence || Object.keys(body).length !== 2) return null;
    return { code, sentence };
  } catch {
    return null;
  }
}

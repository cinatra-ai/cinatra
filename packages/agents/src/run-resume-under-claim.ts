import "server-only";

// ---------------------------------------------------------------------------
// run-resume-under-claim (cinatra#4245 change B): the WayFlow branch of
// `agent_run_resume` and the compare-and-set of `agent_run_stop` under the pause
// claim, here because the size ratchet of mcp/handlers.ts only shrinks, and the
// two steps every claimer shares.
//
// The order of a resume: read the generation, claim, the steps before the fence,
// fence, record the answer, send, handle the answer, settle. A stop that commits
// before the fence wins: the status change clears the claim, the fence then fails
// and nothing is sent. A stop during a live send loses: the seam refuses it with
// `pause_resume_in_flight`. A lost fence gives this claim back (a no-op when the
// claim is no longer this resume's).
//
// What records the answer (the prompt row) runs only after a fence this claimer
// won. A claimer whose lease expired and was taken over stops at its fence, so it
// never adds a row for an answer it did not send. The capture stays best-effort,
// as it was before the claim: a failed capture leaves a sent answer without its
// row (`buildSubmissionMapByStepIndex` reads the rows by position). The
// credential mint and the whole message, its id included, come before the fence,
// because a failure there gives the pause back (unless that release fails too:
// then the claim frees itself when its lease ends): past the fence every failure
// counts as possibly sent. A mint of a claimer that then loses its fence
// only adds a credential of the same run that is never sent (run-token-store.ts:
// the credential set is additive by design).
// ---------------------------------------------------------------------------

import { randomUUID } from "node:crypto";
import type { OrgWriteAuthority } from "@cinatra-ai/org-write-kernel";
import { captureHitlPromptForContinue } from "./agent-run-hitl-prompts";
import type { AgentRunRecord } from "./agent-run-record";
import {
  claimPause,
  keepPauseSendAlive,
  PauseClaimReleaseError,
  releasePauseClaim,
  settlePauseSend,
  type PauseSendKeeper,
} from "./run-pause-claim";
import { PAUSE_SEND_LEASE_SECONDS, RunTransitionError, TERMINAL_RUN_STATUSES, type AgentRunStatus } from "./run-status";
import { transitionRunStatus } from "./store";

type ClaimRef = { runId: string; orgId: string; token: string };
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** A pre-send step failed: give the lease back and throw the step's error, or
 * PauseClaimReleaseError when the release failed too. A `lost` release needs
 * nothing: the lease is no longer this claimer's. */
export async function failPreSendStep(
  ref: ClaimRef & { expiresAt: Date },
  authority: OrgWriteAuthority | undefined,
  stepError: unknown,
): Promise<never> {
  try {
    await releasePauseClaim({ runId: ref.runId, orgId: ref.orgId, token: ref.token }, authority);
  } catch (releaseError) {
    throw new PauseClaimReleaseError({ stepError, releaseError, expiresAt: ref.expiresAt });
  }
  throw stepError;
}

/** Settle a send's lease; the text that names a failure, or null. Call right
 * after the fence for `fencedAt`: the row's expiry is the database clock's. A
 * send whose lease was kept alive (cinatra#5983) passes its stopped keeper: its
 * lease then ends at the keeper's last renewal, not at the fence's. */
export async function settleSendOrDescribe(
  ref: ClaimRef,
  authority: OrgWriteAuthority | undefined,
  fencedAt: number,
  keeper?: PauseSendKeeper,
): Promise<string | null> {
  try {
    await settlePauseSend(ref, authority);
    return null;
  } catch (err) {
    const until = new Date(keeper ? keeper.leaseEndsAt() : fencedAt + PAUSE_SEND_LEASE_SECONDS * 1000).toISOString();
    return `its claim on the pause could not be settled (${message(err)}); it frees itself at ${until}`;
  }
}

/**
 * cinatra#5983 — THE FENCE OF A SENDER THAT KEEPS ITS LEASE ALIVE, as one call that cannot be split: the fence
 * (`pending_approval → running` under this claim) writes the SHORT send lease (PAUSE_SEND_KEEPALIVE_SECONDS), and the
 * keeper that renews it is started as soon as the fence returned, before the road awaits anything else. The lease is
 * short from the fence on: a sender whose process ends at any point after it frees the pause within that length.
 * There is no renewal at start, since the fence wrote the short lease itself.
 *
 * Used by the three roads that keep their send lease alive: the MCP resume (below), Continue (review-task-actions.ts)
 * and the publish card's Allow (publish-decision-actions.ts). The resume delivery fences with the whole-send lease
 * (it is not threaded). A lost fence throws as `transitionRunStatus` does (`stale_from_status`) and starts no keeper.
 * The caller stops the keeper on every exit (a `finally` around everything after this call) before it settles.
 */
export async function fenceKeepingSendAlive(
  claim: { readonly runId: string; readonly orgId: string; readonly token: string; readonly generation: number },
  authority: OrgWriteAuthority,
  extra?: { readonly resumeGate?: { a2aTaskId: string; executionAttemptId: string | null } },
): Promise<PauseSendKeeper> {
  await transitionRunStatus(
    claim.runId,
    "pending_approval",
    "running",
    {
      pauseFence: { token: claim.token, generation: claim.generation, sendLease: "kept-alive" },
      ...(extra?.resumeGate ? { resumeGate: extra.resumeGate } : {}),
    },
    authority,
  );
  return keepPauseSendAlive({ runId: claim.runId, orgId: claim.orgId, token: claim.token }, authority, Date.now());
}

/**
 * cinatra#4150 (A5) under the pause claim: the publish hold read again after the
 * claim and before the fence. Under a claim no other road sends at this pause, and
 * a claimer whose lease was taken over loses its fence, so a decision parked after
 * the road's first read is seen here and nothing is sent. Throws the hold's fault
 * (publishHoldFault: the refusal unchanged, any read error one fixed text that
 * names no run and carries no store error).
 */
export async function recheckPublishHoldUnderClaim(runId: string): Promise<void> {
  const hold = await import("./publish-decision-actions");
  await hold.assertNoOpenPublishDecision(runId).catch((err: unknown) => {
    throw hold.publishHoldFault(err);
  });
}

/**
 * cinatra#4150: a publish-hold fault before the fence gives the claim back and
 * stays the answer; true when `fault` is one. A release that fails too is logged
 * by `warnLine` (a constant) and the error's name only, no run, task or raw error;
 * the lease then frees itself when it ends. Any other fault: false, nothing done.
 */
export async function givePauseBackOnHoldFault(
  ref: ClaimRef,
  authority: OrgWriteAuthority | undefined,
  fault: unknown,
  warnLine: string,
): Promise<boolean> {
  const { isPublishHoldFault } = await import("./publish-decision-actions");
  if (!isPublishHoldFault(fault)) return false;
  try {
    await releasePauseClaim({ runId: ref.runId, orgId: ref.orgId, token: ref.token }, authority);
  } catch (releaseError) {
    console.warn(warnLine, releaseError instanceof Error ? releaseError.name : "error");
  }
  return true;
}

const REFUSALS: Record<string, string> = {
  "moved-on": "Run moved on from the pause this resume read; nothing was sent.",
  held: "Run is already being resumed at this pause by another request.",
  "changes-requested": "Run can no longer be resumed at this pause: changes were requested on its review.",
};

type ResumeClient = { sendTask(params: never): Promise<unknown> };
type WayflowTask = Parameters<typeof import("./execution").handleWayflowTaskState>[0]["task"];

/**
 * The WayFlow branch of `agent_run_resume`. Nothing is sent unless the fence
 * landed. A failed send is not given back, because WayFlow may hold the message:
 * the lease is settled and the run stays where the fence put it.
 */
export async function resumeWayflowUnderPauseClaim(args: {
  run: AgentRunRecord & { a2aTaskId: string; a2aContextId: string };
  client: ResumeClient;
  resumeText: string;
  prompt: { agentId: string; message: string; submittedValues: Record<string, unknown> | null };
  /** The RESUMING PRINCIPAL's authority (D-OBO-RESUME), never the frame's run authority. */
  authority: OrgWriteAuthority;
  readRun: () => Promise<{ status: string } | null | undefined>;
  /** cinatra#4150 (A5): read the publish hold again under the claim, before the fence. */
  recheckPublishHold?: boolean;
}): Promise<Record<string, unknown>> {
  const { run, client, resumeText, prompt, authority, readRun } = args;
  // claimPause refuses a generation that cannot be read.
  const claim = await claimPause({ runId: run.id, orgId: run.orgId, generation: run.pauseGeneration as number }, authority);
  if (claim.kind === "refused") {
    return { error: REFUSALS[claim.reason] ?? `Run is not pending approval (status: ${claim.status}). Only pending_approval runs can be resumed.` };
  }
  const ref = { runId: run.id, orgId: run.orgId, token: claim.token };
  // cinatra#3745: the gate this resume read (its a2a task, in its execution
  // attempt). The fence is bound to it, and the answer is applied only while the
  // run is still `running` at it (execution.ts, `claimedGate`).
  const gate = { a2aTaskId: run.a2aTaskId, executionAttemptId: run.executionAttemptId ?? null };

  let resumeMessage: Record<string, unknown> | undefined;
  // cinatra#5983: the keeper of this send's lease, started by the fence itself (fenceKeepingSendAlive).
  let sendLease: PauseSendKeeper | undefined;
  try {
    // #1193 resume carrier: the leg's credential goes in the message METADATA,
    // because `resumeText` reaches the gate's InputMessageNode VERBATIM.
    const { mintResumeRunTokenMetadata } = await import("./wayflow-run-token-carrier");
    const resumeMetadata = await mintResumeRunTokenMetadata(run.id);
    // The message is complete before the fence (see the header). Into the existing
    // context, so fasta2a routes to the paused conversation.
    resumeMessage = {
      role: "user",
      kind: "message",
      messageId: randomUUID(),
      contextId: run.a2aContextId,
      parts: [{ kind: "text", text: resumeText }],
      metadata: resumeMetadata,
    };
    if (args.recheckPublishHold) await recheckPublishHoldUnderClaim(run.id);
    sendLease = await fenceKeepingSendAlive({ ...ref, generation: claim.generation }, authority, { resumeGate: gate });
  } catch (stepError) {
    if (!(stepError instanceof RunTransitionError && stepError.code === "stale_from_status")) {
      if (await givePauseBackOnHoldFault(ref, authority, stepError, "[resumeWayflowUnderPauseClaim] could not give the claim back after a publish-hold refusal")) {
        return (await import("./publish-decision-actions")).publishHoldAnswer(stepError);
      }
      return failPreSendStep({ ...ref, expiresAt: claim.expiresAt }, authority, stepError);
    }
    // A lost fence sent nothing, and its rollback wrote nothing, so this claim can
    // still be live: the fence is bound to the gate (cinatra#3745), and the run can
    // be at another gate at the same generation (the delivery worker re-emits the
    // next gate in place, with no status change). Give the pause back, so the next
    // resume is not refused as `held` until the lease ends. The release clears only
    // this token's `claimed` lease: when a stop or another claimer has it, it is
    // `lost` and changes nothing. A failed release is logged (a constant and the
    // error's name only); the lease then frees itself when it ends.
    await releasePauseClaim(ref, authority).catch((releaseError: unknown) => {
      console.warn(
        "[resumeWayflowUnderPauseClaim] could not give the claim back after a lost fence",
        releaseError instanceof Error ? releaseError.name : "error",
      );
    });
    return {
      error:
        (await readRun())?.status === "stopped"
          ? "Run was stopped before the answer was sent; nothing was sent."
          : "This resume's claim on the pause expired before the send; nothing was sent. Resume again.",
    };
  }

  const fencedAt = Date.now();
  const keeper = sendLease as PauseSendKeeper;
  let finalState: string | undefined;
  let failure: { error: unknown } | null = null;
  let notSent = false;
  // Every exit after the fence passes the one catch below, so the keeper is
  // stopped and the lease settled on each of them: the prompt capture, the
  // lease's checks before and after the send, the send and the handler.
  try {
    // The answer is recorded under the fence this claimer won (see the header). A
    // failed capture stays best-effort, as it was before the claim.
    await captureHitlPromptForContinue({
      runId: run.id,
      agentId: prompt.agentId,
      stepKey: run.a2aTaskId, // bare task.id, no `wayflow-` prefix
      message: prompt.message,
      submittedValues: prompt.submittedValues,
      schemaSnapshot: null, // MCP path: the schema is not available at resume time.
      excluded: prompt.message.length === 0,
    }).catch((e) => {
      console.warn("[resumeWayflowUnderPauseClaim] the prompt capture failed", { runId: run.id }, e);
    });
    // cinatra#5983: the lease is checked IMMEDIATELY before the wire call, as the
    // resume delivery does: a sender that lost it while the capture above ran sends
    // nothing. Nothing is awaited between this check and the send. (This road keeps
    // its own send: its answer binds the claimed gate in the handler and is not
    // polled for an outcome, unlike the shared WayFlow resume of Continue and Publish.)
    if (!(await keeper.fence())) {
      console.warn(`[resumeWayflowUnderPauseClaim] run=${run.id}: this send's lease was lost before the send; nothing was sent`);
      notSent = true;
    } else {
      const task = (await client.sendTask({
        message: resumeMessage,
        configuration: { acceptedOutputModes: ["text"] },
      } as never)) as WayflowTask;
      // A sender whose lease was taken from it hands nothing to the handler, as the
      // resume delivery does; the handler would not apply it either (its claimed
      // leg no longer binds). The answer to the caller stays as before.
      if (await keeper.fence()) {
        // The fence moved the row to `running`, so the handler's edges start there.
        const { handleWayflowTaskState } = await import("./execution");
        await handleWayflowTaskState({ runId: run.id, run, fromStatus: "running", task, authority, pauseClaimToken: claim.token, claimedGate: gate });
      } else {
        console.warn(`[resumeWayflowUnderPauseClaim] run=${run.id} task=${task.id}: this send's lease was lost; the answer is not applied`);
      }
      finalState = task.status?.state;
    }
  } catch (error) {
    failure = { error };
  }
  await keeper.stop();
  const settleFailure = await settleSendOrDescribe(ref, authority, fencedAt, keeper);
  if (failure) {
    if (settleFailure === null) throw failure.error;
    throw new Error(`${message(failure.error)}; ${settleFailure}`, { cause: failure.error });
  }
  if (notSent) {
    // Nothing was sent: the same answers as a lost fence (above), which also sent nothing.
    const nothingSent =
      (await readRun())?.status === "stopped"
        ? "Run was stopped before the answer was sent; nothing was sent."
        : "This resume's claim on the pause expired before the send; nothing was sent. Resume again.";
    return { error: settleFailure !== null ? `${nothingSent} Also, ${settleFailure}.` : nothingSent };
  }
  return {
    runId: run.id,
    status: finalState === "input-required" ? "pending_approval" : finalState === "failed" ? "failed" : "completed",
    message:
      finalState === "input-required" ? "WayFlow task paused at next gate."
      : finalState === "failed" ? "WayFlow task failed."
      : "WayFlow task completed.",
    ...(settleFailure !== null ? { error: `Run resumed, but ${settleFailure}.` } : {}),
  };
}

const STOP_ATTEMPTS = 3;

/**
 * The compare-and-set of `agent_run_stop`: null when it won, or the MCP answer
 * otherwise. A lost compare-and-set is never a success: the row is read again, a
 * terminal row gets the terminal answer, and a live row is tried again from its
 * live status, at most 3 attempts in all.
 */
export async function stopRunRespectingPauseClaim(args: {
  runId: string;
  fromStatus: AgentRunStatus;
  authority: OrgWriteAuthority | undefined;
  readRun: () => Promise<{ status: string } | null | undefined>;
}): Promise<Record<string, unknown> | null> {
  const { runId, authority, readRun } = args;
  let from = args.fromStatus;
  for (let attempt = 0; attempt < STOP_ATTEMPTS; attempt += 1) {
    try {
      await transitionRunStatus(runId, from, "stopped", undefined, authority);
      return null;
    } catch (err) {
      if (!(err instanceof RunTransitionError) || err.code === "illegal_transition") throw err;
      const live = await readRun();
      if (err.code === "pause_resume_in_flight") {
        return {
          runId,
          status: live?.status ?? from,
          error: "Run is already resuming: its answer was sent before this stop, so it was not stopped. Stop it again once the resumed step returns.",
        };
      }
      if (!live) break;
      from = live.status as AgentRunStatus;
      if (TERMINAL_RUN_STATUSES.has(from)) return { runId, status: from, message: `Run already in terminal state: ${from}` };
    }
  }
  return { runId, status: from, error: "Run changed state while stopping and was not stopped; try again." };
}

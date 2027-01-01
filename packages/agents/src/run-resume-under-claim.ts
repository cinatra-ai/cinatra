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
import { captureHitlPromptForContinue, hasHitlPromptForStep, readDurableHitlGateForContinue } from "./agent-run-hitl-prompts";
import type { AgentRunRecord } from "./agent-run-record";
import { claimPause, keepSenderAlive, PauseClaimReleaseError, releasePauseClaim, settlePauseSend } from "./run-pause-claim";
import { PAUSE_SEND_LEASE_SECONDS, RunTransitionError, TERMINAL_RUN_STATUSES, type AgentRunStatus } from "./run-status";
import { readAgentTemplateById, readRunPauseSteps, transitionRunStatus } from "./store";
import { verifyGateNodeClaim } from "@/lib/agent-run-token";
import { choiceAnswerRefusal, isContextSelectorInterruptPayload, readPausedStepChoice } from "./orchestrator-gate-predicate";
import { readChoiceRows, type ChoiceRow } from "@cinatra-ai/agent-ui-protocol/choice-translator";
import { GATE_SIGNED_CHOICE_NODE } from "./gate-keys-not-from-run-inputs";
import {
  CHOICE_STOP_RESUME_REFUSAL,
  DECISION_STOP_RESUME_REFUSAL,
  decisionDeclarationFault,
  declaredDecisionRefusal,
  pausedStepSchema,
  schemaDeclaresDecision,
} from "./hitl-gate-submit";

export { CHOICE_STOP_RESUME_REFUSAL, DECISION_STOP_RESUME_REFUSAL };

type ClaimRef = { runId: string; orgId: string; token: string };
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The refusal when the paused step cannot be identified, with what a person can do. */
export const CHOICE_STEP_UNKNOWN_REFUSAL =
  "Choice answer rejected: the step this run waits at cannot be identified, so the answer cannot be checked against its choice. Start the run again.";

type ChoiceRun = { id: string; orgId: string | null; a2aContextId: string | null; templateId?: string | null };

const CHOICE_AUTO_READ_MIN_AGE_MS = 30_000;

/**
 * cinatra#7457 — the retry answer to send by itself for the open pause, or null. Only for a list step whose signed
 * message, kept in the pause's record and marked with the node the host proved, holds an empty list; the step must
 * declare a retry answer and the pause must be 30 seconds old.
 */
export async function emptyListRetryValue(run: ChoiceRun, taskId: string, templateSteps: unknown) {
  const gate = await readDurableHitlGateForContinue(run.id, `wayflow-${taskId}`);
  const node = gate?.inputSchema?.[GATE_SIGNED_CHOICE_NODE];
  if (!gate || typeof node !== "string" || node === "") return null;
  const bound = run.orgId ? await readRunPauseSteps(run.id, run.orgId) : null;
  const steps = bound
    ? (bound.approvalPolicy as { steps?: unknown }).steps
    : templateSteps !== undefined || !run.templateId
      ? templateSteps
      : (await readAgentTemplateById(run.templateId))?.approvalPolicy?.steps;
  const choice = readPausedStepChoice(steps, { node });
  if (!choice?.declaration.retryValue) return null;
  const age = Date.now() - Date.parse(gate.materializedAt);
  if (!Number.isFinite(age) || age < CHOICE_AUTO_READ_MIN_AGE_MS) return null;
  return readChoiceRows(gate.values?.output, choice.declaration).state === "empty" ? choice.declaration.retryValue : null;
}

/**
 * cinatra#5290 — why an answer does not fit the choice the paused step declares,
 * as the text a refusal carries, or null. Shared by every road that answers a
 * paused flow step: Continue, the resume tool and the resume after a stop.
 * `resumeText` is the text the road sends into the flow, as the road made it:
 * what the flow receives is what is checked. The step is read the way the pause
 * read it (execution.ts): the steps bound to the run's source, else the
 * template's; a flow with no step that declares a choice reads nothing more.
 * Then the step by the pause's verified gate node, else by the step number the
 * gate's durable record holds. When neither can be read (the node's claim is
 * gone, and the record holds no step number or is missing, since the park only
 * logs a record it could not write), the pause may have shown a choice that
 * cannot be told now: the answer is refused, except at a context ask (core's
 * context step, which never shows a choice). A record that cannot be read
 * throws. A pick is checked against the rows the screen offered: those of the
 * signed message the record marks, and none when the record marks none, or the
 * list cannot be read, or is too large to be shown. Without a record the rows
 * are not known here, and the picks are checked against the declaration only.
 *
 * `afterStop`: the resume of a stopped run, which answers whatever the run's
 * last task waits at. A task with no gate record never paused (a run stopped
 * before any pause), and a gate the run already answered (its answer is
 * recorded under the task: `hasHitlPromptForStep`) waits no more: both are
 * nothing to check. A step that still waits for a pick is refused with its own
 * sentence.
 */
export async function choiceAnswerRefusalForPause(input: {
  run: { id: string; orgId: string | null; a2aContextId: string | null; templateId?: string | null };
  taskId: string;
  /** The text the road sends into the flow. */
  resumeText: string;
  /** The submitted values, on a road that has them. */
  values?: unknown;
  /** The template's steps, when the caller has read the template; read here otherwise. */
  templateSteps?: unknown;
  /** The resume of a stopped run (see above). */
  afterStop?: boolean;
}): Promise<string | null> {
  const { run, taskId, resumeText, values } = input;
  const bound = run.orgId ? await readRunPauseSteps(run.id, run.orgId) : null;
  const steps = bound
    ? (bound.approvalPolicy as { steps?: unknown }).steps
    : input.templateSteps !== undefined || !run.templateId
      ? input.templateSteps
      : (await readAgentTemplateById(run.templateId))?.approvalPolicy?.steps;
  const declaresAChoice = Array.isArray(steps) && steps.some((s) => (s as { choice?: unknown } | null)?.choice !== undefined);
  if (!declaresAChoice) return null;
  const gate = await readDurableHitlGateForContinue(run.id, `wayflow-${taskId}`);
  if (input.afterStop && (gate === null || (await hasHitlPromptForStep(run.id, taskId)))) return null;
  const claim = await (async () => (await import("@cinatra-ai/a2a")).resolveWayflowGateNodeClaim(run.id, taskId))().catch(() => null);
  const node = verifyGateNodeClaim({ key: process.env.CINATRA_CONTEXT_ATTEST_KEY, contextId: run.a2aContextId, taskId, claim });
  const recordedStep = gate?.values?.stepNumber;
  if (node === null && typeof recordedStep !== "number") {
    if (gate?.values && isContextSelectorInterruptPayload(gate.values)) return null;
    return CHOICE_STEP_UNKNOWN_REFUSAL;
  }
  const choice = readPausedStepChoice(
    steps,
    node !== null ? { node } : { stepNumber: recordedStep as number },
  );
  if (!choice) return null;
  // cinatra#7457 — a pick fits only a row the screen offered. It offers the rows of the step's signed message, which the
  // record marks: none without that mark, none of a list it could not read, and none of one too large to show.
  let rows: ChoiceRow[] | undefined;
  if (gate) {
    const signed = gate.inputSchema?.[GATE_SIGNED_CHOICE_NODE] === choice.gateNode;
    const listed = readChoiceRows(signed ? gate.values?.output : undefined, choice.declaration);
    rows = [];
    if (listed.state === "rows") {
      const { buildA2UiChoiceSurface } = await import("@cinatra-ai/agent-ui-protocol/server");
      const { a2uiGateSurfaceId } = await import("@cinatra-ai/agent-ui-protocol");
      const surfaceId = a2uiGateSurfaceId(run.id, `wayflow-${taskId}`);
      if (!buildA2UiChoiceSurface(surfaceId, { declaration: choice.declaration, rows: listed.rows }).tooLarge) rows = listed.rows;
    }
  }
  const refusal = choiceAnswerRefusal(choice.declaration, { resumeText, values }, rows);
  if (refusal === null) return null;
  return input.afterStop ? CHOICE_STOP_RESUME_REFUSAL : `Choice answer rejected: ${refusal}.`;
}

/**
 * cinatra#6390 — why the text a road sends into a paused flow step does not
 * answer the decision that step declares, or null; same call shape as the
 * check of a declared choice above (the pause, and the text the flow will
 * receive). Every road that answers a paused step calls it: Continue, the
 * widget submit and the A2A resume route (through the approval core), the
 * resume tool and the resume after a stop (cinatra#6455).
 *
 *  - The run's flow steps are read the way the pause reads them (those bound to
 *    the run's source, else the template's). A flow none of whose steps
 *    declares a decision (a field whose `oneOf` declares answers, read or not:
 *    `schemaDeclaresDecision`) has nothing to check.
 *  - Otherwise the gate's stored record is read. A read that throws refuses:
 *    an answer that cannot be checked is not sent.
 *  - No record refuses too. The run waits at this step, so the record is
 *    missing, not the step: a pause whose record failed to persist cannot be
 *    told from a step that declares nothing, and the flow declares a decision.
 *  - A record: its stored schema and values decide (`declaredDecisionRefusal`).
 *
 * `afterStop`: the resume of a stopped run, which answers whatever the run's
 * last task waits at, as for a declared choice. A task with no gate record
 * never paused, and a gate the run already answered waits no more: both are
 * nothing to check. A step that still waits for its decision is checked on the
 * resume's fixed text, which answers no decision.
 *
 * Stated limit: a decision declared only inside a child flow's gate is not in
 * the run's steps, so it is not checked here.
 */
export async function decisionAnswerRefusalForPause(input: {
  run: { id: string; orgId: string | null; templateId?: string | null };
  taskId: string;
  /** The text the road sends into the flow. */
  resumeText: string;
  /** The template's steps, when the caller has read the template; read here otherwise. */
  templateSteps?: unknown;
  /** The resume of a stopped run (see above). */
  afterStop?: boolean;
}): Promise<string | null> {
  const { run, taskId, resumeText } = input;
  const bound = run.orgId ? await readRunPauseSteps(run.id, run.orgId) : null;
  const steps = bound
    ? (bound.approvalPolicy as { steps?: unknown }).steps
    : input.templateSteps !== undefined || !run.templateId
      ? input.templateSteps
      : (await readAgentTemplateById(run.templateId))?.approvalPolicy?.steps;
  const declaresDecision =
    Array.isArray(steps) && steps.some((s) => schemaDeclaresDecision(pausedStepSchema(s as Parameters<typeof pausedStepSchema>[0])));
  if (!declaresDecision) return null;
  let gate: Awaited<ReturnType<typeof readDurableHitlGateForContinue>>;
  try {
    gate = await readDurableHitlGateForContinue(run.id, `wayflow-${taskId}`);
  } catch {
    return "the paused step's record cannot be read, so its decision cannot be checked; stop the run and start it again";
  }
  if (input.afterStop && (gate === null || (await hasHitlPromptForStep(run.id, taskId)))) return null;
  if (gate === null) return "the paused step has no record, so its decision cannot be checked; stop the run and start it again";
  const refusal = declaredDecisionRefusal(gate.inputSchema, resumeText, gate.values);
  return input.afterStop && refusal !== null && decisionDeclarationFault(gate.inputSchema) === null
    ? DECISION_STOP_RESUME_REFUSAL
    : refusal;
}

/**
 * The refusal every road gives for an answer that does not answer the paused
 * step's declared decision (cinatra#6390). It names no run, and its prefix is
 * what a route reads to answer the caller with a client error, as it does for
 * a declared choice's refusal.
 */
export const DECISION_REFUSAL_PREFIX = "Decision answer rejected:";
export function decisionRefusalMessage(refused: string): string {
  return `${DECISION_REFUSAL_PREFIX} ${refused}`;
}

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
 * after the fence for `fencedAt`: the row's expiry is the database clock's.
 * `sendFailed` after a send that threw (cinatra#5983, settlePauseSend). */
export async function settleSendOrDescribe(
  ref: ClaimRef,
  authority: OrgWriteAuthority | undefined,
  fencedAt: number,
  opts?: { readonly sendFailed?: boolean },
): Promise<string | null> {
  try {
    await settlePauseSend(ref, authority, opts?.sendFailed ? { sendFailed: true } : undefined);
    return null;
  } catch (err) {
    const until = new Date(fencedAt + PAUSE_SEND_LEASE_SECONDS * 1000).toISOString();
    return `its claim on the pause could not be settled (${message(err)}); it frees itself at ${until}`;
  }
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
 *
 * cinatra#5983: while this sender lives, the run records that it is alive, as on
 * the publish card's Allow and Continue: the fence starts the time
 * (`keepsSenderAlive`), the keeper renews it and is stopped before the settle. A
 * send (or its handling) that throws is settled with `sendFailed`, and a sender
 * that dies leaves the time to go stale: either way the dead-sender sweep
 * (run-dead-sender-sweep.ts) ends the run with a reason a person can read.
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
  // A run that waits for the review of its output has given its answer; only that review lets it go on. A run parked after
  // this read has another pause generation, so the claim below refuses it.
  const { isParkedOnProducedReview } = await import("./run-produced-review-hold");
  if (isParkedOnProducedReview(run)) return { error: REFUSALS["moved-on"] };
  // cinatra#5290: the resume tool answers a paused step with its text alone, so
  // a step that declares a choice reads its picks from that text; the step's
  // retry answer needs its own key, which this text does not carry. Refused
  // before the claim: nothing is claimed, recorded or sent.
  const choiceRefusal = await choiceAnswerRefusalForPause({ run, taskId: run.a2aTaskId, resumeText });
  if (choiceRefusal !== null) return { error: choiceRefusal };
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
  let leg: number | undefined; // cinatra#6074: the leg the fence starts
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
    await transitionRunStatus(
      run.id,
      "pending_approval",
      "running",
      { pauseFence: { token: claim.token, generation: claim.generation, keepsSenderAlive: true }, resumeGate: gate, onLegStarted: (n) => { leg = n; } },
      authority,
    );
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
  // cinatra#5983: the keeper of this sender's alive time, from the fence that won to the settle.
  const keeper = keepSenderAlive(ref, authority);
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
    answeredBy: "service", // cinatra#6472: a tool call, also when a person's own assistant makes it
  }).catch((e) => {
    console.warn("[resumeWayflowUnderPauseClaim] the prompt capture failed", { runId: run.id }, e);
  });
  let finalState: string | undefined;
  let failure: { error: unknown } | null = null;
  let notApplied = false;
  let atStop = false;
  try {
    const task = (await client.sendTask({
      message: resumeMessage,
      configuration: { acceptedOutputModes: ["text"] },
    } as never)) as WayflowTask;
    // The fence moved the row to `running`, so the handler's edges start there.
    const { handleResumedLegTaskState } = await import("./execution");
    await handleResumedLegTaskState({
      runId: run.id, run, fromStatus: "running", task, authority, pauseClaimToken: claim.token, claimedGate: gate,
      resumed: { leg, previousLegEnded: claim.previousLegEnded },
      onAnswerNotApplied: () => { notApplied = true; },
      onStopForHeldCalls: () => { atStop = true; },
    });
    finalState = task.status?.state;
  } catch (error) {
    failure = { error };
  }
  keeper.stop();
  // cinatra#5983: a send that threw hands the run to the dead-sender sweep.
  const settleFailure = await settleSendOrDescribe(ref, authority, fencedAt, failure ? { sendFailed: true } : undefined);
  if (failure) {
    if (settleFailure === null) throw failure.error;
    throw new Error(`${message(failure.error)}; ${settleFailure}`, { cause: failure.error });
  }
  if (notApplied) {
    // cinatra#5983: the run left this resume's claim before its reply was handled (a stop, or the dead-sender sweep
    // took the send over and ended the run): the reply changed nothing, so the answer is the run's own status.
    const live = await readRun();
    return {
      runId: run.id,
      status: live?.status ?? "unknown",
      error: "The answer was sent, but the run had moved on before its reply came back, so the reply was not applied.",
    };
  }
  if (atStop) {
    // cinatra#6469: the stop is recorded, or the run ended in its place, or a later try owes the stop: only the run says which.
    const live = (await readRun())?.status ?? "unknown";
    if (live !== "pending_approval" && live !== "failed") return { runId: run.id, status: live, ...(settleFailure === null ? {} : { error: `Run resumed, but ${settleFailure}.` }) };
    finalState = live === "failed" ? "failed" : "input-required";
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

"use server";

/**
 * Server actions for the orchestrator run screen.
 *
 * cancelOrchestratorAction enforces actor ownership before calling
 * cancelOrchestratorRun. Defense-in-depth: the inner function also
 * checks runBy, so we pass an actor descriptor that lets both layers
 * agree on who the cancelling actor is.
 *
 * revalidateOrchestratorStatusAction returns a lightweight snapshot
 * of the orchestrator run and its children, filtered to the authenticated
 * actor as an information-disclosure guard.
 *
 * IMPORTANT — relative imports only inside this package.
 * Do NOT use "@cinatra/agent-builder" here — that would create a
 * self-import cycle via the package's own index.ts.
 */

import { randomUUID } from "crypto";
import { revalidatePath } from "next/cache";
import { getAuthSession, isPlatformAdmin, resolveOrgRoleForUser } from "@/lib/auth-session";
// cinatra#1939 wave 2: run-management transitions are grounded on the acting
// principal's member SESSION authority. Owner ruling 2026-07-26 (ruling 2) DROPPED
// cross-org run management: an actor cleared by canActOnRun who is NOT a member
// of the run's org (a cross-org co-owner or a platform admin) now fails closed
// with the action's Forbidden idiom — never a non-member run-management mint.
import { sessionAuthorityFromResolvedRole } from "@/lib/org-write/authority";
import {
  readAgentRunById,
  readAgentRunsByParent,
  readAgentTemplateById,
  readRunCoOwners,
  transitionRunStatus,
  RunTransitionError,
} from "./store";
import { cancelOrchestratorRun } from "./orchestrator-execution";
import {
  PUBLISH_DECISION_REQUIRED,
  PUBLISH_REVIEW_MISSING_REASON,
  PUBLISH_REVIEW_NOT_APPROVED,
  assertNoOpenPublishDecision,
  isPublishDecisionRequired,
  publishHoldFault,
} from "./publish-decision-actions";
import { mintResumeRunTokenMetadata } from "./wayflow-run-token-carrier";
import { refusedAnswerReasonOfTask } from "@/lib/agent-run-token";
import {
  WAYFLOW_A2A_TIMEOUT_MS,
  createWayflowFetch,
  resolveWayflowUrl,
} from "./wayflow-url";
import { publishAgUiEvent } from "@cinatra-ai/agent-ui-protocol/server";

/** Stable code carried by AgentTemplateScopeError (cinatra#2485 C) — branch on
 *  the CODE, not `instanceof`, so a refusal is recognized across the dynamic
 *  import boundary the dispatch guard is reached through. */
const AGENT_TEMPLATE_SCOPE_DENIED_CODE = "AGENT_TEMPLATE_SCOPE_DENIED";
const isScopeDenial = (err: unknown): err is { reason: string } =>
  (err as { code?: string } | null)?.code === AGENT_TEMPLATE_SCOPE_DENIED_CODE;


// ---------------------------------------------------------------------------
// cancelOrchestratorAction
// ---------------------------------------------------------------------------

/**
 * Cancel an orchestrator run on behalf of the currently-authenticated user.
 *
 * Returns { ok: true } on success; { ok: false, error: string } on failure.
 *
 * Ownership rules:
 *  - Actor must be authenticated.
 *  - If run.runBy is non-null, it must match the actor's user id.
 *  - If run.runBy is null (legacy/system-owned run), any authenticated
 *    actor may cancel.
 */
// Owner | co-owner | platform admin can act on the run.
async function canActOnRun(
  run: { id: string; runBy: string | null },
  actorUserId: string | null,
  isAdmin: boolean,
): Promise<boolean> {
  if (isAdmin) return true;
  if (!actorUserId) return false;
  if (run.runBy === actorUserId) return true;
  // Orphan run (runBy=null) is only accessible by admin (handled above).
  if (run.runBy === null) return false;
  const coOwnerRows = await readRunCoOwners(run.id);
  return coOwnerRows.some((c) => c.userId === actorUserId);
}

export async function cancelOrchestratorAction(
  runId: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const session = await getAuthSession();
  const actorUserId = session?.user?.id ?? null;
  if (!actorUserId) return { ok: false, error: "Unauthenticated" };

  const run = await readAgentRunById(runId);
  if (!run) return { ok: false, error: "Run not found" };
  if (!(await canActOnRun(run, actorUserId, isPlatformAdmin(session)))) {
    return { ok: false, error: "Forbidden" };
  }

  // Ground the terminal armed/…→stopped transition on the actor's member
  // SESSION authority (canActOnRun just cleared this actor). Owner ruling
  // 2026-07-26 (ruling 2): cross-org run management is unsupported, so an
  // authorized NON-member (cross-org co-owner / platform admin) fails closed
  // here — before any child fan-out — rather than driving the cancel.
  const role = await resolveOrgRoleForUser(run.orgId, actorUserId);
  if (role === undefined) {
    return { ok: false, error: "Forbidden" };
  }
  const authority = sessionAuthorityFromResolvedRole(run.orgId, role);

  // Pass an actor descriptor including the user id as `source` so the inner
  // function logs and audits the cancelling actor.
  await cancelOrchestratorRun(runId, authority, { actorType: "user", source: actorUserId });
  revalidatePath(`/agents/[agentId]/[instanceId]/run`, "page");
  return { ok: true };
}

// ---------------------------------------------------------------------------
// revalidateOrchestratorStatusAction
// ---------------------------------------------------------------------------

type OrchestratorStatusSnapshot = {
  status: string;
  children: Array<{
    id: string;
    templateId: string;
    status: string;
    startedAt: string | null;
    completedAt: string | null;
  }>;
};

/**
 * Returns a fresh status snapshot for the orchestrator run + its children.
 *
 * Returns null when:
 *  - Actor is unauthenticated.
 *  - Run not found.
 *  - run.runBy is non-null and mismatches the actor.
 *
 * Intentionally does NOT call revalidatePath — this action is called
 * by the client polling loop every 3 s and only needs to return fresh
 * data; the React tree re-renders via state updates in OrchestratorRunPanel.
 */
export async function revalidateOrchestratorStatusAction(
  runId: string,
): Promise<OrchestratorStatusSnapshot | null> {
  const session = await getAuthSession();
  const actorUserId = session?.user?.id ?? null;
  if (!actorUserId) return null;

  const run = await readAgentRunById(runId);
  if (!run) return null;
  if (!(await canActOnRun(run, actorUserId, isPlatformAdmin(session)))) return null;

  const children = await readAgentRunsByParent(runId);
  return {
    status: run.status,
    children: children.map((c) => ({
      id: c.id,
      templateId: c.templateId,
      status: c.status,
      startedAt: c.startedAt ? c.startedAt.toISOString() : null,
      completedAt: c.completedAt ? c.completedAt.toISOString() : null,
    })),
  };
}

// ---------------------------------------------------------------------------
// resumeStoppedOrchestratorAction
// ---------------------------------------------------------------------------

/**
 * Resume a stopped orchestrator run on behalf of the currently-authenticated
 * user. This issues a WayFlow A2A `sendTask` against the run's
 * existing fasta2a `contextId` so the paused conversation continues from its
 * checkpoint. Mirrors `mcp/handlers.ts` `agent_run_resume` lines
 * 639–689 (WayFlow branch).
 *
 * Returns { ok: true } on success; { ok: false, error: string } on failure.
 *
 * Error codes (stable strings — tests and UI copy depend on them):
 *   - "Unauthenticated"
 *   - "Run not found"
 *   - "Forbidden"
 *   - "run is not in stopped state"
 *   - "no-context"          — a2aContextId is null; cannot resume WayFlow conversation
 *   - "template not found"
 *   - "no-package-name"     — template.packageName is null; cannot derive vendor/slug
 *   - "no-wayflow-url"      — WAYFLOW_BASE_URL is unset or resolveWayflowUrl rejected the packageName
 *   - "publish_decision_required" — the run waits or ended at a publish decision
 *   - "publish_review_not_approved" — the run's publish gate stopped it for want of an approved review (cinatra#4762)
 *   - "race condition — run status changed"
 *   - "resume failed"
 */
/** The text a resume after a stop sends into the run's context. */
const STOP_RESUME_TEXT = "[Resumed by operator after stop]";

export async function resumeStoppedOrchestratorAction(
  runId: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const session = await getAuthSession();
  const actorUserId = session?.user?.id ?? null;
  if (!actorUserId) return { ok: false, error: "Unauthenticated" };

  const run = await readAgentRunById(runId);
  if (!run) return { ok: false, error: "Run not found" };
  if (!(await canActOnRun(run, actorUserId, isPlatformAdmin(session)))) {
    return { ok: false, error: "Forbidden" };
  }

  // Ground every transition in this resume on the actor's member SESSION
  // authority (canActOnRun just cleared this actor). Owner ruling 2026-07-26
  // (ruling 2): cross-org run management is unsupported, so an authorized
  // NON-member (cross-org co-owner / platform admin) fails closed here — before
  // any state change or WayFlow send — rather than driving the resume.
  const role = await resolveOrgRoleForUser(run.orgId, actorUserId);
  if (role === undefined) {
    return { ok: false, error: "Forbidden" };
  }
  const authority = sessionAuthorityFromResolvedRole(run.orgId, role);

  if (run.status !== "stopped") return { ok: false, error: "run is not in stopped state" };

  // WayFlow runs do not use lgThreadId. The fasta2a contextId is
  // the resume key — without it we cannot route back to the paused task.
  if (!run.a2aContextId) return { ok: false, error: "no-context" };

  const template = await readAgentTemplateById(run.templateId);
  if (!template) return { ok: false, error: "template not found" };

  const packageName = template.packageName;
  if (!packageName) return { ok: false, error: "no-package-name" };

  // Vendor-namespaced routing: resolveWayflowUrl composes
  // ${WAYFLOW_BASE_URL}/agents/<vendor>/<slug>/ from the canonical packageName
  // and throws on malformed input or unset WAYFLOW_BASE_URL.
  let wayflowUrl: string;
  try {
    wayflowUrl = resolveWayflowUrl(packageName);
  } catch (err) {
    console.error("[resumeStoppedOrchestratorAction] resolveWayflowUrl failed", err);
    return { ok: false, error: "no-wayflow-url" };
  }

  // Race-safe state transition.
  try {
    // cinatra#2485 C — thread the RESUMING human into the `→queued` dispatch
    // guard. `canActOnRun` above admits a co-owner or a platform admin, i.e. an
    // actor who is NOT the run's owner; without this the guard would evaluate
    // only `run_by` and let someone outside the agent's team/project drive the
    // resume. Same rule the two HITL gates in `review-task-actions.ts` apply:
    // both the ACTOR and the run OWNER must be inside the agent's scope.
    await transitionRunStatus(runId, "stopped", "queued", undefined, authority, {
      actingUserId: actorUserId,
    });
  } catch (err) {
    if (err instanceof RunTransitionError && err.code === "stale_from_status") {
      return { ok: false, error: "race condition — run status changed" };
    }
    // cinatra#2485 C — a SCOPE DENIAL from the `→queued` guard is a decision,
    // not a fault. Map it to this action's documented "Forbidden" result rather
    // than letting the raw AgentTemplateScopeError escape: its message names the
    // template id, the refusal reason and the scope level, and this action's
    // error strings are rendered by the UI. "Forbidden" is deliberately the SAME
    // opaque string the `canActOnRun` refusal above returns, so a scope refusal
    // is indistinguishable from an ownership refusal.
    if (isScopeDenial(err)) {
      console.warn(
        "[resumeStoppedOrchestratorAction] run",
        runId,
        "refused — the agent's install scope does not authorize this resume:",
        err instanceof Error ? err.message : String(err),
      );
      return { ok: false, error: "Forbidden" };
    }
    throw err;
  }

  // cinatra#4150: a run that waits or ended at a publish decision is never resumed here:
  // its context still holds the publish gate. Read after the claim above, so a decision
  // written before it is seen; a refusal tries to put the run back to stopped (if that move
  // fails too, the run stays queued and nothing is sent). A hold that cannot be read throws
  // one fixed text that names no run and carries no store error.
  // cinatra#4762: a run its publish gate stopped for want of an approved review writes no decision row, so the decision
  // hold lets it pass; its context still sits at that gate, and the resume text would answer it. The stop's
  // recorded reason is its hold: it is read from the run row again under this claim (the record read before the claim
  // may be of an earlier stop), and such a run is never resumed here. Only a fresh run can publish then. A row that
  // cannot be read refuses too.
  let claimedRun: Awaited<ReturnType<typeof readAgentRunById>>;
  try {
    await assertNoOpenPublishDecision(run.id);
    claimedRun = await readAgentRunById(runId);
  } catch (err) {
    await transitionRunStatus(runId, "queued", "stopped", undefined, authority).catch(() => undefined);
    if (isPublishDecisionRequired(err)) return { ok: false, error: PUBLISH_DECISION_REQUIRED };
    throw publishHoldFault(err);
  }
  if (!claimedRun || claimedRun.error === PUBLISH_REVIEW_MISSING_REASON) {
    await transitionRunStatus(runId, "queued", "stopped", undefined, authority).catch(() => undefined);
    return { ok: false, error: PUBLISH_REVIEW_NOT_APPROVED };
  }

  // cinatra#5290: a run stopped while it waited at a step that declares a choice
  // still sits at that step in its context, and the resume text below would
  // answer it with no pick. It is checked as every answer of a paused step is
  // (the same shared check, on the very text this road sends). A run whose last
  // task never paused, or whose step was already answered, resumes as before.
  // A step that still waits for a pick is refused, as the publish gate above:
  // the run is put back to stopped and nothing is sent. The question cannot be
  // asked again from here: no edge leads back to `pending_approval` but through
  // the pause handler, and the step's surface left with the stopped run's
  // stream. A check that cannot be made refuses the same way.
  // cinatra#6455: a step that declares a decision is checked the same way, by
  // the one decision check every other road calls, on the same fixed text,
  // which answers no decision: a step that still waits for its decision, or
  // whose decision cannot be read, is refused with its reason.
  let choiceRefusal: string | null;
  try {
    const checks = await import("./run-resume-under-claim");
    const paused = claimedRun.a2aTaskId
      ? { run: claimedRun, taskId: claimedRun.a2aTaskId, resumeText: STOP_RESUME_TEXT, afterStop: true }
      : null;
    choiceRefusal = paused ? await checks.choiceAnswerRefusalForPause(paused) : null;
    if (choiceRefusal === null && paused) {
      const decisionRefused = await checks.decisionAnswerRefusalForPause(paused);
      if (decisionRefused !== null) {
        choiceRefusal = decisionRefused === checks.DECISION_STOP_RESUME_REFUSAL
          ? decisionRefused
          : checks.decisionRefusalMessage(decisionRefused);
      }
    }
  } catch (err) {
    console.error("[resumeStoppedOrchestratorAction] the paused step's choice could not be checked for run", runId, err);
    choiceRefusal = "The step this run was stopped at could not be checked, so nothing was resumed. Try the resume again.";
  }
  if (choiceRefusal !== null) {
    await transitionRunStatus(runId, "queued", "stopped", undefined, authority).catch(() => undefined);
    return { ok: false, error: choiceRefusal };
  }

  // Split try/catch so post-sendTask errors never revert to "stopped"
  // when WayFlow has already accepted the resume message.
  const { createExternalA2AClient } = await import("@cinatra-ai/a2a");
  let client: Awaited<ReturnType<typeof createExternalA2AClient>>;
  try {
    // 24h ceiling + custom undici dispatcher aligned with the wayflow
    // ApiNode/blocking/A2A patches in docker/wayflow/agent_loader.py.
    // Without `fetchImpl: createWayflowFetch()`, globalThis.fetch uses
    // undici's 300s `headersTimeout` default and the 24h `timeoutMs`
    // (AbortSignal) becomes moot.
    client = await createExternalA2AClient({
      agentUrl: wayflowUrl,
      timeoutMs: WAYFLOW_A2A_TIMEOUT_MS,
      fetchImpl: createWayflowFetch(),
    });
  } catch (err) {
    await transitionRunStatus(runId, "queued", "stopped", undefined, authority).catch(() => undefined);
    console.error("[resumeStoppedOrchestratorAction] client creation failed for run", runId, err);
    return { ok: false, error: "resume failed" };
  }

  // THE RESUME CLAIMS THE RUN AND BINDS ITS ATTEMPT BEFORE IT DISPATCHES
  // (cinatra#3745). The model bridge and the passthrough road admit the resumed leg's
  // source-bound callbacks only while the run is `running` under the attempt its step policy is bound to. So the dispatch
  // edge `queued -> running` (which mints the fresh attempt) is taken BEFORE the
  // send, and in that SAME transaction the run's one bound graph is carried forward
  // to the attempt (`carryBoundStepToolPolicy`). The prior attempt is the locked run
  // row's, so a binding held by any other attempt is refused. A failure here
  // commits nothing and sends nothing; a run still `queued` is put back to `stopped`.
  const attemptId = randomUUID();
  try {
    await transitionRunStatus(runId, "queued", "running", {
      dispatch: { attemptId, carryBoundStepToolPolicy: true },
    }, authority);
  } catch (err) {
    await transitionRunStatus(runId, "queued", "stopped", undefined, authority).catch(() => undefined);
    if (err instanceof RunTransitionError && err.code === "stale_from_status") {
      return { ok: false, error: "race condition — run status changed" };
    }
    console.error("[resumeStoppedOrchestratorAction] dispatch claim failed for run", runId, err);
    return { ok: false, error: "resume failed" };
  }

  // cinatra#5989: what the runtime answered. This road does not hand its answer to the handler, so it reads the one
  // answer it must act on itself: a refusal of a conversation the runtime no longer has.
  let answered: unknown;
  try {
    // #1193 resume carrier: mint this leg's per-run credential and persist its
    // hash BEFORE the blocking sendTask (dispatch's race-free ordering), then
    // carry the RAW token in the A2A message METADATA. Without it the resumed
    // task attaches no X-Cinatra-Run-Token and every run-identity resolution in
    // the resumed leg fails closed. Metadata (not text) because the message text
    // is what the gate's InputMessageNode yields to the flow.
    // cinatra#3745: the message names the attempt THIS claim minted, and the mint
    // refuses when the run no longer runs under it (stopped and resumed again).
    const resumeMetadata = await mintResumeRunTokenMetadata(runId, { executionAttemptId: attemptId });
    // Send into the existing context so fasta2a routes to the paused conversation.
    // Resume MUST reuse run.a2aContextId; a fresh contextId
    // would start a new conversation and the flow would retry from the beginning.
    answered = await client.sendTask({
      message: {
        role: "user",
        kind: "message",
        messageId: randomUUID(),
        contextId: run.a2aContextId,
        parts: [{ kind: "text", text: STOP_RESUME_TEXT }],
        metadata: resumeMetadata,
      },
      configuration: { acceptedOutputModes: ["text"] },
    });
  } catch (err) {
    // cinatra#3745: only this claim's attempt is put back; a run stopped and resumed
    // again meanwhile runs under a newer attempt and is left as it is.
    await transitionRunStatus(runId, "running", "stopped", { runningAttempt: attemptId }, authority).catch((revertErr) => {
      if (revertErr instanceof RunTransitionError && revertErr.code === "stale_from_status") {
        console.warn(`[resumeStoppedOrchestratorAction] compensation no-op for ${runId}: status or attempt already advanced`);
        return;
      }
      console.error("[resumeStoppedOrchestratorAction] compensation revert failed for run", runId, revertErr);
    });
    console.error("[resumeStoppedOrchestratorAction] WayFlow A2A resume failed for run", runId, err);
    return { ok: false, error: "resume failed" };
  }

  // cinatra#5989: the runtime refused this resume because it has no conversation for the run's context (it restarted,
  // or the agent was installed again, while the run was stopped): nothing ran. The run ends failed with the plain
  // reason a person reads on its failed card, from the state this road put it in (running, under the attempt it
  // claimed: running -> failed is a legal edge), and no start is announced. Failed, not stopped: a stopped run's
  // Resume would only send into the forgotten conversation again. cinatra#6469: a step that ran after this resume and
  // left a call that waits ends the run here the same way, with its own reason.
  const refused = refusedAnswerReasonOfTask(answered);
  let waitsForReview = false;
  if (refused !== null) {
    // The question every road asks before it ends a run: an open review of something the run filed comes first. The run
    // then waits for it, and the decision ends the run with this reason. For the person who resumed it, it went on.
    const { holdRunForProducedReview, isUnpersistedHold } = await import("./run-produced-review-hold");
    const hold = await holdRunForProducedReview(
      { runId, orgId: run.orgId, fromStatus: "running", stepResults: [], withheld: { status: "failed", error: refused }, runningAttempt: attemptId },
      authority,
    );
    if (isUnpersistedHold(hold)) console.error("[resumeStoppedOrchestratorAction] the wait for a review could not be recorded for run", runId);
    if (isUnpersistedHold(hold) || (hold.held && hold.reason === "stale-from-status")) return { ok: false, error: refused };
    waitsForReview = hold.held;
  }
  if (refused !== null && !waitsForReview) {
    let ended = true;
    await transitionRunStatus(runId, "running", "failed", { error: refused, runningAttempt: attemptId }, authority).catch((endErr) => {
      ended = false;
      if (endErr instanceof RunTransitionError && endErr.code === "stale_from_status") {
        console.warn(`[resumeStoppedOrchestratorAction] refusal not recorded for ${runId}: status or attempt already advanced`);
        return;
      }
      console.error("[resumeStoppedOrchestratorAction] refusal could not be recorded for run", runId, endErr);
    });
    if (ended) {
      await Promise.resolve(
        publishAgUiEvent(runId, { type: "RUN_ERROR", threadId: runId, runId, message: refused, timestamp: Date.now() } as never),
      ).catch(() => undefined);
      revalidatePath(`/agents/[agentId]/[instanceId]/run`, "page");
    }
    return { ok: false, error: refused };
  }

  // Publish RUN_STARTED so SSE-bound UI (useAgUiRunStream) flips status from
  // "stopped" back to "running". Without this the orchestrator-stepper-panel
  // keeps rendering the paused SpinnerCard forever after Resume — DB row
  // changes but the stream never sees a terminal/start frame. Mirrors the
  // RUN_STARTED emit in execution.ts.
  await Promise.resolve(
    publishAgUiEvent(runId, {
      type: "RUN_STARTED",
      threadId: runId,
      runId,
      timestamp: Date.now(),
    } as never),
  ).catch(() => undefined);

  revalidatePath(`/agents/[agentId]/[instanceId]/run`, "page");
  return { ok: true };
}

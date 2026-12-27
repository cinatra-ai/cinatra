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

import type { InterruptEvent } from "@cinatra-ai/agent-ui-protocol";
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
import { resolveWayflowUrl } from "./wayflow-url";
import { ARTIFACT_REVIEW_REDIRECT_RENDERER_ID } from "./agent-builder-ids";
import { baseReviewTaskId } from "@/lib/artifacts/artifact-review-target";
import { humanGateMismatch } from "./human-gate-park";
import { appendAgUiEvent, readLatestAgUiInterrupt } from "@cinatra-ai/agent-ui-protocol/server";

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

// A stopped task can only reopen an unanswered pause. Even a message with the
// old context id can start a new conversation when the current step is working.
type ReopenedGate = Pick<InterruptEvent, "schema" | "values" | "xRenderer" | "reviewTaskId" | "fieldName">;

async function checkStoppedResume(runId: string, expected: "stopped" | "queued"): Promise<
  | { ok: false; error: string }
  | { ok: true; authority: ReturnType<typeof sessionAuthorityFromResolvedRole>; actorUserId: string;
      taskId: string; executionAttemptId: string | null; interrupt: ReopenedGate }
> {
  const session = await getAuthSession();
  const actorUserId = session?.user?.id ?? null;
  if (!actorUserId) return { ok: false, error: "Unauthenticated" };

  const run = await readAgentRunById(runId);
  if (!run) return { ok: false, error: expected === "queued" ? PUBLISH_REVIEW_NOT_APPROVED : "Run not found" };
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

  // Under the claim the move to `running` itself refuses a run that is no longer `queued`.
  if (expected === "stopped" && run.status !== "stopped") return { ok: false, error: "run is not in stopped state" };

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
  try {
    resolveWayflowUrl(packageName);
  } catch (err) {
    console.error("[resumeStoppedOrchestratorAction] resolveWayflowUrl failed", err);
    return { ok: false, error: "no-wayflow-url" };
  }

  try {
    const { assertAgentRunDispatchAuthorized, assertResumeBindingCurrent } = await import("./agent-run-serde");
    await assertAgentRunDispatchAuthorized({ runId, stage: "dispatch", actingUserId: actorUserId });
    await assertResumeBindingCurrent(runId, run.orgId);
    const { refuseRegenerateSegmentResume } = await import("./regenerate-segment");
    await refuseRegenerateSegmentResume(runId);
  } catch (err) {
    return { ok: false, error: isScopeDenial(err) ? "Forbidden" : "resume failed" };
  }

  try {
    await assertNoOpenPublishDecision(run.id);
  } catch (err) {
    if (isPublishDecisionRequired(err)) return { ok: false, error: PUBLISH_DECISION_REQUIRED };
    throw publishHoldFault(err);
  }
  if (run.error === PUBLISH_REVIEW_MISSING_REASON) {
    return { ok: false, error: PUBLISH_REVIEW_NOT_APPROVED };
  }
  const taskId = run.a2aTaskId;
  if (!taskId || (await readAgentRunsByParent(runId)).some(child => child.status === "stopped")) {
    return { ok: false, error: "no-context" };
  }

  try {
    const { hasHitlPromptForStep, readDurableHitlGateForContinue } = await import("./agent-run-hitl-prompts");
    if (await hasHitlPromptForStep(runId, taskId)) return { ok: false, error: "no-context" };
    const ready = { ok: true, authority, actorUserId, taskId, executionAttemptId: run.executionAttemptId ?? null } as const;
    const key = `wayflow-${taskId}`;
    const row = await readDurableHitlGateForContinue(runId, key);
    // A marked review can still be recovered from its own store if Redis is down.
    const frame = row ? null : await readLatestAgUiInterrupt(runId, { skipStopped: true }).catch(() => null);
    const gate = row ?? (frame && frame.xRenderer !== ARTIFACT_REVIEW_REDIRECT_RENDERER_ID
      ? { ...frame, inputSchema: frame.schema } : null);
    if (gate && !humanGateMismatch(gate, key)) {
      // Check the same snapshot we would reopen, including a frame-only choice or decision.
      const checks = await import("./run-resume-under-claim");
      const paused = {
        run, taskId, templateSteps: template.approvalPolicy?.steps, stoppedGate: gate,
        resumeText: "[Resumed by operator after stop]", afterStop: true,
      };
      const choice = await checks.choiceAnswerRefusalForPause(paused);
      if (choice !== null) return { ok: false, error: choice };
      const decision = await checks.decisionAnswerRefusalForPause(paused);
      if (decision !== null) return { ok: false, error: checks.decisionRefusalMessage(decision) };
      const { schemaDeclaresDecision } = await import("./hitl-gate-submit");
      if (schemaDeclaresDecision(gate.inputSchema)) return { ok: false, error: "no-context" };
      const { inputSchema: schema, xRenderer, values, fieldName } = gate;
      return { ...ready, interrupt: { schema, xRenderer, values, fieldName, reviewTaskId: key } };
    }

    // Marked reviews have no plain HITL row. Address the existing pending
    // sibling of this exact task, leaving its pinned targets and votes alone.
    const { listReviewGatesForRun } = await import("./artifact-review-gate-store");
    const review = (await listReviewGatesForRun(runId)).find(
      g => baseReviewTaskId(g.reviewTaskId) === key && g.status === "pending" &&
        (g.runGeneration ?? 0) === (run.resetGeneration ?? 0),
    );
    if (!review) return { ok: false, error: "no-context" };
    const { reviewTaskId } = review;
    const { encodeLifecycleGateRef } = await import("@/lib/lifecycle/lifecycle-card-ref");
    const lifecycleCardRef = encodeLifecycleGateRef({ runId, reviewTaskId });
    if (!lifecycleCardRef) return { ok: false, error: "no-context" };
    return { ...ready, interrupt: {
      schema: { type: "object" }, xRenderer: ARTIFACT_REVIEW_REDIRECT_RENDERER_ID,
      reviewTaskId, values: { reviewTaskId, lifecycleCardRef },
    } };
  } catch (err) {
    console.error("[resumeStoppedOrchestratorAction] the paused step's choice could not be checked for run", runId, err);
    return { ok: false, error: "The step this run was stopped at could not be checked, so nothing was resumed. Try the resume again." };
  }
}

export async function canResumeStoppedOrchestratorAction(runId: string): Promise<boolean> {
  try {
    return (await checkStoppedResume(runId, "stopped")).ok;
  } catch {
    return false;
  }
}

export async function resumeStoppedOrchestratorAction(
  runId: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const result = await checkStoppedResume(runId, "stopped");
  if (!result.ok) return result;
  const { authority, actorUserId } = result;

  const resumeReopen = { a2aTaskId: result.taskId, executionAttemptId: result.executionAttemptId };
  try {
    // cinatra#2485 C — thread the RESUMING human into the `→queued` dispatch
    // guard. `canActOnRun` above admits a co-owner or a platform admin, i.e. an
    // actor who is NOT the run's owner; without this the guard would evaluate
    // only `run_by` and let someone outside the agent's team/project drive the
    // resume. Same rule the two HITL gates in `review-task-actions.ts` apply:
    // both the ACTOR and the run OWNER must be inside the agent's scope.
    await transitionRunStatus(runId, "stopped", "queued", { resumeReopen }, authority, {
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

  const attemptId = randomUUID();
  const runningGate = { ...resumeReopen, executionAttemptId: attemptId };
  let appended = false;
  let phase: "checking" | "queued" | "running" = "checking";
  const restore = () => {
    const from = phase === "checking" ? "queued" : phase;
    return transitionRunStatus(runId, from, "stopped", {
      resumeReopen: from === "queued" ? resumeReopen : runningGate,
    }, authority).catch(() => undefined);
  };
  try {
    const claimed = await checkStoppedResume(runId, "queued");
    if (!claimed.ok) {
      await restore();
      return claimed;
    }
    phase = "queued";
    await transitionRunStatus(runId, "queued", "running", {
      dispatch: { attemptId, carryBoundStepToolPolicy: true },
      resumeReopen,
    }, authority);
    phase = "running";
    await transitionRunStatus(runId, "running", "pending_approval", {
      resumeReopen: runningGate, pauseTaskId: result.taskId,
      beforeCommit: async () => {
        await appendAgUiEvent(runId, {
          type: "INTERRUPT", runId, threadId: runId, timestamp: Date.now(), ...claimed.interrupt,
        });
        appended = true;
      },
    }, authority);
  } catch (err) {
    const stale = err instanceof RunTransitionError && err.code === "stale_from_status";
    // A lost dispatch claim leaves another caller's queued run alone.
    if (phase !== "queued" || !stale) await restore();
    // A failed commit rolls back the park, but cannot retract the Redis frame.
    if (appended) {
      await appendAgUiEvent(runId, {
        type: "RUN_FINISHED", runId, threadId: runId, timestamp: Date.now(), status: "stopped",
      }).catch(() => undefined);
    }
    if (phase === "checking") throw err;
    return { ok: false, error: stale ? "race condition — run status changed" : "resume failed" };
  }
  revalidatePath(`/agents/[agentId]/[instanceId]/run`, "page");
  return { ok: true };
}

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

import { lifecycleStateOf, OrgWriteRefusedError, readOrgWriteState, ruleFor } from "@cinatra-ai/org-write-kernel";
import { isDeepStrictEqual } from "node:util";
import { eq } from "drizzle-orm";
import { db } from "./db";
import { agentRuns } from "./schema";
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
  RunTransitionError,
} from "./store";
import { cancelOrchestratorRun } from "./orchestrator-execution";
import type { ReopenedQuestion } from "./run-transition";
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
import { buildRunStepPath } from "@/lib/agent-url";
import { canonicalRunPath, parseLaunchScopeAnchor } from "@/lib/launch-scope-anchor";
import { runReviewGateStepKey } from "./run-surface-rail-step";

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
async function checkStoppedResume(runId: string): Promise<
  | { ok: false; error: string }
  | { ok: true; authority: ReturnType<typeof sessionAuthorityFromResolvedRole>; actorUserId: string;
      taskId: string; executionAttemptId: string | null; readQuestion: (tx: typeof db) => Promise<ReopenedQuestion | null> }
> {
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
  if (!run.a2aContextId || (!run.startedAt && !run.executionAttemptId)) return { ok: false, error: "no-context" };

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
    const org = await readOrgWriteState(db, run.orgId);
    if (!org || !authority.can("run.execute") || ruleFor(lifecycleStateOf(org), "run.execute") !== "allow") {
      return { ok: false, error: "Forbidden" };
    }
    const { assertAgentRunDispatchAuthorized, isResumeBindingCurrent } = await import("./agent-run-serde");
    await assertAgentRunDispatchAuthorized({ runId, stage: "dispatch", actingUserId: actorUserId });
    if (!await isResumeBindingCurrent(run)) return { ok: false, error: "race condition — run status changed" };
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
  if (!taskId) {
    return { ok: false, error: "no-context" };
  }

  try {
    const { hasHitlPromptForStep, readDurableHitlGateForContinue } = await import("./agent-run-hitl-prompts");
    const { hasWaitingConversation } = await import("./waiting-conversation-store");
    const key = `wayflow-${taskId}`;
    const readQuestion = async (tx?: typeof db): Promise<(ReopenedQuestion & { undelivered?: string }) | null> => {
      if (!await hasWaitingConversation(run, tx)) return null;
      const children = (tx ?? db).select({ status: agentRuns.status }).from(agentRuns)
        .where(eq(agentRuns.parentRunId, runId));
      // Keep a child Stop from passing the check before Resume commits.
      const rows = await (tx ? children.for("share") : children);
      if (rows.some(child => child.status === "stopped")) return null;
      if (await hasHitlPromptForStep(runId, taskId, tx)) return null;
      const gate = await readDurableHitlGateForContinue(runId, key, { tx });
      if (gate) {
        if (gate.reviewTaskId !== key || !gate.xRenderer || gate.xRenderer === ARTIFACT_REVIEW_REDIRECT_RENDERER_ID) return null;
        const { inputSchema: schema, xRenderer, values, fieldName } = gate;
        return { schema, xRenderer, values, fieldName, reviewTaskId: key };
      }
      // The delivery closes a decision of a stopped run under this same lock.
      if (tx) await tx.select({ id: agentRuns.id }).from(agentRuns).where(eq(agentRuns.id, runId)).for("no key update");
      const store = await import("./artifact-review-gate-store");
      const legs = (await store.listReviewGatesForRun(runId, tx)).filter(
        g => baseReviewTaskId(g.reviewTaskId) === key && (g.runGeneration ?? 0) === (run.resetGeneration ?? 0),
      );
      if (legs.length === 0) return null;
      // A change request that ended the pause leaves nothing to wait for, whatever its other reviews say.
      const { readRegenerationWait, readReviewFamilyGateIds } = await import("./lifecycle-repair-store");
      const regeneration = await readRegenerationWait(legs, tx);
      if (regeneration === "ended") return null;
      let review = legs.find(g => g.status === "pending");
      let undelivered: string | null = null;
      if (!review) {
        // Decided, but the flow has no answer yet: the run waits there again
        // for the recorded decision, or for the artifact that is made again.
        if (regeneration === "none") {
          undelivered = await store.readUndeliveredDecision(await readReviewFamilyGateIds(legs.map(g => g.id), tx), tx);
          if (!undelivered) return null;
        }
        review = legs.find(g => g.id === undelivered) ?? legs[legs.length - 1];
      }
      const { reviewTaskId } = review;
      const { encodeLifecycleGateRef } = await import("@/lib/lifecycle/lifecycle-card-ref");
      const lifecycleCardRef = encodeLifecycleGateRef({ runId, reviewTaskId });
      if (!lifecycleCardRef) return null;
      const runPath = canonicalRunPath({
        agentPackageName: packageName, instanceId: runId, anchor: parseLaunchScopeAnchor(run.launchScopeAnchor),
      });
      const reviewSurfaceUrl = buildRunStepPath(runPath, runReviewGateStepKey(reviewTaskId));
      return {
        schema: { type: "object" }, xRenderer: ARTIFACT_REVIEW_REDIRECT_RENDERER_ID,
        reviewTaskId, values: { reviewSurfaceUrl, reviewTaskId, lifecycleCardRef },
        ...(undelivered ? { undelivered } : {}),
      };
    };
    const question = await readQuestion();
    if (!question) return { ok: false, error: "no-context" };
    if (question.xRenderer !== ARTIFACT_REVIEW_REDIRECT_RENDERER_ID) {
      const { choiceAnswerRefusalForPause } = await import("./run-resume-under-claim");
      const choice = await choiceAnswerRefusalForPause({
        run, taskId, templateSteps: template.approvalPolicy?.steps, afterStop: true, values: question.values,
      });
      if (choice !== null) return { ok: false, error: choice };
      const { DECISION_STOP_RESUME_REFUSAL, decisionDeclarationFault, schemaDeclaresDecision } = await import("./hitl-gate-submit");
      if (schemaDeclaresDecision(question.schema)) {
        return { ok: false, error: decisionDeclarationFault(question.schema) === null ? DECISION_STOP_RESUME_REFUSAL : "no-context" };
      }
    }
    return {
      ok: true, authority, actorUserId, taskId, executionAttemptId: run.executionAttemptId ?? null,
      async readQuestion(tx) {
        const current = await readQuestion(tx);
        // The same review can be decided after the check above. What is read
        // here, under the run's lock, is what the run waits for.
        if (question.xRenderer === ARTIFACT_REVIEW_REDIRECT_RENDERER_ID) {
          if (current?.xRenderer !== question.xRenderer) return null;
          const { undelivered, ...reopened } = current;
          if (undelivered) {
            const { rearmUndeliveredDecision } = await import("./artifact-review-gate-store");
            if (!await rearmUndeliveredDecision(tx, undelivered)) return null;
          }
          return reopened;
        }
        return isDeepStrictEqual(current, question) ? current : null;
      },
    };
  } catch (err) {
    console.error("[resumeStoppedOrchestratorAction] Could not check the paused step", runId, err);
    return { ok: false, error: "The step this run was stopped at could not be checked, so nothing was resumed. Try the resume again." };
  }
}

/** Whether a resume of this run would go on now: the check the resume makes, and a check that fails says no. */
export async function canResumeStoppedOrchestratorAction(runId: string): Promise<boolean> {
  try {
    return (await checkStoppedResume(runId)).ok;
  } catch {
    return false;
  }
}

export async function resumeStoppedOrchestratorAction(
  runId: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const result = await checkStoppedResume(runId);
  if (!result.ok) return result;
  try {
    const { resumeStoppedRun } = await import("./run-transition");
    const { taskId, executionAttemptId, authority, actorUserId, readQuestion } = result;
    const resumed = await resumeStoppedRun(runId, { a2aTaskId: taskId, executionAttemptId }, authority, actorUserId, readQuestion);
    if (!resumed) return { ok: false, error: "no-context" };
  } catch (err) {
    if (err instanceof OrgWriteRefusedError || isScopeDenial(err)) return { ok: false, error: "Forbidden" };
    const stale = err instanceof RunTransitionError && err.code === "stale_from_status";
    return { ok: false, error: stale ? "race condition — run status changed" : "resume failed" };
  }
  revalidatePath(`/agents/[agentId]/[instanceId]/run`, "page");
  return { ok: true };
}

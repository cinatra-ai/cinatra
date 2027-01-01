"use server";
import {
  requireAuthSession,
  requireActorContext,
  resolveActorGrantsForUserInOrg,
  // cinatra#3692: the session-lineage ActorContext RESOLVER, aliased as the
  // in-process A2A action aliases it — it is not the ALS frame reader of the
  // same name in `@cinatra-ai/llm/actor-context`.
  getActorContext as resolveSessionActorContext,
} from "@/lib/auth-session";
import { AuthzError } from "@/lib/authz";
import { buildActorContext } from "@/lib/authz/enforce";
// cinatra#1939 wave 2 (§2a): every run-status transition here is grounded by the
// acting MEMBER's session (owner / org-admin, already checked above). A member
// mint fail-closes if membership was revoked — acceptable per the design.
import { verifySessionAuthority } from "@/lib/org-write/authority";
import { agentStartRefusalSentence, agentStartUnreadableSentence, resolveTemplateVisibilityActor } from "./auth-policy";
import { runReaderFromSession } from "./run-reader";
import { readReplayGates } from "./agent-run-hitl-prompts";
import { GATE_SIGNED_CHOICE_NODE, restoreGateSchema } from "./gate-keys-not-from-run-inputs";
import { enqueueDepsForTemplate } from "@/lib/agent-run-enqueue";
import type { AgentTemplateRecord } from "./store";
import { asActionablePreflightError, connectorSetupRoute, type ConnectorConfigurationRefusal } from "./actionable-preflight-error";
import { assertAgentPackageRunnable, type AgentInstallRefusal } from "./runtime-install-gate";
import {
  readAgentRunById,
  readAgentRunMessages,
  readAgentTemplateBySlug,
  transitionRunStatus,
  RunTransitionError,
  clearAgentRunFailureMetadata,
  readAllHitlPromptsForRun,
  readReviewGateTimesForRun,
} from "./store";
import {
  deriveProducedOutputTitle,
  hasTranscriptEvidence,
  type RunOutputEvidence,
  type RunProducedOutput,
} from "./run-status";
import { isChoiceRetryRecord, stepFiresRendererGate } from "./orchestrator-gate-predicate";
import {
  setRunTriggerForActor,
  deleteRunTriggerForActor,
  type SetTriggerForActorResult,
  type DeleteTriggerForActorResult,
} from "./trigger-service";
import type { TriggerType } from "./trigger-store";
import {
  launchAgentRun,
  runIdFromFailedLaunch,
} from "./lifecycle-coordinator";
import {
  dispatchRunStartForPrincipal,
  type RunStartDispatchArgs,
  type RunStartDispatchResult,
} from "./run-dispatch-core";

/**
 * The run-start dispatch's public shape, unchanged. The names are the ones every
 * caller and the package barrel already import; the shapes now live beside the
 * dispatch itself (`run-dispatch-core.ts`), so the session entry below and the
 * broker entry cannot drift apart on them.
 */
export type TriggerAgentRunArgs = RunStartDispatchArgs;
export type TriggerAgentRunResult = RunStartDispatchResult;

/**
 * THE HUMAN WHO STARTED A RUN FROM THE RUN PAGE (cinatra#3692).
 *
 * The run's frozen assignment-scope snapshot names its originating human ONLY
 * from an explicit `HumanUser` scope actor on the create input, and the context
 * routes apply the person's own (user-level) layer only when that human is the
 * run's owner. The run page's producers used to pass none, so every run started
 * here froze a snapshot that named nobody and its context gate silently lost the
 * personal layer. They now pass the session's own actor, resolved the way the
 * in-process A2A producer resolves it.
 *
 * Accepted ONLY when it is the same human in the same organization as the
 * session the run is being created for; otherwise — no session actor, another
 * principal, another org, a non-human principal — the answer is `undefined` and
 * the run is created exactly as before, with no scope actor. Never synthesized,
 * never borrowed. The scope gate re-resolves this human live, and since it is
 * the run owner (`runBy`) too, that is the one check the owner already gets.
 * A resolver that fails (its grant or team reads) is "no resolvable actor"
 * too: the run is created as before rather than refused where it succeeded.
 */
async function resolveRunPageScopeActor(userId: string, orgId: string) {
  let actor: Awaited<ReturnType<typeof resolveSessionActorContext>>;
  try {
    actor = await resolveSessionActorContext();
  } catch {
    return undefined;
  }
  if (
    !actor ||
    actor.principalType !== "HumanUser" ||
    actor.principalId !== userId ||
    actor.organizationId !== orgId
  ) {
    return undefined;
  }
  return actor;
}

/** Required connector checks use the verified launch org, which can differ
 * from the active org (#3693). Resolve all target-org axes; never retarget an
 * active-org actor with its old admin/team/project grants. Membership authority
 * is checked by the caller before this read-only resolution. */
async function resolveRequiredRunConnectorActor(userId: string, orgId: string) {
  try {
    const session = await requireAuthSession();
    if (!orgId || session?.user?.id !== userId) throw new Error();
    const grants = await resolveActorGrantsForUserInOrg(userId, orgId);
    if (!grants.orgRole) throw new Error();
    return buildActorContext(
      { user: session.user, session: { activeOrganizationId: orgId } },
      grants,
    );
  } catch {
    throw new Error("Run-start actor could not be confirmed.");
  }
}

/**
 * THE COOKIE HOST'S RUN-START DISPATCH (the Run button, the run dialog, and the
 * chip-row's release on a signed-in surface).
 *
 * WHAT THIS FUNCTION IS NOW: step 1 — resolve who is calling — and nothing else.
 * The ladder it used to contain (the run load, the ownership check, the
 * pre-dispatch state ladder, the template consistency check, the recommendation
 * hold evaluation, the member-authority mint, the `→queued` CAS and the enqueue
 * with its compensation) did not change; it moved to
 * `dispatchRunStartForPrincipal`, so the site widget's decision reaches exactly
 * the same code with the principal its OWN credential proved instead of an
 * ambient cookie (cinatra#2790, epic #2784 S9f).
 *
 * The session is resolved HERE and can never be supplied by a caller: this is a
 * `"use server"` export, which is to say a client-callable endpoint.
 */
export async function triggerAgentRun(
  args: TriggerAgentRunArgs,
): Promise<TriggerAgentRunResult> {
  // 1. Auth
  const session = await requireAuthSession().catch(() => null);
  const userId = session?.user?.id ?? null;
  if (!userId) return { ok: false, error: "unauthorized" };

  return dispatchRunStartForPrincipal(args, { via: "session", userId });
}

export type CreatePendingRunArgs = {
  templateSlug: string;
};

export type CreatePendingRunResult =
  | { ok: true; runId: string }
  // See TriggerAgentRunResult — actionable preflight failure fields.
  | { ok: false; error: string; code?: string; settingsHref?: string; installRefusal?: AgentInstallRefusal; connectorConfigurationRefusal?: Omit<ConnectorConfigurationRefusal, "settingsHref"> };

/**
 * Creates an empty `pending_input` run for any template. The dispatcher's
 * setup-interrupt loop handles missing required fields at run time via AG-UI
 * INTERRUPT events — no pre-run wizard, no setup-nonce idempotency, no
 * zero-input guardrail.
 *
 * The exported name (`...ForZeroInputTemplate`) is preserved for the chat
 * package callers that import it.
 */
export async function createPendingRunForZeroInputTemplate(
  args: CreatePendingRunArgs,
): Promise<CreatePendingRunResult> {
  const session = await requireAuthSession().catch(() => null);
  const userId = session?.user?.id ?? null;
  if (!userId) return { ok: false, error: "unauthorized" };
  // orgId is required at agent_runs insert time. `?? null` here is a TS
  // narrowing aid; the `if (!orgId)` hard-fails so no NULL ever flows to the
  // insert.
  const orgId = session?.session?.activeOrganizationId ?? null;
  if (!orgId) return { ok: false, error: "no active organization" };

  // admin-parity P4 (cinatra#1129): a platform_admin / owning-org admin can run
  // a non-published template, not just its creator.
  const template = await readAgentTemplateBySlug(
    args.templateSlug,
    await resolveTemplateVisibilityActor(session),
  );
  if (!template) return { ok: false, error: "template not found" };

  // cinatra#1940 P3 (Decision 2): the creation-perimeter conversion — every
  // agent_runs INSERT now runs guarded (capability run.execute). This
  // function never mints one today (it stays pending_input, no later
  // transition), so mint the member session authority up front.
  // cinatra#3692: the originating human, so the frozen snapshot names them.
  const scopeActor = await resolveRunPageScopeActor(userId, orgId);

  // Create an empty pending_input run owned by the actor. The setup loop in
  // execution.ts will emit INTERRUPTs for any required fields when the user
  // triggers the run.
  // Routed through the coordinator (cinatra#2928). This creates the run and
  // STOPS: the Run button triggers it later, and the moments that apply at a
  // run's start are decided when it starts. Presence is not asserted here
  // either — the coordinator derives it from this interactive claim together
  // with the session user, so a call with no resolvable owner is headless
  // rather than a stamp nobody can act on.
  let launched;
  try {
    const authority = await verifySessionAuthority(userId, orgId);
    launched = await launchAgentRun({
      producer: "run_page_pending",
      frame: { userId },
      interactive: true,
      authority,
      create: {
        kind: "pre_dispatch",
        input: {
          templateId: template.id,
          runBy: userId,
          inputParams: {},
          orgId,
          ...(scopeActor ? { scopeActor } : {}),
        },
      },
      dispatch: {
        kind: "await_trigger",
        why: "the run page creates the row and the Run button triggers it; the setup loop asks for its fields then",
      },
    });
  } catch (err) {
    const refused = startRefusalAnswer(err);
    if (refused) return refused;
    throw err;
  }
  if (launched.carrier.kind !== "run") {
    return { ok: false, error: "the launch answered with a carrier that is not a run" };
  }

  return { ok: true, runId: launched.carrier.run.id };
}

/** A refused start (membership, scope or access setting), or one whose access could not be read, as this page's answer; null for any other error. */
function startRefusalAnswer(err: unknown): { ok: false; error: string; code?: string } | null {
  const error = agentStartRefusalSentence(err) ?? agentStartUnreadableSentence(err);
  if (!error) return null;
  const { code } = err as { code?: unknown };
  return { ok: false, error, ...(typeof code === "string" ? { code } : {}) };
}

// Create a run AND immediately trigger it so the user lands on the Setup tab
// and sees HITL interrupt forms without a second button click.

async function createAndTriggerRunCore(
  userId: string,
  orgId: string,
  template: AgentTemplateRecord,
  /** The vantage this launch was made FROM (cinatra#2809) — minted by the
   *  launching ROUTE, which is the only caller that knows it. Absent on the
   *  bare global launcher, and the run is then unanchored. */
  launchScopeAnchor?: unknown,
): Promise<CreatePendingRunResult> {
  // RUNTIME-LIFECYCLE + PROVISIONING GATE (cinatra#659, cinatra#2605). This is
  // the run-start the /agents card's Run link lands on, so it must apply the
  // SAME verdict the card was built from — otherwise a bookmark or a typed
  // /agents/<package>/new URL starts exactly the run the picker refused to
  // offer. Same shared gate, same refusal texts, same fail-open semantics as
  // `agent_run`; ADDITIVE — the session/tenancy authority below is unchanged.
  const notRunnable = await assertAgentPackageRunnable(
    template.packageName,
    template.packageName ?? template.name,
    { packageVersion: template.packageVersion ?? null },
  );
  if (notRunnable) return { ok: false, ...notRunnable };
  // orgId is resolved by the caller (do NOT re-resolve session inside this
  // helper) and threaded through to createAgentRunPendingInput.
  // cinatra#1940 P3 (Decision 2): mint the member session authority ONCE, up
  // front — reused for BOTH the guarded create below and the subsequent
  // pending_input→queued transition (was previously minted only for the
  // transition, after the — then unguarded — create).
  // cinatra#3692: the originating human, so the frozen snapshot names them.
  // Resolved from THIS request's session and accepted only when it is the
  // caller-supplied `userId` in the caller-supplied `orgId`.
  const scopeActor = await resolveRunPageScopeActor(userId, orgId);

  // ONE ORDERING, IN ONE PLACE (cinatra#2928). This function used to carry its
  // own copy of create-parked → evaluate the recommendation → release-or-park →
  // enqueue → compensate, which is the same sequence the `agent_run` primitive
  // carried and the same one the coordinator now owns. The copy is gone; what
  // is left here is this surface's own reading of the answer.
  //
  // The compensation ladder that stood below is the coordinator's now, and it is
  // stricter: it reverts to `pending_input`, failing that fails the run with the
  // reason, and only then throws — so a run can no longer be left `queued` with
  // no job behind it. The actionable-preflight conversion this surface needs
  // stays here, where the caller can act on it.
  let launched;
  try {
    const authority = await verifySessionAuthority(userId, orgId);
    // The trusted launching human is checked BEFORE a run/queue/snapshot can
    // be created. Missing actor evidence fail-closes; no synthetic worker.
    if (template.connectorDependencies && Object.values(template.connectorDependencies).some(dep => typeof dep === "string" || dep.requirement === "required")) {
      const connectorActor = await resolveRequiredRunConnectorActor(userId, orgId);
      const { runConnectorPreflight } = await import("@/lib/agent-run-enqueue");
      await runConnectorPreflight(template.connectorDependencies,connectorActor,"use");
    }
    launched = await launchAgentRun({
      producer: "run_page_create_and_trigger",
      frame: { userId },
      interactive: true,
      authority,
      // Threaded onto the ONE fence every producer goes through, so the run is
      // stamped with the vantage it was launched from and lives at that
      // vantage's address from the moment it exists (cinatra#2809).
      launchScopeAnchor,
      template: {
        packageName: template.packageName,
        lifecycleConfig: (template as { lifecycleConfig?: string | null }).lifecycleConfig,
      },
      create: {
        kind: "pre_dispatch",
        input: {
          templateId: template.id,
          runBy: userId,
          inputParams: {},
          orgId,
          ...(scopeActor ? { scopeActor } : {}),
        },
      },
      dispatch: {
        kind: "enqueue",
        // cinatra#1056 connector edges + cinatra#1062 LLM-provider package identity.
        // The job id is the run's own, as it has always been — read off the run
        // the coordinator created, because the pre-dispatch creator mints it.
        options: (run) => ({ jobId: run.id, ...enqueueDepsForTemplate(template) }),
      },
    });
  } catch (enqueueErr) {
    // An actionable connector/LLM-provider preflight failure won't fix on retry
    // — surface it so the user can configure the provider (cinatra#1056/#1062),
    // rather than reporting a false success with a silently-pending run. The
    // run has already been compensated back to a decidable state by the
    // coordinator, so the retry the message asks for has somewhere to land.
    const refused = startRefusalAnswer(enqueueErr);
    if (refused) return refused;
    const actionable = asActionablePreflightError(enqueueErr);
    if (actionable) {
      const packageId = actionable.packageId;
      const route = connectorSetupRoute(packageId);
      const dependencies = template.connectorDependencies;
      const dependency = packageId && dependencies && Object.hasOwn(dependencies, packageId)
        ? dependencies[packageId] : undefined;
      // Only a declared required connector can produce this reading. The legacy
      // string dependency form means required, as it does in enqueue preflight.
      if (packageId && route && (typeof dependency === "string" || dependency?.requirement === "required")) {
        // Read lazily, the way the install gate reads the same catalog
        // (runtime-install-gate.ts), so this module gains no eager edge.
        const manifest = (await import("@/lib/generated/extensions.server").catch(() => null))?.STATIC_EXTENSION_MANIFEST;
        const declared = manifest && Object.hasOwn(manifest, packageId)
          ? manifest[packageId] : undefined;
        const displayName = declared?.kind === "connector" && declared.displayName?.trim()
          ? declared.displayName : packageId;
        // Log the named refusal without exposing backend diagnostics or hidden
        // connection records. The coordinator's compensation stays unchanged.
        // Whether THIS reader may open the connector's setup page is read on the
        // page, not here: this module is reachable from four ratchet-locked
        // routes (see the note on readRecordedRunOutputArtifactIds), and the setup
        // identity module would grow each of them.
        console.warn("[agents] run start refused: required connector is not configured", {
          code: actionable.code, agentPackage: template.packageName,
          connectorPackage: packageId, connectorName: displayName,
        });
        return { ok: false, ...actionable, connectorConfigurationRefusal: { packageId, displayName } };
      }
      return { ok: false, ...actionable };
    }
    throw enqueueErr;
  }
  if (launched.carrier.kind !== "run") {
    return { ok: false, error: "the launch answered with a carrier that is not a run" };
  }

  return { ok: true, runId: launched.carrier.run.id };
}

export async function createAndTriggerRun(
  args: CreatePendingRunArgs,
): Promise<CreatePendingRunResult> {
  const session = await requireAuthSession().catch(() => null);
  const userId = session?.user?.id ?? null;
  if (!userId) return { ok: false, error: "unauthorized" };
  const orgId = session?.session?.activeOrganizationId ?? null;
  if (!orgId) return { ok: false, error: "no active organization" };

  // admin-parity P4 (cinatra#1129): a platform_admin / owning-org admin can run
  // a non-published template, not just its creator.
  const template = await readAgentTemplateBySlug(
    args.templateSlug,
    await resolveTemplateVisibilityActor(session),
  );
  if (!template) return { ok: false, error: "template not found" };

  return createAndTriggerRunCore(userId, orgId, template);
}

/**
 * Variant for callers that already hold a verified userId and template record —
 * skips redundant session + template DB fetches.
 *
 * Caller MUST also supply `orgId` (resolved from
 * `session.session?.activeOrganizationId` on the caller side). The helper does
 * NOT re-resolve session.
 */
export async function createAndTriggerRunWithContext(
  userId: string,
  orgId: string,
  template: AgentTemplateRecord,
  /** See `createAndTriggerRunCore` — the launching route's own vantage. */
  launchScopeAnchor?: unknown,
): Promise<CreatePendingRunResult> {
  return createAndTriggerRunCore(userId, orgId, template, launchScopeAnchor);
}

export type ResetAgentRunArgs = {
  runId: string;
};

export type ResetAgentRunResult =
  | { ok: true }
  | { ok: false; error: string };

/**
 * Reset a failed run back to pending_input so the user can edit their
 * inputs in the Setup tab and re-trigger via triggerAgentRun.
 *
 * Atomic via transitionRunStatus(failed → pending_input).
 * Concurrent calls (or calls on a non-failed run) return { ok: false }.
 *
 * After this returns ok, the existing SetupScreen run-status gating will
 * automatically show the Run button again because RunAgentButton renders only
 * when runStatus === "pending_input".
 */
export async function resetAgentRun(
  args: ResetAgentRunArgs,
): Promise<ResetAgentRunResult> {
  const session = await requireAuthSession().catch(() => null);
  const userId = session?.user?.id ?? null;
  if (!userId) return { ok: false, error: "unauthorized" };

  const run = await readAgentRunById(args.runId);
  if (!run) return { ok: false, error: "run not found" };

  if (run.runBy && run.runBy !== userId) {
    return { ok: false, error: "forbidden" };
  }

  if (run.status !== "failed") {
    return { ok: false, error: "run is not in failed state" };
  }

  const authority = await verifySessionAuthority(userId, run.orgId);
  // cinatra#4150: the reset ends the failed attempt at the generation read above, in ONE guarded transaction: the
  // compare-and-set lands only while the run is still failed at that generation and raises it by 1, and the attempt's
  // open publish decisions close run_ended in the same transaction, so none holds, labels or stops the next attempt. A
  // reset that lost to another (a newer failure has a newer generation), or that the org-write kernel refused, writes
  // nothing.
  try {
    await transitionRunStatus(args.runId, "failed", "pending_input", { resetGeneration: run.resetGeneration ?? 0 }, authority);
  } catch (err) {
    if (err instanceof RunTransitionError && err.code === "stale_from_status") {
      return { ok: false, error: "run is not in failed state" };
    }
    throw err;
  }

  // Clear error + timestamps so the next run starts fresh.
  await clearAgentRunFailureMetadata(args.runId);

  return { ok: true };
}

// ---------------------------------------------------------------------------
// setRunTrigger / deleteRunTrigger server actions.
//
// Thin wrappers that resolve the Better Auth session into a
// TriggerActorContext envelope, then delegate to the actor-aware service
// layer (trigger-service.ts). The same service is called by MCP handlers
// with `request.actor` directly — no business logic is duplicated.
// ---------------------------------------------------------------------------

export type SetRunTriggerArgs = {
  runId: string;
  triggerType: TriggerType;
  scheduledAt?: string;
  cronExpression?: string;
  timezone?: string;
  enabled?: boolean;
};

export type SetRunTriggerResult = SetTriggerForActorResult;

/**
 * Server-action entry point for the trigger UI. Resolves the Better Auth
 * session into an actor envelope, then delegates to setRunTriggerForActor.
 */
export async function setRunTrigger(
  args: SetRunTriggerArgs,
): Promise<SetRunTriggerResult> {
  const session = await requireAuthSession().catch(() => null);
  const userId = session?.user?.id ?? null;
  if (!userId) return { ok: false, error: "unauthorized" };
  const role =
    (session?.user as { role?: string | null } | null | undefined)?.role ??
    null;
  return setRunTriggerForActor({ userId, role, source: "ui" }, args);
}

export type DeleteRunTriggerArgs = { runId: string };
export type DeleteRunTriggerResult = DeleteTriggerForActorResult;

/**
 * Server-action entry point to remove a trigger. Cancels the BullMQ
 * schedule, deletes the row, and flips run status armed → stopped for
 * scheduled/recurring trigger types.
 */
export async function deleteRunTrigger(
  args: DeleteRunTriggerArgs,
): Promise<DeleteRunTriggerResult> {
  const session = await requireAuthSession().catch(() => null);
  const userId = session?.user?.id ?? null;
  if (!userId) return { ok: false, error: "unauthorized" };
  const role =
    (session?.user as { role?: string | null } | null | undefined)?.role ??
    null;
  return deleteRunTriggerForActor({ userId, role, source: "ui" }, args);
}

// ---------------------------------------------------------------------------
// Dev Stepper View — child agent preview run
// ---------------------------------------------------------------------------

export type StartDevChildPreviewResult =
  | {
      ok: true;
      runId: string;
      templateId: string;
      agentSlug: string;
      templateName: string;
      packageName: string;
      agUiEnabled: boolean;
      /** cinatra#2148 finding 2: TRUE when the preview run PARKED at the
       * run-start recommendation interception. The caller renders the chip-row
       * (the decision releases the park and dispatches) and treats the run as
       * `pending_input`, not `queued`. */
      heldForRecommendation: boolean;
    }
  | { ok: false; error: string };

/**
 * Spawns a fresh run of a child agent for the Dev Stepper View, returning all
 * the data the OrchestratorStepperPanel needs to render the child's stage card
 * inline. Behaves like createAndTriggerRun but bundles template metadata so the
 * client can render the embedded panel without a second round-trip.
 */
export async function startDevChildPreviewRun(
  packageName: string,
): Promise<StartDevChildPreviewResult> {
  const session = await requireAuthSession().catch(() => null);
  const userId = session?.user?.id ?? null;
  if (!userId) return { ok: false, error: "unauthorized" };
  const orgId = session?.session?.activeOrganizationId ?? null;
  if (!orgId) return { ok: false, error: "no active organization" };

  // readAgentTemplateBySlug accepts vendor/packageName (no "@" prefix),
  // bare-name slug, or UUID. For "@cinatra/foo" we want "cinatra/foo".
  const pkgMatch = packageName.match(/^@([^/]+)\/(.+)$/);
  const lookupSlug = pkgMatch ? `${pkgMatch[1]}/${pkgMatch[2]}` : packageName;
  const fallbackSlug = pkgMatch ? pkgMatch[2] : packageName;

  // admin-parity P4 (cinatra#1129): a platform_admin / owning-org admin can run
  // a non-published template, not just its creator.
  const templateVisibilityActor = await resolveTemplateVisibilityActor(session);
  let template = await readAgentTemplateBySlug(lookupSlug, templateVisibilityActor);
  if (!template && fallbackSlug !== lookupSlug) {
    template = await readAgentTemplateBySlug(fallbackSlug, templateVisibilityActor);
  }
  if (!template) return { ok: false, error: "template not found" };

  // cinatra#1940 P3 (Decision 2): mint the member session authority ONCE, up
  // front — reused for the guarded create below AND the transition later in
  // this function (the mint at the former call site, after creation, is
  // removed to avoid a duplicate membership read).
  // cinatra#3692: the originating human, so the frozen snapshot names them.
  const scopeActor = await resolveRunPageScopeActor(userId, orgId);

  // For vendor-scoped packages (@vendor/name), agentSlug becomes "vendor/name"
  // so router.push paths match /agents/[vendor]/[pkg]/... routing.
  const resolvedPkg = template.packageName ?? packageName;
  const resolvedMatch = resolvedPkg.match(/^@([^/]+)\/(.+)$/);
  const agentSlug = resolvedMatch ? `${resolvedMatch[1]}/${resolvedMatch[2]}` : fallbackSlug;
  const previewResult = (
    runId: string,
    heldForRecommendation: boolean,
  ): StartDevChildPreviewResult => ({
    ok: true,
    runId,
    templateId: template.id,
    agentSlug,
    templateName: template.name,
    packageName: resolvedPkg,
    agUiEnabled: true,
    heldForRecommendation,
  });

  // Run-start recommendation HOLD (cinatra#2148 finding 2). The Dev Stepper
  // preview marks its run humanPresent and used to transition + enqueue
  // DIRECTLY, so under the default-on chip-row it was the one interactive
  // run-start that never paused — contradicting "a human-present run pauses when
  // recommendations exist". It consults the SAME hold as every other
  // interactive run-start, and since cinatra#2928 it does so by taking the SAME
  // road: the coordinator's launch, which owns the ordering this function used
  // to repeat. Parked ⇒ return the panel metadata WITHOUT dispatching (the
  // embedded child panel renders the chip-row, whose decision releases the park
  // through the canonical trigger path).
  let launched;
  try {
    const authority = await verifySessionAuthority(userId, orgId);
    launched = await launchAgentRun({
      producer: "run_page_dev_preview",
      frame: { userId },
      interactive: true,
      authority,
      template: {
        packageName: template.packageName,
        lifecycleConfig: (template as { lifecycleConfig?: string | null }).lifecycleConfig,
      },
      create: {
        kind: "pre_dispatch",
        input: {
          templateId: template.id,
          runBy: userId,
          inputParams: {},
          orgId,
          ...(scopeActor ? { scopeActor } : {}),
        },
      },
      dispatch: { kind: "enqueue", options: (run) => ({ jobId: run.id }) },
    });
  } catch (err) {
    // THE PREVIEW'S OWN POSTURE, UNCHANGED — and now the code says what the
    // comment always did (cinatra#2928 review, finding 2). A dispatch failure is
    // logged and the panel still opens ON THE RUN THAT EXISTS: this surface is
    // the only route a person has to that run, so discarding its id would leave
    // them a run created for them that nothing points at.
    //
    // The run is in BETTER shape than it was before this slice — the
    // coordinator's ladder has already returned it to `pending_input`, where it
    // is decidable and retryable, instead of the base's `queued` with no job
    // behind it — and it is not held for a recommendation, because the launch
    // got past the hold and failed at the dispatch.
    console.error("[startDevChildPreviewRun] launch failed", err);
    const createdRunId = runIdFromFailedLaunch(err);
    if (createdRunId !== null) return previewResult(createdRunId, false);
    // NO RUN WAS CREATED — the launch failed before there was one (a refused
    // create, a missing authority). There is nothing for a panel to open on, so
    // the caller gets the error, which is what it already did for every failure
    // ahead of this point.
    return startRefusalAnswer(err) ?? { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  if (launched.carrier.kind !== "run") {
    return { ok: false, error: "the launch answered with a carrier that is not a run" };
  }
  return previewResult(launched.carrier.run.id, launched.moment === "recommendation");
}

// ---------------------------------------------------------------------------
// Submission-map builder. Walks approvalPolicy.steps + gateCount accumulator
// and aligns the i-th persisted hitl-prompt row to the i-th gate in capture
// order. Returns Map<stepIndex, { submittedValues, stepKey }>.
//
// Row-order invariant: writes happen exactly once per approveReviewTaskInternal
// / handleAgentBuilderRunResume invocation, BullMQ is single-worker per run, so
// capturedAt-ascending row position == gate index. MUST use
// readAllHitlPromptsForRun (no excluded filter) — bare-approval rows are part
// of the gate sequence even if autosave skips them.
// ---------------------------------------------------------------------------
export type SubmissionMapEntry = {
  replayFacts?: Record<string, string>;
  submittedValues: Record<string, unknown> | null;
  schemaSnapshot: Record<string, unknown> | null;    // schema snapshot for completed gate
  stepKey: string;
  /** The run has not had every question of this step answered (cinatra#7474). */
  awaitsAnswer?: boolean;
};

// Serializable form of the submission map — used as RSC prop and server-action
// return value. Map<number, SubmissionMapEntry> is not reliably preserved across
// the RSC/server-action boundary in Next.js; a plain array of tuples is.
export type SubmissionMapEntries = Array<[number, SubmissionMapEntry]>;

export async function buildSubmissionMapByStepIndex(
  runId: string,
  agentId: string,
  policySteps: ReadonlyArray<{
    stepNumber: number;
    gateCount?: number;
    hitlOwnedBy?: string;
    xRenderer?: string;
    firesRendererGate?: boolean;
    artifactReviewTargetsInput?: string;
  }>,
  hitlSteps: ReadonlyArray<{ index: number; stepNumber: number }>,
  // cinatra#3035: when the walk stops because it cannot prove whose answer is
  // next (see below), it writes the policy step number it stopped at here. The
  // run page's rail reads it: from that step on, a marked step without an
  // answer may have fallen back and been answered, so the rail ties no gate to
  // a marked step by position. A run still in progress stops without a mark.
  walkReport?: { stoppedAtStepNumber?: number },
): Promise<SubmissionMapEntries> {
  // This server action is exposed as a browser-callable RPC by the top-of-file
  // "use server" directive, so it must not return submittedValues for
  // arbitrary runId/agentId pairs to any authenticated session.
  //
  // Mirror the pattern used by every other action in this file:
  //   1. requireAuthSession() — reject unauthenticated calls.
  //   2. readAgentRunById(runId, actor, roles) — internally calls
  //      enforceRunAccess(run, actor, "read", roles), which throws
  //      AuthzError(404 hidden) for non-existent or non-readable runs and
  //      AuthzError(403) for cross-org leaks. Owner + co-owner short-circuits
  //      both fire, so legitimate read access is preserved.
  //
  // We catch AuthzError-shaped throws and degrade to an empty Map so the
  // stepper still renders (it just shows the empty-state for every completed
  // step) — matching the behavior the caller already handles for missing or
  // mid-flight runs.
  const session = await requireAuthSession().catch(() => null);
  const userId = session?.user?.id ?? null;
  if (!userId) return [];
  const reader = await runReaderFromSession(session).catch(() => null);
  if (!reader) return [];
  const run = await readAgentRunById(runId, reader.actor, reader.roles).catch(() => null);
  if (!run) return [];

  const allPrompts = await readAllHitlPromptsForRun(runId, agentId); // capturedAt asc
  // #824: context-selection gate approvals are persisted as prompt rows, but a
  // context step carries NO xRenderer so `gatedSteps` (below) excludes it. If we
  // kept those rows the promptIndex would advance for a step the walk never
  // visits, shifting every subsequent prompt→step mapping by one. Drop context
  // submissions here — mirrors the interrupt-side shape detection in execution.ts
  // (a context submission's userResponse is the {slotId,resolutionMode,selectedRefs}
  // envelope; some paths spread the raw context values instead). Shape-only.
  const isContextSubmission = (v: Record<string, unknown> | null): boolean => {
    if (!v) return false;
    const ur = v["userResponse"];
    if (typeof ur === "string") {
      try {
        const p = JSON.parse(ur) as Record<string, unknown>;
        return (
          typeof p?.["slotId"] === "string" &&
          typeof p?.["resolutionMode"] === "string" &&
          Array.isArray(p?.["selectedRefs"])
        );
      } catch {
        return false;
      }
    }
    const slotMeta = v["slotMeta"] as { slotId?: unknown } | undefined;
    if (typeof slotMeta?.slotId === "string" && Array.isArray(v["selectedRefs"])) return true;
    // The prompt writer stores parsed context JSON directly. Keep that exact
    // canonical envelope out of this policy cursor too, without dropping an
    // ordinary policy answer merely because it happens to have selectedRefs.
    return Object.keys(v).length === 3
      && typeof v["slotId"] === "string" && v["slotId"].trim().length > 0
      && (v["resolutionMode"] === "override" || v["resolutionMode"] === "accumulate")
      && Array.isArray(v["selectedRefs"])
      && v["selectedRefs"].every(ref => ref && typeof ref === "object"
        && ["artifactId", "representationRevisionId", "semanticAssertionId"].every(key =>
          typeof (ref as Record<string, unknown>)[key] === "string"
          && ((ref as Record<string, unknown>)[key] as string).trim().length > 0));
  };
  // cinatra#6050: a Try again answers no step (the same step is asked again), so
  // its record takes no place in the walk either.
  const prompts = allPrompts.filter((p) => !isContextSubmission(p.submittedValues) && !isChoiceRetryRecord(p.submittedValues));

  // Gate values also contain private run inputs. Only the gate's own schema,
  // stored when the run paused, names texts for display: the schema stored with
  // an answer came with that answer and names nothing. Keep the texts separate
  // from the answer.
  const factNames = (schema: SubmissionMapEntry["schemaSnapshot"]) => {
    const properties = schema?.properties;
    if (!properties || typeof properties !== "object" || Array.isArray(properties)) return [];
    return Object.entries(properties)
      .filter(([, field]) => field?.readOnly === true)
      .map(([name]) => name);
  };
  // A failed read shows the answers without the questions' texts.
  const gates = prompts.length
    ? await readReplayGates(runId, prompts.map((p) => `wayflow-${p.stepKey}`)).catch(() => null)
    : null;

  // Align this filter with the canonical hitlSteps predicate in
  // instance-screens.tsx via the shared stepFiresRendererGate helper. Write
  // paths only fire on user-visible HITL gates (steps with an xRenderer that
  // are NOT #839 metadata-only phantom gateSteps), so widening here would
  // advance the promptIndex for steps that hitlSteps does NOT include,
  // silently shifting every subsequent mapping by one slot. Keeping all three
  // renderer-gate walks identical guarantees the gateCount cursor and the
  // stepper-index lookup stay in lockstep.
  const gatedSteps = policySteps.filter(stepFiresRendererGate);

  // cinatra#3035: A MARKED REVIEW STEP IS DECIDED THROUGH ITS GATE, OR FALLS
  // BACK TO THE ORDINARY HUMAN GATE. A step whose policy names
  // `artifactReviewTargetsInput` opens a review gate `wayflow-<task id>` (with
  // `#2`, `#3`, ... for every further artifact of the same pause) and stores no
  // answer through that gate's own road; only when the review core declines
  // does it pause as an ordinary gate and store its answer here. The answer's
  // keys cannot tell the two apart (the stored envelope adds
  // `approved`/`approvedAt`, an attachment answer stores `{text, attachments}`,
  // a bare approval stores nothing), so the walk reads two things:
  //   * IDENTITY first. An answer row's `stepKey` is the task id of the pause it
  //     answered, the same id the pause's gate group carries after `wayflow-`.
  //     An answer stored for a gate pause (the run resume road accepts one while
  //     the gate is open) belongs to that pause: the gate group and the answer
  //     are consumed together, and the gate stays the step's entry.
  //   * TIME otherwise, and only where it proves the order. The readers return
  //     millisecond times of microsecond columns (the parse can lose one more
  //     millisecond), so two times are ordered only when they lie at least
  //     REVIEW_ORDER_MARGIN_MS apart; the rail reads gate times the same way
  //     (run-step-rail.ts).
  // Where the order is not proven (equal or near times, an unreadable gate list
  // or time, an answer tied to another gate group) the walk STOPS: the pauses
  // from there on show no answer rather than another pause's answer. Every pass
  // of the inner loop consumes a gate group or an answer, or stops, so the walk
  // ends however large `gateCount` is.
  const REVIEW_ORDER_MARGIN_MS = 2;
  const isMarked = (step: (typeof gatedSteps)[number]): boolean =>
    typeof step.artifactReviewTargetsInput === "string" &&
    step.artifactReviewTargetsInput.length > 0;
  const taskIdOf = (id: string): string => {
    const cut = id.indexOf("#");
    return cut === -1 ? id : id.slice(0, cut);
  };
  // null: the gate list could not be read, so no marked pause can be told apart.
  let gateGroups: Array<{ taskId: string; time: number }> | null = [];
  if (gatedSteps.some(isMarked)) {
    try {
      const earliestByTask = new Map<string, number>();
      for (const gate of await readReviewGateTimesForRun(runId)) {
        if (!gate.reviewTaskId.startsWith("wayflow-")) continue;
        const taskId = taskIdOf(gate.reviewTaskId.slice("wayflow-".length));
        const time = new Date(gate.createdAt).getTime();
        if (!Number.isFinite(time)) throw new Error("a review gate time is not a time");
        const seen = earliestByTask.get(taskId);
        if (seen === undefined || time < seen) earliestByTask.set(taskId, time);
      }
      gateGroups = [...earliestByTask]
        .map(([taskId, time]) => ({ taskId, time }))
        .sort((a, b) => a.time - b.time);
    } catch {
      gateGroups = null;
    }
  }
  const groupIndexByTaskId = new Map((gateGroups ?? []).map((group, i) => [group.taskId, i]));
  let gateGroupIndex = 0;

  const entries: SubmissionMapEntries = [];
  let promptIndex = 0;

  for (const step of gatedSteps) {
    const gateCount =
      typeof step.gateCount === "number" && step.gateCount > 0
        ? step.gateCount
        : 1;
    const marked = isMarked(step);
    const stopUnproven = (): SubmissionMapEntries => {
      if (walkReport) walkReport.stoppedAtStepNumber = step.stepNumber;
      return entries;
    };
    for (let g = 0; g < gateCount; g++) {
      if (promptIndex >= prompts.length) {
        // run still in progress — stop walking
        const last = entries.at(-1);
        if (g > 0 && last && last[0] === hitlSteps.find((h) => h.stepNumber === step.stepNumber)?.index) {
          last[1].awaitsAnswer = true;
        }
        return entries;
      }
      const prompt = prompts[promptIndex];
      const linkedGroup = groupIndexByTaskId.get(taskIdOf(prompt.stepKey));
      if (marked && gateGroups === null) return stopUnproven();
      if (marked && gateGroups !== null && gateGroupIndex < gateGroups.length) {
        if (linkedGroup === gateGroupIndex) {
          gateGroupIndex++; // the answer was stored for this gate pause; the gate is its entry
          promptIndex++;
          continue;
        }
        // An answer tied to an EARLIER group than the next one, or to none
        // that is left, is out of order; one tied to a LATER group can only
        // follow the next group, which the time below must still prove.
        if (linkedGroup !== undefined && linkedGroup < gateGroupIndex) return stopUnproven();
        const answeredAt = new Date(prompt.capturedAt).getTime();
        if (!Number.isFinite(answeredAt)) return stopUnproven();
        const gateAt = gateGroups[gateGroupIndex].time;
        if (gateAt + REVIEW_ORDER_MARGIN_MS <= answeredAt) {
          gateGroupIndex++; // decided through this gate group; the answer is a later pause's
          continue;
        }
        if (linkedGroup !== undefined) return stopUnproven(); // a later group's answer is never this pause's
        if (answeredAt + REVIEW_ORDER_MARGIN_MS > gateAt) return stopUnproven(); // order not proven
        // The answer came first: this pause fell back and the answer is its own.
      } else if (linkedGroup !== undefined) {
        return stopUnproven(); // an answer tied to a gate pause is never another step's
      }
      const stepperEntry = hitlSteps.find(
        (h) => h.stepNumber === step.stepNumber,
      );
      // Known: gateCount > 1 — multiple gates at the same stepNumber share the same stepper index;
      // only the last gate's data is kept in the map.
      if (stepperEntry) {
        const gate = gates?.get(`wayflow-${prompt.stepKey}`);
        // The stored answer's own schema is drawn only where no gate is stored.
        const gateSchema = gate?.schema ? restoreGateSchema(gate.schema) : null;
        // The host's note beside the schema is not part of the question.
        delete gateSchema?.[GATE_SIGNED_CHOICE_NODE];
        // A gate that declares no fields holds the step's message, which is not sent from here.
        const schemaSnapshot = (gateSchema?.properties ? gateSchema : null) ?? prompt.schemaSnapshot ?? null;
        const replayFacts = Object.fromEntries(factNames(gateSchema).flatMap(name => {
          const value = gate?.values?.[name];
          return typeof value === "string" ? [[name, value]] : [];
        }));
        entries.push([stepperEntry.index, {
          ...(Object.keys(replayFacts).length ? { replayFacts } : {}),
          submittedValues: prompts[promptIndex].submittedValues,
          schemaSnapshot,
          stepKey: prompts[promptIndex].stepKey,
        }]);
      }
      promptIndex++;
    }
  }
  return entries;
}

export type AnsweredContextRailReading = {
  reviewTaskId: string; label: string;
  answers: readonly {field: string; label: string; value: string}[];
};

/** Separate task-bound context history, never a policy prompt cursor entry. */
export async function readAnsweredContextHistory(runId: string): Promise<AnsweredContextRailReading[]> {
  const session=await requireAuthSession().catch(()=>null);
  if(!session?.user?.id) return [];
  const reader=await runReaderFromSession(session).catch(()=>null);
  if(!reader) return [];
  const run=await readAgentRunById(runId,reader.actor,reader.roles).catch(()=>null);
  if(!run || run.id!==runId || !run.orgId) return [];
  const {readAgentTemplateById}=await import("./store");
  const template=await readAgentTemplateById(run.templateId).catch(()=>null);
  if(!template?.packageName) return [];
  const {readConfirmedContextGates}=await import("./agent-run-hitl-prompts");
  const gates=await readConfirmedContextGates(run.id,run.orgId,template.packageName).catch(()=>[]);
  const result:AnsweredContextRailReading[]=[];
  for(const gate of gates){
    const refs=gate.submittedValues.selectedRefs as unknown[];
    const names:string[]=[];
    if(refs.length){
      try {
        const viewer=await requireActorContext();
        const {readArtifactForSettledReview}=await import("@/lib/artifacts/artifact-service");
        for(const ref of refs){
          const artifactId=(ref as {artifactId?:unknown})?.artifactId;
          if(typeof artifactId!=="string") continue;
          const access=readArtifactForSettledReview({artifactId,orgId:run.orgId,actor:viewer});
          if(access.kind==="ok" && access.artifact.title?.trim()) names.push(access.artifact.title);
        }
      } catch { /* Reference labels remain private when their read is refused. */ }
    }
    const label=gate.label.replace(/([a-z0-9])([A-Z])/g,"$1 $2").replace(/^./,c=>c.toUpperCase());
    result.push({reviewTaskId:gate.reviewTaskId,label,answers:[{field:"selectedRefs",label,
      value:refs.length===0 ? "No context selected" : names.length===refs.length ? names.join(", ")
        : [...names,"Selection unavailable"].join(", ")}]});
  }
  return result;
}

// ---------------------------------------------------------------------------
// Terminal-run OUTPUT evidence (folded in from run-output-actions.ts,
// cinatra#2482 — route-graph ratchet: the locked routes already carry this
// module, so the read lives with the run's other server actions rather than in
// a net-new module)
// ---------------------------------------------------------------------------
//
// The completion card needs to know, at the moment it renders, whether the run
// left anything behind: provenance-linked output objects (`objects.run_id`),
// a transcript (messages / accumulated streamed text), or step results. It is
// read HERE rather than threaded down from the server render because the run
// frequently completes while the user is watching — an SSR snapshot taken while
// the run was still `queued` would make a run that DID produce output report
// "no output".
//
// Authorization: the run is re-read through `readAgentRunById` with the caller's
// actor + role hints (the same door the run screens use), so a caller who
// cannot see the run gets `run not found`. The object read is then scoped to
// that run's `orgId` AND handed the caller's `ActorContext`, so
// `buildOwnershipFilter` applies the canonical ownership vocabulary — this
// surface can never widen what its caller may already read.
// ---------------------------------------------------------------------------

export type ReadRunOutputEvidenceResult =
  | ({ ok: true } & RunOutputEvidence)
  | { ok: false; error: string };

/** How many produced outputs the completion card will link. */
const MAX_LINKED_OUTPUTS = 10;

/**
 * How many run-produced objects to CONSIDER before selecting the linkable ones.
 *
 * Deliberately larger than {@link MAX_LINKED_OUTPUTS}: the provenance read is
 * ordered `created_at DESC` and knows nothing about artifact types or read
 * authority, so limiting it to 10 would let ten newer non-artifact (or
 * read-denied) rows hide an older artifact — the card would then report "this
 * run produced no output" about a run that did, which is precisely the false
 * claim this whole fix exists to prevent. Scan a wide window, classify, THEN
 * take the first {@link MAX_LINKED_OUTPUTS} that survive.
 *
 * Bounded rather than unbounded: `listObjectsByFilter` caps at 1000, one run's
 * own output set is small, and each survivor costs one `readArtifactForDetail`.
 */
const MAX_OUTPUT_SCAN = 100;

/**
 * THE ARTIFACT IDS THE RUN'S OWN RECORD CARRIES — the WRITTEN half of the
 * materialization ledger, ids alone (cinatra#3449).
 *
 * WHY THE IDS, AND NOT THE RECORD STEP'S OWN READER. The run page's last rail
 * entry lists this same ledger through `@/lib/artifacts/run-made-artifacts`,
 * and calling that reader from here is the obvious shape. It cannot be had:
 * this module is reachable from four ratchet-locked routes (/api/a2a,
 * /api/llm-bridge, /api/mcp, /chat), and that one edge put the record module
 * into all four first-party graphs — `scripts/audit/route-graph-ratchet.mjs`
 * measured +1 module on each, and a locked ceiling may only ever shrink. So the
 * edge is narrowed to the one fact the card needs: WHICH ARTIFACTS THE RUN
 * WROTE. Everything the record step draws around that fact — the title, the
 * type that owns it, the revision the run filed, and the rows the run merely
 * READ (marked used there) — stays that step's own read. The card links what
 * the run PRODUCED, so the used half is not read here at all, and each id is
 * resolved through the artifact gate below exactly as a provenance row is.
 *
 * Ordered and de-duplicated the way the record step orders its written half —
 * by when the run first wrote each artifact — and bounded by the caller's scan
 * window, so this read can never be larger than the one it joins.
 */
async function readRecordedRunOutputArtifactIds(input: {
  orgId: string;
  runId: string;
  limit: number;
}): Promise<string[]> {
  const { getPooledDb } = await import("@/lib/db/pooled");
  const { getPostgresConnectionString, postgresSchema } = await import(
    "@/lib/postgres-config"
  );
  const { ensurePostgresSchema } = await import("@/lib/postgres-schema-init");
  ensurePostgresSchema();
  const s = postgresSchema.replaceAll('"', '""');
  // The record step's own pool, by name, rather than a second pool onto the
  // same ledger.
  const pool = getPooledDb({
    name: "run-made-artifacts",
    connectionString: () => getPostgresConnectionString(),
  });
  const written = await pool.query(
    `SELECT m.artifact_id, MIN(m.created_at) AS first_written_at
       FROM "${s}"."artifact_materializations" m
      WHERE m.org_id = $1 AND m.run_id = $2 AND m.phase = 'finalized'
        AND m.artifact_id IS NOT NULL
      GROUP BY m.artifact_id
      ORDER BY first_written_at ASC
      LIMIT $3`,
    [input.orgId, input.runId, input.limit],
  );
  return (written.rows as Array<{ artifact_id: string }>)
    .map((row) => row.artifact_id)
    .filter((id): id is string => typeof id === "string" && id.length > 0);
}

export async function readRunOutputEvidence(args: {
  runId: string;
}): Promise<ReadRunOutputEvidenceResult> {
  const session = await requireAuthSession().catch(() => null);
  const userId = session?.user?.id ?? null;
  if (!userId) return { ok: false, error: "unauthorized" };

  const { actor, roles } = await runReaderFromSession(session);

  let run: Awaited<ReturnType<typeof readAgentRunById>>;
  try {
    run = await readAgentRunById(args.runId, actor, roles);
  } catch (err) {
    if (err instanceof AuthzError) return { ok: false, error: "run not found" };
    throw err;
  }
  if (!run) return { ok: false, error: "run not found" };

  const hasStepResults = Array.isArray(run.stepResults) && run.stepResults.length > 0;
  const hasStreamedText = (run.streamedText ?? "") !== "";
  const messages = hasStreamedText ? [] : await readAgentRunMessages(run.id);
  const hasTranscript = hasTranscriptEvidence({
    streamedText: run.streamedText,
    messageCount: messages.length,
  });

  // Provenance-linked outputs. Dynamic imports keep the host objects/artifact
  // module graphs off this module's synchronous load (same precedent as
  // `lifecycle-review-orchestration-store.ts`). Fail SOFT: a read error must
  // not turn a completed run's card into an error — the transcript/step-result
  // evidence above still names the outcome correctly.
  //
  // TWO stages, and the second is load-bearing. The indexed `objects.run_id`
  // read finds everything the run wrote, but the card links each row to
  // `/artifacts/<id>`, and that route serves ARTIFACT-typed objects only: it
  // 404s a non-artifact object and shows the not-authorized panel for a
  // list-visible-but-read-denied one. Linking straight off the provenance read
  // would therefore trade one dead end for another. So every candidate is put
  // through `readArtifactForDetail` — the route's OWN resolution, registry
  // predicate and `object.read` gate included — and only a `kind: "ok"` row is
  // ever linked. (Verified live: a `blog_post` object produced by a run linked
  // to a 404 before this gate.)
  let outputs: RunProducedOutput[] = [];
  let outputsUnavailable = false;
  let unlinkableOutputs = false;
  try {
    const viewer = await requireActorContext();
    const { listObjectsByFilter } = await import("@/lib/objects-store");
    const { readArtifactForDetail } = await import("@/lib/artifacts/artifact-service");
    const produced = listObjectsByFilter(
      { orgId: run.orgId, runId: run.id, limit: MAX_OUTPUT_SCAN },
      viewer,
    );
    for (const row of produced) {
      if (outputs.length >= MAX_LINKED_OUTPUTS) break;
      const access = readArtifactForDetail({
        artifactId: row.id,
        orgId: run.orgId,
        actor: viewer,
      });
      if (access.kind !== "ok") continue;
      outputs.push({
        id: row.id,
        type: access.artifact.artifactType || row.type,
        title:
          access.artifact.title?.trim() ||
          deriveProducedOutputTitle({ data: row.data, type: row.type, id: row.id }),
      });
    }
    // AND THE RUN'S OWN RECORD (cinatra#3449). The read above finds what
    // carries an `objects.run_id`. The run page's LAST rail entry lists what
    // the run wrote from a different journal — the finalized
    // `artifact_materializations` rows, the one ledger every write path claims
    // through — so a run whose writes are recorded there and carry no
    // provenance column came back from this read empty. The card then told the
    // reader its output "was recorded during the run, but it is not part of
    // this run's transcript" while the run's own record step listed that output
    // one rail entry away. The card asks the run's record too, and the two
    // readings of one finished run stop disagreeing.
    //
    // Bounds and authority are the ones this read already keeps, deliberately:
    // ONE `MAX_OUTPUT_SCAN` window shared with the provenance read, the same
    // `MAX_LINKED_OUTPUTS` display cap, an artifact reachable on both roads
    // de-duplicated to one row, and —
    // load-bearing — the SAME `readArtifactForDetail` gate with the SAME
    // viewer. The ledger read is scoped to the run's org and id with no actor
    // filter of its own, so gating each row here is what keeps this surface
    // from widening what its caller may already read.
    //
    // CONVERGENCE-ROUND FINDINGS, both about the bounds this second road must
    // not break.
    //
    // ONE SCAN WINDOW ACROSS BOTH ROADS. `MAX_OUTPUT_SCAN` is the number of
    // candidates this read will CONSIDER, not a per-road allowance: handing the
    // ledger its own 100 on top of the provenance read's 100 would put 200
    // artifact-gate reads behind one card render. The ledger takes what the
    // provenance scan left of the one window, and takes nothing when that
    // window is spent or the display cap is already full.
    //
    // AND ITS FAILURE NEVER DESTROYS WHAT THE FIRST ROAD ALREADY LINKED. The
    // block's shared `catch` resets `outputs` to none and reports the read as
    // unavailable — right for the provenance read, which is this card's only
    // source of rows, but wrong for a second road: a run with ten readable
    // provenance outputs would have lost all ten to a ledger hiccup and been
    // told again that its output "is not part of this run's transcript". So the
    // record read carries its own `catch`: the rows already gated and linked
    // stand, and the failure is reported as `outputsUnavailable` — "could not
    // look for more", never "there is nothing".
    let recordedIds: string[] = [];
    const recordScanWindow = Math.max(0, MAX_OUTPUT_SCAN - produced.length);
    if (outputs.length < MAX_LINKED_OUTPUTS && recordScanWindow > 0) {
      try {
        recordedIds = await readRecordedRunOutputArtifactIds({
          orgId: run.orgId,
          runId: run.id,
          limit: recordScanWindow,
        });
      } catch (err) {
        console.warn(
          "[readRunOutputEvidence] run-record read failed for run",
          args.runId,
          "— keeping the rows the provenance read linked and reporting the rest as UNAVAILABLE:",
          err instanceof Error ? err.message : String(err),
        );
        outputsUnavailable = true;
      }
      for (const artifactId of recordedIds) {
        if (outputs.length >= MAX_LINKED_OUTPUTS) break;
        if (outputs.some((seen) => seen.id === artifactId)) continue;
        const access = readArtifactForDetail({
          artifactId,
          orgId: run.orgId,
          actor: viewer,
        });
        if (access.kind !== "ok") continue;
        const type = access.artifact.artifactType || "";
        outputs.push({
          id: artifactId,
          type,
          title:
            access.artifact.title?.trim() ||
            deriveProducedOutputTitle({ data: null, type, id: artifactId }),
        });
      }
    }

    // CONFIRMATION-ROUND FINDING. The artifact gate above is deliberately
    // strict, so a run whose every provenance row is non-artifact-typed or
    // read-denied (and whose scan window filled with such rows) came out of
    // this block with `outputs: []` and no flag — indistinguishable from a run
    // that wrote nothing at all. The card then told the user "nothing was
    // returned and nothing was saved" about a run that demonstrably SAVED rows.
    // That is the same false claim the artifact gate itself was added to
    // prevent, arriving from the other side. Rows existed but none survived ⇒
    // say so; the resolver takes the conservative branch.
    // …counted over BOTH roads (cinatra#3449): a recorded row the gate refused
    // is a row that existed and could not be linked, exactly as a provenance
    // row is.
    unlinkableOutputs = produced.length + recordedIds.length > 0 && outputs.length === 0;
  } catch (err) {
    console.warn(
      "[readRunOutputEvidence] produced-output read failed for run",
      args.runId,
      "— reporting the outputs as UNAVAILABLE, not as absent:",
      err instanceof Error ? err.message : String(err),
    );
    outputs = [];
    // Codex round-2 finding: swallowing this and returning an empty list told
    // the card "this run produced no output" whenever the objects/artifact read
    // was merely broken. Say "could not look" instead — the resolver then takes
    // the conservative branch.
    outputsUnavailable = true;
  }

  return {
    ok: true,
    outputs,
    hasTranscript,
    hasStepResults,
    outputsUnavailable,
    unlinkableOutputs,
  };
}

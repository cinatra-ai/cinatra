import { randomUUID } from "node:crypto";
import { Agent as UndiciAgent, fetch as undiciFetch } from "undici";
import semver from "semver";
import {
  readAgentRunById,
  selectWayflowRunStepToolPolicy,
  bindRunStepToolPolicy,
  CINATRA_EXPECTED_SOURCE_MESSAGE_KEY,
  readAgentTemplateById,
  readRunPauseSteps,
  readAgentTemplates,
  readAgentTemplateVersionBySemver,
  readAgentTemplateVersionById,
  transitionRunStatus,
  RunTransitionError,
  findSavedConnectionForAgentUrl,
  updateAgentRunA2ATaskId,
  updateAgentRunA2AContextId,
  updateAgentRunStreamedText,
  updateAgentRunInputParams,
  setAgentRunTokenHash,
  writeDurableHitlGateArtifact,
  readDraftsToFile,
} from "./store";
// cinatra#3002 — the run's transcript receipt (the writer this path skipped).
import { recordRunFinalResponseMessage } from "./run-final-response-receipt";
import {
  onAgentHitl,
  onRunStoppedAtReviewGate,
  stateRunScheduleMoment,
} from "./lifecycle-coordinator";
import type { AgentTemplateRecord, AgentRunRecord, AgentRunStatus } from "./store";
import type { ResumeGateIdentity } from "./run-transition";
import { taskStateEndsExecutionLeg } from "./run-status";
import {
  resolveWayflowUrl,
  describeWayflowDispatchError,
  WAYFLOW_A2A_TIMEOUT_MS,
  WAYFLOW_UNDICI_TIMEOUT_MS,
} from "./wayflow-url";
import { runSkillAutosaveOnRunCompletion } from "./skill-autosave";
import { isTriggerReleased } from "./trigger-gate";
// cinatra#2523, cinatra#6940: the setup-success hand-off asks, under the trigger
// claim, whether the user has already answered "When should this run?".
import type { TriggerRecord } from "./trigger-store";
import { withTriggerClaim, TriggerClaimUnavailableError } from "./trigger-claim";
// cinatra#2484: the declared-type guard rides the resolver module — same
// import, no extra first-party module in the locked routes' reachable graph.
import {
  resolveTemplateInputSchema,
  assertValuesMatchDeclaredObjectTypes,
  assertUnsatisfiableHiddenInputs,
} from "./input-schema-resolver";
import { getAssignedSkillIdsForAgent } from "@/lib/agents-store";
import { snapshotSkillsAtRunStart } from "@/lib/agent-run-skills-used";
// cinatra#1939 wave 2 (§2b): the worker + WayFlow state handler drive a run's
// FULL lifecycle with NO session, so they mint the SYSTEM `agent-run-dispatch`
// authority (run.execute + run.complete) once per job entry, scoped to the run's
// org, and thread it into every transitionRunStatus.
import { mintAgentRunExecutionAuthority } from "@/lib/org-write/agent-run-authority-mint";
import { OrgWriteRefusedError, type OrgWriteAuthority } from "@cinatra-ai/org-write-kernel";
// cinatra#1940 P3 (Decision 1, worker-start row): the archived-org pre-check
// at job entry, before any dispatch work.
import { readOrgArchivedAtForDispatch } from "@/lib/org-write/dispatch-freeze";
import { readRunSelectedSkillRevisions } from "@/lib/run-selected-skill-revisions";
import { resolveRunSkillDelivery } from "@cinatra-ai/skills/recommendation";
import {
  autoApplyHeadlessRecommendation,
  parseLifecycleConfig,
} from "./recommendation-interception";
// cinatra#4424: the run start binds a repair run's findings input to the
// template it executes (already in this module's graph through
// ./recommendation-interception).
import {
  parseLifecycleConfigText,
  reconcileRepairFindingsInput,
} from "@/lib/lifecycle/lifecycle-policy";
import {
  GROUPED_SETUP_FORM_RENDERER_ID,
  SCHEMA_FIELD_FALLBACK_RENDERER_ID,
  ARTIFACT_REVIEW_REDIRECT_RENDERER_ID,
} from "./agent-builder-ids";
/** Stable code carried by AgentTemplateScopeError (cinatra#2485 C) — branch on
 *  the CODE, not `instanceof`, so a refusal is recognized across bundle /
 *  module-mock boundaries (the site-level pattern `agent-executor.ts` uses
 *  for OBO_CEILING_DISJOINT_CODE). */
const AGENT_TEMPLATE_SCOPE_DENIED_CODE = "AGENT_TEMPLATE_SCOPE_DENIED";
const isScopeDenial = (err: unknown): err is { reason: string } =>
  (err as { code?: string } | null)?.code === AGENT_TEMPLATE_SCOPE_DENIED_CODE;

// ---------------------------------------------------------------------------
// Artifact-review gate SEAM (cinatra#1796) — a boot-injected slot, NOT a static
// import of `./artifact-review-gate-store`. The store module pulls the review
// pure-cores (artifact-review-target etc.) + db/schema; importing it here (even
// type-only) would make it reachable from every locked route that reaches this
// run executor (/api/a2a, /api/mcp, /api/llm-bridge, /chat, /sign-in) and grow
// their dev-perf reachable graph (the route-graph ratchet forbids growth). So
// execution.ts reads the seam off `globalThis` (no import edge); a boot phase
// binds it to the store's `emitArtifactReviewGate` / `readReviewGate` (the store
// then rides ONLY the boot graph, never a route). The seam's `emit` returns a
// RESULT (never throws the store's typed error) so this file needs no store type
// either. An unbound slot (boot hasn't run in this bundle — near-impossible)
// now fails through the existing execution error road before any mint or new
// decision-path interrupt (cinatra#3944, App163); see the branch below.
type ReviewAnswerOrder = ReadonlyArray<{ artifactId: string; representationRevisionId: string; waived: boolean }>;
type ArtifactReviewGateSeam = {
  // cinatra#2929: the one review core, reached the same way the gate store is —
  // through the boot-bound slot, so this file gains no import edge for it.
  decideDeclaredReview(input: {
    orgId: string;
    templateId: string | null;
    packageVersion: string | null;
    /** cinatra#6436: the run, on a road that can pass a waived step; else null. */
    waivableRunId: string | null;
    targets: unknown;
  }): Promise<
    | {
        review: true;
        /** The set to PIN — validated, deduped, and policy-filtered. */
        targets: ReadonlyArray<{ artifactId: string; representationRevisionId: string }>;
        reason: string;
        /** cinatra#6846: what the step's answer states, in its order, when a person's setting waives some of its reviews. */
        answerOrder?: ReviewAnswerOrder;
      }
    | { review: false; why: string; /** cinatra#6532, cinatra#6436: a person's setting takes it away for every target. */ waived?: boolean }
  >;
  emit(input: {
    runId: string;
    orgId: string;
    reviewTaskId: string;
    targets: unknown;
    /** cinatra#4762: the reset generation of the attempt this handler serves (see the gate store). */
    runGeneration: number | null;
  }): Promise<
    | { ok: true }
    | { ok: false; code: "invalid-targets" | "pin-conflict"; message: string }
  >;
  emitFamily?(
    input: Parameters<ArtifactReviewGateSeam["emit"]>[0] & { answerOrder?: ReviewAnswerOrder },
  ): ReturnType<ArtifactReviewGateSeam["emit"]>;
  readGate(
    runId: string,
    reviewTaskId: string,
  ): Promise<{ orgId: string; status: string; targets?: unknown } | null>;
  /** cinatra#3035: every gate this run owns, so a per-artifact review can be
   *  routed to the first artifact still waiting to be read. Older bundles may
   *  lack this method; calling that unavailable inventory fails before minting
   *  through the existing execution error road, rather than assuming absence. */
  listGates?(runId: string): Promise<Array<{ reviewTaskId: string; status: string }>>;
};
function resolveArtifactReviewGateSeam(): ArtifactReviewGateSeam | null {
  return (
    (globalThis as { __cinatraArtifactReviewGateSeam?: ArtifactReviewGateSeam })
      .__cinatraArtifactReviewGateSeam ?? null
  );
}
// The run-worker entry reads `run.projectId`
// from the DB row and wraps the execution body in a fresh
// mcpRequestContextStorage frame whose `projectContext.projectId` is the
// inheritance source for every artifact/object write inside this run. The
// frame is preserved through async dispatch (BullMQ→fetch→A2A) by
// AsyncLocalStorage. The merge with any pre-existing context preserves
// fields set by upstream callers (e.g. delegatedActor on the MCP path,
// a2aActorContext on A2A); only `projectContext` is rewritten.
import {
  mcpRequestContextStorage,
  type McpRequestContext,
} from "@cinatra-ai/mcp-server";

// ---------------------------------------------------------------------------
// FAIL-CLOSED pinned-run snapshot resolution (cinatra#1040 S7).
//
// Deliberately INLINED in the worker module rather than a dedicated file: a new
// module would add first-party graph pressure to every hot route that reaches
// this worker (the route-graph ratchet counts it on /api/a2a, /api/llm-bridge,
// /api/mcp, /chat), and store.ts (the other already-in-graph home) is at its
// file-size ceiling. execution.ts is already in every one of those route graphs
// and is not file-size-tracked, so this adds NO graph or file-size pressure. The
// function is PURE + dependency-injected (readers are passed in) so it is still
// unit-testable without a DB.
//
// Closes the request-time refuse-with-evidence contract END-TO-END. S5 made the
// A2A REQUEST-TIME pinning seam (`resolveVersionBeforeRun`) refuse an explicit
// `requestedVersion` with no immutable `agent_template_versions` snapshot. But
// this EXECUTION worker still best-effort fell back to the LIVE template if a
// REQUESTED-and-present snapshot was PURGED between enqueue and execution,
// because the run row recorded only the resolved semver (`packageVersion`), not
// whether the pin was REQUIRED. A pinned run could therefore silently serve an
// UNPINNED (live) version.
//
// THE REQUIRED-PIN MARKER (formal encoding, migration-free). A run is a REQUIRED
// pin iff it carries BOTH `versionId` (the EXACT agent_template_versions snapshot
// id) AND `packageVersion` (the resolved semver). `resolveVersionBeforeRun` sets
// BOTH only for an explicit `requestedVersion` (a default resolution returns the
// semver but NO snapshot id). EVERY OTHER run producer sets AT MOST ONE —
// createAgentRunPendingInput, runFromRegistry, and the workflow / project
// dispatch paths all set `versionId`-ONLY (an inert
// latest-snapshot pin the worker has never honored); a default A2A resolution
// sets `packageVersion`-ONLY. The A2A InProcessAgentExecutor is the SOLE
// createAgentRun caller that sets `packageVersion`, and (S7) it now also threads
// the resolved snapshot id into `versionId`. So the pair is UNAMBIGUOUS: it
// identifies exactly the A2A request-time required pin — leaving every
// `versionId`-only pin on its existing best-effort behavior (no regression).
// ---------------------------------------------------------------------------

/** The subset of `agent_template_versions` resolvePinnedRunSnapshot reads. */
export type PinnedVersionRow = {
  templateId: string;
  semver: string;
  snapshot: unknown;
};

/** The execution fields a resolved snapshot overlays onto the live template. */
export type PinnedRunSnapshotFields = {
  compiledPlan?: unknown;
  taskSpec?: string | null;
  /**
   * The L1 declared execution environment captured in THIS snapshot (exec-plane
   * S3, cinatra#1708; epic #1705). `null` means the pinned version was saved
   * without one — which, for a resolved pin, means the run declares NO
   * environment; it is NEVER a fallback to the live template row (that would
   * swap the recipe under the pin, the exact thing the version-snapshot
   * doctrine forbids). Consumed by the `/api/llm-bridge` run seam via
   * `resolveRunEnvironmentSources`; the worker's own overlay ignores it (the
   * environment is bound at the seam, not on the template object).
   */
  executionEnvironment?: unknown;
};

export type ResolvePinnedRunSnapshotDeps = {
  readAgentTemplateVersionById: (id: string) => Promise<PinnedVersionRow | null>;
  readAgentTemplateVersionBySemver: (
    templateId: string,
    semver: string,
  ) => Promise<PinnedVersionRow | null>;
};

/**
 * Thrown when a run carrying a REQUIRED version pin cannot be served that exact
 * immutable snapshot. Carries the full evidence set so the worker can fail the
 * run with an actionable refusal instead of silently serving the live template.
 */
export class PinnedRunSnapshotUnreachableError extends Error {
  readonly code = "PINNED_RUN_SNAPSHOT_UNREACHABLE";
  readonly templateId: string;
  readonly packageVersion: string;
  readonly versionId: string;
  readonly reason: string;
  constructor(input: {
    templateId: string;
    packageVersion: string;
    versionId: string;
    reason: string;
  }) {
    super(
      `pinned run refused — the REQUIRED version pin ${input.templateId}@${input.packageVersion} ` +
        `(snapshot ${input.versionId}) could not be served: ${input.reason}. Refusing rather than ` +
        `silently serving the live template (cinatra#1040 S7 fail-closed). Re-publish that ` +
        `agent_template_versions snapshot, or dispatch without an explicit version pin.`,
    );
    this.name = "PinnedRunSnapshotUnreachableError";
    this.templateId = input.templateId;
    this.packageVersion = input.packageVersion;
    this.versionId = input.versionId;
    this.reason = input.reason;
  }
}

/**
 * Resolve the immutable snapshot a queued run must be executed against.
 *
 *   - REQUIRED pin (`versionId` AND `packageVersion` both set): load the exact
 *     snapshot by id, VERIFY it binds to the run's template + version, VERIFY it
 *     is structurally usable, and return its execution fields for a FULL overlay.
 *     Any failure throws `PinnedRunSnapshotUnreachableError` — never the default.
 *   - Non-required with a `packageVersion` (default A2A resolution / legacy):
 *     best-effort load by semver; a missing/unstructured row returns `null` so
 *     the caller keeps the EXISTING live-template behavior.
 *   - `versionId`-only (inert pending-input / registry pin) or neither: `null`.
 */
export async function resolvePinnedRunSnapshot(
  run: { templateId: string; packageVersion: string | null; versionId: string | null },
  deps: ResolvePinnedRunSnapshotDeps,
): Promise<PinnedRunSnapshotFields | null> {
  const isRequiredPin = run.versionId != null && run.packageVersion != null;

  if (isRequiredPin) {
    const versionId = run.versionId as string;
    const packageVersion = run.packageVersion as string;
    const fail = (reason: string): never => {
      throw new PinnedRunSnapshotUnreachableError({
        templateId: run.templateId,
        packageVersion,
        versionId,
        reason,
      });
    };

    // (1) LOAD by the exact snapshot id. deserialization (JSON.parse of the
    //     stored snapshot) happens inside the reader and can THROW on a corrupt
    //     row — catch it and fail closed rather than let it bubble as a raw 500.
    let row: PinnedVersionRow | null;
    try {
      row = await deps.readAgentTemplateVersionById(versionId);
    } catch (err) {
      return fail(
        `snapshot load/deserialize failed (${err instanceof Error ? err.message : String(err)})`,
      );
    }
    // (2) PRESENCE — a purged snapshot is unreachable.
    if (!row) {
      return fail("no agent_template_versions row for the pinned snapshot id (purged mid-flight)");
    }
    // (3) BINDING — the loaded snapshot MUST be the one the run claims. A
    //     mismatched `versionId` (wrong template or wrong version) would serve a
    //     DIFFERENT plan while claiming the requested version — a silent swap.
    if (row.templateId !== run.templateId || row.semver !== packageVersion) {
      return fail(
        `pinned snapshot binds to ${row.templateId}@${row.semver}, not the requested ` +
          `${run.templateId}@${packageVersion}`,
      );
    }
    // (4) STRUCTURE — a well-formed snapshot is a plain object (not a scalar /
    //     array / null). buildSnapshotFromTemplate always emits compiledPlan +
    //     taskSpec for every kind.
    const snap = row.snapshot;
    if (typeof snap !== "object" || snap === null || Array.isArray(snap)) {
      return fail("pinned snapshot payload is structurally unusable (not a structured object)");
    }
    const s = snap as {
      compiledPlan?: unknown;
      taskSpec?: string | null;
      executionEnvironment?: unknown;
    };
    // (5) EXECUTION-FIELD COMPLETENESS — a required pin FULLY replaces the
    //     execution plan, so an ABSENT or `undefined` compiledPlan cannot pin
    //     the run: the worker overlays a field only when it is `!== undefined`,
    //     so a snapshot with no compiledPlan would leave the LIVE plan in place —
    //     a fail-open. Refuse it. (A well-formed snapshot always carries a
    //     defined compiledPlan — possibly `[]` — so this is not over-strict.)
    if (s.compiledPlan === undefined) {
      return fail("pinned snapshot is missing compiledPlan (cannot replace the live execution plan)");
    }
    // Both execution fields are now DEFINED (compiledPlan verified above;
    // taskSpec normalized to null), so the worker's `!== undefined` overlay is a
    // FULL replacement for a required pin — never a partial overlay onto live.
    return {
      compiledPlan: s.compiledPlan,
      taskSpec: s.taskSpec ?? null,
      executionEnvironment: s.executionEnvironment ?? null,
    };
  }

  // NON-REQUIRED with a resolved semver — best-effort load, live-template
  // fallback preserved exactly as the pre-S7 worker behaved.
  if (run.packageVersion != null) {
    const row = await deps.readAgentTemplateVersionBySemver(run.templateId, run.packageVersion);
    if (!row) return null; // live-template fallback (unchanged)
    const snap = row.snapshot;
    if (typeof snap !== "object" || snap === null) return null;
    const s = snap as {
      compiledPlan?: unknown;
      taskSpec?: string | null;
      executionEnvironment?: unknown;
    };
    // A RESOLVED best-effort snapshot is authoritative for this run exactly as
    // it is for compiledPlan/taskSpec above — the environment does not fall back
    // to the live row once the snapshot was found (only a MISSING row falls
    // back, which is the `return null` a line up).
    return {
      compiledPlan: s.compiledPlan,
      taskSpec: s.taskSpec,
      executionEnvironment: s.executionEnvironment ?? null,
    };
  }

  // `versionId`-only (inert pin) or neither → live template.
  return null;
}

/**
 * cinatra#3089: the steps a pause is classified by. A dispatch binds, with the source the loader mounted and selected,
 * the steps compiled from that source (compileMountedPauseSteps): what classifies a pause is the flow that runs, in an
 * install's gap between its files and its row and after a failed reload too. A binding without them (written before
 * they were bound: the rolling-upgrade rule) is classified as before, by the live template row (null when it cannot be
 * read). Bound steps that cannot be read throw: the caller retries, then stops; it never reads the row for them.
 */
export async function readPausePolicyTemplate(
  run: { id: string; orgId: string; templateId: string },
): Promise<Pick<AgentTemplateRecord, "approvalPolicy"> | null> {
  const bound = await readRunPauseSteps(run.id, run.orgId);
  if (bound) return { approvalPolicy: bound.approvalPolicy as AgentTemplateRecord["approvalPolicy"] };
  return readAgentTemplateById(run.templateId).catch(() => null);
}

/** The one road of this module to the park seam (cinatra#5988). Each caller says
 *  whether the run read its pause as a context ask; a pause that is none is an
 *  ordinary question, whatever renderer the agent's step or field names. */
function parkAtHumanGate({ asksForContext, ...options }: ParkRunOnHumanGateOptions & { readonly asksForContext: boolean }) {
  return parkRunOnHumanGate({
    ...options,
    buildArtifact: async () => {
      const artifact = await options.buildArtifact();
      return asksForContext ? artifact : asOrdinaryQuestion(artifact);
    },
  });
}

/** cinatra#3089: the installer's own compile applied to the source the loader mounted (its bytes, digest-checked by
 *  selectWayflowRunStepToolPolicy). The path names no directory (nothing exists under /dev/null), so no sibling
 *  manifest is read from the install directory, which a reinstall may already have rewritten; the steps are compiled
 *  before any sibling read. Undefined when the loader sent no source (an older loader) or the source does not compile
 *  with this host's compiler (the loader still runs it): the binding carries no steps, and the run's pauses read the
 *  stored approval policy row as before steps were bound. A compile failure is logged once, by its code only.
 *
 *  cinatra#5630: with the manifest the loader mounted beside the source, the same compile also checks the source's
 *  artifact bindings against that manifest's `produces` and returns the full declaration, serialized as the install
 *  writes it. It is kept only when the manifest names the run's own package. A compile that refuses the pair (a binding
 *  the manifest does not declare) is not used: the source is compiled alone, as before, and no declaration is bound. */
export async function compileMountedPauseSteps(
  source: string | undefined,
  packageName: string | null | undefined,
  manifest?: string,
): Promise<{ approvalPolicy: unknown; hasArtifactBindings: boolean; artifactBindings?: string } | undefined> {
  // An older loader sends no mounted source: no steps are bound at all, so the run reads as one bound before them.
  if (source === undefined) return undefined;
  const { compileOasAgentJson } = await import("./oas-compiler");
  const compile = (packageManifest?: string) => compileOasAgentJson({ packageName, oasSource: Buffer.from(source, "utf8"),
    oasSourcePath: "/dev/null/cinatra/oas.json", ...(packageManifest === undefined ? {} : { packageManifest }) });
  if (manifest !== undefined) {
    const withManifest = await compile(manifest);
    const declaration = withManifest.ok && withManifest.value.packageName === packageName
      ? withManifest.value.artifactBindings : null;
    if (withManifest.ok && declaration) {
      return { approvalPolicy: withManifest.value.approvalPolicy, hasArtifactBindings: withManifest.value.hasArtifactBindings,
        artifactBindings: serializeArtifactBindingDeclaration(declaration) };
    }
  }
  const compiled = await compile();
  // cinatra#5629: the same compile says whether the mounted source binds an output to an artifact. It is bound with the
  // steps, so the run's end reads it from the run's own record (an unpinned run cannot use the template's flag).
  if (compiled.ok) return { approvalPolicy: compiled.value.approvalPolicy, hasArtifactBindings: compiled.value.hasArtifactBindings };
  // The error text may quote the source, so only its leading code is logged.
  const code = /^([A-Z][A-Z0-9_]+):/.exec(compiled.error)?.[1] ?? "UNCODED";
  console.warn(`[pause-steps] the mounted source does not compile with this host's compiler (${code}): no pause steps are bound; its pauses read the stored approval policy`);
  return undefined;
}

// ---------------------------------------------------------------------------
// Side-effects gate at the WayFlow dispatch boundary.
//
// Sentinel error thrown when a run with a non-empty `template.gatedSteps[]`
// reaches the WayFlow A2A dispatch boundary while the trigger gate is still
// closed. The dispatcher in `src/lib/background-jobs.ts` catches this in its
// `case AGENT_BUILDER_EXECUTION` clause and re-queues the job via
// `job.moveToDelayed(...)`. `moveToDelayed` is BullMQ flow control — it does
// NOT consume a retry attempt.
//
// RUN-START GATING — NOT PER-STEP. WayFlow dispatches the entire flow via
// a single `client.sendTask` blocking call; there is no per-step TS hook in
// the dispatcher. The gate is therefore per-run, scoped by
// `template.gatedSteps[]` non-empty.
// ---------------------------------------------------------------------------
export class TriggerGateClosedError extends Error {
  readonly runId: string;
  readonly nextAttempt: number;
  readonly delayMs: number;
  constructor(args: { runId: string; nextAttempt: number; delayMs: number }) {
    super(
      `Trigger gate closed for run ${args.runId} (attempt ${args.nextAttempt}, retry in ${args.delayMs}ms)`,
    );
    this.name = "TriggerGateClosedError";
    this.runId = args.runId;
    this.nextAttempt = args.nextAttempt;
    this.delayMs = args.delayMs;
  }
}

/**
 * Exponential backoff for gated-step retries: 30s → 60s → 120s → 240s,
 * capped at 300s (5min). Defensive lower bound: attempt < 1 → 30s.
 */
export function gateBackoffMs(attempt: number): number {
  const safeAttempt = Math.max(1, attempt);
  const ms = 30_000 * Math.pow(2, safeAttempt - 1);
  return Math.min(ms, 300_000);
}

// ---------------------------------------------------------------------------
// cinatra#1940 P3 (Decision 1, worker-start row) — dispatch freeze at
// worker-start.
//
// Sentinel thrown when the archived-org pre-check (or its kernel backstop —
// the guarded queued→running CAS refusing with `capability-denied`)
// determines the run's org is archived. Handled in
// background-jobs-registry.ts's AGENT_BUILDER_EXECUTION catch chain EXACTLY
// like TriggerGateClosedError above: `job.moveToDelayed(...)` then
// `throw new DelayedError()` — no retry consumed, active slot released, zero
// new machinery. The row stays `queued` AND its BullMQ job survives, so
// unarchive recovery is automatic (the next fire after unarchive dispatches
// normally) — no reconcile machinery, no stuck-queued orphan. A flat 15-minute
// re-delay (not exponential like the gate backoff above): this is an
// indefinite park, not a bounded retry sequence — a months-long archive costs
// one no-op tick per 15m per parked run.
// ---------------------------------------------------------------------------
export const ORG_ARCHIVED_FREEZE_DELAY_MS = 15 * 60 * 1000;

export class OrgArchivedFreezeError extends Error {
  readonly runId: string;
  readonly delayMs: number;
  constructor(args: { runId: string; delayMs?: number }) {
    const delayMs = args.delayMs ?? ORG_ARCHIVED_FREEZE_DELAY_MS;
    super(
      `Organization archived — parking run ${args.runId} (retry in ${delayMs}ms)`,
    );
    this.name = "OrgArchivedFreezeError";
    this.runId = args.runId;
    this.delayMs = delayMs;
  }
}

// ---------------------------------------------------------------------------
// cinatra#2485 C — the fire-time scope recheck could not READ its inputs.
//
// A DENIAL is a decision and lands the run `failed`. An UNREADABLE check is
// not a decision: the membership / template reads are ordinary DB round-trips
// and a transient fault must never be allowed to look like "out of scope", nor
// to burn the run's only BullMQ attempt (`attempts` defaults to 1) and strand
// it `queued` with no job left to retry it. Adding an authorization read to the
// worker prologue must not make a run LESS likely to survive a DB blip.
//
// Handled by the AGENT_BUILDER_EXECUTION catch chain exactly like
// OrgArchivedFreezeError: `moveToDelayed` + `DelayedError` — no retry consumed,
// active slot released, the row stays `queued` and its job survives, so the
// next tick after the fault clears dispatches normally. A short flat re-delay
// (this is a blip, not an indefinite park like an archived org).
// ---------------------------------------------------------------------------
export const SCOPE_RECHECK_UNAVAILABLE_DELAY_MS = 30 * 1000;

/**
 * How many times a run may park on an unreadable scope recheck before the run
 * is landed `failed`. BOUNDED on purpose, unlike the archived-org park: an
 * archive is a real, externally-observable state a run legitimately waits out,
 * whereas "the check would not read" is either a blip that clears in seconds or
 * a PERMANENT fault (a bad query, a schema drift, a programming TypeError). An
 * uncapped park would turn the latter into a run that re-delays every 30s
 * forever with no terminal disposition and no operator signal. Five parks ≈ 2.5
 * minutes of transient tolerance, then an honest failure.
 */
export const MAX_SCOPE_RECHECK_PARKS = 5;

export class ScopeRecheckUnavailableError extends Error {
  readonly runId: string;
  readonly delayMs: number;
  /** Park ordinal to persist on the job data, so the cap survives the re-delay. */
  readonly nextAttempt: number;
  readonly cause: unknown;
  constructor(args: {
    runId: string;
    cause: unknown;
    nextAttempt: number;
    delayMs?: number;
  }) {
    const delayMs = args.delayMs ?? SCOPE_RECHECK_UNAVAILABLE_DELAY_MS;
    super(
      `Scope recheck unreadable — parking run ${args.runId} ` +
        `(attempt ${args.nextAttempt}/${MAX_SCOPE_RECHECK_PARKS}, retry in ${delayMs}ms): ` +
        (args.cause instanceof Error ? args.cause.message : String(args.cause)),
    );
    this.name = "ScopeRecheckUnavailableError";
    this.runId = args.runId;
    this.delayMs = delayMs;
    this.nextAttempt = args.nextAttempt;
    this.cause = args.cause;
  }
}
import {
  AgUiAdapter,
  publishAgUiEvent,
  A2UiAdapter,
  publishA2UiEvent,
  DualAdapterDispatch,
  readLatestAgUiInterrupt,
} from "@cinatra-ai/agent-ui-protocol/server";
// cinatra#5951: a paused step's drawing hint travels in its schema, written here only.
import { GATE_DRAWING_HINT, readDrawingHint, type GateDrawingHint } from "@cinatra-ai/agent-ui-protocol";

/**
 * A step pause's schema with the step's drawing hint under GATE_DRAWING_HINT
 * (cinatra#5951): the hint, or null when the step has none. Only the host
 * writes the key, and only for a step during the run.
 */
function withStepDrawingHint(
  schema: Record<string, unknown>,
  hint: GateDrawingHint | null,
): Record<string, unknown> {
  return { ...withoutKeys(schema, [GATE_DRAWING_HINT]), [GATE_DRAWING_HINT]: hint };
}

/** A setup question's schema without GATE_DRAWING_HINT: the outer agent's inputs carry no drawing hint. */
function withoutDrawingHint(schema: Record<string, unknown>): Record<string, unknown> {
  return withoutKeys(schema, [GATE_DRAWING_HINT]);
}
// The ONE seam that parks a run on a human approval gate. It materializes the
// gate artifact, READS IT BACK through the same reader the approval surfaces
// use, and only then transitions the run into `pending_approval`; an
// unmaterializable gate lands the run `failed` with a named error instead of
// stranding it in a phantom wait.
import { parkRunOnHumanGate, type ParkRunOnHumanGateOptions } from "./human-gate-park";
import {
  asOrdinaryQuestion,
  buildA2UiMidRunTranslatorResolver,
  resolveRendererIdForKind,
} from "./field-renderer-bindings.server";
// cinatra#5649: the form of a gate as catalogue fields, decided beside the
// generic schema form's own reading of the gate.
import { pausedStepSchema, readSchemaFieldGateForm } from "./hitl-gate-submit";
import { stepFiresRendererGate, reviewGateNodeSteps, stepForVerifiedPause, ARTIFACT_REVIEW_GATE_UNVERIFIED_TEXT, PAUSE_POLICY_UNREAD_TEXT, readPausePolicyWithRetry, readPausedStepChoice, readPausedStepDrawingHintFrom, HOST_TRANSPORT_KEYS, isContextSelectorInterruptPayload, placePauseByNode } from "./orchestrator-gate-predicate";
import { readChoiceRows } from "@cinatra-ai/agent-ui-protocol/choice-translator";
// cinatra#5630: a static import, not a second `import()` split point beside the lazy `./oas-compiler` one (whose static
// closure already holds this module). That extra split point made the production Turbopack build emit two different
// chunks to one output path (the same collision as #1507).
import { serializeArtifactBindingDeclaration } from "./artifact-binding";
import {
  GATE_KEYS_NOT_FROM_RUN_INPUTS,
  GATE_OF_REVIEW_STEP,
  readStoredKeyList,
  readTemplateGateKeys,
  withoutGateKeysList,
  withoutKeys,
} from "./gate-keys-not-from-run-inputs";
import { getOrAddWayflowRendererGateIndex, rememberWayflowGateTask, rememberLatestWayflowGateTask, rememberWayflowGateNodeClaim } from "@cinatra-ai/a2a";
import {
  mintRunToken,
  CINATRA_EXECUTION_ATTEMPT_MESSAGE_KEY,
  refusedAnswerReason,
  verifyGateNodeClaim,
} from "@/lib/agent-run-token";
import { assertNoOpenPublishDecision, holdRunAtPublishGate, recordStopForHeldCalls, recordStopLater, StopNotRecordedError, type UnrecordedStop } from "./publish-decision-actions";
// cinatra#2566 — the lifecycle card REF CODEC only (node:crypto + the app
// secret). Deliberately NOT the refetch resolver: importing that here would pull
// the review-gate + verification store graph into the run executor to mint one
// string.
import {
  encodeLifecycleGateRef,
  encodeScheduleRunRef,
} from "@/lib/lifecycle/lifecycle-card-ref";
import { CINATRA_GATE_NODE_METADATA_KEY, namesStopForHeldCalls, rawGateNodeClaim, type HeldCallsStopOutcome } from "./held-calls-stop-answer";
import { buildWayflowInitialMessagePayload } from "./wayflow-dispatch-payload";
import { isSendFenceLost, sendFenceTx2Guard, writeFencedContextId, writeFencedHitlGateArtifact } from "./run-send-fence";
import type { SendFence } from "./run-status";
import {
  persistStepSnapshots,
  writeStepSnapshotRow,
  type StepSnapshotRow,
  scrubWayflowHistoryCredentials,
  snapshotNodesMetadata,
  stripStepSnapshotClaims,
} from "./step-snapshots";
import {
  classifyRegenerateSegmentRun,
  fenceRegenerateRuntime,
  persistSegmentReceipt,
  redactSegmentRequests,
  regenerateSegmentMetadata,
  escalateRegenerateRepairOfUndeclaredRun,
  resolveRegenerateSegment,
  segmentRepairIdFromRunId,
  stripSegmentReceipts,
  REGENERATE_RUNTIME_UNSUPPORTED,
  type RegenerateSegmentPlan,
} from "./regenerate-segment";
import {
  inventoryReviewTargets,
  nextUnresolvedLeg,
  normalizeReviewTargets,
  planPerArtifactReviewGates,
  resolveDeclaredReviewTargets,
} from "@/lib/artifacts/artifact-review-target";

// ---------------------------------------------------------------------------
// Credential keys are stripped from WayFlow task.history before persistence:
// WAYFLOW_HISTORY_CREDENTIAL_KEYS and scrubWayflowHistoryCredentials live in
// ./step-snapshots (moved there unchanged, cinatra#4264), which also checks the
// step snapshot inputs against the same list.
// ---------------------------------------------------------------------------

/**
 * The input-required leg's log line. `history_last` is read from the history
 * WITHOUT the step snapshot claims (cinatra#4264): their inputs never reach a
 * log.
 */
export function formatWayflowInterruptLog(
  runId: string,
  task: { id?: unknown; metadata?: unknown; history?: ReadonlyArray<unknown> },
  interruptPayload: Record<string, unknown>,
): string {
  const history = stripStepSnapshotClaims(
    task.history as ReadonlyArray<{ role?: unknown; metadata?: unknown; messageId?: unknown; message_id?: unknown }> | undefined,
  );
  return `[wayflow-interrupt] run=${runId} task=${String(task.id)} interruptPayload=${(JSON.stringify(interruptPayload) ?? "null").slice(0, 500)} metadata=${(JSON.stringify(task.metadata) ?? "null").slice(0, 500)} history_last=${(JSON.stringify(history?.slice(-1)) ?? "null").slice(0, 500)}`;
}

// ---------------------------------------------------------------------------
// Surface EndNode declared output values into stepResults.
//
// WayFlow's `_patched_run_task` (docker/wayflow/agent_loader.py) appends a
// synthetic A2A DataPart message whenever a Flow reaches `FinishedStatus`,
// carrying the EndNode declared output values under the sentinel key
// `__cinatra_endnode_outputs__`. The dispatcher detects the sentinel,
// surfaces the structured values into `stepResults[0].output_data` (which
// `packages/a2a/src/agent-executor.ts:stepResultsToArtifact` already
// renders as an A2A DataPart artifact for external consumers), and strips
// the sentinel from the persisted history so chat UIs never render it.
//
// The sentinel constant is duplicated on both sides because the Python
// side has no way to import a TS constant — keep the strings in sync.
// ---------------------------------------------------------------------------

export const CINATRA_ENDNODE_OUTPUTS_SENTINEL = "__cinatra_endnode_outputs__";
export const CINATRA_ENDNODE_OUTPUT_NAMES = "__cinatra_endnode_output_names__";

type HistoryMessage = { role?: string; parts?: readonly unknown[] };


// ---------------------------------------------------------------------------
// THE DEFAULT ROAD's runner slot (cinatra#3029, epic #3023 W5).
//
// The pickup core is registered here at BOOT (the system-loops seed phase) and
// read from the terminal path below. globalThis-backed for the same reason the
// unbound-derivation runner slot is: a worker dispatching from a different
// bundle's module instance must still see the boot registration.
// ---------------------------------------------------------------------------
export type DefaultRoadPickupRunner = {
  pickup: (input: {
    runId: string;
    orgId: string;
    templateId: string;
    packageVersion: string | null;
    createdBy: string | null;
    endNodeOutputs: Record<string, unknown>;
    boundOutputIds: string[];
    /** cinatra#5983: the guard of every artifact write and of the pickup receipt (sendFenceTx2Guard). */
    writeGuard?: { text: string; values: unknown[] };
  }) => Promise<ReadonlyArray<Record<string, unknown>>>;
};

declare global {
  // eslint-disable-next-line no-var
  var __cinatraDefaultRoadPickupRunner: DefaultRoadPickupRunner | undefined;
}

/** Boot-only registrar for the slot above (see src/lib/boot/phases/system-loops.ts). */
export function registerDefaultRoadPickupRunner(runner: DefaultRoadPickupRunner): void {
  globalThis.__cinatraDefaultRoadPickupRunner = runner;
}

type EndNodePart = { outputs: Record<string, unknown>; names: unknown };

/**
 * Walk WayFlow `task.history` and return the EndNode output object and the
 * declared output names the Python loader stashed via the sentinel DataPart. Returns `null` when no
 * sentinel is present (WayFlow image without sentinel support / non-completed task / agent
 * with no declared EndNode outputs).
 *
 * Tolerant of the duplicate-sentinel case: if multiple sentinels appear
 * (defensive — shouldn't happen) the LAST one wins so the most-recent
 * EndNode outputs are surfaced.
 */
export function readEndNodePart(history: ReadonlyArray<HistoryMessage> | undefined): EndNodePart | null {
  if (!history || history.length === 0) return null;
  let found: EndNodePart | null = null;
  for (const message of history) {
    const parts = message?.parts as ReadonlyArray<{ kind?: string; data?: unknown }> | undefined;
    // Defensive hardening: guard against non-array parts shapes
    // (the matching `for...of` would throw on a plain object).
    if (!Array.isArray(parts)) continue;
    for (const part of parts) {
      if (part?.kind !== "data") continue;
      const data = part.data as Record<string, unknown> | undefined;
      if (!data || typeof data !== "object") continue;
      const candidate = data[CINATRA_ENDNODE_OUTPUTS_SENTINEL];
      if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
        found = {
          outputs: candidate as Record<string, unknown>,
          names: data[CINATRA_ENDNODE_OUTPUT_NAMES],
        };
      }
    }
  }
  return found;
}

/**
 * Return `history` with sentinel-bearing messages removed. Use for both
 * the text-extraction last-agent-message lookup (so the sentinel can't
 * shadow the real LLM output) and the persisted `scrubbedHistory` (so
 * downstream consumers — chat panels, run-detail screens, eval tooling —
 * never see the marker).
 */
export function stripCinatraEndNodeOutputMessages(
  history: ReadonlyArray<HistoryMessage> | undefined,
): ReadonlyArray<HistoryMessage> | undefined {
  if (!history) return history;
  return history.filter((message) => {
    const parts = message?.parts as ReadonlyArray<{ kind?: string; data?: unknown }> | undefined;
    // Defensive hardening: keep messages whose `parts` shape is not
    // an iterable array — they cannot bear a sentinel by construction.
    if (!Array.isArray(parts)) return true;
    for (const part of parts) {
      if (part?.kind !== "data") continue;
      const data = part.data as Record<string, unknown> | undefined;
      if (data && typeof data === "object" && CINATRA_ENDNODE_OUTPUTS_SENTINEL in data) {
        return false;
      }
    }
    return true;
  });
}

// ---------------------------------------------------------------------------
// The step that paused a run (cinatra#3745).
//
// When a run pauses for a review, the WayFlow loader signs the id of the
// pausing step (`{ node, attestation: "g1:<hex>" }`, over the context id, the
// gate task id and the node id, with the runtime's dedicated key) and puts it
// on the metadata of the last new agent message under this key. The interrupt
// handler records it beside the gate's task id through the a2a gate store, as
// signed; a reader verifies it with the key before it relies on the node.
// ---------------------------------------------------------------------------

export { CINATRA_GATE_NODE_METADATA_KEY };
/** The message id prefix of the message the runtime adds to a pause that has no
 *  message of its own to carry the claim (a step that surfaces no value). */
export const CINATRA_GATE_NODE_CARRIER_PREFIX = "cinatra-gate-node-";

type GateNodeHistoryMessage = HistoryMessage & { metadata?: unknown };

const lastAgentMessage = (history: ReadonlyArray<GateNodeHistoryMessage>) =>
  history.slice().reverse().find((m) => m?.role === "agent" || m?.role === "assistant");

/**
 * Read the pause claim from the LAST agent message of `history`. Answers
 * `{ node, attestation }` (both non-empty strings) or null for any other
 * shape, including a claim on an earlier message.
 */
export function extractCinatraGateNodeClaim(
  history: ReadonlyArray<GateNodeHistoryMessage> | undefined,
): { node: string; attestation: string } | null {
  if (!history || history.length === 0) return null;
  const claim = rawGateNodeClaim(lastAgentMessage(history));
  if (!claim || typeof claim !== "object" || Array.isArray(claim)) return null;
  const { node, attestation } = claim as { node?: unknown; attestation?: unknown };
  if (typeof node !== "string" || node.length === 0) return null;
  if (typeof attestation !== "string" || attestation.length === 0) return null;
  return { node, attestation };
}

/**
 * Return `history` with the pause claim removed from every message's metadata
 * and without the runtime's carrier messages (cinatra#4860); every other
 * message and its other metadata stay. A message without the claim is
 * returned as the same object. Applied before the run's step history is stored.
 */
export function stripCinatraGateNodeClaims<T extends GateNodeHistoryMessage>(
  history: ReadonlyArray<T> | undefined,
): ReadonlyArray<T> | undefined {
  if (!history) return history;
  const isCarrier = (message: T): boolean => {
    const { messageId, message_id } = message as { messageId?: unknown; message_id?: unknown };
    const id = messageId ?? message_id;
    return typeof id === "string" && id.startsWith(CINATRA_GATE_NODE_CARRIER_PREFIX);
  };
  return history.filter((message) => !isCarrier(message)).map((message) => {
    const metadata = message?.metadata;
    if (
      !metadata ||
      typeof metadata !== "object" ||
      Array.isArray(metadata) ||
      !(CINATRA_GATE_NODE_METADATA_KEY in metadata)
    ) {
      return message;
    }
    const rest = { ...(metadata as Record<string, unknown>) };
    delete rest[CINATRA_GATE_NODE_METADATA_KEY];
    const copy = { ...message } as T & { metadata?: unknown };
    if (Object.keys(rest).length > 0) copy.metadata = rest;
    else delete copy.metadata;
    return copy;
  });
}

/** Upper bound on the `agent_runs.error` message this module composes for a
 *  materialization failure — enough for every failing output's reason on a
 *  realistic binding set, short enough that a pathological error string can
 *  never bloat the row. */
const MATERIALIZATION_ERROR_MAX_CHARS = 2_000;

/**
 * cinatra#2486 — the operator-facing reason a terminal-success run is landed as
 * `failed` rather than `completed`: which declared outputs failed to
 * materialize, and why. Shared by BOTH terminal paths (the WayFlow branch below
 * and the external-A2A branch, cinatra#2497) so a failed run reads identically
 * whichever runtime produced it. Module-private: the honesty suites assert it
 * through the persisted `error`, which is the surface that actually matters.
 */
function describeMaterializationFailure(
  failures: ReadonlyArray<Record<string, unknown>>,
  totalOutcomes: number,
): string {
  const detail = failures
    .map(
      (outcome) =>
        `${String(outcome.outputId)}${
          outcome.extension ? ` [${String(outcome.extension)}]` : ""
        }: ${String(outcome.error)}`,
    )
    .join("; ");
  const message =
    `artifact materialization failed — the run declared artifact output(s) it did not produce ` +
    `(${failures.length} of ${totalOutcomes} failed): ${detail}`;
  return message.length > MATERIALIZATION_ERROR_MAX_CHARS
    ? `${message.slice(0, MATERIALIZATION_ERROR_MAX_CHARS - 1)}…`
    : message;
}

/**
 * cinatra#2497 — the ONLY A2A task state that means the remote run succeeded.
 *
 * Deliberately an ALLOW-list. A stream ending is not evidence of anything: a
 * peer reporting `failed`/`canceled`/`rejected` closes its stream normally, and
 * so does one that stops mid-flight on `submitted`/`working`/`input-required`.
 * Materializing on any of those would either write artifacts for a run that did
 * not succeed or fail a run for outputs the remote had not produced yet, so the
 * success-only write requires a POSITIVELY observed `completed`.
 */
const EXTERNAL_A2A_SUCCESS_STATE = "completed";

/**
 * cinatra#2497 — the external-A2A terminal path's materialization-honesty gate,
 * the sibling of the WayFlow gate #2496 established in `handleWayflowTaskState`.
 *
 * Before this, a clean external proxy stream transitioned `running -> completed`
 * with NO artifact materialization at all (an acknowledged v1 deferral), so an
 * external run whose package declares artifact bindings reported success having
 * produced nothing — the same silent-success class #2486 closed for the primary
 * path. This runs the SAME contract: materialize the declared bindings, and any
 * failed outcome lands the run `failed` carrying the reason in `agent_runs.error`
 * plus the full per-output outcome list in `stepResults`.
 *
 * ONE deliberate divergence from #2496's posture, and it is NARROW — a wholesale
 * binding-resolution outcome classified `bindingResolution: "package-not-found"`
 * is not fatal here, and is not persisted:
 *
 *   An external template's `package_name` is minted by `upsertExternalAgentTemplate`
 *   as `@{connectorSlug}/{remoteAgentId}`. It resolves in the registry EXACTLY
 *   when the remote peer is a real published cinatra agent package (the
 *   federated-cinatra case) — which is precisely the case where its declared
 *   bindings are authoritative and this gate is fully load-bearing. A DEFINITIVE
 *   404 therefore proves the opposite: an ordinary third-party A2A peer with no
 *   cinatra package, and so no binding it could owe. Failing closed on that — the
 *   WayFlow posture, correct there because every WayFlow template IS a published
 *   package — would fail every non-cinatra external run, the exact opposite of
 *   "runs without declared bindings complete exactly as today". So it is logged
 *   and dropped: it is not evidence of an undelivered artifact, and persisting it
 *   would stamp a permanent false-alarm outcome on every external run's
 *   `stepResults` (which `stepResultsToArtifact` renders to A2A callers).
 *
 *   `bindingResolution: "unavailable"` — a registry outage, a 5xx, an auth or
 *   config failure, a failed template read — is EVIDENCE-FREE and stays FATAL,
 *   exactly as on the WayFlow path. Treating it as "declares no bindings" would
 *   silently reintroduce #2486's Trigger A for a federated cinatra peer whose
 *   package really does declare bindings. The discriminator is the materializer's
 *   own positive classification, never the error text or the synthetic outputId.
 *
 * Every OTHER `ok:false` outcome — per-binding resolution/validation/write
 * failures, `(binding-validation)`, and the defensive `(materializer)` outcome —
 * IS fatal, exactly as on the WayFlow path. A MIXED batch fails too: a partially
 * materialized run is not a success.
 *
 * SUCCESS-ONLY by construction: the materialization pass runs ONLY for a stream
 * that both completed cleanly AND positively announced `completed`. Every other
 * end — a remote `failed`/`canceled`/`rejected`, a peer that stopped on
 * `working`, a timeout, a broken generator — skips it entirely, because a run
 * that did not succeed owes no artifact and must not have one written for it,
 * nor be failed for outputs the remote never claimed to have produced. (Those
 * runs' VERDICTS are left exactly as they are today; remote-state and
 * stream-completion honesty are separate contracts from artifact honesty,
 * tracked as residuals on #2497 rather than smuggled in here.)
 *
 * Terminal-verdict OWNERSHIP: taking the SSE proxy's `onCleanCompletion` hook
 * suppresses its RUN_FINISHED, so the terminal AG-UI event is emitted HERE —
 * RUN_FINISHED only after the `completed` CAS is won, or RUN_ERROR instead,
 * never both. Both fire only after the CAS, so a concurrent stop/cancel still
 * owns the verdict and no losing event is emitted.
 *
 * Exported for the honesty suite; the ONLY production call site is the external
 * dispatch branch in `runAgentBuilderExecutionJobInner`.
 */
// ---------------------------------------------------------------------------
// cinatra#3007 — THE REVIEW MOMENT COMES BEFORE THE TERMINAL STATUS.
//
// The artifacts a run produces are written mid-flow, and each write splices a
// durable produced-event row into its own transaction. Whether one of those
// outputs opens a review is decided by the orchestration core, which used to be
// reached only by a recurring drain — so the gate was minted seconds AFTER the
// terminal write, onto a run that had already finished and has no legal edge
// back. The decided reading said the run had been released to continue when
// there was nothing left to release.
//
// So the decision is taken BEFORE every terminal edge this file owns, through
// the one seam below: the run's own production is drained inline (the same one
// core, never a second copy of it), and if a review opens, the run parks in
// `pending_approval` carrying the terminal write it is withholding.
// `releaseHeldRun` performs that write when the decision lands. A run whose
// output opens no review is untouched and takes its terminal edge immediately,
// exactly as before.
//
// The seam is a DYNAMIC import for the same reason the materializer is: this
// file sits in the locked dev-perf routes' reachable graph, and the hold module
// reaches the review store.
// ---------------------------------------------------------------------------

/**
 * The terminal write being withheld, carried STRUCTURALLY.
 *
 * Declared here rather than imported so this file adds no static edge to the
 * hold module — the same duplication precedent the hold module itself keeps for
 * `WithheldDerivationOutbox`. The value is handed over verbatim.
 */
type WithheldTerminalWrite = {
  status: "completed" | "failed";
  error?: string;
  derivationOutbox?: {
    orgId: string;
    templateId: string;
    packageVersion: string | null;
    createdBy: string | null;
    content: string;
    contentIsJson: boolean;
    contentHash: string;
  };
};

/**
 * The produced-review hold could not be recorded ANYWHERE — not as a park, not
 * as anything else — so no later pass can see that this run still owes a review.
 *
 * Thrown rather than swallowed: the alternative is an attempt that reports
 * success over a `running` row nothing will converge, which is the shape of the
 * defect this fix exists to remove. The withheld write is put on its own delayed
 * delivery before the throw, so the run still converges; the throw is what keeps
 * the failed attempt visible instead of silently green.
 */
export const PRODUCED_REVIEW_HOLD_RETRY_DELAY_MS = 15 * 1000;

/**
 * How many times a run may re-deliver on an unrecordable hold before the attempt
 * fails for good. BOUNDED for the same reason the scope-recheck park is: a write
 * fault is either a blip that clears in seconds, or permanent — and a permanent
 * one must surface as a failed job with an operator signal rather than a run that
 * re-delays forever. The run is NEVER landed terminal at the cap: a terminal
 * write over an unproven review is the defect itself.
 */
export const MAX_PRODUCED_REVIEW_HOLD_PARKS = 5;

/**
 * How large the carried terminal payload may be before the re-delivery drops it.
 *
 * The park write failing means the run's OWN row never received the payload
 * either, so the re-delivered attempt is the only thing that still has it — it
 * has to travel on the job. But job data is a queue record, not a place to put
 * an unbounded run output, so an oversized payload is left behind and the
 * recovery lands the run with what its row already holds. Bounded loss on a rare
 * write fault, against an unbounded queue record on every one.
 *
 * Measured on the SERIALIZED record in UTF-8 bytes, the unit the queue stores it
 * in — not in string length, which counts UTF-16 code units and undercounts a
 * multibyte payload by up to two thirds. The reduced record is bounded on its
 * own too: an error text that alone exceeds the cap is cut and marked, so what
 * the re-delivery carries is under the cap on every branch.
 */
export const PRODUCED_REVIEW_RECOVERY_PAYLOAD_MAX_BYTES = 256_000;

/** The terminal write still owed, as a re-delivered attempt carries it. */
export type ProducedReviewRecovery = {
  withheld: WithheldTerminalWrite;
  /** The terminal step-results payload, when it fits (see the cap above). */
  stepResults?: unknown[];
  /** cinatra#6469: the attempt whose end this is. The later try changes only a run that still runs under it. */
  attempt?: OwingAttempt;
  /** cinatra#6469: the stop for held calls that is not recorded: the later try records it, or ends the run in its place. */
  stop?: UnrecordedStop;
};

/** cinatra#6469: an execution attempt and, when an answer owed the end, the task the run took from that answer. */
type OwingAttempt = { executionAttemptId: string | null; a2aTaskId?: string };

export class ProducedReviewHoldUnpersistedError extends Error {
  readonly runId: string;
  readonly delayMs: number;
  /** Carried so the re-delivered attempt can finish the run without re-executing
   *  it: the same verdict, payload and derivation capture the failed attempt was
   *  withholding. */
  readonly recovery: ProducedReviewRecovery;
  /** Whether the recovery was handed to its durable delivery before this was
   *  raised. `false` means the queue could not take it either, so nothing but an
   *  operator can finish the run — which is why it is logged as an error there
   *  and reported here rather than left implicit. */
  readonly delivered: boolean;
  /** True when the chain reached its cap, so NOTHING should re-deliver it: the
   *  cap is the operator signal, and re-entering the road past it would loop. */
  readonly capped: boolean;
  /** The chain this raise belongs to, and the ordinal its delivery carries — so
   *  a holder of an execution job can enter the SAME road in place, with the
   *  same job data, when the producer connection could not queue it. */
  readonly chain: string;
  readonly nextPark: number;
  constructor(args: {
    runId: string;
    recovery: ProducedReviewRecovery;
    delivered?: boolean;
    capped?: boolean;
    chain?: string;
    nextPark?: number;
    delayMs?: number;
    cause?: unknown;
  }) {
    const delayMs = args.delayMs ?? PRODUCED_REVIEW_HOLD_RETRY_DELAY_MS;
    super(
      `run ${args.runId}: ${args.recovery.stop ? "the stop for held calls" : "the produced-output review hold"} could not be recorded — ` +
        `the run keeps its non-terminal status and ` +
        (args.delivered
          ? `the terminal write it still owes is queued for delivery in ${delayMs}ms`
          : `the terminal write it still owes could NOT be queued — it needs an operator`),
      { cause: args.cause },
    );
    this.name = "ProducedReviewHoldUnpersistedError";
    this.runId = args.runId;
    this.delayMs = delayMs;
    this.recovery = args.recovery;
    this.delivered = args.delivered ?? false;
    this.capped = args.capped ?? false;
    this.chain = args.chain ?? "";
    this.nextPark = args.nextPark ?? 1;
  }
}

/**
 * Ask the review question before a terminal write. `true` ⇒ the caller must
 * write NO terminal status and announce NO terminal event: the run is waiting,
 * and a run that is waiting has not finished.
 *
 * FAIL-CLOSED on a broken seam: `holdRunForProducedReview` is total by contract,
 * so a throw here means the seam ITSELF is broken, and a broken seam cannot
 * prove this run owes no review. Writing a terminal status on that is precisely
 * the defect, so the run keeps its non-terminal status.
 *
 * @throws {ProducedReviewHoldUnpersistedError} when the hold is held but nothing
 *   durable records it.
 */
async function producedReviewHoldsRun(args: {
  runId: string;
  orgId: string;
  fromStatus: AgentRunStatus;
  stepResults: readonly unknown[];
  withheld: WithheldTerminalWrite;
  authority: OrgWriteAuthority | undefined;
  /** Which terminal edge is asking — log context only. */
  where: string;
  /** cinatra#3745: the claimed resume leg the park belongs to (its CAS carries it). */
  resumeLeg?: ResumeGateIdentity;
  /** cinatra#6469: the generation of the first dispatch the park belongs to (its CAS carries it). */
  attemptGeneration?: number;
  /** cinatra#6469: the attempt a later try of this park belongs to, when the park cannot be written now. */
  attempt?: OwingAttempt;
  /** cinatra#6469: the attempt a dispatch failure belongs to (its CAS carries it). Only a later try names it. */
  runningAttempt?: string;
  /** cinatra#6469: the wait a later try read, on a run that waits at the gate of its attempt. */
  waitGeneration?: number;
  /** cinatra#5983: the park handles a sender's reply; its CAS carries the sender's token. */
  sendFence?: SendFence;
  /** How many recovery deliveries this run's withheld write has already taken.
   *  Only a recovery leg carries one; a first raise leaves it at zero. */
  holdPark?: number;
  /** Which recovery chain this raise belongs to. Only a recovery leg carries
   *  one; a first raise mints a new chain. */
  holdChain?: string;
}): Promise<boolean> {
  const { runId, where } = args;
  let outcome: { held: boolean; reason: string };
  try {
    const { holdRunForProducedReview } = await import("./run-produced-review-hold");
    outcome = await holdRunForProducedReview(
      {
        runId,
        orgId: args.orgId,
        fromStatus: args.fromStatus,
        stepResults: args.stepResults,
        withheld: args.withheld,
        ...(args.resumeLeg ? { resumeLeg: args.resumeLeg } : {}),
        ...(args.attemptGeneration !== undefined ? { attemptGeneration: args.attemptGeneration } : {}),
        ...(args.runningAttempt !== undefined ? { runningAttempt: args.runningAttempt } : {}),
        ...(args.waitGeneration !== undefined ? { waitGeneration: args.waitGeneration } : {}),
        ...(args.sendFence ? { sendFence: args.sendFence } : {}),
      },
      args.authority,
    );
  } catch (err) {
    // The seam is total by contract, so reaching here means the seam ITSELF is
    // broken — which records NOTHING. That is the same state as a failed park:
    // the run keeps its non-terminal status, and the attempt must not report
    // success over a hold nothing can see. So it takes the same exit.
    console.error(
      `[produced-review-hold] run=${runId} (${where}) hold seam threw — no terminal write (fail-closed):`,
      err,
    );
    throw await unpersistedHoldSentinel(runId, args);
  }
  if (!outcome.held) return false;
  // The one held outcome with nothing durable behind it (the park write itself
  // failed). The literal is read rather than imported for the no-static-edge
  // reason above; the hold module exports it as `UNPERSISTED_HOLD_REASON` and its
  // own suite pins the two together.
  if (outcome.reason === "hold-unpersisted") {
    throw await unpersistedHoldSentinel(runId, args);
  }
  return true;
}

/**
 * How many shrink passes the error-text cut may take before the recovery gives
 * up on carrying any of it. Each pass subtracts the measured overage in code
 * units and a dropped code unit is worth at least one serialized byte, so the
 * cut converges in one or two; the bound only makes the function total.
 *
 * Deliberately conservative on multibyte text, where a code unit is worth two or
 * three bytes and the first pass therefore cuts more than strictly needed: under
 * the cap is the requirement, landing exactly on it is not.
 */
const PRODUCED_REVIEW_RECOVERY_ERROR_CUT_PASSES = 6;
/** Slack for the marker the cut appends, so the usual case converges in one pass. */
const PRODUCED_REVIEW_RECOVERY_ERROR_CUT_HEADROOM = 128;

/**
 * The size of the queue record this object becomes: its UTF-8 BYTES, which is
 * the unit the record is stored and capped in. `JSON.stringify(x).length` counts
 * UTF-16 code units instead, so a multibyte payload measures as little as a
 * third of what it costs. `Infinity` when it cannot be serialized at all — then
 * it cannot ride the queue at any size.
 */
function producedReviewRecoveryBytes(recovery: ProducedReviewRecovery): number {
  try {
    const serialized = JSON.stringify(recovery);
    return serialized === undefined
      ? Number.POSITIVE_INFINITY
      : Buffer.byteLength(serialized, "utf8");
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/** `slice` cuts on code UNITS and can split a surrogate pair in half; drop the
 *  orphan so the kept text stays well-formed. */
function sliceWholeCharacters(text: string, keep: number): string {
  if (keep <= 0) return "";
  const cut = text.slice(0, keep);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

/** Says the text was cut, and by how much — counted in the same unit the cap is
 *  in, so a reader of the landed run never mistakes a cut error for the whole
 *  one and never has to guess what the number counts. String length would not do
 *  it: it counts UTF-16 code units, so an astral character reports as two. */
function markCutError(kept: string, totalBytes: number): string {
  const dropped = totalBytes - Buffer.byteLength(kept, "utf8");
  return (
    `${kept}\n[error text truncated to fit the recovery payload cap: ` +
    `${dropped} of ${totalBytes} bytes dropped]`
  );
}

/**
 * What the oversized case carries, bounded on its OWN rather than by whatever
 * the dropped payload happened to leave behind: the verdict, plus as much of the
 * error text as fits under the cap. The verdict is what the re-delivered attempt
 * needs to land the run, so the text is what gives way; the derivation capture
 * and the step results go whole, because they are the unbounded parts and the
 * run's row already holds them.
 */
function boundedProducedReviewFallback(withheld: WithheldTerminalWrite, of: Pick<ProducedReviewRecovery, "attempt" | "stop">): {
  recovery: ProducedReviewRecovery;
  bytes: number;
} {
  const verdictOnly: ProducedReviewRecovery = { withheld: { status: withheld.status }, ...of };
  const error = withheld.error;
  if (error === undefined) {
    return { recovery: verdictOnly, bytes: producedReviewRecoveryBytes(verdictOnly) };
  }
  const withError: ProducedReviewRecovery = { withheld: { status: withheld.status, error }, ...of };
  const withErrorBytes = producedReviewRecoveryBytes(withError);
  if (withErrorBytes <= PRODUCED_REVIEW_RECOVERY_PAYLOAD_MAX_BYTES) {
    return { recovery: withError, bytes: withErrorBytes };
  }
  const totalErrorBytes = Buffer.byteLength(error, "utf8");
  let keep = error.length;
  let over = withErrorBytes - PRODUCED_REVIEW_RECOVERY_PAYLOAD_MAX_BYTES;
  for (let pass = 0; pass < PRODUCED_REVIEW_RECOVERY_ERROR_CUT_PASSES; pass++) {
    keep = Math.max(0, keep - over - PRODUCED_REVIEW_RECOVERY_ERROR_CUT_HEADROOM);
    const cut: ProducedReviewRecovery = {
      withheld: {
        status: withheld.status,
        error: markCutError(sliceWholeCharacters(error, keep), totalErrorBytes),
      },
      ...of,
    };
    const cutBytes = producedReviewRecoveryBytes(cut);
    if (cutBytes <= PRODUCED_REVIEW_RECOVERY_PAYLOAD_MAX_BYTES) {
      return { recovery: cut, bytes: cutBytes };
    }
    if (keep === 0) break;
    over = cutBytes - PRODUCED_REVIEW_RECOVERY_PAYLOAD_MAX_BYTES;
  }
  // None of the text fits. The marker alone still states the omission, so an
  // omitted error is never silently indistinguishable from an absent one.
  const omitted: ProducedReviewRecovery = {
    withheld: { status: withheld.status, error: markCutError("", totalErrorBytes) },
    ...of,
  };
  const omittedBytes = producedReviewRecoveryBytes(omitted);
  if (omittedBytes <= PRODUCED_REVIEW_RECOVERY_PAYLOAD_MAX_BYTES) {
    return { recovery: omitted, bytes: omittedBytes };
  }
  // Not even the marker fits: the verdict alone still lands the run.
  return { recovery: verdictOnly, bytes: producedReviewRecoveryBytes(verdictOnly) };
}

/** The terminal write reduced to what a re-delivered attempt can carry: the
 *  whole thing when it fits the cap, else the verdict with its error text cut to
 *  fit and marked. Measured in UTF-8 BYTES — the unit the queue record is stored
 *  in — and under the cap on EVERY branch, the fallback included. */
function buildProducedReviewRecovery(
  runId: string,
  withheld: WithheldTerminalWrite,
  stepResults: readonly unknown[],
  owes: Pick<ProducedReviewRecovery, "attempt" | "stop">,
): ProducedReviewRecovery {
  const of = { ...(owes.attempt ? { attempt: owes.attempt } : {}), ...(owes.stop ? { stop: owes.stop } : {}) };
  const full: ProducedReviewRecovery = {
    withheld,
    ...of,
    ...(stepResults.length > 0 ? { stepResults: [...stepResults] } : {}),
  };
  const size = producedReviewRecoveryBytes(full);
  if (size <= PRODUCED_REVIEW_RECOVERY_PAYLOAD_MAX_BYTES) return full;
  const bounded = boundedProducedReviewFallback(withheld, of);
  console.warn(
    `[produced-review-hold] run=${runId} terminal payload too large to carry on the re-delivery ` +
      `(${size} bytes) — the recovery carries the verdict in ${bounded.bytes} bytes and lands the ` +
      `run with the payload its row already holds`,
  );
  return bounded.recovery;
}

/** The id prefix a withheld terminal write's delivery is keyed on. */
export const PRODUCED_REVIEW_RECOVERY_JOB_PREFIX = "produced-review-recovery__";

/** The delivery id for one chain's nth attempt. Keyed on the run, the CHAIN and
 *  the ordinal — never on the run and the ordinal alone. The queue keeps settled
 *  jobs by count (see the runtime's `removeOnComplete`/`removeOnFail`) and an
 *  add on an id that is still held is a silent no-op, so an id that repeated
 *  across chains would report a delivery it never made. A chain is minted per
 *  raise, so its ids are its own; within a chain the ordinal still collapses a
 *  redelivered leg onto the one queued recovery. */
export function producedReviewRecoveryJobId(
  runId: string,
  chain: string,
  ordinal: number,
): string {
  return `${PRODUCED_REVIEW_RECOVERY_JOB_PREFIX}${runId}__${chain}__${ordinal}`;
}

/**
 * Hand the withheld terminal write to the ONE road that can still finish the
 * run: a delayed execution delivery carrying the recovery, consumed by the
 * recovery leg at the top of the execution job (which re-executes nothing — it
 * asks the review question again and finishes the run).
 *
 * Handed over HERE, at the single point the sentinel is raised, rather than by
 * each caller. Four paths reach an unrecordable hold — the execution worker, the
 * operator's resume, the resume primitive and the review-gate delivery sweep —
 * and only the first owns a job it could re-deliver; the other three would each
 * need their own hand-off, and a fifth path added later would silently drop the
 * write again. Raised-point delivery means no caller holds the payload, so no
 * caller can lose it, and there is exactly one carrier and one consumer.
 *
 * IDEMPOTENT: the delivery is keyed on the run, its chain and the ordinal, so a
 * leg redelivered at the same ordinal collapses onto the one queued recovery
 * instead of forking it. Two callers racing the SAME run raise two chains and
 * queue two recoveries; that is deliberate — the alternative is a shared id that
 * a settled job of an earlier chain still holds, which the queue would swallow
 * silently. Both chains reach the same STATUS: the run is parked or terminal
 * either way, and the terminal write is one CAS with one winner. They do not
 * arbitrate the parked payload between them — `parkRun` writes the marker it was
 * handed — so a run with two competing withheld writes lands the later one. Both
 * are legitimate terminal writes for the same run, and the CAS would have picked
 * one regardless; making the marker first-writer-wins belongs to the park itself.
 *
 * BOUNDED: it carries exactly what `buildProducedReviewRecovery` built, which is
 * already under `PRODUCED_REVIEW_RECOVERY_PAYLOAD_MAX_BYTES` on every branch.
 *
 * CAPPED: past `MAX_PRODUCED_REVIEW_HOLD_PARKS` nothing further is queued. A
 * write fault that survives that many deliveries is permanent, and looping on it
 * forever hides it. The run is NEVER landed terminal at the cap — a terminal
 * write over an unproven review is the defect this path exists to prevent — so
 * the cap surfaces as an operator signal over a run that is still non-terminal.
 *
 * Best-effort by necessity and never fail-open: a delivery that cannot be queued
 * is reported on the sentinel and the sentinel is raised regardless. A holder of
 * an execution job re-enters the SAME road in place when that happens — the
 * producer connection is fail-fast by design while a worker's own connection
 * rides a brief outage out, so the two are not interchangeable and the second
 * on-ramp is not a second road.
 */
async function deliverProducedReviewRecovery(args: {
  runId: string;
  recovery: ProducedReviewRecovery;
  park: number;
  chain: string;
}): Promise<{ delivered: boolean; capped: boolean }> {
  const { runId, recovery, park, chain } = args;
  if (park >= MAX_PRODUCED_REVIEW_HOLD_PARKS) {
    console.error(
      `[produced-review-hold] run=${runId} could not record its hold across ${park} deliveries — ` +
        `no further recovery is queued; the run keeps its non-terminal status`,
    );
    return { delivered: false, capped: true };
  }
  const next = park + 1;
  try {
    const { enqueueBackgroundJob } = await import("@/lib/background-jobs");
    const { BACKGROUND_JOB_NAMES } = await import("@/lib/background-jobs-names");
    await enqueueBackgroundJob(
      BACKGROUND_JOB_NAMES.AGENT_BUILDER_EXECUTION,
      {
        runId,
        producedReviewHold: recovery,
        producedReviewHoldPark: next,
        producedReviewHoldChain: chain,
      },
      {
        delay: PRODUCED_REVIEW_HOLD_RETRY_DELAY_MS,
        // One shot per delivery: the leg re-raises and queues the next ordinal
        // itself, so a BullMQ-level retry would only double the chain.
        attempts: 1,
        jobId: producedReviewRecoveryJobId(runId, chain, next),
        // The leg anchors the run's own org-scoped dispatch authority; it must
        // not inherit the resuming principal's frame.
        inheritActorContext: false,
      },
    );
    console.warn(
      `[produced-review-hold] run=${runId} hold unrecorded — recovery queued in ` +
        `${PRODUCED_REVIEW_HOLD_RETRY_DELAY_MS}ms (delivery ${next})`,
    );
    return { delivered: true, capped: false };
  } catch (err) {
    console.error(
      `[produced-review-hold] run=${runId} could not queue the recovery delivery — the run keeps ` +
        `its non-terminal status and nothing is written over the unproven review:`,
      err,
    );
    return { delivered: false, capped: false };
  }
}

/** Build the bounded recovery, put it on its delivery, and return the sentinel
 *  for the caller to throw. The one exit for a hold nothing durable records, so
 *  both raise sites take the same road. Returned rather than thrown so the
 *  `throw` stays at the call site, where it reads as the terminator it is. */
async function unpersistedHoldSentinel(
  runId: string,
  args: {
    withheld: WithheldTerminalWrite;
    stepResults: readonly unknown[];
    attempt?: OwingAttempt;
    stop?: UnrecordedStop;
    holdPark?: number;
    holdChain?: string;
    cause?: unknown;
  },
): Promise<ProducedReviewHoldUnpersistedError> {
  const recovery = buildProducedReviewRecovery(runId, args.withheld, args.stepResults, args);
  const park = args.holdPark ?? 0;
  const chain = args.holdChain ?? randomUUID();
  const outcome = await deliverProducedReviewRecovery({ runId, recovery, park, chain });
  return new ProducedReviewHoldUnpersistedError({
    runId,
    recovery,
    delivered: outcome.delivered,
    capped: outcome.capped,
    chain,
    nextPark: park + 1,
    cause: args.cause,
  });
}

/** cinatra#6469: the first report of a stop for held calls, or a later try of it. Tells the log the end the run got in its place. */
async function recordStopOrTryLater(args: { runId: string; attemptId: string | null; attemptGeneration: number; holdPark?: number; holdChain?: string }, record: () => Promise<string | null>): Promise<void> {
  const { runId, attemptId, attemptGeneration, holdPark, holdChain } = args;
  let error: string | null;
  try {
    error = await record();
  } catch (err) {
    if (!(err instanceof StopNotRecordedError)) throw err;
    throw await unpersistedHoldSentinel(runId, { withheld: { status: "failed" }, stepResults: [], attempt: { executionAttemptId: attemptId }, stop: err.stop, holdPark, holdChain, cause: err });
  }
  if (error) await announceFailedEnd({ runId, error, attemptGeneration });
}

/**
 * The re-delivered attempt for a run whose hold could not be recorded
 * (cinatra#3007). It re-executes NOTHING: the run already did its work and is
 * sitting non-terminal because the previous attempt could not write down that it
 * still owed a review. This asks the question again and finishes it — a park if
 * something holds the run, the withheld terminal write if nothing does.
 *
 * Raises `ProducedReviewHoldUnpersistedError` again while the write still fails,
 * queueing the NEXT delivery of the same chain up to the chain's cap before it
 * does. The run is never landed terminal on an unproven review.
 */
export async function recoverProducedReviewHold(args: {
  runId: string;
  run: Pick<AgentRunRecord, "orgId"> & Partial<Pick<AgentRunRecord, "a2aTaskId" | "executionAttemptId" | "pauseGeneration">> & { status: AgentRunStatus };
  recovery: ProducedReviewRecovery;
  authority: OrgWriteAuthority | undefined;
  /** Which delivery this is, so a hold that still cannot be recorded queues the
   *  NEXT one and the cap counts the chain rather than restarting it. */
  park?: number;
  /** The chain this delivery belongs to, so the next one keeps its identity. */
  chain?: string;
}): Promise<void> {
  const { runId, run, recovery, authority } = args;
  const { withheld, attempt } = recovery;
  const { stop } = recovery;
  // A stop is tried again wherever the run stands now: it can be recorded already, and nobody was told.
  if (stop) {
    const attemptId = attempt?.executionAttemptId ?? null;
    return recordStopOrTryLater({ runId, attemptId, attemptGeneration: stop.attemptGeneration, holdPark: args.park, holdChain: args.chain },
      () => recordStopLater({ run: { id: runId, orgId: run.orgId }, stop, attemptId, authority: authority! }));
  }
  // cinatra#6469: the end belongs to one attempt, and both writes below carry it. A run that waits is still at that end when
  // it waits at the same task in the same attempt: a delivery put it back there (`releaseClaimedRun`).
  const waits = run.status === "pending_approval" && attempt?.a2aTaskId !== undefined
    && run.a2aTaskId === attempt.a2aTaskId && (run.executionAttemptId ?? null) === attempt.executionAttemptId;
  if (attempt && run.status !== "running" && !waits) {
    console.log(`[produced-review-hold] run=${runId} is ${run.status} now — the later try of its attempt has nothing to do`);
    return;
  }
  const fence = !attempt ? {}
    : waits ? { waitGeneration: run.pauseGeneration }
    : attempt.a2aTaskId !== undefined ? { resumeLeg: { a2aTaskId: attempt.a2aTaskId, executionAttemptId: attempt.executionAttemptId } }
    : { runningAttempt: attempt.executionAttemptId ?? "" };
  if (
    await producedReviewHoldsRun({
      runId,
      orgId: run.orgId,
      fromStatus: run.status,
      // The payload the failed attempt was withholding, when it could travel.
      // Empty ⇒ the park keeps the row's OWN step results (see `parkRun`), which
      // is the most that survived.
      stepResults: recovery.stepResults ?? [],
      withheld,
      authority,
      attempt,
      ...fence,
      where: "hold recovery",
      holdPark: args.park,
      holdChain: args.chain,
    })
  ) {
    console.log(`[produced-review-hold] run=${runId} recovery recorded the hold`);
    return;
  }
  // Nothing holds the run, so the terminal write the previous attempt never made
  // is owed now — with its payload and, on the success edge, its derivation
  // capture, exactly as the original transition would have carried them.
  //
  // The CAS comes FIRST and the announcement only after it LANDS: a terminal
  // event published ahead of the write would tell every client the run ended
  // even when a concurrent stop or release owned the row. That is the order
  // every other terminal path here uses.
  let transitioned = true;
  await transitionRunStatus(
    runId,
    run.status,
    withheld.status,
    {
      ...(withheld.error !== undefined ? { error: withheld.error } : {}),
      ...(recovery.stepResults ? { stepResults: recovery.stepResults } : {}),
      ...(withheld.status === "completed" ? { completedAt: new Date() } : {}),
      ...(withheld.status === "completed" && withheld.derivationOutbox
        ? { derivationOutbox: withheld.derivationOutbox }
        : {}),
      ...fence,
    },
    authority,
  ).catch((e) => {
    if (e instanceof RunTransitionError && e.code === "stale_from_status") {
      transitioned = false;
      console.log(
        `[produced-review-hold] run=${runId} left ${run.status} concurrently — recovery announces nothing`,
      );
      return;
    }
    throw e;
  });
  if (!transitioned) return;
  // The terminal-success tail, in the order the immediate edge takes it: the
  // unbound-output derivation enqueue for a capture that committed with the CAS,
  // then the announcement, then the autosave sidecar. A recovery that stopped at
  // the announcement would land a run that is terminal but missing the sidecars
  // every other run of the same verdict gets — the derivation waits on the sweep
  // instead of the one-shot job, and the autosave, which has no sweep behind it,
  // never happens at all.
  if (withheld.status === "completed" && withheld.derivationOutbox) {
    try {
      const { enqueueBackgroundJob } = await import("@/lib/background-jobs");
      const { BACKGROUND_JOB_NAMES } = await import("@/lib/background-jobs-names");
      await enqueueBackgroundJob(
        BACKGROUND_JOB_NAMES.UNBOUND_OUTPUT_DERIVE,
        { runId, orgId: run.orgId },
        {
          attempts: 3,
          backoff: { type: "exponential", delay: 5_000 },
          jobId: `unbound-output-derive__${runId}`,
          inheritActorContext: false,
        },
      );
    } catch (e) {
      console.warn(
        `[unbound-output] derive enqueue threw for run=${runId} (outbox persisted; sweep backstops):`,
        e instanceof Error ? e.message : e,
      );
    }
  }
  await Promise.resolve(
    publishAgUiEvent(
      runId,
      (withheld.status === "completed"
        ? { type: "RUN_FINISHED", threadId: runId, runId, status: "completed", timestamp: Date.now() }
        : {
            type: "RUN_ERROR",
            threadId: runId,
            runId,
            message: withheld.error ?? "the run ended without recording its result",
            timestamp: Date.now(),
          }) as never,
    ),
  ).catch(() => undefined);
  if (withheld.status === "completed") {
    runSkillAutosaveOnRunCompletion(runId).catch((e) => {
      console.warn(`[skill-autosave] autosave failed, run=${runId}`, e);
    });
  }
  console.log(
    `[produced-review-hold] run=${runId} recovery performed the withheld ${withheld.status} write`,
  );
}

/**
 * Tells the run's log that the run failed. A run without this end shows as running on every later page load.
 *
 * cinatra#6469: on a first dispatch (`attemptGeneration`) a run that a retry has set back since is told nothing, also
 * when this worker has just written the failure: a retry can start the run again before the announcement. The generation
 * is read right before it. When it cannot be read, nothing is told: the run may belong to a new attempt. Never throws.
 */
async function announceFailedEnd(args: {
  runId: string;
  error: string;
  attemptGeneration?: number;
  /** The leg a resume claimed: a run that was stopped meanwhile, or runs under another attempt, has not failed here. */
  resumeLeg?: ResumeGateIdentity;
}): Promise<void> {
  const { runId, error, attemptGeneration, resumeLeg } = args;
  if (attemptGeneration !== undefined) {
    const now = await readAgentRunById(runId).catch(() => null);
    if (!now || (now.resetGeneration ?? 0) !== attemptGeneration) return;
  } else if (resumeLeg) {
    const now = await readAgentRunById(runId).catch(() => null);
    if (now && (now.status === "stopped" || (now.executionAttemptId ?? null) !== resumeLeg.executionAttemptId)) return;
  }
  try {
    await publishAgUiEvent(runId, { type: "RUN_ERROR", threadId: runId, runId, message: error, timestamp: Date.now() } as never);
  } catch {
    /* best effort, as every publish: the log changes nothing about the run's own row */
  }
}

/**
 * Land a WayFlow DISPATCH failure — the transport never delivered the task, or
 * `handleWayflowTaskState` itself threw — asking the review question first.
 *
 * cinatra#3007: `sendTask` is BLOCKING and the flow runs inside it, calling back
 * into cinatra as it goes, so a transport failure can arrive AFTER the flow has
 * already written an artifact. That output opens a review exactly as a completed
 * run's does, and `failed` is just as terminal as `completed`. So this edge asks
 * the same question at the same moment as the others: a held run announces no
 * end, because it has not reached one.
 *
 * cinatra#6469: the failure belongs to the generation of the run that sent (`attemptGeneration`): both writes carry it.
 * A run that a retry has set back since keeps its status, and its log is told nothing.
 */
export async function failRunOnWayflowDispatchError(args: {
  runId: string;
  orgId: string;
  runError: string;
  authority: OrgWriteAuthority | undefined;
  attemptGeneration?: number;
  /** The attempt whose end this is: a later try of it names it. */
  attempt?: OwingAttempt;
}): Promise<void> {
  const { runId, orgId, runError, authority, attemptGeneration } = args;
  const fence = attemptGeneration !== undefined ? { attemptGeneration } : {};
  if (
    await producedReviewHoldsRun({
      runId,
      orgId,
      fromStatus: "running",
      stepResults: [],
      withheld: { status: "failed", error: runError },
      authority,
      ...fence,
      attempt: args.attempt,
      where: "wayflow dispatch",
    })
  ) {
    return;
  }
  try {
    await transitionRunStatus(runId, "running", "failed", { error: runError, ...fence }, authority);
  } catch (e) {
    if (!(e instanceof RunTransitionError && e.code === "stale_from_status")) throw e;
    // The run left `running` meanwhile. A run at this generation (a stopped one) still gets the end of its log.
  }
  // Terminal-consistency for the durable AG-UI log (cinatra#809): RUN_STARTED was published before sendTask, so a
  // failed dispatch publishes RUN_ERROR as well.
  await announceFailedEnd({ runId, error: runError, ...fence });
}

export async function finalizeExternalA2ARun(args: {
  authority: OrgWriteAuthority | undefined;
  runId: string;
  run: AgentRunRecord;
  /** The remote task id this run proxied — mirrors `a2aTaskId` in the WayFlow payload. */
  externalTaskId: string;
  /**
   * The stream's merged artifact DATA parts — the external analogue of the
   * WayFlow EndNode sentinel. `null` when the stream carried no data part, and
   * `null` when it did not complete cleanly at all.
   */
  structuredOutputs: Record<string, unknown> | null;
  /**
   * The LAST task state the remote announced. A clean stream end is not evidence
   * of success, so only a positively observed `completed` admits the
   * success-only materialization pass (see the SUCCESS-ONLY note above).
   */
  lastRemoteState: string;
  /**
   * False when the proxy ended on a timeout / stream error. Two consequences:
   * the success-only materialization pass is skipped (a broken stream produced
   * no verdict-worthy success, and its DB verdict is deliberately unchanged from
   * before #2497), and the proxy — which has ALREADY put RUN_ERROR on the panel
   * — keeps terminal AG-UI ownership, so this function emits NO terminal event
   * and can never double-announce a run's end.
   */
  streamCompletedCleanly: boolean;
}): Promise<void> {
  const { runId, run, externalTaskId, structuredOutputs, authority } = args;

  const remoteSucceeded =
    args.streamCompletedCleanly &&
    args.lastRemoteState.toLowerCase() === EXTERNAL_A2A_SUCCESS_STATE;

  // Dynamic import keeps the host artifact stack out of this module's static
  // graph (same posture as the WayFlow branch and the nango-system import).
  // `materializeRunArtifacts` never throws by contract; the catch is
  // defense-in-depth and its synthetic outcome is fatal, as on the WayFlow path.
  let artifactMaterializations: Array<Record<string, unknown>> = [];
  if (!remoteSucceeded) {
    console.warn(
      `[external-a2a] run=${runId} did not reach a positively observed remote "completed" (clean stream: ${args.streamCompletedCleanly}, last remote state: "${args.lastRemoteState}") — skipping artifact materialization (a run that did not succeed owes no artifact)`,
    );
  } else {
    try {
      const { materializeRunArtifacts } = await import(
        "@/lib/artifacts/run-artifact-materializer"
      );
      artifactMaterializations = (await materializeRunArtifacts({
        runId,
        orgId: run.orgId,
        templateId: run.templateId,
        packageVersion: run.packageVersion,
        createdBy: run.runBy,
        endNodeOutputs: structuredOutputs,
      })) as unknown as Array<Record<string, unknown>>;
    } catch (err) {
      console.warn(
        `[artifact-materializer] run=${runId} (external-a2a) materialization pass threw (the run fails honestly):`,
        err instanceof Error ? err.message : err,
      );
      artifactMaterializations = [
        {
          ok: false,
          outputId: "(materializer)",
          nodeId: null,
          extension: null,
          error: `materialization pass failed: ${err instanceof Error ? err.message : String(err)}`,
        },
      ];
    }
  }

  // Partition: a wholesale binding-resolution failure the materializer
  // POSITIVELY classified as `package-not-found` is the "this peer has no cinatra
  // package" signal on this path (rationale above) — logged, dropped, never
  // fatal. Every other `ok:false`, including `unavailable`, is recorded AND
  // load-bearing.
  const recordedOutcomes: Array<Record<string, unknown>> = [];
  for (const outcome of artifactMaterializations) {
    if (outcome.ok !== true && outcome.bindingResolution === "package-not-found") {
      console.warn(
        `[external-a2a] run=${runId} template package is not published (treated as "declares no bindings"; no artifact materialized): ${String(outcome.error)}`,
      );
      continue;
    }
    if (outcome.ok !== true) {
      console.warn(
        `[artifact-materializer] run=${runId} (external-a2a) output=${String(outcome.outputId)} extension=${String(outcome.extension ?? "?")} failed: ${String(outcome.error)}`,
      );
    }
    recordedOutcomes.push(outcome);
  }
  const materializationFailures = recordedOutcomes.filter((outcome) => outcome.ok !== true);

  // The ONE terminal stepResults payload — identical on the success and the
  // failure edge, so a failed run keeps every bit of evidence a green one would
  // have carried. ABSENT when there is nothing to record, which is the steady
  // state for a non-cinatra external peer: that run's terminal write stays
  // byte-identical to today's (`undefined` meta).
  const terminalStepResults =
    recordedOutcomes.length > 0
      ? [
          {
            kind: "external_a2a_response",
            a2aTaskId: externalTaskId,
            ...(structuredOutputs !== null ? { output_data: structuredOutputs } : {}),
            artifact_materializations: recordedOutcomes,
          },
        ]
      : undefined;

  const materializationError =
    materializationFailures.length > 0
      ? describeMaterializationFailure(materializationFailures, recordedOutcomes.length)
      : null;

  // cinatra#3007 — the review moment comes before the terminal status; see
  // `producedReviewHoldsRun`. The artifacts this run produced were written
  // above, and whether one of them opens a review is decided HERE, before either
  // terminal edge.
  if (
    await producedReviewHoldsRun({
      runId,
      orgId: run.orgId,
      fromStatus: "running",
      stepResults: terminalStepResults ?? [],
      withheld:
        materializationError !== null
          ? { status: "failed", error: materializationError }
          : { status: "completed" },
      authority,
      where: "external-a2a",
    })
  ) {
    return;
  }

  if (materializationError !== null) {
    const error = materializationError;
    let failedTransitioned = true;
    await transitionRunStatus(
      runId,
      "running",
      "failed",
      { error, ...(terminalStepResults ? { stepResults: terminalStepResults } : {}) },
      authority,
    ).catch((err) => {
      // stale_from_status: a concurrent stop/cancel already moved the row;
      // skip RUN_ERROR so the UI reflects the DB winner, not us.
      if (err instanceof RunTransitionError && err.code === "stale_from_status") {
        failedTransitioned = false;
        console.log(
          `[external-a2a] run ${runId} no longer running — skipping running→failed transition`,
        );
        return;
      }
      throw err;
    });
    // Terminal AG-UI ownership is ours ONLY on the clean-stream path; on a
    // broken stream the proxy already published its own RUN_ERROR and a second
    // one would double-announce the run's end. (Unreachable today — a broken
    // stream never materializes — but the gate keeps the two events one-to-one
    // whatever the materialization path later becomes.)
    if (!failedTransitioned || !args.streamCompletedCleanly) return;
    await Promise.resolve(
      publishAgUiEvent(runId, {
        type: "RUN_ERROR",
        threadId: runId,
        runId,
        message: error,
        timestamp: Date.now(),
      } as never),
    ).catch(() => undefined);
    return;
  }

  // Only swallow stale_from_status (benign race where a concurrent cancel has
  // already moved the run off "running"). illegal_transition or any other error
  // must surface so future refactor bugs are caught at test/CI time.
  let transitioned = true;
  await transitionRunStatus(
    runId,
    "running",
    "completed",
    terminalStepResults ? { stepResults: terminalStepResults } : undefined,
    authority,
  ).catch((err) => {
    if (err instanceof RunTransitionError && err.code === "stale_from_status") {
      transitioned = false;
      console.log(
        `[external-a2a] run ${runId} no longer running — skipping running→completed transition`,
      );
      return;
    }
    throw err;
  });
  if (!transitioned || !args.streamCompletedCleanly) return;
  // The terminal AG-UI signal the proxy deferred to us — emitted only now that
  // the `completed` CAS is won and the materialization gate passed.
  await Promise.resolve(
    publishAgUiEvent(runId, {
      type: "RUN_FINISHED",
      threadId: runId,
      runId,
      status: "completed",
      timestamp: Date.now(),
    } as never),
  ).catch(() => undefined);
}

// ---------------------------------------------------------------------------
// WayFlow HITL step tracker (Redis-backed)
// Persists the ordered list of WayFlow task IDs per run in Redis so the gate
// index survives Next.js hot-reloads and server restarts. A module-level Map
// resets to empty when execution.ts is reloaded between the
// initial BullMQ dispatch and the Next.js server-action approval, causing
// idx=0 for every resume and the setup-form to re-appear instead of advancing.
// ---------------------------------------------------------------------------

// #824: a context ask is told by the full context-selector signature of its
// parsed output (isContextSelectorInterruptPayload, orchestrator-gate-predicate):
// that exact shape is emitted ONLY by the context-selection-agent's
// emit_context_payload node. Renderer resolution for context gates is driven by
// this shape, NOT by the policy gate index (context steps carry no xRenderer).

async function resolveWayflowXRenderer(
  runId: string,
  taskId: string,
  approvalPolicySteps: Array<{ stepNumber?: number; requiresApproval?: boolean; hitlOwnedBy?: string; xRenderer?: string; gateCount?: number; schema?: Record<string, unknown>; inputMessageSchema?: Record<string, unknown>; skipLlm?: boolean; firesRendererGate?: boolean; artifactReviewTargetsInput?: string; surfaceGateInputKeys?: unknown }>,
  gateNode: string | null,
): Promise<{ xRenderer: string; stepNumber: number | null; schema: Record<string, unknown> | null; artifactReviewTargetsInput: string | null; surfaceGateInputKeys: string[] | null }> {
  const fallback = SCHEMA_FIELD_FALLBACK_RENDERER_ID;
  // cinatra#4457 — a gate the walk below cannot pin to one step withholds every
  // key that any step lists (null: a list is unreadable, every run input).
  const unpinnedKeys = (): string[] | null => readTemplateGateKeys(approvalPolicySteps);
  // All WayFlow-gated steps ordered by appearance: both self-owned (orchestrator
  // InputMessageNode gates) and child-agent steps. Steps without xRenderer still
  // advance the accumulator correctly (e.g. email-reviewer with no approval gate).
  //
  // Exclude the Inputs setup-loop step (skipLlm:true) from the
  // WayFlow gate index. That step is handled by Cinatra's setup-* synthetic
  // reviewTaskId BEFORE WayFlow ever runs the orchestrator. Counting it here
  // shifted every subsequent step by one, so trigger-agent:configure /
  // reviewer-agent:output renderers fell back to schema-field-fallback in
  // orchestrators with required StartNode inputs (multi-subflow agents with a
  // setup-loop URL gate). Single-AgentNode agents (no orchestrator steps) were
  // unaffected. The skipLlm:true flag is the canonical marker for the pre-
  // WayFlow Inputs gate (oas-compiler.ts:1148-1156, 1234-1235).
  //
  // Only count childSteps that declare an xRenderer.
  // A WayFlow gate-index slot exists for a step IFF that step fires a
  // UI-bearing HITL gate at runtime. The canonical marker is `xRenderer`
  // on the compiled policy step. Steps WITHOUT xRenderer fall into one
  // of two categories that must NOT consume a gate slot:
  //   (a) Child subflows that don't fire HITL at all (e.g. an inline
  //       FlowNode whose `url` is DFE-fed so there is no setup-loop, and
  //       whose only LLM step is an AgentNode which doesn't pause).
  //   (b) The pre-WayFlow Inputs setup-loop step (stepNumber:0 +
  //       skipLlm:true) — uses synthetic `setup-<runId>` reviewTaskIds
  //       and never reaches this walker.
  // Including either shifted the renderer-to-gate mapping by one and
  // misrouted reviewer-agent:output in multi-subflow orchestrators to
  // the schema-field-fallback. This filter
  // subsumes the prior setup-loop and gate-index logic — xRenderer is
  // strictly tighter than (hitlOwnedBy ∈ {childAgent, self}) ∨
  // (xRenderer set) and excludes the Inputs gate implicitly.
  // #839: also exclude metadata-only PHANTOM gateSteps (a FlowNode review
  // gateStep whose subflow fires no non-context runtime pause — compiler-stamped
  // firesRendererGate:false). They carry an xRenderer for the stepper but never
  // produce a runtime interrupt, so counting them shifts the real reviewer gate
  // (blog-pipeline's idea_selection_gate) onto a phantom's null schema. Shared
  // predicate keeps this walk in lockstep with run-actions + instance-screens.
  const childSteps = approvalPolicySteps.filter(stepFiresRendererGate);
  if (childSteps.length === 0) return { xRenderer: fallback, stepNumber: null, schema: null, artifactReviewTargetsInput: null, surfaceGateInputKeys: unpinnedKeys() };

  // #1625 — SINGLE-RENDERER-GATE SHORT-CIRCUIT (contract (1)).
  // When the flow has EXACTLY ONE xRenderer-bearing gate, resolution is
  // unambiguous: there is only one renderer any gate interrupt can possibly
  // resolve to, so we SHORT-CIRCUIT past the positional renderer-gate index
  // entirely. This is what makes a REPEAT visit of a re-entrant gate resolve to
  // the SAME renderer (the exact regression this contract exists for): a fresh
  // taskId per interrupt would otherwise append and grow the positional index
  // (getOrAddWayflowRendererGateIndex) past `childSteps.length`, exhausting the
  // walk below and falling to the schema-field fallback on the 2nd+ visit. The
  // short-circuit also closes two further holes for this agent class:
  //   • the 7-day renderer-gate-list TTL (GATE_SEQUENCE_TTL_S): a post-expiry
  //     repeat can no longer re-key to index 0 and mis-select, because the index
  //     is not consulted at all;
  //   • a Redis fault: the reverse-map write below is best-effort, so the sole
  //     renderer resolves even when Redis is unavailable (never `fallback`).
  // In a MULTI-gate flow a repeat visit keeps its place through the node the
  // runtime signed for the pause (`gateNode`, cinatra#6050).
  if (childSteps.length === 1) {
    const step = childSteps[0]!;
    // Keep the task→run reverse-map current so the resume lookup still resolves
    // this interrupt's run — but a Redis fault must NOT block resolving the sole
    // renderer (the whole point of the short-circuit is Redis-independence).
    try {
      await rememberWayflowGateTask(runId, taskId);
    } catch {
      /* best-effort: the sole-gate resolution below is independent of Redis. */
    }
    return {
      xRenderer: typeof step.xRenderer === "string" ? step.xRenderer : fallback,
      stepNumber: typeof step.stepNumber === "number" ? step.stepNumber : null,
      schema: pausedStepSchema(step),
      artifactReviewTargetsInput:
        typeof step.artifactReviewTargetsInput === "string" ? step.artifactReviewTargetsInput : null,
      surfaceGateInputKeys: readStoredKeyList(step.surfaceGateInputKeys),
    };
  }

  // Redis-backed index: survives hot-reloads and restarts unlike a module-level
  // Map that can reset between the BullMQ dispatch and server-action approval.
  // #824: index into the RENDERER-gate sequence (excludes context-selection
  // gates, which are resolved by payload shape and never consume a policy slot),
  // so this stays aligned with `childSteps` even when context gates interleave.
  const idx = await getOrAddWayflowRendererGateIndex(runId, taskId, gateNode ?? undefined);

  // gateCount tells the resolver how many orchestrator-level input-required events
  // a single approval step spans.
  //
  // Default gateCount by hitlOwnedBy:
  //   "self"       = InputMessageNode directly in the orchestrator → exactly 1 event.
  //   "childAgent" = child agent owns its own HITL via internal approval_gate → exactly 1 event
  //                  (the child's interrupt propagates up; the outer FlowNode must have
  //                  requiresApproval=false so no second orchestrator-level gate is added).
  // Steps can override gateCount explicitly (e.g. split child gates into separate steps).
  let accumulated = 0;
  for (const step of childSteps) {
    const defaultGateCount = 1;
    const gateCount = typeof step.gateCount === "number" ? step.gateCount : defaultGateCount;
    if (idx < accumulated + gateCount) {
      const xRenderer = typeof step.xRenderer === "string" ? step.xRenderer : fallback;
      return {
        xRenderer,
        stepNumber: typeof step.stepNumber === "number" ? step.stepNumber : null,
        schema: pausedStepSchema(step),
        artifactReviewTargetsInput:
          typeof step.artifactReviewTargetsInput === "string" ? step.artifactReviewTargetsInput : null,
        surfaceGateInputKeys: readStoredKeyList(step.surfaceGateInputKeys),
      };
    }
    accumulated += gateCount;
  }
  return { xRenderer: fallback, stepNumber: null, schema: null, artifactReviewTargetsInput: null, surfaceGateInputKeys: unpinnedKeys() };
}

// ---------------------------------------------------------------------------
// handleWayflowTaskState
//
// Single source of truth for triaging a WayFlow A2A Task response. Used by
// THREE call sites:
//   1. Initial dispatch in runAgentBuilderExecutionJob (this file)
//   2. Resume via approveReviewTaskInternal (review-task-actions.ts:242)
//   3. Resume via agent_run_resume MCP handler (mcp/handlers.ts:631)
//
// The state machine MUST stay identical across the three sites — drift was
// the root cause of the recurring multi-gate HITL drop bug. The fix is one
// helper, one source of truth.
//
// The fromStatus parameter is EXPLICIT (not derived from run.status) because
// the in-memory `run` object loaded at line 137 is never reassigned — its
// `status` field is stale ("queued") by the time the initial-dispatch path
// reaches this helper. Each call site passes the literal status it KNOWS the
// DB row is in:
//   - initial dispatch (this file) → "running"
//   - review-task-actions resume   → "running" — cinatra#3423: that road CLAIMS
//     the gate with ONE conditional `pending_approval -> running` transition
//     before it records or dispatches anything, so the row has already left
//     `pending_approval` by the time the task comes back. The handler is told
//     where the run ACTUALLY is, and every edge it needs out of `running` — to
//     `pending_approval` for the next gate, to `completed`, `failed` or
//     `waiting_trigger` — the state machine already carries.
//   - mcp/handlers resume          → "running" — that road (run-resume-under-claim.ts)
//     claims the pause and fences it (cinatra#4245), the fence bound to the
//     gate's a2a task and execution attempt (cinatra#3745), before it records
//     or sends, and passes the gate as `claimedGate` and its token as
//     `pauseClaimToken`, so the answer is applied only while the run holds both.
//
// Same-status short-circuit: when fromStatus === target, return without
// calling transitionRunStatus. The pair pending_approval -> pending_approval
// is NOT in LEGAL_TRANSITIONS (store.ts:995-1024); calling transitionRunStatus
// with that pair would throw RunTransitionError code="illegal_transition"
// which is NOT swallowable. The short-circuit is what makes multi-gate
// resumes work.
//
// WHY a short-circuit and not a swallowable error code: same-status is a
// no-op in our domain, not an error. Modeling no-ops as exceptions to be
// caught is a smell; pushing the multi-gate idempotency concern down into
// store.ts (the canonical state-machine owner) would couple it to WayFlow
// semantics. The boundary check is local, explicit, and trivially testable.
//
// Related state-machine fixes:
//   - store.ts:LEGAL_TRANSITIONS includes pending_approval->completed
//     so the resume terminal-success path (covered in handle-wayflow-task-state.test.ts)
//     can transition without throwing illegal_transition.
//   - store.ts:updateAgentRunA2ATaskId is an unconditional
//     overwrite so the resync below actually works (was first-writer-wins).
//
// RunTransitionError codes (run-status.ts RunTransitionError): "illegal_transition",
// "stale_from_status" and "resume_intent_lease_lost" — only "stale_from_status"
// is swallowed here.
//
// State machine (canonical):
//   - input-required → re-emit INTERRUPT, transition to pending_approval (skipped on resume)
//   - failed         → emit RUN_ERROR, transition to failed
//   - other (completed) → emit TEXT_MESSAGE_*, persist stepResults, RUN_FINISHED, transition to completed
// ---------------------------------------------------------------------------
export type HandleWayflowTaskStateArgs = {
  runId: string;
  run: AgentRunRecord;
  fromStatus: AgentRunStatus;
  /** cinatra#4245: the claim token of a resume's send; see the resync below. */
  pauseClaimToken?: string;
  /** cinatra#5961: called when the answer carried a valid segment receipt whose write failed. */
  onSegmentReceiptNotStored?: () => void;
  /** cinatra#6074: called when the answer was not applied: the run no longer holds this sender's claim. */
  onAnswerNotApplied?: () => void;
  /** cinatra#6469: called once when the run reports its stop for held calls, in this answer or in the one that follows a waived
   *  review: what became of it. No caller reads that from the answer it handed over. */
  onStopForHeldCalls?: (became: HeldCallsStopOutcome) => void;
  /** cinatra#6469: called when the answer to a first dispatch was not applied: a retry has set the run back since it sent. */
  onAnswerFromBeforeRetry?: () => void;
  /**
   * cinatra#1939 wave 2 (§2d) — the org-write authority grounding this handler's
   * internal transitions (→pending_approval / →failed / →completed). Each of the
   * 3 callers supplies its own: the worker (execution.ts) supplies the SYSTEM
   * dispatch authority; the two RESUME callers (review-task-actions.ts,
   * mcp/handlers.ts) supply the RESUMING PRINCIPAL's authority (D-OBO-RESUME),
   * NEVER the frame's own RUN authority — a lifecycle-driving resume can move a
   * run forward (→pending_approval = run.execute), which a run's own OBO
   * authority must never hold.
   */
  authority: OrgWriteAuthority;
  // The `task` shape intentionally accepts WayFlow's @a2a-js/sdk `Task` type
  // (status.message.parts is a discriminated union of TextPart | DataPart | FilePart;
  // history.parts is the same union). We narrow at access time inside the helper
  // rather than constraining the signature, so all three call sites can pass `Task`
  // directly without unsafe casts. Using `unknown` for parts forces internal narrowing.
  task: {
    id: string;
    contextId?: string | null;
    status?: { state?: string; message?: { parts?: readonly unknown[] } };
    history?: ReadonlyArray<{ role?: string; parts?: readonly unknown[] }>;
    metadata?: unknown;
  };
  /**
   * cinatra#3745: the gate a resume CLAIMED before it sent (its a2a task and
   * execution attempt; the MCP resume passes it). The answer is then applied
   * only while the run is still `running` at that claim (bindResumeLegToTask),
   * and every edge below carries the leg in its CAS (`resumeLeg`). Absent on
   * every other road.
   */
  claimedGate?: ResumeGateIdentity;
  /** cinatra#6469: called each time the run took an answer that is bound to its attempt, with that attempt and the task it took.
   *  A step whose review is waived takes the next answer inside this handling. */
  onAnswerTaken?: (attempt: OwingAttempt) => void;
  /**
   * cinatra#6532: present ONLY on the worker's first dispatch (and the waiver's
   * own resume from it): the execution attempt that dispatch bound. A declared
   * review step the organization's policy waives passes on this road alone,
   * resumed under this attempt. Every other road (a resumed leg, the review-gate
   * resume delivery and its replays, any recovery) leaves it absent, so a waived
   * step there stops at the ordinary human gate as before.
   */
  reviewWaiver?: { executionAttemptId: string };
  /**
   * cinatra#6469: present ONLY on the worker's first dispatch: the reset generation the run had when it sent. The answer
   * is then applied only while no retry has set the run back (bindDispatchAnswer), and every edge below carries it.
   */
  attemptGeneration?: number;
  /** cinatra#6469: the leg the answer belongs to. Every road that read `run` before that leg began names it here. */
  leg?: number;
  /** cinatra#6469: the execution attempt a first dispatch named to the runtime. */
  attemptId?: string;
};

/** The anchor version this build vouches for. Copy of
 *  `LAUNCH_SCOPE_ANCHOR_VERSION`. */
const LAUNCH_SCOPE_ANCHOR_VERSION = 1;

/** The reserved id no scope may use. Copy of `WORKSPACE_SCOPE_SENTINEL`. */
const WORKSPACE_SCOPE_SENTINEL = "__workspace__";

/** The query name that carries the run detail's open step. Copy of
 *  `RUN_STEP_QUERY_KEY`. */
const RUN_STEP_QUERY_KEY = "step";

/**
 * THE RUN'S ADDRESS WITH ONE STEP OPEN, which is what a review's address IS
 * (cinatra#3693). Verbatim copy of `src/lib/agent-url.ts`'s `buildRunStepPath`.
 *
 * The ratified drawing gives a review no page: "a pending review renders the
 * review gate in the run detail, under the same rail, never as a standalone
 * document", and "there is no review page view outside the run's route". So a
 * reader sent to one review is sent to the RUN, with the gate's own rail
 * selection named on the address, and the run detail opens there on first
 * render.
 */
function buildRunStepPathCopy(runPath: string, step: string): string {
  return `${runPath}?${RUN_STEP_QUERY_KEY}=${encodeURIComponent(step)}`;
}

/** The rail's selection key for one of a run's review gates. Copy of
 *  `runReviewGateStepKey` (`packages/agents/src/run-surface-rail-step.ts`). */
function runReviewGateStepKeyCopy(reviewTaskId: string): string {
  return `review:${reviewTaskId}`;
}

/** The scope base each anchor kind addresses. Copy of
 *  `launchScopeAnchorBase`'s four-kind map. The `user` kind is FLAT BY DESIGN:
 *  `/personal` means "mine" to whoever reads it, so it is not an address. */
const LAUNCH_SCOPE_ANCHOR_BASE: Readonly<Record<string, ((id: string) => string) | null>> = {
  workspace: () => "/workspace",
  organization: (id) => `/organizations/${encodeURIComponent(id)}`,
  team: (id) => `/teams/${encodeURIComponent(id)}`,
  project: (id) => `/projects/${encodeURIComponent(id)}`,
  user: null,
};

/**
 * The scope base a stored anchor addresses, or `null` for a flat run. That is
 * both the personal anchor's answer and the answer for every payload this
 * build cannot vouch for. Verbatim copy of the host's
 * `launchScopeAnchorBase(parseLaunchScopeAnchor(raw))`, decoder included.
 *
 * Exported for the agreement test only; every caller here goes through
 * `buildAgentInstancePath`.
 */
export function launchScopeAnchorBaseCopy(raw: unknown): string | null {
  if (raw == null) return null;
  let value: unknown = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value) as unknown;
    } catch {
      return null;
    }
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  if (obj.v !== LAUNCH_SCOPE_ANCHOR_VERSION) return null;
  if (typeof obj.kind !== "string") return null;
  if (!Object.prototype.hasOwnProperty.call(LAUNCH_SCOPE_ANCHOR_BASE, obj.kind)) return null;
  const base = LAUNCH_SCOPE_ANCHOR_BASE[obj.kind];
  if (obj.kind === "workspace") {
    // The union's workspace arm has NO `id` field, so a payload that carries
    // the key at all, `null` included, is one no mint can have produced.
    return Object.prototype.hasOwnProperty.call(obj, "id") ? null : base!("");
  }
  if (typeof obj.id !== "string") return null;
  const id = obj.id.trim();
  if (id.length === 0 || id === WORKSPACE_SCOPE_SENTINEL) return null;
  return base ? base(id) : null;
}

/**
 * Build the run's canonical `/agents/{vendor}/{pkg}/{runId}` base path from a
 * scoped package name, UNDER THE SCOPE BASE ITS ANCHOR NAMES (cinatra#3693).
 * A VERBATIM copy of `src/lib/agent-url.ts`'s `buildAgentInstancePath` (zero
 * deps), inlined so the universally-reachable execution path grows no new
 * first-party module edge (the route-graph ratchet guards this hot path),
 * mirroring the same duplication precedent in
 * packages/notifications/src/agent-run-href.ts.
 *
 * THE INTERRUPT'S ADDRESS IS THE RUN'S OWN HOME. Before this, a gate on a run
 * launched from a scope emitted the BARE address, so the reader it notified was
 * carried out of the scope with nothing said. The anchor is the run's immutable
 * record of where it was launched from, so it decides the base. A run with no
 * anchor keeps the bare address, unchanged.
 *
 * The copied rule above is the host decoder's, FAIL-CLOSED arms included, and
 * its agreement with the host's originals, and with the identical copy in
 * packages/notifications, is pinned by
 * `src/lib/__tests__/launch-scope-copies-agree-3693.test.ts`.
 */
function buildReviewRunBasePath(
  agentPackageName: string,
  instanceId: string,
  launchScopeAnchor?: unknown,
): string {
  const base = launchScopeAnchorBaseCopy(launchScopeAnchor) ?? "";
  const match = agentPackageName.match(/^@([^/]+)\/(.+)$/);
  if (match) return `${base}/agents/${match[1]}/${match[2]}/${instanceId}`;
  return `${base}/agents/${agentPackageName}/${instanceId}`;
}

/**
 * THE TEXT THE RUN'S RECEIPT IS WRITTEN FROM (cinatra#3002, fix leg 1).
 *
 * The terminal handler's `finalText` reads the LAST agent message only, and
 * everything it feeds keeps that exact meaning: the parsed terminal output, the
 * unbound-output derivation capture, and the AG-UI text frames are all about
 * the run's last word.
 *
 * The RECEIPT asks a different question — what text did this run produce that a
 * reader can be pointed at? — and the first proof round measured the difference
 * on a real completed run: an artifact-producing run's declared outputs travel
 * as DataParts, so its last agent message carries no text at all, `finalText`
 * came out empty, and the run finished with ZERO transcript rows. That is the
 * blank page under a completion card this issue closes, surviving on the path
 * the graded run took. So the receipt reads back through the run's own history
 * for the last agent message that CARRIES text.
 *
 * A run with no text anywhere still writes nothing. Its evidence is the
 * artifacts it wrote, not a transcript, and inventing a row for it would be the
 * same lie pointed the other way.
 */
function lastAgentResponseText(
  history: ReadonlyArray<HistoryMessage> | undefined,
): string {
  if (!history) return "";
  // THE SEARCH IS BOUNDED TO THE RUN'S LAST TURN. Reading back through the WHOLE
  // history would answer a different question again: a run that asked the user
  // something mid-flight and then finished on a data-only message would have the
  // QUESTION written as its answer, and an artifact-only run whose earlier turn
  // happened to carry text would get an invented receipt after all — the guard
  // below defeated by the scan above it. So the scan starts after the last user
  // message: everything from there on is the run's reply to what it was last
  // asked, and nothing before it can be mistaken for that reply.
  let turnStart = 0;
  for (let i = history.length - 1; i >= 0; i -= 1) {
    if (history[i]?.role === "user") {
      turnStart = i + 1;
      break;
    }
  }
  for (let i = history.length - 1; i >= turnStart; i -= 1) {
    const message = history[i];
    if (!message) continue;
    // A2A spec: role is "user" | "agent". Cinatra also emits "assistant". Accept BOTH.
    if (message.role !== "agent" && message.role !== "assistant") continue;
    // Parts arrive from a peer runtime and are typed `unknown` at this boundary
    // on purpose (see the handler's own note). Narrow at access time — a
    // malformed earlier message newly reachable by this scan must not throw and
    // take the run's terminal handling down with it.
    const parts: unknown = message.parts;
    if (!Array.isArray(parts)) continue;
    const text = parts
      .filter(
        (p): p is { kind: string; text: string } =>
          typeof p === "object" &&
          p !== null &&
          (p as { kind?: unknown }).kind === "text" &&
          typeof (p as { text?: unknown }).text === "string",
      )
      .map((p) => p.text)
      .join("");
    if (text.trim().length > 0) return text;
  }
  return "";
}

/**
 * THE RUN'S OWN DECLARED OUTPUT, AS TEXT (cinatra#3002, fix leg 2).
 *
 * The second proof round measured a run that neither of the two sources above
 * can read. `Agent Code Reviewer` executed on the agent runtime, completed, and
 * answered in words — and it finished with ZERO rows in `agent_run_messages`,
 * because its answer never travelled as a TextPart at all. It is a compiled
 * flow whose EndNode declares one output, `findings`, and the runtime hands
 * that value over as the sentinel DataPart this module already extracts into
 * `endNodeOutputs` (and persists as the step result's `output_data`). So
 * `finalText` was empty, the bounded backward scan of the final turn found no
 * text-carrying message either, and the receipt correctly — by its own two
 * rules — wrote nothing. The blank page under the completion card survived on
 * exactly the path the graded run took, one channel further out.
 *
 * This is that third source, and it is the run's OWN DECLARATION rather than a
 * heuristic: whatever the flow's EndNode declares as its output is what the run
 * says it produced.
 *
 * IT READS AN UNAMBIGUOUS DECLARATION ONLY, and the narrowness is the point
 * (convergence finding). A flow that declares SEVERAL things it produced has
 * not produced one body of prose, and picking a string out of that set names
 * the wrong thing as the run's answer. `@cinatra-ai/web-research-agent` is the
 * standing counter-example: its EndNode declares `enrichedRows` (array),
 * `failures` (array), `webChecks` (array) and `extractionNotes` (string). The
 * rows are the run's work and the notes are a diagnostic aside — receipting the
 * notes would put the aside in the transcript and then let the completion card
 * say "its output is in the run transcript below" over it, which is a NEW false
 * claim of exactly the class this issue exists to remove. Same for the media
 * shape `{ transcript, kind }`: `kind` is a label, not the run's words.
 *
 * A single populated string is a candidate for the transcript. It takes
 * precedence over closing words only when its key is the sole declared name.
 * Otherwise runAnswerText uses it only if the final turn has no text.
 *
 * The value is returned with surrounding whitespace trimmed and nothing else
 * changed: no label is invented around it.
 */
function isEmptyDeclaredValue(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === "string") return value.trim().length === 0;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object") return Object.keys(value as object).length === 0;
  return false;
}

export function declaredOutputsResponseText(
  endNodeOutputs: Record<string, unknown> | null,
): string {
  if (!endNodeOutputs) return "";
  const carried = Object.entries(endNodeOutputs).filter(
    ([, value]) => !isEmptyDeclaredValue(value),
  );
  if (carried.length !== 1) return "";
  const [, only] = carried[0];
  return typeof only === "string" ? only.trim() : "";
}

/**
 * With the end node message removed, take the first non-blank answer:
 * 1. The only populated text value if its key matches the sole declared name.
 * 2. The last agent text after the last user message.
 * 3. The only populated output if it is text, even when declarations are unknown.
 * 4. Otherwise return "" and write no receipt.
 *
 * The runtime supplies the declared names because values can be left out.
 * Closing words address the reader. Among several outputs, the only
 * populated field may be an ID or a side note.
 */
export function runAnswerText(
  history: ReadonlyArray<HistoryMessage> | undefined,
  endNodeOutputs: Record<string, unknown> | null,
  names: unknown,
): string {
  const declared = declaredOutputsResponseText(endNodeOutputs);
  if (declared && endNodeOutputs && Array.isArray(names) && names.length === 1) {
    const filled = Object.keys(endNodeOutputs).find((key) => !isEmptyDeclaredValue(endNodeOutputs[key]));
    if (names[0] === filled) return declared;
  }
  return lastAgentResponseText(history) || declared;
}

/**
 * cinatra#5961: the handler of the worker's FIRST DISPATCH. `leg` is the number of the execution leg that dispatch
 * started (its `onLegStarted`). Besides that caller only `handleResumedLegTaskState` below uses
 * this function, for the resume roads that record; every other road calls `handleWayflowTaskState` itself and records nothing. When `leg` is present, the answer is final and the handler
 * RETURNS, this records that the leg ended (`recordExecutionLegEnded`); a throw records nothing.
 * A stop for held calls records no end of its leg yet (cinatra#6469).
 */
export async function handleFirstDispatchTaskState(args: HandleWayflowTaskStateArgs & { mayRecordEnd?: () => boolean }): Promise<void> {
  let receiptNotStored = false;
  let fromBeforeRetry = false;
  let atStop = false;
  await handleWayflowTaskState({
    ...args,
    onStopForHeldCalls: (became) => { atStop = true; args.onStopForHeldCalls?.(became); },
    onSegmentReceiptNotStored: () => { receiptNotStored = true; },
    onAnswerFromBeforeRetry: () => { fromBeforeRetry = true; },
  });
  // cinatra#6469: an answer from before a retry records nothing, the end of its leg included.
  if (fromBeforeRetry || atStop) return;
  // cinatra#5961: work whose valid receipt could not be written cannot be claimed by its repair, so this leg did not
  // end with nothing: no end is recorded, and the repair stays open. A receipt that is not valid proves no work and
  // never will, so it does not keep the leg open.
  if (receiptNotStored || args.mayRecordEnd?.() === false) return;
  // cinatra#5961: the end of the HANDLING of the leg (the column comment in ./schema.ts defines it),
  // recorded only when the handler RETURNED on a final answer: every return has written the leg's produced work and
  // decided its status move (a terminal or parked status written, a recorded hold, a compare-and-set lost to another
  // writer). What the handler started without awaiting it is not covered: the skill autosave of a completed run may
  // still save a personal skill after this record; it is no produced work a repair claims. A throw records nothing:
  // an unrecordable hold queued a recovery that still owes the withheld write (and that recovery records nothing
  // either), and any other error leaves a write the caller's catch finishes.
  // The write lands only while the run is still at that leg and no retry has set it back. `recordExecutionLegEnded` never throws.
  if (args.leg !== undefined && taskStateEndsExecutionLeg(args.task.status?.state)) {
    const { recordExecutionLegEnded } = await import("./run-transition");
    await recordExecutionLegEnded({ runId: args.runId, orgId: args.run.orgId, leg: args.leg,
      attemptGeneration: args.attemptGeneration ?? args.run.resetGeneration ?? 0 }, args.authority);
  }
}

/** cinatra#6074: the leg a resume's fence started, and whether the leg before it had recorded its end. */
export type ResumedLeg = { leg: number | undefined; previousLegEnded: boolean };

/**
 * cinatra#6074: the handler of a leg a RESUME started, for the roads on which one handler runs per leg: the resume tool,
 * Continue and the publish card's Allow. One claim wins a pause, its fence starts the leg, and only that claimer sends and
 * handles the answer. The end is recorded as on the first dispatch, and only when
 *   - the leg before it had recorded its own end: a resume keeps the execution attempt, so an earlier leg whose send
 *     failed may still be writing, and this leg's end would hide it;
 *   - the answer was applied: a run that left this sender's claim took nothing from it.
 * The review-gate resume delivery does not use it: a replay of a recorded answer can overlap the first handler.
 */
export async function handleResumedLegTaskState(args: HandleWayflowTaskStateArgs & { resumed: ResumedLeg }): Promise<void> {
  const { resumed, ...handlerArgs } = args;
  let notApplied = false;
  try {
    await handleFirstDispatchTaskState({
      ...handlerArgs,
      // cinatra#5983: the caller learns it too (the resume tool answers with the run's real outcome).
      onAnswerNotApplied: () => { notApplied = true; args.onAnswerNotApplied?.(); },
      leg: resumed.leg,
      mayRecordEnd: () => resumed.previousLegEnded && !notApplied,
    });
  } catch (err) {
    // cinatra#5983: a fenced write of this answer found the run no longer holding this sender's token (it logged what
    // it skipped). Every later write of the answer would be refused the same way, so the answer is not applied and the
    // handling ends here, as when the token check of the resync fails; no end of the leg is recorded.
    if (!isSendFenceLost(err)) throw err;
    args.onAnswerNotApplied?.();
  }
}

/**
 * cinatra#6469: the one place that reads a stop for held calls, for every road that hands over an answer. The stop is recorded
 * for the leg and the attempt the answer belongs to, or the run ends as failed; it is never an ordinary pause. Read is the
 * claim of the last agent message, where the runtime puts it. The caller is told what became of the stop (`onStopForHeldCalls`).
 * What the finished steps handed over is stored first, as at every pause: also when the run ends here or a person has ended it,
 * but not from a late report. An answer whose leg is not known cannot be told from a late one and stores nothing.
 */
async function handleStopForHeldCalls(args: HandleWayflowTaskStateArgs): Promise<void> {
  const { runId, run, fromStatus, task, authority } = args;
  const history = Array.isArray(task.history) ? task.history as ReadonlyArray<GateNodeHistoryMessage> : [];
  // A record read before its leg began carries the number of the leg before, and a stop of that leg would count as late.
  const leg = args.leg ?? (run.status === "running" ? run.executionLeg ?? 0 : null);
  // A first dispatch made its attempt itself: when it names none, none was sent. A resume sent the one it claimed or read.
  const attemptId = args.attemptGeneration !== undefined ? args.attemptId ?? null : args.claimedGate?.executionAttemptId ?? run.executionAttemptId ?? null;
  const attemptGeneration = args.attemptGeneration ?? run.resetGeneration ?? 0;
  if (leg !== null) {
    const outputs = { runId, orgId: run.orgId, history, write: (row: StepSnapshotRow) => writeStepSnapshotRow(row, { stop: { attemptGeneration, leg } }) };
    await persistStepSnapshots(outputs);
    await persistSegmentReceipt(outputs);
  }
  let became = "recorded" as HeldCallsStopOutcome;
  try {
    await recordStopOrTryLater({ runId, attemptId, attemptGeneration },
      () => recordStopForHeldCalls({ run, fromStatus, task, claim: rawGateNodeClaim(lastAgentMessage(history)), attemptGeneration, attemptId, leg, authority, onNotRecorded: (instead) => { became = instead; } }));
  } catch (err) {
    if (!(err instanceof ProducedReviewHoldUnpersistedError && err.delivered)) throw err;
    args.onStopForHeldCalls?.("owed");
    // A later try is queued and owes the stop. The worker that dispatched the run has to know; a resume is over here: to its
    // sender the message was sent and answered, and a send that counts as failed would have the run ended before that try.
    if (args.attemptGeneration !== undefined) throw err;
    return;
  }
  args.onStopForHeldCalls?.(became);
  if (became === "late") args.onAnswerNotApplied?.();
}

export async function handleWayflowTaskState(args: HandleWayflowTaskStateArgs): Promise<void> {
  if (namesStopForHeldCalls(args.task)) return handleStopForHeldCalls(args);
  const { runId, run, fromStatus, task, authority, pauseClaimToken, claimedGate, attemptGeneration } = args;
  const taskState = task.status?.state;

  // cinatra#3745: the run's a2a_task_id is the gate identity a resume claim binds
  // to, so the answer's task id is written BEFORE anything below can park the
  // run at that answer. From `running` (the worker's dispatch, the human and the
  // MCP resume) a failed write stops here instead of parking under the earlier
  // gate's id, where a stale claim of that gate would win: the caller's catch
  // decides what the run becomes. From `pending_approval` the write stays best
  // effort; see the unclaimed resync below.
  // cinatra#5983: the answer to a sender that holds a pause claim (the publish card's Allow, the ordinary approve, the
  // resume tool, the resume delivery) is handled only while the run still holds that sender's token in phase
  // `sending`: every durable write below carries the token (run-send-fence.ts), in its own statement or under the run
  // row's lock in its own transaction. A run that was stopped, ended, taken over by the dead-sender sweep or fenced
  // again by a newer claim in the meantime gets nothing from this answer. A claimed resume leg (claimedGate) is bound
  // by its leg as well, and its binding requires the token too.
  // A skipped write marks the answer as not applied (onLost), so no end of the leg is recorded for it.
  const sendFence: SendFence | undefined =
    pauseClaimToken !== undefined ? { token: pauseClaimToken, onLost: () => args.onAnswerNotApplied?.() } : undefined;
  const sendFenceArg = sendFence ? { sendFence } : {};
  let legFence: { resumeLeg?: ResumeGateIdentity; sendFence?: SendFence; attemptGeneration?: number } | undefined = sendFence ? { sendFence } : undefined;
  // cinatra#6469: the attempt and the task the run was in when it took this answer, for the later try of an end that cannot be written now.
  let attempt: { executionAttemptId: string | null; a2aTaskId: string } | undefined;
  if (claimedGate) {
    // A claimed resume leg: the answer is applied only while the run is still
    // `running` at the claimed gate in the claimed attempt. An answer that comes
    // back after the run was stopped, retried or moved on writes nothing at all.
    const { bindResumeLegToTask } = await import("./run-transition");
    const bound = await bindResumeLegToTask({
      runId,
      orgId: run.orgId,
      claimed: claimedGate,
      taskId: task.id,
      contextId: task.contextId ?? null,
      ...sendFenceArg,
    });
    if (!bound) {
      console.warn(
        `[wayflow] run=${runId} task=${task.id} state=${taskState} is not applied: the run no longer ` +
          `holds the resume claim of gate ${claimedGate.a2aTaskId}`,
      );
      args.onAnswerNotApplied?.();
      return;
    }
    attempt = { a2aTaskId: task.id, executionAttemptId: claimedGate.executionAttemptId };
    legFence = { resumeLeg: attempt, ...sendFenceArg };
  } else if (attemptGeneration !== undefined) {
    // cinatra#6469: the answer to a first dispatch. The send can block for hours; meanwhile the run can fail and a retry
    // can set it back and start it again. The answer of the time before that retry writes nothing at all.
    const { bindDispatchAnswer } = await import("./run-transition");
    const taken = await bindDispatchAnswer({ runId, orgId: run.orgId, attemptGeneration, taskId: task.id, contextId: task.contextId ?? null });
    if (!taken) {
      console.warn(`[wayflow] run=${runId} task=${task.id} state=${taskState} is not applied: a retry has set the run back since`);
      args.onAnswerFromBeforeRetry?.();
      return;
    }
    legFence = { attemptGeneration };
    attempt = { a2aTaskId: task.id, executionAttemptId: taken.executionAttemptId };
  }
  if (attempt) args.onAnswerTaken?.(attempt);

  // The handler's failure path (the `failed` branch below, and a pause that cannot be
  // placed). cinatra#3007 — `failed` is terminal too. A run that wrote an artifact
  // mid-flow and then failed has produced output a review may be open on, so the
  // same question is asked here, BEFORE the terminal announcement: a run that parks
  // announces no end, because it has not reached one.
  const failWayflowRun = async (error: string, where: string): Promise<void> => {
    if (
      await producedReviewHoldsRun({
        runId,
        orgId: run.orgId,
        fromStatus,
        stepResults: [],
        withheld: { status: "failed", error },
        authority,
        resumeLeg: legFence?.resumeLeg,
        attemptGeneration: legFence?.attemptGeneration,
        attempt,
        ...sendFenceArg,
        where,
      })
    ) {
      return;
    }
    await announceFailedEnd({ runId, error, attemptGeneration, resumeLeg: legFence?.resumeLeg });
    // Defense-in-depth same-status short-circuit (failed -> failed is also
    // not in LEGAL_TRANSITIONS, though no real call path should hit this).
    if (fromStatus === "failed") {
      return;
    }
    await transitionRunStatus(runId, fromStatus, "failed", { error, ...legFence }, authority).catch((e) => {
      if (e instanceof RunTransitionError && e.code === "stale_from_status") return;
      throw e;
    });
  };

  // cinatra#4264 — the step snapshots this leg carries, verified against THIS
  // handler's own runId (never an id read from the response) and stored BEFORE
  // the resync below, so a response naming another run's task or context cannot
  // land that run's snapshots here. Never throws; a fault is logged.
  // cinatra#3745: on a claimed resume leg they are stored only after the claim
  // check above, so an answer that no longer holds the claim stores none.
  await persistStepSnapshots({
    runId,
    orgId: run.orgId,
    history: (task as { history?: ReadonlyArray<{ role?: unknown; metadata?: unknown }> }).history,
    ...(sendFence ? { write: (row) => writeStepSnapshotRow(row, { sendFence }) } : {}),
  });
  // cinatra#4264 B1b — a Regenerate segment's signed receipt, verified against
  // the same runId and stored before the resync; the completer refiles the
  // segment's write only with it. Never throws.
  const receipt = await persistSegmentReceipt({
    runId,
    orgId: run.orgId,
    history: (task as { history?: ReadonlyArray<{ role?: unknown; metadata?: unknown }> }).history,
    ...(sendFence ? { write: (row) => writeStepSnapshotRow(row, { sendFence }) } : {}),
  });
  if (receipt === "not-stored") args.onSegmentReceiptNotStored?.();

  // Defensive resync (idempotent if unchanged): persist task.id / contextId so
  // the next resume's reverse-lookup by a2aTaskId still finds the run if
  // WayFlow assigned a new task ID.
  //
  // cinatra#4245: a sender that holds a pause claim writes only under its own
  // token, even an unchanged id, and in every state that write is awaited with
  // no catch: a write that fails could not show that the token still holds the
  // row, so the error leaves this handler before any output or transition, and
  // the caller settles its lease as after a failed send. 0 rows means the token
  // no longer holds the row (another claimer took the lease over, or a stop or
  // another status change cleared it), so this handler makes no transition. On
  // the MCP resume the claimed leg's write above (cinatra#3745) has already
  // written the task and its context; this write then proves the token.
  if (pauseClaimToken !== undefined) {
    const { written } = await updateAgentRunA2ATaskId(runId, task.id, { pauseClaimToken });
    if (!written) {
      console.warn(`[wayflow] run=${runId} task=${task.id}: this sender's claim token no longer holds the run; no transition`);
      args.onAnswerNotApplied?.();
      return;
    }
    if (!claimedGate && task.contextId && task.contextId !== run.a2aContextId) {
      await (sendFence ? writeFencedContextId(runId, task.contextId, sendFence) : updateAgentRunA2AContextId(runId, task.contextId))
        .catch(() => undefined);
    }
  } else if (!claimedGate && attemptGeneration === undefined) {
    // Without a claim or a bound dispatch (both have written the task above),
    // updateAgentRunA2ATaskId is an unconditional overwrite and
    // retries the transient collision itself. From `running` (the worker's own
    // dispatch) it is awaited with no catch in every state, so at a pause a
    // failure shows no gate (cinatra#4245) and no later edge parks the run under
    // the earlier gate's id (cinatra#3745).
    if (task.id !== run.a2aTaskId) {
      if (fromStatus === "pending_approval") {
        // From `pending_approval` with no claim the write stays best effort
        // (cinatra#3745): a failed write must not keep the run parked under the
        // earlier gate's id while WayFlow waits at this answer. Every resume
        // road holds a pause claim since cinatra#4245 (the resume delivery
        // passes its token), so no product road reaches this branch now.
        await updateAgentRunA2ATaskId(runId, task.id).catch((err) => {
          console.warn(
            `[wayflow] run=${runId} task=${task.id} a2a_task_id write failed on the resume delivery ` +
              `(applied anyway): ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      } else {
        await updateAgentRunA2ATaskId(runId, task.id);
      }
    }
    if (task.contextId && task.contextId !== run.a2aContextId) {
      await updateAgentRunA2AContextId(runId, task.contextId).catch(() => undefined);
    }
  }

  console.log(
    `[wayflow] run=${runId} task=${task.id} state=${taskState} ` +
    `status=${JSON.stringify(task.status)} ` +
    `artifacts=${JSON.stringify((task as { artifacts?: unknown }).artifacts ?? null)}`,
  );

  if (taskState === "input-required") {
    // #1625 (F1) — record THIS gate visit's a2a task id to the
    // authoritative Redis latest-task map BEFORE the interrupt is published.
    // This is the fresh-guaranteed submission identity the run-scoped
    // test-delivery send resolves at the passthrough seam. AWAITED and
    // correctness-critical (NOT best-effort, NOT inside the xRenderer catch
    // below): a Redis failure THROWS here and prevents the interrupt from being
    // published, so a send can never resolve a stale identity from the racy
    // `agent_runs.a2a_task_id` column (the resync above writes that column before
    // the park, but on the resume delivery that write is best effort, and a later
    // write can still race this read: the column is not this send's identity).
    // Redis is already load-bearing for gate resume (the reverse-map fallback),
    // so this is no new hard dependency.
    await rememberLatestWayflowGateTask(runId, task.id);
    // cinatra#3745 — record which step of the flow paused the run, as the flow
    // runtime signed it. Best-effort: a store fault is logged and the
    // interrupt proceeds exactly as it does without a claim.
    const gateNodeClaim = extractCinatraGateNodeClaim(
      (task as { history?: ReadonlyArray<GateNodeHistoryMessage> }).history,
    );
    if (gateNodeClaim) {
      try {
        await rememberWayflowGateNodeClaim(runId, task.id, gateNodeClaim);
      } catch (err) {
        console.warn(
          `[wayflow-gate-node] run=${runId} task=${task.id} record failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    // cinatra#4150: a publish gate is classified first. It parks on its decision record
    // only: no renderer, no generic review task. A missing or unverified claim on a
    // publishing template ends the run failed.
    if (await holdRunAtPublishGate({ run, fromStatus, task, claim: gateNodeClaim, authority, ...sendFenceArg })) return;
    // cinatra#3089: ONE read of the steps for this pause (readPausePolicyTemplate:
    // those bound from the source that runs), used for every decision below (the
    // renderer's too). A step that names its gate's node is the step of a pause
    // by the pause's verified node, never by position. Without a verified node it
    // cannot be told whether this pause is such a review: the run is stopped
    // failed, the pause offered as no approval. (No compiled step names a node
    // yet; the compiler that writes such steps follows.) A read that throws is retried
    // briefly first (nothing re-drives a dropped report); only then the stop,
    // through this handler's failure path (failWayflowRun).
    const stopUnplacedPause = (error: string) => failWayflowRun(error, "unplaced pause");
    const pauseRead = await readPausePolicyWithRetry(() => readPausePolicyTemplate(run), `run=${runId} task=${task.id}`);
    if (!pauseRead.ok) {
      await stopUnplacedPause(PAUSE_POLICY_UNREAD_TEXT);
      return;
    }
    const pauseTemplate = pauseRead.value;
    const reviewNodeSteps = reviewGateNodeSteps(pauseTemplate?.approvalPolicy?.steps);
    const verifiedGateNode = reviewNodeSteps.length === 0 ? null
      : verifyGateNodeClaim({ key: process.env.CINATRA_CONTEXT_ATTEST_KEY, contextId: task.contextId ?? run.a2aContextId, taskId: task.id, claim: gateNodeClaim });
    if (reviewNodeSteps.length > 0 && verifiedGateNode === null) {
      await stopUnplacedPause(ARTIFACT_REVIEW_GATE_UNVERIFIED_TEXT);
      return;
    }
    const agUiAdapter = new AgUiAdapter(runId, run.templateId, (event) => publishAgUiEvent(runId, event));
    const adapter = new DualAdapterDispatch(
      agUiAdapter,
      new A2UiAdapter(
        runId,
        run.templateId,
        (message) => publishA2UiEvent(runId, message),
        buildA2UiMidRunTranslatorResolver(),
        readSchemaFieldGateForm,
      ),
    );
    // A LIFECYCLE PAUSE PUBLISHES NO STEP SURFACE (cinatra#5941). A surface of
    // step data fills only the body of the agent input card. A pause that is one
    // of core's own lifecycle screens (the review hand-off, a context ask) is
    // emitted through this dispatch: the same interrupt, with a surface half that
    // publishes nothing, whatever renderer, translator binding or values the
    // pause carries. A publish decision never reaches an adapter (held above).
    const lifecyclePauseAdapter = new DualAdapterDispatch(
      agUiAdapter,
      new A2UiAdapter(runId, run.templateId, async () => {}),
    );
    const interruptPayload = ((task.metadata as { pendingApproval?: unknown } | undefined)?.pendingApproval ?? {}) as Record<string, unknown>;
    console.log(formatWayflowInterruptLog(runId, task, interruptPayload));
    // Prefer the preceding model output. A pending approval can contain
    // the initial inputs instead of the result of the preceding step.
    // The preceding ApiNode's LLM output (history-derived), if any. Tracked
    // separately (#839) from `interruptOutput` so the enrichedValues merge below
    // can tell whether a parsed `spreadFromOutput` came from history (a real
    // envelope — preserved) or from the pendingApproval fallback (a gate's own
    // inputs — reserved keys stripped).
    const historyText: string | undefined = (() => {
      const history = (task as { history?: ReadonlyArray<{ role?: string; parts?: readonly unknown[] }> }).history;
      const lastAgent = history?.slice().reverse().find((m) => m?.role === "agent" || m?.role === "assistant");
      const text = (lastAgent?.parts as Array<{ kind?: string; text?: string }> | undefined)
        ?.filter((p) => p.kind === "text" && typeof p.text === "string")
        .map((p) => p.text!)
        .join("");
      return text && text.length > 0 ? text : undefined;
    })();
    const interruptOutput: string | undefined =
      // History first — it contains the preceding ApiNode's LLM output. Fall back
      // to pendingApproval when history is empty (e.g. FlowNode gates or
      // InputMessageNodes that carry their own approval payload rather than LLM output).
      historyText ??
      (Object.keys(interruptPayload).length > 0
        ? JSON.stringify(interruptPayload)
        : undefined);
    // Generic interrupt-value pass-through: when the gate's upstream node
    // emitted a flat JSON object as `output` (e.g. an OutputMessageNode like
    // the context-selection-agent's `emit_context_payload`, or any future
    // structured-gate producer), spread its keys into the renderer values so
    // presentational renderers receive their structured payload (the
    // ContextSelectorRenderer needs candidates/selectedRefs/slotMeta present).
    // This is renderer-agnostic by design — NOT special-cased to one renderer.
    // Only fires when the ENTIRE trimmed `output` parses as a plain JSON
    // object, so prose+JSON LLM outputs (existing data-review gates) are
    // unaffected. Reserved keys stepNumber/output are applied last and never
    // clobbered.
    const spreadFromOutput: Record<string, unknown> = (() => {
      if (typeof interruptOutput !== "string") return {};
      const trimmed = interruptOutput.trim();
      if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return {};
      try {
        const p = JSON.parse(trimmed);
        return p && typeof p === "object" && !Array.isArray(p)
          ? (p as Record<string, unknown>)
          : {};
      } catch {
        return {};
      }
    })();
    // Resolve the xRenderer + stepNumber. #824: a context-selection child gate
    // carries NO xRenderer in the compiled approvalPolicy (it is compiled
    // requiresApproval:false because interactive-vs-autonomous is a RUNTIME
    // decision), yet it fires a real HITL interrupt. An index-based mapping over
    // xRenderer-bearing policy steps therefore misroutes the context gate to the
    // next such step (e.g. reviewer-agent:output) — dumping the raw context
    // envelope — AND drifts every later gate. So:
    //   • Context gate (detected by the unambiguous payload SIGNATURE): resolve
    //     the context-selector renderer directly, and record the task→run map
    //     WITHOUT consuming a renderer-gate index slot — keeping the context
    //     gate transparent so later xRenderer-bearing gates stay aligned.
    //   • Otherwise: resolve via the approvalPolicy, indexed by the
    //     RENDERER-gate sequence (getOrAddWayflowRendererGateIndex, which
    //     excludes context gates).
    // Does not touch the registry, the renderer, or the /api/context-finalize
    // envelope contract.
    let wayflowXRenderer: string = SCHEMA_FIELD_FALLBACK_RENDERER_ID;
    let wayflowStepNumber: number | null = null;
    let wayflowSchema: Record<string, unknown> | null = null;
    // cinatra#1796 — the resolved gate's artifact-review marker (the flow input
    // that carries the immutable review targets), or null for an ordinary HITL
    // gate. Drives the marked-gate branch below (pin + route to the generic
    // review surface); null leaves every path byte-identical.
    let wayflowArtifactReviewTargetsInput: string | null = null;
    // cinatra#4457 — the keys of a value-surfacing gate's message (the compiled
    // step's surfaceGateInputKeys); empty for every other gate. FAIL CLOSED:
    // null until the host has read them, and null means that no run input fills
    // the gate (the template could not be read, is absent, or holds a list that
    // is not an array of strings). A gate the host cannot pin to one step takes
    // every key that any step of its template lists (`templateGateKeys`).
    let wayflowSurfaceGateInputKeys: string[] | null = null;
    let templateGateKeys: string[] | null = null;
    // #1625 (contract (1)) — SAFE CATCH: the sole renderer gate (when
    // the flow has exactly one xRenderer-bearing gate) is the unambiguous
    // resolution under ANY resolver fault. Computed up-front from the template so
    // the catch below never falls to the schema-field fallback for a
    // single-renderer-gate agent — the "never fallback for a sole-renderer gate"
    // guarantee holds even when the positional resolve throws (e.g. Redis fault).
    let soleRendererGate: { xRenderer: string; stepNumber: number | null; schema: Record<string, unknown> | null; artifactReviewTargetsInput: string | null; surfaceGateInputKeys: string[] | null } | null = null;
    // IS THIS GATE THE AGENT ASKING FOR CONTEXT? (cinatra#3221, fix leg 6.)
    //
    // READ HERE, ABOVE THE RESOLVER, so the answer survives the catch below: the
    // resolver can throw, and the park's own moment must not depend on whether
    // the renderer resolved. The predicate is the same shape test the renderer
    // branch already runs, asked once and kept.
    const gateAsksForContext = isContextSelectorInterruptPayload(spreadFromOutput);
    const signedPauseNode = verifyGateNodeClaim({
      key: process.env.CINATRA_CONTEXT_ATTEST_KEY,
      contextId: task.contextId ?? run.a2aContextId,
      taskId: task.id,
      claim: gateNodeClaim,
    });
    try {
      if (gateAsksForContext) {
        // cinatra#4457 — a context ask names no step, and a flagged gate can
        // send a context-shaped message: withhold every key the template lists.
        // Read first and on its own, so that neither a template fault nor a
        // fault below lets a run input fill the gate (null stays).
        try {
          const contextTmpl = pauseTemplate;
          wayflowSurfaceGateInputKeys = contextTmpl
            ? readTemplateGateKeys(contextTmpl.approvalPolicy?.steps ?? [])
            : null;
        } catch {
          wayflowSurfaceGateInputKeys = null;
        }
        wayflowXRenderer =
          resolveRendererIdForKind("context-selector") ?? SCHEMA_FIELD_FALLBACK_RENDERER_ID;
        await rememberWayflowGateTask(runId, task.id);
      } else {
        const tmpl = pauseTemplate;
        const rawPolicySteps: unknown = tmpl?.approvalPolicy?.steps ?? [];
        // Read before anything can throw on these steps, so the catch below
        // keeps it; an absent template leaves it null.
        templateGateKeys = tmpl ? readTemplateGateKeys(rawPolicySteps) : null;
        const policySteps = rawPolicySteps as Array<{
          stepNumber?: number; requiresApproval?: boolean; hitlOwnedBy?: string; xRenderer?: string; gateCount?: number; schema?: Record<string, unknown>; inputMessageSchema?: Record<string, unknown>; firesRendererGate?: boolean; artifactReviewTargetsInput?: string; surfaceGateInputKeys?: unknown;
        }>;
        const rendererGateSteps = policySteps.filter(stepFiresRendererGate);
        if (rendererGateSteps.length === 1) {
          const s = rendererGateSteps[0]!;
          soleRendererGate = {
            xRenderer: typeof s.xRenderer === "string" ? s.xRenderer : SCHEMA_FIELD_FALLBACK_RENDERER_ID,
            stepNumber: typeof s.stepNumber === "number" ? s.stepNumber : null,
            schema: pausedStepSchema(s),
            artifactReviewTargetsInput:
              typeof s.artifactReviewTargetsInput === "string" ? s.artifactReviewTargetsInput : null,
            surfaceGateInputKeys: readStoredKeyList(s.surfaceGateInputKeys),
          };
        }
        // cinatra#6050: a pause signed with the node of one step is that step's
        // gate, so a repeat visit (Try again) keeps its place in the count.
        const isStampedGate = placePauseByNode({ steps: policySteps, verifiedNode: signedPauseNode, positionalStepNumber: null }).kind === "matched";
        const resolved = await resolveWayflowXRenderer(runId, task.id, policySteps, isStampedGate ? signedPauseNode : null);
        ({ xRenderer: wayflowXRenderer, stepNumber: wayflowStepNumber, schema: wayflowSchema, artifactReviewTargetsInput: wayflowArtifactReviewTargetsInput } =
          resolved);
        // An absent template has no compiled step to say which keys are the
        // gate's: no run input fills it.
        wayflowSurfaceGateInputKeys = tmpl ? resolved.surfaceGateInputKeys : null;
      }
    } catch {
      // non-fatal. For a single-renderer-gate agent, resolve to that one gate
      // (never the schema-field fallback) — contract (1). Multi-gate / context
      // flows keep the acceptable schema-field fallback.
      if (soleRendererGate) {
        wayflowXRenderer = soleRendererGate.xRenderer;
        wayflowStepNumber = soleRendererGate.stepNumber;
        wayflowSchema = soleRendererGate.schema;
        wayflowArtifactReviewTargetsInput = soleRendererGate.artifactReviewTargetsInput;
        wayflowSurfaceGateInputKeys = soleRendererGate.surfaceGateInputKeys;
      } else if (!gateAsksForContext) {
        // cinatra#4457 — no step is pinned: every key any step of the template
        // lists, or null (every run input) when the template was not read.
        wayflowSurfaceGateInputKeys = templateGateKeys;
      }
    }
    // cinatra#3089: the one step this pause is drawn as. A verified node that a
    // node-named step names takes ALL of that step; a position that picked a
    // node-named step of another node takes none of it (no step: the pause's
    // own schema through the plain form, every listed key withheld).
    const pauseStep = verifiedGateNode === null ? { kind: "positional" as const }
      : stepForVerifiedPause({ nodeSteps: reviewNodeSteps, verifiedNode: verifiedGateNode, positionalStepNumber: wayflowStepNumber });
    if (pauseStep.kind === "matched") {
      const s = pauseStep.step.step as { xRenderer?: unknown; schema?: Record<string, unknown>; inputMessageSchema?: Record<string, unknown>; surfaceGateInputKeys?: unknown };
      wayflowXRenderer = typeof s.xRenderer === "string" ? s.xRenderer : SCHEMA_FIELD_FALLBACK_RENDERER_ID;
      wayflowStepNumber = pauseStep.step.stepNumber;
      wayflowSchema = pausedStepSchema(s);
      wayflowArtifactReviewTargetsInput = pauseStep.step.targetsInput;
      wayflowSurfaceGateInputKeys = readStoredKeyList(s.surfaceGateInputKeys);
    } else if (pauseStep.kind === "mispicked") {
      wayflowXRenderer = SCHEMA_FIELD_FALLBACK_RENDERER_ID;
      wayflowStepNumber = null;
      wayflowSchema = null;
      wayflowArtifactReviewTargetsInput = null;
      wayflowSurfaceGateInputKeys = templateGateKeys;
    }
    // cinatra#5291: a step stamped with the node that paused is this pause's
    // step, whatever its position (a branch may have skipped an earlier gate).
    // A pause or a snapshot without a stamp keeps the position's pick.
    if (pauseStep.kind === "positional" && !gateAsksForContext) {
      const placed = placePauseByNode({
        steps: pauseTemplate?.approvalPolicy?.steps,
        verifiedNode: signedPauseNode,
        positionalStepNumber: wayflowStepNumber,
      });
      if (placed.kind === "matched") {
        const s = placed.step as { xRenderer?: unknown; stepNumber?: unknown; schema?: Record<string, unknown>; inputMessageSchema?: Record<string, unknown>; artifactReviewTargetsInput?: unknown; surfaceGateInputKeys?: unknown };
        wayflowXRenderer = typeof s.xRenderer === "string" ? s.xRenderer : SCHEMA_FIELD_FALLBACK_RENDERER_ID;
        wayflowStepNumber = typeof s.stepNumber === "number" ? s.stepNumber : null;
        wayflowSchema = pausedStepSchema(s);
        wayflowArtifactReviewTargetsInput = typeof s.artifactReviewTargetsInput === "string" ? s.artifactReviewTargetsInput : null;
        wayflowSurfaceGateInputKeys = readStoredKeyList(s.surfaceGateInputKeys);
      } else if (placed.kind === "unplaced") {
        wayflowXRenderer = SCHEMA_FIELD_FALLBACK_RENDERER_ID;
        wayflowStepNumber = null;
        wayflowSchema = null;
        wayflowArtifactReviewTargetsInput = null;
        wayflowSurfaceGateInputKeys = templateGateKeys;
      }
    }
    // cinatra#5666 — the choice the step this pause resolved to declares, if
    // any; none for a context ask or a pause that resolved to no step.
    // A verified node picks the step by its gate, whatever the position read.
    const pauseChoice = readPausedStepChoice(
      pauseTemplate?.approvalPolicy?.steps,
      signedPauseNode !== null ? { node: signedPauseNode } : { stepNumber: wayflowStepNumber },
    );
    const signedChoiceMessage = !!pauseChoice && signedPauseNode === pauseChoice.gateNode && historyText !== undefined;
    // ------------------------------------------------------------------------
    // cinatra#1796 (epic #1620 S13) — MARKED artifact-review gate: pin + route.
    //
    // When the resolved gate carries the `cinatra.artifactReview.targetsInput`
    // marker, the run PINS its immutable review targets and routes the human to
    // the generic artifact-review surface (the #2014 chrome) instead of emitting
    // the legacy in-panel reviewer envelope. The targets are the FLOW input the
    // marker names — resolved ONCE, at run start, by the caller (the immutability
    // contract: a reviewer approves the exact revision the gate froze) — read
    // here from `run.inputParams` (or, defensively, the gate's own propagated
    // pendingApproval inputs). STRICTLY gated on the marker: an unmarked gate
    // never enters this branch, so every non-review gate stays byte-identical.
    //
    // Fail-OPEN to the legacy HITL path ONLY on a genuinely unusable marker
    // (missing/malformed targets, or a pin conflict) so a misconfigured flow
    // degrades to a normal gate rather than a dead-ended run; the happy path pins
    // then routes and returns before the legacy envelope synthesis runs.
    if (
      !pauseChoice &&
      typeof wayflowArtifactReviewTargetsInput === "string" &&
      wayflowArtifactReviewTargetsInput.length > 0
    ) {
      let reviewTaskId = `wayflow-${task.id}`;
      // cinatra#3035 (epic #3023 W11) — THE MID-RUN TARGET SET. The pipeline's
      // gate names references the materialize step minted DURING the run, so the
      // value the gate's own pause carries is the one that matters; the run's
      // start params are the fallback for a gate whose set is resolved at run
      // start. Read the other way round (as `startParams ?? pausePayload` was), a
      // start node that also lists the marked input — every compiled flow does,
      // since a node input is a flow input with a default — shadowed the run's own
      // projection with that default and the gate pinned nothing.
      const rawTargets = resolveDeclaredReviewTargets({
        inputName: wayflowArtifactReviewTargetsInput,
        startParams: run.inputParams as Record<string, unknown> | null | undefined,
        // cinatra#3035: the runtime hands a pause's inputs over only as its own
        // message, so the gate's surfaced message is read too; the metadata's
        // pendingApproval keeps precedence when it is present.
        pausePayload: { ...spreadFromOutput, ...interruptPayload },
      });
      // routeToReviewSurface is true when a USABLE pending gate for THIS run+org
      // is (or already was) pinned — so exactly ONE decision path exists (the
      // review surface + resume-delivery worker). On an emit failure we do NOT
      // trust the failure CODE to decide (a pin-conflict is reported for a same-run
      // re-emit with a different SET — a usable gate — but ALSO for a DIFFERENT
      // ORG or an unreconcilable vanished row, neither of which is usable here).
      // Instead we RE-READ the gate and route only when a pending gate for this
      // exact run+org actually exists: that both (a) avoids a DUAL decision path
      // (legacy gate + review surface) when a usable gate exists, and (b) avoids
      // redirecting to a gate that isn't this run's — an invalid-targets error (no
      // gate), a different-org conflict, or a vanished row all fall open to the
      // legacy HITL gate so the run degrades rather than dead-ends.
      // What the gate will pin. It starts as the marker's own value — which is
      // retained in the raw inventory even when approved policy filters it —
      // and is replaced by a successful core's decided set when there is one.
      let pinnedTargets: unknown = rawTargets;
      let routeToReviewSurface = false;
      // cinatra#6532: the review core declined because the person's policy
      // waives this review, and no usable gate of this run stands in the way.
      let passWaivedReview = false;
      // Inventory the original caller set BEFORE the approved policy filters
      // it. Keep its exact pairs and every uncertain entry separately; a
      // filtered-out ambiguity must remain observable without overruling the
      // policy result. Log counts/positions only, never arbitrary raw values.
      const rawPinInventory = inventoryReviewTargets(rawTargets);
      console.log(`[artifact-review-gate] run=${runId} task=${task.id} raw target inventory`, {
        rawTargetCount: rawPinInventory.rawTargetCount,
        validOccurrenceCount: rawPinInventory.validOccurrenceCount,
        distinctValidPairCount: rawPinInventory.distinctValidPairCount,
        duplicateValidPairCount: rawPinInventory.duplicateValidPairCount,
        distinctArtifactCount: new Set(rawPinInventory.validPairs.map((target) => target.artifactId)).size,
        invalidOccurrenceCount: rawPinInventory.invalidOccurrenceCount,
        invalidPositions: rawPinInventory.invalidEntries.map((entry) => entry.index),
      });
      const gateSeam = resolveArtifactReviewGateSeam();
      if (!gateSeam) {
        // App163: an absent seam also means the policy cannot be read. Leave
        // any stored gate alone and surface the existing technical failure
        // through execution's error road; do not emit a redirect/ordinary gate.
        throw new TypeError(`[artifact-review-gate] run=${runId} task=${task.id} gate seam not bound`);
      } else {
        // ------------------------------------------------------------------
        // THE ONE REVIEW CORE (cinatra#2929, epic #2926 W2b) — the DECLARED
        // input. Until this slice a marked gate pinned and routed
        // unconditionally: the one review kind an agent author states outright
        // was the one kind the policy table had no say over, and an agent whose
        // marker named nothing usable was told so by the emitter rather than by
        // the predicate both kinds share.
        //
        // Now both kinds prove the same binding and ask the same policy, and
        // only then is the gate emitted. A DECLINE — an unusable marker, or an
        // organization that forbids a review for this work — falls through to
        // the legacy human gate below, which is exactly what an unusable marker
        // has always done. That keeps the single-decision-path property this
        // branch is built around: the review surface OR the legacy gate, and
        // never both, because nothing is pinned when the core declines.
        //
        // App163: an unavailable policy cannot authorize any mint or new
        // decision path. Preserve the exact failure through the existing
        // execution error road; do not convert a thrown/missing core to review.
        const coreDecision = await gateSeam.decideDeclaredReview({
          orgId: run.orgId,
          templateId: run.templateId,
          // The RUN's pinned version, never the template's mutable current row.
          packageVersion: run.packageVersion ?? null,
          // A person's waiver counts only where a waived step passes (below): on
          // every other road the review is asked, never recorded as waived.
          waivableRunId: fromStatus === "running" && args.reviewWaiver ? runId : null,
          targets: rawTargets,
        });
        if (!coreDecision.review) {
          console.log(
            `[artifact-review-gate] run=${runId} task=${task.id} no review for this work ` +
              `(${coreDecision.why ?? "the review core declined"}) — falling through to the ordinary human gate`,
          );
        }
        // WHAT THE GATE PINS IS WHAT THE CORE DECIDED FOR, not what the flow
        // input happened to hold. The core validated the set, deduped it and
        // dropped any target the organization forbids a review for — emitting
        // the raw value again would put a refused artifact back under the gate
        // and ask the emitter to re-derive a set that had already been decided.
        // A successful policy decline keeps the raw inventory but opens no
        // review. A failed core already exited through the existing error road.
        if (coreDecision.review && coreDecision.targets) {
          pinnedTargets = coreDecision.targets;
        }
        // cinatra#6846: a waived artifact opens no gate; the step's gates record what the answer states, in the step's order.
        const answerOrder = coreDecision.review ? coreDecision.answerOrder : undefined;
        // Read the complete existing gate inventory BEFORE any mint. Failure is
        // an existing execution error, not proof that no review remains. Reuse
        // this reading for leg election; do not mint and only then discover that
        // the inventory was unavailable (cinatra#3944, App160).
        const known = coreDecision.review ? await gateSeam.listGates!(runId) : [];
        const pinInventory = inventoryReviewTargets(pinnedTargets);
        console.log(`[artifact-review-gate] run=${runId} task=${task.id} policy target inventory`, {
          rawTargetCount: rawPinInventory.rawTargetCount,
          rawDistinctValidPairCount: rawPinInventory.distinctValidPairCount,
          policyReview: coreDecision.review,
          policyTargetCount: pinInventory.rawTargetCount,
          policyDistinctValidPairCount: pinInventory.distinctValidPairCount,
          policyInvalidOccurrenceCount: pinInventory.invalidOccurrenceCount,
        });
        const legs = coreDecision.review
          ? planPerArtifactReviewGates({ reviewTaskId, targets: pinnedTargets })
          : [];
        type GateEmitResult = Awaited<ReturnType<typeof gateSeam.emit>>;
        let emitResult: GateEmitResult;
        // cinatra#4762: the gate belongs to the attempt this handler serves, as the run record its caller read for the
        // attempt names it (the publish gate reads the same value), never a later read of the run row.
        const runGeneration = run.resetGeneration ?? 0;
        // A gate from before singleton minting keeps its complete original pins.
        // Read it BEFORE emitting any leg: a conflict on the first scalar must
        // never be followed by a new sibling overlapping that combined review.
        // Missing pin metadata (including an older seam) is not proof of absence.
        let original: Awaited<ReturnType<typeof gateSeam.readGate>> | "read-failed" = null;
        if (coreDecision.review) {
          try {
            original = await gateSeam.readGate(runId, reviewTaskId);
          } catch {
            original = "read-failed";
          }
        }
        const originalPins = original && original !== "read-failed" && original.orgId === run.orgId
          ? normalizeReviewTargets(original.targets)
          : null;
        if (original === "read-failed") {
          pinnedTargets = null;
          emitResult = { ok: false, code: "pin-conflict", message: "the original review could not be read" };
        } else if (original && (original.orgId !== run.orgId || !originalPins?.ok)) {
          pinnedTargets = null;
          emitResult = { ok: false, code: "pin-conflict", message: "the original review's ownership and complete pins could not be verified" };
        } else if (pinInventory.distinctValidPairCount > new Set(pinInventory.validPairs.map((target) => target.artifactId)).size) {
          // Two exact revisions of one artifact are distinct inventory entries,
          // not two artifact reviews. No decided partial-set rule authorizes
          // dropping that artifact and minting the rest, so refuse the WHOLE
          // ambiguous set before any emit. This uses the existing held road;
          // first/latest-wins and re-pin remain product policy (App162).
          emitResult = { ok: false, code: "invalid-targets", message: "the review target set names different revisions of the same artifact" };
        } else if (original && pinInventory.invalidOccurrenceCount > 0) {
          // An uncertain caller set cannot reuse its valid-looking subset or
          // mint siblings. Keep the original immutable gate and hold this step
          // through the same refusal/re-read road below. The inventory retains
          // every malformed/unknown entry separately, without rewriting pins.
          emitResult = { ok: false, code: "invalid-targets", message: "the review target set contains unverified pins" };
        } else if (originalPins?.ok && originalPins.targets.length === 1 && pinInventory.validPairs.length > 0 && (
          pinInventory.validPairs[0].artifactId !== originalPins.targets[0].artifactId ||
          pinInventory.validPairs[0].representationRevisionId !== originalPins.targets[0].representationRevisionId ||
          pinInventory.validPairs.some((target) => target.artifactId === originalPins.targets[0].artifactId && target.representationRevisionId !== originalPins.targets[0].representationRevisionId)
        )) {
          // Reusing the first leg requires its exact original pair, and no
          // second revision of that artifact may hide behind first-wins dedup.
          // Refuse BEFORE any emit, so no later sibling is minted. Never re-pin
          // the original or let the newer revision's step run past this hold.
          emitResult = { ok: false, code: "pin-conflict", message: "the original review pins a different revision" };
        } else if (originalPins?.ok && originalPins.targets.length > 1) {
          // Replay through the SAME central emitter with the caller's whole set.
          // It validates org and exact immutable pins, and leaves an existing
          // pending/resolved gate and its decision/outbox untouched. Never mint
          // scalar legs or replace the caller's set with the stored set to make
          // a mismatched request pass. The route describes the actual old gate.
          emitResult = await gateSeam.emit({ runId, orgId: run.orgId, reviewTaskId, targets: pinnedTargets, runGeneration, ...sendFenceArg });
          pinnedTargets = originalPins.targets;
        } else if (legs.length > 1) {
          // Freeze the whole original pause through the existing store transaction.
          // A later refusal leaves no newly-visible actionable partial family.
          // Older bundles without this binding fail before any singleton mint.
          if (!gateSeam.emitFamily) throw new TypeError("declared review atomic family seam unavailable");
          emitResult = await gateSeam.emitFamily({ runId, orgId: run.orgId, reviewTaskId, targets: pinnedTargets, runGeneration, answerOrder, ...sendFenceArg });
          if (!emitResult.ok) {
            // An old combined review may commit after the preflight. The atomic
            // attempt inserted nothing; only the same complete original pins
            // can replay as minted, never a scalar success from a partial set.
            const raced = await gateSeam.readGate(runId, reviewTaskId);
            const racedPins = raced?.orgId === run.orgId ? normalizeReviewTargets(raced.targets) : null;
            if (!racedPins?.ok || racedPins.targets.length < 2) {
              throw new Error(`Declared review family could not be pinned: ${emitResult.message}`);
            }
            emitResult = await gateSeam.emit({ runId, orgId: run.orgId, reviewTaskId, targets: pinnedTargets, runGeneration, ...sendFenceArg });
            if (!emitResult.ok) throw new Error(`Declared review family could not be pinned: ${emitResult.message}`);
            pinnedTargets = racedPins.targets;
          } else {
            const next = nextUnresolvedLeg({ planned: legs, gates: known }) ?? legs[0];
            reviewTaskId = next.reviewTaskId;
            pinnedTargets = next.targets;
          }
        } else {
          if (legs.length === 1) pinnedTargets = legs[0].targets;
          if (legs.length === 1 && !original) {
            if (!gateSeam.emitFamily) throw new TypeError("declared review atomic family seam unavailable");
            emitResult = await gateSeam.emitFamily({ runId, orgId: run.orgId, reviewTaskId, targets: pinnedTargets, runGeneration, answerOrder, ...sendFenceArg });
          } else emitResult = coreDecision.review
            ? await gateSeam.emit({
                runId,
                orgId: run.orgId,
                reviewTaskId,
                targets: pinnedTargets,
                runGeneration,
                ...sendFenceArg,
              })
            : ({
                ok: false as const,
                code: "invalid-targets" as const,
                message: coreDecision.why ?? "the review core opened no review",
              });
        }
        if (emitResult.ok) {
          routeToReviewSurface = true;
        } else {
          // Route by the ACTUAL gate state, never the failure code alone. FAIL
          // CLOSED against a dual decision path: if the re-read itself THROWS we
          // cannot prove the gate absent, so we still route to the review surface
          // (which renders its own graceful blocked/unavailable state for a
          // missing gate) rather than ALSO emitting the legacy gate. Only a re-read
          // that DEFINITIVELY resolves to no usable gate for THIS run (null,
          // resolved, or a foreign org) falls open to the legacy HITL gate.
          let reread: Awaited<ReturnType<typeof gateSeam.readGate>> | "read-failed";
          try {
            reread = await gateSeam.readGate(runId, reviewTaskId);
          } catch {
            reread = "read-failed";
          }
          if (reread === "read-failed") {
            console.warn(
              `[artifact-review-gate] run=${runId} task=${task.id} emit ${emitResult.code} ` +
                `(${emitResult.message}) — gate re-read failed; routing to the review surface ` +
                `(fail-closed against a dual path)`,
            );
            routeToReviewSurface = true;
          } else if (reread && reread.orgId === run.orgId && reread.status === "pending") {
            const actualPins = normalizeReviewTargets(reread.targets);
            pinnedTargets = actualPins.ok ? actualPins.targets : null;
            console.warn(
              `[artifact-review-gate] run=${runId} task=${task.id} emit ${emitResult.code} ` +
                `(${emitResult.message}) — a usable pending gate for this run already exists; ` +
                `routing to it (no legacy gate)`,
            );
            routeToReviewSurface = true;
          } else if (!coreDecision.review && coreDecision.waived === true && fromStatus === "running" && args.reviewWaiver) {
            // WHAT A PERSON SETS ON A LIFECYCLE SCREEN TAKES EFFECT (cinatra#6532).
            // The organization's policy, as a person set it, forbids this review
            // for every target the step names, or a person waived it for the run's
            // scope (cinatra#6436), and no gate of this run waits: the
            // step passes as the waiver says, with no human gate. Every other
            // decline keeps the ordinary human gate below. Only a run this
            // handler still drives (`running`) on the first dispatch's road is
            // passed on; every other road keeps the human gate.
            passWaivedReview = true;
          } else {
            console.warn(
              `[artifact-review-gate] run=${runId} task=${task.id} emit ${emitResult.code} ` +
                `(${emitResult.message}) — no usable pinned gate for this run; falling back to the legacy HITL gate`,
            );
          }
        }
      }
      if (passWaivedReview) {
        // The flow's review step receives the approval marker every resume
        // carries (`approved: true`, so the step goes on) and the typed review
        // block with `decision: "waived"`, so a review-aware flow can tell that
        // no person decided. The shape is the approve envelope's
        // (src/lib/artifacts/artifact-review-rejection.ts, version 1), copied
        // here because this file takes no import edge to it.
        const waiverTemplate = await readAgentTemplateById(run.templateId).catch(() => null);
        const waiverPackageName =
          typeof waiverTemplate?.packageName === "string" && waiverTemplate.packageName.trim().length > 0
            ? waiverTemplate.packageName.trim()
            : null;
        const waiverContextId = task.contextId ?? run.a2aContextId ?? null;
        // The attempt this leg runs under: the waiver's own resumed leg's, else the
        // one the first dispatch bound.
        const waiverAttemptId = claimedGate?.executionAttemptId ?? args.reviewWaiver?.executionAttemptId ?? null;
        if (waiverPackageName && waiverContextId && waiverAttemptId) {
          const waivedTargets = rawPinInventory.validPairs.map((target) => ({
            artifactId: target.artifactId,
            representationRevisionId: target.representationRevisionId,
          }));
          const waiverText = JSON.stringify({
            approved: true,
            review: {
              envelopeVersion: 1,
              decision: "waived",
              reviewTaskId,
              comment: null,
              targets: waivedTargets,
              // cinatra#6846: the decision on each artifact, as every review answer states it.
              artifacts: waivedTargets.map((target) => ({ ...target, decision: "waived", comment: null })),
            },
          });
          // THE FENCE (cinatra#6532). The caller's `fromStatus` is what it
          // knew when it called, not where the run is now: a stop, or a stop and a
          // new attempt, may have come since. The waiver resumes only the attempt
          // this leg runs under, and only while the run is still `running` at
          // this step in that attempt: read before any credential is minted, and
          // read again right before the send. The credential is the claimed mint
          // (`confirmClaimedExecutionAttemptForRun`), which refuses an attempt that
          // is no longer the running one. A run that moved on is not resumed.
          const waiverGate: ResumeGateIdentity = legFence?.resumeLeg ?? {
            a2aTaskId: task.id,
            executionAttemptId: waiverAttemptId,
          };
          const stillAtThisStep = async (): Promise<boolean> => {
            const now = await readAgentRunById(runId).catch(() => null);
            return (
              now?.status === "running" &&
              now.executionAttemptId === waiverAttemptId &&
              now.a2aTaskId === task.id
            );
          };
          const notResumed = (): void => {
            console.warn(
              `[artifact-review-gate] run=${runId} task=${task.id} the policy waives this review, but the run ` +
                `no longer runs at this step in this attempt — not resumed`,
            );
            args.onAnswerNotApplied?.();
          };
          if (!(await stillAtThisStep())) {
            notResumed();
            return;
          }
          // THE PUBLISH HOLD (cinatra#4150): no road sends into a run's context
          // while a publish decision of the run is open. A hold that is open, or
          // that cannot be read, waives nothing: the step keeps the ordinary
          // human gate below.
          const holdClear = await assertNoOpenPublishDecision(runId).then(() => true, () => false);
          if (holdClear) {
            // The SAME resume road as Continue and the publish card's Allow
            // (review-task-actions.ts): its client, this leg's credential under the
            // claimed attempt, then its one send, whose non-terminal answer is
            // awaited until it is terminal (`sendPreparedWayflowAnswer`).
            const { prepareWayflowResume, sendPreparedWayflowAnswer } = await import("./review-task-actions");
            let prepared: Awaited<ReturnType<typeof prepareWayflowResume>>;
            try {
              prepared = await prepareWayflowResume(runId, resolveWayflowUrl(waiverPackageName), {
                claimed: { executionAttemptId: waiverAttemptId },
              });
            } catch (err) {
              if (err instanceof Error && err.message === "resume_attempt_not_current") {
                notResumed();
                return;
              }
              throw err;
            }
            if (!(await stillAtThisStep())) {
              notResumed();
              return;
            }
            console.log(
              `[artifact-review-gate] run=${runId} task=${task.id} the organization's policy waives this review ` +
                `— the step passes with no human gate`,
            );
            const nextTask = await sendPreparedWayflowAnswer({ prepared, contextId: waiverContextId, text: waiverText });
            // The flow goes on from the step in this same leg, bound to this step
            // and attempt: an answer that comes back after the run was stopped or
            // moved on writes nothing (bindResumeLegToTask).
            await handleWayflowTaskState({
              ...args,
              task: nextTask,
              claimedGate: waiverGate,
            });
            return;
          }
        }
        console.warn(
          `[artifact-review-gate] run=${runId} task=${task.id} the policy waives this review, but the flow ` +
            `cannot be resumed here (no package name, context or attempt, or a publish decision is open or ` +
            `unreadable) — falling back to the legacy HITL gate`,
        );
      }
      if (routeToReviewSurface) {
        // THE REVIEW IS READ IN THE RUN (owner ruling 2026-07-25 (3),
        // cinatra#2063, and the in-place reading of cinatra#3693). The address is
        // the run's own — `/agents/{vendor}/{pkg}/{runId}` under the scope base
        // its anchor names — with the gate's rail selection carried as a query,
        // and no sub-path of its own. Build the base from the template
        // packageName (the same resolution the notification deep-link and the
        // run-detail redirect use). packageName is present for a marked reviewer
        // gate (a published orchestrator/flow template); the fallback must still
        // emit the route's vendor/package/instance shape with the runId in the
        // instance slot, because the run page keys ONLY on that slot — a shorter
        // `/agents/{runId}/…` would 404. So an unresolved/absent package degrades
        // to placeholder vendor+package segments, never a dead/misrouted link.
        const reviewTemplate = await readAgentTemplateById(run.templateId).catch(() => null);
        const reviewPackageName =
          typeof reviewTemplate?.packageName === "string" && reviewTemplate.packageName.trim().length > 0
            ? reviewTemplate.packageName.trim()
            : null;
        // The run's own home decides the base (cinatra#3693). The degraded
        // arm keeps the bare shape: with no package name there is no canonical
        // address to scope, and a run page still has to be addressable by the
        // vendor/package/instance grammar the route is built on.
        const reviewRunBase = reviewPackageName
          ? buildReviewRunBasePath(reviewPackageName, runId, run.launchScopeAnchor)
          : `/agents/unknown/unknown/${encodeURIComponent(runId)}`;
        // AND THE ADDRESS IS THE RUN'S, WITH THE GATE SELECTED (cinatra#3693).
        // It used to be a `/review/<taskId>` sub-path -- a standalone review
        // document, which the drawing gives the review nowhere: "a pending
        // review renders the review gate in the run detail, under the same rail,
        // never as a standalone document". Whoever this interrupt reaches is
        // sent to the run itself now, with the gate's own rail selection on the
        // address, so the run detail opens on that gate at first render.
        const reviewSurfaceUrl = buildRunStepPathCopy(
          reviewRunBase,
          runReviewGateStepKeyCopy(reviewTaskId),
        );
        // cinatra#2566 (epic #2564 S2) — the gate's LIFECYCLE CARD REF. The run
        // card draws the review with the same `ReviewGateCard` the chat thread
        // and the review page mount, and a card is only ever addressed by a
        // server-minted, authenticated-encrypted ref. Minting it HERE, at gate
        // emission, is what lets the run panel show the card without ever
        // assembling a handle out of ids a client happens to hold. `null` when
        // the instance has no auth secret (the codec fails closed) — the panel
        // then draws no card and the review page is unaffected.
        const lifecycleCardRef = encodeLifecycleGateRef({ runId, reviewTaskId });
        // Route: emit the marked review interrupt. It still carries NO approve
        // affordance of its own — the paused run stays in pending_approval and
        // the decision travels through the one decision core, then reaches this
        // paused run via the resume-delivery worker. What changed in S2 is only
        // WHERE the human may take it: the card renders in place instead of
        // sending them away. Core's review card, so no step surface (cinatra#5941).
        // A step pause, so its schema carries the drawing hint key: null, this
        // card has none (cinatra#5951).
        lifecyclePauseAdapter.onInterrupt(
          withStepDrawingHint({ type: "object" }, null),
          ARTIFACT_REVIEW_REDIRECT_RENDERER_ID,
          {
            reviewSurfaceUrl,
            reviewTaskId,
            lifecycleCardRef,
            targetCount: Array.isArray(pinnedTargets) ? pinnedTargets.length : null,
            agentSummary: historyText ?? "",
          },
          reviewTaskId,
        );
        console.log(
          `[artifact-review-gate] run=${runId} task=${task.id} pinned review targets + routed to ${reviewSurfaceUrl}`,
        );
        // Same transition tail as the legacy interrupt path below.
        //
        // AND THE RUN STATES THE MOMENT IT IS STOPPED AT (cinatra#3221, fix leg
        // 7). The rail elects the entry a run is parked on from the run's own
        // row, and this park wrote no moment at all: a run stopped in front of
        // its work review therefore said nothing about where it stood, so the
        // page elected nothing on the very gate the reader was looking at.
        // `review` is the moment the closed set already names for it, and the
        // card it mounts is this gate's own.
        const reviewMomentRun = {
          id: runId,
          orgId: run.orgId,
          status: "pending_approval" as const,
        };
        if (fromStatus === "pending_approval") {
          // A gate that arrives on an ALREADY-PARKED run performs no transition
          // — `pending_approval -> pending_approval` is not a legal edge — so
          // there is no winning CAS to hang the record on. The run is standing
          // at THIS gate now, and the row has to say so (and name this gate's
          // card, not the previous one's). The writer carries its own
          // `onlyWhileStatus` guard, so a run that left the park records
          // nothing.
          await onRunStoppedAtReviewGate({
            run: reviewMomentRun,
            gateRef: lifecycleCardRef,
            authority,
          });
          return;
        }
        // AFTER THE WINNING TRANSITION, never before it and never on a lost one:
        // winning is the only proof the run is really parked here.
        let parkedAtReview = false;
        try {
          await transitionRunStatus(runId, fromStatus, "pending_approval", { pauseTaskId: task.id, ...legFence }, authority);
          parkedAtReview = true;
        } catch (e) {
          if (!(e instanceof RunTransitionError && e.code === "stale_from_status")) throw e;
        }
        if (parkedAtReview) {
          await onRunStoppedAtReviewGate({
            run: reviewMomentRun,
            gateRef: lifecycleCardRef,
            authority,
          });
        }
        return;
      }
      // invalid-targets (no gate pinned) → fall through to the legacy HITL
      // interrupt below so a misconfigured flow degrades rather than dead-ends.
    }
    // #839: Surface an InputMessageNode gate's declared DFE inputs — which the
    // WayFlow runtime propagates through task.metadata.pendingApproval
    // (interruptPayload) — to the renderer. blog-pipeline's idea_selection_gate
    // needs its `ideas[]` render input present to show an idea chooser (the
    // pipeline pack's own component on the dedicated idea-selection binding).
    // Merged BELOW spreadFromOutput and the
    // explicit stepNumber/output so history-derived output still WINS: data-review
    // gates that parse `output` are unaffected.
    //
    // Reserved HOST TRANSPORT keys must never be SOURCED from a gate's
    // pendingApproval — the host sets them explicitly below from the WayFlow
    // step number and the history-derived output, and a gate input of the same
    // name would shadow the real value. Strip them from ALL
    // pendingApproval-derived values: the explicit gate-input merge AND the
    // `spreadFromOutput` fallback that re-parses pendingApproval when history is
    // empty. A `spreadFromOutput` derived from HISTORY is preserved
    // (`historyText !== undefined`).
    //
    // cinatra#1796 teardown: the reviewer-output envelope keys
    // (`contentType`/`contentBundle`/`summary`) are NO LONGER reserved — the
    // host synthesizes no envelope, so there is nothing for a gate input to
    // disable or shadow. A gate that genuinely declares one of those names as a
    // render input now reaches its renderer, which is the correct behaviour for
    // an extension-owned key the host has no opinion about.
    const stripReserved = (o: Record<string, unknown>): Record<string, unknown> =>
      Object.fromEntries(
        Object.entries(o).filter(([k]) => !HOST_TRANSPORT_KEYS.includes(k)),
      );
    const gateInputValues = stripReserved(interruptPayload);
    const spreadSafe =
      historyText === undefined ? stripReserved(spreadFromOutput) : spreadFromOutput;
    // cinatra#4457 — A RUN INPUT NEVER FILLS A VALUE-SURFACING GATE'S OWN KEY.
    // Such a gate's values reach the host only as its own message (or its
    // pendingApproval). When the message is absent, cut short or does not parse
    // as one object, `spreadSafe` is {} and a stored run input of the same name
    // would be drawn as the gate's value: a person approves one list while the
    // next step receives another. So the gate's keys are left out of the run's
    // inputs here; each takes the gate's own value or stays absent, and the keys
    // left absent ride in the gate's schema so the readers that merge the run's
    // inputs again (hitl-context.ts) leave them out too. A gate without the flag
    // whose template the host read has no keys here and keeps its values
    // byte-identical. When the keys could not be read (null), every run input
    // is withheld and listed.
    const gateRunInputs = (run.inputParams ?? {}) as Record<string, unknown>;
    const keysWithheldFromRunInputs =
      wayflowSurfaceGateInputKeys ?? Object.keys(gateRunInputs);
    const gateOwnValueKeys = new Set([
      ...Object.keys(gateInputValues),
      ...Object.keys(spreadSafe),
    ]);
    const gateKeysNotFromRunInputs = keysWithheldFromRunInputs.filter(
      (k) => !gateOwnValueKeys.has(k),
    );
    // Only the host writes the list: a schema source that already holds the
    // key (the gate's pendingApproval when the step has no schema, or a pack's
    // own step schema) loses it, so a gate cannot withhold run inputs itself.
    const gateSchemaSource = (wayflowSchema ?? interruptPayload) as Record<string, unknown>;
    // cinatra#5951 — THE STEP'S DRAWING HINT RIDES ON A ROAD OF ITS OWN. It is
    // read from the step's own message only (its pendingApproval and the output
    // it handed over, in the order the values below lay them), never from the
    // run's inputs, and handed on in the schema under GATE_DRAWING_HINT, which
    // only the host writes: a schema source that already holds the key loses it.
    // cinatra#5971 — AND ONLY FROM ITS DECLARED PLACE: the input the step names
    // in `drawingHintFrom`. No key of the message is a hint by its name, so a
    // step whose input is named like the hint is drawn as an ordinary question.
    const stepDrawingHintFrom = readPausedStepDrawingHintFrom(pauseTemplate?.approvalPolicy?.steps, wayflowStepNumber);
    const stepMessageHint =
      stepDrawingHintFrom === null
        ? undefined
        : Object.prototype.hasOwnProperty.call(spreadSafe, stepDrawingHintFrom)
          ? spreadSafe[stepDrawingHintFrom]
          : Object.prototype.hasOwnProperty.call(gateInputValues, stepDrawingHintFrom)
            ? gateInputValues[stepDrawingHintFrom]
            : undefined;
    const stepDrawingHint = readDrawingHint(stepMessageHint);
    // cinatra#6437: the mark of a review step is the host's alone too. This gate asks
    // for the review of such a step when no review could be opened for its work.
    const isGateOfReviewStep = !pauseChoice && !gateAsksForContext && !!wayflowArtifactReviewTargetsInput;
    const gateSchemaBase = {
      ...withoutKeys(withoutGateKeysList(gateSchemaSource), [GATE_DRAWING_HINT, GATE_OF_REVIEW_STEP]),
      ...(isGateOfReviewStep ? { [GATE_OF_REVIEW_STEP]: true } : {}),
    };
    const enrichedValues: Record<string, unknown> = {
      ...withoutKeys(gateRunInputs, keysWithheldFromRunInputs),
      ...gateInputValues,
      ...spreadSafe,
      ...(wayflowStepNumber !== null ? { stepNumber: wayflowStepNumber } : {}),
      ...(interruptOutput !== undefined ? { output: interruptOutput } : {}),
    };
    // This legacy in-panel gate writes NO row: the AG-UI INTERRUPT frame is its
    // only human-answerable artifact, and the approval surfaces read it back
    // through `deriveRunHitlContext`. So the frame is emitted, read back, and
    // only THEN does the run enter `pending_approval` — an unreadable frame
    // lands the run `failed` with a named error rather than parking it on a gate
    // that renders as an empty, unanswerable shell.
    //
    // Multi-gate re-emit (`fromStatus === "pending_approval"`) performs no
    // transition on success — `pending_approval -> pending_approval` is not a
    // legal edge — but an unverified re-emit still fails the run: a gate that
    // lost its artifact strands the run exactly as hard on the second visit as
    // on the first.
    const wayflowGateId = `wayflow-${task.id}`;
    const parkOutcome = await parkAtHumanGate({
      runId,
      gateLabel: `WayFlow gate ${wayflowGateId}`,
      asksForContext: gateAsksForContext,
      alreadyParked: fromStatus === "pending_approval",
      buildArtifact: async () => ({
        schema: withStepDrawingHint(
          gateKeysNotFromRunInputs.length > 0
            ? { ...gateSchemaBase, [GATE_KEYS_NOT_FROM_RUN_INPUTS]: gateKeysNotFromRunInputs }
            : gateSchemaBase,
          stepDrawingHint,
        ),
        xRenderer: wayflowXRenderer,
        values: enrichedValues,
        reviewTaskId: wayflowGateId,
      }),
      emitInterrupt: (artifact) => {
        // A context ask is core's context step (cinatra#5941): no step surface,
        // and asked first, so a choice is never published for a context ask.
        if (gateAsksForContext) {
          lifecyclePauseAdapter.onInterrupt(artifact.schema, artifact.xRenderer, artifact.values, artifact.reviewTaskId);
          return;
        }
        if (pauseChoice) {
          const listed = readChoiceRows(signedChoiceMessage ? historyText : undefined, pauseChoice.declaration);
          const rows = listed.state === "rows" ? listed.rows : listed.state === "empty" ? [] : undefined;
          adapter.onInterrupt(artifact.schema, artifact.xRenderer, artifact.values, artifact.reviewTaskId, undefined, { declaration: pauseChoice.declaration, rows });
          return;
        }
        adapter.onInterrupt(
          artifact.schema,
          artifact.xRenderer,
          artifact.values,
          artifact.reviewTaskId,
        );
      },
      readBackGate: (id) => readLatestAgUiInterrupt(id),
      // The durable fallback for this gate (cinatra#2748). The seam calls it only
      // after the read-back verified the frame, so the row mirrors a gate a human
      // really was shown. The event log expires; this row does not.
      persistArtifact: async (artifact) => {
        // cinatra#6472: the draft the run holds at this pause. Without it the person's answer files nothing.
        const draftsToFile = await (async () => readDraftsToFile(runId, run.orgId))().catch((err: unknown) => {
          console.warn("[wayflow] the draft of a paused run could not be read", { runId }, err instanceof Error ? err.name : "error");
          return undefined;
        });
        const row = {
          ...(draftsToFile ? { draftsToFile } : {}),
          runId,
          reviewTaskId: artifact.reviewTaskId,
          xRenderer: artifact.xRenderer,
          inputSchema: artifact.schema,
          ...(pauseChoice && signedChoiceMessage ? { signedChoiceNode: pauseChoice.gateNode } : {}),
          values: artifact.values,
          ...(artifact.fieldName ? { fieldName: artifact.fieldName } : {}),
        };
        // cinatra#5983: the row of a sender's reply lands only while the run still holds that sender's token.
        return sendFence ? writeFencedHitlGateArtifact(row, sendFence) : writeDurableHitlGateArtifact(row);
      },
      parkRun: async () => {
        try {
          await transitionRunStatus(runId, fromStatus, "pending_approval", { pauseTaskId: task.id, ...legFence }, authority);
        } catch (e) {
          if (e instanceof RunTransitionError && e.code === "stale_from_status") return;
          throw e;
        }
        // THE RUN STATES ITS MOMENT (cinatra#2928) — and only now.
        //
        // AFTER THE WINNING CAS, for the reason the setup loop states it there:
        // winning is the only proof the run is really parked here, and a record
        // written before the transition can outlive a concurrent stop.
        //
        // THE CONTEXT GATE ONLY (cinatra#3221, fix leg 6). The caution beside the
        // setup loop stands unchanged: an ordinary WayFlow gate is an APPROVAL of
        // work already done, and recording it as an input ask would make every
        // surface tell a review gate as "needs your input". A CONTEXT gate is not
        // that gate — it is the agent asking the human to pick what it should
        // work from, which is what the `hitl` moment IS — and it is the fourth
        // gate the ratified drawing names, the one the rail carries nowhere else.
        // Its moment was never written, so the row the run page reads carried no
        // moment, the rail's classifier read false, and the page elected nothing
        // on the very gate the reader was standing at. Every other WayFlow gate
        // leaves this branch untouched and its row byte-identical.
        if (gateAsksForContext) {
          await onAgentHitl({
            run: { id: runId, orgId: run.orgId, status: "pending_approval" },
            screenRef: wayflowGateId,
            authority,
          });
        }
      },
      failRun: async (error) => {
        // cinatra#3007 — even here, `failed` is terminal. A run that wrote an
        // artifact in an earlier node has produced output a review may be open
        // on, and the invariant does not make an exception for an
        // infrastructure failure: the run holds at that review and the decision
        // releases it to the failure it was going to reach anyway.
        if (
          await producedReviewHoldsRun({
            runId,
            orgId: run.orgId,
            fromStatus,
            stepResults: [],
            withheld: { status: "failed", error },
            authority,
            resumeLeg: legFence?.resumeLeg,
            attemptGeneration: legFence?.attemptGeneration,
            attempt,
            ...sendFenceArg,
            where: "human gate",
          })
        ) {
          return;
        }
        await transitionRunStatus(runId, fromStatus, "failed", { error, ...legFence }, authority).catch((e) => {
          if (e instanceof RunTransitionError && e.code === "stale_from_status") return;
          throw e;
        });
      },
    });
    // AND ON A RE-EMIT, WHICH PARKS NOTHING. A gate that arrives while the run is
    // ALREADY `pending_approval` performs no transition — `pending_approval ->
    // pending_approval` is not a legal edge — so `parkRun` never runs and the
    // moment above is never stated. The run is nonetheless standing at THIS
    // context gate now, and the row has to say so (and name this gate's screen,
    // not the previous one's). `onAgentHitl` carries its own
    // `onlyWhileStatus` guard, so a run that left the park between the read-back
    // and here records nothing.
    if (gateAsksForContext && parkOutcome.outcome === "re-emitted") {
      await onAgentHitl({
        run: { id: runId, orgId: run.orgId, status: "pending_approval" },
        screenRef: wayflowGateId,
        authority,
      });
    }
    return;
  }

  if (taskState === "failed") {
    const firstFailPart = task.status?.message?.parts?.[0] as { text?: string } | undefined;
    // cinatra#5989: an answer the runtime refused for want of a conversation fails the run with a reason a person can
    // act on; any other failure keeps its own text.
    const refused = refusedAnswerReason((task as { history?: ReadonlyArray<HistoryMessage> }).history);
    await failWayflowRun(refused ?? firstFailPart?.text ?? "WayFlow task failed", "wayflow failed");
    return;
  }

  // Default: completed (or unknown — treat as terminal-success).
  const rawHistory = task.history;
  // Extract structured EndNode outputs from the synthetic
  // sentinel DataPart message before any text-extraction reads the history,
  // and strip the sentinel from the working history so it cannot shadow
  // the real last-assistant text message (`lastAgentMessage` below) or
  // leak into the persisted `scrubbedHistory` payload.
  const endNodePart = readEndNodePart(rawHistory);
  const endNodeOutputs = endNodePart?.outputs ?? null;
  // The pause claims (cinatra#3745) are recorded at their interrupts; the
  // stored history keeps its messages and drops only the claims.
  // cinatra#4264: the step snapshots live in agent_run_step_snapshots only.
  // cinatra#4264 B1b: a segment run's first message keeps its snapshots'
  // nodes and sha256 only; their values live in agent_run_step_snapshots.
  const history = redactSegmentRequests(
    stripSegmentReceipts(
      stripStepSnapshotClaims(
        stripCinatraGateNodeClaims(stripCinatraEndNodeOutputMessages(rawHistory)),
      ),
    ),
  );
  // A2A spec: role is "user" | "agent". Cinatra also emits "assistant". Accept BOTH.
  const lastAgentMessage = history?.slice().reverse().find((m) => m?.role === "agent" || m?.role === "assistant");
  // Narrow parts at access time — the signature accepts `unknown[]` so all three
  // call sites can pass WayFlow's discriminated `Part[]` (TextPart | DataPart | FilePart)
  // without an unsafe cast at the boundary.
  const finalText: string =
    (lastAgentMessage?.parts as Array<{ kind?: string; text?: string }> | undefined)
      ?.filter((p) => p.kind === "text" && typeof p.text === "string")
      .map((p) => p.text!)
      .join("") ?? "";
  let parsedOutput: unknown = finalText;
  try {
    parsedOutput = JSON.parse(finalText);
  } catch {
    // not JSON — keep raw text
  }

  if (finalText.length > 0) {
    const messageId = randomUUID();
    await Promise.resolve(
      publishAgUiEvent(runId, { type: "TEXT_MESSAGE_START", messageId, timestamp: Date.now() } as never),
    ).catch(() => undefined);
    await Promise.resolve(
      publishAgUiEvent(runId, { type: "TEXT_MESSAGE_CONTENT", messageId, delta: finalText, timestamp: Date.now() } as never),
    ).catch(() => undefined);
    await Promise.resolve(
      publishAgUiEvent(runId, { type: "TEXT_MESSAGE_END", messageId, timestamp: Date.now() } as never),
    ).catch(() => undefined);
  }

  const scrubbedHistory = scrubWayflowHistoryCredentials(history);

  // Defense-in-depth same-status short-circuit (completed -> completed is
  // a terminal-state already-locked condition, would also throw illegal_transition).
  if (fromStatus === "completed") {
    return;
  }

  // Declarative artifact materialization (cinatra#923) — runs BEFORE the
  // one terminal transition so the per-output {artifactId,
  // representationRevisionId} refs (or per-output failures) splice into the
  // SAME stepResults payload: no second transition, no second write path.
  // `materializeRunArtifacts` never throws by contract (every failure is a
  // visible per-output outcome); the catch below is defense-in-depth.
  //
  // cinatra#2486 — the outcome is LOAD-BEARING, not advisory. A failed
  // materialization used to be logged + spliced into stepResults while the run
  // still transitioned to `completed`, so "the run is green" could mean
  // "silently produced nothing" (registry unreachable ⇒ the wholesale
  // `(binding-resolution)` outcome; a write node whose output did not parse
  // into the bound shape ⇒ a per-binding `titleFrom`/`contentFrom` outcome).
  // The run now lands on the SURFACED-failure path instead — see the
  // materialization-honesty branch below.
  //
  // Dynamic import keeps the host artifact stack out of this module's static
  // graph (same posture as the nango-system import below).
  let artifactMaterializations: Array<Record<string, unknown>> = [];
  // cinatra#4264 B1b — a Regenerate segment run executes only the step and its
  // filing node: its end exposes the filing node's outputs, not the template's
  // end-node bindings, and its one write is claimed by the repair completer.
  // Neither the end-node binding materialization nor the default road below
  // runs for it. A repair row that is missing or cannot be read is never
  // taken for an ordinary run: the run fails (the materialization-honesty
  // gate below) and nothing is written.
  const segmentRunClass = await classifyRegenerateSegmentRun({ id: runId, sourceType: run.sourceType });
  if (segmentRunClass === "segment") {
    console.log(`[artifact-materializer] run=${runId} is a Regenerate segment; end-node bindings not materialized`);
  } else if (segmentRunClass === "unreadable") {
    artifactMaterializations = [
      {
        ok: false,
        outputId: "(regenerate-segment)",
        nodeId: null,
        extension: null,
        error: "the run's repair row is missing or could not be read, so whether it is a Regenerate segment is unknown; nothing was materialized",
      },
    ];
  } else {
    try {
      const { materializeRunArtifacts } = await import(
        "@/lib/artifacts/run-artifact-materializer"
      );
      artifactMaterializations = (await materializeRunArtifacts({
        runId,
        orgId: run.orgId,
        templateId: run.templateId,
        packageVersion: run.packageVersion,
        createdBy: run.runBy,
        endNodeOutputs,
        ...(sendFence ? { writeGuard: sendFenceTx2Guard(runId, sendFence) } : {}),
      })) as unknown as Array<Record<string, unknown>>;
      for (const outcome of artifactMaterializations) {
        if (outcome.ok !== true) {
          console.warn(
            `[artifact-materializer] run=${runId} output=${String(outcome.outputId)} extension=${String(outcome.extension ?? "?")} failed: ${String(outcome.error)}`,
          );
        }
      }
    } catch (err) {
      console.warn(
        `[artifact-materializer] run=${runId} materialization pass threw (recorded in stepResults; the run fails honestly):`,
        err instanceof Error ? err.message : err,
      );
      artifactMaterializations = [
        {
          ok: false,
          outputId: "(materializer)",
          nodeId: null,
          extension: null,
          error: `materialization pass failed: ${err instanceof Error ? err.message : String(err)}`,
        },
      ];
    }
  }

  // cinatra#2486 — materialization-honesty gate.
  //
  // Any `ok:false` outcome means the run did NOT deliver an artifact it was
  // asked to deliver. Presenting that as a clean success is the silent-failure
  // contract violation this gate closes: the run lands `failed`, carrying the
  // materialization reason in `agent_runs.error` (the run status/UI surface)
  // and the FULL per-output outcome list in the same `stepResults` payload the
  // success path writes — nothing is lost, only the verdict changes.
  //
  // Fail-CLOSED on purpose, covering both grounded triggers:
  //   * `(binding-resolution)` — the package's bindings could not be read at
  //     all (registry unreachable). We cannot prove the run owed no artifact,
  //     so we do not claim success. (`materializeRunArtifacts` returns `[]` —
  //     never a failure outcome — for a template with no package, so a
  //     genuinely binding-free run is untouched by this gate.)
  //   * a per-binding resolution/validation/write failure — a declared
  //     artifact was demonstrably not written.
  // A MIXED batch fails too: a partially materialized run is not a success.
  const materializationFailures = artifactMaterializations.filter(
    (outcome) => outcome.ok !== true,
  );

  // THE DEFAULT ROAD (cinatra#3029, epic #3023 W5 — plan items 0.17/0.18).
  //
  // RETIRED HERE: the response-text derivation. Until this slice the terminal
  // path captured the run's whole final RESPONSE TEXT into a one-row outbox, a
  // post-terminal job typed that one blob against the agent's declared output
  // types only, and on a miss the output was DROPPED with a "not captured"
  // advisory — so undeclared work the run really made never became an artifact,
  // and one bound output switched derivation off for the whole agent.
  //
  // AFTER: the pickup runs ONCE PER END-NODE OUTPUT at or above the document
  // floor that no binding names, types each one through the detection ladder,
  // and writes it through THE ONE write path with one ledger row per item under
  // a reserved id, deduping identical bytes within the run. The response TEXT is
  // not an output and takes no road; a datum below the floor takes no road; bytes
  // every rung refuses land under the binary base. Nothing is dropped, so the
  // advisory retires with the road that needed it.
  //
  // Emitted FILES are the other half of the pickup (plan item 0.22, cinatra#3030):
  // the runner lists the run's own outputs folder where that folder lives, so a
  // run that declared NO end-node output can still have emitted files. That is
  // why the road runs on every clean terminal success and not only when the
  // sentinel carried structured outputs.
  //
  // NOT part of the #2486 materialization-honesty gate: a DECLARED binding that
  // fails is a broken promise and fails the run (above); an UNDECLARED output the
  // default road could not file is a visible per-output outcome on the run's own
  // record. The pickup never throws.
  let defaultRoadPickups: Array<Record<string, unknown>> = [];
  // cinatra#4264 B1b: a Regenerate segment run's one write is the filing
  // node's, claimed by the repair completer; the default road never runs for
  // it (a second production would make the claim refuse the repair).
  if (materializationFailures.length === 0 && segmentRunClass === "ordinary") {
    try {
      // THE SLOT, not an import (route-graph ratchet): the pickup CORE reaches
      // the ladder, the artifact writer and the pooled-db graph, and this module
      // sits in the reachable first-party graph of the LOCKED dev-perf routes -
      // so even a dynamic import("@/lib/artifacts/default-road-pickup-run")
      // specifier here would pull all of it into every one of those routes.
      // Same posture as the unbound-derivation / GC-reaper runners: the core is
      // BOOT-REGISTERED into a globalThis-backed slot by the system-loops seed
      // phase (src/lib/boot/phases/system-loops.ts), so a worker running from a
      // different bundle instance still sees it. An empty slot means the boot
      // seed has not run in this bundle: the road is skipped LOUDLY and the run
      // verdict is untouched.
      const runner = globalThis.__cinatraDefaultRoadPickupRunner;
      if (!runner) {
        // Skip the ROAD only - never the terminal transition below.
        throw new Error(
          "the default-road pickup runner slot is empty (the boot seed has not run in this bundle)",
        );
      }
      defaultRoadPickups = (await runner.pickup({
        runId,
        orgId: run.orgId,
        templateId: run.templateId,
        packageVersion: run.packageVersion,
        createdBy: run.runBy,
        // A run with no declared end-node outputs still reaches the road for
        // its emitted files (cinatra#3030); the outputs half simply has nothing
        // to look at.
        endNodeOutputs: (endNodeOutputs ?? {}) as Record<string, unknown>,
        // The binding rung already named these; the default road never runs twice
        // over the same output.
        boundOutputIds: artifactMaterializations
          .map((outcome) => outcome.outputId)
          .filter((id): id is string => typeof id === "string"),
        ...(sendFence ? { writeGuard: sendFenceTx2Guard(runId, sendFence) } : {}),
      })) as unknown as Array<Record<string, unknown>>;
      for (const outcome of defaultRoadPickups) {
        if (outcome.ok !== true && typeof outcome.error === "string") {
          console.warn(
            `[default-road] run=${runId} output=${String(outcome.outputId)} took no road: ${outcome.error}`,
          );
        }
      }
    } catch (err) {
      // Defense-in-depth: the pickup never throws by contract.
      console.warn(
        `[default-road] run=${runId} pickup threw (the run's verdict is unchanged):`,
        err instanceof Error ? err.message : err,
      );
      defaultRoadPickups = [];
    }
  }

  // The ONE terminal stepResults payload — identical on the success and the
  // #2486 materialization-failure edge, so a failed run keeps every bit of
  // evidence a green one would have carried (output, structured EndNode
  // outputs, per-output materialization outcomes, scrubbed history).
  const terminalStepResults = [
    {
      kind: "wayflow_response",
      a2aTaskId: task.id,
      output: parsedOutput,
      // Structured EndNode declared outputs are surfaced via
      // the WayFlow synthetic-DataPart sentinel. `packages/a2a/src/
      // agent-executor.ts:stepResultsToArtifact` renders `output_data`
      // as an A2A DataPart artifact for external consumers, and
      // downstream consumers assert on the structured object rather than
      // lossy text fields such as `failures`, `failureCode`, `items`, and
      // `extractionNotes`.
      ...(endNodeOutputs !== null ? { output_data: endNodeOutputs } : {}),
      // Declarative artifact-materialization outcomes (cinatra#923): one
      // entry per declared binding — success refs or a visible failure.
      // Key absent when the run's package declares no bindings.
      ...(artifactMaterializations.length > 0
        ? { artifact_materializations: artifactMaterializations }
        : {}),
      // THE DEFAULT ROAD's per-output outcomes (cinatra#3029): one entry per
      // end-node output the road looked at — the artifact it wrote and the
      // ladder rung that decided its form, or why the output took no road.
      // Key absent when the run emitted no end-node outputs.
      ...(defaultRoadPickups.length > 0
        ? { default_road_pickups: defaultRoadPickups }
        : {}),
      history: scrubbedHistory,
    },
  ];

  // The failure verdict is settled BEFORE the review hold below, because the hold
  // has to carry whichever terminal write it is withholding — a failed run's just
  // as much as a green one's.
  const materializationError =
    materializationFailures.length > 0
      ? describeMaterializationFailure(materializationFailures, artifactMaterializations.length)
      : null;

  // cinatra#3007 — the review moment comes before the terminal status; see
  // `producedReviewHoldsRun`. The artifacts this run produced were written
  // above, and whether one of them opens a review is decided HERE, before either
  // terminal edge.
  if (
    await producedReviewHoldsRun({
      runId,
      orgId: run.orgId,
      fromStatus,
      stepResults: terminalStepResults,
      withheld:
        materializationError !== null
          ? { status: "failed", error: materializationError }
          // cinatra#3029 (PR 3311) RETIRED the response-text derivation outbox on
          // this terminal path, so the terminal write this hold is withholding has
          // no outbox to carry: the withheld payload mirrors the write below
          // (`completedAt` + `stepResults`) exactly, as it must.
          : { status: "completed" },
      authority,
      resumeLeg: legFence?.resumeLeg,
      attemptGeneration: legFence?.attemptGeneration,
      attempt,
      ...sendFenceArg,
      where: "wayflow completed",
    })
  ) {
    return;
  }

  // cinatra#2486 — the surfaced-failure edge. Both `running->failed` and
  // `pending_approval->failed` are legal, matching the two terminal-success
  // edges below (the `fromStatus === "completed"` re-entry already returned
  // above, so no illegal `completed->failed` edge is reachable here).
  if (materializationError !== null) {
    const error = materializationError;
    let failedTransitioned = true;
    await transitionRunStatus(
      runId,
      fromStatus,
      "failed",
      { error, stepResults: terminalStepResults, ...legFence },
      authority,
    ).catch((err) => {
      // stale_from_status: a concurrent stop/cancel already moved the row;
      // skip RUN_ERROR so the UI reflects the DB winner, not us.
      if (err instanceof RunTransitionError && err.code === "stale_from_status") {
        failedTransitioned = false;
        return;
      }
      throw err;
    });
    if (!failedTransitioned) return;
    // Mirror the WayFlow `failed` branch's operator-visible signal so the live
    // run panel shows the reason, not a spinner that silently stops.
    await announceFailedEnd({ runId, error, attemptGeneration });
    return;
  }

  // Write after the materialization gate and before the terminal status.
  // A failed receipt write must never fail the run.
  const finalResponseText = runAnswerText(history, endNodeOutputs, endNodePart?.names);
  if (finalResponseText.length > 0) {
    try {
      await recordRunFinalResponseMessage({ runId, text: finalResponseText, ...sendFenceArg });
    } catch (err) {
      console.warn(
        `[run-final-response-receipt] run=${runId} could not persist the run's final response as a transcript message:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  // Both terminal-success edges are legal:
  //   running          -> completed
  //   pending_approval -> completed
  let transitioned = true;
  await transitionRunStatus(runId, fromStatus, "completed", {
    completedAt: new Date(),
    stepResults: terminalStepResults,
    ...legFence,
  }, authority).catch((err) => {
    // stale_from_status: a concurrent stop/cancel already moved the row;
    // skip RUN_FINISHED so the UI reflects the DB winner, not us.
    if (err instanceof RunTransitionError && err.code === "stale_from_status") {
      transitioned = false;
      return;
    }
    throw err;
  });

  if (!transitioned) return;

  // 1. Publish terminal AG-UI event immediately so the operator's UI shows
  //    "completed" without waiting on autosave latency.
  await Promise.resolve(
    publishAgUiEvent(runId, {
      type: "RUN_FINISHED",
      threadId: runId,
      runId,
      status: "completed",
      timestamp: Date.now(),
    } as never),
  ).catch(() => undefined);

  // 2. Trigger autosave sidecar AFTER RUN_FINISHED — non-blocking by contract.
  //    Mirrors the writeHitlPrompt sidecar pattern (review-task-actions.ts:215-223).
  //    The .catch() wrapper is required: a
  //    flag-read failure or LLM error must NOT destabilize the WayFlow state
  //    machine. The autosave is gated by the global skill_autosave.enabled
  //    flag — when disabled (default) the helper short-circuits before any
  //    DB read. Current limitation: single-user-only; thread session userId
  //    before enabling multi-user autosave.
  runSkillAutosaveOnRunCompletion(runId).catch((e) => {
    console.warn(`[skill-autosave] autosave failed, run=${runId}`, e);
  });
}

// ---------------------------------------------------------------------------
// Orchestrator readiness gate.
// ---------------------------------------------------------------------------

/**
 * Orchestrator readiness gate.
 *
 * Called at execution start. For orchestrator-type templates, verifies every
 * declared agentDependency resolves to an INSTALLED template — defined as a
 * published template row with a matching packageName. Draft and archived
 * templates do NOT satisfy the gate (installing a package publishes a row, so
 * "published" is the correct filter).
 *
 * Leaf and proxy types return immediately without issuing any DB query
 * (fast path preserved; Anti-Pattern: routing on agentDependencies.length is wrong).
 *
 * This check is state-dependent and runs on every execution start — not at
 * install time — so upgrade/reinstall flows remain unblocked (Pitfall 6).
 *
 * cinatra#1058 — per-kind optional behavior. Each agent_dependencies entry now
 * carries a `requirement` (bare-string value ⇒ "required"; the legacy shape).
 *   - A missing REQUIRED sub-agent hard-fails the run (unchanged actionable copy).
 *   - A missing OPTIONAL sub-agent routes to STOP-RUN-HITL: the readiness gate
 *     throws {@link OrchestratorOptionalDepsUnavailableError}, which the worker
 *     catch converts to a `pending_input` pause (surfaced to a human) rather
 *     than a `failed` run. Required always wins when both are missing.
 */
export class OrchestratorOptionalDepsUnavailableError extends Error {
  override readonly name = "OrchestratorOptionalDepsUnavailableError";
  readonly code = "ORCHESTRATOR_OPTIONAL_DEPS_UNAVAILABLE" as const;
  readonly missingOptional: string[];

  constructor(missingOptional: string[]) {
    super(
      `Run paused for input — optional sub-agent(s) not installed: ${missingOptional.join(", ")}. ` +
        `Install ${missingOptional[0]}` +
        (missingOptional.length > 1 ? " (and others)" : "") +
        ` and resume the run to include their step(s).`,
    );
    this.missingOptional = missingOptional;
  }
}

export async function assertOrchestratorReady(
  template: AgentTemplateRecord,
): Promise<void> {
  // Accept both "orchestrator" and OAS-aligned "flow".
  if (template.type !== "orchestrator" && template.type !== "flow") return;
  const deps = template.agentDependencies ?? {};
  const depNames = Object.keys(deps);
  if (depNames.length === 0) return;

  const missingRequired: string[] = [];
  const missingOptional: string[] = [];
  for (const pkgName of depNames) {
    // Normalize the union value: a bare string is a legacy/required range; an
    // object carries the projected edge's requirement (cinatra#1058).
    const raw = deps[pkgName];
    const requirement: "required" | "optional" =
      typeof raw === "string" ? "required" : raw.requirement;
    const requiredRange = typeof raw === "string" ? raw : raw.range;
    const found = await readAgentTemplates({
      packageName: pkgName,
      status: "published",
      limit: 1,
    });
    if (found.items.length === 0) {
      (requirement === "optional" ? missingOptional : missingRequired).push(pkgName);
    } else {
      // Warn when the installed version doesn't satisfy the declared semver range.
      // Not a hard block — preserves existing flows; a future phase can promote this.
      const installedVersion = found.items[0]?.packageVersion;
      if (installedVersion && requiredRange && !semver.satisfies(installedVersion, requiredRange)) {
        console.warn(
          `[agent-builder] Orchestrator sub-agent ${pkgName}@${installedVersion} does not satisfy required range ${requiredRange}`,
        );
      }
    }
  }

  // Required missing ⇒ hard fail (wins over any optional-missing). Unchanged copy.
  if (missingRequired.length > 0) {
    throw new Error(
      `Orchestrator cannot run — missing installed sub-agents: ${missingRequired.join(", ")}. ` +
        `Run \`cinatra agents install ${missingRequired[0]}\`` +
        (missingRequired.length > 1 ? " (and others)" : "") +
        " first.",
    );
  }
  // Only optional deps missing ⇒ stop-run-hitl (pause, don't fail).
  if (missingOptional.length > 0) {
    throw new OrchestratorOptionalDepsUnavailableError(missingOptional);
  }
}

// ---------------------------------------------------------------------------
// BullMQ worker function
// ---------------------------------------------------------------------------

/**
 * cinatra#3582 — IS THIS REQUIRED FIELD ALREADY ANSWERED?
 *
 * The setup loop used to read KEY PRESENCE alone, so a run created with
 * `brief: ""` had nothing pending: it never parked, never asked, and dispatched
 * with an empty brief that failed at the agent's first step. Presence is not an
 * answer — a blank value is the same silence an absent key is, read with the
 * file's own `isEmptyDeclaredValue`.
 *
 * A field that declares a `default` IS answered, by that default: the run
 * carries it and the loop must not ask (the same ruling the approval road takes
 * in review-task-actions.ts, cinatra#3452).
 */
export function setupFieldIsAlreadyAnswered(
  fieldSchema: Record<string, unknown>,
  inputParams: Record<string, unknown>,
  fieldName: string,
): boolean {
  if (!Object.prototype.hasOwnProperty.call(inputParams, fieldName)) return false;
  if (Object.prototype.hasOwnProperty.call(fieldSchema, "default")) return true;
  return !isEmptyDeclaredValue(inputParams[fieldName]);
}

/**
 * Does the trigger a run holds when setup ends let the run start now? (cinatra#6940)
 *
 * A disabled or stopped trigger starts nothing, and neither does a recurring
 * schedule (each tick starts a copy, never this run) or a one-off whose time is
 * ahead. The release stamp is not asked: a disabled "right after setup" carries one.
 *
 * A one-off whose time has PASSED goes on to dispatch, as it always has: there the
 * gate decides on an agent with a held step, and nothing else waits.
 */
function triggerStartsAtSetupEnd(trigger: TriggerRecord): boolean {
  if (!trigger.enabled || trigger.stoppedAt) return false;
  if (trigger.triggerType === "recurring") return false;
  if (trigger.triggerType === "immediate") return true;
  return trigger.scheduledAt != null && trigger.scheduledAt.getTime() <= Date.now();
}

export async function runAgentBuilderExecutionJob(
  data: {
    runId: string;
    gateAttempt?: number;
    scopeRecheckPark?: number;
    // cinatra#2523: set ONLY by the setup-approval resume (review-task-actions).
    // Marks this leg as "the user just submitted the setup form", which is the
    // one leg that owes the trigger step before it may dispatch.
    resumedFromSetup?: boolean;
    // cinatra#3007: set ONLY by the worker's unrecordable-hold re-delivery. Its
    // presence makes this leg a hold recovery rather than a dispatch.
    producedReviewHold?: ProducedReviewRecovery;
    producedReviewHoldPark?: number;
    producedReviewHoldChain?: string;
  },
  jobId: string,
): Promise<void> {
  const { runId } = data;
  // ProjectContext propagation. Read the
  // run row OUTSIDE the inheritance frame so the read itself does not
  // accidentally tag substrate-look-up rows. Then wrap the actual
  // execution body in `mcpRequestContextStorage.run({ ...prev,
  // projectContext: { projectId } })` so every artifact/object write
  // inside the run inherits `objects.project_id = run.projectId` via the
  // canonical writer's frame read.
  //
  // The frame is established whether `run.projectId` is a UUID or NULL —
  // NULL is the explicit ambient-project signal that downstream writers
  // recognise (no auto-tag). Establishing the frame ALWAYS is safer than
  // gating on truthy projectId: a stale outer frame from the BullMQ
  // worker pool can no longer leak into a non-project run.
  const probeRun = await readAgentRunById(runId);
  if (!probeRun) {
    console.log(`[agent-builder] run ${runId} not found, skipping`);
    return;
  }
  const prev = mcpRequestContextStorage.getStore();
  // cinatra#4762: the attempt this job executes, captured once here from the same read. Every produced event the
  // run's writers record inside this frame carries it (producerAttemptForRun), never a later read of the run row.
  const next: McpRequestContext = {
    ...(prev ?? {}),
    // The run is no call of the person in whose request its job was started (cinatra#7169).
    ...(prev?.personOfCall ? { personOfCall: null } : {}),
    projectContext: { projectId: probeRun.projectId ?? null },
    runAttempt: { runId, resetGeneration: probeRun.resetGeneration ?? 0 },
  };
  return mcpRequestContextStorage.run(next, () =>
    runAgentBuilderExecutionJobInner(data, jobId),
  );
}

/** The class name of a thrown value, for a log line that must not carry the
 * value's own text (a storage error can carry the statement's parameters). */
function thrownClassName(err: unknown): string {
  const name = err instanceof Error ? err.name : typeof err;
  return /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/.test(name) ? name : "Error";
}

/**
 * cinatra#4424: a lifecycle repair run gets the reviewer's findings in the
 * input that the template it EXECUTES declares (`repairFindingsInput`). The
 * dispatch drain projected them under the declaration it read when it created
 * the run; a re-import between that read and this start (a crash and re-drain
 * over the existing deterministic run, or a run that waited in the queue) can
 * change it. Given the lifecycle_config of the template the run start loaded,
 * this writes the difference (`reconcileRepairFindingsInput`) and updates
 * `run.inputParams` in place. A no-op for a run that is not a lifecycle
 * repair, for a template that declares no findings input, and when the run
 * already carries the text there.
 *
 * Returns false when it has moved the run queued -> failed: the write failed,
 * or the template declares a findings input and the run carries no repair
 * request object to build the text from. The stored error is a fixed message
 * that names the input; the cause is logged by its class name only, never by
 * its text. A failed write is terminal for the run (it does not park and
 * retry), also when the row was written and only the read-back after it
 * failed. If that status write fails too, its error propagates to the job
 * runner, as for the other pre-dispatch failures. `updateAgentRunInputParams`
 * reads the row, merges and writes the whole value: it is not a compare-and-set,
 * so a second writer of the same run's inputs at the same moment (a duplicate
 * delivery of this job) can overwrite the key.
 */
async function bindRepairFindingsInputAtStart(
  runId: string,
  run: AgentRunRecord,
  lifecycleConfig: string | null,
  executionAuthority: ReturnType<typeof mintAgentRunExecutionAuthority>,
): Promise<boolean> {
  if (run.sourceType !== "lifecycle_repair") return true;
  const reconciliation = reconcileRepairFindingsInput(
    parseLifecycleConfigText(lifecycleConfig),
    run.inputParams ?? {},
  );
  if (!reconciliation) return true;
  const fail = async (message: string, logLine: string): Promise<false> => {
    console.error(`[agent-builder] run ${runId} rejected before dispatch: ${logLine}`);
    await transitionRunStatus(runId, "queued", "failed", { error: message }, executionAuthority);
    return false;
  };
  if ("noRequest" in reconciliation) {
    const message =
      `Repair run cannot start: it carries no repair request for its findings input "${reconciliation.input}"`;
    return fail(message, message);
  }
  try {
    const updated = await updateAgentRunInputParams(runId, reconciliation.write);
    run.inputParams = updated.inputParams;
    return true;
  } catch (err) {
    const message = `Repair run cannot start: its findings input "${reconciliation.input}" could not be written`;
    return fail(message, `${message} (${thrownClassName(err)})`);
  }
}

// Extracted inner. The outer wraps in the
// ProjectContext frame; the inner contains the job body, unchanged except for
// the moved run-row read (probeRun above is re-read here for clarity).
async function runAgentBuilderExecutionJobInner(
  data: {
    runId: string;
    gateAttempt?: number;
    scopeRecheckPark?: number;
    // cinatra#2523 — see the outer signature.
    resumedFromSetup?: boolean;
    // cinatra#3007 — see the outer signature.
    producedReviewHold?: ProducedReviewRecovery;
    producedReviewHoldPark?: number;
    producedReviewHoldChain?: string;
  },
  jobId: string,
): Promise<void> {
  const { runId } = data;
  // gateAttempt threading. Dispatcher writes
  // `{ ...job.data, gateAttempt: err.nextAttempt }` via `job.updateData(...)`
  // before calling `job.moveToDelayed(...)`, so each re-queue increments.
  const currentGateAttempt = typeof data.gateAttempt === "number" ? data.gateAttempt : 0;
  // cinatra#2485 C: how many times this job already parked on an UNREADABLE
  // fire-time scope recheck. Written back by the dispatcher's re-delay branch
  // (`job.updateData`), exactly like `gateAttempt` above, so the cap survives
  // the moveToDelayed round-trip.
  const currentScopeRecheckPark =
    typeof data.scopeRecheckPark === "number" ? data.scopeRecheckPark : 0;

  // 1. Read run row
  const run = await readAgentRunById(runId);
  if (!run) {
    console.log(`[agent-builder] run ${runId} not found, skipping`);
    return;
  }
  // cinatra#4762: this read decides what the job dispatches, so the frame's attempt must be the one it read. A retry's
  // reset between the entry's read and this one raised the generation: the frame is refreshed to the generation read
  // here and the job starts again under it, so its writers never stamp the new attempt's output with the old one. The
  // dispatch's queued -> running compare-and-set lands only at that generation (attemptGeneration), so a reset after
  // this read dispatches nothing under it; when that CAS is stale and the run is queued again at a newer generation,
  // the job starts again here (supersededAttempt), since the newer attempt's enqueue may have found this job's id taken.
  const frame = mcpRequestContextStorage.getStore();
  if (frame?.runAttempt?.runId === runId && frame.runAttempt.resetGeneration !== (run.resetGeneration ?? 0)) {
    return mcpRequestContextStorage.run(
      { ...frame, runAttempt: { runId, resetGeneration: run.resetGeneration ?? 0 } },
      () => runAgentBuilderExecutionJobInner(data, jobId),
    );
  }
  // A read that FAILS is not a read that found the run unchanged: the newer attempt may be queued with no job of its
  // own, so the job starts again and its entry read decides (it skips a run that is not queued, and throws when the
  // run cannot be read at all). Starting again is harmless when nothing is queued; skipping would strand the attempt.
  const supersededAttempt = async (): Promise<boolean> => {
    let now: Awaited<ReturnType<typeof readAgentRunById>>;
    try {
      now = await readAgentRunById(runId);
    } catch (err) {
      console.warn(`[agent-builder] run ${runId} unreadable after a stale dispatch (${thrownClassName(err)}) — starting the job again`);
      return true;
    }
    return now?.status === "queued" && (now.resetGeneration ?? 0) !== (run.resetGeneration ?? 0);
  };
  // cinatra#1939 wave 2 (§2b): mint the SYSTEM dispatch authority ONCE at job
  // entry (scoped to this run's org) and thread it into every status transition
  // this worker drives — dispatch (run.execute) and terminal finalize
  // (run.complete) — including handleWayflowTaskState below.
  const executionAuthority = mintAgentRunExecutionAuthority(run.orgId);
  // cinatra#3007 — a RE-DELIVERY that exists only to record a hold the previous
  // attempt could not write. It dispatches nothing: the run already ran, and it
  // is sitting non-terminal because that attempt could not write down that it
  // still owed a produced-output review. Placed before the not-queued skip
  // because the run this leg is for is precisely NOT queued.
  const holdRecovery = data.producedReviewHold;
  if (holdRecovery) {
    if (run.status === "completed" || run.status === "failed" || run.status === "stopped") {
      console.log(
        `[produced-review-hold] run ${runId} already ${run.status} — recovery leg has nothing to do`,
      );
      return;
    }
    await recoverProducedReviewHold({
      runId,
      run: { ...run, status: run.status as AgentRunStatus },
      recovery: holdRecovery,
      authority: executionAuthority,
      park:
        typeof data.producedReviewHoldPark === "number" ? data.producedReviewHoldPark : 0,
      chain: data.producedReviewHoldChain,
    });
    return;
  }
  if (run.status !== "queued") {
    // Federated children parked by WaitingForHumanError may retry
    // after resume transitions them to a terminal state. If the child reached
    // "failed"/"stopped" while parked, re-throw so BullMQ sees a job-level failure
    // and failParentOnFailure cascades to the orchestrator flow — aligning BullMQ
    // job telemetry with run telemetry. For "completed", the quiet return is correct
    // (FlowProducer proceeds to rollup normally).
    if (run.parentRunId && (run.status === "failed" || run.status === "stopped")) {
      throw new Error(
        `Child run ${runId} already terminal (${run.status}) — surfacing to parent flow`,
      );
    }
    console.log(`[agent-builder] run ${runId} not queued (status: ${run.status}), skipping`);
    return;
  }

  // cinatra#1940 P3 (Decision 1, worker-start row): the archived-org
  // pre-check, before any dispatch work (template load / status transition).
  // Fail-open on `null` (unknown) — this is routing/UX; the guarded
  // queued→running CAS below is the kernel backstop for the race window
  // between this read and that write (caught around both CAS call sites).
  if ((await readOrgArchivedAtForDispatch(run.orgId)) === true) {
    console.log(
      `[agent-builder] run ${runId} org ${run.orgId} is archived — parking (re-delay ${ORG_ARCHIVED_FREEZE_DELAY_MS}ms)`,
    );
    throw new OrgArchivedFreezeError({ runId });
  }

  // 2. Load template to determine execution mode before any status transition.
  // The agentic path owns its own "running" transition inside runAgentBuilderAgenticJob,
  // so we must NOT mark as running here for that branch — otherwise the agentic job
  // would see status "running" (not "queued") and silently skip the run.
  const template = await readAgentTemplateById(run.templateId);
  if (!template) {
    await transitionRunStatus(runId, "queued", "failed", {
      error: `Template ${run.templateId} not found`,
    }, executionAuthority);
    return;
  }

  // ---------------------------------------------------------------------------
  // cinatra#2485 C (layer 3): FIRE-TIME scope recheck, immediately before any
  // side effect (skill ledger, headless recommendation, dispatch).
  //
  // Creation and dispatch both happened in the past — a scheduled or recurring
  // run can be armed while its owner is authorized and fire hours or days
  // later, after the agent was re-scoped or the owner lost the team / project /
  // org membership that authorized it. The guard resolves the run's ORIGINAL
  // principal LIVE, so this refusal reflects the world at FIRE time, not at
  // arm time. A refusal is terminal (queued→failed) rather than a re-delay: the
  // run is not authorized, and re-delaying would spin the queue forever.
  //
  // NOT gated behind the queued→running CAS below on purpose — the WayFlow /
  // agentic / external-A2A branches each own their own transition, and one of
  // them (`runAgentBuilderAgenticJob`) transitions inside a nested call, so
  // this is the last shared point before all of them.
  // ---------------------------------------------------------------------------
  try {
    const { assertAgentRunScopeAuthorized } = await import(
      "./agent-run-serde"
    );
    await assertAgentRunScopeAuthorized({
      stage: "execute",
      templateId: run.templateId,
      orgId: run.orgId,
      runId,
      runBy: run.runBy,
    });
  } catch (err) {
    if (isScopeDenial(err)) {
      console.warn(
        "[agent-builder] fire-time scope recheck refused run",
        runId,
        `— ${err.reason}`,
      );
      await transitionRunStatus(runId, "queued", "failed", {
        error: `run refused: the agent's scope no longer authorizes this run (${err.reason})`,
      }, executionAuthority);
      return;
    }
    // Anything else is an UNREADABLE check, not a denial — park and retry
    // rather than fail the run or burn its only attempt (see the error's own
    // note). Never fall through to the dispatch branches: an unverified run
    // must not execute.
    //
    // BOUNDED: a permanent fault (bad query, schema drift, TypeError) would
    // otherwise re-delay forever. Past the cap the run lands `failed` with the
    // underlying cause, so the fault is visible and the run has a terminal
    // disposition instead of an endless 30s loop.
    const message = err instanceof Error ? err.message : String(err);
    if (currentScopeRecheckPark >= MAX_SCOPE_RECHECK_PARKS) {
      console.error(
        "[agent-builder] fire-time scope recheck still unreadable for run",
        runId,
        `after ${MAX_SCOPE_RECHECK_PARKS} parks — failing the run:`,
        message,
      );
      await transitionRunStatus(runId, "queued", "failed", {
        error: `run refused: the agent's scope could not be verified (${message})`,
      }, executionAuthority);
      return;
    }
    console.warn(
      "[agent-builder] fire-time scope recheck unreadable for run",
      runId,
      `— parking ${SCOPE_RECHECK_UNAVAILABLE_DELAY_MS}ms:`,
      message,
    );
    throw new ScopeRecheckUnavailableError({
      runId,
      cause: err,
      nextAttempt: currentScopeRecheckPark + 1,
    });
  }

  // cinatra#4424: a lifecycle repair run gets the reviewer's findings in the
  // input that the template loaded above declares. Right after the fire-time
  // scope recheck, so nothing is written for a refused or unverified run, and
  // before the headless recommendation, the version pinning, the input gates
  // and every dispatch branch read the inputs.
  // cinatra#4264 B1b — a Regenerate segment run (a lifecycle repair whose
  // repair names `regenerate_node_id`, re-derived from the recorded
  // provenance and snapshots, never from the run's inputs) is resolved here,
  // before anything reads the inputs. A disagreement fails the run before
  // dispatch with a plain reason. A segment run skips the findings binding:
  // its inputs are the note and the typed request only, and the resolution
  // checks they are (a run made in an earlier form is failed, never sent).
  const segmentResolution = await resolveRegenerateSegment({
    run: {
      id: runId,
      orgId: run.orgId,
      sourceType: run.sourceType,
      templateId: run.templateId,
      inputParams: run.inputParams,
    },
    lifecycleConfig: template.lifecycleConfig ?? null,
    packageName: template.packageName ?? null,
  });
  if (segmentResolution.kind === "refused") {
    console.error(`[agent-builder] run ${runId} rejected before dispatch: ${segmentResolution.reason}`);
    await transitionRunStatus(runId, "queued", "failed", { error: segmentResolution.reason }, executionAuthority);
    // A run whose inputs are not the declared-input form (one an older
    // dispatcher made during a rolling deployment, its repair maybe already
    // `dispatched`) is failed and its repair escalated, so the review gets
    // its escalation and is never left waiting on a run that never answers.
    // A compare-and-set: a second refusal of the same run writes nothing. A
    // failed escalation is logged; the completer escalates the finished run
    // by the same rule (`escalateRegenerateRepairOfUndeclaredRun`).
    const repairId = segmentResolution.inputsNotDeclared ? segmentRepairIdFromRunId(runId) : null;
    if (repairId) {
      try {
        // From `./regenerate-segment`, never the dispatch store: this module
        // is in the locked routes' graph (route-graph ratchet).
        await escalateRegenerateRepairOfUndeclaredRun(repairId);
      } catch (err) {
        console.error(
          `[agent-builder] run ${runId}: its repair was not escalated: ${err instanceof Error ? err.name : "error"}`,
        );
      }
    }
    return;
  }
  const segmentPlan: RegenerateSegmentPlan | null =
    segmentResolution.kind === "segment" ? segmentResolution.plan : null;
  if (
    !segmentPlan &&
    !(await bindRepairFindingsInputAtStart(runId, run, template.lifecycleConfig ?? null, executionAuthority))
  ) {
    return;
  }

  // ---------------------------------------------------------------------------
  // Per-run skill-usage ledger (agent_run_skills_used) — snapshot the resolved
  // skill set at run start. This is THE run-start write path for the ledger:
  // the writer (snapshotSkillsAtRunStart) previously had zero production call
  // sites, so the ledger never populated and the run's Skills tab was always
  // empty (#848).
  //
  // Resolve the skill set exactly as the llm-bridge does at each LLM step —
  // `getAssignedSkillIdsForAgent(packageName)` with NO actor — so the ledger
  // reflects the same matched catalog skills the run's LLM steps actually
  // receive (custom/personal assignments are actor-scoped and are not delivered
  // to sessionless bridge callers, so they are intentionally excluded here).
  // These are installed catalog skills, hence skillKind "installed".
  //
  // This is the single per-run seam: every producer (LangGraph/MCP `agent_run`,
  // WayFlow/A2A) enqueues AGENT_BUILDER_EXECUTION, which this worker consumes
  // exactly once per dispatch. The write is idempotent (ON CONFLICT DO NOTHING)
  // so re-entry on resume is safe, and best-effort — a ledger write must never
  // fail a run.
  // ---------------------------------------------------------------------------
  // Point R — headless skill RECOMMENDATION (cinatra#2041, epic #2037 S3).
  //
  // A worker run is HEADLESS (no present human): the recommendation lattice's
  // core default is `humanPresent:false ⇒ skip`, so this is a NO-OP (writes
  // nothing; the snapshot below falls back to the computed assignment) UNLESS an
  // org `required` bound fires the checkpoint — in which case the top
  // request-aware recommendations are auto-applied into the immutable per-run
  // selection set BEFORE the ledger snapshot materializes from it. A headless
  // run NEVER parks. Best-effort: a recommendation write must never fail a run.
  if (template.packageName) {
    // Resolve the agent's already-assigned, runtime-deliverable skill set ONCE:
    // it BOUNDS the headless auto-apply (a selection can never introduce a skill
    // the agent could not already deliver — no archived/excluded/unsynced skill
    // is auto-applied, which would otherwise fail delivery), AND it is the
    // computed fallback the snapshot uses when no authoritative set exists.
    let assignedSkillIds: string[] = [];
    try {
      assignedSkillIds = await getAssignedSkillIdsForAgent(template.packageName);
    } catch (err) {
      console.warn(
        `[agent-builder] assigned-skill resolve failed for run ${runId}:`,
        err instanceof Error ? err.message : String(err),
      );
      assignedSkillIds = [];
    }

    try {
      let intentPromptText = "";
      try {
        intentPromptText = JSON.stringify(run.inputParams ?? {});
      } catch {
        intentPromptText = "";
      }
      await autoApplyHeadlessRecommendation({
        runId,
        orgId: run.orgId,
        agentId: template.packageName,
        intent: { promptText: intentPromptText },
        // Bound candidates to the deliverable assigned set (safety, above).
        restrictToSkillIds: assignedSkillIds,
        manifest: parseLifecycleConfig(
          (template as { lifecycleConfig?: string | null }).lifecycleConfig,
        ),
      });
    } catch (err) {
      console.warn(
        `[agent-builder] headless recommendation auto-apply failed for run ${runId}:`,
        err instanceof Error ? err.message : String(err),
      );
    }

    try {
      // S3 (cinatra#2041, epic #2037): when an AUTHORITATIVE per-run selected
      // skill-revision set exists (Point R confirmed/auto-applied), materialize
      // the ledger snapshot FROM IT and do NOT recompute the agent-wide
      // assignment; with NO set, fall back to today's computed assignment so
      // behavior is unchanged. `resolveRunSkillDelivery` is the single
      // set-vs-computed seam the llm-bridge also uses.
      const selectedSet = readRunSelectedSkillRevisions(runId);
      const { skillIds } = resolveRunSkillDelivery({
        selectedSet,
        computedAssignedIds: assignedSkillIds,
      });
      await snapshotSkillsAtRunStart({
        runId,
        skills: skillIds.map((skillId) => ({
          skillId,
          skillKind: "installed" as const,
        })),
      });
    } catch (err) {
      console.warn(
        `[agent-builder] skill-usage ledger snapshot failed for run ${runId}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  // ---------------------------------------------------------------------------
  // Version pinning (cinatra#1040 S5 request-time, S7 fail-closed execution).
  // resolvePinnedRunSnapshot maps the run's (versionId, packageVersion) to the
  // immutable snapshot it must be executed against and applies it on top of the
  // live template before any dispatch, so a later `agent_registry_publish`
  // cannot retarget an in-flight task ("published version cannot change
  // in-flight").
  //   - REQUIRED pin (versionId AND packageVersion set — an A2A explicit
  //     requestedVersion): the snapshot is loaded by id, binding+structure
  //     verified, and the run FAILS CLOSED (never serves the live template) if
  //     it cannot be served — closing the request-time refuse-with-evidence
  //     contract end-to-end.
  //   - default resolution / legacy (packageVersion only): best-effort semver
  //     load with the pre-existing live-template fallback.
  //   - versionId-only (inert pin) or neither: live template (unchanged).
  // ---------------------------------------------------------------------------
  let pinnedSnapshot: PinnedRunSnapshotFields | null = null;
  try {
    pinnedSnapshot = await resolvePinnedRunSnapshot(
      {
        templateId: run.templateId,
        packageVersion: run.packageVersion,
        versionId: run.versionId,
      },
      { readAgentTemplateVersionById, readAgentTemplateVersionBySemver },
    );
  } catch (err) {
    if (err instanceof PinnedRunSnapshotUnreachableError) {
      // FAIL CLOSED (cinatra#1040 S7): a REQUIRED explicit version pin whose
      // immutable snapshot cannot be served must NEVER silently fall back to the
      // live template. Refuse the run with the full evidence set.
      await transitionRunStatus(runId, "queued", "failed", { error: err.message }, executionAuthority);
      return;
    }
    throw err;
  }

  if (pinnedSnapshot) {
    // The pinned snapshot is authoritative — later publishes cannot retarget this run.
    if (pinnedSnapshot.compiledPlan !== undefined) {
      (template as any).compiledPlan = pinnedSnapshot.compiledPlan;
    }
    if (pinnedSnapshot.taskSpec !== undefined) {
      (template as any).taskSpec = pinnedSnapshot.taskSpec;
    }
    console.log(`[agent-builder] run ${runId} pinned to version ${run.packageVersion}`);
  }

  // Orchestrator readiness gate. Fail fast BEFORE any dispatch
  // if a declared sub-agent is not installed.
  // Leaf / proxy templates short-circuit inside the helper (no DB calls).
  try {
    await assertOrchestratorReady(template);
  } catch (err) {
    if (err instanceof OrchestratorOptionalDepsUnavailableError) {
      // stop-run-hitl (cinatra#1058): only OPTIONAL sub-agents are missing — pause
      // the run for human input instead of failing it. The message surfaces which
      // optional sub-agents are missing; a human installs them and resumes via the
      // existing pending_input → queued path (which re-runs this gate, now green).
      //
      // This is the ONE `pending_input` reason that is a GENUINE human wait, so
      // it is flagged `humanWaitGate: true` — the run-wait notifier (cinatra
      // #1559 / E9) mints a durable actionable notification for it. Every other
      // `pending_input` reason leaves the flag unset and does NOT notify.
      await transitionRunStatus(runId, "queued", "pending_input", {
        error: err.message,
        humanWaitGate: true,
      }, executionAuthority);
      return;
    }
    await transitionRunStatus(runId, "queued", "failed", {
      error: err instanceof Error ? err.message : String(err),
    }, executionAuthority);
    return;
  }

  // ---------------------------------------------------------------------------
  // Setup Interrupt Loop — emit one INTERRUPT per required
  // inputSchema field not already present in run.inputParams. The resume path
  // re-enters this function, which re-reads inputParams and either emits the
  // next INTERRUPT or falls through to the existing dispatch branches.
  //
  // Mirrors packages/agent-builder/src/agentic-execution.ts lines 381-507
  // (HitlPauseSignal catch branch) — same primitive sequence, different
  // provenance shape (kind: "setup_field" discriminator).
  //
  // CRITICAL ordering: this loop MUST run BEFORE the dispatch branches
  // (WayFlow / orchestrator) so that a run
  // missing setup input is paused before any provider-specific worker fires.
  // This loop must own setup-input pauses because it can stop execution before
  // any provider-specific worker fires.
  // ---------------------------------------------------------------------------
  // When the DB row's inputSchema is empty AND the agent is
  // an in-repo @cinatra/<slug>, derive the schema from the source OAS
  // StartNode metadata on disk. Some installed rows have stale-empty inputSchema; without
  // this resolver the setup loop short-circuits (requiredFields = []) and
  // WayFlow rejects with `missing inputs "url"`. Memoized per
  // packageName@packageVersion in the resolver module.
  const inputSchema = await resolveTemplateInputSchema(template);
  const properties = inputSchema.properties;
  const requiredFields = inputSchema.required;

  // cinatra#2484 — DECLARED-TYPE gate on whatever is already in inputParams.
  //
  // The Setup form is only ONE door into inputParams. A run can also be created
  // with inputs pre-supplied (the `agent_run` MCP tool, chat extraction, the
  // API), and the pendingFields filter below tests key PRESENCE only — so a
  // pre-supplied `{"idea": "a bare sentence"}` for an object-typed input is
  // treated as "already answered", skips the gate entirely, and dispatches the
  // type-violating value. That is the exact failure this issue is about, just
  // through a different door: the run then dies downstream, far from the cause.
  //
  // Assert BEFORE the pending-field computation so a violating value fails loud
  // here, naming the input, rather than becoming a mystery mid-run failure. The
  // setup-resume path (review-task-actions) runs the same shared assertion on
  // the way in, so both chokepoints agree.
  //
  // Land the run FAILED with the message rather than letting the throw escape.
  // A bare throw here is swallowed by the job runner WITHOUT any run-status
  // transition, leaving the run parked at "queued" forever — which is the exact
  // silent-failure shape the artifact-materialization honesty fix removed, just
  // relocated. Mirrors the pre-dispatch failure handling directly above.
  try {
    // cinatra#4264 B1b: a segment run starts the segment, not the template's
    // start node: its inputs are the note and the typed request only.
    if (!segmentPlan) {
      assertValuesMatchDeclaredObjectTypes(
        properties,
        (run.inputParams ?? {}) as Record<string, unknown>,
        "Run cannot start",
      );
      // cinatra#3003 — SATISFIABILITY gate, the sibling of the declared-type gate
      // above. That one asks "is what we already hold the right shape?"; this one
      // asks "can the inputs we do NOT hold ever arrive?". A hidden input with no
      // `default`, absent from the required list and written by no product path,
      // can not: the setup loop below filters hidden fields out of `pendingFields`,
      // so the run falls straight through to dispatch and the runtime refuses it
      // seconds after the tick, naming a field nobody was ever shown. Fail here
      // instead, naming the agent and the input.
      await assertUnsatisfiableHiddenInputs({
        properties,
        alreadySupplied: (run.inputParams ?? {}) as Record<string, unknown>,
        packageName: template.packageName ?? "<unknown agent>",
        packageVersion: template.packageVersion,
      });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[agent-builder] run ${runId} rejected before dispatch: ${message}`);
    await transitionRunStatus(runId, "queued", "failed", { error: message }, executionAuthority);
    return;
  }

  // Concurrent dispatch guard is provided by the early-exit at the top of this
  // function (run.status !== "queued" → return). A run that is already
  // pending_approval will not be "queued", so it exits before reaching this point.
  // The readReviewTasksByRunId guard is redundant once the review_tasks table is dropped.

  // Threshold-based dispatch, gated on agent-level grouped opt-in.
  //   length >= 2 AND agentOptsIntoGrouped → grouped INTERRUPT
  //   length === 1 OR !agentOptsIntoGrouped → per-field INTERRUPT
  //   length === 0 → fall through to dispatch
  //
  // Opt-in rule:
  // An agent template opts into the grouped setup form by declaring
  //   "x-renderer": "@cinatra-ai/agent-builder:grouped-setup-form"
  // on at least one of its setup fields. Agents without this decoration keep
  // per-field interrupts regardless of pending-field count — this prevents
  // grouped setup from silently changing setup UX for every agent with ≥2 pending
  // fields. (GROUPED_SETUP_FORM_RENDERER_ID is imported from ./agent-builder-ids
  // — the single id authority — rather than re-declared locally.)

  const pendingFields = segmentPlan ? [] : requiredFields.filter((fieldName) => {
    const fieldSchema = properties[fieldName] ?? {};
    if ((fieldSchema as { "x-hidden"?: boolean })["x-hidden"]) return false;
    if (
      setupFieldIsAlreadyAnswered(
        fieldSchema as Record<string, unknown>,
        run.inputParams as Record<string, unknown>,
        fieldName,
      )
    ) {
      return false;
    }
    return true;
  });

  const agentOptsIntoGrouped = pendingFields.some((fieldName) => {
    const fieldSchema = properties[fieldName] ?? {};
    return (fieldSchema as { "x-renderer"?: string })["x-renderer"]
      === GROUPED_SETUP_FORM_RENDERER_ID;
  });

  if (pendingFields.length === 0) {
    // No pending setup fields — fall through to dispatch (existing behavior).
  } else if (pendingFields.length === 1 || !agentOptsIntoGrouped) {
    // PER-FIELD path — sequential setup behavior preserved.
    // Covers two cases:
    //   (1) Exactly one required field is pending (sequential UX only path)
    //   (2) ≥2 fields pending BUT agent did not opt in via schema decoration
      //       (prevents broad activation for agents designed
    //        for sequential prompting).
    // PLUS a parallel A2UI onInterrupt (no-op for non-grouped xRenderers).
    const fieldName = pendingFields[0] as string;
    const fieldSchema = properties[fieldName] ?? {};
    const xRenderer =
      (fieldSchema as { "x-renderer"?: string })["x-renderer"]
        ?? SCHEMA_FIELD_FALLBACK_RENDERER_ID;

    // No DB rows — the synthetic ID routes approveReviewTaskInternal to the
    // "setup-" branch, which re-enqueues AGENT_BUILDER_EXECUTION. The gate's
    // ONLY artifact is therefore the AG-UI INTERRUPT frame, so the park seam
    // below verifies that frame is readable BEFORE the run leaves `queued`.
    const syntheticId = `setup-${runId}`;

    const adapter = new DualAdapterDispatch(
      new AgUiAdapter(runId, run.templateId, (event) =>
        publishAgUiEvent(runId, event),
      ),
      new A2UiAdapter(
        runId,
        run.templateId,
        (message) => publishA2UiEvent(runId, message),
        buildA2UiMidRunTranslatorResolver(),
      ),
    );
    // The gate identity the park will state as its lifecycle card reference
    // (cinatra#2928). Set by `persistArtifact` below, read by `parkRun` after
    // its CAS wins — the two callbacks are the only writer and the only reader.
    let parkedGateRef: string | null = null;
    await parkAtHumanGate({
      runId,
      gateLabel: `setup field '${fieldName}'`,
      asksForContext: false,
      alreadyParked: false,
      buildArtifact: async () => {
        return {
          // cinatra#3582 — THE DECLARATION RIDES WITH THE FIELD'S OWN SCHEMA.
          // This gate is minted only for a field `inputSchema.required` names
          // (the `pendingFields` filter above), so the hint is true by
          // construction. `x-` is the tree's own presentation-hint namespace:
          // both input-schema roads copy those keys verbatim, the durable gate
          // row stores the whole schema as jsonb, and every consumer that does
          // not know the key ignores it — so no protocol argument, no new
          // column and no migration. Without it the screen is handed no
          // requiredness at all and draws a required field as "(optional)".
          schema: { ...withoutDrawingHint(fieldSchema as Record<string, unknown>), "x-required": true },
          xRenderer,
          values: run.inputParams as Record<string, unknown>,
          reviewTaskId: syntheticId,
          fieldName,
        };
      },
      // The composite forwards all 5 args (including fieldName) to both children.
      // A2UiAdapter.onInterrupt declares only 4 params — the 5th is silently ignored at
      // runtime. A2UI ignores the extra fieldName argument; composite
      // uniformly forwards it. No behavioral change for A2UI.
      emitInterrupt: (artifact) => {
        adapter.onInterrupt(
          artifact.schema,
          artifact.xRenderer,
          artifact.values,
          artifact.reviewTaskId,
          artifact.fieldName,
        );
      },
      readBackGate: (id) => readLatestAgUiInterrupt(id),
      // The durable fallback for this gate (cinatra#2748). The seam calls it only
      // after the read-back verified the frame, so the row mirrors a gate a human
      // really was shown. The event log expires; this row does not.
      persistArtifact: (artifact) => {
        // The gate identity this park will state as its card reference. Held
        // here because `parkRun` below takes no arguments and the reference has
        // to survive into it; captured BEFORE the write, so a failed durable
        // write does not also cost the run its moment.
        parkedGateRef = artifact.reviewTaskId;
        return writeDurableHitlGateArtifact({
          runId,
          reviewTaskId: artifact.reviewTaskId,
          xRenderer: artifact.xRenderer,
          inputSchema: artifact.schema,
          values: artifact.values,
          ...(artifact.fieldName ? { fieldName: artifact.fieldName } : {}),
        });
      },
      parkRun: async () => {
        try {
          await transitionRunStatus(runId, "queued", "pending_approval", undefined, executionAuthority);
        } catch (e) {
          if (e instanceof RunTransitionError && e.code === "stale_from_status") return;
          throw e;
        }
        // THE RUN STATES ITS MOMENT (cinatra#2928) — and only now.
        //
        // AFTER THE WINNING CAS, which is the whole placement. Written beside
        // the durable artifact instead, it landed before the park, and a
        // concurrent stop that won the CAS left a stopped run still saying it
        // was waiting at a live screen. Winning is the only proof the run is
        // really parked here.
        //
        // THE SETUP LOOP ONLY. This branch is the agent asking for a field it
        // needs — which is what the `hitl` moment IS. The generic mid-run gate
        // in `handleWayflowTaskState` is an APPROVAL of work already done, and
        // recording it as an input ask would make every surface tell a review
        // gate as "needs your input". Which moment that gate is at belongs to
        // the review core, which is W2b's (cinatra#2929).
        if (parkedGateRef) {
          await onAgentHitl({
            run: { id: runId, orgId: run.orgId, status: "pending_approval" },
            screenRef: parkedGateRef,
            authority: executionAuthority,
          });
        }
      },
      failRun: (error) =>
        transitionRunStatus(runId, "queued", "failed", { error }, executionAuthority).catch((e) => {
          if (e instanceof RunTransitionError && e.code === "stale_from_status") return;
          throw e;
        }),
    });
    return;
  } else {
    // GROUPED path — length >= 2 AND agent opts in.
    const groupedProperties: Record<string, unknown> = {};
    // Include all pending REQUIRED fields first.
    for (const fieldName of pendingFields) {
      groupedProperties[fieldName] = properties[fieldName];
    }
    // Include visible OPTIONAL fields (in properties, NOT in requiredFields, not x-hidden, not already in inputParams)
    // so users can fill them in the same form (e.g. email-outreach's `senderName`).
    const optionalFieldNames: string[] = [];
    for (const [fieldName, fieldSchema] of Object.entries(properties)) {
      if (requiredFields.includes(fieldName)) continue;
      if ((fieldSchema as { "x-hidden"?: boolean })["x-hidden"]) continue;
      if (Object.prototype.hasOwnProperty.call(run.inputParams, fieldName)) continue;
      groupedProperties[fieldName] = fieldSchema;
      optionalFieldNames.push(fieldName);
    }

    const groupedSchema = {
      type: "object" as const,
      properties: groupedProperties,
      required: pendingFields,
    };

    const xRenderer = GROUPED_SETUP_FORM_RENDERER_ID;

    // No DB rows — see the per-field branch above: the AG-UI INTERRUPT frame is
    // this gate's only artifact, so it is verified before the run is parked.
    const syntheticId = `setup-${runId}`;

    const adapter = new DualAdapterDispatch(
      new AgUiAdapter(runId, run.templateId, (event) =>
        publishAgUiEvent(runId, event),
      ),
      new A2UiAdapter(
        runId,
        run.templateId,
        (message) => publishA2UiEvent(runId, message),
        buildA2UiMidRunTranslatorResolver(),
      ),
    );
    // The gate identity the park will state as its lifecycle card reference
    // (cinatra#2928). Set by `persistArtifact` below, read by `parkRun` after
    // its CAS wins — the two callbacks are the only writer and the only reader.
    let parkedGateRef: string | null = null;
    await parkAtHumanGate({
      runId,
      gateLabel: `grouped setup (${pendingFields.length} required fields: ${pendingFields.join(", ")})`,
      asksForContext: false,
      alreadyParked: false,
      buildArtifact: async () => {
        return {
          // cinatra#5951: the outer agent's inputs carry no drawing hint.
          schema: withoutDrawingHint(groupedSchema as unknown as Record<string, unknown>),
          xRenderer,
          values: run.inputParams as Record<string, unknown>,
          reviewTaskId: syntheticId,
        };
      },
      emitInterrupt: (artifact) => {
        adapter.onInterrupt(
          artifact.schema,
          artifact.xRenderer,
          artifact.values,
          artifact.reviewTaskId,
        );
      },
      readBackGate: (id) => readLatestAgUiInterrupt(id),
      // The durable fallback for this gate (cinatra#2748). The seam calls it only
      // after the read-back verified the frame, so the row mirrors a gate a human
      // really was shown. The event log expires; this row does not.
      persistArtifact: (artifact) => {
        // The gate identity this park will state as its card reference. Held
        // here because `parkRun` below takes no arguments and the reference has
        // to survive into it; captured BEFORE the write, so a failed durable
        // write does not also cost the run its moment.
        parkedGateRef = artifact.reviewTaskId;
        return writeDurableHitlGateArtifact({
          runId,
          reviewTaskId: artifact.reviewTaskId,
          xRenderer: artifact.xRenderer,
          inputSchema: artifact.schema,
          values: artifact.values,
          ...(artifact.fieldName ? { fieldName: artifact.fieldName } : {}),
        });
      },
      parkRun: async () => {
        try {
          await transitionRunStatus(runId, "queued", "pending_approval", undefined, executionAuthority);
        } catch (e) {
          if (e instanceof RunTransitionError && e.code === "stale_from_status") return;
          throw e;
        }
        // THE RUN STATES ITS MOMENT (cinatra#2928) — and only now.
        //
        // AFTER THE WINNING CAS, which is the whole placement. Written beside
        // the durable artifact instead, it landed before the park, and a
        // concurrent stop that won the CAS left a stopped run still saying it
        // was waiting at a live screen. Winning is the only proof the run is
        // really parked here.
        //
        // THE SETUP LOOP ONLY. This branch is the agent asking for a field it
        // needs — which is what the `hitl` moment IS. The generic mid-run gate
        // in `handleWayflowTaskState` is an APPROVAL of work already done, and
        // recording it as an input ask would make every surface tell a review
        // gate as "needs your input". Which moment that gate is at belongs to
        // the review core, which is W2b's (cinatra#2929).
        if (parkedGateRef) {
          await onAgentHitl({
            run: { id: runId, orgId: run.orgId, status: "pending_approval" },
            screenRef: parkedGateRef,
            authority: executionAuthority,
          });
        }
      },
      failRun: (error) =>
        transitionRunStatus(runId, "queued", "failed", { error }, executionAuthority).catch((e) => {
          if (e instanceof RunTransitionError && e.code === "stale_from_status") return;
          throw e;
        }),
    });
    return;
  }

  // All required fields present — fall through to the existing dispatch branches.

  // ---------------------------------------------------------------------------
  // SETUP-SUCCESS HAND-OFF (cinatra#2523 — owner ruling 2026-08-09, remedy (c)).
  //
  // Setup finished on the wizard's own resume leg and this run still has no
  // trigger row: the user has not answered "When should this run?". Before this
  // arm the run fell straight into dispatch, and on an agent with no gated steps
  // the trigger gate below does not apply at all — so the run EXECUTED and landed
  // `completed` before the trigger form was ever shown. "Run right after setup"
  // then had nothing left to dispatch, and `setRunTriggerForActor` reported
  // success anyway (the swallowed CAS this issue is about).
  //
  // End setup in the state that legitimately awaits a trigger instead:
  // `pending_trigger` is the shipped vocabulary for "the trigger step is open,
  // awaiting the user's choice" — already rendered by the run panel and the
  // surface-status helper, already covered by bulk-stop, already parked (never
  // live) for the kernel's lease accounting. The trigger form's Continue then
  // dispatches it through a normal legal edge.
  //
  // Deliberately keyed on `resumedFromSetup`, the flag the setup-approval resume
  // sets on ITS re-enqueue and nothing else in the system sets: every other
  // producer (chat, MCP `agent_run`, recurring clones, dev child preview,
  // orchestrator children, the Run button) reaches this point without it and
  // dispatches byte-identically.
  //
  // THE ROW DECIDES, AND ONLY UNDER THE TRIGGER CLAIM (cinatra#6940). A schedule can
  // be set while the setup form is still open. The run is `pending_approval` then,
  // so nothing arms it, and skipping this hand-off because "a row exists" started
  // the run at once. No earlier read is asked: a save writes its row last, so a read
  // beside it can show a time that is already replaced. A save, a delete, a stop and
  // the schedule's own fire all decide under the same claim, so each comes wholly
  // before this hand-off, and the row it left decides, or wholly after it.
  if (data.resumedFromSetup === true) {
    const setupEnd: { runGoesOn?: boolean } = {};
    try {
      await withTriggerClaim(runId, async (live) => {
        if (live !== null && triggerStartsAtSetupEnd(live)) {
          setupEnd.runGoesOn = true;
          return;
        }
        const move = async (from: "queued" | "pending_trigger", to: "pending_trigger" | "armed") => {
          try {
            await transitionRunStatus(runId, from, to, undefined, executionAuthority);
            return true;
          } catch (err) {
            if (!(err instanceof RunTransitionError && err.code === "stale_from_status")) {
              throw err;
            }
            // Another writer moved the run first: a stop, a cancel, the trigger
            // form's own dispatch. It owns the run from here, and this job must not
            // dispatch it a second time. runId is a discrete ARGUMENT, never part of
            // the format string (CodeQL js/tainted-format-string).
            console.log(
              "[setup-interrupt-loop] another writer took the run during the trigger hand-off — leaving it to them:",
              runId,
            );
            setupEnd.runGoesOn = false;
            return false;
          }
        };
        if (!(await move("queued", "pending_trigger"))) return;
        // A schedule could not arm the run when it was set: the run was still
        // `pending_approval` or `queued`. Arm it here, or its fire would find a run
        // that is not armed and skip it forever. A disabled "right after setup" has no
        // fire to wait for, so that run stays at its schedule step, for a new choice.
        const waitsForSchedule = live !== null && live.triggerType !== "immediate";
        if (waitsForSchedule && !(await move("pending_trigger", "armed"))) return;
        setupEnd.runGoesOn = false;
        // THE RUN IS AT ITS SCHEDULE MOMENT, and now it says so (cinatra#2928).
        // `pending_trigger` is the status; the moment is what the run is WAITING
        // AT, and the two are not the same fact — the run page used to have only
        // the status to go on. Continue is `advanceAgentRun`, which clears this
        // before the run moves.
        //
        // AND THE MOMENT CARRIES ITS CARD'S REFERENCE (cinatra#3044). The moment
        // used to open with no reference at all, which is a complete account of
        // why the conversation showed nothing: the coordinator recorded a NULL
        // `lifecycle_card_ref`, and the run outbox writes no part for a moment
        // that has no reference — "nothing here invents a reference it was not
        // given" (`lifecycle-part-outbox.ts`). The reference is the run-scoped
        // schedule ref the run page already mints for this same card, minted HERE
        // on the run path exactly as the review gate's is minted at gate emission.
        //
        // FAIL CLOSED, WITHOUT A BRANCH. `encodeScheduleRunRef` answers `null`
        // when the instance has no auth secret — the codec's own contract — and a
        // null reference travels the road it has always travelled: the moment is
        // still stated and the run is unaffected, and no card is drawn rather than
        // one addressed by something the server did not mint.
        await stateRunScheduleMoment({
          run,
          // AND IT RECORDS THAT THIS IS THE RUN'S OWN SCHEDULE STEP
          // (cinatra#3044). This is the ONE minting site where the card in a
          // conversation IS the schedule step — the rows are chosen on it,
          // **Run right after setup** included — and the resolver has to keep
          // drawing that card after the schedule is spent. The stamp is sealed
          // inside the reference with the run it addresses, so it survives the
          // moment ending, travels in the turn's durable content, and grants
          // nothing on its own.
          cardRef: encodeScheduleRunRef({ runId, fromScheduleStep: true }),
          authority: executionAuthority,
        });
        console.log(
          waitsForSchedule
            ? "[setup-interrupt-loop] setup finished with a schedule set — armed for its own fire:"
            : "[setup-interrupt-loop] setup finished with no trigger configured — awaiting the trigger choice for run",
          runId,
        );
      });
    } catch (err) {
      if (err instanceof TriggerClaimUnavailableError) {
        // Nothing was written, and this job is the run's only one (`attempts: 1`). It
        // comes back by the road a closed gate takes, and asks again; a plain failure
        // would leave the run queued forever.
        const nextAttempt = currentGateAttempt + 1;
        throw new TriggerGateClosedError({ runId, nextAttempt, delayMs: gateBackoffMs(nextAttempt) });
      }
      // The claim's own transaction carries no data: once the hand-off has decided,
      // losing it changes nothing.
      if (setupEnd.runGoesOn === undefined) throw err;
      console.warn("[setup-interrupt-loop] the hand-off's claim did not end cleanly, for run", runId, err);
    }
    if (!setupEnd.runGoesOn) return;
  }

  // ---------------------------------------------------------------------------
  // External A2A dispatch branch.
  // MUST run BEFORE the WayFlow dispatch — external templates carry
  // sourceType="external" and must short-circuit before WayFlow
  // URL resolution (otherwise their packageName would be passed to
  // resolveWayflowUrl, which only routes internal @<vendor>/<slug> agents
  // against WAYFLOW_BASE_URL).
  // Mirrors the external branch in a2a-actions.ts sendAgentBuilderMessage but
  // operates on an already-created run row (queued by a run-actions.ts producer
  // or the BullMQ job handler). Awaits the SSE proxy so the BullMQ job stays
  // active until the stream ends and the DB status is set to completed/failed.
  // AG-UI / A2UI events flow through startExternalSseProxyFromStream → Redis.
  // ---------------------------------------------------------------------------
  // cinatra#4264 B1b: a Regenerate segment runs only on the flow runtime.
  if (segmentPlan && template.sourceType === "external") {
    const error = "Regenerate refused: this agent does not run on the flow runtime";
    console.error(`[agent-builder] run ${runId} rejected before dispatch: ${error}`);
    await transitionRunStatus(runId, "queued", "failed", { error }, executionAuthority);
    return;
  }
  if (template.sourceType === "external") {
    if (!template.agentUrl) {
      await transitionRunStatus(runId, "queued", "failed", {
        error: "external template missing agentUrl",
      }, executionAuthority);
      return;
    }
    const saved = findSavedConnectionForAgentUrl(template.agentUrl);
    if (!saved) {
      await transitionRunStatus(runId, "queued", "failed", {
        error: `no saved connection for external A2A server: ${template.agentUrl}`,
      }, executionAuthority);
      return;
    }

    const { getNangoConnection } = await import("@/lib/nango-system");
    const {
      createExternalA2AClient,
      startExternalSseProxyFromStream,
    } = await import("@cinatra-ai/a2a");
    type ExternalCreds = { token: string };

    let credentials: ExternalCreds | undefined;
    try {
      const connection = await getNangoConnection(
        saved.providerConfigKey,
        saved.connectionId,
      );
      if (connection) {
        const raw = (connection as { credentials?: { apiKey?: unknown } }).credentials;
        if (raw?.apiKey && typeof raw.apiKey === "string" && raw.apiKey.length > 0) {
          credentials = { token: raw.apiKey };
        }
      }
    } catch {
      // No-auth dev peer — credentials remain undefined.
    }

    try {
      await transitionRunStatus(runId, "queued", "running", {
        dispatch: { attemptId: randomUUID() },
        // cinatra#4762: only at the attempt this job's frame carries.
        attemptGeneration: run.resetGeneration ?? 0,
      }, executionAuthority);
    } catch (err) {
      if (err instanceof RunTransitionError && err.code === "stale_from_status") {
        if (await supersededAttempt()) return runAgentBuilderExecutionJobInner(data, jobId);
        console.log(`[external-a2a] run ${runId} status no longer "queued" — skipping stale transition`);
        return;
      }
      // cinatra#1940 P3 (Decision 1, worker-start row): the kernel backstop —
      // archive landed between the pre-check above and this CAS. Map ONLY
      // this narrow reason to the same re-delay park (never a bare denial).
      if (err instanceof OrgWriteRefusedError && err.reason === "capability-denied") {
        throw new OrgArchivedFreezeError({ runId });
      }
      throw err;
    }

    let client;
    let stream;
    let firstEvent: unknown;
    let externalTaskId: string;
    let initialStatus = "submitted";
    try {
      client = await createExternalA2AClient({ agentUrl: template.agentUrl, credentials });
      stream = client.streamTask(JSON.stringify((run.inputParams ?? {}) as Record<string, unknown>));
      const first = await stream.next();
      if (first.done) {
        await transitionRunStatus(runId, "running", "failed", { error: "external streamTask returned empty stream" }, executionAuthority);
        return;
      }
      firstEvent = first.value;
      const ev = firstEvent as { kind?: string; id?: string; status?: { state?: string } };
      externalTaskId = ev.id ?? randomUUID();
      if (ev.kind === "status-update" && ev.status?.state) initialStatus = ev.status.state;
    } catch (err) {
      await transitionRunStatus(runId, "running", "failed", {
        error: err instanceof Error ? err.message : "external streamTask failed",
      }, executionAuthority);
      return;
    }

    await updateAgentRunA2ATaskId(runId, externalTaskId).catch(() => {});

    // Re-inject consumed first event then run proxy to completion.
    // Await so the BullMQ job is active for the duration of the stream;
    // terminal DB status is set here, AG-UI events flow via Redis.
    const peeked = firstEvent;
    async function* resumeStream() {
      yield peeked as Awaited<ReturnType<typeof stream.next>>["value"];
      yield* stream;
    }

    // cinatra#2497 — the stream's clean-completion signal + structured declared
    // outputs. The outputs are the external analogue of the WayFlow EndNode
    // sentinel: what the artifact-materialization gate below resolves its
    // bindings against. Taking the hook also transfers the terminal AG-UI event
    // to this branch (a clean STREAM is not yet a successful RUN).
    let externalStreamCompletedCleanly = false;
    let externalStructuredOutputs: Record<string, unknown> | null = null;
    let externalLastRemoteState = initialStatus;

    try {
      await startExternalSseProxyFromStream(resumeStream(), initialStatus, runId, {
        publishAgUiEvent: (event) => publishAgUiEvent(runId, event as never),
        // cinatra#3002 fix leg 1 — AND THE PEER'S TEXT IS PERSISTED HERE TOO.
        // This branch mirrors the external dispatch in `a2a-actions.ts`, which
        // has always passed this hook; the mirror dropped it, so a run dispatched
        // through the WORKER against an external peer streamed its answer past a
        // live reader and left the run row's `streamed_text` empty — the same
        // blank run page this issue closes, on a second path. The proxy calls the
        // hook exactly once, on clean completion, with the accumulated text.
        persistStreamedText: (text) => updateAgentRunStreamedText(runId, text),
        onCleanCompletion: ({ outputs, lastRemoteState }) => {
          externalStreamCompletedCleanly = true;
          externalStructuredOutputs = outputs;
          externalLastRemoteState = lastRemoteState;
        },
      });
      // cinatra#2497 — materialization-honesty gate + the ONE terminal
      // transition. Replaces the bare `running -> completed` that materialized
      // nothing at all. `stale_from_status` handling lives inside the helper;
      // any other transition error still surfaces to the catch below.
      await finalizeExternalA2ARun({
        authority: executionAuthority,
        runId,
        run,
        externalTaskId,
        structuredOutputs: externalStructuredOutputs,
        lastRemoteState: externalLastRemoteState,
        // A timeout / stream-error end resolves the proxy WITHOUT the hook and
        // has already put RUN_ERROR on the panel — that run materializes nothing
        // and its terminal event is not ours to emit (its DB verdict is
        // unchanged from before #2497).
        streamCompletedCleanly: externalStreamCompletedCleanly,
      });
    } catch (err) {
      // cinatra#3007 — an unrecordable hold is a decision this catch must not
      // overrule: `finalizeExternalA2ARun` threw it precisely because no terminal
      // status may be written for this run yet. Re-throwing keeps the attempt
      // re-deliverable instead of converting it into the `failed` write the hold
      // exists to prevent. (Same discrimination as the WayFlow dispatch catch.)
      if (err instanceof ProducedReviewHoldUnpersistedError) throw err;
      // Stream error OR an unexpected transition error from the finalize path.
      // Apply the same discrimination on the failed-branch transition.
      const failure = err instanceof Error ? err.message : String(err);
      let failedTransitioned = true;
      await transitionRunStatus(runId, "running", "failed", {
        error: failure,
      }, executionAuthority).catch((e) => {
        if (e instanceof RunTransitionError && e.code === "stale_from_status") {
          failedTransitioned = false;
          console.log(
            `[external-a2a] run ${runId} no longer running — skipping running→failed transition`,
          );
          return;
        }
        throw e;
      });
      // cinatra#2497: on a CLEAN stream the proxy surrendered the terminal AG-UI
      // event to this branch and published nothing itself, so a finalize-path
      // throw would otherwise leave the panel spinning on a failed run. (On the
      // non-clean path the proxy already published RUN_ERROR — no duplicate.)
      if (failedTransitioned && externalStreamCompletedCleanly) {
        await Promise.resolve(
          publishAgUiEvent(runId, {
            type: "RUN_ERROR",
            threadId: runId,
            runId,
            message: failure,
            timestamp: Date.now(),
          } as never),
        ).catch(() => undefined);
      }
    }
    return;
  }

  // ---------------------------------------------------------------------------
  // WayFlow A2A dispatch (LangGraph retired — unconditional).
  // Vendor-namespaced multi-tenant routing. The upstream URL is
  // derived from `template.packageName` (`@vendor/slug`) via the canonical
  // `resolveWayflowUrl` helper, which composes
  //   `${WAYFLOW_BASE_URL}/agents/<vendor>/<slug>/`
  // and rejects malformed input (path-traversal, URL-injection chars).
  // A single `WAYFLOW_BASE_URL` env var is the only configuration knob.
  // ---------------------------------------------------------------------------
  {
    if (!template.packageName) {
      throw new Error(
        `template.packageName is null for templateId=${template.id}; cannot route to WayFlow`,
      );
    }
    // The strict-regex resolver throws on malformed packageName, so
    // no further guard is required. WAYFLOW_BASE_URL must be set in the env.
    const wayflowUrl = resolveWayflowUrl(template.packageName);

    // Dynamic imports — mirrors the existing external A2A pattern (execution.ts:371).
    // Only createExternalA2AClient is used in the WayFlow branch; the
    // SSE proxy is not invoked here because we drive DB transitions from the
    // sendTask result directly (blocking-mode WayFlow returns a completed Task,
    // not a stream).
    const { createExternalA2AClient } = await import("@cinatra-ai/a2a");

    // -------------------------------------------------------------------------
    // Side-effects gate. WayFlow dispatches the entire flow via a single
    // `client.sendTask` blocking call; there is no per-step hook in the TS
    // dispatcher. The gate is therefore per-run, scoped by
    // `template.gatedSteps[]` non-empty.
    //
    // The gate fires BEFORE `transitionRunStatus(runId, "queued", "running")`
    // so a parked run's DB status stays "queued" while the BullMQ job moves to
    // delayed (the dispatcher in src/lib/background-jobs.ts catches the
    // sentinel error and calls `job.moveToDelayed(...)`).
    //
    // Conservative defaults: triggerMode === null → treat as "full"; gatedSteps
    // === null (template without gatedSteps) → treat as
    // empty (gate disabled). For `start-only` agents the compiler emits
    // gatedSteps: [] so the length check correctly disables the gate without
    // an extra branch.
    // -------------------------------------------------------------------------
    const gatedSteps = template.gatedSteps ?? [];
    const triggerMode = template.triggerMode ?? "full";
    if (triggerMode === "full" && gatedSteps.length > 0) {
      const released = await isTriggerReleased(runId);
      if (!released) {
        const nextAttempt = currentGateAttempt + 1;
        throw new TriggerGateClosedError({
          runId,
          nextAttempt,
          delayMs: gateBackoffMs(nextAttempt),
        });
      }
    }

    // cinatra#4264 B1b — THE FENCE. A Regenerate segment is sent only to a
    // runtime whose /.health lists `regenerate_segment/1`; an older runtime
    // would run the WHOLE flow. Otherwise the run fails here, nothing sent.
    if (segmentPlan && !(await fenceRegenerateRuntime())) {
      const error = `${REGENERATE_RUNTIME_UNSUPPORTED}: the flow runtime cannot run one step of a flow`;
      console.error(`[wayflow] run ${runId} rejected before dispatch: ${error}`);
      await transitionRunStatus(runId, "queued", "failed", { error }, executionAuthority);
      return;
    }

    // cinatra#5961: the execution leg this dispatch starts, as the CAS returns it. Its end is
    // recorded once its answer is handled (see the column comment of agentRuns.executionLegEndedAt in ./schema.ts).
    let dispatchLeg: number | undefined;
    const dispatchAttemptId = randomUUID();
    // cinatra#6469: the attempt an end below belongs to. A run that was stopped and resumed before it took the answer is in a later one.
    let owing: OwingAttempt = { executionAttemptId: dispatchAttemptId };
    try {
      await transitionRunStatus(runId, "queued", "running", {
        // cinatra#4150: the publish rows of the template object this dispatch runs (the pinned overlay included).
        dispatch: { attemptId: dispatchAttemptId, publishRows: JSON.stringify(template.publishRows ?? {}) },
        // cinatra#4762: only at the attempt this job's frame carries.
        attemptGeneration: run.resetGeneration ?? 0,
        onLegStarted: (leg) => { dispatchLeg = leg; },
      }, executionAuthority);
    } catch (err) {
      if (err instanceof RunTransitionError && err.code === "stale_from_status") {
        if (await supersededAttempt()) return runAgentBuilderExecutionJobInner(data, jobId);
        console.log(`[wayflow] run ${runId} no longer queued — skipping stale transition`);
        return;
      }
      // cinatra#1940 P3 (Decision 1, worker-start row): the kernel backstop —
      // archive landed between the pre-check above and this CAS. Map ONLY
      // this narrow reason to the same re-delay park (never a bare denial).
      if (err instanceof OrgWriteRefusedError && err.reason === "capability-denied") {
        throw new OrgArchivedFreezeError({ runId });
      }
      throw err;
    }

    // RUN_STARTED before sendTask so AG-UI consumers
    // see the run begin. Errors swallowed (Redis publish is best-effort).
    await Promise.resolve(
      publishAgUiEvent(runId, {
        type: "RUN_STARTED",
        threadId: runId,
        runId,
        timestamp: Date.now(),
      } as never),
    ).catch(() => undefined);

    try {
      // cinatra#4220 — the run's connector-instance binding, HOST-DERIVED here
      // once from the run row's start input `instanceId` and authorized by the
      // per-instance use gate for the run's own user and org. The llm-bridge
      // signs it into the run's MCP actor token as its pin. No instanceId, no
      // starting user, or an id no connector knows: no binding, behavior
      // unchanged. A deny throws into the catch below, which fails the run with
      // the gate's reason before anything is sent to the runtime. It runs FIRST
      // in this try, before the A2A client is built: createExternalA2AClient
      // fetches the agent card at once, so a refused run contacts nothing.
      const startInstanceId = run.inputParams?.instanceId;
      if (typeof startInstanceId === "string" && startInstanceId.length > 0 && run.runBy) {
        const { deriveAgentRunConnectorInstanceBinding } = await import(
          "@/lib/connector-instance-write-authority"
        );
        const binding = await deriveAgentRunConnectorInstanceBinding({
          runId,
          runBy: run.runBy,
          orgId: run.orgId,
          inputParams: run.inputParams,
        });
        if (binding) {
          const { setAgentRunConnectorInstanceBinding } = await import("./run-token-store");
          await setAgentRunConnectorInstanceBinding(runId, binding);
        }
      }
      // WayFlow A2AServer: one agent per container instance — served at root.
      // wayflowUrl already points to the container running `slug` (per-slug
      // routing handled above).
      // Orchestrator chains through
      // 5 child agents do not fit in the default 30s budget. 600s = 10min.
      //
      // Node.js undici defaults headersTimeout=300s.
      // WayFlow blocking mode holds the connection up to 720s before responding.
      // At 300s undici fires HeadersTimeoutError ("fetch failed") before the
      // response arrives. Use a custom undici Agent with the timeout lifted
      // to WAYFLOW_UNDICI_TIMEOUT_MS (slightly above the 720s WayFlow server
      // blocking cap) so the AbortSignal timeout (600s) governs cancellation,
      // not undici's internal timer. Shared with the
      // catch-all proxy at src/app/api/a2a/agents/[...slug]/route.ts.
      const wayflowAgent = new UndiciAgent({
        headersTimeout: WAYFLOW_UNDICI_TIMEOUT_MS,
        bodyTimeout: WAYFLOW_UNDICI_TIMEOUT_MS,
      });
      const wayflowFetch = (
        (url: Parameters<typeof undiciFetch>[0], init?: Parameters<typeof undiciFetch>[1]) =>
          undiciFetch(url, { ...init, dispatcher: wayflowAgent })
      ) as unknown as typeof fetch;
      const client = await createExternalA2AClient({
        agentUrl: wayflowUrl,
        // 24h ceiling aligned with wayflow's ApiNode + A2A Pydantic
        // timeout patches (docker/wayflow/agent_loader.py). Batch LLM
        // workflows can run up to the OpenAI batch SLA. The dispatcher
        // built above (headersTimeout + bodyTimeout = WAYFLOW_UNDICI_TIMEOUT_MS)
        // governs undici-level timers; the AbortSignal here governs
        // total wait.
        timeoutMs: WAYFLOW_A2A_TIMEOUT_MS,
        fetchImpl: wayflowFetch,
      });

      // Use blocking sendTask so WayFlow processes the full flow synchronously
      // and returns a completed Task. WayFlow requires `acceptedOutputModes` in
      // configuration — omitting it yields a Pydantic ValidationError (HTTP 500).
      // Merge cinatra_run_id into the WayFlow A2A
      // initial message payload. The orchestrator cinatra/oas.json declares
      // cinatra_run_id as a flow input and threads it via
      // DataFlowEdge to each leaf ApiNode. Run identity is owned by the
      // dispatcher; the WayFlow flow inherits it.
      //
      // #1193 run-token spine: mint a random per-run credential and record ONLY
      // its hash BEFORE the blocking sendTask (the same race-free ordering the
      // context-id pre-bind below uses), then carry the RAW token in the initial
      // message under a reserved key. The loader pops + scrubs that key and
      // attaches the token to first-party callbacks host-anchored to
      // CINATRA_BASE_URL; it is now the ONLY accepted run identity on those
      // surfaces. The builder spreads author inputs FIRST, then overwrites the
      // dispatch-owned identity keys, so inputs can neither smuggle nor override
      // them. Resumed legs mint their own credential — see
      // wayflow-run-token-carrier.ts.
      //
      // The dispatcher-signed `cinatra_run_binding` that used to ride here is
      // RETIRED with the legacy llm-bridge selection precedence it fed.
      const runToken = mintRunToken();
      await setAgentRunTokenHash(runId, runToken.tokenHash);
      const initialMessagePayload = buildWayflowInitialMessagePayload({
        inputParams: run.inputParams,
        runId: run.id,
        runToken: runToken.token,
      });
      // cinatra#4264: the nodes whose inputs the runtime records, from the
      // template's stored `regenerate` declaration. No declaration, or a repair
      // run: {} (the message metadata then names only the attempt, below).
      // cinatra#4264 B1b: a segment run carries the segment instead (a repair
      // run never records snapshots, so the two never meet).
      const snapshotMetadata = segmentPlan
        ? regenerateSegmentMetadata(segmentPlan)
        : snapshotNodesMetadata({
            runId: run.id,
            sourceType: run.sourceType,
            lifecycleConfig: template.lifecycleConfig ?? null,
          });
      // #813: bind a fasta2a contextId to the run BEFORE the blocking sendTask.
      // WayFlow's flow calls back POST /api/context-resolve DURING sendTask with
      // this contextId (x-cinatra-a2a-context-id); readAgentRunByContextId must
      // already find the run or it 403s "context_unresolved" and the whole flow
      // fails. Previously no contextId was passed, so WayFlow minted its own and
      // it was only synced onto the run AFTER sendTask returned (the resync at
      // handleWayflowTaskState) — too late for the in-flow callback. Generate +
      // persist it here and pass it in, mirroring the resume path
      // (orchestrator-actions.ts: `contextId: run.a2aContextId`).
      const dispatchContextId = run.a2aContextId ?? randomUUID();
      if (dispatchContextId !== run.a2aContextId) {
        await updateAgentRunA2AContextId(runId, dispatchContextId);
      }
      const policy = await selectWayflowRunStepToolPolicy({ agentUrl: wayflowUrl, contextId: dispatchContextId });
      // cinatra#3745 dispatch fence: the first message names the selected source, which the bind below binds or
      // refuses; the loader's mount runs the task only when that source is its own, so a reload between the select
      // and the send fails the task and never runs another graph. Set after the inputs, so no input can replace it.
      initialMessagePayload[CINATRA_EXPECTED_SOURCE_MESSAGE_KEY] = { sourceSha256: policy.sourceSha256,
        executedSourceSha256: policy.executedSourceSha256, declarationSourceSha256: policy.declarationSourceSha256 };
      const currentDispatchRun = await readAgentRunById(runId);
      if (!currentDispatchRun?.executionAttemptId) throw new Error("step_tool_dispatch_attempt_missing");
      // cinatra#3089: the steps that classify this run's pauses, compiled from the mounted source and bound with it.
      await bindRunStepToolPolicy({ runId, orgId: run.orgId,
        executionAttemptId: currentDispatchRun.executionAttemptId, policy, authority: executionAuthority,
        pauseSteps: await compileMountedPauseSteps(policy.mountedSource, template.packageName, policy.mountedManifest) });
      // cinatra#3745: the task's message names the attempt just bound (metadata, never
      // the flow's text input); the runtime signs it in its `s2` pair, so a task of an
      // earlier attempt of this run cannot sign for this one.
      const dispatchMetadata = { ...snapshotMetadata, [CINATRA_EXECUTION_ATTEMPT_MESSAGE_KEY]: currentDispatchRun.executionAttemptId };
      const task = await client.sendTask({
        message: {
          role: "user",
          kind: "message",
          messageId: randomUUID(),
          contextId: dispatchContextId,
          parts: [{ kind: "text", text: JSON.stringify(initialMessagePayload) }],
          metadata: dispatchMetadata,
        },
        configuration: { acceptedOutputModes: ["text"] },
      });

      // Single source of truth. The helper performs:
      //   - Defensive resync of task.id and contextId (idempotent if unchanged)
      //   - Triage on task.status.state: input-required / failed / completed
      //   - Atomic transition (running -> {pending_approval, failed, completed})
      // See handleWayflowTaskState above for the full state machine.
      //
      // fromStatus is the literal "running" — NOT run.status — because the
      // in-memory run object loaded at line 137 still has the stale "queued"
      // status (the DB row was just moved to "running" by the CAS at line 760).
      // `run` was read before the context above was made and before this attempt began, so both are named here (cinatra#6469).
      // The answer to a pause need not name its context: what the runtime signed is then checked against the one that was
      // sent. A stop for held calls has to name it, and is signed for this attempt.
      await handleFirstDispatchTaskState({ runId, run: { ...run, a2aContextId: dispatchContextId }, fromStatus: "running", task, authority: executionAuthority, leg: dispatchLeg,
        attemptGeneration: run.resetGeneration ?? 0, attemptId: currentDispatchRun.executionAttemptId, onAnswerTaken: (taken) => { owing = taken; },
        reviewWaiver: { executionAttemptId: currentDispatchRun.executionAttemptId } });
    } catch (err) {
      // #562: a bare `TypeError: fetch failed` from the sendTask transport
      // (WayFlow runtime unreachable) was being recorded verbatim — no target
      // URL, no cause — leaving the run undebuggable (started_at null, no
      // steps, no server log). Log the structured failure server-side (target
      // URL + cause chain) and record an actionable message on the run.
      console.error(
        `[wayflow] dispatch failed for run ${runId} targeting ${wayflowUrl}:`,
        err instanceof Error ? (err.stack ?? err.message) : String(err),
        err instanceof Error && (err as { cause?: unknown }).cause
          ? { cause: (err as { cause?: unknown }).cause }
          : "",
      );
      // cinatra#3007 — an unrecordable hold is already a decision this catch
      // must not overrule: `handleWayflowTaskState` threw it precisely because
      // no terminal status may be written for this run yet. Re-throwing keeps
      // the attempt a retryable failure instead of converting it into the
      // `failed` write the hold exists to prevent.
      if (err instanceof ProducedReviewHoldUnpersistedError) throw err;
      const runError = describeWayflowDispatchError(err, wayflowUrl, {
        // Read here (the single I/O point) and threaded in: the guidance
        // must match what THIS install recorded, not assume every install
        // owns a local runtime it can "start".
        runtimeMode: process.env.CINATRA_WAYFLOW_RUNTIME,
      });
      // cinatra#3007 — the review question comes first here too: `sendTask` is
      // blocking, so the flow may already have produced an artifact when the
      // transport failed. A held run gets no RUN_ERROR and no terminal write.
      await failRunOnWayflowDispatchError({
        runId,
        orgId: run.orgId,
        runError,
        authority: executionAuthority,
        attemptGeneration: run.resetGeneration ?? 0,
        attempt: owing,
      });
    }
    return;
  }

  // WayFlow is the only dispatch path. Reaching this point means
  // the WayFlow body did not return — this should be unreachable.
  throw new Error(
    `Unreachable: WayFlow dispatch did not return for runId=${runId}`,
  );}

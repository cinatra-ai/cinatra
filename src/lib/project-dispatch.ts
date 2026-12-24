import "server-only";

// The platform DYNAMIC DISPATCH primitive (cinatra#1032 deliverable 2).
//
// Dispatches a project worker agent BY PACKAGE REF at tick time — the seam
// that separates a Project Manager Agent (skills decide, dynamically) from
// static OAS orchestration (composition hardcoded as inlined subflows). Every
// dispatch is:
//
//   1. POLICY-VALIDATED deterministically BEFORE any run is created — the
//      proposed pick must pass the shared ready-item validator and the
//      proposed worker must be the template task's binding, drawn from the
//      template's versioned worker ALLOWLIST (`templateWorkerAllowlist`,
//      merged as #1032 slice a). A pick or target failing these checks NEVER
//      reaches `createAgentRun` (Acceptance 3).
//   2. LEASE-FENCED — the write-ahead ledger claim only lands while the caller
//      is the LIVE project-lease holder at its fencing version, evaluated in
//      the same SQL statement (no TOCTOU window for a stale tick).
//   3. LEDGERED — routed through `project_dispatch_attempts`, written AHEAD of
//      `createAgentRun` with a deterministically derived idempotency key
//      passed VERBATIM, so a tick killed mid-dispatch re-converges onto the
//      SAME child run on the next pass: neither a duplicated child run nor a
//      lost item (Acceptance 2).
//   4. GATED by the exact host safety chain of the workflow agent_task
//      executor (src/lib/workflow-agent-executor.ts, reused verbatim):
//      package-ref resolution, the AGENT_CROSS_ORG fail-closed tenancy check,
//      the #659 runtime-lifecycle gate (fail-closed on archive, fail-open on a
//      status-store outage), latest published version pinning,
//      `createAgentRun(idempotencyKey)`, and the enqueue-repair rule.
//   5. OBO-CEILING-SAFE — the child run's ceiling is SERVER-DERIVED at
//      creation inside `createAgentRun` over the child's own anchored scope;
//      the parent tick run's chain is passed as the compose operand
//      (`parentOboCeiling`), NEVER copied onto the child (the clone-copy
//      trap). A provably-disjoint composition fails closed before any insert.
//   6. SEAT- AND INSTANCE-GATED (deliverable 3, the install/kind-gate wiring):
//      dispatch requires an INSTANTIATED project (a `project_instances` row —
//      see src/lib/project-instantiation.ts) and runs ON BEHALF OF the
//      project's persisted PM SEAT: the caller supplies only the parent tick
//      run's ID (`parentRunId`); the run row, its org, its agent package, its
//      cinatra project, and its persisted OBO ceiling chain are all read
//      SERVER-SIDE (never trusted from input). The parent run's agent must BE
//      the instance's pm_agent_package and must STILL declare the
//      pm-work-store capability binding (fail-closed against a reinstall that
//      dropped it). The template is resolved from the instance's pinned
//      template package's FINALIZED store payload — never caller-supplied
//      bytes — and its stable id must equal the instance's pinned template_id.
//
// Never throws: every failure resolves to a structured outcome, mirroring the
// workflow executor's contract.

import { randomUUID } from "node:crypto";
import { launchAgentRun } from "@cinatra-ai/agents/lifecycle-coordinator";
import {
  readAgentRunById,
  readAgentTemplateById,
  readAgentTemplateByPackageName,
  readAgentVersionsByTemplate,
  TERMINAL_RUN_STATUSES,
  type AgentRunStatus,
} from "@cinatra-ai/agents";
import { resolveAgentRunAvailabilityMap } from "@cinatra-ai/agents/runtime-install-gate";
import {
  beginDispatchAttempt,
  settleDispatchAttempt,
  type DispatchAttemptRecord,
} from "@cinatra-ai/agents/project-dispatch-ledger-store";
// cinatra#1940 P3 (Decision 2): the creation perimeter is now guarded — this
// PM-tick dynamic dispatch has no session, so it mints the SYSTEM
// `agent-run-dispatch` authority (a caller the design's caller matrix did not
// enumerate; found while grounding P3 against live source).
import { mintProjectDispatchAuthority } from "@/lib/org-write/agent-run-authority-mint";

/** Stable code carried by OboCeilingCompositionError — branch on the CODE, not
 *  instanceof, to avoid cross-bundle class-identity coupling (the documented
 *  site-level pattern; see packages/a2a/src/agent-executor.ts). */
const OBO_CEILING_DISJOINT_CODE = "AGENT_OBO_CEILING_DISJOINT";
import {
  PROJECT_TEMPLATE_NATURAL_KEY_SEPARATOR,
  type MaterializeOptions,
  type MaterializedWorkItem,
  type NotReadyReason,
  type ProjectTemplate,
  type ReadyContext,
  type ReadyItemView,
  type WorkerAgentRef,
} from "@cinatra-ai/sdk-extensions/project-template-contract";
import type { PmWorkItem, PmWorkItemDraft } from "@cinatra-ai/sdk-extensions";
import { enqueueAgentRun, enqueueDepsForTemplate } from "@/lib/agent-run-enqueue";
// DELIBERATELY DYNAMIC (route-graph ratchet): the deliverable-3 gate modules
// (project-instance store, the finalized-payload resolvers, the manifest
// dependency-edge parser) are imported lazily inside dispatchProjectWorker so
// this module's STATIC first-party graph — reachable from the locked routes —
// stays at its baseline; the checks themselves are unconditional.

const YMD = /^\d{4}-\d{2}-\d{2}$/;

/** Storage bound for action_version (PostgreSQL `integer`). */
const MAX_ACTION_VERSION = 2_147_483_647;

/** Canonical, unambiguous fingerprint of a worker binding's version
 *  constraint — part of the immutable attempt identity persisted on the
 *  ledger row (structural, mirrors `versionConstraintsEqual`'s kind+value
 *  discrimination). */
function versionConstraintFingerprint(vc: WorkerAgentRef["versionConstraint"]): string {
  switch (vc.kind) {
    case "semver-range":
      return `semver-range:${vc.range}`;
    case "exact":
      return `exact:${vc.version}`;
    case "git-ref":
      return `git-ref:${vc.ref}`;
  }
}

/** Deterministic pre-dispatch rejections — no ledger row was consumed and no
 *  run was created (or could ever have been). */
export type ProjectDispatchRejectionCode =
  | "INVALID_INPUT"
  | "PROJECT_NOT_INSTANTIATED"
  | "NOT_PM_SEAT"
  | "PROJECT_TEMPLATE_MISMATCH"
  | "TEMPLATE_WORKER_REFS_INVALID"
  | "WORKER_NOT_ALLOWLISTED"
  | "PICK_UNKNOWN"
  | "ITEM_NOT_READY"
  | "LEASE_NOT_HELD"
  | "DISPATCH_ATTEMPT_CONFLICT";

/** Dispatch-chain failures — the attempt is ledgered 'failed' (or, for
 *  DISPATCH_RUN_MISSING, preserved as-is); no NEW child run exists.
 *  DISPATCH_ATTEMPT_CONFLICT appears here too for the post-dispatch settle
 *  conflict (the child run exists; the ledger row was concurrently settled to
 *  a different result — surfaced, never overwritten). TEMPLATE_UNRESOLVED is
 *  pre-ledger (no attempt row was consumed): the instance's pinned template
 *  package stopped resolving to a finalized install carrying a valid
 *  template — an environment/lifecycle fault, not a caller policy error. */
export type ProjectDispatchFailureCode =
  | "TEMPLATE_UNRESOLVED"
  | "AGENT_UNRESOLVED"
  | "AGENT_CROSS_ORG"
  | "AGENT_NOT_INSTALLED"
  | "OBO_CEILING_DISJOINT"
  | "DISPATCH_RUN_MISSING"
  | "DISPATCH_ATTEMPT_CONFLICT"
  | "PROJECT_DISPATCH_FAILED";

export type ProjectDispatchOutcome =
  | {
      status: "dispatched";
      runId: string;
      attemptId: string;
      idempotencyKey: string;
    }
  | {
      /** A prior attempt for this (item, actionVersion) already dispatched the
       *  child run; the ledger short-circuited (enqueue repaired if the run
       *  was still queued). */
      status: "already_dispatched";
      runId: string;
      attemptId: string;
    }
  | {
      status: "rejected";
      code: ProjectDispatchRejectionCode;
      /** Populated for ITEM_NOT_READY. */
      notReadyReason?: NotReadyReason;
      message: string;
    }
  | { status: "failed"; code: ProjectDispatchFailureCode; message: string };

export type ProjectWorkerDispatchInput = {
  /** Auth-derived tenant org — NEVER a body id (tenancy operand). */
  orgId: string;
  /** The PM project scope — the natural-key prefix of every item in `items`.
   *  Must be an INSTANTIATED project (see src/lib/project-instantiation.ts);
   *  the persisted instance pins the template package/id, the PM seat, and
   *  the cinatra project refinement the child run inherits. */
  projectRef: string;
  /** Every cinatra-managed item in the project scope (dependency resolution
   *  context for the ready validator). */
  items: readonly ReadyItemView[];
  /** The proposed pick — the natural key of the item to dispatch. */
  pick: string;
  /** The tick day, YYYY-MM-DD (ready-validator operand). */
  asOf: string;
  /** Deliberate-retry counter: the ledger key is (item, actionVersion). A
   *  recovery pass reuses the SAME value; a deliberate re-dispatch bumps it. */
  actionVersion: number;
  /** The proposed worker ROLE (validated against the template task's binding
   *  and the template allowlist — role, never a parsed package string). */
  role: string;
  /** Input params for the child run. */
  runInput: Record<string, unknown>;
  /** The user on whose behalf the project runs (delegated attribution). */
  runBy?: string | null;
  /** The caller's LIVE project lease (from acquireProjectLease) — its fencing
   *  version guards the ledger claim. */
  lease: { holderId: string; version: number };
  /** The dispatching tick run's ID (the PM agent's own run) — REQUIRED. The
   *  run row is read SERVER-SIDE: its org must match `orgId`, it must be
   *  NON-TERMINAL, its agent must BE the instance's persisted PM seat, the
   *  project lease must be held AS this run (lease.holderId === parentRunId),
   *  and its PERSISTED OBO ceiling chain is the compose operand (never
   *  accepted from input — the clone-copy / caller-crafted-ceiling trap).
   *  BOUNDARY NOTE: this primitive is server-only and its callers are host
   *  code; proving the AUTHENTICATED caller IS this run (run-token ≡
   *  parentRunId) happens at the tool boundary that exposes dispatch to an
   *  agent run — the run-token spine's enforcement seam, wired with the
   *  project-manager pilot. */
  parentRunId: string;
};

/**
 * Runtime-lifecycle + PROVISIONING gate (cinatra#659, cinatra#2605).
 *
 * This used to re-implement the #659 decision locally (a status read plus
 * `isAgentRuntimeRunnable`). It now DELEGATES to the shared gate's
 * `resolveRunnableAgentPackageNames` so this dispatch surface cannot drift from
 * `/agents`, `agent_list` and `agent_run`: an agent that is runtime-archived, a
 * bundled opt-in package that was never installed, or one whose required
 * direct required dependency is not installed is refused here too. Semantics kept:
 * CG-1 bundled floor (a null package is allowed), and fail-OPEN on a
 * canonical-store outage (the tenancy gate is the real authz boundary) —
 * both now live inside the shared gate.
 */
async function agentTemplateRuntimeRunnable(
  packageName: string | null | undefined,
  packageVersion?: string | null,
): Promise<boolean> {
  if (packageName == null) return true; // CG-1: untracked legacy/bundled template
  const availability = await resolveAgentRunAvailabilityMap([
    { packageName, packageVersion: packageVersion ?? null },
  ]);
  return (availability.get(packageName)?.state ?? "runnable") === "runnable";
}

/** Best-effort 'failed' settle inside the never-throw boundary: a settle
 *  conflict/error must not mask the primary failure being returned. */
async function settleFailedBestEffort(attempt: DispatchAttemptRecord, error: string): Promise<void> {
  try {
    await settleDispatchAttempt({
      id: attempt.id,
      expectedVersion: attempt.version,
      status: "failed",
      runId: attempt.runId,
      error,
    });
  } catch (err) {
    console.warn(
      `[project-dispatch] failed-settle for attempt ${attempt.id} did not land:`,
      err instanceof Error ? err.message : err,
    );
  }
}

/**
 * Dispatch a project worker agent for a picked work item. See the module
 * header for the invariants. Never throws.
 */
export async function dispatchProjectWorker(
  input: ProjectWorkerDispatchInput,
): Promise<ProjectDispatchOutcome> {
  try {
    // ---- 0. Deterministic input validation ------------------------------
    if (
      !Number.isSafeInteger(input.actionVersion) ||
      input.actionVersion < 0 ||
      input.actionVersion > MAX_ACTION_VERSION
    ) {
      return {
        status: "rejected",
        code: "INVALID_INPUT",
        message: `actionVersion must be an integer in [0, ${MAX_ACTION_VERSION}], got ${input.actionVersion}`,
      };
    }
    if (!YMD.test(input.asOf)) {
      return {
        status: "rejected",
        code: "INVALID_INPUT",
        message: `asOf must be YYYY-MM-DD, got "${input.asOf}"`,
      };
    }
    if (typeof input.parentRunId !== "string" || input.parentRunId.trim().length === 0) {
      return {
        status: "rejected",
        code: "INVALID_INPUT",
        message: "parentRunId (the PM seat's tick run) is required",
      };
    }

    // ---- 0b. Instance gate: the project must be INSTANTIATED --------------
    // (deliverable 3). The instance pins the template package/id, the PM
    // seat, and the cinatra project refinement — dispatch never proceeds on
    // an un-instantiated project scope.
    const { readProjectInstance } = await import("@cinatra-ai/agents/project-instance-store");
    const instance = await readProjectInstance(input.orgId, input.projectRef);
    if (!instance) {
      return {
        status: "rejected",
        code: "PROJECT_NOT_INSTANTIATED",
        message: `project "${input.projectRef}" has no instance in org ${input.orgId} — instantiate it before dispatching`,
      };
    }

    // ---- 0c. PM-SEAT gate: server-derived parent-run authority ------------
    // The caller supplies only the run ID; org, agent package, project, and
    // the OBO ceiling compose operand are read from the persisted run row.
    const parentRun = await readAgentRunById(input.parentRunId);
    if (!parentRun || parentRun.orgId !== input.orgId) {
      return {
        status: "rejected",
        code: "NOT_PM_SEAT",
        message: `parent run "${input.parentRunId}" does not exist in org ${input.orgId}`,
      };
    }
    // A TERMINAL run cannot be the dispatching tick: nominating an old
    // completed/failed PM run (e.g. one with a broader historical ceiling)
    // is refused — only a live seat run dispatches.
    if (TERMINAL_RUN_STATUSES.has(parentRun.status as AgentRunStatus)) {
      return {
        status: "rejected",
        code: "NOT_PM_SEAT",
        message: `parent run "${input.parentRunId}" is terminal (${parentRun.status}) — only a live PM tick run can dispatch`,
      };
    }
    // Lease-identity binding: the project lease must be held AS the seat tick
    // run (holderId === the parent run id), so a caller cannot pair one run's
    // seat authority with a lease acquired under a different identity.
    if (input.lease.holderId !== parentRun.id) {
      return {
        status: "rejected",
        code: "NOT_PM_SEAT",
        message: `lease holder "${input.lease.holderId}" is not the parent tick run "${parentRun.id}" — the project lease must be held by the dispatching seat run`,
      };
    }
    if (instance.projectId !== null && parentRun.projectId !== instance.projectId) {
      return {
        status: "rejected",
        code: "NOT_PM_SEAT",
        message: `parent run "${input.parentRunId}" does not belong to the instance's cinatra project "${instance.projectId}"`,
      };
    }
    const seatTemplate = await readAgentTemplateById(parentRun.templateId);
    if (!seatTemplate || seatTemplate.packageName !== instance.pmAgentPackage) {
      return {
        status: "rejected",
        code: "NOT_PM_SEAT",
        message: `parent run "${input.parentRunId}" is not a run of the project's PM seat "${instance.pmAgentPackage}"`,
      };
    }
    // The seat must STILL carry the pm-work-store binding (fail-closed against
    // a reinstall/downgrade that dropped it after instantiation).
    const { agentManifestDeclaresPmSeat, resolveInstalledAgentManifest, resolveInstalledProjectTemplate } =
      await import("@/lib/project-template-resolve");
    const seatManifest = await resolveInstalledAgentManifest(instance.pmAgentPackage, input.orgId);
    if (!seatManifest || !agentManifestDeclaresPmSeat(seatManifest.manifest)) {
      return {
        status: "rejected",
        code: "NOT_PM_SEAT",
        message: `"${instance.pmAgentPackage}" no longer resolves to an installed agent declaring the required pm-work-store binding — dispatch fails closed`,
      };
    }

    // ---- 0d. Template authority: the instance's pinned installed template --
    // Resolved from the FINALIZED store payload (never caller bytes); the
    // stable template id must equal the instance's pinned template_id.
    const templateResolution = await resolveInstalledProjectTemplate(
      instance.templatePackage,
      input.orgId,
    );
    if (!templateResolution.ok) {
      return {
        status: "failed",
        code: "TEMPLATE_UNRESOLVED",
        message: `the instance's template package "${instance.templatePackage}" does not resolve to a finalized install with a valid template (${templateResolution.reason}${templateResolution.detail ? `: ${templateResolution.detail}` : ""})`,
      };
    }
    const projectTemplate = templateResolution.template;
    // The template rules are host logic in the install gate module, loaded
    // lazily like the other gate modules (see the note at the imports).
    const { checkTemplateWorkerRefsAgainstDependencies, templateWorkerAllowlist } = await import(
      "@cinatra-ai/agents/project-template-install-gate"
    );
    if (projectTemplate.id !== instance.templateId) {
      return {
        status: "rejected",
        code: "PROJECT_TEMPLATE_MISMATCH",
        message: `installed template id "${projectTemplate.id}" does not match the instance's pinned template id "${instance.templateId}" — refusing a template swap under the same project ref`,
      };
    }
    // Worker-ref EXACT-MATCH re-assertion against the SAME finalized
    // manifest's dependency edges — the install gate's "one truth source"
    // rule, re-run HERE because the shared install pipeline finalizes the
    // store payload BEFORE the native agent handler's gate runs: a dispatch
    // racing that window (or reading a payload whose gate rejection is still
    // being compensated) must never allowlist a worker the manifest does not
    // declare. Fail-closed on unreadable edges.
    try {
      const { parseManifestDependencyEdges } = await import(
        "@cinatra-ai/extensions/manifest-dependencies"
      );
      const edges = parseManifestDependencyEdges(templateResolution.manifest, {
        packageName: instance.templatePackage,
      }).edges;
      const workerRefViolations = checkTemplateWorkerRefsAgainstDependencies(
        projectTemplate,
        edges,
      );
      if (workerRefViolations.length > 0) {
        return {
          status: "rejected",
          code: "TEMPLATE_WORKER_REFS_INVALID",
          message:
            `installed template of "${instance.templatePackage}" violates the one-truth-source ` +
            `worker-ref rule: ` +
            workerRefViolations.map((v) => `[${v.code}] ${v.path}`).join("; "),
        };
      }
    } catch (err) {
      return {
        status: "rejected",
        code: "TEMPLATE_WORKER_REFS_INVALID",
        message: `installed manifest of "${instance.templatePackage}" has unreadable dependency edges — dispatch fails closed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    // ---- 1. Worker policy: template-task binding + allowlist -------------
    // The pick's task id is the natural-key suffix (task ids are separator-free
    // by contract). The template task's own worker binding is the one truth
    // source; the allowlist membership check is defense-in-depth (the binding
    // is in the allowlist by construction for a validated template).
    const prefix = `${input.projectRef}${PROJECT_TEMPLATE_NATURAL_KEY_SEPARATOR}`;
    if (!input.pick.startsWith(prefix)) {
      return {
        status: "rejected",
        code: "PICK_UNKNOWN",
        message: `pick "${input.pick}" is outside project scope "${input.projectRef}"`,
      };
    }
    const taskId = input.pick.slice(prefix.length);
    const task = projectTemplate.tasks.find((t) => t.id === taskId);
    if (!task) {
      return {
        status: "rejected",
        code: "PICK_UNKNOWN",
        message: `pick "${input.pick}" does not correspond to a template task`,
      };
    }
    if (!task.worker) {
      return {
        status: "rejected",
        code: "WORKER_NOT_ALLOWLISTED",
        message: `task "${taskId}" is a human/manual task — it has no worker binding to dispatch`,
      };
    }
    if (task.worker.role !== input.role) {
      return {
        status: "rejected",
        code: "WORKER_NOT_ALLOWLISTED",
        message: `role "${input.role}" is not task "${taskId}"'s worker binding ("${task.worker.role}")`,
      };
    }
    const allowlisted = templateWorkerAllowlist(projectTemplate).find(
      (w) => w.role === input.role && w.packageName === task.worker?.packageName,
    );
    if (!allowlisted) {
      return {
        status: "rejected",
        code: "WORKER_NOT_ALLOWLISTED",
        message: `role "${input.role}" is not in the template worker allowlist`,
      };
    }

    // ---- 2. Deterministic ready validation (Acceptance 3) ----------------
    const item = input.items.find((it) => it.naturalKey === input.pick);
    if (!item) {
      return {
        status: "rejected",
        code: "PICK_UNKNOWN",
        message: `pick "${input.pick}" is not among the project's work items`,
      };
    }
    const notReady = itemNotReadyReason(item, {
      asOf: input.asOf,
      statusByKey: indexItemStatusByKey(input.items),
    });
    if (notReady !== null) {
      return {
        status: "rejected",
        code: "ITEM_NOT_READY",
        notReadyReason: notReady,
        message: `item "${input.pick}" is not ready: ${notReady}`,
      };
    }

    // ---- 3. Lease-fenced write-ahead ledger claim -------------------------
    const begin = await beginDispatchAttempt({
      orgId: input.orgId,
      projectRef: input.projectRef,
      itemNaturalKey: input.pick,
      actionVersion: input.actionVersion,
      workerRole: allowlisted.role,
      workerPackage: allowlisted.packageName,
      workerVersionConstraint: versionConstraintFingerprint(allowlisted.versionConstraint),
      lease: input.lease,
    });
    if (begin.kind === "lease_not_held") {
      return {
        status: "rejected",
        code: "LEASE_NOT_HELD",
        message: `caller does not hold the live lease for project "${input.projectRef}" (holder "${input.lease.holderId}" v${input.lease.version})`,
      };
    }
    const attempt = begin.attempt;

    // Immutable-binding drift check: the same deliberate-attempt identity must
    // never execute a DIFFERENT worker binding — role, package, OR version
    // constraint (a template change requires a new actionVersion).
    if (
      begin.kind === "existing" &&
      (attempt.projectRef !== input.projectRef ||
        attempt.workerRole !== allowlisted.role ||
        attempt.workerPackage !== allowlisted.packageName ||
        attempt.workerVersionConstraint !==
          versionConstraintFingerprint(allowlisted.versionConstraint))
    ) {
      return {
        status: "rejected",
        code: "DISPATCH_ATTEMPT_CONFLICT",
        message:
          `attempt (${input.pick}, v${input.actionVersion}) is bound to ` +
          `${attempt.workerRole}=${attempt.workerPackage}@${attempt.workerVersionConstraint} ` +
          `in project "${attempt.projectRef}" — refusing to execute a different binding under the same action version`,
      };
    }

    // A dispatched attempt is already SETTLED — gate failures below must not
    // try to re-settle it.
    const alreadySettled = attempt.status === "dispatched";
    const settleFailed = async (error: string) => {
      if (!alreadySettled) await settleFailedBestEffort(attempt, error);
    };

    // ---- 4. Host safety gate chain (workflow-agent-executor, verbatim) ----
    // Runs BEFORE the already-dispatched short-circuit so even the
    // enqueue-REPAIR of a previously dispatched run stays behind the tenancy
    // and runtime-lifecycle gates (reviving an archived agent's queued run is
    // a dispatch too).
    const template = await readAgentTemplateByPackageName(allowlisted.packageName);
    if (!template) {
      await settleFailed(`AGENT_UNRESOLVED: ${allowlisted.packageName}`);
      return {
        status: "failed",
        code: "AGENT_UNRESOLVED",
        message: `could not resolve worker agent package "${allowlisted.packageName}"`,
      };
    }

    // Tenancy fail-closed: the resolved template MUST belong to the project's
    // auth-derived org, or be a public/null-origin template. A foreign-org
    // template would let a project in org A execute org B's agent under A's
    // tenancy and cost attribution.
    if (template.orgId !== null && template.orgId !== input.orgId) {
      await settleFailed(`AGENT_CROSS_ORG: ${template.id}`);
      return {
        status: "failed",
        code: "AGENT_CROSS_ORG",
        message: `agent ${template.id} is not available in org ${input.orgId}`,
      };
    }

    // Runtime-lifecycle + provisioning gate (cinatra#659, cinatra#2605):
    // fail-CLOSED on a runtime archive, on a never-installed opt-in package, and
    // on an unmet DIRECT required dependency.
    if (!(await agentTemplateRuntimeRunnable(template.packageName, template.packageVersion))) {
      await settleFailed(`AGENT_NOT_INSTALLED: ${template.id}`);
      return {
        status: "failed",
        code: "AGENT_NOT_INSTALLED",
        message: `agent ${template.id} is disabled or uninstalled (no active install)`,
      };
    }

    // ---- 5. Idempotent short-circuit for an already-dispatched attempt ----
    if (begin.kind === "existing" && attempt.status === "dispatched") {
      if (!attempt.runId) {
        return {
          status: "failed",
          code: "DISPATCH_RUN_MISSING",
          message: `attempt ${attempt.id} is dispatched but carries no run id`,
        };
      }
      const existingRun = await readAgentRunById(attempt.runId);
      if (!existingRun) {
        return {
          status: "failed",
          code: "DISPATCH_RUN_MISSING",
          message: `attempt ${attempt.id} dispatched run ${attempt.runId}, which no longer exists — never re-dispatching under the same action version`,
        };
      }
      // Repair the enqueue if the prior tick crashed between createAgentRun
      // and enqueueAgentRun (gate-checked above, like any dispatch).
      if (existingRun.status === "queued") {
        await enqueueAgentRun(
          { runId: existingRun.id },
          { ...enqueueDepsForTemplate(template), softPreflight: true },
        );
      }
      return { status: "already_dispatched", runId: attempt.runId, attemptId: attempt.id };
    }
    // 'pending' or 'failed' → recovery: fall through to the dispatch chain
    // with the SAME ledgered idempotency key.

    // Pin the run to the latest published version snapshot (mirrors the
    // agent_run MCP handler and the workflow agent_task executor).
    const versions = await readAgentVersionsByTemplate(template.id);
    const latestVersionId = versions[0]?.id;

    const runId = `run_${randomUUID()}`;
    // cinatra#1940 P3 (Decision 2): the guarded creation perimeter needs an
    // authority — this tick has no session, so mint the system dispatcher
    // authority scoped to the project's org.
    const dispatchAuthority = mintProjectDispatchAuthority(input.orgId);
    // cinatra#2485 C: a PM/project delegation carries the ORIGINAL actor —
    // the human whose seat run is dispatching this work — never a manufactured
    // system membership. `parentRun` is the live PM tick run, verified above to
    // be in this org, non-terminal, and the lease holder; resolving its owner
    // LIVE means a delegation stops the moment that human loses the team /
    // project / org standing the worker agent's install scope requires. A
    // seat run with no human owner resolves to a membership-less InternalWorker
    // actor, which the four-level rule refuses — the correct fail-closed
    // outcome, not a bypass.
    const { buildActorContextFromRun } = await import(
      "@/lib/authz/build-actor-context-from-run"
    );
    const delegatingActor = await buildActorContextFromRun({
      id: parentRun.id,
      runBy: parentRun.runBy ?? null,
      orgId: parentRun.orgId,
    });
    let run;
    try {
      // Routed through the coordinator (cinatra#2928). A project tick is
      // HEADLESS — no person is present — so no moment applies at its start and
      // the row is created `queued` exactly as before. The enqueue stays here,
      // because the enqueue-repair rule below has to see the run's real status
      // to decide whether an idempotent hit still needs a job.
      const launched = await launchAgentRun({
        producer: "project_dispatch",
        frame: null,
        authority: dispatchAuthority,
        dispatch: {
          kind: "caller_dispatches",
          why: "the enqueue-repair rule below decides whether an idempotent hit still needs a job",
        },
        create: {
          kind: "full",
          input: {
          id: runId,
          templateId: template.id,
          versionId: latestVersionId,
          inputParams: input.runInput,
          runBy: input.runBy ?? undefined,
          scopeActor: delegatingActor,
          // Tenant is the project's auth-derived org, never a body id.
          orgId: input.orgId,
          // The cinatra project refinement is the INSTANCE's persisted binding
          // (one truth) — never a per-dispatch input.
          projectId: instance.projectId,
          // Idempotent dispatch provenance — the ledgered key, VERBATIM.
          idempotencyKey: attempt.idempotencyKey,
          // Child linkage + OBO ceiling composition (W5): the child's ceiling is
          // server-derived over its OWN anchored scope inside createAgentRun;
          // the parent chain is the seat run's PERSISTED chain (read server-side
          // in step 0c) as the compose operand only — never copied, never
          // accepted from input.
          parentRunId: parentRun.id,
          parentOboCeiling: parentRun.oboCeiling ?? null,
          },
        },
      });
      if (launched.carrier.kind !== "run") {
        throw new Error("the project dispatch launch answered with a carrier that is not a run");
      }
      run = launched.carrier.run;
    } catch (err) {
      if ((err as { code?: string } | null)?.code === OBO_CEILING_DISJOINT_CODE) {
        const message = err instanceof Error ? err.message : String(err);
        await settleFailedBestEffort(attempt, `OBO_CEILING_DISJOINT: ${message}`);
        return {
          status: "failed",
          code: "OBO_CEILING_DISJOINT",
          message: `child ceiling composition is provably disjoint — dispatch fails closed: ${message}`,
        };
      }
      throw err;
    }

    // Enqueue when THIS dispatch inserted the run, OR when an idempotent hit
    // (run.id !== runId) is still `queued` — the prior tick may have crashed
    // between createAgentRun and enqueueAgentRun, and this re-dispatch must
    // repair that gap. The worker's queued→running CAS guards any
    // double-enqueue. softPreflight: the tick has no live session actor — a
    // missing connector/LLM provider surfaces as a run failure at execution,
    // not a hard enqueue block (workflow-executor rule, verbatim).
    if (run.id === runId || run.status === "queued") {
      await enqueueAgentRun(
        { runId: run.id },
        { ...enqueueDepsForTemplate(template), softPreflight: true },
      );
    }

    // ---- 6. Settle the ledger --------------------------------------------
    const settled = await settleDispatchAttempt({
      id: attempt.id,
      expectedVersion: attempt.version,
      status: "dispatched",
      runId: run.id,
    });
    if (settled.kind === "conflict") {
      // The child run exists and is enqueued; the ledger row was concurrently
      // settled to a DIFFERENT result. Surface — never overwrite.
      return {
        status: "failed",
        code: "DISPATCH_ATTEMPT_CONFLICT",
        message:
          `run ${run.id} was dispatched but attempt ${attempt.id} was concurrently settled to ` +
          `${settled.attempt ? `${settled.attempt.status}/${settled.attempt.runId ?? "no run"}` : "a deleted row"}`,
      };
    }
    return {
      status: "dispatched",
      runId: run.id,
      attemptId: attempt.id,
      idempotencyKey: attempt.idempotencyKey,
    };
  } catch (err) {
    return {
      status: "failed",
      code: "PROJECT_DISPATCH_FAILED",
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

// ===========================================================================
// Work-item derivations of a project template (cinatra#5373): the
// deterministic materialization (template -> work-store drafts) and the
// ready-item predicate this primitive checks a pick with. PURE, no I/O. The
// SDK keeps only the TYPES these functions take and return; the project seam
// (`src/lib/project-seam-mcp.ts`) imports them from here.
// ===========================================================================

// ---------------------------------------------------------------------------
// Deterministic materialization (template -> work-store drafts)
// ---------------------------------------------------------------------------

/** Compose the immutable work-item natural key `<projectRef>/<taskId>`. The key
 *  is ANCHOR-INDEPENDENT — it never encodes a date — so re-materializing after
 *  an anchor-date change lands on the SAME item (find-or-create), which is the
 *  explicit repair rule (see `materializeProjectTemplate`). */
export function composeWorkItemNaturalKey(projectRef: string, taskId: string): string {
  return `${projectRef}${PROJECT_TEMPLATE_NATURAL_KEY_SEPARATOR}${taskId}`;
}

/** Add an integer number of days to a `YYYY-MM-DD` date, returning `YYYY-MM-DD`.
 *  UTC-based so there is no timezone/DST drift; deterministic. Throws on a
 *  malformed anchor date (a caller-supplied contract, validated up front). */
export function computeAbsoluteDate(anchorDate: string, offsetDays: number): string {
  if (!YMD.test(anchorDate)) throw new Error(`anchorDate must be YYYY-MM-DD, got "${anchorDate}"`);
  const base = Date.parse(`${anchorDate}T00:00:00Z`);
  if (Number.isNaN(base)) throw new Error(`anchorDate is not a real date: "${anchorDate}"`);
  return new Date(base + offsetDays * 86_400_000).toISOString().slice(0, 10);
}

/**
 * Deterministically materialize a template into work-item drafts. PURE and
 * total over a VALID template (validate first): identical `(template, options)`
 * always yields byte-identical output, so it is safe to re-run.
 *
 * REPAIR RULE (anchor-date change): the natural key is anchor-independent, so
 * changing `anchorDate` recomputes each item's start/dueDate while
 * re-materializing onto the SAME item. The consumer reconciles by
 * find-or-create per `naturalKey` and PATCHES only the template-derived fields
 * (title, body, startDate, dueDate, dependsOn); runtime-owned fields (status,
 * assignees, comments) are NOT clobbered. No item is orphaned or duplicated.
 *
 * Initial `status` is `"backlog"` for every item (a pure snapshot); promotion
 * through the status vocabulary is the runtime tick's job, never this function's.
 */
export function materializeProjectTemplate(
  template: ProjectTemplate,
  options: MaterializeOptions,
): MaterializedWorkItem[] {
  const { projectRef, anchorDate } = options;
  return template.tasks.map((task) => {
    const s = task.schedule?.startOffsetDays;
    const d = task.schedule?.dueOffsetDays;
    const draft: PmWorkItemDraft = {
      naturalKey: composeWorkItemNaturalKey(projectRef, task.id),
      title: task.title,
      body: task.body ?? null,
      status: "backlog",
      startDate: s === undefined || s === null ? null : computeAbsoluteDate(anchorDate, s),
      dueDate: d === undefined || d === null ? null : computeAbsoluteDate(anchorDate, d),
      dependsOn: (task.dependsOn ?? []).map((depId) => composeWorkItemNaturalKey(projectRef, depId)),
    };
    return {
      taskId: task.id,
      worker: task.worker ?? null,
      requiresApproval: task.approval != null,
      draft,
    };
  });
}

// ---------------------------------------------------------------------------
// Deterministic READY-ITEM predicate — the outside-the-LLM pick check
// ---------------------------------------------------------------------------

/** Statuses an item may be picked FROM (a worker may begin it). */
const PICKABLE_STATUSES: ReadonlySet<PmWorkItem["status"]> = new Set<PmWorkItem["status"]>([
  "backlog",
  "todo",
]);

/**
 * The deterministic ready-item predicate — the SINGLE source of truth for
 * "ready" on the host: the dispatch primitive checks an LLM-proposed pick with
 * it BEFORE `createAgentRun`, so the LLM can never act on a not-ready item.
 * PURE and total over a valid `asOf`.
 *
 * Ready := status ∈ {backlog, todo} AND unclaimed (no assignees) AND every
 * `dependsOn` blocker resolves to `done` AND the planned `startDate` is not
 * after `asOf`. START-gates readiness: the `dueDate` is a DEADLINE that drives
 * urgency/escalation, NOT pickability — future-due work is ready, and past-due
 * work stays ready (just more urgent). Dates are day-granularity `YYYY-MM-DD`,
 * compared as calendar days with no timezone (ISO `YYYY-MM-DD` sorts
 * chronologically); a `startDate` carrying a time suffix is truncated to its day.
 */
export function itemNotReadyReason(item: ReadyItemView, ctx: ReadyContext): NotReadyReason | null {
  if (!YMD.test(ctx.asOf)) throw new Error(`asOf must be YYYY-MM-DD, got "${ctx.asOf}"`);
  if (!PICKABLE_STATUSES.has(item.status)) return "not_pickable_status";
  if ((item.assigneeIds?.length ?? 0) > 0) return "claimed";
  for (const dep of item.dependsOn ?? []) {
    if (ctx.statusByKey.get(dep) !== "done") return "deps_unmet";
  }
  if (item.startDate != null && item.startDate.slice(0, 10) > ctx.asOf) return "not_yet_started";
  return null;
}

/** `itemNotReadyReason(item, ctx) === null`. */
export function isItemReady(item: ReadyItemView, ctx: ReadyContext): boolean {
  return itemNotReadyReason(item, ctx) === null;
}

/** Index a set of items by `naturalKey` -> `status` for the ready predicate. A
 *  later duplicate key overwrites an earlier one (the store's find-or-create by
 *  natural key guarantees one item per key in practice). */
export function indexItemStatusByKey(items: readonly ReadyItemView[]): Map<string, PmWorkItem["status"]> {
  const m = new Map<string, PmWorkItem["status"]>();
  for (const it of items) m.set(it.naturalKey, it.status);
  return m;
}

/**
 * The deterministic ready SET: every item that passes `isItemReady` against the
 * whole `items` set at `asOf`, INPUT ORDER preserved (stable, so a tick's
 * candidate list is reproducible). Builds the status index from `items` itself.
 */
export function readyItems<T extends ReadyItemView>(items: readonly T[], asOf: string): T[] {
  const ctx: ReadyContext = { asOf, statusByKey: indexItemStatusByKey(items) };
  return items.filter((it) => isItemReady(it, ctx));
}

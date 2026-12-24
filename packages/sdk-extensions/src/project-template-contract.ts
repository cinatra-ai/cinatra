// Typed PROJECT-TEMPLATE contract — the task graph a project agent ships as
// `cinatra/project-template.json` and the host materializes into a work store.
// NO I/O. Lives in the SDK so the author-facing kind gate, the host and a
// project-manager agent share ONE shape without importing each other by name.
//
// RELATION TO `PmWorkStore` (pm-work-store-contract.ts): this contract is the
// SOURCE the store is materialized FROM; a materialized item carries a
// `PmWorkItemDraft` (this file's only structural coupling to the store).
//
// This file holds TYPES and constants only, no logic (cinatra#5373). The host
// owns every derivation: the structural validation, the worker-ref "one truth
// source" rule and the worker allowlist live in the host install gate
// (`@cinatra-ai/agents/project-template-install-gate`); deterministic date
// materialization and the ready-item predicate live in the host dispatch
// primitive (`src/lib/project-dispatch.ts`). Dispatch context (parent-run id,
// composed OBO ceiling chain) is attached by the dispatch primitive at tick
// time, never authored into a template.

import type { VersionConstraint } from "./dependencies";
import type { PmWorkItem, PmWorkItemDraft } from "./pm-work-store-contract";

/** Format tag stamped on a template's `formatVersion`. A conforming template
 *  MUST carry this exact value; the gate/host rejects anything else. */
export const PROJECT_TEMPLATE_FORMAT_VERSION = "cinatra.ai/project-template@1";

/** The natural-key path separator. A `taskId` MUST NOT contain it, so the
 *  composed `<projectRef>/<taskId>` key round-trips unambiguously. */
export const PROJECT_TEMPLATE_NATURAL_KEY_SEPARATOR = "/";

/**
 * Allowed shape for a stable id (`taskId`, worker `role`, approval/acceptance
 * ids): a compact token — letters, digits, `-`, `_`, `.` — with no path
 * separator (so it is safe inside the natural key) and no whitespace. Anchored.
 */
export const PROJECT_TEMPLATE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

// ---------------------------------------------------------------------------
// Template shape
// ---------------------------------------------------------------------------

/**
 * A versioned worker-agent reference — the agent a task dispatches. Carries a
 * stable logical `role` (dispatch policy + the dispatch ledger reference the
 * ROLE, never a parsed package string) plus the package identity that MUST
 * exact-match a manifest `cinatra.dependencies` edge (the "one truth source"
 * rule, checked by the host install gate). The version travels
 * as the SAME `VersionConstraint` union the dependency edge uses, so equality is
 * structural, not string-shaped.
 */
export type WorkerAgentRef = {
  /** Stable logical id for what this worker does (e.g. "draft-writer"). Unique
   *  per DISTINCT package binding within a template (two refs sharing a role
   *  MUST share packageName + versionConstraint — enforced by validation). */
  role: string;
  /** The depended-on agent's package (e.g. "@acme/draft-writer-agent"). */
  packageName: string;
  /** Version constraint — MUST equal the manifest dependency edge's constraint. */
  versionConstraint: VersionConstraint;
};

/** A human approval gate on a task — escalated to a human-assigned work item;
 *  the task cannot complete until a human resolves it. */
export type ApprovalGate = {
  /** Stable id for this gate (referenced by escalation records). */
  id: string;
  /** Optional human role/assignee hint (provider-agnostic; resolved at runtime). */
  assigneeRole?: string | null;
};

/** A machine- or human-checkable acceptance criterion carried on a task. The
 *  contract only CARRIES these; execution is a runtime (dispatch-slice) concern. */
export type AcceptanceCheck = {
  /** Stable id, unique within the task. */
  id: string;
  /** Human-facing description of what "accepted" means. */
  description: string;
};

/** Relative schedule for a task, expressed as integer DAY offsets from the
 *  template's named anchor. Absolute dates are computed at materialization from
 *  a concrete anchor date; changing that date recomputes dates WITHOUT changing
 *  task identity (the natural key is anchor-independent). */
export type TaskSchedule = {
  /** Planned start = anchorDate + startOffsetDays. Omitted/null = no start date. */
  startOffsetDays?: number | null;
  /** Due = anchorDate + dueOffsetDays. Omitted/null = no due date. When both are
   *  present, `dueOffsetDays` MUST be >= `startOffsetDays`. */
  dueOffsetDays?: number | null;
};

/** One task in the template's graph. */
export type ProjectTemplateTask = {
  /** Stable id, unique within the template, no path separator (natural-key safe). */
  id: string;
  /** Human-facing title (materialized verbatim into the work item). */
  title: string;
  /** Human-facing description/body, or null. */
  body?: string | null;
  /** Task ids this task is BLOCKED BY (its dependency edges). Every entry MUST
   *  reference another task in the same template; the graph MUST be acyclic. */
  dependsOn?: string[];
  /** Relative schedule vs the template anchor. */
  schedule?: TaskSchedule;
  /** The worker agent that performs this task, or null for a human/manual task. */
  worker?: WorkerAgentRef | null;
  /** Human approval gate on this task, if any. */
  approval?: ApprovalGate | null;
  /** Acceptance criteria for this task. */
  acceptance?: AcceptanceCheck[];
};

/** The named anchor a template's relative dates are measured from (e.g. a
 *  launch/target date). A concrete date for it is supplied at materialization. */
export type ProjectTemplateAnchor = {
  /** Stable id (e.g. "launch"). */
  id: string;
  /** Optional human label. */
  label?: string | null;
};

/** A typed `cinatra/project-template.json` — the authoritative task graph. */
export type ProjectTemplate = {
  /** MUST equal `PROJECT_TEMPLATE_FORMAT_VERSION`. */
  formatVersion: string;
  /** Stable template id (provenance; distinct from the runtime project ref). */
  id: string;
  /** Human-facing template name. */
  name: string;
  /** The named date anchor all relative schedules resolve against. */
  anchor: ProjectTemplateAnchor;
  /** The tasks. Non-empty. */
  tasks: ProjectTemplateTask[];
};

// ---------------------------------------------------------------------------
// Validation result types. The validator itself is host logic:
// `@cinatra-ai/agents/project-template-install-gate`.
// ---------------------------------------------------------------------------

/** A single structured validation violation. `path` is a dotted/bracketed
 *  pointer into the template (e.g. `tasks[2].dependsOn[0]`). */
export type ProjectTemplateViolation = {
  code: string;
  path: string;
  message: string;
};

export type ProjectTemplateValidation =
  | { valid: true; template: ProjectTemplate }
  | { valid: false; violations: ProjectTemplateViolation[] };

// ---------------------------------------------------------------------------
// Materialization types (template -> PmWorkStore drafts). The materializing
// function is host logic: `src/lib/project-dispatch.ts`.
// ---------------------------------------------------------------------------

/** A materialized item = the `PmWorkStore` draft PLUS template provenance the
 *  dispatch slice needs (taskId, worker) WITHOUT re-parsing the natural key. */
export type MaterializedWorkItem = {
  /** Source task id. */
  taskId: string;
  /** The worker binding to dispatch for this item, or null (human/manual/approval). */
  worker: WorkerAgentRef | null;
  /** Whether this item carries a human approval gate. */
  requiresApproval: boolean;
  /** The draft to hand to `PmWorkStore.createWorkItem` (find-or-create by key). */
  draft: PmWorkItemDraft;
};

export type MaterializeOptions = {
  /** The runtime PM project reference used as the natural-key prefix. */
  projectRef: string;
  /** The concrete `YYYY-MM-DD` date for the template's anchor. */
  anchorDate: string;
};

// ---------------------------------------------------------------------------
// Ready-item types. The ready predicate itself is host logic:
// `src/lib/project-dispatch.ts`.
// ---------------------------------------------------------------------------

/**
 * The fields the ready predicate reads off a materialized/live work item.
 * STRUCTURAL (a subset of W1 `PmWorkItem`) so a caller can pass a live
 * `PmWorkItem` read from the `PmWorkStore` directly. `assigneeIds`/`dependsOn`
 * absent are treated as empty; `startDate` absent means no start gate.
 */
export type ReadyItemView = Pick<PmWorkItem, "naturalKey" | "status"> &
  Partial<Pick<PmWorkItem, "assigneeIds" | "dependsOn" | "startDate">>;

/**
 * Why an item is NOT ready to be picked, checked in a FIXED priority (the first
 * failing gate wins, so the reason is deterministic). `itemNotReadyReason`
 * returns `null` when the item IS ready.
 *   - "not_pickable_status" — status is not `backlog`/`todo` (already running,
 *                             blocked, or terminal).
 *   - "claimed"             — a worker already holds it (`assigneeIds` non-empty).
 *   - "deps_unmet"          — a `dependsOn` blocker is not `done` (a `cancelled`
 *                             blocker, or one absent from the index, does NOT
 *                             satisfy the edge — never silently satisfied).
 *   - "not_yet_started"     — the planned `startDate` is after `asOf`.
 */
export type NotReadyReason =
  | "not_pickable_status"
  | "claimed"
  | "deps_unmet"
  | "not_yet_started";

/** Inputs the ready predicate resolves an item against. */
export type ReadyContext = {
  /** The tick day, `YYYY-MM-DD`. A `startDate` strictly after this is
   *  `not_yet_started`. Validated up front (throws on a malformed value). */
  asOf: string;
  /** Status of every cinatra-managed item in the project scope, keyed by
   *  `naturalKey`, so a dependency's completion resolves deterministically. A
   *  blocker ABSENT from this index is treated as UNMET. */
  statusByKey: ReadonlyMap<string, PmWorkItem["status"]>;
};

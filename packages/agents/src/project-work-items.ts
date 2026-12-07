// Host-side work-item derivations of a project template: the deterministic
// materialization (template -> work-store drafts) and the ready-item predicate
// the host project seam runs. The SDK keeps only the TYPES these functions
// take and return (`@cinatra-ai/sdk-extensions/project-template-contract`);
// the rules themselves are host logic and live here, beside the template
// install gate and the project instance store (cinatra#5373).
//
// PURE, no I/O. The host is the only caller: `src/lib/project-seam-mcp.ts`
// (instantiate + tick context) and `src/lib/project-dispatch.ts` (the
// not-ready refusal before a worker run is created).

import {
  PROJECT_TEMPLATE_NATURAL_KEY_SEPARATOR,
  type MaterializeOptions,
  type MaterializedWorkItem,
  type NotReadyReason,
  type ProjectTemplate,
  type ReadyContext,
  type ReadyItemView,
} from "@cinatra-ai/sdk-extensions/project-template-contract";
import type { PmWorkItem, PmWorkItemDraft } from "@cinatra-ai/sdk-extensions";

const YMD = /^\d{4}-\d{2}-\d{2}$/;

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

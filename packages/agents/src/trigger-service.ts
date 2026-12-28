import "server-only";

// ---------------------------------------------------------------------------
// Actor-aware trigger CRUD service.
//
// Single source of truth for trigger configuration's auth + business logic.
// Server-action wrappers in run-actions.ts resolve the Better Auth session
// into a TriggerActorContext, then delegate here. MCP handlers in
// mcp/handlers.ts construct the same envelope from `request.actor` and
// delegate. Both surfaces hit identical enforcement code — no drift.
//
// Design rule: this module NEVER touches the Better Auth session.
// Programmatic MCP clients have no browser session, only the actor envelope
// on the request. The server-action wrapper is the ONLY place that
// translates the session into an actor.
// ---------------------------------------------------------------------------

import {
  createOrUpdateRunTrigger,
  readRunTriggerByRunId,
  deleteRunTriggerByRunId,
  stopRunTriggerInDb,
  type CreateOrUpdateTriggerInput,
  type TriggerType,
  type TriggerRecord,
} from "./trigger-store";
import { agentStartRefusalSentence } from "./auth-policy";
import { scheduleTrigger, cancelTriggerSchedule } from "./trigger-schedule";
import { newScheduleId } from "./trigger-job-id";
// Run-start recommendation hold (cinatra#2067 C3 / #2148 finding 3) — the
// immediate-trigger transition is a run-START dispatch and must consult the same
// hold every other interactive run-start does.
import { maybeHoldRunForRecommendation } from "./recommendation-hold";
import {
  advanceAgentRun,
  clearRunLifecycleMoment,
} from "./lifecycle-coordinator";
import {
  transitionRunStatus,
  RunTransitionError,
  readAgentRunById,
  readAgentTemplateById,
} from "./store";
// cinatra#1939 wave 2 (§2a): the acting owner/org-admin member session grounds
// the trigger's run-status flips. A member mint fail-closes for a non-member
// principal (e.g. a cross-org platform admin) — the design's deliberate
// member-session choice for trigger ops (not a §2d′ non-member site).
import { verifySessionAuthority } from "@/lib/org-write/authority";
import { clearTriggerReleased, openTriggerGateFlag } from "./trigger-gate";
// SAVE CHANGES translates §VI's selections into the scheduler's fields with the
// SAME `buildCron` the scheduling step and the proposal producer submit with, so
// a schedule saved from the card and one armed from the form cannot differ.
import {
  buildCron,
  dateExists,
  IMPOSSIBLE_DATE,
  DEFAULT_RECURRING_CONFIG,
  parseCronToRecurring,
  recurringRefusal,
  nthWeekRefusal,
  oneOffDateRefusal,
  scheduleRefusal,
  timezoneRefusal,
  SAVE_SCHEDULE_REFUSALS,
  mayChangeRunSchedule,
  type RecurringConfig,
} from "./trigger-recurrence";
// cinatra#2981 — the ONE serialization this service, **Cancel schedule** and the
// release job's fire decision all take. See trigger-claim.ts for what a claim
// guarantees and where the BullMQ/Redis boundary limits it.
import {
  withTriggerClaim,
  TriggerClaimUnavailableError,
} from "./trigger-claim";

/** Stable code carried by AgentTemplateScopeError (cinatra#2485 C) — branch on
 *  the CODE, not `instanceof`, so a refusal is recognized across the dynamic
 *  import boundary the dispatch guard is reached through. */
const AGENT_TEMPLATE_SCOPE_DENIED_CODE = "AGENT_TEMPLATE_SCOPE_DENIED";
const isScopeDenial = (err: unknown): err is { reason: string } =>
  (err as { code?: string } | null)?.code === AGENT_TEMPLATE_SCOPE_DENIED_CODE;

// Schedule↔PM-task sync (cinatra#317). packages/agents calls OUT to the
// host-owned PM provider bridge via the Next.js "@/lib/*" alias (Option 2 / the
// host-owned PM provider bridge); it NEVER imports the SDK PM registry or any
// Plane code. Both functions are fail-open — the trigger lifecycle is
// authoritative for the LOCAL schedule and never throws on a PM outage.
// trigger-service.ts is server-only and compiles inside the host bundle, so
// "@/lib/*" resolves at runtime (the same indirection
// external-mcp-caller.ts uses for host-resolved outbound integration).
import {
  syncRunTriggerPmTask,
  deleteRunTriggerPmTask,
} from "@/lib/pm-integration-providers";
// cinatra#2523: the immediate trigger must put a JOB on the queue, not only
// write a status. `enqueueAgentRun` is the single sanctioned dispatch
// chokepoint (scripts/audit/agent-builder-enqueue-gate.mjs) and re-asserts the
// install-scope guard — the same call the trigger release job makes, with the
// same compensation shape.
import { enqueueAgentRun } from "@/lib/agent-run-enqueue";
import { asActionablePreflightError } from "./actionable-preflight-error";
import { TERMINAL_RUN_STATUSES as ENDED } from "./run-status";
import { oneOffTimeStartsRun, runSetupIsOpen } from "./run-waits-for-schedule";

/** A run in one of these has no legal edge back into dispatch (cinatra#2482). */
const TERMINAL_RUN_STATUSES: ReadonlySet<string> = ENDED;

/**
 * The run statuses a scheduled or recurring schedule INSTALLED BY THIS CALL is
 * legitimately live on once the arm has settled (cinatra#3054).
 *
 * `armed` is the schedule's own state: the run is waiting for exactly this
 * schedule to release it, whether this call's compare-and-set moved it there or
 * it was already there (a **Save changes** on a live schedule re-writes the row
 * of a run that is armed already).
 *
 * `waiting_trigger` is an IN-FLIGHT run paused at a trigger step inside its own
 * flow, which the release job resumes THROUGH THIS ROW — the same fact the
 * immediate gate above refuses on. Tearing its schedule down would strand a
 * live run, so it is named here rather than left to fall through the default.
 *
 * NARROWED AT CONVERGENCE, and worth saying plainly: the refusal below only
 * fires for an arm that was DECIDED on `pending_input`/`pending_trigger`, and
 * neither of those has a legal edge to `waiting_trigger` (see LEGAL_TRANSITIONS
 * in run-status.ts). So this member is defence rather than a live branch — it
 * cannot be reached by an ordinary arm, and if the transition table ever grows
 * that edge, the safe answer is already written down here.
 *
 * Every other status — the raced `stopped` this set exists for, and every
 * terminal or in-flight one beside it — cannot be released by this schedule, so
 * a schedule left standing on it is residue: a scheduler that fires into a
 * refusal for ever. The arm refuses instead, and takes its scheduler with it.
 */
const SCHEDULE_LIVE_RUN_STATUSES: ReadonlySet<string> = new Set([
  "armed",
  "waiting_trigger",
]);

/**
 * The run statuses an arm is DECIDED ON — the two rungs the compare-and-set
 * ladder targets (cinatra#3054, narrowed at convergence).
 *
 * A run standing on one of these when the call was decided is a run this arm
 * expects to move to `armed`; if it did not, it moved out from under the arm and
 * the schedule installed for it is residue. A run standing on ANYTHING ELSE was
 * never going to be flipped by this call at all — a recurring **Save changes**
 * on a run that is `queued`, `running` or long finished is the ordinary case,
 * its row is a future-fire schedule that is meaningful independently of this
 * run's own outcome (cinatra#2482 item 4) — so its ordinary progress
 * (`queued → running`, `running → completed`) is NOT a race and must never take
 * a schedule down. The settlement below therefore only refuses when the arm was
 * decided on one of these two and did not land.
 */
const ARMING_SNAPSHOT_RUN_STATUSES: ReadonlySet<string> = new Set([
  "pending_input",
  "pending_trigger",
]);

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * Actor envelope accepted by the service layer. Mirrors the MCP request
 * actor shape; server-action callers construct an equivalent envelope from
 * the Better Auth session.
 *
 * - `userId` MUST be present for any non-public operation. The service
 *   refuses requests with empty userId (defense in depth: even if a
 *   handler somehow forwards an empty actor, the service still rejects).
 * - `role === "admin"` enables ownership bypass for read/cancel paths
 *   (operations support). For setRunTrigger this is a no-op — admins
 *   there is no override: plan (A) §7.2 as amended 2026-08-25 withdrew Run now
 *   from every surface (cinatra#2972).
 * - `source` is for audit logging only and is not interpreted by this
 *   layer ("ui" | "mcp" | "worker" | "scheduler" | etc).
 */
export type TriggerActorContext = {
  userId: string;
  role?: string | null;
  source?: string;
  /** The verified envelope of a tool call: its limits narrow the access question. */
  caller?: unknown;
};

export type SetTriggerForActorArgs = {
  runId: string;
  triggerType: TriggerType;
  scheduledAt?: string;
  cronExpression?: string;
  timezone?: string;
  enabled?: boolean;
};

export type SetTriggerForActorResult =
  | { ok: true; runId: string; jobSchedulerId: string | null }
  | { ok: false; error: string };

/**
 * What a caller of `setRunTriggerForActor` adds to its own questions (cinatra#2788). The
 * order of the change itself is the same for every caller: see THE ORDER OF EVERY CHANGE.
 */
export type SetTriggerReplaceStrictness = {
  /**
   * Re-run the caller's own guard against the row THIS function reads
   * under the claim, before the change — the same row the change acts on. Returning a string refuses with it; `null` proceeds.
   *
   * This is the "pass the verified snapshot through and refuse on mismatch"
   * half: a caller that checked released/fired state against an EARLIER read
   * has an open window between its check and this write, and re-asking here
   * closes it against the read that actually matters.
   *
   * IT MAY ANSWER ASYNCHRONOUSLY (cinatra#3044). Some guards are about the row
   * this function reads and some are about the RUN it belongs to — a run that
   * has been stopped since the caller looked. The second kind needs a read of
   * its own, and it has to happen HERE, inside the claim, or it is another
   * snapshot with a window after it. A synchronous guard is unchanged and still
   * satisfies this type.
   */
  reverify?: (
    existing: TriggerRecord | null,
  ) => string | null | Promise<string | null>;
};

export type GetTriggerForActorResult =
  | { ok: true; trigger: TriggerRecord | null }
  | { ok: false; error: string };

export type DeleteTriggerForActorResult =
  | { ok: true }
  | { ok: false; error: string };

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * `cron-parser` module shapes the recurring-trigger validator accepts.
 */
type ParsedCronExpression = Pick<import("cron-parser").CronExpression, "fields" | "next">;
type CronParser = {
  parse: (expression: string, options?: { tz?: string }) => ParsedCronExpression;
};
type CronParserModule = {
  CronExpressionParser?: Partial<CronParser>;
  default?: Partial<CronParser> & { CronExpressionParser?: Partial<CronParser> };
};

async function resolveCronParser(): Promise<CronParser | null> {
  const mod = (await import("cron-parser")) as unknown as CronParserModule;
  const candidates = [mod.CronExpressionParser, mod.default?.CronExpressionParser, mod.default];
  for (const candidate of candidates) {
    if (candidate && typeof candidate.parse === "function") {
      return candidate as CronParser;
    }
  }
  return null;
}

/** The parsed days and months in the form's order, so the spelling of a text does not count. */
function listedCron(fields: ParsedCronExpression["fields"]): string {
  const days = fields.dayOfWeek.nthDay
    ? `${fields.dayOfWeek.values[0]}#${fields.dayOfWeek.nthDay}`
    : fields.dayOfWeek.isWildcard && fields.dayOfWeek.values.length >= 7
      ? "*"
      : [...new Set(fields.dayOfWeek.values.map((day) => (day === 7 ? 0 : day)))].join(",");
  // A single value stays one, a step from the first value on is a step, the rest is a list.
  const listed = (values: readonly (number | string)[], last: number): string => {
    const step = values.length > 1 ? Number(values[1]) - 1 : 0;
    const stepped = step > 0 && values.length === Math.ceil(last / step) && values.every((v, i) => v === 1 + i * step);
    if (!stepped || (last === 12 && step === 3)) return values.join(",");
    return step === 1 ? "*" : `*/${step}`;
  };
  return [
    fields.minute.values.join(","),
    fields.hour.values.join(","),
    listed(fields.dayOfMonth.values, 31),
    listed(fields.month.values, 12),
    days,
  ].join(" ");
}

/** The form's own spelling of a cron text, or null when the form cannot show it. */
function formCron(
  cron: string,
  parser: CronParser,
  fields?: ParsedCronExpression["fields"],
): string | null {
  // H can land on a different value each time it is parsed.
  if (/\bH\b/.test(cron)) return null;
  try {
    const original = fields ?? parser.parse(cron).fields;
    return rebuiltCron(cron, original, parser) ?? rebuiltCron(listedCron(original), original, parser);
  } catch {
    return null;
  }
}

function rebuiltCron(
  text: string,
  original: ParsedCronExpression["fields"],
  parser: CronParser,
): string | null {
  const rows = parseCronToRecurring(text);
  if (!rows) return null;
  const selection = { ...DEFAULT_RECURRING_CONFIG, ...rows };
  if (recurringRefusal(selection, "UTC")) return null;
  const rebuilt = buildCron(selection);
  try {
    const candidate = parser.parse(rebuilt).fields;
    if (original.dayOfWeek.nthDay !== candidate.dayOfWeek.nthDay) return null;
    if (original.dayOfMonth.hasLastChar !== candidate.dayOfMonth.hasLastChar) return null;
    // Two restricted days match independently.
    if (!original.dayOfMonth.isWildcard && !original.dayOfWeek.isWildcard) return null;
    for (const key of ["second", "minute", "hour", "dayOfMonth", "month", "dayOfWeek"] as const) {
      // Ranges ending in Sunday include both 0 and 7.
      const values = (field: typeof original) =>
        field[key].values.filter((value) => key !== "dayOfWeek" || value !== 7);
      const a = values(original);
      const b = values(candidate);
      if (a.length !== b.length || a.some((value, i) => value !== b[i])) return null;
    }
    return rebuilt;
  } catch {
    return null;
  }
}

/** MCP supplies a UTC instant. The UI supplies a wall time in the selected timezone. */
function scheduledAtToUtcMs(value: string, timezone: string): number {
  if (value.endsWith("Z")) return Date.parse(value);
  // Normalise to full seconds precision.
  const padded = value.length === 16 ? value + ":00" : value;
  // Treat the string as UTC to get a reference epoch.
  const asUtcMs = new Date(padded + "Z").getTime();
  if (Number.isNaN(asUtcMs)) return NaN;
  // Re-format that reference epoch in the target timezone to find its
  // wall-clock representation there.
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(new Date(asUtcMs));
  const get = (type: string) => parts.find((p) => p.type === type)!.value;
  const tzYear = get("year");
  const tzMonth = get("month");
  const tzDay = get("day");
  const rawHour = get("hour");
  // hour12: false can return "24" for midnight — normalise to "00".
  const tzHour = rawHour === "24" ? "00" : rawHour;
  const tzMinute = get("minute");
  const tzSecond = get("second");
  // Treat the reformatted parts as UTC to get the timezone's interpretation
  // of the reference epoch.
  const inTzMs = new Date(
    `${tzYear}-${tzMonth}-${tzDay}T${tzHour}:${tzMinute}:${tzSecond}Z`,
  ).getTime();
  // The offset is the difference; adding it back converts the naive input
  // (interpreted as that timezone) to a true UTC epoch.
  const offsetMs = asUtcMs - inTzMs;
  return asUtcMs + offsetMs;
}

function isOwnerOrAdmin(
  actor: TriggerActorContext,
  runOwnerId: string | null,
): boolean {
  // ONE PREDICATE FOR THE WRITE AND FOR EVERY SURFACE ABOVE IT (cinatra#2934,
  // the fourth graded capture). The rule is unchanged — the run's owner, or an
  // administrator, and an unowned run needs an administrator because a trigger
  // has permanent effects — but it now lives where the card and the resolver
  // can ask it too, so a surface can no longer offer what this guard refuses.
  return mayChangeRunSchedule({
    actorUserId: actor.userId,
    isAdmin: actor.role === "admin",
    runOwnerId,
  });
}

/**
 * Fail-closed configuration-needs check for the IMMEDIATE trigger surface
 * (cinatra #1057 ruling (b)). An immediate trigger transitions the run straight
 * to `queued` for the dispatcher, bypassing the fire-time gate that
 * trigger-release-job applies to scheduled/recurring fires — so the immediate
 * surface needs its OWN check. Resolves the run's agent package from its
 * template and asks the shared run-readiness predicate whether every REQUIRED
 * connector is configured **for the RUN OWNER** (`run.runBy`), returning a human
 * error naming each still-unconfigured connector (by displayName) when the
 * dispatch must be refused, or `null` when the agent may run (out of scope /
 * untracked / fully configured).
 *
 * Keys on `run.runBy`, NOT the acting principal — an admin may trigger another
 * user's run (`isOwnerOrAdmin`), and readiness must reflect the OWNER's
 * connector state (exactly as trigger-release-job's fire gate does), never the
 * admin's. For the ordinary owner-triggers-own-run path the two coincide.
 *
 * Posture mirrors trigger-release-job's fire gate: a DETERMINATE unconfigured
 * result blocks, while a connection that could not be read and a thrown INFRA
 * error are non-determinate and left to the
 * downstream backstops rather than stranding the trigger call (fail-open).
 */
async function immediateTriggerConfigBlock(
  templateId: string,
  runOwnerUserId: string | null,
): Promise<string | null> {
  try {
    const template = await readAgentTemplateById(templateId);
    if (!template?.packageName) return null;
    const { assertAgentRunReadyByPackage } = await import(
      "@/lib/agent-run-readiness"
    );
    const block = await assertAgentRunReadyByPackage(
      template.packageName,
      template.packageName,
      { userId: runOwnerUserId ?? null },
    );
    return block ? block.error : null;
  } catch (err) {
    console.warn(
      "[setRunTriggerForActor] immediate config-needs gate errored — allowing (fail-open):",
      err instanceof Error ? err.message : err,
    );
    return null;
  }
}

/**
 * The run statuses an immediate trigger may legally dispatch FROM, in the order
 * they are attempted (cinatra#2523). Every one of these is an existing legal
 * `→queued` edge:
 *
 *   - `pending_trigger` — the wizard's setup-success hand-off (execution.ts):
 *     setup is done and the user is answering "When should this run?". This is
 *     the documented main path this issue was filed about.
 *   - `pending_input`  — a run created but never dispatched (the zero-input
 *     create path, a run returned from `armed` when its trigger was removed).
 *   - `armed`          — a run holding a scheduled/recurring trigger that the
 *     user has just re-configured to "run now".
 */
const IMMEDIATE_DISPATCH_FROM_STATUSES = [
  "pending_trigger",
  "pending_input",
  "armed",
] as const;

/**
 * Human-readable refusal for a run an immediate trigger cannot dispatch.
 * Every arm names the state AND the action that clears it — the honesty half of
 * cinatra#2523: a refusal the user cannot act on is barely better than the
 * silent success it replaces.
 */
function immediateRefusalCopy(status: string): string {
  if (TERMINAL_RUN_STATUSES.has(status)) {
    return "This run has already finished — it can't be run again. Start a new run instead.";
  }
  if (status === "pending_approval") {
    return "This run is still waiting for an answer in its setup form. Finish setup — it will run as soon as you do.";
  }
  if (status === "waiting_trigger") {
    return "This run is already in progress and paused at a trigger step inside its flow. It resumes on its own — it can't be restarted from here.";
  }
  return `This run can't be started right now (it is ${status}). Reload the run and try again.`;
}

/** "at setup end": the setup form is still open, and the row starts the run when it is done. */
type StartNowAnswer = "started" | "runs already" | "at setup end" | { error: string };

/**
 * Perform an immediate trigger's ACTUAL dispatch (cinatra#2523).
 *
 * Runs under the trigger claim, BEFORE the row says "start now" (cinatra#6981): move
 * the run onto `queued` through a legal edge, open the gate's fast flag, and put a job
 * on the queue. No schedule is touched here, so whatever refuses or fails, the schedule
 * there was still stands.
 *
 * Two things here are load-bearing and neither was true before:
 *
 *  1. NO SWALLOW. A refused transition used to be caught, logged and followed by
 *     `{ok:true}` — which is how the documented main path came to report success
 *     having dispatched nothing. Now every refusal that is still logically
 *     possible is returned as `{ok:false}` with copy the user can act on. The one
 *     honest exception is a run ALREADY on its way: `running` (executing right
 *     now) or `queued` (a job is enqueued below) both satisfy "run it now".
 *
 *  2. THE ENQUEUE. `transitionRunStatus` writes a row; it does not put anything
 *     on a queue. Before this, the immediate branch transitioned and stopped, and
 *     the run only ever ran when some OTHER job happened to be parked on the
 *     trigger gate — for a run that never parked (every ungated agent, every
 *     `pending_input` run) nothing ever picked it up.
 */
async function dispatchImmediateNow(
  runId: string,
  actor: TriggerActorContext,
  authority: Awaited<ReturnType<typeof verifySessionAuthority>>,
): Promise<StartNowAnswer> {
  let transitionedFrom: (typeof IMMEDIATE_DISPATCH_FROM_STATUSES)[number] | null = null;
  for (const from of IMMEDIATE_DISPATCH_FROM_STATUSES) {
    try {
      // cinatra#2485 C — thread the DISPATCHING human into the `→queued` guard.
      // `isOwnerOrAdmin` admits `role === "admin"`, i.e. an actor who is NOT the
      // run's owner; without this the guard would evaluate only `run_by` and let
      // an admin outside the agent's team/project fire an in-scope owner's run.
      // Same rule as the trigger release job and the two HITL gates: both the ACTOR
      // and the run OWNER must be inside scope.
      await transitionRunStatus(runId, from, "queued", undefined, authority, {
        actingUserId: actor.userId,
      });
      transitionedFrom = from;
      break;
    } catch (err) {
      // cinatra#2485 C — a SCOPE DENIAL from the `→queued` guard is a decision,
      // not a fault: map it to this function's documented opaque result instead
      // of letting the raw AgentTemplateScopeError (which names the template id,
      // reason and level) escape to the caller.
      if (isScopeDenial(err)) return { error: "forbidden" };
      // Not this `from` — try the next legal one.
      if (err instanceof RunTransitionError && err.code === "stale_from_status") {
        continue;
      }
      throw err;
    }
  }

  if (transitionedFrom === null) {
    // No legal edge from wherever the run actually is. Say what is true.
    const current = await readAgentRunById(runId);
    if (!current) return { error: "run not found" };
    // Already executing — the user's "run it now" is satisfied.
    if (current.status === "running") return "runs already";
    if (current.status !== "queued") {
      const refused = await refusalByRun("immediate", null, current);
      if (!refused && current.status === "pending_approval") return "at setup end";
      return { error: refused ?? immediateRefusalCopy(current.status) };
    }
    // `queued` already — fall through and make sure it actually has a job.
  }

  // Enqueue the execution job now that the run is queued.
  // Idempotent on jobId, and identical in shape to the release job's enqueue. The gate's
  // flag opens first: the worker can ask for it before the row below is written.
  try {
    await openTriggerGateFlag(runId);
    await enqueueAgentRun({ runId }, { jobId: `agent-builder-${runId}` });
  } catch (err) {
    // The run is already `queued` at this point; leaving it there with no job is
    // the exact stranding this function exists to stop. EVERY enqueue failure is
    // compensated, not just the authorization one (codex round-3 finding) — a
    // connector/LLM preflight refusal or a Redis blip would otherwise leave a
    // permanently queued run behind an `ok:false`.
    //
    // A SCOPE DENIAL is terminal for the run (the cinatra#2485 C contract: a
    // denied run fails, it is never parked), so it lands `failed` with the
    // authority this frame holds — the chokepoint deliberately may not mint one
    // (org-write-boundary-gate R2/R5). Every other failure is transient, so the
    // run goes back to where it came from and stays retryable.
    const denial = isScopeDenial(err);
    // `transitionedFrom === null` means the run was ALREADY `queued` when this
    // call arrived (we only ensured it had a job), so there is nothing of ours to
    // revert — the writer that queued it owns its state.
    const compensateTo = denial ? ("failed" as const) : transitionedFrom;
    // `queued → armed` is no legal edge, so a run that waited for its schedule goes back
    // over `pending_input` (cinatra#6981): its schedule still stands.
    const backTo = compensateTo === "armed" ? ("pending_input" as const) : compensateTo;
    await (backTo === null
      ? Promise.resolve()
      : transitionRunStatus(
          runId,
          "queued",
          backTo,
          denial
            ? { error: `run refused: the agent's scope no longer authorizes this run (${err.reason})` }
            : undefined,
          authority,
        ).then(async () => {
          if (compensateTo === "armed") await transitionRunStatus(runId, "pending_input", "armed", undefined, authority);
        })
    ).catch((compErr) => {
      if (!(compErr instanceof RunTransitionError && compErr.code === "stale_from_status")) {
        console.error(
          "[setRunTriggerForActor] immediate dispatch failed but the run could not be compensated — it stays queued with no job:",
          runId,
          compErr instanceof Error ? compErr.message : String(compErr),
        );
      }
    });
    await clearTriggerReleased(runId);
    if (denial) return { error: "forbidden — this agent's scope does not include you" };
    // Surface an actionable connector / LLM-provider preflight refusal
    // (cinatra#1056/#1062) instead of a generic failure, exactly as the
    // canonical run-start dispatcher does.
    const actionable = asActionablePreflightError(err);
    return {
      error:
        actionable?.error ??
        "This run could not be started just now — please try again.",
    };
  }

  // THE MOMENT IS OVER (cinatra#2928). This is the OTHER Continue: choosing
  // "run right after setup" on the schedule screen releases a run parked at
  // `pending_trigger` exactly as the run page's Continue does, so it has to
  // clear what the run says it is waiting at. Without it a run could begin
  // executing while still stating the schedule moment, and every host would keep
  // mounting that card.
  //
  // LAST, after the enqueue, for the reason `advanceAgentRun` clears last: every
  // failure above compensates the run BACK to where it came from, and a run
  // returned to its wait with nothing left to say what it is waiting for is a
  // park with no card. Reaching this line means the run really is dispatched.
  //
  // The helper compares before it clears, so a run that has already reached a
  // NEW moment — a worker fast enough to pick it up and park it again — keeps
  // that one rather than having it taken off by this call.
  //
  // Best-effort by construction — the helper swallows and logs — so a
  // bookkeeping write can never strand a run that is already on its way.
  await clearRunLifecycleMoment(runId, authority);

  return "started";
}

// ---------------------------------------------------------------------------
// setRunTriggerForActor — configure a trigger for `runId` on behalf of `actor`.
// ---------------------------------------------------------------------------
// THE QUESTIONS `setRunTriggerForActor` ASKS TWICE (cinatra#6981): once before
// it waits for the claim, as the cheap refusal, and once under the claim, before
// it cancels or writes anything. Each is one function, so the two cannot differ.

/**
 * The run speaks against the asked schedule. A one-off time starts this run and no other,
 * so only a run that still waits for its start takes one (`oneOffTimeStartsRun`), and the
 * one-off of a run that is over is over with it, whatever would replace it. A recurring
 * schedule starts copies, so no status speaks against it.
 */
async function refusalByRun(
  asked: TriggerType,
  row: Pick<TriggerRecord, "triggerType"> | null,
  run: AskedRun,
): Promise<string | null> {
  const over = TERMINAL_RUN_STATUSES.has(run.status);
  if (asked === "immediate") {
    if (over || run.status === "waiting_trigger") return immediateRefusalCopy(run.status);
    // An approval in the middle of its flow, not its setup form.
    return run.status === "pending_approval" && !runSetupIsOpen(run)
      ? "This run has already started and waits for an answer, so it can't be started again. Its schedule is unchanged."
      : null;
  }
  if (over) return asked === "scheduled" || row?.triggerType === "scheduled" ? immediateRefusalCopy(run.status) : null;
  if (asked !== "scheduled" || oneOffTimeStartsRun(run)) return null;
  // A `queued` run goes on by itself, unless its agent holds its steps back until the
  // schedule lets them go: then its time is what starts it (./execution, ./trigger-gate).
  if (run.status === "queued") {
    const template = await readAgentTemplateById(run.templateId);
    if ((template?.triggerMode ?? "full") === "full" && (template?.gatedSteps ?? []).length > 0) return null;
  }
  return "This run has already started, so a time can't start it. Start a new run to schedule it.";
}

type AskedRun = NonNullable<Awaited<ReturnType<typeof readAgentRunById>>>;

/** A one-off that has fired takes no change; the same immediate arm asked again is none. */
function firedOneOffRefusal(args: SetTriggerForActorArgs, row: TriggerRecord | null): string | null {
  if (!row || row.triggerType === "recurring" || !row.releasedAt) return null;
  const replaysTheSameImmediateArm =
    args.triggerType === "immediate" &&
    row.triggerType === "immediate" &&
    // AND IT CARRIES NO SCHEDULE. `scheduledAt` and `cronExpression` are the two
    // fields that make a request a schedule, and the upsert persists them onto
    // the row whatever the type says. An "immediate" request carrying one is not
    // the replay this exemption is for, so it is refused with the rest — the
    // exemption stays exactly "run now, again", which names no moment and
    // rewrites nothing (`timezone` is only ever read to interpret those two).
    !args.scheduledAt &&
    !args.cronExpression &&
    args.enabled !== false;
  if (replaysTheSameImmediateArm) return null;
  // ONE SENTENCE FOR BOTH KINDS. The reader is told the same thing whichever
  // one-off they set, because it is the same fact about the same moment — and
  // the sentence names the next action that does work.
  return "This run's schedule has already fired, so it can't be changed. Start a new run to schedule it again.";
}

/** Less than a second ahead is refused by the queue registration too (./trigger-schedule). */
function timeRefusal(scheduledAtMs: number): string | null {
  return scheduledAtMs - Date.now() < 1000 ? "scheduledAt must be in the future" : null;
}

/**
 * Configure a trigger for `runId` on behalf of `actor`.
 *
 * Enforces ownership; validates cron/scheduledAt server-side; replaces any
 * prior schedule (see THE ORDER OF EVERY CHANGE below); flips run status
 * pending_input → armed (with pending_trigger → armed fallback) for
 * scheduled/recurring trigger types.
 *
 * THE ARM IS ONE DECISION WITH THE SCHEDULE IT INSTALLS (cinatra#3054): the
 * status flip happens inside the trigger claim, before the row can name the
 * scheduler, and a run that MOVED under the arm — a Stop landing mid-call —
 * takes the scheduler back down with it and is answered with a refusal. A stale
 * status is never reported as an armed schedule.
 *
 * Same code path is used by server actions and MCP handlers — the actor
 * envelope is the only auth input.
 */
export async function setRunTriggerForActor(
  actor: TriggerActorContext,
  args: SetTriggerForActorArgs,
  strictness?: SetTriggerReplaceStrictness,
): Promise<SetTriggerForActorResult> {
  if (!actor.userId) return { ok: false, error: "unauthorized" };

  const run = await readAgentRunById(args.runId);
  if (!run) return { ok: false, error: "run not found" };
  if (!isOwnerOrAdmin(actor, run.runBy ?? null)) {
    return { ok: false, error: "forbidden" };
  }

  // WHO MAY START THIS AGENT (cinatra#7093). Choosing when a run starts is a start of it, so the
  // access setting is asked of the person who chooses, as the Run button asks it. Run now starts
  // at once whatever `enabled` says. A later or repeating time stored switched off starts
  // nothing: the release job reads the stored flag, and switching it on comes back through here.
  // A run another run started is asked too: the person who chooses is making a start of it.
  if (args.triggerType === "immediate" || args.enabled !== false) {
    try {
      const { assertAgentStartAllowed } = await import("./agent-start-access");
      await assertAgentStartAllowed({
        templateId: run.templateId,
        orgId: run.orgId,
        userId: actor.userId,
        caller: actor.caller,
      });
    } catch (err) {
      const refusal = agentStartRefusalSentence(err);
      if (refusal) return { ok: false, error: refusal };
      throw err;
    }
  }

  // IMMEDIATE TERMINAL-RUN GATE (cinatra#2482, closed by cinatra#2523).
  //
  // An immediate trigger's entire contract is "dispatch NOW". A terminal run has
  // no legal edge back into dispatch, so this call must refuse and name the real
  // next action rather than rewrite the trigger row and report success.
  //
  // This gate used to carry ONE carve-out: `completed` with no trigger row was
  // read as cinatra#580's setup-success first arm and let through — whereupon the
  // `→queued` CAS below failed and the failure was SWALLOWED, so the documented
  // main path returned `{ok:true}` having dispatched nothing (cinatra#2523).
  // Remedy (c) removed the premise: setup no longer ENDS in `completed` (the
  // hand-off in execution.ts lands the run on `pending_trigger`), so the
  // exemption has nothing left to exempt and every terminal status is refused
  // alike. A genuinely finished run is never resurrected.
  //
  // A one-off time is refused by a run that started or is over too, below, after the
  // question whether it fired (cinatra#6981): it starts this run and no other. A recurring
  // schedule is not: its row is a future-fire schedule, meaningful independently of
  // this run's own outcome.
  //
  // IMMEDIATE IN-FLIGHT-WAIT GATE (cinatra#2523, codex round-1 finding).
  //
  // `waiting_trigger` is an IN-FLIGHT run paused at a TriggerWaitNode inside its
  // own flow: the trigger-release job resumes it by sending an A2A message into
  // its held context, using THIS row. Refusing it late — after the cancel +
  // upsert below — would cancel the scheduler that owns the resume and overwrite
  // the row with an immediate trigger that enqueues no release job, stranding a
  // live run. Refuse before any write instead.
  const immediateRefusedByRun =
    args.triggerType === "immediate" ? await refusalByRun("immediate", null, run) : null;
  if (immediateRefusedByRun) return { ok: false, error: immediateRefusedByRun };

  // CONFIGURATION-NEEDS RUN GATE — IMMEDIATE trigger surface (cinatra #1057
  // ruling (b)): an immediate trigger dispatches NOW (transitions the run to
  // `queued` below), so refuse it fail-closed BEFORE any trigger row or schedule
  // is created when the agent's REQUIRED connectors are not yet configured for
  // this user, naming each unconfigured connector. Scheduled/recurring are NOT
  // gated at arm time — a connection may be configured before the future fire,
  // which the fire path (trigger-release-job) re-checks.
  if (args.triggerType === "immediate") {
    const notReady = await immediateTriggerConfigBlock(run.templateId, run.runBy ?? null);
    if (notReady) return { ok: false, error: notReady };
  }

  // Server-side validation — defence in depth + consistency between
  // server-action and MCP entry points.
  const tz = args.timezone ?? "UTC";
  if (args.triggerType !== "immediate") {
    const error = timezoneRefusal(tz);
    if (error) return { ok: false, error };
  }
  if (args.triggerType === "recurring") {
    if (!args.cronExpression) {
      return {
        ok: false,
        error: "cronExpression is required for recurring triggers",
      };
    }
    if (args.cronExpression.length > 256) {
      return {
        ok: false,
        error: "cronExpression too long (max 256 chars)",
      };
    }
    try {
      const parser = await resolveCronParser();
      if (!parser) {
        return { ok: false, error: "cron-parser unavailable" };
      }
      const parsed = parser.parse(args.cronExpression, { tz });
      // A restricted weekday can still match independently of the date.
      const { dayOfMonth, dayOfWeek, month } = parsed.fields;
      if (
        dayOfWeek.isWildcard && !dayOfMonth.hasLastChar &&
        !month.values.some((m) => dayOfMonth.values.some((d) => dateExists(Number(d), m)))
      ) {
        return { ok: false, error: IMPOSSIBLE_DATE };
      }
      const noSuchWeek = dayOfWeek.nthDay ? nthWeekRefusal(dayOfWeek.nthDay) : null;
      if (noSuchWeek) return { ok: false, error: noSuchWeek };
      parsed.next();
      const rebuilt = formCron(args.cronExpression, parser, parsed.fields);
      // cron-parser reads these here; the older reader in the queue does not.
      const unread = rebuilt ? null : /\bH\b|^@(?:minutely|secondly)$/.exec(args.cronExpression.trim());
      if (unread) return { ok: false, error: `invalid cron expression: ${unread[0]} is not supported` };
      if (rebuilt) args = { ...args, cronExpression: rebuilt };
    } catch (err) {
      // The parser rejects an impossible single month before returning its fields.
      if (err instanceof Error && err.message === "Invalid explicit day of month definition") {
        return { ok: false, error: IMPOSSIBLE_DATE };
      }
      return {
        ok: false,
        error: `invalid cron expression: ${(err as Error).message}`,
      };
    }
  }

  if (args.triggerType === "scheduled") {
    if (!args.scheduledAt) {
      return {
        ok: false,
        error: "scheduledAt is required for scheduled triggers",
      };
    }
    const ts = scheduledAtToUtcMs(args.scheduledAt, tz);
    if (Number.isNaN(ts)) {
      return { ok: false, error: "scheduledAt is not a valid ISO datetime" };
    }
    const noSuchDay = oneOffDateRefusal(args.scheduledAt);
    if (noSuchDay) return { ok: false, error: noSuchDay };
    const refusedByTime = timeRefusal(ts);
    if (refusedByTime) return { ok: false, error: refusedByTime };
  }

  // A ONE-OFF THAT HAS FIRED CANNOT BE CHANGED (cinatra#2928).
  //
  // A one-off schedule is a single instant, and once that instant has passed the
  // run it named has already been let go. Rewriting the row afterwards is not a
  // reschedule — it is a claim about a moment that is over. The screen refuses
  // it, and so does every server path that changes a trigger, which is what this
  // check makes true: the run page's form, the server action and the tool path
  // all arrive here.
  //
  // FIRED is read off the trigger's OWN record — `releasedAt`, the stamp the
  // release job writes when it opens the gate — never off the run's status,
  // which moves on for reasons that have nothing to do with the schedule.
  //
  // WHAT THIS COVERS, precisely: every caller of THIS function — the run page's
  // schedule form, the server action behind it, and the tool path — which is
  // every way a trigger's WHEN can be rewritten. Deleting a spent trigger row
  // is a different act and is deliberately not refused here: clearing a
  // schedule that has already run is tidying, not a claim about a past moment.
  //
  // THIS READ IS THE CHEAP REFUSAL, NOT THE BOUNDARY (cinatra#6981). A one-off
  // can fire between this read and the cancel/upsert below, so the same question
  // is asked again on the row the claim hands in, for every caller. The release
  // job stamps the row under the same claim: whichever comes first, the other
  // one sees it.
  //
  // A RECURRING schedule is deliberately NOT refused: its future ticks are still
  // ahead of it, and a change applies to them. Ticks already fired are separate
  // runs of their own and no change here reaches back into them.
  //
  // BOTH ONE-OFFS, NOT ONE OF THEM (cinatra#2980). **Run right after setup** is
  // a one-off as much as **Schedule for later** is: its row is `immediate`, and
  // the immediate path stamps `releasedAt` through `markTriggerReleased` when it
  // opens the gate, exactly as a `scheduled` fire does. Naming `scheduled` alone
  // left a fired immediate row changeable, and the run page's standalone form
  // took that route — a finished run's own trigger row could be replaced with a
  // recurring schedule. The condition therefore reads the way the save guard
  // already reads it (`saveScheduleGuardRefusal` below): everything that is not
  // recurring is a one-off, so a one-off kind added later is refused by default
  // rather than let through by omission, which is precisely how `immediate` was
  // let through.
  //
  // AND A REPLAY OF THE SAME IMMEDIATE ARM IS NOT A CHANGE. `scheduleTrigger`
  // stamps `releasedAt` for an `immediate` trigger BEFORE this function
  // dispatches it (`markTriggerReleased`, then the recommendation hold, then
  // `dispatchImmediateNow`), and the installation path that arms an immediate
  // trigger is an at-least-once worker: a crash in that window leaves a stamped
  // row whose retry must still be able to finish. Refusing it would turn a
  // recoverable retry into a terminal park with "this schedule has already
  // fired" on a run that may never have been dispatched. An immediate request
  // against an immediate row rewrites no WHEN — it is the same instruction
  // arriving twice — so the ladder ABOVE this guard owns it: the terminal-run
  // gate refuses it on a finished run, the in-flight gate on a paused one, and
  // the recommendation hold answers a retry with the existing park. A fired
  // `scheduled` row asked for an immediate arm is NOT this case and stays
  // refused, exactly as cinatra#2928 shipped it.
  const beforeChange = await readRunTriggerByRunId(args.runId);
  const refusedAsFired = firedOneOffRefusal(args, beforeChange);
  if (refusedAsFired) return { ok: false, error: refusedAsFired };

  // A STOPPED RECURRING SCHEDULE CANNOT BE CHANGED EITHER (cinatra#2972).
  //
  // Plan (A) §7.2 as amended 2026-08-25: **Cancel schedule** "stops the
  // recurring schedule and then makes the scheduler non-editable". The card
  // withholds the floor for exactly this state; this is the server saying the
  // same thing, so a request that reaches the service another way is refused
  // rather than quietly re-arming a schedule the person stopped.
  if (beforeChange && beforeChange.stoppedAt) {
    return { ok: false, error: SAVE_SCHEDULE_REFUSALS.stopped };
  }
  const refusedByRun = await refusalByRun(args.triggerType, beforeChange, run);
  if (refusedByRun) return { ok: false, error: refusedByRun };

  // THE REPLACEMENT RUNS UNDER THE CLAIM (cinatra#2981).
  //
  // Read the existing row, install the new schedule, take the old one away (THE
  // ORDER OF EVERY CHANGE below), all under one claim: the re-ask could only ever be
  // as good as the interval after it. A **Cancel schedule** landing between the
  // re-ask and the upsert used to be accepted: the upsert writes `enabled` back
  // to true while `stopped_at` (deliberately absent from the store's SET clause)
  // survives, so the row came out of the race stopped AND enabled. For a
  // recurring→recurring save that self-healed on the next tick; for a
  // recurring→scheduled save it did not, because it also rewrote `trigger_type`
  // and the one-off fire path had no `stopped_at` check to save it.
  //
  // Under the claim there is no such interval. The row handed in below is read
  // while the claim is held, the change happens before it is released, and a stop
  // waits and lands after — where it is the last word.
  //
  // THE READ IS STILL ITS OWN, not the gate's snapshot from the top of this
  // function: the cron/scheduledAt validation between them is asynchronous, so a
  // concurrent reconfiguration could install a scheduler after that earlier
  // snapshot and this call would then fail to cancel it, orphaning the job
  // (cinatra#2788).
  // Declared out here because the answer below still reports the installed
  // scheduler id; the claim body assigns it.

  // Owner/org-admin member session grounds the status flips (§2a). Minted
  // BEFORE the claim (cinatra#3054): the scheduled/recurring status settlement
  // now happens INSIDE it, and a mint that fail-closes for a non-member does so
  // before anything is written rather than after the row exists.
  const authority = await verifySessionAuthority(actor.userId, run.orgId);
  let scheduleResult: { jobSchedulerId: string | null } = { jobSchedulerId: null };
  let refusal: SetTriggerForActorResult | null;
  try {
    refusal = await withTriggerClaim(
      args.runId,
      async (existing): Promise<SetTriggerForActorResult | null> => {

        // RE-ASK THE CALLER'S GUARD ON *THIS* READ (cinatra#2788).
        //
        // A caller that refused on released/fired state did so against an earlier
        // snapshot, and everything between that read and this one is asynchronous —
        // so a concurrent release can land in the gap and the caller's refusal never
        // runs again. Re-asking here binds the decision to the row the cancel and the
        // upsert are about to act on. Nothing has been written yet at this point, so
        // a refusal here leaves the reader's existing schedule untouched.
        if (strictness?.reverify) {
          const refusal = await strictness.reverify(existing);
          if (refusal) return { ok: false, error: refusal };
        }
        // THE STOP STAMP WINS ON EVERY KIND SWITCH (cinatra#2981), and it is
        // asked HERE, unconditionally, rather than only through a caller's
        // `reverify` hook. Save changes passes that hook and would be refused
        // by it; the MCP `trigger_config_set` path and the run page's own form
        // do not, and a stopped schedule must not be re-armed from any of them.
        // Asked against the CLAIMED read, so this is the authoritative answer
        // rather than another snapshot with an interval after it.
        if (existing?.stoppedAt) {
          return { ok: false, error: SAVE_SCHEDULE_REFUSALS.stopped };
        }
        // AND SO DOES EVERY OTHER QUESTION ASKED BEFORE THE CLAIM (cinatra#6981),
        // whoever the caller is. While this call waited, the one-off can have
        // fired, the run can have started or ended, and the new time can have passed.
        // Each would answer a success for a time that starts nothing.
        // A run that cannot be read now is refused: nothing says that it still takes this.
        const runNow = await readAgentRunById(args.runId).catch(() => null);
        if (!runNow) return { ok: false, error: SAVE_SCHEDULE_REFUSALS.busy };
        const refusedNow =
          firedOneOffRefusal(args, existing) ??
          (await refusalByRun(args.triggerType, existing, runNow)) ??
          (args.triggerType === "scheduled" && args.scheduledAt
            ? timeRefusal(scheduledAtToUtcMs(args.scheduledAt, tz))
            : null);
        if (refusedNow) return { ok: false, error: refusedNow };

        const next: CreateOrUpdateTriggerInput = {
          runId: args.runId,
          triggerType: args.triggerType,
          scheduledAt: args.scheduledAt ? new Date(scheduledAtToUtcMs(args.scheduledAt, tz)) : null,
          cronExpression: args.cronExpression ?? null,
          timezone: tz,
          enabled: args.enabled ?? true,
          jobSchedulerId: null,
        };
        if (args.triggerType === "immediate") {
          return startNow(next, existing, runNow, actor, authority);
        }
        const installed = await installSchedule(next, existing, runNow, authority);
        if ("error" in installed) return { ok: false, error: installed.error };
        scheduleResult = installed;
        return null;
      },
    );
  } catch (err) {
    if (err instanceof TriggerClaimUnavailableError) {
      // NOTHING WAS WRITTEN. The change lives inside the claim, so the schedule the reader is looking at
      // is still the live one, which is exactly what `busy` tells them.
      return { ok: false, error: SAVE_SCHEDULE_REFUSALS.busy };
    }
    throw err;
  }
  if (refusal) return refusal;

  // HOOK POINT A (cinatra#317) — outbound PM mirror of the schedule-DEFINING
  // trigger, AFTER the final createOrUpdateRunTrigger (jobSchedulerId persisted)
  // and the status flip have succeeded. Fail-open: the local schedule is already
  // durable, so a PM outage must never fail this call (the bridge swallows + logs
  // its own errors, and the .catch is defense-in-depth). Mirrors the trigger
  // CONFIG, not the recurring child runs.
  await syncRunTriggerPmTask({
    runId: args.runId,
    triggerType: args.triggerType,
    scheduledAt: args.scheduledAt
      ? new Date(scheduledAtToUtcMs(args.scheduledAt, tz)).toISOString()
      : null,
    cronExpression: args.cronExpression ?? null,
    timezone: tz,
    enabled: args.enabled ?? true,
  }).catch((err) => {
    // runId + err passed as ARGUMENTS (not interpolated into the format string)
    // so a runId is never treated as a console format spec (js/tainted-format-string).
    console.warn(
      "[setRunTriggerForActor] PM mirror failed (schedule unaffected) for run",
      args.runId,
      err,
    );
  });

  return {
    ok: true,
    runId: args.runId,
    jobSchedulerId: scheduleResult.jobSchedulerId,
  };
}

// ---------------------------------------------------------------------------
// getRunTriggerForActor — read a run's trigger config on behalf of `actor`.
// ---------------------------------------------------------------------------
/**
 * Read a run's trigger config on behalf of `actor`.
 *
 * Enforces ownership FIRST (read parent agent_run, verify owner) BEFORE
 * returning trigger metadata. Prevents information disclosure of scheduled
 * times / cron expressions / releasedAt from non-owners and keeps trigger
 * metadata behind the same ownership check.
 *
 * Same code path is used by server actions and MCP handlers — direct calls
 * to readRunTriggerByRunId from the MCP layer would bypass this check.
 */
export async function getRunTriggerForActor(
  actor: TriggerActorContext,
  runId: string,
): Promise<GetTriggerForActorResult> {
  if (!actor.userId) return { ok: false, error: "unauthorized" };

  const run = await readAgentRunById(runId);
  if (!run) return { ok: false, error: "run not found" };
  if (!isOwnerOrAdmin(actor, run.runBy ?? null)) {
    return { ok: false, error: "forbidden" };
  }

  const trigger = await readRunTriggerByRunId(runId);
  return { ok: true, trigger };
}

// ---------------------------------------------------------------------------
// The arming postcondition (cinatra#3054)
// ---------------------------------------------------------------------------
//
// THE TRIGGER CLAIM SERIALIZES WRITERS OF THE TRIGGER ROW. It does not lock the
// RUN's status column, which several writers legitimately move — a Stop most of
// all. So the run can move UNDER an arm that is already in flight, and the two
// helpers below are what that costs the arm: the status is settled as part of
// the arm rather than after it, and a run that did not end up on a status this
// schedule can be released from takes the schedule down with it.
//
// A STALE COMPARE-AND-SET IS NOT EVIDENCE OF SUCCESS, and it is not evidence of
// "already armed" either — the same finding the schedule-proposal installer
// already acts on ("a cancelled, stopped, queued, running or finished run also
// fails it"). Both roads therefore ask the same question in the same way: what
// does the run actually READ now?

/**
 * Settle the run's status for a scheduled/recurring schedule this call has just
 * installed, and ANSWER THE RUN AS IT STANDS — `null` when it cannot be read at
 * all.
 *
 * The two compare-and-sets are the ladder this function has always walked
 * (`pending_input → armed`, then `pending_trigger → armed`); what is new is the
 * answer when BOTH are stale, which used to be a log line and a reported
 * success. The caller decides what that answer means, because only the caller
 * knows the state the whole call was decided on.
 */
async function settledRunForSchedule(
  runId: string,
  authority: Parameters<typeof transitionRunStatus>[4],
): Promise<AskedRun | "armed" | null> {
  try {
    await transitionRunStatus(runId, "pending_input", "armed", undefined, authority);
    return "armed";
  } catch (err) {
    if (!(err instanceof RunTransitionError && err.code === "stale_from_status")) {
      throw err;
    }
  }
  try {
    await transitionRunStatus(runId, "pending_trigger", "armed", undefined, authority);
    return "armed";
  } catch (err) {
    if (!(err instanceof RunTransitionError && err.code === "stale_from_status")) {
      throw err;
    }
  }
  // BOTH RUNGS ARE STALE — so ask the run. A read that cannot answer is `null`,
  // which the caller treats as a run it can no longer vouch for: not arming is
  // recoverable (the person presses again), and leaving a live scheduler on a
  // run nobody can name is not.
  return readAgentRunById(runId).catch(() => null);
}

// ---------------------------------------------------------------------------
// THE ORDER OF EVERY CHANGE OF A SCHEDULE (cinatra#6981), under the trigger claim:
//
//   1. Register the new job under an id of its own.
//   2. Settle the run's status.
//   3. Write the row with the new schedule and its job id. This one write IS the change.
//   4. Take the old job away.
//
// A job starts a run only while the row names it (./trigger-release-job). So until 3 the
// old schedule stands whole, and every failure leaves it in force; after 3 a job that
// could not be removed starts nothing.
//
// "Start now" has no job. The run is started first, and only a start that was accepted
// writes the row and takes the old job away. So nothing ever has to be put back. The claim
// is kept over all of it: an old job that comes due waits for it and then finds either its
// schedule as it was, or a row that no longer names it. When the process ends between the
// start and the row, the old schedule stands and cannot start the run a second time: a
// release starts only an `armed` run, and for one still `queued` it asks for the same job.
// ---------------------------------------------------------------------------

type InstalledSchedule = { jobSchedulerId: string | null };

/** Steps 1 to 4 for a one-off time or a recurring schedule. */
async function installSchedule(
  next: CreateOrUpdateTriggerInput,
  old: TriggerRecord | null,
  run: AskedRun,
  authority: Parameters<typeof transitionRunStatus>[4],
): Promise<InstalledSchedule | { error: string }> {
  const { runId } = next;
  const triggerType = next.triggerType as "scheduled" | "recurring";
  let jobSchedulerId: string | null = newScheduleId(runId);
  const dropNewJob = () => removeUnnamedJob(runId, { jobSchedulerId, triggerType });

  try {
    ({ jobSchedulerId } = await scheduleTrigger({
      runId,
      triggerType,
      scheduledAt: next.scheduledAt ?? undefined,
      cronExpression: next.cronExpression ?? undefined,
      timezone: next.timezone ?? "UTC",
      jobSchedulerId: jobSchedulerId ?? undefined,
    }));
  } catch (err) {
    // The queue can have taken the job and still report a failure.
    await dropNewJob();
    return { error: `schedule failed: ${(err as Error).message}` };
  }

  // THE STATUS SETTLES BEFORE THE ROW CAN NAME THE JOB (cinatra#3054): a stop takes no
  // trigger claim, so the run can move while its schedule is changed.
  let settled: AskedRun | "armed" | null;
  try {
    settled = await settledRunForSchedule(runId, authority);
  } catch (err) {
    await dropNewJob();
    throw err;
  }
  const status = settled === "armed" ? settled : (settled?.status ?? null);
  // A run that stood on a pending rung when it was asked has to be armed now. It can also
  // leave and come back between, so "the same status as before" says nothing.
  const didNotArm =
    ARMING_SNAPSHOT_RUN_STATUSES.has(run.status) && (status === null || !SCHEDULE_LIVE_RUN_STATUSES.has(status));
  // A one-off time asks the run as it is now: a stop or a start can have come between. A
  // recurring schedule does not: its times start copies (cinatra#2482 item 4).
  const wouldStartNothing =
    triggerType === "scheduled" &&
    settled !== "armed" &&
    (settled === null || (await refusalByRun("scheduled", old, settled).catch(() => "unknown")) !== null);
  if (didNotArm || wouldStartNothing) {
    console.warn("[setRunTriggerForActor] the run moved while its schedule was being changed, to", status ?? "absent", "— the change is refused, for run", runId);
    await dropNewJob();
    return { error: ARM_SCHEDULE_REFUSALS.movedOn };
  }

  try {
    await writeRow({ ...next, jobSchedulerId });
  } catch (err) {
    if (err instanceof RowNotWrittenError) {
      await dropNewJob();
      // A run without a schedule that this call armed would wait for nothing.
      if (!old && settled === "armed" && run.status !== "armed") {
        try {
          await transitionRunStatus(runId, "armed", "pending_input", undefined, authority);
          // The card in the conversation takes a choice only at the schedule step.
          if (run.status === "pending_trigger") await transitionRunStatus(runId, "pending_input", "pending_trigger", undefined, authority);
        } catch (backErr) {
          console.error("[setRunTriggerForActor] the run is armed without a schedule and could not be put back, for run", runId, backErr);
        }
      }
      throw err.cause;
    }
    throw err;
  }
  await removeReplacedJob(runId, old);
  return { jobSchedulerId };
}

/** The row certainly does not carry the change; `cause` is the store's own failure. */
class RowNotWrittenError extends Error {}

/**
 * The one write that is the change. A write can land and still report a failure, so then
 * the row itself is asked. A row that cannot be read either keeps both jobs: whichever it
 * names starts the run, the other one starts nothing.
 */
async function writeRow(next: CreateOrUpdateTriggerInput): Promise<void> {
  try {
    await createOrUpdateRunTrigger(next);
  } catch (err) {
    let row: TriggerRecord | null;
    try {
      row = await readRunTriggerByRunId(next.runId);
    } catch {
      throw err;
    }
    const landed = next.jobSchedulerId
      ? row?.jobSchedulerId === next.jobSchedulerId
      : row?.triggerType === "immediate" && row.releasedAt?.getTime() === next.releasedAt?.getTime();
    if (!landed) throw new RowNotWrittenError("the schedule row was not written", { cause: err });
  }
}

/** The answer to a "start now", under the claim. `null`: it is done and the row says so. */
async function startNow(
  next: CreateOrUpdateTriggerInput,
  old: TriggerRecord | null,
  run: AskedRun,
  actor: TriggerActorContext,
  authority: Awaited<ReturnType<typeof verifySessionAuthority>>,
): Promise<SetTriggerForActorResult | null> {
  const { runId } = next;
  // The run waits for the skill choice first. That choice starts it, from `pending_input`.
  // A run that is on its way already has nothing left to wait for.
  const onItsWay = run.status === "queued" || run.status === "running";
  if (!onItsWay && (await heldForSkillChoice(run))) {
    const wasArmed = run.status === "armed";
    if (wasArmed) await transitionRunStatus(runId, "armed", "pending_input", undefined, authority);
    try {
      await recordStartNow(next, old);
    } catch (err) {
      if (wasArmed) await transitionRunStatus(runId, "pending_input", "armed", undefined, authority);
      throw err;
    }
    // runId passed as an ARGUMENT (js/tainted-format-string).
    console.log(
      "[setRunTriggerForActor] immediate: run held at the run-start recommendation interception; the chip-row decision dispatches it —",
      runId,
    );
    return null;
  }

  const answer = await dispatchImmediateNow(runId, actor, authority);
  // Nothing was started by this call, so nothing about its schedule changes.
  if (answer === "runs already") return { ok: true, runId, jobSchedulerId: old?.jobSchedulerId ?? null };
  if (answer === "at setup end") {
    await recordStartNow(next, old);
    return { ok: false, error: immediateRefusalCopy("pending_approval") };
  }
  if (answer !== "started") return { ok: false, error: answer.error };
  try {
    await recordStartNow(next, old);
  } catch (err) {
    console.error("[setRunTriggerForActor] the run was started but its schedule could not be changed, for run", runId, err);
    return { ok: false, error: "The run has started, but its schedule could not be changed. Reload the run to see it." };
  }
  return null;
}

/** The row of an accepted "start now", with its gate open; then the old job goes. */
async function recordStartNow(next: CreateOrUpdateTriggerInput, old: TriggerRecord | null): Promise<void> {
  const { runId } = next;
  try {
    await writeRow({ ...next, releasedAt: new Date() });
  } catch (err) {
    throw err instanceof RowNotWrittenError ? err.cause : err;
  }
  try {
    await scheduleTrigger({ runId, triggerType: "immediate", timezone: next.timezone ?? "UTC" });
  } catch (err) {
    // The row carries the release stamp, and the gate reads it when the flag is missing.
    console.warn("[setRunTriggerForActor] the gate's fast flag was not set, for run", runId, err);
  }
  await removeReplacedJob(runId, old);
}

/**
 * Run-start recommendation HOLD (cinatra#2148 finding 3). An immediate trigger IS a
 * run-start dispatch, so it consults the same hold every other interactive run-start does.
 * A headless run (`humanPresent` null/false) never parks. Any hold failure fails OPEN. A
 * retry on an already parked run answers `held` with the existing park, so it cannot
 * dispatch past it.
 */
async function heldForSkillChoice(run: AskedRun): Promise<boolean> {
  try {
    const template = await readAgentTemplateById(run.templateId);
    if (!template?.packageName) return false;
    const { held } = await maybeHoldRunForRecommendation({
      run,
      template: {
        packageName: template.packageName,
        lifecycleConfig: (template as { lifecycleConfig?: string | null }).lifecycleConfig,
      },
    });
    return held;
  } catch (err) {
    // The id is a discrete ARGUMENT, never part of the format string (js/tainted-format-string).
    console.warn(
      "[setRunTriggerForActor] immediate: recommendation hold evaluation failed for run",
      run.id,
      "— dispatching normally:",
      err instanceof Error ? err.message : String(err),
    );
    return false;
  }
}

async function removeReplacedJob(runId: string, old: TriggerRecord | null): Promise<void> {
  if (old?.jobSchedulerId) await removeUnnamedJob(runId, { jobSchedulerId: old.jobSchedulerId, triggerType: old.triggerType });
}

/** A job no row names starts nothing, so a failure here costs nothing. A recurring one removes itself at its next time. */
async function removeUnnamedJob(runId: string, job: Parameters<typeof cancelTriggerSchedule>[0]): Promise<void> {
  try {
    await cancelTriggerSchedule(job);
  } catch (err) {
    console.warn("[setRunTriggerForActor] a job that no schedule names could not be removed, for run", runId, err);
  }
}


// ---------------------------------------------------------------------------
// deleteRunTriggerForActor — cancel a run's trigger on behalf of `actor`.
// ---------------------------------------------------------------------------
/**
 * Cancel a run's trigger on behalf of `actor`.
 *
 * Enforces ownership; cancels BullMQ schedule; deletes the row; flips run
 * status armed → stopped for scheduled/recurring trigger types.
 *
 * Idempotent: if there is no trigger row, returns ok without side effects.
 *
 * A SCHEDULE THAT WAS STOPPED IS NOT DELETED FROM HERE (cinatra#3004).
 *
 * The plan: "A recurring schedule that ran at least once and was then cancelled
 * is over … the run is over and nothing in that run can be configured anymore."
 * **Cancel schedule** ends it by STAMPING the row (`stopRecurringTriggerForActor`)
 * rather than removing it, and every refusal that keeps the ending — the save
 * guard, and `setRunTriggerForActor`'s own stopped gate — reads that row. So a
 * delete would not merely tidy: it would take the ending away and hand the
 * finished run back to the arm path, which sees no row and refuses nothing.
 *
 * Refused HERE rather than guarded at each caller, because the callers are the
 * point: this function is reached from a server action and from two MCP
 * handlers, and "no surface can walk around the ending" is only true if the one
 * function they share says no.
 *
 * WHAT "OVER" MEANS is `scheduleIsOver` below, in the plan's own two clauses.
 * Everything else is deleted exactly as before: a live schedule, and a one-off
 * whose run is still going.
 *
 * THE READ HAPPENS UNDER THE TRIGGER CLAIM (cinatra#2981), like every other
 * writer on this row. Without it a delete could read `stopped_at IS NULL`, wait,
 * and then remove the row a **Cancel schedule** stamped in the meantime — the
 * exact ending this refusal exists to keep.
 */
/**
 * IS THIS RUN'S SCHEDULE OVER? (cinatra#3004)
 *
 * The plan's sentence has two clauses and this predicate is both of them:
 *
 *   · "a recurring schedule that ran at least once and was then cancelled" —
 *     `stoppedAt`, which `stopRecurringTriggerForActor` only ever stamps AFTER a
 *     first fire (it refuses a schedule that has not fired), so there is no
 *     stopped-before-first-fire row for this to catch by accident;
 *   · "a run set to run once that already ran: the run is over" — a ONE-OFF that
 *     has FIRED, on a run that has reached a terminal status.
 *
 * BOTH HALVES OF THE SECOND CLAUSE ARE NEEDED. The fired stamp alone would also
 * refuse the ordinary tidy-up of a run dispatched a moment ago and still going —
 * **Run right after setup** stamps `releasedAt` the instant it arms. The
 * terminal status alone would refuse clearing a schedule that never fired at
 * all, which is not an ending, only a run that ended some other way.
 *
 * EVERYTHING THAT IS NOT RECURRING IS A ONE-OFF, written that way round so a
 * kind added later is protected by default rather than slipping through unnamed
 * — the same reading `setRunTriggerForActor`'s fired-one-off guard takes.
 *
 * Exported for the regression test, which reads the rule rather than inferring
 * it from a delete's side effects.
 */
export function scheduleIsOver(
  trigger: {
    triggerType: string;
    releasedAt: Date | null;
    stoppedAt: Date | null;
  },
  runStatus: string | null | undefined,
): boolean {
  if (trigger.stoppedAt) return true;
  return (
    trigger.triggerType !== "recurring" &&
    trigger.releasedAt !== null &&
    TERMINAL_RUN_STATUSES.has(runStatus ?? "")
  );
}

export async function deleteRunTriggerForActor(
  actor: TriggerActorContext,
  args: { runId: string },
): Promise<DeleteTriggerForActorResult> {
  if (!actor.userId) return { ok: false, error: "unauthorized" };

  const run = await readAgentRunById(args.runId);
  if (!run) return { ok: false, error: "run not found" };
  if (!isOwnerOrAdmin(actor, run.runBy ?? null)) {
    return { ok: false, error: "forbidden" };
  }

  // Owner/org-admin member session grounds the armed→stopped teardown (§2a).
  // Minted BEFORE the claim (cinatra#3054, convergence): the teardown now
  // happens INSIDE it, and a mint that fail-closes for a non-member does so
  // before anything is removed rather than after the row is gone.
  const authority = await verifySessionAuthority(actor.userId, run.orgId);

  let outcome: { refusal?: string; deleted?: string | null };
  try {
    outcome = await withTriggerClaim(args.runId, async (trigger) => {
      if (!trigger) return { deleted: null };
      // THE RUN'S STATUS IS READ AT THE SERIALIZATION POINT, not before it.
      // Half of `scheduleIsOver` is the RUN's own outcome, and the read above
      // happened before this call queued for the claim: a released one-off that
      // was still running then can have finished while this delete waited, and
      // deciding on that stale status would remove the very ending this refusal
      // exists to keep. A run that has vanished under us keeps the status the
      // authorization was taken on.
      const live = await readAgentRunById(args.runId);
      if (scheduleIsOver(trigger, live?.status ?? run.status)) {
        return { refusal: SAVE_SCHEDULE_REFUSALS.overCannotRemove };
      }
      try {
        await cancelTriggerSchedule({
          jobSchedulerId: trigger.jobSchedulerId,
          triggerType: trigger.triggerType,
        });
      } catch (err) {
        console.warn(
          "[deleteRunTriggerForActor] cancel of BullMQ job failed (continuing with DB delete)",
          args.runId,
          err,
        );
      }
      await deleteRunTriggerByRunId(args.runId);
      // THE STATUS FLIP BELONGS INSIDE THE CLAIM (cinatra#3054, convergence
      // round). It used to run after the claim was released, which left the arm
      // path a window it cannot see: an arm that had already settled the run
      // `armed` inside its own claim could have this `armed → stopped` land
      // between that settlement and the arm's final row write, and the arm would
      // then publish an enabled row and a live scheduler over a stopped run. The
      // claim is this module's serialization point for exactly that reason, so
      // the stop is decided and written entirely within it and the arm's
      // compare-and-set can only find the run before or after this whole stop,
      // never halfway through it.
      if (
        trigger.triggerType === "scheduled" ||
        trigger.triggerType === "recurring"
      ) {
        try {
          await transitionRunStatus(args.runId, "armed", "stopped", undefined, authority);
        } catch (err) {
          if (
            err instanceof RunTransitionError &&
            err.code === "stale_from_status"
          ) {
            // runId passed as an ARGUMENT (js/tainted-format-string).
            console.log(
              "[deleteRunTriggerForActor] run",
              args.runId,
              "not in armed state — leaving status as-is",
            );
          } else {
            throw err;
          }
        }
      }
      return { deleted: trigger.triggerType };
    });
  } catch (err) {
    if (err instanceof TriggerClaimUnavailableError) {
      // Another writer held the claim longer than this call would wait. NOTHING
      // was removed, so the schedule is exactly as the reader last saw it.
      console.warn(
        "[deleteRunTriggerForActor] the trigger claim was not available — the schedule is unchanged",
        args.runId,
      );
      return { ok: false, error: SAVE_SCHEDULE_REFUSALS.busy };
    }
    throw err;
  }
  if (outcome.refusal) return { ok: false, error: outcome.refusal };
  // Idempotent: no row to remove, and nothing else to undo either.
  if (outcome.deleted == null) return { ok: true };

  // HOOK POINT B (cinatra#317) — unschedule/delete the mirrored PM work item
  // AFTER the local trigger row is deleted and the armed→stopped transition has
  // run. Fail-open: the local trigger is already gone, so a PM outage must never
  // fail this call (the bridge leaves the pm-link row for the reconcile loop and
  // swallows + logs its own errors; the .catch is defense-in-depth).
  await deleteRunTriggerPmTask({ runId: args.runId }).catch((err) => {
    // runId + err passed as ARGUMENTS (not interpolated into the format string)
    // so a runId is never treated as a console format spec (js/tainted-format-string).
    console.warn(
      "[deleteRunTriggerForActor] PM unschedule failed (trigger already deleted) for run",
      args.runId,
      err,
    );
  });

  return { ok: true };
}

// ---------------------------------------------------------------------------
// STOP A RECURRING SCHEDULE — what **Cancel schedule** does now (cinatra#2972).
//
// THE PLAN'S WORDS (PLAN: Agents Lifecycle (A) §7.2, amended 2026-08-25): the
// schedule step's "one control is **Cancel schedule**, shown only for a
// recurring schedule that has fired once — it stops the recurring schedule and
// then makes the scheduler non-editable; there is no Run now." §7.4's
// as-designed step 6 says the same: "**Cancel schedule** → **End state:
// stopped** (the scheduler then non-editable)".
//
// STOPPED IS NOT DELETED AND NOT PAUSED, and that is the whole difference from
// `deleteRunTriggerForActor`, which this operation replaced on the card:
//
//   · THE ROW STAYS. The person who stopped a schedule can still read the
//     schedule they stopped — the rows are still drawn, read-only. Deleting it
//     would blank the step and take the record with it.
//   · THE RUN IS NOT TOUCHED. `deleteRunTriggerForActor` flips an armed run to
//     `stopped`; this does not, because the plan withdrew that: "It never
//     deletes the schedule or pauses the run" (cinatra#2972).
//   · THE SCHEDULER IS CANCELLED. `enabled: false` is also re-read by the fire
//     path at fire time, so a job that outlives the cancel still refuses to
//     fire. Two independent stops, neither trusting the other.
//
// NO SURFACE OFFERS THE DELETE ANY MORE (cinatra#3004). The run's schedule tab
// used to carry a **Cancel trigger** that called `deleteRunTriggerForActor`, and
// that was the hole: with the row gone, every refusal that keeps a schedule's
// ending — this module's stopped gate and the save guard — reads nothing and
// refuses nothing. The tab now draws the schedule form, whose ending is this
// operation, and the delete refuses a stopped row outright.
// ---------------------------------------------------------------------------

export type StopRecurringTriggerResult =
  | { ok: true }
  | { ok: false; error: string };

export async function stopRecurringTriggerForActor(
  actor: TriggerActorContext,
  args: { runId: string },
): Promise<StopRecurringTriggerResult> {
  if (!actor.userId) return { ok: false, error: "unauthorized" };

  const run = await readAgentRunById(args.runId);
  if (!run) return { ok: false, error: "run not found" };
  // The run's owner or an administrator — the same standing every other
  // operation on this run's schedule takes. Stopping a schedule is not an
  // admin-only act: it takes something away rather than starting work, which is
  // what the withdrawn Run now needed admin standing for.
  if (!isOwnerOrAdmin(actor, run.runBy ?? null)) {
    return { ok: false, error: "forbidden" };
  }

  const trigger = await readRunTriggerByRunId(args.runId);
  if (!trigger) return { ok: false, error: "no trigger configured for this run" };
  // ONLY A RECURRING SCHEDULE, AND ONLY AFTER ITS FIRST FIRE — the server's own
  // reading of the same sentence the card reads to decide whether to draw the
  // control, so a hand-made request cannot reach an operation the plan does not
  // define for that schedule.
  if (trigger.triggerType !== "recurring") {
    return { ok: false, error: "Only a recurring schedule can be stopped." };
  }
  if (!trigger.lastFiredAt) {
    return {
      ok: false,
      error: "This schedule has not fired yet, so there is nothing to stop.",
    };
  }
  // Idempotent: a second press on an already-stopped schedule is a no-op rather
  // than a refusal, so a double-click cannot produce an error the reader has to
  // interpret.
  if (trigger.stoppedAt) return { ok: true };

  // THE STAMP GOES DOWN FIRST, AND THAT ORDER IS THE PROTOCOL (cinatra#2972,
  // codex round 2). Cancelling the scheduler first and then writing would leave,
  // on a failed write, a row that still reads ARMED and EDITABLE with no
  // scheduler behind it — a schedule the person is told is live and that can
  // never fire. Stamping first inverts the failure: what survives a crash is a
  // row that reads STOPPED with a scheduler that may still tick, and the fire
  // path refuses a stopped row and unschedules the orphan on that tick. One
  // order strands a lie, the other strands something that repairs itself.
  //
  // A FAILED STAMP IS A REFUSAL, NOT A THROW — this function answers with a
  // result like every other operation in this module. Nothing has been written
  // and the scheduler is untouched, so the schedule is exactly as the reader
  // last saw it and pressing again is safe.
  // BOTH STEPS UNDER THE CLAIM (cinatra#2981) — the stamp AND the cancel.
  //
  // WHAT THE CLAIM CHANGES HERE is not the stamp (a single UPDATE was always
  // atomic) but its RELATION to everything else: while it is held, no save can
  // be mid-replacement and no tick can be mid-fire, so the stamp cannot land in
  // the middle of another writer's decision and be overwritten by the rest of
  // it. It also means the cancel names the scheduler that is live NOW — a save
  // that won the claim just before this one installed a new `job_scheduler_id`,
  // and cancelling the id from the pre-claim snapshot would have left that one
  // ticking.
  //
  // ELIGIBILITY IS STILL THE PRE-CLAIM SNAPSHOT'S, DELIBERATELY. The recurring
  // and has-fired-once rulings above belong to the schedule the person was
  // looking at when they pressed the control. A save that switches the kind to
  // one-off while this stop waits for the claim must not turn their stop into a
  // refusal — that is precisely the shape that used to leave a stopped-and-armed
  // one-off behind. What the claimed read decides is only what cannot be decided
  // earlier: whether somebody already stopped it, and which scheduler to cancel.
  //
  // THE STAMP STILL GOES DOWN BEFORE THE CANCEL, and that order is still the
  // protocol (cinatra#2972). Cancelling first and then writing
  // would leave, on a failed write, a row that reads ARMED and EDITABLE with no
  // scheduler behind it — a schedule the person is told is live and that can
  // never fire. Stamping first inverts the failure: what survives is a row that
  // reads STOPPED with a scheduler that may still tick, and the fire path
  // refuses a stopped row and unschedules the orphan on that tick.
  //
  // A FAILED STAMP IS A REFUSAL, NOT A THROW — this function answers with a
  // result like every other operation in this module. Nothing has been written
  // and the scheduler is untouched, so the schedule is exactly as the reader
  // last saw it and pressing again is safe.
  try {
    await withTriggerClaim(args.runId, async (live) => {
      // Idempotent, re-asked on the claimed read: a second press that queued
      // behind the first is a no-op rather than a second stamp and a second
      // cancel.
      if (live?.stoppedAt) return;
      await stopRunTriggerInDb(args.runId);
      try {
        await cancelTriggerSchedule({
          jobSchedulerId: live?.jobSchedulerId ?? trigger.jobSchedulerId,
          triggerType: live?.triggerType ?? trigger.triggerType,
        });
      } catch (err) {
        // NOT FATAL, because the durable answer is already written. The
        // schedule reads stopped, `setRunTriggerForActor` refuses to change it,
        // and the next tick of the surviving scheduler reads the stamp, refuses
        // to fire and removes itself. Logged loudly so an operator can see the
        // orphan before its next tick does.
        console.error(
          "[stopRecurringTriggerForActor] the schedule is marked stopped but its scheduler would not cancel — the next tick will refuse and unschedule it",
          args.runId,
          err,
        );
      }
    });
  } catch (err) {
    if (err instanceof TriggerClaimUnavailableError) {
      // Another writer held the claim longer than this call would wait. NOTHING
      // was written and the scheduler is untouched, so the schedule is exactly
      // as the reader last saw it and pressing again is safe.
      console.warn(
        "[stopRecurringTriggerForActor] the trigger claim was not available — the schedule is unchanged",
        args.runId,
      );
      return { ok: false, error: SAVE_SCHEDULE_REFUSALS.busy };
    }
    console.error(
      "[stopRecurringTriggerForActor] the stop could not be recorded — the schedule is unchanged",
      args.runId,
      err,
    );
    return { ok: false, error: "That didn\u2019t go through. Try again." };
  }

  // The mirrored PM work item is unscheduled for the same reason the delete
  // path unschedules it: no further run will start from this schedule. Fail-open
  // — the local schedule is already stopped, so a PM outage must never fail
  // this call.
  await deleteRunTriggerPmTask({ runId: args.runId }).catch((err) => {
    console.warn(
      "[stopRecurringTriggerForActor] PM unschedule failed (the schedule is already stopped) for run",
      args.runId,
      err,
    );
  });

  return { ok: true };
}

// ---------------------------------------------------------------------------
// SAVE CHANGES — re-arm an already-armed trigger from the card's own rows
// (cinatra#2788, epic #2784 S9d; plan (A) §7.2 and §7.4 as-designed step 6).
//
// THE PLAN'S WORDS: "the same card, with the same option rows, now shows the
// armed schedule; to change it you return to the card, change the rows and
// press **Save changes**, which re-arms the trigger" — and, in the interaction
// sequence, "change the rows and press **Save changes** → **End state:
// re-armed**".
//
// THIS IS NOT A SECOND ARMING PATH. Everything below the refusals delegates to
// `setRunTriggerForActor`, the one function that validates a cron, cancels the
// prior scheduler once the replacement stands, persists the row and moves
// the run's status. What this frame adds is the three refusals a RE-arm has and
// a first arm does not:
//
//   · IDENTITY. `setRunTriggerForActor` already re-checks owner-or-admin on the
//     actor it is handed; this frame reads the run first so it can refuse a run
//     that no longer exists with a sentence rather than a throw, and so the
//     other two refusals are decided against the same snapshot.
//   · A ONE-OFF THAT HAS ALREADY FIRED. A single delayed job that has run is
//     not a schedule any more. Re-arming it would quietly produce a SECOND run
//     from a control whose whole promise is "change this one".
//   · A RELEASED TRIGGER. The gate is open and the held steps are already
//     eligible; there is nothing left to hold back on a new schedule.
//
// RECURRING CHANGES APPLY TO FUTURE TICKS ONLY, and that is a property of the
// delegation rather than a rule written here: a recurring tick CLONES the run it
// was armed from and starts the copy (`trigger-release-job`), so ticks that have
// already fired are separate runs that this call does not touch, and the only
// thing replaced is the scheduler that decides the NEXT one. `setRunTriggerForActor`
// writes the row with the new job's id, and a tick starts nothing unless the row names
// its job, so no tick is ever fired by both.
//
// SWITCHING TO "RUN RIGHT AFTER SETUP" IS REFUSED, deliberately. That row is not
// a schedule — arming it dispatches the run at once — so accepting it here would
// make Save changes an undocumented Run now, on a card that (in a
// conversation) deliberately carries neither Cancel schedule nor Run now.
// ---------------------------------------------------------------------------

/** §VI's closed selection vocabulary, as this module sees it. Mirrors
 *  `ProposedSchedule` in the protocol package; typed structurally rather than
 *  imported so the trigger service keeps no edge onto the view layer. */
export type SavedScheduleSelection =
  | { kind: "immediate" }
  | { kind: "scheduled"; runAt: string; timezone: string }
  | { kind: "recurring"; selection: RecurringConfig; timezone: string };

export type UpdateTriggerScheduleArgs = {
  runId: string;
  schedule: SavedScheduleSelection;
};

export type UpdateTriggerScheduleResult =
  | { ok: true; runId: string }
  | { ok: false; error: string };

/** What the card says when the schedule can no longer be changed. ONE
 *  definition, in a leaf both the server and the card can import — see the note
 *  atop `save-schedule-refusals.ts`. Re-exported here so every reader that
 *  already names it through this module keeps its import. */
export { SAVE_SCHEDULE_REFUSALS } from "./trigger-recurrence";

/**
 * THE SAVE GUARD, in ONE place (cinatra#2788).
 *
 * `updateRunTriggerScheduleForActor` asks this before it delegates, and asks it
 * AGAIN — through the strictness hook — against the row the setter itself reads
 * under the claim. Two call sites, one function, so the pre-check
 * and the re-check can never drift into disagreeing about what "still
 * changeable" means.
 */
function saveScheduleGuardRefusal(trigger: TriggerRecord | null): string | null {
  if (!trigger) return SAVE_SCHEDULE_REFUSALS.noTrigger;
  // A STOPPED SCHEDULE IS OVER (cinatra#2972). Plan (A) §7.2 as amended
  // 2026-08-25: **Cancel schedule** "stops the recurring schedule and then
  // makes the scheduler non-editable".
  //
  // ASKED HERE RATHER THAN ONLY IN THE PRE-CHECK, and that placement is the
  // point: this function is also the setter's `reverify` hook, run against the
  // row the cancel and the upsert are about to act on. A Save that starts
  // before a Cancel lands would otherwise re-arm the schedule the person had
  // just stopped — the config upsert writes `enabled` back to true — and the
  // pre-check alone could not see it.
  if (trigger.stoppedAt) return SAVE_SCHEDULE_REFUSALS.stopped;
  // A RELEASED trigger's gate is open — but only a ONE-OFF or an IMMEDIATE
  // trigger can be released in the sense that ends its schedule. A recurring
  // tick opens the COPY's gate, never this run's, so a recurring row's
  // `releasedAt` says nothing about whether the schedule is still live:
  // refusing on it here would contradict `canSaveInstalled`, which plan (A)
  // §7.2 as amended 2026-08-25 requires to stay TRUE for a fired recurring
  // schedule ("keeps its scheduler editable … a change applies to its future
  // runs"). The card and the server read one rule (cinatra#2972).
  if (trigger.triggerType !== "recurring" && trigger.releasedAt) {
    return SAVE_SCHEDULE_REFUSALS.released;
  }
  // A one-off whose moment has passed has fired (or is firing).
  if (
    trigger.triggerType === "scheduled" &&
    (!trigger.scheduledAt || trigger.scheduledAt.getTime() <= Date.now())
  ) {
    return SAVE_SCHEDULE_REFUSALS.firedOneOff;
  }
  return null;
}

/**
 * WHY THIS ARMED SCHEDULE CANNOT BE CHANGED RIGHT NOW — in words, for a surface
 * that has to say it (cinatra#2934, the armed-trigger tab's window).
 *
 * NOT A SECOND PREDICATE, AND THAT IS THE WHOLE POINT. It is the guard above —
 * the one function `updateRunTriggerScheduleForActor` asks before it delegates
 * and again inside the setter — plus the ONE state that guard deliberately
 * leaves alone: a trigger still arming, which **Save changes** is withheld for
 * (`canSaveInstalled`) while the write is still granted. So the window's answer
 * and the write's answer are the same answer, and the parity is pinned by a
 * table test rather than by two functions agreeing on purpose.
 *
 * `null` means "this schedule can still be changed" — the same reading
 * `canSaveInstalled` returns `true` for.
 */
export function saveScheduleRefusalFor(input: {
  readonly trigger: TriggerRecord | null;
  readonly arming: boolean;
}): string | null {
  if (input.arming) return SAVE_SCHEDULE_REFUSALS.arming;
  return saveScheduleGuardRefusal(input.trigger);
}

/** The status a run waits for its schedule CHOICE in (cinatra#3044) — the one
 *  state the conversation's pending card is ever drawn for. */
const SCHEDULE_PENDING_STATUS = "pending_trigger";

// ---------------------------------------------------------------------------
// armRunScheduleForActor — the schedule a WAITING run is given (cinatra#3044)
// ---------------------------------------------------------------------------
//
// NOT A SECOND ARMING PATH, and the difference from its neighbour above is the
// whole of it. `updateRunTriggerScheduleForActor` REPLACES a schedule the reader
// is already looking at, so it carries the save guard and refuses "Run right
// after setup". This one is the FIRST answer to "When should this run?" for a
// run that is parked at its schedule step with nothing armed — the same question
// the run page's own scheduling step submits, and every row it offers is a legal
// answer, `immediate` included.
//
// IT MAPS AND DELEGATES, AND NOTHING ELSE. §VI's closed selections become the
// arguments `setRunTriggerForActor` already takes, and that one call keeps every
// refusal it speaks: ownership, the terminal-run gate, the in-flight-wait gate,
// the configuration-needs gate, cron validation, and the transition ladder that
// dispatches an immediate row or arms a future one. There is no second ladder
// here to drift from it.
//
// WHY THE MAPPING LIVES HERE rather than at the card: `buildCron` is this
// package's, the argument shape is this module's, and the card's whole rule is
// that it "implements none of them — each op is handed to the canonical path
// that already owns it".
export const ARM_SCHEDULE_REFUSALS = {
  /** The run is no longer waiting to be given a schedule. Reader-facing: it
   *  names the state and leaves them somewhere real. */
  movedOn:
    "This run is no longer waiting for a schedule — it has already moved on. Start a new run to schedule it again.",
} as const;

/**
 * THE SENTINEL FOR "THE QUESTION WAS ALREADY ANSWERED", which never reaches a
 * reader: this call turns it into a SUCCESS, because a second press on the same
 * question has the same true answer as the first. It is a namespaced token
 * rather than a sentence so it can never be mistaken for reader copy, and it
 * travels back out of `setRunTriggerForActor` through the caller's own
 * `reverify` hook — i.e. through the trigger CLAIM, which is what makes the
 * answer serialized rather than a snapshot.
 */
const ALREADY_ANSWERED = "cinatra:schedule-already-answered";

export type ArmRunScheduleResult =
  | {
      ok: true;
      runId: string;
      /** The schedule was already set — this call wrote nothing. */
      alreadyArmed: boolean;
    }
  | { ok: false; error: string };

export async function armRunScheduleForActor(
  actor: TriggerActorContext,
  args: UpdateTriggerScheduleArgs,
): Promise<ArmRunScheduleResult> {
  if (!actor.userId) return { ok: false, error: "unauthorized" };

  // THE RUN MUST STILL BE WAITING (a convergence finding). The card resolved the
  // run as waiting some time ago and everything since is asynchronous, so a Stop
  // — or a schedule the run page's own step armed — can land in the gap. Without
  // this read a `scheduled` request would sail past `setRunTriggerForActor`'s
  // terminal-run gate, which applies to `immediate` alone, and install a live
  // future scheduler on a run that is over. (A one-off time is refused there too
  // since cinatra#6981; a recurring schedule still is not.)
  //
  // THIS READ IS THE CHEAP REFUSAL, NOT THE BOUNDARY. It answers before any
  // write for the ordinary case — the reader pressed Confirm on a card that had
  // gone stale minutes ago — and it is where ownership is decided. The BOUNDARY
  // is the same question re-asked inside the trigger claim below, against the
  // read the cancel and the upsert act on.
  const run = await readAgentRunById(args.runId);
  if (!run) return { ok: false, error: "run not found" };
  if (!isOwnerOrAdmin(actor, run.runBy ?? null)) {
    return { ok: false, error: "forbidden" };
  }
  if (run.status !== SCHEDULE_PENDING_STATUS) {
    return { ok: false, error: ARM_SCHEDULE_REFUSALS.movedOn };
  }

  const error = scheduleRefusal(args.schedule);
  if (error) return { ok: false, error };

  // BOTH REMAINING QUESTIONS ARE ASKED INSIDE THE CLAIM, AND NOWHERE ELSE
  // (a second convergence round).
  //
  // THE QUESTION IS ASKED ONCE. A second press — a retry, a double click, a
  // second tab — must not REPLACE the schedule the first press set: this call is
  // the FIRST answer, and a replacement is what
  // `updateRunTriggerScheduleForActor` is for. Without this the second press
  // cancelled the live scheduler and installed its own, reporting a plain
  // success, so two presses on two different rows silently kept the last one.
  //
  // AND IT IS ASKED ON THE CLAIMED READ ONLY. The claim serializes the two presses, so
  // the second one reads what the first actually left, and not a change in the making.
  //
  // THE RUN MUST STILL BE WAITING, asked here for the same reason. The read at
  // the top of this function is a courtesy that refuses early and cheaply; a Stop
  // landing after it would otherwise sail past `setRunTriggerForActor`'s
  // terminal-run gate, which applies to `immediate` alone, and install a live
  // future scheduler on a run that is over.
  //
  // A STOP CAN STILL LAND AFTER THIS RE-ASK: it takes no trigger claim. The setter then
  // finds the run moved when it settles the status, before the row is written, and
  // refuses the change (THE ORDER OF EVERY CHANGE above).
  const strictness: SetTriggerReplaceStrictness = {
    reverify: async (existing) => {
      if (existing) return ALREADY_ANSWERED;
      const live = await readAgentRunById(args.runId).catch(() => null);
      // A read that cannot answer refuses: not arming is recoverable — the
      // person presses again — and arming a run that is over is not.
      if (!live || live.status !== SCHEDULE_PENDING_STATUS) {
        return ARM_SCHEDULE_REFUSALS.movedOn;
      }
      return null;
    },
  };

  const result =
    args.schedule.kind === "immediate"
      ? await setRunTriggerForActor(
          actor,
          { runId: args.runId, triggerType: "immediate" },
          strictness,
        )
      : args.schedule.kind === "scheduled"
        ? await setRunTriggerForActor(
            actor,
            {
              runId: args.runId,
              triggerType: "scheduled",
              scheduledAt: args.schedule.runAt,
              timezone: args.schedule.timezone,
            },
            strictness,
          )
        : await setRunTriggerForActor(
            actor,
            {
              runId: args.runId,
              triggerType: "recurring",
              cronExpression: buildCron(args.schedule.selection),
              timezone: args.schedule.timezone,
            },
            strictness,
          );
  if (result.ok) return { ok: true, runId: args.runId, alreadyArmed: false };
  // The claim answered what the snapshot could not: somebody else got there
  // first. That is the same true answer as the first press's, not a failure.
  if (result.error === ALREADY_ANSWERED) {
    return { ok: true, runId: args.runId, alreadyArmed: true };
  }
  return { ok: false, error: result.error };
}

/**
 * A save from the form never replaces a schedule the form cannot show. The card
 * reads the stored text itself, so that reading must build the schedule that runs.
 */
export async function formSaveRefusal(trigger: TriggerRecord | null): Promise<string | null> {
  const refusal = saveScheduleGuardRefusal(trigger);
  if (refusal || trigger?.triggerType !== "recurring" || !trigger.cronExpression) return refusal;
  const parser = await resolveCronParser();
  const runs = parser && formCron(trigger.cronExpression, parser);
  const shown = parseCronToRecurring(trigger.cronExpression);
  return runs && shown && buildCron({ ...DEFAULT_RECURRING_CONFIG, ...shown }) === runs
    ? null
    : SAVE_SCHEDULE_REFUSALS.unsupported;
}

export async function updateRunTriggerScheduleForActor(
  actor: TriggerActorContext,
  args: UpdateTriggerScheduleArgs,
): Promise<UpdateTriggerScheduleResult> {
  if (!actor.userId) return { ok: false, error: "unauthorized" };

  const run = await readAgentRunById(args.runId);
  if (!run) return { ok: false, error: "run not found" };
  if (!isOwnerOrAdmin(actor, run.runBy ?? null)) {
    return { ok: false, error: "forbidden" };
  }

  // Refused BEFORE any write, so the prior scheduler is never cancelled on the
  // way to a refusal. This read is a SNAPSHOT: the authoritative re-ask happens
  // inside the setter, against the row the cancel and the upsert act on.
  const existing = await readRunTriggerByRunId(args.runId);
  const guardRefusal = await formSaveRefusal(existing);
  if (guardRefusal) return { ok: false, error: guardRefusal };
  if (args.schedule.kind === "immediate") {
    return { ok: false, error: SAVE_SCHEDULE_REFUSALS.immediate };
  }

  const error = scheduleRefusal(args.schedule);
  if (error) return { ok: false, error };

  // The guard above is asked again on the row the setter acts on (cinatra#2788): a release
  // between the snapshot and the write is refused rather than overwritten.
  const strictness: SetTriggerReplaceStrictness = {
    reverify: formSaveRefusal,
  };

  const result =
    args.schedule.kind === "scheduled"
      ? await setRunTriggerForActor(
          actor,
          {
            runId: args.runId,
            triggerType: "scheduled",
            scheduledAt: args.schedule.runAt,
            timezone: args.schedule.timezone,
          },
          strictness,
        )
      : await setRunTriggerForActor(
          actor,
          {
            runId: args.runId,
            triggerType: "recurring",
            cronExpression: buildCron(args.schedule.selection),
            timezone: args.schedule.timezone,
          },
          strictness,
        );

  return result.ok ? { ok: true, runId: args.runId } : { ok: false, error: result.error };
}

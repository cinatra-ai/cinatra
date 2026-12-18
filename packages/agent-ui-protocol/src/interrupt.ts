// ---------------------------------------------------------------------------
// The AG-UI interrupt and resume shape (cinatra#6324).
//
// SOURCE. The draft of AG-UI 1.1, pattern "interrupt-resume"
// (https://docs.ag-ui.com/spec/draft/basic/patterns/interrupt-resume.md) and its
// schema: a run that needs an answer ends with
//   RUN_FINISHED { outcome: { type: "interrupt", interrupts: Interrupt[] } }
// and the next run of the same thread answers in its input with
//   resume: ResumeEntry[]   (one entry per interrupt, status resolved|cancelled).
//
// THE ONE PLACE. Core builds and reads this shape here and nowhere else, so a
// change of the draft before 1.1 is released touches only this module. Core
// sends and reads the shape itself; nothing depends on the AG-UI SDK
// implementing the draft.
//
// WHAT THE DRAFT REQUIRES AND THIS MODULE KEEPS:
//   - an interrupt id is unique within the run (a duplicate is refused when the
//     event is built and when it is read);
//   - an interrupted run is never reported as success (the built event carries
//     no `status: "completed"`);
//   - a resume list covers every interrupt of the run it continues; an
//     uncovered interrupt refuses the whole input ("omission is not
//     abandonment");
//   - an entry that names no interrupt of that run is left out and reported, so
//     the caller can warn;
//   - an interrupt whose `expiresAt` has passed cannot be resolved, only
//     cancelled.
//
// Plain TypeScript, no imports with side effects: safe on client and server.
// ---------------------------------------------------------------------------

import type { RunFinishedEvent } from "./events";

/** The reason of an interrupt that holds a tool call until a person confirms it. */
export const CONFIRMATION_INTERRUPT_REASON = "confirmation";

/** A JSON value other than `null` (the draft's `payload` type). */
export type AgUiJsonValue =
  | string
  | number
  | boolean
  | null
  | AgUiJsonValue[]
  | { [key: string]: AgUiJsonValue };

/** One open question that ended a run (draft `Interrupt`, a closed object). */
export type AgUiInterrupt = {
  id: string;
  /** An open string; core uses `CONFIRMATION_INTERRUPT_REASON` for a held tool call. */
  reason: string;
  message?: string;
  /** The tool call an approval concerns. */
  toolCallId?: string;
  responseSchema?: Record<string, unknown>;
  /** ISO 8601. */
  expiresAt?: string;
  subagentRunId?: string;
  metadata?: Record<string, unknown>;
};

/** The draft `RunFinishedOutcome`: absent means success. */
export type RunFinishedOutcome =
  | { type: "success"; pendingToolCallIds?: string[] }
  | { type: "interrupt"; interrupts: AgUiInterrupt[] }
  | { type: "cancelled" };

/** One answer to an interrupt in the next run's input (draft `ResumeEntry`, a closed object). */
export type AgUiResumeEntry = {
  interruptId: string;
  status: "resolved" | "cancelled";
  payload?: Exclude<AgUiJsonValue, null>;
  metadata?: Record<string, unknown>;
};

const INTERRUPT_KEYS: ReadonlySet<string> = new Set([
  "id",
  "reason",
  "message",
  "toolCallId",
  "responseSchema",
  "expiresAt",
  "subagentRunId",
  "metadata",
]);
const RESUME_ENTRY_KEYS: ReadonlySet<string> = new Set(["interruptId", "status", "payload", "metadata"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(value).every((key) => allowed.has(key));
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function isOptionalRecord(value: unknown): boolean {
  return value === undefined || isPlainRecord(value);
}

/** True for a value a JSON round trip keeps as it is (no undefined, functions, NaN or cycles). */
function isJsonValue(value: unknown, depth = 0): boolean {
  if (depth > 64) return false;
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((item) => isJsonValue(item, depth + 1));
  if (isPlainRecord(value)) return Object.values(value).every((item) => isJsonValue(item, depth + 1));
  return false;
}

function readInterrupt(value: unknown): AgUiInterrupt | null {
  if (!isPlainRecord(value) || !hasOnlyKeys(value, INTERRUPT_KEYS)) return null;
  if (!isNonEmptyString(value.id) || typeof value.reason !== "string") return null;
  if (
    !isOptionalString(value.message) ||
    !isOptionalString(value.toolCallId) ||
    !isOptionalString(value.expiresAt) ||
    !isOptionalString(value.subagentRunId) ||
    !isOptionalRecord(value.responseSchema) ||
    !isOptionalRecord(value.metadata)
  ) {
    return null;
  }
  return value as AgUiInterrupt;
}

/**
 * The interrupt that holds the tool call `toolCallId` until a person confirms
 * it. `id` names the held call on the server; the answer names it back.
 */
export function buildConfirmationInterrupt(input: {
  id: string;
  toolCallId: string;
  message?: string;
  expiresAt?: string;
  metadata?: Record<string, unknown>;
}): AgUiInterrupt {
  if (!isNonEmptyString(input.id)) throw new Error("a confirmation interrupt needs an id");
  if (!isNonEmptyString(input.toolCallId)) {
    throw new Error("a confirmation interrupt needs the id of the tool call it holds");
  }
  return {
    id: input.id,
    reason: CONFIRMATION_INTERRUPT_REASON,
    toolCallId: input.toolCallId,
    ...(input.message !== undefined ? { message: input.message } : {}),
    ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
  };
}

/**
 * The terminal event of a run that stops on open interrupts. At least one
 * interrupt, each id once; never reported as completed.
 */
export function buildInterruptedRunFinished(input: {
  threadId: string;
  runId: string;
  interrupts: readonly AgUiInterrupt[];
  timestamp?: number;
}): RunFinishedEvent {
  if (input.interrupts.length === 0) throw new Error("an interrupted run needs at least one interrupt");
  const ids = new Set(input.interrupts.map((interrupt) => interrupt.id));
  if (ids.size !== input.interrupts.length) throw new Error("interrupt ids must be unique within the run");
  return {
    type: "RUN_FINISHED",
    threadId: input.threadId,
    runId: input.runId,
    outcome: { type: "interrupt", interrupts: [...input.interrupts] },
    ...(input.timestamp !== undefined ? { timestamp: input.timestamp } : {}),
  };
}

/**
 * The interrupts a RUN_FINISHED event ended its run on, or `null` when the
 * event is no interrupted RUN_FINISHED or its outcome does not read.
 */
export function readRunFinishedInterrupts(event: unknown): AgUiInterrupt[] | null {
  if (!isPlainRecord(event) || event.type !== "RUN_FINISHED") return null;
  const outcome = event.outcome;
  if (!isPlainRecord(outcome) || outcome.type !== "interrupt") return null;
  if (!hasOnlyKeys(outcome, new Set(["type", "interrupts"]))) return null;
  if (!Array.isArray(outcome.interrupts) || outcome.interrupts.length === 0) return null;
  const interrupts: AgUiInterrupt[] = [];
  const ids = new Set<string>();
  for (const raw of outcome.interrupts) {
    const interrupt = readInterrupt(raw);
    if (!interrupt || ids.has(interrupt.id)) return null;
    ids.add(interrupt.id);
    interrupts.push(interrupt);
  }
  return interrupts;
}

export type ResumeReadRefusal = "malformed" | "duplicate_entry" | "uncovered_interrupt" | "expired_interrupt";

export type ResumeRead =
  | { ok: true; entries: AgUiResumeEntry[]; unknownInterruptIds: string[] }
  | { ok: false; reason: ResumeReadRefusal };

function readResumeEntry(value: unknown): AgUiResumeEntry | null {
  if (!isPlainRecord(value) || !hasOnlyKeys(value, RESUME_ENTRY_KEYS)) return null;
  if (!isNonEmptyString(value.interruptId)) return null;
  if (value.status !== "resolved" && value.status !== "cancelled") return null;
  if ("payload" in value && (value.payload === null || value.payload === undefined || !isJsonValue(value.payload))) {
    return null;
  }
  if (!isOptionalRecord(value.metadata)) return null;
  return value as AgUiResumeEntry;
}

/**
 * Read the `resume` field of a run input against the interrupts of the run it
 * continues. Refuses the whole input when it is malformed, answers one
 * interrupt twice, leaves an open interrupt unanswered, or resolves an expired
 * one. An entry that names no open interrupt is left out and its id reported.
 */
export function readResumeEntries(
  raw: unknown,
  openInterrupts: readonly AgUiInterrupt[],
  options: { now?: Date } = {},
): ResumeRead {
  if (raw !== undefined && !Array.isArray(raw)) return { ok: false, reason: "malformed" };
  const list = (raw as unknown[] | undefined) ?? [];
  const open = new Map(openInterrupts.map((interrupt) => [interrupt.id, interrupt]));
  const seen = new Set<string>();
  const entries: AgUiResumeEntry[] = [];
  const unknownInterruptIds: string[] = [];
  for (const item of list) {
    const entry = readResumeEntry(item);
    if (!entry) return { ok: false, reason: "malformed" };
    if (seen.has(entry.interruptId)) return { ok: false, reason: "duplicate_entry" };
    seen.add(entry.interruptId);
    if (!open.has(entry.interruptId)) {
      unknownInterruptIds.push(entry.interruptId);
      continue;
    }
    entries.push(entry);
  }
  for (const id of open.keys()) {
    if (!seen.has(id)) return { ok: false, reason: "uncovered_interrupt" };
  }
  const now = (options.now ?? new Date()).getTime();
  for (const entry of entries) {
    if (entry.status !== "resolved") continue;
    const expiresAt = open.get(entry.interruptId)?.expiresAt;
    if (expiresAt === undefined) continue;
    const at = Date.parse(expiresAt);
    // An expiry that does not read is treated as passed: a held call is never
    // released on a date the host cannot check.
    if (!Number.isFinite(at) || at <= now) return { ok: false, reason: "expired_interrupt" };
  }
  return { ok: true, entries, unknownInterruptIds };
}

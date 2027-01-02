import "server-only";

// publish-decision-store (cinatra#4150): one stop in front of a declared publishing step.
// `decide` is the ONE way a row leaves `parked`: one conditional UPDATE in a transaction, so
// one of two concurrent answers wins, and a row it cannot read rolls the answer back. Every
// read error and every unreadable row THROWS: it never reads as "no open decision".
// A decision belongs to one ATTEMPT of its run: the park stamps the run's reset_generation on it (run_generation), and a
// retry's reset raises the run's generation in its compare-and-set (run-transition.ts). Every run-level read below judges
// only the CURRENT attempt's rows (run_generation = the run's reset_generation), so a closed decision of an earlier
// attempt never holds, labels or stops a later one.

import { createHash, randomUUID } from "node:crypto";
import { types } from "node:util";
import { rowsOf } from "@cinatra-ai/org-write-kernel";
import { and, asc, desc, eq, getTableColumns, gt, inArray, isNull, sql } from "drizzle-orm";

import { pgSchema, text } from "drizzle-orm/pg-core";

import { normalizeReviewTargets, type ArtifactReviewTarget } from "@/lib/artifacts/artifact-review-target";

import { db } from "./db";
import { publishRowTargets } from "./declared-review-pause";
import {
  isPublishRowDeclaration,
  isPublishRowInput,
  publishDecisionCardRows,
  PUBLISH_DECISION_MAX_NOTE_LENGTH,
  PUBLISH_LIST_ROW_ITEMS_MAX,
  PUBLISH_ROW_INPUT_MAX,
  publishRowKind,
  publishTargetsAt,
  type PublishItemVersions,
  type PublishRowDeclaration,
} from "./publish-decision-card";
import { agentRunOutwardActionPolicies, agentRunPublishDecisions, agentRuns } from "./schema";
import type { SendFence } from "./run-status";
import { sendFenceLost, SendFenceLostError, sendFenceHolds } from "./run-send-fence";

/** A decision of the run's current attempt: its run_generation equals the run's reset_generation, read in the same
 *  statement. A row with NO generation (written by code older than the column, e.g. an old node during a rolling deploy)
 *  is always current, so it always holds (fail closed); the reset that ends its attempt stamps it. False, never null,
 *  when the run row is gone. Exported so every reader of a run's decisions judges the attempt by this one predicate. */
export const CURRENT_ATTEMPT = sql<boolean>`coalesce(coalesce(${agentRunPublishDecisions.runGeneration}, (select attempt_run.reset_generation from ${agentRuns} attempt_run where attempt_run.id = ${agentRunPublishDecisions.runId})) = (select attempt_run.reset_generation from ${agentRuns} attempt_run where attempt_run.id = ${agentRunPublishDecisions.runId}), false)`;

/** The generation of the run a decision belongs to, read in the same statement as CURRENT_ATTEMPT: the attempt of a
 *  current decision, also of one that has no generation of its own. */
export const ATTEMPT_GENERATION = sql<number>`(select attempt_run.reset_generation from ${agentRuns} attempt_run where attempt_run.id = ${agentRunPublishDecisions.runId})`;

export const PUBLISH_DECISION_STATUSES = ["parked", "released", "declined", "expired", "run_ended"] as const;
export type PublishDecisionStatus = (typeof PUBLISH_DECISION_STATUSES)[number];
export type PublishDecisionOutcome = Exclude<PublishDecisionStatus, "parked">;

export const PUBLISH_DECISION_MAX_DUE_PAGE = 1000;
// Caps. Text is stored as given, never trimmed: an id is matched by equality.
export const PUBLISH_DECISION_MAX_ID_LENGTH = 256;
export { PUBLISH_DECISION_MAX_NOTE_LENGTH };
export const PUBLISH_DECISION_MAX_SURFACED_BYTES = 64 * 1024;
/** The most rows one declaration may hold, and the longest label or input name in one. */
export const PUBLISH_DECISION_MAX_DECLARED_ROWS = 32;
export const PUBLISH_DECISION_MAX_DECLARED_TEXT = PUBLISH_ROW_INPUT_MAX;

/** One row the template declared for a publishing node: the pack's label over one of the node's inputs, in one of the
 *  shapes the compiler writes (a text row, a list row with its columns, or an artifacts row; publish-decision-card.ts). */
export type PublishDeclaredRow = PublishRowDeclaration;

export class PublishDecisionError extends Error {
  readonly code: "invalid-input" | "invalid-transition" | "malformed-row" | "not-found" | "conflict" | "stale-attempt";
  constructor(code: PublishDecisionError["code"], message: string) {
    super(message);
    this.name = "PublishDecisionError";
    this.code = code;
  }
}

export interface PublishDecisionRow {
  id: string;
  orgId: string | null;
  runId: string;
  nodeId: string;
  gateTaskId: string;
  a2aContextId: string | null;
  status: PublishDecisionStatus;
  surfacedValues: Record<string, unknown>;
  /** Rows recorded from the dispatched plan, or null if absent. */
  declaredRows: PublishDeclaredRow[] | null;
  /** The run's reset generation at the park; -1 = an ended attempt; null = a row older than the column (read as 0). */
  runGeneration: number | null;
  /** The run's pause generation at which the Allow released this row (written in the releasing UPDATE); null = not
   *  released, or released by code older than the column. */
  releasedPauseGeneration: number | null;
  /** cinatra#5649: the rule of the review fence the release passed on (written in the releasing UPDATE, never changed
   *  afterwards): `own_review` or `earlier_reviews`; null = not released, or released by code older than the column,
   *  so it cannot establish an own-review release. Absent on a row read without the column. */
  releaseBasis?: PublishReleaseBasis | null;
  /** cinatra#7468: the recorded items the card showed at another revision when it was allowed, {recorded revision id:
   *  shown revision id}, written in the releasing UPDATE and never changed; null = every item was allowed at its recorded
   *  revision, or not released. Absent on a row read without the column. */
  releasedItems?: PublishItemVersions | null;
  /** cinatra#6469: the leg of the run that stopped for held calls. Only the decision of such a stop has it. */
  heldCallsLeg?: number;
  decidedBy: string | null;
  decidedAt: Date | null;
  decisionNote: string | null;
  createdAt: Date;
  /** null: no expiry. Every decision written since the maintainer decision of 2026-12-19 (cinatra#6437) has none (it is
   *  stored as `infinity`, the column being NOT NULL): it waits for a person without end. An older row may still carry
   *  the time its former 24-hour expiry named; nothing reads it. */
  expiresAt: Date | null;
}

/** cinatra#5649: the two rules of the review fence a release can pass on (publish-decision-actions.ts reviewFenceBasis). */
export type PublishReleaseBasis = "own_review" | "earlier_reviews";
export const PUBLISH_RELEASE_BASES: readonly PublishReleaseBasis[] = ["own_review", "earlier_reviews"];

type StoredRow = typeof agentRunPublishDecisions.$inferSelect;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStatus(value: unknown): value is PublishDecisionStatus {
  return (PUBLISH_DECISION_STATUSES as readonly unknown[]).includes(value);
}

/** cinatra#7468: the stored `released_items` text; undefined on a row read without the column. */
export function decodeReleasedItems(stored: unknown): PublishItemVersions | null | undefined {
  if (stored === null || stored === undefined) return stored;
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(stored as string);
  } catch { /* reported below */ }
  if (!isPlainObject(parsed) || !Object.values(parsed).every((id) => typeof id === "string" && id.length > 0)) {
    throw new PublishDecisionError("malformed-row", "a stored decision has unreadable released items");
  }
  return parsed as PublishItemVersions;
}

/** A stored row this module cannot read is an error, never a quiet default. Errors name no id or value. */
function deserialize(row: StoredRow): PublishDecisionRow {
  if (!isStatus(row.status)) throw new PublishDecisionError("malformed-row", "a stored decision has an unknown status");
  let surfacedValues: unknown = null;
  try {
    surfacedValues = JSON.parse(row.surfacedValues);
  } catch { /* reported below, with every other shape this module cannot read */ }
  if (!isPlainObject(surfacedValues)) {
    throw new PublishDecisionError("malformed-row", "a stored decision has unreadable surfaced values");
  }
  let declaredRows: PublishDeclaredRow[] | null = null;
  if (row.declaredRows !== null && row.declaredRows !== undefined) {
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(row.declaredRows);
    } catch { /* reported below */ }
    declaredRows = declaredRowsOf(parsed);
    if (declaredRows === null) throw new PublishDecisionError("malformed-row", "a stored decision has unreadable declared rows");
  }
  const releasedPauseGeneration = row.releasedPauseGeneration ?? null;
  if (releasedPauseGeneration !== null && (!Number.isSafeInteger(releasedPauseGeneration) || releasedPauseGeneration < 0)) {
    throw new PublishDecisionError("malformed-row", "a stored decision has an unreadable released pause generation");
  }
  // cinatra#5649: a release basis this module does not know is never read as either rule.
  const releaseBasis = (row as { releaseBasis?: unknown }).releaseBasis;
  if (releaseBasis !== undefined && releaseBasis !== null && !(PUBLISH_RELEASE_BASES as readonly unknown[]).includes(releaseBasis)) {
    throw new PublishDecisionError("malformed-row", "a stored decision has an unreadable release basis");
  }
  const releasedItems = decodeReleasedItems((row as { releasedItems?: unknown }).releasedItems);
  // The count of publishing calls in flight is the call check's own state (claimPublishCall), never part of the record.
  // The release basis is read as one of its two values (checked above); a row read without the column carries none.
  // cinatra#5983: the first call's time is not part of the record either: nothing reads it yet.
  // cinatra#6469: only the decision of a stop for held calls names a leg.
  const { callsInFlight: _inFlight, releaseBasis: _basis, releasedItems: _items, firstCallAt: _firstCall, heldCallsLeg, ...record } = row;
  // cinatra#6437: a stored `infinity` (no expiry) reads as an invalid Date from the driver; it is answered as null.
  const expiresAt = record.expiresAt instanceof Date && Number.isFinite(record.expiresAt.getTime()) ? record.expiresAt : null;
  return { ...record, expiresAt, status: row.status, surfacedValues, declaredRows, runGeneration: row.runGeneration ?? null, releasedPauseGeneration,
    ...(releaseBasis !== undefined ? { releaseBasis: releaseBasis as PublishReleaseBasis | null } : {}),
    ...(releasedItems !== undefined ? { releasedItems } : {}),
    ...(typeof heldCallsLeg === "number" ? { heldCallsLeg } : {}) };
}

/** The store's own decoder of a stored row, for a reader that selects the row itself (for example under a row lock in
 *  its own transaction): throws a malformed-row PublishDecisionError for every row this module cannot read. */
export const decodeStoredPublishDecision: (row: StoredRow) => PublishDecisionRow = deserialize;

/** A declaration as plain rows in a shape the compiler writes (isPublishRowDeclaration: a text, list or artifacts row),
 *  each label and input within the caps; null for any other shape. A row is copied field by field, so the stored text
 *  holds only the fields its shape names. */
function declaredRowsOf(value: unknown): PublishDeclaredRow[] | null {
  if (!Array.isArray(value) || value.length > PUBLISH_DECISION_MAX_DECLARED_ROWS) return null;
  const rows: PublishDeclaredRow[] = [];
  for (const row of value as unknown[]) {
    if (!isPlainObject(row) || !isPublishRowDeclaration(row)) return null;
    const { label, input } = row;
    if (label.length === 0 || label.length > PUBLISH_DECISION_MAX_DECLARED_TEXT || !isPublishRowInput(input)) return null;
    if (row.kind === "list") {
      rows.push({ kind: "list", label, input, columns: row.columns.map(({ label: l, field }) => ({ label: l, field })) });
    } else if (row.kind === "artifacts") {
      rows.push({ kind: "artifacts", label, input });
    } else {
      rows.push({ label, input });
    }
  }
  return rows;
}

export const PUBLISH_DECISION_MAX_SURFACED_DEPTH = 64;

const OWN_REFUSALS = new WeakSet<object>(); // the refusals plainJson raises; the catch below passes only these
/** Copies surfaced values as plain data, each own property read once through its descriptor (no getter runs), and refuses
 *  every value JSON would drop, change or fail on, -0 and proxies included, so the stored text reads back as the same object. */
function plainJson(value: unknown, depth: number, open: Set<object>): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value) && !Object.is(value, -0)) return value;
  const refuse = (why: string) => { const error = new PublishDecisionError("invalid-input", `surfacedValues ${why}`); OWN_REFUSALS.add(error); return error; };
  if (typeof value !== "object") throw refuse("must hold only strings, finite numbers other than -0, booleans, null, arrays and plain objects");
  if (types.isProxy(value)) throw refuse("must not hold a proxy");
  if (open.has(value)) throw refuse("must not contain itself");
  if (depth > PUBLISH_DECISION_MAX_SURFACED_DEPTH) throw refuse(`must nest at most ${PUBLISH_DECISION_MAX_SURFACED_DEPTH} levels`);
  const array = Array.isArray(value);
  const proto: unknown = Object.getPrototypeOf(value); // checked before the `in` test below, so no trap in a prototype runs
  if (array ? proto !== Array.prototype || Object.getPrototypeOf(Array.prototype) !== Object.prototype : proto !== Object.prototype && proto !== null) throw refuse("must hold only plain objects and arrays");
  const keys = Reflect.ownKeys(value).filter((key) => !(array && key === "length")); // an array's own "length"
  const props = keys.map((key) => Reflect.getOwnPropertyDescriptor(value, key));
  if ("toJSON" in value || (array && keys.length !== (value as unknown[]).length)
    || keys.some((key, i) => typeof key !== "string" || (array && key !== String(i)) || !props[i]?.enumerable || !("value" in props[i]!))) {
    throw refuse("must hold only plain objects and dense arrays of data properties, with no toJSON, getter, symbol or hidden keys");
  }
  open.add(value);
  const copy: object = array ? [] : {};
  keys.forEach((key, i) => Object.defineProperty(copy, key, { value: plainJson(props[i]!.value, depth + 1, open), enumerable: true, writable: true, configurable: true }));
  open.delete(value);
  return copy;
}

function requireText(value: unknown, name: string, max = PUBLISH_DECISION_MAX_ID_LENGTH): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > max) {
    throw new PublishDecisionError("invalid-input", `${name} must be a non-empty string of at most ${max} characters`);
  }
  return value;
}

const optionalText = (value: unknown, name: string): string | null => (value === null ? null : requireText(value, name));

export interface InsertParkedDecisionInput {
  orgId: string | null;
  runId: string;
  nodeId: string;
  gateTaskId: string;
  a2aContextId: string | null;
  surfacedValues: Record<string, unknown>;
  /** The rows the dispatched plan declares for this node, kept with the decision; null or absent = not recorded. */
  declaredRows?: ReadonlyArray<PublishDeclaredRow> | null;
  /** cinatra#6469: given only for a stop for the calls an AI step left for a person: the leg of the run that stopped. */
  heldCallsLeg?: number;
  /** cinatra#4762: the reset generation of the attempt that reached the stop. The insert lands only while the run is at
   *  it and held at a gate (running or pending_approval), checked under a share lock on the run row in the insert's own
   *  transaction, so a retry's reset cannot land between the check and the insert. A stale attempt inserts nothing and
   *  throws `stale-attempt`. Absent: the run's generation is read in the insert, as before. */
  attemptGeneration?: number;
  /** cinatra#5983: a stop reached in a sender's reply is recorded only while the run still holds that sender's token,
   *  checked under the same share lock in the insert's own transaction. A lost token inserts nothing and throws
   *  SendFenceLostError. */
  sendFence?: SendFence;
}

export interface InsertParkedDecisionResult {
  /** False when this stop already had a row, whatever its status; `decision` is that row, unchanged. */
  inserted: boolean;
  /** The row belongs to the run's current attempt: a new row stamped while the run was held at a gate (running or
   *  pending_approval), or an existing row of the current generation. */
  current: boolean;
  decision: PublishDecisionRow;
}

/** `executor`: a transaction to write in (the move of the run, cinatra#6469); the write then runs in a savepoint of it. */
export async function insertParkedDecision(
  input: InsertParkedDecisionInput,
  executor: Pick<typeof db, "insert" | "select" | "transaction"> = db,
): Promise<InsertParkedDecisionResult> {
  const runId = requireText(input.runId, "runId");
  const nodeId = requireText(input.nodeId, "nodeId");
  const gateTaskId = requireText(input.gateTaskId, "gateTaskId");
  const orgId = optionalText(input.orgId, "orgId");
  const a2aContextId = optionalText(input.a2aContextId, "a2aContextId");
  const top: unknown = input.surfacedValues;
  let surfaced: string | null = null;
  try { // only the refusals plainJson raises pass; any other failure becomes the typed error, with no value text
    if (typeof top === "object" && top !== null && (types.isProxy(top) || !Array.isArray(top))) surfaced = JSON.stringify(plainJson(top, 1, new Set()));
  } catch (error) {
    throw OWN_REFUSALS.has(error as object) ? error : new PublishDecisionError("invalid-input", "surfacedValues could not be read as plain data");
  }
  if (surfaced === null || Buffer.byteLength(surfaced, "utf8") > PUBLISH_DECISION_MAX_SURFACED_BYTES) {
    throw new PublishDecisionError("invalid-input", `surfacedValues must be an object of at most ${PUBLISH_DECISION_MAX_SURFACED_BYTES} bytes of JSON`);
  }
  let declared: string | null = null;
  if (input.declaredRows !== undefined && input.declaredRows !== null) {
    const rows = declaredRowsOf(input.declaredRows);
    if (rows === null) {
      throw new PublishDecisionError("invalid-input", `declaredRows must be at most ${PUBLISH_DECISION_MAX_DECLARED_ROWS} rows of a label and an input of at most ${PUBLISH_DECISION_MAX_DECLARED_TEXT} characters`);
    }
    declared = JSON.stringify(rows);
  }
  const attempt = input.attemptGeneration;
  if (attempt !== undefined && !(Number.isSafeInteger(attempt) && attempt >= 0)) {
    throw new PublishDecisionError("invalid-input", "attemptGeneration must be a safe integer >= 0");
  }
  const heldCallsLeg = input.heldCallsLeg;
  if (heldCallsLeg !== undefined && !(Number.isInteger(heldCallsLeg) && heldCallsLeg >= 0 && heldCallsLeg < 2 ** 31)) {
    throw new PublishDecisionError("invalid-input", "heldCallsLeg must be an integer >= 0 that its column can hold");
  }
  const insertVia = (via: Pick<typeof db, "insert">) => via
    .insert(agentRunPublishDecisions)
    .values({
      id: randomUUID(), orgId, runId, nodeId, gateTaskId, a2aContextId, status: "parked", surfacedValues: surfaced,
      declaredRows: declared,
      heldCallsLeg: heldCallsLeg ?? null,
      // cinatra#6469: in a transaction of the caller the time of this statement. That transaction can have begun before the
      // wait for the run's lock, and the newest decision of the run is the one that was written last.
      ...(executor === db ? {} : { createdAt: sql`clock_timestamp()` }),
      // The attempt's generation, checked under the run row's SHARE lock in this transaction; or, with no attempt named,
      // the run's generation read in this statement, only while the run is held at a gate; else -1 (an ended attempt).
      // The read takes a KEY SHARE lock on the run row, held until this statement commits. It conflicts with the FOR
      // UPDATE lock that the consumption of a decision holds for its whole transaction (cinatra#3745), so a new decision
      // of the run commits either before that consumption reads the run's decisions or after the consumption commits;
      // it never commits between the consumption's read and its write. It does not block a plain status update. With an
      // attempt named, the SHARE lock taken before the insert conflicts with that FOR UPDATE lock in the same way.
      runGeneration: attempt ?? sql`coalesce((select case when live_run.status in ('running', 'pending_approval') then live_run.reset_generation end from ${agentRuns} live_run where live_run.id = ${runId} for key share), -1)`,
      // cinatra#6437: no expiry. The decision waits for a person without end, like a review a flow declares. The column
      // is NOT NULL and stays for expiry schedules defined later, so "none" is stored as `infinity`, a time no clock
      // reaches; the read answers null for it.
      expiresAt: sql`'infinity'::timestamptz`,
    })
    .onConflictDoNothing({
      target: [agentRunPublishDecisions.runId, agentRunPublishDecisions.nodeId, agentRunPublishDecisions.gateTaskId],
    })
    .returning();
  const fence = input.sendFence;
  const [row] = attempt === undefined && fence === undefined ? await insertVia(executor) : await executor.transaction(async (tx) => {
    // cinatra#4762: the generation check and the insert share this transaction; the share lock holds off the reset's
    // compare-and-set (an UPDATE of this row) until the insert commits, so a callback of an ended attempt writes no row.
    // cinatra#5983: the same lock holds off a stop or a sweep while the run still holds the sender's token.
    if (fence) {
      const [held] = await tx
        .select({ id: agentRuns.id })
        .from(agentRuns)
        .where(and(eq(agentRuns.id, runId), ...sendFenceHolds(fence)))
        .for("share");
      if (!held) {
        sendFenceLost(runId, fence, "the publish decision");
        throw new SendFenceLostError(runId, "the publish decision");
      }
    }
    if (attempt !== undefined) {
      const [live] = await tx
        .select({ id: agentRuns.id })
        .from(agentRuns)
        .where(and(eq(agentRuns.id, runId), eq(agentRuns.resetGeneration, attempt),
          inArray(agentRuns.status, ["running", "pending_approval"])))
        .for("share");
      if (!live) throw new PublishDecisionError("stale-attempt", "the attempt that reached this stop has ended");
    }
    return insertVia(tx);
  });
  if (row) return { inserted: true, current: row.runGeneration !== null && row.runGeneration >= 0, decision: deserialize(row) };

  const [existing] = await executor
    .select({ ...getTableColumns(agentRunPublishDecisions), current: CURRENT_ATTEMPT })
    .from(agentRunPublishDecisions)
    .where(and(eq(agentRunPublishDecisions.runId, runId), eq(agentRunPublishDecisions.nodeId, nodeId),
      eq(agentRunPublishDecisions.gateTaskId, gateTaskId)))
    .limit(1);
  if (!existing) throw new PublishDecisionError("conflict", "the stop conflicted and has no row");
  const { current, ...stored } = existing;
  return { inserted: false, current: current === true, decision: deserialize(stored) };
}

export interface DecideInput {
  from: "parked";
  /** Never `expired` (cinatra#6437): a decision waits for a person without end, so nothing writes that status any more.
   *  A row an earlier expiry already closed keeps it. */
  to: Exclude<PublishDecisionOutcome, "expired">;
  /** The deciding person for `released` and `declined`; null for `run_ended`, which no person decides. */
  actor: string | null;
  /** Only a decline carries a note. */
  note?: string | null;
  /** Only a release carries it: the run's pause generation the releasing claim holds, stored with the release in the
   *  same UPDATE, so a later read can tell a run still parked at this pause from one that went on. */
  pauseGeneration?: number;
  /** cinatra#5649: only a release carries it: the rule of the review fence the release passed on, read in the same
   *  transaction and stored in the same UPDATE. A release that names none passed on the run's own review. Null: no
   *  review was asked (the calls of an AI step, cinatra#6470). */
  releaseBasis?: PublishReleaseBasis | null;
  /** cinatra#7468: only a release carries it: the moved items the card showed, stored in the same UPDATE. */
  releasedItems?: PublishItemVersions;
  /** Wins only while no newer decision of the same run exists and the row belongs to the run's current attempt, checked in
   *  the same UPDATE: a decision of an ended attempt never stops the attempt a retry started. */
  newestOnly?: boolean;
  /** Wins only while the row belongs to this run, checked in the same UPDATE; a row of another run is not found. */
  ofRun?: string;
}

export type DecideResult =
  | { outcome: "won"; decision: PublishDecisionRow }
  | { outcome: "lost"; currentStatus: PublishDecisionStatus };

/** Refuses every combination the record does not admit, before any write. */
function requireTransition(input: DecideInput): { actor: string | null; note: string | null; pauseGeneration: number | null } {
  if (input.from !== "parked") {
    throw new PublishDecisionError("invalid-transition", "a decision leaves only the parked status");
  }
  if (input.releaseBasis !== undefined) {
    if (input.to !== "released") throw new PublishDecisionError("invalid-transition", "only a release records a release basis");
    if (input.releaseBasis !== null && !PUBLISH_RELEASE_BASES.includes(input.releaseBasis)) {
      throw new PublishDecisionError("invalid-input", "releaseBasis must be own_review or earlier_reviews");
    }
  }
  if (input.releasedItems !== undefined && input.to !== "released") {
    throw new PublishDecisionError("invalid-transition", "only a release records released items");
  }
  const pauseGeneration = input.pauseGeneration ?? null;
  if (pauseGeneration !== null) {
    if (input.to !== "released") throw new PublishDecisionError("invalid-transition", "only a release records a pause generation");
    if (!Number.isSafeInteger(pauseGeneration) || pauseGeneration < 0) {
      throw new PublishDecisionError("invalid-input", "pauseGeneration must be a non-negative safe integer");
    }
  }
  const note = input.note == null ? null : requireText(input.note, "note", PUBLISH_DECISION_MAX_NOTE_LENGTH);
  switch (input.to) {
    case "released":
    case "declined": {
      const actor = requireText(input.actor, "actor");
      if (input.to === "released" && note !== null) {
        throw new PublishDecisionError("invalid-transition", "only a decline carries a note");
      }
      return { actor, note, pauseGeneration };
    }
    case "run_ended":
      if (input.actor !== null || note !== null) {
        throw new PublishDecisionError("invalid-transition", `${input.to} names no person and carries no note`);
      }
      return { actor: null, note: null, pauseGeneration: null };
    default:
      throw new PublishDecisionError("invalid-transition", "unknown decision outcome");
  }
}

/** No newer decision (by created_at, then id) of the same run follows this row. */
const NO_NEWER_DECISION = sql`not exists (select 1 from ${agentRunPublishDecisions} newer where newer.run_id = ${agentRunPublishDecisions.runId} and (newer.created_at, newer.id) > (${agentRunPublishDecisions.createdAt}, ${agentRunPublishDecisions.id}))`;

/** The transaction `withRunRowLock` hands its callback. */
export type RunRowLockTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * cinatra#4762 — runs `fn` in ONE transaction that first takes the run row FOR UPDATE. Every writer of the run's output
 * takes the same row FOR KEY SHARE before its first write (lifecycle-emit.ts producerRunLockOps; the produced-event
 * insert takes it too) and holds it until its transaction ends, and the two lock modes conflict. So while `fn` runs, no
 * output of the run is in flight: each writer that began writing before the lock committed first (its event is
 * visible to every statement of `fn`), and any other waits for this transaction to end before its first write. With
 * the review orchestration switched off no event is written and no writer takes the lock. `run` is the locked row's
 * org, reset generation and status (cinatra#5983: read under the same lock, so a status change, a stop's included,
 * waits for this transaction and is either seen here or comes after it), or null when the run is gone.
 */
export async function withRunRowLock<T>(
  runId: string,
  fn: (tx: RunRowLockTx, run: { orgId: string; resetGeneration: number; status: string } | null) => Promise<T>,
): Promise<T> {
  const id = requireText(runId, "runId");
  return db.transaction(async (tx) => {
    const [run] = await tx
      .select({ orgId: agentRuns.orgId, resetGeneration: agentRuns.resetGeneration, status: agentRuns.status })
      .from(agentRuns)
      .where(eq(agentRuns.id, id))
      .for("update");
    return fn(tx, run ? { orgId: run.orgId, resetGeneration: run.resetGeneration, status: run.status } : null);
  });
}

/** `executor`: a transaction to write in (withRunRowLock's); the write then runs in a savepoint of it. */
export async function decide(id: string, input: DecideInput, executor: Pick<typeof db, "transaction"> = db): Promise<DecideResult> {
  const decisionId = requireText(id, "id");
  const { actor, note, pauseGeneration } = requireTransition(input);
  const ofRun = input.ofRun === undefined ? undefined : eq(agentRunPublishDecisions.runId, requireText(input.ofRun, "ofRun"));

  return executor.transaction(async (tx): Promise<DecideResult> => {
    const [won] = await tx
      .update(agentRunPublishDecisions)
      .set({ status: input.to, decidedBy: actor, decidedAt: sql`now()`, decisionNote: note,
        ...(pauseGeneration !== null ? { releasedPauseGeneration: pauseGeneration } : {}),
        // cinatra#5649: the release's basis, in the releasing UPDATE; written only from `parked`, so never changed.
        ...(input.to === "released" ? { releaseBasis: input.releaseBasis === undefined ? "own_review" : input.releaseBasis } : {}),
        ...(input.releasedItems !== undefined && Object.keys(input.releasedItems).length > 0
          ? { releasedItems: JSON.stringify(input.releasedItems) } : {}) })
      .where(and(eq(agentRunPublishDecisions.id, decisionId), eq(agentRunPublishDecisions.status, "parked"),
        ...(ofRun ? [ofRun] : []), ...(input.newestOnly ? [NO_NEWER_DECISION, CURRENT_ATTEMPT] : [])))
      .returning();
    if (won) return { outcome: "won", decision: deserialize(won) };

    const [current] = await tx
      .select()
      .from(agentRunPublishDecisions)
      .where(and(eq(agentRunPublishDecisions.id, decisionId), ofRun))
      .limit(1);
    if (!current) throw new PublishDecisionError("not-found", "no decision has this id");
    return { outcome: "lost", currentStatus: deserialize(current).status };
  });
}

/**
 * cinatra#4762 — a publishing call of the step takes its released decision before it runs: one more call in flight
 * (calls_in_flight), written in the caller's withRunRowLock transaction, right after the call check read the review
 * fence there. While a decision of the run's current attempt has a call in flight, every writer of a pending output
 * (lifecycle-emit.ts, the produced-event insert) or a new review (artifact-review-gate-store.ts) of that run refuses:
 * each takes the run row FOR KEY SHARE before it reads the count, so it either committed before the fence read (and
 * the fence saw it) or reads the count after this transaction committed. True when the row was taken: still
 * `released`. A write error propagates.
 * cinatra#5983: the same UPDATE stamps `first_call_at` when it is still empty, so the decision keeps the time its first
 * publishing call was started; a later claim, and the end of a call (endPublishCall), never change it. It records
 * that a call was started, not that the action outside completed. The time is the database clock read by
 * `clock_timestamp()` when this UPDATE runs, NOT `now()`: the caller's transaction (withRunRowLock) starts before it
 * waits for the run row's lock and reads the review fence, and `now()` is that start, so a claim that waited would be
 * stamped with a moment before the wait (the hazard src/lib/artifacts/page-capture-budget.ts documents).
 */
export async function claimPublishCall(decisionId: string, executor: Pick<typeof db, "update">): Promise<boolean> {
  const taken = await executor
    .update(agentRunPublishDecisions)
    .set({
      callsInFlight: sql`coalesce(${agentRunPublishDecisions.callsInFlight}, 0) + 1`,
      firstCallAt: sql`coalesce(${agentRunPublishDecisions.firstCallAt}, clock_timestamp())`,
    })
    .where(and(eq(agentRunPublishDecisions.id, requireText(decisionId, "decisionId")), eq(agentRunPublishDecisions.status, "released")))
    .returning({ id: agentRunPublishDecisions.id });
  return taken.length === 1;
}

/** The end of a call claimPublishCall took: one call fewer in flight, never below 0. A call that never ends it (a crash)
 *  leaves its count up, and the writers of the run's output keep refusing until a retry's reset starts a new attempt. */
export async function endPublishCall(decisionId: string): Promise<void> {
  await db
    .update(agentRunPublishDecisions)
    .set({ callsInFlight: sql`greatest(coalesce(${agentRunPublishDecisions.callsInFlight}, 0) - 1, 0)` })
    .where(eq(agentRunPublishDecisions.id, requireText(decisionId, "decisionId")));
}

/**
 * The publish rows of the plan the run's current attempt was dispatched with (agent_runs.dispatch_publish_rows), for one
 * node: the node's rows, [] when the plan declares none for it (an own key only), or null when the dispatch recorded no
 * map or the map cannot be read. A read error propagates.
 */
export async function readDispatchedPublishRows(runId: string, nodeId: string): Promise<PublishDeclaredRow[] | null> {
  const [run] = await db
    .select({ rows: agentRuns.dispatchPublishRows })
    .from(agentRuns)
    .where(eq(agentRuns.id, requireText(runId, "runId")))
    .limit(1);
  if (!run || typeof run.rows !== "string") return null;
  let map: unknown = null;
  try {
    map = JSON.parse(run.rows);
  } catch { /* unreadable: not recorded */ }
  if (!isPlainObject(map)) return null;
  const node = requireText(nodeId, "nodeId");
  return Object.prototype.hasOwnProperty.call(map, node) ? declaredRowsOf(map[node]) : [];
}

/**
 * The graph the run is bound to execute (agent_run_outward_action_policies.policy.source, cinatra#3745): the flow
 * document the runtime's step ids name, selected before the dispatch and never replaced by a retry. null when the run
 * has no binding, the binding belongs to another organization than the run, or its source does not match its digest.
 * A read error propagates.
 */
export async function readRunBoundGraph(runId: string): Promise<string | null> {
  const [row] = await db
    .select({ policy: agentRunOutwardActionPolicies.policy, bindingOrg: agentRunOutwardActionPolicies.orgId, runOrg: agentRuns.orgId })
    .from(agentRunOutwardActionPolicies)
    .innerJoin(agentRuns, eq(agentRuns.id, agentRunOutwardActionPolicies.runId))
    .where(eq(agentRunOutwardActionPolicies.runId, requireText(runId, "runId")))
    .limit(1);
  if (!row || row.bindingOrg !== row.runOrg) return null;
  const policy = row.policy as { source?: unknown; declarationSourceSha256?: unknown } | null;
  if (!policy || typeof policy.source !== "string" || typeof policy.declarationSourceSha256 !== "string") return null;
  return createHash("sha256").update(policy.source).digest("hex") === policy.declarationSourceSha256 ? policy.source : null;
}

/** The newest decision of this step in the run's current attempt, whatever its status; never that of a stop for held calls. */
/** `executor`: a transaction to read in (withRunRowLock's), so the read sees the run's attempt as the lock holds it. */
export async function readDecisionForRunNode(
  runId: string,
  nodeId: string,
  executor: Pick<typeof db, "select"> = db,
): Promise<PublishDecisionRow | null> {
  const [row] = await executor
    .select()
    .from(agentRunPublishDecisions)
    .where(
      and(
        eq(agentRunPublishDecisions.runId, requireText(runId, "runId")),
        eq(agentRunPublishDecisions.nodeId, requireText(nodeId, "nodeId")),
        isNull(agentRunPublishDecisions.heldCallsLeg),
        CURRENT_ATTEMPT,
      ),
    )
    .orderBy(desc(agentRunPublishDecisions.createdAt), desc(agentRunPublishDecisions.id))
    .limit(1);
  return row ? deserialize(row) : null;
}

/** One decision of the run's current attempt, by its id: the decision a publishing call claimed (cinatra#4150). */
export async function readDecisionOfRun(runId: string, decisionId: string): Promise<PublishDecisionRow | null> {
  const [row] = await db
    .select()
    .from(agentRunPublishDecisions)
    .where(
      and(
        eq(agentRunPublishDecisions.runId, requireText(runId, "runId")),
        eq(agentRunPublishDecisions.id, requireText(decisionId, "decisionId")),
        CURRENT_ATTEMPT,
      ),
    )
    .limit(1);
  return row ? deserialize(row) : null;
}

/** Whether a report of the run's leg `leg` comes after a stop for held calls: the decision of a stop of that leg or of a
 *  later one is recorded, whatever its status, or the run is in another leg by now. Only the decision of such a stop has a
 *  `held_calls_leg`. `executor`: a transaction to read in. */
export async function reportComesAfterStop(runId: string, leg: number, executor: Pick<typeof db, "execute"> = db): Promise<boolean> {
  const d = agentRunPublishDecisions;
  const found = await executor.execute(sql`
    SELECT 1 WHERE EXISTS (SELECT 1 FROM ${d} WHERE ${d.runId} = ${runId} AND ${d.heldCallsLeg} >= ${leg})
      OR EXISTS (SELECT 1 FROM ${agentRuns} WHERE ${agentRuns.id} = ${runId} AND COALESCE(${agentRuns.executionLeg}, 0) <> ${leg})`);
  return rowsOf(found).length > 0;
}

/** cinatra#6469: whether the answer that reported a stop may still store what the finished steps handed over: no retry has set
 *  the run back since its dispatch, the run is in the leg of the answer, and no stop of that leg is recorded. The run's row is
 *  held FOR SHARE in `tx`, so a retry, a later leg and another report's stop wait until that transaction has ended. */
export async function stopMayStoreOutputsInTx(tx: Pick<typeof db, "select" | "execute">, input: { runId: string; orgId: string; attemptGeneration: number; leg: number }): Promise<boolean> {
  const held = await tx.select({ id: agentRuns.id }).from(agentRuns)
    .where(and(eq(agentRuns.id, input.runId), eq(agentRuns.orgId, input.orgId), eq(agentRuns.resetGeneration, input.attemptGeneration))).for("share");
  return held.length === 1 && !(await reportComesAfterStop(input.runId, input.leg, tx));
}

/** cinatra#6469: whether one of these decisions was recorded: null when none was; "waits" while the run waits at it; "left"
 *  when it is answered or ended, or the run does not wait any more. */
export async function stopStandsRecorded(runId: string, decisionIds: readonly string[]): Promise<"waits" | "left" | null> {
  const d = agentRunPublishDecisions;
  const [found] = await db.select({ decision: d.status, run: agentRuns.status }).from(d).innerJoin(agentRuns, eq(agentRuns.id, d.runId))
    .where(and(eq(d.runId, runId), inArray(d.id, [...decisionIds]))).limit(1);
  return !found ? null : found.decision === "parked" && found.run === "pending_approval" ? "waits" : "left";
}

/** The newest decision of the run's current attempt still waiting for an answer. */
export async function readOpenDecisionForRun(runId: string): Promise<PublishDecisionRow | null> {
  const [row] = await db
    .select()
    .from(agentRunPublishDecisions)
    .where(
      and(
        eq(agentRunPublishDecisions.runId, requireText(runId, "runId")),
        eq(agentRunPublishDecisions.status, "parked"),
        CURRENT_ATTEMPT,
      ),
    )
    .orderBy(desc(agentRunPublishDecisions.createdAt), desc(agentRunPublishDecisions.id))
    .limit(1);
  return row ? deserialize(row) : null;
}

/** The newest decision of the run's current attempt, whatever its status: the one a resume of the run must read.
 *  `orEarlierAttempt`: when the current attempt has none, the newest decision of an earlier attempt instead (`current`
 *  false), in the same read, so a caller also learns whether the run ever met a publish gate. `executor`: the transaction
 *  to read in. */
export async function readLatestDecisionForRun(runId: string, opts?: { orEarlierAttempt?: boolean }, executor: Pick<typeof db, "select"> = db): Promise<(PublishDecisionRow & { current: boolean }) | null> {
  const d = agentRunPublishDecisions;
  const anyAttempt = opts?.orEarlierAttempt === true;
  const [row] = await executor
    .select({ ...getTableColumns(d), current: CURRENT_ATTEMPT })
    .from(d)
    .where(and(eq(d.runId, requireText(runId, "runId")), anyAttempt ? undefined : CURRENT_ATTEMPT))
    .orderBy(...(anyAttempt ? [sql`(${CURRENT_ATTEMPT}) desc`] : []), desc(d.createdAt), desc(d.id))
    .limit(1);
  if (!row) return null;
  const { current, ...stored } = row;
  return { ...deserialize(stored), current: current === true };
}

/**
 * cinatra#6042 — the decision a resume of the run names: the newest decision of the run's current attempt (in the
 * order readDecisionForRunNode reads for the call check), when it is `released` and no publishing call was ever
 * started under it; else null. claimPublishCall writes both columns when it takes the decision and neither is cleared,
 * so a resume after a started call names nothing, and its publishing call is not taken for the one a person allowed.
 * `calls_in_flight` is read too, since it is the older column: a row claimed before `first_call_at` existed has it.
 * A stop for held calls is no publish decision: it is passed over (cinatra#6470), so the run goes on from it under the publish a person allowed before.
 */
export async function readUnusedReleasedDecisionId(runId: string): Promise<string | null> {
  const d = agentRunPublishDecisions;
  const [row] = await db
    .select({ id: d.id, status: d.status, callsInFlight: d.callsInFlight, firstCallAt: d.firstCallAt })
    .from(d)
    .where(and(eq(d.runId, requireText(runId, "runId")), isNull(d.heldCallsLeg), CURRENT_ATTEMPT))
    .orderBy(desc(d.createdAt), desc(d.id))
    .limit(1);
  return row?.status === "released" && row.callsInFlight === null && row.firstCallAt === null ? row.id : null;
}

/**
 * cinatra#7708 — how the run of an allowed decision stands, in ONE statement, so the run's status, its attempt and its
 * publishing calls are read at the same moment and a retry in between never mixes two attempts:
 *  - "ended_unchanged": the run is stopped or failed, and it never started a publishing call, under any decision of any
 *    of its attempts, so it changed nothing outside Cinatra through its publishing steps;
 *  - "other": the run has not ended, or it started a publishing call;
 *  - null: the decision is not of the run's current attempt.
 * `calls_in_flight` is read too: a row claimed before `first_call_at` existed has it.
 */
export async function readAllowedRunEnd(runId: string, decisionId: string): Promise<"ended_unchanged" | "other" | null> {
  const d = agentRunPublishDecisions;
  const [row] = await db
    .select({
      status: agentRuns.status,
      callStarted: sql<boolean>`exists (select 1 from ${d} any_decision where any_decision.run_id = ${agentRuns.id} and (any_decision.first_call_at is not null or any_decision.calls_in_flight is not null))`,
    })
    .from(d)
    .innerJoin(agentRuns, eq(agentRuns.id, d.runId))
    .where(and(eq(d.id, requireText(decisionId, "decisionId")), eq(d.runId, requireText(runId, "runId")), CURRENT_ATTEMPT))
    .limit(1);
  if (!row) return null;
  return (row.status === "stopped" || row.status === "failed") && row.callStarted === false ? "ended_unchanged" : "other";
}

/** Stops left unmade: the NEWEST decision of each run, when it is declined or expired, of the run's current attempt, and
 *  its run is still held (pending_approval, or running when a hold wrote its row but not its move). One page in id order
 *  after `afterId`. A settled decision of an earlier attempt never stops the attempt a retry started. */
export async function listSettledWithWaitingRun(limit: number, afterId?: string): Promise<PublishDecisionRow[]> {
  if (!Number.isInteger(limit) || limit < 1 || limit > PUBLISH_DECISION_MAX_DUE_PAGE) {
    throw new PublishDecisionError("invalid-input", `limit must be from 1 to ${PUBLISH_DECISION_MAX_DUE_PAGE}`);
  }
  const after = afterId === undefined ? undefined : requireText(afterId, "afterId");
  const d = agentRunPublishDecisions;
  const rows = await db
    .select({ decision: d })
    .from(d)
    .innerJoin(agentRuns, eq(agentRuns.id, d.runId))
    .where(and(inArray(d.status, ["declined", "expired"]), inArray(agentRuns.status, ["pending_approval", "running"]),
      CURRENT_ATTEMPT, NO_NEWER_DECISION, after === undefined ? undefined : gt(d.id, after)))
    .orderBy(asc(d.id))
    .limit(limit);
  return rows.map((row) => deserialize(row.decision));
}

/** cinatra#6437: open decisions that no longer wait for a person, in id order; one page after the row `afterId` when
 *  given. A decision is no longer waited for when its run is gone or not held (neither pending_approval nor running: the
 *  run was stopped, cancelled, failed or otherwise left the gate), or when a newer decision of the same run exists (the
 *  newer one governs the run). No row is listed because of its age: a decision of a held run waits without end. */
export async function listParkedOfEndedRuns(limit: number, afterId?: string): Promise<PublishDecisionRow[]> {
  if (!Number.isInteger(limit) || limit < 1 || limit > PUBLISH_DECISION_MAX_DUE_PAGE) {
    throw new PublishDecisionError("invalid-input", `limit must be from 1 to ${PUBLISH_DECISION_MAX_DUE_PAGE}`);
  }
  const after = afterId === undefined ? undefined : requireText(afterId, "afterId");
  const d = agentRunPublishDecisions;
  const rows = await db
    .select()
    .from(d)
    .where(
      and(
        eq(d.status, "parked"),
        sql`(not exists (select 1 from ${agentRuns} held_run where held_run.id = ${d.runId} and held_run.status in ('pending_approval', 'running')) or not ${NO_NEWER_DECISION})`,
        after === undefined ? undefined : gt(d.id, after),
      ),
    )
    .orderBy(asc(d.id))
    .limit(limit);
  return rows.map(deserialize);
}

/**
 * The ONE list of records a person released with a decision (cinatra#3089), for a caller that acts on such a list after
 * the release. A candidate is a surfaced value (by own key) that is, or is JSON text of, a list of 1 to
 * PUBLISH_LIST_ROW_ITEMS_MAX records whose own keys are exactly `entryFields`, each a string. Answers:
 *   - `{ ok: true, list: null }`: the decision surfaced no candidate;
 *   - `{ ok: false }`: `shownFields` is not a set of distinct entry fields on distinct, named columns; or the decision
 *     is not released by a person; or two or more values are candidates (which one was meant cannot be told); or no
 *     declared list row shows the list record for record, in the same order (a row is drawn from a surfaced list of
 *     records, the records only, as the card draws it);
 *   - `{ ok: true, list }`: the one candidate, as parsed.
 * A row shows a record when, for EACH `shownFields` entry, the row declares the named `column` (a column `field` of
 * the row) and the record's string value of that column equals the entry's value of `field`. Each column proves one
 * field only, so one drawn cell never shows two fields. A shown value is compared exactly, byte for byte: no trimming,
 * no letter case, no Unicode normalisation, since the caller sends the entry's value as it is, and what is sent must be
 * what the card drew (the card draws a cell's string as it is, publishDecisionCardRows). Errors name no value.
 */
export function releasedDecisionList(input: {
  decision: Pick<PublishDecisionRow, "status" | "decidedBy" | "surfacedValues" | "declaredRows">;
  entryFields: readonly string[];
  /** For each entry field the card must show, the row column (its `field`) that shows it. */
  shownFields: ReadonlyArray<{ field: string; column: string }>;
}): { ok: true; list: Array<Record<string, string>> | null } | { ok: false; error: string } {
  const { decision, entryFields, shownFields } = input;
  const columnsNamed = new Set(shownFields.map((s) => s.column));
  const fieldsNamed = new Set(shownFields.map((s) => s.field));
  if (
    shownFields.length === 0 ||
    columnsNamed.size !== shownFields.length ||
    fieldsNamed.size !== shownFields.length ||
    shownFields.some((s) => typeof s.column !== "string" || s.column === "" || !entryFields.includes(s.field))
  ) {
    return { ok: false, error: "the fields a list row must show are not distinct entry fields on distinct columns" };
  }
  if (decision.status !== "released" || typeof decision.decidedBy !== "string" || decision.decidedBy === "") {
    return { ok: false, error: "the publish decision is not released by a person" };
  }
  const own = (o: object, key: string) => Object.prototype.hasOwnProperty.call(o, key);
  const surfaced = decision.surfacedValues;
  const wanted = [...entryFields].sort().join("\u0000");
  const asList = (value: unknown): Array<Record<string, string>> | null => {
    let list = value;
    if (typeof list === "string") {
      try {
        list = JSON.parse(list);
      } catch {
        return null;
      }
    }
    if (!Array.isArray(list) || list.length === 0 || list.length > PUBLISH_LIST_ROW_ITEMS_MAX) return null;
    const ok = list.every(
      (e) =>
        isPlainObject(e) &&
        Object.keys(e).sort().join("\u0000") === wanted &&
        entryFields.every((f) => own(e, f) && typeof e[f] === "string"),
    );
    return ok ? (list as Array<Record<string, string>>) : null;
  };
  const candidates = Object.keys(surfaced).flatMap((key) => {
    const list = own(surfaced, key) ? asList(surfaced[key]) : null;
    return list ? [{ key, list }] : [];
  });
  if (candidates.length === 0) return { ok: true, list: null };
  if (candidates.length > 1) {
    return { ok: false, error: `the publish decision surfaced ${candidates.length} lists of that shape, so which one was released cannot be told` };
  }
  const { key: listKey, list } = candidates[0]!;
  const shownOnRow = (decision.declaredRows ?? []).some((row) => {
    if (publishRowKind(row) !== "list" || !own(surfaced, row.input)) return false;
    const raw = surfaced[row.input];
    if (!Array.isArray(raw)) return false;
    const records = raw.filter(isPlainObject);
    if (records.length !== list.length) return false;
    const columns = (row as { columns?: ReadonlyArray<{ field: string }> }).columns;
    if (!Array.isArray(columns)) return false;
    const drawn = new Set(columns.map((c) => c.field));
    if (shownFields.some(({ column }) => !drawn.has(column))) return false;
    return list.every((entry, i) => {
      const record = records[i]!;
      return shownFields.every(({ field, column }) => {
        const cell = own(record, column) ? record[column] : undefined;
        return typeof cell === "string" && typeof entry[field] === "string" && cell === entry[field];
      });
    });
  });
  if (!shownOnRow) {
    return { ok: false, error: "no list row of the released publish decision shows each record of the released list" };
  }
  // The card carried the bodies: an artifacts row of the decision reads the same surfaced value, and the card draws an
  // artifacts row only over a list (never JSON text) whose every record names an artifact and a revision, each a
  // non-empty id with no space (the review-target reading of the card's island). WHAT THIS DOES NOT PROVE: that the
  // panel finished drawing on the releaser's screen. The server does not see the screen. The card keeps Allow disabled
  // until every items row has drawn its pinned revisions (design XV.1, "Allow waits for the items"); what the server
  // holds is the release itself (released, by a person, of this decision), and the send then reads each named revision
  // again (current-decided-revision-read.ts) before it mails it.
  const raw = surfaced[listKey];
  const targetId = (v: unknown) => typeof v === "string" && v.length > 0 && !v.includes(" ");
  const bodiesOnCard =
    Array.isArray(raw) &&
    raw.every((e) => isPlainObject(e) && targetId(e.artifactId) && targetId(e.representationRevisionId)) &&
    (decision.declaredRows ?? []).some((row) => publishRowKind(row) === "artifacts" && row.input === listKey);
  if (!bodiesOnCard) {
    return { ok: false, error: "no artifacts row of the released publish decision draws the bodies of the released list" };
  }
  return { ok: true, list };
}

/**
 * The text a person was SHOWN for `input` on a released decision's card (cinatra#3089). The card draws a declared text
 * row (a row with no `kind`, `publishRowKind` "text") for a surfaced plain value that is not blank, and drops it otherwise.
 * Answers:
 *   - `{ ok: true, value }`: a declared text row of `input` drew this string, as it is (the card draws it untrimmed, so
 *     the caller compares and sends this very value);
 *   - `{ ok: true, value: null }`: the decision surfaced nothing, or a blank string, for `input` (the card drew nothing);
 *   - `{ ok: false }`: the decision is not released by a person, or surfaced a value for `input` that is not a string,
 *     or a non-blank string that no declared text row drew (a value no person saw is never released).
 */
export function releasedDecisionText(input: {
  decision: Pick<PublishDecisionRow, "status" | "decidedBy" | "surfacedValues" | "declaredRows">;
  input: string;
}): { ok: true; value: string | null } | { ok: false; error: string } {
  const { decision } = input;
  if (decision.status !== "released" || typeof decision.decidedBy !== "string" || decision.decidedBy === "") {
    return { ok: false, error: "the publish decision is not released by a person" };
  }
  const surfaced = decision.surfacedValues;
  if (!Object.prototype.hasOwnProperty.call(surfaced, input.input) || surfaced[input.input] === undefined) {
    return { ok: true, value: null };
  }
  const raw = surfaced[input.input];
  if (typeof raw !== "string") return { ok: false, error: `the publish decision surfaced ${input.input} as no text` };
  if (raw.trim() === "") return { ok: true, value: null };
  const drawn = (decision.declaredRows ?? []).some((row) => publishRowKind(row) === "text" && row.input === input.input);
  if (!drawn) return { ok: false, error: `the publish decision surfaced ${input.input}, but no row of its card showed it` };
  return { ok: true, value: raw };
}

// ---------------------------------------------------------------------------
// THE PUBLISH CARD'S ITEMS (cinatra#4150 W4 C1b, cinatra#5203). The revision read the island's targets are proven by,
// and the one answer to "are the items of this row shown?" that the island (publish-decision-island-subject.ts) and the
// release action (publish-decision-actions.ts, Allow) both ask. Kept in this store, which both already import.
// ---------------------------------------------------------------------------

// The `representation` table, referenced the narrow way lifecycle-declared-review-store.ts references `objects`: this
// package owns no artifact schema. The table is append-only (a revision row is
// never updated), so the run that created a revision is a fact that cannot change after it is read.
const schemaName = process.env.SUPABASE_SCHEMA?.trim() ?? "cinatra";
const appSchema = pgSchema(schemaName);
const representationRef = appSchema.table("representation", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  artifactId: text("artifact_id").notNull(),
  createdByRunId: text("created_by_run_id"),
});

const REVISION_ID_MAX = 256;
/** The island's bound on a run or organization id (publish-decision-island-subject.ts). */
const ITEMS_ID_MAX = 128;
const boundedId = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= ITEMS_ID_MAX;

/** A reader of the revision rows: the pool, or a transaction (the release action reads in its run-row lock). */
type RevisionReader = Pick<typeof db, "select">;

/** Predicate for a row of the unaliased representation table. Revision numbers
 * order all writes to an artifact, including revisions filed during repair. */
function currentRepresentationSql(schema: string): string {
  return `NOT EXISTS (
    SELECT 1 FROM "${schema.replaceAll('"', '""')}"."representation" successor
    WHERE successor.org_id = representation.org_id
      AND successor.artifact_id = representation.artifact_id
      AND successor.revision > representation.revision
  )`;
}

/** Return the requested pins that are still current in this organization. */
async function currentPublishTargets(orgId: string, targets: readonly ArtifactReviewTarget[], reader: RevisionReader = db) {
  const r = representationRef;
  try {
    const rows = await reader.select({ currentId: r.id, artifactId: r.artifactId }).from(r)
      .where(and(eq(r.orgId, orgId), inArray(r.id, targets.map(t => t.representationRevisionId)),
        sql.raw(currentRepresentationSql(schemaName))));
    const current = new Map(rows.map(row => [row.currentId, row.artifactId]));
    return targets.filter(t => current.get(t.representationRevisionId) === t.artifactId);
  } catch {
    return [];
  }
}

type DecisionArtifacts = {
  declaredRows: readonly PublishRowDeclaration[] | null;
  surfacedValues: Record<string, unknown>;
};

function decisionTargets({ declaredRows, surfacedValues }: DecisionArtifacts) {
  const targets: ArtifactReviewTarget[] = [];
  if (!Array.isArray(declaredRows)) return { targets, valid: false };
  let valid = true;
  function collect(raw: unknown) {
    if (Array.isArray(raw) && raw.length === 0) return;
    const parsed = normalizeReviewTargets(raw);
    if (parsed.ok) targets.push(...parsed.targets);
    else valid = false;
  }
  publishDecisionCardRows(declaredRows, surfacedValues, (_row, raw) => {
    collect(raw);
    return null;
  });
  return { targets, valid };
}

/** cinatra#7468: the artifact page's own record of a person's save (artifact-edit-audit.ts). A later revision counts
 *  as saved by a person only when it was written by no run and carries this record. */
function everyLaterRevisionSavedByAPersonSql(schema: string): string {
  const s = `"${schema.replaceAll('"', '""')}"`;
  return `NOT EXISTS (
    SELECT 1 FROM ${s}."representation" later
    WHERE later.org_id = representation.org_id
      AND later.artifact_id = representation.artifact_id
      AND later.revision > representation.revision
      AND (later.created_by_run_id IS NOT NULL OR NOT EXISTS (
        SELECT 1 FROM ${s}."artifact_audit" edit
        WHERE edit.org_id = later.org_id
          AND edit.artifact_id = later.artifact_id
          AND edit.representation_revision_id = later.id
          AND edit.action = 'edit'
          AND edit.actor IS NOT NULL
          AND edit.detail->>'origin' = 'artifact-page-editor'))
  )`;
}

/**
 * cinatra#7468: which revision each recorded item of this decision's card stands at.
 *   - A PARKED card with exactly one items row: an item whose recorded revision was replaced only by saves of a person
 *     stands at the newest one. The card moves as one whole: when an item has any other later revision, every item stays
 *     at its recorded one, and the row is not shown.
 *   - A PARKED card with two items rows or more moves nothing (not covered yet).
 *   - Any other card: what its release recorded. An answer given never moves to another revision.
 * A read that fails moves nothing (fail closed: the replaced revision is not shown).
 */
export async function readPublishItemVersions(
  orgId: string,
  decision: DecisionArtifacts & { status?: PublishDecisionStatus; releasedItems?: PublishItemVersions | null },
  reader: RevisionReader = db,
): Promise<PublishItemVersions> {
  if (decision.status !== "parked") return decision.releasedItems ?? {};
  if (decision.declaredRows?.filter((row) => publishRowKind(row) === "artifacts").length !== 1) return {};
  const { targets } = decisionTargets(decision);
  if (!targets.length) return {};
  const current = await currentPublishTargets(orgId, targets, reader);
  const replaced = targets.filter((t) => !current.includes(t));
  if (!replaced.length) return {};
  const r = representationRef;
  const table = `"${schemaName.replaceAll('"', '""')}"."representation"`;
  try {
    const rows = await reader
      .select({
        pinnedId: r.id,
        artifactId: r.artifactId,
        newestId: sql<string>`(SELECT newest.id FROM ${sql.raw(table)} newest WHERE newest.org_id = representation.org_id AND newest.artifact_id = representation.artifact_id ORDER BY newest.revision DESC LIMIT 1)`,
      })
      .from(r)
      .where(and(eq(r.orgId, orgId), inArray(r.id, replaced.map((t) => t.representationRevisionId)),
        sql.raw(everyLaterRevisionSavedByAPersonSql(schemaName))));
    const moved: Record<string, string> = {};
    for (const row of rows) {
      const own = replaced.some((t) => t.representationRevisionId === row.pinnedId && t.artifactId === row.artifactId);
      if (own && typeof row.newestId === "string" && row.newestId.length > 0 && row.newestId !== row.pinnedId) {
        moved[row.pinnedId] = row.newestId;
      }
    }
    if (replaced.some((t) => !Object.hasOwn(moved, t.representationRevisionId))) return {};
    // Two recorded revisions never end on one revision: the frame draws it once, while the run could send it once for
    // each record. Such a card moves nothing.
    const recordedAs = new Map<string, string>();
    for (const [i, standing] of publishTargetsAt(targets, moved).entries()) {
      const recorded = targets[i]!.representationRevisionId;
      if ((recordedAs.get(standing.representationRevisionId) ?? recorded) !== recorded) return {};
      recordedAs.set(standing.representationRevisionId, recorded);
    }
    return moved;
  } catch {
    return {};
  }
}

/** Share the revision writers' locks in artifact id order. */
export async function lockDecisionArtifacts(
  tx: Pick<RunRowLockTx, "execute">,
  decision: DecisionArtifacts,
): Promise<void> {
  const ids = new Set(decisionTargets(decision).targets.map(t => t.artifactId));
  for (const id of [...ids].sort()) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(hashtext(${id}))`);
  }
}

/** A call without an item acts on the entire released card. `versions` (cinatra#7468): the revisions the card stands at;
 *  none given, each item's recorded one. */
export async function decisionRevisionsCurrent(orgId: string, decision: PublishDecisionRow, reader: RevisionReader, versions: PublishItemVersions = {}): Promise<boolean> {
  const recorded = decisionTargets(decision);
  const { valid } = recorded;
  const targets = publishTargetsAt(recorded.targets, versions);
  return valid && (!targets.length || (await currentPublishTargets(orgId, targets, reader)).length === targets.length);
}

/**
 * True only when EVERY target's revision row exists in the run's organization, for that target's artifact, and was
 * created by this run. One read keyed by organization and creating run, then the set compared pair by pair, so a
 * revision of the run that is named with another artifact is not one of the run's targets. Never throws: a store
 * failure is `false`, which refuses the island.
 */
export async function readRevisionsMadeByRun(input: {
  orgId: string;
  runId: string;
  targets: readonly ArtifactReviewTarget[];
  executor?: RevisionReader;
}): Promise<boolean> {
  const { orgId, runId, targets } = input;
  const reader = input.executor ?? db;
  if (!boundedId(orgId) || !boundedId(runId) || targets.length === 0) return false;
  if (!targets.every((t) => t.representationRevisionId.length > 0 && t.representationRevisionId.length <= REVISION_ID_MAX)) {
    return false;
  }
  try {
    const ids = [...new Set(targets.map((t) => t.representationRevisionId))];
    const rows = await reader
      .select({ id: representationRef.id, artifactId: representationRef.artifactId })
      .from(representationRef)
      .where(
        and(
          eq(representationRef.orgId, orgId),
          eq(representationRef.createdByRunId, runId),
          inArray(representationRef.id, ids),
        ),
      );
    const made = new Map<string, string>();
    for (const row of rows) {
      if (typeof row.id === "string" && typeof row.artifactId === "string") made.set(row.id, row.artifactId);
    }
    return targets.every((t) => made.get(t.representationRevisionId) === t.artifactId);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// cinatra#5203 — ARE THE ITEMS OF A PUBLISH ROW SHOWN? The one answer the island (through its subject read) and
// the release action (publish-decision-actions.ts, Allow) both take, so the card and the server never disagree about
// what the person saw. It reads only the row's own data: the run, the decision, the rows the card declares. The
// reader-bound checks (the run access door, the reader's organization, each target's own read access) stay with their
// callers: the release action has proven its decider before it asks.
// ---------------------------------------------------------------------------

/** Why the card draws no items for an artifacts row. */
export type PublishRowNotShownReason =
  /** The input names no artifacts row the card declares (a text row, a list row, or no row). */
  | "row_not_declared"
  /** The decision was recorded for another organization than the run's. */
  | "decision_other_org"
  /** The decision surfaced no value for the row's input (an inherited key is no value). */
  | "value_missing"
  /** The value is not a list of 1 to 50 `{artifactId, representationRevisionId}` entries (one malformed entry refuses
   *  all of them; duplicates are folded, not refused). */
  | "targets_invalid"
  /** One revision is missing, replaced, of another organization, of another run, named with another artifact, or its id is too
   *  long, or the revision read failed. */
  | "revisions_not_made_by_run";

export type PublishRowItemsShown =
  /** `from` (cinatra#5649): present only when the run did not make every item of the row and the caller's `elsewhere`
   *  reading admitted every one of them; absent when the run made them all. */
  /** `recorded` (cinatra#7468): present only when an item is shown at another revision than the recorded one; the run
   *  made, or a review admitted, the recorded ones. */
  | { shown: true; targets: ArtifactReviewTarget[]; recorded?: ArtifactReviewTarget[]; from?: "earlier-reviews" }
  | { shown: false; reason: PublishRowNotShownReason };

/** The data an items answer reads: the run, its decision and the rows the card declares for the decision's node. */
export type PublishRowItemsInput = {
  run: { id: string; orgId: string };
  decision: { orgId: string | null; surfacedValues: Record<string, unknown> };
  declared: readonly PublishRowDeclaration[];
  executor?: RevisionReader;
  /**
   * Items admitted by review when the run did not make every item of the row
   * (declared-review-pause.ts cardItemsAdmittedByEarlierReviews, read afresh by the caller at its own point), or
   * null for none. Asked only when the run did not make every item of the row; the row is shown then only when every
   * one of its targets is in the answer, artifact and revision alike. Absent: no item the run did not make is shown.
   */
  elsewhere?: () => Promise<readonly ArtifactReviewTarget[] | null>;
  /** cinatra#7468: the revisions the card stands at (readPublishItemVersions); absent, each item's recorded one. */
  versions?: PublishItemVersions;
};

/** Check the recorded row's origin or review, including historical revisions. */
export async function publishRowItemsRecorded(args: PublishRowItemsInput & { input: string }): Promise<PublishRowItemsShown> {
  const { run, decision, declared, input, executor, elsewhere } = args;
  if (!declared.some((r) => publishRowKind(r) === "artifacts" && r.input === input)) return { shown: false, reason: "row_not_declared" };
  if (decision.orgId !== null && decision.orgId !== run.orgId) return { shown: false, reason: "decision_other_org" };
  const targets = publishRowTargets(decision.surfacedValues, input);
  if (!targets) return { shown: false, reason: "value_missing" };
  if (!targets.ok) return { shown: false, reason: "targets_invalid" };
  const made = await readRevisionsMadeByRun({ orgId: run.orgId, runId: run.id, targets: targets.targets, executor });
  if (made === true) return { shown: true, targets: targets.targets };
  // cinatra#5649: items the run did not make, only when the caller's reading admits every one of them, exactly.
  if (elsewhere) {
    let admitted: readonly ArtifactReviewTarget[] | null;
    try {
      admitted = await elsewhere();
    } catch {
      admitted = null;
    }
    if (Array.isArray(admitted) && targets.targets.every((t) => admitted.some((a) =>
      a.artifactId === t.artifactId && a.representationRevisionId === t.representationRevisionId))) {
      return { shown: true, targets: targets.targets, from: "earlier-reviews" };
    }
  }
  return { shown: false, reason: "revisions_not_made_by_run" };
}

/** A named call checks its item, named by its recorded revision. A card checks the entire row. */
export async function publishRowItemsShown(args: PublishRowItemsInput & {
  input: string;
  item?: ArtifactReviewTarget;
}): Promise<PublishRowItemsShown> {
  const recorded = await publishRowItemsRecorded(args);
  if (!recorded.shown) return recorded;
  const { item } = args;
  const requested = item ? recorded.targets.filter(t =>
    t.artifactId === item.artifactId && t.representationRevisionId === item.representationRevisionId) : recorded.targets;
  // cinatra#7468: what stands for each recorded item must be its current revision.
  const standing = publishTargetsAt(requested, args.versions ?? {});
  const current = await currentPublishTargets(args.run.orgId, standing, args.executor);
  if (!current.length || current.length !== requested.length) return { shown: false, reason: "revisions_not_made_by_run" };
  const moved = current.some((t, i) => t.representationRevisionId !== requested[i]!.representationRevisionId);
  return { ...recorded, targets: current, ...(moved ? { recorded: requested } : {}) };
}

/**
 * Are the items of EVERY artifacts row the card DRAWS shown? publishRowItemsShown for each artifacts row the card's own
 * row builder (publishDecisionCardRows) draws, in order; the first row whose items are not shown answers. A declared
 * artifacts row the card does not draw at all (the decision surfaced no own value for it) is skipped: the card shows no
 * line for it, and nothing of it can be sent. A decision with no drawn artifacts row is shown (it has no items to draw).
 */
export async function publishDecisionItemsShown(
  args: PublishRowItemsInput,
): Promise<{ shown: true } | { shown: false; input: string; reason: PublishRowNotShownReason }> {
  // The rows the card draws, chosen by the card's own builder so the two never drift; nothing is drawn here.
  const drawn: string[] = [];
  const surfaced = args.decision.surfacedValues && typeof args.decision.surfacedValues === "object" ? args.decision.surfacedValues : {};
  publishDecisionCardRows(args.declared, surfaced, (row) => {
    drawn.push(row.input);
    return null;
  });
  for (const input of drawn) {
    const answer = await publishRowItemsShown({ ...args, input });
    if (!answer.shown) return { shown: false, input, reason: answer.reason };
  }
  return { shown: true };
}

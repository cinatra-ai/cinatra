import "server-only";

// ---------------------------------------------------------------------------
// review-waiver-store (cinatra#6436): a person waives the review of an agent's
// artifacts for the scope the run belongs to, by agent, by artifact type, or both.
//
// A review always runs by default. This module holds what a person switched on and
// answers one question for the two callers of the one review policy (the declared
// review step and the produced event): is a waiver in force for THIS artifact
// revision of THIS run? The policy itself (`evaluatePolicy`,
// src/lib/lifecycle/lifecycle-policy.ts) decides what that answer may do: nothing
// against an organization rule, nothing for work that leaves the instance.
//
// EVERY DOUBT ASKS THE REVIEW. A scope, an agent or a check that cannot be read, a
// store that fails, a waiver taken back meanwhile: the review is asked as if no
// waiver existed. A review is skipped only together with its record, and the record
// commits with what follows from it: the produced event it settles, or the review it
// opens. One revision of a run has ONE decision on record, the latest.
// ---------------------------------------------------------------------------

import { randomUUID } from "node:crypto";
import { TransactionRollbackError, and, asc, eq, isNull, or, sql } from "drizzle-orm";
import { pgSchema, text, timestamp } from "drizzle-orm/pg-core";
import type { PrimitiveActorContext } from "@cinatra-ai/mcp-client";

import { buildActorContextFromPrimitive, type ActorRoleHints } from "@/lib/authz/build-actor-context";
import { resolveAssignmentReadAuthority } from "@/lib/authz/assignment-authority";
import { WORKSPACE_SCOPE_SENTINEL, evaluateAssignmentScope, type AssignmentScope } from "@/lib/assignment-scope";
import { parseLaunchScopeAnchor } from "@/lib/launch-scope-anchor";
import type { ReviewWaiverInForce } from "@/lib/lifecycle/lifecycle-policy";
import { buildGateSuggestions } from "@/lib/lifecycle/lifecycle-suggestion-producer";
import { resolveSuggestionProjectorForKind } from "@/lib/lifecycle/suggestion-projector-registry";

import { enforceReviewRunAccess, listReviewLineageForRun, readReviewGate, type ReviewGateLineageRow } from "./artifact-review-gate-store";
import { db } from "./db";
import { personApproved } from "./declared-review-pause";
import { readRunBoundGraph } from "./publish-decision-store";
import { agentRuns, agentTemplates, artifactReviewGates, artifactReviewWaiverRecords, artifactReviewWaivers } from "./schema";
import { digestOfFlow } from "./store-template-versions";

// The `objects` table, referenced the narrow way the other review stores do.
const objectsRef = pgSchema(process.env.SUPABASE_SCHEMA?.trim() ?? "cinatra").table("objects", {
  id: text("id").primaryKey(),
  orgId: text("org_id"),
  type: text("type").notNull(),
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
});

type WaiverRow = typeof artifactReviewWaivers.$inferSelect;

/** A waiver as a settings list reads it. */
export type ReviewWaiver = {
  readonly id: string;
  readonly scope: AssignmentScope;
  readonly agentPackageName: string | null;
  readonly artifactType: string | null;
  readonly givenBy: string;
  readonly givenAt: Date;
};

const toWaiver = (row: WaiverRow): ReviewWaiver => ({
  id: row.id,
  scope: { scopeKind: row.scopeKind, scopeId: row.scopeId } as AssignmentScope,
  agentPackageName: row.agentPackageName,
  artifactType: row.artifactType,
  givenBy: row.givenBy,
  givenAt: row.givenAt,
});

// ---------------------------------------------------------------------------
// What a run says: its scope and its agent
// ---------------------------------------------------------------------------

/** How far a child run is followed to the run it belongs to. */
const MAX_PARENT_RUNS = 16;

type RunFacts = { readonly orgId: string; readonly agentPackageName: string | null; readonly scope: AssignmentScope | null };

/**
 * The ONE scope a run belongs to, from what the run row records, and its agent.
 *
 * The launch anchor is the recorded scope. A run without one belongs where the run
 * it was composed under belongs; without a parent, to its project; without a
 * project, to the person it runs for. An anchor that is there but cannot be read
 * names no scope, and nothing is guessed in its place.
 */
async function readRunFacts(runId: string): Promise<RunFacts | null> {
  const read = async (id: string) =>
    (
      await db
        .select({
          orgId: agentRuns.orgId,
          runBy: agentRuns.runBy,
          projectId: agentRuns.projectId,
          parentRunId: agentRuns.parentRunId,
          anchor: agentRuns.launchScopeAnchor,
          agentPackageName: agentTemplates.packageName,
        })
        .from(agentRuns)
        .leftJoin(agentTemplates, eq(agentTemplates.id, agentRuns.templateId))
        .where(eq(agentRuns.id, id))
        .limit(1)
    )[0];

  const run = await read(runId);
  if (!run?.orgId) return null;
  const facts = { orgId: run.orgId, agentPackageName: run.agentPackageName?.trim() || null };

  let at = run;
  const seen = new Set([runId]);
  while (at.anchor == null && at.parentRunId) {
    if (seen.has(at.parentRunId) || seen.size > MAX_PARENT_RUNS) return { ...facts, scope: null };
    seen.add(at.parentRunId);
    const parent = await read(at.parentRunId);
    // A parent that is gone or belongs elsewhere says nothing about this run.
    if (!parent || parent.orgId !== run.orgId) return { ...facts, scope: null };
    at = parent;
  }

  if (at.anchor != null) {
    const anchor = parseLaunchScopeAnchor(at.anchor);
    if (!anchor) return { ...facts, scope: null };
    return {
      ...facts,
      scope:
        anchor.kind === "workspace"
          ? { scopeKind: "workspace", scopeId: WORKSPACE_SCOPE_SENTINEL }
          : { scopeKind: anchor.kind, scopeId: anchor.id },
    };
  }
  const fallback = evaluateAssignmentScope(
    at.projectId ? { scopeKind: "project", scopeId: at.projectId } : { scopeKind: "user", scopeId: at.runBy },
  );
  return { ...facts, scope: fallback.ok ? fallback.scope : null };
}

/**
 * What "the agent changed" is read from: the flow document this run is bound to
 * execute, which carries the agent's instructions (the text of its model steps) and
 * its flow. The version number alone is not part of it: a release that changes
 * neither is the same agent. Null when the run is bound to no readable flow.
 */
async function readAgentFlowDigest(runId: string): Promise<string | null> {
  const source = await readRunBoundGraph(runId);
  if (source === null) return null;
  return digestOfFlow(withoutPackageVersion(JSON.parse(source)));
}

function withoutPackageVersion(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutPackageVersion);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, inner]) => {
      if (key !== "metadata" || inner === null || typeof inner !== "object" || Array.isArray(inner)) {
        return [key, withoutPackageVersion(inner)];
      }
      const { cinatra, ...others } = inner as Record<string, unknown>;
      if (cinatra === null || typeof cinatra !== "object" || Array.isArray(cinatra)) return [key, withoutPackageVersion(inner)];
      const rest = Object.entries(cinatra).filter(([name]) => name !== "packageVersion");
      return [key, withoutPackageVersion({ ...others, cinatra: Object.fromEntries(rest) })];
    }),
  );
}

// ---------------------------------------------------------------------------
// The reading: is a waiver in force for this artifact revision of this run?
// ---------------------------------------------------------------------------

export type ReviewWaiverQuestion = {
  readonly orgId: string;
  readonly runId: string;
  readonly artifactId: string;
  readonly representationRevisionId: string;
  readonly artifactType: string;
};

/** What the scope's waivers answer for one revision. Nothing is written by reading it. */
export type ReviewWaiverDecision = {
  readonly question: ReviewWaiverQuestion;
  /** The waiver that takes the review away; null: the review is asked although a waiver fits. */
  readonly waiver: ReviewWaiverInForce | null;
  /** What to put on record together with the consequence. */
  readonly records: ReadonlyArray<{ readonly waiverId: string; readonly outcome: RecordOutcome; readonly digest: string | null }>;
};

type RecordOutcome = "not_reviewed" | "asked_agent_changed" | "asked_check_found";
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

function logFailure(question: ReviewWaiverQuestion, err: unknown): void {
  console.error(
    `[review-waiver] run=${question.runId} artifact=${question.artifactId}: the waivers could not be read or recorded, the review is asked`,
    err instanceof Error ? err.message.split("\n", 1)[0] : "unknown error",
  );
}

/** Read what the waivers answer, or null when none fits or they cannot be read: the review is asked. */
export async function readReviewWaiverDecision(question: ReviewWaiverQuestion): Promise<ReviewWaiverDecision | null> {
  try {
    return await decide(question);
  } catch (err) {
    logFailure(question, err);
    return null;
  }
}

/**
 * Settle work a waiver takes the review off: the record and `settle` commit together
 * or not at all. False when they did not (the waiver was taken back meanwhile,
 * `settle` refused, or the store failed): the review is asked.
 */
export async function settleNotReviewed(
  decision: ReviewWaiverDecision,
  settle: (tx: Transaction) => Promise<boolean>,
): Promise<boolean> {
  const { waiver } = decision;
  if (!waiver) return false;
  try {
    return await db.transaction(async (tx) => {
      if (!(await settle(tx))) return tx.rollback();
      // Held as given until the commit: a waiver taken back first skips nothing.
      const [live] = await tx
        .select({ id: artifactReviewWaivers.id })
        .from(artifactReviewWaivers)
        .where(and(eq(artifactReviewWaivers.id, waiver.waiverId), isNull(artifactReviewWaivers.takenBackAt)))
        .for("share");
      if (!live) return tx.rollback();
      await replaceRecords(tx, decision);
      return true;
    });
  } catch (err) {
    if (!(err instanceof TransactionRollbackError)) logFailure(decision.question, err);
    return false;
  }
}

/** Record, in the transaction that opens the review, why it is asked although a waiver fits. A failure here opens it all the same. */
export async function recordReviewAsked(decision: ReviewWaiverDecision, tx: Transaction): Promise<void> {
  try {
    await tx.transaction((inner) => replaceRecords(inner, decision));
  } catch (err) {
    logFailure(decision.question, err);
  }
}

/** The latest decision on a revision replaces an earlier one that a retry or a second road overtook. */
async function replaceRecords(tx: Transaction, { question, records }: ReviewWaiverDecision): Promise<void> {
  const { orgId, runId, artifactId, representationRevisionId } = question;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["review-waiver-record", runId, artifactId, representationRevisionId])}, 0))`);
  await tx
    .delete(artifactReviewWaiverRecords)
    .where(
      and(
        eq(artifactReviewWaiverRecords.orgId, orgId),
        eq(artifactReviewWaiverRecords.runId, runId),
        eq(artifactReviewWaiverRecords.artifactId, artifactId),
        eq(artifactReviewWaiverRecords.representationRevisionId, representationRevisionId),
      ),
    );
  await tx.insert(artifactReviewWaiverRecords).values(
    records.map(({ waiverId, outcome, digest }) => ({
      id: randomUUID(), orgId, waiverId, runId, artifactId, representationRevisionId, outcome, agentFlowDigest: digest,
    })),
  );
}

/**
 * The declared review step's answer: the waiver in force, on record, or null: then
 * the review is asked. The step itself passes, or its review opens, on the caller's
 * road after this commit. If that road opens a review of the revision after all, the
 * run's list no longer names it (`readReviewsNotAskedForRun`).
 *
 * Ask only where the policy would let a waiver count (`reviewCanBeWaived`): the
 * answer here is recorded, so it must be the answer that is used.
 */
export async function takeReviewWaiverInForce(question: ReviewWaiverQuestion): Promise<ReviewWaiverInForce | null> {
  const decision = await readReviewWaiverDecision(question);
  if (!decision) return null;
  if (decision.waiver) return (await settleNotReviewed(decision, async () => true)) ? decision.waiver : null;
  await db.transaction((tx) => recordReviewAsked(decision, tx)).catch((err) => logFailure(question, err));
  return null;
}

async function decide(question: ReviewWaiverQuestion): Promise<ReviewWaiverDecision | null> {
  const run = await readRunFacts(question.runId);
  if (!run?.scope || run.orgId !== question.orgId) return null;

  const fitting = await db
    .select()
    .from(artifactReviewWaivers)
    .where(
      and(
        eq(artifactReviewWaivers.orgId, question.orgId),
        eq(artifactReviewWaivers.scopeKind, run.scope.scopeKind),
        eq(artifactReviewWaivers.scopeId, run.scope.scopeId),
        isNull(artifactReviewWaivers.takenBackAt),
        or(isNull(artifactReviewWaivers.artifactType), eq(artifactReviewWaivers.artifactType, question.artifactType)),
        run.agentPackageName === null
          ? isNull(artifactReviewWaivers.agentPackageName)
          : or(isNull(artifactReviewWaivers.agentPackageName), eq(artifactReviewWaivers.agentPackageName, run.agentPackageName)),
      ),
    )
    .orderBy(asc(artifactReviewWaivers.givenAt), asc(artifactReviewWaivers.id));
  if (fitting.length === 0) return null;

  // An artifact this run already has under review stays there: this very revision,
  // and a later one while a person has not approved the review of the earlier.
  const underReview = await db
    .select()
    .from(artifactReviewGates)
    .where(
      and(
        eq(artifactReviewGates.runId, question.runId),
        eq(artifactReviewGates.orgId, question.orgId),
        sql`${artifactReviewGates.pinnedTargets} @> ${JSON.stringify([{ artifactId: question.artifactId }])}::jsonb`,
      ),
    );
  if (underReview.some((gate) => !personApproved(gate) || pinsRevision(gate, question))) return null;

  if (await automaticCheckFindsAProblem(question)) {
    return { question, waiver: null, records: [{ waiverId: fitting[0]!.id, outcome: "asked_check_found", digest: null }] };
  }

  // A refusal counts only when every fitting waiver refuses.
  const refused: Array<ReviewWaiverDecision["records"][number]> = [];
  let digest: string | null | undefined;
  for (const waiver of fitting) {
    if (waiver.agentPackageName !== null) {
      digest ??= await readAgentFlowDigest(question.runId);
      if (digest === null) continue;
      if (digest !== waiver.agentFlowDigest && !(await personAcceptedChangedAgent(waiver.id, digest))) {
        refused.push({ waiverId: waiver.id, outcome: "asked_agent_changed", digest });
        continue;
      }
    }
    return {
      question,
      waiver: { waiverId: waiver.id },
      records: [{ waiverId: waiver.id, outcome: "not_reviewed", digest: waiver.agentPackageName === null ? null : digest ?? null }],
    };
  }
  return refused.length > 0 ? { question, waiver: null, records: refused } : null;
}

type Revision = { readonly artifactId: string; readonly representationRevisionId: string };

const pinsRevision = (gate: { pinnedTargets: unknown }, revision: Revision) =>
  (gate.pinnedTargets as ReadonlyArray<Partial<Revision>>).some(
    (t) => t.artifactId === revision.artifactId && t.representationRevisionId === revision.representationRevisionId,
  );

/**
 * The automatic check, run before the review is skipped instead of when it opens:
 * the artifact type's own projector and the deterministic rules over what it
 * discloses. A finding, or a check that could not read the revision, asks the
 * review. A type that declares no projector has no automatic check.
 */
async function automaticCheckFindsAProblem(question: ReviewWaiverQuestion): Promise<boolean> {
  const projector = resolveSuggestionProjectorForKind(question.artifactType);
  if (!projector) return false;
  const target = { artifactId: question.artifactId, representationRevisionId: question.representationRevisionId };
  try {
    const { projection, authzDecision } = await projector.create(question.orgId)(target);
    return authzDecision !== "authorized" || buildGateSuggestions({ target, projection, authzDecision }).suggestions.length > 0;
  } catch {
    return true;
  }
}

/**
 * Did a person accept the changed agent? A waiver that names an agent asks the
 * review again when the agent's flow is another one than the waiver was given for.
 * Once a person APPROVED a review asked for that reason, under that same flow, the
 * waiver holds for that flow too. An open or rejected review accepts nothing, so the
 * next artifact is asked as well.
 *
 * "A review asked for that reason" is the one that pins the exact revision it was
 * asked for, or the review that continues it after a change request. Another
 * approval in the same run, of an earlier revision of the same artifact too, says
 * nothing about the change.
 */
async function personAcceptedChangedAgent(waiverId: string, digest: string): Promise<boolean> {
  const askedFor = await db
    .select({
      orgId: artifactReviewWaiverRecords.orgId,
      runId: artifactReviewWaiverRecords.runId,
      artifactId: artifactReviewWaiverRecords.artifactId,
      representationRevisionId: artifactReviewWaiverRecords.representationRevisionId,
    })
    .from(artifactReviewWaiverRecords)
    .where(
      and(
        eq(artifactReviewWaiverRecords.waiverId, waiverId),
        eq(artifactReviewWaiverRecords.outcome, "asked_agent_changed"),
        eq(artifactReviewWaiverRecords.agentFlowDigest, digest),
      ),
    );
  const runs = new Map<string, ReviewGateLineageRow[]>();
  for (const asked of askedFor) {
    if (!runs.has(asked.runId)) runs.set(asked.runId, await listReviewLineageForRun(asked.runId));
    const gates = runs.get(asked.runId)!.filter((gate) => gate.orgId === asked.orgId);
    if (gates.some((gate) => pinsRevision(gate, asked) && approvedInLineage(gate, gates))) return true;
  }
  return false;
}

/** Did a person approve this review, or the one its change requests led to? */
function approvedInLineage(gate: ReviewGateLineageRow, gates: readonly ReviewGateLineageRow[]): boolean {
  const seen = new Set<string>();
  for (let at: ReviewGateLineageRow | undefined = gate; at && !seen.has(at.id); ) {
    if (personApproved(at)) return true;
    if (at.status !== "resolved" || at.disposition !== "changes_requested") return false;
    seen.add(at.id);
    const next: string | null = at.successorGateId;
    at = gates.find((other) => other.id === next);
  }
  return false;
}

// ---------------------------------------------------------------------------
// Giving, listing and taking back
// ---------------------------------------------------------------------------

/** The person, as the review surface already carries them (verified session + role hints). */
export type ReviewWaiverPerson = {
  readonly actor: PrimitiveActorContext;
  readonly orgId: string;
  readonly roleHints?: ActorRoleHints;
};

/**
 * THE ONE RULE for who may act on a scope's review waivers.
 *
 * It takes a person, and one who is in the scope: a personal scope is that person's
 * alone, a shared scope everyone's in it. GIVING one also takes the power to decide
 * the review it is given from, today, by the review's own rule (`approveHitl` on its
 * run). Taking one back or listing them needs no more than being in the scope:
 * taking back only brings reviews back.
 */
export async function mayActOnReviewWaivers(input: {
  person: ReviewWaiverPerson;
  scope: AssignmentScope;
  giveFromRunId?: string;
}): Promise<boolean> {
  const { actor, orgId, roleHints } = input.person;
  if (actor.actorType !== "human" || !actor.userId || !orgId) return false;
  const kernelActor = buildActorContextFromPrimitive(actor, orgId, roleHints);
  if (!resolveAssignmentReadAuthority(kernelActor, input.scope).allowed) return false;
  if (input.giveFromRunId === undefined) return true;
  const access = await enforceReviewRunAccess(input.giveFromRunId, actor, "approveHitl", roleHints, { includeOrgId: true });
  return access.ok && access.orgId === orgId;
}

/** What a waiver names: the review's agent and type, its type from any agent, or anything its agent writes. */
export type ReviewWaiverGrain = "agent-and-type" | "type" | "agent";

export type GiveReviewWaiverResult =
  | { readonly ok: true; readonly waiver: ReviewWaiver }
  | { readonly ok: false; readonly reason: "not-found" | "forbidden" | "no-scope" | "agent-unreadable" };

/**
 * Give a waiver from an open review, for the scope its run belongs to. The scope,
 * the agent and the artifact type are read here, never taken from the caller, who
 * names only the review, the artifact in it and what the waiver is to cover.
 */
export async function giveReviewWaiver(input: {
  person: ReviewWaiverPerson;
  runId: string;
  reviewTaskId: string;
  artifactId: string;
  grain: ReviewWaiverGrain;
}): Promise<GiveReviewWaiverResult> {
  const { person, runId, artifactId, grain } = input;
  const gate = await readReviewGate(runId, input.reviewTaskId);
  if (!gate || gate.orgId !== person.orgId || gate.status !== "pending" || !gate.pinnedTargets.some((t) => t.artifactId === artifactId)) {
    return { ok: false, reason: "not-found" };
  }
  const run = await readRunFacts(runId);
  if (!run || run.orgId !== person.orgId) return { ok: false, reason: "not-found" };
  if (!run.scope) return { ok: false, reason: "no-scope" };
  if (!(await mayActOnReviewWaivers({ person, scope: run.scope, giveFromRunId: runId }))) return { ok: false, reason: "forbidden" };

  const [artifact] = await db
    .select({ type: objectsRef.type })
    .from(objectsRef)
    .where(and(eq(objectsRef.id, artifactId), eq(objectsRef.orgId, person.orgId), isNull(objectsRef.deletedAt)))
    .limit(1);
  if (!artifact) return { ok: false, reason: "not-found" };

  const agentPackageName = grain === "type" ? null : run.agentPackageName;
  const agentFlowDigest = agentPackageName === null ? null : await readAgentFlowDigest(runId);
  if (grain !== "type" && (agentPackageName === null || agentFlowDigest === null)) return { ok: false, reason: "agent-unreadable" };

  const values = {
    orgId: person.orgId,
    scopeKind: run.scope.scopeKind,
    scopeId: run.scope.scopeId,
    agentPackageName,
    agentFlowDigest,
    artifactType: grain === "agent" ? null : artifact.type,
    givenBy: person.actor.userId!,
    givenRunId: runId,
  };
  const waiver = await db.transaction(async (tx) => {
    // One at a time per scope, so two people giving the same waiver leave one row.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${["review-waiver", values.orgId, values.scopeKind, values.scopeId].join("|")}, 0))`);
    const [live] = await tx
      .select()
      .from(artifactReviewWaivers)
      .where(
        and(
          eq(artifactReviewWaivers.orgId, values.orgId),
          eq(artifactReviewWaivers.scopeKind, values.scopeKind),
          eq(artifactReviewWaivers.scopeId, values.scopeId),
          agentPackageName === null ? isNull(artifactReviewWaivers.agentPackageName) : eq(artifactReviewWaivers.agentPackageName, agentPackageName),
          values.artifactType === null ? isNull(artifactReviewWaivers.artifactType) : eq(artifactReviewWaivers.artifactType, values.artifactType),
          isNull(artifactReviewWaivers.takenBackAt),
        ),
      )
      .for("update");
    if (live && live.agentFlowDigest === agentFlowDigest) return live;
    // Given again for a changed agent: the new waiver replaces the old one, whose records keep it.
    if (live) {
      await tx
        .update(artifactReviewWaivers)
        .set({ takenBackBy: values.givenBy, takenBackAt: sql`now()` })
        .where(eq(artifactReviewWaivers.id, live.id));
    }
    const [given] = await tx.insert(artifactReviewWaivers).values({ id: randomUUID(), ...values }).returning();
    return given!;
  });
  return { ok: true, waiver: toWaiver(waiver) };
}

/** The scope's waivers in force, oldest first, for a person in it; null for anyone else. */
export async function listReviewWaivers(input: { person: ReviewWaiverPerson; scope: AssignmentScope }): Promise<ReviewWaiver[] | null> {
  if (!(await mayActOnReviewWaivers(input))) return null;
  const rows = await db
    .select()
    .from(artifactReviewWaivers)
    .where(
      and(
        eq(artifactReviewWaivers.orgId, input.person.orgId),
        eq(artifactReviewWaivers.scopeKind, input.scope.scopeKind),
        eq(artifactReviewWaivers.scopeId, input.scope.scopeId),
        isNull(artifactReviewWaivers.takenBackAt),
      ),
    )
    .orderBy(asc(artifactReviewWaivers.givenAt), asc(artifactReviewWaivers.id));
  return rows.map(toWaiver);
}

/** Take a waiver back. False when there is none in force that this person may act on (which of the two is not told). */
export async function takeBackReviewWaiver(input: { person: ReviewWaiverPerson; waiverId: string }): Promise<boolean> {
  const inForce = and(
    eq(artifactReviewWaivers.id, input.waiverId),
    eq(artifactReviewWaivers.orgId, input.person.orgId),
    isNull(artifactReviewWaivers.takenBackAt),
  );
  const [row] = await db.select().from(artifactReviewWaivers).where(inForce).limit(1);
  if (!row || !(await mayActOnReviewWaivers({ person: input.person, scope: toWaiver(row).scope }))) return false;
  const taken = await db
    .update(artifactReviewWaivers)
    .set({ takenBackBy: input.person.actor.userId!, takenBackAt: sql`now()` })
    .where(inForce)
    .returning({ id: artifactReviewWaivers.id });
  return taken.length === 1;
}

import "server-only";

// ---------------------------------------------------------------------------
// lifecycle-review-orchestration-store (cinatra#2039, epic #2037 S1)
//
// The PERSISTENCE + DRIVE half of automatic review. S0 (#2038) landed the pure
// lattice, the transactional produced-event outbox, the gate store, the
// continuation park, and every contract FENCED — with NO production consumers.
// This store is the consumer S1 ships: it turns a durable `ArtifactProduced`
// event into a policy-matched review gate with ZERO agent-side wiring, holds an
// external artifact's downstream effect until the review decision, resumes a
// checkpointed producing run when its gate resolves, and expires/dispositions a
// gate per policy.
//
//   sweepReviewOrchestration      — drain PENDING produced-outbox events: resolve
//                                   the injected context (artifact type, org
//                                   bound, compiled manifest) that the pure
//                                   `planReviewForEvent` needs, apply the plan
//                                   (create an idempotent auto-gate + link it back
//                                   onto the event + park a checkpointed run), and
//                                   mark the event processed. Effects are
//                                   idempotent (gate emit is idempotent on
//                                   (run,task), the park on (run,event,checkpoint),
//                                   mark-processed a CAS), so at-least-once
//                                   orchestration NEVER duplicates a gate.
//   isArtifactEffectHeld          — the effects-gating predicate. Resolves the
//                                   produced event + its linked gate status and
//                                   defers to the pure `evaluateEffectHold`: an
//                                   ungated / non-external artifact flows; an
//                                   external one is HELD while its gate is pending
//                                   (fail-closed before orchestration runs).
//   sweepLifecycleGateMaintenance — the disposition + TTL/expiry + park-release
//                                   drain: apply reject tombstones to the objects
//                                   store; expire due auto-gates (optional →
//                                   auto-resolve+release; required → keep blocking
//                                   + notify); release checkpointed parks whose
//                                   auto-gate resolved.
//
// Boot-loaded (route-graph ratchet): the background-job registry never imports
// this module; the boot system-loops phase registers `sweep*` into a globalThis
// runner slot behind the S1 activation switch. That switch is DEFAULT-ON (the
// #2047 ruling) and is honoured at three seams (see lifecycle-activation.ts):
// the emitters write the event row, the boot phase seeds the loops, and every
// drain here runs — unless a deployment sets
// `CINATRA_LIFECYCLE_REVIEW_ORCHESTRATION=off`, which makes the whole slice
// INERT at all three seams.
// ---------------------------------------------------------------------------

import { and, asc, eq, inArray, isNotNull, isNull, lte, sql } from "drizzle-orm";
import { pgSchema, text, timestamp } from "drizzle-orm/pg-core";

import { db, agentBuilderPool } from "./db";
import {
  artifactProducedOutbox,
  artifactReviewGates,
  artifactReviewDispositions,
  lifecycleContinuationPark,
  agentTemplates,
  agentRuns,
} from "./schema";
import {
  emitArtifactReviewGate,
  readReviewGate,
  ArtifactReviewGateError,
} from "./artifact-review-gate-store";
import { markProducedEventProcessed } from "./lifecycle-produced-outbox-store";
import { findDeclaredGateForPair, lockProducedEventLink } from "./lifecycle-declared-review-gate";
import { dispatchAutoGateOpen, dispatchAutoGateResolved } from "./run-wait-notifier";
import { resolveOrgPolicyRule } from "./lifecycle-policy-store";
import { maybeParkCheckpoint, sweepParks } from "./lifecycle-continuation-park-store";

import { isLifecycleReviewOrchestrationActive } from "@/lib/lifecycle/lifecycle-activation";
import {
  proveReviewBinding,
  writeProvenanceFromLedgerPaths,
  type ProducedWriteProvenance,
  type ReviewBinding,
} from "@/lib/lifecycle/lifecycle-review-core";
import { producedEventId } from "@/lib/lifecycle/lifecycle-produced-event";
import {
  autoReviewEventId,
  isAutoReviewTaskId,
  isBatchAutoReviewTaskId,
  batchPartitionReviewTaskId,
  planReviewForEvent,
  type ProducedEventAxes,
  type ReviewOrchestrationContext,
  type ReviewOrchestrationPlan,
} from "@/lib/lifecycle/lifecycle-orchestration";
import { partitionBatchTargets } from "@/lib/lifecycle/lifecycle-batch";
import {
  sealBatchEpoch,
  closeBatchEpoch,
  resolveOpenBatchEpoch,
  listOpenBatchEpochs,
  readRepair,
  type RepairRow,
} from "./lifecycle-repair-store";
import { dispatchPendingProducerRepairs, repairIdFromRunId } from "./lifecycle-repair-dispatch-store";
import type {
  CompiledManifestLifecycle,
  DestinationClass,
  LifecycleCheckpoint,
  LifecycleOriginKind,
} from "@/lib/lifecycle/lifecycle-policy";
import { isExternalEffectClass } from "@/lib/lifecycle/lifecycle-policy";
import type { ContinuationMode } from "@/lib/lifecycle/lifecycle-produced-event";

// ---------------------------------------------------------------------------
// Config.
// ---------------------------------------------------------------------------

/** The default lifetime an AUTO-created review gate carries. On expiry an
 * optional gate auto-resolves (releasing its held effect) and a required gate
 * keeps blocking + notifies (ops). The end of the waiting time is not a person's
 * decision, so a gate over an artifact of an outward destination class
 * (`isExternalEffectClass`) counts as required here: it stays pending until a
 * person decides. A gate over an artifact of class `none` lapses as described.
 * Flow-authored gates set NO `expires_at`, so
 * the expiry drain never touches them (its predicate is `expires_at IS NOT
 * NULL`). Seven days: long enough that a human reviewer is the norm, bounded so a
 * forgotten optional gate cannot pin an effect forever. */
export const AUTO_REVIEW_GATE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** The synthetic run id an auto-gate carries when the produced event names no
 * producing run (a direct upload). A durable-local upload is `user_provided` /
 * non-external, so the lattice SKIPS its review (no gate) — this fallback is only
 * reached by an anomalous run-less agent_produced event, keeping the gate
 * durable + ops-visible rather than silently dropped. */
function orphanRunId(eventId: string): string {
  return `lifecycle-orphan:${eventId}`;
}

// ---------------------------------------------------------------------------
// A minimal read-only projection of `objects` — the artifact TYPE + tenancy +
// liveness the review context resolves. Defined LOCALLY (a second pgSchema
// instance over the SAME app schema) so this agents-package store reads
// `objects.type` without depending on the host objects-store drizzle table.
// ---------------------------------------------------------------------------

const appSchema = pgSchema(process.env.SUPABASE_SCHEMA?.trim() ?? "cinatra");
const objectsRef = appSchema.table("objects", {
  id: text("id").primaryKey(),
  orgId: text("org_id"),
  type: text("type").notNull(),
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
});

// A minimal read-only projection of the artifact-materialization ledger
// (cinatra#3476): HOW one recorded write was produced. Same posture as
// `objectsRef` above — a local table over the SAME app schema — so this store can
// ask a write for its own provenance without depending on the host ledger module
// (server-only, and on the pooled-db graph).
const materializationsRef = appSchema.table("artifact_materializations", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  runId: text("run_id").notNull(),
  artifactId: text("artifact_id"),
  representationRevisionId: text("representation_revision_id"),
  path: text("path").notNull(),
});

// ---------------------------------------------------------------------------
// Context resolution — the axes the pure lattice needs that DO NOT live on the
// event row: the artifact TYPE, the org bound, and the producing agent's
// compiled manifest lifecycle declarations.
// ---------------------------------------------------------------------------

type ResolveContextResult =
  | { ok: true; ctx: ReviewOrchestrationContext }
  | { ok: false; reason: string };

/** Parse the JSON-as-text `agent_templates.lifecycle_config` into the compiled
 * manifest lifecycle shape. Best-effort + fail-soft: a malformed / absent value
 * yields `undefined` (the lattice then uses core defaults), never a throw. */
function parseCompiledManifest(raw: string | null): CompiledManifestLifecycle | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return undefined;
    const checkpoints: readonly LifecycleCheckpoint[] = ["recommendation", "review", "verification"];
    const requestedSkips = Array.isArray(parsed.requestedSkips)
      ? parsed.requestedSkips.filter((c): c is LifecycleCheckpoint =>
          typeof c === "string" && (checkpoints as readonly string[]).includes(c),
        )
      : undefined;
    const producedTypes = Array.isArray(parsed.producedTypes)
      ? parsed.producedTypes.filter((t): t is string => typeof t === "string")
      : undefined;
    const repairCapable = typeof parsed.repairCapable === "boolean" ? parsed.repairCapable : undefined;
    return { requestedSkips, producedTypes, repairCapable };
  } catch {
    return undefined;
  }
}

/** Resolve the producing agent's compiled manifest lifecycle from the event's
 * `producerRunId` → the run's template → `lifecycle_config`. Best-effort: any
 * missing link yields `undefined` (core-default lattice). */
/**
 * The producing agent's own declarations: its compiled lifecycle refinements AND
 * whether it declares an artifact-bound output at all (cinatra#2929).
 *
 * ONE READ, ONE SNAPSHOT, for both. They live on the same template row, and one
 * review decision needs both — the binding proof reads the second, the policy
 * reads the first. Reading them separately would cost a second round trip AND
 * open a window in which a concurrent recompile answers the binding from one
 * template state and the policy from another, so the two halves are resolved
 * together and threaded through the decision.
 *
 * VERSION-PINNED, not template-scoped. `agent_templates` is a MUTABLE row a
 * reinstall or recompile overwrites in place, while a run is PINNED to the
 * `package_version` it was created against. Trusting the template's CURRENT
 * `has_artifact_bindings` unconditionally would let an in-flight run silently
 * lose its review the moment the template moved on: v1 declares a binding, a run
 * starts pinned to v1, a reinstall to a v2 without bindings flips the row to
 * `false`, and the v1 run's own write would be settled with no review at all —
 * irreversibly, because the event is marked processed. So the flag is trusted
 * ONLY while the row's current `package_version` still equals the run's; a
 * moved-on template, or an unpinned run whose floating tag can move under it,
 * reads as UNKNOWN and keeps its review. The run-completion materializer applies
 * the identical rule to the identical column, for the identical reason.
 *
 * Best-effort in the same sense the manifest read always was: any missing link
 * yields `undefined` for the manifest and `null` for the declaration, and `null`
 * is UNKNOWN, never "no bindings" — see `ProducedOutputDeclaration`.
 */
type ProducerDeclarations = {
  manifest: CompiledManifestLifecycle | undefined;
  hasArtifactBindings: boolean | null;
};

const NO_DECLARATIONS: ProducerDeclarations = {
  manifest: undefined,
  hasArtifactBindings: null,
};

async function resolveProducerDeclarations(
  producerRunId: string | null,
): Promise<ProducerDeclarations> {
  if (!producerRunId) return NO_DECLARATIONS;
  try {
    const [run] = await db
      .select({ templateId: agentRuns.templateId, packageVersion: agentRuns.packageVersion })
      .from(agentRuns)
      .where(eq(agentRuns.id, producerRunId))
      .limit(1);
    if (!run?.templateId) return NO_DECLARATIONS;
    const [tmpl] = await db
      .select({
        lifecycleConfig: agentTemplates.lifecycleConfig,
        hasArtifactBindings: agentTemplates.hasArtifactBindings,
        packageVersion: agentTemplates.packageVersion,
      })
      .from(agentTemplates)
      .where(eq(agentTemplates.id, run.templateId))
      .limit(1);
    const pinHolds =
      typeof run.packageVersion === "string" &&
      run.packageVersion.length > 0 &&
      typeof tmpl?.packageVersion === "string" &&
      tmpl.packageVersion === run.packageVersion;
    // THE MANIFEST IS PINNED TOO, and by a different rule, because the two
    // declarations fail in different directions.
    //
    // `hasArtifactBindings: false` REMOVES a review, so it is trusted only while
    // the pin HOLDS — an unpinned run's floating tag can move under it, and the
    // materializer applies the same rule to the same column.
    //
    // A manifest `requestedSkips: ["review"]` also removes a review, so a
    // template PROVABLY on another version must not supply it: a run pinned to a
    // version that declared no skip would otherwise lose its review to a skip
    // some later version declared. But an UNPINNED run keeps its manifest, which
    // is the behaviour it has always had: dropping it there would stop honouring
    // an agent's declared skip for every run without a pin, which is a change to
    // when the policy applies and no part of what this slice was asked to do.
    const pinContradicted =
      typeof run.packageVersion === "string" &&
      run.packageVersion.length > 0 &&
      typeof tmpl?.packageVersion === "string" &&
      tmpl.packageVersion !== run.packageVersion;
    return {
      manifest: pinContradicted
        ? undefined
        : parseCompiledManifest(tmpl?.lifecycleConfig ?? null),
      hasArtifactBindings:
        pinHolds && typeof tmpl?.hasArtifactBindings === "boolean"
          ? tmpl.hasArtifactBindings
          : null,
    };
  } catch {
    return NO_DECLARATIONS;
  }
}

/**
 * Is this recorded write bound to an artifact the agent DECLARED it produces?
 *
 * The produced half of the one review core's binding proof (cinatra#2929). Asked
 * BEFORE the policy on every produced path — the per-event one and the batch one
 * alike — because an agent whose outputs are bound to no artifact never reaches a
 * review, and "never" is not something an organization rule should have to say.
 *
 * A refusal here is `no-gate`, not `not-classifiable`: the event is perfectly
 * classifiable and the answer is that no review exists for it.
 */
function proveProducedBinding(
  row: ProducedEventRow,
  declarations: ProducerDeclarations,
  writeProvenance: ProducedWriteProvenance,
): ReviewBinding {
  return proveReviewBinding({
    kind: "produced-output",
    produces: { hasArtifactBindings: declarations.hasArtifactBindings },
    writeEvent: toAxes(row),
    writeProvenance,
  });
}

/** Nothing recorded how this write was produced. UNKNOWN, never a refusal. */
const UNKNOWN_WRITE_PROVENANCE: ProducedWriteProvenance = {
  materializationPath: null,
};

/** The read-back identity (org, run, artifact, revision) is not the ledger's
 *  unique key, so it may name more than one row; the reading takes them all and
 *  is order-independent. A small ceiling keeps one write's read bounded. */
const LEDGER_PROVENANCE_SCAN = 16;

/**
 * How the write this event reports was PRODUCED (cinatra#3476).
 *
 * The binding proof is asked PER ARTIFACT, and the answer does not live on the
 * produced-outbox row: the row names the artifact and its revision, never the
 * output the write came from. The materialization ledger does — one finalized row
 * per write, carrying the `path` it took (`end_node_binding` for a declared
 * binding, `default_road` for the pickup that files what no binding named) — and
 * the write's (org, run, artifact, revision) reads it back.
 *
 * A run-less event (a direct upload, which no run ledger names) is UNKNOWN, and
 * unknown leaves the decision where it was. A FAILED READ is not unknown and is
 * NOT swallowed: a refusal on this path marks the event processed for good, so a
 * read that could not be made must never read as "nothing recorded" — it throws,
 * the sweep leaves the event PENDING (the caller's per-production and per-event
 * catches say so in as many words), and the next pass asks again.
 */
async function resolveWriteProvenance(
  row: ProducedEventRow,
): Promise<ProducedWriteProvenance> {
  if (!row.producerRunId) return UNKNOWN_WRITE_PROVENANCE;
  const ledgerRows = await db
    .select({ path: materializationsRef.path })
    .from(materializationsRef)
    .where(
      and(
        eq(materializationsRef.orgId, row.orgId),
        eq(materializationsRef.runId, row.producerRunId),
        eq(materializationsRef.artifactId, row.artifactId),
        eq(
          materializationsRef.representationRevisionId,
          row.representationRevisionId,
        ),
      ),
    )
    .limit(LEDGER_PROVENANCE_SCAN);
  return writeProvenanceFromLedgerPaths(
    ledgerRows.flatMap((ledgerRow) =>
      typeof ledgerRow.path === "string" ? [ledgerRow.path] : [],
    ),
  );
}

/** Resolve the review-orchestration context for a produced event. Returns a
 * `not-classifiable` reason when the artifact's `objects` row is missing or
 * tombstoned (the artifact was deleted between production and orchestration) —
 * the caller then leaves the artifact ungated. */
async function resolveReviewContext(
  event: ProducedEventRow,
  declarations?: ProducerDeclarations,
): Promise<ResolveContextResult> {
  const [obj] = await db
    .select({ type: objectsRef.type, deletedAt: objectsRef.deletedAt })
    .from(objectsRef)
    .where(and(eq(objectsRef.id, event.artifactId), eq(objectsRef.orgId, event.orgId)))
    .limit(1);
  if (!obj) return { ok: false, reason: "objects row not found — artifact ungated" };
  if (obj.deletedAt) return { ok: false, reason: "artifact tombstoned before orchestration — ungated" };

  const originKind = event.originKind as LifecycleOriginKind;
  const destinationClass = event.destinationClass as DestinationClass;
  const orgRule = await resolveOrgPolicyRule(event.orgId, {
    checkpoint: "review",
    artifactType: obj.type,
    destinationClass,
    originKind,
  });
  // THE SAME SNAPSHOT the binding was proved against, when the caller has one.
  // A caller that has not resolved them yet (the expiry re-evaluation paths)
  // reads them here; a caller mid-decision passes what it already read, so the
  // binding and the policy can never answer from two template states.
  const { manifest } =
    declarations ?? (await resolveProducerDeclarations(event.producerRunId));

  return {
    ok: true,
    ctx: {
      artifactType: obj.type,
      // Review's core default does NOT branch on humanPresent (only
      // recommendation does), so this is inert for the REVIEW checkpoint; it is
      // passed to keep the pure input total.
      humanPresent: false,
      orgRule,
      manifest,
    },
  };
}

// ---------------------------------------------------------------------------
// Produced-event row read.
// ---------------------------------------------------------------------------

interface ProducedEventRow {
  eventId: string;
  orgId: string;
  artifactId: string;
  representationRevisionId: string;
  emitter: string;
  producerRunId: string | null;
  producerAgentId: string | null;
  originKind: string;
  destinationClass: string;
  continuationMode: string;
  continuationAddress: string | null;
  status: string;
  /** cinatra#4762: the producing attempt's reset generation, stamped when the event was written (null or absent: an
   *  event written before the column existed, of an unknown attempt). */
  producerRunGeneration?: number | null;
}

/** cinatra#4762: the generation an automatic review of these events is stamped with: the producing attempt's, carried
 *  by the events since production. "unknown" when one carries none (written before the column existed): the review is
 *  stamped null, which holds every attempt's publish fence while it is open (fail closed: it may be this attempt's
 *  output). -1 (never counts) when they carry different generations. */
function producedGeneration(rows: ReadonlyArray<Pick<ProducedEventRow, "producerRunGeneration">>): number | "unknown" {
  if (rows.some((r) => r.producerRunGeneration == null)) return "unknown";
  const [first] = rows;
  const g = first?.producerRunGeneration;
  return typeof g === "number" && Number.isSafeInteger(g) && rows.every((r) => r.producerRunGeneration === g) ? g : -1;
}

function toAxes(row: ProducedEventRow): ProducedEventAxes {
  return {
    eventId: row.eventId,
    artifactId: row.artifactId,
    representationRevisionId: row.representationRevisionId,
    originKind: row.originKind as LifecycleOriginKind,
    destinationClass: row.destinationClass as DestinationClass,
    continuationMode: row.continuationMode as ContinuationMode,
  };
}

/** The full produced-outbox projection every drain reads (single-sourced so the
 * sweep, the per-run membership fetch, and the expiry re-eval agree). */
const PRODUCED_OUTBOX_COLUMNS = {
  eventId: artifactProducedOutbox.eventId,
  orgId: artifactProducedOutbox.orgId,
  artifactId: artifactProducedOutbox.artifactId,
  representationRevisionId: artifactProducedOutbox.representationRevisionId,
  emitter: artifactProducedOutbox.emitter,
  producerRunId: artifactProducedOutbox.producerRunId,
  producerAgentId: artifactProducedOutbox.producerAgentId,
  originKind: artifactProducedOutbox.originKind,
  destinationClass: artifactProducedOutbox.destinationClass,
  continuationMode: artifactProducedOutbox.continuationMode,
  continuationAddress: artifactProducedOutbox.continuationAddress,
  status: artifactProducedOutbox.status,
  producerRunGeneration: artifactProducedOutbox.producerRunGeneration,
} as const;

/** The COMPLETE pending membership of ONE production `(orgId, producerRunId)`,
 * oldest-first, bounded. Fetching a production's full pending set (rather than a
 * raw-event fetch window) is what makes the batch seal PROVABLE over the whole
 * production, independent of the per-pass production limit. `MAX_BATCH_MEMBERSHIP`
 * caps a pathological production; a larger one seals in successor sub-batches. */
async function fetchPendingByRun(
  orgId: string,
  producerRunId: string,
  cap: number,
): Promise<ProducedEventRow[]> {
  return db
    .select(PRODUCED_OUTBOX_COLUMNS)
    .from(artifactProducedOutbox)
    .where(
      and(
        eq(artifactProducedOutbox.status, "pending"),
        eq(artifactProducedOutbox.orgId, orgId),
        eq(artifactProducedOutbox.producerRunId, producerRunId),
      ),
    )
    .orderBy(asc(artifactProducedOutbox.createdAt))
    .limit(cap);
}

/** Sentinel returned when a production's drain was SKIPPED because another worker
 * holds its lock this pass. */
const PRODUCTION_CONTENDED = Symbol("production-contended");

/**
 * Run `fn` under a CLUSTER-WIDE postgres advisory lock keyed on the production
 * `(orgId, producerRunId)`, so two concurrent passes never seal DIVERGENT
 * memberships of a still-growing production into overlapping gates: whoever holds
 * the lock snapshots + seals the membership exclusively; the other pass SKIPS this
 * production (returns the contended sentinel) and retries next cycle, by when the
 * holder has marked its members processed (so only genuinely-new revisions remain,
 * a clean successor batch). The lock is held on a DEDICATED pooled client for the
 * drain; the drain's own writes go through the shared `db` pool — the advisory lock
 * is a pure mutex, not tied to the data path. Released in `finally`.
 */
async function withProductionLock<T>(
  orgId: string,
  producerRunId: string,
  fn: () => Promise<T>,
): Promise<T | typeof PRODUCTION_CONTENDED> {
  const lockKey = `lifecycle-review-production::${orgId}::${producerRunId}`;
  const client = await agentBuilderPool.connect();
  try {
    const acquired = await client.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_lock(hashtext($1)) AS locked",
      [lockKey],
    );
    if (!acquired.rows[0]?.locked) return PRODUCTION_CONTENDED;
    try {
      return await fn();
    } finally {
      await client.query("SELECT pg_advisory_unlock(hashtext($1))", [lockKey]);
    }
  } finally {
    client.release();
  }
}

/**
 * Finish an already-linked (but still pending) event: it was gated by a prior pass
 * (a crash between the gate emit/link and the mark). Before marking processed,
 * idempotently ensure a CHECKPOINTED run's park exists — a crash between LINK and
 * PARK must never let this settle-path mark the event done while the run never
 * parked (that would bypass the checkpoint). The park is keyed on the SAME gate id
 * the event is linked to. Best-effort re-plan: an unresolvable context / async run
 * has no park to ensure, so it just marks.
 */
async function settleAlreadyLinkedEvent(row: ProducedEventRow): Promise<void> {
  if (row.continuationAddress) {
    const context = await resolveReviewContext(row);
    if (context.ok) {
      const plan = planReviewForEvent(toAxes(row), context.ctx);
      if (plan.action === "create-gate" && plan.continuationMode === "checkpointed" && plan.park) {
        await maybeParkCheckpoint(plan.park, {
          runId: row.producerRunId ?? orphanRunId(row.eventId),
          eventId: row.eventId,
          policyDecisionId: row.continuationAddress,
        });
      }
    }
  }
  await markProducedEventProcessed(row.eventId);
}

// ---------------------------------------------------------------------------
// The per-event orchestration (idempotent).
// ---------------------------------------------------------------------------

export type OrchestrateOutcome =
  | "gate-created"
  /** A template-declared gate of the same run already pins this exact revision;
   * the event was linked to it and no automatic gate was opened (cinatra#4225). */
  | "gate-reused"
  | "no-gate"
  | "not-classifiable"
  | "already-processed";

/** What a reuse did with the event (see `reuseDeclaredGate`). */
type ReuseResult = "linked" | "settled" | "absent" | "unpinned";

/**
 * Link a produced event to the declared gate that already reviews its revision,
 * in the automatic road's own order: park (checkpointed) -> link -> mark. No
 * notification and no suggestions: the declared gate is not new, and its own
 * road already announced it.
 *
 * cinatra#4245: the row this sweep read may be stale, so the link is decided under
 * the event's row lock, and the park, the link and the mark are written in the
 * transaction that holds it: a second decider waits for the commit and then reads
 * the event linked and processed. Under the lock:
 *   - an event that names a gate by now stays on THAT gate (`settled`; a still
 *     pending one is finished park-safe after the commit);
 *   - an event row that is gone gets no link and no park (`absent`);
 *   - an event whose revision no declared gate pins any more gets no link and stays
 *     pending, so the next sweep plans it again (`unpinned`);
 *   - otherwise the event is linked to the declared gate read under the lock (the
 *     oldest that pins the revision), not to the caller's earlier lookup.
 * Returns what happened, so that only `linked` counts as a reuse.
 */
async function reuseDeclaredGate(
  row: ProducedEventRow,
  plan: Extract<ReviewOrchestrationPlan, { action: "create-gate" }>,
): Promise<ReuseResult> {
  const decided = await db.transaction(async (tx) => {
    const link = await lockProducedEventLink(tx, row.eventId);
    if (link.kind !== "unlinked") return link;
    const gateId = link.declaredGateId;
    if (!gateId) return { kind: "unpinned" as const };
    if (plan.continuationMode === "checkpointed" && plan.park) {
      await maybeParkCheckpoint(plan.park, {
        runId: row.producerRunId ?? orphanRunId(row.eventId),
        eventId: row.eventId,
        policyDecisionId: gateId,
      }, tx);
    }
    await tx
      .update(artifactProducedOutbox)
      .set({ continuationAddress: gateId })
      .where(and(eq(artifactProducedOutbox.eventId, row.eventId), isNull(artifactProducedOutbox.continuationAddress)));
    await markProducedEventProcessed(row.eventId, tx);
    return { kind: "linked" as const };
  });
  if (decided.kind === "absent") return "absent";
  if (decided.kind === "settled") {
    if (decided.status === "pending") await settleAlreadyLinkedEvent({ ...row, continuationAddress: decided.continuationAddress });
    return "settled";
  }
  return decided.kind;
}

/** The per-event outcome of a reuse: only a made link is `gate-reused`; an event
 * left pending for the next sweep is `no-gate`; a settled or gone event is
 * `already-processed`. */
function reuseOutcome(result: ReuseResult): OrchestrateOutcome {
  if (result === "linked") return "gate-reused";
  if (result === "unpinned") return "no-gate";
  return "already-processed";
}

/**
 * Emit an automatic gate only under the event's row lock (cinatra#4245).
 *
 * The declared-gate lookup runs before the automatic gate opens, and a review
 * step can open its declared gate in between. So the emit runs in one
 * transaction that first locks the event's row and reads its link there:
 *   - an event that names a gate by now, or that is not pending, is `settled`;
 *   - an event whose row is gone is `settled` as `absent`: a gate emitted for it
 *     would name no event and could never be linked or released;
 *   - an event whose revision a declared gate pins by now is `declared`;
 *   - only an event still unlinked with no declared gate gets the automatic
 *     gate, emitted in this transaction, so an emit error leaves no gate.
 */
type EventLockState =
  | { kind: "settled"; status: string; continuationAddress: string | null }
  | { kind: "declared"; gateId: string }
  | { kind: "free" };

type EventLockTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function readEventLockState(tx: EventLockTx, eventId: string): Promise<EventLockState> {
  const link = await lockProducedEventLink(tx, eventId);
  if (link.kind === "absent") return { kind: "settled", status: "absent", continuationAddress: null };
  if (link.kind === "settled") return link;
  return link.declaredGateId ? { kind: "declared", gateId: link.declaredGateId } : { kind: "free" };
}

/** The batch form too: lock every member's row, in event-id order, and emit only
 * when every member is free. Otherwise emit nothing and hand back each member's
 * state. A gone row is not pending, so it never holds the epoch open. */
async function emitUnderEventLocks<T>(
  rows: ProducedEventRow[],
  emit: (tx: EventLockTx) => Promise<T>,
): Promise<{ kind: "emitted"; emitted: T } | { kind: "withheld"; states: Map<string, EventLockState> }> {
  return db.transaction(async (tx) => {
    const states = new Map<string, EventLockState>();
    for (const row of [...rows].sort((a, b) => (a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0))) {
      states.set(row.eventId, await readEventLockState(tx, row.eventId));
    }
    if ([...states.values()].some((state) => state.kind !== "free")) return { kind: "withheld" as const, states };
    return { kind: "emitted" as const, emitted: await emit(tx) };
  });
}

/** Test seam (cinatra#4245): the batch lock is reached by the sweep with one row per
 * gate today, so the real-store suite calls it directly to pin its lock order. */
export const __testOnly = { emitUnderEventLocks };

/**
 * Orchestrate ONE produced event: resolve context, plan the REVIEW checkpoint,
 * apply the plan (idempotent gate + effect linkage + checkpointed park), and mark
 * the event processed. Total + idempotent — a replay re-derives the same gate key
 * and parks the same (run,event,checkpoint), so re-running never duplicates.
 */
/** How a production on a REPAIR RUN relates to its repair (cinatra#2047 D-1). */
type RepairRunProductionClaim =
  /** Not a repair-run production (or no repair claims it) — gate it normally. */
  | "not-claimed"
  /** A repair is open and has not answered yet — leave the event PENDING. */
  | "awaiting-response"
  /** The repair landed and pinned THIS production in its successor gate. */
  | "successor-gated";

/** The repair (if any) whose DELIVERY minted this run. Read once per production by
 * the sweep — `claimForMember` is then pure over it, so a 1000-member production
 * costs one repair read instead of one per member (the exported single-event path
 * re-reads it for its own defensive classification, so a lone surviving member
 * costs two). Null for an ordinary producing run. */
async function repairForRun(producerRunId: string | null): Promise<RepairRow | null> {
  const repairId = repairIdFromRunId(producerRunId);
  if (!repairId) return null;
  return readRepair(repairId);
}

/** PURE claim of one production against its run's repair row. */
function claimForMember(
  repair: RepairRow | null,
  row: { artifactId: string; representationRevisionId: string },
): RepairRunProductionClaim {
  if (!repair) return "not-claimed";
  if (repair.status === "requested" || repair.status === "dispatched") return "awaiting-response";
  if (
    repair.status === "repaired" &&
    repair.successorArtifactId === row.artifactId &&
    repair.successorRepresentationRevisionId === row.representationRevisionId
  ) {
    return "successor-gated";
  }
  // cinatra#4264 B1b: a Regenerate segment run's own write was re-filed onto
  // the reviewed artifact as the successor. Its produced event is the SAME
  // work under the successor gate, never a second review: settle it.
  if (
    repair.status === "repaired" &&
    typeof repair.sourceArtifactId === "string" &&
    repair.sourceArtifactId === row.artifactId &&
    repair.sourceRepresentationRevisionId === row.representationRevisionId
  ) {
    return "successor-gated";
  }
  return "not-claimed";
}

async function classifyRepairRunProduction(row: ProducedEventRow): Promise<RepairRunProductionClaim> {
  return claimForMember(await repairForRun(row.producerRunId), row);
}

/**
 * Apply the repair-run claim to the pending members of ONE production and return
 * the members that still need ORDINARY orchestration (cinatra#2047 OBS-2).
 *
 * The classification above lived only inside `orchestrateProducedEvent`, i.e. only
 * on the SINGLE-artifact path. A production with a second pending event routes to
 * `orchestrateProducedBatch` instead, which never consulted the repair row — so a
 * landed repair's SUCCESSOR revision was swept into the coalesced batch membership
 * and pinned into a batch partition gate ALONGSIDE its own successor gate. That
 * double-gates the successor (#2114: "a repair successor is never double-gated";
 * #2040: "fresh gates for repaired targets"), and it re-points the successor
 * event's effect linkage onto the BATCH gate — so `isArtifactEffectHeld` /
 * `resolveArtifactEffectDisposition` answer through a gate that does NOT own the
 * revision (held after the successor gate approved; or released by a batch
 * approval the successor review never made).
 *
 * Hoisting the claim ahead of the batch/single routing decision makes it uniform:
 *   - `awaiting-response` → the member is EXCLUDED and left PENDING, so an open
 *     repair's productions never enter a sealed membership (the seal is frozen —
 *     a member sealed early could not be withdrawn once the repair lands).
 *   - `successor-gated`   → returned in `settle` to be marked processed (never
 *     gated here; its gate is the successor gate).
 *   - `not-claimed`       → returned in `eligible` for NORMAL auto-gating, which is
 *     exactly what #2114 rules for a second artifact on a repair run ("gated like
 *     any other").
 * Because the decision runs BEFORE the routing, a lone surviving member takes the
 * per-event path (a `lifecycle-review:<eventId>` gate) rather than a batch-of-one —
 * unless an OPEN epoch already exists, whose frozen membership still wins.
 *
 * An ALREADY-LINKED member is passed through untouched: it belongs to the
 * park-safe settle path (`settleAlreadyLinkedEvent`), which both orchestrators run
 * before any classification — this filter never re-decides a live linkage.
 *
 * PERSISTENCE-PURE (it writes nothing; it only tallies onto `summary` and returns
 * the two lists, the caller performing the `settle` marks), so the sweep can apply
 * the pre-fix epoch quarantine below before anything is mutated.
 */
function partitionRepairClaimedMembers(
  repair: RepairRow | null,
  members: ProducedEventRow[],
  summary: ReviewOrchestrationSweepSummary,
): { eligible: ProducedEventRow[]; settle: ProducedEventRow[] } {
  const eligible: ProducedEventRow[] = [];
  const settle: ProducedEventRow[] = [];
  for (const row of members) {
    if (row.continuationAddress) {
      eligible.push(row);
      continue;
    }
    const claim = claimForMember(repair, row);
    if (claim === "awaiting-response") {
      summary.noGate += 1;
      continue; // left PENDING on purpose — re-evaluated next sweep.
    }
    if (claim === "successor-gated") {
      settle.push(row);
      summary.noGate += 1;
      continue;
    }
    eligible.push(row);
  }
  return { eligible, settle };
}

export async function orchestrateProducedEvent(row: ProducedEventRow): Promise<OrchestrateOutcome> {
  if (row.status !== "pending") return "already-processed";
  // A still-pending event that ALREADY carries a gate linkage was orchestrated by
  // a prior pass (a gate emitted + linked, but a crash before the mark). It must
  // NOT be re-gated (which would orphan a second gate); finish it — ensuring a
  // checkpointed run's park (park-safe) before marking. Keeps the per-event and
  // batch paths idempotent against each other under a mid-pass crash + re-sweep.
  if (row.continuationAddress) {
    await settleAlreadyLinkedEvent(row);
    return "already-processed";
  }

  // A production ON A DISPATCHED REPAIR RUN (cinatra#2047 D-1) is a repair
  // SUCCESSOR, not a fresh production: its review gate is the repair's successor
  // gate, pinned by `submitRepairResponse` (never repinned under the reviewer),
  // so opening an auto-gate here would double-gate the same revision.
  //
  // FAIL-SAFE, not prefix-trusting (Codex round, finding B): a run id that merely
  // LOOKS like a repair run is not enough. The branch only suppresses the gate
  // when a repair actually claims this production, and it NEVER leaves a produced
  // revision permanently ungated:
  //   - repair still OPEN (`requested`/`dispatched`) → leave the event PENDING
  //     (do NOT mark processed) and re-evaluate on a later sweep. A crash between
  //     the successor production and `submitRepairResponse` therefore converges:
  //     either the response lands (and the successor gate governs) or the event is
  //     still pending and ops-visible — never silently dropped.
  //   - repair `repaired` and its successor IS this production → the successor
  //     gate exists; settle the event.
  //   - anything else (no repair row, escalated, a DIFFERENT successor) → fall
  //     through to NORMAL auto-gating, so the revision is gated like any other.
  const repairClaim = await classifyRepairRunProduction(row);
  if (repairClaim === "awaiting-response") return "no-gate";
  if (repairClaim === "successor-gated") {
    await markProducedEventProcessed(row.eventId);
    return "no-gate";
  }

  // THE BINDING, PROVED FIRST (cinatra#2929). A review exists only for
  // artifact-bound work: an agent that declares no artifact-bound output reaches
  // no review, whatever its writes and whatever the policy would have said.
  const declarations = await resolveProducerDeclarations(row.producerRunId);
  const binding = proveProducedBinding(
    row,
    declarations,
    await resolveWriteProvenance(row),
  );
  if (!binding.bound) {
    await markProducedEventProcessed(row.eventId);
    return "no-gate";
  }

  const context = await resolveReviewContext(row, declarations);
  if (!context.ok) {
    await markProducedEventProcessed(row.eventId);
    return "not-classifiable";
  }

  const plan = planReviewForEvent(toAxes(row), context.ctx);

  if (plan.action === "no-gate") {
    await markProducedEventProcessed(row.eventId);
    return "no-gate";
  }

  // A template-declared gate of this run already reviews this exact revision:
  // reuse it rather than open a second review of the same revision (cinatra#4225).
  const declaredGateId = await findDeclaredGateForPair(row);
  if (declaredGateId) {
    return reuseOutcome(await reuseDeclaredGate(row, plan));
  }

  // create-gate. The producing run is the gate's run when known; a run-less
  // agent_produced event falls back to a synthetic, ops-visible id.
  const runId = row.producerRunId ?? orphanRunId(row.eventId);
  let gateId: string;
  try {
    const decided = await emitUnderEventLocks([row], (tx) =>
      emitArtifactReviewGate({
        runId,
        orgId: row.orgId,
        reviewTaskId: plan.reviewTaskId,
        targets: [{ artifactId: row.artifactId, representationRevisionId: row.representationRevisionId }],
        expiresAt: new Date(Date.now() + AUTO_REVIEW_GATE_TTL_MS),
        runGeneration: producedGeneration([row]),
      }, tx),
    );
    if (decided.kind === "withheld") {
      const state = decided.states.get(row.eventId);
      if (state?.kind === "declared") {
        return reuseOutcome(await reuseDeclaredGate(row, plan));
      }
      if (state?.kind === "settled" && state.status === "pending") {
        await settleAlreadyLinkedEvent({ ...row, continuationAddress: state.continuationAddress });
      }
      return "already-processed";
    }
    const emitted = decided.emitted;
    gateId = emitted.gateId;
    // cinatra#2066 C2 — a NEW auto-gate just opened: fire the run-view
    // notification for its reviewer-resolvable audience. Only on a genuinely new
    // emit (`!idempotent`) so a replay / re-sweep never re-notifies, and only for
    // a REAL producing run (a synthetic orphan id resolves to no run, so the host
    // seam skips it — but gating here keeps the intent explicit). Best-effort by
    // construction: `dispatchAutoGateOpen` swallows every error so a notification
    // failure can never fail orchestration.
    if (!emitted.idempotent && row.producerRunId) {
      await dispatchAutoGateOpen({ runId, reviewTaskId: plan.reviewTaskId });
    }
    // cinatra#2570 (epic #2564 S6a) — the auditor's gate-bound SUGGESTION
    // producer, now resolving the projector BY KIND (enabler 0.15 of
    // `PLAN: Agents Lifecycle (C)`, cinatra#3028, closing cinatra#2950). This is
    // the choke point the successor store was always missing: a gate has just
    // frozen its targets, so there is exactly one set to propose against and
    // exactly one row to bind to. Only on a genuinely NEW emit — a re-sweep must
    // never re-derive a snapshot against a gate a reviewer may already be
    // reading.
    if (!emitted.idempotent) {
      await produceSuggestionsForPinnedTargets(emitted.gateId, row.orgId, [
        { artifactId: row.artifactId, representationRevisionId: row.representationRevisionId },
      ]);
    }
  } catch (err) {
    // A pin-conflict means a DIFFERENT gate already occupies (run, task) — an
    // invariant violation for a deterministic auto-task id. Leave the event
    // pending (do NOT mark processed) so a later sweep / ops can reconcile.
    if (err instanceof ArtifactReviewGateError) {
      console.error(
        `[lifecycle-review-orchestration] gate emit conflict for event=${row.eventId} run=${runId}: ${err.message}`,
      );
      return "no-gate";
    }
    throw err;
  }

  // CHECKPOINTED mode: the producing run PARKS on the review decision. The park's
  // policy-decision id is the gate id (the maintenance drain releases the park once
  // the gate resolves). ASYNC mode never parks (`plan.park` is null). PARK BEFORE
  // LINK so `linked ⟹ parked`: a crash between link and park (with the artifact
  // then tombstoned, so a re-plan can no longer resolve context) must never let the
  // settle path mark a linked checkpointed event processed without a park.
  if (plan.continuationMode === "checkpointed" && plan.park) {
    await maybeParkCheckpoint(plan.park, {
      runId,
      eventId: row.eventId,
      policyDecisionId: gateId,
    });
  }

  // Link the gate onto the event (the effects-gating join). Only stamp when
  // unset so a replay never re-points a live linkage.
  //
  // RETRY-CONVERGENT SEAM (cinatra#2065 Seam B). The create-gate and this link are
  // two statements; an interruption between them leaves the event PENDING and
  // UNLINKED (the gate exists, `continuation_address` still null,
  // `markProducedEventProcessed` never ran). Unlike the repair successor seam
  // (Seam A), this does NOT need one transaction: the event stays pending, so the
  // next orchestration sweep RE-PLANS it → `emitArtifactReviewGate` re-emits
  // IDEMPOTENTLY onto the SAME deterministic (run, task) with the SAME single
  // target (returns the existing gate) → this link stamps (still null) → the event
  // is marked processed. The re-emit carries no caller-varying target (the target
  // is the event's own artifact/revision), so no pin conflict is reachable and no
  // gate is stranded — the strand self-heals on the very next sweep. Proven by the
  // orchestration integration suite's create→link crash-window case.
  await db
    .update(artifactProducedOutbox)
    .set({ continuationAddress: gateId })
    .where(and(eq(artifactProducedOutbox.eventId, row.eventId), isNull(artifactProducedOutbox.continuationAddress)));

  await markProducedEventProcessed(row.eventId);
  return "gate-created";
}

// ---------------------------------------------------------------------------
// The orchestration drain (recurring worker cycle).
// ---------------------------------------------------------------------------

export interface ReviewOrchestrationSweepSummary {
  scanned: number;
  gatesCreated: number;
  noGate: number;
  notClassifiable: number;
  failed: number;
  /** How many multi-artifact PRODUCTIONS were sealed into a durable batch this
   * pass. Each member opens its own gate, counted in `gatesCreated`. Zero when
   * every pending event is a single-artifact production. */
  batchesCoalesced: number;
}

/**
 * Run the kind-resolved suggestion producer over a gate's pinned targets
 * (enabler 0.15 of `PLAN: Agents Lifecycle (C)`, cinatra#3028).
 *
 * ONE helper, called from BOTH gate-creation paths, because the plan's sentence
 * is "on the single-artifact path and the batch path alike" and two call sites
 * with two shapes is how they drifted apart in the first place (cinatra#2950).
 *
 * The KIND is read here — the artifact's own object type — because that is the
 * only place both paths already hold the organization and the target set. A row
 * whose type cannot be read yields the empty kind, which resolves to no
 * projector and is recorded as such rather than guessed at.
 *
 * BEST-EFFORT BY CONSTRUCTION, exactly as before: dynamically imported so the
 * producer's graph stays off this module's static surface, every lane outcome is
 * a value, and the catch is the backstop — a suggestion is an aid to the
 * reviewer, never a condition of the gate existing.
 */
async function produceSuggestionsForPinnedTargets(
  gateId: string,
  orgId: string,
  targets: ReadonlyArray<{ artifactId: string; representationRevisionId: string }>,
): Promise<void> {
  if (targets.length === 0) return;
  try {
    const artifactIds = [...new Set(targets.map((t) => t.artifactId))];
    const rows = await db
      .select({ id: objectsRef.id, type: objectsRef.type })
      .from(objectsRef)
      .where(and(eq(objectsRef.orgId, orgId), inArray(objectsRef.id, artifactIds)));
    const kindById = new Map(rows.map((r) => [r.id, String(r.type ?? "")]));

    const { produceSuggestionsForGateTargets } = await import(
      "./lifecycle-suggestion-producer-lane"
    );
    await produceSuggestionsForGateTargets({
      gateId,
      orgId,
      targets: targets.map((t) => ({
        target: {
          artifactId: t.artifactId,
          representationRevisionId: t.representationRevisionId,
        },
        kind: kindById.get(t.artifactId) ?? "",
      })),
    });
  } catch {
    // swallowed — a suggestion is an aid to the reviewer, never a condition of
    // the gate existing.
  }
}

function tallyOutcome(outcome: OrchestrateOutcome, summary: ReviewOrchestrationSweepSummary): void {
  if (outcome === "gate-created") summary.gatesCreated += 1;
  else if (outcome === "no-gate" || outcome === "already-processed" || outcome === "gate-reused") summary.noGate += 1;
  else summary.notClassifiable += 1;
}

/** Cap on the pending events sealed into ONE production's batch per pass. A
 * production larger than this seals in successor sub-batches (each a valid sealed
 * batch); bounds the per-production membership fetch + the pinned-target loops. */
export const MAX_BATCH_MEMBERSHIP = 1000;

/**
 * Drain ONE production — every pending produced event of a single
 * `(orgId, producerRunId)` — into its review gates. The body the recurring sweep
 * has always run per production, named so the EXECUTOR can run the same one
 * inline for its own run before it writes a terminal status (cinatra#3007): the
 * review decision a produced event opens is made in exactly one place, whoever
 * drives it.
 *
 * MUST be called under `withProductionLock` for its `(orgId, runId)` — the
 * membership seal is only exclusive while that lock is held.
 */
async function drainProductionForRun(
  orgId: string,
  runId: string,
  cap: number,
  summary: ReviewOrchestrationSweepSummary,
): Promise<void> {
  const pending = await fetchPendingByRun(orgId, runId, cap);
  if (pending.length === 0) return; // raced to processed by a concurrent pass.
  summary.scanned += pending.length;
  // REPAIR-RUN claim first (cinatra#2047 OBS-2): a landed repair's successor
  // is settled and an open repair's productions stay pending, so neither can
  // reach the coalescing path and be double-gated by a batch partition gate.
  const repair = await repairForRun(runId);
  const open = await resolveOpenBatchEpoch(orgId, runId);
  // PRE-FIX EPOCH QUARANTINE (review rounds 1–2). FAIL CLOSED on an open epoch
  // only a pre-fix seal can have produced: touch nothing, leave every member
  // pending (so an external effect stays HELD), and report it for ops. Same
  // posture as the partition emit-conflict path below. Unreachable on
  // `origin/main` — the slice is fenced OFF, so no epoch has ever been sealed
  // outside a fence-on stack.
  const quarantine = open ? repairEpochQuarantineReason(open, repair) : null;
  if (quarantine) {
    summary.failed += 1;
    console.error(
      `[lifecycle-review-orchestration] open batch epoch ${open!.id} for run=${runId} quarantined — ${quarantine} (a pre-fix seal). Production left pending for ops reconciliation.`,
    );
    return;
  }
  const { eligible, settle } = partitionRepairClaimedMembers(repair, pending, summary);
  for (const row of settle) await markProducedEventProcessed(row.eventId);
  if (eligible.length === 0) {
    // Every pending member was claimed by a repair. A prior epoch may still be
    // open and fully drained (a crash between the last mark and the close).
    await closeOpenEpochIfDrained(orgId, runId);
    return;
  }
  // Route through the DURABLE-epoch batch path when the production is a
  // multi-artifact one OR an OPEN epoch already exists — a SOLE remaining
  // frozen member (a crash left one unlinked) MUST resume via the frozen
  // membership, never via the single-event path (which would emit an
  // overlapping per-event gate instead of the frozen partition gate).
  if (eligible.length > 1 || open) {
    await orchestrateProducedBatch(eligible, summary);
  } else {
    tallyOutcome(await orchestrateProducedEvent(eligible[0]), summary);
  }
}

/**
 * Run `fn` under the SAME per-production advisory lock the sweep drains under
 * (cinatra#3007). The executor uses it to make its own drain, its row-grounded
 * read of the result, and the park it takes from that read ONE critical section:
 * a concurrent sweep cannot mint this run's gate in between, so the executor can
 * never read "no review" from rows another pass is still writing.
 *
 * Returns `false` when the lock is held elsewhere (`pg_try_advisory_lock`), which
 * the caller must read as "this production is being orchestrated right now" — not
 * as "there is nothing to wait for".
 *
 * Lock ORDER is one-directional and therefore deadlock-free: this production lock
 * is only ever taken by review orchestration, which takes no org lock; the park's
 * org-write guard takes the org lock while holding this one, never the reverse.
 */
export async function withProducedProductionLock(
  orgId: string,
  producerRunId: string,
  fn: () => Promise<void>,
): Promise<boolean> {
  const result = await withProductionLock(orgId, producerRunId, async () => {
    await fn();
  });
  return result !== PRODUCTION_CONTENDED;
}

/**
 * Drain ONE run's production, now (cinatra#3007) — the sweep's per-production
 * pass, called by the executor between materializing its artifacts and writing
 * its terminal status, so the review moment is decided while the run can still
 * stop at it.
 *
 * The CALLER must already hold `withProducedProductionLock` for this
 * `(orgId, runId)`. Identical work to the sweep's pass — same membership seal,
 * same single decision — only scoped to one run and bounded by `limit`. Returns
 * the same summary; FENCED like every other drain here.
 */
export async function drainProducedProductionForRun(input: {
  orgId: string;
  runId: string;
  limit?: number;
}): Promise<ReviewOrchestrationSweepSummary> {
  const summary: ReviewOrchestrationSweepSummary = {
    scanned: 0,
    gatesCreated: 0,
    noGate: 0,
    notClassifiable: 0,
    failed: 0,
    batchesCoalesced: 0,
  };
  if (!isLifecycleReviewOrchestrationActive()) return summary;
  const cap = Math.max(1, Math.min(input.limit ?? MAX_BATCH_MEMBERSHIP, MAX_BATCH_MEMBERSHIP));
  await drainProductionForRun(input.orgId, input.runId, cap, summary);
  return summary;
}

/**
 * Drain a batch of PENDING produced events into review gates. FENCED: a no-op
 * when the S1 activation fence is off (defence-in-depth — the emitters already
 * write no event row, so the pending set is empty, but a manually-enqueued tick
 * still short-circuits). Per-event failures are TALLIED (never rethrown) so one
 * bad row can never poison the drain; the event stays pending for the next cycle.
 *
 * Pending events are grouped by their PRODUCTION —
 * `(orgId, producerRunId)`. A single-artifact production (a lone event, or a
 * run-less direct upload) orchestrates per-event, one gate per artifact — the
 * standard path. A MULTI-artifact production (the same run's several pending
 * revisions) seals its fired membership durably so retries recover the same set,
 * then opens ONE single-artifact gate per pinned revision. Membership sealing is
 * not a shared review decision. See `orchestrateProducedBatch`.
 */
export async function sweepReviewOrchestration(opts?: {
  limit?: number;
}): Promise<ReviewOrchestrationSweepSummary> {
  const summary: ReviewOrchestrationSweepSummary = {
    scanned: 0,
    gatesCreated: 0,
    noGate: 0,
    notClassifiable: 0,
    failed: 0,
    batchesCoalesced: 0,
  };
  if (!isLifecycleReviewOrchestrationActive()) return summary;

  const limit = Math.max(1, Math.min(opts?.limit ?? 50, 200));

  // cinatra#4312 — an old application that still serves after core__0125 can write a
  // note on an unnamed reopen gate; name such a gate here. The statement names any gate
  // in the slot that a repair row at attempt 2 or later rests on, a hand-written row's
  // too. A lineage the name makes readable did not start on a later declared leg (the
  // declared-lineage check of the reopen binding refuses those), but it can have started
  // on the post's own leg of a declared review, and a run that leg's lineage kept parked
  // has no gate decision left to resume it. So, in the naming's transaction, a declared
  // family whose lineage now reads closed gets one new resume intent that carries its
  // latest decision (`carryDeclaredReviewDecision`, an insert only). A failure rolls the
  // names and the inserts back together and stops nothing else; the next sweep tries
  // again.
  try {
    const { nameVerificationReopensThatRepairRowsRestOn } = await import("./lifecycle-verification-store");
    await nameVerificationReopensThatRepairRowsRestOn();
  } catch (err) {
    console.warn(
      "[lifecycle-review-orchestration] the verification reopen names were not written:",
      err instanceof Error ? err.message : err,
    );
  }

  // 1. Run-backed PRODUCTIONS with pending events (oldest production first, bounded
  //    by the pass budget). Grouping in SQL means the coalescing membership never
  //    depends on a raw-event fetch window.
  const productionKeys = await db
    .select({
      orgId: artifactProducedOutbox.orgId,
      producerRunId: artifactProducedOutbox.producerRunId,
    })
    .from(artifactProducedOutbox)
    .where(
      and(
        eq(artifactProducedOutbox.status, "pending"),
        isNotNull(artifactProducedOutbox.producerRunId),
      ),
    )
    .groupBy(artifactProducedOutbox.orgId, artifactProducedOutbox.producerRunId)
    .orderBy(asc(sql`min(${artifactProducedOutbox.createdAt})`))
    .limit(limit);

  for (const key of productionKeys) {
    if (!key.producerRunId) continue; // isNotNull-filtered; guards the type.
    const runId = key.producerRunId;
    try {
      // Snapshot + seal the production's COMPLETE membership under an exclusive
      // per-production lock, so a concurrent pass can never seal a divergent
      // membership of a still-growing production into overlapping gates.
      await withProductionLock(key.orgId, runId, () =>
        drainProductionForRun(key.orgId, runId, MAX_BATCH_MEMBERSHIP, summary),
      );
    } catch (err) {
      summary.failed += 1;
      console.error(
        `[lifecycle-review-orchestration] production drain failed for run=${runId} — left pending:`,
        err,
      );
    }
  }

  // 2. Run-less pending events (a direct upload, no shared production, never
  //    coalesces), per-event, bounded by the same pass budget.
  const orphans = await db
    .select(PRODUCED_OUTBOX_COLUMNS)
    .from(artifactProducedOutbox)
    .where(
      and(
        eq(artifactProducedOutbox.status, "pending"),
        isNull(artifactProducedOutbox.producerRunId),
      ),
    )
    .orderBy(asc(artifactProducedOutbox.createdAt))
    .limit(limit);
  for (const row of orphans) {
    summary.scanned += 1;
    try {
      tallyOutcome(await orchestrateProducedEvent(row), summary);
    } catch (err) {
      summary.failed += 1;
      console.error(
        `[lifecycle-review-orchestration] orchestrate failed for event=${row.eventId} — left pending:`,
        err,
      );
    }
  }

  // 3. Independent OPEN-EPOCH drain: close any sealed epoch whose members are ALL
  //    processed (a crash between the final member mark and `closeBatchEpoch` leaves
  //    the production with NO pending events, so the pending-keyed sweep above never
  //    revisits it — the stranded open epoch would otherwise block a successor epoch
  //    forever via the open-uniq index). Under the production lock so it never races
  //    a live seal/recovery.
  try {
    for (const epoch of await listOpenBatchEpochs(limit)) {
      await withProductionLock(epoch.orgId, epoch.producerRunId, async () => {
        // Re-read under the lock — a concurrent recovery may have just closed it.
        const stillOpen = await resolveOpenBatchEpoch(epoch.orgId, epoch.producerRunId);
        if (!stillOpen || stillOpen.id !== epoch.id) return;
        // A QUARANTINED pre-fix epoch is not closed either (cinatra#2047 OBS-2): a
        // fully-marked corrupt epoch has NO pending rows, so the pending-keyed drain
        // above never reaches it — closing it here would silently retire the state
        // ops has to reconcile.
        const reason = repairEpochQuarantineReason(
          stillOpen,
          await repairForRun(stillOpen.producerRunId),
        );
        if (reason) {
          console.error(
            `[lifecycle-review-orchestration] open batch epoch ${stillOpen.id} for run=${stillOpen.producerRunId} quarantined — ${reason} (a pre-fix seal). Left open for ops reconciliation.`,
          );
          return;
        }
        if (await epochFullyProcessed(epoch.membership)) {
          await closeBatchEpoch(epoch.id);
        }
      });
    }
  } catch (err) {
    console.error(`[lifecycle-review-orchestration] open-epoch drain failed:`, err);
  }

  return summary;
}

// ---------------------------------------------------------------------------
// Multi-artifact production → durable sealed membership → one gate per artifact.
// ---------------------------------------------------------------------------

/** The local equality key joining a produced event / partition target back to its
 * fired plan. LENGTH-PREFIXES the artifact id (`<len>:<artifactId>:<revisionId>`)
 * so the join is INJECTIVE for arbitrary opaque ids — a bare separator would
 * collide `{a, "b:c"}` with `{"a:b", c}` and silently drop a member from
 * `firedByKey` while the gate still pins it (same guarantee the batch module's key
 * gives). */
function targetKey(t: { artifactId: string; representationRevisionId: string }): string {
  return `${t.artifactId.length}:${t.artifactId}:${t.representationRevisionId}`;
}

type FiredCreateGate = { row: ProducedEventRow; plan: Extract<ReviewOrchestrationPlan, { action: "create-gate" }> };

/** Recover grandfathered partition slots without creating or rewriting reviews.
 * An old emit can have committed before even the first outbox link. Its remaining
 * events must drain onto that exact gate, with its original pins and decisions;
 * opening new singleton gates over them would create overlapping reviews. */
async function grandfatheredEpochGates(
  orgId: string,
  runId: string,
  membership: ReadonlyArray<{ artifactId: string; representationRevisionId: string }>,
): Promise<Array<{ targets: typeof membership; gateId: string; reviewTaskId: string }>> {
  const existing: Array<{ targets: typeof membership; gateId: string; reviewTaskId: string }> = [];
  for (const partition of partitionBatchTargets(membership)) {
    const taskId = batchPartitionReviewTaskId(partition);
    const gate = await readReviewGate(runId, taskId);
    if (!gate) continue;
    const expected = partition.map(targetKey).sort();
    const actual = gate.pinnedTargets.map(targetKey).sort();
    if (gate.orgId !== orgId || JSON.stringify(actual) !== JSON.stringify(expected)) {
      throw new ArtifactReviewGateError(
        "pin-conflict",
        `The historical partition slot ${taskId} does not match this organization's frozen membership.`,
      );
    }
    existing.push({ targets: partition, gateId: gate.id, reviewTaskId: taskId });
  }
  return existing;
}

/**
 * Seal ONE multi-artifact production (a run's pending revisions), then open an
 * individual review gate for each pinned artifact revision.
 *
 * PRECONDITION (cinatra#2047 OBS-2): `group` is the REPAIR-CLAIM-FILTERED member
 * set — `sweepReviewOrchestration` runs `partitionRepairClaimedMembers` first, so a
 * landed repair's successor (whose gate is the repair successor gate) and an open
 * repair's productions can never enter a sealed membership. This function must
 * never be fed a raw pending set.
 *
 * The contract, step by step:
 *
 *   1. Per event: resolve context + plan the REVIEW checkpoint. A `no-gate` /
 *      not-classifiable / already-linked event is SETTLED inline (marked processed);
 *      only FIRED events (`create-gate`) join the sealed membership.
 *   2. SEAL the fired membership as an EXPLICIT target list (`sealBatch`) — an
 *      explicit list seals immediately, so the seal is provable (the returned
 *      `sealed:true` is the proof the set is frozen; a later arrival is a SUCCESSOR
 *      batch, carry-forward is S2).
 *   3. Recover old partition slots before any emit: existing reviews drain as
 *      minted, without overlapping singleton reviews or rewritten decisions.
 *   4. Per fired frozen member: emit ONE gate pinning that member (the SAME
 *      deterministic event task id as the per-event path); then, in ORDER: park,
 *      link and mark that member. An artifact's decision does not decide siblings.
 *
 * CRASH-IDEMPOTENT by the phase order (park -> link -> mark): a member is marked
 * processed ONLY after it is linked. A retry either settles that link park-safe
 * or re-emits the SAME per-event task id. Grandfathered partitions retain their
 * original link-all -> mark-all ordering and identity, including an emit that
 * committed before any links. A pin conflict leaves its members pending.
 *
 * DURABLE SEAL (cinatra#2040 S2): the sealed membership is now PERSISTED as a
 * `lifecycle_batch_epoch` row BEFORE any gate emit — this CLOSES S1's documented
 * crash-window. Under the exclusive `withProductionLock`, `sealBatchEpoch` either
 * finds an OPEN epoch (a prior pass sealed it, then crashed mid-partition) and
 * returns its FROZEN membership, or seals the current fired candidate. The
 * recovery uses the FROZEN membership, so a re-sweep processes
 * EXACTLY the sealed set — never a grown pending snapshot. A NEW revision that
 * arrived after the seal is NOT in the frozen membership; it stays pending and
 * seals a SUCCESSOR epoch once this one CLOSES (`closeBatchEpoch`, after every
 * frozen member is gated+linked+marked). So the S1 residual (a crash between emit
 * and link + a new same-run revision → an overlapping gate) can no longer occur.
 */
async function orchestrateProducedBatch(
  group: ProducedEventRow[],
  summary: ReviewOrchestrationSweepSummary,
): Promise<void> {
  const orgId = group[0].orgId;
  const runId = group[0].producerRunId!;

  const fired: FiredCreateGate[] = [];
  for (const row of group) {
    // Already linked by a prior (crashed) pass — finish it PARK-SAFE, never re-gate.
    if (row.continuationAddress) {
      await settleAlreadyLinkedEvent(row);
      continue;
    }
    // The SAME binding proof the per-event path applies (cinatra#2929). Asked
    // per member rather than per production: a run may declare an artifact-bound
    // output and still write an unbound revision, and a member that proves no
    // binding must not be sealed into a partition gate.
    const memberDeclarations = await resolveProducerDeclarations(row.producerRunId);
    const memberBinding = proveProducedBinding(
      row,
      memberDeclarations,
      await resolveWriteProvenance(row),
    );
    if (!memberBinding.bound) {
      await markProducedEventProcessed(row.eventId);
      summary.noGate += 1;
      continue;
    }
    const context = await resolveReviewContext(row, memberDeclarations);
    if (!context.ok) {
      await markProducedEventProcessed(row.eventId);
      summary.notClassifiable += 1;
      continue;
    }
    const plan = planReviewForEvent(toAxes(row), context.ctx);
    if (plan.action === "no-gate") {
      await markProducedEventProcessed(row.eventId);
      summary.noGate += 1;
      continue;
    }
    // A declared gate already reviews this revision (cinatra#4225): link it there
    // and keep it OUT of the sealed membership, so no automatic gate pins it.
    const declaredGateId = await findDeclaredGateForPair(row);
    if (declaredGateId) {
      // Every answer counts as noGate, as the per-event road's tally does for
      // gate-reused, already-processed and no-gate alike.
      await reuseDeclaredGate(row, plan);
      summary.noGate += 1;
      continue;
    }
    fired.push({ row, plan });
  }
  if (fired.length === 0) {
    // No firing members this pass, but a prior epoch may be fully processed yet
    // still open (a crash between the last mark and the close) — close it so the
    // next new revision seals a successor. Cheap: at most one open epoch per run.
    await closeOpenEpochIfDrained(orgId, runId);
    return;
  }

  // DURABLE SEAL: persist (or recover) the sealed membership BEFORE any gate emit.
  const { epoch, reused } = await sealBatchEpoch({
    orgId,
    producerRunId: runId,
    candidateMembers: fired.map((f) => ({
      artifactId: f.row.artifactId,
      representationRevisionId: f.row.representationRevisionId,
    })),
  });
  const frozenMembership = epoch.membership;
  if (!reused) summary.batchesCoalesced += 1;

  let historicalGates: Awaited<ReturnType<typeof grandfatheredEpochGates>>;
  try {
    historicalGates = await grandfatheredEpochGates(orgId, runId, frozenMembership);
  } catch (err) {
    if (!(err instanceof ArtifactReviewGateError)) throw err;
    summary.failed += 1;
    console.error(`[lifecycle-review-orchestration] batch epoch ${epoch.id} has an inconsistent historical slot: ${err.message}`);
    return;
  }

  // Map the FROZEN membership targets → their current fired plan (only the
  // still-pending members carry one; already-processed members on a crash-recovery
  // pass need no emit, park, link or mark). A NEW revision outside frozen membership
  // stays pending (it seals a successor epoch after this one closes).
  const firedByKey = new Map<string, FiredCreateGate>();
  for (const f of fired) firedByKey.set(targetKey(f.row), f);
  const grandfatheredTargets = new Set(historicalGates.flatMap(g => g.targets.map(targetKey)));
  const gateUnits: Array<{ targets: ReadonlyArray<{ artifactId: string; representationRevisionId: string }>; gateId?: string; reviewTaskId?: string }> = [
    ...historicalGates,
    ...partitionBatchTargets(frozenMembership, 1)
      .filter(([target]) => !grandfatheredTargets.has(targetKey(target)))
      .map(targets => ({ targets })),
  ];

  const expiresAt = new Date(Date.now() + AUTO_REVIEW_GATE_TTL_MS);
  let anyConflict = false;
  for (const unit of gateUnits) {
    const partition = unit.targets;
    const members = partition
      .map((t) => firedByKey.get(targetKeyOf(t)))
      .filter((m): m is FiredCreateGate => m !== undefined);
    // A frozen member already linked/processed by a prior pass owns its gate.
    // Do not emit first and discover this afterwards, which would duplicate it.
    if (members.length === 0) continue;
    // Use the per-event identity even when a production has several artifacts:
    // create→link interruption + later sibling arrival must retry the SAME gate.
    const reviewTaskId = unit.reviewTaskId ?? members[0].plan.reviewTaskId;
    let gateId: string;
    let gateIdempotent: boolean;
    try {
      if (unit.gateId) {
        // A grandfathered gate drains as minted, pending or resolved. This is
        // read-only recognition, not a new emit or a new decision.
        gateId = unit.gateId;
        gateIdempotent = true;
      } else {
        // cinatra#4245: the same locked decision as the per-event road. A member
        // that a declared gate took meanwhile is linked there, or settled, and no
        // gate pins it; a member still free waits for the next pass, and the
        // epoch stays open until it is gated.
        const decided = await emitUnderEventLocks(members.map((m) => m.row), (tx) =>
          emitArtifactReviewGate({ runId, orgId, reviewTaskId, targets: partition, expiresAt, runGeneration: producedGeneration(members.map((m) => m.row)) }, tx),
        );
        if (decided.kind === "withheld") {
          for (const m of members) {
            const state = decided.states.get(m.row.eventId);
            if (state?.kind === "settled" && state.status === "pending") {
              await settleAlreadyLinkedEvent({ ...m.row, continuationAddress: state.continuationAddress });
            } else if (state?.kind === "declared") {
              await reuseDeclaredGate(m.row, m.plan);
              summary.noGate += 1;
            } else if (state?.kind === "free") {
              anyConflict = true;
            }
          }
          continue;
        }
        const emitted = decided.emitted;
        gateId = emitted.gateId;
        gateIdempotent = emitted.idempotent;
      }
    } catch (err) {
      if (err instanceof ArtifactReviewGateError) {
        anyConflict = true;
        console.error(
          `[lifecycle-review-orchestration] batch partition gate emit conflict for run=${runId} task=${reviewTaskId}: ${err.message} — partition left pending`,
        );
        continue; // leave this partition's events pending for a reconciling sweep.
      }
      throw err;
    }
    // Count a gate only on a FRESH emit (a re-sweep re-emitting the same frozen
    // partition is idempotent — never double-count).
    if (!gateIdempotent) summary.gatesCreated += 1;

    // One notification and one suggestion snapshot per fresh individual gate.
    // Same best-effort seams and ordering as the per-event path; a retry neither
    // repeats those effects nor binds a sibling's suggestions to this review.
    if (!gateIdempotent) {
      await dispatchAutoGateOpen({ runId, reviewTaskId });
      await produceSuggestionsForPinnedTargets(gateId, orgId, partition);
    }

    // Phase 1: PARK every checkpointed member (idempotent on run,event,checkpoint)
    // BEFORE linking, so a linked member is always already parked.
    for (const m of members) {
      if (m.plan.continuationMode === "checkpointed" && m.plan.park) {
        await maybeParkCheckpoint(m.plan.park, {
          runId,
          eventId: m.row.eventId,
          policyDecisionId: gateId,
        });
      }
    }
    // Phase 2: ATOMICALLY link ALL members onto the gate in ONE update (guard
    // isNull so a concurrent pass that emitted the SAME deterministic gate never
    // re-points a live linkage).
    await db
      .update(artifactProducedOutbox)
      .set({ continuationAddress: gateId })
      .where(
        and(
          inArray(
            artifactProducedOutbox.eventId,
            members.map((m) => m.row.eventId),
          ),
          isNull(artifactProducedOutbox.continuationAddress),
        ),
      );
    // Phase 3: mark every member processed — ONLY now that ALL are linked.
    for (const m of members) {
      await markProducedEventProcessed(m.row.eventId);
    }
  }

  // CLOSE the epoch once every frozen member is processed (no partition conflict
  // left one pending). A conflict leaves the epoch OPEN so the next sweep retries
  // (idempotently, onto the same frozen membership).
  if (!anyConflict && (await epochFullyProcessed(frozenMembership))) {
    await closeBatchEpoch(epoch.id);
  }
}

/** Whether every target in a frozen membership has a NON-pending produced event
 * (all gated+linked+marked). Bounds the IN by MAX_BATCH_MEMBERSHIP. */
async function epochFullyProcessed(membership: Array<{ artifactId: string; representationRevisionId: string }>): Promise<boolean> {
  if (membership.length === 0) return true;
  const eventIds = membership.map((t) => producedEventId(t.artifactId, t.representationRevisionId, "artifact_produced"));
  const [row] = await db
    .select({ pending: sql<number>`count(*)::int` })
    .from(artifactProducedOutbox)
    .where(
      and(
        inArray(artifactProducedOutbox.eventId, eventIds),
        eq(artifactProducedOutbox.status, "pending"),
      ),
    );
  return (row?.pending ?? 0) === 0;
}

/**
 * Why an OPEN batch epoch on a REPAIR RUN must be QUARANTINED rather than driven
 * (cinatra#2047 OBS-2, Codex rounds 1–2) — or null when the epoch is legitimate.
 *
 * `sealBatchEpoch` REUSES an open epoch's FROZEN membership regardless of the
 * current candidate set, so keeping the successor out of new candidates does not
 * protect an epoch sealed BEFORE this fix. The frozen set cannot be edited (the
 * partition gate ids hash it) and it cannot be closed + resealed (an
 * already-emitted partition gate for a co-member would then be duplicated by the
 * reseal). So the only handling that can neither emit a gate pinning a successor
 * nor overlap an existing one is to refuse the production and report it.
 *
 * Both quarantined shapes are UNREACHABLE going forward, which is why refusing
 * them over-quarantines nothing:
 *   - repair still OPEN → post-fix every member of an open repair run is
 *     `awaiting-response`, so nothing is ever sealed while a repair is open; a
 *     frozen membership here is pre-fix, and ANY of its members may yet be named
 *     the successor.
 *   - repair LANDED with its successor frozen → post-fix the successor is settled
 *     before the candidate set is built, so it can never enter a membership.
 * A landed repair whose successor is NOT frozen is the legitimate sibling batch
 * (the sibling singleton-review case) and is driven normally.
 */
function repairEpochQuarantineReason(
  epoch: { membership: Array<{ artifactId: string; representationRevisionId: string }> },
  repair: RepairRow | null,
): string | null {
  if (!repair) return null;
  if (repair.status === "requested" || repair.status === "dispatched") {
    return `the repair is still ${repair.status} — any frozen member may yet be named its successor`;
  }
  const pinsSuccessor = epoch.membership.some(
    (t) =>
      t.artifactId === repair.successorArtifactId &&
      t.representationRevisionId === repair.successorRepresentationRevisionId,
  );
  if (repair.status === "repaired" && pinsSuccessor) {
    return "its frozen membership pins the repair's successor revision";
  }
  return null;
}

/** Close a still-open epoch whose members are all processed (a crash between the
 * last mark and the close). No-op when there is no open epoch or it still has
 * pending members. */
async function closeOpenEpochIfDrained(orgId: string, producerRunId: string): Promise<void> {
  const open = await resolveOpenBatchEpoch(orgId, producerRunId);
  if (!open) return;
  if (await epochFullyProcessed(open.membership)) {
    await closeBatchEpoch(open.id);
  }
}

/** The canonical INJECTIVE target key (length-prefixed) for a batch target — the
 * same construction as the module-private `targetKey`, over a plain target. */
function targetKeyOf(t: { artifactId: string; representationRevisionId: string }): string {
  return `${t.artifactId.length}:${t.artifactId}:${t.representationRevisionId}`;
}

// ---------------------------------------------------------------------------
// Effects-gating predicate — lives in lifecycle-effect-hold-store (cinatra#3862
// leg 1); re-exported here so every existing importer is unchanged.
// ---------------------------------------------------------------------------

export { isArtifactEffectHeld, resolveArtifactEffectDisposition } from "./lifecycle-effect-hold-store";
export type { ArtifactEffectDisposition } from "./lifecycle-effect-hold-store";

// ---------------------------------------------------------------------------
// The disposition + TTL/expiry + park-release maintenance drain.
// ---------------------------------------------------------------------------

export interface GateMaintenanceSummary {
  tombstonesApplied: number;
  tombstoneFailures: number;
  optionalExpired: number;
  requiredExpiredBlocked: number;
  parksReleased: number;
  /** Parks the TTL sweep fail-closed into a terminal `policy_unresolved` block
   * this pass (cinatra#2047 D-7) — the ops-surfaced blocked-effect count. */
  parksPolicyUnresolved: number;
  /** Repairs DELIVERED to their producer this pass (cinatra#2047 D-1). */
  repairsDispatched: number;
  /** Repairs escalated because no producer could be resolved to deliver to. */
  repairsEscalated: number;
  /**
   * cinatra#3080 — repairs COMPLETED by the generic producer completer: the
   * repair run did its producing work and its successor gate is now open. Since
   * cinatra#3862 leg 7 it is the only completer, so these count every repair.
   */
  producerRepairsCompleted: number;
  /** A repair the generic completer would not finalize on what it found. */
  producerRepairsUnresolved: number;
  /** A Regenerate repair the generic completer escalated: its finished run
   *  was not made in the declared-input form, so its work is not applied
   *  (cinatra#4264). */
  producerRepairsEscalated: number;
}

/**
 * The maintenance drain (one pass). FENCED (no-op when the S1 fence is off).
 * Three idempotent sub-drains:
 *
 *   1. REJECT TOMBSTONES — apply each pending `artifact_review_dispositions` row
 *      (a review reject) to the objects store via the canonical soft-delete, then
 *      stamp `applied_at`. Per-row isolated; one failure never blocks the rest.
 *   2. EXPIRY — resolve due auto-gates (`expires_at <= now()`, still pending). An
 *      OPTIONAL gate auto-resolves (releasing its held effect); a REQUIRED gate is
 *      LEFT pending (its effect stays blocked) and re-NOTIFIED (a required review
 *      that expired unactioned is a genuine ops alert).
 *   3. PARK RELEASE — release checkpointed review parks whose auto-gate has
 *      RESOLVED (human decision or optional-expiry auto-resolve), so the parked
 *      producing run continues.
 */
export async function sweepLifecycleGateMaintenance(opts?: {
  limit?: number;
}): Promise<GateMaintenanceSummary> {
  const summary: GateMaintenanceSummary = {
    tombstonesApplied: 0,
    tombstoneFailures: 0,
    optionalExpired: 0,
    requiredExpiredBlocked: 0,
    parksReleased: 0,
    parksPolicyUnresolved: 0,
    repairsDispatched: 0,
    repairsEscalated: 0,
    producerRepairsCompleted: 0,
    producerRepairsUnresolved: 0,
    producerRepairsEscalated: 0,
  };
  if (!isLifecycleReviewOrchestrationActive()) return summary;
  const limit = Math.max(1, Math.min(opts?.limit ?? 100, 500));

  // 1. Reject-tombstone application.
  await applyPendingTombstones(limit, summary);
  // 2. Expiry resolution (may auto-resolve optional gates → releases their parks
  //    in step 3 this same pass).
  await resolveExpiredAutoGates(limit, summary);
  // 3. Park release for resolved auto-gates + the TTL fail-close of DUE parks
  //    (one sweep, both effects — see releaseResolvedAutoGateParks).
  await releaseResolvedAutoGateParks(limit, summary);
  // 4. Repair DELIVERY (cinatra#2047 defect D-1). A routed `producer_repair` sat
  //    at `requested` forever because nothing delivered it; this drain dispatches
  //    the typed request to the producing agent (or escalates when there is no
  //    producer to deliver to).
  await dispatchRepairs(summary);
  // 5. Repair COMPLETION (cinatra#3862 leg 1, the completer of cinatra#3080). A
  //    dispatched repair whose run has done its producing work gets its
  //    successor gate. Since leg 7 this one completer takes every repair; the
  //    CMS bridge's completion step that ran before it is gone.
  await completeProducerRepairs(summary);
  // 6. The owed notices of repairs escalated because their run ended with
  //    nothing (cinatra#5961): each sweep writes those still owed, so one lost to
  //    a process exit or a notifier fault is written by a later pass.
  await sendOwedRepairEndedNotices();

  return summary;
}

/** Run the repair-delivery drain, folding its counters into the maintenance
 * summary. Best-effort: a delivery failure must never abort the maintenance pass
 * (the repairs stay `requested` and the next pass retries). */
async function dispatchRepairs(summary: GateMaintenanceSummary): Promise<void> {
  try {
    const dispatch = await dispatchPendingProducerRepairs();
    summary.repairsDispatched += dispatch.dispatched;
    summary.repairsEscalated += dispatch.escalated;
  } catch (err) {
    console.error(
      `[lifecycle-review-orchestration] repair dispatch drain failed: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

/** Run the GENERIC repair-completion drain (cinatra#3080), folding its counters
 * into the maintenance summary. Best-effort: a failure never aborts the pass,
 * the repair stays `dispatched`, and the next pass retries. Dynamically imported
 * so the common maintenance-sweep load path does not pull the completer's reads. */
async function completeProducerRepairs(summary: GateMaintenanceSummary): Promise<void> {
  try {
    const { completeDispatchedProducerRepairs } = await import(
      "./lifecycle-repair-producer-completion-store"
    );
    const completion = await completeDispatchedProducerRepairs();
    summary.producerRepairsCompleted += completion.completed;
    summary.producerRepairsUnresolved += completion.unresolved;
    summary.producerRepairsEscalated += completion.escalated;
  } catch (err) {
    console.error(
      `[lifecycle-review-orchestration] producer repair completion drain failed: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

/** Run the owed-notice pass (cinatra#5961). Best-effort, like the completer: a
 * failure never aborts the maintenance pass, and every notice stays owed. */
async function sendOwedRepairEndedNotices(): Promise<void> {
  try {
    const { sendOwedRepairEndedNotices: send } = await import("./lifecycle-repair-producer-completion-store");
    await send();
  } catch (err) {
    console.error(
      `[lifecycle-review-orchestration] repair-ended notice pass failed: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

async function applyPendingTombstones(limit: number, summary: GateMaintenanceSummary): Promise<void> {
  const pending = await db
    .select({
      id: artifactReviewDispositions.id,
      orgId: artifactReviewDispositions.orgId,
      artifactId: artifactReviewDispositions.artifactId,
      kind: artifactReviewDispositions.kind,
    })
    .from(artifactReviewDispositions)
    .where(isNull(artifactReviewDispositions.appliedAt))
    .orderBy(asc(artifactReviewDispositions.createdAt))
    .limit(limit);
  if (pending.length === 0) return;

  // The canonical soft-delete builder (objects tombstone + graphiti delete outbox
  // + change_set + object_change_event, one atomic CTE). Dynamic import keeps the
  // host objects-store graph off this module's synchronous load. In a worker there
  // is no actor frame, so its cross-tenant write-scope guard is inert (it enforces
  // only against a present non-admin actor).
  const { buildSoftDeleteObjectQuery } = await import("@/lib/objects-store");

  for (const disp of pending) {
    // The disposition op union admits ONLY 'tombstone' (a review can never hard
    // delete); ignore any other kind defensively.
    if (disp.kind !== "tombstone") continue;
    try {
      const { query } = buildSoftDeleteObjectQuery({
        id: disp.artifactId,
        orgId: disp.orgId,
        actorKind: "system",
      });
      // Run the tombstone then stamp applied_at. Not a single tx: the soft-delete
      // is idempotent (its UPDATE guards `deleted_at IS NULL`), and the applied_at
      // stamp guards `applied_at IS NULL`, so a crash between them re-drives a
      // no-op tombstone next pass and still stamps.
      await agentBuilderPool.query(query.text, query.values);
      const marked = await db
        .update(artifactReviewDispositions)
        .set({ appliedAt: sql`now()` })
        .where(
          and(
            eq(artifactReviewDispositions.id, disp.id),
            isNull(artifactReviewDispositions.appliedAt),
          ),
        )
        .returning({ id: artifactReviewDispositions.id });
      if (marked.length === 1) summary.tombstonesApplied += 1;
    } catch (err) {
      summary.tombstoneFailures += 1;
      console.error(
        `[lifecycle-gate-maintenance] tombstone application failed for disposition=${disp.id} artifact=${disp.artifactId} — left pending:`,
        err,
      );
    }
  }
}

async function resolveExpiredAutoGates(limit: number, summary: GateMaintenanceSummary): Promise<void> {
  const due = await db
    .select({
      id: artifactReviewGates.id,
      runId: artifactReviewGates.runId,
      reviewTaskId: artifactReviewGates.reviewTaskId,
    })
    .from(artifactReviewGates)
    .where(
      and(
        eq(artifactReviewGates.status, "pending"),
        sql`${artifactReviewGates.expiresAt} IS NOT NULL`,
        lte(artifactReviewGates.expiresAt, sql`now()`),
      ),
    )
    .limit(limit);

  for (const gate of due) {
    // Only AUTO gates carry an expiry; a flow-authored gate never does. Skip a
    // non-auto reviewTaskId defensively (it would have no re-evaluable event).
    if (!isAutoReviewTaskId(gate.reviewTaskId)) continue;
    const required = await isExpiredGateRequired(gate.reviewTaskId, gate.id);
    if (required) {
      // BLOCK + NOTIFY: keep the gate pending so its external effect stays held;
      // surface the unactioned required review to ops each cycle. This covers an
      // org-required review and every review of an artifact of an outward
      // destination class: the end of the waiting time is not a person's
      // decision, so that review stays pending until a person decides.
      summary.requiredExpiredBlocked += 1;
      console.warn(
        `[lifecycle-gate-maintenance] required review gate ${gate.id} (task=${gate.reviewTaskId}) EXPIRED unactioned — effect remains blocked pending a human decision`,
      );
      continue;
    }
    // OPTIONAL (destination class `none`, not org-required): auto-resolve (CAS
    // pending→resolved), releasing the held effect.
    // The gate's disposition CHECK admits only the terminal 'approve'/'reject';
    // an expired optional review LAPSES into a release (the effect is permitted to
    // flow), so it resolves as 'approve'. The synthetic `expiry:<gateId>`
    // fingerprint is the auditable marker distinguishing an auto-expiry resolution
    // from a real human decision (whose fingerprint is a content hash) and keeps
    // the resolved-gate CHECK (disposition + fingerprint + resolved_at) satisfied.
    const resolved = await db
      .update(artifactReviewGates)
      .set({
        status: "resolved",
        disposition: "approve",
        fingerprint: `expiry:${gate.id}`,
        resolvedAt: sql`now()`,
      })
      .where(and(eq(artifactReviewGates.id, gate.id), eq(artifactReviewGates.status, "pending")))
      .returning({ id: artifactReviewGates.id });
    if (resolved.length === 1) {
      summary.optionalExpired += 1;
      // cinatra#2864 — an EXPIRY is a terminal resolution like any other, so the
      // gate's open notification goes with it. Without this the bell kept an entry
      // for every optional review that simply timed out: the row was minted while
      // the gate was pending, and the only path that cleared it was
      // `commitReviewDecision`, which an expired gate never reaches. The fence on
      // the open side cannot help — that row was written truthfully, and it is
      // this transition that makes it stale.
      //
      // The ordering is the same one the decision commit has: the CAS above is a
      // single statement, so it holds the gate's row lock to completion, and this
      // clear runs only after it committed. An open racing this expiry therefore
      // either committed first (and this clear finds its row) or re-evaluates its
      // guard against the `resolved` row and writes nothing.
      //
      // Best-effort, like every other emitter on this seam: a notification can
      // never fail the maintenance drain that just released a held effect.
      await dispatchAutoGateResolved({
        runId: gate.runId,
        reviewTaskId: gate.reviewTaskId,
      });
    }
  }
}

/** Re-derive whether an expired auto-gate's REVIEW is REQUIRED, by re-running
 * the pure lattice over the gate's original produced event(s). The end of the
 * waiting time is not a person's decision: an event of an outward destination
 * class (`isExternalEffectClass`) answers required, so its review stays pending
 * until a person decides; an event of class `none` answers from the lattice's
 * org-required outcome. Fail-CLOSED: if the
 * event or its context cannot be resolved, treat the gate as required (keep
 * blocking) rather than risk auto-releasing a required gate.
 *
 * A BATCH partition gate (`lifecycle-review:batch:`) encodes no single event id, so
 * it is re-derived from its PINNED target set: the batch is required iff ANY of its
 * targets is of an outward destination class or ANY of its targets' reviews is
 * org-required (fail-closed — any unresolvable target keeps the
 * whole partition blocking), matching the single-gate posture per target. */
async function isExpiredGateRequired(reviewTaskId: string, gateId?: string): Promise<boolean> {
  if (isBatchAutoReviewTaskId(reviewTaskId)) {
    if (!gateId) return true; // fail-closed: cannot resolve the batch's targets.
    return isExpiredBatchGateRequired(gateId);
  }
  const eventId = autoReviewEventId(reviewTaskId);
  if (!eventId) return true; // not an auto-gate → fail-closed (should be unreachable).
  const [row] = await db
    .select({
      eventId: artifactProducedOutbox.eventId,
      orgId: artifactProducedOutbox.orgId,
      artifactId: artifactProducedOutbox.artifactId,
      representationRevisionId: artifactProducedOutbox.representationRevisionId,
      emitter: artifactProducedOutbox.emitter,
      producerRunId: artifactProducedOutbox.producerRunId,
      producerAgentId: artifactProducedOutbox.producerAgentId,
      originKind: artifactProducedOutbox.originKind,
      destinationClass: artifactProducedOutbox.destinationClass,
      continuationMode: artifactProducedOutbox.continuationMode,
      continuationAddress: artifactProducedOutbox.continuationAddress,
      status: artifactProducedOutbox.status,
    })
    .from(artifactProducedOutbox)
    .where(eq(artifactProducedOutbox.eventId, eventId))
    .limit(1);
  if (!row) return true; // fail-closed: unknown provenance → keep blocking.
  if (isExternalEffectClass(row.destinationClass as DestinationClass)) return true; // outward: a person decides.
  const context = await resolveReviewContext(row);
  if (!context.ok) return true; // fail-closed.
  const plan = planReviewForEvent(toAxes(row), context.ctx);
  return plan.action === "create-gate" && plan.outcome === "required";
}

/** Re-derive an expired BATCH partition gate's requiredness from its PINNED target
 * set: required iff ANY target is of an outward destination class (the end of the
 * waiting time is not a person's decision) or ANY target's review is
 * org-required. Fail-CLOSED per target (a
 * missing event, an unresolvable context, or an un-firing re-eval all keep the
 * whole partition blocking) — an all-optional expired batch lapses into a release,
 * exactly like a single optional gate. */
async function isExpiredBatchGateRequired(gateId: string): Promise<boolean> {
  const [gate] = await db
    .select({ pinnedTargets: artifactReviewGates.pinnedTargets })
    .from(artifactReviewGates)
    .where(eq(artifactReviewGates.id, gateId))
    .limit(1);
  const targets = (gate?.pinnedTargets ?? []) as Array<{
    artifactId: string;
    representationRevisionId: string;
  }>;
  if (targets.length === 0) return true; // fail-closed: no re-evaluable membership.

  for (const target of targets) {
    const eventId = producedEventId(target.artifactId, target.representationRevisionId, "artifact_produced");
    const [row] = await db
      .select({
        eventId: artifactProducedOutbox.eventId,
        orgId: artifactProducedOutbox.orgId,
        artifactId: artifactProducedOutbox.artifactId,
        representationRevisionId: artifactProducedOutbox.representationRevisionId,
        emitter: artifactProducedOutbox.emitter,
        producerRunId: artifactProducedOutbox.producerRunId,
        producerAgentId: artifactProducedOutbox.producerAgentId,
        originKind: artifactProducedOutbox.originKind,
        destinationClass: artifactProducedOutbox.destinationClass,
        continuationMode: artifactProducedOutbox.continuationMode,
        continuationAddress: artifactProducedOutbox.continuationAddress,
        status: artifactProducedOutbox.status,
      })
      .from(artifactProducedOutbox)
      .where(eq(artifactProducedOutbox.eventId, eventId))
      .limit(1);
    if (!row) return true; // fail-closed: a pinned target with no re-derivable event.
    if (isExternalEffectClass(row.destinationClass as DestinationClass)) return true; // outward: a person decides.
    const context = await resolveReviewContext(row);
    if (!context.ok) return true; // fail-closed.
    const plan = planReviewForEvent(toAxes(row), context.ctx);
    if (plan.action === "create-gate" && plan.outcome === "required") return true;
  }
  return false; // all targets resolved + none required → auto-resolvable.
}

async function releaseResolvedAutoGateParks(limit: number, summary: GateMaintenanceSummary): Promise<void> {
  const parks = await db
    .select({
      id: lifecycleContinuationPark.id,
      policyDecisionId: lifecycleContinuationPark.policyDecisionId,
    })
    .from(lifecycleContinuationPark)
    .where(
      and(
        eq(lifecycleContinuationPark.status, "parked"),
        eq(lifecycleContinuationPark.checkpoint, "review"),
      ),
    )
    .limit(limit);

  // Join each park to its gate by the EXPLICIT stored linkage `policyDecisionId =
  // gate.id` (stamped at orchestration time), a single-hop lookup on the gate PK —
  // rather than reconstructing the gate's task id. A resolved gate (approve OR
  // reject — both are terminal DECISIONS) releases the park; a still-pending gate
  // leaves it parked (guarded here), so a park is never released early.
  const releaseIds: string[] = [];
  for (const park of parks) {
    if (!park.policyDecisionId) continue; // a checkpointed auto-gate park always has one.
    const [gate] = await db
      .select({ status: artifactReviewGates.status })
      .from(artifactReviewGates)
      .where(eq(artifactReviewGates.id, park.policyDecisionId))
      .limit(1);
    if (gate && gate.status === "resolved") releaseIds.push(park.id);
  }

  // ALWAYS sweep — never short-circuit on an empty release set (cinatra#2047,
  // Codex convergence). `sweepParks` carries TWO effects: the decision-resolved
  // RELEASE (the ids collected above) and the TTL FAIL-CLOSE of every DUE park.
  // Returning early when nothing is releasable — which the pre-#2047 code did,
  // twice — meant the ONLY production caller of the TTL branch never ran unless a
  // resolved-gate park happened to exist in the same pass, so S0's "TTL
  // always-resumes with the protected effect in a terminal `policy_unresolved`
  // blocked state" had no production driver at all: a due park simply sat there.
  // The sweep is CAS-guarded and bounded, so an empty pass is cheap and safe.
  const result = await sweepParks({ releasedParkIds: releaseIds, limit });
  summary.parksReleased += result.released;
  summary.parksPolicyUnresolved += result.blocked;
}

// ---------------------------------------------------------------------------
// Agent-run (de)serialization + OBO scope-ceiling persistence helpers.
//
// Co-located slice extracted VERBATIM from store.ts (no behavior change) to keep
// store.ts under the file-size ratchet ceiling (a thin-facade vertical slice).
// It also holds the run's step-tool source binding of cinatra#3745 (below the
// three helpers), which store.ts re-exports. The three helpers store.ts re-imports:
//   - parseAuthPolicySafe: defensive AgentAuthPolicy JSON parser (shared by the
//     run + template deserializers).
//   - deserializeRun: agent_runs row -> AgentRunRecord mapper.
//   - deriveRunOboCeilingJson: persist-at-dispatch OBO scope-ceiling derivation.
//   - decideRunOwner: whom a new run belongs to, and its second limit.
// The only edge back to store.ts is the TYPE-ONLY `AgentRunRecord` import
// (fully erased at runtime — no runtime import cycle; store.ts imports the three
// values one-directionally).
// ---------------------------------------------------------------------------
import { restoreGateSchema, storeGateSchema } from "./gate-keys-not-from-run-inputs";
import { and, eq, sql } from "drizzle-orm";
import type { McpRequestContext } from "@cinatra-ai/mcp-server";
import {
  deriveOboCeilingChain,
  deriveRunOwner,
  readRunStartPlace,
  NO_RUN_OWNER,
  type RunOwner,
  parseOboCeilingChain,
  composeOboCeilingChain,
  OboCeilingCompositionError,
  type OboCeiling,
  type OboCeilingChain,
  type OboOwnerContainment,
} from "@cinatra-ai/mcp-server/obo-ceiling";
import { readOwnerContainmentResolver } from "./owner-containment-port";
import { db } from "./db";
import { readAgentRunRowForOrgWriteAuthority } from "./org-write-run-row";
import { agentTemplates, agentRuns, agentRunOutwardActionPolicies } from "./schema";
import { AgentAuthPolicySchema } from "./auth-policy";
// cinatra#2485 C — the pure install-scope evaluator lives with the rest of
// the agent auth policy; the async guard below resolves its inputs.
import {
  AgentTemplateScopeError,
  assertActorWithinAgentTemplateScope,
  hasCorruptOrgAnchor,
  normalizeAgentTemplateScopeLevel,
  type AgentTemplateScopeRef,
} from "./auth-policy";
import type { ActorContext } from "@/lib/authz/actor-context";
import type { AgentAuthPolicy } from "./auth-policy";
import { proposedScheduleSchema } from "@cinatra-ai/agent-ui-protocol/renderable-views/trigger-schedule-proposal-view";
import type { AgentRunRecord } from "./store";

/** Trusted create input still has to name a real same-organization starter.
 * Historical starter IDs are not backfilled or rewritten if the run disappears. */
export async function assertStarterRun(input: { id: string; orgId: string; startedByRunId?: string | null }): Promise<void> {
  const starter = input.startedByRunId;
  if (starter == null) return;
  if (typeof starter !== "string" || !starter.trim() || starter !== starter.trim() || starter === input.id) {
    throw new Error("The starter run is invalid; no child was created.");
  }
  const rows = await db.select({ id: agentRuns.id }).from(agentRuns)
    .where(and(eq(agentRuns.id, starter), eq(agentRuns.orgId, input.orgId))).limit(1);
  if (!rows.length) throw new Error("The starter run is absent from this organization; no child was created.");
}

/** #3749: only the signed OBO or trusted run-bound seam can name a starter.
 * Ordinary chats and ambient run headers do not name a run that started one. */
export function runStartedByFromFrame(frame: McpRequestContext | undefined): string | null {
  const signed = frame?.delegatedActor?.delegation === "agent_run"
    ? frame.delegatedActor.runId : undefined;
  const seam = frame?.verifiedRunScopeId;
  for (const id of [signed, seam]) {
    if (id !== undefined && (typeof id !== "string" || id.trim().length === 0 || id !== id.trim())) {
      throw new Error("The verified starter run is invalid; no child was started.");
    }
  }
  if (signed && seam && signed !== seam) {
    throw new Error("The verified starter run contexts disagree; no child was started.");
  }
  return signed ?? seam ?? null;
}

/** Stable code carried by OboCeilingCompositionError: branch on the CODE, not
 *  `instanceof`, as project dispatch and the A2A executor do. */
const OBO_CEILING_DISJOINT_CODE = "AGENT_OBO_CEILING_DISJOINT";

/**
 * The answer for a start that failed because the starter's chain is provably
 * disjoint from the child's ceiling, else null (the caller then uses its own
 * failure mapping).
 */
export function oboCeilingStartFailure(err: unknown): { error: string; code: string } | null {
  return (err as { code?: string } | null)?.code === OBO_CEILING_DISJOINT_CODE
    ? { error: "The starting run's scope does not cover this agent. Nothing was started.", code: OBO_CEILING_DISJOINT_CODE }
    : null;
}

/**
 * The scope ceiling a child run composes onto when another run starts it.
 *
 * A run started by another run is never wider than that run. The verified
 * starter (the signed agent-run delegation or the verified run seam) is read
 * SERVER-SIDE and its PERSISTED chain is the compose operand, exactly as
 * project dispatch reads its parent run; createAgentRun derives the child's
 * own anchor and folds this chain in, and a provably-disjoint chain fails
 * closed before any insert.
 *
 * The stored column is read RAW, because the record reader turns a malformed
 * chain into null and so cannot tell it from no chain at all:
 *   - no starter row in this organization: refused, nothing is started;
 *   - no ceiling recorded (SQL NULL): the meaning project dispatch gave a null
 *     parent ceiling, nothing to compose; the child keeps its own agent's
 *     ceiling, narrowed by the frame's own ceiling when the frame has one;
 *   - a stored value that is not a valid chain (unparseable, empty, wrong
 *     shape): refused, nothing is started.
 * Without a starter only the frame's own ceiling is passed (set for agent-run
 * OBO frames only), so a call outside a run frame carries none and is
 * unchanged.
 */
export async function starterRunCeiling(
  starterRunId: string | null,
  organizationId: string,
  frameCeiling: OboCeilingChain | null | undefined,
): Promise<OboCeilingChain | null> {
  if (!starterRunId) return frameCeiling ?? null;
  const starter = await readAgentRunRowForOrgWriteAuthority(starterRunId);
  if (!starter || starter.orgId !== organizationId) {
    throw new Error("The verified starter run could not be read in this organization; no child was started.");
  }
  const raw = starter.oboCeiling;
  if (raw === null || raw === undefined) return frameCeiling ?? null;
  const chain = typeof raw === "string" ? parseOboCeilingChain(raw) : null;
  if (!chain) {
    throw new Error("The verified starter run's stored scope ceiling is not a valid chain; no child was started.");
  }
  return chain;
}

// ---------------------------------------------------------------------------
// Defensive AgentAuthPolicy JSON parser.
//
// JSON.parse on an unguarded raw column can throw on malformed input
// (direct SQL writes, partial migrations, dev tools), and a static `as
// AgentAuthPolicy` cast lies about the runtime shape — `JSON.parse("null")`
// returns null, and `{"runListVisibility":"EVIL"}` typechecks but is
// semantically broken. Wrap parse + zod validation with try/catch so a
// bad row degrades gracefully to null (which downstream code treats as
// "no override; inherit from template / use DEFAULT_AGENT_AUTH_POLICY").
//
// This intentionally does NOT touch the existing compiledPlan /
// approvalPolicy / gatedSteps parses — those predate this parser and are
// out of scope unless parser symmetry is needed.
// ---------------------------------------------------------------------------
export function parseAuthPolicySafe(raw: string | null): AgentAuthPolicy | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    const result = AgentAuthPolicySchema.safeParse(parsed);
    if (!result.success) {
      console.warn(
        "[agent-builder/store] AgentAuthPolicy row failed zod validation; treating as null override",
        { issues: result.error.issues },
      );
      return null;
    }
    return result.data;
  } catch (err) {
    console.warn(
      "[agent-builder/store] AgentAuthPolicy row failed JSON.parse; treating as null override",
      { error: err instanceof Error ? err.message : String(err) },
    );
    return null;
  }
}

// The pause generation, parsed strictly (cinatra#4245): a safe integer >= 0, or
// its canonical decimal text (the driver's form for a bigint read outside
// Drizzle). Anything else is undefined, so a reader of the pause refuses rather
// than guess a generation; it is never coerced to 0. A -0 reads as 0 (`+ 0`), so
// Object.is and a JSON round trip agree with the stored value.
export function parsePauseGeneration(raw: unknown): number | undefined {
  const n = typeof raw === "number" ? raw
    : typeof raw === "string" && /^(?:0|[1-9][0-9]{0,15})$/.test(raw) ? Number(raw)
    : Number.NaN;
  return Number.isSafeInteger(n) && n >= 0 ? n + 0 : undefined;
}

export function deserializeRun(row: typeof agentRuns.$inferSelect): AgentRunRecord {
  return {
    id: row.id,
    templateId: row.templateId,
    versionId: row.versionId,
    runBy: row.runBy,
    status: row.status,
    inputParams: JSON.parse(row.inputParams) as Record<string, unknown>,
    stepResults: row.stepResults ? (JSON.parse(row.stepResults) as unknown[]) : null,
    startedAt: row.startedAt,
    completedAt: row.completedAt,
    error: row.error,
    title: row.title,
    createdAt: row.createdAt,
    sourceType: row.sourceType,
    sourceId: row.sourceId,
    packageVersion: row.packageVersion ?? null,
    a2aTaskId: row.a2aTaskId ?? null,
    a2aContextId: row.a2aContextId ?? null,
    parentRunId: row.parentRunId ?? null,
    startedByRunId: row.startedByRunId ?? null,
    agUiEnabled: row.agUiEnabled ?? null,
    lgThreadId: row.lgThreadId ?? null,
    traceId: row.traceId ?? null,
    timeoutSeconds: row.timeoutSeconds ?? null,
    streamedText: row.streamedText ?? null,
    producedReviewPark: row.producedReviewPark ?? null,
    // per-run override; null when not set.
    // Defensive parse — see parseAuthPolicySafe definition above.
    authPolicy: parseAuthPolicySafe(row.authPolicy ?? null),
    // orgId from agent_runs.org_id; column is NOT NULL after the
    // DDL migration.
    orgId: row.orgId,
    // nullable project refinement (
    // DDL). Drizzle returns the typed column directly.
    projectId: row.projectId ?? null,
    // idempotent child-run dispatch key.
    idempotencyKey: row.idempotencyKey ?? null,
    contextPicks: row.contextPicks ?? null,
    // persisted OBO scope-ceiling chain (JSON-as-text). Defensive parse — a
    // malformed / empty stored value becomes null (fails closed at mint).
    oboCeiling: parseOboCeilingChain(row.oboCeiling ?? null),
    // dependent_install_id surfaced onto the record so buildActorContextFromRun
    // carries it onto the ActorContext for edge-bound serving (cinatra#1392 Gap 2).
    dependentInstallId: row.dependentInstallId ?? null,
    // current attempt id for the OBO token's `att` claim (cinatra#1939 S3).
    executionAttemptId: row.executionAttemptId ?? null, humanWaitAttemptId: row.humanWaitAttemptId ?? null, executionLeg: row.executionLeg ?? null, // cinatra#3062: read by recommendationRunHasStartedForRow; cinatra#5961: executionLeg, the leg a resume replay hands to its end record
    // run-start presence discriminator (cinatra#2067). Drizzle returns the typed
    // boolean column directly; null on pre-backfill / headless rows.
    humanPresent: row.humanPresent ?? null,
    // cinatra#4220 — the dispatch-derived connector-instance binding, parsed
    // fail-closed (null when absent or malformed).
    connectorInstanceBinding: parseConnectorInstanceBinding(row.connectorInstanceBinding ?? null),
    // The lifecycle MOMENT TRIPLE (cinatra#2928). Surfaced as written: a run at
    // no moment reads all three as null, which is what every row created before
    // the columns existed reads too. Nothing here interprets the values — the
    // coordinator owns what they may say, and a surface reads the moment off
    // the row rather than deriving it from the shape of the pause.
    lifecycleMoment: row.lifecycleMoment ?? null,
    lifecycleCardKind: row.lifecycleCardKind ?? null,
    lifecycleCardRef: row.lifecycleCardRef ?? null,
    // The pause generation (cinatra#4245), parsed strictly; see above.
    pauseGeneration: parsePauseGeneration(row.pauseGeneration),
    // The reset generation (cinatra#4150), parsed as strictly as the pause generation.
    resetGeneration: parsePauseGeneration(row.resetGeneration),
    // The LAUNCH ANCHOR (cinatra#2809), surfaced AS STORED. It is decoded by
    // src/lib/launch-scope-anchor.ts at the surface that addresses the
    // instance, where a malformed or unknown payload reads UNANCHORED — the row
    // stays on the flat bare route rather than being repaired from a column
    // that never meant this. Decoding here instead would put the decoder in
    // four locked route graphs whose module counts may only ever shrink.
    launchScopeAnchor: row.launchScopeAnchor ?? null,
    // WHAT STARTED THIS RUN (cinatra#3450), surfaced AS STORED beside the task,
    // the context and the parent above. A child run whose parent could only be
    // attested with a task and an attempt is now attested with what launched it
    // too. Nothing here interprets the key or repairs a null from another
    // column: a run created before the column records no start, and inventing
    // one would be recording a launch nobody made.
    launchProducer: row.launchProducer ?? null,
    statedSchedule: proposedScheduleSchema.safeParse(row.statedSchedule).data ?? null,
    // The ASSIGNMENT SCOPES this run FROZE at creation (cinatra#2815 S3,
    // epic #2812), surfaced AS STORED. Not decoded here: an absent,
    // malformed or unknown-version payload has exactly ONE meaning, and the
    // module that owns the payload states it once
    // (`assignment-scope-snapshot.ts` -> workspace plus the durable
    // organization and nothing else). A decoder here would be a second
    // authority on which scopes a run may read assignments from.
    assignmentScopeSnapshot: row.assignmentScopeSnapshot ?? null,
  };
}

/** cinatra#4220 — fail-closed parse of agent_runs.connector_instance_binding.
 * Returns the binding only for a JSON object with exactly the two keys
 * connectorKey and instanceId, both non-empty strings; null otherwise. */
export function parseConnectorInstanceBinding(
  raw: string | null,
): { connectorKey: string; instanceId: string } | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const keys = Object.keys(value).sort();
  if (keys.length !== 2 || keys[0] !== "connectorKey" || keys[1] !== "instanceId") return null;
  const { connectorKey, instanceId } = value as Record<string, unknown>;
  if (typeof connectorKey !== "string" || connectorKey.length === 0) return null;
  if (typeof instanceId !== "string" || instanceId.length === 0) return null;
  return { connectorKey, instanceId };
}

// ---------------------------------------------------------------------------
// Persist-at-dispatch: derive the agent-run OBO scope-ceiling chain from the
// run's LOCKED template owner anchor + org + (optional) project launch, and
// return it JSON-serialized for the agent_runs.obo_ceiling column. Called by
// EVERY run-creation path (createAgentRun / createAgentRunPendingInput) so all
// origins — interactive, A2A, widget, workflow-child, recurring-trigger clone —
// record the exact chain the mint path re-derives and compares against.
//
// Returns null ONLY for a corrupt partial anchor (a known non-org owner tier
// with a missing id); the run then fails closed at mint. A null / null (pre-
// backfill) anchor derives the organization floor — NOT the fail-closed case.
//
// Child-run composition (epic W5 / #1884 C4): when the caller supplies
// `parentOboCeiling` (a genuine child dispatch — the parent RUN's persisted
// chain, read from the dispatching run's actor frame), the child's OWN anchor is
// STILL freshly derived here — never copied — and the parent chain is folded in
// on top via the shared `composeOboCeilingChain` primitive (satisfy-all → never
// wider than the parent; transitive across grandchildren). A non-satisfiable
// composition — a same-axis id conflict, cross-org, OR a mixed owner-tier chain
// with no verified containment relation — THROWS `OboCeilingCompositionError` so
// the dispatch fails closed and no child run is inserted (a STRUCTURED error, not
// a silently-unsatisfiable persisted chain).
//
// `ownerContainments` carries the VERIFIED owner-axis containment facts (a
// narrower `user` is a member of the wider `team`, etc.) that let a legitimate
// mixed-owner-tier child collapse to its satisfiable narrowest tier. The
// anchor-derivation seam (#1884 C1) resolves live membership and supplies them;
// until then the dispatch seams pass none, so mixed-owner-tier child dispatches
// fail closed (safe). Top-level and recurring-clone paths pass no parent chain
// and derive the un-composed child anchor — the copy-trap-safe behavior (the
// clone re-derives, never carries a stale chain).
// ---------------------------------------------------------------------------
export async function deriveRunOboCeilingJson(input: {
  templateId: string;
  orgId: string;
  projectId: string | null | undefined;
  parentOboCeiling?: OboCeilingChain | null;
  /** Verified owner-axis containment facts (#1884 C1 wiring; default none). */
  ownerContainments?: OboOwnerContainment[];
}): Promise<string | null> {
  const [tmpl] = await db
    .select({
      ownerLevel: agentTemplates.ownerLevel,
      ownerId: agentTemplates.ownerId,
    })
    .from(agentTemplates)
    .where(eq(agentTemplates.id, input.templateId))
    .limit(1);
  const childChain = deriveOboCeilingChain({
    ownerLevel: tmpl?.ownerLevel ?? null,
    ownerId: tmpl?.ownerId ?? null,
    orgId: input.orgId,
    projectId: input.projectId ?? null,
  });
  // Corrupt partial anchor → persist SQL NULL, fail closed at mint (W1 contract).
  // Unchanged even under a child dispatch: nothing to compose onto.
  if (!childChain) return null;
  // Genuine child dispatch → fold the parent chain in on top of the freshly
  // derived child anchor (never copy the parent as the child's own anchor).
  if (input.parentOboCeiling && input.parentOboCeiling.length > 0) {
    // Owner-axis containment facts (#1885 C1; C4 handoff). When the composed
    // chain carries ≥2 DISTINCT owner tiers, resolve LIVE membership so a
    // legitimate mixed-owner-tier child collapses to its verified-narrowest
    // tier; otherwise C4 fails the composition closed. Explicit facts (test
    // seams / future direct callers) win; else the globalThis-published resolver
    // is consulted. No resolver / no facts → C4's structured fail-closed denial.
    const ownerContainments = await resolveOwnerContainmentsForCompose({
      orgId: input.orgId,
      childChain,
      parentChain: input.parentOboCeiling,
      explicit: input.ownerContainments,
    });
    const composed = composeOboCeilingChain(
      input.parentOboCeiling,
      childChain,
      ownerContainments,
    );
    if (!composed.ok) throw new OboCeilingCompositionError(composed);
    return JSON.stringify(composed.chain);
  }
  return JSON.stringify(childChain);
}

/**
 * Whom a new run belongs to, and its second limit (cinatra#7661). Both run
 * creators in ./store write the answer with the run; the database refuses a
 * later change.
 *
 * A run that another run starts takes the four values of that run as they are,
 * empty ones too. Every other run gets them from its start place and the place
 * the agent is installed for: the one its install kept, else the owner of its
 * template.
 */
export async function decideRunOwner(input: {
  templateId: string;
  orgId: string;
  launchScopeAnchor?: unknown;
  startedByRunId?: string | null;
  parentRunId?: string | null;
}): Promise<RunOwner> {
  const startPlace = readRunStartPlace(input.launchScopeAnchor);
  if (!startPlace) return NO_RUN_OWNER;
  const starterRunId = input.startedByRunId ?? input.parentRunId ?? null;
  if (starterRunId !== null) {
    const [starter] = await db
      .select({
        ownerLevel: agentRuns.ownerLevel,
        ownerId: agentRuns.ownerId,
        limitLevel: agentRuns.limitLevel,
        limitId: agentRuns.limitId,
      })
      .from(agentRuns)
      .where(and(eq(agentRuns.id, starterRunId), eq(agentRuns.orgId, input.orgId)))
      .limit(1);
    return (starter as RunOwner | undefined) ?? NO_RUN_OWNER;
  }
  // A team and a project name their own organization; a personal area counts in the organization of the run.
  const schemaName = process.env.SUPABASE_SCHEMA?.trim() || "cinatra";
  const startOrgId =
    startPlace.level === "team"
      ? sql<string | null>`(SELECT "organizationId" FROM public."team" WHERE id = ${startPlace.id})`
      : startPlace.level === "project"
        ? sql<string | null>`(SELECT organization_id FROM ${sql.identifier(schemaName)}."projects" WHERE id = ${startPlace.id})`
        : sql<string | null>`${startPlace.level === "organization" ? startPlace.id : input.orgId}::text`;
  const [template] = await db
    .select({
      installedFor: agentTemplates.installedFor,
      ownerLevel: agentTemplates.ownerLevel,
      ownerId: agentTemplates.ownerId,
      orgId: agentTemplates.orgId,
      startOrgId,
    })
    .from(agentTemplates)
    .where(eq(agentTemplates.id, input.templateId))
    .limit(1);
  if (!template) return NO_RUN_OWNER;
  const installedOrgId = template.orgId ?? input.orgId;
  const ownerLevel = template.ownerLevel ?? "organization";
  return deriveRunOwner({
    installedFor: template.installedFor ?? {
      level: ownerLevel,
      id: template.ownerId || (ownerLevel === "organization" ? installedOrgId : null),
    },
    installedOrgId,
    startPlace,
    startOrgId: template.startOrgId,
  });
}

const OWNER_AXIS_TIERS: ReadonlySet<OboCeiling["tier"]> = new Set([
  "user",
  "team",
  "workspace",
]);

/**
 * Gather the DISTINCT owner-axis elements the composed chain will carry (child
 * anchor ∪ parent chain) and, only when there are ≥2 distinct owner TIERS,
 * resolve the verified containment facts among them via the published resolver.
 * Returns explicit facts verbatim when supplied. Zero/one owner tier → no facts
 * needed (the composer passes them through untouched, byte-stable).
 */
async function resolveOwnerContainmentsForCompose(input: {
  orgId: string;
  childChain: OboCeilingChain;
  parentChain: OboCeilingChain;
  explicit?: OboOwnerContainment[];
}): Promise<OboOwnerContainment[]> {
  if (input.explicit) return input.explicit;
  const ownerEls: OboCeiling[] = [];
  for (const c of [...input.childChain, ...input.parentChain]) {
    if (!OWNER_AXIS_TIERS.has(c.tier)) continue;
    if (!ownerEls.some((e) => e.tier === c.tier && e.id === c.id)) ownerEls.push(c);
  }
  const distinctTiers = new Set(ownerEls.map((e) => e.tier));
  if (distinctTiers.size < 2) return [];
  const resolver = readOwnerContainmentResolver();
  if (!resolver) return []; // fail closed — C4 denies the mixed composition
  return resolver({ orgId: input.orgId, ownerElements: ownerEls });
}

// ---------------------------------------------------------------------------
// The SHARED run-scope invariant — cinatra#2485 work item C.
//
// One enforcement helper, invoked at THREE layers, because no single layer can
// carry the guarantee alone:
//
//   1. CREATION perimeter — `createAgentRun` / `createAgentRunPendingInput`
//      (`./store`). Every run-creating path in the instance funnels through
//      these two functions, so a guard here covers a path that never enqueues
//      too (an enqueue-only guard would miss it entirely).
//   2. DISPATCH guard — `enqueueAgentRun` (the single BullMQ chokepoint) and
//      every `transitionRunStatus(... , "queued", ...)` edge. Creation-time
//      enforcement alone cannot honor a LATER-SET scope: a run created while
//      in scope, parked in `pending_input` / `armed` for a day, then dispatched
//      after the agent was re-scoped must be re-checked at dispatch.
//   3. EXECUTION worker — `runAgentBuilderExecutionJob`, immediately before any
//      side effect. This is the fire-time recheck: a recurring/scheduled run
//      armed while authorized is refused if the actor lost scope before the
//      job actually ran.
//
// ACTOR RESOLUTION — never manufactures membership:
//   • an explicit `actor` (the interactive session / MCP frame / A2A peer) is
//     used as supplied;
//   • a run that carries `runBy` resolves the ORIGINAL human LIVE
//     (`buildActorContextFromRun`) — a delegated or system-driven dispatch is
//     therefore authorized by the human it acts for, at the memberships they
//     hold RIGHT NOW, not by the dispatcher;
//   • when BOTH are present and name different humans, BOTH must pass, so an
//     in-scope requester cannot mint a run owned by an out-of-scope principal
//     (or vice versa);
//   • a genuinely autonomous run (no explicit actor, no `runBy` — e.g. a
//     recurring clone of a runBy-less source) falls back to the template's
//     PERSISTED INSTALLATION PRINCIPAL (`agent_templates.creator_id`, the human
//     who installed/created the agent at this scope) resolved LIVE against the
//     same rule. That is an explicitly-authorized, revocable principal tied to
//     the template's own scope — NOT a generic system bypass. No principal at
//     all ⇒ refuse.
//
// Reads go through this module's own drizzle queries (never `./store`) so the
// guard can be called from `./store` and `./run-transition` without an import
// cycle.
// ---------------------------------------------------------------------------

/** Which enforcement layer is asking. Surfaces in the refusal message + audit. */
export type AgentRunScopeStage = "create" | "dispatch" | "execute";

/**
 * The template scope ref PLUS the persisted installation principal used as the
 * autonomous-run fallback.
 */
type TemplateScopeRow = AgentTemplateScopeRef & { creatorId: string | null };

async function readTemplateScopeRow(
  templateId: string,
): Promise<TemplateScopeRow | null> {
  const [row] = await db
    .select({
      id: agentTemplates.id,
      orgId: agentTemplates.orgId,
      ownerLevel: agentTemplates.ownerLevel,
      ownerId: agentTemplates.ownerId,
      creatorId: agentTemplates.creatorId,
    })
    .from(agentTemplates)
    .where(eq(agentTemplates.id, templateId))
    .limit(1);
  if (!row) return null;
  return {
    id: row.id,
    orgId: row.orgId ?? null,
    ownerLevel: row.ownerLevel ?? null,
    ownerId: row.ownerId ?? null,
    creatorId: row.creatorId ?? null,
  };
}

/** Narrow run projection the dispatch / execute layers assert against. */
export type RunScopeRef = {
  id: string;
  templateId: string;
  orgId: string;
  runBy: string | null;
};

export async function readRunScopeRef(
  runId: string,
): Promise<RunScopeRef | null> {
  const [row] = await db
    .select({
      id: agentRuns.id,
      templateId: agentRuns.templateId,
      orgId: agentRuns.orgId,
      runBy: agentRuns.runBy,
    })
    .from(agentRuns)
    .where(eq(agentRuns.id, runId))
    .limit(1);
  if (!row) return null;
  return {
    id: row.id,
    templateId: row.templateId,
    orgId: row.orgId,
    runBy: row.runBy ?? null,
  };
}

/**
 * Resolve a LIVE `ActorContext` for a human principal, or `null` when that
 * human is NOT a live member of the run's organization.
 *
 * The membership probe is deliberately SEPARATE from
 * `buildActorContextFromRun`. That resolver anchors the context on `run.orgId`
 * unconditionally and floors `orgRole` at `"member"`, so a user REMOVED from
 * the org still comes back stamped with `organizationId: run.orgId` and
 * `orgRole: "member"` — which the organization branch of the scope rule would
 * read as membership. Probing `resolveOrgRoleForUser` first (the same
 * membership test `verifySessionAuthority` uses) is what makes revocation
 * actually take effect at dispatch and at fire time.
 *
 * A THROWN membership read propagates (it is a transient infra fault, not a
 * decision): the worker retries the job, an interactive caller sees an error.
 * Only a determinate `undefined` — "no membership row" — returns `null`.
 *
 * Both host modules are imported dynamically so `./store` (which this guard is
 * called from) does not pull the better-auth host graph into its static module
 * graph.
 */
async function resolveLiveHumanActor(input: {
  runId: string;
  userId: string;
  orgId: string;
}): Promise<ActorContext | null> {
  const { resolveOrgRoleForUser } = await import("@/lib/auth-session");
  const role = await resolveOrgRoleForUser(input.orgId, input.userId);
  if (role === undefined) return null;
  const { buildActorContextFromRun } = await import(
    "@/lib/authz/build-actor-context-from-run"
  );
  return buildActorContextFromRun({
    id: input.runId,
    runBy: input.userId,
    orgId: input.orgId,
  });
}

export type AssertAgentRunScopeInput = {
  stage: AgentRunScopeStage;
  templateId: string;
  orgId: string;
  /** The run this check is about. Used only for diagnostics + actor resolution. */
  runId?: string;
  /** The persisted run owner (`agent_runs.run_by`). */
  runBy?: string | null;
  /** The requesting actor, when the caller holds one (session / MCP / A2A). */
  actor?: ActorContext | null;
  /**
   * The human DRIVING this particular dispatch, when they are not the run's
   * owner — the admin releasing someone else's armed trigger, the reviewer
   * clearing a HITL gate. Server actions hold a session user id but no resolved
   * `ActorContext`, so they pass the id and the guard resolves it LIVE.
   *
   * Without this, a dispatch initiated by A on B's run would be authorized
   * entirely against B: an org admin outside the agent's team/project scope
   * could start work the scope does not permit them to start.
   */
  actingUserId?: string | null;
};

/**
 * THE shared run-authorization assertion. Throws {@link AgentTemplateScopeError}
 * when the run may not proceed.
 *
 * Fail-closed everywhere: an unreadable/absent template, an unresolvable
 * principal, and an unrecognized scope all refuse.
 */
export async function assertAgentRunScopeAuthorized(
  input: AssertAgentRunScopeInput,
): Promise<void> {
  const template = await readTemplateScopeRow(input.templateId);
  if (!template) {
    // No template row ⇒ no scope to be inside of. Refuse rather than let the
    // downstream insert decide.
    throw new AgentTemplateScopeError({
      templateId: input.templateId,
      reason: "unknown_scope",
      level: null,
      stage: input.stage,
    });
  }

  const runIdForResolve = input.runId ?? `scope-check:${input.templateId}`;
  const explicitActor = input.actor ?? null;

  // ---- Build the candidate principal set (EVERY candidate must pass) -------
  const candidates: Array<{ label: string; actor: ActorContext }> = [];
  const resolvedUsers = new Set<string>();

  // Every HUMAN principal is RE-RESOLVED LIVE from its user id — the caller's
  // supplied axes are never trusted. Two reasons, both load-bearing:
  //   • completeness: some transports carry a thin actor (the MCP/chat frame
  //     forwards org/platform roles but not teamIds/projectGrants), and reading
  //     an unresolved axis as "holds nothing" would FALSE-DENY a legitimate
  //     member of the owning team/project;
  //   • integrity: an actor is a plain JSON object flowing through ALS frames
  //     and job payloads, so its membership claims are re-derived from the
  //     database rather than believed.
  const pushHuman = async (label: string, userId: string): Promise<void> => {
    if (resolvedUsers.has(userId)) return; // same human, one resolve, one check
    resolvedUsers.add(userId);
    const live = await resolveLiveHumanActor({
      runId: runIdForResolve,
      userId,
      orgId: input.orgId,
    });
    if (!live) {
      // Determinate non-member of the run's org — the strongest refusal there
      // is, and the one that makes membership revocation effective.
      throw new AgentTemplateScopeError({
        templateId: template.id,
        reason: "cross_org",
        level: null,
        stage: `${input.stage}/${label}`,
      });
    }
    candidates.push({ label, actor: live });
  };

  if (explicitActor) {
    if (explicitActor.principalType === "HumanUser") {
      await pushHuman("requesting-actor", explicitActor.principalId);
    } else {
      // A non-human principal (external A2A peer, service account, worker) has
      // no membership rows to re-resolve; its org/scope facts come from the
      // transport that authenticated it, and the four-level rule evaluates
      // those as supplied.
      candidates.push({ label: "requesting-actor", actor: explicitActor });
    }
  }
  if (input.actingUserId) {
    await pushHuman("dispatching-actor", input.actingUserId);
  }
  if (input.runBy) {
    await pushHuman("run-owner", input.runBy);
  }

  if (candidates.length === 0) {
    // ---- Autonomous run: no requester, no persisted owner --------------
    //
    // (a) ORG-ANCHORED. For an ORGANIZATION-scoped agent, "in scope" means
    // "belongs to the owning org", and the run's OWN `org_id` is exactly that
    // evidence — the run is the org's work. Admitting it needs no principal
    // and is not a system bypass: it cannot admit anything at team, project or
    // personal scope (where an org anchor proves nothing), and it cannot admit
    // a run from another org. Without this, an ownerless system run — a
    // lifecycle repair whose producing run had no human, a recurring clone of
    // a runBy-less source — could never dispatch an org-wide agent.
    const level = normalizeAgentTemplateScopeLevel(template.ownerLevel);
    const owningOrgId = template.orgId ?? template.ownerId;
    // The evaluator's OWN corrupt-org-anchor rule (`hasCorruptOrgAnchor`),
    // applied here too. `??` never consults `owner_id` once `org_id` is set, so
    // without this a row whose two org anchors DISAGREE would be fail-closed for
    // every principal-bearing run (the evaluator denies it `unknown_scope`) and
    // fail-OPEN for an ownerless one — the strictly worse direction, since an
    // autonomous run has no human to notice the refusal.
    if (
      level === "organization" &&
      owningOrgId &&
      owningOrgId === input.orgId &&
      !hasCorruptOrgAnchor(template)
    ) {
      return;
    }
    // (b) Narrower scope ⇒ the run must be authorized by the PERSISTED
    // installation principal (the human who installed the agent at this
    // scope), resolved LIVE so a revoked installer stops authorizing it.
    // Absent ⇒ refuse. There is no generic system bypass.
    if (!template.creatorId) {
      throw new AgentTemplateScopeError({
        templateId: template.id,
        reason: "no_actor",
        level,
        stage: input.stage,
      });
    }
    await pushHuman("installation-principal", template.creatorId);
  }

  for (const candidate of candidates) {
    assertActorWithinAgentTemplateScope(template, candidate.actor, {
      stage: `${input.stage}/${candidate.label}`,
    });
  }
}

/**
 * The shared DISPATCH guard (layer 2) and the worker's fire-time recheck
 * (layer 3). Loads the run row itself so a caller that only holds a run id —
 * `enqueueAgentRun`, `transitionRunStatus` — can assert without threading a
 * template through.
 *
 * A run row that has vanished is NOT an authorization failure (a concurrent
 * delete / a not-yet-committed idempotent insert); the caller's own
 * missing-run handling stays in charge, so this returns quietly.
 */
export async function assertAgentRunDispatchAuthorized(input: {
  runId: string;
  stage: AgentRunScopeStage;
  actor?: ActorContext | null;
  /** See {@link AssertAgentRunScopeInput.actingUserId} — the human driving THIS
   *  dispatch when they are not the run's owner. */
  actingUserId?: string | null;
}): Promise<void> {
  const run = await readRunScopeRef(input.runId);
  if (!run) return;
  await assertAgentRunScopeAuthorized({
    stage: input.stage,
    templateId: run.templateId,
    orgId: run.orgId,
    runId: run.id,
    runBy: run.runBy,
    actor: input.actor ?? null,
    actingUserId: input.actingUserId ?? null,
  });
}

// #3745 immutable run/step execution policy, colocated to preserve route ceilings.
import { createHash } from "node:crypto";
// Fixed host module, never a request-selected package/import. This ABI is the
// independently reviewed #3880 prerequisite; its absence is a refusal.
import * as invariantReaders from "./validate-oas-runtime-invariants";

export class RunStepToolPolicyRefusal extends Error {
  constructor(readonly code: string) { super(code); this.name = "RunStepToolPolicyRefusal"; }
}
export type StepToolReading =
  | { readonly kind: "undeclared" }
  | { readonly kind: "declared"; readonly tools: readonly string[] };
export type RunStepToolPolicy = {
  readonly version: 1;
  readonly contextId: string;
  readonly sourceSha256: string;
  readonly executedSourceSha256: string;
  readonly declarationSourceSha256: string;
  /** Immutable, pre-substitution loader graph, not the mutable template row. */
  readonly source: string;
};
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const text = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const hash = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
function parseDocument(source: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(source);
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch { /* a stated refusal below */ }
  throw new RunStepToolPolicyRefusal("step_tool_source_invalid");
}
type ReaderAbi = { readStepToolDeclaration?: unknown; findStepToolDeclaration?: unknown };

/** ABI validation does not clone the prerequisite's parser or graph traversal. */
export function readTrustedStepToolDeclaration(
  source: string, stepId: string, trustedReaders: ReaderAbi = invariantReaders as ReaderAbi,
): StepToolReading {
  if (!text(stepId) || typeof trustedReaders.readStepToolDeclaration !== "function" ||
      typeof trustedReaders.findStepToolDeclaration !== "function") {
    throw new RunStepToolPolicyRefusal("step_tool_reader_unavailable");
  }
  return trustedStepToolReading(trustedReaders.findStepToolDeclaration(parseDocument(source), stepId));
}

function trustedStepToolReading(value: unknown): StepToolReading {
  if (!value || typeof value !== "object") throw new RunStepToolPolicyRefusal("step_tool_reader_incompatible");
  const r = value as { kind?: unknown; tools?: unknown };
  if (r.kind === "undeclared") return Object.freeze({ kind: "undeclared" });
  if (r.kind !== "declared" || !Array.isArray(r.tools) ||
      r.tools.some((v) => !text(v) || v !== v.toLowerCase() || /\s/.test(v)) ||
      new Set(r.tools).size !== r.tools.length) {
    throw new RunStepToolPolicyRefusal("step_tool_declaration_invalid");
  }
  return Object.freeze({ kind: "declared", tools: Object.freeze([...r.tools]) });
}

/** Whether this is a model step inside an optional step. Any failure to read is a refusal, never false. */
export function readTrustedOptionalModelStep(
  source: string, stepId: string,
  trustedReaders: { isModelStepInsideOptionalStep?: unknown } = invariantReaders as { isModelStepInsideOptionalStep?: unknown },
): boolean {
  if (!text(stepId) || typeof trustedReaders?.isModelStepInsideOptionalStep !== "function") {
    throw new RunStepToolPolicyRefusal("step_tool_reader_unavailable");
  }
  const result = trustedReaders.isModelStepInsideOptionalStep(parseDocument(source), stepId);
  if (typeof result !== "boolean") throw new RunStepToolPolicyRefusal("step_tool_reader_incompatible");
  return result;
}

/** Bind the selected graph before dispatch, not from callback body/header data. */
export function createRunStepToolPolicy(input: {
  contextId: string; rawSource: string; executedSource?: string;
  selectedRawSourceSha256?: string; selectedExecutedSourceSha256?: string;
}, trustedReaders: ReaderAbi = invariantReaders as ReaderAbi): RunStepToolPolicy {
  if (typeof trustedReaders.readStepToolDeclaration !== "function" ||
      typeof trustedReaders.findStepToolDeclaration !== "function") {
    throw new RunStepToolPolicyRefusal("step_tool_reader_unavailable");
  }
  if (!text(input.contextId) || !text(input.rawSource)) throw new RunStepToolPolicyRefusal("step_tool_binding_invalid");
  if ((input.selectedRawSourceSha256 !== undefined && !hash(input.selectedRawSourceSha256)) ||
      (input.selectedExecutedSourceSha256 !== undefined && !hash(input.selectedExecutedSourceSha256))) {
    throw new RunStepToolPolicyRefusal("step_tool_selected_source_invalid");
  }
  const source = input.executedSource ?? input.rawSource;
  parseDocument(source); parseDocument(input.rawSource);
  return Object.freeze({ version: 1, contextId: input.contextId,
    sourceSha256: input.selectedRawSourceSha256 ?? sha256(input.rawSource),
    executedSourceSha256: input.selectedExecutedSourceSha256 ?? sha256(source),
    declarationSourceSha256: sha256(source), source });
}

export function parseRunStepToolPolicy(value: unknown): RunStepToolPolicy {
  if (!value || typeof value !== "object") throw new RunStepToolPolicyRefusal("step_tool_binding_missing");
  const v = value as Partial<RunStepToolPolicy>;
  if (v.version !== 1 || !text(v.contextId) || !hash(v.sourceSha256) ||
      !hash(v.executedSourceSha256) || !hash(v.declarationSourceSha256) || !text(v.source) || sha256(v.source) !== v.declarationSourceSha256) {
    throw new RunStepToolPolicyRefusal("step_tool_binding_invalid");
  }
  parseDocument(v.source);
  return Object.freeze({ version: 1, contextId: v.contextId, sourceSha256: v.sourceSha256,
    executedSourceSha256: v.executedSourceSha256, declarationSourceSha256: v.declarationSourceSha256, source: v.source });
}

export function assertRunStepToolAllowed(input: {
  policy: unknown; contextId: string; executedSourceSha256: string; stepId: string; toolName: string;
}, trustedReaders: ReaderAbi = invariantReaders as ReaderAbi): StepToolReading {
  const policy = parseRunStepToolPolicy(input.policy);
  if (policy.contextId !== input.contextId || policy.executedSourceSha256 !== input.executedSourceSha256) {
    throw new RunStepToolPolicyRefusal("step_tool_executed_source_mismatch");
  }
  const reading = readTrustedStepToolDeclaration(policy.source, input.stepId, trustedReaders);
  if (reading.kind === "declared" && !reading.tools.includes(input.toolName)) {
    throw new RunStepToolPolicyRefusal("step_tool_not_declared");
  }
  return reading;
}

/** Trusted loader selection BEFORE dispatch. Credentials never leave the configured origin. */
export async function selectWayflowRunStepToolPolicy(input: {
  agentUrl: string; contextId: string;
}, fetchImpl: typeof fetch = fetch): Promise<RunStepToolPolicy & { readonly mountedSource?: string; readonly mountedManifest?: string }> {
  const base = process.env.WAYFLOW_BASE_URL;
  const bridgeToken = process.env.CINATRA_BRIDGE_TOKEN;
  if (!base || !bridgeToken) throw new RunStepToolPolicyRefusal("step_tool_loader_unavailable");
  let target: URL; let configured: URL;
  try { target = new URL(input.agentUrl); configured = new URL(base); }
  catch { throw new RunStepToolPolicyRefusal("step_tool_loader_target_invalid"); }
  // A base may carry a path prefix: the agent URL is `${base}/agents/<vendor>/<slug>/` and the loader's internal routes sit under the same base.
  const prefix = configured.pathname.replace(/\/+$/, "");
  const rest = target.pathname.startsWith(`${prefix}/`) ? target.pathname.slice(prefix.length) : "";
  const route = /^\/agents\/([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_-]+)\/?$/.exec(rest);
  if (target.origin !== configured.origin || !route || target.username || target.password || target.search || target.hash) {
    throw new RunStepToolPolicyRefusal("step_tool_loader_target_invalid");
  }
  const endpoint = new URL(`${prefix}/.internal/composed-oas/${route[1]}/${route[2]}`, configured.origin);
  const response = await fetchImpl(endpoint, { headers: { "X-Cinatra-Bridge-Token": bridgeToken },
    redirect: "error", cache: "no-store", signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new RunStepToolPolicyRefusal("step_tool_loader_selection_refused");
  const body = await readLoaderAnswer(response);
  const selected = (body as { selectedSourceBinding?: unknown } | null)?.selectedSourceBinding;
  if (!selected || typeof selected !== "object") throw new RunStepToolPolicyRefusal("step_tool_loader_binding_missing");
  const b = selected as Record<string, unknown>;
  if (!hash(b.sourceSha256) || !hash(b.executedSourceSha256) || !hash(b.declarationSourceSha256) ||
      !text(b.declarationSource) || sha256(b.declarationSource) !== b.declarationSourceSha256) {
    throw new RunStepToolPolicyRefusal("step_tool_loader_binding_invalid");
  }
  // cinatra#4762: a publishing step of the source this run will execute calls only the host routes that check the call.
  // Read on the executed source at every first dispatch, so a template compiled before that check is refused here too;
  // the error is the compiler's fixed text, which names node ids only.
  const { checkExecutedPublishingCallRoutes } = await import("./oas-compiler");
  const routes = checkExecutedPublishingCallRoutes(b.declarationSource as string);
  if (!routes.ok) throw new RunStepToolPolicyRefusal(routes.error);
  // cinatra#3089: the mounted file's own text (its digest is sourceSha256), from which the dispatch compiles the steps
  // that classify the run's pauses. A loader that sends none (an older one) leaves them uncompiled.
  // The loader sends it once: as `mountedSource`, or, when it is the declaration source byte for byte, as that marker.
  const mountedSource = b.mountedSourceIsDeclarationSource === true ? b.declarationSource : b.mountedSource;
  if ((b.mountedSourceIsDeclarationSource !== undefined && (b.mountedSourceIsDeclarationSource !== true || b.mountedSource !== undefined)) ||
      (mountedSource !== undefined && (!text(mountedSource) || sha256(mountedSource) !== b.sourceSha256))) {
    throw new RunStepToolPolicyRefusal("step_tool_loader_binding_invalid");
  }
  // cinatra#5630: the package manifest the loader mounted beside that file. It goes with the mounted source only, and
  // the dispatch reads from it only the `produces` its compile checks the source's artifact bindings against.
  const mountedManifest = b.mountedManifest;
  if (mountedManifest !== undefined && (!text(mountedManifest) || !text(mountedSource))) {
    throw new RunStepToolPolicyRefusal("step_tool_loader_binding_invalid");
  }
  const policy = createRunStepToolPolicy({ contextId: input.contextId, rawSource: b.declarationSource,
    selectedRawSourceSha256: b.sourceSha256, selectedExecutedSourceSha256: b.executedSourceSha256 });
  return text(mountedSource)
    ? Object.freeze({ ...policy, mountedSource, ...(text(mountedManifest) ? { mountedManifest } : {}) })
    : policy;
}

/** The loader's answer holds the agent's graph up to three times (its composed document, the bound source and, when the
 * loader transformed it, the mounted file's own text, cinatra#3089); a larger answer is refused before it is read in full,
 * parsed, hashed or stored (cinatra#3745). 8 MiB held the first two; the third copy is at most one more 8 MiB. */
export const LOADER_SELECTION_MAX_BYTES = 16 * 1024 * 1024;
async function readLoaderAnswer(response: Response): Promise<unknown> {
  const declared = response.headers.get("content-length");
  if (declared !== null && !(Number(declared) <= LOADER_SELECTION_MAX_BYTES)) {
    await response.body?.cancel().catch(() => undefined);
    throw new RunStepToolPolicyRefusal("step_tool_loader_answer_oversized");
  }
  if (!response.body) throw new RunStepToolPolicyRefusal("step_tool_loader_answer_invalid");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > LOADER_SELECTION_MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new RunStepToolPolicyRefusal("step_tool_loader_answer_oversized");
    }
    chunks.push(value);
  }
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))); }
  catch { throw new RunStepToolPolicyRefusal("step_tool_loader_answer_invalid"); }
}

/** cinatra#3745 dispatch fence. The first message of a bound dispatch names the bound policy's three digests under
 * this key; the loader's mount that receives it runs the task only when they are its own mount binding, so a reload
 * between the select and the send fails the task instead of running another graph (docker/wayflow/agent_loader.py,
 * `_take_expected_source`; the same key there). */
export const CINATRA_EXPECTED_SOURCE_MESSAGE_KEY = "__cinatra_expected_source__";

import type { VerifiedExecutedRunSource } from "@cinatra-ai/sdk-extensions";
import { parseVerifiedExecutedRunSource } from "@cinatra-ai/sdk-extensions";
import type { OrgWriteAuthority } from "@cinatra-ai/org-write-kernel";
import { guardedRunWrite } from "./org-write-run-seam";

export type RunActionPolicyTx = Parameters<Parameters<typeof db.transaction>[0]>[0];
/** The org-write guard owns transaction/lock order; never accepts a caller DB handle.
 * `capability`: what the authority must hold. The dispatch that binds a run's source holds `run.execute`. A live run's
 * own authority never does: it holds `content.write`, so a run's use of its released decision asks for that. An archived
 * organization refuses both. */
export function withRunActionPolicyTransaction<T>(input: {
  orgId: string; runId: string; authority: OrgWriteAuthority; capability: "run.execute" | "content.write";
}, body: (tx: RunActionPolicyTx) => Promise<T>): Promise<T> {
  return guardedRunWrite(input.authority, { orgId: input.orgId, runId: input.runId,
    capability: input.capability }, (tx) => body(tx as unknown as RunActionPolicyTx));
}
/** cinatra#3089: the steps that classify the pauses of a run, compiled at dispatch from the source the loader mounted
 *  and bound with that source, in the same row and write. Never derived from the template row. */
export const RUN_PAUSE_STEPS_KEY = "pauseSteps";
export type RunPauseSteps = { approvalPolicy: unknown };
/** cinatra#5629: whether the mounted source binds an end output to an artifact, from the same compile as the steps and
 *  stored beside them. The run-completion materializer reads it for a run that pins no package version.
 *  cinatra#5630: `artifactBindings` is that compile's full declaration (serialized as the install writes it), present
 *  when the loader sent the manifest mounted with the source; the same materializer resolves the run's outputs by it. */
export type BoundRunPauseSteps = RunPauseSteps & { hasArtifactBindings?: boolean; artifactBindings?: string };

function mapPauseSchemas(policy: unknown, map: typeof storeGateSchema): unknown {
  if (!policy || typeof policy !== "object" || !("steps" in policy) || !Array.isArray(policy.steps)) return policy;
  const steps = policy.steps.map((step: unknown) => {
    if (!step || typeof step !== "object" || Array.isArray(step)) return step;
    const copy: Record<string, unknown> = { ...step };
    for (const key of ["schema", "inputMessageSchema"]) {
      const schema = copy[key];
      if (schema && typeof schema === "object" && !Array.isArray(schema)) {
        copy[key] = map(schema as Record<string, unknown>);
      }
    }
    return copy;
  });
  return { ...policy, steps };
}

/** The steps bound with the run's source. Null when the binding carries none (no binding, or one written before they
 *  were bound: the caller then reads as before). Throws when the record is there but holds no steps (the mounted source
 *  sent no text or did not compile) or cannot be read: the caller stops the pause. */
export async function readRunPauseSteps(runId: string, orgId: string): Promise<RunPauseSteps | null> {
  const [bound] = await db.select({ policy: agentRunOutwardActionPolicies.policy })
    .from(agentRunOutwardActionPolicies).where(and(eq(agentRunOutwardActionPolicies.runId, runId),
      eq(agentRunOutwardActionPolicies.orgId, orgId)));
  if (!bound?.policy || typeof bound.policy !== "object" || !Object.prototype.hasOwnProperty.call(bound.policy, RUN_PAUSE_STEPS_KEY)) return null;
  const record = Object.getOwnPropertyDescriptor(bound.policy, RUN_PAUSE_STEPS_KEY)?.value as Record<string, unknown> | null;
  const approvalPolicy = record && typeof record === "object" ? Object.getOwnPropertyDescriptor(record, "approvalPolicy")?.value : undefined;
  if (record?.version !== 1 || approvalPolicy === null || typeof approvalPolicy !== "object") {
    throw new Error(`no pause steps were compiled from the source bound to run ${runId}`);
  }
  return { approvalPolicy: mapPauseSchemas(approvalPolicy, restoreGateSchema) };
}
/** First bind, or the SAME graph moved to the run's current attempt. A run that dispatches again under a fresh
 * attempt (the failed-run retry: reset, then run) re-selects; the binding moves to that attempt only when the fresh
 * selection is the bound policy byte for byte. A restart or retry can never replace the selected graph. */
export async function bindRunStepToolPolicy(input: {
  orgId: string; runId: string; executionAttemptId: string;
  policy: RunStepToolPolicy; authority: OrgWriteAuthority;
  /** cinatra#3089: the steps compiled from the mounted source of `policy`; null when they could not be. */
  pauseSteps?: BoundRunPauseSteps | null;
}): Promise<void> {
  const policy = parseRunStepToolPolicy(input.policy);
  await withRunActionPolicyTransaction({ orgId: input.orgId, runId: input.runId, authority: input.authority,
    capability: "run.execute" }, async (tx) => {
    const [run] = await tx.select().from(agentRuns).where(and(eq(agentRuns.id, input.runId),
      eq(agentRuns.orgId, input.orgId))).for("update");
    if (!run || run.status !== "running" || !input.executionAttemptId ||
        run.executionAttemptId !== input.executionAttemptId || run.a2aContextId !== policy.contextId) {
      throw new RunStepToolPolicyRefusal("step_tool_dispatch_binding_mismatch");
    }
    const presence = input.pauseSteps?.hasArtifactBindings;
    const declaration = input.pauseSteps?.artifactBindings;
    const pauseSteps = input.pauseSteps === undefined ? undefined
      : { version: 1, approvalPolicy: mapPauseSchemas(input.pauseSteps?.approvalPolicy ?? null, storeGateSchema),
        ...(typeof presence === "boolean" ? { hasArtifactBindings: presence } : {}),
        ...(typeof declaration === "string" && declaration.length > 0 ? { artifactBindings: declaration } : {}) };
    // The first bind's row stays (a retry may only re-bind the same source), and with it the steps bound beside it.
    await tx.insert(agentRunOutwardActionPolicies).values({ runId: input.runId, orgId: input.orgId,
      executionAttemptId: input.executionAttemptId,
      policy: pauseSteps === undefined ? policy : { ...policy, [RUN_PAUSE_STEPS_KEY]: pauseSteps } }).onConflictDoNothing();
    const [bound] = await tx.select().from(agentRunOutwardActionPolicies)
      .where(eq(agentRunOutwardActionPolicies.runId, input.runId)).for("update");
    if (!bound || bound.orgId !== input.orgId ||
        JSON.stringify(parseRunStepToolPolicy(bound.policy)) !== JSON.stringify(policy)) {
      throw new RunStepToolPolicyRefusal("step_tool_dispatch_rebind_refused");
    }
    if (bound.executionAttemptId === input.executionAttemptId) return;
    // The run row is locked and runs under input.executionAttemptId, so the move is for the run's current attempt.
    const moved = await tx.update(agentRunOutwardActionPolicies).set({ executionAttemptId: input.executionAttemptId })
      .where(and(eq(agentRunOutwardActionPolicies.runId, input.runId), eq(agentRunOutwardActionPolicies.orgId, input.orgId),
        eq(agentRunOutwardActionPolicies.executionAttemptId, bound.executionAttemptId)))
      .returning({ runId: agentRunOutwardActionPolicies.runId });
    if (moved.length !== 1) throw new RunStepToolPolicyRefusal("step_tool_dispatch_rebind_refused");
  });
}

// Check the same binding before and during the write.
function assertMatchingResumeBinding(
  run: { orgId: string; executionAttemptId: string | null; a2aContextId: string | null },
  bound: typeof agentRunOutwardActionPolicies.$inferSelect,
): string {
  const prior = run.executionAttemptId;
  if (bound.orgId !== run.orgId || !prior || bound.executionAttemptId !== prior ||
      run.a2aContextId !== parseRunStepToolPolicy(bound.policy).contextId) {
    throw new RunStepToolPolicyRefusal("step_tool_dispatch_rebind_refused");
  }
  return prior;
}

export async function isResumeBindingCurrent(run: AgentRunRecord): Promise<boolean> {
  const [row] = await db.select({
    executionAttemptId: agentRuns.executionAttemptId, a2aContextId: agentRuns.a2aContextId,
    bound: agentRunOutwardActionPolicies,
  }).from(agentRuns)
    .leftJoin(agentRunOutwardActionPolicies, eq(agentRunOutwardActionPolicies.runId, agentRuns.id))
    .where(and(eq(agentRuns.id, run.id), eq(agentRuns.orgId, run.orgId), eq(agentRuns.status, "stopped")));
  if (!row || row.executionAttemptId !== run.executionAttemptId || row.a2aContextId !== run.a2aContextId) return false;
  if (row.bound) assertMatchingResumeBinding(run, row.bound);
  return true;
}

/** A resumed run dispatches under a FRESH attempt (a stopped run's queued->running
 * claim mints one). This carries the run's ONE bound graph forward to that attempt
 * INSIDE the dispatch transaction (cinatra#3745): transitionRunStatus calls it
 * on its guarded tx, before the CAS, when `dispatch.carryBoundStepToolPolicy` is set.
 * The prior attempt is read from the run row locked here, never from a caller, and a
 * lost CAS rolls the move back with it. It never selects or replaces a graph. It
 * refuses a binding that another attempt holds than the one the locked run carries,
 * so a stale or foreign attempt cannot move it. An unbound run stays unbound (the
 * routes' source checks refuse its source-bound callbacks). Lock order: run, then binding (as bind). */
export async function carryRunStepToolPolicyInTx(txLike: unknown, input: {
  orgId: string; runId: string; executionAttemptId: string;
}): Promise<void> {
  const tx = txLike as RunActionPolicyTx;
  const [run] = await tx.select().from(agentRuns).where(and(eq(agentRuns.id, input.runId),
    eq(agentRuns.orgId, input.orgId))).for("update");
  // Not queued any more: the CAS that follows goes stale and rolls this tx back.
  if (!run || run.status !== "queued") return;
  if (!input.executionAttemptId) throw new RunStepToolPolicyRefusal("step_tool_dispatch_binding_mismatch");
  const [bound] = await tx.select().from(agentRunOutwardActionPolicies)
    .where(eq(agentRunOutwardActionPolicies.runId, input.runId)).for("update");
  if (!bound) return;
  const prior = assertMatchingResumeBinding(run, bound);
  if (prior === input.executionAttemptId) {
    throw new RunStepToolPolicyRefusal("step_tool_dispatch_rebind_refused");
  }
  const moved = await tx.update(agentRunOutwardActionPolicies).set({ executionAttemptId: input.executionAttemptId })
    .where(and(eq(agentRunOutwardActionPolicies.runId, input.runId), eq(agentRunOutwardActionPolicies.orgId, input.orgId),
      eq(agentRunOutwardActionPolicies.executionAttemptId, prior)))
    .returning({ runId: agentRunOutwardActionPolicies.runId });
  if (moved.length !== 1) throw new RunStepToolPolicyRefusal("step_tool_dispatch_rebind_refused");
}
export async function readRunStepToolPolicy(runId: string, orgId: string): Promise<RunStepToolPolicy> {
  const [bound] = await db.select({ policy: agentRunOutwardActionPolicies.policy })
    .from(agentRunOutwardActionPolicies).where(and(eq(agentRunOutwardActionPolicies.runId, runId),
      eq(agentRunOutwardActionPolicies.orgId, orgId)));
  return parseRunStepToolPolicy(bound?.policy);
}

/** The attempt is the authoritative run row's: the signed attempt (the one the calling
 * task's message named, cinatra#3745) must BE the run's running attempt and the one its
 * binding sits on, so a task of an earlier attempt is refused even when the binding was
 * carried forward unchanged. */
export async function verifyRunExecutedSource(runId: string, orgId: string,
  attestation: VerifiedExecutedRunSource,
): Promise<VerifiedExecutedRunSource> {
  return (await readBoundRunSource(runId, orgId, attestation)).proof;
}
/** cinatra#3745: the run's bound policy, read in the SAME statement that proves the run still runs
 * under the proof's attempt and source. There is no second read between the proof and the policy. */
export async function readCurrentRunStepToolPolicy(runId: string, orgId: string,
  proof: VerifiedExecutedRunSource): Promise<RunStepToolPolicy> {
  const parsed = parseVerifiedExecutedRunSource(proof);
  if (!parsed) throw new RunStepToolPolicyRefusal("step_tool_source_proof_invalid");
  const current = await readBoundRunSource(runId, orgId, parsed);
  if (current.proof.executionAttemptId !== parsed.executionAttemptId) {
    throw new RunStepToolPolicyRefusal("step_tool_run_source_inactive");
  }
  return current.policy;
}
async function readBoundRunSource(runId: string, orgId: string,
  attestation: VerifiedExecutedRunSource,
): Promise<{ proof: VerifiedExecutedRunSource; policy: RunStepToolPolicy }> {
  // Each claimed value is read once, here, into a frozen plain copy before any comparison: a getter or a proxy
  // cannot answer the checks below one value and the proof another.
  attestation = Object.freeze({ ...attestation });
  const [row] = await db.select({ run: agentRuns, binding: agentRunOutwardActionPolicies })
    .from(agentRuns).innerJoin(agentRunOutwardActionPolicies,
      eq(agentRuns.id, agentRunOutwardActionPolicies.runId))
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.orgId, orgId)));
  if (!row || row.run.status !== "running" || !row.run.executionAttemptId ||
      row.binding.orgId !== orgId || row.binding.executionAttemptId !== row.run.executionAttemptId ||
      attestation.executionAttemptId !== row.run.executionAttemptId ||
      row.run.a2aContextId !== attestation.contextId) {
    throw new RunStepToolPolicyRefusal("step_tool_run_source_inactive");
  }
  const policy = parseRunStepToolPolicy(row.binding.policy);
  if (policy.contextId !== attestation.contextId || policy.sourceSha256 !== attestation.sourceSha256 ||
      policy.executedSourceSha256 !== attestation.executedSourceSha256 ||
      policy.declarationSourceSha256 !== attestation.declarationSourceSha256) {
    throw new RunStepToolPolicyRefusal("step_tool_executed_source_mismatch");
  }
  // Proves the selected compiled step exists: an ApiNode of the bound graph carries that id (cinatra#3745).
  // The step's tool list (`metadata.cinatra.tools`) is not read here (cinatra#6459).
  const readers = invariantReaders as { hasApiNodeStep?: unknown };
  if (typeof readers.hasApiNodeStep !== "function") throw new RunStepToolPolicyRefusal("step_tool_reader_unavailable");
  if (!text(attestation.stepId) || readers.hasApiNodeStep(parseDocument(policy.source), attestation.stepId) !== true) {
    throw new RunStepToolPolicyRefusal("step_tool_step_unknown");
  }
  const proof = parseVerifiedExecutedRunSource({ ...attestation, executionAttemptId: row.run.executionAttemptId });
  if (!proof) throw new RunStepToolPolicyRefusal("step_tool_source_proof_invalid");
  return { proof, policy };
}
export async function isRunExecutedSourceCurrent(runId: string, orgId: string,
  proof: VerifiedExecutedRunSource): Promise<boolean> {
  const parsed = parseVerifiedExecutedRunSource(proof);
  if (!parsed) return false;
  try {
    const current = await verifyRunExecutedSource(runId, orgId, parsed);
    return current.executionAttemptId === parsed.executionAttemptId;
  } catch { return false; }
}

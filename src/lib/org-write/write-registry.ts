import "server-only";
/**
 * The typed org-write registry — cinatra#1938 (archive epic S2).
 *
 * One row per canonical org-scoped WRITER ENTRY POINT (module + export name —
 * per-function, not per-module, so a new write riding a registered module
 * cannot inherit the wrong classification unseen). Baselined against the
 * LANDED #1894 twin writer (main a77613d0): every dashboards writer's
 * storageReferences include the artifact-substrate tables its twin writes.
 *
 * Fields:
 *   - capability: which kernel capability the writer needs (S3 wires the
 *     guard; this registry is the contract it wires TO);
 *   - orgIdExtractor: where the org axis comes from (human-auditable);
 *   - storageReferences: every table the entry point touches (directly or
 *     via its twin) — the lockstep test pins the dashboards set;
 *   - cascadeOwnership: what happens to this writer's rows on org delete,
 *     mirroring the #1928 taxonomy: "db-cascade" (real FK), "app-furniture"
 *     (deleted by the delete transaction), "block" (counted as a delete
 *     blocker), "inert-history" (retained, harmless).
 */
import type { OrgWriteCapability } from "@cinatra-ai/org-write-kernel";

export type CascadeOwnership =
  | "db-cascade"
  | "app-furniture"
  | "block"
  | "inert-history";

/** R4 exceptions ledger (cinatra#1939 wave 3, Decision 4): a registry row may
 *  stay `importBanned:false` ONLY if it carries an issue-linked exemption. The
 *  wave-6 default-on coverage proof asserts every row is `importBanned:true` OR
 *  carries one of these — "zero unguarded write exports OUTSIDE the approved,
 *  issue-linked exception ledger". */
export interface ImportBanExemption {
  /** The tracking issue that will flip this row (never a bare "TODO"). */
  readonly issue: number;
  readonly reason: string;
}

export interface OrgWriteRegistryEntry {
  readonly module: string;
  readonly exportName: string;
  readonly capability: OrgWriteCapability;
  /** Capabilities a writer needs on SOME transitions IN ADDITION to
   *  `capability` — e.g. `transitionRunStatus` is a `run.execute` writer that
   *  additionally needs `run.complete` on its terminal edges (cinatra#1939
   *  wave 2, §3/§5.5). OPTIONAL so existing registry-shape validators and
   *  lockstep readers are unaffected; the capability-completeness audit is the
   *  consumer that reads it. Per-row values land in the writer-conversion
   *  commit. */
  readonly conditionalCapabilities?: readonly OrgWriteCapability[];
  readonly orgIdExtractor: string;
  readonly storageReferences: readonly string[];
  readonly cascadeOwnership: CascadeOwnership;
  /** Drizzle write sites inside THIS function's body (ratcheted by the
   *  lockstep test — a new site inside a registered writer fails until the
   *  row is deliberately updated). Only tracked where the source is scanned. */
  readonly writeSites?: number;
  /** R4 (cinatra#1939 wave 3, Decision 4): when true, the boundary gate
   *  (scripts/audit/org-write-boundary-gate.mjs) bans importing this writer
   *  entry point outside `allowedImporters`. Flipped per-writer as each converts
   *  through the guard (wave-1/2 pattern); a row may only remain false with an
   *  `importBanExemption`. */
  readonly importBanned: boolean;
  /** R4: when `importBanned`, the ONLY files (repo-relative) allowed to import
   *  this writer — the enumerated legitimate callers + any sanctioned re-export
   *  barrel at flip time (mechanically derived from the gate's `--r4-report`,
   *  reviewed once). Empty = total ban (an internal delegate with no import
   *  edges). A NEW importer becomes a deliberate, reviewed registry edit rather
   *  than silent drift. Omitted when `importBanned:false`. */
  readonly allowedImporters?: readonly string[];
  /** R4 exceptions ledger — present ONLY on `importBanned:false` rows that are a
   *  known, tracked hole (Decision 4). */
  readonly importBanExemption?: ImportBanExemption;
}

/** The R4 flip payload for a registry row: banned-with-allowlist, or
 *  unbanned-with-optional-exemption. Keeps the two invariants structural. */
type ImportBanSpec =
  | { readonly importBanned: true; readonly allowedImporters: readonly string[] }
  | { readonly importBanned: false; readonly importBanExemption?: ImportBanExemption };

const DASHBOARDS_MODULE = "packages/dashboards/src/mutation-service.ts";

/** Substrate tables every twin "upsert" writes (landed set, #1971): shared
 *  single-CTE objects+outbox builder + resource/representation/audit +
 *  the (no-op for dashboards) binding reconcile. */
const TWIN_UPSERT_TABLES = [
  "resource",
  "objects",
  "graphiti_projection_outbox",
  "representation",
  "artifact_audit",
  "semantic_assertion",
] as const;

/** Twin "delete" set (soft-delete tombstone CTE). */
const TWIN_DELETE_TABLES = [
  "objects",
  "graphiti_projection_outbox",
  "change_set",
  "object_change_event",
  "artifact_audit",
] as const;

// The `ban` argument is a LITERAL object at every call site — the boundary gate
// statically reads it as `dashboardsWriter`'s 5th argument (Decision 4). Keep it
// literal or the gate fails closed.
function dashboardsWriter(
  exportName: string,
  direct: readonly string[],
  twin: "upsert" | "delete",
  writeSites: number,
  ban: ImportBanSpec,
): OrgWriteRegistryEntry {
  return {
    module: DASHBOARDS_MODULE,
    exportName,
    capability: "content.write",
    orgIdExtractor: "actor.organizationId (DashboardActor, threaded to every row)",
    storageReferences: [
      ...direct,
      "auditEvents",
      ...(twin === "upsert" ? TWIN_UPSERT_TABLES : TWIN_DELETE_TABLES),
    ],
    cascadeOwnership: "block",
    writeSites,
    ...ban,
  };
}

export const ORG_WRITE_REGISTRY: readonly OrgWriteRegistryEntry[] = [
  // — dashboards mutation service (17 writers; all pair with the artifact twin).
  //   R4 (wave 3, Stage A): the 12 writers whose callers are all in-repo are
  //   import-banned to their enumerated callers; the 3 extension-materializer
  //   writers stay unbanned under the #1939 exception ledger because their
  //   callers live in the workflows-extension repo and thread authority when the
  //   extension wave converts (all 15 already demand a DashboardActor). —
  dashboardsWriter("createDashboard", ["dashboards"], "upsert", 1, {
    importBanned: true,
    allowedImporters: ["packages/dashboards/src/mcp/handlers.ts"],
  }),
  dashboardsWriter("updateDashboard", ["dashboards"], "upsert", 1, {
    importBanned: true,
    allowedImporters: [
      "packages/dashboards/src/actions.ts",
      "packages/dashboards/src/mcp/handlers.ts",
      "packages/dashboards/src/screens/organization-detail-actions.ts",
    ],
  }),
  dashboardsWriter("publishDashboard", ["dashboards", "dashboardRevisions"], "upsert", 2, {
    importBanned: true,
    allowedImporters: ["packages/dashboards/src/mcp/handlers.ts"],
  }),
  dashboardsWriter("archiveDashboard", ["dashboards"], "upsert", 1, {
    importBanned: true,
    allowedImporters: ["packages/dashboards/src/mcp/handlers.ts"],
  }),
  dashboardsWriter("upsertDashboardConfig", ["dashboards"], "upsert", 1, {
    importBanned: true,
    allowedImporters: ["packages/dashboards/src/actions.ts"],
  }),
  dashboardsWriter("ensureOverview", ["dashboards"], "upsert", 1, {
    importBanned: true,
    allowedImporters: [
      "packages/dashboards/src/actions.ts",
      "packages/dashboards/src/screens/organization-detail-actions.ts",
    ],
  }),
  dashboardsWriter("createEntityDashboard", ["dashboards"], "upsert", 1, {
    importBanned: true,
    allowedImporters: [
      "packages/dashboards/src/actions.ts",
      "packages/dashboards/src/screens/organization-detail-actions.ts",
      // cinatra#2474 PR5 — concept B's installed-catalog copy. A DELIBERATE,
      // REVIEWED design event, and the narrowest shape available:
      //
      //   - `entity-dashboard-writer.ts` is a re-export barrel carrying THIS
      //     writer and nothing else that writes (mirroring
      //     `extension-materialization.ts`). It exists because the copy's
      //     authorization needs the extensions canonical store, the access
      //     evaluator and the app's extension manifest, none of which the
      //     dashboards package may pull — so the decision lives app-side while
      //     the WRITE stays this platform writer, with its owner-axis assertion,
      //     its reserved-name rule, its kernel guard, its same-TX audit row and
      //     its twin pairing.
      //   - `installed-catalog-write.ts` is the single app-side caller. It is a
      //     confined core whose every seam is injected, and it re-runs the whole
      //     eligibility gate chain at write time before it reaches this writer.
      "packages/dashboards/src/entity-dashboard-writer.ts",
      "src/lib/dashboards/installed-catalog-write.ts",
    ],
  }),
  dashboardsWriter("renameDashboard", ["dashboards"], "upsert", 1, {
    importBanned: true,
    allowedImporters: [
      "packages/dashboards/src/actions.ts",
      "packages/dashboards/src/screens/organization-detail-actions.ts",
    ],
  }),
  dashboardsWriter("deleteEntityDashboard", ["dashboards"], "delete", 1, {
    importBanned: true,
    allowedImporters: [
      "packages/dashboards/src/actions.ts",
      "packages/dashboards/src/screens/organization-detail-actions.ts",
    ],
  }),
  dashboardsWriter("materializeExtensionTemplate", ["dashboards"], "upsert", 2, {
    importBanned: false,
    importBanExemption: {
      issue: 1939,
      reason: "callers live in the workflows-extension repo; converts with the extension wave",
    },
  }),
  dashboardsWriter("materializeExtensionInstanceForProject", ["dashboards"], "upsert", 1, {
    importBanned: false,
    importBanExemption: {
      issue: 1939,
      reason: "callers live in the workflows-extension repo; converts with the extension wave",
    },
  }),
  dashboardsWriter("archiveExtensionDashboards", ["dashboards"], "upsert", 1, {
    importBanned: true,
    allowedImporters: [
      "packages/dashboards/src/extension-materialization.ts",
      "src/lib/dashboards/extension-dashboard-lifecycle.ts",
    ],
  }),
  dashboardsWriter("restoreExtensionDashboards", ["dashboards"], "upsert", 1, {
    importBanned: true,
    allowedImporters: [
      "packages/dashboards/src/extension-materialization.ts",
      "src/lib/dashboards/extension-dashboard-lifecycle.ts",
    ],
  }),
  dashboardsWriter("adoptExtensionDashboards", ["dashboards"], "upsert", 1, {
    importBanned: true,
    allowedImporters: [
      "packages/dashboards/src/extension-materialization.ts",
      "src/lib/dashboards/reconcile-contribution-adoptions.ts",
    ],
  }),
  dashboardsWriter("upgradeExtensionDashboards", ["dashboards"], "upsert", 3, {
    importBanned: false,
    importBanExemption: {
      issue: 1939,
      reason: "callers live in the workflows-extension repo; converts with the extension wave",
    },
  }),

  // — the #2006 B1c twin backfill (landed 8215d7c2): pairs pre-twin dashboards
  //   with their artifact twins. Both writers land rows ONLY through the
  //   registered pairTwin forward path (zero direct drizzle write sites), have
  //   no acting principal (actor=null — no auditEvents row), and take the org
  //   axis from each locked dashboards row rather than a DashboardActor —
  //   hence explicit rows, not the dashboardsWriter helper. —
  {
    module: DASHBOARDS_MODULE,
    exportName: "pairOneUntwinnedDashboardTwin",
    capability: "content.write",
    orgIdExtractor:
      "dashboards row (locked FOR UPDATE; org axis copied into twinCtx, actor=null)",
    storageReferences: [...TWIN_UPSERT_TABLES],
    cascadeOwnership: "inert-history",
    writeSites: 0,
    // Reached ONLY internally via backfillDashboardArtifactTwins' sweep (module-
    // internal use is not an import edge) — no file imports it. Total ban.
    importBanned: true,
    allowedImporters: [],
  },
  {
    module: DASHBOARDS_MODULE,
    exportName: "backfillDashboardArtifactTwins",
    capability: "content.write",
    orgIdExtractor:
      "per scanned dashboards row (delegates each id to pairOneUntwinnedDashboardTwin)",
    storageReferences: [...TWIN_UPSERT_TABLES],
    cascadeOwnership: "inert-history",
    writeSites: 0,
    importBanned: true,
    allowedImporters: [
      "packages/dashboards/src/twin-backfill.ts",
      "src/lib/boot/phases/core-boot.ts",
    ],
  },

  // — the host-side twin itself (reached only through pairTwin; registered so
  //   the sweep can attribute its hand-written SQL builders) —
  {
    module: "src/lib/dashboards/dashboard-artifact-twin-writer.ts",
    exportName: "dashboardArtifactTwinWriter",
    capability: "content.write",
    orgIdExtractor: "ctx.orgId (copied verbatim from the dashboards row)",
    storageReferences: [...TWIN_UPSERT_TABLES, ...TWIN_DELETE_TABLES],
    cascadeOwnership: "inert-history",
    // Reached through the pairTwin forward path; core-boot registers the writer
    // (the ONLY sanctioned import). Any other importer is a violation.
    importBanned: true,
    allowedImporters: ["src/lib/boot/phases/core-boot.ts"],
  },

  // — agent-run lifecycle (canonical CAS entry point + delegated meta writer) —
  {
    module: "packages/agents/src/store.ts",
    exportName: "transitionRunStatus",
    // The writer's DEFINING capability is dispatch (run.execute); terminal edges
    // land a run's outputs and require run.complete (cinatra#1939 wave 2 §3 —
    // per-transition split). conditionalCapabilities exposes the full surface so
    // the capability-completeness audit sees run.complete, not just run.execute.
    capability: "run.execute",
    conditionalCapabilities: ["run.complete"],
    orgIdExtractor: "agent_runs.org_id (authority.orgId; row CAS is org-scoped, NOT NULL)",
    // The terminal-success derivationOutbox branch writes agent_run_output_derivations
    // under the SAME guarded transaction (§1e).
    storageReferences: ["agent_runs", "agent_run_output_derivations"],
    cascadeOwnership: "inert-history",
    // module = store.ts (the registered path: ./store and @cinatra-ai/agents both
    // re-export from run-transition.ts). Allowlist = the named callers PLUS the
    // files that OPAQUELY reach store.ts / the agents barrel via a
    // non-destructured `await import(...)` — those grant the whole module, so the
    // gate requires them on BOTH run-writer rows (intersection). The last five
    // entries are those opaque accessors; the rest name transitionRunStatus.
    importBanned: true,
    allowedImporters: [
      // cinatra#2928 — the coordinator releases a parked run through its
      // advance entry, and states the moment before the run moves.
      "packages/agents/src/lifecycle-coordinator.ts",
      "packages/agents/src/actions.ts",
      "packages/agents/src/execution.ts",
      "packages/agents/src/index.ts",
      "packages/agents/src/run-resume-under-claim.ts",
      "packages/agents/src/orchestrator-actions.ts",
      "packages/agents/src/orchestrator-execution.ts",
      "packages/agents/src/run-actions.ts",
      // cinatra#2790 (epic #2784 S9f) — the run-START dispatcher itself. The
      // dispatch was extracted OUT of `run-actions.ts` (still allowlisted above
      // for its other transitions) into this non-`"use server"` module so the
      // widget recommendation-hold API branch, which cannot import a
      // server-action module, reaches the SAME dispatch as the run page's
      // server action. The extraction carried the `pending_input |
      // pending_trigger -> queued` CAS and its `queued -> from` compensation
      // across unchanged: the same guarded caller under a new file name,
      // grounding both transitions on the acting member's live standing
      // (`verifySessionAuthority(userId, run.orgId)`) exactly as
      // `run-actions.ts` did. It resolves no identity of its own — both entries
      // hand it an already-verified principal — so it adds no client-reachable
      // surface.
      "packages/agents/src/run-dispatch-core.ts",
      "packages/agents/src/trigger-release-job.ts",
      // cinatra#2569 (epic #2564 S5) — the conversational schedule proposal's
      // install DRAIN. It arms a confirmed proposal's run (`pending_input →
      // armed`) BEFORE exposing its schedule, which is the whole point of the
      // slice: exposing first lets a release fire on a not-armed run, where the
      // `armed → queued` CAS logs and skips and a one-shot fire is lost. It
      // cannot route through `trigger-service.ts` for that arm, because that
      // module's own order is expose-then-arm. It threads a member-session
      // authority minted host-side (`verifySessionAuthority`) exactly as its
      // sibling trigger callers do, and its IMMEDIATE arm delegates whole to
      // `setRunTriggerForActor` rather than transitioning itself.
      "packages/agents/src/trigger-schedule-proposal-service.ts",
      "packages/agents/src/trigger-service.ts",
      // cinatra#3423 — the WayFlow review gate is DECIDED ONCE. The approve
      // road claims the gate with the ONE conditional statement this writer
      // already carries (pending_approval -> running, the resume edge), so two
      // people answering the same pending gate cannot both resume the paused
      // conversation; the loser is refused with the typed no-longer-pending
      // outcome. It threads the SAME member-session authority its sibling
      // setup- branch already hands `resumeRunFromSetupApproval`
      // (`sessionAuthorityFromResolvedRole(run.orgId, resumeRole)`), resolves no
      // identity of its own and adds no client-reachable surface.
      "packages/agents/src/review-task-actions.ts",
      // cinatra#4150 — the publish gate: -> pending_approval / -> failed, and Publish's fence
      // pending_approval -> running under its pause claim (cinatra#4245), under the caller's
      // authority; -> stopped on "Do not publish"
      // (the decider's member-session authority, derived from the role resolved for that person:
      // `sessionAuthorityFromResolvedRole(run.orgId, role)`, as review-task-actions does) and on the
      // expiry (the resume-delivery loop's system dispatch authority, handed in). It mints no system authority.
      "packages/agents/src/publish-decision-actions.ts",
      // cinatra#5983 — the dead-sender sweep: running -> failed for a dead send whose run names no task (every other
      // end goes through the ordinary handler in execution.ts), under the sweep's own send fence and the resume-delivery
      // loop's system dispatch authority, handed in. It mints no authority.
      "packages/agents/src/run-dead-sender-sweep.ts",
      "src/lib/host-content-editor-dispatch.ts",
      // opaque store.ts / agents-barrel accessors (also on updateAgentRunStatus):
      "src/app/plugins-registry.tsx",
      "src/lib/agent-run-enqueue.ts",
      "src/lib/agent-runtime-dep-projection-backfill.ts",
      "src/lib/extension-edge-bound-agent.ts",
      "src/lib/extension-edge-bound-serving.ts",
    ],
  },
  {
    module: "packages/agents/src/store.ts",
    exportName: "updateAgentRunStatus",
    // Delegate: runs inside transitionRunStatus's guard on the passed tx; the
    // capability is inherited per-transition (run.complete on terminal edges).
    capability: "run.execute",
    conditionalCapabilities: ["run.complete"],
    orgIdExtractor: "agent_runs.org_id (row-derived)",
    storageReferences: ["agent_runs"],
    cascadeOwnership: "inert-history",
    // Internal delegate — the only NAMED import edge is the agents barrel
    // re-export (index.ts); no functional caller names it. The remaining entries
    // are the opaque store.ts / agents-barrel accessors: an opaque import grants
    // this delegate too, so the gate requires those files on BOTH run-writer
    // rows (intersection) — they are identical to transitionRunStatus's tail.
    importBanned: true,
    allowedImporters: [
      "packages/agents/src/index.ts",
      "src/app/plugins-registry.tsx",
      "src/lib/agent-run-enqueue.ts",
      "src/lib/agent-runtime-dep-projection-backfill.ts",
      "src/lib/extension-edge-bound-agent.ts",
      "src/lib/extension-edge-bound-serving.ts",
    ],
  },
  {
    // cinatra#5961: the record that a run's latest leg of execution has ended (agent_runs.execution_leg_ended_at), an
    // UPDATE of ONE run row guarded by `guardedRunWrite` with run.execute, org-scoped and bound to the leg number. Its
    // callers: the leg handler in execution.ts (the first dispatch and, cinatra#6074, three resume roads, after the
    // handler returned on a final answer), and, cinatra#5995, the review-gate resume delivery, which records the end
    // only after its intent was marked done under its own lease (the answer taken exactly once). No other module may
    // write it, so the allowlist is those two files. Not re-exported through store.ts or the agents barrel.
    module: "packages/agents/src/run-transition.ts",
    exportName: "recordExecutionLegEnded",
    capability: "run.execute",
    orgIdExtractor: "agent_runs.org_id (input.orgId; the UPDATE is org-scoped, NOT NULL)",
    storageReferences: ["agent_runs"],
    cascadeOwnership: "inert-history",
    importBanned: true,
    allowedImporters: [
      "packages/agents/src/execution.ts",
      // cinatra#5995: the review-gate resume delivery records the end of its leg after its intent is marked done.
      "packages/agents/src/artifact-review-resume-delivery.ts",
    ],
  },
  {
    // The HITL setup-resume CAS (cinatra#1939 wave 2 §7.1): the setup-{runId}
    // approval's inputParams merge + pending_approval->queued flip, run inside
    // the org-write kernel guard. A dispatch edge (pending_approval->queued is
    // non-terminal), so run.execute only — no conditionalCapabilities. The CAS
    // is org-scoped to the authority's org.
    module: "packages/agents/src/resume-run-from-setup-approval.ts",
    exportName: "resumeRunFromSetupApproval",
    capability: "run.execute",
    orgIdExtractor: "agent_runs.org_id (authority.orgId; row CAS is org-scoped, NOT NULL)",
    storageReferences: ["agent_runs"],
    cascadeOwnership: "inert-history",
    importBanned: true,
    allowedImporters: ["packages/agents/src/review-task-actions.ts"],
  },
  // — the pause claim (cinatra#4245): one row PER exported writer of
  //   run-pause-claim.ts. Each writes only the claim columns of ONE run row
  //   (pause_claim_token / _phase / _expires_at, and pause_generation at the
  //   in-place fence), inside guardedRunWrite with run.execute; the org axis is
  //   the authority's org and every UPDATE is org-scoped. Each allowlist names
  //   the modules that import that writer: the four resume roads take the claim
  //   (the MCP resume in run-resume-under-claim.ts, the review page's Continue,
  //   the resume delivery worker, and Publish in publish-decision-actions.ts,
  //   cinatra#4150); the release and the settle are reached through
  //   run-resume-under-claim.ts, whose two shared steps the first three roads
  //   call, and from Publish, which gives back and settles its own claim. The
  //   delivery worker also gives its own claim back itself (cinatra#3745): its
  //   fence is the run's pending_approval -> running edge, and when that edge is
  //   refused before any send (a run parked on its produced output's review, a
  //   lost intent lease, a lost compare-and-set) the worker releases the
  //   `claimed` lease it still holds. No road fences in place since then, so
  //   fencePauseInPlace has no production caller and is banned outright (an
  //   empty allowlist, the total-ban form of the dead write exports below).
  {
    module: "packages/agents/src/run-pause-claim.ts",
    exportName: "claimPause",
    capability: "run.execute",
    orgIdExtractor: "agent_runs.org_id (authority.orgId; the UPDATE is org-scoped, NOT NULL)",
    storageReferences: ["agent_runs"],
    cascadeOwnership: "inert-history",
    importBanned: true,
    allowedImporters: [
      "packages/agents/src/run-resume-under-claim.ts",
      "packages/agents/src/review-task-actions.ts",
      "packages/agents/src/artifact-review-resume-delivery.ts",
      "packages/agents/src/publish-decision-actions.ts",
    ],
  },
  {
    module: "packages/agents/src/run-pause-claim.ts",
    exportName: "fencePauseInPlace",
    capability: "run.execute",
    orgIdExtractor: "agent_runs.org_id (authority.orgId; the UPDATE is org-scoped, NOT NULL)",
    storageReferences: ["agent_runs"],
    cascadeOwnership: "inert-history",
    importBanned: true,
    allowedImporters: [],
  },
  {
    module: "packages/agents/src/run-pause-claim.ts",
    exportName: "releasePauseClaim",
    capability: "run.execute",
    orgIdExtractor: "agent_runs.org_id (authority.orgId; the UPDATE is org-scoped, NOT NULL)",
    storageReferences: ["agent_runs"],
    cascadeOwnership: "inert-history",
    importBanned: true,
    allowedImporters: [
      "packages/agents/src/run-resume-under-claim.ts",
      "packages/agents/src/artifact-review-resume-delivery.ts",
      "packages/agents/src/publish-decision-actions.ts",
    ],
  },
  {
    module: "packages/agents/src/run-pause-claim.ts",
    exportName: "settlePauseSend",
    capability: "run.execute",
    orgIdExtractor: "agent_runs.org_id (authority.orgId; the UPDATE is org-scoped, NOT NULL)",
    storageReferences: ["agent_runs"],
    cascadeOwnership: "inert-history",
    importBanned: true,
    allowedImporters: [
      "packages/agents/src/run-resume-under-claim.ts",
      "packages/agents/src/publish-decision-actions.ts",
      "packages/agents/src/run-dead-sender-sweep.ts",
    ],
  },
  {
    // cinatra#5983: the keeper of a send's alive time. Each write is ONE
    // guarded UPDATE of pause_send_alive_at on ONE run row (run.execute,
    // org-scoped), only while the caller's token is still in phase
    // `sending`. The publish card's Allow, the ordinary approve (Continue) and
    // the resume tool start it.
    module: "packages/agents/src/run-pause-claim.ts",
    exportName: "keepSenderAlive",
    capability: "run.execute",
    orgIdExtractor: "agent_runs.org_id (authority.orgId; the UPDATE is org-scoped, NOT NULL)",
    storageReferences: ["agent_runs"],
    cascadeOwnership: "inert-history",
    importBanned: true,
    allowedImporters: [
      "packages/agents/src/publish-decision-actions.ts",
      "packages/agents/src/review-task-actions.ts",
      "packages/agents/src/run-resume-under-claim.ts",
    ],
  },
  {
    // cinatra#5983: the dead-sender sweep takes over ONE dead send: ONE
    // guarded UPDATE of the claim columns and pause_send_alive_at of ONE run
    // row (run.execute, org-scoped), only while the run is `running`, still
    // holds what the sweep read and its alive time is old. Only the sweep
    // imports it.
    module: "packages/agents/src/run-pause-claim.ts",
    exportName: "takeOverDeadSend",
    capability: "run.execute",
    orgIdExtractor: "agent_runs.org_id (authority.orgId; the UPDATE is org-scoped, NOT NULL)",
    storageReferences: ["agent_runs"],
    cascadeOwnership: "inert-history",
    importBanned: true,
    allowedImporters: ["packages/agents/src/run-dead-sender-sweep.ts"],
  },
  {
    // The change request's end mark: it writes the claim columns (and heals
    // a2a_task_id) of ONE run row, on the guarded transaction its only caller
    // opens with guardedRunWrite (run.execute) for that run's org, together with
    // the gate's compare-and-set and the repair row (spec-rev1 MF5).
    module: "packages/agents/src/run-pause-claim.ts",
    exportName: "markPauseChangesRequestedInTx",
    capability: "run.execute",
    orgIdExtractor: "agent_runs.org_id (the caller's guarded transaction for the run's org; the UPDATE is org-scoped, NOT NULL)",
    storageReferences: ["agent_runs"],
    cascadeOwnership: "inert-history",
    importBanned: true,
    allowedImporters: ["packages/agents/src/lifecycle-repair-store.ts"],
  },
  // — new-run creation (#1940 P3, Decision 2): the exemption above is FLIPPED
  //   — both are now guarded inserts (guardedRunWrite, capability run.execute)
  //   into agent_runs (store.ts). Allowlist = the named callers (the full
  //   caller matrix, Decision 2) PLUS the same "opaque store.ts / agents-barrel
  //   accessor" tail already carried on transitionRunStatus/updateAgentRunStatus
  //   above (an opaque `await import(...)` grants the whole module, so those
  //   files sit on every store.ts writer row — intersection, not coincidence).
  {
    module: "packages/agents/src/store.ts",
    exportName: "createAgentRun",
    capability: "run.execute",
    orgIdExtractor: "input.orgId (CreateAgentRunInput; NOT NULL column)",
    storageReferences: ["agent_runs"],
    cascadeOwnership: "inert-history",
    importBanned: true,
    allowedImporters: [
      // cinatra#2928 — THE ONE CALLER. Every producer creates through the
      // lifecycle coordinator's `launchAgentRun`, and
      // `scripts/audit/run-creation-fence.mjs` is what keeps it so. The rows
      // struck are the producers that used to name the creator directly and now
      // go through it — the MCP `agent_run` handler among them, which names the
      // launch frame's creator now and no longer this one.
      //
      // cinatra#2929 struck the last two: the widget's content-edit dispatch and
      // the agent-to-agent action were the surfaces that bypassed the worker, and
      // both now launch through the coordinator, so neither names a creator any
      // more. What is left is the coordinator itself and the pass-through barrel.
      "packages/agents/src/lifecycle-coordinator.ts",
      "packages/agents/src/index.ts",
      // opaque store.ts / agents-barrel accessors (also on
      // transitionRunStatus/updateAgentRunStatus):
      "src/app/plugins-registry.tsx",
      "src/lib/agent-run-enqueue.ts",
      "src/lib/agent-runtime-dep-projection-backfill.ts",
      "src/lib/extension-edge-bound-agent.ts",
      "src/lib/extension-edge-bound-serving.ts",
    ],
  },
  {
    module: "packages/agents/src/store.ts",
    exportName: "createAgentRunPendingInput",
    capability: "run.execute",
    orgIdExtractor: "input.orgId (NOT NULL column)",
    storageReferences: ["agent_runs"],
    cascadeOwnership: "inert-history",
    importBanned: true,
    allowedImporters: [
      // cinatra#2928 — THE ONE CALLER, for the same reason as `createAgentRun`
      // above. The pre-dispatch creator is reached through the coordinator's
      // launch entry, which carries the caller's `withinCreateTx` hook through
      // unchanged — so the schedule proposal's CONFIRM keeps writing the run,
      // the single-use consume edge and the schedule-install intent inside ONE
      // guarded transaction, which is the whole reason that caller exists.
      "packages/agents/src/lifecycle-coordinator.ts",
      "packages/agents/src/index.ts",
      // opaque store.ts / agents-barrel accessors (also on
      // transitionRunStatus/updateAgentRunStatus):
      "src/app/plugins-registry.tsx",
      "src/lib/agent-run-enqueue.ts",
      "src/lib/agent-runtime-dep-projection-backfill.ts",
      "src/lib/extension-edge-bound-agent.ts",
      "src/lib/extension-edge-bound-serving.ts",
    ],
  },

  // — artifact substrate (postgres-sync world entry point) —
  {
    module: "src/lib/artifacts/artifact-creation.ts",
    exportName: "createSemanticArtifact",
    capability: "content.write",
    orgIdExtractor: "input.orgId (threaded to every batch query)",
    storageReferences: [
      "resource",
      "artifact_blobs",
      "objects",
      "graphiti_projection_outbox",
    ],
    cascadeOwnership: "inert-history",
    // cinatra#1939 wave 3 Stage D grounding finding: Decision 4 ordered this
    // FIRST in the "blast-radius ascending" conversion sequence, but a live
    // caller sweep found ~30 files importing createSemanticArtifact (blog
    // materializers, lifecycle emit, extension agent-produces-reader,
    // authoring/materialization-ledger, url-import, matcher-enqueue, ...) —
    // by far the LARGEST blast radius of any Stage-D writer, not the
    // smallest. Threading a required authority through every caller in one
    // lane risks correctness regressions across unrelated subsystems.
    // Deferred to its own dedicated wave (recommended: convert per-caller-
    // family, same discipline as the wave-1 dashboards rollout) rather than
    // guessed through in this slice.
    importBanned: false,
    importBanExemption: {
      issue: 1939,
      reason:
        "wave-3 Stage D grounding found ~30 real callers across blog/lifecycle/artifacts/extensions/agents — too large a blast radius for this slice; needs its own per-caller-family conversion wave",
    },
  },

  // — organization furniture & lifecycle —
  {
    module: "src/lib/organization-delete.ts",
    exportName: "deleteOrganizationReferenceGuarded",
    capability: "org.delete",
    // Pre-activation transitional demand (Decision 1, cinatra#1939 wave 3):
    // until the org_archive_activation gate flips (S6), the rebuilt delete
    // writer (stage C) demands org.lifecycle so active-org delete keeps working;
    // once archiving activates it demands org.delete (active→deny, archived→
    // allow). The S6 closeout removes this fallback.
    conditionalCapabilities: ["org.lifecycle"],
    orgIdExtractor: "explicit orgId argument (owner re-verified in-tx)",
    storageReferences: [
      "organization",
      "member",
      "invitation",
      "session",
      "dashboards",
    ],
    cascadeOwnership: "app-furniture",
    importBanned: false,
  },
  // cinatra#1942 V5 (archive program S6): the REAL archive/unarchive
  // transaction — guardOrgLifecycleMutation's SECOND consumer (delete is the
  // first), replacing the #1937 S1 refusing stub. Both rows banned from day
  // one (the wave-3 default posture for a NEW writer): the danger-zone server
  // actions are the sole sanctioned production callers.
  {
    module: "src/lib/organization-archive.ts",
    exportName: "archiveOrganization",
    capability: "org.lifecycle",
    orgIdExtractor: "explicit orgId argument (owner re-verified in-tx)",
    // organization (archivedAt + archiveEpoch), org_archive_lease (the
    // in-fence snapshot; reads agent_runs via the kernel's live-attempt
    // predicate), session (activeOrganizationId + activeTeamId → NULL).
    // Deliberately NO run writes (owner-ruled total freeze —
    // parked runs drain via unarchive, never a special-case write path).
    storageReferences: [
      "organization",
      "org_archive_lease",
      "agent_runs",
      "session",
    ],
    cascadeOwnership: "app-furniture",
    importBanned: true,
    allowedImporters: [
      "packages/dashboards/src/screens/organization-manage-actions.ts",
    ],
  },
  {
    module: "src/lib/organization-archive.ts",
    exportName: "unarchiveOrganization",
    capability: "org.lifecycle",
    orgIdExtractor: "explicit orgId argument (owner re-verified in-tx)",
    // organization (archivedAt=NULL + epoch bump), org_archive_lease
    // (superseded-epoch invalidation). Sessions untouched by design.
    storageReferences: ["organization", "org_archive_lease"],
    cascadeOwnership: "app-furniture",
    importBanned: true,
    allowedImporters: [
      "packages/dashboards/src/screens/organization-manage-actions.ts",
    ],
  },

  // — better-auth org furniture (public schema; real FK cascades) —
  {
    module: "src/lib/auth.ts",
    exportName: "registrationBootstrapTransaction",
    capability: "membership.write",
    orgIdExtractor: "created organization id (registration gate lock held)",
    storageReferences: ["organization", "member", "session"],
    cascadeOwnership: "db-cascade",
    importBanned: false,
  },
  // cinatra#1939 wave 3 Stage D correction: the prior single row named
  // exportName "teamMemberActions" — no such export exists in
  // member-actions.ts. The real writers are the three functions below
  // (addTeamMemberAction / removeTeamMemberAction / updateTeamMemberRoleAction;
  // searchTeamMemberCandidates is read-only). storageReferences corrected to
  // `teamMember` ONLY — the file reads `member`/`user` but never writes them
  // (the prior row's "invitation" reference was also never touched here).
  //
  // NOT converted this stage (registered + exempted, Decision-7 pattern): all
  // three support an authority TIER the org-write kernel's session-authority
  // resolver cannot express — `assertTeamMemberAuthority` admits (a)
  // `platform` (isPlatformAdmin, no org-membership row required) and (b)
  // `team_admin` (team-role admin, whose ORG role may be plain 'member' — the
  // kernel's SESSION_PERMISSION_FOR["membership.write"] maps to
  // organization.manageMembers, which a 'member' role does not hold). Minting
  // via verifySessionAuthority would either throw for a legitimate
  // non-member platform admin or wrongly refuse a legitimate team_admin whose
  // org role is 'member' — a functional regression, not a guard. Needs a
  // design decision (e.g. a new tiered/elevated authority-minting variant)
  // before conversion; flagged here rather than forced.
  {
    module: "src/app/teams/[teamId]/settings/member-actions.ts",
    exportName: "addTeamMemberAction",
    capability: "membership.write",
    orgIdExtractor: "team.organizationId (advisory-locked per team)",
    storageReferences: ["teamMember"],
    cascadeOwnership: "db-cascade",
    importBanned: false,
    importBanExemption: {
      issue: 1939,
      reason:
        "platform-admin/team-admin authority tiers have no sanctioned kernel session-authority mapping — needs a design decision, not a mechanical thread",
    },
  },
  {
    module: "src/app/teams/[teamId]/settings/member-actions.ts",
    exportName: "removeTeamMemberAction",
    capability: "membership.write",
    orgIdExtractor: "team.organizationId (advisory-locked per team)",
    storageReferences: ["teamMember"],
    cascadeOwnership: "db-cascade",
    importBanned: false,
    importBanExemption: {
      issue: 1939,
      reason:
        "platform-admin/team-admin authority tiers have no sanctioned kernel session-authority mapping — needs a design decision, not a mechanical thread",
    },
  },
  {
    module: "src/app/teams/[teamId]/settings/member-actions.ts",
    exportName: "updateTeamMemberRoleAction",
    capability: "membership.write",
    orgIdExtractor: "team.organizationId (advisory-locked per team)",
    storageReferences: ["teamMember"],
    cascadeOwnership: "db-cascade",
    importBanned: false,
    importBanExemption: {
      issue: 1939,
      reason:
        "platform-admin/team-admin authority tiers have no sanctioned kernel session-authority mapping — needs a design decision, not a mechanical thread",
    },
  },
  {
    module: "src/app/teams/new/actions.ts",
    exportName: "createTeamAction",
    capability: "membership.write",
    orgIdExtractor: "session-resolved organization id",
    storageReferences: ["team", "teamMember"],
    // cinatra#1939 wave 3 correction (Decision 5): was "db-cascade", but
    // `team.organizationId` has NO org FK (team is not in DECLARED_ORG_FK_CASCADES)
    // and the org-delete transaction BLOCKS on teams — its rows do not vanish by
    // cascade. Pinned by the cascadeOwnership↔ORG_DELETE_TIME_RULING consistency
    // test (a writer touching a "block" table can never be db-cascade).
    cascadeOwnership: "block",
    // NOT converted in Stage D — the SAME authority-tier gap as the
    // member-actions rows above, verified concretely: the action's own gate
    // (readTeamCreatableOrganizationsForUser) admits org OWNER + ADMIN roles
    // (and platform admins with any membership), but the kernel's session
    // mapping for membership.write is organization.manageMembers — an
    // org_owner-ONLY permission in authz/policies.ts. Converting would turn a
    // working org-admin team creation into a refusal (a functional
    // regression, not a guard). Same design decision as above.
    importBanned: false,
    importBanExemption: {
      issue: 1939,
      reason:
        "kernel membership.write maps to org_owner-only organization.manageMembers; the action legitimately admits org admins — needs the tiered authority design decision, not a mechanical thread",
    },
  },
  // cinatra#1939 wave 3 Stage D correction: the prior row (exportName
  // "ensureBuiltinAssistantRegistration", capability "membership.write",
  // storageReferences ["member"]) named an export that does not exist, and
  // described a write that does not happen. assistant-agent-registration.ts's
  // real single mint primitive is `registerAssistantAgent` — it writes
  // Better-Auth `public."user"`/`public."oauthClient"` (a GLOBAL platform
  // principal, e.g. the built-in @cinatra/WordPress/Drupal assistants) and a
  // GLOBAL (org_id-less) `agent_templates` row via
  // upsertBuiltInAssistantAgentTemplate — never a `member` row, never scoped
  // to any one organization's lifecycle. It has no org axis for the org-write
  // kernel to guard against, so it is REMOVED from this registry rather than
  // force-fit (a fabricated orgId would be theater, not a real fence). Not an
  // org-write coverage hole: nothing here is an organization-scoped write.

  // — objects canonical history writer (raw-SQL world) —
  // cinatra#1939 wave 3 Stage D correction: the prior single row named
  // exportName "canonicalObjectWriter" — no such export exists in
  // canonical-writer.ts. Per the registry's own "per-function, not
  // per-module" discipline, the real writer surface is the four functions
  // below (historyAwareTombstone delegates entirely to historyAwareSoftDelete
  // with zero DML of its own — a total-ban delegate row, the
  // updateAgentRunStatus precedent). Converted onto the kernel's fixed-batch
  // adapter (buildGuardedOrgWriteBatch + runGuardedOrgWriteBatchSync) — this
  // module runs the postgres-sync raw-SQL world, not a drizzle transaction,
  // so guardOrgMutation's db.transaction() contract does not apply; the S2
  // batch adapter (dark since its own landing) is the sanctioned fit.
  // Allowlist note: src/lib/objects/artifact-row-promotion.ts reaches this
  // module via a NAMESPACE import (`import * as writer`) — an OPAQUE access
  // that grants every binding, so the gate requires it on EVERY row of this
  // module (the transitionRunStatus/updateAgentRunStatus intersection
  // precedent), even though it only calls historyAwareUpsert.
  {
    module: "src/lib/object-history/canonical-writer.ts",
    exportName: "historyAwareUpsert",
    capability: "content.write",
    orgIdExtractor: "actor.orgId (HistoryActor, required — requireGuardOrgId)",
    storageReferences: ["objects", "change_set", "object_change_event", "graphiti_projection_outbox"],
    cascadeOwnership: "inert-history",
    importBanned: true,
    allowedImporters: [
      "src/lib/object-history/restore-engine.ts",
      "src/lib/object-history/merge-proposals.ts",
      "src/lib/objects/artifact-row-promotion.ts",
      // cinatra#1381 (epic #1373) — memory row promotion, the artifact flow's
      // sibling. It reaches this module by the SAME namespace import, so it is
      // listed on every row for the same reason, and it calls only
      // historyAwareUpsert. It is the ONE caller that uses the co-commit seam:
      // the promotion request's CAS transition rides inside this writer's
      // guarded batch, so the request transition and the row widen are one
      // commit and there is no claimed-but-unapplied state to compensate.
      "src/lib/objects/memory-row-promotion.ts",
      "src/lib/object-history/index.ts",
      // cinatra#2683 (epic #2564 S8f) — the in-process lifecycle SEED path's
      // change-set fixture. A DESIGN EVENT, so state it rather than let it pass
      // as housekeeping. WHY IT NEEDS THIS WRITER: the undo chip's §VI gate reads
      // a CLOSED, restorable `change_set` AND ITS MEMBER EVENTS, and an
      // event-less set satisfies that gate (`bool_and` over zero rows is not
      // `false`) — so the evidence capture for that chip is only honest if a real
      // object write sits under the set. Nothing above this writer produces one
      // under a CALLER-HELD change-set handle, which is the shape the fixture
      // stands in for (a run rolling its mutations up under one set).
      // WHAT BOUNDS IT: the file is reachable only from
      // /api/development/lifecycle-seed, behind four independent fences (explicit
      // development runtime under a non-production build, the scripted provider's
      // own gate, a high-entropy per-launch capability whose ABSENCE is the
      // default, and a JSON/same-site/local-chain/loopback request). The call
      // itself is create-only, `reversible-internal`, with a PINNED type and a
      // PINNED payload — no caller-supplied row content reaches it — and the
      // authority is minted by `verifySessionAuthority`, i.e. a live membership
      // read that throws for a non-member, after the named run has been proved to
      // belong to the same org and to be readable by the same subject.
      "src/lib/test-support/lifecycle-seed-drivers.ts",
      // cinatra#3028 (epic #3023, lifecycle-c W4) — the TYPED PROMOTION ROAD's
      // retype. A DESIGN EVENT, so state it.
      //
      // WHY IT NEEDS THIS WRITER: the road promotes a matched base-typed upload
      // into the matching extension's own type. That is a type change on an
      // existing row — an application-visible mutation — so it belongs in the
      // row's own history with a change event and a Graphiti outbox row, and the
      // canonical writer is the only road that commits those alongside it. The
      // alternative the gate exists to prevent is exactly what the first draft
      // did: a raw compare-and-set UPDATE with no history at all.
      //
      // WHAT BOUNDS IT: the call is UPDATE-ONLY (`expectedBaseVersion` is always
      // the version the road just read, never null), `reversible-internal`, and
      // it writes back the row's own data unchanged — only `type` moves, and the
      // target type is the extension's own, resolved from the registry, never
      // caller-supplied. It is reached from ONE surface, the artifact library's
      // §VI.1 Confirm, which mints the authority through
      // `verifySessionAuthority` (a live membership read that throws for a
      // non-member) after its own `object.update` gate on the acting user, and
      // only when the matcher has already asserted the extension at its own
      // declared threshold. A named import, not a namespace one.
      "src/lib/artifacts/typed-promotion-store.ts",
    ],
  },
  {
    module: "src/lib/object-history/canonical-writer.ts",
    exportName: "historyAwareSoftDelete",
    capability: "content.write",
    orgIdExtractor: "actor.orgId (HistoryActor, required — requireGuardOrgId)",
    storageReferences: ["objects", "change_set", "object_change_event", "graphiti_projection_outbox"],
    cascadeOwnership: "inert-history",
    importBanned: true,
    allowedImporters: [
      "src/lib/object-history/restore-engine.ts",
      "src/lib/object-history/index.ts",
      // opaque namespace-import accessor (see module allowlist note above):
      "src/lib/objects/artifact-row-promotion.ts",
      // cinatra#1381 (epic #1373) — memory row promotion, the artifact flow's
      // sibling. It reaches this module by the SAME namespace import, so it is
      // listed on every row for the same reason, and it calls only
      // historyAwareUpsert. It is the ONE caller that uses the co-commit seam:
      // the promotion request's CAS transition rides inside this writer's
      // guarded batch, so the request transition and the row widen are one
      // commit and there is no claimed-but-unapplied state to compensate.
      "src/lib/objects/memory-row-promotion.ts",
    ],
  },
  {
    module: "src/lib/object-history/canonical-writer.ts",
    exportName: "historyAwareUndelete",
    capability: "content.write",
    orgIdExtractor: "actor.orgId (HistoryActor, required — requireGuardOrgId)",
    storageReferences: ["objects", "change_set", "object_change_event", "graphiti_projection_outbox"],
    cascadeOwnership: "inert-history",
    importBanned: true,
    allowedImporters: [
      "src/lib/object-history/restore-engine.ts",
      "src/lib/object-history/index.ts",
      // opaque namespace-import accessor (see module allowlist note above):
      "src/lib/objects/artifact-row-promotion.ts",
      // cinatra#1381 (epic #1373) — memory row promotion, the artifact flow's
      // sibling. It reaches this module by the SAME namespace import, so it is
      // listed on every row for the same reason, and it calls only
      // historyAwareUpsert. It is the ONE caller that uses the co-commit seam:
      // the promotion request's CAS transition rides inside this writer's
      // guarded batch, so the request transition and the row widen are one
      // commit and there is no claimed-but-unapplied state to compensate.
      "src/lib/objects/memory-row-promotion.ts",
    ],
  },
  {
    // Total-delegate: forwards verbatim to historyAwareSoftDelete, zero
    // direct DML sites of its own (the transitionRunStatus/
    // updateAgentRunStatus internal-delegate precedent). No production
    // importer NAMES it in the wave-3 Stage D caller sweep.
    module: "src/lib/object-history/canonical-writer.ts",
    exportName: "historyAwareTombstone",
    capability: "content.write",
    orgIdExtractor: "actor.orgId (HistoryActor, required — requireGuardOrgId)",
    storageReferences: ["objects", "change_set", "object_change_event", "graphiti_projection_outbox"],
    cascadeOwnership: "inert-history",
    writeSites: 0,
    importBanned: true,
    allowedImporters: [
      "src/lib/object-history/index.ts",
      // opaque namespace-import accessor (see module allowlist note above):
      "src/lib/objects/artifact-row-promotion.ts",
      // cinatra#1381 (epic #1373) — memory row promotion, the artifact flow's
      // sibling. It reaches this module by the SAME namespace import, so it is
      // listed on every row for the same reason, and it calls only
      // historyAwareUpsert. It is the ONE caller that uses the co-commit seam:
      // the promotion request's CAS transition rides inside this writer's
      // guarded batch, so the request transition and the row widen are one
      // commit and there is no claimed-but-unapplied state to compensate.
      "src/lib/objects/memory-row-promotion.ts",
    ],
  },
  // — restore engine's OWN batched multi-event write (cinatra#1939 wave 3
  //   Stage D): restoreChangeSet composes its own fixed statement list
  //   (per-event inverse statements) rather than delegating to
  //   historyAwareUpsert et al, so it is its own registered writer. —
  {
    module: "src/lib/object-history/restore-engine.ts",
    exportName: "restoreChangeSet",
    capability: "content.write",
    orgIdExtractor: "input.actor.orgId (required)",
    storageReferences: ["objects", "change_set", "object_change_event", "graphiti_projection_outbox"],
    cascadeOwnership: "inert-history",
    importBanned: true,
    allowedImporters: [
      "src/components/data-safety/restore-change-set-action.ts",
      "src/lib/object-history/index.ts",
      "packages/objects/src/mcp/object-history-handlers.ts",
    ],
  },
  {
    module: "src/lib/object-history/restore-engine.ts",
    exportName: "restoreObjectToVersion",
    capability: "content.write",
    orgIdExtractor: "input.actor.orgId (required)",
    storageReferences: ["objects", "change_set", "object_change_event", "graphiti_projection_outbox"],
    cascadeOwnership: "inert-history",
    importBanned: true,
    allowedImporters: [
      "src/components/data-safety/restore-object-version-action.ts",
      "src/lib/object-history/index.ts",
      "packages/objects/src/mcp/object-history-handlers.ts",
    ],
  },
  // — resource/agent-run project-move cascade (cinatra#1939 wave 3 Stage D,
  //   Decision 9): confirmed a real unregistered content writer during
  //   grounding (2 raw DML sites, resource-project-move.ts) — registered +
  //   converted this stage; the table-sweep baseline shrinks. —
  {
    module: "src/lib/resource-project-move.ts",
    exportName: "runResourceProjectMove",
    capability: "content.write",
    orgIdExtractor: "explicit orgId argument (the moved resource's own org)",
    storageReferences: ["objects", "agent_runs"],
    cascadeOwnership: "inert-history",
    importBanned: true,
    allowedImporters: [
      "packages/agents/src/mcp/handlers.ts",
      "packages/objects/src/mcp/handlers.ts",
    ],
  },
  {
    module: "src/lib/resource-project-move.ts",
    exportName: "runAgentRunMoveWithOutputs",
    capability: "content.write",
    orgIdExtractor: "explicit orgId argument (the run's own org)",
    storageReferences: ["agent_runs", "objects"],
    cascadeOwnership: "inert-history",
    importBanned: true,
    allowedImporters: ["packages/agents/src/mcp/handlers.ts"],
  },

  // — semantic-type assertion store (cinatra#1939 wave 3 edge-family sweep):
  //   found as a REAL unregistered raw-SQL writer while tracing the artifact
  //   upload family — it runs its own advisory-locked transaction against
  //   org-axis tables, entirely outside the artifact-creation entry point's
  //   already-ledgered path. Registered here; NOT converted in this slice:
  //   its caller surface (upload typing, authoring, templates, the matcher
  //   job, three blog materializers) is the same many-caller blast radius
  //   that deferred createSemanticArtifact above, and the two share callers —
  //   they convert together in that per-caller-family wave. —
  {
    module: "src/lib/artifacts/semantic-assertion-store.ts",
    exportName: "assertSemanticType",
    capability: "content.write",
    orgIdExtractor: "input.orgId (advisory-locked per artifact)",
    storageReferences: ["objects", "semantic_assertion", "graphiti_projection_outbox"],
    cascadeOwnership: "inert-history",
    importBanned: false,
    importBanExemption: {
      issue: 1939,
      reason:
        "seven caller files across upload typing / authoring / templates / matcher job / blog materializers — the same many-caller blast radius that deferred createSemanticArtifact; converts with that per-caller-family wave",
    },
  },
  {
    // ZERO production callers (verified in the edge-family sweep) — a dead
    // unguarded write export. Import-banned OUTRIGHT so it cannot gain a
    // caller while it awaits deletion or conversion (an empty allowlist is
    // the pairOneUntwinnedDashboardTwin total-ban precedent).
    module: "src/lib/artifacts/semantic-assertion-store.ts",
    exportName: "confirmAssertion",
    capability: "content.write",
    orgIdExtractor: "input.orgId (advisory-locked per artifact)",
    storageReferences: ["objects", "semantic_assertion", "graphiti_projection_outbox"],
    cascadeOwnership: "inert-history",
    importBanned: true,
    allowedImporters: [],
  },
  {
    // ZERO production callers — same dead-surface total ban as confirmAssertion.
    module: "src/lib/artifacts/semantic-assertion-store.ts",
    exportName: "archiveAssertion",
    capability: "content.write",
    orgIdExtractor: "input.orgId (advisory-locked per artifact)",
    storageReferences: ["objects", "semantic_assertion", "graphiti_projection_outbox"],
    cascadeOwnership: "inert-history",
    importBanned: true,
    allowedImporters: [],
  },

  // — site-widget connect provisioning (cinatra#1939 wave 3 edge-family
  //   sweep): the external-site widget's connect/authorize surface. Every row
  //   below is a raw-SQL writer against tables carrying a real org axis
  //   (org_id on connect_authorization_codes / connect_sites), previously
  //   invisible to this registry AND to the table sweep (the DML interpolates
  //   its table names, so the quote-anchored sweep regex cannot see it — the
  //   registry lockstep tests are the pin for this module). NOT converted in
  //   this slice: the approval action has a real session to mint from, but
  //   the server-to-server token-exchange legs have NO session — the org axis
  //   rides the stored grant row (the registration-bootstrap class). Needs an
  //   authority-minting decision for the no-session legs, not a mechanical
  //   thread. —
  {
    module: "src/lib/connect-sites-store.ts",
    exportName: "insertAuthorizationCode",
    capability: "org.settings",
    orgIdExtractor: "input.orgId (nullable pre-approval; stamped on the grant row)",
    storageReferences: ["connect_authorization_codes"],
    cascadeOwnership: "inert-history",
    importBanned: false,
    importBanExemption: {
      issue: 1939,
      reason:
        "site-widget connect surface: no-session token-exchange legs carry the org axis on the stored grant row — needs an authority-minting decision, not a mechanical thread",
    },
  },
  {
    module: "src/lib/connect-sites-store.ts",
    exportName: "consumeAuthorizationCode",
    capability: "org.settings",
    orgIdExtractor: "stored grant row's org_id (single-use consume returns it)",
    storageReferences: ["connect_authorization_codes"],
    cascadeOwnership: "inert-history",
    importBanned: false,
    importBanExemption: {
      issue: 1939,
      reason:
        "site-widget connect surface: no-session token-exchange legs carry the org axis on the stored grant row — needs an authority-minting decision, not a mechanical thread",
    },
  },
  {
    // Cross-org maintenance DELETE of EXPIRED grant rows only (the narrow
    // cleanup class — removing an archived org's expired codes must never
    // wedge).
    module: "src/lib/connect-sites-store.ts",
    exportName: "sweepExpiredAuthorizationCodes",
    capability: "org.settings",
    orgIdExtractor: "none (global expiry sweep; deletes only expired rows)",
    storageReferences: ["connect_authorization_codes"],
    cascadeOwnership: "inert-history",
    importBanned: false,
    importBanExemption: {
      issue: 1939,
      reason:
        "global expired-grant cleanup sweep (no per-org principal exists) — the conversion decision must rule the cleanup class before this can demand an authority",
    },
  },
  {
    module: "src/lib/connect-sites-store.ts",
    exportName: "upsertConnectSiteCredential",
    capability: "org.settings",
    orgIdExtractor: "input.orgId (nullable pre-approval; stamped on the site row)",
    storageReferences: ["connect_sites"],
    cascadeOwnership: "inert-history",
    importBanned: false,
    importBanExemption: {
      issue: 1939,
      reason:
        "site-widget connect surface: credential mint/rotation rides both a session-authorized approval AND no-session provisioning legs — needs the same authority-minting decision as the grant rows",
    },
  },
  {
    module: "src/lib/connect-sites-store.ts",
    exportName: "revokeConnectSiteRow",
    capability: "org.settings",
    orgIdExtractor: "explicit input.orgId (revocation scoped per site + org)",
    storageReferences: ["connect_sites"],
    cascadeOwnership: "inert-history",
    importBanned: false,
    importBanExemption: {
      issue: 1939,
      reason:
        "site-widget connect surface — converts with the connect provisioning family once the authority-minting decision lands",
    },
  },
  {
    module: "src/lib/connect-sites-store.ts",
    exportName: "touchConnectSiteLastUsed",
    capability: "org.settings",
    orgIdExtractor: "site row's org_id (bookkeeping UPDATE keyed by site_id)",
    storageReferences: ["connect_sites"],
    cascadeOwnership: "inert-history",
    importBanned: false,
    importBanExemption: {
      issue: 1939,
      reason:
        "last-used bookkeeping on the site credential row (no-session request path) — converts with the connect provisioning family",
    },
  },

  // — site-widget user login/grant store (same sweep, same surface class):
  //   raw-SQL writers whose tables carry a NOT NULL org axis
  //   (widget_auth_transactions / widget_auth_codes / widget_user_tokens).
  //   Table names sit behind module constants, so the table sweep cannot see
  //   this DML either — the registry lockstep tests pin this module. The
  //   browser-facing legs have no app session (the org axis rides the
  //   verified site credential and the stored single-use grant rows). —
  {
    module: "src/lib/widget-user-auth.ts",
    exportName: "createAuthTransaction",
    capability: "org.settings",
    orgIdExtractor: "input.site (verified site credential context carries the org)",
    storageReferences: ["widget_auth_transactions"],
    cascadeOwnership: "inert-history",
    importBanned: false,
    importBanExemption: {
      issue: 1939,
      reason:
        "site-widget login flow: the org axis rides the verified site credential; the route has no app session to mint from — needs the connect-surface authority-minting decision",
    },
  },
  {
    // Cleanup-on-read: the transaction lookup first DELETEs expired
    // transaction rows (module-shared expiry sweep) before its SELECT — a
    // writer, not a pure read, and the writer-set lockstep test counts it.
    module: "src/lib/widget-user-auth.ts",
    exportName: "loadActiveTransaction",
    capability: "org.settings",
    orgIdExtractor: "stored transaction row's org (expiry sweep is global)",
    storageReferences: ["widget_auth_transactions"],
    cascadeOwnership: "inert-history",
    importBanned: false,
    importBanExemption: {
      issue: 1939,
      reason:
        "expired-grant cleanup sweep riding the lookup path (no per-org principal) — needs the cleanup-class ruling with the rest of the connect surface",
    },
  },
  {
    // cinatra#2631 — records, on the transaction, what is KNOWN about what was
    // displayed for it: the scope set the hosted SIGN-IN SCREEN showed, or the
    // no-screen sentinel a node writes once it has PROVED none rendered. Either
    // way the grant taken after the sign-in can be checked against it. The same
    // statement stores the HASH of the single-use nonce that names WHOSE arrival
    // the record is (rework round 7, finding 1) — one write, two columns, so a
    // record can never exist without the arrival it belongs to. Write-once (it
    // may only replace the unclassified value a transaction is created with,
    // while no nonce is attached) and NON-CONSUMING: it never touches
    // consumed_at, which is why it is safe on the page render.
    module: "src/lib/widget-user-auth.ts",
    exportName: "recordDisplayedScopesForTransaction",
    capability: "org.settings",
    orgIdExtractor: "stored transaction row's org (the row is addressed by its own id)",
    storageReferences: ["widget_auth_transactions"],
    cascadeOwnership: "inert-history",
    importBanned: false,
    importBanExemption: {
      issue: 1939,
      reason:
        "site-widget login flow: the org axis rides the stored transaction row and the hosted page has no app-session principal to mint from — needs the connect-surface authority-minting decision",
    },
  },
  {
    module: "src/lib/widget-user-auth.ts",
    exportName: "issueUserAuthCode",
    capability: "org.settings",
    orgIdExtractor: "consumed transaction row's org (single-use consume)",
    storageReferences: ["widget_auth_transactions", "widget_auth_codes"],
    cascadeOwnership: "inert-history",
    importBanned: false,
    importBanExemption: {
      issue: 1939,
      reason:
        "site-widget login flow: org axis rides the stored transaction row — needs the connect-surface authority-minting decision",
    },
  },
  {
    module: "src/lib/widget-user-auth.ts",
    exportName: "redeemUserAuthCode",
    capability: "org.settings",
    orgIdExtractor: "consumed code row's org (single-use DELETE...RETURNING)",
    storageReferences: ["widget_auth_codes", "widget_user_tokens"],
    cascadeOwnership: "inert-history",
    importBanned: false,
    importBanExemption: {
      issue: 1939,
      reason:
        "site-widget login flow: mints the browser-held bearer from the stored grant row, no app session — needs the connect-surface authority-minting decision",
    },
  },
  {
    module: "src/lib/widget-user-auth.ts",
    exportName: "consumeUserWidgetToken",
    capability: "org.settings",
    orgIdExtractor: "stored token row's org (validation consume + expiry sweep)",
    storageReferences: ["widget_user_tokens"],
    cascadeOwnership: "inert-history",
    importBanned: false,
    importBanExemption: {
      issue: 1939,
      reason:
        "site-widget login flow: bearer validation deletes spent/expired token rows on the no-session request path — needs the connect-surface authority-minting decision",
    },
  },
  {
    module: "src/lib/widget-user-auth.ts",
    exportName: "renewUserWidgetToken",
    capability: "org.settings",
    orgIdExtractor: "claimed token row's org, copied unchanged to its successor and to the grace write-back (single-claim DELETE...RETURNING feeding both INSERTs)",
    storageReferences: ["widget_user_tokens"],
    cascadeOwnership: "inert-history",
    // cinatra#4217: a credential-rotating writer, banned from day one to the one
    // route that renews the frame's token.
    importBanned: true,
    allowedImporters: ["src/app/api/widget-auth/frame/renew/route.ts"],
  },

  // — assistant chat thread store (cinatra#1939 wave 3 edge-family sweep, the
  //   org-scoped chat family): raw-SQL writers for assistant_threads /
  //   assistant_turns / assistant_thread_pause_state. The org axis
  //   (assistant_threads.org_id) is NULLABLE BY DESIGN — ambient/personal
  //   threads carry no organization; project/org/team threads do. The two
  //   production transports already refuse without a verified user+org, but
  //   nothing rules the org's lifecycle state. NOT converted in this slice:
  //   guarding needs a guard-when-org-scoped ruling (what does an ambient
  //   thread demand?) plus an authority mint for the assistant transports —
  //   a design decision, not a mechanical thread. —
  {
    module: "src/lib/assistant-thread-store.ts",
    exportName: "createAssistantThread",
    capability: "content.write",
    orgIdExtractor: "input.orgId (nullable — ambient threads have no org)",
    storageReferences: ["assistant_threads"],
    cascadeOwnership: "inert-history",
    importBanned: false,
    importBanExemption: {
      issue: 1939,
      reason:
        "org axis is nullable by design (ambient threads) — needs a guard-when-org-scoped ruling plus an assistant-transport authority mint",
    },
  },
  {
    module: "src/lib/assistant-thread-store.ts",
    exportName: "ensureThreadSlug",
    capability: "content.write",
    orgIdExtractor: "thread row's org_id (slug mint keyed by thread id)",
    storageReferences: ["assistant_threads"],
    cascadeOwnership: "inert-history",
    importBanned: false,
    importBanExemption: {
      issue: 1939,
      reason:
        "org axis is nullable by design (ambient threads) — converts with the chat-thread family ruling",
    },
  },
  {
    // cinatra#2642: the implicit-default BINDING REPAIR — makes an unbound
    // thread's already-implicit binding explicit on the owner's own access
    // (best-effort; the /chat route resolves the row read-only either way).
    // Same family/axis as its siblings above: same table, same nullable org
    // axis, same 1939 exemption. It writes exactly ONE column pair on a row
    // whose ownership + org are re-asserted in the statement's WHERE clause.
    module: "src/lib/assistant-thread-store.ts",
    exportName: "repairImplicitDefaultThreadBinding",
    capability: "content.write",
    orgIdExtractor: "thread row's org_id (binding repair, re-asserted in the UPDATE predicate)",
    storageReferences: ["assistant_threads"],
    cascadeOwnership: "inert-history",
    importBanned: false,
    importBanExemption: {
      issue: 1939,
      reason:
        "org axis is nullable by design (ambient threads) — converts with the chat-thread family ruling",
    },
  },
  {
    // cinatra#2650: the CREATION-SEAM container bind — records the thread's
    // home (assistant_package + instance_id) at its FIRST persist, so the #2642
    // repair above becomes a backstop for pre-existing rows rather than the only
    // writer of this column pair. Same family/axis as its siblings: same table,
    // same nullable org axis, same 1939 exemption. SET-ONCE and owner-scoped
    // with NO admin bypass; the full ownership + org + unbound predicate is
    // re-asserted in the statement's own WHERE clause, so the write can never
    // outrun it.
    module: "src/lib/assistant-thread-store.ts",
    exportName: "bindThreadContainerIfUnbound",
    capability: "content.write",
    orgIdExtractor: "thread row's org_id (container bind, re-asserted in the UPDATE predicate)",
    storageReferences: ["assistant_threads"],
    cascadeOwnership: "inert-history",
    importBanned: false,
    importBanExemption: {
      issue: 1939,
      reason:
        "org axis is nullable by design (ambient threads) — converts with the chat-thread family ruling",
    },
  },
  {
    // cinatra#2815 S3 (epic #2812): the SET-ONCE assignment-scope freeze. A
    // conversation's applicable scopes are decided at creation and never
    // updated; this writer exists because a second creator (the legacy chat
    // mirror) makes the row without them, so a first turn records what was
    // missed. The statement admits a NULL column only, so it can never
    // re-point a live conversation. Same family/axis as its siblings: same
    // table, same nullable org axis, same 1939 exemption.
    module: "src/lib/assistant-thread-store.ts",
    exportName: "freezeAssistantThreadAssignmentScopeIfAbsent",
    capability: "content.write",
    orgIdExtractor: "caller-supplied org, frozen into the payload (set-once, NULL-only predicate)",
    storageReferences: ["assistant_threads"],
    cascadeOwnership: "inert-history",
    importBanned: false,
    importBanExemption: {
      issue: 1939,
      reason:
        "org axis is nullable by design (ambient threads) — converts with the chat-thread family ruling",
    },
  },
  {
    module: "src/lib/assistant-thread-store.ts",
    exportName: "touchAssistantThread",
    capability: "content.write",
    orgIdExtractor: "thread row's org_id (updated_at bookkeeping)",
    storageReferences: ["assistant_threads"],
    cascadeOwnership: "inert-history",
    importBanned: false,
    importBanExemption: {
      issue: 1939,
      reason:
        "org axis is nullable by design (ambient threads) — converts with the chat-thread family ruling",
    },
  },
  {
    // ZERO production callers (verified in the edge-family sweep; only tests
    // reference it) — dead surface, import-banned outright. src/lib/database.ts
    // reaches this MODULE opaquely (a lazy require of the sync-leaf store), so
    // the gate's intersection rule requires it on this banned row's allowlist
    // even though it never calls this export.
    module: "src/lib/assistant-thread-store.ts",
    exportName: "bindAssistantThread",
    capability: "content.write",
    orgIdExtractor: "thread row's org_id (binding repoint)",
    storageReferences: ["assistant_threads"],
    cascadeOwnership: "inert-history",
    importBanned: true,
    allowedImporters: ["src/lib/database.ts"],
  },
  {
    module: "src/lib/assistant-thread-store.ts",
    exportName: "appendAssistantTurn",
    capability: "content.write",
    orgIdExtractor: "thread row's org_id (turn INSERT keyed by thread id)",
    storageReferences: ["assistant_turns"],
    cascadeOwnership: "inert-history",
    importBanned: false,
    importBanExemption: {
      issue: 1939,
      reason:
        "org axis is nullable by design (ambient threads) — converts with the chat-thread family ruling",
    },
  },
  {
    module: "src/lib/assistant-thread-store.ts",
    exportName: "updateAssistantTurn",
    capability: "content.write",
    orgIdExtractor: "thread row's org_id (turn UPDATE keyed by turn id)",
    storageReferences: ["assistant_turns"],
    cascadeOwnership: "inert-history",
    importBanned: false,
    importBanExemption: {
      issue: 1939,
      reason:
        "org axis is nullable by design (ambient threads) — converts with the chat-thread family ruling",
    },
  },
  {
    module: "src/lib/assistant-thread-store.ts",
    exportName: "setAssistantThreadPauseParticipant",
    capability: "content.write",
    orgIdExtractor: "thread row's org_id (pause flag keyed by thread id)",
    storageReferences: ["assistant_thread_pause_state"],
    cascadeOwnership: "inert-history",
    importBanned: false,
    importBanExemption: {
      issue: 1939,
      reason:
        "org axis is nullable by design (ambient threads) — converts with the chat-thread family ruling",
    },
  },

  {
    // cinatra#2823 S9j — the truncation TOMBSTONE, in its own single-purpose
    // module so this new org-axis statement registers rather than riding the
    // broad mirror-builder file (see src/lib/assistant-turn-supersede.ts).
    //
    // A STATEMENT BUILDER, not an executor, and deliberately so: the tombstone
    // must commit in the SAME transaction as the truncation whose intent it acts
    // on, so it is composed into `upsertChatThreadInDatabase`'s single
    // transaction (the row below) rather than running its own. It is registered
    // on its own because it is the module's whole export surface and the writer
    // it belongs to must not be able to gain a new org-axis statement unseen.
    module: "src/lib/assistant-turn-supersede.ts",
    exportName: "buildSupersedeRunBoundTurnsQuery",
    capability: "content.write",
    orgIdExtractor:
      "none at the builder boundary (thread-scoped UPDATE; the thread row carries the org axis, and the statement additionally authorizes against that row's owner_user_id)",
    storageReferences: ["assistant_turns", "assistant_threads"],
    cascadeOwnership: "inert-history",
    importBanned: false,
    importBanExemption: {
      issue: 1939,
      reason:
        "org axis is nullable by design (ambient threads) — converts with the chat-thread family ruling; the statement's own authority is the thread's owner_user_id (self-harm-only tombstone)",
    },
  },

  {
    // cinatra#7964. The running answer of a conversation: its claim, its lease,
    // its end and the request to stop it.
    // Each caller is named here when it comes.
    // The claim is a STATEMENT BUILDER, for a caller with more to write at once,
    // and the road that waits for its turn.
    module: "src/lib/assistant-answer-store.ts",
    exportName: "buildAnswerClaim",
    capability: "content.write",
    orgIdExtractor:
      "none at the builder boundary (thread-scoped INSERT; the thread row carries the org axis, and the caller authorizes the thread)",
    storageReferences: ["assistant_turns"],
    cascadeOwnership: "inert-history",
    importBanned: true,
    allowedImporters: [],
  },

  {
    module: "src/lib/assistant-answer-store.ts",
    exportName: "claimAnswer",
    capability: "content.write",
    orgIdExtractor:
      "none at the store boundary (thread-scoped INSERT; the thread row carries the org axis, and the caller authorizes the thread)",
    storageReferences: ["assistant_turns"],
    cascadeOwnership: "inert-history",
    importBanned: true,
    allowedImporters: ["src/lib/assistant-runtime/answer-run.ts", "src/lib/assistant-mcp.ts"],
  },

  {
    module: "src/lib/assistant-answer-store.ts",
    exportName: "checkAnswer",
    capability: "content.write",
    orgIdExtractor:
      "none at the store boundary (run-scoped renewal of the lease by the run itself; the token check of a tool call only reads, with renew: false)",
    storageReferences: ["assistant_turns"],
    cascadeOwnership: "inert-history",
    importBanned: true,
    allowedImporters: ["src/lib/assistant-runtime/answer-run.ts", "src/lib/chat-mcp-actor-authorization.ts"],
  },

  {
    module: "src/lib/assistant-answer-store.ts",
    exportName: "endAnswer",
    capability: "content.write",
    orgIdExtractor:
      "none at the store boundary (run-scoped UPDATE; the caller is the run itself)",
    storageReferences: ["assistant_turns"],
    cascadeOwnership: "inert-history",
    importBanned: true,
    allowedImporters: ["src/lib/assistant-runtime/answer-run.ts"],
  },

  {
    // The late sign of an agent that the answer started, after the answer ended.
    module: "src/lib/assistant-answer-store.ts",
    exportName: "changeEndedAnswer",
    capability: "content.write",
    orgIdExtractor:
      "none at the store boundary (run-scoped UPDATE of an ended answer; the caller is the tool call of that run)",
    storageReferences: ["assistant_turns"],
    cascadeOwnership: "inert-history",
    importBanned: true,
    allowedImporters: ["src/lib/assistant-runtime/started-agent.ts"],
  },

  {
    // A sign of life of a tool that works for a running answer.
    module: "src/lib/assistant-answer-store.ts",
    exportName: "noteAnswerTool",
    capability: "content.write",
    orgIdExtractor:
      "none at the store boundary (run-scoped UPDATE of the time of a running answer; the caller is the run itself)",
    storageReferences: ["assistant_turns"],
    cascadeOwnership: "inert-history",
    importBanned: true,
    allowedImporters: ["src/lib/assistant-runtime/answer-limits.ts"],
  },

  {
    // The name of a tool of our own MCP server that ran for an answer.
    module: "src/lib/assistant-answer-store.ts",
    exportName: "noteRanTool",
    capability: "content.write",
    orgIdExtractor:
      "none at the store boundary (run-scoped UPDATE of the row of an answer; the caller is the tool call of that run)",
    storageReferences: ["assistant_turns"],
    cascadeOwnership: "inert-history",
    importBanned: true,
    allowedImporters: ["src/lib/assistant-runtime/started-agent.ts"],
  },

  {
    module: "src/lib/assistant-answer-store.ts",
    exportName: "readAgain",
    capability: "content.write",
    orgIdExtractor:
      "none at the store boundary (run-scoped UPDATE; the caller reads the answer of a thread that it was authorized for)",
    storageReferences: ["assistant_turns"],
    cascadeOwnership: "inert-history",
    importBanned: true,
    allowedImporters: ["src/lib/assistant-runtime/answer-run.ts"],
  },

  {
    module: "src/lib/assistant-answer-store.ts",
    exportName: "stopReading",
    capability: "content.write",
    orgIdExtractor:
      "none at the store boundary (run-scoped UPDATE; the caller reads the answer of a thread that it was authorized for)",
    storageReferences: ["assistant_turns"],
    cascadeOwnership: "inert-history",
    importBanned: true,
    allowedImporters: ["src/lib/assistant-runtime/answer-run.ts"],
  },

  {
    module: "src/lib/assistant-answer-store.ts",
    exportName: "requestAnswerStop",
    capability: "content.write",
    orgIdExtractor:
      "none at the store boundary (thread-scoped UPDATE of one answer; the stop route authorizes the thread)",
    storageReferences: ["assistant_turns"],
    cascadeOwnership: "inert-history",
    importBanned: true,
    allowedImporters: ["src/lib/assistant-runtime/answer-run.ts"],
  },

  {
    // cinatra#7965. An answer whose server is gone holds the messages that wait behind it.
    module: "src/lib/assistant-answer-store.ts",
    exportName: "closeLostAnswers",
    capability: "content.write",
    orgIdExtractor:
      "none at the store boundary (thread-scoped UPDATE of the answers whose lease is over; the thread row carries the org axis, and the look checks the rights of the person who wrote the messages)",
    storageReferences: ["assistant_turns"],
    cascadeOwnership: "inert-history",
    importBanned: true,
    allowedImporters: ["src/lib/assistant-runtime/waiting-messages.ts"],
  },

  {
    // cinatra#7965. The messages that waited, with the answer that they get, in ONE statement.
    module: "src/lib/assistant-answer-store.ts",
    exportName: "sendWaitingMessages",
    capability: "content.write",
    orgIdExtractor:
      "none at the store boundary (thread-scoped INSERT, DELETE and UPDATE; the thread row carries the org axis, and the look checks the rights of the person who wrote the messages)",
    storageReferences: ["assistant_turns", "assistant_waiting_lanes", "assistant_waiting_messages"],
    cascadeOwnership: "inert-history",
    importBanned: true,
    allowedImporters: ["src/lib/assistant-runtime/waiting-messages.ts"],
  },

  {
    // cinatra#7965. The same for an assistant from outside, which answers on its own road.
    module: "src/lib/assistant-answer-store.ts",
    exportName: "handOverWaitingMessages",
    capability: "content.write",
    orgIdExtractor:
      "none at the store boundary (thread-scoped INSERT, DELETE and UPDATE; the thread row carries the org axis, and the look checks the rights of the person who wrote the messages)",
    storageReferences: ["assistant_turns", "assistant_waiting_lanes", "assistant_waiting_messages"],
    cascadeOwnership: "inert-history",
    importBanned: true,
    allowedImporters: ["src/lib/assistant-runtime/waiting-messages.ts"],
  },

  {
    // cinatra#7964. The version of a conversation. A STATEMENT BUILDER: it must
    // fail in the SAME transaction as the save that it refuses.
    module: "src/lib/thread-write-version.ts",
    exportName: "buildThreadWriteVersionQuery",
    capability: "content.write",
    orgIdExtractor:
      "none at the builder boundary (thread-scoped UPDATE, composed into the transaction of the save that authorized the thread)",
    storageReferences: ["assistant_threads"],
    cascadeOwnership: "inert-history",
    importBanned: true,
    allowedImporters: [],
  },

  // cinatra#7965. The messages that wait in a conversation.
  {
    module: "src/lib/assistant-waiting-store.ts",
    exportName: "addWaitingMessage",
    capability: "content.write",
    orgIdExtractor:
      "none at the store boundary (thread-scoped INSERT; the thread row carries the org axis, and the caller authorizes the thread)",
    storageReferences: ["assistant_waiting_lanes", "assistant_waiting_messages", "assistant_turns", "artifact_refs"],
    cascadeOwnership: "inert-history",
    importBanned: true,
    allowedImporters: ["src/lib/assistant-waiting-http.ts"],
  },

  {
    module: "src/lib/assistant-waiting-store.ts",
    exportName: "changeWaitingMessage",
    capability: "content.write",
    orgIdExtractor:
      "none at the store boundary (thread- and message-scoped UPDATE or DELETE; the thread row carries the org axis, and the caller authorizes the thread)",
    storageReferences: ["assistant_waiting_lanes", "assistant_waiting_messages", "assistant_turns", "artifact_refs"],
    cascadeOwnership: "inert-history",
    importBanned: true,
    allowedImporters: ["src/lib/assistant-waiting-http.ts"],
  },

  {
    // Why nothing is sent by itself.
    module: "src/lib/assistant-waiting-store.ts",
    exportName: "holdLane",
    capability: "content.write",
    orgIdExtractor:
      "none at the store boundary (thread-scoped UPDATE of one lane; the thread row carries the org axis, and the look checks the rights of the person who wrote the messages)",
    storageReferences: ["assistant_waiting_lanes"],
    cascadeOwnership: "inert-history",
    importBanned: true,
    allowedImporters: ["src/lib/assistant-runtime/waiting-messages.ts"],
  },

  {
    // The same after a stop, for the messages behind the answer that a person stopped.
    module: "src/lib/assistant-waiting-store.ts",
    exportName: "holdAfterStop",
    capability: "content.write",
    orgIdExtractor:
      "none at the store boundary (thread-scoped UPDATE of the ended answer and, through holdLane, of its lane; the thread row carries the org axis, and the caller authorizes the thread)",
    storageReferences: ["assistant_turns", "assistant_waiting_lanes"],
    cascadeOwnership: "inert-history",
    importBanned: true,
    allowedImporters: ["src/app/api/assistants/threads/[threadId]/stop/route.ts"],
  },

  {
    // The person has no right any more.
    module: "src/lib/assistant-waiting-store.ts",
    exportName: "refuseWaitingMessages",
    capability: "content.write",
    orgIdExtractor:
      "none at the store boundary (thread-scoped UPDATE; the thread row carries the org axis, and the look checks the rights of the person who wrote the messages)",
    storageReferences: ["assistant_waiting_lanes", "assistant_waiting_messages"],
    cascadeOwnership: "inert-history",
    importBanned: true,
    allowedImporters: ["src/lib/assistant-runtime/waiting-messages.ts"],
  },

  {
    // cinatra#7965. The messages that waited and were sent, in the save of a page. A
    // STATEMENT BUILDER: it belongs to the transaction of the save.
    module: "src/lib/assistant-sent-messages.ts",
    exportName: "buildSentMessagesSaveQuery",
    capability: "content.write",
    orgIdExtractor:
      "none at the builder boundary (thread-scoped UPDATE, composed into the transaction of the save that authorized the thread)",
    storageReferences: ["assistant_turns"],
    cascadeOwnership: "inert-history",
    importBanned: true,
    allowedImporters: ["src/lib/project-inheritance.ts"],
  },

  // — chat thread persistence facade (same sweep, same chat family):
  //   src/lib/database.ts composes its OWN raw-SQL transactions for the chat
  //   thread lifecycle (builders live in project-inheritance.ts /
  //   artifact-refs-store.ts — builders return statements and are not writer
  //   entry points; these three exported executors are). A SECOND independent
  //   writer surface over the assistant thread tables, distinct from
  //   assistant-thread-store.ts above, plus the org-scoped artifact_refs
  //   pin-sync rows. Same nullable-org wrinkle; callers additionally span
  //   three authority contexts (session server actions, the chat transport's
  //   frame, an HTTP handler). —
  {
    module: "src/lib/database.ts",
    exportName: "upsertChatThreadInDatabase",
    capability: "content.write",
    orgIdExtractor:
      "options.orgId / options.assistantMirrorOrgId (both nullable — ambient threads have no org; pin-sync runs only when orgId present)",
    storageReferences: [
      "artifact_refs",
      "assistant_threads",
      "assistant_turns",
      "assistant_thread_pause_state",
    ],
    cascadeOwnership: "inert-history",
    importBanned: false,
    importBanExemption: {
      issue: 1939,
      reason:
        "callers span session actions, the chat transport frame, and an HTTP handler — each leg needs its own authority thread; converts with the chat-thread family ruling",
    },
  },
  {
    module: "src/lib/database.ts",
    exportName: "deleteChatThreadFromDatabase",
    capability: "content.write",
    orgIdExtractor:
      "none at the call boundary (delete keyed by thread id; the deleted rows carry their own org axis)",
    storageReferences: [
      "artifact_refs", "assistant_threads", "assistant_turns", "assistant_waiting_lanes",
      "assistant_waiting_messages", "chat_threads",
    ],
    cascadeOwnership: "inert-history",
    importBanned: false,
    importBanExemption: {
      issue: 1939,
      reason:
        "thread deletion is the cleanup class (a user erasing their thread must never wedge on org state) — the conversion decision must rule cleanup semantics before this can demand an authority",
    },
  },
  {
    // Cross-org BY DESIGN: sweeps the calling user's OWN legacy-origin threads
    // across every organization they belong to (account-level cleanup; the
    // ownership + provenance scoping is enforced in the SQL itself). Does not
    // fit the kernel's single-org guard contract as shaped today — registered
    // so the ledger knows the hole, exactly like the global expiry sweep above.
    module: "src/lib/database.ts",
    exportName: "deleteAllChatThreadsFromDatabase",
    capability: "content.write",
    orgIdExtractor: "none (owner_user_id-scoped sweep across the user's orgs)",
    storageReferences: [
      "artifact_refs", "assistant_threads", "assistant_turns", "assistant_waiting_lanes",
      "assistant_waiting_messages", "chat_threads",
    ],
    cascadeOwnership: "inert-history",
    importBanned: false,
    importBanExemption: {
      issue: 1939,
      reason:
        "user-scoped cross-org cleanup sweep (account-deletion class) — the kernel's single-org contract cannot express it today; needs the cleanup-class ruling",
    },
  },
  {
    // Migration hygiene purge (found by the widened table sweep during the
    // same inventory): NULLs durable content on pre-cutover legacy turns,
    // cutoff-bounded, dry-run by default, wired as a boot Migrate+Verify step.
    // Cross-org by nature — no per-org principal exists on the boot path.
    module: "src/lib/assistant-thread-dormant-content-purge.ts",
    exportName: "purgeBackfilledDormantContentTurns",
    capability: "content.write",
    orgIdExtractor: "none (cross-org migration purge; cutoff-bounded, dry-run default)",
    storageReferences: ["assistant_turns"],
    cascadeOwnership: "inert-history",
    importBanned: false,
    importBanExemption: {
      issue: 1939,
      reason:
        "cross-org migration/cleanup purge on the boot path (no per-org principal) — needs the cleanup-class ruling with the other maintenance sweeps",
    },
  },

  // — kernel-owned tables (S2's own entry points) —
  {
    module: "packages/org-write-kernel/src/tickets.ts",
    exportName: "redeemCompletionTicket",
    capability: "run.complete",
    orgIdExtractor: "explicit request.orgId (authority-bound)",
    storageReferences: ["org_write_completion_ticket"],
    cascadeOwnership: "app-furniture",
    // Kernel entry point; importable only via the package root (R1 bans deep
    // subpaths). The index barrel re-export is its sole current import edge; any
    // consumer would resolve through it and be caught.
    importBanned: true,
    allowedImporters: ["packages/org-write-kernel/src/index.ts"],
  },
  {
    module: "packages/org-write-kernel/src/leases.ts",
    exportName: "snapshotLeasesQuery",
    capability: "org.lifecycle",
    orgIdExtractor: "explicit input.orgId (archive transaction only)",
    storageReferences: ["org_archive_lease", "agent_runs"],
    cascadeOwnership: "app-furniture",
    importBanned: true,
    // testing.ts = the kernel's archive-transition harness (#1939 Decision 3):
    // simulateArchiveTransition issues snapshotLeasesQuery verbatim so the
    // harness cannot drift from the real archive tx's lease bookkeeping. The
    // /testing subpath itself is R1-fenced to test files, so this widens the
    // ban to one kernel-internal, test-only consumer — not to production code.
    // cinatra#1942 V5: organization-archive.ts is the REAL archive
    // transaction — the production consumer this shape was minted for (its
    // in-fence snapshot executes the query verbatim, Decision 2b).
    allowedImporters: [
      "packages/org-write-kernel/src/index.ts",
      "packages/org-write-kernel/src/testing.ts",
      "src/lib/organization-archive.ts",
    ],
  },
  {
    // cinatra#1942 V5: the unarchive half of the archive-transition lease
    // bookkeeping — every lease of a superseded epoch dies with the epoch.
    // A write-capable, independently-exported SQL builder touching
    // `org_archive_lease`, previously consumed only by the kernel's own
    // test harness (simulateArchiveTransition) and therefore unregistered;
    // registered now that `unarchiveOrganization` is its first production
    // caller (per-function registry discipline, the
    // `incrementLeaseFinalizeAttemptsQuery` precedent). Same allowlist shape
    // as its `snapshotLeasesQuery` sibling above: the kernel's index.ts
    // barrel re-export IS an import edge the boundary gate tracks.
    module: "packages/org-write-kernel/src/leases.ts",
    exportName: "invalidateLeasesBeforeEpochQuery",
    capability: "org.lifecycle",
    orgIdExtractor: "explicit input.orgId (archive transaction only)",
    storageReferences: ["org_archive_lease"],
    cascadeOwnership: "app-furniture",
    importBanned: true,
    allowedImporters: [
      "packages/org-write-kernel/src/index.ts",
      "packages/org-write-kernel/src/testing.ts",
      "src/lib/organization-archive.ts",
    ],
  },
  {
    // cinatra#1940 P1 (Decision 4): the per-run, epoch-agnostic lease SETTLE
    // folded into transitionRunStatus's terminal transaction (status + meta +
    // derivation + LEASE DELETE in one guarded commit). capability is
    // `run.complete` — the terminal-edge capability the fold already runs under.
    // cinatra#1940 P4: `conditionalCapabilities` now also names
    // `run.lease-expire` — the SAME statement is called a second way, from
    // `finalizeExpiredLeaseRun`'s fenced settle (also in run-transition.ts, so
    // this is not a new import edge). importBanned stays `false` in step with
    // every S2 row and its sibling `snapshotLeasesQuery`: the R4 boundary gate
    // (wave-3 stage A) is what flips it `true` + records the run-transition.ts
    // allowlist, per the "the ban flips per-writer" convention the lockstep
    // test pins.
    module: "packages/org-write-kernel/src/leases.ts",
    exportName: "settleLeaseForRunStatement",
    capability: "run.complete",
    conditionalCapabilities: ["run.lease-expire"],
    orgIdExtractor: "explicit input.orgId (per-run terminal settle; the caller's guarded org)",
    storageReferences: ["org_archive_lease"],
    cascadeOwnership: "app-furniture",
    importBanned: false,
  },
  {
    // cinatra#1940 P4: the lease-expiry finalizer's phase-2
    // audited settle — a SIBLING entry point of transitionRunStatus (same
    // module, same discipline), never a second parallel transition API.
    // Registered + import-banned to the finalizer runner module ONLY: being
    // the sole minting site of its authority is not the same as being the
    // sole authorized caller of the writer itself.
    module: "packages/agents/src/run-transition.ts",
    exportName: "finalizeExpiredLeaseRun",
    capability: "run.lease-expire",
    orgIdExtractor: "explicit orgId argument (the fence's own org axis; the lease row's org)",
    storageReferences: ["agent_runs", "org_archive_lease"],
    cascadeOwnership: "inert-history",
    importBanned: true,
    allowedImporters: ["packages/agents/src/lease-expiry-finalizer.ts"],
  },
  {
    // cinatra#1940 P4: the finalizer's phase-1 durable
    // bookkeeping — an atomic conditional UPDATE...RETURNING that increments
    // `finalize_attempts` and re-verifies expiry in one round trip. A
    // write-capable, independently-exported SQL builder touching
    // `org_archive_lease` — NOT wrapped inside an already-registered writer
    // (unlike `expiredLeaseForUpdateStatement`, which only ever runs inside
    // `finalizeExpiredLeaseRun`'s own guarded tx), so it needs its own row.
    // Deliberately POOLED and UNGUARDED (no `guardOrgMutation`/
    // `guardOrgLifecycleMutation`, no capability check at call time — see
    // leases.ts's own module comment): this is durable retry/escalation
    // bookkeeping on a purpose-scoped table the app never surfaces to a
    // session, not a lifecycle decision. `capability` here documents which
    // vocabulary entry the bookkeeping belongs to, not a runtime-enforced
    // gate — the fenced settle it feeds (`finalizeExpiredLeaseRun`) is the
    // actual capability-checked write.
    module: "packages/org-write-kernel/src/leases.ts",
    exportName: "incrementLeaseFinalizeAttemptsQuery",
    capability: "run.lease-expire",
    orgIdExtractor: "explicit input.orgId (from the sweep's own row; POOLED, unguarded — no authority)",
    storageReferences: ["org_archive_lease"],
    cascadeOwnership: "app-furniture",
    importBanned: true,
    // Same allowlist shape as `snapshotLeasesQuery` above: the kernel's own
    // index.ts barrel re-export IS an import edge the boundary gate tracks
    // (R4-writer-import), so it must be named here too, alongside the sole
    // real production caller.
    allowedImporters: [
      "packages/org-write-kernel/src/index.ts",
      "packages/agents/src/lease-expiry-finalizer.ts",
    ],
  },
  {
    // cinatra#1940 P4: the finalizer's phase-1
    // escalation stamp — idempotent UPDATE...WHERE finalize_escalated_at IS
    // NULL...RETURNING. Same POOLED/unguarded posture and same sole caller as
    // its `incrementLeaseFinalizeAttemptsQuery` sibling above; registered
    // separately (per-function, not per-module, per this registry's own
    // discipline) since it is its own independently-exported write shape.
    module: "packages/org-write-kernel/src/leases.ts",
    exportName: "escalateLeaseFinalizeQuery",
    capability: "run.lease-expire",
    orgIdExtractor: "explicit input.orgId (from the sweep's own row; POOLED, unguarded — no authority)",
    storageReferences: ["org_archive_lease"],
    cascadeOwnership: "app-furniture",
    importBanned: true,
    allowedImporters: [
      "packages/org-write-kernel/src/index.ts",
      "packages/agents/src/lease-expiry-finalizer.ts",
    ],
  },
];

/** Declared org-axis columns WITHOUT database FKs (block-if-referenced or
 *  history semantics — reconciled by the lockstep test against the DDL, and
 *  by the CI-tier integration test against live pg_constraint). `as const`
 *  (cinatra#1939 wave 3) so `ORG_DELETE_TIME_RULING` can be COMPILE-total over
 *  the exact reference set — values byte-identical to the prior array. */
export const DECLARED_FKLESS_ORG_REFERENCES = [
  "dashboards.organization_id",
  "installed_extension.organization_id",
  "agent_templates.org_id",
  "projects.organization_id",
  "agent_runs.org_id",
  "objects.org_id",
  "resource.org_id",
  "artifact_blobs.org_id",
  "change_set.org_id",
  "object_change_event.org_id",
  "org_archive_lease.org_id",
  "org_write_completion_ticket.org_id",
] as const;

/** The three REAL org FKs (all ON DELETE CASCADE), verbatim from the DDL. */
export const DECLARED_ORG_FK_CASCADES = [
  "connector_access_policy.org_id",
  "role_grant.org_id",
  "project_access.principal_org_id",
] as const;

// ---------------------------------------------------------------------------
// Delete-time rulings — cinatra#1939 wave 3 (Decision 5).
//
// The org-delete transaction's blocker inventory is REBASELINED from this
// registry instead of a hand-coded list: EVERY declared org-axis reference
// carries an explicit delete-time ruling, so adding a 13th FK-less reference
// without a ruling is a COMPILE error (the total Record below), and
// `organization-delete.ts` DERIVES its blocker COUNT queries + kernel-table
// furniture DELETEs from this single source (plus the explicit BA public-table
// section for organization/member/invitation/session/team, which live outside
// the app-schema declared lists).
// ---------------------------------------------------------------------------

/** The union of every declared org-axis reference (FK-less + real-FK). */
export type DeclaredOrgReference =
  | (typeof DECLARED_FKLESS_ORG_REFERENCES)[number]
  | (typeof DECLARED_ORG_FK_CASCADES)[number];

/** The `OrganizationDeleteBlockers` field a "block" ruling feeds. `teams` is a
 *  Better-Auth public table (not a declared app-schema reference; ruled in the
 *  BA section) so it is deliberately NOT a value here. Kept in lockstep with
 *  `OrganizationDeleteBlockers` by organization-delete.ts's own tests. */
export type OrgDeleteBlockerKey =
  | "activeProjects"
  | "installedExtensions"
  | "dashboards"
  | "agents"
  | "liveAgentRuns";

export type DeleteRulingKind = "block" | "furniture" | "inert-history" | "db-cascade";

/** What happens to a declared reference's rows when its organization is deleted. */
export type DeleteRuling =
  | {
      readonly kind: "block";
      /** app-schema table (unquoted; the delete module quotes it). */
      readonly table: string;
      /** primary org-axis column on `table`. */
      readonly orgColumn: string;
      /** static predicate narrowing WHICH rows block (e.g. `is_default = false`,
       *  `archived_at IS NULL`); omitted = every org row blocks. */
      readonly blockWhere?: string;
      /** also match rows scoped via `origin->>'scope' = 'org:'||<orgId>` — the
       *  one compound org axis (agent_templates). */
      readonly alsoOriginScope?: boolean;
      /** block only NON-TERMINAL agent runs; the delete module builds the
       *  `status NOT IN (...)` set from the agents run-status single source
       *  (TERMINAL_RUN_STATUSES), pinned by a lockstep test. */
      readonly nonTerminalRunsOnly?: boolean;
      readonly blockerKey: OrgDeleteBlockerKey;
      readonly note: string;
    }
  | {
      readonly kind: "furniture";
      readonly table: string;
      readonly orgColumn: string;
      readonly note: string;
    }
  | { readonly kind: "inert-history"; readonly note: string }
  | { readonly kind: "db-cascade"; readonly note: string };

/** The compile-total delete-time ruling for EVERY declared reference. */
export const ORG_DELETE_TIME_RULING: Record<DeclaredOrgReference, DeleteRuling> = {
  "dashboards.organization_id": {
    kind: "block",
    table: "dashboards",
    orgColumn: "organization_id",
    blockWhere: "is_default = false",
    blockerKey: "dashboards",
    note: "non-default dashboards block; the entity-anchored default Overview rows are furniture (deleted in-tx)",
  },
  "installed_extension.organization_id": {
    kind: "block",
    table: "installed_extension",
    orgColumn: "organization_id",
    blockerKey: "installedExtensions",
    note: "ALL installed extension kinds block (#1939 tightening — was connectors-only; every kind has its own uninstall surface)",
  },
  "agent_templates.org_id": {
    kind: "block",
    table: "agent_templates",
    orgColumn: "org_id",
    alsoOriginScope: true,
    blockerKey: "agents",
    note: "org-owned (org_id) or org-scoped (origin.scope) agent templates block",
  },
  "projects.organization_id": {
    kind: "block",
    table: "projects",
    orgColumn: "organization_id",
    blockWhere: "archived_at IS NULL",
    blockerKey: "activeProjects",
    note: "active projects block; archived project rows are inert history (retained)",
  },
  "agent_runs.org_id": {
    kind: "block",
    table: "agent_runs",
    orgColumn: "org_id",
    nonTerminalRunsOnly: true,
    blockerKey: "liveAgentRuns",
    note: "NON-TERMINAL runs block (#1939 new blocker — status NOT IN the canonical terminal set); terminal runs are inert history",
  },
  "objects.org_id": {
    kind: "inert-history",
    note: "#1928 canonical object history — retained, unreachable once the org is gone",
  },
  "resource.org_id": {
    kind: "inert-history",
    note: "artifact substrate history — retained",
  },
  "artifact_blobs.org_id": {
    kind: "inert-history",
    note: "artifact blob history — retained",
  },
  "change_set.org_id": {
    kind: "inert-history",
    note: "object change-set history — retained",
  },
  "object_change_event.org_id": {
    kind: "inert-history",
    note: "object change-event history — retained",
  },
  "org_archive_lease.org_id": {
    kind: "furniture",
    table: "org_archive_lease",
    orgColumn: "org_id",
    note: "kernel lease rows die with the org (new furniture #1939)",
  },
  "org_write_completion_ticket.org_id": {
    kind: "furniture",
    table: "org_write_completion_ticket",
    orgColumn: "org_id",
    note: "kernel completion tickets die with the org (new furniture #1939)",
  },
  "connector_access_policy.org_id": {
    kind: "db-cascade",
    note: "real FK ON DELETE CASCADE — the row dies with the org automatically",
  },
  "role_grant.org_id": {
    kind: "db-cascade",
    note: "real FK ON DELETE CASCADE — the row dies with the org automatically",
  },
  "project_access.principal_org_id": {
    kind: "db-cascade",
    note: "real FK ON DELETE CASCADE — the row dies with the org automatically",
  },
};

/** Delete-time ruling of the Better-Auth public-schema tables the delete
 *  transaction handles DIRECTLY (outside the app-schema declared references).
 *  `team` BLOCKS (each team has its own delete surface — unchanged #1510
 *  doctrine); membership rows are furniture (deleted / NULL-repointed in-tx);
 *  `teamMember` rides its team's FK. Feeds the cascadeOwnership consistency
 *  pin (a writer touching a "block" table can never be `db-cascade`). */
export const BA_PUBLIC_TABLE_DELETE_RULING: Record<string, DeleteRulingKind> = {
  organization: "furniture",
  member: "furniture",
  invitation: "furniture",
  session: "furniture",
  team: "block",
  teamMember: "db-cascade",
};

/** Every table (app-schema declared + BA public) whose org-delete ruling is
 *  "block": its rows do NOT vanish by FK on org delete — they block. A writer
 *  touching one of these can therefore never be classified `db-cascade` (the
 *  createTeamAction misclassification this pins against). */
export function orgDeleteBlockTables(): ReadonlySet<string> {
  const tables = new Set<string>();
  for (const ruling of Object.values(ORG_DELETE_TIME_RULING)) {
    if (ruling.kind === "block") tables.add(ruling.table);
  }
  for (const [table, kind] of Object.entries(BA_PUBLIC_TABLE_DELETE_RULING)) {
    if (kind === "block") tables.add(table);
  }
  return tables;
}

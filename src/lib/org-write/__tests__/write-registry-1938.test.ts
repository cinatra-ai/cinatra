/**
 * cinatra#1938 — write-registry lockstep: the typed registry stays in step
 * with reality. Source-scans (no imports of heavy modules): the dashboards
 * mutation service's exported writer set must equal the registry's rows for
 * that module; every dashboards row carries the landed twin substrate
 * tables; and the declared FK catalog is reconciled against the actual DDL
 * strings (the live pg_constraint check is the CI-tier integration test).
 */
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { describe, it, expect } from "vitest";
import {
  ORG_WRITE_REGISTRY,
  DECLARED_FKLESS_ORG_REFERENCES,
  DECLARED_ORG_FK_CASCADES,
  ORG_DELETE_TIME_RULING,
  BA_PUBLIC_TABLE_DELETE_RULING,
  orgDeleteBlockTables,
} from "../write-registry";

const MUTATION_SERVICE = "packages/dashboards/src/mutation-service.ts";
const DRIZZLE_STORE = "src/lib/drizzle-store.ts";
// The kernel's archive tables bootstrap in their own leaf module (spread into
// drizzle-store's DDL array); FK scans must cover BOTH files.
const ORG_WRITE_SCHEMA = "src/lib/org-write-schema.ts";

const READ_ONLY_EXPORTS = new Set(["listDashboardsForEntity", "getEntityDashboard"]);

function exportedAsyncFunctions(file: string): Set<string> {
  const src = readFileSync(file, "utf-8");
  const names = new Set<string>();
  for (const m of src.matchAll(/export async function (\w+)/g)) names.add(m[1]);
  return names;
}

describe("org-write registry lockstep (#1938)", () => {
  it("covers every dashboards writer, exactly (new writers must register)", () => {
    const exported = exportedAsyncFunctions(MUTATION_SERVICE);
    for (const r of READ_ONLY_EXPORTS) exported.delete(r);
    const registered = new Set(
      ORG_WRITE_REGISTRY.filter((e) => e.module === MUTATION_SERVICE).map(
        (e) => e.exportName,
      ),
    );
    expect([...exported].sort()).toEqual([...registered].sort());
    expect(registered.size).toBe(17);
  });

  it("every dashboards row carries the landed twin substrate tables", () => {
    const rows = ORG_WRITE_REGISTRY.filter((e) => e.module === MUTATION_SERVICE);
    for (const row of rows) {
      expect(row.storageReferences).toContain("objects");
      expect(row.storageReferences).toContain("graphiti_projection_outbox");
      expect(row.storageReferences).toContain("artifact_audit");
      expect(row.capability).toBe("content.write");
    }
    const del = rows.find((r) => r.exportName === "deleteEntityDashboard")!;
    expect(del.storageReferences).toContain("change_set");
    expect(del.storageReferences).toContain("object_change_event");
    const publish = rows.find((r) => r.exportName === "publishDashboard")!;
    expect(publish.storageReferences).toContain("dashboardRevisions");
  });

  it("registry hygiene: no empty storage sets, module paths exist on disk", () => {
    for (const row of ORG_WRITE_REGISTRY) {
      expect(row.storageReferences.length).toBeGreaterThan(0);
      expect(row.orgIdExtractor.length).toBeGreaterThan(0);
      expect(() => readFileSync(row.module, "utf-8")).not.toThrow();
    }
  });

  it("the three declared org FK cascades exist verbatim in the DDL", () => {
    const ddl = readFileSync(DRIZZLE_STORE, "utf-8");
    expect(DECLARED_ORG_FK_CASCADES).toHaveLength(3);
    for (const fk of ["connector_access_policy_org_fkey", "role_grant_org_fkey", "project_access_org_fkey"]) {
      expect(ddl).toContain(fk);
    }
    const cascadeCount = (
      ddl.match(/REFERENCES public\."organization"\(id\) ON DELETE CASCADE/g) ?? []
    ).length;
    expect(cascadeCount).toBe(3);
  });

  it("declared FK-less references stay FK-less (no new silent org cascade)", () => {
    const orgWriteDdl = readFileSync(ORG_WRITE_SCHEMA, "utf-8");
    // The kernel tables must actually bootstrap from the leaf module — an
    // empty scan target would make this pin vacuous.
    expect(orgWriteDdl).toContain('."org_archive_lease"');
    expect(orgWriteDdl).toContain('."org_write_completion_ticket"');
    const ddl = readFileSync(DRIZZLE_STORE, "utf-8") + orgWriteDdl;
    for (const ref of DECLARED_FKLESS_ORG_REFERENCES) {
      const [table] = ref.split(".");
      // A new `<table>… REFERENCES public."organization"` clause would mean a
      // cascade this registry does not model — force a deliberate update.
      const tableFk = new RegExp(
        `"${table}"[^;]{0,400}REFERENCES public\\."organization"`,
        "s",
      );
      expect(ddl).not.toMatch(tableFk);
    }
  });
});

describe("per-function write-site ratchet + R4 seed", () => {
  it("each dashboards writer's drizzle write-site count matches its registry row", () => {
    const src = readFileSync(MUTATION_SERVICE, "utf-8");
    const parts = src.split(/export async function (\w+)/);
    const counts = new Map<string, number>();
    for (let i = 1; i < parts.length; i += 2) {
      const body = parts[i + 1] ?? "";
      counts.set(parts[i], (body.match(/\.(insert|update|delete)\(/g) ?? []).length);
    }
    for (const row of ORG_WRITE_REGISTRY.filter((e) => e.module === MUTATION_SERVICE)) {
      expect(
        counts.get(row.exportName),
        `${row.exportName} write sites drifted — update the registry row deliberately`,
      ).toBe(row.writeSites);
    }
  });

});

describe("R4 import-ban ratchet (#1939 wave 3, Decision 4)", () => {
  // The boundary gate STATICALLY parses write-registry.ts to derive its R4
  // rules. If that parser ever drifts from the EXECUTED registry, a banned
  // writer could be silently un-banned and the coverage proof would lie. This
  // runs the real registry against the gate's `--emit-r4-rules` extraction —
  // they must be byte-identical. (`--emit-r4-rules` returns before any module
  // resolution or tree walk, so this stays fast.)
  it("gate static extraction == executed registry (no parser drift)", () => {
    const raw = execFileSync(
      "node",
      ["scripts/audit/org-write-boundary-gate.mjs", "--emit-r4-rules"],
      { encoding: "utf-8", cwd: process.cwd() },
    );
    const emitted = JSON.parse(raw);
    const norm = (r: (typeof ORG_WRITE_REGISTRY)[number]) => ({
      module: r.module,
      exportName: r.exportName,
      importBanned: r.importBanned,
      allowedImporters: r.allowedImporters ? [...r.allowedImporters].sort() : null,
      importBanExemption: r.importBanExemption ?? null,
    });
    const byKey = (a: { module: string; exportName: string }, b: typeof a) =>
      `${a.module}#${a.exportName}`.localeCompare(`${b.module}#${b.exportName}`);
    expect(emitted).toEqual(ORG_WRITE_REGISTRY.map(norm).sort(byKey));
  });

  it("banned rows carry allowedImporters; unbanned rows never do; exemptions only on unbanned rows", () => {
    for (const r of ORG_WRITE_REGISTRY) {
      if (r.importBanned) {
        expect(Array.isArray(r.allowedImporters), `${r.exportName}: banned without allowedImporters`).toBe(true);
        expect(r.importBanExemption, `${r.exportName}: banned yet exempted`).toBeUndefined();
      } else {
        expect(r.allowedImporters, `${r.exportName}: unbanned yet has allowedImporters`).toBeUndefined();
      }
    }
  });

  it("every allowlisted importer path exists on disk (no stale/typo'd entries)", () => {
    for (const r of ORG_WRITE_REGISTRY) {
      for (const f of r.allowedImporters ?? []) {
        expect(() => readFileSync(f, "utf-8"), `${r.exportName} allowlists a missing file: ${f}`).not.toThrow();
      }
    }
  });

  it("cinatra#2928: an agents-package importer allowlisted for a run creator really names it", () => {
    // THE RATCHET THIS PR TIGHTENS, kept honest in the other direction. Five
    // producers were struck from the two run-creation allowlists when they moved
    // onto the coordinator's launch; a sixth stayed listed after its module had
    // stopped importing the creator, which is an over-broad row in the very
    // list this slice narrows.
    //
    // SCOPED TO `packages/agents/`, on purpose. The `src/` rows on these two
    // creators are the opaque store/barrel accessors — allowlisted for reaching
    // the module at all, not for naming this export — so a whole-registry
    // version of this check would assert something that was never true.
    const CREATORS = new Set(["createAgentRun", "createAgentRunPendingInput"]);
    for (const r of ORG_WRITE_REGISTRY) {
      if (!CREATORS.has(r.exportName)) continue;
      for (const f of r.allowedImporters ?? []) {
        if (!f.startsWith("packages/agents/")) continue;
        // LINES THAT RUN, only. Two of the comments in the MCP handler still
        // explain the creator it no longer calls, and a scan that could not tell
        // prose from code would read a module's own documentation as a use.
        const source = readFileSync(f, "utf-8")
          .split("\n")
          .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
          .join("\n");
        // AND NAMED WHERE IT COUNTS: an import or re-export specifier, or a
        // call. A bare textual occurrence would let a string literal or a name
        // that merely appears in code satisfy the row, and what the allowlist
        // authorizes is reaching the creator, not mentioning it.
        const name = String.raw`(?<![A-Za-z0-9_])${r.exportName}(?![A-Za-z0-9_])`;
        const reaches =
          new RegExp(String.raw`${name}\s*\(`).test(source) ||
          new RegExp(String.raw`\b(?:import|export)\b[^;]{0,400}?${name}`, "s").test(source);
        expect(
          reaches,
          `${r.exportName} allowlists ${f}, which no longer imports or calls it — a stale row in a list this slice is tightening`,
        ).toBe(true);
      }
    }
  });

  it("cinatra#4245: an importer allowlisted for a pause claim writer really imports it", () => {
    // The same ratchet for the seven writers of run-pause-claim.ts (cinatra#5983 adds
    // the keeper of a send's alive time, imported by Publish, the ordinary approve and the resume tool,
    // and the dead-sender sweep's take-over, imported by the sweep alone): the release and
    // the settle moved into run-resume-under-claim.ts, so a road that no longer
    // imports one of them must not stay allowed to (a direct import there would
    // pass the import ban unseen). Only the import specifiers from the claim module
    // count, never a mention in prose.
    const CLAIM_MODULE = "packages/agents/src/run-pause-claim.ts";
    const rows = ORG_WRITE_REGISTRY.filter((r) => r.module === CLAIM_MODULE);
    expect(rows.map((r) => r.exportName).sort()).toEqual(["claimPause", "fencePauseInPlace", "keepSenderAlive", "markPauseChangesRequestedInTx", "releasePauseClaim", "settlePauseSend", "takeOverDeadSend"]);
    expect(rows.find((r) => r.exportName === "keepSenderAlive")?.allowedImporters).toEqual([
      "packages/agents/src/publish-decision-actions.ts",
      "packages/agents/src/review-task-actions.ts",
      "packages/agents/src/run-resume-under-claim.ts",
    ]);
    expect(rows.find((r) => r.exportName === "takeOverDeadSend")?.allowedImporters).toEqual(["packages/agents/src/run-dead-sender-sweep.ts"]);
    for (const r of rows) {
      for (const f of r.allowedImporters ?? []) {
        const imported = new Set<string>();
        for (const m of readFileSync(f, "utf-8").matchAll(/\bimport\s*(?:type\s+)?\{([^}]*)\}\s*from\s*["']\.\/run-pause-claim["']/g)) {
          for (const spec of m[1].split(",")) {
            const name = spec.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0].trim();
            if (name) imported.add(name);
          }
        }
        expect(imported.has(r.exportName), `${r.exportName} allowlists ${f}, which does not import it from run-pause-claim`).toBe(true);
      }
    }
  });

  it("the exception ledger is EXACTLY the workflows-extension + Stage-D-deferred + edge-family-sweep rows (#1940 P3 flipped the new-run rows out)", () => {
    // COMBINED truth after the #2201 merge:
    // - cinatra#1940 P3 (Decision 2): the two new-run creation rows
    //   (createAgentRun / createAgentRunPendingInput) were the #1940-linked
    //   remainder of the Stage-A ledger; the dispatch-freeze conversion
    //   guarded both inserts and flipped them to importBanned:true — OUT of
    //   the ledger.
    // - cinatra#1939 wave 3 Stage D additions stay: createSemanticArtifact
    //   (~30-caller blast radius — its own dedicated wave) and the three
    //   team-member actions + createTeamAction (a platform-admin/team-admin/
    //   org-admin authority-tier gap the kernel's session authority resolver
    //   cannot express yet — a design decision, not a mechanical thread).
    //   All disclosed in the wave-3 Stage D PR body.
    // - cinatra#1939 wave 3 edge-family sweep additions: the writer surfaces
    //   the per-family inventory found UNREGISTERED — the semantic-type
    //   assertion store (shares createSemanticArtifact's caller families),
    //   the site-widget connect + login/grant stores (no-session legs carry
    //   the org axis on stored grant rows), and BOTH chat-thread writer
    //   surfaces (assistant-thread-store.ts and the database.ts facade —
    //   nullable org axis by design). Registered + ledgered rather than
    //   silently unknown; the sweep PR body carries the full family
    //   inventory. The three dead write exports the sweep found
    //   (confirmAssertion / archiveAssertion / bindAssistantThread) are NOT
    //   here — they are import-banned outright instead.
    const ledger = ORG_WRITE_REGISTRY.filter((r) => r.importBanExemption)
      .map((r) => `${r.exportName}#${r.importBanExemption!.issue}`)
      .sort();
    expect(ledger).toEqual([
      "addTeamMemberAction#1939",
      "appendAssistantTurn#1939",
      "assertSemanticType#1939",
      // cinatra#2650 — the creation-seam container bind joins the chat-thread
      // family's nullable-org exemption alongside its #2642 repair sibling.
      "bindThreadContainerIfUnbound#1939",
      // cinatra#2823 S9j — the truncation tombstone, in its own single-purpose
      // module so the new org-axis statement registers instead of riding the
      // broad mirror-builder file. Same chat-thread-family nullable-org
      // exemption as the rows around it; its own authority is the thread's
      // `owner_user_id` (the statement is self-harm-only).
      "buildSupersedeRunBoundTurnsQuery#1939",
      "consumeAuthorizationCode#1939",
      "consumeUserWidgetToken#1939",
      "createAssistantThread#1939",
      "createAuthTransaction#1939",
      "createSemanticArtifact#1939",
      "createTeamAction#1939",
      "deleteAllChatThreadsFromDatabase#1939",
      "deleteChatThreadFromDatabase#1939",
      "ensureThreadSlug#1939",
      // cinatra#2815 S3: the set-once assignment-scope freeze joins the
      // chat-thread family: same table, same nullable org axis, same ruling.
      "freezeAssistantThreadAssignmentScopeIfAbsent#1939",
      "insertAuthorizationCode#1939",
      "issueUserAuthCode#1939",
      "loadActiveTransaction#1939",
      "materializeExtensionInstanceForProject#1939",
      "materializeExtensionTemplate#1939",
      "purgeBackfilledDormantContentTurns#1939",
      // cinatra#2631 — the transaction's displayed-scope record joins the same
      // site-widget login family as createAuthTransaction / issueUserAuthCode:
      // no app session to mint an org axis from, the axis rides the stored
      // transaction row. Ledgered on the same #1939 exemption, deliberately.
      "recordDisplayedScopesForTransaction#1939",
      "redeemUserAuthCode#1939",
      "removeTeamMemberAction#1939",
      "repairImplicitDefaultThreadBinding#1939",
      "revokeConnectSiteRow#1939",
      "setAssistantThreadPauseParticipant#1939",
      "sweepExpiredAuthorizationCodes#1939",
      "touchAssistantThread#1939",
      "touchConnectSiteLastUsed#1939",
      "updateAssistantTurn#1939",
      "updateTeamMemberRoleAction#1939",
      "upgradeExtensionDashboards#1939",
      "upsertChatThreadInDatabase#1939",
      "upsertConnectSiteCredential#1939",
    ]);
  });

  it("the flip set (already-converted writers + kernel rows) is import-banned", () => {
    const banned = new Set(
      ORG_WRITE_REGISTRY.filter((r) => r.importBanned).map((r) => r.exportName),
    );
    for (const w of [
      // 12 converted dashboards writers (callers all in-repo)
      "createDashboard", "updateDashboard", "publishDashboard", "archiveDashboard",
      "upsertDashboardConfig", "ensureOverview", "createEntityDashboard", "renameDashboard",
      "deleteEntityDashboard", "archiveExtensionDashboards", "restoreExtensionDashboards",
      "adoptExtensionDashboards",
      // twin backfill + host twin writer
      "pairOneUntwinnedDashboardTwin", "backfillDashboardArtifactTwins", "dashboardArtifactTwinWriter",
      // agent-run lifecycle
      "transitionRunStatus", "updateAgentRunStatus", "resumeRunFromSetupApproval",
      // new-run creation (#1940 P3 — the dispatch-freeze conversion's flip)
      "createAgentRun", "createAgentRunPendingInput",
      // kernel entry points
      "redeemCompletionTicket", "snapshotLeasesQuery",
      // lease-expiry finalizer's fenced settle (#1940 P4)
      "finalizeExpiredLeaseRun",
      // lease-expiry finalizer's phase-1 pooled bookkeeping writers (#1940 P4
      // — registered + banned to the finalizer module)
      "incrementLeaseFinalizeAttemptsQuery", "escalateLeaseFinalizeQuery",
      // the real archive/unarchive transaction (#1942 V5 — banned from day
      // one; sole sanctioned caller = the danger-zone server actions) plus
      // the unarchive half of the kernel lease bookkeeping it consumes
      // (registered with its first production caller)
      "archiveOrganization", "unarchiveOrganization", "invalidateLeasesBeforeEpochQuery",
      // the pause claim writers of run-pause-claim.ts (cinatra#4245 A2 — banned
      // from day one to the resume roads that take the claim)
      "claimPause", "fencePauseInPlace", "releasePauseClaim", "settlePauseSend",
      // the change request's end mark (cinatra#4245 D1), banned to its one caller
      "markPauseChangesRequestedInTx",
      // the first leg's end record (cinatra#5961), banned to its one caller, the worker's first dispatch
      "recordExecutionLegEnded",
      // the keeper of a send's alive time (cinatra#5983), banned to the publish card's Allow, the ordinary approve and the resume tool
      "keepSenderAlive",
      // the dead-sender sweep's take-over of a dead send (cinatra#5983), banned to the sweep
      "takeOverDeadSend",
      // the running answer of a conversation and the version of a save (cinatra#7964), banned from day one; the registry names each caller
    // cinatra#7964 added 7 (the running answer of a conversation and the version
    // of a save, enumerated above); cinatra#7965 added 2 (the waiting messages).
    // 20 + 8 + 2 + 3 + 3 + 3 + 1 + 4 + 1 + 1 + 1 + 1 + 7 + 2 = 57.
    expect(banned.size).toBe(57);
    ]) {
      expect(banned.has(w), `${w} must be import-banned`).toBe(true);
    }
    // COMBINED truth after the #2201 merge: Stage A's own set was exactly
    // 20; cinatra#1939 wave 3 Stage D added 8 banned rows (historyAwareUpsert/
    // SoftDelete/Undelete/Tombstone, restoreChangeSet, restoreObjectToVersion,
    // runResourceProjectMove, runAgentRunMoveWithOutputs — asserted in the
    // Stage-D describe block below); cinatra#1940 P3 added 2 (createAgentRun,
    // createAgentRunPendingInput); cinatra#1940 P4 added 3 (the lease-expiry
    // finalizer's fenced settle plus its two pooled bookkeeping writers, all
    // enumerated above); the edge-family sweep added 3 more total bans on
    // DEAD write exports with zero production callers (confirmAssertion,
    // archiveAssertion, bindAssistantThread — banned so an unguarded dead
    // writer cannot gain a caller); cinatra#1942 V5 added 3 (the real
    // archive/unarchive transaction pair, banned from day one, plus the
    // kernel's invalidateLeasesBeforeEpochQuery registered with its first
    // production caller); cinatra#4217 added 1 (renewUserWidgetToken, the
    // frame's token renewal, banned from day one to its one route);
    // cinatra#4245 A2 added 4 (the pause claim writers claimPause,
    // fencePauseInPlace, releasePauseClaim and settlePauseSend, enumerated
    // above); cinatra#4245 D1 added 1 (the change request's end mark
    // markPauseChangesRequestedInTx); cinatra#5961 added 1 (the first leg's end
    // record recordExecutionLegEnded); cinatra#5983 added 1 (keepSenderAlive,
    // the keeper of a send's alive time, banned to the publish card's Allow);
    // cinatra#5983 added 1 more (takeOverDeadSend, the dead-sender sweep's
    // take-over of a dead send, banned to the sweep);
<<<<<<< HEAD
    // cinatra#7964 added 6 (the running answer of a conversation and the version
    // of a save, enumerated above); cinatra#7965 added 2 (the waiting messages).
    // 20 + 8 + 2 + 3 + 3 + 3 + 1 + 4 + 1 + 1 + 1 + 1 + 6 + 2 = 56.
    expect(banned.size).toBe(56);
=======
    // cinatra#7964 added 7 (the running answer of a conversation and the version
    // of a save, enumerated above).
    // 20 + 8 + 2 + 3 + 3 + 3 + 1 + 4 + 1 + 1 + 1 + 1 + 7 = 55.
    expect(banned.size).toBe(55);
>>>>>>> feat/7964-6-reload-shows-answers
  });
});

describe("org.delete capability vocab — delete row swap (#1939 wave 3, stage B)", () => {
  const DELETE_MODULE = "src/lib/organization-delete.ts";
  const deleteRow = ORG_WRITE_REGISTRY.find(
    (e) =>
      e.module === DELETE_MODULE &&
      e.exportName === "deleteOrganizationReferenceGuarded",
  )!;

  it("the guarded delete writer demands org.delete, not org.lifecycle", () => {
    expect(deleteRow).toBeDefined();
    expect(deleteRow.capability).toBe("org.delete");
  });

  it("discloses org.lifecycle as the pre-activation transitional demand (Decision 1)", () => {
    // The transitional fallback lives ONLY here (and in the writer's own
    // module-private gate helper, stage C) — a reviewed, per-surface disclosure
    // that the S6 closeout removes.
    expect(deleteRow.conditionalCapabilities).toEqual(["org.lifecycle"]);
  });

  it("swaps ONLY the capability — the rest of the delete row is untouched", () => {
    // importBanned flips in stage C, not here; the delete-furniture taxonomy and
    // org-axis extractor are unchanged by the vocab stage.
    expect(deleteRow.importBanned).toBe(false);
    expect(deleteRow.cascadeOwnership).toBe("app-furniture");
    expect(deleteRow.storageReferences).toEqual([
      "organization",
      "member",
      "invitation",
      "session",
      "dashboards",
    ]);
  });

  it("the archive lease-snapshot writer KEEPS org.lifecycle (only the delete row swapped)", () => {
    const leaseRow = ORG_WRITE_REGISTRY.find(
      (e) => e.exportName === "snapshotLeasesQuery",
    )!;
    expect(leaseRow.capability).toBe("org.lifecycle");
    expect(leaseRow.conditionalCapabilities).toBeUndefined();
  });
});

describe("delete-time rulings — registry-derived blocker inventory (#1939 wave 3, Decision 5)", () => {
  it("ORG_DELETE_TIME_RULING rules EVERY declared reference (compile-total; runtime pin)", () => {
    const declared = [
      ...DECLARED_FKLESS_ORG_REFERENCES,
      ...DECLARED_ORG_FK_CASCADES,
    ].sort();
    expect(Object.keys(ORG_DELETE_TIME_RULING).sort()).toEqual(declared);
    // block/furniture rulings name the reference's OWN table (no cross-wiring).
    for (const [ref, ruling] of Object.entries(ORG_DELETE_TIME_RULING)) {
      if (ruling.kind === "block" || ruling.kind === "furniture") {
        expect(ruling.table).toBe(ref.split(".")[0]);
        expect(ruling.orgColumn.length).toBeGreaterThan(0);
      }
    }
  });

  it("the block set is the rebaselined inventory incl. the two #1939 tightenings", () => {
    const blockRefs = Object.entries(ORG_DELETE_TIME_RULING)
      .filter(([, r]) => r.kind === "block")
      .map(([ref]) => ref)
      .sort();
    expect(blockRefs).toEqual([
      "agent_runs.org_id",
      "agent_templates.org_id",
      "dashboards.organization_id",
      "installed_extension.organization_id",
      "projects.organization_id",
    ]);
    // Tightening 1: installed_extension blocks ALL kinds (no `kind='connector'`).
    const ext = ORG_DELETE_TIME_RULING["installed_extension.organization_id"];
    expect(ext.kind).toBe("block");
    if (ext.kind === "block") expect(ext.blockWhere).toBeUndefined();
    // Tightening 2: agent_runs blocks NON-TERMINAL runs (a new blocker kind).
    const runs = ORG_DELETE_TIME_RULING["agent_runs.org_id"];
    expect(runs.kind).toBe("block");
    if (runs.kind === "block") {
      expect(runs.nonTerminalRunsOnly).toBe(true);
      expect(runs.blockerKey).toBe("liveAgentRuns");
    }
    // agent_templates keeps its compound org axis (org_id OR origin.scope).
    const tmpl = ORG_DELETE_TIME_RULING["agent_templates.org_id"];
    if (tmpl.kind === "block") expect(tmpl.alsoOriginScope).toBe(true);
  });

  it("kernel tables are new furniture; canonical history is inert; the 3 FKs cascade", () => {
    expect(ORG_DELETE_TIME_RULING["org_archive_lease.org_id"].kind).toBe("furniture");
    expect(ORG_DELETE_TIME_RULING["org_write_completion_ticket.org_id"].kind).toBe(
      "furniture",
    );
    for (const ref of [
      "objects.org_id",
      "resource.org_id",
      "artifact_blobs.org_id",
      "change_set.org_id",
      "object_change_event.org_id",
    ] as const) {
      expect(ORG_DELETE_TIME_RULING[ref].kind).toBe("inert-history");
    }
    for (const ref of DECLARED_ORG_FK_CASCADES) {
      expect(ORG_DELETE_TIME_RULING[ref].kind).toBe("db-cascade");
    }
  });

  it("block rulings feed exactly the app-schema blocker fields (teams is a BA table, ruled separately)", () => {
    const keys = Object.values(ORG_DELETE_TIME_RULING).flatMap((r) =>
      r.kind === "block" ? [r.blockerKey] : [],
    );
    expect([...new Set(keys)].sort()).toEqual([
      "activeProjects",
      "agents",
      "dashboards",
      "installedExtensions",
      "liveAgentRuns",
    ]);
    // teams is NOT in the declared ruling record — it is a BA public table.
    expect(BA_PUBLIC_TABLE_DELETE_RULING.team).toBe("block");
  });

  it("cascadeOwnership stays consistent with the delete-time rulings (no db-cascade on a block table)", () => {
    const blockTables = orgDeleteBlockTables();
    for (const row of ORG_WRITE_REGISTRY) {
      const touchesBlock = row.storageReferences.some((t) => blockTables.has(t));
      if (row.cascadeOwnership === "db-cascade") {
        expect(
          touchesBlock,
          `${row.exportName} claims db-cascade but touches a block-ruled table`,
        ).toBe(false);
      }
      if (row.cascadeOwnership === "block") {
        expect(
          touchesBlock,
          `${row.exportName} is classified block but touches no block-ruled table`,
        ).toBe(true);
      }
    }
  });

  it("createTeamAction is corrected to block (team has no org FK; the delete blocks on teams)", () => {
    const row = ORG_WRITE_REGISTRY.find((e) => e.exportName === "createTeamAction")!;
    expect(row.cascadeOwnership).toBe("block");
    expect(row.storageReferences).toContain("team");
    expect(orgDeleteBlockTables().has("team")).toBe(true);
  });
});

describe("wave 3 Stage D — chokepoint writer conversions", () => {
  it("the canonical-writer.ts / restore-engine.ts / resource-project-move.ts flip set is import-banned", () => {
    const banned = new Set(
      ORG_WRITE_REGISTRY.filter((r) => r.importBanned).map((r) => r.exportName),
    );
    for (const w of [
      "historyAwareUpsert",
      "historyAwareSoftDelete",
      "historyAwareUndelete",
      "historyAwareTombstone",
      "restoreChangeSet",
      "restoreObjectToVersion",
      "runResourceProjectMove",
      "runAgentRunMoveWithOutputs",
    ]) {
      expect(banned.has(w), `${w} must be import-banned in Stage D`).toBe(true);
    }
  });

  it("the fictional canonicalObjectWriter / teamMemberActions / ensureBuiltinAssistantRegistration export names are gone", () => {
    const names = ORG_WRITE_REGISTRY.map((r) => r.exportName);
    expect(names).not.toContain("canonicalObjectWriter");
    expect(names).not.toContain("teamMemberActions");
    expect(names).not.toContain("ensureBuiltinAssistantRegistration");
  });

  it("member-actions.ts rows carry the corrected storageReferences (teamMember only, no invitation)", () => {
    for (const name of ["addTeamMemberAction", "removeTeamMemberAction", "updateTeamMemberRoleAction"]) {
      const row = ORG_WRITE_REGISTRY.find((r) => r.exportName === name)!;
      expect(row.storageReferences).toEqual(["teamMember"]);
    }
  });
});

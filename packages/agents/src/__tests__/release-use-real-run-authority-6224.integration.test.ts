// red-first-expect: expected 'action_person_decision_unavailable' to be 'used'
/**
 * cinatra#6224 — A RUNNING AGENT USES UP A RELEASED PUBLISH DECISION WITH THE AUTHORITY A REAL RUN HOLDS.
 *
 * The authority is the one the transport and the passthrough route stamp on a run's frame (`mintRunWriteAuthorityForMcp`,
 * `verifyRunAuthority` over the run row): it holds `content.write` and `run.complete`, never `run.execute`. Every road
 * that uses a release up is driven with it on a real database: the call of a model step (the two steps the MCP boundary
 * takes), a call whose arguments the host fills from the decision, and the passthrough route's use of a release.
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided. Run with:
 *   CINATRA_TEST_DB_URL=postgres://user:pass@localhost:5432/db \
 *     pnpm --filter @cinatra-ai/agents test:integration release-use-real-run-authority
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";

import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { endPublishDecisionSuite } from "./__fixtures__/publish-decision-suite-teardown";

const TEST_SCHEMA = "cinatra_test_release_use_6224";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const PRIOR_SCHEMA = process.env.SUPABASE_SCHEMA;
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const S = `"${TEST_SCHEMA}"`;
const ORG = "org-6224";
const OTHER_ORG = "org-6224-other";
const ARCHIVED_ORG = "org-6224-archived";
const TOOL = "example_page_write";
const STEP = "publish_page";
/** Binding a run's source is the dispatch's write: its authority holds `run.execute` and not `content.write`. */
const dispatchOf = (orgId: string) => ({ orgId, can: (c: string) => c === "run.execute" || c === "run.complete" }) as never;

vi.mock("@/lib/authz/audit", () => ({ logAuditEvent: vi.fn(async () => undefined) }));

const FLOW = JSON.stringify({ component_type: "Flow", agentspec_version: "26.1.0", id: "flow", name: "flow",
  start_node: { $component_ref: "start" }, nodes: ["start", STEP, "end"].map((id) => ({ $component_ref: id })),
  control_flow_connections: [], data_flow_connections: [],
  $referenced_components: {
    start: { component_type: "StartNode", id: "start", name: "start" },
    [STEP]: { component_type: "ApiNode", id: STEP, name: STEP, url: "{{CINATRA_BASE_URL}}/api/llm-bridge", http_method: "POST", data: {},
      metadata: { cinatra: { publishes: true, tools: [TOOL] } } },
    end: { component_type: "EndNode", id: "end", name: "end" } } });
const OUTWARD = { subject: { artifactId: "itemId", representationRevisionId: "revisionId" }, bind: { fromRow: { heading: { input: "title" } }, revisionText: null } } as const;

type Run = { id: string; org: string; proof: Record<string, string>; decision: string; item: { itemId: string; revisionId: string } };

let admin: Client;
let serde: typeof import("../agent-run-serde");
let decisions: typeof import("../publish-decision-store");
let dbMod: typeof import("../db");
let host: typeof import("@/lib/extension-host-context");
let mint: typeof import("@/lib/org-write/run-authority-mint");
let context: typeof import("@cinatra-ai/mcp-server");

/** A running run with its bound flow, one item it made, and a publish card a person released. */
const rows = [{ label: "Title", input: "title" }, { label: "Page", kind: "artifacts", input: "pages" }] as const;
async function seedRun(org = ORG, source: "dispatch" | "template" | "unknown" | "park" = "dispatch"): Promise<Run> {
  const [id, ctx, attempt] = [`run-${randomUUID()}`, `ctx-${randomUUID()}`, randomUUID()];
  await admin.query(`INSERT INTO ${S}."agent_runs" (id, template_id, org_id, status, input_params, run_by, execution_attempt_id, a2a_context_id, execution_deadline_at)
    VALUES ($1, 'tpl-6224', $2, 'running', '{}', 'user-6224', $3, $4, now() + interval '1 hour')`, [id, org, attempt, ctx]);
  const policy = serde.createRunStepToolPolicy({ contextId: ctx, rawSource: FLOW });
  await serde.bindRunStepToolPolicy({ orgId: org, runId: id, executionAttemptId: attempt, policy, authority: dispatchOf(org) });
  const [itemId, revisionId, resourceId] = [`art-${randomUUID()}`, `rev-${randomUUID()}`, `res-${randomUUID()}`];
  await admin.query(`INSERT INTO ${S}."objects" (id, type, data, org_id) VALUES ($1, '@example/page:draft', '{}'::jsonb, $2)`, [itemId, org]);
  await admin.query(`INSERT INTO ${S}."resource" (id, org_id, kind, substance_key, mime, size_bytes, created_by, metadata)
    VALUES ($1, $2, 'blob', $3, 'text/plain', 1, NULL, '{}'::jsonb)`, [resourceId, org, `blob:${itemId}`]);
  await admin.query(`INSERT INTO ${S}."representation" (id, org_id, artifact_id, resource_id, revision, form, created_by_run_id)
    VALUES ($1, $2, $3, $4, 1, 'file', $5)`, [revisionId, org, itemId, resourceId, id]);
  const template = source === "template" ? await (await import("../store")).readAgentTemplateById("tpl-6224") : null;
  const { decision } = await decisions.insertParkedDecision({ orgId: org, runId: id, nodeId: STEP, gateTaskId: `task-${randomUUID()}`, a2aContextId: ctx,
    declaredRows: source === "unknown" ? null : source === "template" ? template?.publishRows?.[STEP] : rows,
    surfacedValues: { title: "A released title", pages: [{ artifactId: itemId, representationRevisionId: revisionId }] } });
  if (source !== "park") {
    await decisions.decide(decision.id, { from: "parked", to: "released", actor: "person-1" });
  }
  return { id, org, decision: decision.id, item: { itemId, revisionId }, proof: { contextId: ctx, stepId: STEP, executionAttemptId: attempt,
    sourceSha256: policy.sourceSha256, executedSourceSha256: policy.executedSourceSha256, declarationSourceSha256: policy.declarationSourceSha256 } };
}

const authorityOf = (run: Run) => mint.mintRunWriteAuthorityForMcp({ runId: run.id, orgId: run.org, executionAttemptId: run.proof.executionAttemptId! });

/** The three roads, each from the run's own frame: they use the release up, and answer the arguments the tool gets. */
const ROADS: Record<string, (run: Run, frame: object) => Promise<unknown>> = {
  "the call of a model step": async (_run, frame) => {
    await host.consumeOutwardRunAction(host.checkOutwardRunAction({ frame, toolName: TOOL, owner: OWNER, subject: null, args: {} }));
    return {};
  },
  "a call whose arguments the host fills": async (run, frame) => {
    const args = await host.prepareDeclaredRunToolArguments(TOOL, run.item, { outward: OUTWARD as never });
    await host.consumeOutwardRunAction(host.checkOutwardRunAction({ frame, toolName: TOOL, owner: OWNER, subject: OUTWARD.subject, args }));
    return args;
  },
  "the passthrough call": async (_run, _frame) => {
    await host.consumePassthroughOutwardCall(TOOL, {});
    return {};
  },
};
let OWNER: never;

/** Runs a road; answers "used", or the code the host refused it with. */
async function spend(road: string, run: Run, over: { authority?: unknown; frame?: object } = {}): Promise<{ answer: string; args?: unknown }> {
  const authority = "authority" in over ? over.authority : await authorityOf(run);
  const frame = { runId: run.id, orgId: run.org, userId: "user-6224", verifiedStepId: STEP, verifiedExecutedSource: run.proof,
    verifiedPublishDecisionId: run.decision, ...(authority ? { orgWriteAuthority: authority } : {}), ...over.frame };
  try {
    return { answer: "used", args: await context.mcpRequestContextStorage.run(frame as never, () => ROADS[road]!(run, frame)) };
  } catch (err) {
    const code = host.runActionRefusalClassCode(err);
    if (code === null) throw err;
    return { answer: code };
  }
}

const uses = async (run: Run) => (await admin.query(`SELECT gate_id FROM ${S}."artifact_review_action_consumptions" WHERE run_id = $1`, [run.id])).rowCount;

beforeAll(async () => {
  if (!HAS_DB) return;
  process.env.SUPABASE_SCHEMA = TEST_SCHEMA;
  admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS ${S} CASCADE`);
  await admin.query(`CREATE SCHEMA ${S}`);
  const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
  const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
  await replayStoreSchema(admin, buildCreateStoreSchemaQueries(TEST_SCHEMA), { additionalHeads: ["DO $$ "] });
  (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;
  for (const org of [ORG, OTHER_ORG, ARCHIVED_ORG]) {
    await admin.query(`INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now()) ON CONFLICT (id) DO NOTHING`, [org]);
    await admin.query(`UPDATE public."organization" SET "archivedAt" = NULL WHERE id = $1`, [org]);
  }
  await admin.query(`INSERT INTO ${S}.agent_templates
    (id, org_id, owner_level, owner_id, name, source_nl, compiled_plan, input_schema, approval_policy, package_name, publish_rows)
    VALUES ('tpl-6224', $1, 'organization', $1, 'seed', 'seed', '[]', '{}', '{}', '@example/page', $2)`,
    [ORG, JSON.stringify({ [STEP]: rows })]);
  serde = await import("../agent-run-serde");
  decisions = await import("../publish-decision-store");
  dbMod = await import("../db");
  host = await import("@/lib/extension-host-context");
  mint = await import("@/lib/org-write/run-authority-mint");
  context = await import("@cinatra-ai/mcp-server");
  const plan = await import("@cinatra-ai/mcp-server/capability-plan");
  OWNER = { kind: "host", packageName: plan.HOST_PRIMITIVE_OWNER_PACKAGE, version: plan.HOST_PRIMITIVE_RELEASE_VERSION } as never;
}, 120_000);

afterAll(async () => {
  if (!HAS_DB) return;
  await endPublishDecisionSuite({ pool: dbMod?.agentBuilderPool, admin, dropSchemaSql: `DROP SCHEMA IF EXISTS ${S} CASCADE`, priorSchema: PRIOR_SCHEMA });
});

describe.skipIf(!HAS_DB)("a running agent uses its release up with the authority a real run holds", () => {
  async function replace(run: Run) {
    await admin.query(`INSERT INTO ${S}."representation" (id, org_id, artifact_id, resource_id, revision, form)
      SELECT $1, org_id, artifact_id, resource_id, revision + 1, form FROM ${S}."representation" WHERE id = $2`,
      [`rev-${randomUUID()}`, run.item.revisionId]);
  }

  it.each(["call", "job"])("keeps the filed rows after template removal and refuses a replaced %s", async (path) => {
    const run = await seedRun(ORG, "template");
    await admin.query(`UPDATE ${S}.agent_templates SET publish_rows = '{}' WHERE id = 'tpl-6224'`);
    try {
      const job = { runId: run.id, orgId: ORG, publishDecisionId: run.decision };
      await host.assertJobCarriedDecision(job);
      await replace(run);
      if (path === "call") expect((await spend("the call of a model step", run)).answer).toBe("action_bound_item_not_drawn");
      else await expect(host.assertJobCarriedDecision(job)).rejects.toMatchObject({ code: "job_decision_not_released" });
      expect((await decisions.readDecisionForRunNode(run.id, STEP))?.declaredRows).toEqual(rows);
      expect(await uses(run)).toBe(0);
    } finally {
      await admin.query(`UPDATE ${S}.agent_templates SET publish_rows = $1 WHERE id = 'tpl-6224'`, [JSON.stringify({ [STEP]: rows })]);
    }
  });

  it.each(["Allow", "whole call", "item call"])("waits for the revision writer and refuses %s", async (path) => {
    const run = await seedRun(ORG, path === "Allow" ? "park" : "dispatch");
    const slot = globalThis as { __cinatraArtifactReviewGateSeam?: unknown };
    const previous = slot.__cinatraArtifactReviewGateSeam;
    let writing = false;
    try {
      let act: () => Promise<unknown>;
      if (path === "Allow") {
        const stop = (await decisions.readOpenDecisionForRun(run.id))!;
        await admin.query(`UPDATE ${S}.agent_runs SET status = 'pending_approval', a2a_task_id = $2 WHERE id = $1`,
          [run.id, stop.gateTaskId]);
        const { approvePublishDecision } = await import("../publish-decision-actions");
        vi.spyOn(await import("../wayflow-url"), "resolveWayflowUrl").mockReturnValue("http://wayflow.test");
        vi.spyOn(await import("@cinatra-ai/a2a"), "resolveLatestWayflowGateTaskId").mockResolvedValue(stop.gateTaskId);
        vi.spyOn(await import("@/lib/auth-session"), "resolveOrgRoleForUser").mockResolvedValue("member");
        vi.spyOn(serde, "assertAgentRunDispatchAuthorized").mockResolvedValue(undefined);
        const pause = await import("../run-pause-claim");
        vi.spyOn(pause, "claimPause").mockResolvedValue({ kind: "claimed", generation: 1, token: "token",
          expiresAt: new Date(Date.now() + 60000), previousLegEnded: true });
        vi.spyOn(pause, "releasePauseClaim").mockResolvedValue("released");
        slot.__cinatraArtifactReviewGateSeam = {
          hasPendingProducedReview: async () => false,
          listReviews: async () => [{ id: "review", status: "resolved", disposition: "approve", runGeneration: 0,
            fingerprint: "e".repeat(64), resolvedBy: "reviewer", successorGateId: null, createdAt: new Date() }],
        };
        act = () => approvePublishDecision({ runId: run.id, decisionId: run.decision, roleHints: { actorOrganizationId: ORG },
          actorContext: { actorType: "human", source: "ui", userId: "user-6224" } });
      } else {
        const road = path === "whole call" ? "the call of a model step" : "a call whose arguments the host fills";
        act = () => spend(road, run);
      }

      // The writer uses the suite client. The action runs on the application pool.
      await admin.query("BEGIN");
      writing = true;
      await admin.query("SELECT pg_advisory_xact_lock(hashtext($1))", [run.item.itemId]);
      await replace(run);
      let finished = false;
      const result = act().catch(error => error).finally(() => { finished = true; });
      await vi.waitFor(async () => {
        const waiting = await admin.query(`SELECT 1 FROM pg_locks WHERE locktype = 'advisory'
          AND NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`);
        expect(waiting.rowCount).toBe(1);
      }, { timeout: 5000 });
      expect(finished).toBe(false);
      await admin.query("COMMIT");
      writing = false;
      if (path === "Allow") {
        expect(await result).toMatchObject({ ok: false, code: "publish_decision_items_not_shown" });
        expect((await decisions.readOpenDecisionForRun(run.id))?.id).toBe(run.decision);
      } else {
        expect(await result).toMatchObject({ answer: "action_bound_item_not_drawn" });
      }
      expect(await uses(run)).toBe(0);
    } finally {
      if (writing) await admin.query("ROLLBACK");
      slot.__cinatraArtifactReviewGateSeam = previous;
      vi.restoreAllMocks();
    }
  }, 15000);

  // Pins decisionRevisionsCurrent's distinction between unknown and empty declarations.
  it("refuses a release with unknown rows", async () => {
    const run = await seedRun(ORG, "unknown");
    expect(await decisions.readDecisionOfRun(run.id, run.decision)).toBeNull();
    expect((await spend("the call of a model step", run)).answer).toBe("action_bound_item_not_drawn");
  });

  // Pins readRunDecisionItemsUsed's historical targets and consumedAt.
  it("reports the original item and use time after replacement", async () => {
    const { readRunDecisionItemsUsed } = await import("../run-action-decision-consumption");
    const run = await seedRun();
    expect((await spend("a call whose arguments the host fills", run)).answer).toBe("used");
    const result = await admin.query(`SELECT consumed_at FROM ${S}.artifact_review_action_consumptions WHERE run_id = $1`, [run.id]);
    await replace(run);
    expect((await readRunDecisionItemsUsed({ orgId: ORG, runId: run.id, stepId: STEP })).items).toEqual([
      { artifactId: run.item.itemId, representationRevisionId: run.item.revisionId, used: true,
        usedAt: result.rows[0].consumed_at.toISOString() },
    ]);
  });

  // Pins selection of the governing stop separately from the row and card revision predicates.
  it.each(["node", "latest", "open", "row", "card", "settled", "ended"])("reads a replaced stop for %s", async (reader) => {
    const run = await seedRun(ORG, "park");
    await replace(run);
    const decision = (await decisions.readDecisionForRunNode(run.id, STEP))!;
    const args = { run: { id: run.id, orgId: ORG }, decision, declared: rows };
    switch (reader) {
      case "node": expect(decision.id).toBe(run.decision); break;
      case "latest": expect((await decisions.readLatestDecisionForRun(run.id))?.id).toBe(run.decision); break;
      case "open": expect((await decisions.readOpenDecisionForRun(run.id))?.id).toBe(run.decision); break;
      case "row": expect((await decisions.publishRowItemsShown({ ...args, input: "pages" })).shown).toBe(false); break;
      case "card": expect((await decisions.publishDecisionItemsShown(args)).shown).toBe(false); break;
      case "settled":
        await decisions.decide(run.decision, { from: "parked", to: "declined", actor: "person-1" });
        expect((await decisions.listSettledWithWaitingRun(100)).map(d => d.id)).toContain(run.decision);
        break;
      case "ended":
        await admin.query(`UPDATE ${S}.agent_runs SET status = 'failed' WHERE id = $1`, [run.id]);
        expect((await decisions.listParkedOfEndedRuns(100)).map(d => d.id)).toContain(run.decision);
    }
  });

  // Pins the newest card, island row lookup, island target proof and governing step resolution.
  it.each(["card state", "island rows", "island subject", "governing step"])("reads %s after replacement", async (reader) => {
    const run = await seedRun(ORG, "park");
    const who = { actor: { actorType: "human" as const, source: "ui" as const, userId: "user-6224" }, roleHints: { actorOrganizationId: ORG } };
    const island = await import("../publish-decision-island-subject");
    const subject = () => island.readPublishDecisionIslandSubject({ runId: run.id, decisionId: run.decision, input: "pages", who });
    if (reader === "island subject") expect(await subject()).toMatchObject({ decided: false });
    await replace(run);
    if (reader === "island subject") expect(await subject()).toBeNull();
    if (reader === "island rows") expect(await island.readPublishDecisionIslandRows({ runId: run.id, who }))
      .toEqual({ decisionId: run.decision, inputs: ["pages"] });
    if (reader === "card state") {
      const record = await (await import("../store")).readAgentRunById(run.id);
      const { publishDecisionCardStateForRun } = await import("../publish-decision-card-core");
      expect(await publishDecisionCardStateForRun(record!, who)).toMatchObject({ state: "pending", decisionId: run.decision });
    }
    if (reader === "governing step") {
      const { readGoverningPublishDecision } = await import("../publish-decision-actions");
      expect((await readGoverningPublishDecision(run.id, STEP))?.id).toBe(run.decision);
    }
  });

  // Pins readUnusedReleasedDecisionId's first-call fields.
  it("keeps the unused decision name after replacement", async () => {
    const run = await seedRun();
    await replace(run);
    expect(await decisions.readUnusedReleasedDecisionId(run.id)).toBe(run.decision);
  });

  // Pins insertParkedDecision's existing stop lookup.
  it("keeps the recorded stop on redelivery after replacement", async () => {
    const run = await seedRun(ORG, "park");
    const stop = (await decisions.readOpenDecisionForRun(run.id))!;
    await replace(run);
    const again = await decisions.insertParkedDecision({ orgId: ORG, runId: run.id, nodeId: STEP,
      gateTaskId: stop.gateTaskId, a2aContextId: stop.a2aContextId, declaredRows: [], surfacedValues: {} });
    expect(again.decision).toMatchObject({ id: run.decision, declaredRows: rows, surfacedValues: stop.surfacedValues });
  });

  // Pins assertBoundItemDrawn at consumption after a successful argument read.
  it("refuses an item replaced between fill and use", async () => {
    const run = await seedRun();
    const frame = { runId: run.id, orgId: run.org, userId: "user-6224", verifiedStepId: STEP, verifiedExecutedSource: run.proof,
      verifiedPublishDecisionId: run.decision, orgWriteAuthority: await authorityOf(run) };
    await context.mcpRequestContextStorage.run(frame as never, async () => {
      const args = await host.prepareDeclaredRunToolArguments(TOOL, run.item, { outward: OUTWARD as never });
      await replace(run);
      const checked = host.checkOutwardRunAction({ frame, toolName: TOOL, owner: OWNER, subject: OUTWARD.subject, args });
      await expect(host.consumeOutwardRunAction(checked)).rejects.toMatchObject({ code: "action_bound_item_not_drawn" });
    });
    expect(await uses(run)).toBe(0);
  });

  // Pins the numeric successor predicate and the subjectless consumption check.
  it.each(Object.keys(ROADS))("refuses a replaced release without consumption on %s", async (road) => {
    const run = await seedRun();
    await replace(run);
    expect((await spend(road, run)).answer).toBe("action_bound_item_not_drawn");
    expect(await uses(run)).toBe(0);
  });

  // Pins the locked revision read for a queued job's decision.
  it("checks a carried release again when the job acts", async () => {
    const run = await seedRun();
    const job = { runId: run.id, orgId: run.org, publishDecisionId: run.decision };
    await host.assertJobCarriedDecision(job);
    await replace(run);
    await expect(host.assertJobCarriedDecision(job)).rejects.toMatchObject({ code: "job_decision_not_released" });
    expect(await uses(run)).toBe(0);
  });

  it("the call of a model step: once", async () => {
    const run = await seedRun();
    expect((await spend("the call of a model step", run)).answer).toBe("used");
    expect(await uses(run)).toBe(1);
    expect((await spend("the call of a model step", run)).answer).toBe("action_person_decision_already_consumed");
    expect(await uses(run)).toBe(1);
  });

  it("a call whose arguments the host fills: once for the item, with the released value", async () => {
    const run = await seedRun();
    const road = "a call whose arguments the host fills";
    const first = await spend(road, run);
    expect(first.answer).toBe("used");
    expect(first.args).toEqual({ ...run.item, heading: "A released title" });
    expect(await uses(run)).toBe(1);
    expect((await spend(road, run)).answer).toBe("action_bound_item_already_consumed");
  });

  it("the passthrough call: once", async () => {
    const run = await seedRun();
    expect((await spend("the passthrough call", run)).answer).toBe("used");
    expect((await spend("the passthrough call", run)).answer).toBe("action_person_decision_already_consumed");
    expect(await uses(run)).toBe(1);
  });
});

describe.skipIf(!HAS_DB)("what stays refused, on every road, and uses nothing up", () => {
  // red-first-pin: a run's authority still holds no run.execute
  it("a run's authority still holds no run.execute", async () => {
    const authority = await authorityOf(await seedRun());
    expect(["content.write", "run.complete", "run.execute"].map((c) => authority!.can(c as never))).toEqual([true, true, false]);
  });

  // red-first-pin: a run that is not live
  it("a run that is not live", async () => {
    for (const road of Object.keys(ROADS)) {
      for (const change of ["status = 'stopped'", "status = 'completed'", "execution_deadline_at = now() - interval '1 minute'"]) {
        const run = await seedRun();
        const before = await authorityOf(run);
        await admin.query(`UPDATE ${S}."agent_runs" SET ${change} WHERE id = $1`, [run.id]);
        // No authority is made for it any more; one made before the run ended does not help a run that ended.
        expect(await authorityOf(run), change).toBeUndefined();
        expect((await spend(road, run)).answer, `${road}: ${change}`).not.toBe("used");
        if (change.startsWith("status")) expect((await spend(road, run, { authority: before })).answer, `${road}: ${change}`).not.toBe("used");
        expect(await uses(run)).toBe(0);
      }
    }
  });

  it("an authority made before the run's deadline uses nothing up after it, and is used before it", async () => {
    for (const road of Object.keys(ROADS)) {
      const [late, inTime] = [await seedRun(), await seedRun()];
      const [lateAuthority, inTimeAuthority] = [await authorityOf(late), await authorityOf(inTime)];
      expect(inTimeAuthority, road).toBeDefined();
      expect((await spend(road, inTime, { authority: inTimeAuthority })).answer, road).toBe("used");
      // The row still reads running; only its attempt's deadline has passed since the authority was made.
      await admin.query(`UPDATE ${S}."agent_runs" SET execution_deadline_at = now() - interval '1 second' WHERE id = $1`, [late.id]);
      // red-first-expect: expected 'used' to be 'action_run_source_stale'
      expect((await spend(road, late, { authority: lateAuthority })).answer, road).toBe("action_run_source_stale");
      expect(await uses(late)).toBe(0);
    }
  });

  it("the database's clock decides the deadline, whatever the app's clock says", async () => {
    for (const road of Object.keys(ROADS)) {
      const [late, inTime] = [await seedRun(), await seedRun()];
      const [lateAuthority, inTimeAuthority] = [await authorityOf(late), await authorityOf(inTime)];
      await admin.query(`UPDATE ${S}."agent_runs" SET execution_deadline_at = now() - interval '1 second' WHERE id = $1`, [late.id]);
      const real = Date.now();
      try {
        // The app's clock two hours behind the database: the deadline has still passed.
        vi.useFakeTimers({ toFake: ["Date"], now: real - 7_200_000 });
        // red-first-expect: expected 'used' to be 'action_run_source_stale'
        expect((await spend(road, late, { authority: lateAuthority })).answer, road).toBe("action_run_source_stale");
        // Two hours ahead: a call one hour before the deadline is still in time.
        vi.setSystemTime(real + 7_200_000);
        expect((await spend(road, inTime, { authority: inTimeAuthority })).answer, road).toBe("used");
      } finally {
        vi.useRealTimers();
      }
      expect([await uses(late), await uses(inTime)]).toEqual([0, 1]);
    }
  });

  // red-first-pin: a run of another organization, and another run's authority
  it("a run of another organization, and another run's authority", async () => {
    for (const road of Object.keys(ROADS)) {
      const [run, other, foreign] = [await seedRun(), await seedRun(), await seedRun(OTHER_ORG)];
      for (const [from, frame] of [[foreign, {}], [foreign, { orgId: OTHER_ORG }], [other, {}]] as const) {
        expect((await spend(road, run, { authority: await authorityOf(from), frame })).answer, road).not.toBe("used");
      }
      expect(await uses(run)).toBe(0);
    }
  });

  // red-first-pin: a run of an archived organization
  it("a run of an archived organization", async () => {
    const runs = await Promise.all(Object.keys(ROADS).map(async (road) => ({ road, run: await seedRun(ARCHIVED_ORG) })));
    await admin.query(`UPDATE public."organization" SET "archivedAt" = now() WHERE id = $1`, [ARCHIVED_ORG]);
    for (const { road, run } of runs) {
      expect((await spend(road, run)).answer, road).toBe("action_person_decision_unavailable");
      expect(await uses(run)).toBe(0);
    }
  });
});

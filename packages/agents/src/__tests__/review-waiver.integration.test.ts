/**
 * cinatra#6436: a person waives the review of an agent's artifacts for the scope the run belongs to. REAL store, real
 * DDL, the real sweep and the real access rules: a produced artifact is asked or not asked, and the run's record says so.
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided. Run with:
 *   CINATRA_TEST_DB_URL=postgres://... pnpm --filter @cinatra-ai/agents test:integration review-waiver
 */
import { createHash, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Client } from "pg";

import { LIFECYCLE_REVIEW_ORCHESTRATION_ENV } from "@/lib/lifecycle/lifecycle-activation";
import { autoReviewTaskId } from "@/lib/lifecycle/lifecycle-orchestration";
import { producedEventId } from "@/lib/lifecycle/lifecycle-produced-event";
import { __clearSuggestionProjectorsForTest, registerSuggestionProjector } from "@/lib/lifecycle/suggestion-projector-registry";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const TEST_SCHEMA = "cinatra_test_review_waiver_6436";
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
const T = (table: string) => `"${TEST_SCHEMA}"."${table}"`;
const ORG = "org-1";
const NOTE = "made-up-note";
const TABLE = "made-up-table";

let outbox: typeof import("../lifecycle-produced-outbox-store");
let policy: typeof import("../lifecycle-policy-store");
let orch: typeof import("../lifecycle-review-orchestration-store");
let declared: typeof import("../lifecycle-declared-review-store");
let waivers: typeof import("../review-waiver-store");
let dbMod: typeof import("../db");
const query = (text: string, values: unknown[] = []) => dbMod.agentBuilderPool.query(text, values);

type Anchor = { v: 1; kind: "user" | "team" | "project" | "organization"; id: string } | { v: 1; kind: "workspace" };
const TEAM: Anchor = { v: 1, kind: "team", id: "team-1" };
const flow = (instruction: string, packageVersion = "1.0.0") =>
  JSON.stringify({ nodes: [{ id: "write", system_prompt: instruction }], metadata: { cinatra: { packageVersion, type: "flow" } } });

/** A run of a made-up agent, bound to the flow it executes. */
async function run(over: { agent?: string; anchor?: Anchor | null; owner?: string; source?: string | null; parentRunId?: string; projectId?: string } = {}) {
  const id = `run-${randomUUID()}`;
  const agent = over.agent ?? "@made-up/writer-agent";
  await query(
    `INSERT INTO ${T("agent_templates")} (id, name, source_nl, compiled_plan, input_schema, approval_policy, package_name)
     VALUES ($1, $1, '', '[]', '{}', '{}', $1) ON CONFLICT DO NOTHING`,
    [agent],
  );
  await query(
    `INSERT INTO ${T("agent_runs")} (id, template_id, org_id, status, input_params, run_by, launch_scope_anchor, parent_run_id, project_id)
     VALUES ($1, $2, $3, 'running', '{}', $4, $5::jsonb, $6, $7)`,
    [id, agent, ORG, over.owner ?? "ann", over.anchor === null ? null : JSON.stringify(over.anchor ?? { v: 1, kind: "user", id: over.owner ?? "ann" }), over.parentRunId ?? null, over.projectId ?? null],
  );
  const source = over.source === undefined ? flow("Write a note.") : over.source;
  if (source !== null) {
    await query(`INSERT INTO ${T("agent_run_outward_action_policies")} (run_id, org_id, execution_attempt_id, policy) VALUES ($1, $2, 'attempt', $3::jsonb)`, [
      id,
      ORG,
      JSON.stringify({ source, declarationSourceSha256: createHash("sha256").update(source).digest("hex") }),
    ]);
  }
  return id;
}

/** The run writes one artifact, and the sweep decides its review. */
async function write(runId: string, type = NOTE, destinationClass: "none" | "external_publish" = "none", of?: string) {
  const artifactId = of ?? `art-${randomUUID()}`;
  const representationRevisionId = `rev-${randomUUID()}`;
  await query(`INSERT INTO ${T("objects")} (id, type, data, org_id) VALUES ($1, $2, '{}'::jsonb, $3) ON CONFLICT DO NOTHING`, [artifactId, type, ORG]);
  const eventId = producedEventId(artifactId, representationRevisionId);
  await outbox.emitArtifactProduced(
    {
      eventId,
      orgId: ORG,
      artifactId,
      representationRevisionId,
      eventKind: "artifact_produced",
      emitter: "createSemanticArtifact",
      producerRunId: runId,
      producerAgentId: null,
      originKind: "agent_produced",
      destinationClass,
      continuationMode: "async_effects_gated",
      continuationAddress: null,
    },
    dbMod.db,
  );
  await orch.sweepReviewOrchestration();
  const task = autoReviewTaskId(eventId);
  const gate = await query(`SELECT id FROM ${T("artifact_review_gates")} WHERE run_id = $1 AND review_task_id = $2`, [runId, task]);
  return { runId, artifactId, representationRevisionId, task, gateId: gate.rows[0]?.id as string | undefined, asked: gate.rows.length === 1 };
}

const approve = (gateId: string, by: string | null = "ann", disposition = "approve") =>
  query(`UPDATE ${T("artifact_review_gates")} SET status='resolved', disposition=$3, fingerprint=$4, resolved_by=$2, resolved_at=now() WHERE id=$1`, [
    gateId,
    by,
    disposition,
    createHash("sha256").update(gateId).digest("hex"),
  ]);

/** What a waiver did for this artifact, as recorded. */
const recorded = async (of: { artifactId: string }) =>
  (await query(`SELECT outcome FROM ${T("artifact_review_waiver_records")} WHERE artifact_id = $1 ORDER BY outcome`, [of.artifactId])).rows.map((r) => r.outcome);

/** Refuse one write until the returned function is called, as a database that fails there would. */
async function refuse(table: string, when: string) {
  await query(`CREATE OR REPLACE FUNCTION ${T("refuse_write")}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused for the test'; END $$`);
  await query(`CREATE TRIGGER refuse_write BEFORE INSERT OR UPDATE ON ${T(table)} FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION ${T("refuse_write")}()`);
  return () => query(`DROP TRIGGER refuse_write ON ${T(table)}`);
}

const requireReview = () =>
  policy.upsertLifecyclePolicyRule({ orgId: ORG, checkpoint: "review", artifactType: NOTE, destinationClass: "none", originKind: "agent_produced", bound: "required" });

const person = (userId: string, roleHints: Record<string, unknown> = {}) => ({
  actor: { actorType: "human" as const, userId, source: "ui" as const },
  orgId: ORG,
  roleHints: { orgRole: "member" as const, teamIds: [], projectGrants: [], ...roleHints },
});
const ANN = person("ann");
const inTeam = (userId: string) => person(userId, { teamIds: ["team-1"] });

async function give(from: { runId: string; task: string; artifactId: string }, grain: "agent-and-type" | "type" | "agent", by = ANN) {
  return waivers.giveReviewWaiver({ person: by, runId: from.runId, reviewTaskId: from.task, artifactId: from.artifactId, grain });
}
/** Ann runs the agent once and waives what she sees. */
async function waived(grain: "agent-and-type" | "type" | "agent", over: Parameters<typeof run>[0] = {}, by = ANN) {
  const first = await write(await run(over));
  expect(first.asked).toBe(true);
  const given = await give(first, grain, by);
  if (!given.ok) throw new Error(given.reason);
  return given.waiver;
}

beforeAll(async () => {
  if (!HAS_DB) return;
  process.env.SUPABASE_SCHEMA = TEST_SCHEMA;
  const admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`);
  await admin.query(`CREATE SCHEMA "${TEST_SCHEMA}"`);
  const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
  const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
  await replayStoreSchema(admin, buildCreateStoreSchemaQueries(TEST_SCHEMA));
  await admin.end();
  (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;
  outbox = await import("../lifecycle-produced-outbox-store");
  policy = await import("../lifecycle-policy-store");
  orch = await import("../lifecycle-review-orchestration-store");
  declared = await import("../lifecycle-declared-review-store");
  dbMod = await import("../db");
  waivers = await import("../review-waiver-store");
}, 90_000);

beforeEach(async () => {
  if (!HAS_DB) return;
  process.env[LIFECYCLE_REVIEW_ORCHESTRATION_ENV] = "on";
  await query(`TRUNCATE ${T("artifact_review_waiver_records")}, ${T("artifact_review_waivers")}, ${T("lifecycle_policy_rules")}`);
});
afterEach(() => __clearSuggestionProjectorsForTest());

afterAll(async () => {
  if (!HAS_DB) return;
  delete process.env[LIFECYCLE_REVIEW_ORCHESTRATION_ENV];
  await dbMod?.agentBuilderPool?.end().catch(() => {});
  const admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`).catch(() => {});
  await admin.end().catch(() => {});
  delete (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized;
});

describe.skipIf(!HAS_DB)("cinatra#6436: a waiver in force", () => {
  it("for an agent and a type: that artifact is not asked and is listed as not reviewed, with who gave the waiver and when", async () => {
    const waiver = await waived("agent-and-type");
    const next = await write(await run());
    expect(next.asked).toBe(false);

    const [entry] = await policy.readReviewsNotAskedForRun(next.runId);
    expect(entry).toEqual({
      artifactId: next.artifactId,
      representationRevisionId: next.representationRevisionId,
      waiverId: waiver.id,
      scopeKind: "user",
      scopeId: "ann",
      givenBy: "ann",
      givenAt: waiver.givenAt,
    });
    const [decision] = await policy.readLifecycleDecisionsForRun(next.runId);
    expect(decision).toMatchObject({ outcome: "skipped", decidedBy: "waiver", reasonStale: false, waiver: { givenBy: "ann" } });

    expect((await write(await run({ agent: "@made-up/other-agent" }))).asked).toBe(true);
    expect((await write(await run(), TABLE)).asked).toBe(true);
  });

  it("for a type: every agent's artifact of it, no other type", async () => {
    await waived("type");
    expect((await write(await run({ agent: "@made-up/other-agent" }))).asked).toBe(false);
    expect((await write(await run(), TABLE)).asked).toBe(true);
  });

  it("for an agent: whatever it writes, no other agent", async () => {
    await waived("agent");
    expect((await write(await run(), TABLE)).asked).toBe(false);
    expect((await write(await run({ agent: "@made-up/other-agent" }))).asked).toBe(true);
  });

  it("several artifacts of one run: each is decided for itself", async () => {
    await waived("agent-and-type");
    const runId = await run();
    process.env[LIFECYCLE_REVIEW_ORCHESTRATION_ENV] = "off";
    const note = await write(runId);
    const table = await write(runId, TABLE);
    process.env[LIFECYCLE_REVIEW_ORCHESTRATION_ENV] = "on";
    await orch.sweepReviewOrchestration();
    const gates = await query(`SELECT pinned_targets FROM ${T("artifact_review_gates")} WHERE run_id = $1`, [runId]);
    expect(gates.rows.map((r) => r.pinned_targets[0].artifactId)).toEqual([table.artifactId]);
    expect((await policy.readReviewsNotAskedForRun(runId)).map((r) => r.artifactId)).toEqual([note.artifactId]);
  });

  it("a declared review step passes, and its artifact is listed once", async () => {
    await waived("agent-and-type");
    const runId = await run();
    const next = await write(runId, NOTE);
    const request = {
      orgId: ORG,
      templateId: null,
      packageVersion: null,
      waivableRunId: runId,
      targets: [{ artifactId: next.artifactId, representationRevisionId: next.representationRevisionId }],
    };
    expect(await declared.decideDeclaredReviewForGate(request)).toMatchObject({ review: false, waived: true });
    expect(await policy.readReviewsNotAskedForRun(runId)).toHaveLength(1);
  });

  it("an organization rule that requires the review wins", async () => {
    await waived("agent-and-type");
    await policy.upsertLifecyclePolicyRule({ orgId: ORG, checkpoint: "review", artifactType: NOTE, destinationClass: "none", originKind: "agent_produced", bound: "required" });
    const next = await write(await run());
    expect(next.asked).toBe(true);
    expect(await policy.readReviewsNotAskedForRun(next.runId)).toEqual([]);
  });

  it("what leaves the instance is asked", async () => {
    await waived("agent-and-type");
    expect((await write(await run(), NOTE, "external_publish")).asked).toBe(true);
  });

  it("an artifact this run already has under review stays there until a person approved it", async () => {
    const first = await write(await run());
    await give(first, "agent-and-type");
    const later = { orgId: ORG, runId: first.runId, artifactId: first.artifactId, representationRevisionId: "rev-later", artifactType: NOTE };
    expect(await waivers.takeReviewWaiverInForce(later)).toBeNull();
    await approve(first.gateId!);
    expect(await waivers.takeReviewWaiverInForce({ ...later, representationRevisionId: first.representationRevisionId })).toBeNull();
    expect(await waivers.takeReviewWaiverInForce(later)).not.toBeNull();
  });
});

describe.skipIf(!HAS_DB)("cinatra#6436: a waiver reaches the scope it was given in, and no other", () => {
  it("a personal waiver binds that person", async () => {
    await waived("type");
    expect((await write(await run({ owner: "ben" }))).asked).toBe(true);
    expect((await write(await run({ anchor: TEAM }))).asked).toBe(true);
  });

  it("a team's waiver binds everyone in the team, and not the giver's own scope", async () => {
    await waived("type", { anchor: TEAM }, inTeam("ann"));
    expect((await write(await run({ owner: "ben", anchor: TEAM }))).asked).toBe(false);
    expect((await write(await run({ anchor: { v: 1, kind: "team", id: "team-2" } }))).asked).toBe(true);
    expect((await write(await run())).asked).toBe(true);
  });

  it("a run without a recorded scope belongs where its parent run does, else to its project, else to its person", async () => {
    const parent = await run({ anchor: TEAM });
    await waived("type", { anchor: TEAM }, inTeam("ann"));
    expect((await write(await run({ anchor: null, parentRunId: parent }))).asked).toBe(false);
    expect((await write(await run({ anchor: null }))).asked).toBe(true);
    await waived("type");
    expect((await write(await run({ anchor: null }))).asked).toBe(false);
    expect((await write(await run({ anchor: null, projectId: "project-1" }))).asked).toBe(true);
  });

  it("a recorded scope that cannot be read has no waiver", async () => {
    await waived("type");
    expect((await write(await run({ anchor: { v: 2, kind: "user", id: "ann" } as never }))).asked).toBe(true);
  });
});

describe.skipIf(!HAS_DB)("cinatra#6436: a waiver that does not hold", () => {
  const CHANGED = flow("Write a longer note.");

  it("a changed agent is asked once: after a person approved, it is not asked again", async () => {
    await waived("agent-and-type");
    expect((await write(await run({ source: flow("Write a note.", "1.0.1") }))).asked).toBe(false); // the version alone is no change

    const again = await write(await run({ source: CHANGED }));
    expect(again.asked).toBe(true);
    expect((await write(await run({ source: CHANGED }))).asked).toBe(true); // not answered yet
    await approve(again.gateId!, null);
    expect((await write(await run({ source: CHANGED }))).asked).toBe(true); // not a person
    await approve(again.gateId!, "ann", "reject");
    expect((await write(await run({ source: CHANGED }))).asked).toBe(true); // not approved
    await approve(again.gateId!);
    expect((await write(await run({ source: CHANGED }))).asked).toBe(false);
    expect((await write(await run({ source: flow("Something else.") }))).asked).toBe(true); // the next change
  });

  it("only the review that was asked for the change counts, not an earlier approval in the same run", async () => {
    await waived("agent-and-type");
    const runId = await run({ source: CHANGED });
    await requireReview();
    const first = await write(runId);
    await approve(first.gateId!); // asked by the organization's rule, not for the change
    await query(`TRUNCATE ${T("lifecycle_policy_rules")}`);

    const second = await write(runId, NOTE, "none", first.artifactId);
    expect(second.asked).toBe(true);
    expect((await write(await run({ source: CHANGED }))).asked).toBe(true); // nobody approved the second yet
    await approve(second.gateId!);
    expect((await write(await run({ source: CHANGED }))).asked).toBe(false);
  });

  it("the review asked for the change may be approved on the work that was corrected after it", async () => {
    await waived("agent-and-type");
    const again = await write(await run({ source: CHANGED }));
    await approve(again.gateId!, "ann", "changes_requested");
    const successor = `gate-${randomUUID()}`;
    await query(
      `INSERT INTO ${T("artifact_review_gates")} (id, run_id, org_id, review_task_id, pinned_targets) VALUES ($1, $2, $3, $1, $4::jsonb)`,
      [successor, again.runId, ORG, JSON.stringify([{ artifactId: again.artifactId, representationRevisionId: "rev-corrected" }])],
    );
    await query(
      `INSERT INTO ${T("lifecycle_repair")} (id, lineage_id, gate_id, org_id, base_artifact_id, base_representation_revision_id, expected_base_revision_id,
         findings, continuation_mode, attempt, route, status, successor_gate_id, idempotency_key)
       VALUES ($1, $1, $2, $3, $4, $5, $5, '[]', 'async_effects_gated', 1, 'producer_repair', 'repaired', $6, $1)`,
      [`repair-${successor}`, again.gateId, ORG, again.artifactId, again.representationRevisionId, successor],
    );
    expect((await write(await run({ source: CHANGED }))).asked).toBe(true); // the corrected work is not approved yet
    await approve(successor);
    expect((await write(await run({ source: CHANGED }))).asked).toBe(false);
  });

  it("a changed agent whose type is waived as well is not asked, and only that is recorded", async () => {
    await waived("agent");
    const other = await write(await run({ agent: "@made-up/other-agent" }));
    expect((await give(other, "type")).ok).toBe(true);
    const next = await write(await run({ source: CHANGED }));
    expect(next.asked).toBe(false);
    expect(await recorded(next)).toEqual(["not_reviewed"]);
  });

  it("a waiver for a type names no agent, so a changed agent is not asked", async () => {
    await waived("type");
    expect((await write(await run({ source: CHANGED }))).asked).toBe(false);
  });

  it("an agent whose flow cannot be read is asked", async () => {
    await waived("agent");
    expect((await write(await run({ source: null }))).asked).toBe(true);
  });

  it.each([
    ["finds a problem", { projection: { includedFields: { body: "a  \n" }, excludedFields: [] }, authzDecision: "authorized" }],
    ["may not read the artifact", { projection: { includedFields: {}, excludedFields: ["body"] }, authzDecision: "denied" }],
    ["fails", null],
  ] as const)("the automatic check %s: that artifact is asked", async (_name, answer) => {
    await waived("agent-and-type");
    registerSuggestionProjector({
      typeId: NOTE,
      projectorId: "made-up#check",
      create: () => async () => {
        if (!answer) throw new Error("no answer");
        return structuredClone(answer) as never;
      },
    });
    expect((await write(await run())).asked).toBe(true);
    registerSuggestionProjector({
      typeId: NOTE,
      projectorId: "made-up#check",
      create: () => async () => ({ projection: { includedFields: { body: "a" }, excludedFields: [] }, authzDecision: "authorized" }) as never,
    });
    expect((await write(await run())).asked).toBe(false);
  });

  it("taken back: asked again, and what was not reviewed stays listed", async () => {
    const waiver = await waived("agent-and-type");
    const skipped = await write(await run());
    expect(await waivers.takeBackReviewWaiver({ person: ANN, waiverId: waiver.id })).toBe(true);
    expect((await write(await run())).asked).toBe(true);
    expect(await policy.readReviewsNotAskedForRun(skipped.runId)).toMatchObject([{ waiverId: waiver.id, givenBy: "ann" }]);
  });

  it("a store that fails asks the review", async () => {
    await waived("agent-and-type");
    await query(`ALTER TABLE ${T("artifact_review_waiver_records")} RENAME TO away`);
    try {
      expect((await write(await run())).asked).toBe(true);
    } finally {
      await query(`ALTER TABLE ${T("away")} RENAME TO artifact_review_waiver_records`);
    }
  });
});

describe.skipIf(!HAS_DB)("cinatra#6436: the record says what happened, after a failure too", () => {
  it.each([false, true])("settling the event fails: nothing says it was not reviewed (several artifacts: %s)", async (several) => {
    const waiver = await waived("agent-and-type");
    const runId = await run();
    if (several) {
      process.env[LIFECYCLE_REVIEW_ORCHESTRATION_ENV] = "off";
      await write(runId, TABLE);
      process.env[LIFECYCLE_REVIEW_ORCHESTRATION_ENV] = "on";
    }
    const accept = await refuse("artifact_produced_outbox", "NEW.status = 'processed'");
    const next = await write(runId).finally(accept);
    expect(await policy.readReviewsNotAskedForRun(runId)).toEqual([]);
    expect(await recorded(next)).toEqual([]);

    await waivers.takeBackReviewWaiver({ person: ANN, waiverId: waiver.id });
    await orch.sweepReviewOrchestration();
    const gates = await query(`SELECT 1 FROM ${T("artifact_review_gates")} WHERE run_id = $1 AND review_task_id = $2`, [runId, next.task]);
    expect(gates.rows).toHaveLength(1);
    expect(await policy.readReviewsNotAskedForRun(runId)).toEqual([]);
  });

  it("opening the review fails: nothing says it was asked, and a later pass opens it with its record", async () => {
    await waived("agent-and-type");
    const runId = await run({ source: flow("Write a longer note.") });
    const accept = await refuse("artifact_review_gates", "NEW.status = 'pending'");
    const next = await write(runId).finally(accept);
    expect(next.asked).toBe(false);
    expect(await recorded(next)).toEqual([]);
    await orch.sweepReviewOrchestration();
    expect(await recorded(next)).toEqual(["asked_agent_changed"]);
  });

  it("recording why it is asked fails: the review opens all the same", async () => {
    await waived("agent-and-type");
    const accept = await refuse("artifact_review_waiver_records", "true");
    const next = await write(await run({ source: flow("Write a longer note.") })).finally(accept);
    expect(next.asked).toBe(true);
    expect(await recorded(next)).toEqual([]);
  });

  it("asked again for the same revision, the later decision is the one on record", async () => {
    await waived("agent-and-type");
    const runId = await run({ source: flow("Write a longer note.") });
    const question = { orgId: ORG, runId, artifactId: "artifact-a", representationRevisionId: "revision-a", artifactType: NOTE };
    expect(await waivers.takeReviewWaiverInForce(question)).toBeNull();
    expect(await recorded(question)).toEqual(["asked_agent_changed"]);
    const other = await write(await run({ agent: "@made-up/other-agent" }));
    expect((await give(other, "type")).ok).toBe(true);
    expect(await waivers.takeReviewWaiverInForce(question)).not.toBeNull();
    expect(await recorded(question)).toEqual(["not_reviewed"]);
  });

  it("a revision a review opened for after all is not listed as not reviewed", async () => {
    await waived("agent-and-type");
    const skipped = await write(await run());
    expect(await policy.readReviewsNotAskedForRun(skipped.runId)).toHaveLength(1);
    await query(
      `INSERT INTO ${T("artifact_review_gates")} (id, run_id, org_id, review_task_id, pinned_targets) VALUES ($1, $2, $3, 'wayflow-later', $4::jsonb)`,
      [`gate-${randomUUID()}`, skipped.runId, ORG, JSON.stringify([{ artifactId: skipped.artifactId, representationRevisionId: skipped.representationRevisionId }])],
    );
    expect(await policy.readReviewsNotAskedForRun(skipped.runId)).toEqual([]);
  });
});

describe.skipIf(!HAS_DB)("cinatra#6436: who may give, list and take back", () => {
  const ANN_SCOPE = { scopeKind: "user" as const, scopeId: "ann" };
  const TEAM_SCOPE = { scopeKind: "team" as const, scopeId: "team-1" };

  it("a personal waiver is that person's alone, whatever role another holds", async () => {
    const review = await write(await run());
    const admin = person("admin", { platformRole: "platform_admin", orgRole: "org_owner" });
    expect(await give(review, "type", admin)).toEqual({ ok: false, reason: "forbidden" });
    const given = await give(review, "type");
    expect(given.ok).toBe(true);
    if (!given.ok) return;
    expect(await waivers.listReviewWaivers({ person: admin, scope: ANN_SCOPE })).toBeNull();
    expect(await waivers.takeBackReviewWaiver({ person: admin, waiverId: given.waiver.id })).toBe(false);
    expect(await waivers.listReviewWaivers({ person: ANN, scope: ANN_SCOPE })).toEqual([given.waiver]);
  });

  it("in a team: who is in it and may decide that review gives; anyone in it lists and takes back", async () => {
    const review = await write(await run({ anchor: TEAM }));
    expect(await give(review, "type", ANN)).toEqual({ ok: false, reason: "forbidden" }); // may decide, not in the team
    expect(await give(review, "type", inTeam("ben"))).toEqual({ ok: false, reason: "forbidden" }); // in the team, may not decide
    const given = await give(review, "type", inTeam("ann"));
    expect(given.ok).toBe(true);
    if (!given.ok) return;
    expect(await waivers.listReviewWaivers({ person: person("ben"), scope: TEAM_SCOPE })).toBeNull();
    expect(await waivers.listReviewWaivers({ person: inTeam("ben"), scope: TEAM_SCOPE })).toEqual([given.waiver]);
    expect(await waivers.takeBackReviewWaiver({ person: person("ben"), waiverId: given.waiver.id })).toBe(false);
    expect(await waivers.takeBackReviewWaiver({ person: inTeam("ben"), waiverId: given.waiver.id })).toBe(true);
    expect(await waivers.takeBackReviewWaiver({ person: inTeam("ben"), waiverId: given.waiver.id })).toBe(false);
  });

  it("only a person gives, from an open review of their organization that holds the artifact", async () => {
    const review = await write(await run());
    const agent = { ...ANN, actor: { ...ANN.actor, actorType: "model" as const, source: "mcp" as const } };
    expect(await give(review, "type", agent as never)).toEqual({ ok: false, reason: "forbidden" });
    expect(await give(review, "type", { ...ANN, orgId: "org-2" })).toEqual({ ok: false, reason: "not-found" });
    expect(await give({ ...review, artifactId: "another" }, "type")).toEqual({ ok: false, reason: "not-found" });
    await approve(review.gateId!);
    expect(await give(review, "type")).toEqual({ ok: false, reason: "not-found" });
  });

  it("given twice it is one waiver; given again for a changed agent it is a new one", async () => {
    const reviews = [await write(await run()), await write(await run())];
    const [given, twice] = [await give(reviews[0]!, "agent"), await give(reviews[1]!, "agent")];
    if (!given.ok) throw new Error(given.reason);
    expect(twice).toEqual(given);
    const first = given.waiver;
    const changed = await write(await run({ source: flow("Changed.") }));
    const again = await give(changed, "agent");
    expect(again.ok && again.waiver.id).not.toBe(first.id);
    expect(await waivers.listReviewWaivers({ person: ANN, scope: ANN_SCOPE })).toEqual(again.ok ? [again.waiver] : []);
    expect((await write(await run({ source: flow("Changed.") }))).asked).toBe(false);
  });

  it("an agent whose flow cannot be read can be waived by type only", async () => {
    const review = await write(await run({ source: null }));
    expect(await give(review, "agent")).toEqual({ ok: false, reason: "agent-unreadable" });
    expect((await give(review, "type")).ok).toBe(true);
  });
});

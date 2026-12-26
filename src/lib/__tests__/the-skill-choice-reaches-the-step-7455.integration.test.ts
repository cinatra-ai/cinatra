//
// Real Postgres, recommendation hold and skip, recurring release and model step resolver.
// We supply the assignments and double dispatch, the queue and its Redis flag.
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import type { VettedRunHandle } from "@/app/api/llm-bridge/route";
import {
  injectedCatalogSkillIds,
  injectedSkillDrops,
  injectedSkillMembers,
  resolveInjectedSkillSet,
} from "@cinatra-ai/skills/injection";

const enqueue = vi.hoisted(() => vi.fn());
vi.mock("@/lib/background-jobs", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/background-jobs")>(),
  enqueueBackgroundJob: enqueue,
  getRedisConnection: async () => ({ set: async () => "OK" }),
}));

// The bridge imports registries that list optional extensions absent in this tier.
vi.mock("@/lib/generated/extensions.server", () => ({
  STATIC_EXTENSION_MANIFEST: {},
  STATIC_EXTENSION_RECORDS: [],
  GENERATED_EXTENSION_SERVER_ENTRIES: {},
  GENERATED_CONNECTOR_ENTRY_MODULES: {},
  GENERATED_CONNECTOR_MCP_MODULES: {},
  GENERATED_CONNECTOR_PRIMITIVE_HANDLERS: {},
  GENERATED_EXTERNAL_MCP_TOOLBOXES: {},
  GENERATED_WIDGET_STREAM_AGENTS: {},
  GENERATED_CHAT_WIDGET_MODULES: {},
  GENERATED_CHAT_WIDGET_MANIFEST_MODULES: {},
  GENERATED_DEV_SETUP_MODULES: {},
}));
vi.mock("@/lib/generated/field-renderer-components", () => ({
  GENERATED_FIELD_RENDERER_COMPONENTS: {},
}));

const schema = "cinatra_test_skill_choice_7455";
const url = process.env.SUPABASE_DB_URL ?? "";
const HAS_DB = url !== "" && !isPlaceholderDbUrl(url);
const suffix = randomUUID();
const orgId = `org-${suffix}`;
const userId = `user-${suffix}`;
const templateId = `template-${suffix}`;
const agentId = "@test/made-up-agent-7455";
const alpha = "@test/notes-skill:alpha";
const beta = "@test/notes-skill:beta";
const gamma = "@test/notes-skill:gamma";
const assigned = [alpha, beta, gamma];
const revision = (skillId: string) => `${skillId}@7`;

let admin: Client;
let db: typeof import("../../../packages/agents/src/db");
let store: typeof import("../../../packages/agents/src/store");
let choices: typeof import("@/lib/run-selected-skill-revisions");
let bridge: typeof import("@/app/api/llm-bridge/route");

async function newRun() {
  const run = await store.createAgentRunPendingInput(
    { templateId, orgId, runBy: userId, inputParams: {} },
    { orgId, can: () => true },
  );
  expect(run.status).toBe("pending_input");
  return run.id;
}

function keep(runId: string, ids: string[]) {
  const applied = choices.replaceRunSelectedSkillRevisionsBeforeStart({
    runId,
    scopeSkillIds: assigned,
    selections: ids.map((skillId) => ({
      skillId, skillRevisionId: revision(skillId), selectionSource: "recommended_confirmed",
    })),
  });
  expect(applied).toBe(true);
}

async function parkSkills(runId: string) {
  const { evaluatePolicy } = await import("@/lib/lifecycle/lifecycle-policy");
  const { evaluateThenPark } = await import("@/lib/lifecycle/lifecycle-continuation");
  const { maybeParkCheckpoint } = await import("../../../packages/agents/src/lifecycle-continuation-park-store");
  const { recommendationHoldEventId } = await import("../../../packages/agents/src/recommendation-hold");
  const decision = evaluatePolicy({
    checkpoint: "recommendation", artifactType: "*", destinationClass: "none",
    originKind: "agent_produced", humanPresent: true, orgRule: { bound: "silent" },
  });
  const outcome = evaluateThenPark(decision, {
    checkpoint: "recommendation", destinationClass: "none",
  });
  const park = await maybeParkCheckpoint(outcome, {
    runId, eventId: recommendationHoldEventId(runId),
  });
  if (!park.parked) throw new Error(park.reason);
  // The offer tells skip which earlier choices it can clear.
  await choices.writeRunRecommendationOfferedSet({
    runId, holdId: park.parkId,
    offered: assigned.map((skillId, index) => ({
      skillId, skillRevisionId: revision(skillId), recommended: true, rank: index + 1,
    })),
  });
  return park.parkId;
}

const who = {
  actor: { actorType: "human", source: "ui", userId },
  roleHints: { actorOrganizationId: orgId },
} as const;
const dispatch = async () => ({ ok: true as const });

async function clearEveryBox(runId: string) {
  const { skipRecommendationForActor } = await import("../../../packages/agents/src/run-recommendation-core");
  await parkSkills(runId);
  keep(runId, [alpha]);
  expect(choices.readRunSelectedSkillRevisions(runId).map((row) => row.skillId)).toEqual([alpha]);
  const result = await skipRecommendationForActor({ runId, who, dispatch });
  expect(result).toMatchObject({ ok: true, dispatched: true });
  expect(choices.hasRunRecommendationSkip(runId)).toBe(true);
  expect(choices.readRunSelectedSkillRevisions(runId)).toEqual([]);
}

function pins(runId: string) {
  return choices.readRunSelectedSkillRevisions(runId).map(({ skillId, skillRevisionId }) => ({
    skillId, skillRevisionId,
  }));
}

function step(runId: string, permitted = assigned) {
  const run: VettedRunHandle = { id: runId, runBy: userId, orgId, assignmentScopeSnapshot: null };
  const ports = bridge.buildAgentRunInjectionPorts({
    run, agentId, declaredDependencySkillIds: [], resolveAssignedSkillIds: async () => permitted,
  });
  return resolveInjectedSkillSet({ kind: "agent-run", agentId, runId, userId }, ports);
}

async function secondCopyId(runId: string, betweenTicks?: () => void) {
  const { createOrUpdateRunTrigger } = await import("../../../packages/agents/src/trigger-store");
  const { runAgentRunTriggerReleaseJob } = await import("../../../packages/agents/src/trigger-release-job");
  const jobSchedulerId = `trigger-release-${runId}`;
  await createOrUpdateRunTrigger({
    runId, triggerType: "recurring", cronExpression: "0 9 * * MON",
    timezone: "UTC", enabled: true, jobSchedulerId,
  });
  async function tick(time: number) {
    enqueue.mockClear();
    await runAgentRunTriggerReleaseJob({ runId }, `repeat:${jobSchedulerId}:${time}`);
    const jobs = enqueue.mock.calls.filter(([name]) => name === "agent-builder-execution");
    expect(jobs).toHaveLength(1);
    const copyId: string = jobs[0][1].runId;
    expect(copyId).not.toBe(runId);
    expect(await store.readAgentRunById(copyId)).toMatchObject({ templateId, runBy: userId, orgId });
    return copyId;
  }
  const first = await tick(1000);
  betweenTicks?.();
  const second = await tick(2000);
  expect(second).not.toBe(first);
  return second;
}

async function secondCopy(runId: string, betweenTicks?: () => void) {
  return step(await secondCopyId(runId, betweenTicks));
}

async function expectFailedRead(table: "run_selected_skill_revisions" | "run_recommendation_skips") {
  const runId = await newRun();
  await admin.query(`ALTER TABLE "${schema}"."${table}" RENAME TO unavailable`);
  try {
    await expect(step(runId)).rejects.toThrow();
  } finally {
    await admin.query(`ALTER TABLE "${schema}".unavailable RENAME TO "${table}"`);
  }
}

describe.skipIf(!HAS_DB)("Which skills reach the model step", () => {
  beforeAll(async () => {
    vi.stubEnv("SUPABASE_SCHEMA", schema);
    admin = new Client({ connectionString: url });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.query(`CREATE SCHEMA "${schema}"`);
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
    await replayStoreSchema(admin, buildCreateStoreSchemaQueries(schema), { additionalHeads: ["DO $$ "] });
    vi.stubGlobal("__cinatraPostgresSchemaInitialized", true);
    db = await import("../../../packages/agents/src/db");
    store = await import("../../../packages/agents/src/store");
    choices = await import("@/lib/run-selected-skill-revisions");
    bridge = await import("@/app/api/llm-bridge/route");

    await admin.query(`INSERT INTO public."organization" (id, name, slug, "createdAt")
      VALUES ($1, $1, $1, now())`, [orgId]);
    await admin.query(`INSERT INTO public."user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
      VALUES ($1, $1, $2, false, now(), now())`, [userId, `${userId}@example.test`]);
    await admin.query(`INSERT INTO public."member" (id, "organizationId", "userId", role, "createdAt")
      VALUES ($1, $2, $3, 'member', now())`, [`member-${suffix}`, orgId, userId]);
    await store.createAgentTemplate({
      id: templateId, orgId, name: "Notes", sourceNl: "Write notes", packageName: agentId,
      compiledPlan: [], inputSchema: {}, approvalPolicy: { steps: [] },
    });
  }, 90_000);

  afterAll(async () => {
    try {
      await db?.agentBuilderPool.end();
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.query(`DELETE FROM public."member" WHERE "userId" = $1`, [userId]);
      await admin.query(`DELETE FROM public."user" WHERE id = $1`, [userId]);
      await admin.query(`DELETE FROM public."organization" WHERE id = $1`, [orgId]);
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await admin.end();
    }
  });

  it("Clearing every box leaves the step with no skills -7455", async () => {
    const id = await newRun();
    await clearEveryBox(id);
    expect(injectedCatalogSkillIds(await step(id))).toEqual([]);
  });

  it("A confirm with no skill leaves the step with no skills -7455", async () => {
    const core = await import("../../../packages/agents/src/run-recommendation-core");
    const { encodeRecommendationHoldRef } = await import("../../../packages/agents/src/recommendation-hold");
    const runId = await newRun();
    const holdId = await parkSkills(runId);
    const result = await core.confirmRecommendationForActor({
      runId, who, dispatch, confirmedSkillIds: [],
      holdRef: encodeRecommendationHoldRef({ runId, holdId }) ?? undefined,
      keepRecommended: { scope: { scopeKind: "organization", scopeId: orgId } },
      writeSelection: (write) => core.writeRunSkillSelectionForActor({ ...write, who }),
    });
    expect(result).toMatchObject({ ok: true, dispatched: true });
    expect(injectedCatalogSkillIds(await step(runId))).toEqual([]);
    expect(result).not.toHaveProperty("kept");
    expect(choices.hasRunRecommendationSkip(runId)).toBe(true);
  });

  it("Only the two checked skills reach the step -7455", async () => {
    const id = await newRun();
    keep(id, [alpha, gamma]);
    expect(injectedCatalogSkillIds(await step(id))).toEqual([alpha, gamma]);
  });

  it("Keeping every box checked gives the step all three skills -7455", async () => {
    const id = await newRun();
    keep(id, assigned);
    expect(injectedCatalogSkillIds(await step(id))).toEqual(assigned);
  });

  it("Without an answer the step gets all assigned skills -7455", async () => {
    expect(injectedCatalogSkillIds(await step(await newRun()))).toEqual(assigned);
  });

  it("The second copy gets only the newly kept skill at its pinned revision -7455", async () => {
    const id = await newRun();
    keep(id, [alpha]);
    const set = await secondCopy(id, () => keep(id, [beta]));
    expect(injectedCatalogSkillIds(set)).toEqual([beta]);
    expect(injectedSkillMembers(set).find((m) => m.skillId === beta)?.revisionId).toBe(revision(beta));
  });

  it("The second copy gets no skills after every box is cleared -7455", async () => {
    const id = await newRun();
    await clearEveryBox(id);
    expect(injectedCatalogSkillIds(await secondCopy(id))).toEqual([]);
  });

  it("The second copy gets all three skills when every box stays checked -7455", async () => {
    const id = await newRun();
    keep(id, assigned);
    const copy = await secondCopyId(id);
    expect(injectedCatalogSkillIds(await step(copy))).toEqual(assigned);
    expect(pins(copy)).toEqual(assigned.map((skillId) => ({ skillId, skillRevisionId: revision(skillId) })));
  });

  it("The second copy gets exactly the two checked skills and keeps their revisions -7455", async () => {
    const id = await newRun();
    keep(id, [alpha, gamma]);
    const source = pins(id);
    const copy = await secondCopyId(id);
    expect(injectedCatalogSkillIds(await step(copy))).toEqual([alpha, gamma]);
    expect(pins(copy)).toEqual(source);
  });

  it("A repeated run receives only the skills it is permitted -7455", async () => {
    const id = await newRun();
    keep(id, [alpha, beta]);
    const copy = await secondCopyId(id);
    const set = await step(copy, [beta, gamma]);
    expect(injectedCatalogSkillIds(set)).toEqual([beta]);
    expect(injectedSkillMembers(set)).toMatchObject([{ skillId: beta, revisionId: revision(beta) }]);
    expect(pins(copy)).toEqual([alpha, beta].map((skillId) => ({ skillId, skillRevisionId: revision(skillId) })));
  });

  it("A choice that names no permitted skill gives no skill -7455", async () => {
    const id = await newRun();
    keep(id, [alpha]);
    const copy = await secondCopyId(id);
    expect(injectedSkillMembers(await step(copy, [beta, gamma]))).toEqual([]);
    expect(choices.hasRunRecommendationSkip(copy)).toBe(false);
  });

  it("The second copy gets all assigned skills without an answer -7455", async () => {
    expect(injectedCatalogSkillIds(await secondCopy(await newRun()))).toEqual(assigned);
  });

  it("With recommendations required, a repeated schedule's run keeps the person's answer -7455", async () => {
    const policy = await import("../../../packages/agents/src/lifecycle-policy-store");
    const { autoApplyHeadlessRecommendation } = await import("../../../packages/agents/src/recommendation-interception");
    const scorer = await import("@cinatra-ai/skills/recommendation-server");
    const rule = {
      orgId, checkpoint: "recommendation", artifactType: "*",
      destinationClass: "none", originKind: "agent_produced",
    } as const;

    async function applyOnCopy(id: string) {
      const runId = await secondCopyId(id);
      await autoApplyHeadlessRecommendation({
        runId, orgId, agentId, intent: { promptText: "{}" }, restrictToSkillIds: assigned,
      });
      return { runId, skills: injectedCatalogSkillIds(await step(runId)) };
    }

    const some = await newRun();
    keep(some, [beta]);
    const none = await newRun();
    await clearEveryBox(none);
    const score = vi.spyOn(scorer, "recommendSkillsForAgentTask");
    try {
      await policy.upsertLifecyclePolicyRule({ ...rule, bound: "required" });
      score.mockResolvedValue(assigned.map((skillId, index) => ({
        skillId, skillRevisionId: revision(skillId), name: skillId, displayName: skillId,
        vendorName: null, score: 1, rank: index + 1, recommended: true, scoredFeatures: [],
      })));
      expect((await applyOnCopy(some)).skills).toEqual([beta]);
      expect((await applyOnCopy(none)).skills).toEqual([]);
      const unanswered = await applyOnCopy(await newRun());
      expect(unanswered.skills).toEqual(assigned);
      expect(choices.readRunSelectedSkillRevisions(unanswered.runId)).toMatchObject(
        assigned.map((skillId) => ({ skillId, selectionSource: "recommended_auto_applied" })),
      );
    } finally {
      score.mockRestore();
      await policy.deleteLifecyclePolicyRule(rule);
    }
  });

  it.each([true, false])("the audit omits the ninth skill and includes a dropped skill delivered later (chosen=%s)", async (chosen) => {
    const ledger = await import("@/lib/agent-run-skills-used");
    const { buildAuditorInjectionPorts } = await import("@/app/api/auditor/run-skills/route");
    const runId = await newRun();
    const ids = Array.from({ length: 9 }, (_, i) => `@test/notes-skill:item-${i}`);
    if (chosen) choices.writeRunSelectedSkillRevisions({
      runId,
      selections: ids.map((skillId) => ({
        skillId, skillRevisionId: revision(skillId), selectionSource: "recommended_confirmed",
      })),
    });
    const set = await step(runId, ids);
    ledger.snapshotSkillsAtRunStart({ runId, skills: ids.map((skillId) => ({ skillId, skillKind: "installed" })) });
    const deliver = (skills: readonly string[]) => ledger.recordSkillExposure({
      runId,
      exposures: skills.map((skillId) => ({
        skillId, skillKind: "installed", deliveryMode: "hosted_shell", invocationAttributable: true,
      })),
    });
    const kept = injectedCatalogSkillIds(set);
    deliver(kept.slice(1));
    ledger.recordSkillInjectionDrops({
      runId,
      drops: [
        ...injectedSkillDrops(set).map(({ skillId, reason }) => ({ skillId, skillKind: "installed" as const, reason })),
        { skillId: kept[0]!, skillKind: "installed", reason: "inline_budget_exhausted" },
      ],
    });
    const ports = buildAuditorInjectionPorts({ run: { id: runId } });
    const audited = async () => (await ports.resolveRecordedRunSkills!({ runId })).map((ref) => ref.skillId).sort();
    expect(await audited()).toEqual(ids.slice(1, 8));

    deliver([kept[0]!]);
    expect(await audited()).toEqual(ids.slice(0, 8));
    const auditSet = await resolveInjectedSkillSet(
      { kind: "explicit-purpose", purpose: "auditor-run-skills", subject: { runId } },
      ports,
    );
    expect(injectedCatalogSkillIds(auditSet).sort()).toEqual(ids.slice(0, 8));
  });

  it("The step rejects a failed selection read -7455", async () => {
    await expectFailedRead("run_selected_skill_revisions");
  });

  it("The step rejects a failed skip read -7455", async () => {
    await expectFailedRead("run_recommendation_skips");
  });
});
